// Reserve-crossing completion ride for the pump.fun 6h paper sprint.
//
// Idea (from offline analysis of the dev window, not copied from any baseline):
// a bonding curve whose real SOL reserve has just crossed 20 SOL has proven it can
// attract sustained net inflow. Most such coins still crash, but the ones that keep
// climbing run far, so the trade is: buy the crossing, take profit fast (+18%),
// cut fast (-10%), and trail the rest tightly (4% off the peak once up 5%).
// Two filters keep the losers small: skip a coin when more than 20 distinct wallets
// bought it before the crossing (a crowded launch dumps harder), and skip it when
// the creator already sold before the crossing. A third guard: a coin is only bought
// while its real reserve is still at or above 20 SOL at decision time. The sweep
// validated buying the crossing, not buying a coin that once crossed and then dumped,
// so a crossing that has already retraced is not chased; this also makes entries
// depend on the coin's current state rather than on a stale historical event, which
// is the order-sensitive part the block-bootstrap stress test punishes (median -0.42
// SOL over 20 resampled copies). One trade per coin, no re-entry.
// Size is built in ~0.2 SOL tranches (the 1%-of-real-reserve cap allows ~0.2 SOL
// per reply at 20 SOL) up to 0.6 SOL, adding a tranche only once the position is
// already up 5%, so losers stay small and winners get size.
//
// Pure function of the batch stream: no clock, no randomness, no I/O, deterministic
// iteration over insertion-ordered maps, so the two graded executions agree.

import { LAMPORTS_PER_SOL, runBot, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

// ---- tunables (swept offline on the dev window; the plateau around these is broad) ----
const CROSS_SOL = 20; // real SOL reserve a curve must cross to become a candidate
const STAKE_LAMPORTS = (LAMPORTS_PER_SOL * 6n) / 10n; // 0.6 SOL max per position
const MIN_BUY_LAMPORTS = LAMPORTS_PER_SOL / 20n; // 0.05 SOL smallest buy worth the tx fee
const MAX_BUYERS_AT_CROSS = 20; // distinct buyers before the crossing, at most
const SKIP_CREATOR_SOLD = true; // skip when the creator sold before the crossing
const TAKE_PROFIT = 0.18; // sell all when mark / cost >= 1 + TP
const STOP_LOSS = 0.1; // sell all when mark / cost <= 1 - SL
const TRAIL_ARM = 0.05; // trailing stop arms once the peak reaches 1 + ARM
const TRAIL = 0.04; // sell when mark falls this far below the peak
const ADD_MIN_GAIN = 0.05; // second tranche needs mark / cost >= 1 + this: only scale
// into a position that has already proven itself by rising 5% (the point the
// trailing stop arms). Losers therefore stay at first-tranche size (~0.2 SOL)
// instead of being topped up to 0.6 SOL while flat or drifting down, which is
// what fattens the losing tail the stress test exposes.
const BUY_SLIPPAGE_BPS = 500; // buys refuse a fill >5% worse than decision-time
const SELL_SLIPPAGE_BPS = 10_000; // sells never refuse on price: exit first

interface CurveNote {
  rqSol: number; // real SOL reserve, last seen
  price: number; // SOL per token (virtual quote / virtual token), last seen
  complete: boolean;
  createdSlot: number | null;
  crossSlot: number | null; // slot whose trade first took real SOL to CROSS_SOL
  buyers: Set<Pubkey>; // distinct buyers seen before the crossing
  creator: Pubkey | null;
  creatorSold: boolean; // creator sold before the crossing
  buyersAtCross: number;
  creatorSoldAtCross: boolean;
}

interface HeldNote {
  peak: number; // best mark / cost seen since entry
  entrySlot: number;
}

const curves = new Map<Pubkey, CurveNote>();
const held = new Map<Pubkey, HeldNote>();
const done = new Set<Pubkey>(); // coins already traded once: never re-entered

function priceOf(vq: bigint, vt: bigint): number {
  return vt === 0n ? 0 : Number(vq) / Number(vt);
}

function noteFor(mint: Pubkey): CurveNote {
  let c = curves.get(mint);
  if (c === undefined) {
    c = {
      rqSol: 0,
      price: 0,
      complete: false,
      createdSlot: null,
      crossSlot: null,
      buyers: new Set(),
      creator: null,
      creatorSold: false,
      buyersAtCross: 0,
      creatorSoldAtCross: false,
    };
    curves.set(mint, c);
  }
  return c;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const { slot, events } = batch;
    const orders: OrderInput[] = [];
    const candidates: { mint: Pubkey; rqSol: number }[] = [];

    for (const e of events) {
      if (e.event === 'CreateEvent') {
        const c = noteFor(e.mint);
        c.createdSlot = e.slot;
        c.creator = e.creator;
        c.price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      } else if (e.event === 'TradeEvent') {
        const c = noteFor(e.mint);
        const rqSol = Number(BigInt(e.real_quote_reserves)) / 1e9;
        const price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        if (c.crossSlot === null) {
          if (e.is_buy) c.buyers.add(e.user);
          if (!e.is_buy && c.creator !== null && e.user === c.creator) c.creatorSold = true;
          if (c.creator === null) c.creator = e.creator;
          if (c.rqSol < CROSS_SOL && rqSol >= CROSS_SOL) {
            c.crossSlot = slot;
            c.buyersAtCross = c.buyers.size;
            c.creatorSoldAtCross = c.creatorSold;
          }
        }
        c.rqSol = rqSol;
        c.price = price;
        if (
          rqSol >= CROSS_SOL &&
          c.crossSlot !== null &&
          !c.complete &&
          !done.has(e.mint) &&
          !state.positions.has(e.mint) &&
          !hasPendingBuy(state, e.mint) &&
          c.buyersAtCross <= MAX_BUYERS_AT_CROSS &&
          (!SKIP_CREATOR_SOLD || !c.creatorSoldAtCross)
        ) {
          candidates.push({ mint: e.mint, rqSol });
        }
      } else {
        // CompleteEvent: the curve is over; the harness closes any position in it.
        const c = noteFor(e.mint);
        c.complete = true;
        held.delete(e.mint);
      }
    }

    // Exits first: take profit, stop loss, trailing stop; otherwise add a tranche.
    const txFee = state.txFeeLamports();
    for (const [mint, pos] of state.positions) {
      const c = curves.get(mint);
      if (c === undefined || c.complete || c.price <= 0) continue;
      const costPrice = Number(pos.cost_lamports) / Number(pos.token_amount);
      if (costPrice <= 0) continue;
      const ratio = c.price / costPrice;
      const h = held.get(mint) ?? { peak: ratio, entrySlot: slot };
      if (ratio > h.peak) h.peak = ratio;
      held.set(mint, h);
      if (ratio >= 1 + TAKE_PROFIT || ratio <= 1 - STOP_LOSS || (h.peak >= 1 + TRAIL_ARM && ratio <= h.peak * (1 - TRAIL))) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
        held.delete(mint);
        done.add(mint);
        continue;
      }
      const invested = Number(pos.cost_lamports) / 1e9;
      if (ratio >= 1 + ADD_MIN_GAIN && invested < Number(STAKE_LAMPORTS) / 1e9 && orders.length < state.hello.caps.max_orders_per_batch) {
        const cap = state.maxBuyLamports(mint);
        let amt = STAKE_LAMPORTS - BigInt(Math.floor(invested * 1e9));
        if (amt > cap) amt = cap;
        if (amt >= MIN_BUY_LAMPORTS && state.freeCashLamports() >= amt + txFee) {
          orders.push({ side: 'buy', mint, quote_lamports: amt, max_slippage_bps: BUY_SLIPPAGE_BPS });
        }
      }
    }
    if (orders.length >= state.hello.caps.max_orders_per_batch) return orders;

    // Entries: highest real reserve first (closest to completion), one buy per coin.
    const openSlots = state.hello.caps.max_open_positions - state.committedPositionCount();
    if (openSlots <= 0 || candidates.length === 0) return orders;
    const byMint = new Map<Pubkey, { mint: Pubkey; rqSol: number }>();
    for (const cd of candidates) {
      const prev = byMint.get(cd.mint);
      if (prev === undefined || cd.rqSol > prev.rqSol) byMint.set(cd.mint, cd);
    }
    const list = [...byMint.values()].sort((a, b) => b.rqSol - a.rqSol);
    let free = state.freeCashLamports();
    for (const cd of list.slice(0, openSlots)) {
      if (orders.length >= state.hello.caps.max_orders_per_batch) break;
      const cap = state.maxBuyLamports(cd.mint);
      let amt = STAKE_LAMPORTS;
      if (amt > cap) amt = cap;
      if (amt < MIN_BUY_LAMPORTS) continue;
      if (free < amt + txFee) continue;
      orders.push({ side: 'buy', mint: cd.mint, quote_lamports: amt, max_slippage_bps: BUY_SLIPPAGE_BPS });
      free -= amt + txFee;
      held.set(cd.mint, { peak: 1, entrySlot: slot });
      done.add(cd.mint);
    }
    return orders;
  },
});

function hasPendingBuy(state: BotState, mint: Pubkey): boolean {
  for (const p of state.pending.values()) {
    if (p.order.side === 'buy' && p.order.mint === mint) return true;
  }
  return false;
}
