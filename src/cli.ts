#!/usr/bin/env node
import { Command } from "commander"
import { disclosure } from "./broker.js"
import { bandsSchema, planSchema } from "./domain.js"
import { getBands } from "./market.js"
import { cancelSchema, runSchema, Scheduler } from "./scheduler.js"
import { safeError, serve } from "./server.js"

const program = new Command()
  .name("multi-exchange-dca-envelope-mcp")
  .version("0.1.0")
  .description("Volatility-adjusted spot DCA. Preview by default.")
  .option("--json", "machine-readable output")
  .option("--live", "enable confirmed writes")
  .configureOutput({ outputError: (_, write) => write("Invalid command or arguments. See --help.\n") })
function show(value: object) {
  if (program.opts().json) console.log(JSON.stringify(value))
  else if (Array.isArray(value)) console.table(value)
  else
    console.table(
      Object.entries(value).map(([field, v]) => ({
        field,
        value: typeof v === "object" ? JSON.stringify(v) : String(v),
      })),
    )
  if ("state" in value && (value.state === "unknown" || value.state === "blocked")) process.exitCode = 1
}
function analysis(command: Command) {
  return command
    .option("--asset <symbol>", "BTC or ETH")
    .option("--period <days>", "2 to 60 completed days", Number)
    .option("--min-width <fraction>", "band floor", Number)
    .option("--max-width <fraction>", "band ceiling", Number)
}
async function withScheduler(fn: (s: Scheduler) => Promise<void> | void) {
  const { live } = program.opts()
  const scheduler = new Scheduler({ live })
  try {
    await fn(scheduler)
  } finally {
    scheduler.close()
  }
}
program.hook("preAction", () => {
  if (program.opts().live) console.error(disclosure)
})
program
  .command("serve")
  .description("Serve MCP over stdio or Streamable HTTP at /mcp")
  .option("--http", "use HTTP")
  .option("--host <ip>", "bind IP", "127.0.0.1")
  .option("--port <port>", "HTTP port", Number, 8787)
  .action((opts) => withScheduler((s) => serve(s, opts)))
analysis(
  program
    .command("bands")
    .description("Read public daily spot bands")
    .option("--venue <venue>", "one venue (default all)"),
).action(async (opts) => {
  const rows = await getBands(bandsSchema.parse(opts))
  show(rows)
  if (rows.some((r) => r.error)) process.exitCode = 1
})
analysis(
  program
    .command("schedule")
    .description("Persist a schedule")
    .requiredOption("--id <id>")
    .requiredOption("--venue <venue>")
    .requiredOption("--start <iso>", "ISO datetime with timezone")
    .requiredOption("--budget <amount>", "total quote currency", Number)
    .requiredOption("--count <n>", "checkpoints", Number)
    .option("--cadence <interval>", "daily or weekly")
    .option("--max-weight <fraction>", "maximum share per tranche", Number),
).action((opts) => withScheduler((s) => show(s.schedule(planSchema.parse(opts)))))
program
  .command("status")
  .requiredOption("--id <id>")
  .description("Show journal and due indexes")
  .action((opts) => withScheduler((s) => show(s.status(opts.id))))
program
  .command("run-due")
  .description("Preview oldest due buy. To commit add --live --checkpoint N --confirm BUY")
  .requiredOption("--id <id>")
  .option("--checkpoint <n>", "zero-based index", Number)
  .option("--confirm <BUY>")
  .action((opts) =>
    withScheduler(async (s) =>
      show(await s.runDue(runSchema.parse({ ...opts, live: program.opts().live }))),
    ),
  )
program
  .command("cancel-owned")
  .description("Preview cancellation. To send add --live --confirm CANCEL")
  .requiredOption("--id <id>")
  .requiredOption("--checkpoint <n>", "zero-based index", Number)
  .option("--confirm <CANCEL>")
  .action((opts) =>
    withScheduler(async (s) =>
      show(await s.cancelOwned(cancelSchema.parse({ ...opts, live: program.opts().live }))),
    ),
  )
try {
  await program.parseAsync()
} catch (e) {
  console.error(safeError(e))
  process.exitCode = 1
}
