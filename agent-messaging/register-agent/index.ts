// Register agents in rosters and spawn new OpenCode sessions on local/remote nodes.
// Local entries keep the original string format; node selection uses agent-nodes.json.
import { Plugin } from "@opencode/plugin"
import { existsSync, readFileSync, writeFileSync } from "fs"
import { homedir } from "os"
import { join } from "path"

const ROSTER = join(homedir(), ".config/opencode/agent-roster.json")
const NODES = join(homedir(), ".config/opencode/agent-nodes.json")
const SERVICE = join(homedir(), ".config/opencode/service.json")
const PORT = Number(process.env.OPENCODE_SERVICE_PORT ?? 49374)

type RosterEntry = string | { session_id?: string; node?: string }
type NodeConfig = {
  runtime?: "opencode" | "pi"
  url?: string
  username?: string
  password?: string
  passwordFile?: string
  passwordEnv?: string
  token?: string
  tokenFile?: string
  tokenEnv?: string
}
type Node = {
  name: string
  runtime: "opencode" | "pi"
  url: string
  username: string
  password: string
  token?: string
}

function expandHome(path: string): string {
  return path.startsWith("~/") ? join(homedir(), path.slice(2)) : path
}

function resolveSecret(direct?: string, file?: string, envName?: string): string {
  let value = direct || ""
  if (!value && file) {
    const path = expandHome(file)
    if (existsSync(path)) value = readFileSync(path, "utf8").trim()
  }
  if (!value && envName && process.env[envName]) value = process.env[envName]!
  return value
}

function loadNodes(): Record<string, NodeConfig> {
  try {
    return existsSync(NODES) ? JSON.parse(readFileSync(NODES, "utf8")) : {}
  } catch {
    return {}
  }
}

function loadRoster(): Record<string, RosterEntry> {
  try {
    return existsSync(ROSTER) ? JSON.parse(readFileSync(ROSTER, "utf8")) : {}
  } catch {
    return {}
  }
}

function getNode(name?: string): Node {
  const nodeName = (name || "local").trim()
  if (nodeName === "local") {
    const { password } = JSON.parse(readFileSync(SERVICE, "utf8"))
    return { name: "local", runtime: "opencode", url: `http://127.0.0.1:${PORT}`, username: "opencode", password }
  }
  const nodes = loadNodes()
  const cfg = nodes[nodeName]
  if (!cfg?.url) {
    throw new Error(`Unknown node "${nodeName}". Known nodes: ${Object.keys(nodes).join(", ") || "(none)"}.`)
  }
  const runtime = cfg.runtime === "pi" ? "pi" : "opencode"
  if (runtime === "pi") {
    const token = resolveSecret(cfg.token, cfg.tokenFile, cfg.tokenEnv) || resolveSecret(cfg.password, cfg.passwordFile, cfg.passwordEnv)
    if (!token) {
      throw new Error(`Pi node "${nodeName}" has no token, tokenFile, or tokenEnv configured.`)
    }
    return {
      name: nodeName,
      runtime,
      url: cfg.url.replace(/\/+$/, ""),
      username: cfg.username || "pi",
      password: "",
      token,
    }
  }
  const password = resolveSecret(cfg.password, cfg.passwordFile, cfg.passwordEnv)
  if (!password) {
    throw new Error(`Node "${nodeName}" has no password, passwordFile, or passwordEnv configured.`)
  }
  return {
    name: nodeName,
    runtime,
    url: cfg.url.replace(/\/+$/, ""),
    username: cfg.username || "opencode",
    password,
  }
}

function auth(node: Node): string {
  if (node.runtime === "pi") return "Bearer " + node.token
  return "Basic " + Buffer.from(`${node.username}:${node.password}`).toString("base64")
}

async function api(node: Node, path: string, init: RequestInit = {}, timeoutMs?: number) {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    authorization: auth(node),
    ...((init.headers as Record<string, string> | undefined) ?? {}),
  }
  const signal = timeoutMs ? AbortSignal.timeout(timeoutMs) : undefined
  return fetch(`${node.url}${path}`, { ...init, headers, signal })
}

async function readNodeRoster(node: Node): Promise<Record<string, RosterEntry>> {
  if (node.name === "local") return loadRoster()
  const res = await api(node, "/api/fs/read/.config/opencode/agent-roster.json", { method: "GET" }, 10000)
  if (res.status === 404) return {}
  if (!res.ok) throw new Error(`HTTP ${res.status} reading roster from ${node.name}`)
  try {
    const parsed = JSON.parse(await res.text())
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

async function writeNodeRoster(node: Node, roster: Record<string, RosterEntry>): Promise<void> {
  const text = JSON.stringify(roster, null, 2) + "\n"
  if (node.name === "local") {
    writeFileSync(ROSTER, text)
    return
  }
  const path =
    "/api/experimental/fs/write?path=" + encodeURIComponent(".config/opencode/agent-roster.json")
  const res = await api(
    node,
    path,
    { method: "POST", headers: { "content-type": "application/octet-stream" }, body: text },
    15000
  )
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} writing roster on ${node.name}: ${(await res.text()).slice(0, 160)}`)
  }
}

export default Plugin.define({
  id: "register-agent",
  async setup(ctx) {
    await ctx.tool.transform((editor) => {
      editor.add({
        name: "register_agent",
        description:
          "Register an agent name → session ID mapping in the target node's agent-roster.json so other agents can message it by name. Run once per agent session. For a session on another machine, pass its node name and session_id.",
        input: {
          type: "object",
          properties: {
            name: { type: "string", description: "Short name for this agent, e.g. 'manager'" },
            session_id: {
              type: "string",
              description: "Session ID (ses_...) on the target node; omit to use the current session",
            },
            node: {
              type: "string",
              description: "Optional node name from ~/.config/opencode/agent-nodes.json (default: local)",
            },
          },
          required: ["name"],
          additionalProperties: false,
        },
        options: { codemode: false },
        execute: async (input, context) => {
          const i = input as { name: string; session_id?: string; node?: string }
          let node: Node
          try {
            node = getNode(i.node)
          } catch (err) {
            return { content: `Error: ${err instanceof Error ? err.message : String(err)}` }
          }
          if (node.runtime === "pi") {
            return {
              content: `Node "${node.name}" uses the Pi bridge runtime; its agents are registered by the bridge. Use spawn_agent with node="${node.name}" to create one.`,
            }
          }
          const sid = i.session_id ?? context.sessionID
          if (!sid?.startsWith("ses_")) {
            return { content: "Provide a valid session_id (ses_...)." }
          }
          try {
            const roster = await readNodeRoster(node)
            roster[i.name] = sid
            await writeNodeRoster(node, roster)
            return {
              content: `Registered "${i.name}" → ${sid} (${node.name}). Agents: ${Object.keys(roster).join(", ")}`,
            }
          } catch (err) {
            return { content: `Error: ${err instanceof Error ? err.message : String(err)}` }
          }
        },
      })

      editor.add({
        name: "spawn_agent",
        description:
          "Create a new agent session on local or a remote node (OpenCode runtime, or a persistent Pi agent on a Pi bridge node) with a specific model and optional initial prompt, then register it under a name. Use send_message afterwards to talk to it.",
        input: {
          type: "object",
          properties: {
            name: { type: "string", description: "Roster name for the new agent, e.g. 'researcher'" },
            model: {
              type: "string",
              description:
                "Model reference as providerID/modelID (e.g. 'opencode-go/deepseek-v4.1-flash-fast' or 'agent-a/aimaxing-builder'). Optional #variant suffix.",
            },
            node: {
              type: "string",
              description: "Optional node name from ~/.config/opencode/agent-nodes.json (default: local)",
            },
            agent: {
              type: "string",
              description: "OpenCode agent id to run in the session (default: 'build')",
            },
            title: {
              type: "string",
              description: "Optional session title (default: the roster name)",
            },
            prompt: {
              type: "string",
              description: "Optional initial message to queue to the new session",
            },
          },
          required: ["name", "model"],
          additionalProperties: false,
        },
        options: { codemode: false },
        execute: async (input) => {
          const i = input as {
            name: string
            model: string
            node?: string
            agent?: string
            title?: string
            prompt?: string
          }
          let node: Node
          try {
            node = getNode(i.node)
          } catch (err) {
            return { content: `Error: ${err instanceof Error ? err.message : String(err)}` }
          }
          const slash = i.model.indexOf("/")
          if (slash <= 0 || slash === i.model.length - 1) {
            return { content: "Error: model must be in the form providerID/modelID (e.g. opencode-go/deepseek-v4.1-flash-fast)." }
          }
          if (node.runtime === "pi") {
            try {
              const res = await api(
                node,
                "/agents",
                {
                  method: "POST",
                  body: JSON.stringify({
                    name: i.name,
                    model: i.model,
                    prompt: i.prompt,
                    title: i.title || i.name,
                  }),
                },
                30000
              )
              let payload: any = null
              try {
                payload = await res.json()
              } catch {}
              if (!res.ok) {
                return {
                  content: `Failed to create Pi agent on ${node.name}: ${res.status} ${String(payload?.error || "").slice(0, 240)}`.trim(),
                }
              }
              const sid = payload?.agent?.sessionId || "?"
              const promptNote = i.prompt
                ? payload?.prompt?.accepted
                  ? " Initial prompt queued."
                  : ` (initial prompt failed${payload?.prompt?.error ? `: ${String(payload.prompt.error).slice(0, 160)}` : ""})`
                : ""
              return {
                content: `Spawned "${i.name}" on ${node.name} (pi) → Pi session ${sid} (model=${i.model}). Registered in bridge on ${node.name}.${promptNote}`,
              }
            } catch (err) {
              return { content: `Error: ${err instanceof Error ? err.message : String(err)}` }
            }
          }
          const providerID = i.model.slice(0, slash)
          let id = i.model.slice(slash + 1)
          let variant: string | undefined
          const hash = id.indexOf("#")
          if (hash > 0) {
            variant = id.slice(hash + 1) || undefined
            id = id.slice(0, hash)
          }
          const agent = i.agent || "build"
          const title = i.title || i.name
          const model: Record<string, string> = { providerID, id }
          if (variant) model.variant = variant

          try {
            const res = await api(node, "/api/session", {
              method: "POST",
              body: JSON.stringify({ title, agent, model }),
            }, 30000)
            if (!res.ok) {
              return { content: `Failed to create session on ${node.name}: ${res.status} ${(await res.text()).slice(0, 240)}` }
            }
            const created = (await res.json()) as { data?: { id?: string }; id?: string }
            const sid = created.data?.id || created.id
            if (!sid?.startsWith("ses_")) {
              return { content: `Unexpected create-session response from ${node.name}.` }
            }

            let promptNote = ""
            if (i.prompt) {
              const msgId = "msg_spawn-" + Math.random().toString(36).slice(2, 12)
              const pres = await api(node, `/api/session/${sid}/prompt`, {
                method: "POST",
                body: JSON.stringify({ id: msgId, text: i.prompt, delivery: "steer", resume: true }),
              })
              promptNote = pres.ok
                ? " Initial prompt queued."
                : ` (initial prompt failed: HTTP ${pres.status})`
            }

            const roster = await readNodeRoster(node)
            roster[i.name] = sid
            await writeNodeRoster(node, roster)
            return {
              content: `Spawned "${i.name}" on ${node.name} → ${sid} (agent=${agent}, model=${i.model}). Registered in ${node.name} roster.${promptNote}`,
            }
          } catch (err) {
            return { content: `Error: ${err instanceof Error ? err.message : String(err)}` }
          }
        },
      })
    })
  },
})
