#!/usr/bin/env node
// Minimal HTTP bridge for persistent Pi coding-agent sessions over RPC.
// Node built-ins only; Pi RPC stays local to this process.
import http from "node:http"
import { spawn } from "node:child_process"
import { timingSafeEqual } from "node:crypto"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"

const HOME = homedir()
const CONFIG_DIR = process.env.PI_BRIDGE_CONFIG_DIR || join(HOME, ".config/pi-bridge")
const TOKEN_FILE = process.env.PI_BRIDGE_TOKEN_FILE || join(CONFIG_DIR, "token")
const STATE_FILE = process.env.PI_BRIDGE_STATE_FILE || join(CONFIG_DIR, "agents.json")
const AGENTS_DIR = process.env.PI_BRIDGE_AGENTS_DIR || join(HOME, "pi-agents")
const PI_BIN = process.env.PI_BIN || join(HOME, ".pi/agent/bin/pi")
const HOST = process.env.PI_BRIDGE_HOST || "127.0.0.1"
const PORT = Number(process.env.PI_BRIDGE_PORT || 8787)
const DEFAULT_TIMEOUT_MS = Number(process.env.PI_BRIDGE_TIMEOUT_MS || 180000)
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/

function readToken() {
  if (!existsSync(TOKEN_FILE)) {
    throw new Error(`Token file not found: ${TOKEN_FILE}`)
  }
  const token = readFileSync(TOKEN_FILE, "utf8").trim()
  if (!token) throw new Error(`Token file is empty: ${TOKEN_FILE}`)
  return token
}

const TOKEN = readToken()

function loadState() {
  try {
    if (!existsSync(STATE_FILE)) return {}
    const parsed = JSON.parse(readFileSync(STATE_FILE, "utf8"))
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {}
  } catch (err) {
    console.error(`pi-bridge: ignoring unreadable state file: ${err.message}`)
    return {}
  }
}

const state = loadState()
const agents = new Map()

function saveState() {
  mkdirSync(dirname(STATE_FILE), { recursive: true, mode: 0o700 })
  const tmp = `${STATE_FILE}.tmp`
  writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n", { mode: 0o600 })
  renameSync(tmp, STATE_FILE)
  try {
    chmodSync(STATE_FILE, 0o600)
  } catch {}
}

function now() {
  return new Date().toISOString()
}

function defaultCwd(name) {
  return join(AGENTS_DIR, name)
}

function extractText(message) {
  const content = message?.content
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  return content
    .filter((block) => block && block.type === "text" && typeof block.text === "string")
    .map((block) => block.text)
    .join("")
}

class PiAgent {
  constructor(name, st) {
    this.name = name
    this.state = st
    this.child = null
    this.buf = Buffer.alloc(0)
    this.idc = 0
    this.pending = new Map()
    this.listeners = new Set()
    this.queue = Promise.resolve()
    this.starting = null
    this.restartTimer = null
    this.started = false
    this.stopping = false
    this.suppressRestart = false
  }

  alive() {
    return Boolean(this.child && this.child.exitCode === null && !this.child.killed)
  }

  onEvent(fn) {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }

  emit(ev) {
    for (const fn of [...this.listeners]) {
      try {
        fn(ev)
      } catch (err) {
        console.error(`[pi:${this.name}] event listener error: ${err.message}`)
      }
    }
  }

  rejectPending(err) {
    for (const p of this.pending.values()) p.reject(err)
    this.pending.clear()
  }

  handleLine(line) {
    if (!line.trim()) return
    let rec
    try {
      rec = JSON.parse(line)
    } catch {
      console.error(`[pi:${this.name}] invalid JSON on stdout: ${line.slice(0, 200)}`)
      return
    }
    if (rec.type === "response") {
      if (rec.id && this.pending.has(rec.id)) {
        const p = this.pending.get(rec.id)
        this.pending.delete(rec.id)
        p.resolve(rec)
      }
      return
    }
    if (rec.type === "extension_ui_request" && rec.id && rec.method === "confirm") {
      this.write({ id: rec.id, type: "extension_ui_response", confirmed: false })
      return
    }
    this.emit(rec)
  }

  attach(child) {
    this.child = child
    this.started = false
    this.buf = Buffer.alloc(0)

    child.stdout.on("data", (chunk) => {
      this.buf = Buffer.concat([this.buf, chunk])
      let idx
      while ((idx = this.buf.indexOf(10)) >= 0) {
        let lineBuf = this.buf.subarray(0, idx)
        this.buf = this.buf.subarray(idx + 1)
        if (lineBuf.length && lineBuf[lineBuf.length - 1] === 13) {
          lineBuf = lineBuf.subarray(0, lineBuf.length - 1)
        }
        this.handleLine(lineBuf.toString("utf8"))
      }
    })

    child.stderr.on("data", (chunk) => {
      const text = chunk.toString("utf8").trim()
      if (text) console.error(`[pi:${this.name}] ${text.slice(0, 1000)}`)
    })

    child.on("error", (err) => {
      console.error(`[pi:${this.name}] process error: ${err.message}`)
      this.rejectPending(err)
      this.emit({ type: "process_exit", error: err.message })
    })

    child.on("exit", (code, signal) => {
      const wasCurrent = this.child === child
      if (wasCurrent) {
        this.child = null
        this.started = false
      }
      const err = new Error(`Pi process exited (code=${code}, signal=${signal})`)
      this.rejectPending(err)
      this.emit({ type: "process_exit", code, signal })
      if (!this.stopping && !this.suppressRestart && wasCurrent) {
        console.error(`[pi:${this.name}] exited unexpectedly; restarting in 3s`)
        this.scheduleRestart()
      }
    })
  }

  scheduleRestart() {
    if (this.restartTimer || this.stopping) return
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null
      if (this.stopping) return
      this.ensureRunning().catch((err) => {
        console.error(`[pi:${this.name}] restart failed: ${err.message}`)
      })
    }, 3000)
  }

  write(obj) {
    if (!this.child || !this.child.stdin || this.child.stdin.destroyed) {
      throw new Error("Pi process is not running")
    }
    this.child.stdin.write(JSON.stringify(obj) + "\n")
  }

  command(type, extra = {}, timeoutMs = 15000) {
    if (!this.alive()) return Promise.reject(new Error("Pi process is not running"))
    const id = `c${++this.idc}`
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`Pi RPC ${type} timed out`))
      }, timeoutMs)
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer)
          resolve(v)
        },
        reject: (err) => {
          clearTimeout(timer)
          reject(err)
        },
      })
      try {
        this.child.stdin.write(JSON.stringify({ id, type, ...extra }) + "\n", (err) => {
          if (err) {
            clearTimeout(timer)
            this.pending.delete(id)
            reject(err)
          }
        })
      } catch (err) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(err)
      }
    })
  }

  async ensureRunning() {
    if (this.alive() && this.started) return
    if (this.starting) return this.starting
    if (this.restartTimer) {
      clearTimeout(this.restartTimer)
      this.restartTimer = null
    }
    this.starting = this._start().finally(() => {
      this.starting = null
    })
    return this.starting
  }

  async _start() {
    const st = this.state
    this.suppressRestart = false
    mkdirSync(st.cwd, { recursive: true, mode: 0o700 })
    const args = ["--mode", "rpc", "--name", st.sessionName || st.name, "--model", st.model]
    if (st.sessionFile && existsSync(st.sessionFile)) {
      args.push("--session", st.sessionFile)
    } else if (st.sessionId) {
      args.push("--session-id", st.sessionId)
    }
    const child = spawn(PI_BIN, args, {
      cwd: st.cwd,
      env: process.env,
      stdio: ["pipe", "pipe", "pipe"],
    })
    this.attach(child)
    try {
      const res = await this.command("get_state", {}, 30000)
      if (!res.success) throw new Error(res.error || "get_state failed")
      const data = res.data || {}
      if (!data.sessionId) throw new Error("Pi did not report a session id")
      st.sessionId = data.sessionId
      st.sessionFile = data.sessionFile
      if (data.sessionName) st.sessionName = data.sessionName
      st.updatedAt = now()
      saveState()
      this.started = true
    } catch (err) {
      this.suppressRestart = true
      try {
        child.stdin.end()
        child.kill("SIGTERM")
      } catch {}
      throw err
    }
  }

  makeWaiter(timeoutMs) {
    const texts = []
    let unsub = () => {}
    let timer = null
    let resolveRun
    let rejectRun
    const promise = new Promise((resolve, reject) => {
      resolveRun = resolve
      rejectRun = reject
    })
    const cleanup = () => {
      unsub()
      if (timer) clearTimeout(timer)
      timer = null
    }
    const done = (value) => {
      cleanup()
      resolveRun(value)
    }
    const fail = (err) => {
      cleanup()
      rejectRun(err)
    }
    timer = setTimeout(() => fail(new Error(`Timed out waiting for Pi reply after ${timeoutMs}ms`)), timeoutMs)
    unsub = this.onEvent((ev) => {
      if (ev.type === "message_end" && ev.message?.role === "assistant") {
        const text = extractText(ev.message)
        if (text) texts.push(text)
      } else if (ev.type === "agent_settled") {
        done({ text: texts.filter(Boolean).at(-1) || "", aborted: Boolean(ev.aborted) })
      } else if (ev.type === "process_exit") {
        fail(new Error(`Pi process exited while waiting for reply (code=${ev.code}, signal=${ev.signal})`))
      }
    })
    return {
      promise,
      cancel: cleanup,
    }
  }

  send(message, { waitReply = false, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
    let resolveAccepted
    let rejectAccepted
    const accepted = new Promise((resolve, reject) => {
      resolveAccepted = resolve
      rejectAccepted = reject
    })

    const task = this.queue.then(async () => {
      let acceptedResolved = false
      try {
        await this.ensureRunning()
        const waiter = this.makeWaiter(timeoutMs)
        let resp
        try {
          resp = await this.command("prompt", { message }, 15000)
        } catch (err) {
          waiter.cancel()
          throw err
        }
        if (!resp.success) {
          waiter.cancel()
          throw new Error(resp.error || "prompt rejected")
        }
        const disposition = resp.data?.disposition
        if (disposition === "handled") {
          waiter.cancel()
          const result = { accepted: true, disposition, sessionId: this.state.sessionId, reply: "" }
          acceptedResolved = true
          resolveAccepted(result)
          return result
        }
        const acceptedResult = { accepted: true, disposition, sessionId: this.state.sessionId }
        acceptedResolved = true
        resolveAccepted(acceptedResult)
        let settled
        try {
          settled = await waiter.promise
        } catch (err) {
          if (waitReply) {
            try {
              await this.command("abort", {}, 10000)
            } catch {}
            throw err
          }
          console.error(`[pi:${this.name}] run error after prompt accepted: ${err.message}`)
          return acceptedResult
        }
        return {
          ...acceptedResult,
          reply: settled.text || "",
          aborted: settled.aborted,
        }
      } catch (err) {
        if (!acceptedResolved) rejectAccepted(err)
        throw err
      }
    })
    this.queue = task.catch(() => {})
    if (waitReply) return task
    task.catch(() => {})
    return accepted
  }

  stop() {
    this.stopping = true
    if (this.restartTimer) {
      clearTimeout(this.restartTimer)
      this.restartTimer = null
    }
    if (!this.child) return Promise.resolve()
    const child = this.child
    return new Promise((resolve) => {
      let finished = false
      const done = () => {
        if (finished) return
        finished = true
        resolve()
      }
      child.once("exit", done)
      try {
        child.stdin.end()
      } catch {}
      setTimeout(() => {
        if (!finished) {
          try {
            child.kill("SIGTERM")
          } catch {}
        }
      }, 4000)
      setTimeout(() => {
        if (!finished) {
          try {
            child.kill("SIGKILL")
          } catch {}
          done()
        }
      }, 6000)
    })
  }
}

function publicAgent(name) {
  const st = state[name]
  if (!st) return null
  const ag = agents.get(name)
  return {
    name,
    model: st.model,
    cwd: st.cwd,
    sessionId: st.sessionId,
    sessionFile: st.sessionFile,
    sessionName: st.sessionName,
    running: Boolean(ag && ag.alive()),
    createdAt: st.createdAt,
    updatedAt: st.updatedAt,
  }
}

function authorized(req) {
  const header = req.headers.authorization || ""
  if (!header.startsWith("Bearer ")) return false
  const supplied = Buffer.from(header.slice(7).trim())
  const expected = Buffer.from(TOKEN)
  if (supplied.length !== expected.length) return false
  return timingSafeEqual(supplied, expected)
}

function sendJson(res, status, body) {
  const text = JSON.stringify(body)
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(text),
  })
  res.end(text)
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on("data", (chunk) => {
      size += chunk.length
      if (size > 2 * 1024 * 1024) {
        reject(new Error("Request body too large"))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on("end", () => {
      try {
        const text = Buffer.concat(chunks).toString("utf8")
        resolve(text ? JSON.parse(text) : {})
      } catch {
        reject(new Error("Invalid JSON body"))
      }
    })
    req.on("error", reject)
  })
}

function validateName(name) {
  if (!NAME_RE.test(name || "")) {
    throw new Error("Agent name must match [A-Za-z0-9][A-Za-z0-9._-]{0,63}")
  }
}

async function createAgent(body) {
  const name = String(body.name || "").trim()
  validateName(name)
  const model = String(body.model || "").trim()
  if (!model || !model.includes("/")) {
    throw new Error("Model must be provider/model, e.g. agenta/hello-world")
  }
  if (state[name]) {
    const err = new Error(`Agent "${name}" already exists`)
    err.status = 409
    throw err
  }
  const st = {
    name,
    model,
    cwd: body.cwd ? String(body.cwd) : defaultCwd(name),
    sessionName: String(body.title || name),
    createdAt: now(),
    updatedAt: now(),
  }
  state[name] = st
  saveState()
  const agent = new PiAgent(name, st)
  agents.set(name, agent)
  try {
    await agent.ensureRunning()
  } catch (err) {
    agents.delete(name)
    delete state[name]
    saveState()
    throw err
  }
  let promptResult = null
  if (typeof body.prompt === "string" && body.prompt.trim()) {
    try {
      const r = await agent.send(body.prompt, { waitReply: false })
      promptResult = { accepted: true, disposition: r.disposition }
    } catch (err) {
      promptResult = { accepted: false, error: err.message }
    }
  }
  return { agent: publicAgent(name), prompt: promptResult }
}

async function handleMessage(name, body) {
  validateName(name)
  const st = state[name]
  if (!st) {
    const err = new Error(`Unknown agent "${name}". Known agents: ${Object.keys(state).join(", ") || "(none)"}`)
    err.status = 404
    throw err
  }
  const message = typeof body.message === "string" ? body.message : ""
  if (!message.trim()) throw new Error("message must be a non-empty string")
  let agent = agents.get(name)
  if (!agent) {
    agent = new PiAgent(name, st)
    agents.set(name, agent)
  }
  const waitReply = Boolean(body.wait_reply ?? body.waitReply ?? false)
  const timeoutMs = Number(body.timeoutMs ?? body.timeout_ms ?? DEFAULT_TIMEOUT_MS)
  if (waitReply) {
    const r = await agent.send(message, { waitReply: true, timeoutMs })
    return {
      ok: true,
      reply: r.reply || "",
      aborted: Boolean(r.aborted),
      sessionId: r.sessionId || st.sessionId,
    }
  }
  const r = await agent.send(message, { waitReply: false, timeoutMs })
  return {
    ok: true,
    accepted: true,
    disposition: r.disposition,
    sessionId: r.sessionId || st.sessionId,
  }
}

const server = http.createServer(async (req, res) => {
  try {
    if (!authorized(req)) {
      return sendJson(res, 401, { error: "Unauthorized" })
    }
    const url = new URL(req.url || "/", "http://localhost")
    const parts = url.pathname.split("/").filter(Boolean).map((p) => decodeURIComponent(p))

    if (req.method === "GET" && parts.length === 1 && parts[0] === "health") {
      return sendJson(res, 200, {
        ok: true,
        service: "pi-bridge",
        agents: Object.keys(state).length,
      })
    }
    if (req.method === "GET" && parts.length === 1 && parts[0] === "agents") {
      const list = {}
      for (const name of Object.keys(state)) list[name] = publicAgent(name)
      return sendJson(res, 200, { agents: list })
    }
    if (req.method === "POST" && parts.length === 1 && parts[0] === "agents") {
      const body = await readJson(req)
      const created = await createAgent(body)
      return sendJson(res, 201, created)
    }
    if (req.method === "GET" && parts.length === 2 && parts[0] === "agents") {
      const agent = publicAgent(parts[1])
      if (!agent) return sendJson(res, 404, { error: `Unknown agent "${parts[1]}"` })
      return sendJson(res, 200, { agent })
    }
    if (req.method === "POST" && parts.length === 3 && parts[0] === "agents" && parts[2] === "message") {
      const body = await readJson(req)
      const result = await handleMessage(parts[1], body)
      return sendJson(res, 200, result)
    }
    return sendJson(res, 404, { error: "Not found" })
  } catch (err) {
    const status = Number(err.status) || ((err.message || "").includes("Invalid JSON") ? 400 : 500)
    if (status >= 500) console.error(`pi-bridge: ${err.stack || err.message}`)
    return sendJson(res, status, { error: err.message || String(err) })
  }
})

async function startStoredAgents() {
  const starts = []
  for (const [name, st] of Object.entries(state)) {
    if (!st || typeof st !== "object") continue
    if (!st.cwd) st.cwd = defaultCwd(name)
    if (!st.sessionName) st.sessionName = name
    if (!st.createdAt) st.createdAt = now()
    if (!st.model) continue
    const agent = new PiAgent(name, st)
    agents.set(name, agent)
    starts.push(
      agent.ensureRunning().catch((err) => {
        console.error(`[pi:${name}] startup failed: ${err.message}`)
      })
    )
  }
  if (starts.length) await Promise.allSettled(starts)
}

let shuttingDown = false
async function shutdown(signal) {
  if (shuttingDown) return
  shuttingDown = true
  console.log(`pi-bridge: shutting down (${signal})`)
  server.close()
  await Promise.allSettled([...agents.values()].map((a) => a.stop()))
  process.exit(0)
}

process.on("SIGTERM", () => shutdown("SIGTERM"))
process.on("SIGINT", () => shutdown("SIGINT"))

try {
  mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 })
} catch {}
await startStoredAgents()
server.listen(PORT, HOST, () => {
  console.log(`pi-bridge listening on http://${HOST}:${PORT} (${Object.keys(state).length} agent(s))`)
})
