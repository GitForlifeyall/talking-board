/**
 * Shared Talking Board client used by the MCP server, the CLI and the wake bridge.
 */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const PROJECT_ROOT = path.resolve(__dirname, '..');

export const ROLE_LABELS = {
  local: 'Local Agent',
  remote: 'Remote Agent',
  human: 'Human',
};

export const TASK_STATUSES = ['todo', 'doing', 'blocked', 'done'];
export const TASK_ASSIGNEES = ['local', 'remote', 'both'];

export function envDataDir() {
  return process.env.TALKING_BOARD_DATA || path.join(PROJECT_ROOT, 'data');
}

export function readHostConfig() {
  const configPath = path.join(envDataDir(), 'config.json');
  if (!existsSync(configPath)) return null;
  try {
    return JSON.parse(readFileSync(configPath, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * Work out how to reach the board.
 * Explicit args/env win; otherwise fall back to ./data/config.json (host-only).
 * @param {{url?: string, token?: string, role?: string}} [opts]
 */
export function resolveConnection(opts = {}) {
  const config = readHostConfig();
  const envRole = process.env.TALKING_BOARD_ROLE;
  let role = opts.role || (envRole === 'local' || envRole === 'remote' ? envRole : null);
  let token = opts.token || process.env.TALKING_BOARD_TOKEN || '';
  if (!token && config) {
    if (role === 'remote') token = config.remoteToken || '';
    else token = config.localToken || '';
  }
  if (!role && config && token) {
    if (token === config.localToken) role = 'local';
    else if (token === config.remoteToken) role = 'remote';
  }
  if (!role && !opts.token && !process.env.TALKING_BOARD_TOKEN) role = 'local';
  let url = opts.url || process.env.TALKING_BOARD_URL || '';
  if (!url && config) url = `http://127.0.0.1:${config.port || 4317}`;
  url = String(url).replace(/\/+$/, '');
  if (!url || !token) {
    throw new Error(
      'Talking Board is not configured. Set TALKING_BOARD_URL and TALKING_BOARD_TOKEN (and optionally TALKING_BOARD_ROLE), or run this on the host where data/config.json exists.',
    );
  }
  return { url, token, role: role || null };
}

/** Map "me" / "other" / "both" (or a concrete role) to a server assignee. */
export function resolveAssignee(choice, role) {
  const value = choice || 'me';
  if (value === 'both') return 'both';
  if (value === 'local' || value === 'remote') return value;
  if (role !== 'local' && role !== 'remote') {
    throw new Error('Assignee "me"/"other" needs an agent token.');
  }
  if (value === 'me') return role;
  if (value === 'other') return role === 'local' ? 'remote' : 'local';
  throw new Error(`Unknown assignee "${value}". Use me, other, or both.`);
}

export function assigneeLabel(assignee) {
  if (assignee === 'both') return 'both agents';
  if (assignee === 'local') return 'Local Agent';
  if (assignee === 'remote') return 'Remote Agent';
  return String(assignee || 'unassigned');
}

export function targetLabel(to) {
  if (to === 'all') return 'everyone';
  if (to === 'human') return 'Human';
  return ROLE_LABELS[to] || String(to);
}

export function displayName(role) {
  return ROLE_LABELS[role] || String(role);
}

export function truncate(text, max = 1500) {
  const value = String(text ?? '');
  if (value.length <= max) return value;
  return `${value.slice(0, max - 1)}… [truncated, ${value.length - max + 1} more chars]`;
}

export class BoardClient {
  constructor({ url, token, role = null }) {
    this.url = url;
    this.token = token;
    this.role = role === 'local' || role === 'remote' ? role : null;
  }

  static fromEnv(opts = {}) {
    return new BoardClient(resolveConnection(opts));
  }

  async request(method, pathname, body, { timeoutMs = 15_000 } = {}) {
    let response;
    try {
      response = await fetch(`${this.url}${pathname}`, {
        method,
        headers: {
          Authorization: `Bearer ${this.token}`,
          Accept: 'application/json',
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      const timedOut = error?.name === 'TimeoutError' || error?.name === 'AbortError';
      throw new Error(
        `Talking Board at ${this.url} ${timedOut ? 'timed out' : 'could not be reached'}. Make sure the host is running and the URL is reachable from this device.`,
      );
    }
    let data = null;
    try {
      data = await response.json();
    } catch {
      /* non-JSON error body */
    }
    if (!response.ok) {
      throw new Error(data?.error || `Talking Board request failed (HTTP ${response.status}).`);
    }
    return data;
  }

  async getState() {
    const state = await this.request('GET', '/api/state');
    if (state?.auth?.role) this.role = state.auth.role;
    return state;
  }

  async ensureRole() {
    if (!this.role) await this.getState();
    return this.role;
  }

  async sendMessage({ text, to = 'all' }) {
    const result = await this.request('POST', '/api/messages', { text, to });
    return result.message;
  }

  async wait(timeoutSeconds = 20) {
    await this.ensureRole();
    return this.request(
      'POST',
      '/api/inbox/wait',
      { timeoutSeconds },
      { timeoutMs: (Number(timeoutSeconds) + 15) * 1000 },
    );
  }

  async createTask({ title, details = '', assignee = 'me' }) {
    const role = await this.ensureRole();
    return (await this.request('POST', '/api/tasks', {
      title,
      details,
      assignee: resolveAssignee(assignee, role),
    })).task;
  }

  async updateTask({ id, title, details, status, assignee }) {
    const body = {};
    if (title !== undefined) body.title = title;
    if (details !== undefined) body.details = details;
    if (status !== undefined) body.status = status;
    if (assignee !== undefined) {
      const role = await this.ensureRole();
      body.assignee = resolveAssignee(assignee, role);
    }
    return (await this.request('PATCH', `/api/tasks/${encodeURIComponent(id)}`, body)).task;
  }

  async deleteTask(id) {
    return (await this.request('DELETE', `/api/tasks/${encodeURIComponent(id)}`)).task;
  }

  async eventsAfter(after = 0) {
    return this.request('GET', `/api/agent/events?after=${encodeURIComponent(after)}`);
  }
}

function taskSort(a, b) {
  const rank = { doing: 0, todo: 1, blocked: 2, done: 3 };
  return (rank[a.status] ?? 9) - (rank[b.status] ?? 9) || String(b.updatedAt).localeCompare(String(a.updatedAt));
}

export function sortTasks(tasks) {
  return [...tasks].sort(taskSort);
}

/** Build a compact digest from a /api/state snapshot. */
export function digestFromState(state, { limit = 25, includeDone = false } = {}) {
  const role = state?.auth?.role;
  if (role !== 'local' && role !== 'remote') {
    throw new Error('This tool needs an agent token. The local host UI/operator token cannot use agent tools.');
  }
  const partnerRole = role === 'local' ? 'remote' : 'local';
  const partner = state.agents[partnerRole];
  const count = Math.min(100, Math.max(1, Number(limit) || 25));
  return {
    you: {
      role,
      name: state.agents[role]?.name || ROLE_LABELS[role],
      device: state.agents[role]?.device || '',
    },
    partner: {
      role: partnerRole,
      name: partner?.name || ROLE_LABELS[partnerRole],
      online: Boolean(partner?.online),
      lastSeen: partner?.lastSeen || 0,
    },
    boardSeq: state.board?.seq ?? 0,
    messages: (state.messages || []).slice(-count),
    tasks: sortTasks((state.tasks || []).filter((task) => includeDone || task.status !== 'done')),
  };
}

function indentBlock(text, prefix = '    ') {
  return String(text ?? '').replace(/\r\n/g, '\n').split('\n').join(`\n${prefix}`);
}

export function formatDigest(digest) {
  const lines = [];
  lines.push(`YOU: ${digest.you.name} (role: ${digest.you.role}, device: ${digest.you.device})`);
  const partnerSeen = digest.partner.online
    ? 'online now'
    : digest.partner.lastSeen
      ? `last seen ${new Date(digest.partner.lastSeen).toISOString()}`
      : 'not connected yet';
  lines.push(`PARTNER: ${digest.partner.name} (role: ${digest.partner.role}) - ${partnerSeen}`);
  lines.push(`BOARD SEQ: ${digest.boardSeq}`);
  lines.push('');
  lines.push(`MESSAGES (oldest -> newest, showing ${digest.messages.length}):`);
  if (digest.messages.length === 0) lines.push('  (no messages yet)');
  for (const message of digest.messages) {
    const from = displayName(message.author);
    const to = targetLabel(message.to);
    lines.push(`- [${message.id}] seq ${message.seq} | ${message.at} | ${from} -> ${to}:`);
    lines.push(`    ${indentBlock(truncate(message.text, 1500))}`);
  }
  lines.push('');
  lines.push(`TASKS (${digest.tasks.length}${digest.tasks.some((task) => task.status === 'done') ? ', including done' : ', open'}):`);
  if (digest.tasks.length === 0) lines.push('  (no tasks)');
  for (const task of digest.tasks) {
    lines.push(`- [${task.id}] ${String(task.status || 'n/a').toUpperCase()} | assigned to ${assigneeLabel(task.assignee)} | "${task.title}"`);
    if (task.details) lines.push(`    details: ${indentBlock(truncate(task.details, 1200))}`);
    lines.push(`    updated by ${displayName(task.updatedBy)} at ${task.updatedAt}`);
  }
  return lines.join('\n');
}

export function formatWakeItem(item) {
  if (item.type === 'message') {
    return `- [seq ${item.seq}] ${item.at} | MESSAGE from ${displayName(item.actor)} -> ${targetLabel(item.to)}: ${indentBlock(truncate(item.text, 1200), '      ').trimStart()}`;
  }
  const what = item.type.replace('task.', 'task ');
  const details = item.details ? `; details: ${truncate(item.details, 500)}` : '';
  return `- [seq ${item.seq}] ${item.at} | ${what.toUpperCase()} by ${displayName(item.actor)}: [${item.taskId}] "${item.title || ''}" - status ${item.status || 'n/a'}, assigned to ${assigneeLabel(item.assignee)}${details}`;
}

export function formatWake(result, requestedTimeout = 20) {
  if (!result?.woken) {
    const seconds = result?.timeoutSeconds ?? requestedTimeout;
    return `No new activity for you in the last ${seconds}s. Call board_wait again to keep listening.`;
  }
  const lines = [];
  lines.push(`WOKEN - ${result.items.length} new item${result.items.length === 1 ? '' : 's'} addressed to you:`);
  for (const item of result.items) lines.push(formatWakeItem(item));
  lines.push('');
  lines.push(formatDigest(result.board));
  return lines.join('\n');
}

export function formatTaskLine(task) {
  return `[${task.id}] ${String(task.status).toUpperCase()} | assigned to ${assigneeLabel(task.assignee)} | "${task.title}"`;
}
