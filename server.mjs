#!/usr/bin/env node
/**
 * Talking Board — shared message + task board for two agents on two devices.
 * Zero dependencies. Runs on Node 20+.
 *
 * Run:   node server.mjs
 * Data:  ./data/config.json (tokens, pairing code) and ./data/board.json
 */
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = __dirname;

export const DEFAULT_PORT = 4317;
export const ROLE_NAMES = {
  local: 'Local Agent',
  remote: 'Remote Agent',
  human: 'Human operator',
};

const ACTIVE_WINDOW_MS = 60_000;
const MAX_MESSAGES = 1000;
const MAX_EVENTS = 1000;
const MAX_TEXT = 4000;
const MAX_BODY_BYTES = 64 * 1024;
const TASK_STATUSES = ['todo', 'doing', 'blocked', 'done'];
const TASK_ASSIGNEES = ['local', 'remote', 'both'];
const MESSAGE_TARGETS = ['all', 'local', 'remote', 'human', 'other'];
const SSE_HEARTBEAT_MS = 20_000;

const AGENT_META = {
  local: { id: 'local', name: 'Local Agent', device: 'This device', accent: 'orange' },
  remote: { id: 'remote', name: 'Remote Agent', device: 'Paired device', accent: 'teal' },
};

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

function writeJsonAtomic(filePath, value) {
  const json = `${JSON.stringify(value, null, 2)}\n`;
  const tmp = `${filePath}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, json, 'utf8');
    renameSync(tmp, filePath);
  } catch {
    // Windows can refuse a rename over a file another process has open briefly.
    writeFileSync(filePath, json, 'utf8');
  }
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
  if (/wi-?fi|wlan|wireless/i.test(name)) return /^wi-?fi$/i.test(name.trim()) ? 'Wi-Fi' : `Wi-Fi · ${name}`;
  if (/ethernet|eth\d|en\d/i.test(name)) return /^ethernet$/i.test(name.trim()) ? 'Ethernet' : `Network · ${name}`;
  if (/nord|vpn|warp|tun\d|tap\d/i.test(name)) return `VPN · ${name}`;
  return `Network · ${name}`;
}

function interfaceRank(label) {
  if (label.startsWith('Wi-Fi') || label.startsWith('Network')) return 0;
  if (label.startsWith('Tailscale')) return 1;
  return 2;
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

function agentRolesForAssignee(assignee) {
  if (assignee === 'both') return ['local', 'remote'];
  if (assignee === 'local' || assignee === 'remote') return [assignee];
  return [];
}

function roleLabel(role) {
  return ROLE_NAMES[role] || role;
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
      if (changed) saveConfig(parsed);
      return parsed;
    }
    const fresh = {
      version: 1,
      boardId: randomToken(6),
      localToken: randomToken(24),
      remoteToken: randomToken(24),
      pairCode: makePairCode(),
      sessionSecret: randomToken(24),
      port: requestedPort && requestedPort > 0 ? requestedPort : DEFAULT_PORT,
      createdAt: new Date().toISOString(),
    };
    saveConfig(fresh);
    return fresh;
  }

  const config = loadConfig();
  const sessionValue = crypto.createHmac('sha256', config.sessionSecret).update('talking-board-session-v1').digest('base64url');

  // ---- board state --------------------------------------------------------
  function freshBoard() {
    return {
      version: 1,
      createdAt: new Date().toISOString(),
      seq: 0,
      messages: [],
      tasks: [],
      events: [],
      cursors: { local: 0, remote: 0 },
      presence: { local: { lastSeen: 0 }, remote: { lastSeen: 0 } },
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
      board.cursors = {
        local: Number(raw.cursors?.local) || 0,
        remote: Number(raw.cursors?.remote) || 0,
      };
      board.presence = {
        local: { lastSeen: Number(raw.presence?.local?.lastSeen) || 0 },
        remote: { lastSeen: Number(raw.presence?.remote?.lastSeen) || 0 },
      };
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
      if (safeEqual(token, config.localToken)) return { role: 'local', kind: 'agent', host: false };
      if (safeEqual(token, config.remoteToken)) return { role: 'remote', kind: 'agent', host: false };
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
  const waiters = new Map([
    ['local', []],
    ['remote', []],
  ]);

  function activeAgentConnections(role) {
    let count = 0;
    for (const client of sseClients) {
      if (client.auth.role === role) count += 1;
    }
    return count;
  }

  function agentInfo(role, now) {
    const meta = AGENT_META[role];
    const lastSeen = board.presence[role]?.lastSeen || 0;
    const connections = activeAgentConnections(role);
    const recent = lastSeen > 0 && now - lastSeen < ACTIVE_WINDOW_MS;
    return { ...meta, online: connections > 0 || recent, lastSeen, connections };
  }

  function currentPort() {
    const address = httpServer.address();
    return address && typeof address === 'object' ? address.port : requestedPort || config.port || DEFAULT_PORT;
  }

  function buildState(auth) {
    const now = Date.now();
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
        : { ...agentInfo(auth.role, now), role: auth.role },
      agents: {
        local: agentInfo('local', now),
        remote: agentInfo('remote', now),
      },
      messages: board.messages,
      tasks: board.tasks,
      serverTime: now,
    };
    if (auth.host) {
      state.host = formatHostConfig(config, currentPort(), bindHost);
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
    if (role !== 'local' && role !== 'remote') return;
    board.presence[role].lastSeen = Date.now();
    schedulePersist();
    scheduleBroadcast(180);
  }

  // ---- events, cursors and agent digests ----------------------------------
  function agentDigest(role, { limit = 25, includeDone = false } = {}) {
    const now = Date.now();
    const other = role === 'local' ? 'remote' : 'local';
    const partner = agentInfo(other, now);
    const tasks = sortTasks(board.tasks.filter((task) => includeDone || task.status !== 'done'));
    return {
      you: { role, name: ROLE_NAMES[role], device: AGENT_META[role].device },
      partner: { role: other, name: partner.name, online: partner.online, lastSeen: partner.lastSeen },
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
      wake: [...new Set(wake)].filter((role) => role === 'local' || role === 'remote'),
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

  function pendingFor(role) {
    const cursor = board.cursors[role] || 0;
    return board.events.filter((event) => event.seq > cursor && event.wake.includes(role) && event.actor !== role);
  }

  function consumePending(role, pending) {
    board.cursors[role] = pending[pending.length - 1].seq;
    board.presence[role].lastSeen = Date.now();
    saveBoardNow();
    return {
      woken: true,
      cursor: board.cursors[role],
      items: pending.map(summarizeEvent),
      board: agentDigest(role),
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
  }

  // ---- mutations ----------------------------------------------------------
  function resolveMessageTarget(auth, value) {
    const to = value === undefined ? 'all' : value;
    requireOneOf(to, MESSAGE_TARGETS, 'to');
    if (to === 'other') {
      if (auth.role !== 'local' && auth.role !== 'remote') throw badRequest('"other" can only be used by an agent.');
      return auth.role === 'local' ? 'remote' : 'local';
    }
    if (auth.role === 'human' && to === 'human') throw badRequest('Choose "all", "local" or "remote".');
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
      if (to === 'all' || to === 'local') wake.push('local');
      if (to === 'all' || to === 'remote') wake.push('remote');
    } else if (to === 'all') {
      wake.push(actor === 'local' ? 'remote' : 'local');
    } else if (to === 'local' || to === 'remote') {
      if (to !== actor) wake.push(to);
    }
    const event = recordEvent('message', actor, wake, { message: structuredClone(message) });
    board.messages.push(message);
    if (board.messages.length > MAX_MESSAGES) board.messages.splice(0, board.messages.length - MAX_MESSAGES);
    saveBoardNow();
    broadcastNow();
    flushWaitersForEvent(event);
    return message;
  }

  function createTask(auth, body) {
    const title = requireText(body.title, 'title', { min: 1, max: 160 });
    const details = optionalText(body.details, 'details', { max: 2000 });
    const assignee = body.assignee === undefined ? 'both' : requireOneOf(body.assignee, TASK_ASSIGNEES, 'assignee');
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
    if (task.createdBy === 'local' || task.createdBy === 'remote') roles.add(task.createdBy);
    if (actor === 'local' || actor === 'remote') roles.delete(actor);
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
    if (body.assignee !== undefined) next.assignee = requireOneOf(body.assignee, TASK_ASSIGNEES, 'assignee');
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

  function clearBoard(auth) {
    if (!auth.host) throw forbidden('Only the host device can clear the board.');
    board.messages = [];
    board.tasks = [];
    board.events = [];
    board.seq = 0;
    board.cursors = { local: 0, remote: 0 };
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
    waiters.get(role).push(waiter);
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
      sendJson(res, 200, { role: auth.role, name: roleLabel(auth.role), host: Boolean(auth.host), agent: auth.kind === 'agent' });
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
    console.log('  Remote token is shown in the host UI under "Connect a device".');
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
