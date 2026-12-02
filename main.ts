// Ridge Runner — a long-only cbBTC scalper for 1-minute bars.
//
// The bot speaks agent-fun/bars-replay/v1 through the vendored shim: the
// harness sends hello once, then one batch per bar, and each reply carries
// the orders decided on that bar (at most one order per reply here). Fills
// land at the next bar's open, so every decision is made on closed bars
// only — there is no way to react inside a bar, and no need to.
//
// Why this shape, from the dev window's own numbers (1,440 bars):
//   * Per-bar moves are small (~7.5 bps std) against a ~26 bps round-trip
//     cost at $100 size, so single-bar noise never pays. Profit has to
//     come from riding multi-bar drift and from buying dips that recover.
//   * The window drifts up overall (+290 bps) with two strong rally
//     chunks, so the bot keeps a permanent core position for the drift and
//     adds tranches on dips below a rising ridge line.
//   * Dip-buying into a falling market is what loses money, so grid buys
//     are gated on a fast EMA sitting above a slow EMA.
//
// Design (three sleeves, one position, one order per reply):
//   1. Core: $250 of cbBTC bought on the first tradable bar and held.
//   2. Ridge grid: a ridge line that ratchets up to the highest close seen
//      while no grid tranche is open. Every 8 bps the close sits below the
//      ridge, one more $100 tranche is wanted (up to $750 total). When
//      the price climbs back, tranches are sold highest-gain first, and any
//      grid tranche that reaches +20 bps is sold on its own. A grid tranche
//      older than 180 bars is sold at market whatever its gain: without this
//      the bot can deadlock with a nearly full position and no trade for
//      hundreds of bars (the gap to the wanted size shrinks below one lot,
//      and no tranche is in profit), which would fail the 20-trade guardrail.
//   3. Pace keeper: guarantees the 20-trade guardrail. It watches filled
//      trades over the trailing 240 bars; when the count trails a pace of
//      1 trade per 8 bars by more than 1, it buys one $100 tranche on a
//      4 bps dip below the 10-bar high and exits at +12 bps, -25 bps, or
//      after 45 bars. It only fires while behind pace, so its churn is
//      paid only where the guardrail needs it.
//
// Determinism: no network, no wall clock (time comes only from the bar),
// no randomness — every reply is a pure function of the bars seen so far,
// so two runs produce identical action logs. Money is bigints in quote
// units (1 USDC = 1,000,000); prices are floats only for bps ratios.

import { runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

// --- money: quote units, 1_000_000 = $1 ---
const CORE_NOTIONAL = 250_000_000n; // $250 core, always held
const LOT = 100_000_000n; // $100 per tranche (the minimum notional)
const GRID_HEADROOM = 750_000_000n; // grid sleeve above the core (total $1,000)
const POSITION_CAP = 1_000_000_000n; // $1,000: never hold more

// --- ridge grid ---
const RIDGE_STEP_BPS = 8; // one $100 lot per 8 bps below the ridge
const GRID_TAKE_BPS = 20; // sell a grid lot at +20 bps over its fill
const GRID_MAX_AGE = 180; // bars: a grid lot that old is sold at market, win or lose
const FAST_LEN = 5; // EMA lengths for the trend gate on grid buys
const SLOW_LEN = 13;
const MAX_SLIP_BPS = 100; // 1% past the close; fills move ~0.3%

// --- pace keeper ---
const PACE_PER_BARS = 12; // target: 1 filled trade per 12 bars
const PACE_LOOKBACK = 240; // trailing window the pace is measured over
const PACE_DEFICIT = 1; // fire when behind pace by more than 1 trade
const PACE_DIP_BPS = 4; // buy 4 bps below the 10-bar high
const PACE_TAKE_BPS = 12;
const PACE_STOP_BPS = 25;
const PACE_MAX_AGE = 45; // bars, then exit at market
const PACE_HIGH_SPAN = 10;

interface Lot {
  qty: bigint;
  fillPrice: number; // fill price (raw price units, as a float)
  sleeve: 'grid' | 'pace';
  filledBar: number; // processed-bar index at which the lot was filled
}

interface Outstanding {
  side: 'buy' | 'sell';
  sleeve: 'core' | 'grid' | 'pace';
  fillPrice: number; // decision close — replaced by the fill price on fill
  qty: bigint; // for sells: the qty the order carries
  decidedBar: number;
}

// --- strategy state, derived only from the bars seen so far ---
let closes: number[] = [];
let fastEma: number | null = null;
let slowEma: number | null = null;
let ridge: number | null = null;
let coreHeld: bigint | null = null;
let lots: Lot[] = [];
let outstanding = new Map<string, Outstanding>();
let filledAt: number[] = []; // processed-bar indexes of filled trades

function bpsGap(ref: number, price: number): number {
  return ((ref - price) * 10000) / ref;
}

function gainBps(entry: number, price: number): number {
  return ((price - entry) * 10000) / entry;
}

function hasOutstanding(sleeve: 'core' | 'grid' | 'pace'): boolean {
  for (const o of outstanding.values()) if (o.sleeve === sleeve) return true;
  return false;
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    // Step 1 — fold in this batch's fills. They confirm (or reject) the
    // orders sent on the previous batch, and the pace keeper counts only
    // filled trades. A fill is recorded at its decision bar.
    const decisionBar = Math.max(0, closes.length - 1);
    for (const fill of batch.fills) {
      const o = outstanding.get(fill.client_id);
      if (o === undefined) continue;
      outstanding.delete(fill.client_id);
      if (fill.status !== 'filled') continue; // rejected: nothing changes
      filledAt.push(decisionBar);
      if (fill.side === 'buy') {
        const qty = BigInt(fill.qty);
        const price = Number(fill.price);
        if (o.sleeve === 'core') {
          coreHeld = qty;
        } else {
          lots.push({ qty, fillPrice: price, sleeve: o.sleeve, filledBar: o.decidedBar });
        }
      } else {
        // A sell removes the lot it was sent for (matched by fill price);
        // fall back to the highest-gain lot if that one is already gone.
        const at = lots.findIndex((l) => l.fillPrice === o.fillPrice);
        if (at >= 0) {
          lots.splice(at, 1);
        } else if (lots.length > 0) {
          let best = 0;
          for (let i = 1; i < lots.length; i++) {
            if (gainBps(lots[i]!.fillPrice, Number(fill.price)) > gainBps(lots[best]!.fillPrice, Number(fill.price))) best = i;
          }
          lots.splice(best, 1);
        }
      }
    }

    // Reconcile the lot list with the authoritative position: a sell can
    // eat a little into another lot's quantity (minimum-notional top-ups),
    // so if what sits above the core (excluding pace lots) is worth less
    // than a quarter lot, the grid lots are gone.
    {
      const heldNow = state.positions.get(SYMBOL);
      const qtyNow = heldNow === undefined ? 0n : heldNow.qty;
      if (qtyNow === 0n) {
        lots = [];
        coreHeld = null;
      } else if (coreHeld !== null) {
        let paceQty = 0n;
        for (const l of lots) if (l.sleeve === 'pace') paceQty += l.qty;
        const gridQty = qtyNow - coreHeld - paceQty;
        if (gridQty <= 0n || state.value(SYMBOL, gridQty) < 25_000_000n) {
          lots = lots.filter((l) => l.sleeve === 'pace');
        }
      }
    }

    // Step 2 — fresh bar? A batch without this symbol's bar is a gap:
    // no new information, no decision.
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined) return [];
    const close = Number(bar.c);
    closes.push(close);
    const idx = closes.length - 1;

    // EMAs, seeded at the first close, textbook smoothing.
    const fastK = 2 / (FAST_LEN + 1);
    const slowK = 2 / (SLOW_LEN + 1);
    fastEma = fastEma === null ? close : close * fastK + fastEma * (1 - fastK);
    slowEma = slowEma === null ? close : close * slowK + slowEma * (1 - slowK);

    if (state.warmingUp) return [];

    const held = state.positions.get(SYMBOL);
    const heldQty = held === undefined ? 0n : held.qty;
    const positionValue = state.value(SYMBOL, heldQty);
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);

    // Step 3 — the core: buy it once, on the first tradable bar. If the
    // order is rejected, coreHeld stays null and the next bar retries.
    if (coreHeld === null && !hasOutstanding('core')) {
      const spend = CORE_NOTIONAL < state.cash ? CORE_NOTIONAL : state.cash;
      if (spend >= minNotional) {
        const id = state.clientId();
        outstanding.set(id, { side: 'buy', sleeve: 'core', fillPrice: close, qty: 0n, decidedBar: idx });
        return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: spend, max_slippage_bps: MAX_SLIP_BPS, client_id: id }];
      }
      return [];
    }

    // Step 4 — ridge: the highest close while no grid lot is open. It only
    // ever moves up, so a recovery always sells into a profit.
    const gridOpen = lots.some((l) => l.sleeve === 'grid');
    if (!gridOpen && close > (ridge ?? -Infinity)) ridge = close;
    if (ridge === null) ridge = close;
    const stepsDown = Math.max(0, Math.floor(bpsGap(ridge, close) / RIDGE_STEP_BPS));
    const wanted = CORE_NOTIONAL + BigInt(Math.min(stepsDown, Number(GRID_HEADROOM / LOT))) * LOT;

    // Sizing helpers (quote units, bigints).
    const qtyForNotional = (value: bigint): bigint => {
      const spec = state.symbols.get(SYMBOL)!;
      const price = BigInt(bar.c);
      return (value * 10n ** BigInt(spec.qty_scale + spec.price_scale)) / (price * 10n ** BigInt(state.hello.capital.quote_scale));
    };
    const sellQtyFor = (lot: Lot): bigint => {
      // The lot's own qty, topped up to the minimum notional when the
      // price has fallen since it was bought (a $100 buy can be worth
      // <$100 at the close, and then the harness would reject the sell).
      // The top-up carries a 1% buffer: the fill lands a little below the
      // close (slippage + impact), and integer division floors the top-up
      // a hair under the minimum — without the buffer the sell is refused
      // and the lot strands, blocking its slot for hundreds of bars.
      let q = lot.qty;
      if (state.value(SYMBOL, q) < minNotional) q = (qtyForNotional(minNotional) * 101n) / 100n;
      if (q > heldQty) q = heldQty;
      return q;
    };

    const placeBuy = (sleeve: 'grid' | 'pace', cap: bigint): OrderInput | null => {
      const room = state.weightRoom(SYMBOL);
      let spend = LOT;
      if (cap < spend) spend = cap;
      if (room < spend) spend = room;
      if (state.cash < spend) spend = state.cash;
      if (spend < minNotional) return null;
      const id = state.clientId();
      outstanding.set(id, { side: 'buy', sleeve, fillPrice: close, qty: 0n, decidedBar: idx });
      return { side: 'buy', symbol: SYMBOL, notional_quote_units: spend, max_slippage_bps: MAX_SLIP_BPS, client_id: id };
    };
    const placeSell = (lot: Lot): OrderInput | null => {
      const q = sellQtyFor(lot);
      if (q <= 0n) return null;
      if (state.value(SYMBOL, q) < minNotional && q < heldQty) return null; // cannot sell dust; wait
      const id = state.clientId();
      outstanding.set(id, { side: 'sell', sleeve: lot.sleeve, fillPrice: lot.fillPrice, qty: q, decidedBar: idx });
      return { side: 'sell', symbol: SYMBOL, qty: q, max_slippage_bps: MAX_SLIP_BPS, client_id: id };
    };
    const bestGainLot = (sleeve: 'grid' | 'pace' | null): number => {
      let best = -1;
      let bestGain = -Infinity;
      for (let i = 0; i < lots.length; i++) {
        const l = lots[i]!;
        if (sleeve !== null && l.sleeve !== sleeve) continue;
        const g = gainBps(l.fillPrice, close);
        if (g > bestGain) { bestGain = g; best = i; }
      }
      return best;
    };

    // Step 5 — grid sell: position above target, sell the highest-gain lot.
    if (lots.length > 0 && positionValue > wanted) {
      const best = bestGainLot(null);
      if (best >= 0) {
        const order = placeSell(lots[best]!);
        if (order !== null) return [order];
      }
    }

    // Step 5b — grid take-profit: any grid lot at +GRID_TAKE_BPS goes out.
    {
      const best = bestGainLot('grid');
      if (best >= 0 && gainBps(lots[best]!.fillPrice, close) >= GRID_TAKE_BPS) {
        const order = placeSell(lots[best]!);
        if (order !== null) return [order];
      }
    }

    // Step 5c — grid max-age exit: the oldest grid lot goes out at market
    // once it is GRID_MAX_AGE bars old. Without this the bot can deadlock
    // with a nearly full position: the gap to the wanted size shrinks below
    // one $100 lot (so no buy can close it), no lot is in profit (so no
    // take-profit fires), and no trade happens for hundreds of bars — which
    // is exactly how a 240-bar window ends with 0 trades. The age exit
    // bounds every drought: a lot always turns over within 180 bars, frees
    // its cash, and counts as a trade.
    {
      let oldest = -1;
      for (let i = 0; i < lots.length; i++) {
        const l = lots[i]!;
        if (l.sleeve !== 'grid') continue;
        if (oldest < 0 || l.filledBar < lots[oldest]!.filledBar) oldest = i;
      }
      if (oldest >= 0 && idx - lots[oldest]!.filledBar >= GRID_MAX_AGE) {
        const order = placeSell(lots[oldest]!);
        if (order !== null) return [order];
      }
    }

    // Step 6 — pace sell: a pace lot exits at +12 / -25 bps or after 45 bars.
    const paceLot = lots.find((l) => l.sleeve === 'pace');
    if (paceLot !== undefined) {
      const g = gainBps(paceLot.fillPrice, close);
      if (g >= PACE_TAKE_BPS || g <= -PACE_STOP_BPS || idx - paceLot.filledBar >= PACE_MAX_AGE) {
        const order = placeSell(paceLot);
        if (order !== null) return [order];
      }
    }

    // Step 7 — grid buy: below target and the short trend points up. The
    // buy is capped at the gap to the target, so the position never
    // overshoots it: an overshooting buy is sold straight back by the
    // grid-sell rule on the next bar, a 1-bar round trip that only pays
    // fees. (The gap can shrink below one lot and stall buys — that stall
    // is what the max-age exit in step 5c breaks, by freeing a whole lot.)
    const trendUp = idx >= SLOW_LEN && fastEma! > slowEma!;
    if (positionValue < wanted && trendUp) {
      const order = placeBuy('grid', wanted - positionValue);
      if (order !== null) return [order];
    }

    // Step 8 — pace buy: only when behind pace, no pace lot open, on a dip.
    while (filledAt.length > 0 && filledAt[0]! <= idx - PACE_LOOKBACK) filledAt.shift();
    const barsSeen = Math.min(idx + 1, PACE_LOOKBACK);
    const behindPace = barsSeen / PACE_PER_BARS - filledAt.length > PACE_DEFICIT;
    if (behindPace && paceLot === undefined && positionValue + LOT <= POSITION_CAP && idx >= PACE_HIGH_SPAN) {
      let recentHigh = -Infinity;
      for (let i = idx - PACE_HIGH_SPAN + 1; i <= idx; i++) if (closes[i]! > recentHigh) recentHigh = closes[i]!;
      if (bpsGap(recentHigh, close) >= PACE_DIP_BPS) {
        const order = placeBuy('pace', POSITION_CAP - positionValue);
        if (order !== null) return [order];
      }
    }

    return [];
  },
});
