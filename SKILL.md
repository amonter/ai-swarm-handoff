---
name: ai-swarm-handoff
description: AI Swarm Handoff — hand off an Agent A cloud agent to a portable AGENTS.md file in the current folder, optionally configure it as an OpenCode model/provider, and push local AGENTS.md edits back to the cloud agent. Use when the user asks to handoff/export/pull/import/push/sync an agent, use an Agent A agent with a direct provider (e.g. OpenCode Go) locally, or keep an AGENTS.md file and the cloud agent config in sync.
---

# AI Swarm Handoff Skill

Turn a cloud **Agent A** agent into a portable handoff in the current folder, and
sync local edits back to the cloud. The cloud agent configuration stays the source
of truth; the handoff is:

- `AGENTS.md` — the agent's `system_message` inside a managed block
  (`<!-- ai-swarm-handoff:begin -->` … `<!-- ai-swarm-handoff:end -->`). Any
  existing project instructions in `AGENTS.md` are preserved.
- `.agent-handoff.json` — portable metadata: agent slug, provider/model/temp,
  cloud URL, direct-provider hint and Agent A fallback. **Contains no keys.**
- Optionally `opencode.json` — project-level OpenCode config with the model
  installed as a provider (keys referenced via `{env:VAR}`, never written).

The persona (`AGENTS.md`) and the model are decoupled:
- **Direct mode** — run the underlying provider directly from the harness
  (e.g. `opencode-go/<model>` using your OpenCode Go subscription) while the
  harness loads `AGENTS.md`. Faster, uses your own subscription.
- **Cloud mode** — use `agent-a/<slug>` through Agent A (works from any
  OpenAI-compatible harness with your Agent A key; free/credit-backed tokens).

## Security rules — mandatory

- **Never print, echo, or log API keys or key prefixes** in chat, terminal output,
  files, commits, or PRs.
- Let the script read keys from `AGENTA_API_KEY` or the local OpenCode config
  (`~/.config/opencode/opencode.json`). Do not ask the user to paste keys into chat.
- Never write a real key into `AGENTS.md`, `.agent-handoff.json`, `opencode.json`,
  or any other repo file. Generated OpenCode configs use `{env:OPENCODE_API_KEY}`,
  `{env:AGENTA_API_KEY}`, etc.
- Use only the user's Agent A key (`AGENTA_API_KEY`), never an admin key.
- **Never delete agents.** This skill only exports and edits the user's own agent
  copy. To create a brand-new agent, use the `agenta-model-forking` skill instead.

## Commands

Run from the skill directory (paths are relative to this SKILL.md):

```bash
python3 scripts/handoff.py export <slug> --dir . [--opencode] [--model-mode direct|cloud] [--replace]
python3 scripts/handoff.py status --dir .
python3 scripts/handoff.py push --dir . [--dry-run] [--no-refresh] [--no-test] [--all-meta] [--model M] [--provider P] [--temp T] [--description D]
```

Aliases: `export` = `pull` / `handoff`; `push` = `import` / `sync`.

### Export (cloud → local)

Use when the user says: “export `<agent>`”, “pull `<agent>`”, “bring `<agent>` here”,
“import `<agent>` from Agent A”, “handoff `<agent>`”, or “use this agent directly
with my OpenCode Go subscription”.

1. Confirm the slug exists in the user's `/v1/models` (or let the export command
   return 404 and report it).
2. Run:
   ```bash
   python3 scripts/handoff.py export <slug> --dir . --opencode
   ```
   (`export` also accepts `pull` / `handoff`.) Add `--replace` only if the user
   explicitly wants to overwrite an existing `AGENTS.md` with the handoff block
   alone. Use `--model-mode cloud` to select the Agent A cloud model in
   `opencode.json`; default is `direct` when the cloud provider maps to a known
   direct provider (e.g. `opencode` → OpenCode Go).
3. Report what was written (`AGENTS.md`, `.agent-handoff.json`, optionally
   `opencode.json`) and both model references:
   - Direct ref, e.g. `opencode-go/deepseek-v4.1-flash`
   - Cloud fallback ref, e.g. `agent-a/<slug>`
4. Remind the user: in the harness, select the model and ensure the referenced
   env key (e.g. `OPENCODE_API_KEY`) is set or provider auth is already configured.
   `AGENTS.md` is auto-loaded by OpenCode/other harnesses in that folder.

### Status (compare local vs cloud)

```bash
python3 scripts/handoff.py status --dir .
```
Prints provider/model/temp and whether `AGENTS.md` matches the cloud
`system_message`. It never prints the prompt or keys.

### Import / sync back (local edits → cloud)

Use when the user says: “import my changes”, “push my changes”, “sync it back”,
“save the prompt to the cloud”, or “update `<agent>` with this AGENTS.md”.

Ambiguity rule: “import `<agent>` from Agent A” with no mention of local edits means
**export** (cloud → folder). “Import my changes” / “sync back” means **push**
(folder → cloud). If unclear, ask one short question.

Changes to the managed block in `AGENTS.md` (and optionally metadata) update the
user's cloud agent **in place** (no fork/delete). The cloud agent remains the
source of truth for other harnesses.

1. **Confirm with the user before pushing** — this edits their cloud agent.
2. Optionally preview:
   ```bash
   python3 scripts/handoff.py push --dir . --dry-run
   ```
3. Push:
   ```bash
   python3 scripts/handoff.py push --dir .
   ```
   (`push` also accepts `import` / `sync`.) By default only `system_message` changes.
   Use `--all-meta` to also push the manifest's `model`/`provider`/`temp`/`description`,
   or pass individual flags (`--model`, `--provider`, `--temp`, `--description`).
4. The script refreshes the personality cache (`/admin/personality/refresh`) and
   runs a minimal chat test through `/v1/chat/completions`. Report the result.
   If the test warns (e.g. account/rate-limit error), the push still succeeded —
   report both clearly.

If the exported agent came from a shared/team agent, pushing creates the user's
own private copy with the same slug (Tier 1 override). Do not push shared/team
agents without confirming that is what the user wants.

## How it works

- Pull endpoint: `GET /v1/agents/config?slug=<slug>` (user-key scoped, returns
  sanitized config: name, description, system_message, model, provider, temp,
  flags — no keys/internal ids).
- Push endpoint: `POST /admin/personality/fork` with
  `{"source": "<slug>", "target": "<slug>", ...}` — updates the caller's own
  agent in place because source == target. Then `POST /admin/personality/refresh`.
- `AGENTS.md` managed block: re-export replaces only the block; other content in
  the file is preserved. Existing files are backed up under
  `.agent-handoff/backups/` (gitignored there).
- `.agent-handoff.json` records the slug, provider, model, temp, cloud URL,
  direct hint and Agent A fallback; safe to commit.

## Provider hints

| Cloud `provider` | Direct local provider | Base URL | Key env |
|---|---|---|---|
| `opencode` | `opencode-go` | `https://opencode.ai/inference/go/openai/v1` | `OPENCODE_API_KEY` |
| `openrouter` | `openrouter` | `https://openrouter.ai/api/v1` | `OPENROUTER_API_KEY` |
| `openai` | `openai` | `https://api.openai.com/v1` | `OPENAI_API_KEY` |
| `groq` | `groq` | `https://api.groq.com/openai/v1` | `GROQ_API_KEY` |
| `grok` | `xai` | `https://api.x.ai/v1` | `XAI_API_KEY` |
| `mistral` | `mistral` | `https://api.mistral.ai/v1` | `MISTRAL_API_KEY` |
| `glm` | `zai` | `https://api.z.ai/api/paas/v4` | `ZAI_API_KEY` |
| `sealion` | `sealion` | `https://api.sea-lion.ai/v1` | `SEALION_API_KEY` |

For any other cloud provider, the skill still exports `AGENTS.md` + manifest and
the Agent A fallback; `--opencode` will select/configure the cloud model.

## Environment

- `AGENTA_API_KEY` — user key for Agent A. Get yours at
  **https://agenta.chat/teams**. If unset, the script reads
  `providers.agent-a.settings.apiKey` from `~/.config/opencode/opencode.json`.
  If the user doesn't have a key yet, point them to https://agenta.chat/teams
  (do not ask them to paste it into chat).
- `AGENTA_BASE_URL` — optional; defaults to `https://api.agenta.chat`.
  `--base-url` overrides it.
- Direct providers use their own env vars (e.g. `OPENCODE_API_KEY`) in the
  generated `opencode.json` as `{env:...}` placeholders.

## Troubleshooting

| Symptom | Fix |
|---|---|
| `No Agent A API key found` | Get a key at https://agenta.chat/teams, then `export AGENTA_API_KEY=...` (never paste/print it) or configure the agent-a provider in the local OpenCode config |
| `Agent '<slug>' not found` | Check `/v1/models` with the same user key; slugs are user/team scoped |
| `AGENTS.md system message is empty` | Fill the managed block or pass `--allow-empty` |
| Push test warns / rate limited | Push succeeded; verify later with `status` or `/v1/chat/completions` |
| Existing `AGENTS.md` got the block appended | Expected: existing content is preserved. Use `--replace` next time or edit the managed block |
| Existing `opencode.json` lost comments | JSONC comments are stripped on merge; restore from `.agent-handoff/backups/` if needed |
