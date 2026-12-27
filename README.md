# AI Swarm Handoff

A portable handoff format + OpenCode/agent skill that mirrors an **Agent A** cloud agent
(`system_message` + model/provider/temp) into a project-local `AGENTS.md`, and lets you
change it locally and push the prompt back to the cloud agent.

The idea: **your cloud agent config is the source of truth, but you should be able to
carry its persona anywhere.**

- Use an Agent A agent with your own direct provider (e.g. **OpenCode Go**, faster because
  requests skip the Agent A proxy) by loading the same system prompt from `AGENTS.md`.
- Or use Agent A itself as the provider (`agent-a/<slug>`) when you don't have a
  subscription — same agent, same persona, free/credit-backed tokens.
- Edit `AGENTS.md` locally in any harness, then push the updated prompt back into the
  cloud agent config — no forking, no manual copy/paste into dashboards.

## Why

Agent A agents are portable OpenAI-compatible models (`/v1/responses`,
`/v1/chat/completions`, `/v1/models` scoped per user API key). Swarm configs live in the
cloud, but the model and the persona are separate concerns:

| Persona | Model | Where the model runs |
|---|---|---|
| `AGENTS.md` (or `agent-a/<slug>`) | `opencode-go/<model>` | User's OpenCode Go subscription (direct, fast) |
| `agent-a/<slug>` (cloud config) | Agent A's configured provider | Agent A cloud (works in any OpenAI-compatible harness) |

This repo solves the handoff between those two worlds without ever putting secrets in a
repo or sharing a key.

## What a handoff looks like

```
your-project/
├── AGENTS.md                 # managed block = agent system_message (rest of file preserved)
├── .agent-handoff.json       # slug/provider/model/temp + provider hints (no secrets)
└── opencode.json             # optional project OpenCode config ({env:...} key refs only)
```

`AGENTS.md` example:

```markdown
<!-- ai-swarm-handoff:begin -->
You are a concise, pragmatic builder...
<!-- ai-swarm-handoff:end -->
```

`.agent-handoff.json` example (metadata only — never a key):

```json
{
  "schema": "ai-swarm-handoff/v1",
  "agent": {
    "slug": "example-builder",
    "provider": "opencode",
    "model": "deepseek-v4.1-flash",
    "temp": 0.4
  },
  "cloud": {
    "base_url": "https://api.agenta.chat",
    "key_env": "AGENTA_API_KEY",
    "system_message_sha256": "..."
  },
  "direct": {
    "provider_id": "opencode-go",
    "ref": "opencode-go/deepseek-v4.1-flash",
    "base_url": "https://opencode.ai/inference/go/openai/v1",
    "api_key_env": "OPENCODE_API_KEY"
  },
  "fallback": {
    "provider_id": "agent-a",
    "ref": "agent-a/example-builder",
    "base_url": "https://api.agenta.chat/v1",
    "api_key_env": "AGENTA_API_KEY"
  }
}
```

## Install

The repo root **is** the skill folder (`SKILL.md` + `scripts/`). Copy or clone it into
your OpenCode skills directory:

```bash
git clone <this-repo-url> ~/.config/opencode/skills/ai-swarm-handoff
```

Deploy the `scripts/handoff.py` file alongside `SKILL.md` (it is stdlib-only, Python 3.8+).
The skill then triggers when you ask OpenCode to handoff/export/push/sync an Agent A agent.

## Usage

Set your Agent A user key in your shell or keep it in your local OpenCode config
`providers.agent-a.settings.apiKey` (the script reads it automatically, never prints it):

```bash
export AGENTA_API_KEY="<your Agent A user key>"   # never commit; do not paste into chat
```

### Pull an agent into the current folder

```bash
python3 scripts/handoff.py export aimaxing-builder --dir . --opencode
```

Writes:

- `AGENTS.md` — managed block with the agent's system prompt. If `AGENTS.md` already has
  content, it is preserved and the handoff block is appended (use `--replace` to replace).
  Existing files are backed up under `.agent-handoff/backups/`.
- `.agent-handoff.json` — portable metadata + direct/cloud model references.
- `opencode.json` (with `--opencode`) — merges provider entries for the direct provider
  (e.g. `opencode-go`) and the Agent A fallback, sets top-level `model` to the selected
  model. **Secrets are written as `{env:VAR}` placeholders, never raw keys.**

Then select the model in OpenCode (default is direct when a provider hint exists):

- Direct: `opencode-go/deepseek-v4.1-flash`
- Cloud fallback: `agent-a/aimaxing-builder`

`--model-mode cloud` selects the Agent A model in `opencode.json` instead.

### Inspect status / diff

```bash
python3 scripts/handoff.py status --dir .
```

Shows the cloud provider/model/temp and whether local `AGENTS.md` matches the cloud
`system_message` (hashes only; never prints prompt or keys).

### Push local edits back to the cloud agent

```bash
python3 scripts/handoff.py push --dir . --dry-run   # preview
python3 scripts/handoff.py push --dir .             # apply in place
```

- Reads the managed block from `AGENTS.md` (or the whole file if no markers exist) and
  updates the user's cloud agent **in place** (source == target; no fork/delete).
- Updates only `system_message` by default. Pass `--all-meta` to also sync
  `model`/`provider`/`temp`/`description` from the manifest, or pass individual
  `--model`, `--provider`, `--temp`, `--description` flags.
- Calls `/admin/personality/refresh`, runs a minimal `/v1/chat/completions` test, and
  updates `.agent-handoff.json`.
- If the exported agent was a shared/team agent, pushing creates the caller's own
  private copy with the same slug (Tier 1 override). Prefer pulling agents you own
  before editing/pushing.

## Security model

This repo is public; **no API keys live here**.

- Keys are read at runtime from environment variables (`AGENTA_API_KEY`, etc.) or the
  local OpenCode config. The script never prints, logs, or writes them.
- Generated `AGENTS.md` and `.agent-handoff.json` contain prompts/metadata only.
- Generated `opencode.json` uses env placeholders (`{env:OPENCODE_API_KEY}`,
  `{env:AGENTA_API_KEY}`). Make sure those variables are set in the environment where
  your harness runs (or configure provider auth globally instead).
- The only Agent A endpoints used are user-scoped:
  - `GET /v1/agents/config?slug=<slug>` — sanitized config; auth via the user's API key;
    tenant/team resolution scoped to that key. Returns no DB ids, no `api-key`, no secrets.
  - `POST /admin/personality/fork` with `source == target` — in-place update of the
    caller's own agent copy; and `POST /admin/personality/refresh`.
- This skill never uses an admin key and never deletes/disables agents. Creating new
  agents belongs to the separate `agenta-model-forking` skill.
- Backups under `.agent-handoff/backups/` are gitignored there; don't commit backup
  prompts if they contain private instructions.

## Agent A API contract (for self-hosting / adapters)

Your Agent A server needs:

1. `GET /v1/agents/config?slug=<slug>` — user-key authenticated (`X-API-Key` and/or
   `Authorization: Bearer`), returns JSON:

   ```json
   {
     "object": "agent.config",
     "slug": "example-builder",
     "name": "example-builder",
     "description": "...",
     "system_message": "...",
     "model": "deepseek-v4.1-flash",
     "provider": "opencode",
     "temp": 0.4,
     "trained": false,
     "rag": "",
     "needs_memory": true,
     "enable_rerank": true,
     "enable_thinking": true
   }
   ```

   Resolve the slug through the same 3-tier lookup as `/v1/models`
   (user → team → global), refreshing the in-memory persona cache once on miss.
2. Existing `POST /admin/personality/fork` (used with `source == target` for in-place
   update of the user's own copy) and `POST /admin/personality/refresh`.
3. `POST /v1/chat/completions` for the optional post-push test.

## Provider hints

`scripts/handoff.py` maps cloud providers to direct local providers. Unknown providers
still export `AGENTS.md` + Agent A fallback; `--opencode` selects the cloud model.

| Cloud `provider` | Local provider id | Base URL | Env var |
|---|---|---|---|
| `opencode` | `opencode-go` | `https://opencode.ai/inference/go/openai/v1` | `OPENCODE_API_KEY` |
| `openrouter` | `openrouter` | `https://openrouter.ai/api/v1` | `OPENROUTER_API_KEY` |
| `openai` | `openai` | `https://api.openai.com/v1` | `OPENAI_API_KEY` |
| `groq` | `groq` | `https://api.groq.com/openai/v1` | `GROQ_API_KEY` |
| `grok` | `xai` | `https://api.x.ai/v1` | `XAI_API_KEY` |
| `mistral` | `mistral` | `https://api.mistral.ai/v1` | `MISTRAL_API_KEY` |
| `glm` | `zai` | `https://api.z.ai/api/paas/v4` | `ZAI_API_KEY` |
| `sealion` | `sealion` | `https://api.sea-lion.ai/v1` | `SEALION_API_KEY` |

To add a provider, add an entry to `PROVIDER_HINTS` in `scripts/handoff.py`.

### Notes per provider

- **OpenCode Go** (`provider: opencode`): use the Go gateway
  `https://opencode.ai/inference/go/openai/v1` and Go model IDs (e.g.
  `deepseek-v4.1-flash`, `hy4-flash`) — not the `-free` pay-as-you-go IDs. Direct
  requests should send a real client user-agent and a stable
  `x-opencode-session` header.
- **Agent A cloud fallback**: `agent-a/<slug>` works from any OpenAI-compatible client
  at `https://api.agenta.chat/v1` with the user's Agent A key.

## Repo layout

```
README.md
SKILL.md                 # OpenCode skill instructions (YAML frontmatter + workflows)
scripts/handoff.py       # stdlib-only CLI (export / status / push)
examples/                # example AGENTS.md, manifest, opencode.json (no secrets)
tests/test_handoff.py    # unit tests (mocked Agent A API)
```

## Development

```bash
python3 -m unittest discover -s tests -v
```

## Related

- `agenta-model-forking` — create/fork new Agent A agents and swarms from scratch (cloud
  config creation). This repo is the complement: portable handoff of existing agents
  between cloud and local harnesses.

## License

MIT
