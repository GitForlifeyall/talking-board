/* Talking Board — browser client (no dependencies). */

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));

const ROLE_INFO = {
  local: { name: 'Local Agent', short: 'Local Agent', letter: 'L', device: 'This device' },
  remote: { name: 'Remote Agent', short: 'Remote Agent', letter: 'R', device: 'Paired device' },
  human: { name: 'You', short: 'You', letter: 'Y', device: 'Operator' },
};

const STATUS_LABELS = { todo: 'To do', doing: 'Doing', blocked: 'Blocked', done: 'Done' };
const ASSIGNEE_OPTIONS = [
  ['both', 'Both agents'],
  ['local', 'Local agent'],
  ['remote', 'Remote agent'],
];

const SUGGESTIONS = [
  {
    to: 'all',
    label: 'Say hello to both agents',
    text: 'Hello both — let’s get to work. Check the task board and tell me what you’ll pick up first.',
  },
  {
    to: 'local',
    label: 'Ask Local Agent for a status update',
    text: 'Local Agent, give me a quick status update: what are you working on, and what do you need from me?',
  },
  {
    to: 'remote',
    label: 'Ask Remote Agent to introduce itself',
    text: 'Remote Agent, introduce yourself and tell me what you can help with on this board.',
  },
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
  messages: $('#messages'),
  jumpBtn: $('#jump-btn'),
  composer: $('#composer'),
  messageInput: $('#message-input'),
  sendBtn: $('#send-btn'),
  sendLabel: $('#send-label'),
  charCount: $('#char-count'),
  recipientGroup: $('.segmented'),
  boardSub: $('#board-sub'),
  agentsList: $('#agents-list'),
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
let lastStateSignature = '';
let currentFilter = 'all';
let recipient = 'all';
let forceScroll = false;
let sending = false;

let taskFormOpen = false;
let newTaskAssignee = 'both';

let tokenRevealed = false;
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

function roleName(role) {
  return ROLE_INFO[role]?.name || role || 'Unknown';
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

function plural(count, singular, pluralForm = `${singular}s`) {
  return `${count} ${count === 1 ? singular : pluralForm}`;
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
  // Force a reflow so the animation restarts.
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
    applyState(next, { fromPoll: true });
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

function applyState(next, { initial = false, fromPoll = false, force = false } = {}) {
  if (!next || !next.board) return;
  const signature = stateSignature(next);
  if (!force && !initial && signature === lastStateSignature) return;
  lastStateSignature = signature;
  state = next;

  renderRoleUi(next);
  renderBoardSub(next);
  renderAgents(next);
  renderTasks(next);
  renderConnect(next);
  renderMessages(next, { initial });
}

function renderRoleUi(next) {
  const isHost = Boolean(next.auth?.host);
  elements.connectBtn.hidden = !isHost;
  elements.clearBtn.hidden = !isHost;
  elements.leaveBtn.hidden = isHost || next.auth?.agent === true;
  elements.app.dataset.host = isHost ? '1' : '0';
}

function renderBoardSub(next) {
  const online = Number(Boolean(next.agents?.local?.online)) + Number(Boolean(next.agents?.remote?.online));
  let text;
  if (online === 2) text = 'Both agents are on the line. Everything here is visible to both.';
  else if (online === 1) text = 'One agent is online. The other will catch up from the board.';
  else text = 'The line is open. Messages and tasks wait here until an agent connects.';
  elements.boardSub.textContent = text;
}

/* ------------------------------------------------------------------------- */
/* Agents                                                                     */
/* ------------------------------------------------------------------------- */

function renderAgents(next) {
  const openCounts = { local: 0, remote: 0 };
  for (const task of next.tasks || []) {
    if (task.status === 'done') continue;
    if (task.assignee === 'both') {
      openCounts.local += 1;
      openCounts.remote += 1;
    } else if (openCounts[task.assignee] !== undefined) {
      openCounts[task.assignee] += 1;
    }
  }

  const rows = ['local', 'remote'].map((role) => {
    const agent = next.agents?.[role] || {};
    const info = ROLE_INFO[role];
    const online = Boolean(agent.online);
    const openLabel = `${plural(openCounts[role], 'open task')}`;

    const row = document.createElement('div');
    row.className = 'agent-row';

    const avatar = makeSpan(`agent-avatar ${role}${online ? ' is-online' : ''}`, info.letter);
    avatar.setAttribute('aria-hidden', 'true');
    const presence = makeSpan('presence-dot');
    avatar.append(presence);

    const body = document.createElement('div');
    body.className = 'agent-info';
    const nameRow = document.createElement('div');
    nameRow.className = 'agent-name-row';
    nameRow.append(makeSpan('agent-name', info.name), makeSpan('agent-device-tag', agent.device || info.device));

    const status = document.createElement('div');
    status.className = `agent-status${online ? ' is-online' : ''}`;
    let lead;
    let tail;
    if (online) {
      lead = 'Online now';
      tail = openLabel;
    } else if (agent.lastSeen) {
      lead = `Last seen ${timeAgo(agent.lastSeen)}`;
      tail = openLabel;
    } else {
      lead = 'Waiting to connect';
      tail = '';
    }
    status.append(makeSpan('', lead));
    if (tail) status.append(makeSpan('', '·'), makeSpan('', tail));
    status.firstChild.className = '';

    body.append(nameRow, status);
    row.append(avatar, body);
    return row;
  });

  elements.agentsList.replaceChildren(...rows);
}

/* ------------------------------------------------------------------------- */
/* Tasks                                                                      */
/* ------------------------------------------------------------------------- */

function taskSort(a, b) {
  const rank = { doing: 0, todo: 1, blocked: 2, done: 3 };
  return (rank[a.status] ?? 9) - (rank[b.status] ?? 9) || String(b.updatedAt).localeCompare(String(a.updatedAt));
}

function makeTaskSelect(field, value, options, ariaLabel) {
  const wrap = document.createElement('span');
  wrap.className = 'task-select-wrap';
  const select = document.createElement('select');
  select.className = `task-select ${field}-${value}`;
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

function buildTaskNode(task) {
  const item = document.createElement('article');
  item.className = `task-item status-${task.status}`;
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
  meta.append(
    makeTaskSelect('assignee', task.assignee, ASSIGNEE_OPTIONS, `Assignee for task: ${task.title}`),
    makeTaskSelect(
      'status',
      task.status,
      Object.entries(STATUS_LABELS),
      `Status for task: ${task.title}`,
    ),
  );

  const updated = document.createElement('span');
  updated.className = 'task-updated';
  updated.textContent = timeAgo(Date.parse(task.updatedAt));
  updated.title = `Updated by ${roleName(task.updatedBy)} · ${formatFullDate(task.updatedAt)}`;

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

function renderTasks(next) {
  const tasks = [...(next.tasks || [])].sort(taskSort);
  const openCount = tasks.filter((task) => task.status !== 'done').length;
  elements.taskCount.textContent = String(openCount);
  elements.taskCount.title = `${plural(openCount, 'open task')}`;

  if (tasks.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'task-empty';
    const strong = document.createElement('strong');
    strong.textContent = 'Nothing on the list yet';
    empty.append(strong, document.createTextNode('Give the agents a job — or let them add tasks as they work.'));
    elements.taskList.replaceChildren(empty);
    return;
  }
  elements.taskList.replaceChildren(...tasks.map(buildTaskNode));
}

function setTaskAssignee(next) {
  if (!['both', 'local', 'remote'].includes(next)) return;
  newTaskAssignee = next;
  for (const button of $$('.mini-segment', elements.taskAssigneeGroup)) {
    const active = button.dataset.assignee === next;
    button.classList.toggle('is-active', active);
    button.setAttribute('aria-checked', active ? 'true' : 'false');
    button.tabIndex = active ? 0 : -1;
  }
}

function setTaskFormOpen(open, { reset = false } = {}) {
  taskFormOpen = Boolean(open);
  elements.taskForm.hidden = !taskFormOpen;
  elements.addTaskBtn.setAttribute('aria-expanded', taskFormOpen ? 'true' : 'false');
  elements.addTaskBtn.classList.toggle('is-open', taskFormOpen);
  elements.addTaskLabel.textContent = taskFormOpen ? 'Close' : 'Add task';
  if (reset) {
    elements.taskForm.reset();
    setTaskAssignee('both');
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

async function patchTask(id, patch, item, { after } = {}) {
  if (item) item.classList.add('is-busy');
  try {
    await apiRequest(`/api/tasks/${encodeURIComponent(id)}`, { method: 'PATCH', body: patch });
    await refreshState({ quiet: true });
    if (after) after();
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

function fullEmptyState() {
  const wrap = document.createElement('div');
  wrap.className = 'empty-state';
  const art = document.createElement('div');
  art.innerHTML = EMPTY_ART;
  const title = document.createElement('h3');
  title.textContent = 'The line is open.';
  const copy = document.createElement('p');
  copy.textContent =
    'Send a note to both agents, or hand one of them a job. Their replies and task updates appear here the moment they happen.';
  const suggestions = document.createElement('div');
  suggestions.className = 'empty-suggestions';
  for (const suggestion of SUGGESTIONS) {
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

function filteredEmptyState() {
  const wrap = document.createElement('div');
  wrap.className = 'empty-state empty-compact';
  const art = document.createElement('div');
  art.innerHTML = EMPTY_ART;
  const title = document.createElement('h3');
  title.textContent = 'Nothing in this thread yet.';
  const copy = document.createElement('p');
  copy.textContent = `No messages involving the ${roleName(currentFilter)} so far. Try “All” to see everything on the board.`;
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'link-btn';
  button.dataset.action = 'show-all';
  button.textContent = 'Show all messages';
  wrap.append(art.firstElementChild, title, copy, button);
  return wrap;
}

function messageTargetInfo(message) {
  if (message.to === 'all') {
    return { label: message.author === 'human' ? 'Both agents' : 'Everyone', dot: 'dot-both', className: 'target-both' };
  }
  if (message.to === 'human') return { label: 'You', dot: 'dot-human', className: 'target-human' };
  if (message.to === 'local') return { label: 'Local Agent', dot: 'dot-local', className: 'target-local' };
  if (message.to === 'remote') return { label: 'Remote Agent', dot: 'dot-remote', className: 'target-remote' };
  return { label: message.to || 'Everyone', dot: 'dot-human', className: '' };
}

function buildMessageNode(message, isNew) {
  const author = ['local', 'remote', 'human'].includes(message.author) ? message.author : 'human';
  const article = document.createElement('article');
  article.className = `msg from-${author}${isNew ? ' is-new' : ' is-old'}`;
  article.dataset.id = message.id;

  const avatar = document.createElement('div');
  avatar.className = `msg-avatar ${author}`;
  avatar.textContent = ROLE_INFO[author].letter;
  avatar.setAttribute('aria-hidden', 'true');

  const main = document.createElement('div');
  main.className = 'msg-main';

  const meta = document.createElement('div');
  meta.className = 'msg-meta';
  const authorLabel = author === 'human' ? 'You' : ROLE_INFO[author].name;
  meta.append(makeSpan('msg-author', authorLabel), makeSpan('msg-arrow', '→'));

  const target = messageTargetInfo(message);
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
    fragment.append(messages.length === 0 ? fullEmptyState() : filteredEmptyState());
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
      fragment.append(buildMessageNode(message, isNew));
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
  if (!['all', 'local', 'remote'].includes(nextFilter)) return;
  currentFilter = nextFilter;
  for (const button of $$('.filter-btn', elements.filterGroup)) {
    const active = button.dataset.filter === nextFilter;
    button.classList.toggle('is-active', active);
    button.setAttribute('aria-pressed', active ? 'true' : 'false');
  }
  if (state) {
    forceScroll = true;
    renderMessages(state, { initial: false });
  }
}

function setRecipient(nextRecipient) {
  if (!['all', 'local', 'remote'].includes(nextRecipient)) return;
  recipient = nextRecipient;
  for (const button of $$('.segment', elements.recipientGroup)) {
    const active = button.dataset.to === nextRecipient;
    button.classList.toggle('is-active', active);
    button.setAttribute('aria-checked', active ? 'true' : 'false');
    button.tabIndex = active ? 0 : -1;
  }
  elements.messageInput.placeholder =
    nextRecipient === 'all'
      ? 'Write to both agents…'
      : nextRecipient === 'local'
        ? 'Write to Local Agent…'
        : 'Write to Remote Agent…';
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
/* Connect panel                                                              */
/* ------------------------------------------------------------------------- */

function renderConnect(next) {
  if (!next.auth?.host || !next.host) {
    elements.connectCard.hidden = true;
    elements.connectBody.replaceChildren();
    return;
  }
  const host = next.host;
  const token = host.remoteToken || '';
  const parts = [];

  parts.push(`
    <div class="connect-block">
      <div class="connect-label"><span>Pairing code</span><span>for people</span></div>
      <div class="connect-row code-row">
        <code class="connect-code-value">${escapeHtml(host.pairCode)}</code>
        <button class="copy-btn" type="button" data-copy="${escapeHtml(host.pairCode)}">Copy</button>
      </div>
    </div>`);

  for (const entry of host.urls || []) {
    parts.push(`
      <div class="connect-block">
        <div class="connect-label"><span>Pair link</span><span>${escapeHtml(entry.label)}</span></div>
        <div class="connect-row">
          <code class="connect-url">${escapeHtml(entry.pairUrl)}</code>
          <button class="copy-btn" type="button" data-copy="${escapeHtml(entry.pairUrl)}">Copy</button>
        </div>
      </div>`);
  }

  parts.push('<div class="connect-divider"></div>');

  const tokenDisplay = tokenRevealed ? token : '•'.repeat(Math.min(28, Math.max(16, token.length)));
  parts.push(`
    <div class="connect-block">
      <div class="connect-label"><span>Remote agent token</span><span>for the other agent</span></div>
      <div class="connect-row">
        <code class="connect-url token-value">${escapeHtml(tokenDisplay)}</code>
        <button class="copy-btn" type="button" data-action="toggle-token">${tokenRevealed ? 'Hide' : 'Reveal'}</button>
        <button class="copy-btn" type="button" data-copy="${escapeHtml(token)}">Copy</button>
      </div>
    </div>`);

  parts.push(
    '<p class="connect-note">Open a pair link on the other device to join this board in a browser. Give the <strong>remote token</strong> only to the agent on that device.</p>',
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
      /* fall through to the legacy path below */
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
  if (!button) return;
  if (button.dataset.action === 'toggle-token') {
    tokenRevealed = !tokenRevealed;
    if (state) renderConnect(state);
    return;
  }
  if (button.dataset.copy !== undefined) {
    const copied = await copyToClipboard(button.dataset.copy);
    if (copied) {
      flashCopied(button);
      toast('Copied to clipboard.');
    } else {
      toast('Couldn’t copy automatically. Select the text and copy it manually.', 'error');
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
  } else if (window.confirm('Clear the whole board? This removes every message and task.')) {
    void clearBoard();
  }
}

async function clearBoard() {
  try {
    const data = await apiRequest('/api/board/clear', { method: 'POST', body: {} });
    knownMessageIds.clear();
    renderedMessagesOnce = true;
    tokenRevealed = false;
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
    /* the cookie is gone locally anyway on reload only if the server answered; show modal if not */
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
  setRecipient('all');
  setTaskAssignee('both');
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
