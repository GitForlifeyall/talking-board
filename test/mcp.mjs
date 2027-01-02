/**
 * Tests for the Talking Board MCP stdio server (mcp.mjs).
 * Run: node test/mcp.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import {
  api,
  cleanEnv,
  makeTempDir,
  removeDir,
  sleep,
  startTestServer,
} from './helpers.mjs';

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MCP_PATH = path.join(PROJECT_ROOT, 'mcp.mjs');

class McpHarness {
  constructor(env, name = 'mcp') {
    this.name = name;
    this.nextId = 0;
    this.pending = new Map();
    this.stderr = '';
    this.unexpected = [];
    this.child = spawn(process.execPath, [MCP_PATH], {
      cwd: PROJECT_ROOT,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.exited = new Promise((resolve) => {
      this.child.once('exit', (code, signal) => {
        for (const { reject, timer } of this.pending.values()) {
          clearTimeout(timer);
          reject(new Error(`${name} exited early (code ${code}, signal ${signal}). stderr: ${this.stderr}`));
        }
        this.pending.clear();
        resolve({ code, signal });
      });
    });
    readline.createInterface({ input: this.child.stdout }).on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let message;
      try {
        message = JSON.parse(trimmed);
      } catch {
        this.unexpected.push(line);
        return;
      }
      if (message.id !== undefined && message.id !== null && this.pending.has(message.id)) {
        const { resolve, timer } = this.pending.get(message.id);
        clearTimeout(timer);
        this.pending.delete(message.id);
        resolve(message);
      } else {
        this.unexpected.push(message);
      }
    });
    this.child.stderr.setEncoding('utf8');
    this.child.stderr.on('data', (chunk) => {
      this.stderr += chunk;
    });
  }

  sendRaw(message) {
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  request(method, params, { timeoutMs = 15000 } = {}) {
    const id = ++this.nextId;
    const promise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Timed out waiting for ${method}. stderr: ${this.stderr}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
    });
    this.sendRaw({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) });
    return promise;
  }

  notify(method, params) {
    this.sendRaw({ jsonrpc: '2.0', method, ...(params === undefined ? {} : { params }) });
  }

  callTool(name, args = {}, opts) {
    return this.request('tools/call', { name, arguments: args }, opts);
  }

  async close() {
    try {
      this.child.stdin.end();
    } catch {
      /* ignore */
    }
    const result = await Promise.race([this.exited, sleep(1500).then(() => null)]);
    if (!result) {
      this.child.kill();
      await Promise.race([this.exited, sleep(1000)]);
    }
    return result;
  }
}

function toolText(response) {
  assert.ok(response.result, `expected a tool result, got: ${JSON.stringify(response)}`);
  assert.ok(Array.isArray(response.result.content) && response.result.content.length > 0);
  return response.result.content.map((part) => part.text || '').join('\n');
}

async function initialize(harness) {
  const response = await harness.request('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'talking-board-tests', version: '1.0.0' },
  });
  assert.equal(response.jsonrpc, '2.0');
  assert.equal(response.result.protocolVersion, '2025-06-18');
  assert.equal(response.result.serverInfo.name, 'talking-board');
  assert.ok(response.result.capabilities.tools);
  assert.match(response.result.instructions, /Talking Board/);
  harness.notify('notifications/initialized');
  return response;
}

test('MCP server exposes board tools and drives an agent workflow', async () => {
  const srv = await startTestServer();
  const mcpData = makeTempDir('tb-mcp-data-');
  const harness = new McpHarness(
    cleanEnv({
      TALKING_BOARD_DATA: mcpData,
      TALKING_BOARD_URL: srv.base,
      TALKING_BOARD_TOKEN: srv.config.remoteToken,
      TALKING_BOARD_ROLE: 'remote',
    }),
  );
  try {
    await initialize(harness);
    const ping = await harness.request('ping');
    assert.deepEqual(ping.result, {});

    const list = await harness.request('tools/list');
    const tools = list.result.tools;
    assert.deepEqual(
      tools.map((tool) => tool.name).sort(),
      [
        'board_create_task',
        'board_read',
        'board_send',
        'board_set_goal',
        'board_set_orchestrator',
        'board_set_project',
        'board_update_task',
        'board_wait',
      ],
    );
    for (const tool of tools) {
      assert.equal(tool.inputSchema.type, 'object');
      assert.ok(tool.description.length > 20, tool.name);
    }

    // board_read on an empty board.
    let read = await harness.callTool('board_read', {});
    assert.equal(read.result.isError, false);
    let text = toolText(read);
    assert.match(text, /YOU: Remote Agent \(role: remote, device: Paired device\)/);
    assert.match(text, /PARTNER: Local Agent \(role: local\) - not connected yet/);
    assert.match(text, /\(no messages yet\)/);
    assert.match(text, /\(no tasks\)/);

    // board_send "other" resolves to the partner agent and wakes it.
    const sent = await harness.callTool('board_send', { text: 'Hello Local from MCP', to: 'other' });
    assert.equal(sent.result.isError, false);
    text = toolText(sent);
    assert.match(text, /^Sent to Local Agent\. Message id: msg_[a-f0-9]+ \(seq 1\)\.$/);
    let state = (await api(srv.base, 'GET', '/api/state', { token: srv.config.localToken })).data;
    assert.equal(state.messages.length, 1);
    assert.equal(state.messages[0].author, 'remote');
    assert.equal(state.messages[0].to, 'local');
    assert.equal(state.messages[0].text, 'Hello Local from MCP');

    // board_send "human" reports to the operator without waking the partner.
    const note = await harness.callTool('board_send', { text: 'Status note for human', to: 'human' });
    assert.match(toolText(note), /^Sent to Human\./);
    let localEvents = (await api(srv.base, 'GET', '/api/agent/events?after=0', { token: srv.config.localToken })).data.items;
    assert.equal(localEvents.length, 1);
    assert.equal(localEvents[0].text, 'Hello Local from MCP');

    // Invalid board_send arguments are tool errors, not crashes.
    const badText = await harness.callTool('board_send', {});
    assert.equal(badText.result.isError, true);
    assert.match(toolText(badText), /text must be a non-empty string/);
    const badTo = await harness.callTool('board_send', { text: 'hi', to: 'partner' });
    assert.equal(badTo.result.isError, true);
    assert.match(toolText(badTo), /to must be one of: all, other, human/);

    // board_create_task maps "other" -> local and "both" -> both, relative to the caller.
    const created = await harness.callTool('board_create_task', {
      title: 'Check the supplier list',
      details: 'Top three options',
      assignee: 'other',
    });
    assert.equal(created.result.isError, false);
    text = toolText(created);
    assert.match(text, /^Created \[tsk_[a-f0-9]+\] TODO \| assigned to Local Agent \| "Check the supplier list"/);
    assert.match(text, /Details: Top three options/);
    const taskId = text.match(/tsk_[a-f0-9]+/)[0];
    state = (await api(srv.base, 'GET', '/api/state', { token: srv.config.localToken })).data;
    let task = state.tasks.find((entry) => entry.id === taskId);
    assert.ok(task);
    assert.equal(task.assignee, 'local');
    assert.equal(task.createdBy, 'remote');
    assert.equal(task.details, 'Top three options');
    localEvents = (await api(srv.base, 'GET', '/api/agent/events?after=0', { token: srv.config.localToken })).data.items;
    assert.ok(localEvents.some((event) => event.type === 'task.created' && event.taskId === taskId));

    const shared = await harness.callTool('board_create_task', { title: 'Shared cleanup', assignee: 'both' });
    assert.match(toolText(shared), /TASK|TODO/);
    state = (await api(srv.base, 'GET', '/api/state', { token: srv.config.localToken })).data;
    const sharedTask = state.tasks.find((entry) => entry.title === 'Shared cleanup');
    assert.equal(sharedTask.assignee, 'both');

    // board_update_task: status, details, and hand-off via "me".
    const doing = await harness.callTool('board_update_task', { id: taskId, status: 'doing' });
    assert.equal(doing.result.isError, false);
    assert.match(toolText(doing), /DOING \| assigned to Local Agent/);
    const blocked = await harness.callTool('board_update_task', { id: taskId, details: 'Blocked on price', status: 'blocked' });
    assert.match(toolText(blocked), /BLOCKED \| assigned to Local Agent/);
    const mine = await harness.callTool('board_update_task', { id: taskId, assignee: 'me' });
    assert.match(toolText(mine), /BLOCKED \| assigned to Remote Agent/);
    state = (await api(srv.base, 'GET', '/api/state', { token: srv.config.localToken })).data;
    task = state.tasks.find((entry) => entry.id === taskId);
    assert.equal(task.status, 'blocked');
    assert.equal(task.assignee, 'remote');
    assert.equal(task.details, 'Blocked on price');
    assert.equal(task.updatedBy, 'remote');

    // Update validation errors.
    const noFields = await harness.callTool('board_update_task', { id: taskId });
    assert.equal(noFields.result.isError, true);
    assert.match(toolText(noFields), /Provide at least one field to update/);
    const badStatus = await harness.callTool('board_update_task', { id: taskId, status: 'finished' });
    assert.equal(badStatus.result.isError, true);
    assert.match(toolText(badStatus), /status must be one of: todo, doing, blocked, done/);
    const missing = await harness.callTool('board_update_task', { id: 'tsk_missing', status: 'done' });
    assert.equal(missing.result.isError, true);
    assert.match(toolText(missing), /no longer exists/);

    // board_read honours limit and excludes done tasks unless includeDone is set.
    read = await harness.callTool('board_read', { limit: 1 });
    text = toolText(read);
    assert.match(text, /showing 1\)/);
    assert.match(text, /Status note for human/);
    assert.ok(!text.includes('Hello Local from MCP'));

    // board_wait long-polls and returns the wake digest when local messages remote.
    const waiting = harness.callTool('board_wait', { timeoutSeconds: 8 }, { timeoutMs: 16000 });
    await sleep(300);
    const posted = await api(srv.base, 'POST', '/api/messages', {
      token: srv.config.localToken,
      body: { text: 'Ping remote via MCP wait', to: 'remote' },
    });
    assert.equal(posted.status, 201);
    const woken = await waiting;
    assert.equal(woken.result.isError, false);
    text = toolText(woken);
    assert.match(text, /^WOKEN - 1 new item addressed to you:/);
    assert.match(text, /MESSAGE from Local Agent -> Remote Agent: Ping remote via MCP wait/);
    assert.match(text, /YOU: Remote Agent \(role: remote/);

    // Cursor was consumed by board_wait.
    const noActivity = await harness.callTool('board_wait', { timeoutSeconds: 0 });
    assert.equal(noActivity.result.isError, false);
    assert.match(toolText(noActivity), /^No new activity for you in the last 0s\./);

    // Finish the task; done tasks disappear from the default digest but show with includeDone.
    const finished = await harness.callTool('board_update_task', { id: taskId, status: 'done' });
    assert.match(toolText(finished), /DONE \| assigned to Remote Agent/);
    const openOnly = toolText(await harness.callTool('board_read', {}));
    assert.ok(!openOnly.includes('"Check the supplier list"'));
    const withDone = toolText(await harness.callTool('board_read', { includeDone: true }));
    assert.match(withDone, /DONE \| assigned to Remote Agent \| "Check the supplier list"/);

    // Unknown tool and unknown method are JSON-RPC errors.
    const unknownTool = await harness.callTool('board_delete_everything', {});
    assert.equal(unknownTool.error?.code, -32602);
    const unknownMethod = await harness.request('does/not/exist');
    assert.equal(unknownMethod.error?.code, -32601);

    await sleep(80);
    assert.deepEqual(harness.unexpected, []);
  } finally {
    const exit = await harness.close();
    assert.equal(exit?.code, 0, `mcp exited with ${JSON.stringify(exit)}; stderr: ${harness.stderr}`);
    assert.equal(harness.stderr, '');
    await srv.close();
    removeDir(mcpData);
  }
});

test('MCP server reports auth failures and unreachable boards as tool errors', async () => {
  const srv = await startTestServer();
  const mcpData = makeTempDir('tb-mcp-err-');
  const badToken = new McpHarness(
    cleanEnv({
      TALKING_BOARD_DATA: mcpData,
      TALKING_BOARD_URL: srv.base,
      TALKING_BOARD_TOKEN: 'definitely-not-a-real-token',
    }),
  );
  let unreachable;
  try {
    await initialize(badToken);
    const read = await badToken.callTool('board_read', {});
    assert.equal(read.result.isError, true);
    assert.match(toolText(read), /Not authorised/);
    const wait = await badToken.callTool('board_wait', { timeoutSeconds: 0 });
    assert.equal(wait.result.isError, true);
    assert.match(toolText(wait), /Not authorised/);
  } finally {
    const exit = await badToken.close();
    assert.equal(exit?.code, 0);
  }

  // Point a second MCP server at a port where nothing is listening.
  const base = srv.base;
  await srv.close();
  try {
    unreachable = new McpHarness(
      cleanEnv({
        TALKING_BOARD_DATA: mcpData,
        TALKING_BOARD_URL: base,
        TALKING_BOARD_TOKEN: 'whatever',
      }),
    );
    await initialize(unreachable);
    const read = await unreachable.callTool('board_read', {});
    assert.equal(read.result.isError, true);
    assert.match(toolText(read), /could not be reached/);
  } finally {
    if (unreachable) await unreachable.close();
    removeDir(mcpData);
  }
});

test('MCP server discovers the local agent token from data/config.json', async () => {
  const srv = await startTestServer();
  const harness = new McpHarness(cleanEnv({ TALKING_BOARD_DATA: srv.dataDir }));
  try {
    await initialize(harness);
    const read = await harness.callTool('board_read', {});
    assert.equal(read.result.isError, false);
    const text = toolText(read);
    assert.match(text, /YOU: Local Agent \(role: local, device: This device\)/);
    assert.match(text, /PARTNER: Remote Agent \(role: remote\)/);
    const sent = await harness.callTool('board_send', { text: 'Local default target' });
    assert.match(toolText(sent), /^Sent to everyone \(other agents \+ human\)\./);
    const state = (await api(srv.base, 'GET', '/api/state', { token: srv.config.localToken })).data;
    assert.equal(state.messages[0].author, 'local');
    assert.equal(state.messages[0].to, 'all');
  } finally {
    const exit = await harness.close();
    assert.equal(exit?.code, 0, `stderr: ${harness.stderr}`);
    await srv.close();
  }
});

test('MCP orchestrator tools manage goal, project/GitHub repo, and handover', async () => {
  const srv = await startTestServer({ localBypass: true });
  const localHarness = new McpHarness(
    cleanEnv({
      TALKING_BOARD_DATA: srv.dataDir,
      TALKING_BOARD_URL: srv.base,
      TALKING_BOARD_TOKEN: srv.config.localToken,
      TALKING_BOARD_ROLE: 'local',
    }),
    'mcp-local',
  );
  const remoteHarness = new McpHarness(
    cleanEnv({
      TALKING_BOARD_DATA: srv.dataDir,
      TALKING_BOARD_URL: srv.base,
      TALKING_BOARD_TOKEN: srv.config.remoteToken,
      TALKING_BOARD_ROLE: 'remote',
    }),
    'mcp-remote',
  );
  try {
    await initialize(localHarness);
    await initialize(remoteHarness);

    // Host sets shared workspace so agents see it.
    const ws = await api(srv.base, 'POST', '/api/workspace', {
      body: { path: 'G:\\Shared Drives\\Team', label: 'Team Drive', provider: 'Google Drive' },
    });
    assert.equal(ws.status, 200);

    // Non-orchestrator (remote) cannot set goal, project, or orchestrator.
    const deniedGoal = await remoteHarness.callTool('board_set_goal', { text: 'Nope' });
    assert.equal(deniedGoal.result.isError, true);
    assert.match(toolText(deniedGoal), /orchestrator/i);
    const deniedProject = await remoteHarness.callTool('board_set_project', { name: 'nope' });
    assert.equal(deniedProject.result.isError, true);

    // Default orchestrator (local) sets goal and project.
    const goalRes = await localHarness.callTool('board_set_goal', { text: 'Ship v2 board', details: 'Green tests' });
    assert.equal(goalRes.result.isError, false);
    assert.match(toolText(goalRes), /Shared goal set: "Ship v2 board"/);

    const projRes = await localHarness.callTool('board_set_project', {
      name: 'talking-board',
      repo: 'owner/talking-board',
      branch: 'main',
      folder: 'talking-board',
      details: 'Zero deps Node ESM',
    });
    assert.equal(projRes.result.isError, false);
    assert.match(toolText(projRes), /Project recorded: talking-board \(owner\/talking-board\) on main/);

    // Local (orchestrator) board_read includes workspace, project, goal, and orchestrator prompt.
    const orchRead = toolText(await localHarness.callTool('board_read', {}));
    assert.match(orchRead, /\[ORCHESTRATOR\]/);
    assert.match(orchRead, /G:\\Shared Drives\\Team/);
    assert.match(orchRead, /owner\/talking-board/);
    assert.match(orchRead, /ORCHESTRATOR JOB/);
    assert.match(orchRead, /gh repo create/);

    // Hand over orchestrator role to remote.
    const handover = await localHarness.callTool('board_set_orchestrator', { agent: 'remote' });
    assert.equal(handover.result.isError, false);
    assert.match(toolText(handover), /Orchestrator is now Remote Agent \(remote\)/);

    // Now remote sees the orchestrator job and can steer; local cannot.
    const remoteRead = toolText(await remoteHarness.callTool('board_read', {}));
    assert.match(remoteRead, /ORCHESTRATOR JOB/);
    assert.match(remoteRead, /gh repo create/);
    const localDenied = await localHarness.callTool('board_set_goal', { text: 'Old orch tries' });
    assert.equal(localDenied.result.isError, true);
    const remoteGoal = await remoteHarness.callTool('board_set_goal', { text: 'New orch goal' });
    assert.equal(remoteGoal.result.isError, false);
  } finally {
    await localHarness.close();
    await remoteHarness.close();
    await srv.close();
  }
});
