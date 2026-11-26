// Hot-launch sniper for the pump.fun replay (agent-fun/replay/v2).
//
// The idea, in one line: only buy a launch that already holds serious real SOL in its first
// three slots, take a quick +10%, cut at -30%, never hold past 10 slots.
//
// Why this shape (measured on the kit's dev window, 24h, 1222 coins):
//   - Most pump.fun coins die within minutes of launch. Chasing momentum after the move is
//     already priced in: the 2-slot order latency means a bot that buys a spike fills at the
//     top. The only entries that survived the dev window were ones taken while the curve was
//     still young and liquid (real SOL >= 12 at decision time, so the 1%-of-reserve size cap
//     still allows a 0.12+ SOL buy and the fixed 105k-lamport tx fee stays a small share).
//   - Small take-profit, wide stop: TP +10% / SL -30% beat every wider-TP and tighter-SL cell
//     in the sweep (flat plateau ~+0.41..+0.46 SOL). Coins that run, run fast; coins that fall
//     often bounce back inside 10 slots, so a tight stop just locks in noise.
//   - One buy per coin, no adds: pyramiding into the same coin lost money in every sweep.
//   - No order splitting: splitting an order into pieces only multiplies the per-order tx fee.
//     With one buy + one sell per coin the run still clears the 20-coin minimum bar (57 coins
//     on the dev window).
//   - The creator selling while we hold is an exit at once: that is the rug signal.
//
// Everything here is a pure function of the batches the harness sends: no clock, no randomness,
// no I/O, no environment reads. Iteration is over insertion-ordered maps fed by the batch
// stream, so the two graded executions produce byte-identical action logs.

import { BPS, type Batch, type Bot, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

/** Lamports in one SOL. */
const LAMPORTS = 1_000_000_000n;
/** Curve fee on a sale: protocol 95 bps + creator 30 bps. */
const CURVE_FEE_BPS = 125n;

export interface Params {
  /** Youngest age (slots since create) at which a coin may be bought. */
  minAge: number;
  /** Oldest age at which a first buy may still be decided. */
  maxAge: number;
  /** Lamports to aim for per coin (each reply is still capped at 1% of real SOL). */
  stakeLamports: bigint;
  /** Smallest single buy worth paying the tx fee for. */
  minBuyLamports: bigint;
  /** Real SOL reserve window at decision time (lamports). */
  minRealSol: bigint;
  maxRealSol: bigint;
  /** Creator's own buys in the create slot: lamports window. */
  minDevBuy: bigint;
  maxDevBuy: bigint;
  /** Creator sold before entry: skip the coin. */
  skipDevSold: boolean;
  /** Slippage allowed on buys (bps): a buy whose price jumps more than this in the latency is refused. */
  buySlippageBps: number;
  /** Exit when the position is worth this much over its cost (bps). */
  tpBps: bigint;
  /** Exit when it is worth this much under its cost (bps). */
  slBps: bigint;
  /** Exit after holding this many slots. */
  maxHold: number;
  /** Exit when the creator sells while held. */
  exitOnDevSell: boolean;
}

/**
 * Tuned on the dev window with the kit's grid tool, preferring a flat region over its single
 * best cell: minRealSol 12 SOL / stake 0.3 SOL / TP +10% / SL -30% / maxHold 10 / buy slippage
 * 15% scored +0.44 SOL with 57 coins, drawdown 0.014, positive in both window halves, and
 * still +0.08 SOL without its top 3 coins and +0.17 SOL at 2x fees. Neighbouring cells
 * (TP 8-12%, SL 20-50%, minRealSol 10-12 SOL) all scored +0.41..+0.46.
 *
 * Honest caveat (stress): the 20 block surrogates of the dev window give median -0.05 SOL,
 * p10 -0.78, p90 +0.31, 11/20 losing — the dev score sits above 19/20 copies, so it leans on
 * this window's particular coins. A broader retune (minRealSol 8 SOL, TP +8% / SL -20%,
 * 127 coins, dev +0.18) stressed worse (1 of its first 7 copies positive) and lost money
 * without its top 3 coins, so this cell stays the submission: it is the best of ~100 swept
 * cells across four strategy families, not a robustly proven edge.
 */
export const DEFAULT_PARAMS: Params = {
  minAge: 0,
  maxAge: 3,
  stakeLamports: 300_000_000n,
  minBuyLamports: 5_000_000n,
  minRealSol: 12_000_000_000n,
  maxRealSol: 30_000_000_000n,
  minDevBuy: 0n,
  maxDevBuy: 2_500_000_000n,
  skipDevSold: true,
  buySlippageBps: 1500,
  tpBps: 1000n,
  slBps: 3000n,
  maxHold: 10,
  exitOnDevSell: true,
};

/** What we know about one launch, from its CreateEvent and opening trades. */
interface Launch {
  createSlot: number;
  creator: Pubkey;
  /** Creator's own buys in the create slot. */
  devBuy: bigint;
  /** The creator has sold at any point. */
  devSold: boolean;
  /** Distinct non-creator buyers seen. */
  buyers: Set<Pubkey>;
  /** Lamports bought by non-creators / sold by non-creators. */
  boughtByOthers: bigint;
  soldByOthers: bigint;
  /** Last slot a trade hit this coin. */
  lastTradeSlot: number;
  /** A buy order is out for this coin (sent, not yet resolved). */
  buySent: boolean;
  /** Never buy it again (exited, filtered out for good, or completed). */
  done: boolean;
  /** The curve completed (CompleteEvent seen). */
  complete: boolean;
}

/** A position we hold, with the bookkeeping an exit decision needs. */
interface Held {
  /** Slot the opening buy filled. */
  openedSlot: number;
  /** Tx fees paid on this position's orders so far. */
  txPaid: bigint;
  /** Whether the creator had already sold when we opened. */
  devSoldAtOpen: boolean;
}

/** What selling `tokens` against (vq, vt) would pay after curve fees. */
function sellValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const quote = (tokens * vq) / (vt + tokens);
  return quote - (quote * CURVE_FEE_BPS + BPS - 1n) / BPS;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const launches = new Map<Pubkey, Launch>();
  const held = new Map<Pubkey, Held>();
  /** Mints with a sell in flight. */
  const selling = new Set<Pubkey>();

  /** Record one batch's events into the launch table. */
  function readEvents(batch: Batch): void {
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        launches.set(e.mint, {
          createSlot: e.slot,
          creator: e.creator,
          devBuy: 0n,
          devSold: false,
          buyers: new Set(),
          boughtByOthers: 0n,
          soldByOthers: 0n,
          lastTradeSlot: e.slot,
          buySent: false,
          done: false,
          complete: false,
        });
      } else if (e.event === 'TradeEvent') {
        const c = launches.get(e.mint);
        if (c === undefined) continue;
        const sol = BigInt(e.sol_amount);
        c.lastTradeSlot = e.slot;
        const isDev = e.user === c.creator;
        if (e.is_buy) {
          if (isDev) {
            if (e.slot === c.createSlot) c.devBuy += sol;
          } else {
            c.buyers.add(e.user);
            c.boughtByOthers += sol;
          }
        } else if (isDev) {
          c.devSold = true;
        } else {
          c.soldByOthers += sol;
        }
      } else {
        // CompleteEvent.
        const c = launches.get(e.mint);
        if (c !== undefined) {
          c.complete = true;
          c.done = true;
        }
      }
    }
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      readEvents(batch);
      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = state.txFeeLamports();
      const marks = new Map<Pubkey, { vq: bigint; vt: bigint }>();
      for (const m of batch.marks) {
        marks.set(m.mint, { vq: BigInt(m.virtual_quote_reserves), vt: BigInt(m.virtual_token_reserves) });
      }

      // Fold the fills of the last reply into held / launch state.
      for (const f of batch.fills) {
        if (f.client_id.startsWith('_')) {
          // A harness force-close (curve completed, window flattened): the position is gone.
          held.delete(f.mint);
          selling.delete(f.mint);
          continue;
        }
        const launch = launches.get(f.mint);
        if (f.status === 'filled' && f.side === 'buy') {
          if (!held.has(f.mint)) {
            held.set(f.mint, {
              openedSlot: f.slot,
              txPaid: BigInt(f.tx_fee_lamports),
              devSoldAtOpen: launch?.devSold ?? false,
            });
          }
          if (launch !== undefined) launch.buySent = false;
        } else {
          // Rejected or failed: the order is done and may be retried while the launch is young.
          if (launch !== undefined && f.side === 'buy') launch.buySent = false;
          if (f.side === 'sell') selling.delete(f.mint);
        }
      }
      // A sell that resolved without a fill leaves the mint free to sell again.
      for (const mint of [...selling]) {
        let stillPending = false;
        for (const po of state.pending.values()) {
          if (po.order.mint === mint && po.order.side === 'sell') stillPending = true;
        }
        if (!stillPending) selling.delete(mint);
      }
      // Drop held entries whose position is gone and nothing is in flight.
      for (const mint of [...held.keys()]) {
        if (state.positions.has(mint) || selling.has(mint)) continue;
        let buyPending = false;
        for (const po of state.pending.values()) {
          if (po.order.mint === mint && po.order.side === 'buy') buyPending = true;
        }
        if (!buyPending) {
          held.delete(mint);
          const launch = launches.get(mint);
          if (launch !== undefined) launch.done = true;
        }
      }

      // Exits first: take profit, cut losses, never hold past maxHold, leave when the dev sells.
      for (const [mint, pos] of state.positions) {
        if (orders.length >= cap) break;
        if (selling.has(mint)) continue;
        const launch = launches.get(mint);
        let h = held.get(mint);
        if (h === undefined) {
          // A position we did not record (e.g. the opening fill arrived before this batch's
          // state was folded): track it from now, with its cost as the basis.
          h = { openedSlot: state.slot, txPaid: tx, devSoldAtOpen: launch?.devSold ?? false };
          held.set(mint, h);
        }
        let mk = marks.get(mint);
        if (mk === undefined) {
          const curve = state.curves.get(mint);
          if (curve === undefined) continue;
          mk = { vq: curve.virtual_quote_reserves, vt: curve.virtual_token_reserves };
        }
        const value = sellValue(pos.token_amount, mk.vq, mk.vt) - tx;
        const basis = pos.cost_lamports + h.txPaid;
        let exit = false;
        if (basis > 0n) {
          if (value * BPS >= basis * (BPS + p.tpBps)) exit = true;
          if (value * BPS <= basis * (BPS - p.slBps)) exit = true;
        }
        if (state.slot - h.openedSlot >= p.maxHold) exit = true;
        if (p.exitOnDevSell && launch !== undefined && launch.devSold && !h.devSoldAtOpen) exit = true;
        if (!exit) continue;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        selling.add(mint);
        if (launch !== undefined) launch.done = true;
      }

      // Entries: launches in their first maxAge slots that already hold real SOL.
      let free = state.freeCashLamports() - tx * BigInt(orders.length);
      let open = state.committedPositionCount();
      for (const [mint, launch] of launches) {
        if (orders.length >= cap) break;
        if (launch.done || launch.complete || launch.buySent) continue;
        const age = state.slot - launch.createSlot;
        if (age < p.minAge || age > p.maxAge) {
          if (age > p.maxAge) launch.done = true;
          continue;
        }
        if (open >= state.hello.caps.max_open_positions) break;
        if (state.positions.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (launch.devSold && p.skipDevSold) {
          launch.done = true;
          continue;
        }
        // Rug filter: the creator's own opening buy must be small, and the launch must not
        // already be net-sold by non-creators (a dump in progress, not a launch).
        const rq = curve.real_quote_reserves;
        if (rq < p.minRealSol || rq > p.maxRealSol) continue;
        if (launch.devBuy < p.minDevBuy || launch.devBuy > p.maxDevBuy) continue;
        if (launch.soldByOthers > launch.boughtByOthers) continue;
        // Size: the 1%-of-real-reserve cap binds first on every launch this young.
        const maxBuy = state.maxBuyLamports(mint);
        const amount = p.stakeLamports < maxBuy ? p.stakeLamports : maxBuy;
        if (amount < p.minBuyLamports) continue;
        if (free < amount + tx) continue;
        orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: p.buySlippageBps });
        free -= amount + tx;
        launch.buySent = true;
        open += 1;
      }
      return orders;
    },
  };
}
