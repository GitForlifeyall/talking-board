/**
 * Tests for the wake bridge (bridge.mjs) using a fake agent via --exec.
 * Run: node test/bridge.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import {
  api,
  cleanEnv,
  makeTempDir,
  pair,
  removeDir,
  sleep,
  startTestServer,
  waitFor,
} from './helpers.mjs';

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BRIDGE_PATH = path.join(PROJECT_ROOT, 'bridge.mjs');

function spawnBridge({ base, token, role, stateDir, logFile, extraArgs = [], extraEnv = {} }) {
  const child = spawn(
    process.execPath,
    [
      BRIDGE_PATH,
      '--role',
      role,
      '--url',
      base,
      '--token',
      token,
      '--exec',
      'node test/fake-agent.mjs',
      ...extraArgs,
    ],
    {
      cwd: PROJECT_ROOT,
      env: cleanEnv({
        TALKING_BOARD_STATE_DIR: stateDir,
        FAKE_AGENT_LOG: logFile,
        OPENCODE_SESSION_ID: 'parent-session',
        OPENCODE_CLIENT: 'test',
        ...extraEnv,
      }),
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  let output = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    output += chunk;
  });
  child.stderr.on('data', (chunk) => {
    output += chunk;
  });
  const exited = new Promise((resolve) => {
    child.once('exit', (code, signal) => resolve({ code, signal }));
  });
  return {
    child,
    get output() {
      return output;
    },
    exited,
    async stop() {
      if (child.exitCode !== null) return;
      child.kill();
      const first = await Promise.race([exited, sleep(1500).then(() => null)]);
      if (!first) {
        child.kill('SIGKILL');
        await Promise.race([exited, sleep(1500)]);
      }
    },
  };
}

function readLog(logFile) {
  if (!existsSync(logFile)) return [];
  return readFileSync(logFile, 'utf8')
    .split(/\r?\n/)
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line));
}

async function waitForBridgeConnected(base, token, bridges) {
  await waitFor(
    async () => {
      const state = (await api(base, 'GET', '/api/state', { token })).data;
      return state.agents.local.connections >= 1 || state.agents.remote.connections >= 1;
    },
    {
      timeoutMs: 8000,
      label: `bridge SSE connection (${bridges.map((bridge) => bridge.output).join('\n')})`,
    },
  );
}

test('bridge wakes the agent for new items only, passes the prompt, and strips OpenCode env', async () => {
  const srv = await startTestServer();
  const { localToken } = srv.config;
  const stateDir = makeTempDir('tb-bridge-state-');
  const logFile = path.join(stateDir, 'fake-agent.log');
  let bridge;
  try {
    const human = (await pair(srv.base, srv.config.pairCode)).cookie;
    // Existing history must be ignored unless --catch-up is passed.
    const old = await api(srv.base, 'POST', '/api/messages', { cookie: human, body: { text: 'Old history for local', to: 'local' } });
    assert.equal(old.status, 201);

    bridge = spawnBridge({ base: srv.base, token: localToken, role: 'local', stateDir, logFile });
    await waitForBridgeConnected(srv.base, localToken, [bridge]);
    await sleep(700);
    assert.deepEqual(readLog(logFile), [], 'existing history should not wake the bridge');
    assert.match(bridge.output, /ignoring existing history|Starting at seq 1/);

    // A new message addressed to local wakes the agent.
    const fresh = await api(srv.base, 'POST', '/api/messages', { cookie: human, body: { text: 'New request for local', to: 'local' } });
    assert.equal(fresh.status, 201);
    await waitFor(() => readLog(logFile).length >= 1, {
      timeoutMs: 10000,
      label: `fake agent wake (bridge output: ${bridge.output})`,
    });
    const entry = readLog(logFile)[0];
    assert.equal(entry.role, 'local');
    assert.equal(entry.url, srv.base);
    assert.equal(entry.items.length, 1);
    assert.equal(entry.items[0].type, 'message');
    assert.equal(entry.items[0].actor, 'human');
    assert.equal(entry.items[0].to, 'local');
    assert.equal(entry.items[0].text, 'New request for local');
    assert.equal(entry.items[0].seq, fresh.data.message.seq);
    assert.equal(entry.items[0].messageId, fresh.data.message.id);
    assert.match(entry.prompt, /^Talking Board wake-up for the Local Agent\./);
    assert.match(entry.prompt, /New request for local/);
    assert.match(entry.prompt, /board_read/);
    assert.ok(!entry.prompt.includes('Old history for local'), 'history must not leak into the prompt');
    assert.deepEqual(entry.opencodeEnv, [], 'OPENCODE_* variables must be stripped from the child environment');

    // The fake agent replied through the real API; the board shows it.
    const state = (await api(srv.base, 'GET', '/api/state', { token: localToken })).data;
    const reply = state.messages.find((message) => message.id === entry.replyId);
    assert.ok(reply, 'fake agent reply should be on the board');
    assert.equal(reply.author, 'local');
    assert.equal(reply.to, 'human');
    assert.match(reply.text, /^Fake agent ack \(local\): New request for local/);

    // A message addressed only to remote must not wake the local bridge.
    await api(srv.base, 'POST', '/api/messages', { cookie: human, body: { text: 'Only for remote agent', to: 'remote' } });
    await sleep(800);
    assert.equal(readLog(logFile).length, 1);

    assert.match(bridge.output, /Waking Local Agent with 1 new item/);
    assert.match(bridge.output, /Agent run finished/);
  } finally {
    if (bridge) await bridge.stop();
    await srv.close();
    removeDir(stateDir);
  }
});

test('bridge --catch-up processes existing history and resumes from its saved cursor', async () => {
  const srv = await startTestServer();
  const { localToken } = srv.config;
  const stateDir = makeTempDir('tb-bridge-state-');
  const logFile = path.join(stateDir, 'fake-agent.log');
  const cursorFile = path.join(stateDir, 'bridge-local.json');
  let bridge;
  try {
    const human = (await pair(srv.base, srv.config.pairCode)).cookie;
    await api(srv.base, 'POST', '/api/messages', { cookie: human, body: { text: 'First message before bridge', to: 'local' } });

    bridge = spawnBridge({ base: srv.base, token: localToken, role: 'local', stateDir, logFile, extraArgs: ['--catch-up'] });
    await waitFor(() => readLog(logFile).length >= 1, {
      timeoutMs: 10000,
      label: `catch-up wake (bridge output: ${bridge.output})`,
    });
    const first = readLog(logFile)[0];
    assert.equal(first.items.length, 1);
    assert.equal(first.items[0].text, 'First message before bridge');
    assert.match(first.prompt, /First message before bridge/);

    // The bridge advances its own cursor to the board head (including its own reply).
    await waitFor(() => {
      if (!existsSync(cursorFile)) return false;
      return JSON.parse(readFileSync(cursorFile, 'utf8')).lastSeq >= 2;
    }, { label: 'bridge cursor persisted' });
    await bridge.stop();
    bridge = null;

    // While the bridge is offline, another message for local arrives.
    await api(srv.base, 'POST', '/api/messages', { cookie: human, body: { text: 'While bridge was offline', to: 'local' } });

    bridge = spawnBridge({ base: srv.base, token: localToken, role: 'local', stateDir, logFile });
    await waitFor(() => readLog(logFile).length >= 2, {
      timeoutMs: 10000,
      label: `resumed wake (bridge output: ${bridge.output})`,
    });
    const second = readLog(logFile)[1];
    assert.equal(second.items.length, 1);
    assert.equal(second.items[0].text, 'While bridge was offline');
    assert.match(second.prompt, /While bridge was offline/);
    assert.ok(!second.prompt.includes('First message before bridge'), 'already-processed items must not replay');
    assert.match(bridge.output, /Resuming from seq/);

    await waitFor(() => {
      const saved = JSON.parse(readFileSync(cursorFile, 'utf8'));
      return saved.lastSeq >= 4;
    }, { label: 'bridge cursor advanced again' });
  } finally {
    if (bridge) await bridge.stop();
    await srv.close();
    removeDir(stateDir);
  }
});

test('bridge rejects a mismatched role token and bad invocations', async () => {
  const srv = await startTestServer();
  try {
    // --role local with the remote token continues as remote (the token wins) is not an error,
    // but a human token cannot be used by a bridge.
    const human = (await pair(srv.base, srv.config.pairCode)).cookie;
    const out = await new Promise((resolve) => {
      const child = spawn(
        process.execPath,
        [BRIDGE_PATH, '--role', 'local', '--url', srv.base, '--token', 'not-a-token', '--exec', 'node test/fake-agent.mjs'],
        { cwd: PROJECT_ROOT, env: cleanEnv({}), stdio: ['ignore', 'pipe', 'pipe'] },
      );
      let text = '';
      child.stdout.on('data', (chunk) => {
        text += chunk;
      });
      child.stderr.on('data', (chunk) => {
        text += chunk;
      });
      child.once('exit', (code) => resolve({ code, text }));
    });
    assert.notEqual(out.code, 0);
    assert.match(out.text, /Not authorised/);

    const noRunner = await new Promise((resolve) => {
      const child = spawn(process.execPath, [BRIDGE_PATH, '--role', 'local'], { cwd: PROJECT_ROOT, env: cleanEnv({}), stdio: ['ignore', 'pipe', 'pipe'] });
      let text = '';
      child.stderr.on('data', (chunk) => {
        text += chunk;
      });
      child.once('exit', (code) => resolve({ code, text }));
    });
    assert.equal(noRunner.code, 2);
    assert.match(noRunner.text, /Choose an agent runner/);
    assert.ok(human);
  } finally {
    await srv.close();
  }
});

test('bridge --webhook-port verifies signatures and passes full orchestrator prompt on promotion', async () => {
  const srv = await startTestServer({ localBypass: true });
  const stateDir = makeTempDir('tb-bridge-hook-');
  const logFile = path.join(stateDir, 'fake-agent.log');
  const secret = 'wh-secret-123';
  let bridge;
  try {
    // Pick an available port by starting the bridge with --webhook-port 0 and parsing its log.
    bridge = spawnBridge({
      base: srv.base,
      token: srv.config.remoteToken,
      role: 'remote',
      stateDir,
      logFile,
      extraArgs: ['--webhook-port', '0', '--webhook-host', '127.0.0.1', '--webhook-secret', secret],
    });
    const hookUrl = await waitFor(
      () => {
        const match = bridge.output.match(/on (http:\/\/127\.0\.0\.1:\d+\/hook)/);
        return match ? match[1] : null;
      },
      { timeoutMs: 8000, label: `webhook listener startup (${bridge.output})` },
    );

    // Point remote agent's webhook at the bridge listener.
    const setHook = await api(srv.base, 'PATCH', '/api/agents/remote', {
      body: { webhook: { url: hookUrl, secret, enabled: true } },
    });
    assert.equal(setHook.status, 200);

    // Bad signature must be rejected.
    const badSig = await fetch(hookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Talking-Board-Signature': 'sha256=deadbeef' },
      body: JSON.stringify({ agent: 'remote', items: [] }),
    });
    assert.equal(badSig.status, 401);

    // Set shared workspace & project, then promote remote to orchestrator.
    await api(srv.base, 'POST', '/api/workspace', { body: { path: 'G:\\Shared\\Team', label: 'Google Drive' } });
    await api(srv.base, 'POST', '/api/project', { body: { name: 'orbital', branch: 'main' } });
    await api(srv.base, 'POST', '/api/orchestrator', { body: { agent: 'remote' } });

    await waitFor(
      () => readLog(logFile).some((entry) => entry.prompt.includes('ORCHESTRATOR JOB')),
      { timeoutMs: 10000, label: `orchestrator promotion wake (${bridge.output})` },
    );
    const entry = readLog(logFile).find((item) => item.prompt.includes('ORCHESTRATOR JOB'));
    assert.equal(entry.role, 'remote');
    assert.match(entry.prompt, /gh repo create/);
    assert.match(entry.prompt, /G:\\Shared\\Team/);
    assert.match(entry.prompt, /orbital/);
    assert.deepEqual(entry.opencodeEnv, []);
  } finally {
    if (bridge) await bridge.stop();
    await srv.close();
    removeDir(stateDir);
  }
});
