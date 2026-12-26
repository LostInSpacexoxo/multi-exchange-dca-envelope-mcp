import "./offline.mjs"
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { Scheduler } from "../dist/index.js"
import { credentials, mock } from "./fixtures.mjs"

const plan = { venue: "binance", id: "a", start: "2025-01-01T00:00:00Z", budget: 1000, count: 8 }
const buy = (checkpoint, id = "a") => ({ id, checkpoint, live: true, confirm: "BUY" })
const cancel = { id: "a", checkpoint: 0, live: true, confirm: "CANCEL" }
async function setup(t, overrides = {}) {
  const dir = mkdtempSync(join(tmpdir(), "dca-"))
  t.after(() => rmSync(dir, { recursive: true }))
  const journal = join(dir, "test.sqlite")
  const open = (live = true) => {
    const s = new Scheduler({ live, journal })
    t.after(() => s.close())
    return s
  }
  const s = open()
  s.schedule({ ...plan, ...overrides })
  const env = credentials("binance")
  Object.assign(process.env, env)
  return { ...(await mock(t)), open, s, journal, env }
}
test("dry preview is unsigned. Explicit opt-in, credentials and immutable schedule required", async (t) => {
  const { s, open, calls } = await setup(t)
  assert.deepEqual(s.schedule(plan), s.status("a"))
  assert.throws(() => s.schedule({ ...plan, budget: 1 }))
  await assert.rejects(open(false).runDue(buy(0)))
  await assert.rejects(s.runDue({ id: "a", live: true }))
  await assert.rejects(s.runDue({ ...buy(0), apiKey: "invalid" }))
  delete process.env.BINANCE_API_KEY
  await assert.rejects(s.runDue(buy(0)), /Missing/)
  const preview = await s.runDue({ id: "a" })
  assert.equal(preview.order.notional, "100")
  assert.equal(preview.state, "dryRun")
  assert.equal(s.status("a").entries.length, 0)
  assert.ok(calls.every((c) => c.method === "GET" && !c.query.signature))
})
test("concurrent journal connections, replay, owner check, cancel once and retain budget", async (t) => {
  const { s, open, calls, env, journal, config } = await setup(t)
  const previous = s.status("a")
  assert.equal(previous.due[0], 0)
  const second = open()
  config.status = "NEW"
  const results = await Promise.allSettled([s.runDue(buy(0)), second.runDue(buy(0))])
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1)
  assert.equal(calls.filter((c) => c.method === "POST").length, 1)
  const restarted = open()
  await assert.rejects(restarted.runDue(buy(0)))
  await assert.rejects(s.cancelOwned({ ...cancel, checkpoint: 1 }))
  assert.equal((await s.cancelOwned({ id: "a", checkpoint: 0 })).state, "dryRun")
  Object.assign(process.env, credentials("binance"))
  await assert.rejects(s.cancelOwned(cancel), /mismatch/)
  Object.assign(process.env, env)
  config.status = "CANCELED"
  assert.equal((await restarted.cancelOwned(cancel)).state, "cancelRequested")
  await assert.rejects(s.cancelOwned(cancel))
  assert.equal(calls.filter((c) => c.method === "DELETE").length, 1)
  assert.equal(s.status("a").remaining, "900")
  assert.ok(!readFileSync(journal).includes(env.BINANCE_API_SECRET))
})
test("ambiguous disconnect stays reserved across restart", async (t) => {
  const { s, config, open, calls } = await setup(t)
  config.drop = "/api/v3/order"
  assert.equal((await s.runDue(buy(0))).state, "unknown")
  assert.equal(open().status("a").remaining, "900")
  await assert.rejects(open().runDue(buy(0)))
  assert.equal(calls.filter((c) => c.method === "POST").length, 1)
})
test("rolling and UTC caps across schedules, even after terminal fills", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-03-01T01:00Z") })
  const { s, config } = await setup(t)
  config.status = "FILLED"
  s.schedule({ ...plan, id: "b" })
  for (let i = 0; i < 5; i++) {
    if (i === 2 || i === 4) {
      const blocked = await s.runDue(buy(0, "b"))
      assert.equal(blocked.checks.hour, false)
      assert.equal(blocked.state, "blocked")
      t.mock.timers.tick(3600001)
    }
    assert.equal((await s.runDue(buy(i))).state, "open")
  }
  assert.equal((await s.runDue(buy(0, "b"))).checks.daily, false)
  t.mock.timers.tick(86400000)
  assert.equal((await s.runDue(buy(0, "b"))).state, "open")
})
test("partially filled orders occupy slots until proven closed", async (t) => {
  const { s, config } = await setup(t, { budget: 80, count: 4 })
  config.status = "PARTIALLY_FILLED"
  for (let i = 0; i < 3; i++) assert.equal((await s.runDue(buy(i))).state, "open")
  assert.equal((await s.runDue(buy(3))).checks.open, false)
  config.status = "FILLED"
  assert.equal((await s.runDue(buy(3))).state, "open")
  assert.equal(s.status("a").remaining, "0")
})
test("skip above envelope and below minimum only consumes confirmed checkpoints", async (t) => {
  const { s, config, calls } = await setup(t, { budget: 1 })
  config.price = 110
  assert.equal((await s.runDue({ id: "a" })).checks.band, false)
  assert.equal((await s.runDue(buy(0))).state, "skipped")
  config.price = 100
  assert.equal((await s.runDue(buy(1))).checks.minimum, false)
  assert.equal(s.status("a").remaining, "1")
  assert.ok(calls.every((c) => c.method === "GET"))
})
test("a failed second venue stays reserved without replaying either leg", async (t) => {
  const { s, config, calls, open } = await setup(t)
  Object.assign(process.env, credentials("kraken"))
  s.schedule({ ...plan, venue: "kraken", id: "second" })
  assert.equal((await s.runDue(buy(0))).state, "open")
  config.drop = "/0/private/AddOrder"
  assert.equal((await s.runDue(buy(0, "second"))).state, "unknown")
  const restarted = open()
  for (const id of ["a", "second"]) {
    assert.equal(restarted.status(id).remaining, "900")
    await assert.rejects(restarted.runDue(buy(0, id)))
  }
  assert.equal((await restarted.runDue(buy(1))).checks.hour, false)
  assert.equal(calls.filter((c) => c.method === "POST").length, 2)
})
