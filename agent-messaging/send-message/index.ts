// Message another OpenCode agent's session (v2 plugin).
// Local agents use the always-running local service (opencode serve --service).
// Remote agents are reached over the OpenCode server's HTTP API using a node
// registry in ~/.config/opencode/agent-nodes.json.
import { Plugin } from "@opencode/plugin"
import { readFileSync, existsSync } from "fs"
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
type PiAgentInfo = { name?: string; model?: string; sessionId?: string; sessionFile?: string; running?: boolean }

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

async function fetchPiAgents(node: Node): Promise<Record<string, PiAgentInfo>> {
  const res = await api(node, "/agents", { method: "GET" }, 10000)
  if (!res.ok) throw new Error(`HTTP ${res.status} reading agents from ${node.name}`)
  const parsed = (await res.json().catch(() => null)) as { agents?: unknown } | null
  const agents = parsed?.agents
  return agents && typeof agents === "object" && !Array.isArray(agents)
    ? (agents as Record<string, PiAgentInfo>)
    : {}
}

function parseEntry(entry: RosterEntry | undefined): { node: string; sessionID?: string } {
  if (typeof entry === "string") return { node: "local", sessionID: entry }
  if (entry && typeof entry === "object") {
    return {
      node: entry.node || "local",
      sessionID: entry.session_id,
    }
  }
  return { node: "local" }
}

async function fetchNodeRoster(node: Node): Promise<Record<string, RosterEntry>> {
  // File reads are relative to the server's default location (user home on both machines).
  const res = await api(node, "/api/fs/read/.config/opencode/agent-roster.json", { method: "GET" }, 10000)
  if (res.status === 404) return {}
  if (!res.ok) throw new Error(`HTTP ${res.status} reading roster from ${node.name}`)
  const text = await res.text()
  try {
    const parsed = JSON.parse(text)
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

async function resolveRecipient(
  toInput: string,
  nodeHint?: string
): Promise<{ target: string; node: Node; sessionID?: string; agentName?: string }> {
  const roster = loadRoster()
  const nodes = loadNodes()
  let to = toInput.trim()
  if (nodeHint && !to.includes("/") && nodeHint.trim() !== "local") {
    to = `${nodeHint.trim()}/${to}`
  }

  // Explicit node/agent or node/ses_...
  const slash = to.indexOf("/")
  if (slash > 0) {
    const prefix = to.slice(0, slash)
    const rest = to.slice(slash + 1)
    if (prefix !== "local" && nodes[prefix]) {
      const node = getNode(prefix)
      if (node.runtime === "pi") {
        if (!rest) throw new Error(`Missing agent name after "${prefix}/".`)
        const piAgents = await fetchPiAgents(node)
        if (!piAgents[rest]) {
          throw new Error(
            `Unknown agent "${rest}" on Pi node "${prefix}". Known agents there: ${Object.keys(piAgents).join(", ") || "(none)"}.`
          )
        }
        return { target: to, node, agentName: rest }
      }
      if (rest.startsWith("ses_")) {
        return { target: to, node, sessionID: rest }
      }
      const remoteRoster = await fetchNodeRoster(node)
      const parsed = parseEntry(remoteRoster[rest])
      if (parsed.sessionID?.startsWith("ses_")) {
        return { target: to, node, sessionID: parsed.sessionID }
      }
      throw new Error(
        `Unknown agent "${rest}" on node "${prefix}". Known agents there: ${Object.keys(remoteRoster).join(", ") || "(none)"}.`
      )
    }
  }

  // Local roster (legacy string entries and object entries)
  const localEntry = roster[to]
  if (localEntry !== undefined) {
    const parsed = parseEntry(localEntry)
    if (parsed.sessionID?.startsWith("ses_")) {
      return { target: to, node: getNode(parsed.node), sessionID: parsed.sessionID }
    }
  }

  // Raw local session IDs keep working
  if (to.startsWith("ses_")) {
    return { target: to, node: getNode("local"), sessionID: to }
  }

  // Bare name: search configured remote nodes if not found locally
  const matches: Array<{ node: Node; sessionID?: string; agentName?: string }> = []
  const unreachable: string[] = []
  for (const name of Object.keys(nodes)) {
    if (name === "local") continue
    try {
      const node = getNode(name)
      if (node.runtime === "pi") {
        const piAgents = await fetchPiAgents(node)
        if (piAgents[to]) matches.push({ node, agentName: to })
      } else {
        const remoteRoster = await fetchNodeRoster(node)
        const parsed = parseEntry(remoteRoster[to])
        if (parsed.sessionID?.startsWith("ses_")) {
          matches.push({ node, sessionID: parsed.sessionID })
        }
      }
    } catch {
      unreachable.push(name)
    }
  }
  if (matches.length === 1) {
    return {
      target: to,
      node: matches[0].node,
      sessionID: matches[0].sessionID,
      agentName: matches[0].agentName,
    }
  }
  if (matches.length > 1) {
    throw new Error(
      `Agent "${to}" exists on multiple nodes (${matches.map((m) => m.node.name).join(", ")}). Use "node/${to}".`
    )
  }
  const remoteNames = Object.keys(nodes).filter((n) => n !== "local")
  throw new Error(
    `Unknown recipient "${to}". Local agents: ${Object.keys(roster).join(", ") || "(none)"}. ` +
      `Remote nodes: ${remoteNames.join(", ") || "(none)"}` +
      (unreachable.length ? ` (unreachable: ${unreachable.join(", ")})` : "") +
      `. Use "node/agent" for a remote agent.`
  )
}

export default Plugin.define({
  id: "send-message",
  async setup(ctx) {
    await ctx.tool.transform((editor) => {
      editor.add({
        name: "send_message",
        description:
          "Send a message to another agent — locally, or on another machine via a configured node (e.g. 'claws-copy3/agent' or node='claws-copy3'; Pi nodes expose persistent Pi agents on 'node/agent'). Optionally waits for and returns the reply.",
        input: {
          type: "object",
          properties: {
            to: {
              type: "string",
              description:
                "Recipient: local agent name from the roster, raw session ID (ses_...), 'node/agent', 'node/ses_...', or a bare remote agent name if unique across nodes",
            },
            message: { type: "string", description: "Message to send" },
            wait_reply: {
              type: "boolean",
              description: "Wait for the reply and return it (default false)",
            },
            node: {
              type: "string",
              description:
                "Optional target node name from ~/.config/opencode/agent-nodes.json (default: local or auto-detected)",
            },
          },
          required: ["to", "message"],
          additionalProperties: false,
        },
        options: { codemode: false },
        execute: async (input, context) => {
          const i = input as { to: string; message: string; wait_reply?: boolean; node?: string }
          let resolved: Awaited<ReturnType<typeof resolveRecipient>>
          try {
            resolved = await resolveRecipient(i.to, i.node)
          } catch (err) {
            return { content: `Error: ${err instanceof Error ? err.message : String(err)}` }
          }
          const { node, sessionID, agentName } = resolved
          const text = `[DM from ${context.agent}] ${i.message}`

          if (node.runtime === "pi") {
            const name = agentName || (i.to.includes("/") ? i.to.slice(i.to.indexOf("/") + 1) : i.to)
            let res: Response
            try {
              res = await api(
                node,
                `/agents/${encodeURIComponent(name)}/message`,
                {
                  method: "POST",
                  body: JSON.stringify({ message: text, wait_reply: Boolean(i.wait_reply) }),
                },
                i.wait_reply ? 190000 : 30000
              )
            } catch (err) {
              return {
                content: `Failed to reach node "${node.name}": ${err instanceof Error ? err.message : String(err)}`,
              }
            }
            let payload: any = null
            try {
              payload = await res.json()
            } catch {}
            if (!res.ok) {
              return {
                content: `Failed: ${res.status} ${String(payload?.error || "").slice(0, 200)}`.trim(),
              }
            }
            if (!i.wait_reply) {
              const sid = payload?.sessionId ? ` (pi:${payload.sessionId})` : ""
              return { content: `Delivered to ${i.to}${sid} on ${node.name}.` }
            }
            const reply = String(payload?.reply ?? "").slice(0, 4000)
            return { content: `Reply from ${i.to}:\n${reply || "(no text reply)"}` }
          }
          if (!sessionID) {
            return { content: `Error: missing session ID for recipient "${i.to}".` }
          }

          const id = "msg_dm-" + Math.random().toString(36).slice(2, 12)
          let res: Response
          try {
            res = await api(node, `/api/session/${sessionID}/prompt`, {
              method: "POST",
              body: JSON.stringify({ id, text, delivery: "steer", resume: true }),
            })
            if (res.status === 409) {
              res = await api(node, `/api/session/${sessionID}/prompt`, {
                method: "POST",
                body: JSON.stringify({ id, text, delivery: "queue", resume: true }),
              })
            }
          } catch (err) {
            return {
              content: `Failed to reach node "${node.name}": ${err instanceof Error ? err.message : String(err)}`,
            }
          }
          if (!res.ok) {
            return { content: `Failed: ${res.status} ${(await res.text()).slice(0, 200)}` }
          }

          if (!i.wait_reply) {
            const where = node.name === "local" ? "" : ` on ${node.name}`
            return { content: `Delivered to ${i.to} (${sessionID}${where}).` }
          }

          await api(node, `/api/experimental/session/${sessionID}/wait`, { method: "POST" })
          const msgs = (await (await api(node, `/api/session/${sessionID}/message`)).json()) as {
            data: any[]
          }
          const idx = msgs.data.findIndex((m) => m.id === id)
          const after = idx >= 0 ? msgs.data.slice(0, idx) : msgs.data
          const reply = after
            .filter((m) => m.type === "assistant" && m.time?.completed > Date.now() - 15 * 60_000)
            .map((m) =>
              (m.content ?? [])
                .filter((c: any) => c.type === "text")
                .map((c: any) => c.text)
                .join("")
            )
            .join("\n")
            .slice(0, 4000)
          return { content: `Reply from ${i.to}:\n${reply || "(no text reply)"}` }
        },
      })
    })
  },
})
