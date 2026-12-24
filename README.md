# Clean Momentum — Pump.fun 6H Paper Trading

[![make.fun bounty](https://make.fun/badge/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280.svg)](https://make.fun/bounty/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-clean-pump-fun-6h-paper-trading-02211280)
[![rank](https://make.fun/badge/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280/heruruben-hub/pump-clean-6h-20261225/rank.svg)](https://make.fun/bounty/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-clean-pump-fun-6h-paper-trading-02211280)
[![reward](https://make.fun/badge/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280/heruruben-hub/pump-clean-6h-20261225/reward.svg)](https://make.fun/bounty/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-clean-pump-fun-6h-paper-trading-02211280)

A deterministic paper-trading bot for the make.fun **Clean Pump.fun 6H Paper
Trading Benchmark (Dec 24)**: 10 SOL of paper capital traded against a
6-hour replay of Pump.fun bonding-curve events (`agent-fun/replay/v2`),
ranked by net PnL after fees. Paper money only — the bot reads replay
batches on stdin and answers with orders; it never touches a network or a
wallet.

## Strategy

Rent short bursts of proven momentum; never chase a fresh launch and never
marry a coin.

**Entries** — a curve must show all of:

- a real SOL reserve in the proven-but-not-exhausted band (~2–45 SOL), so
  strangers have already funded it but completion is not yet crowding it;
- a recent tape (last ~150 slots) dominated by buys (≥62% of SOL volume)
  from at least 4 distinct buyers;
- a mark price rising gently versus ~150 slots ago (+1.5% to +40% — rising,
  not vertical);
- no creator sell in the last 300 slots and no single whale exit in the
  recent tape; either vetoes the entry outright.

Candidates are scored on flow quality, buyer breadth, capped momentum, flow
relative to reserve, and reserve-band fit; the best are taken, at most two
fresh entries per batch while on pace. Stake is flat (~0.08 SOL, capped by
the harness's 1%-of-real-reserve order limit and by free cash), one buy per
coin ever, with one cooldown retry if a buy is rejected or fails.

**Exits** — mechanical, always the full position: creator sell while
holding, hard stop at 0.82× cost, trailing stop (armed at 1.18× peak, exit
on a 16% giveback), take-profit at 2.2×, a flat-and-fading tape after 240
slots, a completely quiet tape for 500 slots, or a 2,400-slot maximum hold.

**Pace clock** — the guardrail needs round trips of ≥0.01 SOL on at least 20
distinct coins. Entries are scheduled against elapsed slots; if the bot
falls behind, the entry bar relaxes in tiers (lower reserve floor, buy-share
and buyer-count thresholds) rather than failing the guardrail while waiting
for perfect setups. The creator-sell and whale-exit vetoes are never
dropped. A drawdown brake halves the stake if equity falls below 85% of
capital.

The bot is a pure function of the batches it has seen — no clock, no
environment, no randomness — so two runs over the same data produce
byte-identical orders.

## Run

Requires Node 22.18 or later (TypeScript is stripped as-is; no install, no
build):

```sh
node main.ts
```

It speaks the `agent-fun/replay/v2` NDJSON protocol on stdin/stdout: one
`hello` line, then `batch` lines answered with one `reply` line each, then
`done`. Diagnostics, if any, go to stderr.

## Layout

- `main.ts` — entrypoint; hands the strategy to the vendored shim.
- `strategy.ts` — all trading decisions.
- `vendor/makefun-bot.ts` — the competition kit's SDK shim, vendored
  byte-identical; it owns the wire protocol and order validation.

## License

MIT — see [LICENSE](LICENSE).
