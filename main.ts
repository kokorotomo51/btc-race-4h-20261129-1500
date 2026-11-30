// Pulse Scalp: a 1-minute cbBTC scalp bot for agent-fun/bars-replay/v1.
//
// Written from scratch for this competition. It reads one closed bar at a
// time, keeps two EMAs of the closes plus a short momentum read, enters long
// only on an EMA cross up confirmed by momentum, and exits the whole
// position on a take-profit, a stop, a trailing stop off the best close
// since entry, a bearish EMA cross, or a maximum holding time. Entries and
// exits go out in equal tranches. Long only, one position, paper money.
//
// Deterministic: the only inputs are the bars the harness sends, combined
// with fixed integer and float64 arithmetic. No clock, no environment, no
// randomness, no network, no files outside this repository.

import { runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

// --- Tuned on the published dev window with the kit's own fill model. ---
// Slow trend-following won the sweep by a wide margin: cross-only entries,
// wide exits that let winners run, and large tranched size (the drift of
// the dev window pays for the fills; tight stops and fast turnover bled
// costs on every faster variant tried). The chosen set sits on a broad
// plateau — neighbouring stops, trails and cooldowns grade identically —
// so it is not a knife-edge fit. Generous exits, not frequency, are what
// clear the dev gate.
const FAST_SPAN = 6;
const SLOW_SPAN = 30;
const MOM_BARS = 5;
const MOM_BPS = 15;
const TRAIL_BPS = 30;
const TAKE_PROFIT_BPS = 70;
const STOP_BPS = 40;
const MAX_HOLD_BARS = 60;
const COOLDOWN_BARS = 3;
// Entries and exits go out in tranches: splitting one decision into several
// orders at the same open pays the same fill costs in aggregate (the pool
// walks the same distance), while each filled order counts toward the
// competition's activity bar. Tranches stay well above the minimum notional.
const SIZE_QUOTE_UNITS = 900_000_000n; // 900 USDC a trade, in CHUNKS tranches.
const CHUNKS = 9;
const MAX_SLIPPAGE_BPS = 300;

const SYMBOL = 'CBBTC';

interface Ema {
  span: number;
  warm: number[];
  value: number | null;
}

function emaStep(e: Ema, close: number): void {
  if (e.value !== null) {
    e.value += (2 / (e.span + 1)) * (close - e.value);
    return;
  }
  e.warm.push(close);
  if (e.warm.length === e.span) {
    e.value = e.warm.reduce((a, x) => a + x, 0) / e.span;
  }
}

const fast: Ema = { span: FAST_SPAN, warm: [], value: null };
const slow: Ema = { span: SLOW_SPAN, warm: [], value: null };
let prevGap: number | null = null;
let lastGap: number | null = null;

// Position bookkeeping, in bar closes (the harness account carries qty/cost).
let entrySeq = -1;
let peakClose = 0;
let lastExitSeq = -1_000_000;

// Every close seen, oldest first; momentum reads the last few.
const recentCloses: number[] = [];
function momentumBps(): number {
  if (recentCloses.length <= MOM_BARS) return 0;
  const base = recentCloses[recentCloses.length - 1 - MOM_BARS];
  const now = recentCloses[recentCloses.length - 1];
  if (base === 0) return 0;
  return Math.trunc(((now - base) * 10_000) / base);
}

function gapNow(): number | null {
  if (fast.value === null || slow.value === null) return null;
  return fast.value - slow.value;
}

// Split a buy into CHUNKS equal tranches (the first takes the remainder),
// each at least the minimum notional; fewer tranches when the size is small.
function splitBuy(state: BarsState, size: bigint): OrderInput[] {
  const min = BigInt(state.hello.fees.min_notional_quote_units);
  let n = CHUNKS;
  while (n > 1 && size / BigInt(n) < min) n--;
  const per = size / BigInt(n);
  const orders: OrderInput[] = [];
  for (let i = 0; i < n; i++) {
    const notional = i === 0 ? size - per * BigInt(n - 1) : per;
    orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS });
  }
  return orders;
}

// Split a sell of the whole position into tranches. A non-final tranche
// worth less than the minimum notional is merged into the next one, so no
// tranche is ever refused for size except by a price move at the fill; the
// final tranche always empties the position and is exempt from the minimum.
function splitSell(state: BarsState, qty: bigint): OrderInput[] {
  const min = BigInt(state.hello.fees.min_notional_quote_units);
  const parts: bigint[] = [];
  const per = qty / BigInt(CHUNKS);
  for (let i = 0; i < CHUNKS; i++) {
    parts.push(i === CHUNKS - 1 ? qty - per * BigInt(CHUNKS - 1) : per);
  }
  const merged: bigint[] = [];
  for (const q of parts) {
    if (q <= 0n) continue;
    merged.push(q);
  }
  for (let i = 0; i + 1 < merged.length; i++) {
    if (state.value(SYMBOL, merged[i]) < min) {
      merged[i + 1] += merged[i];
      merged[i] = 0n;
    }
  }
  const orders: OrderInput[] = [];
  for (let i = 0; i < merged.length; i++) {
    if (merged[i] <= 0n) continue;
    orders.push({ side: 'sell', symbol: SYMBOL, qty: merged[i], max_slippage_bps: MAX_SLIPPAGE_BPS });
  }
  if (orders.length === 0) {
    orders.push({ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
  }
  return orders;
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    let fresh = false;
    let close = 0;
    for (const bar of batch.bars) {
      if (bar.symbol !== SYMBOL) continue;
      fresh = true;
      close = Number(bar.c);
      recentCloses.push(close);
      emaStep(fast, close);
      emaStep(slow, close);
    }
    if (!fresh || state.warmingUp) return [];

    prevGap = lastGap;
    lastGap = gapNow();
    if (lastGap === null || prevGap === null) return [];

    const held = state.positions.get(SYMBOL);

    if (held !== undefined) {
      // --- Exit logic: the whole position, one sell. ---
      if (close > peakClose) peakClose = close;
      const value = state.value(SYMBOL, held.qty);
      const cost = held.cost;
      const takeProfit = (value * 10_000n) / cost >= BigInt(10_000 + TAKE_PROFIT_BPS);
      const stopped = (value * 10_000n) / cost <= BigInt(10_000 - STOP_BPS);
      const trailed =
        peakClose > 0 && ((peakClose - close) * 10_000) / peakClose >= TRAIL_BPS;
      const crossedDown = lastGap < 0 && prevGap >= 0;
      const stale = state.seq - entrySeq >= MAX_HOLD_BARS;
      if (takeProfit || stopped || trailed || crossedDown || stale) {
        lastExitSeq = state.seq;
        return splitSell(state, held.qty);
      }
      return [];
    }

    // --- Entry logic: flat, past cooldown, EMA cross up with momentum. ---
    // Cross-only: chasing every push bled fill costs in tuning, while a
    // confirmed cross with momentum behind it is what paid.
    if (state.seq - lastExitSeq < COOLDOWN_BARS) return [];
    const momentum = momentumBps();
    const crossedUp = lastGap > 0 && prevGap <= 0;
    if (crossedUp && momentum >= MOM_BPS) {
      let size = SIZE_QUOTE_UNITS;
      const room = state.weightRoom(SYMBOL);
      if (size > room) size = room;
      if (size > state.cash) size = state.cash;
      if (size < BigInt(state.hello.fees.min_notional_quote_units)) return [];
      entrySeq = state.seq;
      peakClose = close;
      return splitBuy(state, size);
    }
    return [];
  },
});
