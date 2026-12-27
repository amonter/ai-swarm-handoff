# Human walkthrough — export, edit, import

No Python, no commands, no config files to hand-edit. You just talk to your agent
(OpenCode, or any harness that reads `AGENTS.md` + this skill).

We'll use `aimaxing-builder` as the example. Any Agent A agent visible in your
`/v1/models` works the same way.

---

## 1. Export an agent into your current folder

**You:**
> Export `aimaxing-builder`.

**Agent:**
> Done — `aimaxing-builder` is now in this folder:
> - `AGENTS.md` — its system prompt (your existing `AGENTS.md` is kept; backup made under `.agent-handoff/backups/`)
> - `.agent-handoff.json` — agent/model details (no keys)
> - `opencode.json` — installed the model: `opencode-go/deepseek-v4.1-flash`
>   (cloud fallback: `agent-a/aimaxing-builder`)

What you end up with:

```
my-project/
├── AGENTS.md              # the agent's persona / system prompt
├── .agent-handoff.json    # slug, provider, model, temp — portable metadata, no secrets
└── opencode.json          # model config for OpenCode (keys referenced as {env:...})
```

The prompt lives inside the managed block in `AGENTS.md`:

```markdown
<!-- ai-swarm-handoff:begin -->
You are AI Maxing Builder...
<!-- ai-swarm-handoff:end -->
```

Anything else already in your `AGENTS.md` is left alone.

---

## 2. Edit the agent locally

Open `AGENTS.md` in any editor and change the text inside the managed block.
For example, add a rule:

```markdown
- Always ask before deploying an app.
```

Save the file. That's it — you're now editing the agent's persona locally.

---

## 3. Import your changes back to the cloud agent

**You:**
> Import my changes for `aimaxing-builder`.

**Agent:**
> Synced your `AGENTS.md` back to cloud agent `aimaxing-builder`, refreshed the
> personality cache, and the live test replied `OK`.

The cloud agent now has your updated system prompt. Every harness/app that uses
`agent-a/aimaxing-builder` gets the new persona automatically — no redeploy, no
manual copying into a dashboard.

The skill updates your own cloud copy **in place** (no fork, no delete). If the
agent was originally a shared/team agent, importing creates your own private copy
with the same slug — confirm with the agent if that's not what you want.

---

## 4. Check sync status anytime

**You:**
> Is `aimaxing-builder` in sync?

**Agent:**
> Yes — local `AGENTS.md` and the cloud agent match.

If you edited `AGENTS.md` and haven't imported yet, it will say local differs
from cloud and remind you to import.

---

## Why this is portable

- **Persona** = `AGENTS.md` → works in any harness that reads `AGENTS.md`.
- **Model** = chosen locally or in the cloud:
  - Direct (fast, your own subscription): e.g. `opencode-go/deepseek-v4.1-flash`
  - Cloud fallback (no subscription needed): `agent-a/aimaxing-builder`
- **Cloud config** = source of truth, updated by import.
- **No secrets in files** — keys stay in your local environment/harness; generated
  configs use `{env:...}` placeholders.

That's the whole idea: **AI swarms you can export into any harness, edit in plain
Markdown, and import back automatically.**
