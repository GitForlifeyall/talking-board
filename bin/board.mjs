#!/usr/bin/env node
/**
 * Talking Board CLI — handy for humans, scripts, and agents that have a shell
 * but no MCP support.
 */
import {
  BoardClient,
  TASK_STATUSES,
  digestFromState,
  formatDigest,
  formatTaskLine,
  formatWake,
  sortTasks,
  targetLabel,
} from '../lib/client.mjs';

const GLOBAL_VALUE_OPTS = ['url', 'token', 'role'];

const COMMANDS = {
  status: { values: [], flags: [], summary: 'Show who you are connected as and whether your partner is online.' },
  whoami: { values: [], flags: [], summary: 'Alias for status.' },
  read: { values: ['limit'], flags: ['done', 'json'], summary: 'Read recent messages and tasks.' },
  say: { values: ['to'], flags: [], summary: 'Post a message: say <text> [--to all|other|human|local|remote]' },
  wait: { values: ['timeout'], flags: ['json'], summary: 'Block until something addressed to you arrives (default 25s).' },
  tasks: { values: [], flags: ['done', 'json'], summary: 'List shared tasks.' },
  'add-task': { values: ['assignee', 'details'], flags: [], summary: 'Create a task: add-task <title> [--assignee me|other|both] [--details ...]' },
  'update-task': {
    values: ['status', 'assignee', 'title', 'details'],
    flags: [],
    summary: 'Update a task: update-task <id> [--status todo|doing|blocked|done] [--assignee me|other|both] [--title ...] [--details ...]',
  },
};

const HELP = `Talking Board CLI

Usage:
  node bin/board.mjs <command> [arguments] [options]

Commands:
${Object.entries(COMMANDS).map(([name, info]) => `  ${name.padEnd(12)} ${info.summary}`).join('\n')}

Connection options (on every command):
  --url <url>         Board URL (default: TALKING_BOARD_URL, else local config)
  --token <token>     Agent token (default: TALKING_BOARD_TOKEN, else local config)
  --role <role>       local | remote (helps resolve "me"/"other"; inferred when possible)

Examples:
  node bin/board.mjs status
  node bin/board.mjs say "Remote agent, can you take the research task?" --to other
  node bin/board.mjs add-task "Summarise the findings" --assignee other --details "Post a short brief when done."
  node bin/board.mjs update-task tsk_ab12cd34ef --status doing
  node bin/board.mjs read --limit 15
  node bin/board.mjs wait --timeout 25

Environment:
  TALKING_BOARD_URL, TALKING_BOARD_TOKEN, TALKING_BOARD_ROLE
`;

class CliError extends Error {}

function parseOptions(args, valueOpts, flagOpts, command) {
  const positionals = [];
  const opts = {};
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--') {
      positionals.push(...args.slice(i + 1));
      break;
    }
    if (arg === '--help' || arg === '-h') {
      opts.help = true;
      continue;
    }
    if (!arg.startsWith('--')) {
      positionals.push(arg);
      continue;
    }
    const eq = arg.indexOf('=');
    const name = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
    let value = eq === -1 ? undefined : arg.slice(eq + 1);
    if (flagOpts.includes(name)) {
      if (value !== undefined) throw new CliError(`--${name} does not take a value.`);
      opts[name] = true;
      continue;
    }
    if (!valueOpts.includes(name)) throw new CliError(`Unknown option --${name} for "${command}".`);
    if (value === undefined) {
      i += 1;
      value = args[i];
      if (value === undefined) throw new CliError(`--${name} needs a value.`);
    }
    opts[name] = value;
  }
  return { positionals, opts };
}

function intOption(value, name, { min, max, fallback }) {
  if (value === undefined) return fallback;
  const number = Number(value);
  if (!Number.isFinite(number) || !Number.isInteger(number)) throw new CliError(`--${name} must be a whole number.`);
  if (number < min || number > max) throw new CliError(`--${name} must be between ${min} and ${max}.`);
  return number;
}

async function run(command, argv) {
  if (command === 'help' || command === '--help' || command === '-h') {
    console.log(HELP);
    return;
  }
  const spec = COMMANDS[command];
  if (!spec) throw new CliError(`Unknown command "${command}". Run "node bin/board.mjs help".`);
  const valueOpts = [...GLOBAL_VALUE_OPTS, ...spec.values];
  const { positionals, opts } = parseOptions(argv, valueOpts, spec.flags, command);
  if (opts.help) {
    console.log(HELP);
    return;
  }
  const client = BoardClient.fromEnv({ url: opts.url, token: opts.token, role: opts.role });

  switch (command) {
    case 'status':
    case 'whoami': {
      const state = await client.getState();
      const role = state.auth.role;
      if (role === 'local' || role === 'remote') {
        const partnerRole = role === 'local' ? 'remote' : 'local';
        const partner = state.agents[partnerRole];
        const open = state.tasks.filter((task) => task.status !== 'done').length;
        console.log(`Connected to ${client.url}`);
        console.log(`You:     ${state.agents[role].name} (${role}) — ${state.agents[role].device}`);
        console.log(`Partner: ${partner.name} (${partnerRole}) — ${partner.online ? 'online now' : partner.lastSeen ? `last seen ${new Date(partner.lastSeen).toLocaleString()}` : 'not connected yet'}`);
        console.log(`Board:   seq ${state.board.seq} · ${state.messages.length} message${state.messages.length === 1 ? '' : 's'} · ${open} open task${open === 1 ? '' : 's'}`);
      } else {
        console.log(`Connected to ${client.url} as the human operator.`);
        console.log(`Board:   seq ${state.board.seq} · ${state.messages.length} messages · ${state.tasks.length} tasks`);
      }
      return;
    }

    case 'read': {
      const limit = intOption(opts.limit, 'limit', { min: 1, max: 100, fallback: 25 });
      const state = await client.getState();
      const digest = digestFromState(state, { limit, includeDone: Boolean(opts.done) });
      if (opts.json) console.log(JSON.stringify(digest, null, 2));
      else console.log(formatDigest(digest));
      return;
    }

    case 'say': {
      const text = positionals.join(' ').trim();
      if (!text) throw new CliError('Say something: node bin/board.mjs say "your message" [--to all|other|human].');
      if (text.length > 4000) throw new CliError('Messages are limited to 4000 characters.');
      const to = opts.to || 'all';
      if (!['all', 'other', 'human', 'local', 'remote'].includes(to)) {
        throw new CliError('--to must be one of: all, other, human, local, remote.');
      }
      const message = await client.sendMessage({ text, to });
      console.log(`Sent to ${targetLabel(message.to)} (${message.id}, seq ${message.seq}).`);
      return;
    }

    case 'wait': {
      const timeout = intOption(opts.timeout, 'timeout', { min: 0, max: 55, fallback: 25 });
      const result = await client.wait(timeout);
      if (opts.json) console.log(JSON.stringify(result, null, 2));
      else console.log(formatWake(result, timeout));
      return;
    }

    case 'tasks': {
      const state = await client.getState();
      const tasks = sortTasks(state.tasks.filter((task) => opts.done || task.status !== 'done'));
      if (opts.json) {
        console.log(JSON.stringify(tasks, null, 2));
        return;
      }
      if (tasks.length === 0) {
        console.log(opts.done ? 'No tasks on the board.' : 'No open tasks. Pass --done to include completed ones.');
        return;
      }
      for (const task of tasks) {
        console.log(`- ${formatTaskLine(task)}`);
        if (task.details) console.log(`    ${task.details.replace(/\n/g, '\n    ')}`);
      }
      return;
    }

    case 'add-task': {
      const title = positionals.join(' ').trim();
      if (!title) throw new CliError('Add a title: node bin/board.mjs add-task "Task title" [--assignee me|other|both] [--details "..."]');
      const assignee = opts.assignee || 'me';
      if (!['me', 'other', 'both', 'local', 'remote'].includes(assignee)) {
        throw new CliError('--assignee must be me, other, both, local, or remote.');
      }
      const task = await client.createTask({ title, details: opts.details || '', assignee });
      console.log(`Created ${formatTaskLine(task)}`);
      return;
    }

    case 'update-task': {
      const id = positionals[0];
      if (!id) throw new CliError('Give a task id: node bin/board.mjs update-task tsk_... --status doing');
      const patch = { id };
      if (opts.status !== undefined) {
        if (!TASK_STATUSES.includes(opts.status)) throw new CliError(`--status must be one of: ${TASK_STATUSES.join(', ')}.`);
        patch.status = opts.status;
      }
      if (opts.assignee !== undefined) {
        if (!['me', 'other', 'both', 'local', 'remote'].includes(opts.assignee)) {
          throw new CliError('--assignee must be me, other, both, local, or remote.');
        }
        patch.assignee = opts.assignee;
      }
      if (opts.title !== undefined) patch.title = opts.title;
      if (opts.details !== undefined) patch.details = opts.details;
      if (Object.keys(patch).length === 1) throw new CliError('Nothing to update. Add --status, --assignee, --title, or --details.');
      const task = await client.updateTask(patch);
      console.log(`Updated ${formatTaskLine(task)}`);
      if (task.details) console.log(`Details: ${task.details}`);
      return;
    }

    default:
      throw new CliError(`Unknown command "${command}".`);
  }
}

const [command = 'help', ...rest] = process.argv.slice(2);
try {
  await run(command, rest);
} catch (error) {
  const message = error?.message || String(error);
  console.error(`Error: ${message}`);
  process.exitCode = 1;
}
