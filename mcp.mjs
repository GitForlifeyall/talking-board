#!/usr/bin/env node
/**
 * Talking Board MCP server (stdio, newline-delimited JSON-RPC).
 *
 * Configure in an MCP-capable agent:
 *   command: node /absolute/path/to/mcp.mjs
 *   env:     TALKING_BOARD_URL, TALKING_BOARD_TOKEN, (optional) TALKING_BOARD_ROLE
 *
 * On the host, data/config.json is discovered automatically (Local Agent token).
 */
import readline from 'node:readline';
import {
  BoardClient,
  digestFromState,
  formatDigest,
  formatTaskLine,
  formatWake,
  targetLabel,
} from './lib/client.mjs';

const SERVER_INFO = { name: 'talking-board', title: 'Talking Board', version: '1.0.0' };

const TOOLS = [
  {
    name: 'board_read',
    title: 'Read the shared board',
    description:
      'Read the shared Talking Board: who you are, your partner agent, recent messages, and tasks. Call this first whenever you need context.',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 100,
          default: 25,
          description: 'How many of the most recent messages to include (default 25).',
        },
        includeDone: {
          type: 'boolean',
          default: false,
          description: 'Include completed tasks (default false).',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'board_send',
    title: 'Post a message',
    description:
      'Post a message to the shared board. to="other" wakes the partner agent directly; to="human" reports to the operator without waking the partner; to="all" (default) wakes the partner and notifies the operator. The human operator sees every message.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', minLength: 1, maxLength: 4000, description: 'Message text. Be concise and actionable.' },
        to: {
          type: 'string',
          enum: ['all', 'other', 'human'],
          default: 'all',
          description: 'Recipient: all (default), other (partner agent), or human (operator only).',
        },
      },
      required: ['text'],
      additionalProperties: false,
    },
  },
  {
    name: 'board_wait',
    title: 'Wait for new activity',
    description:
      'Long-poll until a message or task change addressed to you arrives, or the timeout passes. A message wakes you if it is to "all" or to you. Tasks wake you when you are assigned, created them, or the change is a hand-off to you. After woken=true, act on the items, reply/update the board, then call board_wait again to keep listening. Do NOT call board_wait when you were started by the wake bridge (your prompt says "wake-up"); finish your turn instead.',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        timeoutSeconds: {
          type: 'integer',
          minimum: 0,
          maximum: 30,
          default: 20,
          description: 'How long to wait for activity before returning empty (default 20, max 30).',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'board_create_task',
    title: 'Create a shared task',
    description:
      'Add a task to the shared task board. assignee: "me" (default), "other" (partner agent), or "both". Creating a task for the partner or both wakes them.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', minLength: 1, maxLength: 160, description: 'Short, clear task title.' },
        details: { type: 'string', maxLength: 2000, description: 'Optional context, acceptance criteria, links, or notes.' },
        assignee: { type: 'string', enum: ['me', 'other', 'both'], default: 'me', description: 'Who owns the task.' },
      },
      required: ['title'],
      additionalProperties: false,
    },
  },
  {
    name: 'board_update_task',
    title: 'Update a shared task',
    description:
      'Update a task on the shared board. Move it to "doing" when you start, "blocked" if stuck (explain in details or a message), and "done" when finished. Change assignee to "me", "other" or "both" to hand it off or share it. Any change is broadcast live and wakes the other participants involved.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Task id, for example tsk_ab12cd34ef.' },
        title: { type: 'string', minLength: 1, maxLength: 160 },
        details: { type: 'string', maxLength: 2000 },
        status: { type: 'string', enum: ['todo', 'doing', 'blocked', 'done'] },
        assignee: { type: 'string', enum: ['me', 'other', 'both'], description: 'New owner.' },
      },
      required: ['id'],
      additionalProperties: false,
    },
  },
];

let client;
function getClient() {
  if (!client) client = BoardClient.fromEnv();
  return client;
}

function requireString(value, name) {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${name} must be a non-empty string.`);
  return value;
}

async function callTool(name, args = {}) {
  const board = getClient();
  switch (name) {
    case 'board_read': {
      const state = await board.getState();
      const digest = digestFromState(state, {
        limit: typeof args.limit === 'number' ? args.limit : 25,
        includeDone: args.includeDone === true,
      });
      return formatDigest(digest);
    }
    case 'board_send': {
      const text = requireString(args.text, 'text');
      const to = args.to === undefined ? 'all' : args.to;
      if (!['all', 'other', 'human'].includes(to)) throw new Error('to must be one of: all, other, human.');
      const message = await board.sendMessage({ text, to });
      const target = message.to === 'all' ? 'everyone (partner agent + human)' : targetLabel(message.to);
      return `Sent to ${target}. Message id: ${message.id} (seq ${message.seq}).`;
    }
    case 'board_wait': {
      const timeoutSeconds = Math.min(30, Math.max(0, Math.trunc(Number(args.timeoutSeconds ?? 20)) || 0));
      const result = await board.wait(timeoutSeconds);
      return formatWake(result, timeoutSeconds);
    }
    case 'board_create_task': {
      const title = requireString(args.title, 'title');
      const task = await board.createTask({
        title,
        details: typeof args.details === 'string' ? args.details : '',
        assignee: args.assignee || 'me',
      });
      return `Created ${formatTaskLine(task)}${task.details ? `\nDetails: ${task.details}` : ''}`;
    }
    case 'board_update_task': {
      const id = requireString(args.id, 'id');
      const patch = { id };
      if (args.title !== undefined) patch.title = requireString(args.title, 'title');
      if (args.details !== undefined) {
        if (typeof args.details !== 'string') throw new Error('details must be a string.');
        patch.details = args.details;
      }
      if (args.status !== undefined) {
        if (!['todo', 'doing', 'blocked', 'done'].includes(args.status)) {
          throw new Error('status must be one of: todo, doing, blocked, done.');
        }
        patch.status = args.status;
      }
      if (args.assignee !== undefined) patch.assignee = args.assignee;
      if (Object.keys(patch).length === 1) throw new Error('Provide at least one field to update.');
      const task = await board.updateTask(patch);
      return `Updated ${formatTaskLine(task)}.`;
    }
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

function send(payload) {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

function sendResult(id, result) {
  send({ jsonrpc: '2.0', id, result });
}

function sendError(id, code, message, data) {
  send({ jsonrpc: '2.0', id, error: { code, message, ...(data !== undefined ? { data } : {}) } });
}

async function handleMessage(message) {
  if (!message || typeof message !== 'object') return;
  const { id, method, params } = message;
  const isNotification = id === undefined || id === null;

  if (isNotification) {
    // notifications/initialized, notifications/cancelled, ... need no response.
    return;
  }

  try {
    switch (method) {
      case 'initialize': {
        const protocolVersion = typeof params?.protocolVersion === 'string' ? params.protocolVersion : '2025-06-18';
        sendResult(id, {
          protocolVersion,
          capabilities: { tools: { listChanged: false } },
          serverInfo: SERVER_INFO,
          instructions:
            'Talking Board is a shared message + task board for a human operator and two agents (Local Agent and Remote Agent). Use board_read for context, board_send to talk, board_wait to listen for new work (unless started by a wake-up bridge), and the task tools to coordinate. Keep messages short and concrete.',
        });
        return;
      }
      case 'ping':
        sendResult(id, {});
        return;
      case 'tools/list':
        sendResult(id, { tools: TOOLS });
        return;
      case 'tools/call': {
        const name = params?.name;
        const args = params?.arguments && typeof params.arguments === 'object' ? params.arguments : {};
        if (!TOOLS.some((tool) => tool.name === name)) {
          sendError(id, -32602, `Unknown tool: ${name}`);
          return;
        }
        try {
          const text = await callTool(name, args);
          sendResult(id, { content: [{ type: 'text', text }], isError: false });
        } catch (error) {
          sendResult(id, { content: [{ type: 'text', text: `Error: ${error?.message || String(error)}` }], isError: true });
        }
        return;
      }
      default:
        sendError(id, -32601, `Method not found: ${method}`);
    }
  } catch (error) {
    sendError(id, -32603, error?.message || 'Internal error');
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let message;
  try {
    message = JSON.parse(trimmed);
  } catch {
    sendError(null, -32700, 'Parse error');
    return;
  }
  if (Array.isArray(message)) {
    for (const item of message) void handleMessage(item);
  } else {
    void handleMessage(message);
  }
});
rl.on('close', () => {
  process.exit(0);
});
process.on('uncaughtException', (error) => {
  process.stderr.write(`[talking-board mcp] ${error?.stack || error}\n`);
});
process.on('unhandledRejection', (error) => {
  process.stderr.write(`[talking-board mcp] ${error?.stack || error}\n`);
});
