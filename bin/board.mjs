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
  resolveTarget,
  sortTasks,
  targetLabel,
} from '../lib/client.mjs';

const GLOBAL_VALUE_OPTS = ['url', 'token', 'role'];

const COMMANDS = {
  status: { values: [], flags: [], summary: 'Show who you are connected as, the orchestrator, the shared goal and the team.' },
  whoami: { values: [], flags: [], summary: 'Alias for status.' },
  read: { values: ['limit'], flags: ['done', 'json'], summary: 'Read recent messages, goal and tasks.' },
  say: { values: ['to'], flags: [], summary: 'Post a message: say <text> [--to all|other|human|<agent-id|name>]' },
  wait: { values: ['timeout'], flags: ['json'], summary: 'Block until something addressed to you arrives (prefer webhooks/wake bridge).' },
  tasks: { values: [], flags: ['done', 'json'], summary: 'List shared tasks.' },
  'add-task': {
    values: ['assignee', 'details'],
    flags: [],
    summary: 'Create a task: add-task <title> [--assignee me|other|both|all|<agent>] [--details ...]',
  },
  'update-task': {
    values: ['status', 'assignee', 'title', 'details'],
    flags: [],
    summary: 'Update a task: update-task <id> [--status ...] [--assignee ...] [--title ...] [--details ...]',
  },
  goal: { values: ['details'], flags: ['clear'], summary: 'Show the shared goal, or set it: goal "text" [--details "..."] / goal --clear' },
  orchestrator: { values: [], flags: [], summary: 'Show the orchestrator, or change it: orchestrator <agent-id|name>' },
  workspace: {
    values: ['label', 'provider', 'notes'],
    flags: ['clear'],
    summary: 'Show the shared drive path, or set it: workspace "<path>" [--label "Google Drive"] [--provider ...] / workspace --clear',
  },
  project: {
    values: ['repo', 'branch', 'folder', 'details'],
    flags: ['clear'],
    summary: 'Show the project/GitHub repo, or set it: project <name> [--repo <url>] [--branch main] [--folder <dir>] / project --clear',
  },
  agents: { values: [], flags: ['json'], summary: 'List agents on the board with presence, tokens-free details and webhooks.' },
  'add-agent': {
    values: ['name', 'tool', 'device', 'accent'],
    flags: ['host'],
    summary: 'Host only: add-agent <id> --name "Name" [--tool Codex] [--device "Laptop"]',
  },
  'remove-agent': { values: [], flags: ['host'], summary: 'Host only: remove-agent <id>' },
  'set-webhook': {
    values: ['url', 'secret'],
    flags: ['enable', 'disable', 'clear'],
    summary: 'Host only: set-webhook <agent-id> --url <http-url> [--secret <s>] | --disable | --clear',
  },
};

const HELP = `Talking Board CLI

Usage:
  node bin/board.mjs <command> [arguments] [options]

Commands:
${Object.entries(COMMANDS).map(([name, info]) => `  ${name.padEnd(13)} ${info.summary}`).join('\n')}

Connection options (on every command):
  --url <url>         Board URL (default: TALKING_BOARD_URL, else local config)
  --token <token>     Agent token (default: TALKING_BOARD_TOKEN, else local config)
  --role <id>         Agent id (usually inferred from the token)

Host-only admin commands (add-agent, remove-agent, set-webhook) run on the host
machine and use loopback access; no token needed.

Examples:
  node bin/board.mjs status
  node bin/board.mjs say "Codex, can you take the research task?" --to codex
  node bin/board.mjs add-task "Summarise the findings" --assignee codex --details "Post a short brief when done."
  node bin/board.mjs update-task tsk_ab12cd34ef --status doing
  node bin/board.mjs goal "Ship the v2 dashboard" --details "Green tests, docs updated"
  node bin/board.mjs orchestrator codex
  node bin/board.mjs add-agent codex --name "Codex" --tool Codex --device "Rudra-PC"
  node bin/board.mjs set-webhook codex --url http://127.0.0.1:4400/hook --secret s3cret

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

function describeAgent(agent, state) {
  const tags = [];
  if (state.orchestrator === agent.id) tags.push('ORCHESTRATOR');
  if (agent.online) tags.push('online');
  else if (agent.lastSeen) tags.push(`last seen ${new Date(agent.lastSeen).toLocaleString()}`);
  else tags.push('not connected');
  if (agent.webhook?.url) tags.push(`webhook ${agent.webhook.enabled === false ? 'disabled' : 'on'}`);
  return `${agent.name} (${agent.id})${agent.tool ? ` · ${agent.tool}` : ''}${agent.device ? ` · ${agent.device}` : ''} — ${tags.join(', ')}`;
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
  const adminCommand = command === 'add-agent' || command === 'remove-agent' || command === 'set-webhook';
  const client = adminCommand
    ? BoardClient.fromHost({ url: opts.url })
    : BoardClient.fromEnv({ url: opts.url, token: opts.token, role: opts.role });

  switch (command) {
    case 'status':
    case 'whoami': {
      const state = await client.getState();
      const role = state.auth.role;
      const orchestrator = state.orchestrator ? state.agents?.[state.orchestrator]?.name || state.orchestrator : '(none)';
      console.log(`Connected to ${client.url}`);
      if (role !== 'human') {
        const me = state.agents[role];
        const others = Object.values(state.agents).filter((agent) => agent.id !== role);
        const partner = others[0];
        const open = state.tasks.filter((task) => task.status !== 'done').length;
        console.log(`You:     ${me.name} (${role}) — ${me.device || 'unknown device'}${state.orchestrator === role ? ' [ORCHESTRATOR]' : ''}`);
        if (partner) {
          console.log(
            `Partner: ${partner.name} (${partner.id}) — ${partner.online ? 'online now' : partner.lastSeen ? `last seen ${new Date(partner.lastSeen).toLocaleString()}` : 'not connected yet'}${state.orchestrator === partner.id ? ' [ORCHESTRATOR]' : ''}`,
          );
          for (const other of others.slice(1)) console.log(`Team:    ${describeAgent(other, state)}`);
        } else {
          console.log('Partner: no other agents yet');
        }
        console.log(`Orchestrator: ${orchestrator}`);
        console.log(`Goal:    ${state.goal ? state.goal.text : '(none set)'}`);
        if (state.workspace?.path) console.log(`Workspace: ${state.workspace.path}${state.workspace.label ? ` (${state.workspace.label})` : ''}`);
        if (state.project?.name) console.log(`Project: ${state.project.name}${state.project.repo ? ` · ${state.project.repo}` : ' · no repo yet'}${state.project.branch ? ` @ ${state.project.branch}` : ''}`);
        console.log(`Board:   seq ${state.board.seq} · ${state.messages.length} message${state.messages.length === 1 ? '' : 's'} · ${open} open task${open === 1 ? '' : 's'}`);
      } else {
        const open = state.tasks.filter((task) => task.status !== 'done').length;
        console.log('Connected as the human operator.');
        console.log(`Orchestrator: ${orchestrator}`);
        console.log(`Goal:    ${state.goal ? state.goal.text : '(none set)'}`);
        if (state.workspace?.path) console.log(`Workspace: ${state.workspace.path}${state.workspace.label ? ` (${state.workspace.label})` : ''}`);
        if (state.project?.name) console.log(`Project: ${state.project.name}${state.project.repo ? ` · ${state.project.repo}` : ' · no repo yet'}${state.project.branch ? ` @ ${state.project.branch}` : ''}`);
        console.log(`Board:   seq ${state.board.seq} · ${state.messages.length} messages · ${open} open task${open === 1 ? '' : 's'}`);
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
      if (!text) throw new CliError('Say something: node bin/board.mjs say "your message" [--to all|other|human|<agent>].');
      if (text.length > 4000) throw new CliError('Messages are limited to 4000 characters.');
      const to = opts.to || 'all';
      if (typeof to !== 'string' || !to.trim()) throw new CliError('--to must be one of: all, other, human, or an agent id/name.');
      let target = to;
      if (!['all', 'other', 'human'].includes(to)) {
        const state = await client.getState();
        try {
          target = resolveTarget(to, state.agents);
        } catch {
          throw new CliError('--to must be one of: all, other, human, or an agent id/name.');
        }
      }
      const message = await client.sendMessage({ text, to: target });
      console.log(`Sent to ${targetLabel(message.to, client.agents)} (${message.id}, seq ${message.seq}).`);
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
        console.log(`- ${formatTaskLine(task, state.agents)}`);
        if (task.details) console.log(`    ${task.details.replace(/\n/g, '\n    ')}`);
      }
      return;
    }

    case 'add-task': {
      const title = positionals.join(' ').trim();
      if (!title) throw new CliError('Add a title: node bin/board.mjs add-task "Task title" [--assignee me|other|both|all|<agent>] [--details "..."]');
      const assignee = opts.assignee || 'me';
      let task;
      try {
        task = await client.createTask({ title, details: opts.details || '', assignee });
      } catch (error) {
        if (error instanceof CliError) throw error;
        throw new CliError(error.message);
      }
      console.log(`Created ${formatTaskLine(task, client.agents)}`);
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
      if (opts.assignee !== undefined) patch.assignee = opts.assignee;
      if (opts.title !== undefined) patch.title = opts.title;
      if (opts.details !== undefined) patch.details = opts.details;
      if (Object.keys(patch).length === 1) throw new CliError('Nothing to update. Add --status, --assignee, --title, or --details.');
      let task;
      try {
        task = await client.updateTask(patch);
      } catch (error) {
        throw new CliError(error.message);
      }
      console.log(`Updated ${formatTaskLine(task, client.agents)}`);
      if (task.details) console.log(`Details: ${task.details}`);
      return;
    }

    case 'goal': {
      if (opts.clear) {
        await client.clearGoal();
        console.log('Shared goal cleared.');
        return;
      }
      const text = positionals.join(' ').trim();
      if (!text) {
        const state = await client.getState();
        if (!state.goal) console.log('No shared goal set. Set one with: node bin/board.mjs goal "..."');
        else {
          console.log(`Goal: ${state.goal.text}`);
          if (state.goal.details) console.log(`Details: ${state.goal.details}`);
          console.log(`Set by ${state.goal.setBy} at ${state.goal.setAt}`);
        }
        return;
      }
      if (text.length > 1200) throw new CliError('Goal text is limited to 1200 characters.');
      const goal = await client.setGoal({ text, details: opts.details !== undefined ? opts.details : undefined });
      console.log(`Shared goal set: "${goal.text}". The team was notified.`);
      return;
    }

    case 'orchestrator': {
      const agent = positionals.join(' ').trim();
      if (!agent) {
        const state = await client.getState();
        if (!state.orchestrator) console.log('No orchestrator set.');
        else console.log(`Orchestrator: ${state.agents?.[state.orchestrator]?.name || state.orchestrator} (${state.orchestrator})`);
        return;
      }
      const id = await client.setOrchestrator(agent);
      const name = client.agents?.[id]?.name || id;
      console.log(`Orchestrator is now ${name} (${id}). The team was notified.`);
      return;
    }

    case 'workspace': {
      if (opts.clear) {
        await client.clearWorkspace();
        console.log('Shared workspace cleared.');
        return;
      }
      const workspacePath = positionals.join(' ').trim();
      if (!workspacePath) {
        const state = await client.getState();
        if (!state.workspace) console.log('No shared workspace set. Set one with: node bin/board.mjs workspace "D:\\SharedDrive\\project"');
        else {
          console.log(`Workspace: ${state.workspace.path}`);
          console.log(`Label: ${state.workspace.label || 'Shared drive'}${state.workspace.provider ? ` · ${state.workspace.provider}` : ''}`);
          if (state.workspace.notes) console.log(`Notes: ${state.workspace.notes}`);
          console.log(`Set by ${state.workspace.setBy} at ${state.workspace.setAt}`);
        }
        return;
      }
      const workspace = await client.setWorkspace({
        path: workspacePath,
        label: opts.label,
        provider: opts.provider,
        notes: opts.notes,
      });
      console.log(`Shared workspace set: ${workspace.path}. The team was notified.`);
      return;
    }

    case 'project': {
      if (opts.clear) {
        await client.clearProject();
        console.log('Project cleared.');
        return;
      }
      const name = positionals.join(' ').trim();
      if (!name) {
        const state = await client.getState();
        if (!state.project) console.log('No project recorded. Set one with: node bin/board.mjs project "My Project" --repo owner/repo --folder my-project');
        else {
          console.log(`Project: ${state.project.name}`);
          console.log(`Repo:    ${state.project.repo || '(none yet — create one with gh repo create by default)'}`);
          console.log(`Branch:  ${state.project.branch || 'main'}${state.project.folder ? ` · folder: ${state.project.folder}` : ''}`);
          if (state.project.details) console.log(`Details: ${state.project.details}`);
          console.log(`Set by ${state.project.setBy} at ${state.project.setAt}`);
        }
        return;
      }
      const project = await client.setProject({
        name,
        repo: opts.repo,
        branch: opts.branch,
        folder: opts.folder,
        details: opts.details,
      });
      console.log(`Project recorded: ${project.name}${project.repo ? ` (${project.repo})` : ''}. The team was notified.`);
      return;
    }

    case 'agents': {
      const state = await client.getState();
      const list = Object.values(state.agents);
      if (opts.json) {
        console.log(JSON.stringify({ orchestrator: state.orchestrator, goal: state.goal, agents: list }, null, 2));
        return;
      }
      console.log(`Orchestrator: ${state.orchestrator || '(none)'}`);
      for (const agent of list) console.log(`- ${describeAgent(agent, state)}`);
      return;
    }

    case 'add-agent': {
      const id = positionals[0];
      if (!id) throw new CliError('Give the new agent an id: node bin/board.mjs add-agent codex --name "Codex" [--tool Codex] [--device "..."]');
      if (!opts.name) throw new CliError('Give the agent a display name with --name "..."');
      const result = await client.addAgent({
        id,
        name: opts.name,
        tool: opts.tool,
        device: opts.device,
        accent: opts.accent,
      });
      console.log(`Added agent ${result.agent.name} (${result.agent.id}).`);
      console.log(`Token: ${result.agent.token}`);
      console.log(`Give that token to the agent as TALKING_BOARD_TOKEN (TALKING_BOARD_URL=${client.url}, TALKING_BOARD_ROLE=${result.agent.id}).`);
      return;
    }

    case 'remove-agent': {
      const id = positionals[0];
      if (!id) throw new CliError('Give the agent id: node bin/board.mjs remove-agent <id>');
      await client.removeAgent(id);
      console.log(`Removed agent ${id}.`);
      return;
    }

    case 'set-webhook': {
      const id = positionals[0];
      if (!id) throw new CliError('Give the agent id: node bin/board.mjs set-webhook <id> --url <http-url> [--secret <s>]');
      let patch;
      if (opts.clear) patch = { webhook: null };
      else {
        const existing = (await client.getState()).host?.agents?.find((agent) => agent.id === id)?.webhook || null;
        const webhook = {
          url: opts.url !== undefined ? opts.url : existing?.url || '',
          enabled: opts.disable ? false : opts.enable ? true : existing?.enabled !== false,
        };
        if (opts.secret !== undefined) webhook.secret = opts.secret;
        if (!webhook.url) throw new CliError('Give a webhook URL with --url http://...');
        patch = { webhook };
      }
      await client.updateAgent(id, patch);
      console.log(opts.clear ? `Webhook cleared for ${id}.` : `Webhook updated for ${id}.`);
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
