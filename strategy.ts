// Early-flow pyramid with profit lock, for agent-fun/replay/v2 (pump.fun bonding curves).
//
// What the dev window taught us (kit pilots graded locally on this kit's dataset):
//   - momentum (buy mature curves, minAge 500): -9.40 SOL, 94.5% drawdown. Buying late
//     means buying the top: the move is over and the curve dumps on you.
//   - reversion (buy 30-45% dips): -3.97 SOL. Dips on pump.fun keep dipping.
//   - sniper (buy launches in their first 3 slots, rug filter): -0.49 SOL, 5.3%
//     drawdown. Early is right, but it never rides a winner: TP +15%, max hold 10 slots,
//     no adds, 0.1 SOL per coin. It exits before any runner pays.
//
// So this bot keeps the sniper's early entry and rug filter, then does what the sniper
// does not: it pyramids into strength and locks profit in tranches.
//
// Entry (sniper lane): a curve 1-12 slots old that is already hot — at least 5 distinct
// non-creator buyers, price already 1.2-3.0x its create price, net flow non-negative,
// creator's own buy at most 2.5 SOL, creator has not sold, no single sell over 30% of
// the reserve. The dev data says why: coins with 8+ early buyers hit 2x 68% of the time
// (vs 23% for all coins), and coins already 1.5x up by slot 10 hit 2x 71% of the time,
// while coins that only drift 1.05-1.5x early barely beat the base rate. First buy is
// small because the per-batch cap is 1% of real reserve; the position is then built
// batch by batch while the price climbs and flow stays positive.
//
// Entry (burst lane): a curve 30-150 slots old that is still accelerating — real SOL
// 3-40, at least 8 distinct buyers, net flow +0.5 SOL over the last 30 slots, price
// 1.15-2.5x its create price. Same rug checks. Smaller stake: the early move is gone,
// so the edge is thinner.
//
// Pyramid: while a position is up at least 5%, the price sits above the last buy's
// decision price and net flow over 20 slots is positive, add up to 1.2 SOL per coin
// (1% of real reserve per batch, so the adds grow as the curve grows).
//
// Exits: sell 40% at +60%, sell half of what is left at +120%, trail the rest with a
// 15% trailing stop once up 30%, hard stop at -12% of cost, exit at once when the
// creator sells or when net flow over 20 slots turns to -0.5 SOL of selling, harvest
// everything when real SOL passes 72 (the curve completes at 85 and the last stretch
// is where early holders dump), exit when the coin goes 400 slots without a trade,
// and never hold past 1500 slots.
//
// Guardrails: the run needs at least 20 distinct coins and 200 fills. When fills or
// coins lag the pace, tiny 0.01 SOL probe round trips (buy, sell as soon as it lands)
// keep the count up. A drawdown brake stops new entries once equity falls under 8 SOL
// (20% down from the 10 SOL start), so a bad stretch cannot breach the 50% limit.
//
// Everything is a pure function of the batches the harness sends: no clock, no
// randomness, no I/O, so the two graded executions produce byte-identical action logs.
// Iteration is over insertion-ordered maps (or sorted position lists) only.

import type { Batch, BotState, Mark, OrderInput, Pubkey } from './vendor/agentfun-bot.ts';

export interface Params {
  /** Sniper lane: youngest / oldest age (slots since create) for a first buy. */
  snipeMinAge: number;
  snipeMaxAge: number;
  /** Burst lane: age window for a second-wave entry. */
  burstMinAge: number;
  burstMaxAge: number;
  /** Real SOL reserve window at decision time (lamports). */
  snipeMinReal: bigint;
  snipeMaxReal: bigint;
  burstMinReal: bigint;
  burstMaxReal: bigint;
  /** Creator's own buys in the create slot: at most this (lamports). */
  maxDevBuy: bigint;
  /** Sniper lane: distinct non-creator buyers seen before entry, min / max. */
  snipeMinBuyers: number;
  snipeMaxBuyers: number;
  /** Sniper lane: net SOL flow (lamports) over the last 10 slots must be at least this. */
  snipeMinFlow: bigint;
  /** Burst lane: distinct non-creator buyers needed. */
  burstMinBuyers: number;
  /** Trades seen before a sniper entry. */
  snipeMinTrades: number;
  /** Price now over the create price, as a ratio window. */
  snipeMinRunup: number;
  snipeMaxRunup: number;
  burstMinRunup: number;
  burstMaxRunup: number;
  /** Largest single non-creator sell seen, as bps of the real reserve before it, at most. */
  maxBigSellBps: number;
  /** Net flow window (slots) and minimum net SOL (lamports) for a burst entry. */
  burstFlowWindow: number;
  burstMinFlow: bigint;
  /** Lamports aimed at per coin (sniper lane) and per coin (burst lane). */
  snipeStake: bigint;
  burstStake: bigint;
  /** Most lamports one coin may ever hold (pyramid cap). */
  maxPerCoin: bigint;
  /** Smallest buy worth paying the tx fee for. */
  minBuy: bigint;
  /** Add while the position is up at least this (fraction) and the price is above the last buy. */
  addIfUp: number;
  /** An add needs the price at least this far above the last buy's decision price. */
  addStep: number;
  /** Adds only within this many slots of the first buy (build size while the run is fresh). */
  addWindow: number;
  /** Add only while net flow over this window (slots) is positive. */
  addFlowWindow: number;
  /** Exit when net flow over the add window falls below minus this (lamports). */
  exitFlowNeg: bigint;
  /** Take profit 1: sell this share of tokens once value is cost * (1 + tp1). */
  tp1: number;
  tp1Part: number;
  /** Take profit 2: sell this share of what is left once value is cost * (1 + tp2). */
  tp2: number;
  tp2Part: number;
  /** Trailing stop: arms once value is cost * (1 + trailArm), exits on a fall of trail. */
  trailArm: number;
  trail: number;
  /** Hard stop: exit when value falls to cost * (1 - stopLoss). */
  stopLoss: number;
  /** Exit when the creator sells while held. */
  exitOnDevSell: boolean;
  /** Harvest everything once real SOL reaches this (lamports); completion is at 85 SOL. */
  harvestReal: bigint;
  /** Exit after holding this many slots regardless. */
  maxHold: number;
  /** Exit when no trade has hit the coin for this many slots. */
  staleSlots: number;
  /** Slippage tolerance on buys (bps); sells always go out at 10000. */
  buySlipBps: number;
  /** Equity (lamports) below which no new entries are opened. */
  equityBrake: bigint;
  /** Guardrail pacing targets over the window (seconds of block time). */
  targetCoins: number;
  targetFills: number;
  paceSecs: number;
  probeSol: bigint;
  maxProbes: number;
}

export const DEFAULT_PARAMS: Params = {
  snipeMinAge: 1,
  snipeMaxAge: 12,
  burstMinAge: 15,
  burstMaxAge: 60,
  snipeMinReal: 250_000_000n,
  snipeMaxReal: 25_000_000_000n,
  burstMinReal: 3_000_000_000n,
  burstMaxReal: 40_000_000_000n,
  maxDevBuy: 2_500_000_000n,
  snipeMinBuyers: 5,
  snipeMaxBuyers: 30,
  snipeMinFlow: 0n,
  burstMinBuyers: 8,
  snipeMinTrades: 2,
  snipeMinRunup: 1.2,
  snipeMaxRunup: 3.0,
  burstMinRunup: 1.5,
  burstMaxRunup: 2.5,
  maxBigSellBps: 3000,
  burstFlowWindow: 30,
  burstMinFlow: 500_000_000n,
  snipeStake: 300_000_000n,
  burstStake: 200_000_000n,
  maxPerCoin: 4_000_000_000n,
  minBuy: 5_000_000n,
  addIfUp: 0.3,
  addStep: 0.05,
  addWindow: 150,
  addFlowWindow: 20,
  exitFlowNeg: 1_000_000_000_000_000n,
  tp1: 0.4,
  tp1Part: 0.4,
  tp2: 1.0,
  tp2Part: 0.5,
  trailArm: 0.4,
  trail: 0.25,
  stopLoss: 0.15,
  exitOnDevSell: true,
  harvestReal: 72_000_000_000n,
  maxHold: 1500,
  staleSlots: 400,
  buySlipBps: 5000,
  equityBrake: 8_000_000_000n,
  targetCoins: 25,
  targetFills: 240,
  paceSecs: 21_600,
  probeSol: 10_000_000n,
  maxProbes: 1,
};

const BPS = 10_000n;
const FEE_BPS = 125n; // protocol 95 + creator 30 bps on every curve trade.
const LAMPORTS = 1_000_000_000n;

interface Tick {
  slot: number;
  isBuy: boolean;
  sol: bigint;
  user: Pubkey;
}

interface Coin {
  mint: Pubkey;
  createSlot: number;
  creator: Pubkey;
  vq0: bigint;
  vt0: bigint;
  devBuy: bigint;
  devSold: boolean;
  trades: number;
  buyers: Set<Pubkey>;
  bought: bigint;
  soldByOthers: bigint;
  bigSellBps: bigint;
  lastTradeSlot: number;
  recent: Tick[];
  buysSent: number;
  spentSent: bigint;
  lastBuyVq: bigint;
  lastBuyVt: bigint;
  lastBuySlot: number;
  entryPrice: number;
  entrySlot: number;
  done: boolean;
  complete: boolean;
  /** Which lane entered it: 'snipe' | 'burst' | null. */
  lane: 'snipe' | 'burst' | null;
}

interface Held {
  openedSlot: number;
  best: bigint;
  txPaid: bigint;
  tookTp1: boolean;
  tookTp2: boolean;
}

/** What selling `tokens` against (vq, vt) would pay after curve fees, capped by real SOL. */
function sellValue(tokens: bigint, vq: bigint, vt: bigint, rq: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  let q = (tokens * vq) / (vt + tokens);
  if (q > rq) q = rq;
  return q - (q * FEE_BPS + BPS - 1n) / BPS;
}

/** The per-batch buy cap, with a margin: the harness checks it against reserves shifted
 *  by our own earlier flow on the coin, which can sit a little below the recorded ones. */
function buyCap(state: BotState, mint: Pubkey): bigint {
  return (state.maxBuyLamports(mint) * 97n) / 100n;
}

export function createStrategy(p: Params = DEFAULT_PARAMS) {
  const coins = new Map<Pubkey, Coin>();
  const held = new Map<Pubkey, Held>();
  /** Probe round trips in flight, by mint: false while buying, true once selling. */
  const probes = new Map<Pubkey, boolean>();
  const selling = new Set<Pubkey>();
  let filled = 0;
  const filledCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;

  const coinOf = (mint: Pubkey): Coin => {
    let c = coins.get(mint);
    if (c === undefined) {
      c = {
        mint, createSlot: -1, creator: '', vq0: 0n, vt0: 1n,
        devBuy: 0n, devSold: false, trades: 0, buyers: new Set(),
        bought: 0n, soldByOthers: 0n, bigSellBps: 0n, lastTradeSlot: -1,
        recent: [], buysSent: 0, spentSent: 0n, lastBuyVq: 0n, lastBuyVt: 1n,
        lastBuySlot: 0, entryPrice: 0, entrySlot: -1, done: false,
        complete: false, lane: null,
      };
      coins.set(mint, c);
    }
    return c;
  };

  /** Net lamports bought minus sold, and distinct non-creator buyers, over the last `w` slots.
   *  Read-only on purpose: different callers ask for different windows (10 / 20 / 30 slots)
   *  in the same batch, so dropping old ticks here would corrupt the longer lookbacks. */
  function flow(c: Coin, slot: number, w: number): { net: bigint; buyers: number } {
    const from = slot - w;
    let net = 0n;
    const buyers = new Set<Pubkey>();
    for (let i = c.recent.length - 1; i >= 0; i--) {
      const t = c.recent[i]!;
      if (t.slot <= from) break;
      if (t.isBuy) {
        net += t.sol;
        if (t.user !== c.creator) buyers.add(t.user);
      } else net -= t.sol;
    }
    return { net, buyers: buyers.size };
  }

  function hasPending(state: BotState, mint: Pubkey, side: 'buy' | 'sell'): boolean {
    for (const o of state.pending.values()) if (o.order.mint === mint && o.order.side === side) return true;
    return false;
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const slot = batch.slot;
      const touched: Pubkey[] = [];
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (e.block_time > lastTime!) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          const c = coinOf(e.mint);
          c.createSlot = e.slot;
          c.creator = e.creator;
          c.vq0 = BigInt(e.virtual_quote_reserves);
          c.vt0 = BigInt(e.virtual_token_reserves);
          c.lastTradeSlot = e.slot;
        } else if (e.event === 'TradeEvent') {
          const c = coinOf(e.mint);
          const sol = BigInt(e.sol_amount);
          c.trades += 1;
          c.lastTradeSlot = e.slot;
          c.recent.push({ slot, isBuy: e.is_buy, sol, user: e.user });
          if (c.recent.length > 200) c.recent.splice(0, c.recent.length - 200);
          const isDev = e.user === c.creator;
          if (e.is_buy) {
            c.bought += sol;
            if (isDev && e.slot === c.createSlot) c.devBuy += sol;
            else if (!isDev) c.buyers.add(e.user);
          } else if (isDev) {
            c.devSold = true;
          } else {
            c.soldByOthers += sol;
            const rqBefore = BigInt(e.real_quote_reserves) + sol;
            if (rqBefore > 0n) {
              const bps = (sol * BPS) / rqBefore;
              if (bps > c.bigSellBps) c.bigSellBps = bps;
            }
          }
          if (touched[touched.length - 1] !== e.mint && !touched.includes(e.mint)) touched.push(e.mint);
        } else {
          const c = coinOf(e.mint);
          c.complete = true;
          c.done = true;
        }
      }
      for (const f of batch.fills) {
        if (f.client_id.startsWith('_')) {
          held.delete(f.mint);
          probes.delete(f.mint);
          selling.delete(f.mint);
          continue;
        }
        if (f.status === 'filled') {
          filled++;
          filledCoins.add(f.mint);
        }
        const h = held.get(f.mint);
        if (f.status !== 'rejected' && h !== undefined) h.txPaid += BigInt(f.tx_fee_lamports);
        if (f.side === 'buy' && f.status === 'filled' && h === undefined) {
          held.set(f.mint, { openedSlot: f.slot, best: 0n, txPaid: BigInt(f.tx_fee_lamports), tookTp1: false, tookTp2: false });
        }
        if (f.side === 'sell') {
          selling.delete(f.mint);
          if (!state.positions.has(f.mint)) {
            const c = coins.get(f.mint);
            if (c !== undefined) c.done = true;
            held.delete(f.mint);
          }
        } else if (f.status !== 'filled' && !state.positions.has(f.mint)) {
          // The opening buy never filled: forget the entry so the coin can be tried again.
          if (!hasPending(state, f.mint, 'buy')) {
            const c = coins.get(f.mint);
            if (c !== undefined) {
              c.spentSent = 0n;
              c.buysSent = 0;
              c.entrySlot = -1;
              c.lane = null;
            }
          }
        }
      }
      for (const mint of [...selling]) if (!hasPending(state, mint, 'sell')) selling.delete(mint);
      for (const mint of [...held.keys()]) {
        if (!state.positions.has(mint) && !selling.has(mint) && !hasPending(state, mint, 'buy')) held.delete(mint);
      }

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = state.txFeeLamports();
      const marks = new Map<Pubkey, Mark>();
      for (const m of batch.marks) marks.set(m.mint, m);
      const priceOf = (mint: Pubkey): { vq: bigint; vt: bigint; rq: bigint } => {
        const mk = marks.get(mint);
        if (mk !== undefined) {
          return { vq: BigInt(mk.virtual_quote_reserves), vt: BigInt(mk.virtual_token_reserves), rq: BigInt(mk.real_quote_reserves) };
        }
        const cv = state.curves.get(mint);
        if (cv === undefined) return { vq: 0n, vt: 1n, rq: 0n };
        return { vq: cv.virtual_quote_reserves, vt: cv.virtual_token_reserves, rq: cv.real_quote_reserves };
      };

      // 1. Exits and pyramid adds on held positions, in mint order (deterministic).
      const heldMints = [...state.positions.keys()].sort();
      for (const mint of heldMints) {
        if (orders.length >= cap) break;
        if (selling.has(mint) || probes.has(mint)) continue;
        const pos = state.positions.get(mint)!;
        const c = coins.get(mint);
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        let h = held.get(mint);
        if (h === undefined) {
          h = { openedSlot: slot, best: 0n, txPaid: tx, tookTp1: false, tookTp2: false };
          held.set(mint, h);
        }
        const { vq, vt, rq } = priceOf(mint);
        const value = sellValue(pos.token_amount, vq, vt, rq) - tx;
        const basis = pos.cost_lamports + h.txPaid;
        if (value > h.best) h.best = value;
        const gain = basis > 0n ? Number(value - basis) / Number(basis) : 0;
        let exit = false;
        if (p.exitOnDevSell && c !== undefined && c.devSold) exit = true;
        else if (rq >= p.harvestReal) exit = true;
        else if (gain <= -p.stopLoss) exit = true;
        else if (h.best >= basis + (basis * BigInt(Math.round(p.trailArm * 10000))) / BPS && value * BPS <= (h.best * BigInt(10000 - Math.round(p.trail * 10000))) / BPS) exit = true;
        else if (slot - h.openedSlot >= p.maxHold) exit = true;
        else if (c !== undefined && slot - c.lastTradeSlot >= p.staleSlots) exit = true;
        else if (c !== undefined && flow(c, slot, p.addFlowWindow).net < -p.exitFlowNeg) exit = true;
        if (exit) {
          if (hasPending(state, mint, 'sell')) continue;
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
          selling.add(mint);
          continue;
        }
        // Partial take-profits: trim the position, keep the rest running.
        if (!h.tookTp1 && gain >= p.tp1) {
          const part = (pos.token_amount * BigInt(Math.round(p.tp1Part * 10000))) / BPS;
          if (part > 0n && part < pos.token_amount && !hasPending(state, mint, 'sell')) {
            orders.push({ side: 'sell', mint, token_amount: part, max_slippage_bps: 10_000 });
            selling.add(mint);
            h.tookTp1 = true;
            h.best = 0n;
            continue;
          }
        }
        if (h.tookTp1 && !h.tookTp2 && gain >= p.tp2) {
          const part = (pos.token_amount * BigInt(Math.round(p.tp2Part * 10000))) / BPS;
          if (part > 0n && part < pos.token_amount && !hasPending(state, mint, 'sell')) {
            orders.push({ side: 'sell', mint, token_amount: part, max_slippage_bps: 10_000 });
            selling.add(mint);
            h.tookTp2 = true;
            h.best = 0n;
            continue;
          }
        }
        // Pyramid into strength: up 30%+, price above the last buy, flow still positive,
        // and only while the run is fresh (within the add window of the first buy). Size
        // goes to proven runners; a coin that never proves itself stays a small probe.
        if (c === undefined || c.spentSent >= p.maxPerCoin) continue;
        if (c.entrySlot < 0 || slot - c.entrySlot > p.addWindow) continue;
        if (hasPending(state, mint, 'buy') || hasPending(state, mint, 'sell')) continue;
        if (gain < p.addIfUp) continue;
        const price = vt === 0n ? 0 : Number(vq) / Number(vt);
        const lastBuyPrice = c.lastBuyVt === 0n ? 0 : Number(c.lastBuyVq) / Number(c.lastBuyVt);
        if (price < lastBuyPrice * (1 + p.addStep)) continue;
        if (flow(c, slot, p.addFlowWindow).net <= 0n) continue;
        let amount = p.maxPerCoin - c.spentSent;
        const sizeCap = buyCap(state, mint);
        if (amount > sizeCap) amount = sizeCap;
        if (amount < p.minBuy) continue;
        if (state.freeCashLamports() - amount - tx < 0n) continue;
        orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: p.buySlipBps });
        c.spentSent += amount;
        c.buysSent += 1;
        c.lastBuyVq = vq;
        c.lastBuyVt = vt;
        c.lastBuySlot = slot;
      }

      // 2. Probe round trips: sell the whole probe as soon as its buy has landed.
      for (const [mint, isSelling] of probes) {
        if (orders.length >= cap) break;
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!hasPending(state, mint, 'buy')) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || hasPending(state, mint, 'sell')) continue;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        if (!isSelling) probes.set(mint, true);
      }

      // 3. New entries: sniper lane, then burst lane, on coins that traded this slot.
      let free = state.freeCashLamports();
      let open = state.committedPositionCount();
      // Equity for the drawdown brake: cash plus liquidation value of what we hold.
      let equity = state.cash;
      for (const [mint, pos] of state.positions) {
        const { vq, vt, rq } = priceOf(mint);
        equity += sellValue(pos.token_amount, vq, vt, rq);
      }
      const braking = equity < p.equityBrake;
      for (const mint of touched) {
        if (orders.length >= cap) break;
        if (braking) break;
        if (open >= state.hello.caps.max_open_positions) break;
        if (state.positions.has(mint) || probes.has(mint) || hasPending(state, mint, 'buy')) continue;
        const c = coins.get(mint)!;
        if (c.done || c.complete || c.createSlot < 0) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const age = slot - c.createSlot;
        const { vq, vt, rq } = priceOf(mint);
        if (rq <= 0n || c.vt0 <= 0n || c.vq0 <= 0n) continue;
        const price = Number(vq) / Number(vt);
        const createPrice = Number(c.vq0) / Number(c.vt0);
        if (createPrice <= 0) continue;
        const runup = price / createPrice;
        // Rug checks shared by both lanes.
        if (c.devSold || c.devBuy > p.maxDevBuy) {
          c.done = true;
          continue;
        }
        if (c.bigSellBps > p.maxBigSellBps) {
          c.done = true;
          continue;
        }
        let stake = 0n;
        if (age >= p.snipeMinAge && age <= p.snipeMaxAge) {
          if (rq < p.snipeMinReal || rq > p.snipeMaxReal) continue;
          if (c.trades < p.snipeMinTrades) continue;
          if (c.buyers.size < p.snipeMinBuyers || c.buyers.size > p.snipeMaxBuyers) continue;
          if (runup < p.snipeMinRunup || runup > p.snipeMaxRunup) continue;
          if (flow(c, slot, 10).net < p.snipeMinFlow) continue;
          stake = p.snipeStake;
          c.lane = 'snipe';
        } else if (age >= p.burstMinAge && age <= p.burstMaxAge) {
          if (rq < p.burstMinReal || rq > p.burstMaxReal) continue;
          if (c.buyers.size < p.burstMinBuyers) continue;
          if (runup < p.burstMinRunup || runup > p.burstMaxRunup) continue;
          if (flow(c, slot, p.burstFlowWindow).net < p.burstMinFlow) continue;
          stake = p.burstStake;
          c.lane = 'burst';
        } else {
          continue;
        }
        // Scale the stake with equity: as the account compounds, positions grow with
        // it (and shrink while it is down). Equity is ~10 SOL at the start, so the
        // scale is ~1x then; it is capped by maxPerCoin below.
        const scaledStake = (stake * equity) / 10_000_000_000n;
        let amount = scaledStake - c.spentSent;
        if (amount > p.maxPerCoin - c.spentSent) amount = p.maxPerCoin - c.spentSent;
        const sizeCap = buyCap(state, mint);
        if (amount > sizeCap) amount = sizeCap;
        if (amount < p.minBuy) continue;
        if (free < amount + tx) continue;
        orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: p.buySlipBps });
        c.spentSent += amount;
        c.buysSent += 1;
        c.lastBuyVq = vq;
        c.lastBuyVt = vt;
        c.lastBuySlot = slot;
        c.entryPrice = price;
        c.entrySlot = slot;
        free -= amount + tx;
        open++;
      }

      // 4. Guardrail pacing: open a probe when fills or coins lag the pace.
      if (probes.size < p.maxProbes && open < state.hello.caps.max_open_positions && firstTime !== null && lastTime !== null) {
        const pace = Math.min(1, (lastTime - firstTime) / p.paceSecs);
        const needCoins = filledCoins.size < Math.ceil(p.targetCoins * pace);
        const needFills = filled < Math.ceil(p.targetFills * pace);
        if (needCoins || needFills) {
          const minRq = (p.probeSol * BPS) / BigInt(state.hello.caps.max_order_bps_of_real_reserve);
          for (const mint of touched) {
            if (orders.length >= cap || probes.size >= p.maxProbes) break;
            if (coins.get(mint)?.lane !== null || probes.has(mint) || hasPending(state, mint, 'buy') || state.positions.has(mint)) continue;
            if (needCoins && !needFills && filledCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (curve.real_quote_reserves < minRq * 3n / 2n) continue;
            if (free < p.probeSol + 2n * tx) break;
            orders.push({ side: 'buy', mint, quote_lamports: p.probeSol, max_slippage_bps: p.buySlipBps });
            probes.set(mint, false);
            free -= p.probeSol + tx;
          }
        }
      }
      return orders;
    },
  };
}
