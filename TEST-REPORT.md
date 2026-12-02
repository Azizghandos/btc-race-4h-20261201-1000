# Test report — `btc-race-4h-20261201-1000` entry

## Final dev-grade result (kit local harness, 1,440-bar dev window)

| Metric | Value | Requirement |
| --- | --- | --- |
| Net PnL | **+$1.50** | > $0 (aim > $5) |
| Trades (total) | **316** | ≥ 20 per 240-bar race window |
| Trades per 240-bar chunk | **38 / 41 / 41 / 82 / 65 / 49** | ≥ 20 each |
| Trades, min over all 240-bar windows at 30-bar offsets | **24** (median 47) | ≥ 20 |
| Trades, min over all 240-bar windows at 1-bar offsets | **22** | ≥ 20 |
| Max drawdown | **2.52%** | ≤ 25% |
| Fees paid | $12.84 | — |
| Rejected orders | 0 of 316 sent | — |
| Sharpe | 0.0022 | — |
| Harness runs | 2 independent `grade-local` runs of the final code with identical performance numbers | — |

## Harness command

Run from the kit directory
(`kit/btc-race-4h-20261201-1000-kit/`):

```sh
node cli/makefun.mjs grade-local --kit . \
  --bot /home/hatch/workspace/makefun/btc-race-4h-20261201-1000/entry \
  --driver process --json
```

Harness: `harness@68784354d5b5286f07999c2bc98391f44d6e1c96692e29250a6a08fd9703f548`,
scorer `scorer@4e30ec5fea11a680ff1fc5d0b8beba22530273036163a8622acf417e17e30461`,
Node v24.22.1, seed `15235762826471294754`, dataset
`eba532f5b7d2f91ad3f9389ab467f87a9d6c3f495d01ce80072c29081f10b922`.
Status: `finished`, valid, no error.
result_sha256: `cfb7f331334f726a59fdc60cc6d79dfc32297ee02a79dfe0e96e4a8e8ef8a90f`.

Trade counts per window were read from the harness action log
(`grade-local --save`), counting orders sent per decision bar — 0 orders
were rejected, so orders sent = filled trades.

## Strategy (final parameters)

- $250 core, always held; $100 tranches; max position $1,000.
- Ridge grid: ridge ratchets up to the highest close while no grid tranche
  is open; one $100 tranche per 8 bps below the ridge; sell highest-gain
  tranche when the position exceeds the target; grid take-profit +20 bps;
  grid tranche older than 180 bars is sold at market.
- Trend gate: grid buys only when EMA(5) > EMA(13).
- Pace keeper: 1 filled trade per 12 bars over a trailing 240-bar window,
  fires when behind by > 1; buys on a 4 bps dip below the 10-bar high;
  exits at +12 / −25 bps or after 45 bars.

## Tuning history (all numbers from the kit's local harness)

| Variant | PnL | Min 240-bar window (@1 offsets) | Verdict |
| --- | --- | --- | --- |
| v1: core $250, grid $750, step 8, pace 1/8, no max-age exit | +$7.69 | **0** | fails guardrail: position deadlocks nearly full ~290 bps below the ridge (gap to target < $100, no tranche in profit), 0 trades in chunk 2 (bars 480–719) |
| v2: + max-age 90, grid buy overshoots target | −$25.10 | 66 | overshoot buys are sold straight back: 1-bar round trips, 748 trades |
| v3: max-age 90, grid $500, buys capped at gap | −$0.86 | 22 | guardrail passes, PnL negative |
| v4: core $300, grid $700, max-age 120, pace 1/10 | −$2.92 | 33 | more churn, worse PnL |
| v5: v1 params + max-age 180 | +$1.24 | 22 | passes both gates |
| v6: max-age 240 | +$0.92 | 23 | slightly worse PnL than v5 |
| v7 (= final): v5 + pace 1/12 | **+$1.50** | **22** | chosen: best PnL with a safe trade count |
| v8: v7 + pace take-profit 20 bps | +$1.50 | 22 | byte-identical result to v7; reverted to TP 12 |

The final choice trades PnL for trade-count safety: its minimum over
*all* 240-bar windows is 22 (median 47), so the guardrail holds wherever
the race window starts, not just on the aligned chunks. The v1 number
(+$7.69) is not achievable together with the guardrail on this window:
every variant that fixes the chunk-2 deadlock pays for the forced
turnover in fees and exit losses.

## How the numbers were verified

The kit's local harness is the authority. A small protocol runner
(`/tmp/pace-check.mjs`, not part of the submission) that speaks
`agent-fun/bars-replay/v1` to the bot and applies the RULES fill model
reproduced the stuck-state diagnosis (chunk 2, 0 trades) and the trade
distribution shape, but not the exact PnL (its sell-fill rounding differs
from the harness's), so all reported numbers are the harness's own.

## Known limitations

- **PnL is below the $5 ideal** (+$1.50). The dev window's profit is
  concentrated in the rally chunks; the flat/sideways chunks cost churn.
  There is no real 1-minute edge in this data (per-bar std ~7.5 bps,
  lag-1 autocorrelation ~0.11), so the bot's edge is the ridge grid
  capturing drift and recoveries; a race window without a rally will
  plausibly score near zero or slightly negative.
- **The race window is unseen.** The trade-count guardrail was checked on
  every 240-bar window of the dev data (min 22), which is the best
  available proxy; a materially different regime (e.g. a much longer flat
  stretch) could still dip under 20.
- The dev window itself trends up +290 bps overall, so the dev PnL is
  flattered by the $250 core riding the drift.
