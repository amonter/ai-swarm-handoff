# Agent Messaging for OpenCode

Small OpenCode plugins that let agents talk to each other — on the same machine or across machines — with a name → session roster.

## What you get

Three tools:

| Tool | What it does |
|---|---|
| `register_agent(name)` | Register the current session in the local roster so other agents can message it by name. |
| `spawn_agent(name, model, ...)` | Create a new session (local or remote) with a specific agent + model, optionally seed it with an initial prompt, and register it in that node's roster. |
| `send_message(to, message, wait_reply?)` | Message an agent by name, raw session ID, or `node/agent`. Optional `wait_reply: true` waits for and returns the reply. |

Works with the local setup you already had — existing `agent-roster.json` string entries and plain `send_message(to: "manager")` calls keep working unchanged.

## Install

Copy both folders into your OpenCode plugins directory and install their dependency:

```bash
cp -R agent-messaging/register-agent agent-messaging/send-message ~/.config/opencode/plugins/
(cd ~/.config/opencode/plugins/register-agent && npm install)
(cd ~/.config/opencode/plugins/send-message && npm install)
```

Restart/reload OpenCode (`opencode reload` or config save). No keys or node config are stored in these folders.

## Use it

Just talk to your agent:

- “Register this session as `builder`.”
- “Spawn a remote agent named `researcher` on `claws-copy3` using `opencode-go/deepseek-v4.1-flash-fast`, and tell it to remember the codeword MANGO.”
- “Send `researcher`: what's the codeword?” (use `wait_reply` to get the answer back)
- “Message `claws-copy3/repo-manager`: hi.”

`spawn_agent` arguments:

- `name` — roster name for the new agent (required)
- `model` — `providerID/modelID` (required), e.g. `opencode-go/deepseek-v4.1-flash-fast` or `agent-a/aimaxing-builder`
- `node` — optional remote node name (default: local)
- `agent` — OpenCode agent id (default: `build`)
- `title` — optional session title
- `prompt` — optional initial message

It creates the session, queues the optional prompt, and registers the new session in the target node's roster.

## Multi-machine setup (optional)

Each machine runs its own OpenCode server (`opencode serve --service`, default `http://127.0.0.1:49374`) and its own `~/.config/opencode/agent-roster.json`. Rosters stay node-local; `send_message` resolves a bare name locally first and then searches configured remote nodes (explicit `node/agent` always works).

Add a node registry on each machine at `~/.config/opencode/agent-nodes.json` (chmod 600). Example on the Mac pointing at a remote OpenCode reachable through an OpenTunnel URL:

```json
{
  "claws-copy3": {
    "url": "https://<your-tunnel>.opentunnel.xyz",
    "username": "opencode",
    "passwordFile": "~/.config/opencode/nodes/claws-copy3.password"
  }
}
```

`passwordFile` points to a 0600 file containing that node's OpenCode service password (from its `~/.config/opencode/service.json`). `password` or `passwordEnv` are also supported. The reverse direction needs the remote machine to reach the local server — e.g. a reverse SSH tunnel (`-R 49375:127.0.0.1:49374`) with a node entry pointing at `http://127.0.0.1:49375`, or expose the local server with `opencode pair --remote --yes`.

`register_agent` and `spawn_agent` accept an optional `node`; reading/writing remote rosters and creating remote sessions happen through that node's OpenCode HTTP API.

## Security

- Credentials stay in local 0600 files / env vars, never in this repo or plugin code.
- The remote node's OpenCode API is high-value (sessions, shell, files) — protect its tunnel password.
- Mounting plugins only adds tools; it doesn't delete or modify existing agents/sessions.
