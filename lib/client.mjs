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
export const TASK_ASSIGNEES = ['local', 'remote', 'both', 'all'];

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

function configAgents(config) {
  if (!config || !config.agents || typeof config.agents !== 'object') return [];
  return Object.values(config.agents).filter((agent) => agent && typeof agent === 'object');
}

/** Resolve the board URL (no token). Helpful for host-only admin calls. */
export function resolveBoardUrl(opts = {}) {
  const config = readHostConfig();
  let url = opts.url || process.env.TALKING_BOARD_URL || '';
  if (!url && config) url = `http://127.0.0.1:${config.port || 4317}`;
  url = String(url).replace(/\/+$/, '');
  if (!url) throw new Error('Talking Board URL is not configured. Set TALKING_BOARD_URL or pass --url.');
  return url;
}

/**
 * Work out how to reach the board.
 * Explicit args/env win; otherwise fall back to ./data/config.json (host-only).
 * @param {{url?: string, token?: string, role?: string}} [opts]
 */
export function resolveConnection(opts = {}) {
  const config = readHostConfig();
  const envRole = process.env.TALKING_BOARD_ROLE;
  let role = opts.role || envRole || null;
  let token = opts.token || process.env.TALKING_BOARD_TOKEN || '';
  if (!token && config) {
    const agents = configAgents(config);
    if (role && config.agents?.[role]?.token) {
      token = config.agents[role].token;
    } else if (config.agents?.local?.token) {
      token = config.agents.local.token;
      if (!role) role = 'local';
    } else if (agents[0]?.token) {
      token = agents[0].token;
      if (!role) role = agents[0].id;
    } else if (role === 'remote') {
      token = config.remoteToken || '';
    } else {
      token = config.localToken || '';
    }
  }
  if (config && token) {
    const match = configAgents(config).find((agent) => agent.token === token);
    if (match) role = match.id;
    else if (token === config.localToken) role = 'local';
    else if (token === config.remoteToken) role = 'remote';
  }
  if (!role && !opts.token && !process.env.TALKING_BOARD_TOKEN && !token) role = 'local';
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

/** Normalise agents (object map, array, or undefined) into [{id, name}]. */
export function agentEntries(agents) {
  if (!agents) {
    return [
      { id: 'local', name: 'Local Agent' },
      { id: 'remote', name: 'Remote Agent' },
    ];
  }
  const list = Array.isArray(agents) ? agents : Object.values(agents);
  return list
    .filter(Boolean)
    .map((agent) => {
      if (typeof agent === 'string') return { id: agent, name: agent };
      return { id: agent.id || agent.role, name: agent.name || agent.id || agent.role };
    })
    .filter((agent) => agent.id);
}

/** Map "me" / "other" / "both" / "all" / an agent id or name to a server assignee. */
export function resolveAssignee(choice, role, agents) {
  const value = choice || 'me';
  const list = agentEntries(agents);
  const ids = list.map((agent) => agent.id);
  if (value === 'both' || value === 'all') return value;
  if (ids.includes(value)) return value;
  if (value === 'me') {
    if (role && ids.includes(role)) return role;
    throw new Error('Assignee "me" needs an agent token.');
  }
  if (value === 'other') {
    if (!role || !ids.includes(role)) throw new Error('Assignee "other" needs an agent token.');
    const others = ids.filter((id) => id !== role);
    if (others.length === 1) return others[0];
    if (others.length === 0) throw new Error('There are no other agents on this board.');
    throw new Error('Assignee "other" is ambiguous with more than two agents. Name an agent or use "all".');
  }
  const wanted = String(value).toLowerCase();
  const byName = list.find((agent) => String(agent.name).toLowerCase() === wanted);
  if (byName) return byName.id;
  const legacy = { me: role, other: role ? (role === 'local' ? 'remote' : 'local') : undefined }[value];
  if (legacy) return legacy;
  throw new Error(`Unknown assignee "${value}". Use me, other, both, all, or an agent id (${ids.join(', ')}).`);
}

/** Map a message recipient ("all"/"other"/"human"/agent id/agent name) to a server target. */
export function resolveTarget(choice, agents) {
  const value = choice === undefined ? 'all' : String(choice);
  if (['all', 'other', 'human'].includes(value)) return value;
  const list = agentEntries(agents);
  if (list.some((agent) => agent.id === value)) return value;
  const wanted = value.toLowerCase();
  const byName = list.find((agent) => String(agent.name).toLowerCase() === wanted);
  if (byName) return byName.id;
  throw new Error(`to must be one of: all, other, human, or an agent id/name (${list.map((agent) => agent.id).join(', ')}); got "${value}".`);
}

export function assigneeLabel(assignee, agents) {
  if (assignee === 'both') return 'both agents';
  if (assignee === 'all') return 'all agents';
  const found = agentEntries(agents).find((agent) => agent.id === assignee);
  if (found) return found.name;
  return ROLE_LABELS[assignee] || String(assignee || 'unassigned');
}

export function targetLabel(to, agents) {
  if (to === 'all') return 'everyone';
  if (to === 'human') return 'Human';
  return displayName(to, agents);
}

export function displayName(role, agents) {
  if (role === 'human') return 'Human';
  if (agents) {
    const found = agentEntries(agents).find((agent) => agent.id === role);
    if (found) return found.name;
  }
  return ROLE_LABELS[role] || String(role);
}

export function truncate(text, max = 1500) {
  const value = String(text ?? '');
  if (value.length <= max) return value;
  return `${value.slice(0, max - 1)}… [truncated, ${value.length - max + 1} more chars]`;
}

export class BoardClient {
  constructor({ url, token = '', role = null }) {
    this.url = url;
    this.token = token || '';
    this.role = role || null;
    this.agents = null;
  }

  static fromEnv(opts = {}) {
    return new BoardClient(resolveConnection(opts));
  }

  /** Host-mode client for loopback-only admin calls (no token). */
  static fromHost(opts = {}) {
    return new BoardClient({ url: resolveBoardUrl(opts), token: '' });
  }

  async request(method, pathname, body, { timeoutMs = 15_000 } = {}) {
    let response;
    const headers = {
      Accept: 'application/json',
      ...(this.token ? { Authorization: `Bearer ${this.token}` } : {}),
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    };
    try {
      response = await fetch(`${this.url}${pathname}`, {
        method,
        headers,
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
    if (state?.agents) this.agents = state.agents;
    return state;
  }

  async ensureRole() {
    if (!this.role) await this.getState();
    return this.role;
  }

  async ensureAgents({ refresh = false } = {}) {
    if (!this.agents || refresh) {
      const state = await this.getState();
      if (state?.agents) this.agents = state.agents;
    }
    return this.agents;
  }

  async sendMessage({ text, to = 'all' }) {
    let target = to;
    if (!['all', 'other', 'human'].includes(to)) {
      const agents = await this.ensureAgents();
      target = resolveTarget(to, agents);
    }
    const result = await this.request('POST', '/api/messages', { text, to: target });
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
    const agents = await this.ensureAgents();
    return (await this.request('POST', '/api/tasks', {
      title,
      details,
      assignee: resolveAssignee(assignee, role, agents),
    })).task;
  }

  async updateTask({ id, title, details, status, assignee }) {
    const body = {};
    if (title !== undefined) body.title = title;
    if (details !== undefined) body.details = details;
    if (status !== undefined) body.status = status;
    if (assignee !== undefined) {
      const role = await this.ensureRole();
      const agents = await this.ensureAgents();
      body.assignee = resolveAssignee(assignee, role, agents);
    }
    return (await this.request('PATCH', `/api/tasks/${encodeURIComponent(id)}`, body)).task;
  }

  async deleteTask(id) {
    return (await this.request('DELETE', `/api/tasks/${encodeURIComponent(id)}`)).task;
  }

  async eventsAfter(after = 0) {
    return this.request('GET', `/api/agent/events?after=${encodeURIComponent(after)}`);
  }

  async setGoal({ text, details }) {
    const body = { text };
    if (details !== undefined) body.details = details;
    return (await this.request('POST', '/api/goal', body)).goal;
  }

  async clearGoal() {
    return this.request('DELETE', '/api/goal');
  }

  async setOrchestrator(agent) {
    // Agent names / ids are resolved against the live roster.
    const agents = await this.ensureAgents();
    let id = agent;
    const list = agentEntries(agents);
    if (!list.some((entry) => entry.id === id)) {
      const wanted = String(agent || '').toLowerCase();
      const byName = list.find((entry) => String(entry.name).toLowerCase() === wanted);
      if (byName) id = byName.id;
    }
    return (await this.request('POST', '/api/orchestrator', { agent: id })).orchestrator;
  }

  async listAgents() {
    return this.request('GET', '/api/agents');
  }

  async addAgent({ id, name, tool, device, accent }) {
    const body = { name };
    if (id !== undefined) body.id = id;
    if (tool !== undefined) body.tool = tool;
    if (device !== undefined) body.device = device;
    if (accent !== undefined) body.accent = accent;
    return this.request('POST', '/api/agents', body);
  }

  async updateAgent(id, patch) {
    return this.request('PATCH', `/api/agents/${encodeURIComponent(id)}`, patch);
  }

  async removeAgent(id) {
    return this.request('DELETE', `/api/agents/${encodeURIComponent(id)}`);
  }

  async setWorkspace({ path: workspacePath, label, provider, notes }) {
    const body = { path: workspacePath };
    if (label !== undefined) body.label = label;
    if (provider !== undefined) body.provider = provider;
    if (notes !== undefined) body.notes = notes;
    return (await this.request('POST', '/api/workspace', body)).workspace;
  }

  async clearWorkspace() {
    return this.request('DELETE', '/api/workspace');
  }

  async setProject({ name, repo, branch, folder, details }) {
    const body = { name };
    if (repo !== undefined) body.repo = repo;
    if (branch !== undefined) body.branch = branch;
    if (folder !== undefined) body.folder = folder;
    if (details !== undefined) body.details = details;
    return (await this.request('POST', '/api/project', body)).project;
  }

  async clearProject() {
    return this.request('DELETE', '/api/project');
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
  if (!role || role === 'human' || !state.agents?.[role]) {
    throw new Error('This tool needs an agent token. The local host UI/operator token cannot use agent tools.');
  }
  const me = state.agents[role];
  const others = Object.values(state.agents)
    .filter((agent) => agent && agent.id !== role)
    .map((agent) => ({
      role: agent.id,
      name: agent.name || agent.id,
      device: agent.device || '',
      tool: agent.tool || '',
      accent: agent.accent || '',
      online: Boolean(agent.online),
      lastSeen: agent.lastSeen || 0,
      orchestrator: Boolean(agent.orchestrator || state.orchestrator === agent.id),
    }));
  const partner = others[0] || { role: null, name: 'No other agents yet', online: false, lastSeen: 0 };
  const count = Math.min(100, Math.max(1, Number(limit) || 25));
  return {
    you: {
      role,
      name: me.name || ROLE_LABELS[role] || role,
      device: me.device || '',
      tool: me.tool || '',
      orchestrator: Boolean(me.orchestrator || state.orchestrator === role),
    },
    partner: {
      role: partner.role,
      name: partner.name,
      online: Boolean(partner.online),
      lastSeen: partner.lastSeen || 0,
    },
    agents: others,
    orchestrator: state.orchestrator || null,
    goal: state.goal || null,
    project: state.project || null,
    workspace: state.workspace || null,
    boardSeq: state.board?.seq ?? 0,
    messages: (state.messages || []).slice(-count),
    tasks: sortTasks((state.tasks || []).filter((task) => includeDone || task.status !== 'done')),
  };
}

function digestName(digest, role) {
  if (role === 'human') return 'Human';
  if (!role) return 'Unknown';
  if (digest?.you?.role === role) return digest.you.name;
  if (digest?.agents && !Array.isArray(digest.agents) && digest.agents[role]) {
    return digest.agents[role].name || role;
  }
  if (Array.isArray(digest?.agents)) {
    const found = digest.agents.find((agent) => agent.role === role || agent.id === role);
    if (found) return found.name;
  }
  if (digest?.name && digest?.role === role) return digest.name;
  return ROLE_LABELS[role] || String(role);
}

function digestAgentList(digest) {
  if (Array.isArray(digest?.agents)) {
    return digest.agents.map((agent) => ({
      id: agent.role || agent.id,
      name: agent.name || agent.role || agent.id,
      tool: agent.tool || '',
      device: agent.device || '',
      online: Boolean(agent.online),
      lastSeen: agent.lastSeen || 0,
      orchestrator: Boolean(agent.orchestrator),
    }));
  }
  if (digest?.agents && typeof digest.agents === 'object') {
    return Object.values(digest.agents).map((agent) => ({
      id: agent.id || agent.role,
      name: agent.name || agent.id || agent.role,
      tool: agent.tool || '',
      device: agent.device || '',
      online: Boolean(agent.online),
      lastSeen: agent.lastSeen || 0,
      orchestrator: Boolean(agent.orchestrator),
    }));
  }
  return [];
}

const DEFAULT_WORKSPACE_LABEL = 'Shared drive';

/** Compact plain-text description of the shared drive / workspace. */
export function workspaceSummary(workspace, { short = false } = {}) {
  if (!workspace?.path) {
    return short ? 'not set' : 'Not set yet — the human operator can set a shared drive path (for example a mounted Google Drive folder).';
  }
  const label = workspace.label || DEFAULT_WORKSPACE_LABEL;
  if (short) return `${workspace.path}${label !== DEFAULT_WORKSPACE_LABEL ? ` (${label})` : ''}`;
  const meta = [label, workspace.provider].filter(Boolean).join(' · ');
  const notes = workspace.notes ? ` — ${workspace.notes}` : '';
  return `${workspace.path}${meta ? ` (${meta})` : ''}${notes}`;
}

/** Compact plain-text description of the project + GitHub repo. */
export function projectSummary(project, { short = false } = {}) {
  if (!project?.name) {
    return short ? 'no project yet' : 'No project recorded yet. The orchestrator creates a GitHub repo by default when a new project starts.';
  }
  if (short) {
    const bits = [project.name, project.branch ? `@${project.branch}` : '', project.repo || ''].filter(Boolean);
    return bits.join(' · ');
  }
  const parts = [project.name];
  if (project.repo) parts.push(`repo ${project.repo}`);
  if (project.branch) parts.push(`branch ${project.branch}`);
  if (project.folder) parts.push(`folder ${project.folder}`);
  if (project.details) parts.push(`details: ${project.details}`);
  return parts.join(' — ');
}

/**
 * The standing job description for whichever agent is the orchestrator.
 * Includes the shared-drive workspace and the default GitHub repo workflow.
 */
export function orchestratorPrompt({ role = null, agentName = 'Orchestrator', board = {}, agents = null } = {}) {
  const name = agentName || (role ? displayName(role, agents) : 'Orchestrator');
  const who = role ? `${name} (role: ${role})` : name;
  const workspace = board.workspace;
  const project = board.project;
  const lines = [];
  lines.push(`ORCHESTRATOR JOB — you are the orchestrator: ${who}.`);
  lines.push('You coordinate the whole team toward the shared goal. The human operator can replace you at any time; you can hand the role to another agent with board_set_orchestrator.');
  lines.push('');
  lines.push('Your responsibilities:');
  lines.push('1. Read the board first (board_read), then break the shared goal into concrete tasks with board_create_task and board_update_task. Assign each task to the best-suited agent (or "all" for shared work) and keep statuses accurate.');
  lines.push('2. Unblock agents quickly, answer their questions on the board, avoid duplicate work, and keep the human operator informed with short updates (board_send to "human" when only the operator needs to see it).');
  lines.push('3. Only the human or you (the orchestrator) can change the shared goal (board_set_goal) or the orchestrator (board_set_orchestrator).');
  lines.push('4. Prefer webhook/wake-up triggers over polling. Do not call board_wait during a wake-up turn.');
  lines.push('');
  lines.push('Shared drive workspace:');
  if (workspace?.path) {
    lines.push(`- Path: ${workspace.path}${workspace.label ? ` (${workspace.label})` : ''}${workspace.provider ? ` · provider: ${workspace.provider}` : ''}`);
    if (workspace.notes) lines.push(`- Notes: ${workspace.notes}`);
    lines.push('- Every agent has this shared drive mounted/logged in; keep all project files, assets and shared artifacts in this folder so everyone sees them.');
  } else {
    lines.push('- No shared workspace path is set yet. Ask the human operator to set the shared drive path (mounted Google Drive or similar), then use it for all project files.');
  }
  lines.push('');
  lines.push('Project and GitHub repo (default workflow for every new project):');
  if (project?.name) {
    lines.push(`- Current project: ${projectSummary(project)}`);
    if (!project.repo) lines.push('- No GitHub repo is recorded for this project yet — create one before writing code, then call board_set_project to record it.');
  } else {
    lines.push('- No project is recorded yet. When a new project starts, create it inside the shared workspace and record it with board_set_project.');
  }
  lines.push('- A GitHub repo is required by default for every project. When starting a new project without a repo:');
  lines.push('  1. Create the project folder inside the shared workspace (use the project folder/name), run `git init` if needed, and add a short README/.gitignore.');
  lines.push('  2. Create a GitHub repository with the GitHub CLI, for example:');
  lines.push('     `gh repo create <owner>/<project-name> --private --source=. --remote=origin --push`');
  lines.push('     Use --public only if the human asked for a public repo. If `gh` is unavailable or not authenticated, tell the human and use a repo URL they provide instead.');
  lines.push('  3. Record the project on the board with board_set_project (name, repo, branch, folder, details) so every agent knows where to pull and push.');
  lines.push('- All agents update code in that GitHub repo: before starting work run `git pull --rebase`, make small commits, and push to the shared branch; then report the branch/commit on the board. Never leave project work only on one computer or only in the shared drive unpushed.');
  lines.push('- If the repo is missing or unreachable, fixing that is the top priority: coordinate with the human and record the working repo URL.');
  return lines.join('\n');
}

/** Resolve a display name from either a full state snapshot or an agent digest. */
export function boardName(board, id) {
  if (id === 'human') return 'Human';
  if (!id) return 'Unknown';
  if (board?.you?.role === id) return board.you.name || id;
  if (board?.agents?.[id]?.name) return board.agents[id].name;
  if (Array.isArray(board?.agents)) {
    const found = board.agents.find((agent) => agent.role === id || agent.id === id);
    if (found?.name) return found.name;
  }
  if (board?.me?.id === id && board.me.name) return board.me.name;
  return ROLE_LABELS[id] || String(id);
}

/** One-line wake summary used in bridge prompts, webhook prompts and digests. */
export function summarizeWakeItem(item, board = null) {
  const nameOf = (id) => boardName(board, id);
  const targetOf = (to) => {
    if (to === 'all') return 'everyone';
    if (to === 'human') return 'Human';
    return nameOf(to);
  };
  const assigneeOf = (assignee) => {
    if (assignee === 'both') return 'both agents';
    if (assignee === 'all') return 'all agents';
    return nameOf(assignee);
  };
  if (item.type === 'message') {
    return `#${item.seq} message from ${nameOf(item.actor)} to ${targetOf(item.to)}: "${truncate(item.text, 500)}"`;
  }
  if (item.type === 'goal.updated') {
    return `#${item.seq} shared goal set by ${nameOf(item.actor)}: "${truncate(item.goal?.text || '', 500)}"`;
  }
  if (item.type === 'goal.cleared') {
    return `#${item.seq} shared goal cleared by ${nameOf(item.actor)}`;
  }
  if (item.type === 'orchestrator.changed') {
    return `#${item.seq} orchestrator changed by ${nameOf(item.actor)}: now ${nameOf(item.orchestrator)} (${item.orchestrator})`;
  }
  if (item.type === 'workspace.updated') {
    return `#${item.seq} shared workspace set by ${nameOf(item.actor)}: ${workspaceSummary(item.workspace)}`;
  }
  if (item.type === 'workspace.cleared') {
    return `#${item.seq} shared workspace cleared by ${nameOf(item.actor)}`;
  }
  if (item.type === 'project.updated') {
    return `#${item.seq} project updated by ${nameOf(item.actor)}: ${projectSummary(item.project)}`;
  }
  if (item.type === 'project.cleared') {
    return `#${item.seq} project cleared by ${nameOf(item.actor)}`;
  }
  const what = String(item.type || '').replace('task.', 'task ');
  const details = item.details ? ` — ${truncate(item.details, 300)}` : '';
  return `#${item.seq} ${what} by ${nameOf(item.actor)}: [${item.taskId}] "${item.title || ''}" — status ${item.status || 'n/a'}, assigned to ${assigneeOf(item.assignee)}${details}`;
}

/**
 * Build the full wake-up prompt for a bridge/agent wake. Preserves the legacy
 * opening line and adds goal, orchestrator, workspace, project and — when this
 * agent is the orchestrator — the complete orchestrator job description.
 */
export function buildWakePrompt({ role = null, agentName = 'agent', items = [], board = null, itemLines = null } = {}) {
  const lines = [];
  lines.push(`Talking Board wake-up for the ${agentName}.`);
  lines.push(`You have ${items.length} new item${items.length === 1 ? '' : 's'} addressed to you:`);
  const rendered = Array.isArray(itemLines) && itemLines.length === items.length
    ? itemLines
    : items.map((item) => summarizeWakeItem(item, board));
  for (const line of rendered) lines.push(`- ${line}`);
  const current = board || {};
  if (current?.goal?.text) {
    lines.push('', `Shared goal: ${current.goal.text}`);
    if (current.goal.details) lines.push(`Goal details: ${current.goal.details}`);
  }
  if (current?.orchestrator) {
    const orchestratorName = current.orchestrator === role ? agentName : boardName(current, current.orchestrator);
    lines.push(`Orchestrator: ${orchestratorName} (${current.orchestrator})`);
  }
  if (current?.workspace?.path) lines.push(`Shared workspace: ${workspaceSummary(current.workspace)}`);
  if (current?.project?.name) lines.push(`Project: ${projectSummary(current.project)}`);
  if (current?.orchestrator && current.orchestrator === role) {
    lines.push('', orchestratorPrompt({ role, agentName, board: current }));
  }
  lines.push('');
  lines.push('Use the talking-board tools (board_read first) to see the full board. Then act: reply to whoever needs you with board_send, and create or update tasks with board_create_task / board_update_task so the shared board reflects the real state of the work. Be concise and concrete.');
  lines.push('Do not call board_wait during this wake-up; finish your turn once you have responded and updated the board.');
  return lines.join('\n');
}

function digestAgents(digest) {
  const list = [];
  if (digest?.you?.role) list.push(digest.you);
  for (const agent of digest?.agents || []) list.push({ id: agent.role, name: agent.name });
  return list;
}

function digestAssignee(digest, assignee) {
  if (assignee === 'both') return 'both agents';
  if (assignee === 'all') return 'all agents';
  return digestName(digest, assignee);
}

function indentBlock(text, prefix = '    ') {
  return String(text ?? '').replace(/\r\n/g, '\n').split('\n').join(`\n${prefix}`);
}

export function formatDigest(digest) {
  const lines = [];
  const youLine = `YOU: ${digest.you.name} (role: ${digest.you.role}, device: ${digest.you.device})${digest.you.orchestrator ? ' [ORCHESTRATOR]' : ''}`;
  lines.push(youLine);
  const partnerSeen = digest.partner.online
    ? 'online now'
    : digest.partner.lastSeen
      ? `last seen ${new Date(digest.partner.lastSeen).toISOString()}`
      : 'not connected yet';
  if (digest.partner.role) {
    lines.push(`PARTNER: ${digest.partner.name} (role: ${digest.partner.role}) - ${partnerSeen}`);
  }
  if ((digest.agents || []).length > 1) {
    lines.push(`TEAM (${digest.agents.length} other agents):`);
    for (const agent of digest.agents) {
      const seen = agent.online
        ? 'online now'
        : agent.lastSeen
          ? `last seen ${new Date(agent.lastSeen).toISOString()}`
          : 'not connected yet';
      const meta = [agent.tool, agent.device].filter(Boolean).join(', ');
      lines.push(`- ${agent.name} (role: ${agent.role}${meta ? `, ${meta}` : ''}) - ${seen}${agent.orchestrator ? ' [ORCHESTRATOR]' : ''}`);
    }
  }
  const team = digestAgentList(digest);
  const allAgents = [
    ...(digest.you?.role ? [{ id: digest.you.role, name: digest.you.name }] : []),
    ...team.filter((entry) => entry.id !== digest.you?.role),
  ];
  lines.push(`ORCHESTRATOR: ${digest.orchestrator ? `${digestName(digest, digest.orchestrator)} (role: ${digest.orchestrator})` : '(none)'}`);
  if (digest.goal?.text) {
    lines.push(`GOAL: ${digest.goal.text}`);
    if (digest.goal.details) lines.push(`  details: ${indentBlock(truncate(digest.goal.details, 1000), '  ').trimStart()}`);
    lines.push(`  set by ${digestName(digest, digest.goal.setBy)} at ${digest.goal.setAt}`);
  } else {
    lines.push('GOAL: (no shared goal set yet)');
  }
  lines.push(`WORKSPACE: ${workspaceSummary(digest.workspace)}`);
  lines.push(`PROJECT: ${projectSummary(digest.project)}`);
  if (digest.you.orchestrator) {
    lines.push('');
    lines.push(orchestratorPrompt({ role: digest.you.role, agentName: digest.you.name, board: digest, agents: allAgents }));
  } else if (digest.orchestrator) {
    lines.push(`YOUR JOB: Follow the shared goal and coordinate with the orchestrator (${digestName(digest, digest.orchestrator)}). Only the orchestrator or the human can change the goal or orchestrator.`);
  }
  lines.push(`BOARD SEQ: ${digest.boardSeq}`);
  lines.push('');
  lines.push(`MESSAGES (oldest -> newest, showing ${digest.messages.length}):`);
  if (digest.messages.length === 0) lines.push('  (no messages yet)');
  for (const message of digest.messages) {
    const from = digestName(digest, message.author);
    const to = message.to === 'all' ? 'everyone' : digestName(digest, message.to);
    lines.push(`- [${message.id}] seq ${message.seq} | ${message.at} | ${from} -> ${to}:`);
    lines.push(`    ${indentBlock(truncate(message.text, 1500))}`);
  }
  lines.push('');
  lines.push(`TASKS (${digest.tasks.length}${digest.tasks.some((task) => task.status === 'done') ? ', including done' : ', open'}):`);
  if (digest.tasks.length === 0) lines.push('  (no tasks)');
  for (const task of digest.tasks) {
    lines.push(`- [${task.id}] ${String(task.status || 'n/a').toUpperCase()} | assigned to ${digestAssignee(digest, task.assignee)} | "${task.title}"`);
    if (task.details) lines.push(`    details: ${indentBlock(truncate(task.details, 1200))}`);
    lines.push(`    updated by ${digestName(digest, task.updatedBy)} at ${task.updatedAt}`);
  }
  return lines.join('\n');
}

export function formatWakeItem(item, digest = null) {
  const nameOf = (role) => (digest ? digestName(digest, role) : ROLE_LABELS[role] || role || 'Unknown');
  const targetOf = (to) => {
    if (to === 'all') return 'everyone';
    if (to === 'human') return 'Human';
    return nameOf(to);
  };
  if (item.type === 'message') {
    return `- [seq ${item.seq}] ${item.at} | MESSAGE from ${nameOf(item.actor)} -> ${targetOf(item.to)}: ${indentBlock(truncate(item.text, 1200), '      ').trimStart()}`;
  }
  if (item.type === 'goal.updated') {
    const goal = item.goal || {};
    const details = goal.details ? `; details: ${truncate(goal.details, 500)}` : '';
    return `- [seq ${item.seq}] ${item.at} | GOAL SET by ${nameOf(item.actor)}: "${truncate(goal.text || '', 600)}"${details}`;
  }
  if (item.type === 'goal.cleared') {
    return `- [seq ${item.seq}] ${item.at} | GOAL CLEARED by ${nameOf(item.actor)}`;
  }
  if (item.type === 'orchestrator.changed') {
    return `- [seq ${item.seq}] ${item.at} | ORCHESTRATOR CHANGED by ${nameOf(item.actor)}: now ${nameOf(item.orchestrator)} (role: ${item.orchestrator})${item.previous ? `, was ${nameOf(item.previous)}` : ''}`;
  }
  if (item.type === 'workspace.updated') {
    return `- [seq ${item.seq}] ${item.at} | WORKSPACE SET by ${nameOf(item.actor)}: ${workspaceSummary(item.workspace)}`;
  }
  if (item.type === 'workspace.cleared') {
    return `- [seq ${item.seq}] ${item.at} | WORKSPACE CLEARED by ${nameOf(item.actor)}`;
  }
  if (item.type === 'project.updated') {
    return `- [seq ${item.seq}] ${item.at} | PROJECT UPDATED by ${nameOf(item.actor)}: ${projectSummary(item.project)}`;
  }
  if (item.type === 'project.cleared') {
    return `- [seq ${item.seq}] ${item.at} | PROJECT CLEARED by ${nameOf(item.actor)}`;
  }
  const what = item.type.replace('task.', 'task ');
  const details = item.details ? `; details: ${truncate(item.details, 500)}` : '';
  return `- [seq ${item.seq}] ${item.at} | ${what.toUpperCase()} by ${nameOf(item.actor)}: [${item.taskId}] "${item.title || ''}" - status ${item.status || 'n/a'}, assigned to ${digest ? digestAssignee(digest, item.assignee) : assigneeLabel(item.assignee)}${details}`;
}

export function formatWake(result, requestedTimeout = 20) {
  if (!result?.woken) {
    const seconds = result?.timeoutSeconds ?? requestedTimeout;
    return `No new activity for you in the last ${seconds}s. Call board_wait again to keep listening.`;
  }
  const lines = [];
  lines.push(`WOKEN - ${result.items.length} new item${result.items.length === 1 ? '' : 's'} addressed to you:`);
  for (const item of result.items) lines.push(formatWakeItem(item, result.board));
  lines.push('');
  lines.push(formatDigest(result.board));
  return lines.join('\n');
}

export function formatTaskLine(task, agents) {
  return `[${task.id}] ${String(task.status).toUpperCase()} | assigned to ${assigneeLabel(task.assignee, agents)} | "${task.title}"`;
}
