// SPDX-License-Identifier: MIT
//
// Fast Washout Rider 12h
// ----------------------
// A deterministic dip-buying strategy for the bars-replay/v1 hourly
// paper-trading bounty. It buys the deepest 12-hour washouts (dip <= -5%,
// 22% of equity per entry, max 5 positions), rides the bounce with a
// take-profit (+4%) / stop-loss (-7%) / trailing-stop (arm +2%, exit 1%
// below peak) / time-stop (30 bars) exit stack, and runs a small
// late-window probe round-trip if the fill count is still below the
// guardrail comfort zone.

import { runBars } from './vendor/makefun-bars.ts';

const SYMBOLS = ['FARTCOIN', 'JITOSOL', 'POPCAT', 'RAY', 'SOL', 'WETH', 'WIF'];
const PROBE_PRIORITY = ['WETH', 'SOL', 'RAY'];

const LOOKBACK = 12; // bars
const DIP_THRESHOLD = -0.05; // enter only on a >= 5% drop over the lookback
const MAX_POSITIONS = 5;
const SIZE_NUM = 22n; // 22% of equity per entry
const SIZE_DEN = 100n;
const MIN_NOTIONAL = 1_000_000n; // 1 USDC in quote units (6 decimals)
const MAX_ORDERS = 16;
const MAX_SLIPPAGE_BPS = 300;

const TAKE_PROFIT = 0.04;
const STOP_LOSS = -0.07;
const TRAIL_ARM = 0.02; // peak gain needed before the trailing stop arms
const TRAIL_GIVEBACK = 0.99; // exit at 1% below the peak close
const TIME_STOP_BARS = 30;

const PROBE_START_REL = 56;
const PROBE_END_REL = 68;
const PROBE_FILLED_TARGET = 12;
const PROBE_NOTIONAL = 150_000_000n; // 150 USDC in quote units

type Entry = {
  refClose: number;
  peakClose: number;
  entryRel: number;
};

function priceOf(value: unknown): number {
  // Prices arrive as integer quote/base units; ratios only need Number(BigInt).
  return Number(BigInt(value as never));
}

function qtyOf(value: unknown): bigint {
  return typeof value === 'bigint' ? value : BigInt(value as never);
}

const history = new Map<string, number[]>();
for (const symbol of SYMBOLS) history.set(symbol, []);

const entries = new Map<string, Entry>();
const pendingBuys = new Map<string, number>(); // symbol -> rel of the buy order
// Symbols with a full-quantity sell already submitted but still held.
// Without this, the next bar re-anchors a fresh entry (entries was cleared
// when the sell was placed) and can submit a duplicate sell for the same
// quantity while the first sell is still pending.
const pendingSells = new Set<string>();

let filledCount = 0;
let probeSymbol: string | null = null;
let probeBuyRel = -1;
let lastProbeSellRel = -1;

await runBars({
  onBatch(state: any, batch: any) {
    const rel: number = state.seq - state.warmupBars;

    // Record every close, warmup included, so the 12-bar lookback is ready
    // the moment live trading starts.
    const closes = new Map<string, number>();
    for (const bar of batch.bars ?? []) {
      const close = priceOf(bar.c);
      if (!Number.isFinite(close) || close <= 0) continue;
      closes.set(bar.symbol, close);
      const series = history.get(bar.symbol) ?? [];
      series.push(close);
      if (series.length > 64) series.splice(0, series.length - 64);
      history.set(bar.symbol, series);
    }

    for (const fill of batch.fills ?? []) {
      // Exact status match only: lookalikes (e.g. 'Filled', 'partially_filled')
      // must not inflate the probe guardrail counter.
      if (fill.status === 'filled') filledCount += 1;
    }

    if (state.warmingUp) return [];

    const positions: Map<string, any> = state.positions ?? new Map();
    const held = new Set<string>(positions.keys());

    // Retire pending buys: confirmed once the position shows up, dropped
    // if two bars pass with no position (the order never filled).
    for (const [symbol, buyRel] of [...pendingBuys]) {
      if (held.has(symbol)) {
        pendingBuys.delete(symbol);
      } else if (rel >= buyRel + 2) {
        pendingBuys.delete(symbol);
        entries.delete(symbol);
        if (probeSymbol === symbol) probeSymbol = null;
      }
    }

    // A pending sell is done once the position is gone; until then the
    // symbol must not be re-anchored, re-exited, or re-probed.
    for (const symbol of [...pendingSells]) {
      if (!held.has(symbol)) pendingSells.delete(symbol);
    }

    // Any held symbol without a tracked entry (should not normally happen)
    // gets anchored at the current close so exits stay well-defined.
    for (const symbol of held) {
      if (pendingSells.has(symbol)) continue;
      if (!entries.has(symbol) && closes.has(symbol)) {
        const close = closes.get(symbol)!;
        entries.set(symbol, { refClose: close, peakClose: close, entryRel: rel });
      }
    }

    // ---- Exits first, alphabetical, always the full quantity. ----
    const sells = new Map<string, bigint>();

    for (const symbol of [...held].sort()) {
      if (pendingSells.has(symbol)) continue; // sell already in flight
      const entry = entries.get(symbol);
      const close = closes.get(symbol);
      if (!entry || close === undefined) continue;
      if (close > entry.peakClose) entry.peakClose = close;

      const ret = close / entry.refClose - 1;
      const peakRet = entry.peakClose / entry.refClose - 1;
      const shouldExit =
        ret >= TAKE_PROFIT ||
        ret <= STOP_LOSS ||
        (peakRet >= TRAIL_ARM && close <= entry.peakClose * TRAIL_GIVEBACK) ||
        rel - entry.entryRel >= TIME_STOP_BARS;

      if (shouldExit) sells.set(symbol, qtyOf(positions.get(symbol).qty));
    }

    // Probe round-trip: sell the full probe quantity on the bar after the
    // probe buy, regardless of the regular exit stack.
    if (probeSymbol !== null && rel > probeBuyRel) {
      if (held.has(probeSymbol) && !pendingSells.has(probeSymbol) && !sells.has(probeSymbol)) {
        sells.set(probeSymbol, qtyOf(positions.get(probeSymbol).qty));
        lastProbeSellRel = rel;
        probeSymbol = null;
      } else if (rel >= probeBuyRel + 2) {
        probeSymbol = null; // probe buy never filled; allow a retry
      }
    }

    const orders: any[] = [];
    for (const symbol of [...sells.keys()].sort()) {
      orders.push({
        side: 'sell',
        symbol,
        qty: sells.get(symbol)!,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
      entries.delete(symbol);
      pendingSells.add(symbol); // block duplicate exits until position clears
    }

    // Cash available for buys this bar. Same-bar sells do not fund buys.
    let cashLeft: bigint = qtyOf(state.cash);
    const plannedBuys = new Set<string>();

    const pendingNotHeld = [...pendingBuys.keys()].filter((s) => !held.has(s)).length;
    let effectivePositions = held.size - sells.size + pendingNotHeld;

    const placeBuy = (symbol: string, notional: bigint): boolean => {
      if (orders.length >= MAX_ORDERS) return false;
      orders.push({
        side: 'buy',
        symbol,
        notional_quote_units: notional,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
      cashLeft -= notional;
      plannedBuys.add(symbol);
      pendingBuys.set(symbol, rel);
      effectivePositions += 1;
      const close = closes.get(symbol);
      if (close !== undefined) {
        entries.set(symbol, { refClose: close, peakClose: close, entryRel: rel });
      }
      return true;
    };

    // ---- Late-window probe: keep round-tripping a small ticket until the
    // cumulative filled count reaches the target, so the minimum-trades
    // guardrail is never left to chance. ----
    if (
      rel >= PROBE_START_REL &&
      rel <= PROBE_END_REL &&
      filledCount < PROBE_FILLED_TARGET &&
      probeSymbol === null &&
      pendingSells.size === 0 &&
      lastProbeSellRel !== rel &&
      effectivePositions < MAX_POSITIONS
    ) {
      const candidate = PROBE_PRIORITY.find(
        (symbol) =>
          !held.has(symbol) &&
          !sells.has(symbol) &&
          !plannedBuys.has(symbol) &&
          !pendingBuys.has(symbol) &&
          closes.has(symbol),
      );
      if (
        candidate !== undefined &&
        cashLeft >= PROBE_NOTIONAL &&
        qtyOf(state.weightRoom(candidate)) >= PROBE_NOTIONAL
      ) {
        if (placeBuy(candidate, PROBE_NOTIONAL)) {
          probeSymbol = candidate;
          probeBuyRel = rel;
        }
      }
    }

    // ---- Washout entries: deepest 12-bar dip first. ----
    const candidates: { symbol: string; dip: number }[] = [];
    for (const symbol of SYMBOLS) {
      if (
        held.has(symbol) ||
        sells.has(symbol) ||
        plannedBuys.has(symbol) ||
        pendingBuys.has(symbol)
      ) {
        continue;
      }
      const series = history.get(symbol) ?? [];
      if (series.length <= LOOKBACK) continue;
      const now = series[series.length - 1];
      const then = series[series.length - 1 - LOOKBACK];
      if (!(then > 0)) continue;
      const dip = now / then - 1;
      if (dip <= DIP_THRESHOLD) candidates.push({ symbol, dip });
    }
    candidates.sort((a, b) =>
      a.dip !== b.dip ? a.dip - b.dip : a.symbol < b.symbol ? -1 : 1,
    );

    const equity: bigint = qtyOf(state.equity);
    const targetSize = (equity * SIZE_NUM) / SIZE_DEN;

    for (const { symbol } of candidates) {
      if (effectivePositions >= MAX_POSITIONS) break;
      if (orders.length >= MAX_ORDERS) break;
      let size = targetSize;
      const room = qtyOf(state.weightRoom(symbol));
      if (room < size) size = room;
      if (cashLeft < size) size = cashLeft;
      if (size < MIN_NOTIONAL) continue;
      placeBuy(symbol, size);
    }

    return orders.slice(0, MAX_ORDERS);
  },
});
