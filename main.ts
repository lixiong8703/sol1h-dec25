// Solana 1H bar paper sprint bot (make.fun template solana-bars-1h, bars-forward-72h).
//
// Ranking is net PnL over a 72-hour final window that does not exist yet when
// entries close, and a prize needs net PnL strictly above the buy-and-hold
// baseline (near-100% invested, equal weight across the 7 symbols). Guardrails:
// at least 8 trades and max drawdown <= 25%, or the entry ranks below every
// entry that meets them. So the whole design is exposure management plus cost
// control, not a claim of alpha:
//
//   * Cash is the enemy in a rising window (it loses to buy-and-hold by roughly
//     the market move), so exposure follows market breadth exactly: count how
//     many of the 7 symbols have a positive trend score (k/7) and step total
//     exposure from a 35% floor up to 97% when breadth is full. Breadth >= 3
//     already means 80%+ invested.
//   * With no warm-up history (< 13 bars seen) there is no signal to rank on, so
//     the bot starts with a 60% "core starter" (SOL / WETH / JITOSOL, 20% each,
//     the deepest pools) instead of sitting in cash while it learns.
//   * Selection inside the exposure budget is a volatility-damped momentum score
//     (6h/12h/24h returns), buys issued best-score first, per-name target capped
//     at 23% so price drift between rebalances stays under the 25% weight cap.
//   * Turnover is taxed 10 bps fee + 5 bps slippage + pool price impact on every
//     fill, so rebalancing happens every 5 bars behind a 2.5%-of-equity
//     deadband, selection is mildly sticky, the between-rebalance idle-cash
//     check only ever buys, and any order whose estimated impact exceeds
//     ~60 bps is shrunk to fit that budget.
//   * A drawdown brake (peak equity never resets, resume only on recovery to
//     96% of peak, plus an absolute equity floor) and per-position stop /
//     trailing exits with absolute cooldowns (a cooled-down name is never
//     backfilled into the target set) protect the 25% drawdown guardrail.
//   * A tail-aware min-trades insurance covers the 8-trade guardrail even in a
//     dead market, counting confirmed fills only (rejected orders never count):
//     small probe round-trips in unheld names from bar 36 (never while the
//     brake is on; the sell is scheduled only after the buy fill is confirmed
//     and is capped at the exact probe quantity, retried if rejected), last
//     probe start by bar 60, and a buy-only top-up from bar 62 that retries
//     every bar until confirmed fills reach 9. That timing assumes the 72-bar
//     final window; on the longer dev window it simply fires early and
//     harmlessly, and only if natural trading has not already cleared 8.
//
// Deterministic by construction: no clock, no randomness, no network, no env;
// every tie breaks on symbol name. Orders decided on bar k fill at bar k+1's
// open; a sell's proceeds never fund a buy in the same reply, so buys are
// budgeted against cash on hand only, and a cash-deployment check on the bars
// between rebalances puts sell proceeds back to work the next bar.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

// ------------------------------------------------------------------ constants

const CORE = ['SOL', 'WETH', 'JITOSOL']; // deepest pools, starter + small score bias
const CORE_BIAS = 0.002; // +20 bps of score for core names, tie-break scale only
const STARTER_EACH = 0.2; // 3 x 20% = 60% invested before any signal exists
const HISTORY_FOR_SIGNAL = 13; // bars of closes needed before ranking symbols

// Exposure by breadth k = number of symbols (of 7) with a positive score.
// Floor 35% even at k=0: in a falling window that still beats a ~100%-invested
// baseline by a wide margin, and it keeps the bot positioned if the turn comes.
const EXPOSURE_BY_BREADTH = [0.35, 0.45, 0.6, 0.8, 0.88, 0.92, 0.95, 0.97];
const MAX_NAME_WEIGHT = 0.23; // hard cap is 25%; leave 2pp for drift to next fill
const REBALANCE_EVERY = 5; // bars between full rebalances
const DEADBAND_FRAC = 0.025; // ignore target drifts under 2.5% of equity
const DEADBAND_MIN_USDC = 150; // ...and under 150 USDC, whichever is larger
const IMPACT_BUDGET_BPS = 60; // shrink orders whose pool impact would exceed this
const SLIPPAGE_CAP_BPS = 600; // max move from latest close we accept on a fill
const HELD_BONUS = 0.001; // incumbency bonus in selection: rotation must earn its fees
const RANK_TILT = 0.15; // per-rank weight tilt inside the selected set
const STOP_SLIPPAGE_CAP_BPS = 700; // exits accept more; being stuck is worse

const DD_BRAKE_TRIGGER = 0.09; // pause (cap exposure) at 9% drawdown from peak
const DD_BRAKE_RESUME = 0.96; // resume only when equity recovers to 96% of peak
const DD_BRAKE_EXPOSURE_CAP = 0.35;
const EQUITY_FLOOR_FRAC = 0.85; // below 85% of starting capital, cap harder
const EQUITY_FLOOR_EXPOSURE_CAP = 0.2;

const STOP_LOSS = -0.06; // per-position unrealised loss that forces an exit
const TRAIL_ARM_GAIN = 0.04; // trailing exit arms after +4% from entry price
const TRAIL_GIVEBACK = 0.05; // ...and fires on a 5% fall from the peak price seen
const STOP_COOLDOWN_BARS = 12;
const TRAIL_COOLDOWN_BARS = 8;

const MIN_TRADES = 8; // guardrail
const MIN_TRADES_TARGET = MIN_TRADES + 1; // aim one spare over the guardrail
const PROBE_FROM_BAR = 36; // min-trades insurance starts probing here
const PROBE_LAST_START_BAR = 60; // probe buy fills next bar, sells 2 bars on; done by 63
const PROBE_HOLD_BARS = 2;
const PROBE_FRAC = 0.012; // ~120 USDC on 10k capital: real, but cheap
const TOPUP_BAR = 62; // from here, buy-only top-up retries every bar until filled
const TOPUP_FRAC = 0.01;

const USDC = 1_000_000n; // quote units per USDC (6 decimals)
const MIN_NOTIONAL = 1_000_000n; // 1 USDC, the harness floor; we stay well above

// ---------------------------------------------------------------------- state

interface SymbolTrack {
  closes: number[]; // raw close integers as floats; only ratios are used
  peakSinceEntry: number; // highest close while held (0 when flat)
  entryClose: number; // close when the position was first seen held
  cooldownUntil: number; // scored-bar index before which re-entry is banned
}

const tracks = new Map<string, SymbolTrack>();
let initialEquity = 0n;
let peakEquity = 0n;
let brakeOn = false;
let filledTrades = 0; // confirmed fills only; rejected orders never count
let probePendingSymbol: string | null = null; // probe buy issued, fill unconfirmed
let probeSymbol: string | null = null; // probe buy confirmed filled
let probeQty = 0n; // exact quantity the probe bought; only this is ever sold
let probeSellBar = -1; // scored bar at which the probe is sold back
let probeSellPending = false; // probe sell issued, fill unconfirmed
let lastRebalanceBar = -100;

function track(symbol: string): SymbolTrack {
  let t = tracks.get(symbol);
  if (t === undefined) {
    t = { closes: [], peakSinceEntry: 0, entryClose: 0, cooldownUntil: -1 };
    tracks.set(symbol, t);
  }
  return t;
}

// -------------------------------------------------------------------- signals

function retOver(closes: number[], bars: number): number | null {
  if (closes.length <= bars) return null;
  const then = closes[closes.length - 1 - bars]!;
  if (then <= 0) return null;
  return closes[closes.length - 1]! / then - 1;
}

function hourlyVol(closes: number[], bars: number): number {
  const rets: number[] = [];
  for (let i = Math.max(1, closes.length - bars); i < closes.length; i++) {
    if (closes[i - 1]! > 0) rets.push(closes[i]! / closes[i - 1]! - 1);
  }
  if (rets.length < 2) return 0;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const varSum = rets.reduce((a, r) => a + (r - mean) * (r - mean), 0);
  return Math.sqrt(varSum / rets.length);
}

/** Volatility-damped momentum: 6h/12h/24h returns, minus a vol penalty. */
function scoreOf(symbol: string): number | null {
  const closes = track(symbol).closes;
  if (closes.length < HISTORY_FOR_SIGNAL) return null;
  const r6 = retOver(closes, 6) ?? 0;
  const r12 = retOver(closes, 12) ?? r6;
  const r24 = retOver(closes, 24) ?? r12;
  const vol = hourlyVol(closes, 12);
  let score = 0.45 * r6 + 0.35 * r12 + 0.2 * r24 - 0.3 * vol;
  if (CORE.includes(symbol)) score += CORE_BIAS;
  return score;
}

interface Ranked {
  symbol: string;
  score: number;
}

/** All scored symbols, best first; exact ties break on symbol name. */
function rankSymbols(state: BarsState): Ranked[] {
  const ranked: Ranked[] = [];
  for (const symbol of state.symbols.keys()) {
    const score = scoreOf(symbol);
    if (score !== null) ranked.push({ symbol, score });
  }
  ranked.sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
  return ranked;
}

/** Holdings count that keeps the exposure tier feasible under the 23% cap. */
function holdingsFor(breadth: number, exposure: number): number {
  let n = Math.min(6, Math.max(3, breadth + 2));
  while (n < 7 && exposure / n > MAX_NAME_WEIGHT) n++;
  return n;
}

/**
 * Target weights (fraction of equity) for the current breadth tier.
 * Rank-tilted inside the selected set, then capped per name with the excess
 * redistributed to names still under the cap, so the tier total is preserved
 * and no target ever exceeds 23%.
 */
function targetWeights(state: BarsState, ranked: Ranked[], bar: number): Map<string, number> {
  const breadth = ranked.filter((r) => r.score > 0).length;
  let exposure = EXPOSURE_BY_BREADTH[Math.min(breadth, 7)]!;
  if (brakeOn) exposure = Math.min(exposure, DD_BRAKE_EXPOSURE_CAP);
  const n = holdingsFor(breadth, exposure);

  // Hysteresis: a held name keeps its slot unless a challenger beats its score
  // by more than HELD_BONUS, because every rotation pays fee+slippage+impact
  // twice. Breadth above still uses raw scores; only selection is sticky.
  const sticky = [...ranked].sort((a, b) => {
    const sa = a.score + (state.positions.has(a.symbol) ? HELD_BONUS : 0);
    const sb = b.score + (state.positions.has(b.symbol) ? HELD_BONUS : 0);
    return sb - sa || (a.symbol < b.symbol ? -1 : 1);
  });
  // Cooldown is absolute: a name that just stopped out is never backfilled
  // into the set, even if that shrinks it below n. The cap-and-redistribute
  // below then pushes the tier exposure onto the surviving names (up to the
  // 23% per-name cap); any remainder stays in cash until cooldowns expire.
  const eligible = sticky.filter((r) => bar >= track(r.symbol).cooldownUntil);
  const picked = eligible.slice(0, n);

  const weights = new Map<string, number>();
  if (picked.length === 0) return weights;
  const tiltSum = picked.reduce((a, _p, i) => a + (1 + RANK_TILT * (picked.length - 1 - i)), 0);
  picked.forEach((p, i) => {
    weights.set(p.symbol, (exposure * (1 + RANK_TILT * (picked.length - 1 - i))) / tiltSum);
  });
  // Cap-and-redistribute until every name is at or under the cap.
  for (let pass = 0; pass < 8; pass++) {
    let excess = 0;
    for (const [symbol, w] of weights) {
      if (w > MAX_NAME_WEIGHT) {
        excess += w - MAX_NAME_WEIGHT;
        weights.set(symbol, MAX_NAME_WEIGHT);
      }
    }
    if (excess <= 1e-12) break;
    const under = [...weights.entries()].filter(([, w]) => w < MAX_NAME_WEIGHT - 1e-12);
    if (under.length === 0) break;
    const room = under.reduce((a, [, w]) => a + (MAX_NAME_WEIGHT - w), 0);
    for (const [symbol, w] of under) {
      weights.set(symbol, w + (excess * (MAX_NAME_WEIGHT - w)) / room);
    }
  }
  return weights;
}

// ---------------------------------------------------------------- order sizing

/** Equity in whole USDC (state.equity is in 10^-6 quote units). */
function equityUsdc(state: BarsState): number {
  return Number(state.equity) / 1_000_000;
}

function positionValue(state: BarsState, symbol: string): bigint {
  const pos = state.positions.get(symbol);
  return pos === undefined ? 0n : state.value(symbol, pos.qty);
}

/** Shrink a quote amount so its estimated pool impact fits the budget. */
function impactCapped(state: BarsState, symbol: string, amount: bigint): bigint {
  const impact = state.impactBps(symbol, amount);
  if (impact === null || impact <= BigInt(IMPACT_BUDGET_BPS)) return amount;
  // Impact is linear in amount, so scale straight down to the budget.
  return (amount * BigInt(IMPACT_BUDGET_BPS)) / impact;
}

interface OrderBook {
  orders: OrderInput[];
  cashLeft: bigint;
}

function buy(book: OrderBook, state: BarsState, symbol: string, want: bigint): boolean {
  if (book.orders.length >= 10) return false; // stay under the 16/bar cap with room
  let amount = want;
  const room = (state.weightRoom(symbol) * 98n) / 100n;
  if (amount > room) amount = room;
  const cashCap = (book.cashLeft * 995n) / 1000n;
  if (amount > cashCap) amount = cashCap;
  amount = impactCapped(state, symbol, amount);
  if (amount < MIN_NOTIONAL * 5n) return false; // dust trades only pay fees
  book.orders.push({
    side: 'buy',
    symbol,
    notional_quote_units: amount,
    max_slippage_bps: SLIPPAGE_CAP_BPS,
  });
  book.cashLeft -= amount;
  return true;
}

function sellValue(
  book: OrderBook,
  state: BarsState,
  symbol: string,
  wantValue: bigint,
  urgent: boolean,
  qtyCap?: bigint, // hard quantity ceiling (probe sells never exceed probeQty)
): boolean {
  if (book.orders.length >= 10) return false;
  const pos = state.positions.get(symbol);
  if (pos === undefined || pos.qty <= 0n) return false;
  const value = state.value(symbol, pos.qty);
  if (value <= 0n) return false;
  let qty = wantValue >= value ? pos.qty : (pos.qty * wantValue) / value;
  if (qtyCap !== undefined && qty > qtyCap) qty = qtyCap;
  if (qty <= 0n) return false;
  // Impact cap on sells: shrink the quantity the same linear way, unless this
  // is a stop exit, where leaving on time matters more than impact.
  if (!urgent) {
    const capped = impactCapped(state, symbol, state.value(symbol, qty));
    if (capped < state.value(symbol, qty)) {
      qty = (qty * capped) / state.value(symbol, qty);
      if (qty <= 0n) return false;
    }
  }
  // Dust guard, same floor as buys: a sub-5-USDC sell (e.g. after impact
  // shrink) risks a below_min_notional rejection and only pays fees.
  if (state.value(symbol, qty) < MIN_NOTIONAL * 5n) return false;
  book.orders.push({
    side: 'sell',
    symbol,
    qty,
    max_slippage_bps: urgent ? STOP_SLIPPAGE_CAP_BPS : SLIPPAGE_CAP_BPS,
  });
  return true;
}

// ------------------------------------------------------------------ strategy

function updateBrake(state: BarsState): void {
  if (initialEquity === 0n) initialEquity = state.equity;
  if (state.equity > peakEquity) peakEquity = state.equity; // peak never resets
  if (peakEquity <= 0n) return;
  const ratio = Number(state.equity) / Number(peakEquity);
  if (!brakeOn && ratio <= 1 - DD_BRAKE_TRIGGER) brakeOn = true;
  if (brakeOn && ratio >= DD_BRAKE_RESUME) brakeOn = false; // recovery latch
}

function exposureCapNow(state: BarsState): number {
  let cap = 1;
  if (brakeOn) cap = Math.min(cap, DD_BRAKE_EXPOSURE_CAP);
  if (initialEquity > 0n && Number(state.equity) < EQUITY_FLOOR_FRAC * Number(initialEquity)) {
    cap = Math.min(cap, EQUITY_FLOOR_EXPOSURE_CAP);
  }
  return cap;
}

/** Per-position stop / trailing exits, checked every bar. Returns symbols sold. */
function stopExits(book: OrderBook, state: BarsState, bar: number): Set<string> {
  const sold = new Set<string>();
  for (const [symbol, pos] of state.positions) {
    if (symbol === probeSymbol) continue; // probes are held their full 2 bars
    const t = track(symbol);
    const closes = t.closes;
    if (closes.length === 0) continue;
    const last = closes[closes.length - 1]!;
    if (t.entryClose <= 0) {
      t.entryClose = last;
      t.peakSinceEntry = last;
    }
    if (last > t.peakSinceEntry) t.peakSinceEntry = last;

    const value = state.value(symbol, pos.qty);
    const unrealised = pos.cost > 0n ? Number(value) / Number(pos.cost) - 1 : 0;
    const peakGain = t.entryClose > 0 ? t.peakSinceEntry / t.entryClose - 1 : 0;
    const giveback = t.peakSinceEntry > 0 ? 1 - last / t.peakSinceEntry : 0;

    if (unrealised <= STOP_LOSS) {
      if (sellValue(book, state, symbol, value, true)) {
        sold.add(symbol);
        t.cooldownUntil = bar + STOP_COOLDOWN_BARS;
        t.entryClose = 0;
        t.peakSinceEntry = 0;
      }
    } else if (peakGain >= TRAIL_ARM_GAIN && giveback >= TRAIL_GIVEBACK) {
      if (sellValue(book, state, symbol, value, true)) {
        sold.add(symbol);
        t.cooldownUntil = bar + TRAIL_COOLDOWN_BARS;
        t.entryClose = 0;
        t.peakSinceEntry = 0;
      }
    }
  }
  return sold;
}

/** Move holdings toward target weights: trim/exit first, then buy best-first. */
function rebalance(
  book: OrderBook,
  state: BarsState,
  targets: Map<string, number>,
  ranked: Ranked[],
  alreadySold: Set<string>,
  buysOnly = false,
): void {
  const equity = equityUsdc(state);
  const deadband = BigInt(Math.round(Math.max(DEADBAND_FRAC * equity, DEADBAND_MIN_USDC))) * USDC;

  // Sells: names out of the target set exit fully; overweight names trim.
  // The probe position is untouchable here whatever the targets say.
  for (const symbol of buysOnly ? [] : [...state.positions.keys()].sort()) {
    if (symbol === probeSymbol || alreadySold.has(symbol)) continue;
    const value = positionValue(state, symbol);
    const target = BigInt(Math.round((targets.get(symbol) ?? 0) * equity)) * USDC;
    if (value - target > deadband) {
      sellValue(book, state, symbol, value - target, false);
    }
  }

  // Buys in score order, so if cash runs short the best names got funded.
  const scoreRank = new Map(ranked.map((r, i) => [r.symbol, i]));
  const buyList = [...targets.entries()]
    .filter(([symbol]) => symbol !== probeSymbol && !alreadySold.has(symbol))
    .sort((a, b) => (scoreRank.get(a[0]) ?? 99) - (scoreRank.get(b[0]) ?? 99));
  for (const [symbol, weight] of buyList) {
    const target = BigInt(Math.round(weight * equity)) * USDC;
    const deficit = target - positionValue(state, symbol);
    if (deficit > deadband) buy(book, state, symbol, deficit);
  }
}

/** Between rebalances, deploy idle cash if exposure is well under target. */
function deployIdleCash(
  book: OrderBook,
  state: BarsState,
  targets: Map<string, number>,
  ranked: Ranked[],
  alreadySold: Set<string>,
): void {
  const equity = Number(state.equity);
  if (equity <= 0) return;
  const targetExposure = [...targets.values()].reduce((a, b) => a + b, 0);
  const cashFrac = Number(state.cash) / equity;
  // Only act when cash is at least 8pp above what the tier intends to hold:
  // that gap is sell proceeds waiting, not a deliberate cash position.
  if (cashFrac <= 1 - targetExposure + 0.08) return;
  rebalance(book, state, targets, ranked, alreadySold, true); // buys only: never sell here
}

/**
 * Min-trades insurance. Natural trading (starter + rebalances + stops) clears
 * 8 trades in almost any market; this only fires when it has not. Counting is
 * by confirmed fills only — an issued order that gets rejected must never
 * stand in for a trade. Probes are small round-trips in a name we do not hold
 * at all (core first), never started while the drawdown brake is on: the buy
 * must be confirmed filled before any sell is scheduled, the sell is capped
 * at the exact probe quantity, and a rejected sell is retried every bar.
 * From bar 62 a buy-only top-up retries every bar until confirmed fills reach
 * the target, leaving ~10 bars of retries inside a 72-bar final window.
 */
function minTradesInsurance(book: OrderBook, state: BarsState, bar: number): void {
  // Close a matured probe first; state clears only on a confirmed fill
  // (handled in onBatch), so a rejected sell simply retries next bar.
  if (probeSymbol !== null && bar >= probeSellBar && !probeSellPending) {
    const value = state.value(probeSymbol, probeQty);
    // Urgent slippage cap: the probe is ~120 USDC, filling matters more.
    if (value > 0n && sellValue(book, state, probeSymbol, value, true, probeQty)) {
      probeSellPending = true;
    }
  }
  if (filledTrades >= MIN_TRADES_TARGET) return; // one spare over the guardrail
  // A probe in flight blocks new insurance, except past the top-up deadline:
  // there a stuck probe sell must not starve the count.
  if ((probeSymbol !== null || probePendingSymbol !== null) && bar < TOPUP_BAR) return;

  if (bar >= TOPUP_BAR) {
    // Buy-only top-up, retried every bar: rejected buys do not reduce the
    // shortfall, because filledTrades only moves on confirmed fills. Core
    // names first, then the rest, so a capped-out name cannot block the count.
    let shortfall = MIN_TRADES_TARGET - filledTrades;
    const equity = equityUsdc(state);
    const names = [...CORE, ...[...state.symbols.keys()].filter((s) => !CORE.includes(s)).sort()];
    for (const symbol of names) {
      if (shortfall <= 0) break;
      if (!state.symbols.has(symbol)) continue;
      const amount = BigInt(Math.round(TOPUP_FRAC * equity)) * USDC;
      if (buy(book, state, symbol, amount)) shortfall--;
    }
    return;
  }

  if (bar < PROBE_FROM_BAR || bar > PROBE_LAST_START_BAR) return;
  if (brakeOn) return; // never probe into a drawdown
  // Project whether natural cadence can still clear the guardrail by the
  // top-up deadline; probe only when the remaining bars make it doubtful.
  const barsLeft = TOPUP_BAR - bar;
  if (filledTrades + Math.floor(barsLeft / REBALANCE_EVERY) >= MIN_TRADES_TARGET) return;

  const names = [...CORE, ...[...state.symbols.keys()].filter((s) => !CORE.includes(s)).sort()];
  for (const symbol of names) {
    if (!state.symbols.has(symbol)) continue;
    if (positionValue(state, symbol) > 0n) continue; // unheld names only: no hijack
    if (bar < track(symbol).cooldownUntil) continue; // cooldown is absolute
    const amount = BigInt(Math.round(PROBE_FRAC * equityUsdc(state))) * USDC;
    if (buy(book, state, symbol, amount)) {
      // Not a probe yet: probeSymbol is set only when the fill is confirmed.
      probePendingSymbol = symbol;
      break;
    }
  }
}

function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  const bar = state.seq - state.warmupBars; // scored-bar index, 0-based
  for (const fill of batch.fills) {
    if (fill.status === 'filled') filledTrades++;
    // Probe lifecycle resolves only on confirmed fills: a rejected probe buy
    // never becomes a probe (nothing of ours to sell), a rejected probe sell
    // keeps the probe alive for a retry next bar.
    if (probePendingSymbol !== null && fill.symbol === probePendingSymbol && fill.side === 'buy') {
      if (fill.status === 'filled') {
        probeSymbol = probePendingSymbol;
        probeQty = BigInt(fill.qty);
        probeSellBar = bar + PROBE_HOLD_BARS - 1; // sell decided 2 bars after buy decision
      }
      probePendingSymbol = null;
    } else if (probeSellPending && fill.symbol === probeSymbol && fill.side === 'sell') {
      probeSellPending = false;
      if (fill.status === 'filled') {
        probeSymbol = null;
        probeQty = 0n;
        probeSellBar = -1;
      }
    }
  }
  for (const b of batch.bars) {
    track(b.symbol).closes.push(Number(BigInt(b.c)));
  }
  if (state.warmingUp) return []; // orders on warm-up bars are rejected anyway
  updateBrake(state);
  const book: OrderBook = { orders: [], cashLeft: state.cash };

  // Flat names forget their entry markers so the next entry starts clean.
  for (const symbol of state.symbols.keys()) {
    if (!state.positions.has(symbol) && symbol !== probeSymbol) {
      const t = track(symbol);
      t.entryClose = 0;
      t.peakSinceEntry = 0;
    }
  }

  const ranked = rankSymbols(state);
  const hasSignal = ranked.length >= 3;

  if (!hasSignal) {
    // No warm-up: 60% core starter, retried per name on every bar until the
    // signal exists. A rejected starter buy leaves that name flat, so the
    // next bar simply tries again; a name already at size is left alone
    // (2pp drift tolerance), and a stopped-out name waits out its cooldown.
    const sold = stopExits(book, state, bar);
    const equity = equityUsdc(state);
    for (const symbol of CORE) {
      if (!state.symbols.has(symbol) || sold.has(symbol)) continue;
      if (bar < track(symbol).cooldownUntil) continue;
      const heldFrac = equity > 0 ? Number(positionValue(state, symbol)) / 1_000_000 / equity : 0;
      if (heldFrac >= STARTER_EACH - 0.02) continue; // already at starter size
      const deficit = BigInt(Math.round((STARTER_EACH - heldFrac) * equity)) * USDC;
      buy(book, state, symbol, deficit);
    }
    minTradesInsurance(book, state, bar);
    return book.orders;
  }

  const sold = stopExits(book, state, bar);
  const targets = targetWeights(state, ranked, bar);
  // Absolute equity floor can cap exposure below the breadth tier.
  const cap = exposureCapNow(state);
  const total = [...targets.values()].reduce((a, b) => a + b, 0);
  if (total > cap && total > 0) {
    for (const [symbol, w] of targets) targets.set(symbol, (w * cap) / total);
  }

  // A stop exit triggers a same-bar rebalance so proceeds rotate immediately;
  // closing this bypass was tested (R4 variants A/C) and made dev PnL and
  // fees worse, so it stays. The idle-cash check below is buys-only instead.
  const dueRebalance = bar - lastRebalanceBar >= REBALANCE_EVERY || sold.size > 0;
  if (dueRebalance) {
    rebalance(book, state, targets, ranked, sold);
    lastRebalanceBar = bar;
  } else {
    deployIdleCash(book, state, targets, ranked, sold);
  }
  minTradesInsurance(book, state, bar);
  return book.orders;
}

await runBars({ onBatch });
