import { createHash } from "node:crypto"
import { SpotClient as Htx } from "@siebly/htx-api"
import { RestClient as Hyperliquid } from "@siebly/hyperliquid-api"
import { SpotClient as Kraken } from "@siebly/kraken-api"
import { MainClient as Binance } from "binance"
import { RestClientV2 as Bitget } from "bitget-api"
import { RestClientV5 as Bybit } from "bybit-api"
import { CBAdvancedTradeClient as Coinbase } from "coinbase-api"
import { RestClient as Gate } from "gateio-api"
import { SpotClient as Kucoin } from "kucoin-api"
import { RestClient as Okx } from "okx-api"
import type { Venue } from "./domain.js"
import { network } from "./market.js"

export const disclosure =
  "Hyperliquid SDK 1.2.0 sets a referral code and may approve a 0.1% builder fee."
export interface Broker {
  place(price: string, size: string): Promise<string>
  cancel(id: string): Promise<boolean>
  closed(id: string): Promise<boolean>
}
function identifier(value: unknown) {
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return String(value)
  if (typeof value === "string" && /^[a-zA-Z0-9_-]{1,100}$/.test(value)) return value
  throw Error("Missing order ID")
}
function numericId(id: string) {
  const number = Number(id)
  if (!Number.isSafeInteger(number) || number <= 0 || String(number) !== id)
    throw Error("Invalid numeric order ID")
  return number
}
function required(venue: Venue, suffix: string) {
  const key = `${venue.toUpperCase()}_${suffix}`
  const value = process.env[key]
  if (!value?.trim()) throw Error(`Missing ${key}`)
  return value
}
export function connect(venue: Venue, symbol: string, assetId?: number) {
  const apiKey = venue === "hyperliquid" ? undefined : required(venue, "API_KEY")
  const apiSecret =
    venue === "hyperliquid" ? required(venue, "PRIVATE_KEY") : required(venue, "API_SECRET")
  const apiPass = ["okx", "bitget", "kucoin"].includes(venue)
    ? required(venue, "API_PASSPHRASE")
    : undefined
  const account = venue === "htx" ? required(venue, "ACCOUNT_ID") : ""
  const owner = createHash("sha256")
    .update(JSON.stringify([venue, apiKey, apiSecret, apiPass, account]))
    .digest("hex")
  try {
    return { owner, broker: client() }
  } catch {
    throw Error("Invalid venue configuration")
  }
  function client(): Broker {
    const keys = { apiKey, apiSecret }
    switch (venue) {
      case "gateio": {
        const c = new Gate(keys, network),
          currency_pair = symbol
        return {
          async place(price, amount) {
            return identifier(
              (
                await c.submitSpotOrder({
                  currency_pair,
                  account: "spot",
                  type: "limit",
                  side: "buy",
                  price,
                  amount,
                })
              ).id,
            )
          },
          async cancel(order_id) {
            const r = await c.cancelSpotOrder({ order_id, currency_pair })
            return r.id === order_id && r.status === "cancelled"
          },
          async closed(order_id) {
            const r = await c.getSpotOrder({ order_id, currency_pair })
            return r.id === order_id && (r.status === "closed" || r.status === "cancelled")
          },
        }
      }
      case "kucoin": {
        const c = new Kucoin({ ...keys, apiPassphrase: apiPass }, network)
        return {
          async place(price, size) {
            return identifier(
              (await c.submitHFOrder({ symbol, side: "buy", type: "limit", price, size })).data.orderId,
            )
          },
          async cancel(orderId) {
            return (await c.cancelHFOrder({ symbol, orderId })).data.orderId === orderId
          },
          async closed(orderId) {
            const { data } = await c.getHFOrderDetailsByOrderId({ symbol, orderId })
            return data.id === orderId && data.active === false
          },
        }
      }
      case "coinbase": {
        const c = new Coinbase(keys, network)
        return {
          async place(limit_price, base_size) {
            const r = await c.submitOrder({
              product_id: symbol,
              client_order_id: c.generateNewOrderId(),
              side: "BUY",
              order_configuration: { limit_limit_gtc: { limit_price, base_size, post_only: false } },
            })
            return identifier(r.success && r.success_response?.order_id)
          },
          async cancel(id) {
            const [r] = (await c.cancelOrders({ order_ids: [id] })).results
            return r.order_id === id && r.success
          },
          async closed(order_id) {
            const { order } = await c.getOrder({ order_id })
            return (
              order.order_id === order_id &&
              ["FILLED", "CANCELLED", "EXPIRED", "FAILED"].includes(order.status)
            )
          },
        }
      }
      case "hyperliquid": {
        if (!assetId || assetId < 10000) throw Error("Expected spot asset")
        const a = assetId
        const c = new Hyperliquid({ privateKey: apiSecret }, network)
        return {
          async place(price, size) {
            const r = await c.submitLimitOrder({
              symbol: a,
              side: "buy",
              price,
              size,
              timeInForce: "GTC",
            })
            if (r.status !== "ok") throw Error("Submission failed")
            const status = r.response.data.statuses[0]
            return identifier(
              "resting" in status ? status.resting.oid : "filled" in status ? status.filled.oid : null,
            )
          },
          async cancel(id) {
            const r = await c.cancelOrders({ cancels: [{ a, o: numericId(id) }] })
            return r.status === "ok" && r.response.data.statuses[0] === "success"
          },
          async closed(oid) {
            const r = await c.getOrderStatus({ oid })
            return (
              r.status === "order" &&
              String(r.order.order.oid) === oid &&
              ["filled", "canceled", "rejected"].includes(r.order.status)
            )
          },
        }
      }
      case "kraken": {
        const c = new Kraken(keys, network)
        return {
          async place(price, volume) {
            const r = await c.submitOrder({
              pair: symbol,
              type: "buy",
              ordertype: "limit",
              price,
              volume,
            })
            return identifier(r.result.txid?.[0])
          },
          async cancel(txid) {
            return (await c.cancelOrder({ txid })).result.count === 1
          },
          async closed(txid) {
            const r = await c.getOrders({ txid })
            return ["closed", "canceled", "expired"].includes(r.result[txid].status)
          },
        }
      }
      case "htx": {
        const c = new Htx(keys, network)
        return {
          async place(price, amount) {
            return identifier(
              (await c.submitOrder({ "account-id": account, symbol, type: "buy-limit", price, amount }))
                .data,
            )
          },
          async cancel(orderId) {
            return (await c.cancelOrderById({ orderId })).data === orderId
          },
          async closed(orderId) {
            const { data } = await c.getOrder({ orderId })
            return (
              String(data.id) === orderId &&
              ["filled", "partial-canceled", "canceled"].includes(data.state)
            )
          },
        }
      }
      case "binance": {
        const c = new Binance({ api_key: apiKey, api_secret: apiSecret, disableTimeSync: true }, network)
        return {
          async place(price, quantity) {
            const r = await c.submitNewOrder({
              symbol,
              side: "BUY",
              type: "LIMIT",
              timeInForce: "GTC",
              price,
              quantity,
            })
            return identifier(r.orderId)
          },
          async cancel(id) {
            const r = await c.cancelOrder({ orderId: numericId(id), symbol })
            return String(r.orderId) === id && r.status === "CANCELED"
          },
          async closed(id) {
            const r = await c.getOrder({ orderId: numericId(id), symbol })
            return (
              String(r.orderId) === id &&
              ["FILLED", "CANCELED", "EXPIRED", "REJECTED"].includes(r.status)
            )
          },
        }
      }
      case "bybit": {
        const c = new Bybit({ key: apiKey, secret: apiSecret }, network),
          params = { category: "spot" as const, symbol }
        return {
          async place(price, qty) {
            const r = await c.submitOrder({
              ...params,
              side: "Buy",
              orderType: "Limit",
              timeInForce: "GTC",
              price,
              qty,
            })
            return identifier(r.retCode === 0 && r.result.orderId)
          },
          async cancel(orderId) {
            const r = await c.cancelOrder({ ...params, orderId })
            return r.retCode === 0 && r.result.orderId === orderId
          },
          async closed(orderId) {
            const r = await c.getHistoricOrders({ ...params, orderId })
            return (
              r.retCode === 0 &&
              r.result.list.some(
                (v) =>
                  v.orderId === orderId &&
                  ["Filled", "Cancelled", "PartiallyFilledCanceled", "Rejected"].includes(v.orderStatus),
              )
            )
          },
        }
      }
      case "okx": {
        const c = new Okx({ ...keys, apiPass }, network),
          instId = symbol
        return {
          async place(px, sz) {
            const [r] = await c.submitOrder({
              instId,
              tdMode: "cash",
              side: "buy",
              ordType: "limit",
              px,
              sz,
            })
            return identifier(r.sCode === "0" && r.ordId)
          },
          async cancel(ordId) {
            const [r] = await c.cancelOrder({ instId, ordId })
            return r.sCode === "0" && r.ordId === ordId
          },
          async closed(ordId) {
            const [r] = await c.getOrderDetails({ instId, ordId })
            return r.ordId === ordId && ["filled", "canceled"].includes(r.state)
          },
        }
      }
      case "bitget": {
        const c = new Bitget({ ...keys, apiPass }, network)
        return {
          async place(price, size) {
            const r = await c.spotSubmitOrder({
              symbol,
              side: "buy",
              orderType: "limit",
              force: "gtc",
              price,
              size,
            })
            return identifier(r.data.orderId)
          },
          async cancel(orderId) {
            return (await c.spotCancelOrder({ symbol, orderId })).data.orderId === orderId
          },
          async closed(orderId) {
            const { data } = await c.getSpotOrder({ orderId })
            return data.some((v) => v.orderId === orderId && ["filled", "cancelled"].includes(v.status))
          },
        }
      }
    }
  }
}
