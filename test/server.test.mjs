import "./offline.mjs"
import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"
import { request } from "node:http"
import { test } from "node:test"
import { credentials, mock } from "./fixtures.mjs"
import { example, headers, launch, session, temporary } from "./session.mjs"

const annotations = {
  list_venues: [true, false, true, false],
  get_dca_bands: [true, false, true, true],
  plan_dca_schedule: [false, false, true, false],
  get_dca_status: [true, false, true, false],
  execute_due_tranche: [false, true, true, true],
  cancel_owned_order: [false, true, true, true],
}
for (const http of [false, true])
  test(http ? "Streamable HTTP" : "stdio", async (t) => {
    const { calls } = await mock(t)
    const env = credentials("kraken")
    const wire = await session(http, { args: ["--live"], env })
    t.after(() => wire.child.kill())
    await wire.initialize()
    const {
      result: { tools },
    } = await wire.rpc("tools/list", {})
    assert.equal(tools.length, 6)
    for (const tool of tools) {
      assert.equal(tool.inputSchema.additionalProperties, false, tool.name)
      const a = tool.annotations
      assert.deepEqual(
        [a.readOnlyHint, a.destructiveHint, a.idempotentHint, a.openWorldHint],
        annotations[tool.name],
      )
    }
    const { call } = wire
    assert.equal((await call("list_venues")).length, 10)
    const rows = await call("get_dca_bands")
    assert.equal(rows.length, 10)
    assert.ok(rows.every((v) => v.price === 100))
    const { id } = example
    assert.equal((await call("plan_dca_schedule", example)).due[0], 0)
    assert.equal((await call("execute_due_tranche", { id })).state, "dryRun")
    async function invalid(name, args) {
      const r = await wire.rpc("tools/call", { name, arguments: args })
      assert.ok(r.error || r.result.isError, name)
    }
    await invalid("list_venues", { apiKey: "invalid" })
    await invalid("get_dca_bands", { period: 1 })
    await invalid("get_dca_status", { id: "missing" })
    await invalid("execute_due_tranche", { id, live: true, checkpoint: 0 })
    await invalid("execute_due_tranche", {
      id,
      live: true,
      checkpoint: 0,
      confirm: "BUY",
      apiKey: "invalid",
    })
    await invalid("cancel_owned_order", { id, checkpoint: 0 })
    assert.ok(!calls.some((c) => c.path.includes("private")))
    const live = { id, checkpoint: 0, live: true }
    assert.equal((await call("execute_due_tranche", { ...live, confirm: "BUY" })).state, "open")
    await invalid("execute_due_tranche", { ...live, confirm: "BUY" })
    assert.equal((await call("get_dca_status", { id })).entries.length, 1)
    assert.equal((await call("cancel_owned_order", { id, checkpoint: 0 })).state, "dryRun")
    assert.equal(
      (await call("cancel_owned_order", { ...live, confirm: "CANCEL" })).state,
      "cancelRequested",
    )
    assert.deepEqual(
      calls.filter((c) => c.path.includes("private")).map((c) => c.path),
      ["/0/private/AddOrder", "/0/private/CancelOrder"],
    )
    assert.match(wire.stderr(), /0.1%/)
    assert.ok(!JSON.stringify(wire.trace).includes(env.KRAKEN_API_KEY))
    await wire.stop(http ? "SIGTERM" : undefined)
  })
test("HTTP token, Host, Origin, malformed and oversized requests, SIGINT", async (t) => {
  const token = randomBytes(16).toString("hex")
  const w = await session(true, { env: { DCA_HTTP_TOKEN: token } })
  t.after(() => w.child.kill())
  await w.initialize()
  const send = (extra, body = "{}") =>
    new Promise((resolve, reject) => {
      const req = request(
        w.url,
        { method: "POST", headers: { ...headers, authorization: `Bearer ${token}`, ...extra } },
        (r) => {
          r.resume()
          resolve(r.statusCode)
        },
      )
      req.on("error", reject)
      req.end(body)
    })
  assert.equal(await send({ authorization: "invalid" }), 401)
  assert.equal(await send({ host: "example.org" }), 403)
  assert.equal(await send({ origin: "https://example.org" }), 403)
  assert.equal(await send({}, "bad"), 400)
  assert.equal(await send({}, "x".repeat(65537)), 413)
  assert.equal(await send({ "transfer-encoding": "chunked" }, "x".repeat(65537)), 413)
  await w.stop("SIGINT")
})
test("CLI output, safe defaults, journal reuse, invalid flags and non-loopback guard", async (t) => {
  await mock(t)
  const { journal, cleanup } = temporary()
  t.after(cleanup)
  async function cli(args, code = 0) {
    const { child, exit, stderr } = launch(args, journal)
    let out = ""
    for await (const data of child.stdout) out += data
    assert.equal((await exit)[0], code, stderr())
    return out
  }
  await cli(["serve", "--http", "--host", "0.0.0.0"], 1)
  await cli(["bands", "--api-key", "rejected"], 1)
  assert.match(await cli(["bands", "--venue", "kraken"]), /anchor/)
  const flags = Object.entries(example).flatMap(([k, v]) => [`--${k}`, String(v)])
  await cli(["schedule", ...flags, "--json"])
  assert.equal(JSON.parse(await cli(["status", "--id", example.id, "--json"])).remaining, "80")
  assert.equal(JSON.parse(await cli(["run-due", "--id", example.id, "--json"])).state, "dryRun")
  await cli(["run-due", "--id", example.id, "--live"], 1)
})
