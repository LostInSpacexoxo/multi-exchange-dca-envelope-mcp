import { timingSafeEqual } from "node:crypto"
import { once } from "node:events"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import { isIP } from "node:net"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js"
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js"
import { z } from "zod"
import { disclosure } from "./broker.js"
import { bandsSchema, planSchema, venues } from "./domain.js"
import { getBands, symbolFor } from "./market.js"
import { cancelSchema, runSchema, type Scheduler, statusSchema } from "./scheduler.js"

const maxBytes = 65536
function hints(
  readOnlyHint: boolean,
  destructiveHint: boolean,
  idempotentHint: boolean,
  openWorldHint: boolean,
) {
  return { readOnlyHint, destructiveHint, idempotentHint, openWorldHint }
}
const read = hints(true, false, true, false)
const write = hints(false, true, true, true)
function makeServer(s: Scheduler, pending: Set<Promise<unknown>>) {
  const server = new McpServer({ name: "multi-exchange-dca-envelope-mcp", version: "0.1.0" })
  async function result(fn: () => unknown) {
    const task = Promise.resolve().then(fn)
    pending.add(task)
    try {
      const value = await task
      return {
        content: [{ type: "text" as const, text: JSON.stringify(value) }],
        structuredContent: { result: value },
      }
    } catch (e) {
      return { isError: true, content: [{ type: "text" as const, text: safeError(e) }] }
    } finally {
      pending.delete(task)
    }
  }
  server.registerTool(
    "list_venues",
    {
      description: "List supported spot venues and BTC and ETH symbols.",
      inputSchema: z.strictObject({}),
      annotations: read,
    },
    () =>
      result(() =>
        venues.map((venue) => ({ venue, BTC: symbolFor(venue, "BTC"), ETH: symbolFor(venue, "ETH") })),
      ),
  )
  server.registerTool(
    "get_dca_bands",
    {
      description:
        "Read public daily candles and current prices. Widths are fractions. Omit venue for all.",
      inputSchema: bandsSchema,
      annotations: hints(true, false, true, true),
    },
    (args) => result(() => getBands(args)),
  )
  server.registerTool(
    "plan_dca_schedule",
    {
      description:
        "Persist an immutable spot schedule. Use an ISO start with timezone, quote budget and fractional maxWeight.",
      inputSchema: planSchema,
      annotations: hints(false, false, true, false),
    },
    (args) => result(() => s.schedule(args)),
  )
  server.registerTool(
    "get_dca_status",
    {
      description: "Show local checkpoints, committed exposure and oldest due indexes.",
      inputSchema: statusSchema,
      annotations: read,
    },
    (args) => result(() => s.status(args.id)),
  )
  server.registerTool(
    "execute_due_tranche",
    {
      description: `Preview oldest due buy. Live requires --live startup, live=true, checkpoint and confirm=BUY. ${disclosure}`,
      inputSchema: runSchema,
      annotations: write,
    },
    (args) => result(() => s.runDue(args)),
  )
  server.registerTool(
    "cancel_owned_order",
    {
      description: `Preview a journaled cancellation. Live requires --live startup, live=true and confirm=CANCEL. ${disclosure}`,
      inputSchema: cancelSchema,
      annotations: write,
    },
    (args) => result(() => s.cancelOwned(args)),
  )
  return server
}
export function safeError(e: unknown) {
  if (e instanceof z.ZodError) return "Invalid input"
  return e instanceof Error && e.constructor === Error && !("code" in e) ? e.message : "Operation failed"
}
function authorized(header: string | undefined, token: string) {
  const supplied = Buffer.from(header ?? ""),
    expected = Buffer.from(`Bearer ${token}`)
  return supplied.length === expected.length && timingSafeEqual(supplied, expected)
}
function reject(res: ServerResponse, status: number) {
  res.writeHead(status, { connection: "close" }).end()
}
async function request(
  req: IncomingMessage,
  res: ServerResponse,
  s: Scheduler,
  host: string,
  pending: Set<Promise<unknown>>,
  token?: string,
) {
  const port = req.socket.localPort
  const authority = `${isIP(host) === 6 ? `[${host}]` : host}:${port}`
  const allowed = new Set([authority])
  if (host === "127.0.0.1" || host === "::1") allowed.add(`localhost:${port}`)
  if (host === "0.0.0.0" || host === "::")
    allowed.add(
      `${req.socket.localFamily === "IPv6" ? `[${req.socket.localAddress}]` : req.socket.localAddress}:${port}`,
    )
  if (!req.headers.host || !allowed.has(req.headers.host)) return reject(res, 403)
  if (req.headers.origin !== undefined && req.headers.origin !== `http://${req.headers.host}`)
    return reject(res, 403)
  if (token && !authorized(req.headers.authorization, token)) return reject(res, 401)
  if (req.url !== "/mcp") return reject(res, 404)
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST")
    return reject(res, 405)
  }
  if (!/^application\/json(?:\s*;|$)/i.test(req.headers["content-type"] ?? "")) return reject(res, 415)
  if (Number(req.headers["content-length"]) > maxBytes) return reject(res, 413)
  let length = 0
  const chunks: Buffer[] = []
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    length += chunk.length
    if (length > maxBytes) return reject(res, 413)
    chunks.push(chunk)
  }
  let body: unknown
  try {
    body = JSON.parse(Buffer.concat(chunks).toString())
  } catch {
    res
      .writeHead(400, { "content-type": "application/json" })
      .end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }))
    return
  }
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  })
  const server = makeServer(s, pending)
  res.once("close", () => void server.close())
  await server.connect(transport)
  await transport.handleRequest(req, res, body)
}
export async function serve(
  s: Scheduler,
  {
    http = false,
    host = "127.0.0.1",
    port = 8787,
  }: { http?: boolean; host?: string; port?: number } = {},
) {
  const pending = new Set<Promise<unknown>>()
  let stop: () => Promise<void>
  if (http) {
    const token = process.env.DCA_HTTP_TOKEN?.trim()
    if (!isIP(host)) throw Error("Bind using an IP address")
    if (!token && host !== "127.0.0.1" && host !== "::1")
      throw Error("DCA_HTTP_TOKEN required for remote HTTP")
    const listener = createServer({ requestTimeout: 15000, headersTimeout: 10000 }, (req, res) => {
      request(req, res, s, host, pending, token).catch(() => {
        if (!res.headersSent) reject(res, 500)
        else res.end()
      })
    })
    listener.listen(port, host)
    await once(listener, "listening")
    const address = listener.address()
    if (address && typeof address !== "string") console.error(`MCP listening on port ${address.port}`)
    stop = async () => {
      listener.close()
      const timer = setTimeout(() => listener.closeAllConnections(), 5000).unref()
      await once(listener, "close")
      clearTimeout(timer)
    }
  } else {
    const server = makeServer(s, pending)
    await server.connect(
      new StdioServerTransport(process.stdin, process.stdout, { maxBufferSize: maxBytes }),
    )
    stop = () => server.close()
  }
  await new Promise<void>((resolve) => {
    const finish = () => resolve()
    process.once("SIGINT", finish)
    process.once("SIGTERM", finish)
    process.stdin.once("end", finish)
    if (http && !process.stdin.isTTY) process.stdin.resume()
  })
  process.stdin.pause()
  await stop()
  // Allow signed operations already in flight to persist their outcomes before closing SQLite.
  await Promise.allSettled(pending)
}
