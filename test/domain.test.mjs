import assert from "node:assert/strict"
import { test } from "node:test"
import { bands, checkpoints, due, planSchema, tranche } from "../dist/domain.js"

const candles = Array.from({ length: 21 }, (_, time) => ({ time, high: 101, low: 99, close: 100 }))
test("true range, bounds, volatility, peak and skip", () => {
  const b = bands(candles, 110)
  assert.equal(b.atr, 2)
  assert.equal(b.anchor, 100)
  assert.equal(b.volatility, 0)
  assert.equal(b.zone, "above")
  assert.equal(b.drawdown, 0)
  assert.equal(bands(candles, 95).zone, "below")
  const wide = bands([...candles.slice(1), { time: 21, high: 151, low: 145, close: 150 }], 100, {
    maxWidth: 0.04,
  })
  assert.equal(wide.width, 0.04)
  assert.ok(wide.volatility > 0)
  assert.equal(wide.drawdown, 1 - 100 / 151)
  assert.throws(() => bands([], 100))
  assert.throws(() => bands(candles, NaN))
  assert.throws(() => bands(candles, 100, { minWidth: 0.3, maxWidth: 0.1 }))
})
const plan = planSchema.parse({
  id: "s",
  venue: "gateio",
  budget: 200,
  start: "2026-01-01T00:00:00Z",
  count: 10,
})
const limits = { tick: "0.05", lot: "0.003", minQty: "0.001", minCost: "1" }
test("floor to non-power-of-ten increments and respect both caps", () => {
  const size = (dd, left = "200") => tranche(plan, dd, left, 10.049, limits)
  assert.equal(size(0).price, "10")
  assert.equal(size(0).quantity, "1.998")
  assert.ok(+size(0.1).notional > +size(0).notional)
  assert.ok(+size(0.8).notional <= 50)
  assert.ok(+size(0.8, "15.001").notional <= 15.001)
  assert.equal(size(0, "0.5").meetsMinimum, false)
  assert.throws(() => tranche(plan, 0, "10", 1, { ...limits, tick: "0" }))
})
test("UTC day and week boundaries and processed checkpoints", () => {
  const times = checkpoints(plan)
  assert.equal(times.length, 10)
  assert.equal(times[1], "2026-01-02T00:00:00.000Z")
  assert.equal(checkpoints({ ...plan, cadence: "weekly" })[1], "2026-01-08T00:00:00.000Z")
  assert.deepEqual(due(plan, [0], Date.parse(times[1])), [1])
  assert.deepEqual(due(plan, [], 0), [])
})
