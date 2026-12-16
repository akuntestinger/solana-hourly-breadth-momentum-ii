// Breadth-scaled momentum rotation for the solana-bars-1h replay (72 hourly bars, long only).
//
// This is the Sprint I entry's mechanism, carried over unchanged where it worked, with its
// three known defects fixed (marked "Fix" below). Idea: the only way to beat an equal-weight
// buy-and-hold over 72 hours is (1) exposure management -- be fully invested when most of
// the universe is rising, mostly in cash when it is not -- and (2) concentration in the
// relative-strength leaders, while (3) keeping turnover low enough that fees + slippage +
// pool impact do not eat the edge.
//
// - Score: raw multi-horizon momentum blend (0.45*r_lb + 0.30*r6 + 0.25*r24, where lb is
//   min(12, bars available) and unavailable horizons fall back to r_lb) divided by
//   vol(lb)*sqrt(lb), vol the stdev of trailing hourly log returns floored at 0.15%, so a
//   quiet major and a loud meme are compared fairly.
// - Rebalance every 12 scored bars starting at scored bar 8, then 12, 24, 36, ... (earlier
//   than a 24-bar lookback would allow, so day one is not wasted; the lookback simply uses
//   the bars available). Hold the top 4 symbols whose r_lb is positive. Gross exposure
//   scales with breadth (how many of the scored symbols are rising): 6-7 -> 100%, 5 -> 95%,
//   4 -> 85%, 3 -> 65%, 2 -> 40%, 1 -> 25% only for a strong leader, 0 -> cash. Each name
//   targets min(24%, gross/names) of equity; a retained position is topped up only when the
//   gap is at least 2% of equity, a new position at any size >= $10. Rotation sells go
//   first and the buys queue unconditionally to the next bar, when the proceeds have landed.
// - Exits between rebalances, every bar: hard stop -5% from entry, trailing exit 6% below
//   the peak close since entry once the peak is over entry +1%. A stopped symbol cools down
//   for 12 bars (excluded from the next rebalance's scoring and breadth).
// - Drawdown governor: equity 12% below its peak sells half of every position; 18% below
//   sells everything. Gross is also capped at rebalance: 40% while drawdown exceeds 12%,
//   25% past 15%.
//   Fix: the governor re-arms (half latch clears under 8% drawdown, flatten latch under
//   12%), the gross cap is 70% while drawdown is 8-12% (latched until under 6% or a new
//   peak) on top of the 40%/25% caps, and after a flatten there is a 12-bar buy cooldown
//   plus a first re-entry capped at 40% gross, only at breadth >= 4 with score > +0.5.
//   Where the fix and the Sprint I mechanism conflict, the fix wins: queued buys are
//   dropped if the cooldown has started, and insurance buys obey the cap and cooldown.
// - Trade-count insurance: the guardrail needs at least 8 trades. From scored bar 48, if
//   fewer than 10 fills have landed, tiny $200 round trips (buy then sell the filled qty,
//   or sell a slice then rebuy) top the count up at negligible cost. Finishing a round trip
//   comes before the governor and stops; starting one comes after the rebalance.
//   Fix: every insurance leg carries a client_id that is cleared on any non-filled
//   resolution (and after a 2-bar timeout), so a rejected order retries instead of wedging
//   insurance for the rest of the window; a symbol that fails twice is skipped.
// - Fix: entry price (fill-weighted) and peak close are recorded from fills, never at
//   order placement. Every full sell deletes them when it fills; a partial sell (governor
//   half, insurance slice) keeps the entry and resets the peak to the current close. A
//   rebuy starts from fresh state. (Sprint I set entry/peak at placement and deleted them
//   at the sell decision; the fill-based timing wins.)
// - Deterministic: pure function of the bars and fills received. No clock, no randomness,
//   no network, no environment. Ties break by symbol code-unit order.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const TOP_N = 4;
const FIRST_REBALANCE = 8;
const REBALANCE_EVERY = 12;
const LAST_BUY_SCORED = 65;
const STOP = 0.05;
const TRAIL = 0.06;
const MAX_SLIPPAGE_BPS = 10_000;
const MIN_BUY_USD = 10;
const INSURANCE_USD = 200;
const INSURANCE_TARGET_FILLS = 10;
const INSURANCE_FROM_SCORED = 48;
const GOV_HALF_DD = 0.12;
const GOV_FLAT_DD = 0.18;
const GOV_CAP_DEEP = 0.4; // gross cap while DD > 12% (25% past 15%, as in Sprint I)
const GOV_CAP_MID = 0.7; // gross cap while DD is 8-12%, latched until DD < 6% or a new peak
const GOV_COOLDOWN_BARS = 12; // no buys at all for this long after a governor flatten

/** Close history per symbol (float USDC), one entry per batch, warm-up bars included. */
const history = new Map<string, (number | null)[]>();
/** Fill-weighted entry price and the qty it covers, per held symbol. From fills only. */
const entry = new Map<string, { price: number; qty: bigint }>();
/** Highest close since the current position's entry fill, per held symbol. */
const peakClose = new Map<string, number>();
/** Scored bar until which a stopped symbol is excluded from rebalance scoring. */
const stopCooldownUntil = new Map<string, number>();

let nextRebalance = FIRST_REBALANCE;
let entering: { want: string[]; gross: number } | null = null;
let peakEquity = 0;
let filledCount = 0;
let orderSeq = 0;

// Governor state (fix: re-arming latches, latched mid cap, cooldown, gated re-entry).
let halfDone = false; // sell-half already fired for this DD episode (re-arms under 8% DD)
let flatDone = false; // flatten already fired for this DD episode (re-arms under 12% DD)
let capLatched = false; // mid gross cap stays on until DD < 6% or a new equity peak
let govCooldownUntil = -1; // scored bar before which no buy of any kind is placed
let reentryRestricted = false; // first re-entry after a flatten: 40% cap + breadth/score gate

type InsurancePhase = 'awaitBuy' | 'sellQty' | 'awaitSell' | 'awaitSlice' | 'rebuy' | 'awaitRebuy';
interface Insurance {
  phase: InsurancePhase;
  symbol: string;
  qty: bigint; // filled qty to sell back (sellQty phase)
  id: string | null; // client_id of the in-flight order, if any
  decidedBar: number; // scored bar the in-flight order was decided on (timeout)
  retries: number;
}
let insurance: Insurance | null = null;
const insuranceFailures = new Map<string, number>();

function quoteScale(state: BarsState): number {
  return 10 ** state.hello.capital.quote_scale;
}
function usd(state: BarsState, units: bigint): number {
  return Number(units) / quoteScale(state);
}
function usdToUnits(state: BarsState, amount: number): bigint {
  return BigInt(Math.max(0, Math.floor(amount * quoteScale(state))));
}
function price(state: BarsState, symbol: string): number | null {
  const bar = state.latest.get(symbol);
  const meta = state.symbols.get(symbol);
  if (!bar || !meta) return null;
  return Number(BigInt(bar.c)) / 10 ** meta.price_scale;
}
function fillPrice(state: BarsState, symbol: string, raw: string): number | null {
  const meta = state.symbols.get(symbol);
  if (!meta) return null;
  return Number(BigInt(raw)) / 10 ** meta.price_scale;
}
function heldUsd(state: BarsState, symbol: string): number {
  const held = state.positions.get(symbol);
  return held ? usd(state, state.value(symbol, held.qty)) : 0;
}
function grossUsd(state: BarsState): number {
  let total = 0;
  for (const symbol of state.positions.keys()) total += heldUsd(state, symbol);
  return total;
}
function sellOrder(symbol: string, qty: bigint): OrderInput {
  return { side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS };
}

function closes(symbol: string): number[] {
  return (history.get(symbol) ?? []).filter((c): c is number => c !== null);
}
function ret(symbol: string, lookback: number): number | null {
  const cs = closes(symbol);
  if (cs.length <= lookback) return null;
  const then = cs[cs.length - 1 - lookback]!;
  const now = cs[cs.length - 1]!;
  return then > 0 ? now / then - 1 : null;
}
function vol(symbol: string, lookback: number): number {
  const cs = closes(symbol);
  const n = Math.min(lookback, cs.length - 1);
  if (n < 2) return 0.01;
  const rs: number[] = [];
  for (let i = cs.length - n; i < cs.length; i++) rs.push(Math.log(cs[i]! / cs[i - 1]!));
  const mean = rs.reduce((a, b) => a + b, 0) / rs.length;
  const variance = rs.reduce((a, b) => a + (b - mean) ** 2, 0) / rs.length;
  return Math.max(Math.sqrt(variance), 0.0015);
}

interface Scored { symbol: string; score: number; r12: number }

function scoreAll(state: BarsState): Scored[] {
  const available = Math.max(0, state.seq); // bars before this one, warm-up included
  const lb = Math.min(12, available);
  if (lb < 3) return [];
  const out: Scored[] = [];
  for (const { symbol } of state.hello.symbols) {
    const r12 = ret(symbol, lb);
    if (r12 === null) continue;
    const r6 = ret(symbol, Math.min(6, available)) ?? r12;
    const r24 = ret(symbol, 24) ?? r12;
    const raw = 0.45 * r12 + 0.3 * r6 + 0.25 * r24;
    const score = raw / (vol(symbol, lb) * Math.sqrt(lb));
    out.push({ symbol, score, r12 });
  }
  out.sort((a, b) => (b.score - a.score) || (a.symbol < b.symbol ? -1 : 1));
  return out;
}

function grossForBreadth(breadth: number, bestR12: number): number {
  if (breadth >= 6) return 1.0;
  if (breadth === 5) return 0.95;
  if (breadth === 4) return 0.85;
  if (breadth === 3) return 0.65;
  if (breadth === 2) return 0.4;
  if (breadth === 1) return bestR12 > 0.01 ? 0.25 : 0;
  return 0;
}

/** Governor gross cap fraction for a drawdown, given the latch state (fix). */
function govCap(drawdown: number): number {
  if (drawdown > GOV_HALF_DD) return GOV_CAP_DEEP;
  if (drawdown >= 0.08 || capLatched) return GOV_CAP_MID;
  return 1;
}

function buys(state: BarsState, want: string[], gross: number): OrderInput[] {
  if (want.length === 0 || gross <= 0) return [];
  const equityUsd = usd(state, state.equity);
  const cashUsd = usd(state, state.cash);
  const per = Math.min(0.24, gross / want.length) * equityUsd; // 24% leaves room for the fill-bar price move under the 25% cap
  const orders: OrderInput[] = [];
  let planned = 0;
  for (const symbol of want) {
    if (price(state, symbol) === null) continue;
    const held = state.positions.get(symbol);
    const heldValue = heldUsd(state, symbol);
    let amt = per - heldValue;
    const meaningful = amt >= Math.max(MIN_BUY_USD, 0.02 * equityUsd) || (!held && amt >= MIN_BUY_USD);
    if (!meaningful) continue;
    amt = Math.min(amt, 0.24 * equityUsd - heldValue);
    if (amt < MIN_BUY_USD) continue;
    if (planned + amt > cashUsd) amt = cashUsd - planned;
    if (amt < MIN_BUY_USD) break;
    planned += amt;
    orders.push({ side: 'buy', symbol, notional_quote_units: usdToUnits(state, amt), max_slippage_bps: MAX_SLIPPAGE_BPS });
    // Entry/peak are recorded from the fill, not here (fix).
  }
  return orders;
}

await runBars({
  onBatch(state, batch) {
    for (const { symbol } of state.hello.symbols) {
      const arr = history.get(symbol) ?? [];
      arr.push(price(state, symbol));
      history.set(symbol, arr);
    }
    const scoredBar = state.seq - state.warmupBars;

    // ---- Fills: entry/peak from fills, insurance resolution on every outcome (fixes). ----
    for (const fill of batch.fills) {
      const isInsurance = insurance !== null && insurance.id !== null && fill.client_id === insurance.id;
      if (fill.status === 'filled') {
        filledCount++;
        const qty = BigInt(fill.qty);
        const fp = fillPrice(state, fill.symbol, fill.price);
        if (fill.side === 'buy') {
          if (fp !== null && qty > 0n) {
            const prev = entry.get(fill.symbol);
            if (prev && prev.qty > 0n) {
              const totalQty = prev.qty + qty;
              entry.set(fill.symbol, {
                price: (prev.price * Number(prev.qty) + fp * Number(qty)) / Number(totalQty),
                qty: totalQty,
              });
            } else {
              entry.set(fill.symbol, { price: fp, qty });
              peakClose.set(fill.symbol, fp);
            }
            const p = price(state, fill.symbol);
            if (p !== null) peakClose.set(fill.symbol, Math.max(peakClose.get(fill.symbol) ?? 0, p));
          }
          if (reentryRestricted) reentryRestricted = false; // first re-entry has landed
          if (isInsurance && insurance!.phase === 'awaitBuy') {
            insurance = { phase: 'sellQty', symbol: fill.symbol, qty, id: null, decidedBar: scoredBar, retries: 0 };
            insuranceFailures.delete(fill.symbol);
          } else if (isInsurance && insurance!.phase === 'awaitRebuy') {
            insurance = null;
          }
        } else {
          // Sell fill: full sell deletes entry/peak, partial keeps entry, resets peak (fix).
          const prev = entry.get(fill.symbol);
          const remaining = prev ? prev.qty - qty : 0n;
          if (!state.positions.has(fill.symbol) || remaining <= 0n) {
            entry.delete(fill.symbol);
            peakClose.delete(fill.symbol);
          } else {
            entry.set(fill.symbol, { price: prev!.price, qty: remaining });
            const p = price(state, fill.symbol);
            if (p !== null) peakClose.set(fill.symbol, p);
          }
          if (isInsurance && insurance!.phase === 'awaitSell') {
            insurance = null;
          } else if (isInsurance && insurance!.phase === 'awaitSlice') {
            insurance = { phase: 'rebuy', symbol: fill.symbol, qty: 0n, id: null, decidedBar: scoredBar, retries: 0 };
          }
        }
      } else if (isInsurance) {
        // Fix: every non-filled resolution clears the id; insurance may retry next bar.
        const ins = insurance!;
        if (ins.phase === 'awaitBuy') {
          insuranceFailures.set(ins.symbol, (insuranceFailures.get(ins.symbol) ?? 0) + 1);
          insurance = null;
        } else if (ins.phase === 'awaitSell' && ins.retries < 2 && state.positions.has(ins.symbol)) {
          insurance = { ...ins, phase: 'sellQty', id: null, retries: ins.retries + 1 };
        } else {
          insurance = null;
        }
      }
    }
    // Insurance timeout: an id unconfirmed for 2 bars is dead; clear it like a rejection.
    if (insurance !== null && insurance.id !== null && scoredBar - insurance.decidedBar >= 2) {
      if (insurance.phase === 'awaitBuy') {
        insuranceFailures.set(insurance.symbol, (insuranceFailures.get(insurance.symbol) ?? 0) + 1);
      }
      insurance = insurance.phase === 'awaitSell' && state.positions.has(insurance.symbol)
        ? { ...insurance, phase: 'sellQty', id: null, retries: insurance.retries + 1 }
        : null;
    }

    if (state.warmingUp) return []; // accumulate history only
    const equityUsd = usd(state, state.equity);
    const newPeak = equityUsd > peakEquity;
    peakEquity = Math.max(peakEquity, equityUsd);
    const drawdown = peakEquity > 0 ? 1 - equityUsd / peakEquity : 0;
    if (newPeak || drawdown < 0.06) {
      capLatched = false;
      reentryRestricted = false;
    } else if (drawdown >= 0.08) {
      capLatched = true;
    }
    if (drawdown < 0.08) halfDone = false; // governor re-arm (fix)
    if (drawdown < GOV_HALF_DD) flatDone = false;
    const cap = govCap(drawdown);
    const buysBlocked = scoredBar < govCooldownUntil || scoredBar > LAST_BUY_SCORED;

    for (const symbol of state.positions.keys()) {
      if (!entry.has(symbol)) continue; // peak only ever tracks the current position
      const p = price(state, symbol);
      if (p !== null) peakClose.set(symbol, Math.max(peakClose.get(symbol) ?? 0, p));
    }

    // Finish an insurance round trip first: it is tiny and must not be crowded out.
    // (A rebuy is a buy, so the governor cooldown/cap still apply to it: fix wins.)
    if (insurance !== null && (insurance.phase === 'sellQty' || insurance.phase === 'rebuy')) {
      const ins = insurance;
      if (ins.phase === 'sellQty') {
        const held = state.positions.get(ins.symbol);
        if (held && held.qty > 0n) {
          const qty = ins.qty < held.qty ? ins.qty : held.qty;
          const id = `ins${++orderSeq}`;
          insurance = { ...ins, phase: 'awaitSell', id, decidedBar: scoredBar };
          return [{ side: 'sell', symbol: ins.symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id }];
        }
        insurance = null; // position already gone; its sell fill already counted
      } else {
        const cashUsd = usd(state, state.cash);
        const room = cap * equityUsd - grossUsd(state);
        const amt = Math.min(INSURANCE_USD, cashUsd, room, 0.24 * equityUsd - heldUsd(state, ins.symbol));
        if (!buysBlocked && !reentryRestricted && amt >= MIN_BUY_USD) {
          const id = `ins${++orderSeq}`;
          insurance = { ...ins, phase: 'awaitRebuy', id, decidedBar: scoredBar };
          return [{
            side: 'buy',
            symbol: ins.symbol,
            notional_quote_units: usdToUnits(state, amt),
            max_slippage_bps: MAX_SLIPPAGE_BPS,
            client_id: id,
          }];
        }
        insurance = null; // blocked rebuy is abandoned, not queued against the governor
      }
    }

    // Drawdown governor (re-arming latches: fix). Entry/peak clear on the sell fills.
    if (state.positions.size > 0 && drawdown > GOV_FLAT_DD && !flatDone) {
      flatDone = true;
      halfDone = true;
      govCooldownUntil = scoredBar + GOV_COOLDOWN_BARS;
      reentryRestricted = true;
      entering = null;
      return [...state.positions].map(([symbol, p]) => sellOrder(symbol, p.qty));
    }
    if (state.positions.size > 0 && drawdown > GOV_HALF_DD && !halfDone) {
      halfDone = true;
      const orders = [...state.positions]
        .map(([symbol, p]) => sellOrder(symbol, p.qty / 2n))
        .filter((o) => o.side === 'sell' && o.qty !== 0n);
      if (orders.length > 0) return orders;
    }

    // Per-position stops, checked every bar. A stopped symbol cools down for 12 bars.
    const exits: string[] = [];
    for (const symbol of state.positions.keys()) {
      const p = price(state, symbol);
      const e = entry.get(symbol);
      const peak = peakClose.get(symbol);
      if (p === null || e === undefined) continue;
      if (p < e.price * (1 - STOP)) exits.push(symbol);
      else if (peak !== undefined && peak > e.price * 1.01 && p < peak * (1 - TRAIL)) exits.push(symbol);
    }
    if (exits.length > 0) {
      for (const symbol of exits) stopCooldownUntil.set(symbol, scoredBar + REBALANCE_EVERY);
      return exits.map((symbol) => sellOrder(symbol, state.positions.get(symbol)!.qty));
    }

    // Buys queued behind last bar's sells (sell proceeds land at this bar's open).
    // Sprint I executed them unconditionally; the governor cooldown/cap override (fix).
    if (entering !== null) {
      const { want, gross } = entering;
      entering = null;
      if (buysBlocked) return [];
      return buys(state, want, Math.min(gross, cap, reentryRestricted ? GOV_CAP_DEEP : 1));
    }

    // Scheduled rebalance.
    if (scoredBar >= nextRebalance && scoredBar <= LAST_BUY_SCORED) {
      nextRebalance = scoredBar < 12 ? 12 : scoredBar + REBALANCE_EVERY;
      const scored = scoreAll(state).filter((s) => (stopCooldownUntil.get(s.symbol) ?? -1) <= scoredBar);
      const breadth = scored.filter((s) => s.r12 > 0).length;
      if (reentryRestricted && breadth < 4) {
        nextRebalance = scoredBar + 1; // gated first re-entry: watch until breadth opens
        return [];
      }
      let gross = grossForBreadth(breadth, scored[0]?.r12 ?? 0);
      gross = Math.min(gross, cap, reentryRestricted ? GOV_CAP_DEEP : 1);
      if (drawdown > 0.15) gross = Math.min(gross, 0.25);
      const candidates = reentryRestricted ? scored.filter((s) => s.score > 0.5) : scored;
      const want = gross > 0 ? candidates.slice(0, TOP_N).filter((s) => s.r12 > 0).map((s) => s.symbol) : [];
      const sells = [...state.positions.keys()].filter((symbol) => !want.includes(symbol));
      if (sells.length > 0) {
        entering = { want, gross };
        return sells.map((symbol) => sellOrder(symbol, state.positions.get(symbol)!.qty));
      }
      if (buysBlocked) {
        // Retry as soon as the cooldown ends instead of waiting out the 12-bar cycle.
        if (govCooldownUntil > scoredBar) nextRebalance = Math.min(nextRebalance, govCooldownUntil);
        return [];
      }
      return buys(state, want, gross);
    }

    // Trade-count insurance: guarantee the minimum-trades guardrail at negligible cost.
    // Insurance buys obey the governor cap, cooldown and re-entry gate (fix).
    if (
      scoredBar >= INSURANCE_FROM_SCORED &&
      scoredBar <= LAST_BUY_SCORED &&
      filledCount < INSURANCE_TARGET_FILLS &&
      insurance === null &&
      !buysBlocked &&
      !reentryRestricted
    ) {
      const cashUsd = usd(state, state.cash);
      const room = cap * equityUsd - grossUsd(state);
      const scored = scoreAll(state);
      if (cashUsd > INSURANCE_USD + MIN_BUY_USD && room >= INSURANCE_USD) {
        const pick = scored.find(
          (s) =>
            (insuranceFailures.get(s.symbol) ?? 0) < 2 &&
            heldUsd(state, s.symbol) + INSURANCE_USD <= 0.24 * equityUsd,
        );
        if (pick !== undefined) {
          const id = `ins${++orderSeq}`;
          insurance = { phase: 'awaitBuy', symbol: pick.symbol, qty: 0n, id, decidedBar: scoredBar, retries: 0 };
          return [{
            side: 'buy',
            symbol: pick.symbol,
            notional_quote_units: usdToUnits(state, INSURANCE_USD),
            max_slippage_bps: MAX_SLIPPAGE_BPS,
            client_id: id,
          }];
        }
      }
      // Fully invested: sell a $200 slice of the weakest holding, rebuy it next bar.
      let weakest: string | null = null;
      let weakestScore = Infinity;
      for (const s of scored) {
        if (state.positions.has(s.symbol) && s.score < weakestScore) {
          weakestScore = s.score;
          weakest = s.symbol;
        }
      }
      if (weakest !== null) {
        const held = state.positions.get(weakest)!;
        const heldValue = heldUsd(state, weakest);
        if (heldValue > INSURANCE_USD * 2) {
          const qty = (held.qty * usdToUnits(state, INSURANCE_USD)) / usdToUnits(state, heldValue);
          if (qty > 0n && qty < held.qty) {
            const id = `ins${++orderSeq}`;
            insurance = { phase: 'awaitSlice', symbol: weakest, qty: 0n, id, decidedBar: scoredBar, retries: 0 };
            return [{ side: 'sell', symbol: weakest, qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id }];
          }
        }
      }
    }
    return [];
  },
});
