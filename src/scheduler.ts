import { mkdirSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { z } from "zod"
import { connect } from "./broker.js"
import {
  bands,
  caps,
  checkpoints,
  day,
  due,
  identity,
  Money,
  type Plan,
  planSchema,
  type ScheduleInput,
  tranche,
} from "./domain.js"
import { fetchMarket, symbolFor } from "./market.js"

const index = z.number().int().min(0).max(364)
export const statusSchema = z.strictObject(identity)
export const runSchema = z.strictObject({
  ...identity,
  checkpoint: index.optional(),
  live: z.boolean().default(false),
  confirm: z.literal("BUY").optional(),
})
export const cancelSchema = z.strictObject({
  ...identity,
  checkpoint: index,
  live: z.boolean().default(false),
  confirm: z.literal("CANCEL").optional(),
})
export type RunInput = z.input<typeof runSchema>
export type CancelInput = z.input<typeof cancelSchema>
type Entry = {
  id: string
  checkpoint: number
  at: number
  state: "pending" | "open" | "unknown" | "canceling" | "cancelRequested" | "closed" | "skipped"
  price: string
  quantity: string
  notional: string
  owner: string
  orderId: string | null
  assetId: number | null
}
function total(rows: Pick<Entry, "notional">[]) {
  return rows.reduce((v, r) => v.plus(r.notional), new Money(0))
}
export class Scheduler {
  readonly #db: DatabaseSync
  readonly #live: boolean
  constructor({
    journal = process.env.DCA_JOURNAL || join(homedir(), ".dca-envelope", "orders.sqlite"),
    live = false,
  }: { journal?: string; live?: boolean } = {}) {
    if (!journal.trim() || journal === ":memory:") throw Error("Persistent journal required")
    mkdirSync(dirname(resolve(journal)), { recursive: true, mode: 0o700 })
    this.#live = live === true
    this.#db = new DatabaseSync(resolve(journal))
    this.#db.exec(`
      PRAGMA busy_timeout=5000;
      PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS plans(id TEXT PRIMARY KEY, config TEXT NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS entries(
        id TEXT NOT NULL REFERENCES plans(id), checkpoint INTEGER NOT NULL, at INTEGER NOT NULL,
        state TEXT NOT NULL, price TEXT NOT NULL, quantity TEXT NOT NULL, notional TEXT NOT NULL,
        owner TEXT NOT NULL, orderId TEXT, assetId INTEGER, PRIMARY KEY(id, checkpoint)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS recent ON entries(at);
      CREATE INDEX IF NOT EXISTS outstanding ON entries(state);
    `)
  }
  close() {
    this.#db.close()
  }
  #atomic<T>(fn: () => T) {
    this.#db.exec("BEGIN IMMEDIATE")
    try {
      const result = fn()
      this.#db.exec("COMMIT")
      return result
    } catch (e) {
      this.#db.exec("ROLLBACK")
      throw e
    }
  }
  schedule(input: ScheduleInput) {
    const plan = planSchema.parse(input)
    const config = JSON.stringify(plan)
    this.#db.prepare("INSERT OR IGNORE INTO plans VALUES (?,?)").run(plan.id, config)
    if (JSON.stringify(this.#plan(plan.id)) !== config) throw Error("ID already has a different plan")
    return this.status(plan.id)
  }
  #plan(id: string): Plan {
    const row = this.#db.prepare("SELECT config FROM plans WHERE id=?").get(id)
    if (!row) throw Error("Unknown schedule")
    return planSchema.parse(JSON.parse(String(row.config)))
  }
  #entries(id: string) {
    return this.#db.prepare("SELECT * FROM entries WHERE id=? ORDER BY checkpoint").all(id) as Entry[]
  }
  status(id: string) {
    const plan = this.#plan(identity.id.parse(id))
    const rows = this.#entries(id)
    return {
      plan,
      checkpoints: checkpoints(plan),
      due: due(
        plan,
        rows.map((r) => r.checkpoint),
      ),
      remaining: new Money(plan.budget).minus(total(rows)).toFixed(),
      entries: rows.map(({ owner: _, ...row }) => row),
    }
  }
  #authorize(input: RunInput | CancelInput) {
    if (input.live && (!this.#live || !input.confirm || input.checkpoint === undefined))
      throw Error("Live startup, checkpoint and confirmation required")
    if (!input.live && input.confirm) throw Error("Confirmation requires live mode")
  }
  // Only a positive terminal status frees an open slot. Never recycle committed notional.
  async #refresh(owner: string, venue: Plan["venue"]) {
    const rows = this.#db
      .prepare(
        "SELECT * FROM entries WHERE owner=? AND orderId IS NOT NULL AND state IN ('open','canceling','cancelRequested','unknown')",
      )
      .all(owner) as Entry[]
    for (const row of rows) {
      const plan = this.#plan(row.id)
      if (!row.orderId || plan.venue !== venue) continue
      const session = connect(venue, symbolFor(venue, plan.asset), row.assetId ?? undefined)
      if (session.owner !== owner) throw Error("Credentials changed")
      const closed = await session.broker.closed(row.orderId).catch(() => false)
      if (closed)
        this.#db
          .prepare("UPDATE entries SET state='closed' WHERE id=? AND checkpoint=?")
          .run(row.id, row.checkpoint)
    }
  }
  async runDue(input: RunInput) {
    const args = runSchema.parse(input)
    this.#authorize(args)
    const { id, live } = args
    const {
      plan,
      due: [checkpoint],
    } = this.status(id)
    if (checkpoint === undefined) return { id, state: "nothingDue" as const }
    if (args.checkpoint !== undefined && args.checkpoint !== checkpoint)
      throw Error("Expected oldest due checkpoint")
    const { venue, asset, minWidth, maxWidth, period } = plan
    const requestedAt = Date.now()
    const market = await fetchMarket(venue, asset)
    const signal = bands(market.candles, market.price, { period, minWidth, maxWidth })
    const session = live ? connect(venue, market.symbol, market.assetId) : undefined
    if (session && signal.zone !== "above") await this.#refresh(session.owner, venue)
    const preview = this.#atomic(() => {
      if (Date.now() - requestedAt > 15000) throw Error("Market snapshot expired")
      const current = this.status(id)
      if (current.due[0] !== checkpoint) throw Error("Checkpoint no longer due")
      const order = tranche(plan, signal.drawdown, current.remaining, market.price, market.limits)
      const now = Date.now(),
        hour = now - 3600000,
        midnight = now - (now % day)
      const recent = this.#db
        .prepare("SELECT at,notional FROM entries WHERE at>=?")
        .all(Math.min(hour, midnight)) as Entry[]
      const hourly = total(recent.filter((r) => r.at >= hour))
      const daily = total(recent.filter((r) => r.at >= midnight))
      const open = Number(
        this.#db
          .prepare("SELECT count(*) AS n FROM entries WHERE state NOT IN ('closed','skipped')")
          .get()?.n,
      )
      const checks = {
        band: signal.zone !== "above",
        minimum: order.meetsMinimum,
        budget: new Money(order.notional).lte(current.remaining),
        order: new Money(order.notional).lte(caps.order),
        hour: hourly.plus(order.notional).lte(caps.hour),
        daily: daily.plus(order.notional).lte(caps.daily),
        open: open < caps.open,
      }
      const decision: "buy" | "skip" | "blocked" =
        !checks.band || !checks.minimum
          ? "skip"
          : Object.values(checks).every(Boolean)
            ? "buy"
            : "blocked"
      if (session && decision !== "blocked") {
        this.#db
          .prepare("INSERT INTO entries VALUES (?,?,?,?,?,?,?,?,NULL,?)")
          .run(
            id,
            checkpoint,
            now,
            decision === "skip" ? "skipped" : "pending",
            order.price,
            decision === "skip" ? "0" : order.quantity,
            decision === "skip" ? "0" : order.notional,
            session.owner,
            market.assetId ?? null,
          )
      }
      return {
        id,
        checkpoint,
        venue,
        symbol: market.symbol,
        decision,
        signal,
        order,
        limits: market.limits,
        checks,
        caps,
        usage: { open, hour: hourly.toFixed(), daily: daily.toFixed(), remaining: current.remaining },
      }
    })
    if (!session) return { ...preview, state: "dryRun" as const }
    if (preview.decision !== "buy")
      return {
        ...preview,
        state: preview.decision === "skip" ? ("skipped" as const) : ("blocked" as const),
      }
    // No network access inside the transaction. A crash here leaves a spent, pending reservation.
    const orderId = await session.broker
      .place(preview.order.price, preview.order.quantity)
      .catch(() => null)
    const state = orderId ? ("open" as const) : ("unknown" as const)
    this.#db
      .prepare("UPDATE entries SET state=?,orderId=? WHERE id=? AND checkpoint=?")
      .run(state, orderId, id, checkpoint)
    return { ...preview, state, orderId }
  }
  async cancelOwned(input: CancelInput) {
    const args = cancelSchema.parse(input)
    this.#authorize(args)
    const { id, checkpoint } = args
    const { venue, asset } = this.#plan(id)
    const row = this.#entries(id).find((r) => r.checkpoint === checkpoint)
    if (!row?.orderId || row.state !== "open") throw Error("No open owned order")
    const { orderId } = row
    const symbol = symbolFor(venue, asset)
    const plan = { id, checkpoint, venue, symbol, orderId }
    if (!args.live) return { ...plan, state: "dryRun" as const }
    const { owner, broker } = connect(venue, symbol, row.assetId ?? undefined)
    if (owner !== row.owner) throw Error("Credential mismatch")
    const claim = this.#db
      .prepare(
        "UPDATE entries SET state='canceling' WHERE id=? AND checkpoint=? AND owner=? AND state='open'",
      )
      .run(id, checkpoint, owner)
    if (!claim.changes) throw Error("Order already claimed")
    const accepted = await broker.cancel(orderId).catch(() => false)
    const state = accepted ? ("cancelRequested" as const) : ("unknown" as const)
    this.#db
      .prepare("UPDATE entries SET state=? WHERE id=? AND checkpoint=? AND state='canceling'")
      .run(state, id, checkpoint)
    return { ...plan, state }
  }
}
