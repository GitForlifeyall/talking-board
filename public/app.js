/* Talking Board — browser client (no dependencies). */

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));

const STATUS_LABELS = { todo: 'To do', doing: 'Doing', blocked: 'Blocked', done: 'Done' };
const ACCENTS = [
  'orange', 'teal', 'violet', 'blue', 'rose', 'green',
  'gold', 'slate', 'cyan', 'indigo', 'lime', 'amber',
];

const CHECK_SVG =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>';
const TRASH_SVG =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 7h16M9 7V4.5h6V7M7 7l1 12.5h8L17 7M10 11v5M14 11v5"/></svg>';

const EMPTY_ART = `
<svg class="empty-art" viewBox="0 0 240 126" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
  <circle cx="46" cy="56" r="44" fill="#f8e2d6" opacity=".45"/>
  <circle cx="196" cy="58" r="44" fill="#d9ece6" opacity=".5"/>
  <path d="M120 20l3.2 7.4 7.8 1.1-5.8 5.4 1.5 7.8-6.7-3.8-6.7 3.8 1.5-7.8-5.8-5.4 7.8-1.1L120 20z" fill="#edc25d"/>
  <path d="M116 66c2.5-4 5-4 7.5 0" stroke="#b9ad99" stroke-width="1.6" stroke-linecap="round" stroke-dasharray="1 5"/>
  <path d="M104 44c-2-7 2-11 8-11M136 44c2-7-2-11-8-11" stroke="#b9ad99" stroke-width="1.6" stroke-linecap="round" stroke-dasharray="2 5"/>
  <g>
    <path d="M30 88l-5 16 19-12" fill="#f8e2d6" stroke="#d95826" stroke-width="1.8" stroke-linejoin="round"/>
    <rect x="10" y="44" width="100" height="48" rx="17" fill="#f8e2d6" stroke="#d95826" stroke-width="1.8"/>
    <circle cx="34" cy="68" r="3.4" fill="#d95826"/>
    <circle cx="50" cy="68" r="3.4" fill="#d95826"/>
    <circle cx="66" cy="68" r="3.4" fill="#d95826"/>
  </g>
  <g>
    <path d="M210 88l5 16-19-12" fill="#d9ece6" stroke="#1d7c6c" stroke-width="1.8" stroke-linejoin="round"/>
    <rect x="130" y="44" width="100" height="48" rx="17" fill="#d9ece6" stroke="#1d7c6c" stroke-width="1.8"/>
    <circle cx="174" cy="68" r="3.4" fill="#1d7c6c"/>
    <circle cx="190" cy="68" r="3.4" fill="#1d7c6c"/>
    <circle cx="206" cy="68" r="3.4" fill="#1d7c6c"/>
  </g>
</svg>`;

const elements = {
  app: $('#app'),
  livePill: $('#live-pill'),
  liveText: $('#live-text'),
  connectBtn: $('#connect-btn'),
  clearBtn: $('#clear-btn'),
  leaveBtn: $('#leave-btn'),
  filterGroup: $('#filter-group'),
  missionBar: $('#mission-bar'),
  goalText: $('#goal-text'),
  goalMeta: $('#goal-meta'),
  goalActions: $('#goal-actions'),
  goalForm: $('#goal-form'),
  goalInput: $('#goal-input'),
  goalDetails: $('#goal-details'),
  goalCancel: $('#goal-cancel'),
  goalSave: $('#goal-save'),
  messages: $('#messages'),
  jumpBtn: $('#jump-btn'),
  composer: $('#composer'),
  messageInput: $('#message-input'),
  sendBtn: $('#send-btn'),
  sendLabel: $('#send-label'),
  charCount: $('#char-count'),
  recipientGroup: $('#recipient-group'),
  boardSub: $('#board-sub'),
  agentsList: $('#agents-list'),
  workspaceCard: $('#workspace-card'),
  workspaceBody: $('#workspace-body'),
  taskCount: $('#task-count'),
  addTaskBtn: $('#add-task-btn'),
  addTaskLabel: $('#add-task-label'),
  taskForm: $('#task-form'),
  taskTitle: $('#task-title'),
  taskDetails: $('#task-details'),
  taskAssigneeGroup: $('#task-assignee-group'),
  cancelTaskBtn: $('#cancel-task-btn'),
  createTaskBtn: $('#create-task-btn'),
  taskList: $('#task-list'),
  connectCard: $('#connect-card'),
  connectBody: $('#connect-body'),
  pairModal: $('#pair-modal'),
  pairCard: $('#pair-card'),
  pairForm: $('#pair-form'),
  pairCode: $('#pair-code'),
  pairError: $('#pair-error'),
  pairSubmit: $('#pair-submit'),
  pairText: $('#pair-text'),
  confirmDialog: $('#confirm-dialog'),
  toastRegion: $('#toast-region'),
};

const PAIR_TEXT_DEFAULT = elements.pairText.innerHTML;
const PAIR_TEXT_EXPIRED = 'Your session ended. Enter the pairing code again to rejoin the board.';
const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

let state = null;
let eventSource = null;
let pollTimer = null;
let initialized = false;
let refreshing = false;
let pollInFlight = false;

let knownMessageIds = new Set();
let renderedMessagesOnce = false;
let knownTaskSignatures = new Map();
let renderedTasksOnce = false;
let lastStateSignature = '';
let currentFilter = 'all';
let recipient = 'all';
let forceScroll = false;
let sending = false;

let goalFormOpen = false;
let workspaceFormOpen = false;
let projectFormOpen = false;
let taskFormOpen = false;
let newTaskAssignee = 'all';
let addAgentFormOpen = false;

const revealedTokens = new Set();
const openWebhookIds = new Set();
let pendingPairMessage = null;

class BoardAuthError extends Error {}

/* ------------------------------------------------------------------------- */
/* Small helpers                                                              */
/* ------------------------------------------------------------------------- */

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function makeSpan(className, text) {
  const span = document.createElement('span');
  if (className) span.className = className;
  if (text !== undefined) span.textContent = text;
  return span;
}

function agentList(next = state) {
  if (!next?.agents || typeof next.agents !== 'object') return [];
  return Object.values(next.agents).filter((agent) => agent && agent.id);
}

function orderedAgents(next = state) {
  const orch = next?.orchestrator;
  return [...agentList(next)].sort((a, b) => {
    const ao = a.id === orch ? 0 : 1;
    const bo = b.id === orch ? 0 : 1;
    return ao - bo;
  });
}

function getAgent(id, next = state) {
  if (!id || !next?.agents) return null;
  return next.agents[id] || null;
}

function agentAccent(id, next = state) {
  const accent = getAgent(id, next)?.accent;
  return ACCENTS.includes(accent) ? accent : 'slate';
}

function roleName(role, next = state) {
  if (role === 'human') return 'You';
  const agent = getAgent(role, next);
  if (agent) return agent.name || agent.id;
  if (role === 'local') return 'Local Agent';
  if (role === 'remote') return 'Remote Agent';
  return role || 'Unknown';
}

function agentLetter(id, next = state) {
  if (id === 'human') return 'Y';
  const name = roleName(id, next).trim();
  return name ? name[0].toUpperCase() : '?';
}

function canSteer(next = state) {
  if (!next?.auth) return false;
  if (next.auth.role === 'human') return true;
  return Boolean(next.auth.agent && next.orchestrator && next.auth.role === next.orchestrator);
}

function safeRepoHref(repo) {
  const value = String(repo || '').trim();
  if (!value) return '';
  if (/^https?:\/\//i.test(value)) return value;
  if (/^github\.com\//i.test(value)) return `https://${value}`;
  if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(value)) return `https://github.com/${value}`;
  return '';
}

function formatTime(iso) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' }).format(date);
}

function formatFullDate(iso) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(date);
}

function dayKey(date) {
  return `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;
}

function dayLabel(date) {
  const now = new Date();
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  const key = dayKey(date);
  if (key === dayKey(now)) return 'Today';
  if (key === dayKey(yesterday)) return 'Yesterday';
  const label = new Intl.DateTimeFormat(undefined, { weekday: 'short', month: 'short', day: 'numeric' }).format(date);
  return date.getFullYear() === now.getFullYear() ? label : `${label}, ${date.getFullYear()}`;
}

function timeAgo(timestamp) {
  if (!timestamp) return '';
  const seconds = Math.max(0, Math.floor((Date.now() - Number(timestamp)) / 1000));
  if (seconds < 60) return 'just now';
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

function stateSignature(next) {
  // serverTime changes on every snapshot; ignore it when deciding whether to redraw.
  const { serverTime, ...rest } = next || {};
  return JSON.stringify(rest);
}

function taskSignature(task) {
  return `${task.status}|${task.assignee}|${task.title}|${task.details}|${task.updatedAt}`;
}

function plural(count, singular, pluralForm = `${singular}s`) {
  return `${count} ${count === 1 ? singular : pluralForm}`;
}

function isEditingInside(container) {
  const active = document.activeElement;
  if (!active || !container || !container.contains(active)) return false;
  return active.matches('input, textarea, select');
}

/* ------------------------------------------------------------------------- */
/* Live indicator                                                             */
/* ------------------------------------------------------------------------- */

function updateLive(status) {
  const labels = {
    connecting: 'Connecting',
    live: 'Live',
    reconnecting: 'Reconnecting',
    offline: 'Offline',
  };
  const titles = {
    connecting: 'Connecting to the board…',
    live: 'Live updates connected',
    reconnecting: 'Connection lost — reconnecting…',
    offline: 'Not connected',
  };
  const label = labels[status] || status;
  elements.livePill.dataset.state = status;
  elements.liveText.textContent = label;
  elements.livePill.title = titles[status] || label;
  elements.livePill.setAttribute('aria-label', titles[status] || label);
}

/* ------------------------------------------------------------------------- */
/* API + auth                                                                 */
/* ------------------------------------------------------------------------- */

async function apiRequest(pathname, { method = 'GET', body } = {}) {
  let response;
  try {
    response = await fetch(pathname, {
      method,
      cache: 'no-store',
      headers: {
        Accept: 'application/json',
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new Error('The board is unreachable. Check that the host is still running.');
  }
  let data = null;
  try {
    data = await response.json();
  } catch {
    /* non-JSON error page */
  }
  if (response.status === 401) {
    handleUnauthorized();
    throw new BoardAuthError(data?.error || 'Your session ended. Pair again to continue.');
  }
  if (!response.ok) {
    throw new Error(data?.error || `Request failed (HTTP ${response.status}).`);
  }
  return data;
}

async function pairRequest(code) {
  let response;
  try {
    response = await fetch('/api/pair', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ code }),
    });
  } catch {
    throw new Error('The board is unreachable. Check the host is still running.');
  }
  let data = null;
  try {
    data = await response.json();
  } catch {
    /* ignore */
  }
  if (!response.ok || !data?.state) {
    throw new Error(data?.error || 'Could not join the board. Check the code and try again.');
  }
  return data.state;
}

function hidePairError() {
  elements.pairError.hidden = true;
  elements.pairError.textContent = '';
}

function showPairError(message) {
  elements.pairError.textContent = message;
  elements.pairError.hidden = false;
}

function shakePairCard() {
  elements.pairCard.classList.remove('is-shaking');
  void elements.pairCard.offsetWidth;
  elements.pairCard.classList.add('is-shaking');
  window.setTimeout(() => elements.pairCard.classList.remove('is-shaking'), 450);
}

function showPairModal(message = null, { expired = false } = {}) {
  elements.pairText.textContent = expired ? PAIR_TEXT_EXPIRED : '';
  if (!expired) elements.pairText.innerHTML = PAIR_TEXT_DEFAULT;
  elements.pairModal.hidden = false;
  elements.app.classList.add('is-booting');
  if (message) showPairError(message);
  else hidePairError();
  window.setTimeout(() => elements.pairCode.focus(), 80);
}

function handleUnauthorized() {
  closeStream();
  stopPolling();
  updateLive('offline');
  state = null;
  initialized = false;
  lastStateSignature = '';
  knownMessageIds.clear();
  renderedMessagesOnce = false;
  knownTaskSignatures.clear();
  renderedTasksOnce = false;
  forceScroll = false;
  sending = false;
  elements.sendBtn.classList.remove('is-busy');
  elements.sendLabel.textContent = 'Send';
  updateComposerState();
  showPairModal('Your session ended. Enter the pairing code to rejoin.', { expired: true });
}

async function loadInitialState(failureMessage) {
  try {
    const response = await fetch('/api/state', {
      cache: 'no-store',
      headers: { Accept: 'application/json' },
    });
    if (response.status === 401) {
      showPairModal(failureMessage || null);
      return false;
    }
    if (!response.ok) throw new Error('bad response');
    const next = await response.json();
    applyState(next, { initial: true });
    return true;
  } catch {
    updateLive('offline');
    showPairModal('Can’t reach the board. Check that the host is running, then reload this page.');
    return false;
  }
}

/* ------------------------------------------------------------------------- */
/* Live updates                                                               */
/* ------------------------------------------------------------------------- */

function closeStream() {
  if (eventSource) {
    try {
      eventSource.close();
    } catch {
      /* ignore */
    }
    eventSource = null;
  }
}

function startStream() {
  closeStream();
  if (!('EventSource' in window)) {
    updateLive('offline');
    return;
  }
  const source = new EventSource('/api/events');
  eventSource = source;
  source.onopen = () => {
    if (eventSource === source) updateLive('live');
  };
  source.addEventListener('state', (event) => {
    if (eventSource !== source) return;
    try {
      const next = JSON.parse(event.data);
      updateLive('live');
      applyState(next, { initial: false });
    } catch {
      /* Ignore a malformed frame; the next snapshot will fix it. */
    }
  });
  source.onerror = () => {
    if (eventSource === source) updateLive('reconnecting');
  };
}

function startPolling() {
  stopPolling();
  pollTimer = window.setInterval(() => {
    if (document.visibilityState === 'visible') void pollState();
  }, 12_000);
}

function stopPolling() {
  if (pollTimer) {
    window.clearInterval(pollTimer);
    pollTimer = null;
  }
}

async function pollState() {
  if (!initialized || pollInFlight) return;
  pollInFlight = true;
  try {
    const response = await fetch('/api/state', { cache: 'no-store', headers: { Accept: 'application/json' } });
    if (response.status === 401) {
      handleUnauthorized();
      return;
    }
    if (!response.ok) return;
    const next = await response.json();
    applyState(next);
  } catch {
    /* The live pill already reports the connection trouble. */
  } finally {
    pollInFlight = false;
  }
}

function enterApp() {
  elements.app.classList.remove('is-booting');
  initialized = true;
  updateLive('live');
  startStream();
  startPolling();
  if (window.matchMedia('(pointer: fine)').matches) {
    window.setTimeout(() => elements.messageInput.focus({ preventScroll: true }), 120);
  }
}

/* ------------------------------------------------------------------------- */
/* State application                                                          */
/* ------------------------------------------------------------------------- */

function applyState(next, { initial = false, force = false } = {}) {
  if (!next || !next.board) return;
  const signature = stateSignature(next);
  if (!force && !initial && signature === lastStateSignature) return;
  lastStateSignature = signature;
  state = next;

  const ids = agentList(next).map((agent) => agent.id);
  if (currentFilter !== 'all' && !ids.includes(currentFilter)) currentFilter = 'all';
  if (recipient !== 'all' && !ids.includes(recipient)) recipient = 'all';
  if (newTaskAssignee !== 'all' && newTaskAssignee !== 'both' && !ids.includes(newTaskAssignee)) {
    newTaskAssignee = 'all';
  }

  renderRoleUi(next);
  renderBoardSub(next);
  renderFilters(next);
  renderRecipients(next);
  renderMissionBar(next);
  renderAgents(next);
  if (force || !isEditingInside(elements.workspaceBody)) {
    renderWorkspaceCard(next);
  }
  renderTaskAssigneeOptions(next);
  renderTasks(next, { initial });
  if (force || !isEditingInside(elements.connectBody)) {
    renderConnect(next);
  }
  renderMessages(next, { initial });
  updateComposerState();
}

function renderRoleUi(next) {
  const isHost = Boolean(next.auth?.host);
  elements.connectBtn.hidden = !isHost;
  elements.clearBtn.hidden = !isHost;
  elements.leaveBtn.hidden = isHost || next.auth?.agent === true;
  elements.app.dataset.host = isHost ? '1' : '0';
}

function renderBoardSub(next) {
  const list = agentList(next);
  const total = list.length;
  const online = list.filter((agent) => agent.online).length;
  let text;
  if (total === 0) {
    text = 'No agents registered yet. Add one from Connect agents & devices.';
  } else if (online === total) {
    text = total === 1
      ? `${list[0].name} is on the line.`
      : `All ${total} agents are on the line.`;
  } else if (online > 0) {
    text = `${online} of ${total} agents online. The rest will catch up from the board.`;
  } else {
    text = `The line is open for ${plural(total, 'agent')}. Messages and tasks wait here until they connect.`;
  }
  elements.boardSub.textContent = text;
}

/* ------------------------------------------------------------------------- */
/* Filters & recipients                                                       */
/* ------------------------------------------------------------------------- */

function renderFilters(next) {
  const buttons = [];
  const makeFilter = (filterId, label, accent = null) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `filter-btn${currentFilter === filterId ? ' is-active' : ''}`;
    btn.dataset.filter = filterId;
    btn.setAttribute('aria-pressed', currentFilter === filterId ? 'true' : 'false');
    if (accent) btn.append(makeSpan(`dot accent-${accent}`));
    btn.append(document.createTextNode(label));
    return btn;
  };
  buttons.push(makeFilter('all', 'All'));
  for (const agent of orderedAgents(next)) {
    buttons.push(makeFilter(agent.id, agent.name, agentAccent(agent.id, next)));
  }
  elements.filterGroup.replaceChildren(...buttons);
}

function renderRecipients(next) {
  const buttons = [];
  const list = orderedAgents(next);
  const makeSeg = (targetId, label, accent = null, icon = null) => {
    const active = recipient === targetId;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `segment${active ? ' is-active' : ''}${accent ? ` accent-${accent}` : ''}`;
    btn.dataset.to = targetId;
    btn.setAttribute('role', 'radio');
    btn.setAttribute('aria-checked', active ? 'true' : 'false');
    btn.tabIndex = active ? 0 : -1;
    if (icon) btn.append(makeSpan('both-icon', icon));
    if (accent) btn.append(makeSpan(`dot accent-${accent}`));
    btn.append(document.createTextNode(label));
    return btn;
  };
  buttons.push(makeSeg('all', list.length === 2 ? 'Both agents' : 'All agents', null, '⇄'));
  for (const agent of list) {
    buttons.push(makeSeg(agent.id, agent.name, agentAccent(agent.id, next)));
  }
  elements.recipientGroup.replaceChildren(...buttons);
  updateComposerPlaceholder();
}

function updateComposerPlaceholder() {
  if (recipient === 'all') {
    const count = agentList(state).length;
    elements.messageInput.placeholder = count === 2 ? 'Write to both agents…' : 'Write to all agents…';
  } else {
    elements.messageInput.placeholder = `Write to ${roleName(recipient)}…`;
  }
}

/* ------------------------------------------------------------------------- */
/* Mission bar (shared goal)                                                  */
/* ------------------------------------------------------------------------- */

function renderMissionBar(next) {
  const goal = next.goal;
  const editable = canSteer(next);
  elements.missionBar.classList.toggle('has-goal', Boolean(goal?.text));

  if (goal?.text) {
    elements.goalText.textContent = goal.text;
    const metaBits = [];
    if (goal.details) metaBits.push(goal.details);
    metaBits.push(`Set by ${roleName(goal.setBy, next)}${goal.setAt ? ` · ${timeAgo(Date.parse(goal.setAt))}` : ''}`);
    elements.goalMeta.textContent = metaBits.join(' — ');
    elements.goalMeta.hidden = false;
  } else {
    elements.goalText.textContent = 'No shared goal set yet.';
    elements.goalMeta.textContent = next.orchestrator
      ? `The operator or ${roleName(next.orchestrator, next)} can set a shared goal for the team.`
      : 'Set a shared goal so every agent pulls in the same direction.';
    elements.goalMeta.hidden = false;
  }

  const actions = [];
  if (editable) {
    const editBtn = document.createElement('button');
    editBtn.type = 'button';
    editBtn.className = 'btn btn-ghost btn-small';
    editBtn.dataset.action = 'edit-goal';
    editBtn.textContent = goalFormOpen ? 'Close' : goal?.text ? 'Edit goal' : 'Set goal';
    actions.push(editBtn);

    if (goal?.text && !goalFormOpen) {
      const clearBtn = document.createElement('button');
      clearBtn.type = 'button';
      clearBtn.className = 'btn btn-ghost btn-small';
      clearBtn.dataset.action = 'clear-goal';
      clearBtn.textContent = 'Clear';
      actions.push(clearBtn);
    }
  }
  elements.goalActions.replaceChildren(...actions);
  elements.goalForm.hidden = !(editable && goalFormOpen);
}

function setGoalFormOpen(open) {
  goalFormOpen = Boolean(open);
  if (goalFormOpen && state) {
    elements.goalInput.value = state.goal?.text || '';
    elements.goalDetails.value = state.goal?.details || '';
  }
  if (state) renderMissionBar(state);
  if (goalFormOpen) window.setTimeout(() => elements.goalInput.focus(), 40);
}

async function submitGoalForm(event) {
  event.preventDefault();
  if (!state) return;
  const text = elements.goalInput.value.trim();
  if (!text) {
    elements.goalInput.focus();
    return;
  }
  elements.goalSave.disabled = true;
  const original = elements.goalSave.textContent;
  elements.goalSave.textContent = 'Saving…';
  try {
    await apiRequest('/api/goal', {
      method: 'POST',
      body: { text, details: elements.goalDetails.value.trim() },
    });
    goalFormOpen = false;
    await refreshState({ quiet: true });
    toast('Shared goal updated. The team was notified.');
  } catch (error) {
    if (!(error instanceof BoardAuthError)) toast(error.message, 'error');
  } finally {
    elements.goalSave.disabled = false;
    elements.goalSave.textContent = original;
  }
}

async function clearGoal() {
  try {
    await apiRequest('/api/goal', { method: 'DELETE' });
    goalFormOpen = false;
    await refreshState({ quiet: true });
    toast('Shared goal cleared.');
  } catch (error) {
    if (!(error instanceof BoardAuthError)) toast(error.message, 'error');
  }
}

/* ------------------------------------------------------------------------- */
/* Agents                                                                     */
/* ------------------------------------------------------------------------- */

function renderAgents(next) {
  const openCounts = {};
  const list = orderedAgents(next);
  for (const agent of list) openCounts[agent.id] = 0;

  for (const task of next.tasks || []) {
    if (task.status === 'done') continue;
    if (task.assignee === 'both' || task.assignee === 'all') {
      for (const agent of list) openCounts[agent.id] += 1;
    } else if (openCounts[task.assignee] !== undefined) {
      openCounts[task.assignee] += 1;
    }
  }

  if (list.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'task-empty';
    empty.textContent = 'No agents yet. Add one under Connect agents & devices.';
    elements.agentsList.replaceChildren(empty);
    return;
  }

  const steerable = canSteer(next);
  const rows = list.map((agent) => {
    const accent = agentAccent(agent.id, next);
    const online = Boolean(agent.online);
    const isOrch = next.orchestrator === agent.id;
    const openLabel = plural(openCounts[agent.id] || 0, 'open task');

    const row = document.createElement('div');
    row.className = `agent-row${isOrch ? ' is-orchestrator' : ''}`;
    row.dataset.agent = agent.id;

    const avatar = makeSpan(`agent-avatar accent-${accent}${online ? ' is-online' : ''}`, agentLetter(agent.id, next));
    avatar.setAttribute('aria-hidden', 'true');
    avatar.append(makeSpan('presence-dot'));

    const body = document.createElement('div');
    body.className = 'agent-info';

    const nameRow = document.createElement('div');
    nameRow.className = 'agent-name-row';
    nameRow.append(makeSpan('agent-name', agent.name));
    if (isOrch) {
      const orchBadge = makeSpan('orch-badge', '★ Orchestrator');
      orchBadge.title = 'Coordinates tasks, shared goal, workspace and GitHub repo';
      nameRow.append(orchBadge);
    }
    if (agent.tool) nameRow.append(makeSpan('agent-device-tag', agent.tool));
    if (agent.device) nameRow.append(makeSpan('agent-device-tag', agent.device));

    const status = document.createElement('div');
    status.className = `agent-status${online ? ' is-online' : ''}`;
    if (online) {
      status.append(makeSpan('', 'Online now'), makeSpan('', '·'), makeSpan('', openLabel));
    } else if (agent.lastSeen) {
      status.append(makeSpan('', `Last seen ${timeAgo(agent.lastSeen)}`), makeSpan('', '·'), makeSpan('', openLabel));
    } else {
      status.append(makeSpan('', 'Waiting to connect'));
    }

    if (agent.webhook?.url) {
      const hookOk = agent.webhook.lastDelivery?.ok;
      const hookLabel = agent.webhook.enabled === false
        ? 'Hook paused'
        : hookOk === false
          ? 'Hook failed'
          : 'Hook on';
      const hookClass = agent.webhook.enabled === false
        ? 'hook-pill is-paused'
        : hookOk === false
          ? 'hook-pill is-error'
          : 'hook-pill is-on';
      const pill = makeSpan(hookClass, hookLabel);
      if (agent.webhook.lastDelivery?.error) pill.title = agent.webhook.lastDelivery.error;
      status.append(makeSpan('', '·'), pill);
    }

    body.append(nameRow, status);

    if (steerable && !isOrch) {
      const actionWrap = document.createElement('div');
      actionWrap.className = 'agent-actions';
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'agent-orch-btn';
      btn.dataset.action = 'set-orchestrator';
      btn.dataset.agent = agent.id;
      btn.textContent = 'Make orch.';
      btn.title = `Make ${agent.name} the orchestrator`;
      actionWrap.append(btn);
      row.append(avatar, body, actionWrap);
    } else {
      row.append(avatar, body);
    }
    return row;
  });

  elements.agentsList.replaceChildren(...rows);
}

async function handleAgentsClick(event) {
  const btn = event.target.closest('button[data-action="set-orchestrator"]');
  if (!btn || !state) return;
  const agentId = btn.dataset.agent;
  btn.disabled = true;
  try {
    await apiRequest('/api/orchestrator', { method: 'POST', body: { agent: agentId } });
    await refreshState({ quiet: true });
    toast(`${roleName(agentId)} is now the orchestrator.`);
  } catch (error) {
    if (!(error instanceof BoardAuthError)) toast(error.message, 'error');
    btn.disabled = false;
  }
}

/* ------------------------------------------------------------------------- */
/* Workspace & Project / GitHub Repo                                          */
/* ------------------------------------------------------------------------- */

function renderWorkspaceCard(next) {
  const editable = canSteer(next);
  const ws = next.workspace;
  const proj = next.project;
  const parts = [];

  // Shared workspace block
  parts.push('<div class="wp-block">');
  parts.push('<div class="wp-head"><span class="wp-label">Shared drive workspace</span>');
  if (editable) {
    parts.push(`<div class="wp-actions">
      <button class="link-mini" type="button" data-action="toggle-ws-form">${workspaceFormOpen ? 'Close' : ws ? 'Edit' : 'Set'}</button>
      ${ws && !workspaceFormOpen ? '<button class="link-mini is-danger" type="button" data-action="clear-ws">Clear</button>' : ''}
    </div>`);
  }
  parts.push('</div>');

  if (ws?.path) {
    parts.push(`<div class="wp-path-row"><code class="wp-code">${escapeHtml(ws.path)}</code><button class="copy-btn" type="button" data-copy="${escapeHtml(ws.path)}">Copy</button></div>`);
    const meta = [ws.label, ws.provider].filter(Boolean).join(' · ');
    if (meta) parts.push(`<p class="wp-meta">${escapeHtml(meta)}</p>`);
    if (ws.notes) parts.push(`<p class="wp-notes">${escapeHtml(ws.notes)}</p>`);
  } else {
    parts.push('<p class="wp-empty">No shared drive path set yet.</p>');
  }

  if (editable && workspaceFormOpen) {
    parts.push(`
      <form class="inline-form" id="workspace-form">
        <label class="field">
          <span class="field-label">Folder path</span>
          <input name="path" type="text" maxlength="500" placeholder="e.g. G:\\Shared Drives\\Team" value="${escapeHtml(ws?.path || '')}" required>
        </label>
        <div class="field-row">
          <label class="field">
            <span class="field-label">Label</span>
            <input name="label" type="text" maxlength="60" placeholder="Shared drive" value="${escapeHtml(ws?.label || '')}">
          </label>
          <label class="field">
            <span class="field-label">Provider</span>
            <input name="provider" type="text" maxlength="60" placeholder="Google Drive" value="${escapeHtml(ws?.provider || '')}">
          </label>
        </div>
        <label class="field">
          <span class="field-label">Notes <em>optional</em></span>
          <textarea name="notes" rows="2" maxlength="1000" placeholder="Mount instructions or folder conventions…">${escapeHtml(ws?.notes || '')}</textarea>
        </label>
        <div class="task-form-actions">
          <button class="btn btn-ghost btn-small" type="button" data-action="toggle-ws-form">Cancel</button>
          <button class="btn btn-accent btn-small" type="submit">Save workspace</button>
        </div>
      </form>`);
  }
  parts.push('</div>');

  parts.push('<div class="connect-divider"></div>');

  // Project / GitHub repo block
  parts.push('<div class="wp-block">');
  parts.push('<div class="wp-head"><span class="wp-label">Project &amp; GitHub repo</span>');
  if (editable) {
    parts.push(`<div class="wp-actions">
      <button class="link-mini" type="button" data-action="toggle-proj-form">${projectFormOpen ? 'Close' : proj ? 'Edit' : 'Set'}</button>
      ${proj && !projectFormOpen ? '<button class="link-mini is-danger" type="button" data-action="clear-proj">Clear</button>' : ''}
    </div>`);
  }
  parts.push('</div>');

  if (proj?.name) {
    const repoHref = safeRepoHref(proj.repo);
    parts.push(`<div class="wp-proj-name">${escapeHtml(proj.name)}${proj.branch ? ` <span class="branch-pill">@${escapeHtml(proj.branch)}</span>` : ''}</div>`);
    if (proj.repo) {
      if (repoHref) {
        parts.push(`<div class="wp-path-row"><a class="wp-repo-link" href="${escapeHtml(repoHref)}" target="_blank" rel="noopener noreferrer">${escapeHtml(proj.repo)}</a><button class="copy-btn" type="button" data-copy="${escapeHtml(proj.repo)}">Copy</button></div>`);
      } else {
        parts.push(`<div class="wp-path-row"><code class="wp-code">${escapeHtml(proj.repo)}</code><button class="copy-btn" type="button" data-copy="${escapeHtml(proj.repo)}">Copy</button></div>`);
      }
    } else {
      parts.push('<p class="wp-meta is-warn">No repo URL yet — the orchestrator creates one via <code>gh repo create</code> by default.</p>');
    }
    if (proj.folder) parts.push(`<p class="wp-meta">Folder: <code>${escapeHtml(proj.folder)}</code></p>`);
    if (proj.details) parts.push(`<p class="wp-notes">${escapeHtml(proj.details)}</p>`);
  } else {
    parts.push('<p class="wp-empty">No project recorded yet. New projects get a GitHub repo by default.</p>');
  }

  if (editable && projectFormOpen) {
    parts.push(`
      <form class="inline-form" id="project-form">
        <label class="field">
          <span class="field-label">Project name</span>
          <input name="name" type="text" maxlength="100" placeholder="e.g. talking-board" value="${escapeHtml(proj?.name || '')}" required>
        </label>
        <label class="field">
          <span class="field-label">GitHub repo <em>optional</em></span>
          <input name="repo" type="text" maxlength="400" placeholder="owner/repo or https://github.com/..." value="${escapeHtml(proj?.repo || '')}">
        </label>
        <div class="field-row">
          <label class="field">
            <span class="field-label">Branch</span>
            <input name="branch" type="text" maxlength="100" placeholder="main" value="${escapeHtml(proj?.branch || 'main')}">
          </label>
          <label class="field">
            <span class="field-label">Folder <em>optional</em></span>
            <input name="folder" type="text" maxlength="200" placeholder="my-project" value="${escapeHtml(proj?.folder || '')}">
          </label>
        </div>
        <label class="field">
          <span class="field-label">Details <em>optional</em></span>
          <textarea name="details" rows="2" maxlength="2000" placeholder="Repo conventions, setup notes…">${escapeHtml(proj?.details || '')}</textarea>
        </label>
        <div class="task-form-actions">
          <button class="btn btn-ghost btn-small" type="button" data-action="toggle-proj-form">Cancel</button>
          <button class="btn btn-accent btn-small" type="submit">Save project</button>
        </div>
      </form>`);
  }
  parts.push('</div>');

  elements.workspaceBody.innerHTML = parts.join('');
}

async function handleWorkspaceClick(event) {
  const btn = event.target.closest('button');
  if (!btn || !state) return;
  const action = btn.dataset.action;
  if (btn.dataset.copy !== undefined) {
    const copied = await copyToClipboard(btn.dataset.copy);
    if (copied) {
      flashCopied(btn);
      toast('Copied to clipboard.');
    } else {
      toast('Couldn’t copy automatically.', 'error');
    }
    return;
  }
  if (action === 'toggle-ws-form') {
    workspaceFormOpen = !workspaceFormOpen;
    renderWorkspaceCard(state);
  } else if (action === 'clear-ws') {
    if (!window.confirm('Clear the shared workspace path?')) return;
    try {
      await apiRequest('/api/workspace', { method: 'DELETE' });
      workspaceFormOpen = false;
      await refreshState({ quiet: true });
      toast('Shared workspace cleared.');
    } catch (error) {
      if (!(error instanceof BoardAuthError)) toast(error.message, 'error');
    }
  } else if (action === 'toggle-proj-form') {
    projectFormOpen = !projectFormOpen;
    renderWorkspaceCard(state);
  } else if (action === 'clear-proj') {
    if (!window.confirm('Clear the current project record?')) return;
    try {
      await apiRequest('/api/project', { method: 'DELETE' });
      projectFormOpen = false;
      await refreshState({ quiet: true });
      toast('Project cleared.');
    } catch (error) {
      if (!(error instanceof BoardAuthError)) toast(error.message, 'error');
    }
  }
}

async function handleWorkspaceSubmit(event) {
  const form = event.target;
  if (form.matches?.('#workspace-form')) {
    event.preventDefault();
    const data = new FormData(form);
    try {
      await apiRequest('/api/workspace', {
        method: 'POST',
        body: {
          path: String(data.get('path') || '').trim(),
          label: String(data.get('label') || '').trim(),
          provider: String(data.get('provider') || '').trim(),
          notes: String(data.get('notes') || '').trim(),
        },
      });
      workspaceFormOpen = false;
      await refreshState({ quiet: true });
      toast('Shared workspace saved. Team notified.');
    } catch (error) {
      if (!(error instanceof BoardAuthError)) toast(error.message, 'error');
    }
  } else if (form.matches?.('#project-form')) {
    event.preventDefault();
    const data = new FormData(form);
    try {
      await apiRequest('/api/project', {
        method: 'POST',
        body: {
          name: String(data.get('name') || '').trim(),
          repo: String(data.get('repo') || '').trim(),
          branch: String(data.get('branch') || '').trim() || 'main',
          folder: String(data.get('folder') || '').trim(),
          details: String(data.get('details') || '').trim(),
        },
      });
      projectFormOpen = false;
      await refreshState({ quiet: true });
      toast('Project saved. Team notified.');
    } catch (error) {
      if (!(error instanceof BoardAuthError)) toast(error.message, 'error');
    }
  }
}

/* ------------------------------------------------------------------------- */
/* Tasks                                                                      */
/* ------------------------------------------------------------------------- */

function taskSort(a, b) {
  const rank = { doing: 0, todo: 1, blocked: 2, done: 3 };
  return (rank[a.status] ?? 9) - (rank[b.status] ?? 9) || String(b.updatedAt).localeCompare(String(a.updatedAt));
}

function renderTaskAssigneeOptions(next) {
  const list = orderedAgents(next);
  const buttons = [];
  const makeMini = (value, label, accent = null) => {
    const active = newTaskAssignee === value || (value === 'all' && newTaskAssignee === 'both');
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `mini-segment${active ? ' is-active' : ''}${accent ? ` accent-${accent}` : ''}`;
    btn.dataset.assignee = value;
    btn.setAttribute('role', 'radio');
    btn.setAttribute('aria-checked', active ? 'true' : 'false');
    btn.tabIndex = active ? 0 : -1;
    if (accent) btn.append(makeSpan(`dot accent-${accent}`));
    btn.append(document.createTextNode(label));
    return btn;
  };
  buttons.push(makeMini('all', list.length === 2 ? 'Both' : 'All'));
  for (const agent of list) {
    buttons.push(makeMini(agent.id, agent.name, agentAccent(agent.id, next)));
  }
  elements.taskAssigneeGroup.replaceChildren(...buttons);
}

function taskAssigneeChoices(task, next) {
  const list = orderedAgents(next);
  const options = [
    ['all', list.length === 2 ? 'Both agents' : 'All agents'],
  ];
  if (task.assignee === 'both') options[0] = ['both', 'Both agents'];
  for (const agent of list) options.push([agent.id, agent.name]);
  if (task.assignee && task.assignee !== 'all' && task.assignee !== 'both' && !list.some((a) => a.id === task.assignee)) {
    options.push([task.assignee, task.assignee]);
  }
  return options;
}

function makeTaskSelect(field, value, options, ariaLabel, accent = null) {
  const wrap = document.createElement('span');
  wrap.className = 'task-select-wrap';
  const select = document.createElement('select');
  select.className = `task-select ${field}-${value}${accent ? ` accent-${accent}` : ''}`;
  select.dataset.field = field;
  select.setAttribute('aria-label', ariaLabel);
  for (const [optionValue, label] of options) {
    const option = document.createElement('option');
    option.value = optionValue;
    option.textContent = label;
    if (optionValue === value) option.selected = true;
    select.append(option);
  }
  wrap.append(select);
  return wrap;
}

function buildTaskNode(task, isFresh, next) {
  const item = document.createElement('article');
  item.className = `task-item status-${task.status}${isFresh ? ' is-fresh' : ''}`;
  item.dataset.id = task.id;

  const top = document.createElement('div');
  top.className = 'task-top';

  const check = document.createElement('button');
  check.type = 'button';
  check.className = 'task-check';
  check.dataset.action = 'toggle';
  check.setAttribute('aria-label', task.status === 'done' ? `Reopen task: ${task.title}` : `Mark task done: ${task.title}`);
  check.setAttribute('aria-pressed', task.status === 'done' ? 'true' : 'false');
  check.innerHTML = CHECK_SVG;

  const body = document.createElement('div');
  body.className = 'task-body';
  const title = document.createElement('h3');
  title.className = 'task-title';
  title.textContent = task.title;
  body.append(title);
  if (task.details) {
    const details = document.createElement('p');
    details.className = 'task-details';
    details.textContent = task.details;
    details.title = task.details;
    body.append(details);
  }

  top.append(check, body);

  const meta = document.createElement('div');
  meta.className = 'task-meta';
  const assigneeAccent = task.assignee !== 'all' && task.assignee !== 'both' ? agentAccent(task.assignee, next) : null;
  meta.append(
    makeTaskSelect('assignee', task.assignee, taskAssigneeChoices(task, next), `Assignee for task: ${task.title}`, assigneeAccent),
    makeTaskSelect('status', task.status, Object.entries(STATUS_LABELS), `Status for task: ${task.title}`),
  );

  const updated = document.createElement('span');
  updated.className = 'task-updated';
  updated.textContent = timeAgo(Date.parse(task.updatedAt));
  updated.title = `Updated by ${roleName(task.updatedBy, next)} · ${formatFullDate(task.updatedAt)}`;

  const remove = document.createElement('button');
  remove.type = 'button';
  remove.className = 'task-delete';
  remove.dataset.action = 'delete';
  remove.title = 'Delete task';
  remove.setAttribute('aria-label', `Delete task: ${task.title}`);
  remove.innerHTML = TRASH_SVG;

  meta.append(updated, remove);
  item.append(top, meta);
  return item;
}

function renderTasks(next, { initial = false } = {}) {
  const tasks = [...(next.tasks || [])].sort(taskSort);
  const openCount = tasks.filter((task) => task.status !== 'done').length;
  elements.taskCount.textContent = String(openCount);
  elements.taskCount.title = plural(openCount, 'open task');

  const nextSignatures = new Map();
  for (const task of tasks) nextSignatures.set(task.id, taskSignature(task));

  if (tasks.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'task-empty';
    const strong = document.createElement('strong');
    strong.textContent = 'Nothing on the list yet';
    empty.append(strong, document.createTextNode('Give the team a job — or let the agents add tasks as they work.'));
    elements.taskList.replaceChildren(empty);
  } else {
    const nodes = tasks.map((task) => {
      const prevSig = knownTaskSignatures.get(task.id);
      const isFresh = !initial && renderedTasksOnce && prevSig !== nextSignatures.get(task.id);
      return buildTaskNode(task, isFresh, next);
    });
    elements.taskList.replaceChildren(...nodes);
  }

  knownTaskSignatures = nextSignatures;
  renderedTasksOnce = true;
}

function setTaskAssignee(next) {
  newTaskAssignee = next || 'all';
  if (state) renderTaskAssigneeOptions(state);
}

function setTaskFormOpen(open, { reset = false } = {}) {
  taskFormOpen = Boolean(open);
  elements.taskForm.hidden = !taskFormOpen;
  elements.addTaskBtn.setAttribute('aria-expanded', taskFormOpen ? 'true' : 'false');
  elements.addTaskBtn.classList.toggle('is-open', taskFormOpen);
  elements.addTaskLabel.textContent = taskFormOpen ? 'Close' : 'Add task';
  if (reset) {
    elements.taskForm.reset();
    setTaskAssignee('all');
  }
  if (taskFormOpen) {
    window.setTimeout(() => elements.taskTitle.focus({ preventScroll: false }), 40);
  }
}

async function submitTaskForm(event) {
  event.preventDefault();
  if (!state) return;
  const title = elements.taskTitle.value.trim();
  if (!title) {
    elements.taskTitle.focus();
    return;
  }
  if (elements.createTaskBtn.disabled) return;
  elements.createTaskBtn.disabled = true;
  const originalLabel = elements.createTaskBtn.textContent;
  elements.createTaskBtn.textContent = 'Adding…';
  try {
    await apiRequest('/api/tasks', {
      method: 'POST',
      body: { title, details: elements.taskDetails.value.trim(), assignee: newTaskAssignee },
    });
    setTaskFormOpen(false, { reset: true });
    forceScroll = true;
    await refreshState({ quiet: true });
    toast('Task added to the board.');
    elements.addTaskBtn.focus({ preventScroll: true });
  } catch (error) {
    if (!(error instanceof BoardAuthError)) toast(error.message, 'error');
  } finally {
    elements.createTaskBtn.disabled = false;
    elements.createTaskBtn.textContent = originalLabel;
  }
}

async function patchTask(id, patch, item) {
  if (item) item.classList.add('is-busy');
  try {
    await apiRequest(`/api/tasks/${encodeURIComponent(id)}`, { method: 'PATCH', body: patch });
    await refreshState({ quiet: true });
  } catch (error) {
    if (!(error instanceof BoardAuthError)) toast(error.message, 'error');
    if (item) item.classList.remove('is-busy');
    await refreshState({ quiet: true });
  }
}

async function handleTaskListClick(event) {
  const actionButton = event.target.closest('button[data-action]');
  if (!actionButton || !state) return;
  const item = actionButton.closest('.task-item');
  if (!item) return;
  const id = item.dataset.id;
  const task = (state.tasks || []).find((entry) => entry.id === id);
  if (!task) return;

  if (actionButton.dataset.action === 'toggle') {
    const nextStatus = task.status === 'done' ? 'todo' : 'done';
    await patchTask(id, { status: nextStatus }, item);
  } else if (actionButton.dataset.action === 'delete') {
    const confirmed = window.confirm(`Remove “${task.title}” from the board?`);
    if (!confirmed) return;
    item.classList.add('is-busy');
    try {
      await apiRequest(`/api/tasks/${encodeURIComponent(id)}`, { method: 'DELETE' });
      await refreshState({ quiet: true });
      toast('Task removed.');
    } catch (error) {
      if (!(error instanceof BoardAuthError)) toast(error.message, 'error');
      item.classList.remove('is-busy');
      await refreshState({ quiet: true });
    }
  }
}

async function handleTaskListChange(event) {
  const select = event.target.closest('select[data-field]');
  if (!select || !state) return;
  const item = select.closest('.task-item');
  if (!item) return;
  const id = item.dataset.id;
  const field = select.dataset.field;
  if (field !== 'status' && field !== 'assignee') return;
  await patchTask(id, { [field]: select.value }, item);
}

/* ------------------------------------------------------------------------- */
/* Messages                                                                   */
/* ------------------------------------------------------------------------- */

function visibleMessages(messages) {
  if (currentFilter === 'all') return messages;
  return messages.filter((message) => message.author === currentFilter || message.to === currentFilter || message.to === 'all');
}

function buildSuggestions(next) {
  const list = orderedAgents(next);
  const suggestions = [
    {
      to: 'all',
      label: list.length === 2 ? 'Say hello to both agents' : 'Say hello to the team',
      text: 'Hello team — check the shared goal, workspace and task board, and tell me what you will pick up first.',
    },
  ];
  for (const agent of list.slice(0, 2)) {
    suggestions.push({
      to: agent.id,
      label: `Ask ${agent.name} for a status update`,
      text: `${agent.name}, give me a quick status update: what are you working on, and what do you need from me?`,
    });
  }
  return suggestions;
}

function fullEmptyState(next) {
  const wrap = document.createElement('div');
  wrap.className = 'empty-state';
  const art = document.createElement('div');
  art.innerHTML = EMPTY_ART;
  const title = document.createElement('h3');
  title.textContent = 'The line is open.';
  const copy = document.createElement('p');
  copy.textContent =
    'Send a note to the team, or hand one agent a job. Their replies and task updates appear here the moment they happen.';
  const suggestions = document.createElement('div');
  suggestions.className = 'empty-suggestions';
  for (const suggestion of buildSuggestions(next)) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'suggestion-chip';
    button.dataset.suggestion = suggestion.text;
    button.dataset.to = suggestion.to;
    button.textContent = suggestion.label;
    suggestions.append(button);
  }
  wrap.append(art.firstElementChild, title, copy, suggestions);
  return wrap;
}

function filteredEmptyState(next) {
  const wrap = document.createElement('div');
  wrap.className = 'empty-state empty-compact';
  const art = document.createElement('div');
  art.innerHTML = EMPTY_ART;
  const title = document.createElement('h3');
  title.textContent = 'Nothing in this thread yet.';
  const copy = document.createElement('p');
  copy.textContent = `No messages involving ${roleName(currentFilter, next)} so far. Try “All” to see everything on the board.`;
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'link-btn';
  button.dataset.action = 'show-all';
  button.textContent = 'Show all messages';
  wrap.append(art.firstElementChild, title, copy, button);
  return wrap;
}

function messageTargetInfo(message, next) {
  if (message.to === 'all') {
    const count = agentList(next).length;
    const label = message.author === 'human' ? (count === 2 ? 'Both agents' : 'All agents') : 'Everyone';
    return { label, dot: 'dot-both', className: 'target-both' };
  }
  if (message.to === 'human') return { label: 'You', dot: 'dot-human', className: 'target-human' };
  const accent = agentAccent(message.to, next);
  return { label: roleName(message.to, next), dot: `accent-${accent}`, className: `target-agent accent-${accent}` };
}

function buildMessageNode(message, isNew, next) {
  const isHuman = message.author === 'human';
  const accent = isHuman ? null : agentAccent(message.author, next);
  const article = document.createElement('article');
  article.className = `msg ${isHuman ? 'from-human' : `from-agent accent-${accent}`}${isNew ? ' is-new' : ' is-old'}`;
  article.dataset.id = message.id;

  const avatar = document.createElement('div');
  avatar.className = `msg-avatar ${isHuman ? 'human' : `agent accent-${accent}`}`;
  avatar.textContent = agentLetter(message.author, next);
  avatar.setAttribute('aria-hidden', 'true');

  const main = document.createElement('div');
  main.className = 'msg-main';

  const meta = document.createElement('div');
  meta.className = 'msg-meta';
  const authorLabel = isHuman ? 'You' : roleName(message.author, next);
  meta.append(makeSpan('msg-author', authorLabel), makeSpan('msg-arrow', '→'));

  const target = messageTargetInfo(message, next);
  const targetElement = makeSpan(`msg-target ${target.className}`);
  targetElement.append(makeSpan(`dot ${target.dot}`), document.createTextNode(target.label));
  meta.append(targetElement, makeSpan('msg-dot', '·'));

  const time = makeSpan('msg-time', formatTime(message.at));
  time.title = formatFullDate(message.at);
  meta.append(time);

  const bubble = document.createElement('div');
  bubble.className = 'msg-bubble';
  bubble.textContent = message.text;

  main.append(meta, bubble);
  article.append(avatar, main);
  return article;
}

function updateJumpButton() {
  const container = elements.messages;
  const distance = container.scrollHeight - container.scrollTop - container.clientHeight;
  const hasMessages = Boolean(container.querySelector('.msg'));
  elements.jumpBtn.hidden = !(hasMessages && distance > 90);
}

function renderMessages(next, { initial = false } = {}) {
  const container = elements.messages;
  const previousTop = container.scrollTop;
  const wasNearBottom = container.scrollHeight - container.scrollTop - container.clientHeight < 90;
  const hasRenderedBefore = renderedMessagesOnce;
  const previousMessageIds = knownMessageIds;

  const messages = next.messages || [];
  const visible = visibleMessages(messages);
  const fragment = document.createDocumentFragment();

  if (visible.length === 0) {
    fragment.append(messages.length === 0 ? fullEmptyState(next) : filteredEmptyState(next));
  } else {
    let lastDay = null;
    for (const message of visible) {
      const date = new Date(message.at);
      const key = dayKey(date);
      if (key !== lastDay) {
        const separator = document.createElement('div');
        separator.className = 'day-sep';
        separator.textContent = dayLabel(date);
        fragment.append(separator);
        lastDay = key;
      }
      const isNew = hasRenderedBefore && !previousMessageIds.has(message.id);
      fragment.append(buildMessageNode(message, isNew, next));
    }
  }

  container.replaceChildren(fragment);

  const shouldStick = initial || !hasRenderedBefore || forceScroll || wasNearBottom;
  if (shouldStick) {
    container.scrollTop = container.scrollHeight;
    forceScroll = false;
  } else {
    container.scrollTop = previousTop;
  }

  for (const message of messages) knownMessageIds.add(message.id);
  renderedMessagesOnce = true;
  updateJumpButton();
}

function setFilter(nextFilter) {
  currentFilter = nextFilter || 'all';
  if (state) {
    renderFilters(state);
    forceScroll = true;
    renderMessages(state, { initial: false });
  }
}

function setRecipient(nextRecipient) {
  recipient = nextRecipient || 'all';
  if (state) renderRecipients(state);
  else updateComposerPlaceholder();
}

function autoGrowInput() {
  const input = elements.messageInput;
  input.style.height = 'auto';
  input.style.height = `${Math.min(input.scrollHeight, 148)}px`;
}

function updateComposerState() {
  const text = elements.messageInput.value;
  const hasText = text.trim().length > 0;
  elements.sendBtn.disabled = sending || !hasText || !state;
  const length = text.length;
  if (length > 3400) {
    elements.charCount.hidden = false;
    elements.charCount.textContent = `${length}/4000`;
    elements.charCount.classList.toggle('is-warning', length > 3900);
  } else {
    elements.charCount.hidden = true;
  }
}

function applySuggestion(button) {
  setRecipient(button.dataset.to || 'all');
  elements.messageInput.value = button.dataset.suggestion || '';
  autoGrowInput();
  updateComposerState();
  elements.messageInput.focus({ preventScroll: true });
  elements.messageInput.setSelectionRange(elements.messageInput.value.length, elements.messageInput.value.length);
}

async function sendMessage() {
  if (sending || !state) return;
  const text = elements.messageInput.value.trim();
  if (!text) {
    elements.messageInput.focus();
    return;
  }
  sending = true;
  elements.sendBtn.classList.add('is-busy');
  elements.sendLabel.textContent = 'Sending';
  updateComposerState();
  try {
    forceScroll = true;
    await apiRequest('/api/messages', { method: 'POST', body: { text, to: recipient } });
    elements.messageInput.value = '';
    autoGrowInput();
    updateComposerState();
    await refreshState({ quiet: true });
    forceScroll = false;
  } catch (error) {
    if (!(error instanceof BoardAuthError)) toast(error.message, 'error');
  } finally {
    sending = false;
    elements.sendBtn.classList.remove('is-busy');
    elements.sendLabel.textContent = 'Send';
    updateComposerState();
    if (document.activeElement !== elements.messageInput) {
      elements.messageInput.focus({ preventScroll: true });
    }
  }
}

/* ------------------------------------------------------------------------- */
/* Refresh                                                                    */
/* ------------------------------------------------------------------------- */

async function refreshState({ quiet = true } = {}) {
  if (!state || refreshing) return;
  refreshing = true;
  try {
    const next = await apiRequest('/api/state');
    applyState(next);
  } catch (error) {
    if (!quiet && !(error instanceof BoardAuthError)) toast(error.message, 'error');
  } finally {
    refreshing = false;
  }
}

/* ------------------------------------------------------------------------- */
/* Connect panel (host only)                                                  */
/* ------------------------------------------------------------------------- */

function renderConnect(next) {
  if (!next.auth?.host || !next.host) {
    elements.connectCard.hidden = true;
    elements.connectBody.replaceChildren();
    return;
  }
  const host = next.host;
  const hostAgents = Array.isArray(host.agents) ? host.agents : [];
  const parts = [];

  parts.push(`
    <div class="connect-block">
      <div class="connect-label"><span>Pairing code</span><span>for browsers</span></div>
      <div class="connect-row code-row">
        <code class="connect-code-value">${escapeHtml(host.pairCode)}</code>
        <button class="copy-btn" type="button" data-copy="${escapeHtml(host.pairCode)}">Copy</button>
      </div>
    </div>`);

  const urls = host.urls || [];
  if (urls.length > 0) {
    const first = urls[0];
    parts.push(`
      <div class="connect-block">
        <div class="connect-label"><span>Pair link</span><span>${escapeHtml(first.label)}</span></div>
        <div class="connect-row">
          <code class="connect-url">${escapeHtml(first.pairUrl)}</code>
          <button class="copy-btn" type="button" data-copy="${escapeHtml(first.pairUrl)}">Copy</button>
        </div>
      </div>`);
    if (urls.length > 1) {
      parts.push('<details class="connect-other"><summary>More network addresses</summary>');
      for (const entry of urls.slice(1)) {
        parts.push(`
          <div class="connect-block">
            <div class="connect-label"><span>Pair link</span><span>${escapeHtml(entry.label)}</span></div>
            <div class="connect-row">
              <code class="connect-url">${escapeHtml(entry.pairUrl)}</code>
              <button class="copy-btn" type="button" data-copy="${escapeHtml(entry.pairUrl)}">Copy</button>
            </div>
          </div>`);
      }
      parts.push('</details>');
    }
  }

  parts.push('<div class="connect-divider"></div>');

  // Agent roster header + Add Agent toggle
  parts.push(`
    <div class="wp-head roster-head">
      <span class="wp-label">Agent roster (${hostAgents.length})</span>
      <button class="link-mini" type="button" data-action="toggle-add-agent">${addAgentFormOpen ? 'Close' : '+ Add agent'}</button>
    </div>`);

  if (addAgentFormOpen) {
    parts.push(`
      <form class="inline-form" id="add-agent-form">
        <label class="field">
          <span class="field-label">Display name</span>
          <input name="name" type="text" maxlength="60" placeholder="e.g. Codex" required>
        </label>
        <div class="field-row">
          <label class="field">
            <span class="field-label">Id <em>optional</em></span>
            <input name="id" type="text" maxlength="32" placeholder="codex" pattern="[a-zA-Z][a-zA-Z0-9_-]*">
          </label>
          <label class="field">
            <span class="field-label">Tool <em>optional</em></span>
            <input name="tool" type="text" maxlength="40" placeholder="Codex / OpenCode">
          </label>
        </div>
        <div class="field-row">
          <label class="field">
            <span class="field-label">Device <em>optional</em></span>
            <input name="device" type="text" maxlength="60" placeholder="Laptop">
          </label>
          <label class="field">
            <span class="field-label">Accent</span>
            <select name="accent" class="field-select">
              <option value="">Auto</option>
              ${ACCENTS.map((c) => `<option value="${c}">${c}</option>`).join('')}
            </select>
          </label>
        </div>
        <div class="task-form-actions">
          <button class="btn btn-ghost btn-small" type="button" data-action="toggle-add-agent">Cancel</button>
          <button class="btn btn-accent btn-small" type="submit">Add agent</button>
        </div>
      </form>`);
  }

  // Roster items
  parts.push('<div class="roster-list">');
  for (const agent of hostAgents) {
    const token = agent.token || '';
    const revealed = revealedTokens.has(agent.id);
    const tokenDisplay = revealed ? token : '•'.repeat(Math.min(22, Math.max(12, token.length)));
    const hookOpen = openWebhookIds.has(agent.id);
    const accent = ACCENTS.includes(agent.accent) ? agent.accent : 'slate';
    const delivery = next.deliveries?.[agent.id] || next.agents?.[agent.id]?.webhook?.lastDelivery;

    parts.push(`
      <div class="roster-item" data-agent="${escapeHtml(agent.id)}">
        <div class="roster-top">
          <span class="dot accent-${accent}"></span>
          <strong class="roster-name">${escapeHtml(agent.name)}</strong>
          <code class="roster-id">${escapeHtml(agent.id)}</code>
          ${agent.orchestrator ? '<span class="orch-badge is-mini">★</span>' : ''}
          <div class="roster-top-actions">
            <button class="link-mini" type="button" data-action="toggle-hook" data-agent="${escapeHtml(agent.id)}">${hookOpen ? 'Close' : agent.webhook?.url ? 'Webhook' : '+ Hook'}</button>
            <button class="link-mini" type="button" data-action="rotate-token" data-agent="${escapeHtml(agent.id)}" title="Rotate token">Rotate</button>
            <button class="link-mini is-danger" type="button" data-action="remove-agent" data-agent="${escapeHtml(agent.id)}" data-name="${escapeHtml(agent.name)}" title="Remove agent">Remove</button>
          </div>
        </div>
        <div class="connect-row">
          <code class="connect-url token-value">${escapeHtml(tokenDisplay)}</code>
          <button class="copy-btn" type="button" data-action="toggle-token" data-agent="${escapeHtml(agent.id)}">${revealed ? 'Hide' : 'Reveal'}</button>
          <button class="copy-btn" type="button" data-copy="${escapeHtml(token)}">Copy</button>
        </div>
        ${delivery ? `<p class="delivery-note ${delivery.ok ? 'is-ok' : 'is-err'}">Last hook (${escapeHtml(delivery.event || '')}): ${delivery.ok ? `HTTP ${escapeHtml(delivery.status)}` : escapeHtml(delivery.error || 'failed')} · ${escapeHtml(timeAgo(Date.parse(delivery.at)))}</p>` : ''}
        ${hookOpen ? `
          <form class="inline-form hook-form" data-agent="${escapeHtml(agent.id)}">
            <label class="field">
              <span class="field-label">Webhook URL</span>
              <input name="url" type="url" maxlength="500" placeholder="http://127.0.0.1:4400/hook" value="${escapeHtml(agent.webhook?.url || '')}">
            </label>
            <label class="field">
              <span class="field-label">Signing secret <em>optional</em></span>
              <input name="secret" type="text" maxlength="200" placeholder="HMAC-SHA256 secret" value="${escapeHtml(agent.webhook?.secret || '')}">
            </label>
            <label class="check-row">
              <input name="enabled" type="checkbox" ${agent.webhook?.enabled === false ? '' : 'checked'}>
              <span>Enabled</span>
            </label>
            <div class="task-form-actions">
              ${agent.webhook?.url ? `<button class="btn btn-ghost btn-small" type="button" data-action="clear-hook" data-agent="${escapeHtml(agent.id)}">Remove</button>` : ''}
              <button class="btn btn-accent btn-small" type="submit">Save hook</button>
            </div>
          </form>` : ''}
      </div>`);
  }
  parts.push('</div>');

  parts.push(
    '<p class="connect-note">Open a pair link on another device to join in a browser. Give each agent only its own <strong>token</strong> (or point its webhook at <code>bridge.mjs --webhook-port</code>).</p>',
  );

  elements.connectBody.innerHTML = parts.join('');
  elements.connectCard.hidden = false;
}

async function copyToClipboard(text) {
  if (navigator.clipboard && window.isSecureContext) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      /* fall through to legacy path */
    }
  }
  try {
    const helper = document.createElement('textarea');
    helper.value = text;
    helper.setAttribute('readonly', '');
    helper.style.position = 'fixed';
    helper.style.top = '-1000px';
    helper.style.opacity = '0';
    document.body.append(helper);
    helper.select();
    const copied = document.execCommand('copy');
    helper.remove();
    return copied;
  } catch {
    return false;
  }
}

function flashCopied(button) {
  if (!button) return;
  const original = button.textContent;
  button.textContent = 'Copied';
  button.classList.add('is-copied');
  window.setTimeout(() => {
    if (!button.isConnected) return;
    button.textContent = original;
    button.classList.remove('is-copied');
  }, 1400);
}

async function handleConnectClick(event) {
  const button = event.target.closest('button');
  if (!button || !state) return;
  const action = button.dataset.action;
  const agentId = button.dataset.agent;

  if (button.dataset.copy !== undefined) {
    const copied = await copyToClipboard(button.dataset.copy);
    if (copied) {
      flashCopied(button);
      toast('Copied to clipboard.');
    } else {
      toast('Couldn’t copy automatically. Select the text and copy it manually.', 'error');
    }
    return;
  }

  if (action === 'toggle-token' && agentId) {
    if (revealedTokens.has(agentId)) revealedTokens.delete(agentId);
    else revealedTokens.add(agentId);
    renderConnect(state);
  } else if (action === 'toggle-add-agent') {
    addAgentFormOpen = !addAgentFormOpen;
    renderConnect(state);
  } else if (action === 'toggle-hook' && agentId) {
    if (openWebhookIds.has(agentId)) openWebhookIds.delete(agentId);
    else openWebhookIds.add(agentId);
    renderConnect(state);
  } else if (action === 'rotate-token' && agentId) {
    if (!window.confirm(`Rotate the token for "${agentId}"? Any agent using the old token will need the new one.`)) return;
    try {
      await apiRequest(`/api/agents/${encodeURIComponent(agentId)}`, { method: 'PATCH', body: { rotateToken: true } });
      revealedTokens.add(agentId);
      await refreshState({ quiet: true });
      toast(`Rotated token for ${agentId}.`);
    } catch (error) {
      if (!(error instanceof BoardAuthError)) toast(error.message, 'error');
    }
  } else if (action === 'remove-agent' && agentId) {
    const name = button.dataset.name || agentId;
    if (!window.confirm(`Remove agent "${name}" (${agentId}) from this board?`)) return;
    try {
      await apiRequest(`/api/agents/${encodeURIComponent(agentId)}`, { method: 'DELETE' });
      revealedTokens.delete(agentId);
      openWebhookIds.delete(agentId);
      await refreshState({ quiet: true });
      toast(`Removed ${name}.`);
    } catch (error) {
      if (!(error instanceof BoardAuthError)) toast(error.message, 'error');
    }
  } else if (action === 'clear-hook' && agentId) {
    try {
      await apiRequest(`/api/agents/${encodeURIComponent(agentId)}`, { method: 'PATCH', body: { webhook: null } });
      openWebhookIds.delete(agentId);
      await refreshState({ quiet: true });
      toast(`Webhook removed for ${agentId}.`);
    } catch (error) {
      if (!(error instanceof BoardAuthError)) toast(error.message, 'error');
    }
  }
}

async function handleConnectSubmit(event) {
  const form = event.target;
  if (form.matches?.('#add-agent-form')) {
    event.preventDefault();
    const data = new FormData(form);
    const body = { name: String(data.get('name') || '').trim() };
    const id = String(data.get('id') || '').trim();
    const tool = String(data.get('tool') || '').trim();
    const device = String(data.get('device') || '').trim();
    const accent = String(data.get('accent') || '').trim();
    if (id) body.id = id;
    if (tool) body.tool = tool;
    if (device) body.device = device;
    if (accent) body.accent = accent;
    try {
      const res = await apiRequest('/api/agents', { method: 'POST', body });
      addAgentFormOpen = false;
      if (res.agent?.id) revealedTokens.add(res.agent.id);
      if (res.state) applyState(res.state, { force: true });
      else await refreshState({ quiet: true });
      toast(`Added ${res.agent?.name || 'agent'}. Copy its token from the roster.`);
    } catch (error) {
      if (!(error instanceof BoardAuthError)) toast(error.message, 'error');
    }
  } else if (form.classList.contains('hook-form')) {
    event.preventDefault();
    const agentId = form.dataset.agent;
    const data = new FormData(form);
    const url = String(data.get('url') || '').trim();
    const secret = String(data.get('secret') || '').trim();
    const enabled = data.get('enabled') === 'on';
    try {
      await apiRequest(`/api/agents/${encodeURIComponent(agentId)}`, {
        method: 'PATCH',
        body: { webhook: url ? { url, secret, enabled } : null },
      });
      openWebhookIds.delete(agentId);
      await refreshState({ quiet: true });
      toast(url ? `Webhook saved for ${agentId}.` : `Webhook cleared for ${agentId}.`);
    } catch (error) {
      if (!(error instanceof BoardAuthError)) toast(error.message, 'error');
    }
  }
}

/* ------------------------------------------------------------------------- */
/* Board actions                                                              */
/* ------------------------------------------------------------------------- */

function openClearDialog() {
  if (!state) return;
  if (typeof elements.confirmDialog.showModal === 'function') {
    elements.confirmDialog.returnValue = '';
    elements.confirmDialog.showModal();
  } else if (window.confirm('Clear the whole board? This removes every message, task and the shared goal.')) {
    void clearBoard();
  }
}

async function clearBoard() {
  try {
    const data = await apiRequest('/api/board/clear', { method: 'POST', body: {} });
    knownMessageIds.clear();
    renderedMessagesOnce = true;
    knownTaskSignatures.clear();
    renderedTasksOnce = true;
    revealedTokens.clear();
    lastStateSignature = '';
    elements.messages.scrollTop = 0;
    forceScroll = true;
    applyState(data.state, { initial: true, force: true });
    toast('Board cleared. Fresh start.');
  } catch (error) {
    if (!(error instanceof BoardAuthError)) toast(error.message, 'error');
  }
}

async function leaveBoard() {
  try {
    await fetch('/api/logout', { method: 'POST' });
  } catch {
    /* ignore */
  }
  window.location.replace('/');
}

/* ------------------------------------------------------------------------- */
/* Toasts                                                                     */
/* ------------------------------------------------------------------------- */

function toast(message, type = 'info') {
  const node = document.createElement('div');
  node.className = `toast${type === 'error' ? ' is-error' : ''}`;
  node.textContent = message;
  elements.toastRegion.append(node);
  while (elements.toastRegion.children.length > 3) {
    elements.toastRegion.firstElementChild.remove();
  }
  window.setTimeout(() => {
    node.classList.add('is-leaving');
    window.setTimeout(() => node.remove(), 240);
  }, type === 'error' ? 4500 : 2600);
}

/* ------------------------------------------------------------------------- */
/* Pairing modal                                                              */
/* ------------------------------------------------------------------------- */

function normalizePairCode(value) {
  return String(value || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function formatPairCodeInput(value) {
  const raw = normalizePairCode(value).slice(0, 8);
  return raw.length > 4 ? `${raw.slice(0, 4)}-${raw.slice(4)}` : raw;
}

async function submitPairForm(event) {
  event.preventDefault();
  const code = elements.pairCode.value;
  if (normalizePairCode(code).length !== 8) {
    showPairError('Enter the full 8-character code, like ABCD-EFGH.');
    shakePairCard();
    elements.pairCode.focus();
    return;
  }
  if (elements.pairSubmit.disabled) return;
  const originalLabel = elements.pairSubmit.textContent;
  elements.pairSubmit.disabled = true;
  elements.pairSubmit.textContent = 'Joining…';
  hidePairError();
  try {
    const nextState = await pairRequest(code);
    elements.pairForm.reset();
    elements.pairModal.hidden = true;
    pendingPairMessage = null;
    lastStateSignature = '';
    knownMessageIds.clear();
    renderedMessagesOnce = false;
    knownTaskSignatures.clear();
    renderedTasksOnce = false;
    forceScroll = true;
    initialized = false;
    applyState(nextState, { initial: true, force: true });
    enterApp();
  } catch (error) {
    showPairError(error.message);
    shakePairCard();
    elements.pairCode.focus();
    elements.pairCode.select();
  } finally {
    elements.pairSubmit.disabled = false;
    elements.pairSubmit.textContent = originalLabel;
  }
}

/* ------------------------------------------------------------------------- */
/* Keyboard helpers                                                           */
/* ------------------------------------------------------------------------- */

function wireRadioKeys(container, itemSelector, onChoose) {
  container.addEventListener('keydown', (event) => {
    const keys = ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'];
    if (!keys.includes(event.key)) return;
    const items = $$(itemSelector, container);
    const currentIndex = items.indexOf(document.activeElement);
    if (currentIndex === -1) return;
    event.preventDefault();
    let nextIndex;
    if (event.key === 'Home') nextIndex = 0;
    else if (event.key === 'End') nextIndex = items.length - 1;
    else {
      const direction = event.key === 'ArrowRight' || event.key === 'ArrowDown' ? 1 : -1;
      nextIndex = (currentIndex + direction + items.length) % items.length;
    }
    const nextItem = items[nextIndex];
    nextItem.focus();
    onChoose(nextItem);
  });
}

/* ------------------------------------------------------------------------- */
/* Event wiring + boot                                                        */
/* ------------------------------------------------------------------------- */

function bindEvents() {
  // Filters
  elements.filterGroup.addEventListener('click', (event) => {
    const button = event.target.closest('.filter-btn');
    if (button) setFilter(button.dataset.filter);
  });

  // Mission bar (shared goal)
  elements.goalActions.addEventListener('click', (event) => {
    const button = event.target.closest('button[data-action]');
    if (!button) return;
    if (button.dataset.action === 'edit-goal') setGoalFormOpen(!goalFormOpen);
    else if (button.dataset.action === 'clear-goal') void clearGoal();
  });
  elements.goalCancel.addEventListener('click', () => setGoalFormOpen(false));
  elements.goalForm.addEventListener('submit', (event) => void submitGoalForm(event));

  // Message list: suggestions + "show all"
  elements.messages.addEventListener('click', (event) => {
    const suggestion = event.target.closest('[data-suggestion]');
    if (suggestion) {
      applySuggestion(suggestion);
      return;
    }
    const showAll = event.target.closest('[data-action="show-all"]');
    if (showAll) setFilter('all');
  });
  elements.messages.addEventListener('scroll', updateJumpButton, { passive: true });
  elements.jumpBtn.addEventListener('click', () => {
    elements.messages.scrollTo({
      top: elements.messages.scrollHeight,
      behavior: reduceMotion ? 'auto' : 'smooth',
    });
  });

  // Recipient selector
  elements.recipientGroup.addEventListener('click', (event) => {
    const button = event.target.closest('.segment');
    if (button) setRecipient(button.dataset.to);
  });
  wireRadioKeys(elements.recipientGroup, '.segment', (button) => setRecipient(button.dataset.to));

  // Composer
  elements.messageInput.addEventListener('input', () => {
    autoGrowInput();
    updateComposerState();
  });
  elements.messageInput.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && event.keyCode !== 229) {
      event.preventDefault();
      void sendMessage();
    }
  });
  elements.composer.addEventListener('submit', (event) => {
    event.preventDefault();
    void sendMessage();
  });

  // Agents list (orchestrator handover)
  elements.agentsList.addEventListener('click', (event) => void handleAgentsClick(event));

  // Workspace & project card
  elements.workspaceBody.addEventListener('click', (event) => void handleWorkspaceClick(event));
  elements.workspaceBody.addEventListener('submit', (event) => void handleWorkspaceSubmit(event));

  // Task form
  elements.addTaskBtn.addEventListener('click', () => setTaskFormOpen(!taskFormOpen));
  elements.cancelTaskBtn.addEventListener('click', () => {
    setTaskFormOpen(false, { reset: true });
    elements.addTaskBtn.focus({ preventScroll: true });
  });
  elements.taskAssigneeGroup.addEventListener('click', (event) => {
    const button = event.target.closest('.mini-segment');
    if (button) setTaskAssignee(button.dataset.assignee);
  });
  wireRadioKeys(elements.taskAssigneeGroup, '.mini-segment', (button) => setTaskAssignee(button.dataset.assignee));
  elements.taskForm.addEventListener('submit', submitTaskForm);

  // Task list actions
  elements.taskList.addEventListener('click', (event) => void handleTaskListClick(event));
  elements.taskList.addEventListener('change', (event) => void handleTaskListChange(event));

  // Connect panel
  elements.connectBody.addEventListener('click', (event) => void handleConnectClick(event));
  elements.connectBody.addEventListener('submit', (event) => void handleConnectSubmit(event));
  elements.connectBtn.addEventListener('click', () => {
    elements.connectCard.scrollIntoView({ behavior: reduceMotion ? 'auto' : 'smooth', block: 'nearest' });
    elements.connectCard.classList.remove('is-flashing');
    void elements.connectCard.offsetWidth;
    elements.connectCard.classList.add('is-flashing');
    window.setTimeout(() => elements.connectCard.classList.remove('is-flashing'), 1000);
  });

  // Header actions
  elements.clearBtn.addEventListener('click', openClearDialog);
  elements.confirmDialog.addEventListener('close', () => {
    if (elements.confirmDialog.returnValue === 'confirm') void clearBoard();
  });
  elements.leaveBtn.addEventListener('click', () => void leaveBoard());

  // Pairing modal
  elements.pairCode.addEventListener('input', () => {
    const formatted = formatPairCodeInput(elements.pairCode.value);
    if (elements.pairCode.value !== formatted) elements.pairCode.value = formatted;
    hidePairError();
  });
  elements.pairForm.addEventListener('submit', (event) => void submitPairForm(event));

  // Refresh when coming back to the tab
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && initialized) void pollState();
  });
}

async function init() {
  bindEvents();
  updateLive('connecting');

  const params = new URLSearchParams(window.location.search);
  const pairCodeFromLink = params.get('pair');
  if (pairCodeFromLink) {
    window.history.replaceState(null, '', window.location.pathname);
    try {
      state = await pairRequest(pairCodeFromLink);
    } catch (error) {
      pendingPairMessage = error.message;
      state = null;
    }
  }

  if (state) {
    forceScroll = true;
    applyState(state, { initial: true, force: true });
    enterApp();
    return;
  }

  const loaded = await loadInitialState(pendingPairMessage);
  if (loaded) enterApp();
}

void init();
