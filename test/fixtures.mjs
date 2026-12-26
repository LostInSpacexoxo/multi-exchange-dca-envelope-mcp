import { generateKeyPairSync, randomBytes } from "node:crypto"
import { once } from "node:events"
import http from "node:http"
export function credentials(venue) {
  const prefix = `${venue.toUpperCase()}_`
  const values = {
    API_KEY: randomBytes(12).toString("hex"),
    API_SECRET: randomBytes(32).toString("base64"),
    API_PASSPHRASE: randomBytes(10).toString("hex"),
    ACCOUNT_ID: "123",
    PRIVATE_KEY: `0x${randomBytes(32).toString("hex")}`,
  }
  if (venue === "coinbase")
    values.API_SECRET = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({
      format: "pem",
      type: "sec1",
    })
  return Object.fromEntries(Object.entries(values).map(([k, v]) => [prefix + k, v]))
}
const day = 86400000
function response({ path, body, method }, config) {
  const price = String(config.price ?? 100)
  const rows = Array.from({ length: 64 }, (_, i) => [
    Math.floor(Date.now() / day) * day - i * day,
    "99",
    "101",
    "98",
    "100",
    "5",
  ])
  const seconds = rows.map(([t, ...rest]) => [t / 1000, ...rest])
  const list = rows.reverse()
  const bybit = (v) => ({ retCode: 0, retMsg: "OK", result: { list: v } })
  const okx = (data) => ({ code: "0", msg: "", data })
  const bitget = (data) => ({ code: "00000", msg: "success", data })
  const kraken = (result) => ({ error: [], result })
  const kucoin = (data) => ({ code: "200000", data })
  const htx = (data) => ({ status: "ok", data })
  const id = "12345"
  switch (path) {
    case "/api/v4/spot/candlesticks":
      return seconds.map(([t, , h, l, p]) => [String(t), "5", p, h, l, "99", "2", true])
    case "/api/v4/spot/tickers":
      return [{ last: price }]
    case "/api/v4/spot/currency_pairs/BTC_USDT":
      return { precision: 2, amount_precision: 4, min_quote_amount: "1" }
    case "/api/v4/spot/orders":
      return { id, status: "open" }
    case "/api/v4/spot/orders/12345":
      return { id, status: "cancelled" }
    case "/api/v1/market/candles":
      return kucoin(seconds.map(([t, o, h, l, p]) => [String(t), o, p, h, l, "5", "2"]))
    case "/api/v1/market/orderbook/level1":
      return kucoin({ price })
    case "/api/v2/symbols/BTC-USDT":
      return kucoin({
        baseIncrement: "0.0001",
        priceIncrement: "0.01",
        baseMinSize: "0.0001",
        minFunds: "1",
      })
    case "/api/v1/hf/orders":
    case "/api/v1/hf/orders/12345":
      return kucoin(method === "GET" ? { id, active: false } : { orderId: id })
    case "/api/v3/brokerage/market/products/BTC-USD/candles":
      return { candles: seconds.map(([start, , high, low, close]) => ({ start, high, low, close })) }
    case "/api/v3/brokerage/market/products/BTC-USD":
      return {
        price,
        price_increment: "0.01",
        base_increment: "0.0001",
        base_min_size: "0.0001",
        quote_min_size: "1",
      }
    case "/api/v3/brokerage/orders/historical/12345":
      return { order: { order_id: id, status: "FILLED" } }
    case "/api/v3/brokerage/orders":
      return { success: true, success_response: { order_id: id } }
    case "/api/v3/brokerage/orders/batch_cancel":
      return { results: [{ success: true, order_id: id }] }
    case "/info":
      return {
        orderStatus: { status: "order", order: { status: "filled", order: { oid: +id } } },
        userRole: { role: "user" },
        maxBuilderFee: config.fee ?? 100,
        allMids: { "@1": price },
        perpDexs: [null],
        allPerpMetas: [{ universe: [] }],
        spotMeta: {
          tokens: [
            { name: "USDC", index: 0, szDecimals: 6 },
            { name: "UBTC", index: 1, szDecimals: 4 },
          ],
          universe: [{ name: "@1", index: 1, tokens: [1, 0] }],
        },
        candleSnapshot: rows.map(([t, , h, l, c]) => ({ t, h, l, c })),
      }[body.type]
    case "/exchange":
      return {
        status: "ok",
        response: {
          type: body.action.type,
          data: { statuses: [body.action.type === "cancel" ? "success" : { resting: { oid: +id } }] },
        },
      }
    case "/0/public/OHLC":
      return kraken({ XXBTZUSD: seconds, last: 1 })
    case "/0/public/Ticker":
      return kraken({ XXBTZUSD: { c: [price] } })
    case "/0/public/AssetPairs":
      return kraken({
        XXBTZUSD: { tick_size: "0.01", lot_decimals: 4, ordermin: "0.0001", costmin: "1" },
      })
    case "/0/private/QueryOrders":
      return kraken({ [id]: { status: "closed" } })
    case "/0/private/AddOrder":
      return kraken({ txid: [id] })
    case "/0/private/CancelOrder":
      return kraken({ count: 1 })
    case "/market/history/kline":
      return htx(seconds.map(([id, , high, low, close]) => ({ id, high, low, close })))
    case "/market/detail/merged":
      return { status: "ok", tick: { close: +price } }
    case "/v1/settings/common/market-symbols":
      return htx([{ symbol: "btcusdt", pp: 2, ap: 4, minov: 1 }])
    case "/v1/order/orders/12345":
      return htx({ id: +id, state: "partial-canceled" })
    case "/v1/order/orders/place":
    case "/v1/order/orders/12345/submitcancel":
      return htx(id)
    case "/api/v3/klines":
      return list
    case "/api/v3/ticker/price":
      return { price }
    case "/api/v3/exchangeInfo":
      return {
        symbols: [
          {
            filters: [
              { filterType: "PRICE_FILTER", tickSize: "0.01" },
              { filterType: "LOT_SIZE", stepSize: "0.0001", minQty: "0.0001" },
              { filterType: "NOTIONAL", minNotional: "1" },
            ],
          },
        ],
      }
    case "/api/v3/order":
      return { orderId: +id, status: config.status ?? "CANCELED" }
    case "/v5/market/kline":
      return bybit(list)
    case "/v5/market/tickers":
      return bybit([{ lastPrice: price }])
    case "/v5/market/instruments-info":
      return bybit([
        {
          priceFilter: { tickSize: "0.01" },
          lotSizeFilter: { basePrecision: "0.0001", minOrderQty: "0.0001", minOrderAmt: "1" },
        },
      ])
    case "/v5/order/history":
      return bybit([{ orderId: id, orderStatus: "PartiallyFilledCanceled" }])
    case "/v5/order/create":
    case "/v5/order/cancel":
      return { retCode: 0, retMsg: "OK", result: { orderId: id } }
    case "/api/v5/market/candles":
      return okx(list)
    case "/api/v5/market/ticker":
      return okx([{ last: price }])
    case "/api/v5/public/instruments":
      return okx([{ tickSz: "0.01", lotSz: "0.0001", minSz: "0.0001" }])
    case "/api/v5/trade/order":
    case "/api/v5/trade/cancel-order":
      return okx([method === "GET" ? { ordId: id, state: "filled" } : { ordId: id, sCode: "0" }])
    case "/api/v2/spot/market/candles":
      return bitget(list)
    case "/api/v2/spot/market/tickers":
      return bitget([{ lastPr: price }])
    case "/api/v2/spot/public/symbols":
      return bitget([
        { pricePrecision: "2", quantityPrecision: "4", minTradeAmount: "0.0001", minTradeUSDT: "1" },
      ])
    case "/api/v2/spot/trade/orderInfo":
      return bitget([{ orderId: id, status: "filled" }])
    case "/api/v2/spot/trade/place-order":
    case "/api/v2/spot/trade/cancel-order":
      return bitget({ orderId: id })
  }
}
export async function mock(t) {
  const calls = [],
    config = {}
  const server = http.createServer(async (req, res) => {
    let raw = ""
    for await (const chunk of req) raw += chunk
    const url = new URL(req.url, "http://localhost")
    const call = {
      path: url.pathname,
      query: Object.fromEntries(url.searchParams),
      method: req.method,
      headers: req.headers,
      body: raw.startsWith("{") ? JSON.parse(raw) : Object.fromEntries(new URLSearchParams(raw)),
    }
    calls.push(call)
    if (config.drop === call.path) return res.destroy()
    const data = response(call, config)
    if (data === undefined) {
      console.error("Unrecognized fixture", call.path)
      res.statusCode = 404
    }
    res.setHeader("content-type", "application/json")
    res.end(JSON.stringify(data))
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  process.env.MOCK_PORT = String(server.address().port)
  t.after(() => server.close())
  return { calls, config }
}
