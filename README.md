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

Then give it your Agent A key once (or skip this if OpenCode already has your
Agent A provider configured — the skill reads it automatically):

```bash
export AGENTA_API_KEY="<your Agent A user key>"
```

If you want the direct OpenCode Go model, make sure `OPENCODE_API_KEY` is available
to OpenCode too (or use your existing OpenCode Go login).

That's it. The skill is installed and ready. You never need to touch Python or any
commands — just ask your agent.

The skill definition is in [SKILL.md](SKILL.md).

## Use it

Just talk to your agent in the project folder:

- **“Export `aimaxing-builder`.”**
  Brings that Agent A agent here: `AGENTS.md` + the model config. Your existing
  `AGENTS.md` is kept, and backups are automatic.

- **“Import my changes for `aimaxing-builder`.”**
  Sends your edited `AGENTS.md` back to the cloud agent. Also works as
  “sync it back” or “push my changes”.

- **“Is `aimaxing-builder` in sync?”**
  Tells you whether your local `AGENTS.md` matches the cloud.

The skill picks the right direct model from the agent's provider (for example
OpenCode Go → `opencode-go/deepseek-v4.1-flash`) and keeps `agent-a/<slug>` as the
universal fallback. Say “use the cloud model instead” if you'd rather route through
Agent A.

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

## License

MIT
