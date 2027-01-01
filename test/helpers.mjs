/**
 * Shared test utilities: temp servers, tiny HTTP client, polling helpers.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createBoardServer } from '../server.mjs';

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function makeTempDir(prefix = 'tb-test-') {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function removeDir(dir) {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    /* best effort on Windows */
  }
}

/** Environment with inherited TALKING_BOARD_* removed. */
export function cleanEnv(overrides = {}) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith('TALKING_BOARD_') || key.startsWith('OPENCODE')) delete env[key];
  }
  return { ...env, ...overrides };
}

export async function startTestServer(options = {}) {
  const dataDir = options.dataDir || makeTempDir();
  const ownsDataDir = !options.dataDir;
  const instance = createBoardServer({
    dataDir,
    host: '127.0.0.1',
    port: 0,
    quiet: true,
    localBypass: options.localBypass === true,
  });
  await new Promise((resolve, reject) => {
    instance.server.once('error', reject);
    instance.server.listen(0, '127.0.0.1', resolve);
  });
  const port = instance.server.address().port;
  const base = `http://127.0.0.1:${port}`;
  return {
    instance,
    dataDir,
    ownsDataDir,
    port,
    base,
    config: instance.config,
    async close({ keepData = false } = {}) {
      await instance.close();
      if (ownsDataDir && !keepData) removeDir(dataDir);
    },
  };
}

export async function api(base, method, pathname, { token, cookie, body, headers = {} } = {}) {
  const finalHeaders = { Accept: 'application/json', ...headers };
  if (token) finalHeaders.Authorization = `Bearer ${token}`;
  if (cookie) finalHeaders.Cookie = cookie;
  if (body !== undefined) finalHeaders['Content-Type'] = 'application/json';
  const response = await fetch(base + pathname, {
    method,
    headers: finalHeaders,
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
  const raw = await response.text();
  let data = null;
  try {
    data = JSON.parse(raw);
  } catch {
    /* non-JSON response */
  }
  return { status: response.status, headers: response.headers, data, raw };
}

export async function pair(base, code) {
  const result = await api(base, 'POST', '/api/pair', { body: { code } });
  const setCookie = result.headers.get('set-cookie') || '';
  return { ...result, cookie: setCookie.split(';')[0] };
}

export async function waitFor(predicate, { timeoutMs = 8000, intervalMs = 40, label = 'condition' } = {}) {
  const started = Date.now();
  let lastError = null;
  while (Date.now() - started < timeoutMs) {
    try {
      const value = await predicate();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await sleep(intervalMs);
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}${lastError ? ` (${lastError.message})` : ''}`);
}

export function parseJsonLines(text) {
  return String(text || '')
    .split(/\r?\n/)
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line));
}
