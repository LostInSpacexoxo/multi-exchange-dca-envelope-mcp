import { Decimal } from "decimal.js"
import { z } from "zod"
export const venues = [
  "gateio",
  "kucoin",
  "coinbase",
  "hyperliquid",
  "kraken",
  "htx",
  "binance",
  "bybit",
  "okx",
  "bitget",
] as const
export type Venue = (typeof venues)[number]
export const day = 86400000
const asset = z.enum(["BTC", "ETH"]).default("BTC")
export type Asset = z.output<typeof asset>
const tuning = {
  asset,
  period: z.number().int().min(2).max(60).default(20),
  minWidth: z.number().min(0).max(0.5).default(0.01),
  maxWidth: z.number().positive().max(0.5).default(0.15),
}
const ordered = (v: { minWidth: number; maxWidth: number }) => v.minWidth <= v.maxWidth
const options = z.strictObject(tuning).refine(ordered, "Inverted widths")
export const bandsSchema = z
  .strictObject({ ...tuning, venue: z.enum(venues).optional() })
  .refine(ordered, "Inverted widths")
export const identity = { id: z.string().regex(/^[A-Za-z0-9_-]{1,48}$/) }
export const planSchema = z
  .strictObject({
    ...identity,
    ...tuning,
    venue: z.enum(venues),
    budget: z.number().positive().max(1000000).min(0.01).multipleOf(0.01),
    count: z.number().int().min(1).max(365),
    maxWeight: z.number().positive().max(1).default(0.25),
    cadence: z.enum(["daily", "weekly"]).default("daily"),
    start: z.iso.datetime({ offset: true }).refine((v) => Number.isFinite(Date.parse(v))),
  })
  .refine(ordered, "Inverted widths")
export type Plan = z.output<typeof planSchema>
export type ScheduleInput = z.input<typeof planSchema>
export interface Candle {
  time: number
  high: number
  low: number
  close: number
}
export interface Limits {
  tick: string
  lot: string
  minQty: string
  minCost: string
}
export function bands(history: Candle[], price: number, settings: z.input<typeof options> = {}) {
  const { period, minWidth, maxWidth } = options.parse(settings)
  const rows = history.slice(-period - 1)
  if (
    rows.length !== period + 1 ||
    !Number.isFinite(price) ||
    price <= 0 ||
    rows.some(
      ({ time, high, low, close }, i) =>
        ![time, high, low, close].every(Number.isFinite) ||
        low <= 0 ||
        high < close ||
        low > close ||
        (i > 0 && time <= rows[i - 1].time),
    )
  )
    throw Error("Invalid or insufficient candles or price")
  let anchor = 0,
    atr = 0,
    peak = 0
  const returns = rows.slice(1).map(({ high, low, close }, i) => {
    const previous = rows[i].close
    anchor += close
    atr += Math.max(previous, high) - Math.min(previous, low)
    peak = Math.max(peak, high)
    return Math.log(close / previous)
  })
  anchor /= period
  atr /= period
  const mean = returns.reduce((a, b) => a + b) / period
  const volatility = Math.sqrt(returns.reduce((a, x) => a + (x - mean) ** 2, 0) / (period - 1))
  const width = Math.min(maxWidth, Math.max(minWidth, atr / anchor, volatility))
  const upper = anchor * (1 + width),
    lower = anchor * (1 - width)
  if (![upper, lower, volatility].every(Number.isFinite)) throw Error("Invalid bands")
  const zone = price > upper ? "above" : price < lower ? "below" : "inside"
  return {
    price,
    anchor,
    atr,
    volatility,
    width,
    upper,
    lower,
    peak,
    drawdown: Math.max(0, 1 - price / peak),
    zone,
  } as const
}
export function checkpoints(input: ScheduleInput) {
  const p = planSchema.parse(input)
  return Array.from({ length: p.count }, (_, i) =>
    new Date(Date.parse(p.start) + i * day * (p.cadence === "daily" ? 1 : 7)).toISOString(),
  )
}
export function due(plan: ScheduleInput, processed: number[], now = Date.now()) {
  return checkpoints(plan).flatMap((t, i) => (Date.parse(t) <= now && !processed.includes(i) ? [i] : []))
}
export const caps = Object.freeze({ order: 100, hour: 250, daily: 500, open: 3 })
export const Money = Decimal.clone({ precision: 60, rounding: Decimal.ROUND_DOWN })
export function tranche(
  input: ScheduleInput,
  drawdown: number,
  remaining: string,
  last: number,
  limits: Limits,
) {
  const p = planSchema.parse(input)
  const { tick, lot, minQty, minCost } = limits
  if (
    ![last, drawdown].every(Number.isFinite) ||
    last <= 0 ||
    drawdown < 0 ||
    drawdown > 1 ||
    [tick, lot, minQty, minCost, remaining].some((v) => !/^\d{1,15}(\.\d{1,20})?$/.test(v)) ||
    new Money(tick).eq(0) ||
    new Money(lot).eq(0)
  )
    throw Error("Invalid sizing inputs")
  const weight = Money.min(p.maxWeight, new Money(drawdown).mul(5).plus(1).div(p.count))
  const target = Money.min(remaining, weight.mul(p.budget), caps.order)
  const price = new Money(last).div(tick).floor().mul(tick)
  if (price.lte(0)) throw Error("Below tick")
  const quantity = target.div(price).div(lot).floor().mul(lot)
  const notional = quantity.mul(price)
  if (notional.gt(target)) throw Error("Rounding overflow")
  return {
    side: "buy" as const,
    type: "limit" as const,
    price: price.toFixed(),
    quantity: quantity.toFixed(),
    notional: notional.toFixed(),
    weight: weight.toNumber(),
    meetsMinimum: quantity.gt(0) && quantity.gte(minQty) && notional.gte(minCost),
  }
}
