# Volatility-adjusted DCA envelope v0.1.0

## Goal
Provide a typed ESM library, CLI and MCP service for keyless analysis and guarded, scheduled limit buys on ten venues.

## Decisions
Use daily candles, a rolling mean, ATR and log-return volatility. Skip expensive checkpoints and increase the budget share with peak drawdown. Use decimal rounding and venue metadata. Each schedule targets one market and processes one checkpoint at a time. Store immutable plans and reservations in SQLite. Retain exposure on uncertain outcomes. Use SDK signing and default attribution only. Require startup opt-in and explicit confirmation for private actions. Default to local stdio or loopback HTTP.

## Acceptance
Public failures are isolated. A restart cannot duplicate a reservation. Budget, tranche, hourly, daily and outstanding limits hold under concurrency and partial outcomes. Only matching credentials can cancel journaled orders. All six tools have strict schemas. The package includes declarations, runnable examples and fee disclosures.

## Test plan
Exercise math, journal races and failures, CLI, ESM, local HTTP SDK fixtures including signed attribution, and both spawned MCP transports offline. Run gated public sessions separately and record actual results. Check types, lint, build and an isolated tarball consumer.

## Execution details
Support BTC and ETH spot, including UBTC and UETH on Hyperliquid. Bind each live confirmation to a zero-based checkpoint. Multiple legs require separate confirmations and share one journal. A later leg failure cannot undo an earlier reservation. Retain the entire submitted notional even after a partial fill or cancellation. Refresh known order IDs for matching credentials during confirmed buys and release slots only on a terminal response. Test a disconnect between legs and each SDK's status lookup.
