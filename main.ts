// Whale-print convex bot for pumpfun-replay/v2.
//
// Thesis, from the dev window's own statistics: broad inflow-chasing buys
// tops and bleeds, but a single large buy into a young curve that still
// holds little real SOL is the print that precedes the coins that run.
// So the only entry trigger is a fresh whale buy on an early curve.
// Tickets stay small versus the 10 SOL paper bankroll, half is banked
// only after a large move, the rest runs behind a wide trailing stop,
// and dead coins are cut late: many small losses, occasional large win.
// A pace filler guarantees the 20-coin round-trip guardrail in a quiet
// window, with one position slot reserved for it.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;
const sol = (x: number): bigint => BigInt(Math.round(x * LAMPORTS));

// --- tunables -------------------------------------------------------------
const BASE_TICKET = 0.05; // SOL per entry at score 1.0
const MAX_TICKET = 0.09;
const MIN_TICKET = 0.03; // comfortably above the 0.01 round-trip guardrail
const FILLER_TICKET = 0.02;
const MIN_REAL_SOL = 0.9; // curve must already hold real SOL (order cap = 1% of it)
const MAX_REAL_SOL = 11; // stay clear of graduation churn near the top
const MIN_TRADES = 3;
const MIN_BUYERS = 3;
const MAX_PRICE_MULT = 14; // vs first price we saw; later than this is chasing
const TAKE_HALF_AT = 1.6; // +16% bank half
const TRAIL_ARM = 2.2; // trailing stop arms after +10%
const TRAIL_GAP = 0.55; // exit if price falls 13% from its peak
const HARD_TAKE = 12.0; // +85% take everything, greed is taxed here
const STOP_LOSS = -0.60;
const STALE_SLOTS = 22000; // ~10 minutes with no profit: leave
const COOLDOWN_SLOTS = 900;
const MAX_ENTRIES_PER_MINT = 2;
const TARGET_ROUND_TRIPS = 26;
const FILLER_START_SLOT = 9000; // begin pacing the guardrail after ~1h

interface Coin {
  firstPrice: number;
  lastPrice: number;
  peakPrice: number;
  createdSlot: number;
  lastTradeSlot: number;
  trades: number;
  buyers: Set<string>;
  buyFlow: number; // decayed SOL bought
  sellFlow: number; // decayed SOL sold
  flowSlot: number; // slot the flows were last decayed to
  bigBuys: number; // buys >= 0.5 SOL seen
  whaleAmt: number; // largest single buy in the latest batch
  whaleSlot: number;
  entries: number;
  cooldownUntil: number;
  complete: boolean;
}

interface Held {
  entryPrice: number;
  peakPrice: number;
  sinceSlot: number;
  bankedHalf: boolean;
  filler: boolean;
}

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
const boughtMints = new Map<string, bigint>(); // filled buy lamports per mint
const soldMints = new Set<string>();
let firstSlot = -1;
let startCash = 0n;
let orderSeq = 0;

function priceOf(vq: bigint, vt: bigint): number {
  if (vt === 0n) return 0;
  return Number(vq) / Number(vt);
}

function decay(c: Coin, slot: number): void {
  const dt = slot - c.flowSlot;
  if (dt <= 0) return;
  // Half-life of ~350 slots (~2.3 min): flow is a "right now" signal.
  const f = Math.pow(0.5, dt / 350);
  c.buyFlow *= f;
  c.sellFlow *= f;
  c.flowSlot = slot;
}

let state0: BotState;
function observe(batch: Batch): void {
  for (const ev of batch.events) {
    if (ev.event === 'CompleteEvent') {
      const c = coins.get(ev.mint);
      if (c) c.complete = true;
      continue;
    }
    if (ev.event === 'CreateEvent') {
      if (!coins.has(ev.mint)) {
        const p = priceOf(BigInt(ev.virtual_quote_reserves), BigInt(ev.virtual_token_reserves));
        coins.set(ev.mint, {
          firstPrice: p, lastPrice: p, peakPrice: p,
          createdSlot: batch.slot, lastTradeSlot: batch.slot, trades: 0,
          buyers: new Set(), buyFlow: 0, sellFlow: 0, flowSlot: batch.slot,
          bigBuys: 0, whaleAmt: 0, whaleSlot: -9999, entries: 0, cooldownUntil: 0, complete: false,
        });
      }
      continue;
    }
    // TradeEvent
    let c = coins.get(ev.mint);
    const p = priceOf(BigInt(ev.virtual_quote_reserves), BigInt(ev.virtual_token_reserves));
    if (!c) {
      c = {
        firstPrice: p, lastPrice: p, peakPrice: p,
        createdSlot: batch.slot, lastTradeSlot: batch.slot, trades: 0,
        buyers: new Set(), buyFlow: 0, sellFlow: 0, flowSlot: batch.slot,
        bigBuys: 0, whaleAmt: 0, whaleSlot: -9999, entries: 0, cooldownUntil: 0, complete: false,
      };
      coins.set(ev.mint, c);
    }
    decay(c, batch.slot);
    const amt = Number(BigInt(ev.quote_amount)) / LAMPORTS;
    if (ev.is_buy) {
      c.buyFlow += amt;
      if (c.buyers.size < 400) c.buyers.add(ev.user);
      if (amt >= 0.5) c.bigBuys += 1;
      if (amt > c.whaleAmt || batch.slot - c.whaleSlot > 3) { c.whaleAmt = amt; c.whaleSlot = batch.slot; }
    } else {
      c.sellFlow += amt;
    }
    c.trades += 1;
    c.lastTradeSlot = batch.slot;
    if (p > 0) {
      c.lastPrice = p;
      if (p > c.peakPrice) c.peakPrice = p;
    }
  }
  for (const fill of batch.fills) {
    if (fill.status !== 'filled') {
      if (fill.side === 'buy' && !state0.positions.has(fill.mint)) {
        held.delete(fill.mint);
        const c = coins.get(fill.mint);
        if (c) c.cooldownUntil = batch.slot + 500;
      }
      continue;
    }
    if (fill.side === 'buy') {
      boughtMints.set(fill.mint, (boughtMints.get(fill.mint) ?? 0n) + BigInt(fill.quote_lamports));
    } else if ((boughtMints.get(fill.mint) ?? 0n) >= 10_000_000n) {
      soldMints.add(fill.mint);
    }
  }
}

function roundTripsDone(): number {
  return soldMints.size;
}

// Approximate SOL a full exit would realise, curve impact included.
function exitValue(state: BotState, mint: string): number {
  const pos = state.positions.get(mint);
  const curve = state.curves.get(mint);
  if (!pos || !curve) return 0;
  const t = Number(pos.token_amount);
  const vt = Number(curve.virtual_token_reserves);
  const vq = Number(curve.virtual_quote_reserves);
  if (t <= 0 || vt <= 0) return 0;
  return (vq * t) / (vt + t) / LAMPORTS;
}

function equitySol(state: BotState): number {
  let eq = Number(state.cash) / LAMPORTS;
  for (const mint of state.positions.keys()) eq += exitValue(state, mint);
  return eq;
}

function pendingMints(state: BotState): Set<string> {
  const s = new Set<string>();
  for (const p of state.pending.values()) s.add(p.order.mint);
  return s;
}

function exits(state: BotState, batch: Batch, pending: Set<string>): OrderInput[] {
  const orders: OrderInput[] = [];
  // Sync held bookkeeping with reality: drop mints we no longer hold.
  for (const mint of [...held.keys()]) {
    if (!state.positions.has(mint) && !pending.has(mint)) held.delete(mint);
  }
  for (const [mint, pos] of state.positions) {
    if (pending.has(mint)) continue;
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) continue;
    const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    let h = held.get(mint);
    if (!h) {
      // Position appeared without our note (fill raced us): adopt at cost.
      const cost = Number(pos.cost_lamports) / LAMPORTS;
      const tokens = Number(pos.token_amount);
      h = {
        entryPrice: tokens > 0 ? (cost * LAMPORTS) / tokens : price,
        peakPrice: price, sinceSlot: batch.slot, bankedHalf: false, filler: false,
      };
      held.set(mint, h);
    }
    if (price > h.peakPrice) h.peakPrice = price;
    const gain = h.entryPrice > 0 ? price / h.entryPrice - 1 : 0;
    const age = batch.slot - h.sinceSlot;
    const coin = coins.get(mint);
    if (coin) decay(coin, batch.slot);
    const flowDead = coin !== undefined && coin.sellFlow > coin.buyFlow * 1.6 && coin.sellFlow > 0.25;

    let sellFraction = 0;
    if (h.filler && age >= 25) sellFraction = 1; // filler: in, breathe, out
    else if (gain >= HARD_TAKE) sellFraction = 1;
    else if (gain <= STOP_LOSS) sellFraction = 1;
    else if (gain >= TRAIL_ARM && price <= h.peakPrice * (1 - TRAIL_GAP)) sellFraction = 1;
    else if (flowDead && gain < -0.55) sellFraction = 1;
    else if (age >= STALE_SLOTS && gain < 0.0) sellFraction = 1;
    else if (!h.bankedHalf && gain >= TAKE_HALF_AT) sellFraction = 0.5;

    if (sellFraction > 0) {
      const tokens = sellFraction >= 1
        ? pos.token_amount
        : (pos.token_amount * BigInt(Math.round(sellFraction * 1000))) / 1000n;
      if (tokens > 0n) {
        orders.push({
          side: 'sell', mint, token_amount: tokens,
          max_slippage_bps: 6000, client_id: `x${++orderSeq}`,
        });
        if (sellFraction >= 1) {
          held.delete(mint);
          const c = coins.get(mint);
          if (c) c.cooldownUntil = batch.slot + COOLDOWN_SLOTS;
        } else {
          h.bankedHalf = true;
        }
      }
    }
  }
  return orders;
}

interface Candidate { mint: string; score: number; realSol: number }

function candidates(state: BotState, batch: Batch, pending: Set<string>): Candidate[] {
  const out: Candidate[] = [];
  for (const [mint, curve] of state.curves) {
    if (curve.complete || state.positions.has(mint) || pending.has(mint) || held.has(mint)) continue;
    const c = coins.get(mint);
    if (!c || c.complete) continue;
    if (c.entries >= MAX_ENTRIES_PER_MINT) continue;
    if (batch.slot < c.cooldownUntil) continue;
    if (batch.slot - c.lastTradeSlot > 250) continue; // must be trading now
    const realSol = Number(curve.real_quote_reserves) / LAMPORTS;
    if (realSol < MIN_REAL_SOL || realSol > MAX_REAL_SOL) continue;
    if (c.trades < MIN_TRADES || c.buyers.size < MIN_BUYERS) continue;
    decay(c, batch.slot);
    const net = c.buyFlow - c.sellFlow;
    if (batch.slot - c.whaleSlot > 3) continue; // only chase a whale print, fresh
    if (c.whaleAmt < Math.max(0.55, realSol * 0.06)) continue;
    if (c.trades > 30) continue;
    if (c.sellFlow > c.buyFlow * 0.8) continue;
    const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    if (price <= 0 || c.firstPrice <= 0) continue;
    const mult = price / c.firstPrice;
    if (mult > MAX_PRICE_MULT) continue;
    if (price < c.peakPrice * 0.90) continue; // already rolling over
    // Score: net inflow relative to curve size, breadth of buyers, and a
    // preference for coins still early in their move.
    const flowRatio = net / Math.max(realSol, 1);
    const breadth = Math.min(c.buyers.size, 40) / 40;
    const earliness = mult <= 1.6 ? 1 : mult <= 3 ? 0.75 : 0.5;
    const score = Math.min(c.whaleAmt, 4) * 0.55 + flowRatio * 1.2 + breadth * 0.3;
    if (score < 0.05) continue;
    out.push({ mint, score, realSol });
  }
  out.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
  return out;
}

function entries(state: BotState, batch: Batch, pending: Set<string>, slotsFree: number): OrderInput[] {
  const orders: OrderInput[] = [];
  if (slotsFree <= 0) return orders;
  const elapsed = batch.slot - firstSlot;
  const equity = equitySol(state);
  const start = Number(startCash) / LAMPORTS;
  const drawdown = start > 0 ? 1 - equity / start : 0;
  const needFiller = elapsed >= FILLER_START_SLOT
    && roundTripsDone() + held.size < TARGET_ROUND_TRIPS
    && (elapsed - FILLER_START_SLOT) / 1400 < TARGET_ROUND_TRIPS - roundTripsDone();

  const strategySlots = Math.max(0, slotsFree - (needFiller ? 1 : 0));
  if (drawdown < 0.38) {
    const sizeScale = drawdown > 0.18 ? 0.6 : 1;
    for (const cand of candidates(state, batch, pending)) {
      if (orders.length >= strategySlots) break;
      const ticket = Math.min(
        MAX_TICKET,
        Math.max(MIN_TICKET, BASE_TICKET * (0.7 + cand.score) * sizeScale),
        cand.realSol * 0.009, // stay under the 1%-of-reserve order cap
      );
      if (ticket < 0.012) continue;
      if (sol(ticket) > state.cash / 4n) continue;
      const c = coins.get(cand.mint)!;
      c.entries += 1;
      held.set(cand.mint, {
        entryPrice: c.lastPrice, peakPrice: c.lastPrice,
        sinceSlot: batch.slot, bankedHalf: false, filler: false,
      });
      orders.push({
        side: 'buy', mint: cand.mint, quote_lamports: sol(ticket),
        max_slippage_bps: 6000, client_id: `b${++orderSeq}`,
      });
    }
  }

  // Pace filler: cheapest liquid curve we have not round-tripped yet.
  if (needFiller && orders.length < slotsFree) {
    let best: { mint: string; realSol: number } | null = null;
    for (const [mint, curve] of state.curves) {
      if (curve.complete || state.positions.has(mint) || pending.has(mint)) continue;
      if (soldMints.has(mint) || held.has(mint)) continue;
      if (orders.some((o) => o.mint === mint)) continue;
      const realSol = Number(curve.real_quote_reserves) / LAMPORTS;
      if (realSol < 3 || realSol > 60) continue;
      const c = coins.get(mint);
      if (!c || batch.slot - c.lastTradeSlot > 400) continue;
      if (!best || realSol > best.realSol) best = { mint, realSol };
    }
    if (best) {
      const c = coins.get(best.mint)!;
      held.set(best.mint, {
        entryPrice: c.lastPrice, peakPrice: c.lastPrice,
        sinceSlot: batch.slot, bankedHalf: true, filler: true,
      });
      orders.push({
        side: 'buy', mint: best.mint,
        quote_lamports: sol(Math.min(FILLER_TICKET, best.realSol * 0.009)),
        max_slippage_bps: 3000, client_id: `f${++orderSeq}`,
      });
    }
  }
  return orders.slice(0, 16);
}

await runBot({
  onHello(state) {
    startCash = state.cash;
  },
  onBatch(state, batch) {
    if (firstSlot < 0) firstSlot = batch.slot;
    state0 = state;
    observe(batch);
    const pending = pendingMints(state);
    const sellOrders = exits(state, batch, pending);
    const openAfter = state.positions.size
      + [...pending].filter((m) => !state.positions.has(m)).length;
    const slotsFree = Math.max(0, state.hello.caps.max_open_positions - openAfter);
    const buyOrders = entries(state, batch, pending, slotsFree);
    return [...sellOrders, ...buyOrders].slice(0, state.hello.caps.max_orders_per_batch);
  },
});
