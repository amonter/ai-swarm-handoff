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

## Persistent Pi agents (remote Pi runtime)

A machine can run persistent Pi coding agents behind the tiny HTTP bridge in `pi-bridge/bridge.mjs` (Node built-ins only, no extra dependencies). The bridge keeps `pi --mode rpc` processes alive, stores agent name → Pi session metadata in `~/.config/pi-bridge/agents.json`, and keeps Pi RPC local to the bridge. All endpoints require `Authorization: Bearer <token>`.

Add a node with `"runtime": "pi"` in `~/.config/opencode/agent-nodes.json`:

```json
{
  "micro-free": {
    "runtime": "pi",
    "url": "http://34.46.201.241:8080",
    "tokenFile": "~/.config/opencode/nodes/micro-free.token"
  }
}
```

`token`, `tokenFile`, or `tokenEnv` are supported. Nodes without `runtime` behave exactly as before (OpenCode runtime). The bridge endpoints are `GET /health`, `GET /agents`, `POST /agents` (`{name, model, prompt?, title?}`), and `POST /agents/:name/message` (`{message, wait_reply?}`).

From OpenCode:

- `spawn_agent(node: "micro-free", name: "pia", model: "agenta/hello-world", prompt: "...")` creates a persistent Pi agent and its Pi session.
- `send_message(to: "micro-free/pia", message: "...", wait_reply: true)` messages it; a unique bare name also resolves across nodes.
- `register_agent` is only for OpenCode sessions; on a Pi node use `spawn_agent`.

### Deploy the Pi bridge

On the Pi machine (Pi + Node already installed):

```bash
mkdir -p ~/.config/pi-bridge ~/.config/agenta ~/ai-swarm-handoff/agent-messaging/pi-bridge
cp agent-messaging/pi-bridge/bridge.mjs ~/ai-swarm-handoff/agent-messaging/pi-bridge/bridge.mjs
umask 077
openssl rand -hex 32 > ~/.config/pi-bridge/token
printf 'AGENTA_API_KEY=%s\n' "$AGENTA_API_KEY" > ~/.config/agenta/systemd.env
chmod 600 ~/.config/pi-bridge/token ~/.config/agenta/systemd.env
sudo cp agent-messaging/pi-bridge/pi-bridge.service /etc/systemd/system/pi-bridge.service
# edit User/paths in the unit if your home directory differs
sudo systemctl daemon-reload
sudo systemctl enable --now pi-bridge.service
curl -H "Authorization: Bearer $(cat ~/.config/pi-bridge/token)" http://127.0.0.1:8080/health
```

Copy `~/.config/pi-bridge/token` to the OpenCode machine as `~/.config/opencode/nodes/<node>.token` (chmod 600), then restart/reload OpenCode so the plugins pick up `node/agent` support.

## Security

- Credentials stay in local 0600 files / env vars, never in this repo or plugin code.
- The remote node's OpenCode API is high-value (sessions, shell, files) — protect its tunnel password.
- Mounting plugins only adds tools; it doesn't delete or modify existing agents/sessions.
