/**
 * Smoke tests for the Talking Board server, HTTP API, wake rules, SSE and CLI.
 * Run: node test/smoke.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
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

const execFileAsync = promisify(execFile);
const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function openSse(base, auth = {}) {
  const controller = new AbortController();
  const headers = { Accept: 'text/event-stream' };
  if (auth.token) headers.Authorization = `Bearer ${auth.token}`;
  if (auth.cookie) headers.Cookie = auth.cookie;
  const events = [];
  const errors = [];
  let status = 0;
  let contentType = '';
  const ready = (async () => {
    const response = await fetch(`${base}/api/events`, { headers, signal: controller.signal });
    status = response.status;
    contentType = response.headers.get('content-type') || '';
    if (!response.ok) return;
    (async () => {
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n');
          let index;
          while ((index = buffer.indexOf('\n\n')) !== -1) {
            const block = buffer.slice(0, index);
            buffer = buffer.slice(index + 2);
            let event = 'message';
            const data = [];
            for (const line of block.split('\n')) {
              if (line.startsWith('event:')) event = line.slice(6).trim();
              else if (line.startsWith('data:')) data.push(line.slice(5).trimStart());
            }
            if (data.length === 0) continue;
            let parsed;
            try {
              parsed = JSON.parse(data.join('\n'));
            } catch {
              parsed = data.join('\n');
            }
            events.push({ event, data: parsed });
          }
        }
      } catch (error) {
        if (error?.name !== 'AbortError') errors.push(error);
      }
    })();
  })();
  return {
    ready,
    events,
    errors,
    get status() {
      return status;
    },
    get contentType() {
      return contentType;
    },
    waitEvent(predicate, label = 'SSE event', timeoutMs = 4000) {
      return waitFor(() => events.find(predicate), { timeoutMs, intervalMs: 20, label });
    },
    close() {
      controller.abort();
    },
  };
}

test('health, static files, headers and access control', async () => {
  const srv = await startTestServer();
  try {
    const health = await api(srv.base, 'GET', '/health');
    assert.equal(health.status, 200);
    assert.deepEqual(health.data, { ok: true, service: 'talking-board', seq: 0 });

    const index = await fetch(`${srv.base}/`);
    assert.equal(index.status, 200);
    assert.match(index.headers.get('content-type'), /text\/html/);
    assert.match(index.headers.get('content-security-policy'), /script-src 'self'/);
    assert.match(index.headers.get('content-security-policy'), /frame-ancestors 'none'/);
    assert.equal(index.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(index.headers.get('x-frame-options'), 'DENY');
    const html = await index.text();
    assert.match(html, /Talking Board/);
    assert.match(html, /id="messages"/);

    const assets = [
      ['/styles.css', /text\/css/],
      ['/app.js', /javascript/],
      ['/favicon.svg', /svg/],
      ['/robots.txt', /text\/plain/],
    ];
    for (const [file, type] of assets) {
      const res = await fetch(`${srv.base}${file}`);
      assert.equal(res.status, 200, file);
      assert.match(res.headers.get('content-type'), type, file);
    }

    for (const bad of ['/server.mjs', '/../server.mjs', '/%2e%2e/server.mjs', '/data/config.json', '/nope']) {
      const res = await api(srv.base, 'GET', bad);
      assert.equal(res.status, 404, bad);
    }

    const unauthState = await api(srv.base, 'GET', '/api/state');
    assert.equal(unauthState.status, 401);
    assert.match(unauthState.data.error, /Not authorised/);
    assert.equal((await api(srv.base, 'GET', '/api/events')).status, 401);
    assert.equal((await api(srv.base, 'GET', '/api/me')).status, 401);
    assert.equal((await api(srv.base, 'POST', '/api/messages', { body: { text: 'hi' } })).status, 401);
    assert.equal((await api(srv.base, 'POST', '/api/tasks', { body: { title: 'hi' } })).status, 401);
    assert.equal((await api(srv.base, 'POST', '/api/inbox/wait', { body: {} })).status, 401);
    assert.equal((await api(srv.base, 'GET', '/api/agent/events?after=0')).status, 401);
    assert.equal((await api(srv.base, 'POST', '/api/board/clear', { body: {} })).status, 401);

    // Wrong tokens are rejected, never treated as host.
    assert.equal((await api(srv.base, 'GET', '/api/state', { token: 'nope' })).status, 401);
    assert.equal((await api(srv.base, 'POST', '/api/board/clear', { token: 'nope', body: {} })).status, 401);

    assert.equal((await api(srv.base, 'GET', '/api/nope', { token: srv.config.localToken })).status, 404);
    assert.equal((await api(srv.base, 'POST', '/')).status, 405);
  } finally {
    await srv.close();
  }
});

test('pairing code and session cookie', async () => {
  const srv = await startTestServer();
  try {
    const wrong = await api(srv.base, 'POST', '/api/pair', { body: { code: 'AAAA-AAAA' } });
    assert.equal(wrong.status, 401);
    assert.match(wrong.data.error, /pairing code/i);
    assert.equal((await api(srv.base, 'POST', '/api/pair', { body: {} })).status, 401);

    // Codes are case-insensitive and ignore dashes/spaces.
    const ok = await pair(srv.base, srv.config.pairCode.toLowerCase());
    assert.equal(ok.status, 200);
    assert.equal(ok.data.ok, true);
    assert.equal(ok.data.state.auth.role, 'human');
    assert.equal(ok.data.state.auth.host, false);
    assert.equal(ok.data.state.host, undefined);
    assert.match(ok.cookie, /^tb_session=/);
    const setCookie = ok.headers.get('set-cookie');
    assert.match(setCookie, /HttpOnly/);
    assert.match(setCookie, /SameSite=Lax/);

    const state = await api(srv.base, 'GET', '/api/state', { cookie: ok.cookie });
    assert.equal(state.status, 200);
    assert.equal(state.data.auth.role, 'human');
    assert.equal(state.data.auth.host, false);
    assert.equal((await api(srv.base, 'GET', '/api/state', { cookie: 'other=1' })).status, 401);

    // Paired browsers cannot clear the board or read wake events.
    assert.equal((await api(srv.base, 'POST', '/api/board/clear', { cookie: ok.cookie, body: {} })).status, 403);
    assert.equal((await api(srv.base, 'GET', '/api/agent/events?after=0', { cookie: ok.cookie })).status, 403);

    const out = await api(srv.base, 'POST', '/api/logout', { cookie: ok.cookie });
    assert.equal(out.status, 200);
    assert.match(out.headers.get('set-cookie'), /Max-Age=0/);
  } finally {
    await srv.close();
  }
});

test('agent tokens identify local and remote agents without host powers', async () => {
  const srv = await startTestServer();
  try {
    for (const role of ['local', 'remote']) {
      const token = role === 'local' ? srv.config.localToken : srv.config.remoteToken;
      const me = await api(srv.base, 'GET', '/api/me', { token });
      assert.equal(me.status, 200);
      assert.deepEqual(me.data, {
        role,
        name: role === 'local' ? 'Local Agent' : 'Remote Agent',
        host: false,
        agent: true,
      });
      const state = await api(srv.base, 'GET', '/api/state', { token });
      assert.equal(state.status, 200);
      assert.equal(state.data.auth.role, role);
      assert.equal(state.data.auth.agent, true);
      assert.equal(state.data.auth.host, false);
      assert.equal(state.data.me.role, role);
      assert.equal(state.data.host, undefined);
      assert.equal((await api(srv.base, 'POST', '/api/board/clear', { token, body: {} })).status, 403);
    }
  } finally {
    await srv.close();
  }
});

test('messages validate input and wake only the right agents', async () => {
  const srv = await startTestServer();
  const { localToken, remoteToken } = srv.config;
  try {
    const human = (await pair(srv.base, srv.config.pairCode)).cookie;

    assert.equal((await api(srv.base, 'POST', '/api/messages', { token: localToken, body: { text: '   ' } })).status, 400);
    assert.equal((await api(srv.base, 'POST', '/api/messages', { token: localToken, body: { text: 'x'.repeat(4001) } })).status, 400);
    assert.equal((await api(srv.base, 'POST', '/api/messages', { token: localToken, body: { text: 'hi', to: 'nobody' } })).status, 400);
    assert.equal((await api(srv.base, 'POST', '/api/messages', { cookie: human, body: { text: 'hi', to: 'other' } })).status, 400);
    assert.equal((await api(srv.base, 'POST', '/api/messages', { cookie: human, body: { text: 'hi', to: 'human' } })).status, 400);
    assert.equal((await api(srv.base, 'POST', '/api/messages', { token: localToken, body: '{bad json', headers: { 'Content-Type': 'application/json' } })).status, 400);

    // 1. human -> all wakes both
    const m1 = await api(srv.base, 'POST', '/api/messages', { cookie: human, body: { text: 'Hello both', to: 'all' } });
    assert.equal(m1.status, 201);
    assert.equal(m1.data.message.author, 'human');
    assert.equal(m1.data.message.to, 'all');
    assert.equal(m1.data.message.seq, 1);
    assert.match(m1.data.message.id, /^msg_[a-f0-9]+$/);
    // 2. local -> all wakes only remote
    const m2 = await api(srv.base, 'POST', '/api/messages', { token: localToken, body: { text: 'Local to everyone', to: 'all' } });
    assert.equal(m2.status, 201);
    // 3. local -> other resolves to remote
    const m3 = await api(srv.base, 'POST', '/api/messages', { token: localToken, body: { text: 'Local to partner', to: 'other' } });
    assert.equal(m3.status, 201);
    assert.equal(m3.data.message.to, 'remote');
    // 4. remote -> human wakes nobody
    const m4 = await api(srv.base, 'POST', '/api/messages', { token: remoteToken, body: { text: 'Remote reports to human', to: 'human' } });
    assert.equal(m4.status, 201);
    // 5. human -> local wakes only local
    const m5 = await api(srv.base, 'POST', '/api/messages', { cookie: human, body: { text: 'Only for local', to: 'local' } });
    assert.equal(m5.status, 201);
    // 6. remote -> local wakes local
    const m6 = await api(srv.base, 'POST', '/api/messages', { token: remoteToken, body: { text: 'Remote to local', to: 'local' } });
    assert.equal(m6.status, 201);
    // 7. remote -> other resolves to local
    const m7 = await api(srv.base, 'POST', '/api/messages', { token: remoteToken, body: { text: 'Remote to partner', to: 'other' } });
    assert.equal(m7.status, 201);
    assert.equal(m7.data.message.to, 'local');

    // Default recipient is "all".
    const m8 = await api(srv.base, 'POST', '/api/messages', { token: localToken, body: { text: 'Default target' } });
    assert.equal(m8.data.message.to, 'all');

    const localEvents = (await api(srv.base, 'GET', '/api/agent/events?after=0', { token: localToken })).data;
    const remoteEvents = (await api(srv.base, 'GET', '/api/agent/events?after=0', { token: remoteToken })).data;
    assert.equal(localEvents.boardSeq, 8);
    assert.equal(remoteEvents.boardSeq, 8);
    // local: human->all (1), human->local (5), remote->local (6), remote->other (7)
    assert.deepEqual(localEvents.items.map((item) => item.messageId), [m1, m5, m6, m7].map((m) => m.data.message.id));
    // remote: human->all (1), local->all (2), local->other (3), default->all (8)
    assert.deepEqual(remoteEvents.items.map((item) => item.messageId), [m1, m2, m3, m8].map((m) => m.data.message.id));
    assert.ok(localEvents.items.every((item) => item.actor !== 'local'));
    assert.ok(remoteEvents.items.every((item) => item.actor !== 'remote'));
    // "after" filters events already seen.
    const afterFirst = (await api(srv.base, 'GET', `/api/agent/events?after=${m1.data.message.seq}`, { token: localToken })).data;
    assert.deepEqual(afterFirst.items.map((item) => item.messageId), [m5, m6, m7].map((m) => m.data.message.id));

    // The whole board is visible to both agents and to the human.
    const localState = (await api(srv.base, 'GET', '/api/state', { token: localToken })).data;
    assert.equal(localState.messages.length, 8);
    assert.equal(localState.messages[3].text, 'Remote reports to human');
    const humanState = (await api(srv.base, 'GET', '/api/state', { cookie: human })).data;
    assert.equal(humanState.messages.length, 8);
  } finally {
    await srv.close();
  }
});

test('inbox wait long-polls, consumes wake events, and times out quietly', async () => {
  const srv = await startTestServer();
  const { localToken, remoteToken } = srv.config;
  try {
    const human = (await pair(srv.base, srv.config.pairCode)).cookie;
    assert.equal((await api(srv.base, 'POST', '/api/inbox/wait', { cookie: human, body: { timeoutSeconds: 0 } })).status, 403);

    // Zero-timeout check is immediately empty.
    const empty = await api(srv.base, 'POST', '/api/inbox/wait', { token: localToken, body: { timeoutSeconds: 0 } });
    assert.equal(empty.status, 200);
    assert.equal(empty.data.woken, false);
    assert.deepEqual(empty.data.items, []);
    assert.equal(empty.data.board.you.role, 'local');

    // Long poll wakes when a message addressed to local arrives.
    const pending = api(srv.base, 'POST', '/api/inbox/wait', { token: localToken, body: { timeoutSeconds: 10 } });
    await sleep(150);
    await api(srv.base, 'POST', '/api/messages', { token: remoteToken, body: { text: 'ping local', to: 'local' } });
    const woke = await pending;
    assert.equal(woke.status, 200);
    assert.equal(woke.data.woken, true);
    assert.equal(woke.data.items.length, 1);
    assert.equal(woke.data.items[0].type, 'message');
    assert.equal(woke.data.items[0].actor, 'remote');
    assert.equal(woke.data.items[0].text, 'ping local');
    assert.ok(woke.data.cursor >= 1);
    assert.equal(woke.data.board.messages.length, 1);

    // Cursor was consumed: a zero-timeout check is empty again.
    const afterConsume = await api(srv.base, 'POST', '/api/inbox/wait', { token: localToken, body: { timeoutSeconds: 0 } });
    assert.equal(afterConsume.data.woken, false);

    // A message to someone else does not wake local; the wait times out.
    const started = Date.now();
    const waiting = api(srv.base, 'POST', '/api/inbox/wait', { token: localToken, body: { timeoutSeconds: 1 } });
    await sleep(150);
    await api(srv.base, 'POST', '/api/messages', { cookie: human, body: { text: 'only remote hears this', to: 'remote' } });
    const timedOut = await waiting;
    assert.equal(timedOut.status, 200);
    assert.equal(timedOut.data.woken, false);
    assert.equal(timedOut.data.timeoutSeconds, 1);
    assert.ok(Date.now() - started >= 900, 'wait should have waited about a second');

    // Remote was woken by the human's message to remote.
    const remoteWoke = await api(srv.base, 'POST', '/api/inbox/wait', { token: remoteToken, body: { timeoutSeconds: 0 } });
    assert.equal(remoteWoke.data.woken, true);
    assert.equal(remoteWoke.data.items.length, 1);
    assert.equal(remoteWoke.data.items[0].text, 'only remote hears this');

    // Two waiters for the same agent: only the first gets the batch; the second times out.
    const firstWaiter = api(srv.base, 'POST', '/api/inbox/wait', { token: remoteToken, body: { timeoutSeconds: 3 } });
    await sleep(120);
    const secondWaiter = api(srv.base, 'POST', '/api/inbox/wait', { token: remoteToken, body: { timeoutSeconds: 1 } });
    await sleep(120);
    await api(srv.base, 'POST', '/api/messages', { token: localToken, body: { text: 'batch for remote', to: 'remote' } });
    const firstResult = await firstWaiter;
    const secondResult = await secondWaiter;
    assert.equal(firstResult.data.woken, true);
    assert.equal(firstResult.data.items[0].text, 'batch for remote');
    assert.equal(secondResult.data.woken, false);

    // Waiter validates its timeout: non-numeric is rejected, negatives clamp to an immediate check.
    assert.equal((await api(srv.base, 'POST', '/api/inbox/wait', { token: localToken, body: { timeoutSeconds: 'soon' } })).status, 400);
    const clamped = await api(srv.base, 'POST', '/api/inbox/wait', { token: localToken, body: { timeoutSeconds: -10 } });
    assert.equal(clamped.status, 200);
    assert.equal(clamped.data.woken, false);
  } finally {
    await srv.close();
  }
});

test('SSE streams state snapshots to browsers and agents', async () => {
  const srv = await startTestServer();
  const { localToken, remoteToken } = srv.config;
  const streams = [];
  try {
    const human = (await pair(srv.base, srv.config.pairCode)).cookie;

    const bad = openSse(srv.base, { token: 'not-a-token' });
    streams.push(bad);
    await bad.ready;
    assert.equal(bad.status, 401);

    const remoteStream = openSse(srv.base, { token: remoteToken });
    streams.push(remoteStream);
    await remoteStream.ready;
    assert.equal(remoteStream.status, 200);
    assert.match(remoteStream.contentType, /text\/event-stream/);
    const first = await remoteStream.waitEvent(
      (evt) => evt.event === 'state' && evt.data?.auth?.role === 'remote',
      'initial remote snapshot',
    );
    assert.equal(first.data.agents.remote.online, true);
    assert.ok(first.data.agents.remote.connections >= 1);
    assert.equal(first.data.host, undefined);
    assert.deepEqual(first.data.messages, []);

    const humanStream = openSse(srv.base, { cookie: human });
    streams.push(humanStream);
    await humanStream.ready;
    assert.equal(humanStream.status, 200);
    const humanFirst = await humanStream.waitEvent(
      (evt) => evt.event === 'state' && evt.data?.auth?.role === 'human' && evt.data.auth.host === false,
      'initial human snapshot',
    );
    assert.equal(humanFirst.data.host, undefined);

    // Another SSE client (the remote agent) is visible to the human as online.
    const humanSeesRemote = await humanStream.waitEvent(
      (evt) => evt.event === 'state' && evt.data?.agents?.remote?.connections >= 1,
      'human sees remote agent online',
    );
    assert.equal(humanSeesRemote.data.agents.remote.online, true);

    // An agent message is pushed live to both streams.
    const posted = await api(srv.base, 'POST', '/api/messages', { token: localToken, body: { text: 'live update', to: 'all' } });
    assert.equal(posted.status, 201);
    const remoteUpdate = await remoteStream.waitEvent(
      (evt) => evt.event === 'state' && evt.data?.messages?.some((m) => m.text === 'live update'),
      'remote receives live message',
    );
    assert.equal(remoteUpdate.data.messages.at(-1).author, 'local');
    const humanUpdate = await humanStream.waitEvent(
      (evt) => evt.event === 'state' && evt.data?.messages?.some((m) => m.text === 'live update'),
      'human receives live message',
    );
    assert.equal(humanUpdate.data.messages.at(-1).text, 'live update');

    // Closing the remote stream clears its connection count.
    remoteStream.close();
    const closedUpdate = await humanStream.waitEvent(
      (evt) => evt.event === 'state' && evt.data?.agents?.remote?.connections === 0,
      'remote disconnect reflected',
    );
    assert.equal(closedUpdate.data.agents.remote.online, true); // still "recent" thanks to lastSeen
    assert.deepEqual(remoteStream.errors, []);
  } finally {
    for (const stream of streams) stream.close();
    await srv.close();
  }
});

test('tasks validate input and wake the right participants', async () => {
  const srv = await startTestServer();
  const { localToken, remoteToken } = srv.config;
  try {
    const human = (await pair(srv.base, srv.config.pairCode)).cookie;
    const eventsFor = async (token) => (await api(srv.base, 'GET', '/api/agent/events?after=0', { token })).data.items;

    // Validation.
    assert.equal((await api(srv.base, 'POST', '/api/tasks', { token: localToken, body: { title: '  ' } })).status, 400);
    assert.equal((await api(srv.base, 'POST', '/api/tasks', { token: localToken, body: { title: 'x'.repeat(161) } })).status, 400);
    assert.equal((await api(srv.base, 'POST', '/api/tasks', { token: localToken, body: { title: 'ok', assignee: 'me' } })).status, 400);
    assert.equal((await api(srv.base, 'POST', '/api/tasks', { cookie: human, body: { title: 'ok', assignee: 'nobody' } })).status, 400);
    assert.equal((await api(srv.base, 'POST', '/api/tasks', { token: localToken, body: { title: 'ok', details: 'd'.repeat(2001) } })).status, 400);

    // 1. Human creates a task for local -> local woken, remote not.
    const t1 = await api(srv.base, 'POST', '/api/tasks', {
      cookie: human,
      body: { title: 'Research suppliers', details: 'Find three options', assignee: 'local' },
    });
    assert.equal(t1.status, 201);
    const task1 = t1.data.task;
    assert.match(task1.id, /^tsk_[a-f0-9]+$/);
    assert.equal(task1.status, 'todo');
    assert.equal(task1.assignee, 'local');
    assert.equal(task1.createdBy, 'human');
    assert.equal(task1.details, 'Find three options');
    let localEv = await eventsFor(localToken);
    let remoteEv = await eventsFor(remoteToken);
    assert.equal(localEv.length, 1);
    assert.equal(localEv[0].type, 'task.created');
    assert.equal(localEv[0].taskId, task1.id);
    assert.equal(localEv[0].actor, 'human');
    assert.equal(localEv[0].seq, task1.seq);
    assert.equal(remoteEv.length, 0);

    // 2. Local creates a task for remote -> remote woken, local not.
    const t2 = await api(srv.base, 'POST', '/api/tasks', { token: localToken, body: { title: 'Local asks remote', assignee: 'remote' } });
    assert.equal(t2.status, 201);
    remoteEv = await eventsFor(remoteToken);
    assert.equal(remoteEv.at(-1).type, 'task.created');
    assert.equal(remoteEv.at(-1).taskId, t2.data.task.id);
    assert.ok(!(await eventsFor(localToken)).some((e) => e.taskId === t2.data.task.id));

    // 3. Local creates a task for itself/both -> never wakes itself.
    const t3 = await api(srv.base, 'POST', '/api/tasks', { token: localToken, body: { title: 'Local solo', assignee: 'local' } });
    const t4 = await api(srv.base, 'POST', '/api/tasks', { token: localToken, body: { title: 'Shared work', assignee: 'both' } });
    assert.equal(t3.status, 201);
    assert.equal(t4.status, 201);
    assert.ok(!(await eventsFor(localToken)).some((e) => e.taskId === t3.data.task.id));
    // "both" wakes the partner.
    assert.ok((await eventsFor(remoteToken)).some((e) => e.taskId === t4.data.task.id && e.type === 'task.created'));

    // 4. Remote moves human's task to doing -> wakes local (assignee), not remote (actor).
    const patch1 = await api(srv.base, 'PATCH', `/api/tasks/${task1.id}`, { token: remoteToken, body: { status: 'doing' } });
    assert.equal(patch1.status, 200);
    assert.equal(patch1.data.task.status, 'doing');
    assert.equal(patch1.data.task.updatedBy, 'remote');
    localEv = await eventsFor(localToken);
    const doingEvent = localEv.filter((e) => e.taskId === task1.id && e.type === 'task.updated').at(-1);
    assert.equal(doingEvent.status, 'doing');
    assert.equal(doingEvent.actor, 'remote');
    assert.ok(!(await eventsFor(remoteToken)).some((e) => e.taskId === task1.id && e.type === 'task.updated' && e.actor === 'remote'));

    // 5. Hand-off: local hands its own task to remote -> wakes remote.
    const handoff = await api(srv.base, 'PATCH', `/api/tasks/${t3.data.task.id}`, { token: localToken, body: { assignee: 'remote' } });
    assert.equal(handoff.status, 200);
    assert.equal(handoff.data.task.assignee, 'remote');
    assert.ok((await eventsFor(remoteToken)).some((e) => e.taskId === t3.data.task.id && e.type === 'task.updated' && e.assignee === 'remote'));
    assert.ok(!(await eventsFor(localToken)).some((e) => e.taskId === t3.data.task.id && e.type === 'task.updated'));

    // 6. Human completes remote-assigned task created by local -> wakes both.
    const done = await api(srv.base, 'PATCH', `/api/tasks/${t3.data.task.id}`, { cookie: human, body: { status: 'done' } });
    assert.equal(done.status, 200);
    assert.equal(done.data.task.status, 'done');
    assert.ok((await eventsFor(localToken)).some((e) => e.taskId === t3.data.task.id && e.status === 'done'));
    assert.ok((await eventsFor(remoteToken)).some((e) => e.taskId === t3.data.task.id && e.status === 'done'));

    // 7. A no-op update does not bump the board sequence or emit an event.
    const before = (await api(srv.base, 'GET', '/api/state', { token: localToken })).data.board.seq;
    const noop = await api(srv.base, 'PATCH', `/api/tasks/${task1.id}`, { cookie: human, body: { status: 'doing' } });
    assert.equal(noop.status, 200);
    const after = (await api(srv.base, 'GET', '/api/state', { token: localToken })).data.board.seq;
    assert.equal(after, before);

    // Validation on update.
    assert.equal((await api(srv.base, 'PATCH', `/api/tasks/${task1.id}`, { token: localToken, body: { status: 'nope' } })).status, 400);
    assert.equal((await api(srv.base, 'PATCH', `/api/tasks/${task1.id}`, { token: localToken, body: { title: '' } })).status, 400);
    assert.equal((await api(srv.base, 'PATCH', `/api/tasks/${task1.id}`, { token: localToken, body: { assignee: 'other' } })).status, 400);
    assert.equal((await api(srv.base, 'PATCH', '/api/tasks/tsk_doesnotexist', { token: localToken, body: { status: 'done' } })).status, 404);
    assert.equal((await api(srv.base, 'DELETE', '/api/tasks/tsk_doesnotexist', { token: localToken })).status, 404);

    // 8. Deleting a task wakes its assignee and agent creator (except the actor).
    const del = await api(srv.base, 'DELETE', `/api/tasks/${t2.data.task.id}`, { token: localToken });
    assert.equal(del.status, 200);
    assert.equal(del.data.task.id, t2.data.task.id);
    assert.ok((await eventsFor(remoteToken)).some((e) => e.taskId === t2.data.task.id && e.type === 'task.removed'));
    const state = (await api(srv.base, 'GET', '/api/state', { token: localToken })).data;
    assert.equal(state.tasks.length, 3);
    assert.ok(!state.tasks.some((task) => task.id === t2.data.task.id));
    // Full task fields are present for UI rendering.
    assert.ok(state.tasks.every((task) => task.title && task.status && task.assignee && task.updatedAt && task.createdAt));
  } finally {
    await srv.close();
  }
});

test('loopback host mode exposes connect info, clears the board, and data persists', async () => {
  const dataDir = makeTempDir();
  let srv = await startTestServer({ localBypass: true, dataDir });
  try {
    const hostState = await api(srv.base, 'GET', '/api/state');
    assert.equal(hostState.status, 200);
    assert.equal(hostState.data.auth.host, true);
    assert.equal(hostState.data.auth.role, 'human');
    const host = hostState.data.host;
    assert.equal(host.pairCode, srv.config.pairCode);
    assert.equal(host.remoteToken, srv.config.remoteToken);
    assert.equal(host.localUrl, `http://localhost:${srv.port}`);
    assert.ok(Array.isArray(host.urls) && host.urls.length >= 1);
    for (const entry of host.urls) {
      assert.match(entry.url, /^http:\/\//);
      assert.equal(entry.pairUrl, `${entry.url}/?pair=${host.pairCode}`);
      assert.ok(entry.label && entry.address);
    }
    assert.deepEqual(host.recommended, host.urls[0]);
    assert.match(host.pairCode, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    // Labels never duplicate the interface name.
    for (const entry of host.urls) {
      assert.ok(!/·\s*Wi-Fi$/i.test(entry.label), `unexpected label: ${entry.label}`);
      assert.ok(!/·\s*Tailscale$/i.test(entry.label), `unexpected label: ${entry.label}`);
    }

    // Token auth wins over loopback bypass.
    const remoteMe = await api(srv.base, 'GET', '/api/me', { token: srv.config.remoteToken });
    assert.deepEqual(remoteMe.data, { role: 'remote', name: 'Remote Agent', host: false, agent: true });
    // Host browsers cannot use agent-only endpoints.
    assert.equal((await api(srv.base, 'POST', '/api/inbox/wait', { body: { timeoutSeconds: 0 } })).status, 403);
    assert.equal((await api(srv.base, 'GET', '/api/agent/events?after=0')).status, 403);

    // Host messages wake agents; host-created tasks wake assignees.
    assert.equal((await api(srv.base, 'POST', '/api/messages', { body: { text: 'from host browser', to: 'all' } })).status, 201);
    assert.equal((await api(srv.base, 'POST', '/api/tasks', { body: { title: 'Host task', assignee: 'local' } })).status, 201);
    const localEventsBefore = (await api(srv.base, 'GET', '/api/agent/events?after=0', { token: srv.config.localToken })).data.items;
    assert.equal(localEventsBefore.length, 2);
    assert.deepEqual(localEventsBefore.map((item) => item.type), ['message', 'task.created']);

    const beforeClear = (await api(srv.base, 'GET', '/api/state')).data;
    assert.equal(beforeClear.messages.length, 1);
    assert.equal(beforeClear.tasks.length, 1);
    assert.ok(beforeClear.board.seq >= 2);

    const clear = await api(srv.base, 'POST', '/api/board/clear', { body: {} });
    assert.equal(clear.status, 200);
    assert.equal(clear.data.state.board.seq, 0);
    assert.deepEqual(clear.data.state.messages, []);
    assert.deepEqual(clear.data.state.tasks, []);
    assert.equal(clear.data.state.auth.host, true);
    assert.equal((await api(srv.base, 'GET', '/health')).data.seq, 0);

    // Persist content, shut down, restart on the same data dir.
    assert.equal((await api(srv.base, 'POST', '/api/messages', { body: { text: 'persist me', to: 'local' } })).status, 201);
    const persistedTask = await api(srv.base, 'POST', '/api/tasks', { body: { title: 'Persisted task', assignee: 'remote' } });
    const savedConfig = { ...srv.config };
    await srv.close({ keepData: true });
    srv = null;

    const second = await startTestServer({ localBypass: true, dataDir });
    srv = second;
    assert.equal(second.config.pairCode, savedConfig.pairCode);
    assert.equal(second.config.localToken, savedConfig.localToken);
    assert.equal(second.config.remoteToken, savedConfig.remoteToken);
    const reloaded = (await api(second.base, 'GET', '/api/state')).data;
    assert.equal(reloaded.messages.length, 1);
    assert.equal(reloaded.messages[0].text, 'persist me');
    assert.equal(reloaded.tasks.length, 1);
    assert.equal(reloaded.tasks[0].id, persistedTask.data.task.id);
    assert.equal(reloaded.tasks[0].title, 'Persisted task');
    // Cleared-board cursors start from zero, so the new event is wake-worthy.
    const localEvents = (await api(second.base, 'GET', '/api/agent/events?after=0', { token: second.config.localToken })).data;
    assert.equal(localEvents.items.length, 1);
    assert.equal(localEvents.items[0].text, 'persist me');
  } finally {
    if (srv) await srv.close();
    removeDir(dataDir);
  }
});

test('CLI reads and sends through the board API', async () => {
  const srv = await startTestServer();
  try {
    const env = cleanEnv({});
    const run = (args) => execFileAsync(process.execPath, [path.join(PROJECT_ROOT, 'bin', 'board.mjs'), ...args], {
      cwd: PROJECT_ROOT,
      env,
      encoding: 'utf8',
    });
    const conn = ['--url', srv.base];
    const say = await run(['say', 'hello from the cli', '--to', 'other', ...conn, '--token', srv.config.localToken, '--role', 'local']);
    assert.match(say.stdout, /Sent to Remote Agent/);

    const read = await run(['read', '--json', ...conn, '--token', srv.config.remoteToken, '--role', 'remote']);
    const digest = JSON.parse(read.stdout);
    assert.equal(digest.you.role, 'remote');
    assert.equal(digest.messages[0].text, 'hello from the cli');
    assert.equal(digest.messages[0].to, 'remote');

    const status = await run(['status', ...conn, '--token', srv.config.remoteToken, '--role', 'remote']);
    assert.match(status.stdout, /Remote Agent \(remote\)/);
    assert.match(status.stdout, /Partner: Local Agent/);

    const add = await run(['add-task', 'CLI task', '--assignee', 'other', ...conn, '--token', srv.config.remoteToken, '--role', 'remote']);
    assert.match(add.stdout, /Created .*assigned to Local Agent.*"CLI task"/);
    const taskId = add.stdout.match(/tsk_[a-f0-9]+/)[0];
    const update = await run(['update-task', taskId, '--status', 'done', ...conn, '--token', srv.config.localToken, '--role', 'local']);
    assert.match(update.stdout, /DONE .*assigned to Local Agent/);

    const bad = await run(['say', 'hello', '--to', 'nobody', ...conn, '--token', srv.config.localToken]).catch((error) => error);
    assert.equal(bad.code, 1);
    assert.match(bad.stderr, /--to must be one of/);
  } finally {
    await srv.close();
  }
});

test('multi-agent roster, goal, orchestrator, workspace, project and webhooks work end-to-end', async () => {
  const srv = await startTestServer({ localBypass: true });
  const receivedHooks = [];
  const hookServer = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks);
      receivedHooks.push({
        headers: req.headers,
        raw: raw.toString('utf8'),
        body: JSON.parse(raw.toString('utf8')),
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"ok":true}');
    });
  });
  await new Promise((resolve) => hookServer.listen(0, '127.0.0.1', resolve));
  const hookUrl = `http://127.0.0.1:${hookServer.address().port}/hook`;
  const hookSecret = 'test-hook-secret';

  try {
    // Non-host cannot add agents.
    assert.equal((await api(srv.base, 'POST', '/api/agents', { token: srv.config.localToken, body: { name: 'Codex' } })).status, 403);

    // Host adds a third agent with a webhook.
    const added = await api(srv.base, 'POST', '/api/agents', {
      body: { id: 'codex', name: 'Codex', tool: 'Codex', device: 'Dev-PC', accent: 'violet' },
    });
    assert.equal(added.status, 201);
    const codexToken = added.data.agent.token;
    assert.ok(codexToken);

    const hooked = await api(srv.base, 'PATCH', '/api/agents/codex', {
      body: { webhook: { url: hookUrl, secret: hookSecret, enabled: true } },
    });
    assert.equal(hooked.status, 200);

    // Workspace & project validation and updates.
    assert.equal((await api(srv.base, 'POST', '/api/project', { body: { name: 'bad', repo: 'not a valid repo!' } })).status, 400);
    assert.equal((await api(srv.base, 'POST', '/api/workspace', { token: codexToken, body: { path: 'G:\\nope' } })).status, 403);

    const ws = await api(srv.base, 'POST', '/api/workspace', {
      body: { path: 'G:\\Shared Drives\\Apps', label: 'Google Drive', provider: 'Google Drive', notes: 'Mounted on all PCs' },
    });
    assert.equal(ws.status, 200);
    assert.equal(ws.data.workspace.path, 'G:\\Shared Drives\\Apps');

    const proj = await api(srv.base, 'POST', '/api/project', {
      body: { name: 'demo-app', repo: '', branch: 'main', folder: 'demo-app' },
    });
    assert.equal(proj.status, 200);
    assert.equal(proj.data.project.name, 'demo-app');

    // Promote codex to orchestrator — webhook should fire with HMAC signature + full orchestrator prompt.
    const promoted = await api(srv.base, 'POST', '/api/orchestrator', { body: { agent: 'codex' } });
    assert.equal(promoted.status, 200);
    assert.equal(promoted.data.orchestrator, 'codex');

    await waitFor(
      () => receivedHooks.some((h) => h.body.event === 'orchestrator.changed'),
      { timeoutMs: 5000, label: 'codex orchestrator webhook delivery' },
    );
    const orchHook = receivedHooks.find((h) => h.body.event === 'orchestrator.changed');
    const expectedSig = `sha256=${crypto.createHmac('sha256', hookSecret).update(orchHook.raw).digest('hex')}`;
    assert.equal(orchHook.headers['x-talking-board-signature'], expectedSig);
    assert.equal(orchHook.headers['x-talking-board-agent'], 'codex');
    assert.equal(orchHook.body.agent, 'codex');
    assert.match(orchHook.body.prompt, /ORCHESTRATOR JOB/);
    assert.match(orchHook.body.prompt, /gh repo create/);
    assert.match(orchHook.body.prompt, /G:\\Shared Drives\\Apps/);
    assert.match(orchHook.body.prompt, /demo-app/);

    // Clear board clears goal, keeps workspace/project/orchestrator.
    await api(srv.base, 'POST', '/api/goal', { body: { text: 'Temp goal' } });
    const cleared = await api(srv.base, 'POST', '/api/board/clear', { body: {} });
    assert.equal(cleared.status, 200);
    assert.equal(cleared.data.state.goal, null);
    assert.equal(cleared.data.state.workspace.path, 'G:\\Shared Drives\\Apps');
    assert.equal(cleared.data.state.project.name, 'demo-app');
    assert.equal(cleared.data.state.orchestrator, 'codex');

    // Deleting the current orchestrator reassigns it and notifies remaining agents.
    const removed = await api(srv.base, 'DELETE', '/api/agents/codex');
    assert.equal(removed.status, 200);
    assert.equal(removed.data.state.orchestrator, 'local');
    assert.equal((await api(srv.base, 'GET', '/api/state', { token: codexToken })).status, 401);

    // Wait delivery check: consumePending includes prompt field.
    await api(srv.base, 'POST', '/api/messages', { body: { text: 'Check prompt field', to: 'local' } });
    const waitRes = await api(srv.base, 'POST', '/api/inbox/wait', { token: srv.config.localToken, body: { timeoutSeconds: 0 } });
    assert.equal(waitRes.data.woken, true);
    assert.match(waitRes.data.prompt, /ORCHESTRATOR JOB/);
    assert.match(waitRes.data.prompt, /Check prompt field/);

    // Enforce MAX_AGENTS = 24.
    const currentCount = Object.keys((await api(srv.base, 'GET', '/api/state')).data.agents).length;
    for (let i = currentCount; i < 24; i += 1) {
      const r = await api(srv.base, 'POST', '/api/agents', { body: { id: `bot${i}`, name: `Bot ${i}` } });
      assert.equal(r.status, 201);
    }
    const overflow = await api(srv.base, 'POST', '/api/agents', { body: { id: 'overflow', name: 'Overflow' } });
    assert.equal(overflow.status, 400);
    assert.match(overflow.data.error, /maximum of 24/);
  } finally {
    await new Promise((resolve) => hookServer.close(resolve));
    await srv.close();
  }
});
