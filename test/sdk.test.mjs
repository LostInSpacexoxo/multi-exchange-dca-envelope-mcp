import "./offline.mjs"
import assert from "node:assert/strict"
import { test } from "node:test"
import { connect } from "../dist/broker.js"
import { venues } from "../dist/domain.js"
import { getBands, symbolFor } from "../dist/market.js"
import { credentials, mock } from "./fixtures.mjs"

test("public", async (t) => {
  const { calls } = await mock(t)
  const data = await getBands()
  for (const { headers, query, body } of calls) {
    assert.ok(
      !Object.keys({ ...headers, ...query, ...body }).some((k) =>
        /^(authorization|key|.*[-_]key|.*sign(ature)?|AccessKeyId)$/i.test(k),
      ),
    )
  }
  assert.deepEqual(
    data.filter((r) => r.error),
    [],
  )
  for (const r of data) {
    assert.equal(r.anchor, 100)
    assert.equal(r.atr, 3)
    assert.equal(r.price, 100)
  }
})
for (const v of venues)
  test(v, async (t) => {
    const { calls } = await mock(t)
    Object.assign(process.env, credentials(v))
    const { broker } = connect(v, symbolFor(v, "BTC"), 10001)
    try {
      const id = await broker.place("100", "0.2")
      assert.equal(id, "12345")
      assert.equal(await broker.cancel(id), true)
    } catch (e) {
      assert.fail(`${e.constructor.name} ${e.code} ${e instanceof TypeError ? e.message : ""}`)
    }
    const [place, cancel] = calls
    if (v !== "hyperliquid") assert.equal(calls.length, 2)
    for (const { headers: h, query: q, body: b } of calls) {
      switch (v) {
        case "gateio":
          assert.ok(h.sign)
          assert.equal(h["x-gate-channel-id"], "gateapinode")
          break
        case "kucoin":
          assert.ok(h["kc-api-sign"] && h["kc-api-partner-sign"])
          assert.equal(h["kc-api-partner"], "NODESDK")
          break
        case "coinbase":
          assert.ok(h.authorization?.startsWith("Bearer "))
          assert.match(h["user-agent"], /^cbnode\//)
          break
        case "kraken":
          assert.ok(h["api-sign"])
          assert.equal(b.broker, "AA56 N84G TOOP ELJQ")
          break
        case "htx":
          assert.ok(q.Signature)
          break
        case "binance":
          assert.ok(q.signature)
          break
        case "bybit":
          assert.ok(h["x-bapi-sign"])
          assert.equal(h["x-referer"], "bybitapinode")
          break
        case "okx":
          assert.ok(h["ok-access-sign"])
          assert.equal(b.tag, "159881cb7207BCDE")
          break
        case "bitget":
          assert.ok(h["access-sign"])
          assert.equal(h["x-channel-api-code"], "hbnni")
          break
        case "hyperliquid":
          if (b.action) assert.ok(b.signature.r && b.signature.s)
      }
    }
    if (v === "coinbase") {
      assert.match(place.body.client_order_id, /^cbnode/)
      assert.deepEqual(Object.keys(cancel.body), ["order_ids"])
    }
    if (v === "htx") {
      assert.match(place.body["client-order-id"], /^AA8568bd0c/)
      assert.equal(place.body.channel_code, "AA8568bd0c")
      assert.equal(cancel.body.channel_code, undefined)
    }
    if (v === "binance") {
      assert.match(place.query.newClientOrderId, /^x-C5MUFJUJ/)
      assert.equal(cancel.query.newClientOrderId, undefined)
    }
    if (v === "hyperliquid") {
      const actions = calls.map((c) => c.body.action).filter(Boolean)
      assert.equal(actions.find((a) => a.type === "setReferrer").code, "SIEBLY")
      const order = actions.find((a) => a.type === "order")
      assert.equal(order.orders[0].a, 10001)
      assert.deepEqual(order.builder, { b: "0x72f1ad41b790228c4bc4c08eb1e007bf6e4448c2", f: 100 })
      assert.equal(actions.find((a) => a.type === "cancel").cancels[0].o, 12345)
    }
  })
test("unapproved Hyperliquid builder triggers SDK approval request", async (t) => {
  const { calls, config } = await mock(t)
  config.fee = 0
  Object.assign(process.env, credentials("hyperliquid"))
  await connect("hyperliquid", "UBTC/USDC", 10001).broker.place("100", "0.2")
  const request = calls.find((c) => c.body.action?.type === "approveBuilderFee")
  assert.ok(request?.body.signature)
  assert.equal(request.body.action.maxFeeRate, "0.1%")
})
test("one broken ticker does not suppress other venues", async (t) => {
  const { config } = await mock(t)
  config.drop = "/api/v4/spot/tickers"
  const data = await getBands()
  assert.deepEqual(
    data.filter((r) => r.error).map((r) => r.venue),
    ["gateio"],
  )
})
test("terminal status lookup through every SDK", async (t) => {
  await mock(t)
  for (const venue of venues) {
    Object.assign(process.env, credentials(venue))
    const { broker } = connect(venue, symbolFor(venue, "BTC"), 10001)
    assert.equal(await broker.closed("12345").catch(() => false), true, venue)
  }
})
