import assert from "node:assert/strict"
import { writeFileSync } from "node:fs"
import { example, session } from "./session.mjs"

if (process.env.RUN_LIVE_TESTS !== "1") {
  console.error("Set RUN_LIVE_TESTS=1 to enable public network requests")
  process.exit(1)
}
const { venues } = await import("../dist/index.js")
const report = []
for (const http of [false, true]) {
  const transport = http ? "Streamable HTTP" : "stdio"
  const wire = await session(http, { offline: false })
  try {
    await wire.initialize()
    const listing = await wire.rpc("tools/list", {})
    assert.equal(listing.result.tools.length, 6)
    const rows = await wire.call("get_dca_bands", { asset: "BTC" })
    for (const venue of venues) {
      const row = rows.find((r) => r.venue === venue)
      const ok = row?.price > 0 && row?.anchor > 0 && row?.atr >= 0 && row?.volatility >= 0
      console.log(transport, venue, ok ? "PASS" : "FAIL", row?.error ?? row?.zone ?? "missing")
      if (!ok) process.exitCode = 1
    }
    const venue =
      rows.find((r) => r.venue === "kraken" && !r.error)?.venue ??
      rows.find((r) => !r.error)?.venue ??
      example.venue
    await wire.call("plan_dca_schedule", { ...example, count: 8, venue })
    const preview = await wire.rpc("tools/call", {
      name: "execute_due_tranche",
      arguments: { id: example.id },
    })
    if (preview.result?.structuredContent?.result?.state !== "dryRun") process.exitCode = 1
    const status = await wire.call("get_dca_status", { id: example.id })
    assert.equal(status.entries.length, 0)
    assert.equal(status.remaining, "80")
    report.push({ transport, trace: wire.trace })
  } finally {
    await wire.stop()
  }
}
if (process.env.DCA_REPORT)
  writeFileSync(process.env.DCA_REPORT, `${JSON.stringify(report, null, 2)}\n`, { flag: "wx" })
