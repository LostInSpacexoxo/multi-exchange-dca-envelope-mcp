import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createInterface } from "node:readline"
export const headers = {
  accept: "application/json, text/event-stream",
  "content-type": "application/json",
}
export const example = {
  id: "daily",
  venue: "kraken",
  budget: 80,
  count: 4,
  start: "2026-01-01T00:00:00Z",
}
export function temporary() {
  const dir = mkdtempSync(join(tmpdir(), "dca-wire-"))
  return {
    journal: join(dir, "journal.sqlite"),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  }
}
export function launch(args, journal, env = {}, offline = true) {
  const nodeArgs = offline ? ["--import", "./test/offline.mjs"] : []
  const options = { DCA_JOURNAL: journal }
  for (const key of [
    "PATH",
    "SystemRoot",
    "NODE_EXTRA_CA_CERTS",
    "HTTPS_PROXY",
    "HTTP_PROXY",
    "NO_PROXY",
  ])
    if (process.env[key]) options[key] = process.env[key]
  if (offline) options.MOCK_PORT = process.env.MOCK_PORT
  const child = spawn(process.execPath, [...nodeArgs, "dist/cli.js", ...args], {
    env: { ...options, ...env },
  })
  const exit = once(child, "exit")
  let err = ""
  child.stderr.on("data", (data) => {
    err += data
  })
  return { child, exit, stderr: () => err }
}
export async function session(http, { args = [], env = {}, offline = true } = {}) {
  const { journal, cleanup } = temporary()
  const { child, exit, stderr } = launch(
    ["serve", ...(http ? ["--http", "--port", "0"] : []), ...args],
    journal,
    env,
    offline,
  )
  let url
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  const timeout = setTimeout(() => child.kill("SIGKILL"), 90000).unref()
  child.once("close", () => {
    clearTimeout(timeout)
    cleanup()
  })
  if (http) {
    while (!stderr().includes("listening on port")) {
      await Promise.race([
        once(child.stderr, "data"),
        exit.then(() => {
          throw Error("HTTP startup failed")
        }),
      ])
    }
    url = `http://127.0.0.1:${stderr().match(/port (\d+)/)[1]}/mcp`
  }
  const trace = []
  let serial = 0
  async function rpc(method, params, notify = false) {
    const message = { jsonrpc: "2.0", ...(notify ? {} : { id: ++serial }), method, params }
    const body = JSON.stringify(message)
    let response
    if (http) {
      const token = env.DCA_HTTP_TOKEN
      const r = await fetch(url, {
        method: "POST",
        headers: { ...headers, ...(token ? { authorization: `Bearer ${token}` } : {}) },
        body,
      })
      assert.equal(r.status, notify ? 202 : 200)
      if (!notify) response = await r.json()
    } else {
      child.stdin.write(`${body}\n`)
      if (!notify) response = JSON.parse((await lines.next()).value)
    }
    if (!notify) {
      assert.equal(response.id, message.id)
      assert.equal(response.jsonrpc, "2.0")
    }
    trace.push({ request: message, response })
    return response
  }
  async function initialize() {
    const r = await rpc("initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "envelope-test", version: "1" },
    })
    assert.equal(r.result.serverInfo.version, "0.1.0")
    await rpc("notifications/initialized", {}, true)
  }
  async function call(name, inputs = {}) {
    const r = await rpc("tools/call", { name, arguments: inputs })
    if (r.error || r.result.isError) throw Error(`Tool failed ${name}`)
    const result = JSON.parse(r.result.content[0].text)
    assert.deepEqual(result, r.result.structuredContent.result)
    return result
  }
  async function stop(signal) {
    if (signal) child.kill(signal)
    else child.stdin.end()
    const [code] = await exit
    assert.equal(code, 0)
  }
  return { initialize, rpc, call, trace, stop, url, stderr, child }
}
