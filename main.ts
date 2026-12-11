// Sharpest paper sprint bot.
// Restraint first: a quiet ledger outlives a loud one.
//
// Idea in one line: most fresh bonding curves go nowhere, so only pay up for a
// coin when many different wallets are already pushing its real SOL reserve
// upward together, build the position in capped tranches while that pressure
// lasts, and leave quickly when the pressure or the price gives up.
//
// Everything is decided from the hello/batch stream: slot numbers are the
// only clock, there is no randomness, and the same replay always produces
// the same orders.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;

// The final window is six hours of chain time. Slot numbers advance roughly
// 100k over that span, which is all the pacing below needs: it is used to
// spread the guardrail round trips out and to stop opening fresh risk very
// late, never as a precise end-of-window guess.
const WINDOW_SLOTS = 100_000;
const RECENT = 400; // slots of flow that count as "right now"
const FEE_KEEP = 0.9875; // what survives the curve fees on a sell, roughly

interface Flow {
  slot: number;
  buy: number; // SOL
  sell: number; // SOL
  user: string;
}

interface Coin {
  mint: string;
  creator: string | null;
  bornSlot: number | null; // create slot when we saw it, else null
  firstSeen: number;
  lastTrade: number;
  trades: number;
  buyVol: number;
  sellVol: number;
  buyers: Map<string, number>;
  creatorSold: boolean;
  flow: Flow[];
  snaps: { slot: number; price: number; real: number }[];
  peakReal: number;
}

interface HoldingMeta {
  mint: string;
  firstBuySlot: number;
  targetSol: number;
  spentSol: number; // filled buys, our own bookkeeping
  gotSol: number; // filled sells
  peakRatio: number;
  lastRatio: number;
  partialDone: boolean;
  filler: boolean;
  addingUntil: number;
  rejects: number;
  buyWaitUntil: number;
}

const coins = new Map<string, Coin>();
const metas = new Map<string, HoldingMeta>();
const boughtEnough = new Set<string>(); // filled buys totalling >= 0.01 SOL
const soldSomething = new Set<string>();
const buyTotals = new Map<string, number>();
const closedUntil = new Map<string, number>(); // mint -> slot we may look again
const timesTraded = new Map<string, number>();
let firstSlot = -1;
let fillerMint: string | null = null;

function coinFor(mint: string, slot: number): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      mint,
      creator: null,
      bornSlot: null,
      firstSeen: slot,
      lastTrade: slot,
      trades: 0,
      buyVol: 0,
      sellVol: 0,
      buyers: new Map(),
      creatorSold: false,
      flow: [],
      snaps: [],
      peakReal: 0,
    };
    coins.set(mint, c);
  }
  return c;
}

function priceOf(state: BotState, mint: string): number {
  const curve = state.curves.get(mint);
  if (!curve || curve.virtual_token_reserves === 0n) return 0;
  return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
}

function realSol(state: BotState, mint: string): number {
  const curve = state.curves.get(mint);
  return curve ? Number(curve.real_quote_reserves) / SOL : 0;
}

// What selling `tokens` would roughly return, in SOL, after curve fees.
// Constant-product against the virtual reserves, so our own size is priced in.
function sellValueSol(state: BotState, mint: string, tokens: bigint): number {
  const curve = state.curves.get(mint);
  if (!curve || tokens === 0n) return 0;
  const vt = Number(curve.virtual_token_reserves);
  const vq = Number(curve.virtual_quote_reserves) / SOL;
  const t = Number(tokens);
  if (vt <= 0 || vq <= 0) return 0;
  return (vq * t) / (vt + t) * FEE_KEEP;
}

interface RecentStats {
  buy: number;
  sell: number;
  buyers: number;
  topBuyerShare: number;
  trades: number;
}

function recentStats(c: Coin, slot: number): RecentStats {
  let buy = 0;
  let sell = 0;
  let trades = 0;
  const perBuyer = new Map<string, number>();
  for (let i = c.flow.length - 1; i >= 0; i--) {
    const f = c.flow[i];
    if (f.slot < slot - RECENT) break;
    trades++;
    buy += f.buy;
    sell += f.sell;
    if (f.buy > 0) perBuyer.set(f.user, (perBuyer.get(f.user) ?? 0) + f.buy);
  }
  let top = 0;
  for (const v of perBuyer.values()) if (v > top) top = v;
  return {
    buy,
    sell,
    buyers: perBuyer.size,
    topBuyerShare: buy > 0 ? top / buy : 1,
    trades,
  };
}

// Price change versus the snapshot closest to `back` slots ago, or null when
// we have not watched the coin that long.
function priceChange(c: Coin, slot: number, back: number, nowPrice: number): number | null {
  let best: { slot: number; price: number } | null = null;
  for (const s of c.snaps) {
    if (s.slot <= slot - back * 0.6) best = s;
    else break;
  }
  if (!best || best.price <= 0 || nowPrice <= 0) return null;
  return nowPrice / best.price - 1;
}

function roundTripsDone(state: BotState): number {
  let n = 0;
  for (const mint of boughtEnough) {
    if (soldSomething.has(mint) && !state.positions.has(mint)) n++;
  }
  return n;
}

function ingest(state: BotState, batch: Batch): Set<string> {
  const touched = new Set<string>();
  for (const f of batch.fills) {
    const meta = metas.get(f.mint);
    if (f.status === 'filled' && f.side === 'buy') {
      const sol = Number(f.quote_lamports) / SOL;
      const total = (buyTotals.get(f.mint) ?? 0) + sol;
      buyTotals.set(f.mint, total);
      if (total >= 0.01) boughtEnough.add(f.mint);
      if (meta) meta.spentSol += sol;
    } else if (f.status === 'filled' && f.side === 'sell') {
      soldSomething.add(f.mint);
      if (meta) meta.gotSol += Number(f.quote_lamports) / SOL;
      if (!state.positions.has(f.mint)) {
        // Position is closed. Losers and dumped coins stay off the list for
        // a long while; a coin we left in profit may be revisited sooner,
        // but never endlessly.
        const won = meta ? meta.gotSol >= meta.spentSol : false;
        const wait = meta?.filler ? 20_000 : won ? 2_500 : 9_000;
        closedUntil.set(f.mint, batch.slot + wait);
        timesTraded.set(f.mint, (timesTraded.get(f.mint) ?? 0) + 1);
        if (fillerMint === f.mint) fillerMint = null;
        metas.delete(f.mint);
      }
    } else if (f.status !== 'filled' && f.side === 'buy' && meta) {
      meta.rejects++;
      meta.buyWaitUntil = batch.slot + 40;
      if (meta.spentSol === 0 && meta.rejects >= 4) {
        closedUntil.set(f.mint, batch.slot + 6_000);
        if (fillerMint === f.mint) fillerMint = null;
        metas.delete(f.mint);
      }
    }
  }

  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      const c = coinFor(e.mint, e.slot);
      c.creator = e.creator;
      c.bornSlot = e.slot;
      touched.add(e.mint);
    } else if (e.event === 'TradeEvent') {
      const c = coinFor(e.mint, e.slot);
      if (c.creator === null) c.creator = e.creator;
      const sol = Number(e.quote_amount) / SOL;
      c.lastTrade = e.slot;
      c.trades++;
      if (e.is_buy) {
        c.buyVol += sol;
        c.buyers.set(e.user, (c.buyers.get(e.user) ?? 0) + sol);
        if (c.buyers.size > 600) {
          const oldest = c.buyers.keys().next().value;
          if (oldest !== undefined) c.buyers.delete(oldest);
        }
        c.flow.push({ slot: e.slot, buy: sol, sell: 0, user: e.user });
      } else {
        c.sellVol += sol;
        if (e.user === c.creator) c.creatorSold = true;
        c.flow.push({ slot: e.slot, buy: 0, sell: sol, user: e.user });
      }
      while (c.flow.length > 0 && c.flow[0].slot < e.slot - RECENT * 3) c.flow.shift();
      const real = Number(e.real_quote_reserves) / SOL;
      if (real > c.peakReal) c.peakReal = real;
      const vt = Number(e.virtual_token_reserves);
      const price = vt > 0 ? Number(e.virtual_quote_reserves) / vt : 0;
      const lastSnap = c.snaps[c.snaps.length - 1];
      if (!lastSnap || e.slot - lastSnap.slot >= 12) {
        c.snaps.push({ slot: e.slot, price, real });
        while (c.snaps.length > 0 && c.snaps[0].slot < e.slot - 3_000) c.snaps.shift();
      }
      touched.add(e.mint);
    } else {
      touched.add(e.mint);
    }
  }
  return touched;
}

// Score a coin we do not hold yet. Returns null when any hard quality gate
// fails; otherwise a ranking number where bigger means broader, cleaner
// accumulation rather than one wallet shoving the price around.
function entryScore(state: BotState, c: Coin, slot: number): number | null {
  const curve = state.curves.get(c.mint);
  if (!curve || curve.complete) return null;
  const real = realSol(state, c.mint);
  if (real < 12 || real > 72) return null;
  if (c.creatorSold) return null;
  if ((timesTraded.get(c.mint) ?? 0) >= 2) return null;
  if ((closedUntil.get(c.mint) ?? 0) > slot) return null;
  const age = c.bornSlot !== null ? slot - c.bornSlot : slot - c.firstSeen;
  if (c.bornSlot !== null && (age < 25 || age > 30_000)) return null;
  if (c.bornSlot === null && age < 120) return null;
  if (c.buyers.size < 25) return null;

  const r = recentStats(c, slot);
  if (r.buyers < 10) return null;
  if (r.buy < Math.max(1.2, 0.08 * real)) return null;
  if (r.sell > 0.35 * r.buy) return null;
  const net = r.buy - r.sell;
  if (net < 0.05 * real) return null;
  if (r.topBuyerShare > 0.35) return null;

  const change = priceChange(c, slot, RECENT, priceOf(state, c.mint));
  if (change !== null && (change < 0.0 || change > 0.6)) return null;

  const breadth = Math.min(r.buyers, 30) / 30;
  const pressure = Math.min(net / real, 0.25) / 0.25;
  const cleanliness = 1 - r.sell / Math.max(r.buy, 1e-9);
  const reserveFit = real < 8 ? real / 8 : real > 40 ? Math.max(0.3, 1 - (real - 40) / 60) : 1;
  return breadth * 1.2 + pressure * 1.6 + cleanliness * 0.8 + reserveFit * 0.5;
}

function equitySol(state: BotState): number {
  let total = Number(state.cash) / SOL;
  for (const [mint, pos] of state.positions) {
    total += sellValueSol(state, mint, pos.token_amount);
  }
  return total;
}

function pendingSide(state: BotState, mint: string, side: 'buy' | 'sell'): boolean {
  for (const p of state.pending.values()) {
    if (p.order.mint === mint && p.order.side === side) return true;
  }
  return false;
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    if (firstSlot < 0) firstSlot = slot;
    const elapsed = slot - firstSlot;
    const touched = ingest(state, batch);
    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;
    const maxPositions = state.hello.caps.max_open_positions;

    // ---- exits first: freeing a slot matters more than any new idea ----
    for (const [mint, pos] of state.positions) {
      if (orders.length >= maxOrders) break;
      if (pendingSide(state, mint, 'sell')) continue;
      const meta = metas.get(mint);
      const cost = Number(pos.cost_lamports) / SOL;
      if (cost <= 0) continue;
      const value = sellValueSol(state, mint, pos.token_amount);
      const ratio = value / cost;
      if (meta) {
        meta.lastRatio = ratio;
        if (ratio > meta.peakRatio) meta.peakRatio = ratio;
      }
      const held = meta ? slot - meta.firstBuySlot : 0;
      const c = coins.get(mint);
      const r = c ? recentStats(c, slot) : null;
      const real = realSol(state, mint);
      let exitAll = false;
      let exitHalf = false;

      if (meta?.filler) {
        if (held >= 130 || ratio >= 1.045 || ratio <= 0.93) exitAll = true;
      } else {
        if (ratio <= 0.85) exitAll = true; // hard stop, no debate
        else if (meta && meta.peakRatio >= 2.2 && ratio <= meta.peakRatio * 0.76) exitAll = true;
        else if (meta && meta.peakRatio >= 1.35 && ratio <= meta.peakRatio * 0.85) exitAll = true;
        else if (held > 2_500 && ratio < 1.2) exitAll = true; // time stop
        else if (held > 14_000) exitAll = true; // nothing runs forever here
        else if (held > 500 && ratio < 1.05 && r && r.buy - r.sell <= 0) exitAll = true;
        else if (r && r.sell > 1.8 * r.buy && r.sell > 0.05 * Math.max(real, 1) && ratio < 1.3) exitAll = true;
        else if (c && c.peakReal > 0 && real < 0.62 * c.peakReal && ratio < 1.2 && held > 300) exitAll = true;
        else if (ratio >= 2.0 && meta && !meta.partialDone) exitHalf = true;
      }

      if (exitAll) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 2_500 });
        if (meta) meta.addingUntil = 0;
      } else if (exitHalf && meta) {
        meta.partialDone = true;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount / 2n, max_slippage_bps: 1_200 });
      }
    }

    const equity = equitySol(state);
    const lateFactor = elapsed > WINDOW_SLOTS * 0.92 ? 0 : elapsed > WINDOW_SLOTS * 0.82 ? 0.45 : 1;
    const riskFactor = equity < 6.5 ? 0 : equity < 7.5 ? 0.35 : equity < 8.5 ? 0.6 : 1;
    const freeCash = Number(state.freeCashLamports()) / SOL;
    let openCost = 0;
    for (const pos of state.positions.values()) openCost += Number(pos.cost_lamports) / SOL;

    // ---- keep adding to positions whose story is still intact ----
    if (lateFactor > 0 && riskFactor > 0) {
      for (const [mint, meta] of metas) {
        if (orders.length >= maxOrders) break;
        if (meta.filler || slot > meta.addingUntil || slot < meta.buyWaitUntil) continue;
        if (pendingSide(state, mint, 'buy') || pendingSide(state, mint, 'sell')) continue;
        const remaining = meta.targetSol - meta.spentSol;
        if (remaining < 0.02) continue;
        const c = coins.get(mint);
        if (!c || c.creatorSold) continue;
        const r = recentStats(c, slot);
        if (r.sell > 0.8 * r.buy && meta.spentSol > 0) continue;
        if (meta.spentSol > 0 && meta.lastRatio > 0 && meta.lastRatio < 0.86) continue;
        const cap = Number(state.maxBuyLamports(mint)) / SOL;
        const spend = Math.min(cap * 0.55, remaining, freeCash - 0.3, 4.6 - openCost);
        if (spend < 0.015) continue;
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: BigInt(Math.floor(spend * SOL)),
          max_slippage_bps: 600,
        });
        meta.buyWaitUntil = slot + 4;
        openCost += spend;
      }
    }

    // ---- guardrail pacing: small round trips if the count lags ----
    const done = roundTripsDone(state);
    const paceTarget = Math.min(24, Math.floor((24 * elapsed) / (WINDOW_SLOTS * 0.8)));
    const fillerUrgent = elapsed > WINDOW_SLOTS * 0.8 && done < 23;
    const fillerWanted =
      fillerMint === null &&
      done < 24 &&
      (done + 2 < paceTarget || (elapsed > WINDOW_SLOTS * 0.55 && done < 14) || fillerUrgent);
    let slotsFree = maxPositions - state.committedPositionCount();
    // Count exits queued above as freeing their slot next round, not now:
    // the harness still sees those positions when this reply lands.

    // ---- fresh entries, best score first ----
    if (lateFactor > 0 && riskFactor > 0 && slotsFree > (fillerWanted ? 1 : 0)) {
      const scored: { c: Coin; score: number }[] = [];
      for (const mint of touched) {
        if (state.positions.has(mint) || metas.has(mint)) continue;
        if (pendingSide(state, mint, 'buy')) continue;
        const c = coins.get(mint);
        if (!c) continue;
        const score = entryScore(state, c, slot);
        if (score !== null) scored.push({ c, score });
      }
      scored.sort((a, b) => b.score - a.score || (a.c.mint < b.c.mint ? -1 : 1));
      for (const { c, score } of scored) {
        if (orders.length >= maxOrders) break;
        if (slotsFree <= (fillerWanted ? 1 : 0)) break;
        const real = realSol(state, c.mint);
        const quality = Math.min(1.25, 0.7 + score / 4);
        const target = Math.max(0.22, Math.min(1.0, 0.05 * real)) * quality * riskFactor * lateFactor;
        const cap = Number(state.maxBuyLamports(c.mint)) / SOL;
        const spend = Math.min(cap * 0.55, target, freeCash - 0.3, 4.6 - openCost);
        if (spend < 0.02) continue;
        metas.set(c.mint, {
          mint: c.mint,
          firstBuySlot: slot,
          targetSol: target,
          spentSol: 0,
          gotSol: 0,
          peakRatio: 1,
          lastRatio: 1,
          partialDone: false,
          filler: false,
          addingUntil: slot + 450,
          rejects: 0,
          buyWaitUntil: slot + 4,
        });
        orders.push({
          side: 'buy',
          mint: c.mint,
          quote_lamports: BigInt(Math.floor(spend * SOL)),
          max_slippage_bps: 600,
        });
        slotsFree--;
        openCost += spend;
      }
    }

    // ---- filler entry on a liquid, active coin we have not used ----
    if (fillerWanted && slotsFree > 0 && orders.length < maxOrders && elapsed < WINDOW_SLOTS * 0.98) {
      let best: Coin | null = null;
      let bestReal = 0;
      for (const mint of touched) {
        if (state.positions.has(mint) || metas.has(mint) || boughtEnough.has(mint)) continue;
        if ((closedUntil.get(mint) ?? 0) > slot) continue;
        const c = coins.get(mint);
        if (!c || c.creatorSold) continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        const real = realSol(state, mint);
        if (real < (fillerUrgent ? 3 : 5) || real > 75) continue;
        if (Number(state.maxBuyLamports(mint)) / SOL < 0.026) continue;
        const r = recentStats(c, slot);
        if (r.trades < (fillerUrgent ? 5 : 8) || r.buy < (fillerUrgent ? 0.2 : 0.4)) continue;
        if (!fillerUrgent && r.sell > r.buy) continue;
        if (real > bestReal) {
          best = c;
          bestReal = real;
        }
      }
      if (best) {
        fillerMint = best.mint;
        metas.set(best.mint, {
          mint: best.mint,
          firstBuySlot: slot,
          targetSol: 0.025,
          spentSol: 0,
          gotSol: 0,
          peakRatio: 1,
          lastRatio: 1,
          partialDone: true,
          filler: true,
          addingUntil: 0,
          rejects: 0,
          buyWaitUntil: slot + 10_000,
        });
        orders.push({
          side: 'buy',
          mint: best.mint,
          quote_lamports: BigInt(Math.floor(0.025 * SOL)),
          max_slippage_bps: 800,
        });
      }
    }

    return orders;
  },
});
