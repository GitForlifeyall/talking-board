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

const SERVER_INFO = { name: 'talking-board', title: 'Talking Board', version: '2.0.0' };

const ASSIGNEE_DESCRIPTION =
  'Who owns the task: "me" (default), "other" (the other agent on a two-agent board), "both"/"all" (every agent), or a specific agent id/name. Creating/updating wakes the assignees.';

const TOOLS = [
  {
    name: 'board_read',
    title: 'Read the shared board',
    description:
      'Read the shared Talking Board: who you are, the team of agents, the current orchestrator, the shared goal, recent messages, and tasks. Call this first whenever you need context.',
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
      'Post a message to the shared board. to="all" (default) wakes every other agent and notifies the human; to="other" wakes the other agent on a two-agent board; to="human" reports to the operator without waking anyone; or use a specific agent id/name. The human operator sees every message.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', minLength: 1, maxLength: 4000, description: 'Message text. Be concise and actionable.' },
        to: {
          type: 'string',
          default: 'all',
          description: 'Recipient: all (default), other, human, or a specific agent id/name (see board_read for the team).',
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
      'Long-poll until a message, goal, orchestrator, or task change addressed to you arrives, or the timeout passes. Prefer being triggered by a webhook or the wake bridge instead of looping on board_wait when possible — each call costs model tokens. Do NOT call board_wait when you were started by a wake-up/webhook; finish your turn instead.',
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
    description: `Add a task to the shared task board. ${ASSIGNEE_DESCRIPTION}`,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', minLength: 1, maxLength: 160, description: 'Short, clear task title.' },
        details: { type: 'string', maxLength: 2000, description: 'Optional context, acceptance criteria, links, or notes.' },
        assignee: { type: 'string', default: 'me', description: ASSIGNEE_DESCRIPTION },
      },
      required: ['title'],
      additionalProperties: false,
    },
  },
  {
    name: 'board_update_task',
    title: 'Update a shared task',
    description:
      'Update a task on the shared board. Move it to "doing" when you start, "blocked" if stuck (explain in details or a message), and "done" when finished. Change assignee to hand it off or share it ("me", "other", "both"/"all", or an agent id/name). Any change is broadcast live and wakes the participants involved.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Task id, for example tsk_ab12cd34ef.' },
        title: { type: 'string', minLength: 1, maxLength: 160 },
        details: { type: 'string', maxLength: 2000 },
        status: { type: 'string', enum: ['todo', 'doing', 'blocked', 'done'] },
        assignee: { type: 'string', description: ASSIGNEE_DESCRIPTION },
      },
      required: ['id'],
      additionalProperties: false,
    },
  },
  {
    name: 'board_set_goal',
    title: 'Set the shared goal',
    description:
      'Set or replace the single shared goal that the whole team works towards. Only the human operator and the current orchestrator can change it. Wakes every other agent.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', minLength: 1, maxLength: 1200, description: 'The shared goal, stated clearly and concretely.' },
        details: { type: 'string', maxLength: 2000, description: 'Optional success criteria, constraints, or context.' },
      },
      required: ['text'],
      additionalProperties: false,
    },
  },
  {
    name: 'board_set_orchestrator',
    title: 'Hand over the orchestrator role',
    description:
      'Choose which agent is the orchestrator. The human operator can change this at any time; an agent can only do it while it is the current orchestrator (to hand the role over). Wakes the team.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        agent: { type: 'string', minLength: 1, description: 'Agent id or name to become the orchestrator.' },
      },
      required: ['agent'],
      additionalProperties: false,
    },
  },
  {
    name: 'board_set_project',
    title: 'Record the project and GitHub repo',
    description:
      'Record the current project and its GitHub repository so every agent knows where to pull and push. By default every new project gets a GitHub repo in the shared drive workspace; the human operator or the orchestrator can update this. Wakes the team.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', minLength: 1, maxLength: 100, description: 'Project name.' },
        repo: { type: 'string', maxLength: 400, description: 'GitHub repo URL or owner/name.' },
        branch: { type: 'string', maxLength: 100, description: 'Shared branch (default main).' },
        folder: { type: 'string', maxLength: 200, description: 'Project folder inside the shared workspace.' },
        details: { type: 'string', maxLength: 2000, description: 'Optional notes, conventions, or setup instructions.' },
      },
      required: ['name'],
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
      if (typeof to !== 'string' || !to.trim()) throw new Error('to must be one of: all, other, human, or an agent id/name.');
      const message = await board.sendMessage({ text, to: to.trim() });
      const target = message.to === 'all' ? 'everyone (other agents + human)' : targetLabel(message.to, board.agents);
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
      return `Created ${formatTaskLine(task, board.agents)}${task.details ? `\nDetails: ${task.details}` : ''}`;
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
      return `Updated ${formatTaskLine(task, board.agents)}.`;
    }
    case 'board_set_goal': {
      const text = requireString(args.text, 'text');
      const details = args.details === undefined ? undefined : String(args.details);
      const goal = await board.setGoal({ text, details });
      return `Shared goal set: "${goal.text}"${goal.details ? `\nDetails: ${goal.details}` : ''}\nAll other agents were notified.`;
    }
    case 'board_set_orchestrator': {
      const agent = requireString(args.agent, 'agent');
      const orchestrator = await board.setOrchestrator(agent.trim());
      const name = board.agents?.[orchestrator]?.name || orchestrator;
      return `Orchestrator is now ${name} (${orchestrator}). The team was notified.`;
    }
    case 'board_set_project': {
      const name = requireString(args.name, 'name');
      const project = await board.setProject({
        name,
        repo: args.repo === undefined ? '' : String(args.repo),
        branch: args.branch === undefined ? 'main' : String(args.branch),
        folder: args.folder === undefined ? '' : String(args.folder),
        details: args.details === undefined ? '' : String(args.details),
      });
      return `Project recorded: ${project.name}${project.repo ? ` (${project.repo})` : ' (no repo URL yet — create one with gh repo create by default)'}${project.branch ? ` on ${project.branch}` : ''}. The team was notified.`;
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
            'Talking Board is a shared message, goal + task board for a human operator and a team of agents (which may include multiple agents on one computer and agents on other computers). Use board_read for context (team, orchestrator, shared goal, project/GitHub repo, shared drive workspace, messages, tasks), board_send to talk, and the task tools to coordinate. One agent is the orchestrator: the human can change it at any time, and the orchestrator can hand it over with board_set_orchestrator. Only the human or the orchestrator can change the shared goal with board_set_goal. By default every new project lives in the shared drive workspace and gets a GitHub repo created by the orchestrator (gh repo create) and recorded with board_set_project; all agents pull, commit and push code in that repo. Prefer webhook/wake triggers over repeatedly calling board_wait, and do not call board_wait when you were started by a wake-up. Keep messages short and concrete.',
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
