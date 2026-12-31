# AI Swarm Handoff Skill

**Skill name: AI Swarm Handoff**
A skill that lets you take an **Agent A** cloud agent anywhere — and bring it back.

## Why

Your Agent A agents are portable: each one is just a system prompt plus a model.
The config lives in the cloud, but you shouldn't be locked to it.

- **Use your own subscription directly** — e.g. run the same persona on OpenCode Go,
  faster and on your own plan.
- **Or use Agent A as the provider** — works from any harness, no subscription needed.
- **Edit the prompt locally** in `AGENTS.md`, then sync it back to the cloud agent.

The cloud agent config stays the source of truth. The handoff is just files in your
project folder.

## What a handoff looks like

```
your-project/
├── AGENTS.md              # the agent's prompt (your existing AGENTS.md is preserved)
├── .agent-handoff.json    # agent slug, model, provider — no secrets
└── opencode.json          # optional: installs the model for OpenCode
```

## Install — copy, paste, done

Copy and paste this into your terminal to install the **AI Swarm Handoff** skill
for OpenCode:

**macOS / Linux / Git Bash:**
```bash
git clone https://github.com/amonter/ai-swarm-handoff.git ~/.config/opencode/skills/ai-swarm-handoff
```

**Windows PowerShell:**
```powershell
git clone https://github.com/amonter/ai-swarm-handoff.git "$env:USERPROFILE\.config\opencode\skills\ai-swarm-handoff"
```

Then give it your Agent A API key once. Get yours at
**[agenta.chat/teams](https://agenta.chat/teams)** — create/copy your key there:

```bash
export AGENTA_API_KEY="<your Agent A user key>"
```

Or skip this if OpenCode already has your Agent A provider configured — the skill
reads it automatically.

If you want the direct OpenCode Go model, make sure `OPENCODE_API_KEY` is available
to OpenCode too (or use your existing OpenCode Go login).

That's it. The skill is installed and ready. You never need to touch Python or any
commands — just ask your agent.

The skill definition is in [SKILL.md](SKILL.md).

## Use it

Just talk to your agent in the project folder. No commands, no config editing —
it happens automatically:

> **You:** Export `aimaxing-builder`.
>
> **Agent:** Done — `aimaxing-builder` is now in this folder:
> - `AGENTS.md` — its system prompt (your existing `AGENTS.md` is kept; backup made)
> - `.agent-handoff.json` — agent + model details (no keys)
> - `opencode.json` — model installed: `opencode-go/deepseek-v4.1-flash`
>
> *Edit `AGENTS.md` like any markdown file — add a rule, remove something, rewrite it.*
>
> **You:** Import my changes for `aimaxing-builder`.
>
> **Agent:** Synced your `AGENTS.md` back to the cloud agent, refreshed the
> personality cache, and the live test replied `OK`.
>
> **You:** Is `aimaxing-builder` in sync?
>
> **Agent:** Yes — local `AGENTS.md` and the cloud agent match.

That's the whole loop: **export → edit in plain Markdown → import back**.

Portable AI swarms: export an Agent A agent into any harness, edit it locally,
and import the changes back to the cloud. The skill handles the files, API calls,
model config, refresh, and test automatically.

- **“Is `<agent>` in sync?”** tells you whether your local `AGENTS.md` matches
  the cloud agent.
- The skill picks the right direct model from the agent's provider (for example
  OpenCode Go → `opencode-go/deepseek-v4.1-flash`) and keeps `agent-a/<slug>` as
  the universal fallback. Say “use the cloud model instead” if you'd rather route
  through Agent A.

See the full human walkthrough in
[examples/export-import-walkthrough.md](examples/export-import-walkthrough.md).

## Security

- Keys stay in your local environment/harness. Nothing secret is written into
  `AGENTS.md`, `.agent-handoff.json`, `opencode.json`, or this repo.
- Uses only your user key — never an admin key.
- Never deletes agents or creates forks; it only edits your own cloud copy.
- This repo is public and contains no secrets.

## Good to know

- Works with any harness that reads `AGENTS.md`; OpenCode can also load the model
  from the generated project `opencode.json`.
- The agent-facing instructions and technical details live in [SKILL.md](SKILL.md).
- Also included: [agent-messaging](agent-messaging/) — small OpenCode plugins for
  cross-machine agent messaging (`register_agent`, `spawn_agent`, `send_message`).

## License

MIT
