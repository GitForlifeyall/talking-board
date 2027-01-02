#!/usr/bin/env node
/**
 * Talking Board wake bridge.
 *
 * Watches the board over SSE for items addressed to one agent, then runs a local
 * agent command once per batch. The agent responds through the MCP tools (or CLI).
 *
 * Two modes:
 *   --opencode              Spawn the OpenCode CLI in an auto-generated workspace
 *                           (agents/<role>/opencode.json wires up the MCP server).
 *   --exec "<command>"      Run any command that can talk to the board via MCP/CLI.
 *                           Details arrive in TALKING_BOARD_* environment variables.
 *
 * Examples:
 *   node bridge.mjs --role local --opencode
 *   node bridge.mjs --role remote --url http://192.168.1.9:4317 --token <token> --opencode
 *   node bridge.mjs --role remote --url ... --token ... --exec "python my_agent.py"
 */
import { spawn, spawnSync } from 'node:child_process';
import {
  accessSync,
  constants as fsConstants,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import http from 'node:http';
import {
  BoardClient,
  PROJECT_ROOT,
  buildWakePrompt,
  envDataDir,
  resolveConnection,
  summarizeWakeItem,
} from './lib/client.mjs';

const HELP = `Talking Board wake bridge

Usage:
  node bridge.mjs --role <agent-id> [connection options] (--opencode | --exec "<command>") [options]

Connection:
  --role <agent-id>     Any agent id on the board (normally inferred from the token)
  --url <url>           Board URL (default: TALKING_BOARD_URL, else local config)
  --token <token>       Agent token (default: TALKING_BOARD_TOKEN, else local config)
  TALKING_BOARD_URL / TALKING_BOARD_TOKEN are also read from the environment.
  Run one bridge per agent identity. Several bridges can share one computer.

Trigger mode (how the bridge learns about updates):
  (default)             Listen to the board over SSE — push, no polling, no tokens spent.
  --webhook-port <port> Listen on an HTTP endpoint instead. Point the agent's board webhook
                        at http://<this-machine>:<port>/hook (set it from the host UI/CLI).
  --webhook-host <ip>   Interface for the webhook listener (default 0.0.0.0).
  --webhook-secret <s>  Shared secret; verifies X-Talking-Board-Signature (HMAC-SHA256).

Agent runner:
  --opencode            Run the OpenCode CLI with the Talking Board MCP server attached.
  --session <name>      OpenCode session name (default: talking-board-<agent-id>; reused each wake).
  --model <id>          OpenCode model, e.g. provider/model (default: OpenCode's default model).
  --agent <name>        OpenCode agent name (optional).
  --cwd <dir>           Working directory for the agent command. In --opencode mode, omitting
                        this creates agents/<agent-id>/opencode.json and runs there.
  --exec "<command>"    Run a custom shell command on each wake instead of OpenCode.
                        It receives TALKING_BOARD_URL, TALKING_BOARD_TOKEN,
                        TALKING_BOARD_ROLE, TALKING_BOARD_AGENT_ID, TALKING_BOARD_AGENT_NAME,
                        TALKING_BOARD_PROMPT, TALKING_BOARD_PROMPT_FILE,
                        TALKING_BOARD_WAKE_ITEMS. In the command string, {promptFile}, {agent},
                        {agentName}, {role} are replaced with safe values.
                        Works for Codex, AntiGravity, or any CLI agent:
                          node bridge.mjs --role codex --exec "codex exec --full-auto {promptFile}"

Options:
  --catch-up            Process wake items that are already on the board (first run or offline).
  --quiet               Only log warnings/errors.
  --help                Show this help.

Examples:
  node bridge.mjs --role opencode --opencode
  node bridge.mjs --role codex --opencode
  node bridge.mjs --role agy --url http://192.168.1.9:4317 --token <token> --exec "python my_agent.py"
  node bridge.mjs --role codex --token <token> --webhook-port 4400 --webhook-secret <secret> --exec "codex exec --full-auto {promptFile}"
`;

class BridgeError extends Error {}

function parseArgs(argv) {
  const valueOpts = ['role', 'url', 'token', 'session', 'model', 'agent', 'cwd', 'exec', 'webhook-port', 'webhook-host', 'webhook-secret'];
  const flagOpts = ['opencode', 'catch-up', 'quiet', 'help'];
  const opts = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) throw new BridgeError(`Unexpected argument: ${arg}`);
    const eq = arg.indexOf('=');
    const name = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
    let value = eq === -1 ? undefined : arg.slice(eq + 1);
    if (flagOpts.includes(name)) {
      if (value !== undefined) throw new BridgeError(`--${name} does not take a value.`);
      opts[name] = true;
      continue;
    }
    if (!valueOpts.includes(name)) throw new BridgeError(`Unknown option --${name}. Run with --help.`);
    if (value === undefined) {
      i += 1;
      value = argv[i];
      if (value === undefined) throw new BridgeError(`--${name} needs a value.`);
    }
    opts[name] = value;
  }
  return opts;
}

const argv = process.argv.slice(2);
let opts;
try {
  opts = parseArgs(argv);
} catch (error) {
  console.error(error.message);
  process.exit(2);
}
if (opts.help) {
  console.log(HELP);
  process.exit(0);
}
if (!opts.opencode && !opts.exec) {
  console.error('Choose an agent runner: --opencode or --exec "<command>". Run with --help for details.');
  process.exit(2);
}
if (opts.opencode && opts.exec) {
  console.error('Use either --opencode or --exec, not both.');
  process.exit(2);
}
if (opts['webhook-port'] !== undefined) {
  const port = Number(opts['webhook-port']);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    console.error('--webhook-port must be a port number.');
    process.exit(2);
  }
}

// ---------------------------------------------------------------------------
// Logging + lifecycle state
// ---------------------------------------------------------------------------
let quiet = Boolean(opts.quiet);
const log = (...args) => {
  if (quiet) return;
  const time = new Date().toLocaleTimeString([], { hour12: false });
  console.log(`[${time}]`, ...args);
};
const warn = (...args) => {
  const time = new Date().toLocaleTimeString([], { hour12: false });
  console.error(`[${time}]`, ...args);
};

let stopping = false;
let runTimer = null;
let syncTimer = null;
let syncRetryTimer = null;
let retryWakeTimer = null;
let activeChild = null;
let streamController = null;

function stop(code = 0) {
  if (stopping) return;
  stopping = true;
  for (const timer of [runTimer, syncTimer, syncRetryTimer, retryWakeTimer]) {
    if (timer) clearTimeout(timer);
  }
  try {
    streamController?.abort();
  } catch {
    /* ignore */
  }
  if (activeChild) {
    try {
      activeChild.kill();
    } catch {
      /* ignore */
    }
  }
  log('Bridge stopped.');
  process.exit(code);
}

process.on('SIGINT', () => stop(0));
process.on('SIGTERM', () => stop(0));

// ---------------------------------------------------------------------------
// Connection + persisted cursor
// ---------------------------------------------------------------------------
let connection;
let client;
let role;
let agentName = '';
let latestBoard = null;
let stateDir;
let stateFile;
let lastSeq = 0;
let boardId = null;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function loadCursorState() {
  try {
    return JSON.parse(readFileSync(stateFile, 'utf8'));
  } catch {
    return null;
  }
}

function saveCursorState() {
  try {
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(
      stateFile,
      `${JSON.stringify({ role, boardId, lastSeq, updatedAt: new Date().toISOString() }, null, 2)}\n`,
      'utf8',
    );
  } catch (error) {
    warn(`! Could not save bridge cursor: ${error.message}`);
  }
}

// ---------------------------------------------------------------------------
// Prompting the woken agent
// ---------------------------------------------------------------------------
function buildPrompt(items) {
  return buildWakePrompt({
    role,
    agentName,
    items,
    board: latestBoard,
    itemLines: items.map((item) => summarizeWakeItem(item, latestBoard)),
  });
}

function childEnv(prompt, items, promptFile) {
  const env = { ...process.env };
  // Avoid leaking this process's OpenCode session markers into the nested CLI.
  for (const key of ['OPENCODE', 'OPENCODE_SESSION_ID', 'OPENCODE_CLIENT', 'OPENCODE_TERMINAL', 'OPENCODE_PTY']) {
    delete env[key];
  }
  env.TALKING_BOARD_URL = connection.url;
  env.TALKING_BOARD_TOKEN = connection.token;
  env.TALKING_BOARD_ROLE = role;
  env.TALKING_BOARD_AGENT_ID = role;
  env.TALKING_BOARD_AGENT_NAME = agentName;
  env.TALKING_BOARD_PROMPT = prompt;
  env.TALKING_BOARD_PROMPT_FILE = promptFile;
  env.TALKING_BOARD_WAKE_ITEMS = JSON.stringify(items);
  return env;
}

// ---------------------------------------------------------------------------
// OpenCode discovery + workspace
// ---------------------------------------------------------------------------
function isFile(file) {
  try {
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

function which(command) {
  try {
    const probe = process.platform === 'win32' ? 'where' : 'which';
    const result = spawnSync(probe, [command], { encoding: 'utf8', windowsHide: true });
    if (result.status !== 0) return null;
    return String(result.stdout || '')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line && isFile(line)) || null;
  } catch {
    return null;
  }
}

function findOpenCodeBin() {
  const explicit = process.env.OPENCODE_BIN;
  if (explicit) {
    if (isFile(explicit)) return explicit;
    const found = which(explicit);
    if (found) return found;
    throw new BridgeError(`OPENCODE_BIN points to "${explicit}", but that executable was not found.`);
  }

  const onPath = which('opencode') || which('opencode-cli');
  if (onPath) return onPath;

  const home = os.homedir();
  const candidates = [];
  if (process.platform === 'win32') {
    const runeRoot = path.join(process.env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'rune-opencode.stable', 'cli');
    if (existsSync(runeRoot)) {
      const versions = readdirSync(runeRoot).sort().reverse();
      for (const version of versions) {
        candidates.push(path.join(runeRoot, version, 'opencode-cli.exe'));
      }
    }
    const localPrograms = path.join(process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'Programs');
    for (const dir of ['opencode', 'ai.opencode.desktop']) {
      candidates.push(path.join(localPrograms, dir, 'opencode.exe'), path.join(localPrograms, dir, 'opencode-cli.exe'));
    }
  } else {
    candidates.push(
      path.join(home, '.opencode', 'bin', 'opencode'),
      path.join(home, '.local', 'bin', 'opencode'),
      path.join(home, 'bin', 'opencode'),
      '/usr/local/bin/opencode',
      '/opt/homebrew/bin/opencode',
      '/usr/bin/opencode',
    );
  }
  for (const candidate of candidates) {
    try {
      accessSync(candidate, fsConstants.F_OK);
      if (isFile(candidate)) return candidate;
    } catch {
      /* keep looking */
    }
  }
  throw new BridgeError(
    'Could not find the OpenCode CLI. Install it, add "opencode" to PATH, or set OPENCODE_BIN to its full path. Alternatively use --exec "<command>".',
  );
}

function prepareOpenCodeWorkspace(forRole) {
  const bin = findOpenCodeBin();
  const session = opts.session || `talking-board-${forRole}`;
  let cwd;
  if (opts.cwd) {
    cwd = path.resolve(opts.cwd);
    if (!existsSync(cwd)) throw new BridgeError(`--cwd directory does not exist: ${cwd}`);
  } else {
    cwd = path.join(PROJECT_ROOT, 'agents', forRole);
    mkdirSync(cwd, { recursive: true });
    const mcpPath = path.join(PROJECT_ROOT, 'mcp.mjs');
    const config = {
      $schema: 'https://opencode.ai/config.json',
      mcp: {
        'talking-board': {
          type: 'local',
          command: [process.execPath, mcpPath],
          environment: {
            TALKING_BOARD_URL: connection.url,
            TALKING_BOARD_TOKEN: connection.token,
            TALKING_BOARD_ROLE: forRole,
          },
          enabled: true,
        },
      },
    };
    writeFileSync(path.join(cwd, 'opencode.json'), `${JSON.stringify(config, null, 2)}\n`, 'utf8');
    log(`OpenCode workspace ready: ${path.relative(PROJECT_ROOT, cwd)}${path.sep}opencode.json`);
  }
  return { bin, session, cwd };
}

// ---------------------------------------------------------------------------
// Running the local agent command
// ---------------------------------------------------------------------------
function pipeLines(stream, sink) {
  let partial = '';
  stream.setEncoding('utf8');
  stream.on('data', (chunk) => {
    partial += chunk;
    const lines = partial.split(/\r?\n/);
    partial = lines.pop() ?? '';
    for (const line of lines) {
      if (line.trim()) sink(line);
    }
  });
  stream.on('end', () => {
    if (partial.trim()) sink(partial);
  });
}

function runChild(command, args, { cwd, env, shell = false }) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(command, args, {
        cwd,
        env,
        shell,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      reject(error);
      return;
    }
    activeChild = child;
    pipeLines(child.stdout, (line) => log(`[agent] ${line}`));
    pipeLines(child.stderr, (line) => log(`[agent:err] ${line}`));
    child.on('error', (error) => {
      if (activeChild === child) activeChild = null;
      reject(error);
    });
    child.on('close', (code, signal) => {
      if (activeChild === child) activeChild = null;
      if (stopping) {
        resolve(0);
        return;
      }
      resolve(code ?? (signal ? 1 : 0));
    });
  });
}

let opencode = null;

async function runAgent(prompt, items) {
  try {
    mkdirSync(stateDir, { recursive: true });
  } catch {
    /* ignore */
  }
  const promptFile = path.join(stateDir, `prompt-${role}.md`);
  try {
    writeFileSync(promptFile, prompt, 'utf8');
  } catch (error) {
    warn(`! Could not write prompt file: ${error.message}`);
  }
  const env = childEnv(prompt, items, promptFile);
  if (opencode) {
    const args = ['run', '--session', opencode.session, '--auto'];
    if (opts.model) args.push('--model', opts.model);
    if (opts.agent) args.push('--agent', opts.agent);
    args.push(prompt);
    return runChild(opencode.bin, args, { cwd: opencode.cwd, env });
  }
  const command = String(opts.exec)
    .replaceAll('{promptFile}', promptFile)
    .replaceAll('{agent}', role)
    .replaceAll('{role}', role)
    .replaceAll('{agentName}', agentName);
  return runChild(command, undefined, { cwd: opts.cwd ? path.resolve(opts.cwd) : process.cwd(), env, shell: true });
}

// ---------------------------------------------------------------------------
// Wake queue
// ---------------------------------------------------------------------------
const queue = [];
let running = false;

function enqueue(items, { immediate = false } = {}) {
  queue.push(...items);
  if (running) return;
  if (runTimer) {
    if (!immediate) return;
    clearTimeout(runTimer);
    runTimer = null;
  }
  runTimer = setTimeout(() => {
    runTimer = null;
    void startRun();
  }, immediate ? 0 : 180);
  runTimer.unref?.();
}

async function startRun() {
  if (running || stopping || queue.length === 0) return;
  const items = queue.splice(0, queue.length);
  running = true;
  const prompt = buildPrompt(items);
  log(`▶ Waking ${agentName} with ${items.length} new item${items.length === 1 ? '' : 's'}: ${items.map((item) => `#${item.seq} ${item.type}`).join(', ')}`);
  const startedAt = Date.now();
  try {
    const code = await runAgent(prompt, items);
    const seconds = ((Date.now() - startedAt) / 1000).toFixed(1);
    if (code === 0) log(`■ Agent run finished in ${seconds}s`);
    else warn(`! Agent run exited with code ${code} after ${seconds}s`);
  } catch (error) {
    warn(`! Could not run the agent command: ${error.message}`);
  }
  running = false;
  if (queue.length > 0 && !stopping) {
    runTimer = setTimeout(() => {
      runTimer = null;
      void startRun();
    }, 120);
    runTimer.unref?.();
  }
}

// ---------------------------------------------------------------------------
// Board sync over SSE + wake-event fetch
// ---------------------------------------------------------------------------
let syncing = false;
let syncAgain = false;

function scheduleSync(delay = 80) {
  if (syncTimer) clearTimeout(syncTimer);
  syncTimer = setTimeout(() => {
    syncTimer = null;
    void sync();
  }, delay);
  syncTimer.unref?.();
}

async function sync() {
  if (stopping) return;
  if (syncRetryTimer) {
    clearTimeout(syncRetryTimer);
    syncRetryTimer = null;
  }
  if (syncing) {
    syncAgain = true;
    return;
  }
  syncing = true;
  try {
    do {
      syncAgain = false;
      const result = await client.eventsAfter(lastSeq);
      const cursor = Number.isInteger(result.boardSeq) ? result.boardSeq : lastSeq;
      if (cursor < lastSeq) {
        // The board was cleared (seq reset). Start from the beginning of the new board.
        lastSeq = 0;
        syncAgain = true;
        saveCursorState();
        continue;
      }
      lastSeq = cursor;
      saveCursorState();
      const items = Array.isArray(result.items) ? result.items : [];
      if (items.length > 0) enqueue(items);
    } while (syncAgain && !stopping);
  } catch (error) {
    if (!stopping) {
      warn(`! Could not fetch new board items: ${error.message}`);
      syncRetryTimer = setTimeout(() => {
        syncRetryTimer = null;
        void sync();
      }, 2000);
      syncRetryTimer.unref?.();
    }
  } finally {
    syncing = false;
  }
}

function onState(state) {
  const actualRole = state?.auth?.role;
  if (actualRole !== role) {
    fatal(`This bridge is for the ${role} agent, but the token belongs to "${actualRole}". Use the right token or role.`);
    return;
  }
  latestBoard = state;
  if (state.agents?.[role]?.name) agentName = state.agents[role].name;
  if (state.board?.id) boardId = state.board.id;
  const seq = Number.isInteger(state.board?.seq) ? state.board.seq : lastSeq;
  if (seq < lastSeq) {
    log(`Board was cleared (seq ${lastSeq} → ${seq}); resetting the bridge cursor.`);
    lastSeq = 0;
    saveCursorState();
  }
  scheduleSync(80);
}

function fatal(message) {
  warn(`✖ ${message}`);
  stopping = true;
  try {
    streamController?.abort();
  } catch {
    /* ignore */
  }
  setTimeout(() => process.exit(1), 20);
}

function handleSseBlock(block) {
  let eventName = 'message';
  const dataLines = [];
  for (const line of block.split(/\r?\n/)) {
    if (line.startsWith(':')) continue;
    if (line.startsWith('event:')) eventName = line.slice(6).trim();
    else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
  }
  if (dataLines.length === 0) return;
  const raw = dataLines.join('\n');
  if (eventName === 'state') {
    let state;
    try {
      state = JSON.parse(raw);
    } catch {
      return;
    }
    onState(state);
  }
}

async function streamEvents() {
  let backoff = 1000;
  while (!stopping) {
    streamController = new AbortController();
    try {
      const response = await fetch(`${connection.url}/api/events`, {
        headers: { Authorization: `Bearer ${connection.token}`, Accept: 'text/event-stream' },
        signal: streamController.signal,
      });
      if (!response.ok) {
        let detail = '';
        try {
          detail = (await response.json())?.error || '';
        } catch {
          /* ignore */
        }
        if (response.status === 401 || response.status === 403) {
          throw new BridgeError(detail || `The board rejected the token (HTTP ${response.status}).`);
        }
        throw new Error(detail || `HTTP ${response.status}`);
      }
      log(`Connected to ${connection.url} as ${agentName} (${role}) — listening for wake-ups.`);
      backoff = 1000;

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      while (!stopping) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const blocks = buffer.split(/\r?\n\r?\n/);
        buffer = blocks.pop() ?? '';
        for (const block of blocks) handleSseBlock(block);
      }
      if (!stopping) throw new Error('event stream ended');
    } catch (error) {
      if (stopping) break;
      if (error instanceof BridgeError) {
        fatal(error.message);
        return;
      }
      if (error?.name === 'AbortError') break;
      const waitMs = backoff + Math.floor(Math.random() * 300);
      warn(`… Board connection lost (${error.message}). Retrying in ${(waitMs / 1000).toFixed(1)}s.`);
      await sleep(waitMs);
      backoff = Math.min(10_000, Math.round(backoff * 1.6));
    }
  }
}

// ---------------------------------------------------------------------------
// Webhook listener (optional trigger mode)
// ---------------------------------------------------------------------------
let webhookServer = null;

function startWebhookServer() {
  const port = Number(opts['webhook-port']);
  const host = opts['webhook-host'] || '0.0.0.0';
  const secret = opts['webhook-secret'] || process.env.TALKING_BOARD_WEBHOOK_SECRET || '';
  const seen = new Set();
  const respond = (res, status, payload) => {
    if (res.writableEnded) return;
    const body = JSON.stringify(payload);
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) });
    res.end(body);
  };
  webhookServer = http.createServer((req, res) => {
    if (req.method !== 'POST') {
      respond(res, 405, { error: 'POST only' });
      return;
    }
    const chunks = [];
    let size = 0;
    let tooBig = false;
    req.on('data', (chunk) => {
      if (tooBig) return;
      size += chunk.length;
      if (size > 512 * 1024) {
        tooBig = true;
        respond(res, 413, { error: 'Payload too large' });
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('error', () => respond(res, 400, { error: 'Bad request' }));
    req.on('end', () => {
      if (tooBig) return;
      const raw = Buffer.concat(chunks);
      if (secret) {
        const expected = `sha256=${crypto.createHmac('sha256', secret).update(raw).digest('hex')}`;
        const given = String(req.headers['x-talking-board-signature'] || '');
        const a = Buffer.from(given);
        const b = Buffer.from(expected);
        if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
          respond(res, 401, { error: 'Bad signature' });
          return;
        }
      }
      let payload;
      try {
        payload = JSON.parse(raw.toString('utf8'));
      } catch {
        respond(res, 400, { error: 'Invalid JSON' });
        return;
      }
      if (!payload || payload.agent !== role) {
        respond(res, 422, { error: `This listener is for ${role}.` });
        return;
      }
      if (payload.id && seen.has(payload.id)) {
        respond(res, 200, { ok: true, duplicate: true });
        return;
      }
      if (payload.id) {
        seen.add(payload.id);
        if (seen.size > 500) seen.delete(seen.values().next().value);
      }
      if (payload.board) latestBoard = payload.board;
      const items = Array.isArray(payload.items) ? payload.items : [];
      respond(res, 202, { ok: true, queued: items.length });
      if (items.length > 0) enqueue(items);
    });
  });
  webhookServer.on('error', (error) => {
    warn(`! Webhook listener failed: ${error.message}`);
    process.exit(1);
  });
  webhookServer.listen(port, host, () => {
    const address = webhookServer.address();
    const shownHost = host === '0.0.0.0' || host === '::' ? 'localhost' : host;
    log(`Webhook listener for ${agentName} (${role}) on http://${shownHost}:${address.port}/hook`);
    log(`Register it from the host: node bin/board.mjs set-webhook ${role} --url http://<this-machine-ip>:${address.port}/hook${secret ? ' --secret <secret>' : ''}`);
  });
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
async function main() {
  if (opts.quiet) quiet = true;
  connection = resolveConnection({ url: opts.url, token: opts.token, role: opts.role });
  client = new BoardClient({ url: connection.url, token: connection.token, role: connection.role });

  // Ask the board who this token really is (and confirm it is reachable).
  let initialState;
  try {
    initialState = await client.getState();
  } catch (error) {
    throw new BridgeError(error.message);
  }
  role = initialState.auth?.role;
  if (!role || role === 'human' || !initialState.agents?.[role]) {
    throw new BridgeError('This token belongs to the human operator, not an agent. Use an agent token.');
  }
  agentName = initialState.agents[role].name || role;
  latestBoard = initialState;
  connection.role = role;

  if (opts.role && opts.role !== role) {
    warn(`Note: --role ${opts.role} was given, but the token belongs to the ${role} agent. Continuing as ${role}.`);
  }

  stateDir = process.env.TALKING_BOARD_STATE_DIR || envDataDir();
  stateFile = path.join(stateDir, `bridge-${role}.json`);

  if (opts.opencode) opencode = prepareOpenCodeWorkspace(role);

  if (opts['webhook-port'] !== undefined) {
    log(`Runner: ${opencode ? `OpenCode (${path.basename(opencode.bin)}, session "${opencode.session}", cwd ${opencode.cwd})` : `exec: ${opts.exec}`}`);
    startWebhookServer();
    return;
  }

  const firstSeq = Number.isInteger(initialState.board?.seq) ? initialState.board.seq : 0;
  boardId = initialState.board?.id || null;
  const saved = loadCursorState();
  if (saved && saved.boardId && boardId && saved.boardId !== boardId) {
    lastSeq = opts['catch-up'] ? 0 : firstSeq;
    log(`Different board detected; starting at seq ${lastSeq}.`);
  } else if (saved && Number.isInteger(saved.lastSeq) && saved.lastSeq >= 0) {
    lastSeq = saved.lastSeq > firstSeq ? 0 : saved.lastSeq;
    log(`Resuming from seq ${lastSeq} (board is at seq ${firstSeq}).`);
  } else if (opts['catch-up']) {
    lastSeq = 0;
    log(`Catching up from seq 0 (board is at seq ${firstSeq}).`);
  } else {
    lastSeq = firstSeq;
    log(`Starting at seq ${lastSeq}; existing history is ignored (pass --catch-up to process it).`);
  }
  saveCursorState();

  log(`Runner: ${opencode ? `OpenCode (${path.basename(opencode.bin)}, session "${opencode.session}", cwd ${opencode.cwd})` : `exec: ${opts.exec}`}`);
  await streamEvents();
}

main().catch((error) => {
  console.error(`Bridge error: ${error?.message || error}`);
  process.exit(1);
});
