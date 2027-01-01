/**
 * Fake agent for the bridge tests. Run via `bridge.mjs --exec "node test/fake-agent.mjs"`.
 * It records what the bridge handed over, posts one acknowledgement, then exits.
 */
import { appendFileSync } from 'node:fs';
import { BoardClient } from '../lib/client.mjs';

const env = process.env;

try {
  const items = JSON.parse(env.TALKING_BOARD_WAKE_ITEMS || '[]');
  const client = new BoardClient({
    url: env.TALKING_BOARD_URL,
    token: env.TALKING_BOARD_TOKEN,
    role: env.TALKING_BOARD_ROLE,
  });
  const first = items[0] || {};
  const summary = String(first.text || first.title || 'wake').replace(/\s+/g, ' ').slice(0, 80);
  const reply = await client.sendMessage({ text: `Fake agent ack (${env.TALKING_BOARD_ROLE}): ${summary}`, to: 'human' });
  const entry = {
    at: new Date().toISOString(),
    url: env.TALKING_BOARD_URL,
    role: env.TALKING_BOARD_ROLE,
    prompt: env.TALKING_BOARD_PROMPT || '',
    items,
    opencodeEnv: Object.keys(env).filter((key) => key.startsWith('OPENCODE')),
    replyId: reply.id,
  };
  if (env.FAKE_AGENT_LOG) appendFileSync(env.FAKE_AGENT_LOG, `${JSON.stringify(entry)}\n`, 'utf8');
} catch (error) {
  process.stderr.write(`fake-agent failed: ${error?.stack || error}\n`);
  process.exit(1);
}
