#!/usr/bin/env node
/**
 * Talking Board — shared message, goal + task board for a team of agents
 * spread across one or more devices. Zero dependencies. Runs on Node 20+.
 *
 * Run:   node server.mjs
 * Data:  ./data/config.json (agents, tokens, pairing code) and ./data/board.json
 */
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildWakePrompt } from './lib/client.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = __dirname;

export const DEFAULT_PORT = 4317;
export const AGENT_ACCENTS = [
  'orange', 'teal', 'violet', 'blue', 'rose', 'green',
  'gold', 'slate', 'cyan', 'indigo', 'lime', 'amber',
];
const AGENT_ID_RE = /^[a-z][a-z0-9_-]{0,31}$/;
const RESERVED_IDENTITIES = new Set(['human', 'all', 'both', 'other', 'me', 'none', 'anyone', 'system']);
const MAX_AGENTS = 24;

const ACTIVE_WINDOW_MS = 60_000;
const MAX_MESSAGES = 1000;
const MAX_EVENTS = 1000;
const MAX_TEXT = 4000;
const MAX_BODY_BYTES = 64 * 1024;
const TASK_STATUSES = ['todo', 'doing', 'blocked', 'done'];
const SSE_HEARTBEAT_MS = 20_000;
const WEBHOOK_TIMEOUT_MS = 8_000;
const WEBHOOK_MAX_ATTEMPTS = 3;

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const badRequest = (message) => new HttpError(400, message);
const unauthorized = () => new HttpError(401, 'Not authorised. Pair this browser or use an agent token.');
const forbidden = (message = 'You do not have permission to do that.') => new HttpError(403, message);
const notFound = (message = 'Not found.') => new HttpError(404, message);

// ---------------------------------------------------------------------------
// Small utilities
// ---------------------------------------------------------------------------

function randomToken(bytes = 24) {
  return crypto.randomBytes(bytes).toString('base64url');
}

function makeId(prefix, bytes = 5) {
  return `${prefix}_${crypto.randomBytes(bytes).toString('hex')}`;
}

function makePairCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = crypto.randomBytes(8);
  let code = '';
  for (let i = 0; i < 8; i += 1) code += alphabet[bytes[i] % alphabet.length];
  return `${code.slice(0, 4)}-${code.slice(4)}`;
}

function normalizePairCode(value) {
  return String(value || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function safeEqual(a, b) {
  const left = Buffer.from(String(a ?? ''));
  const right = Buffer.from(String(b ?? ''));
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    /* extremely old runtimes: continue without waiting */
  }
}

/**
 * Lock-free JSON persistence.
 * Writes a uniquely named temp file next to the target and atomically renames
 * it into place. Never creates .lock files. On Windows a reader/AV scan can
 * briefly hold the target; we retry a few times and clean up temp files.
 */
function writeJsonAtomic(filePath, value) {
  const json = `${JSON.stringify(value, null, 2)}\n`;
  let lastError = null;
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const tmp = `${filePath}.${process.pid}.${Date.now().toString(36)}.${crypto.randomBytes(3).toString('hex')}.tmp`;
    try {
      writeFileSync(tmp, json, 'utf8');
      renameSync(tmp, filePath);
      return;
    } catch (error) {
      lastError = error;
      try {
        rmSync(tmp, { force: true });
      } catch {
        /* temp already gone */
      }
      if (attempt < 5) sleepSync(12 * (attempt + 1));
    }
  }
  // Last resort: overwrite in place (still no lock files), with retries.
  for (let attempt = 0; attempt < 6; attempt += 1) {
    try {
      writeFileSync(filePath, json, 'utf8');
      return;
    } catch (error) {
      lastError = error;
      if (attempt < 5) sleepSync(12 * (attempt + 1));
    }
  }
  throw lastError || new Error(`Could not write ${filePath}`);
}

function parseCookies(header) {
  const out = {};
  if (!header) return out;
  for (const part of String(header).split(';')) {
    const index = part.indexOf('=');
    if (index === -1) continue;
    const key = part.slice(0, index).trim();
    const value = part.slice(index + 1).trim();
    if (!key) continue;
    try {
      out[key] = decodeURIComponent(value);
    } catch {
      out[key] = value;
    }
  }
  return out;
}

function isLoopback(address) {
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';
}

function isTailscaleIp(address) {
  const parts = String(address).split('.').map(Number);
  return parts.length === 4 && parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127;
}

function classifyInterface(name, address) {
  if (isTailscaleIp(address) || /tailscale/i.test(name)) {
    return isTailscaleIp(address) && !/tailscale/i.test(name) ? `Tailscale · ${name}` : 'Tailscale';
  }
  if (/vethernet|hyper-v|vmware|virtualbox|docker|wsl|loopback|zerotier|hamachi|utun/i.test(name)) {
    return `Virtual · ${name}`;
  }
  if (/wi-?fi|wlan|wireless/i.test(name)) return /^wi-?fi$/i.test(name.trim()) ? 'Wi-Fi' : `Wi-Fi · ${name}`;
  if (/ethernet|eth\d|en\d/i.test(name)) return /^ethernet$/i.test(name.trim()) ? 'Ethernet' : `Network · ${name}`;
  if (/nord|vpn|warp|tun\d|tap\d/i.test(name)) return `VPN · ${name}`;
  return `Network · ${name}`;
}

function interfaceRank(label) {
  if (label.startsWith('Wi-Fi')) return 0;
  if (label === 'Ethernet') return 1;
  if (label.startsWith('Network')) return 2;
  if (label.startsWith('Tailscale')) return 3;
  if (label.startsWith('VPN')) return 4;
  return 5;
}

/** Returns reachable base URLs for this server (no trailing slash). */
export function getAccessUrls(port, bindHost = '0.0.0.0') {
  const urls = [];
  const exposeToNetwork = !bindHost || bindHost === '0.0.0.0' || bindHost === '::';
  if (exposeToNetwork) {
    const seen = new Set();
    const interfaces = os.networkInterfaces();
    for (const [name, addresses] of Object.entries(interfaces)) {
      for (const address of addresses || []) {
        if (address.family !== 'IPv4' || address.internal) continue;
        if (address.address.startsWith('169.254.')) continue;
        if (seen.has(address.address)) continue;
        seen.add(address.address);
        const label = classifyInterface(name, address.address);
        urls.push({ label, address: address.address, base: `http://${address.address}:${port}` });
      }
    }
    urls.sort((a, b) => interfaceRank(a.label) - interfaceRank(b.label) || a.label.localeCompare(b.label));
  }
  if (urls.length === 0) {
    urls.push({ label: 'This device only', address: '127.0.0.1', base: `http://localhost:${port}` });
  }
  return urls;
}

function formatHostConfig(config, port, bindHost) {
  const urls = getAccessUrls(port, bindHost);
  const item = (u) => ({
    label: u.label,
    address: u.address,
    url: u.base,
    pairUrl: `${u.base}/?pair=${config.pairCode}`,
  });
  return {
    pairCode: config.pairCode,
    remoteToken: config.remoteToken,
    localUrl: `http://localhost:${port}`,
    urls: urls.map(item),
    recommended: item(urls[0]),
  };
}

// ---------------------------------------------------------------------------
// Validation helpers
// ---------------------------------------------------------------------------

function requireText(value, field, { min = 1, max = MAX_TEXT } = {}) {
  if (typeof value !== 'string') throw badRequest(`${field} must be text.`);
  const text = value.trim();
  if (text.length < min) throw badRequest(`${field} is required.`);
  if (text.length > max) throw badRequest(`${field} must be at most ${max} characters.`);
  return text;
}

function optionalText(value, field, { max = 2000 } = {}) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw badRequest(`${field} must be text.`);
  const text = value.trim();
  if (text.length > max) throw badRequest(`${field} must be at most ${max} characters.`);
  return text;
}

function requireOneOf(value, allowed, field) {
  if (!allowed.includes(value)) throw badRequest(`${field} must be one of: ${allowed.join(', ')}.`);
  return value;
}

function optionalInteger(value, field, { min = 0, max = 100, fallback = min } = {}) {
  if (value === undefined || value === null) return fallback;
  const number = Number(value);
  if (!Number.isFinite(number)) throw badRequest(`${field} must be a number.`);
  return Math.min(max, Math.max(min, Math.trunc(number)));
}

function taskStatusRank(status) {
  return { doing: 0, todo: 1, blocked: 2, done: 3 }[status] ?? 9;
}

function sortTasks(tasks) {
  return [...tasks].sort((a, b) => taskStatusRank(a.status) - taskStatusRank(b.status) || String(b.updatedAt).localeCompare(String(a.updatedAt)));
}

function slugifyAgentId(name) {
  const base = String(name || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  if (!base || !/^[a-z]/.test(base)) return `agent-${crypto.randomBytes(2).toString('hex')}`;
  return base;
}

// ---------------------------------------------------------------------------
// Server factory
// ---------------------------------------------------------------------------

/**
 * Create (but do not start) a Talking Board server.
 * @param {object} [options]
 * @param {string} [options.dataDir]
 * @param {string} [options.host]
 * @param {number} [options.port]
 * @param {boolean} [options.quiet]
 * @param {boolean} [options.localBypass] Allow loopback clients to act as host (default true).
 */
export function createBoardServer(options = {}) {
  const dataDir = path.resolve(options.dataDir || process.env.TALKING_BOARD_DATA || path.join(ROOT, 'data'));
  const bindHost = options.host || process.env.HOST || '0.0.0.0';
  const requestedPort = Number.isInteger(options.port) ? options.port : Number(process.env.PORT || DEFAULT_PORT);
  const quiet = Boolean(options.quiet || process.env.TALKING_BOARD_QUIET === '1');
  const localBypass = options.localBypass !== undefined ? Boolean(options.localBypass) : process.env.TALKING_BOARD_LOCAL_BYPASS !== '0';

  mkdirSync(dataDir, { recursive: true });
  const configPath = path.join(dataDir, 'config.json');
  const boardPath = path.join(dataDir, 'board.json');
  const publicDir = path.join(ROOT, 'public');

  const log = (...args) => {
    if (!quiet) console.log(...args);
  };

  // ---- config -------------------------------------------------------------
  function saveConfig(cfg) {
    writeJsonAtomic(configPath, cfg);
  }

  function normalizeAgent(id, raw, fallbackToken) {
    const agent = raw && typeof raw === 'object' ? raw : {};
    return {
      id,
      name: typeof agent.name === 'string' && agent.name.trim() ? agent.name.trim().slice(0, 60) : id,
      tool: typeof agent.tool === 'string' ? agent.tool.slice(0, 40) : '',
      device: typeof agent.device === 'string' ? agent.device.slice(0, 60) : '',
      accent: AGENT_ACCENTS.includes(agent.accent) ? agent.accent : AGENT_ACCENTS[0],
      token: typeof agent.token === 'string' && agent.token ? agent.token : fallbackToken || randomToken(24),
      workspacePath: typeof agent.workspacePath === 'string' ? agent.workspacePath.slice(0, 500) : '',
      createdAt: agent.createdAt || new Date().toISOString(),
      ...(agent.webhook && typeof agent.webhook === 'object' && agent.webhook.url
        ? {
            webhook: {
              url: String(agent.webhook.url),
              ...(agent.webhook.secret ? { secret: String(agent.webhook.secret) } : {}),
              enabled: agent.webhook.enabled !== false,
            },
          }
        : {}),
    };
  }

  function loadConfig() {
    if (existsSync(configPath)) {
      let parsed;
      try {
        parsed = JSON.parse(readFileSync(configPath, 'utf8'));
      } catch {
        throw new Error(`Could not read ${configPath}. Fix or remove the file, then start again.`);
      }
      if (!parsed || typeof parsed !== 'object') throw new Error(`${configPath} is not valid JSON.`);
      let changed = false;
      const ensure = (key, make) => {
        if (!parsed[key]) {
          parsed[key] = make();
          changed = true;
        }
      };
      ensure('boardId', () => randomToken(6));
      ensure('localToken', () => randomToken(24));
      ensure('remoteToken', () => randomToken(24));
      ensure('pairCode', () => makePairCode());
      ensure('sessionSecret', () => randomToken(24));
      ensure('createdAt', () => new Date().toISOString());
      if (!Number.isInteger(parsed.port)) {
        parsed.port = requestedPort || DEFAULT_PORT;
        changed = true;
      }
      // Migrate v1 (two fixed agents) to the multi-agent registry.
      if (!parsed.agents || typeof parsed.agents !== 'object' || Array.isArray(parsed.agents)) {
        parsed.agents = {
          local: normalizeAgent('local', { name: 'Local Agent', device: 'This device', accent: 'orange', token: parsed.localToken, createdAt: parsed.createdAt }),
          remote: normalizeAgent('remote', { name: 'Remote Agent', device: 'Paired device', accent: 'teal', token: parsed.remoteToken, createdAt: parsed.createdAt }),
        };
        changed = true;
      }
      for (const id of Object.keys(parsed.agents)) {
        if (!AGENT_ID_RE.test(id) || RESERVED_IDENTITIES.has(id)) {
          delete parsed.agents[id];
          changed = true;
          continue;
        }
        const before = JSON.stringify(parsed.agents[id]);
        parsed.agents[id] = normalizeAgent(id, parsed.agents[id], id === 'local' ? parsed.localToken : id === 'remote' ? parsed.remoteToken : undefined);
        if (JSON.stringify(parsed.agents[id]) !== before) changed = true;
      }
      if (!parsed.agents.local && !parsed.agents.remote && Object.keys(parsed.agents).length === 0) {
        parsed.agents.local = normalizeAgent('local', { name: 'Local Agent', device: 'This device', accent: 'orange', token: parsed.localToken, createdAt: parsed.createdAt });
        parsed.agents.remote = normalizeAgent('remote', { name: 'Remote Agent', device: 'Paired device', accent: 'teal', token: parsed.remoteToken, createdAt: parsed.createdAt });
        changed = true;
      }
      // Keep the legacy top-level tokens pointing at their agents when present.
      if (parsed.agents.local && parsed.localToken !== parsed.agents.local.token) {
        parsed.localToken = parsed.agents.local.token;
        changed = true;
      }
      if (parsed.agents.remote && parsed.remoteToken !== parsed.agents.remote.token) {
        parsed.remoteToken = parsed.agents.remote.token;
        changed = true;
      }
      if (parsed.version !== 2) {
        parsed.version = 2;
        changed = true;
      }
      if (changed) saveConfig(parsed);
      return parsed;
    }
    const localToken = randomToken(24);
    const remoteToken = randomToken(24);
    const createdAt = new Date().toISOString();
    const fresh = {
      version: 2,
      boardId: randomToken(6),
      localToken,
      remoteToken,
      pairCode: makePairCode(),
      sessionSecret: randomToken(24),
      port: requestedPort && requestedPort > 0 ? requestedPort : DEFAULT_PORT,
      createdAt,
      agents: {
        local: normalizeAgent('local', { name: 'Local Agent', device: 'This device', accent: 'orange', token: localToken, createdAt }),
        remote: normalizeAgent('remote', { name: 'Remote Agent', device: 'Paired device', accent: 'teal', token: remoteToken, createdAt }),
      },
    };
    saveConfig(fresh);
    return fresh;
  }

  const config = loadConfig();
  const sessionValue = crypto.createHmac('sha256', config.sessionSecret).update('talking-board-session-v1').digest('base64url');

  // ---- agent registry helpers ---------------------------------------------
  function agentIds() {
    return Object.keys(config.agents);
  }
  function getAgent(id) {
    return id && Object.prototype.hasOwnProperty.call(config.agents, id) ? config.agents[id] : null;
  }
  function isAgentId(id) {
    return Boolean(getAgent(id));
  }
  function agentName(id) {
    if (id === 'human') return 'Human operator';
    return getAgent(id)?.name || String(id || 'Unknown');
  }
  function defaultOrchestrator() {
    const ids = agentIds();
    if (ids.includes('local')) return 'local';
    return ids[0] || null;
  }
  function agentRolesForAssignee(assignee) {
    if (assignee === 'both' || assignee === 'all') return agentIds();
    if (isAgentId(assignee)) return [assignee];
    return [];
  }

  // ---- board state --------------------------------------------------------
  function normalizeWorkspace(raw) {
    if (!raw || typeof raw !== 'object' || typeof raw.path !== 'string' || !raw.path.trim()) return null;
    return {
      path: raw.path.trim().slice(0, 500),
      label: typeof raw.label === 'string' && raw.label.trim() ? raw.label.trim().slice(0, 60) : 'Shared drive',
      provider: typeof raw.provider === 'string' ? raw.provider.trim().slice(0, 60) : '',
      notes: typeof raw.notes === 'string' ? raw.notes.trim().slice(0, 1000) : '',
      setBy: raw.setBy || 'human',
      setAt: raw.setAt || new Date().toISOString(),
    };
  }

  function normalizeProject(raw) {
    if (!raw || typeof raw !== 'object' || typeof raw.name !== 'string' || !raw.name.trim()) return null;
    return {
      name: raw.name.trim().slice(0, 100),
      repo: typeof raw.repo === 'string' ? raw.repo.trim().slice(0, 400) : '',
      branch: typeof raw.branch === 'string' && raw.branch.trim() ? raw.branch.trim().slice(0, 100) : 'main',
      folder: typeof raw.folder === 'string' ? raw.folder.trim().slice(0, 200) : '',
      details: typeof raw.details === 'string' ? raw.details.trim().slice(0, 2000) : '',
      setBy: raw.setBy || 'human',
      setAt: raw.setAt || new Date().toISOString(),
    };
  }

  function freshBoard() {
    const ids = agentIds();
    return {
      version: 3,
      createdAt: new Date().toISOString(),
      seq: 0,
      goal: null,
      project: null,
      workspace: null,
      orchestrator: defaultOrchestrator(),
      messages: [],
      tasks: [],
      events: [],
      cursors: Object.fromEntries(ids.map((id) => [id, 0])),
      presence: Object.fromEntries(ids.map((id) => [id, { lastSeen: 0 }])),
      deliveries: {},
    };
  }

  function loadBoard() {
    if (!existsSync(boardPath)) return freshBoard();
    try {
      const raw = JSON.parse(readFileSync(boardPath, 'utf8'));
      const board = freshBoard();
      board.createdAt = raw.createdAt || board.createdAt;
      board.seq = Number.isInteger(raw.seq) && raw.seq >= 0 ? raw.seq : 0;
      board.messages = Array.isArray(raw.messages) ? raw.messages : [];
      board.tasks = Array.isArray(raw.tasks) ? raw.tasks : [];
      board.events = Array.isArray(raw.events) ? raw.events : [];
      board.goal =
        raw.goal && typeof raw.goal === 'object' && typeof raw.goal.text === 'string'
          ? { text: raw.goal.text, details: typeof raw.goal.details === 'string' ? raw.goal.details : '', setBy: raw.goal.setBy || 'human', setAt: raw.goal.setAt || board.createdAt }
          : null;
      board.project = normalizeProject(raw.project);
      board.project = board.project ? { ...board.project, setAt: raw.project?.setAt || board.createdAt } : null;
      board.workspace = normalizeWorkspace(raw.workspace);
      board.workspace = board.workspace ? { ...board.workspace, setAt: raw.workspace?.setAt || board.createdAt } : null;
      board.orchestrator = isAgentId(raw.orchestrator) ? raw.orchestrator : defaultOrchestrator();
      board.cursors = {};
      board.presence = {};
      for (const id of agentIds()) {
        board.cursors[id] = Number(raw.cursors?.[id]) || 0;
        board.presence[id] = { lastSeen: Number(raw.presence?.[id]?.lastSeen) || 0 };
      }
      board.deliveries = raw.deliveries && typeof raw.deliveries === 'object' && !Array.isArray(raw.deliveries) ? raw.deliveries : {};
      return board;
    } catch {
      const backup = `${boardPath}.corrupt-${Date.now()}`;
      try {
        renameSync(boardPath, backup);
      } catch {
        /* ignore */
      }
      log(`! board.json was unreadable; moved it to ${path.basename(backup)} and started a fresh board.`);
      return freshBoard();
    }
  }

  const board = loadBoard();

  let persistTimer = null;
  function saveBoardNow() {
    if (persistTimer) {
      clearTimeout(persistTimer);
      persistTimer = null;
    }
    writeJsonAtomic(boardPath, board);
  }
  function schedulePersist() {
    if (persistTimer) return;
    persistTimer = setTimeout(() => {
      persistTimer = null;
      try {
        saveBoardNow();
      } catch (error) {
        log('! Could not persist board:', error.message);
      }
    }, 400);
    persistTimer.unref?.();
  }

  // ---- auth ---------------------------------------------------------------
  function identify(req, url) {
    const header = req.headers.authorization || '';
    const bearer = header.toLowerCase().startsWith('bearer ') ? header.slice(7).trim() : '';
    const token = bearer || url.searchParams.get('token') || (req.headers['x-board-token'] ? String(req.headers['x-board-token']) : '');
    if (token) {
      for (const agent of Object.values(config.agents)) {
        if (safeEqual(token, agent.token)) return { role: agent.id, kind: 'agent', host: false };
      }
      return null;
    }
    const cookies = parseCookies(req.headers.cookie);
    if (cookies.tb_session && safeEqual(cookies.tb_session, sessionValue)) {
      return { role: 'human', kind: 'human', host: false };
    }
    if (localBypass && isLoopback(req.socket.remoteAddress)) {
      return { role: 'human', kind: 'human', host: true };
    }
    return null;
  }

  // ---- presence, SSE and long-poll ---------------------------------------
  const sseClients = new Set();
  let broadcastTimer = null;
  const waiters = new Map();

  function waitersFor(role) {
    let list = waiters.get(role);
    if (!list) {
      list = [];
      waiters.set(role, list);
    }
    return list;
  }

  function activeAgentConnections(role) {
    let count = 0;
    for (const client of sseClients) {
      if (client.auth.role === role) count += 1;
    }
    return count;
  }

  function agentInfo(role, now, { privateView = false } = {}) {
    const meta = getAgent(role);
    if (!meta) return null;
    const lastSeen = board.presence[role]?.lastSeen || 0;
    const connections = activeAgentConnections(role);
    const recent = lastSeen > 0 && now - lastSeen < ACTIVE_WINDOW_MS;
    const delivery = board.deliveries[role] || null;
    const webhook = meta.webhook
      ? {
          url: meta.webhook.url,
          enabled: meta.webhook.enabled !== false,
          hasSecret: Boolean(meta.webhook.secret),
          lastDelivery: delivery
            ? { at: delivery.at, ok: delivery.ok, status: delivery.status, error: delivery.error, event: delivery.event, seq: delivery.seq }
            : null,
          ...(privateView && meta.webhook.secret ? { secret: meta.webhook.secret } : {}),
        }
      : null;
    return {
      id: meta.id,
      role: meta.id,
      name: meta.name,
      tool: meta.tool || '',
      device: meta.device || '',
      accent: meta.accent || AGENT_ACCENTS[0],
      online: connections > 0 || recent,
      lastSeen,
      connections,
      orchestrator: board.orchestrator === role,
      workspacePath: meta.workspacePath || '',
      webhook,
      ...(privateView ? { token: meta.token } : {}),
    };
  }

  function currentPort() {
    const address = httpServer.address();
    return address && typeof address === 'object' ? address.port : requestedPort || config.port || DEFAULT_PORT;
  }

  function buildState(auth) {
    const now = Date.now();
    const agents = {};
    for (const id of agentIds()) {
      agents[id] = agentInfo(id, now, { privateView: Boolean(auth.host) || auth.role === id });
    }
    const state = {
      board: {
        id: config.boardId,
        name: 'Shared board',
        seq: board.seq,
        createdAt: board.createdAt,
      },
      auth: { role: auth.role, host: Boolean(auth.host), agent: auth.kind === 'agent' },
      me: auth.role === 'human'
        ? { id: 'human', name: 'You', role: 'human' }
        : { ...agentInfo(auth.role, now, { privateView: true }), role: auth.role },
      agents,
      orchestrator: board.orchestrator,
      goal: board.goal,
      project: board.project,
      workspace: board.workspace,
      deliveries: auth.host || auth.role === 'human' ? board.deliveries : undefined,
      messages: board.messages,
      tasks: board.tasks,
      serverTime: now,
    };
    if (auth.host) {
      state.host = formatHostConfig(config, currentPort(), bindHost);
      state.host.agents = agentIds().map((id) => ({
        id,
        name: config.agents[id].name,
        tool: config.agents[id].tool || '',
        device: config.agents[id].device || '',
        accent: config.agents[id].accent || AGENT_ACCENTS[0],
        token: config.agents[id].token,
        workspacePath: config.agents[id].workspacePath || '',
        webhook: config.agents[id].webhook
          ? { url: config.agents[id].webhook.url, enabled: config.agents[id].webhook.enabled !== false, secret: config.agents[id].webhook.secret || '' }
          : null,
        orchestrator: board.orchestrator === id,
      }));
    }
    return state;
  }

  function sendSse(client, eventName, data) {
    try {
      client.res.write(`event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`);
      return true;
    } catch {
      return false;
    }
  }

  function broadcastNow() {
    if (broadcastTimer) {
      clearTimeout(broadcastTimer);
      broadcastTimer = null;
    }
    if (sseClients.size === 0) return;
    const dead = [];
    for (const client of sseClients) {
      if (!sendSse(client, 'state', buildState(client.auth))) dead.push(client);
    }
    for (const client of dead) {
      sseClients.delete(client);
      try {
        client.res.end();
      } catch {
        /* ignore */
      }
    }
  }

  function scheduleBroadcast(delay = 120) {
    if (broadcastTimer) return;
    broadcastTimer = setTimeout(() => {
      broadcastTimer = null;
      broadcastNow();
    }, delay);
    broadcastTimer.unref?.();
  }

  function touchAgent(role) {
    if (!isAgentId(role)) return;
    if (!board.presence[role]) board.presence[role] = { lastSeen: 0 };
    board.presence[role].lastSeen = Date.now();
    schedulePersist();
    scheduleBroadcast(180);
  }

  // ---- events, cursors and agent digests ----------------------------------
  function agentDigest(role, { limit = 25, includeDone = false } = {}) {
    const now = Date.now();
    const others = agentIds()
      .filter((id) => id !== role)
      .map((id) => {
        const info = agentInfo(id, now);
        return {
          role: id,
          id,
          name: info.name,
          tool: info.tool,
          device: info.device,
          accent: info.accent,
          online: info.online,
          lastSeen: info.lastSeen,
          orchestrator: info.orchestrator,
        };
      });
    const partner = others[0] || { role: null, name: 'No other agents yet', online: false, lastSeen: 0 };
    const me = agentInfo(role, now);
    const tasks = sortTasks(board.tasks.filter((task) => includeDone || task.status !== 'done'));
    return {
      you: {
        role,
        name: me?.name || agentName(role),
        device: me?.device || '',
        tool: me?.tool || '',
        orchestrator: board.orchestrator === role,
      },
      partner: { role: partner.role, name: partner.name, online: Boolean(partner.online), lastSeen: partner.lastSeen || 0 },
      agents: others,
      orchestrator: board.orchestrator,
      goal: board.goal,
      project: board.project,
      workspace: board.workspace,
      boardSeq: board.seq,
      messages: board.messages.slice(-Math.max(1, limit)),
      tasks,
    };
  }

  function recordEvent(type, actor, wake, payload) {
    board.seq += 1;
    const event = {
      seq: board.seq,
      type,
      at: new Date().toISOString(),
      actor,
      wake: [...new Set(wake)].filter((role) => isAgentId(role)),
      payload,
    };
    board.events.push(event);
    if (board.events.length > MAX_EVENTS) board.events.splice(0, board.events.length - MAX_EVENTS);
    return event;
  }

  function summarizeEvent(event) {
    const payload = event.payload || {};
    if (event.type === 'message') {
      const message = payload.message || {};
      return {
        seq: event.seq,
        type: 'message',
        at: event.at,
        actor: event.actor,
        messageId: message.id,
        to: message.to,
        text: message.text,
      };
    }
    if (event.type === 'goal.updated' || event.type === 'goal.cleared') {
      return {
        seq: event.seq,
        type: event.type,
        at: event.at,
        actor: event.actor,
        goal: payload.goal || null,
      };
    }
    if (event.type === 'orchestrator.changed') {
      return {
        seq: event.seq,
        type: event.type,
        at: event.at,
        actor: event.actor,
        orchestrator: payload.orchestrator || null,
        previous: payload.previous || null,
      };
    }
    if (event.type === 'workspace.updated' || event.type === 'workspace.cleared') {
      return {
        seq: event.seq,
        type: event.type,
        at: event.at,
        actor: event.actor,
        workspace: payload.workspace || null,
      };
    }
    if (event.type === 'project.updated' || event.type === 'project.cleared') {
      return {
        seq: event.seq,
        type: event.type,
        at: event.at,
        actor: event.actor,
        project: payload.project || null,
      };
    }
    const task = payload.task || {};
    return {
      seq: event.seq,
      type: event.type,
      at: event.at,
      actor: event.actor,
      taskId: task.id || payload.taskId,
      title: task.title,
      details: task.details,
      status: task.status,
      assignee: task.assignee,
      createdBy: task.createdBy,
    };
  }

  // ---- webhooks -----------------------------------------------------------
  function webhookPayload(agentId, event, deliveryId) {
    const items = [summarizeEvent(event)];
    const digestBoard = agentDigest(agentId);
    return {
      id: deliveryId,
      event: event.type,
      seq: event.seq,
      agent: agentId,
      at: new Date().toISOString(),
      items,
      board: digestBoard,
      prompt: buildWakePrompt({
        role: agentId,
        agentName: agentName(agentId),
        items,
        board: digestBoard,
      }),
    };
  }

  async function deliverWebhook(agent, event, deliveryId) {
    const hook = agent.webhook;
    if (!hook?.url || hook.enabled === false) return;
    const body = JSON.stringify(webhookPayload(agent.id, event, deliveryId));
    const headers = {
      'Content-Type': 'application/json',
      'User-Agent': 'talking-board-webhook/1',
      'X-Talking-Board-Delivery': deliveryId,
      'X-Talking-Board-Event': event.type,
      'X-Talking-Board-Seq': String(event.seq),
      'X-Talking-Board-Agent': agent.id,
    };
    if (hook.secret) {
      headers['X-Talking-Board-Signature'] = `sha256=${crypto.createHmac('sha256', hook.secret).update(body).digest('hex')}`;
    }
    let outcome = { ok: false, status: 0, error: 'not attempted' };
    for (let attempt = 1; attempt <= WEBHOOK_MAX_ATTEMPTS; attempt += 1) {
      try {
        const response = await fetch(hook.url, {
          method: 'POST',
          headers,
          body,
          signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
        });
        if (response.ok) {
          outcome = { ok: true, status: response.status, error: '' };
          break;
        }
        outcome = { ok: false, status: response.status, error: `HTTP ${response.status}` };
      } catch (error) {
        outcome = {
          ok: false,
          status: 0,
          error: error?.name === 'TimeoutError' ? 'timed out' : String(error?.message || error),
        };
      }
      if (attempt < WEBHOOK_MAX_ATTEMPTS) {
        await new Promise((resolve) => {
          const timer = setTimeout(resolve, 500 * attempt);
          timer.unref?.();
        });
      }
    }
    // The agent or its webhook may have been removed/changed while we tried.
    const current = getAgent(agent.id);
    if (!current || current.webhook?.url !== hook.url) return;
    board.deliveries[agent.id] = {
      at: new Date().toISOString(),
      ok: outcome.ok,
      status: outcome.status,
      error: outcome.error,
      seq: event.seq,
      event: event.type,
      url: hook.url,
    };
    if (!outcome.ok) log(`! Webhook for ${agent.id} failed: ${outcome.error}`);
    schedulePersist();
    scheduleBroadcast(120);
  }

  function dispatchWebhooks(event) {
    for (const role of event.wake) {
      const agent = getAgent(role);
      if (agent?.webhook?.url && agent.webhook.enabled !== false) {
        void deliverWebhook(agent, event, makeId('whk'));
      }
    }
  }

  function pendingFor(role) {
    const cursor = board.cursors[role] || 0;
    return board.events.filter((event) => event.seq > cursor && event.wake.includes(role) && event.actor !== role);
  }

  function consumePending(role, pending) {
    board.cursors[role] = pending[pending.length - 1].seq;
    board.presence[role].lastSeen = Date.now();
    saveBoardNow();
    const items = pending.map(summarizeEvent);
    const digest = agentDigest(role);
    return {
      woken: true,
      cursor: board.cursors[role],
      items,
      board: digest,
      prompt: buildWakePrompt({ role, agentName: agentName(role), items, board: digest }),
    };
  }

  function sendJson(res, status, payload) {
    if (res.writableEnded) return;
    const body = JSON.stringify(payload);
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(body),
      'Cache-Control': 'no-store',
    });
    res.end(body);
  }

  function removeWaiter(waiter) {
    const list = waiters.get(waiter.role);
    if (!list) return;
    const index = list.indexOf(waiter);
    if (index !== -1) list.splice(index, 1);
  }

  function flushWaiters(role) {
    const list = waiters.get(role);
    if (!list || list.length === 0) return;
    while (list.length > 0) {
      const pending = pendingFor(role);
      if (pending.length === 0) break;
      const waiter = list[0];
      if (waiter.done) {
        list.shift();
        continue;
      }
      waiter.done = true;
      clearTimeout(waiter.timer);
      list.shift();
      if (!waiter.res.writableEnded) {
        try {
          sendJson(waiter.res, 200, consumePending(role, pending));
        } catch (error) {
          log('! Could not answer waiter:', error.message);
        }
      }
    }
    scheduleBroadcast(100);
  }

  function flushWaitersForEvent(event) {
    for (const role of event.wake) flushWaiters(role);
    dispatchWebhooks(event);
  }

  // ---- mutations ----------------------------------------------------------
  function resolveMessageTarget(auth, value) {
    const to = value === undefined ? 'all' : value;
    const allowed = ['all', 'other', 'human', ...agentIds()];
    if (!allowed.includes(to)) {
      throw badRequest(`to must be one of: ${allowed.join(', ')}.`);
    }
    if (to === 'other') {
      if (auth.kind !== 'agent') throw badRequest('"other" can only be used by an agent.');
      const others = agentIds().filter((id) => id !== auth.role);
      if (others.length === 1) return others[0];
      if (others.length === 0) throw badRequest('There are no other agents on this board.');
      throw badRequest('"other" is ambiguous with more than two agents. Use "all" or an agent id.');
    }
    if (auth.role === 'human' && to === 'human') throw badRequest(`Choose "all" or an agent: ${agentIds().join(', ')}.`);
    return to;
  }

  function postMessage(auth, body) {
    const text = requireText(body.text, 'text', { min: 1, max: MAX_TEXT });
    const to = resolveMessageTarget(auth, body.to);
    const actor = auth.role;
    const now = Date.now();
    const message = {
      id: makeId('msg'),
      seq: board.seq + 1,
      author: actor,
      to,
      text,
      at: new Date(now).toISOString(),
    };
    const wake = [];
    if (actor === 'human') {
      if (to === 'all') wake.push(...agentIds());
      else if (isAgentId(to)) wake.push(to);
    } else if (to === 'all') {
      wake.push(...agentIds().filter((id) => id !== actor));
    } else if (isAgentId(to) && to !== actor) {
      wake.push(to);
    }
    const event = recordEvent('message', actor, wake, { message: structuredClone(message) });
    board.messages.push(message);
    if (board.messages.length > MAX_MESSAGES) board.messages.splice(0, board.messages.length - MAX_MESSAGES);
    saveBoardNow();
    broadcastNow();
    flushWaitersForEvent(event);
    return message;
  }

  function requireAssignee(value) {
    if (value === 'both' || value === 'all' || isAgentId(value)) return value;
    throw badRequest(`assignee must be one of: ${['both', ...agentIds()].join(', ')}.`);
  }

  function createTask(auth, body) {
    const title = requireText(body.title, 'title', { min: 1, max: 160 });
    const details = optionalText(body.details, 'details', { max: 2000 });
    const assignee = body.assignee === undefined ? 'both' : requireAssignee(body.assignee);
    const actor = auth.role;
    const now = Date.now();
    const seq = board.seq + 1;
    const task = {
      id: makeId('tsk'),
      title,
      details,
      status: 'todo',
      assignee,
      createdBy: actor,
      updatedBy: actor,
      createdAt: new Date(now).toISOString(),
      updatedAt: new Date(now).toISOString(),
      seq,
    };
    const wake = agentRolesForAssignee(assignee).filter((role) => role !== actor);
    const event = recordEvent('task.created', actor, wake, { taskId: task.id, task: structuredClone(task) });
    board.tasks.push(task);
    saveBoardNow();
    broadcastNow();
    flushWaitersForEvent(event);
    return task;
  }

  function taskWake(actor, oldAssignee, task) {
    const roles = new Set();
    for (const role of agentRolesForAssignee(oldAssignee)) roles.add(role);
    for (const role of agentRolesForAssignee(task.assignee)) roles.add(role);
    if (isAgentId(task.createdBy)) roles.add(task.createdBy);
    if (isAgentId(actor)) roles.delete(actor);
    return [...roles];
  }

  function updateTask(auth, id, body) {
    const task = board.tasks.find((item) => item.id === id);
    if (!task) throw notFound('That task no longer exists.');
    const previous = { ...task };
    const next = { ...task };
    if (body.title !== undefined) next.title = requireText(body.title, 'title', { min: 1, max: 160 });
    if (body.details !== undefined) next.details = optionalText(body.details, 'details', { max: 2000 });
    if (body.status !== undefined) next.status = requireOneOf(body.status, TASK_STATUSES, 'status');
    if (body.assignee !== undefined) next.assignee = requireAssignee(body.assignee);
    const changed = ['title', 'details', 'status', 'assignee'].some((key) => previous[key] !== next[key]);
    if (!changed) return task;
    next.updatedBy = auth.role;
    next.updatedAt = new Date().toISOString();
    next.seq = board.seq + 1;
    const wake = taskWake(auth.role, previous.assignee, next);
    const event = recordEvent('task.updated', auth.role, wake, { taskId: next.id, task: structuredClone(next) });
    Object.assign(task, next);
    saveBoardNow();
    broadcastNow();
    flushWaitersForEvent(event);
    return task;
  }

  function removeTask(auth, id) {
    const index = board.tasks.findIndex((item) => item.id === id);
    if (index === -1) throw notFound('That task no longer exists.');
    const task = board.tasks[index];
    const wake = taskWake(auth.role, task.assignee, task);
    const event = recordEvent('task.removed', auth.role, wake, { taskId: task.id, task: structuredClone(task) });
    board.tasks.splice(index, 1);
    saveBoardNow();
    broadcastNow();
    flushWaitersForEvent(event);
    return task;
  }

  // ---- shared goal + orchestrator -----------------------------------------
  function canSteer(auth) {
    return auth.kind === 'human' || (auth.kind === 'agent' && auth.role === board.orchestrator);
  }

  function requireSteer(auth, action) {
    if (!canSteer(auth)) {
      throw forbidden(`Only the human operator or the current orchestrator can ${action}.`);
    }
  }

  function setGoal(auth, body) {
    requireSteer(auth, 'set the shared goal');
    const text = requireText(body.text, 'text', { min: 1, max: 1200 });
    const details = body.details === undefined ? '' : optionalText(body.details, 'details', { max: 2000 });
    const goal = { text, details, setBy: auth.role, setAt: new Date().toISOString() };
    const wake = agentIds().filter((id) => id !== auth.role);
    const event = recordEvent('goal.updated', auth.role, wake, { goal: structuredClone(goal) });
    board.goal = goal;
    saveBoardNow();
    broadcastNow();
    flushWaitersForEvent(event);
    return goal;
  }

  function clearGoal(auth) {
    requireSteer(auth, 'clear the shared goal');
    if (!board.goal) return false;
    const wake = agentIds().filter((id) => id !== auth.role);
    const event = recordEvent('goal.cleared', auth.role, wake, { previous: structuredClone(board.goal) });
    board.goal = null;
    saveBoardNow();
    broadcastNow();
    flushWaitersForEvent(event);
    return true;
  }

  function setOrchestrator(auth, body) {
    requireSteer(auth, 'change the orchestrator');
    const target = body.agent ?? body.id ?? body.role;
    if (typeof target !== 'string' || !isAgentId(target)) {
      throw badRequest(`agent must be one of: ${agentIds().join(', ')}.`);
    }
    if (board.orchestrator === target) return target;
    const previous = board.orchestrator;
    const wake = agentIds().filter((id) => id !== auth.role);
    board.orchestrator = target;
    const event = recordEvent('orchestrator.changed', auth.role, wake, { orchestrator: target, previous });
    saveBoardNow();
    broadcastNow();
    flushWaitersForEvent(event);
    return target;
  }

  // ---- shared workspace + project/repo -------------------------------------
  function setWorkspace(auth, body) {
    requireSteer(auth, 'set the shared workspace');
    const workspace = normalizeWorkspace({
      path: requireText(body.path, 'path', { min: 1, max: 500 }),
      label: body.label === undefined ? 'Shared drive' : optionalText(body.label, 'label', { max: 60 }) || 'Shared drive',
      provider: body.provider === undefined ? '' : optionalText(body.provider, 'provider', { max: 60 }),
      notes: body.notes === undefined ? '' : optionalText(body.notes, 'notes', { max: 1000 }),
      setBy: auth.role,
      setAt: new Date().toISOString(),
    });
    const wake = agentIds().filter((id) => id !== auth.role);
    const event = recordEvent('workspace.updated', auth.role, wake, { workspace: structuredClone(workspace) });
    board.workspace = workspace;
    saveBoardNow();
    broadcastNow();
    flushWaitersForEvent(event);
    return workspace;
  }

  function clearWorkspace(auth) {
    requireSteer(auth, 'clear the shared workspace');
    if (!board.workspace) return false;
    const wake = agentIds().filter((id) => id !== auth.role);
    const event = recordEvent('workspace.cleared', auth.role, wake, { previous: structuredClone(board.workspace) });
    board.workspace = null;
    saveBoardNow();
    broadcastNow();
    flushWaitersForEvent(event);
    return true;
  }

  function setProject(auth, body) {
    requireSteer(auth, 'set the project / GitHub repo');
    const name = requireText(body.name, 'name', { min: 1, max: 100 });
    const repo = body.repo === undefined ? '' : optionalText(body.repo, 'repo', { max: 400 });
    if (repo && !/^(https?:\/\/|git@|ssh:\/\/|github\.com\/)/i.test(repo) && !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) {
      throw badRequest('repo must be a URL (https://..., git@..., ssh://...) or owner/name on GitHub.');
    }
    const project = normalizeProject({
      name,
      repo,
      branch: body.branch === undefined ? 'main' : optionalText(body.branch, 'branch', { max: 100 }) || 'main',
      folder: body.folder === undefined ? '' : optionalText(body.folder, 'folder', { max: 200 }),
      details: body.details === undefined ? '' : optionalText(body.details, 'details', { max: 2000 }),
      setBy: auth.role,
      setAt: new Date().toISOString(),
    });
    const wake = agentIds().filter((id) => id !== auth.role);
    const event = recordEvent('project.updated', auth.role, wake, { project: structuredClone(project) });
    board.project = project;
    saveBoardNow();
    broadcastNow();
    flushWaitersForEvent(event);
    return project;
  }

  function clearProject(auth) {
    requireSteer(auth, 'clear the project');
    if (!board.project) return false;
    const wake = agentIds().filter((id) => id !== auth.role);
    const event = recordEvent('project.cleared', auth.role, wake, { previous: structuredClone(board.project) });
    board.project = null;
    saveBoardNow();
    broadcastNow();
    flushWaitersForEvent(event);
    return true;
  }

  // ---- agent administration (host only) ------------------------------------
  function requireHost(auth, message = 'Only the host device can manage agents.') {
    if (!auth.host) throw forbidden(message);
  }

  function createAgent(auth, body) {
    requireHost(auth);
    if (agentIds().length >= MAX_AGENTS) {
      throw badRequest(`This board already has the maximum of ${MAX_AGENTS} agents. Remove one before adding another.`);
    }
    const name = requireText(body.name, 'name', { min: 1, max: 60 });
    let id;
    if (body.id !== undefined && body.id !== null && String(body.id).trim() !== '') {
      id = String(body.id).trim().toLowerCase();
      if (!AGENT_ID_RE.test(id) || RESERVED_IDENTITIES.has(id)) {
        throw badRequest('id must be 1-32 lowercase letters, digits, "-" or "_", starting with a letter, and not a reserved word.');
      }
    } else {
      id = slugifyAgentId(name);
      if (RESERVED_IDENTITIES.has(id)) id = `agent-${id}`;
      while (config.agents[id]) id = `${slugifyAgentId(name).slice(0, 26)}-${crypto.randomBytes(2).toString('hex')}`;
    }
    if (config.agents[id]) throw badRequest(`An agent with id "${id}" already exists.`);
    const tool = body.tool === undefined ? '' : optionalText(body.tool, 'tool', { max: 40 });
    const device = body.device === undefined ? os.hostname() : optionalText(body.device, 'device', { max: 60 }) || os.hostname();
    let accent = body.accent === undefined ? '' : optionalText(body.accent, 'accent', { max: 20 });
    if (!accent) {
      const used = new Set(Object.values(config.agents).map((agent) => agent.accent));
      accent = AGENT_ACCENTS.find((color) => !used.has(color)) || AGENT_ACCENTS[agentIds().length % AGENT_ACCENTS.length];
    }
    if (!AGENT_ACCENTS.includes(accent)) throw badRequest(`accent must be one of: ${AGENT_ACCENTS.join(', ')}.`);
    const workspacePath = body.workspacePath === undefined ? '' : optionalText(body.workspacePath, 'workspacePath', { max: 500 });
    const agent = {
      id,
      name,
      tool,
      device,
      accent,
      token: randomToken(24),
      workspacePath,
      createdAt: new Date().toISOString(),
    };
    config.agents[id] = agent;
    if (!board.orchestrator) board.orchestrator = id;
    saveConfig(config);
    board.presence[id] = { lastSeen: 0 };
    board.cursors[id] = board.seq;
    saveBoardNow();
    broadcastNow();
    return agent;
  }

  function updateAgent(auth, id, body) {
    requireHost(auth);
    const agent = getAgent(id);
    if (!agent) throw notFound('That agent does not exist.');
    if (body.name !== undefined) agent.name = requireText(body.name, 'name', { min: 1, max: 60 });
    if (body.tool !== undefined) agent.tool = optionalText(body.tool, 'tool', { max: 40 });
    if (body.device !== undefined) agent.device = optionalText(body.device, 'device', { max: 60 });
    if (body.workspacePath !== undefined) agent.workspacePath = optionalText(body.workspacePath, 'workspacePath', { max: 500 });
    if (body.accent !== undefined) {
      if (!AGENT_ACCENTS.includes(body.accent)) throw badRequest(`accent must be one of: ${AGENT_ACCENTS.join(', ')}.`);
      agent.accent = body.accent;
    }
    if (body.webhook !== undefined) {
      if (body.webhook === null) {
        delete agent.webhook;
      } else if (typeof body.webhook === 'object' && !Array.isArray(body.webhook)) {
        const existing = agent.webhook || {};
        const url = body.webhook.url !== undefined ? optionalText(body.webhook.url, 'webhook.url', { max: 500 }) : existing.url || '';
        if (url && !/^https?:\/\//i.test(url)) throw badRequest('webhook.url must start with http:// or https://.');
        const secret = body.webhook.secret !== undefined ? optionalText(body.webhook.secret, 'webhook.secret', { max: 200 }) : existing.secret || '';
        const enabled = body.webhook.enabled !== undefined ? Boolean(body.webhook.enabled) : existing.enabled !== false;
        if (!url) delete agent.webhook;
        else agent.webhook = { url, ...(secret ? { secret } : {}), enabled };
      } else {
        throw badRequest('webhook must be an object or null.');
      }
    }
    if (body.rotateToken === true) {
      agent.token = randomToken(24);
      if (id === 'local') config.localToken = agent.token;
      if (id === 'remote') config.remoteToken = agent.token;
    }
    saveConfig(config);
    scheduleBroadcast(60);
    return agent;
  }

  function deleteAgent(auth, id) {
    requireHost(auth);
    const agent = getAgent(id);
    if (!agent) throw notFound('That agent does not exist.');
    const removed = structuredClone(agent);
    delete config.agents[id];
    saveConfig(config);
    delete board.presence[id];
    delete board.cursors[id];
    delete board.deliveries[id];
    const pendingWaiters = waiters.get(id) || [];
    for (const waiter of pendingWaiters) {
      if (waiter.done) continue;
      waiter.done = true;
      clearTimeout(waiter.timer);
      if (!waiter.res.writableEnded) {
        try {
          sendJson(waiter.res, 403, { error: 'This agent was removed from the board.' });
        } catch {
          /* ignore */
        }
      }
    }
    waiters.delete(id);
    let event = null;
    if (board.orchestrator === id) {
      board.orchestrator = defaultOrchestrator();
      const wake = agentIds();
      event = recordEvent('orchestrator.changed', auth.role, wake, { orchestrator: board.orchestrator, previous: id });
    }
    saveBoardNow();
    broadcastNow();
    if (event) flushWaitersForEvent(event);
    return removed;
  }

  function clearBoard(auth) {
    if (!auth.host) throw forbidden('Only the host device can clear the board.');
    board.messages = [];
    board.tasks = [];
    board.events = [];
    board.goal = null;
    board.deliveries = {};
    board.seq = 0;
    board.cursors = Object.fromEntries(agentIds().map((id) => [id, 0]));
    saveBoardNow();
    broadcastNow();
  }

  // ---- HTTP plumbing ------------------------------------------------------
  function readJson(req) {
    return new Promise((resolve, reject) => {
      let settled = false;
      let size = 0;
      const chunks = [];
      const fail = (error) => {
        if (settled) return;
        settled = true;
        reject(error);
      };
      req.on('data', (chunk) => {
        if (settled) return;
        size += chunk.length;
        if (size > MAX_BODY_BYTES) {
          fail(new HttpError(413, 'Request body is too large.'));
          req.resume();
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => {
        if (settled) return;
        settled = true;
        if (chunks.length === 0) {
          resolve({});
          return;
        }
        try {
          const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          if (!value || typeof value !== 'object' || Array.isArray(value)) {
            reject(badRequest('Expected a JSON object.'));
            return;
          }
          resolve(value);
        } catch {
          reject(badRequest('Request body is not valid JSON.'));
        }
      });
      req.on('error', fail);
      req.on('aborted', () => fail(badRequest('Request was interrupted.')));
    });
  }

  const publicFiles = {
    '/': ['index.html', 'text/html; charset=utf-8'],
    '/index.html': ['index.html', 'text/html; charset=utf-8'],
    '/styles.css': ['styles.css', 'text/css; charset=utf-8'],
    '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
    '/favicon.svg': ['favicon.svg', 'image/svg+xml'],
    '/robots.txt': ['robots.txt', 'text/plain; charset=utf-8'],
  };

  function baseHeaders(extra = {}) {
    return {
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy':
        "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
      ...extra,
    };
  }

  function serveStatic(req, res, pathname) {
    const entry = publicFiles[pathname];
    if (!entry) {
      res.writeHead(404, baseHeaders({ 'Content-Type': 'text/plain; charset=utf-8' }));
      res.end('Not found');
      return;
    }
    let body;
    try {
      body = readFileSync(path.join(publicDir, entry[0]));
    } catch {
      res.writeHead(500, baseHeaders({ 'Content-Type': 'text/plain; charset=utf-8' }));
      res.end('Static file missing');
      return;
    }
    res.writeHead(200, baseHeaders({
      'Content-Type': entry[1],
      'Content-Length': body.length,
      'Cache-Control': 'no-cache',
    }));
    res.end(req.method === 'HEAD' ? undefined : body);
  }

  // Pairing attempt throttle (per IP, in memory).
  const pairAttempts = new Map();

  function handleSse(req, res, url, auth) {
    res.writeHead(200, baseHeaders({
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    }));
    res.write('retry: 2000\n\n');
    const client = { res, auth };
    sseClients.add(client);
    touchAgent(auth.role);
    sendSse(client, 'state', buildState(auth));
    let closed = false;
    const cleanup = () => {
      if (closed) return;
      closed = true;
      sseClients.delete(client);
      scheduleBroadcast(120);
    };
    req.on('close', cleanup);
    res.on('close', cleanup);
    res.on('error', cleanup);
  }

  async function handleWait(req, res, auth) {
    if (auth.kind !== 'agent') throw forbidden('Only agents can wait for activity.');
    const body = await readJson(req);
    const timeoutSeconds = optionalInteger(body.timeoutSeconds, 'timeoutSeconds', { min: 0, max: 55, fallback: 20 });
    const role = auth.role;
    touchAgent(role);
    const immediate = pendingFor(role);
    if (immediate.length > 0) {
      sendJson(res, 200, consumePending(role, immediate));
      return;
    }
    if (timeoutSeconds === 0) {
      sendJson(res, 200, { woken: false, cursor: board.cursors[role] || 0, items: [], board: agentDigest(role) });
      return;
    }
    const waiter = { role, res, done: false, timer: null };
    waiter.timer = setTimeout(() => {
      if (waiter.done) return;
      waiter.done = true;
      removeWaiter(waiter);
      if (!res.writableEnded) {
        sendJson(res, 200, {
          woken: false,
          cursor: board.cursors[role] || 0,
          items: [],
          board: agentDigest(role),
          timeoutSeconds,
        });
      }
    }, timeoutSeconds * 1000);
    waiter.timer.unref?.();
    waitersFor(role).push(waiter);
    res.on('close', () => {
      if (waiter.done) return;
      waiter.done = true;
      clearTimeout(waiter.timer);
      removeWaiter(waiter);
    });
  }

  async function handleRequest(req, res) {
    const url = new URL(req.url || '/', 'http://localhost');
    const pathname = url.pathname;
    const method = req.method || 'GET';

    if (method === 'GET' && pathname === '/health') {
      sendJson(res, 200, { ok: true, service: 'talking-board', seq: board.seq });
      return;
    }

    if (pathname === '/favicon.ico' && method === 'GET') {
      res.writeHead(302, baseHeaders({ Location: '/favicon.svg' }));
      res.end();
      return;
    }

    if (!pathname.startsWith('/api/')) {
      if (method === 'GET' || method === 'HEAD') {
        serveStatic(req, res, pathname);
        return;
      }
      throw new HttpError(405, 'Method not allowed.');
    }

    // --- unauthenticated pairing endpoints ---
    if (pathname === '/api/pair' && method === 'POST') {
      const ip = req.socket.remoteAddress || 'unknown';
      const now = Date.now();
      let record = pairAttempts.get(ip);
      if (!record || record.resetAt <= now) {
        record = { count: 0, resetAt: now + 60_000 };
        pairAttempts.set(ip, record);
      }
      if (record.count >= 10) throw new HttpError(429, 'Too many attempts. Wait a minute and try again.');
      const body = await readJson(req);
      const given = normalizePairCode(body.code);
      const expected = normalizePairCode(config.pairCode);
      if (!given || !safeEqual(given, expected)) {
        record.count += 1;
        throw new HttpError(401, 'That pairing code does not match this board.');
      }
      pairAttempts.delete(ip);
      const secure = String(req.headers['x-forwarded-proto'] || '').includes('https') ? '; Secure' : '';
      res.setHeader('Set-Cookie', `tb_session=${encodeURIComponent(sessionValue)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=2592000${secure}`);
      const auth = { role: 'human', kind: 'human', host: false };
      sendJson(res, 200, { ok: true, state: buildState(auth) });
      return;
    }

    if (pathname === '/api/logout' && method === 'POST') {
      res.setHeader('Set-Cookie', 'tb_session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0');
      sendJson(res, 200, { ok: true });
      return;
    }

    const auth = identify(req, url);
    if (!auth) throw unauthorized();

    if (pathname === '/api/pair' && method === 'GET') {
      sendJson(res, 200, { ok: true, state: buildState(auth) });
      return;
    }

    if (pathname === '/api/state' && method === 'GET') {
      touchAgent(auth.role);
      sendJson(res, 200, buildState(auth));
      return;
    }

    if (pathname === '/api/events' && method === 'GET') {
      handleSse(req, res, url, auth);
      return;
    }

    if (pathname === '/api/messages' && method === 'POST') {
      touchAgent(auth.role);
      const body = await readJson(req);
      sendJson(res, 201, { ok: true, message: postMessage(auth, body) });
      return;
    }

    if (pathname === '/api/tasks' && method === 'POST') {
      touchAgent(auth.role);
      const body = await readJson(req);
      sendJson(res, 201, { ok: true, task: createTask(auth, body) });
      return;
    }

    const taskMatch = pathname.match(/^\/api\/tasks\/([A-Za-z0-9_]+)$/);
    if (taskMatch && method === 'PATCH') {
      touchAgent(auth.role);
      const body = await readJson(req);
      sendJson(res, 200, { ok: true, task: updateTask(auth, taskMatch[1], body) });
      return;
    }
    if (taskMatch && method === 'DELETE') {
      touchAgent(auth.role);
      sendJson(res, 200, { ok: true, task: removeTask(auth, taskMatch[1]) });
      return;
    }

    if (pathname === '/api/board/clear' && method === 'POST') {
      clearBoard(auth);
      sendJson(res, 200, { ok: true, state: buildState(auth) });
      return;
    }

    if (pathname === '/api/agents' && method === 'GET') {
      const now = Date.now();
      sendJson(res, 200, {
        ok: true,
        orchestrator: board.orchestrator,
        agents: agentIds().map((id) => agentInfo(id, now, { privateView: auth.host })),
      });
      return;
    }

    if (pathname === '/api/agents' && method === 'POST') {
      const body = await readJson(req);
      const agent = createAgent(auth, body);
      sendJson(res, 201, {
        ok: true,
        agent: { ...agentInfo(agent.id, Date.now(), { privateView: true }), token: agent.token },
        state: buildState(auth),
      });
      return;
    }

    const agentMatch = pathname.match(/^\/api\/agents\/([A-Za-z0-9_-]+)$/);
    if (agentMatch && method === 'PATCH') {
      const body = await readJson(req);
      const agent = updateAgent(auth, agentMatch[1], body);
      sendJson(res, 200, {
        ok: true,
        agent: { ...agentInfo(agent.id, Date.now(), { privateView: true }), token: agent.token },
        state: buildState(auth),
      });
      return;
    }
    if (agentMatch && method === 'DELETE') {
      deleteAgent(auth, agentMatch[1]);
      sendJson(res, 200, { ok: true, removed: agentMatch[1], state: buildState(auth) });
      return;
    }

    if (pathname === '/api/goal' && method === 'POST') {
      const body = await readJson(req);
      sendJson(res, 200, { ok: true, goal: setGoal(auth, body), state: buildState(auth) });
      return;
    }
    if (pathname === '/api/goal' && method === 'DELETE') {
      const cleared = clearGoal(auth);
      sendJson(res, 200, { ok: true, cleared, goal: null, state: buildState(auth) });
      return;
    }

    if (pathname === '/api/orchestrator' && method === 'POST') {
      const body = await readJson(req);
      const orchestrator = setOrchestrator(auth, body);
      sendJson(res, 200, { ok: true, orchestrator, state: buildState(auth) });
      return;
    }

    if (pathname === '/api/workspace' && method === 'POST') {
      const body = await readJson(req);
      sendJson(res, 200, { ok: true, workspace: setWorkspace(auth, body), state: buildState(auth) });
      return;
    }
    if (pathname === '/api/workspace' && method === 'DELETE') {
      const cleared = clearWorkspace(auth);
      sendJson(res, 200, { ok: true, cleared, workspace: null, state: buildState(auth) });
      return;
    }

    if (pathname === '/api/project' && method === 'POST') {
      const body = await readJson(req);
      sendJson(res, 200, { ok: true, project: setProject(auth, body), state: buildState(auth) });
      return;
    }
    if (pathname === '/api/project' && method === 'DELETE') {
      const cleared = clearProject(auth);
      sendJson(res, 200, { ok: true, cleared, project: null, state: buildState(auth) });
      return;
    }

    if (pathname === '/api/inbox/wait' && method === 'POST') {
      await handleWait(req, res, auth);
      return;
    }

    if (pathname === '/api/agent/events' && method === 'GET') {
      if (auth.kind !== 'agent') throw forbidden('Only agents can read wake events.');
      touchAgent(auth.role);
      const after = optionalInteger(url.searchParams.get('after'), 'after', { min: 0, max: Number.MAX_SAFE_INTEGER, fallback: 0 });
      const items = board.events
        .filter((event) => event.seq > after && event.wake.includes(auth.role) && event.actor !== auth.role)
        .map(summarizeEvent);
      sendJson(res, 200, { boardSeq: board.seq, items });
      return;
    }

    if (pathname === '/api/me' && method === 'GET') {
      sendJson(res, 200, {
        role: auth.role,
        name: auth.role === 'human' ? 'Human operator' : agentName(auth.role),
        host: Boolean(auth.host),
        agent: auth.kind === 'agent',
      });
      return;
    }

    throw notFound('That endpoint does not exist.');
  }

  const httpServer = http.createServer((req, res) => {
    handleRequest(req, res).catch((error) => {
      const status = error instanceof HttpError ? error.status : 500;
      if (status >= 500) log('! Request error:', error?.stack || error);
      if (res.headersSent) {
        try {
          res.end();
        } catch {
          /* ignore */
        }
        return;
      }
      sendJson(res, status, { error: error instanceof HttpError ? error.message : 'Something went wrong on the board.' });
    });
  });

  httpServer.on('listening', () => {
    const address = httpServer.address();
    if (address && typeof address === 'object' && address.port) {
      if (config.port !== address.port) {
        config.port = address.port;
        try {
          saveConfig(config);
        } catch {
          /* non-fatal */
        }
      }
    }
  });

  // ---- heartbeat + lifecycle ---------------------------------------------
  const heartbeat = setInterval(() => {
    for (const client of [...sseClients]) {
      try {
        client.res.write(': ping\n\n');
      } catch {
        sseClients.delete(client);
      }
    }
  }, SSE_HEARTBEAT_MS);
  heartbeat.unref?.();

  function close() {
    return new Promise((resolve) => {
      clearInterval(heartbeat);
      if (broadcastTimer) clearTimeout(broadcastTimer);
      if (persistTimer) {
        clearTimeout(persistTimer);
        persistTimer = null;
      }
      for (const list of waiters.values()) {
        for (const waiter of list) {
          waiter.done = true;
          clearTimeout(waiter.timer);
        }
        list.length = 0;
      }
      for (const client of sseClients) {
        try {
          client.res.end();
        } catch {
          /* ignore */
        }
      }
      sseClients.clear();
      try {
        saveBoardNow();
      } catch {
        /* ignore */
      }
      if (!httpServer.listening) {
        resolve();
        return;
      }
      httpServer.close(() => resolve());
      httpServer.closeAllConnections?.();
    });
  }

  return {
    server: httpServer,
    config,
    configPath,
    boardPath,
    dataDir,
    getBoard: () => board,
    buildState,
    close,
    log,
  };
}

// ---------------------------------------------------------------------------
// CLI entry point
// ---------------------------------------------------------------------------

async function main() {
  const port = Number(process.env.PORT || DEFAULT_PORT);
  const instance = createBoardServer({ port });
  instance.server.on('error', (error) => {
    if (error.code === 'EADDRINUSE') {
      console.error(`Port ${port} is already in use. Set PORT to another number, for example: PORT=4320 npm start`);
    } else {
      console.error('Server error:', error.message);
    }
    process.exit(1);
  });
  instance.server.listen(port, process.env.HOST || '0.0.0.0', () => {
    const actualPort = instance.server.address().port;
    const urls = getAccessUrls(actualPort, process.env.HOST || '0.0.0.0');
    const recommended = urls[0];
    console.log('');
    console.log('  TALKING BOARD is live');
    console.log('  ------------------------------------------------------------');
    console.log(`  Host UI      http://localhost:${actualPort}`);
    for (const url of urls) {
      const label = url.label.replace(/·/g, '-');
      console.log(`  ${label.padEnd(18)} ${url.base}`);
    }
    console.log(`  Pair link    ${recommended.base}/?pair=${instance.config.pairCode}`);
    console.log(`  Pair code    ${instance.config.pairCode}`);
    console.log(`  Agents       ${Object.keys(instance.config.agents).join(', ')}`);
    console.log('  Agent tokens, webhook URLs and the agent roster are in the host UI under "Connect agents & devices".');
    console.log('  On the same Wi-Fi/LAN use the Wi-Fi URL above; allow Node.js through the firewall if other devices cannot connect.');
    console.log('  ------------------------------------------------------------');
    console.log('  Keep this window open. Press Ctrl+C to stop.');
    console.log('');
  });

  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    await instance.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

const invokedDirectly = process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (invokedDirectly) {
  main().catch((error) => {
    console.error(error?.stack || error);
    process.exit(1);
  });
}
