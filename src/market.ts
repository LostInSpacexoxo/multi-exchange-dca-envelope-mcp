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
import type { z } from "zod"
import {
  type Asset,
  bands,
  bandsSchema,
  type Candle,
  day,
  type Limits,
  Money,
  type Venue,
  venues,
} from "./domain.js"

export const network = { timeout: 12000, maxRedirects: 0 }
export interface Market {
  venue: Venue
  symbol: string
  assetId?: number
  price: number
  candles: Candle[]
  limits: Limits
}
export function symbolFor(venue: Venue, asset: Asset) {
  switch (venue) {
    case "gateio":
      return `${asset}_USDT`
    case "coinbase":
      return `${asset}-USD`
    case "kraken":
      return `${asset === "BTC" ? "XBT" : asset}USD`
    case "hyperliquid":
      return `U${asset}/USDC`
    case "htx":
      return `${asset.toLowerCase()}usdt`
    case "okx":
    case "kucoin":
      return `${asset}-USDT`
    default:
      return `${asset}USDT`
  }
}
function increment(d: unknown) {
  const n = Number(d)
  if (d == null || !Number.isInteger(n) || n < 0 || n > 18) throw Error("Missing precision")
  return new Money(10).pow(-n).toFixed()
}
function candle(time: unknown, high: unknown, low: unknown, close: unknown) {
  return { time: Number(time), high: Number(high), low: Number(low), close: Number(close) }
}
function standard([t, , h, l, c]: readonly unknown[]) {
  return candle(t, h, l, c)
}
function limits(tick: unknown, lot: unknown, minQty: unknown, minCost: unknown): Limits {
  const [t, q, m, c] = [tick, lot, minQty, minCost].map((v) => {
    if (v == null || !Number.isFinite(Number(v)) || Number(v) < 0) throw Error("Missing trading rules")
    return new Money(String(v)).toFixed()
  })
  if (+t === 0 || +q === 0) throw Error("Invalid precision")
  return { tick: t, lot: q, minQty: m, minCost: c }
}
async function load(venue: Venue, asset: Asset): Promise<Market> {
  const symbol = symbolFor(venue, asset)
  const now = Date.now(),
    start = now - day * 65
  function market(last: unknown, rows: Candle[], rules: Limits, assetId?: number) {
    const price = Number(last)
    const candles = rows.filter((c) => c.time + day <= now).sort((a, b) => a.time - b.time)
    if (
      !Number.isFinite(price) ||
      price <= 0 ||
      !candles.length ||
      candles[candles.length - 1].time < now - 3 * day
    )
      throw Error("Missing or stale data")
    return { venue, symbol, price, candles, limits: rules, assetId }
  }
  switch (venue) {
    case "gateio": {
      const c = new Gate({}, network),
        pair = { currency_pair: symbol }
      const [rows, [ticker], r] = await Promise.all([
        c.getSpotCandles({ ...pair, interval: "1d", limit: 65 }),
        c.getSpotTicker(pair),
        c.getSpotCurrencyPair(pair),
      ])
      return market(
        ticker.last,
        rows.map(([t, , p, h, l]) => candle(+t * 1000, h, l, p)),
        limits(
          increment(r.precision),
          increment(r.amount_precision),
          r.min_base_amount ?? 0,
          r.min_quote_amount,
        ),
      )
    }
    case "kucoin": {
      const c = new Kucoin({}, network)
      const [rows, ticker, { data: r }] = await Promise.all([
        c.getKlines({ symbol, type: "1day", startAt: Math.floor(start / 1000) }),
        c.getTicker({ symbol }),
        c.getSymbol({ symbol }),
      ])
      return market(
        ticker.data.price,
        rows.data.map(([t, , p, h, l]) => candle(+t * 1000, h, l, p)),
        limits(r.priceIncrement, r.baseIncrement, r.baseMinSize, r.minFunds ?? r.quoteMinSize),
      )
    }
    case "coinbase": {
      const c = new Coinbase({}, network),
        product_id = symbol
      const [{ candles }, r] = await Promise.all([
        c.getPublicProductCandles({
          product_id,
          start: String(Math.floor(start / 1000)),
          end: String(Math.floor(now / 1000)),
          granularity: "ONE_DAY",
        }),
        c.getPublicProduct({ product_id }),
      ])
      return market(
        r.price,
        candles.map((v) => candle(+v.start * 1000, v.high, v.low, v.close)),
        limits(
          r.price_increment || r.quote_increment,
          r.base_increment,
          r.base_min_size,
          r.quote_min_size,
        ),
      )
    }
    case "hyperliquid": {
      const c = new Hyperliquid({}, network)
      const [rows, mids, meta] = await Promise.all([
        c.getCandles({ coin: symbol, interval: "1d", startTime: start, endTime: now }),
        c.getAllMids(),
        c.getSpotMetadata(),
      ])
      const token = meta.tokens.find((t) => t.name === `U${asset}`)
      const pair = meta.universe.find((p) => p.tokens[0] === token?.index && p.tokens[1] === 0)
      if (!token || !pair || !Number.isSafeInteger(pair.index) || pair.index < 0)
        throw Error("Missing spot asset")
      const price = Number(mids[pair.name])
      const decimals = Math.max(0, Math.min(8 - token.szDecimals, 4 - Math.floor(Math.log10(price))))
      return market(
        price,
        rows.map((v) => candle(v.t, v.h, v.l, v.c)),
        limits(increment(decimals), increment(token.szDecimals), 0, 10),
        10000 + pair.index,
      )
    }
    case "kraken": {
      const c = new Kraken({}, network),
        pair = symbol
      const [rows, ticker, info] = await Promise.all([
        c.getCandles({ pair, interval: 1440, since: Math.floor(start / 1000) }),
        c.getTicker({ pair }),
        c.getAssetPairs({ pair }),
      ])
      const [key, r] = Object.entries(info.result)[0]
      const data = rows.result[key]
      if (!Array.isArray(data)) throw Error("Missing OHLC")
      return market(
        ticker.result[key].c[0],
        data.map(([t, , h, l, p]) => candle(+t * 1000, h, l, p)),
        limits(
          r.tick_size ?? increment(r.pair_decimals),
          increment(r.lot_decimals),
          r.ordermin,
          r.costmin ?? 0,
        ),
      )
    }
    case "htx": {
      const c = new Htx({}, network)
      const [rows, ticker, info] = await Promise.all([
        c.getKlines({ symbol, period: "1day", size: 65 }),
        c.getTicker({ symbol }),
        c.getMarketSymbolsSettings({ symbols: symbol }),
      ])
      const r = info.data.find((v) => v.symbol === symbol)
      return market(
        ticker.tick.close,
        rows.data.map((v) => candle(+v.id * 1000, v.high, v.low, v.close)),
        limits(increment(r?.pp), increment(r?.ap), r?.lominoa ?? r?.minoa ?? 0, r?.minov),
      )
    }
    case "binance": {
      const c = new Binance({ disableTimeSync: true }, network)
      const [rows, ticker, info] = await Promise.all([
        c.getKlines({ symbol, interval: "1d", limit: 65 }),
        c.getSymbolPriceTicker({ symbol }),
        c.getExchangeInfo({ symbol }),
      ])
      const filters = info.symbols[0].filters
      const pf = filters.find((v) => v.filterType === "PRICE_FILTER"),
        lot = filters.find((v) => v.filterType === "LOT_SIZE"),
        min = filters.find((v) => v.filterType === "MIN_NOTIONAL" || v.filterType === "NOTIONAL")
      return market(
        Array.isArray(ticker) ? ticker[0].price : ticker.price,
        rows.map(standard),
        limits(pf?.tickSize, lot?.stepSize, lot?.minQty, min?.minNotional),
      )
    }
    case "bybit": {
      const c = new Bybit({}, network),
        params = { category: "spot" as const, symbol }
      const [rows, ticker, info] = await Promise.all([
        c.getKline({ ...params, interval: "D", limit: 65 }),
        c.getTickers(params),
        c.getInstrumentsInfo(params),
      ])
      const r = info.result.list[0],
        lot = r.lotSizeFilter
      return market(
        ticker.result.list[0].lastPrice,
        rows.result.list.map(standard),
        limits(r.priceFilter.tickSize, lot.basePrecision, lot.minOrderQty, lot.minOrderAmt),
      )
    }
    case "okx": {
      const c = new Okx({}, network),
        instId = symbol
      const [rows, [ticker], [r]] = await Promise.all([
        c.getCandles({ instId, bar: "1Dutc", limit: "65" }),
        c.getTicker({ instId }),
        c.getInstruments({ instType: "SPOT", instId }),
      ])
      return market(ticker.last, rows.map(standard), limits(r.tickSz, r.lotSz, r.minSz, 0))
    }
    case "bitget": {
      const c = new Bitget({}, network)
      const [rows, ticker, info] = await Promise.all([
        c.getSpotCandles({ symbol, granularity: "1Dutc", limit: "65" }),
        c.getSpotTicker({ symbol }),
        c.getSpotSymbolInfo({ symbol }),
      ])
      const r = info.data[0]
      return market(
        ticker.data[0].lastPr,
        rows.data.map(standard),
        limits(
          increment(r.pricePrecision),
          increment(r.quantityPrecision),
          r.minTradeAmount,
          r.minTradeUSDT,
        ),
      )
    }
  }
}
export async function fetchMarket(venue: Venue, asset: Asset = "BTC") {
  try {
    if (!venues.includes(venue) || !["BTC", "ETH"].includes(asset)) throw Error("Invalid market")
    return await load(venue, asset)
  } catch (error) {
    const { code, status, response } = (error ?? {}) as {
      code?: unknown
      status?: number
      response?: { status?: number }
    }
    const reason = [response?.status, status, code].find((v) =>
      /^(?:[45]\d\d|E[A-Z_]{3,30}|UNABLE_TO_VERIFY_LEAF_SIGNATURE|CERT_HAS_EXPIRED)$/.test(String(v)),
    )
    throw Error(
      reason ? `Public market unavailable (${reason})` : "Public market unavailable or invalid",
    )
  }
}
export async function getBands(input: z.input<typeof bandsSchema> = {}) {
  const { venue, ...settings } = bandsSchema.parse(input)
  return Promise.all(
    (venue ? [venue] : venues).map(async (v) => {
      try {
        const { price, candles, symbol } = await fetchMarket(v, settings.asset)
        return { venue: v, symbol, ...bands(candles, price, settings) }
      } catch (e) {
        return { venue: v, error: e instanceof Error ? e.message : "Invalid market" }
      }
    }),
  )
}
