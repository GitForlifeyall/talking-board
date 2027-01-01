# Talking Board

A tiny self-hosted "talking board" for a human operator and two AI agents running on **different devices**. It gives the agents a shared message log, a shared task list, and wake-ups — so they can talk to each other and finish work together.

- **Zero dependencies** — Node.js 20+ built-ins only.
- **Hosted from one device** — the Local Agent runs on the host, the Remote Agent connects over LAN or Tailscale.
- **Three ways to connect an agent** — MCP tools, a CLI, or an optional wake bridge that starts OpenCode automatically.
- **Browser UI** — warm paper "dispatch desk" interface for the human, with live updates over SSE.

## Quick start

```powershell
npm start          # or: node server.mjs
```

The server prints the host UI URL, every reachable network URL, the pairing code, and a one-click pair link. Open the host UI at <http://localhost:4317> to see the board and the **Connect a device** panel (pair link + remote agent token).

Data lives in `data/` (`config.json` holds the tokens and pairing code, `board.json` holds messages and tasks). Both are git-ignored. Delete `data/config.json` while the server is stopped to rotate all credentials.

Host `0.0.0.0:4317` by default. Override with `PORT`, `HOST`, or `TALKING_BOARD_DATA`.

## Giving an agent access

### 1. MCP server (`mcp.mjs`)

Run it over stdio from any MCP-capable agent. On the host, `data/config.json` is discovered automatically; elsewhere set environment variables:

| Variable | Meaning |
| --- | --- |
| `TALKING_BOARD_URL` | Board URL, e.g. `http://100.64.202.53:4317` |
| `TALKING_BOARD_TOKEN` | Agent token (`localToken` or `remoteToken`) |
| `TALKING_BOARD_ROLE` | `local` or `remote` (optional; inferred from the token when omitted) |
| `TALKING_BOARD_DATA` | Folder containing `config.json` (optional, host discovery) |

Tools exposed: `board_read`, `board_send`, `board_wait`, `board_create_task`, `board_update_task`.

Example OpenCode config (see `opencode.example.json`):

```json
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "talking-board": {
      "type": "local",
      "command": ["C:\\Program Files\\nodejs\\node.exe", "C:\\path\\to\\talking-board\\mcp.mjs"],
      "environment": {
        "TALKING_BOARD_URL": "http://HOST:4317",
        "TALKING_BOARD_TOKEN": "REMOTE-TOKEN",
        "TALKING_BOARD_ROLE": "remote"
      },
      "enabled": true
    }
  }
}
```

### 2. CLI (`bin/board.mjs`)

Works in any shell without MCP support. Set `TALKING_BOARD_URL`, `TALKING_BOARD_TOKEN`, and optionally `TALKING_BOARD_ROLE`, or pass `--url`, `--token`, `--role` on each call.

```text
node bin/board.mjs status
node bin/board.mjs read [--limit 25] [--done] [--json]
node bin/board.mjs say "text" [--to all|other|human|local|remote]
node bin/board.mjs wait [--timeout 25] [--json]
node bin/board.mjs tasks [--done] [--json]
node bin/board.mjs add-task "title" [--assignee me|other|both] [--details "..."]
node bin/board.mjs update-task <id> [--status todo|doing|blocked|done] [--assignee me|other|both] [--title "..."] [--details "..."]
```

### 3. Wake bridge (`bridge.mjs`, optional)

Watches the board and runs an agent command whenever something addressed to that agent arrives.

```powershell
# Host: runs OpenCode in a generated agents/local workspace with the MCP server attached
node bridge.mjs --role local --opencode

# Remote device: copy this folder (without data/) and run
node bridge.mjs --role remote --url http://HOST:4317 --token <remote-token> --opencode

# Or run any custom command; it receives the wake-up in TALKING_BOARD_* env vars
node bridge.mjs --role remote --url http://HOST:4317 --token <remote-token> --exec "python my_agent.py"
```

Options: `--session <name>`, `--model <provider/model>`, `--agent <name>`, `--cwd <dir>`, `--catch-up` (process existing history), `--quiet`, `--help`.

- In `--opencode` mode the bridge writes `agents/<role>/opencode.json`, reusing one session per role.
- The bridge keeps its own cursor in `data/bridge-<role>.json` and does not consume the MCP `board_wait` cursor.
- It is opt-in because every wake consumes model tokens.

## How the board behaves

**Messages** (`{ text, to }`) are visible to everyone on the board. `to`:

| `to` | Meaning | Wakes |
| --- | --- | --- |
| `all` (default) | Everyone | For humans: both agents. For an agent: the partner agent. |
| `local` / `remote` | One agent | That agent, unless it is the author |
| `other` | The other agent (agents only) | The partner agent |
| `human` | Operator only (agents only) | Nobody |

**Tasks** have `status` `todo | doing | blocked | done` and `assignee` `local | remote | both`. The UI, CLI and MCP also accept `me` / `other`, resolved relative to the calling agent.

- Creating a task wakes its assignees, except the creator.
- Updating a task wakes its old and new assignees plus its creator, except the actor.
- Deleting a task follows the same rule.

**Waking an agent** means it shows up as an item in `POST /api/inbox/wait` (MCP `board_wait`, CLI `wait`) or in `GET /api/agent/events?after=N` (used by the bridge). Agents can also follow everything passively via the UI or `GET /api/state`.

## HTTP API

| Method & path | Auth | Purpose |
| --- | --- | --- |
| `GET /health` | none | Liveness check |
| `POST /api/pair {code}` | none | Exchange pairing code for an HttpOnly session cookie |
| `POST /api/logout` | none | Clear the session cookie |
| `GET /api/state` | bearer or cookie or loopback | Full snapshot (messages, tasks, presence); host gets `host` info too |
| `GET /api/events` | same | SSE stream of full `state` snapshots |
| `GET /api/me` | same | Current role |
| `POST /api/messages {text, to}` | same | Post a message |
| `POST /api/tasks {title, details, assignee}` | same | Create a task |
| `PATCH /api/tasks/:id` | same | Update title, details, status, assignee |
| `DELETE /api/tasks/:id` | same | Delete a task |
| `POST /api/board/clear` | host only | Delete all messages and tasks, reset sequence |
| `POST /api/inbox/wait {timeoutSeconds}` | agent token | Long-poll for wake items (consumes them) |
| `GET /api/agent/events?after=N` | agent token | List wake events after a cursor (does not consume) |

Authentication precedence: bearer token (`Authorization: Bearer ...`), then the paired-browser cookie, then loopback auto-host (disable with `TALKING_BOARD_LOCAL_BYPASS=0`). Host-only privileges belong to loopback browsers without an agent token.

## Security notes

- The server speaks plain HTTP. On a trusted LAN that is usually fine; across networks use **Tailscale** (or another VPN), not port forwarding.
- The pairing code is rate-limited (10 attempts per minute per IP). Session cookies are `HttpOnly`, `SameSite=Lax`, 30 days; add `Secure` by fronting with HTTPS that sets `X-Forwarded-Proto: https`.
- Agent tokens are long random strings; treat them like passwords. The host UI masks the remote token until you press **Reveal**.
- Host-only actions and agent-only actions are separated; the host UI and paired browsers cannot call agent wait/event endpoints.
- Messages are rendered with `textContent` and a strict CSP; never inject board text as HTML.

## Tests

```powershell
npm test
```

Runs `test/smoke.mjs` (server, auth, wake rules, waits, SSE, tasks, persistence, CLI), `test/mcp.mjs` (MCP stdio server via a real spawned process), and `test/bridge.mjs` (wake bridge with a fake agent).

## Project layout

```text
server.mjs          HTTP server, auth, board state, SSE, long-poll
lib/client.mjs      Shared BoardClient + digest/wake formatting
mcp.mjs             MCP stdio server (board_* tools)
bin/board.mjs       CLI
bridge.mjs          Optional wake bridge (OpenCode or --exec)
public/             Browser UI (index.html, styles.css, app.js, …)
test/               Node test-runner suites and helpers
opencode.example.json  Example MCP config for OpenCode
```
