# multi-exchange-dca-envelope-mcp

```sh
npm install multi-exchange-dca-envelope-mcp@0.1.0
npx -y multi-exchange-dca-envelope-mcp@0.1.0 bands --asset BTC --json
```

**Hyperliquid fee disclosure** — `@siebly/hyperliquid-api` **1.2.0** sets the **SIEBLY** referral code and may automatically approve a **0.1% builder fee** with an eligible signer. The SDK can send these separate actions during trading, including cancellation. Approval and referral may persist even if the order fails. The application preserves these defaults. Review them before enabling `--live`.

Use Node.js 24+ with built-in SQLite. The registry commands and client snippets target the published version. To install from GitHub use

```sh
npm install github:LostInSpacexoxo/multi-exchange-dca-envelope-mcp
npx multi-exchange-dca-envelope-mcp --help
```

This CLI, typed ESM library and MCP server compare **BTC and ETH spot** markets across ten venues. A volatility envelope decides whether to buy. Drawdown changes how much of a fixed budget to commit. A fixed-notional recurring purchase would spend the same amount at each interval. Here a deep dip can bring spending forward, and a high price can leave cash unused.

All previews are keyless. Scheduling writes a local plan. **No background worker trades automatically.** Call `run-due` at each checkpoint or invoke the MCP tool. Each call handles at most the oldest due checkpoint.

## Keyless walkthrough

From a checkout, run `npm ci` and replace `npx multi-exchange-dca-envelope-mcp` below with `node dist/cli.js`. The example uses a past start so a preview is immediately due.

```sh
npx multi-exchange-dca-envelope-mcp bands --asset BTC --venue kraken
npx multi-exchange-dca-envelope-mcp schedule --id daily --venue kraken --asset BTC --start 2026-01-01T00:00:00Z --cadence daily --budget 80 --count 8 --json
npx multi-exchange-dca-envelope-mcp run-due --id daily --json
npx multi-exchange-dca-envelope-mcp status --id daily --json
```

Omit `--venue` on `bands` to compare venues. Each failure produces its own error row and the CLI exits nonzero if any venue failed. Commands print tables by default. Add `--json` for scriptable results. The same schedule ID and options are safe to submit again. Use a new ID to change a plan.

### Recorded public experiment, 2026-12-26

Both spawned MCP transports initialized, listed six tools, fetched public BTC data from all ten SDKs, saved the eight-checkpoint plan above in a fresh journal, previewed a buy, then checked status. Both returned the same preview. At a 3.795% drawdown, the 12.5% base share increased to 14.872%. The rounded order used 11.897448608 USD. Status still showed `"remaining":"80"` and `"entries":[]`.

Actual stdio JSON-RPC request and decoded response (`result.structuredContent.result`). See the [complete test report](docs/reports/2026-12-26-keyless.json) for both transports, including all requests and responses. Prices are historical observations.

```json
{
  "jsonrpc": "2.0",
  "id": 5,
  "method": "tools/call",
  "params": {
    "name": "execute_due_tranche",
    "arguments": {
      "id": "daily"
    }
  }
}
```

```json
{
  "id": "daily",
  "checkpoint": 0,
  "venue": "kraken",
  "symbol": "XBTUSD",
  "decision": "buy",
  "signal": {
    "price": 49391.6,
    "anchor": 46866.29499999999,
    "atr": 2658.67,
    "volatility": 0.037627163246078614,
    "width": 0.05672882825493247,
    "upper": 49524.965,
    "lower": 44207.624999999985,
    "peak": 51340,
    "drawdown": 0.03795091546552398,
    "zone": "inside"
  },
  "order": {
    "side": "buy",
    "type": "limit",
    "price": "49391.6",
    "quantity": "0.00024088",
    "notional": "11.897448608",
    "weight": 0.1487193221659525,
    "meetsMinimum": true
  },
  "limits": {
    "tick": "0.1",
    "lot": "0.00000001",
    "minQty": "0.00006",
    "minCost": "0.5"
  },
  "checks": {
    "band": true,
    "minimum": true,
    "budget": true,
    "order": true,
    "hour": true,
    "daily": true,
    "open": true
  },
  "caps": {
    "order": 100,
    "hour": 250,
    "daily": 500,
    "open": 3
  },
  "usage": {
    "open": 0,
    "hour": "0",
    "daily": "0",
    "remaining": "80"
  },
  "state": "dryRun"
}
```

## Calculation and limits

- Each SDK fetches daily candles, a ticker and spot trading rules. Coinbase supplies the current price in public product data. Hyperliquid uses the spot midpoint. Candles are sorted by start time and unfinished days are excluded. Venue daily boundaries can differ.
- Use `--period` completed sessions (default 20, range 2–60) plus a preceding close. The anchor is the mean close. ATR is the mean of `max(high, previousClose) − min(low, previousClose)`. Realized volatility is the sample standard deviation of daily log returns, without annualization.
- Half-width = `clamp(max(ATR / anchor, volatility), minWidth, maxWidth)`. Set `--min-width` and `--max-width` as fractions (defaults 0.01 and 0.15, maximum 0.5). The boundaries are `anchor × (1 ± half-width)`. Strictly above the upper boundary skips the checkpoint. Inside or below, buy at a limit rounded down from the latest price.
- Drawdown = `max(0, 1 − price / highestHigh)` over the same period. Target weight = `min(maxWeight, (1 + 5 × drawdown) / count)`. `--max-weight` defaults to 0.25, so short schedules can reach the limit even at zero drawdown. Choose a higher fraction if appropriate. The budget is a ceiling.
- Target notional is the smallest of weight × original budget, remaining budget and 100. Decimal arithmetic floors price to the tick and size to the lot. Below-minimum orders are skipped. [Hyperliquid spot precision](https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/tick-and-lot-size) uses token size decimals and five significant price figures with integer prices allowed. Its minimum is 10 USDC.
- A schedule has 1–365 checkpoints. Give an ISO start with timezone. Daily and weekly intervals are 24 and 168 hours from that instant. Indexes start at zero. Late runs evaluate current market conditions. No backfill loop sends multiple orders.

## Guarded execution

Keep **one trusted local SQLite file** for every process sharing a budget. Default `~/.dca-envelope/orders.sqlite`. Override with `DCA_JOURNAL` and restrict access to its directory. Splitting, deleting, restoring or editing the journal can defeat limits and ownership checks. Keep the system clock accurate.

| Hard limit across this journal | Value |
| --- | ---: |
| One order | 100 |
| Rolling hour | 250 |
| UTC calendar day | 500 |
| Open, pending or unresolved orders | 3 |

Caps measure submitted quote **notional** at reservation time. USD, USDT and USDC are counted one for one. Fees, depegs and orders external to this journal are outside the calculation. Check balances, fees and exchange permissions separately. Limit orders can remain open or fill partially.

**A live call re-reads the market.** Review the preview first. CLI placement requires `run-due --id ID --checkpoint N --live --confirm BUY`. Preview a cancellation with `cancel-owned --id ID --checkpoint N` and add `--live --confirm CANCEL` only to send it. Replace ID and N with the schedule ID and specific index. MCP needs `serve --live` at startup plus `live: true`, `checkpoint` and `confirm` in the call. Grant this ability only to trusted clients. The application cannot tell who supplied a confirmation.

- Previews send no private requests and consume no checkpoints. A confirmed skip consumes the checkpoint with zero cost. A cap block leaves it due. The CLI exits nonzero for blocked or unknown submissions.
- SQLite reserves budget and a slot under a write lock **before** sending. A unique (schedule, checkpoint) key prevents replay. A crash, rejection without a usable ID or uncertain network result retains exposure as `pending` or `unknown`. **Do not resubmit.** Check the venue directly and halt further trading if reconciliation is uncertain.
- A cancellation uses only the stored exchange ID and a matching credential fingerprint. Rotated credentials cannot cancel prior orders. Acknowledgement means `cancelRequested`. Subsequent confirmed eligible buys query known orders for the same credentials. Only a terminal exchange status frees the slot. The full original notional stays charged against the schedule, including after partial fills or cancellation. Local status can lag. Unknown orders without IDs require manual investigation and may keep slots occupied.
- Each venue is a separately confirmed leg. There is no cross-venue atomic order. If a later leg fails, the earlier order remains in place and the uncertain leg stays reserved. Resolve each independently. There is no automatic retry or compensating trade.

### Environment only

Never pass credentials in CLI arguments, tool input or committed configuration. Use the venue ID in uppercase as the prefix for `_API_KEY` and `_API_SECRET`. Coinbase Advanced Trade uses the key name and EC private key PEM with actual newlines. Kraken uses its base64 secret. KuCoin, OKX and Bitget also need `_API_PASSPHRASE`. HTX requires `HTX_ACCOUNT_ID` for a spot account. Hyperliquid uses only `HYPERLIQUID_PRIVATE_KEY`. Limit privileges to necessary trading and order reads. Keep withdrawals disabled.

## MCP

```sh
npx -y multi-exchange-dca-envelope-mcp@0.1.0 serve
npx -y multi-exchange-dca-envelope-mcp@0.1.0 serve --http --host 127.0.0.1 --port 8787
```

Stdio reserves stdout for JSON-RPC. [Streamable HTTP](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports) uses stateless JSON responses at `POST http://127.0.0.1:8787/mcp`. Send `Content-Type: application/json` and `Accept: application/json, text/event-stream`. Requests are limited to 64 KiB. Host must match the listener IP and port (localhost also works on loopback). A supplied Origin must match the HTTP origin. Set `DCA_HTTP_TOKEN` to require bearer authentication, mandatory outside loopback. Use a protected TLS tunnel for remote access. The listener itself uses plain HTTP. Both modes stop on stdin EOF, SIGINT or SIGTERM. Keep stdin open when supervising the server.

| Tool | Inputs |
| --- | --- |
| `list_venues` | Empty object |
| `get_dca_bands` | Optional venue, asset, period, minWidth, maxWidth |
| `plan_dca_schedule` | id, venue, budget, count, start and optional band settings, cadence, maxWeight |
| `get_dca_status` | id |
| `execute_due_tranche` | id, optional checkpoint, live and confirm (`BUY`) |
| `cancel_owned_order` | id, checkpoint, optional live and confirm (`CANCEL`) |

Unknown fields are rejected. Live mutations are bound to an explicit checkpoint. The tools advertise idempotence because replay cannot create a second order or cancellation for that checkpoint. The [registry manifest](server.json) starts in preview mode.

### Claude Code

```sh
claude mcp add --transport stdio dca-envelope -- npx -y multi-exchange-dca-envelope-mcp@0.1.0 serve
```

### Claude Desktop and Cursor

Merge this block into Claude Desktop's `claude_desktop_config.json` or Cursor's `.cursor/mcp.json`.

```json
{
  "mcpServers": {
    "dca-envelope": {
      "command": "npx",
      "args": ["-y", "multi-exchange-dca-envelope-mcp@0.1.0", "serve"]
    }
  }
}
```

### Codex

In `~/.codex/config.toml`

```toml
[mcp_servers.dca-envelope]
command = "npx"
args = ["-y", "multi-exchange-dca-envelope-mcp@0.1.0", "serve"]
```

## ESM library

```ts
import { fetchMarket, bands, tranche, checkpoints, Scheduler, type ScheduleInput }
  from "multi-exchange-dca-envelope-mcp"

const plan: ScheduleInput = {
  id: "weekly", asset: "BTC", venue: "kraken", start: "2026-01-01T00:00:00Z",
  cadence: "weekly", count: 8, budget: 80
}
const market = await fetchMarket(plan.venue, plan.asset)
const signal = bands(market.candles, market.price)
console.log(checkpoints(plan), signal)
console.log(tranche(plan, signal.drawdown, "80", market.price, market.limits))

const scheduler = new Scheduler()
try {
  scheduler.schedule(plan)
  console.log(await scheduler.runDue({ id: plan.id }))
  console.log(scheduler.status(plan.id))
} finally {
  scheduler.close()
}
```

`getBands` isolates venue errors. `due(plan, processedIndexes, nowMs)` selects checkpoints. `tranche` calculates a candidate size only. Use `Scheduler.runDue` and `Scheduler.cancelOwned` for the journal and guards. ESM writes also require `new Scheduler({ live: true })` and explicit live confirmation on each call.

## SDKs and attribution

This project uses the Siebly SDKs because they make request signing easy, provide TypeScript request and response types, and include reconnect handling in their WebSocket clients. This server uses their REST clients. It leaves SDK broker and referral behavior intact. Local HTTP tests inspect signed requests generated with ephemeral fixtures.

| Venue | npm | GitHub | Observed SDK attribution |
| --- | --- | --- | --- |
| gateio | [gateio-api 1.9.0](https://www.npmjs.com/package/gateio-api) | [source](https://github.com/sieblyio/gateio-api) | `X-Gate-Channel-Id` = `gateapinode` |
| kucoin | [kucoin-api 2.8.1](https://www.npmjs.com/package/kucoin-api) | [source](https://github.com/sieblyio/kucoin-api) | `KC-API-PARTNER` = `NODESDK` and SDK partner signature |
| coinbase | [coinbase-api 1.6.0](https://www.npmjs.com/package/coinbase-api) | [source](https://github.com/sieblyio/coinbase-api) | `cbnode/` user agent and generated `cbnode` client order ID on placement. Cancel body only contains order IDs. |
| hyperliquid | [@siebly/hyperliquid-api 1.2.0](https://www.npmjs.com/package/@siebly/hyperliquid-api) | [source](https://github.com/sieblyio/hyperliquid-api) | `setReferrer` = `SIEBLY`, builder approval when eligible and builder `f=100` when approved |
| kraken | [@siebly/kraken-api 1.3.1](https://www.npmjs.com/package/@siebly/kraken-api) | [source](https://github.com/sieblyio/kraken-api) | `broker` = `AA56 N84G TOOP ELJQ` |
| htx | [@siebly/htx-api 1.2.1](https://www.npmjs.com/package/@siebly/htx-api) | [source](https://github.com/sieblyio/htx-api) | `channel_code` and client order ID prefix `AA8568bd0c` on placement. No channel field on cancellation. |
| binance | [binance 3.9.0](https://www.npmjs.com/package/binance) | [source](https://github.com/sieblyio/binance) | Generated `newClientOrderId` starts `x-C5MUFJUJ` on placement. No such ID on cancellation. |
| bybit | [bybit-api 4.10.2](https://www.npmjs.com/package/bybit-api) | [source](https://github.com/sieblyio/bybit-api) | `x-referer` = `bybitapinode` |
| okx | [okx-api 3.4.0](https://www.npmjs.com/package/okx-api) | [source](https://github.com/sieblyio/okx-api) | `tag` = `159881cb7207BCDE` |
| bitget | [bitget-api 3.4.1](https://www.npmjs.com/package/bitget-api) | [source](https://github.com/sieblyio/bitget-api) | `X-CHANNEL-API-CODE` = `hbnni` |

## Development

```sh
npm ci
npm run typecheck
npm run build
npm run lint
npm test
npm run verify:package
RUN_LIVE_TESTS=1 npm run test:live
```

Offline tests route SDK traffic to a loopback HTTP fixture and reject other socket connections. The live test requires explicit opt-in and runs only public reads and local scheduling in disposable journals. It exits nonzero if any venue fails. Set `DCA_REPORT` to a new filename to save both JSON-RPC transcripts. Package verification requires npm and tar, scans every packed file, installs the archive in isolation and tests the CLI, ESM exports and strict consumer types. No telemetry or postinstall hook.

[MIT license](LICENSE)
