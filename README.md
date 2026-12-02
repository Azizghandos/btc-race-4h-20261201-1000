# Ridge Runner — btc-race-4h-20261201-1000

[![competition](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/Azizghandos/btc-race-4h-20261201-1000/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/Azizghandos/btc-race-4h-20261201-1000/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)

A long-only cbBTC scalper for 1-minute bars in the make.fun
`btc-race-4h-20261201-1000` race ($100, 50 paid places, 4-hour race window).

## Strategy

- **Core ($250):** bought on the first tradable bar and held for the drift.
- **Ridge grid:** a ridge line ratchets up to the highest close seen while
  no grid lot is open; every 8 bps the close sits below the ridge, one more
  $100 lot is wanted (up to $1,000 total). Lots are sold highest-gain first
  on the recovery, or at +20 bps over their fill. A grid lot older than
  180 bars is sold at market, so the position can never deadlock full and
  tradeless for a whole 240-bar window.
- **Trend gate:** grid buys only when EMA(5) is above EMA(13) — dip-buying
  into a falling market is what loses money on this data.
- **Pace keeper:** guarantees the 20-trade guardrail. It watches filled
  trades over the trailing 240 bars and, when the count trails a pace of
  1 trade per 12 bars by more than 1, buys one $100 lot on a 4 bps dip below
  the 10-bar high and exits at +12 bps, −25 bps, or after 45 bars.

One order per reply, buys of exactly $100 (the minimum notional), no shorts,
no leverage, no network, no wall clock, no randomness — every reply is a
pure function of the bars seen so far, so two runs agree.

## Layout

- `main.ts` — the bot (Node 22, erasable TypeScript, `agent-fun/bars-replay/v1`).
- `vendor/makefun-bars.ts` — byte-identical copy of the kit's SDK shim.
- `TEST-REPORT.md` — local grade results on the published dev window.
- `LICENSE` — MIT.

## Local grade

From the kit directory:

```sh
node cli/makefun.mjs grade-local --kit . \
  --bot /home/hatch/workspace/makefun/btc-race-4h-20261201-1000/entry \
  --driver process --json
```
