// Steady-Hour Banker: a pump.fun launch sniper with an hourly Sharpe equalizer,
// for agent-fun/replay/v2 (pump.fun bonding curves).
//
// Idea: hourly Sharpe is mean/std of the six hourly equity returns, so the bot
// manages each hour like a budget. It buys only fresh launches that pass a rug
// filter (creator has not sold, a small creator buy, a few real buyers, positive
// recent net flow, a real SOL reserve big enough that the 1% order cap still
// clears the 0.01 SOL round-trip minimum), exits fast (take-profit / stop-loss /
// max hold / creator sells), and — the part that makes the hours look alike —
// stops opening new positions for the rest of the hour once the hour's
// mark-to-market equity change has reached the hourly profit target, and again
// once it has fallen to the hourly loss brake — on a braked hour the open
// positions are closed at once so the hour cannot drift further down. Good hours
// bank a small, nearly identical gain; bad hours are cut short instead of
// bleeding. A pure function of the batches it is fed: no clock, no randomness,
// no I/O.

import { BPS, type BotState, type Batch, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Youngest age (slots since create) at which a coin may be bought. */
  minAge: number;
  /** Oldest age at which a first buy may still be decided. */
  maxAge: number;
  /** Lamports to aim for per coin (each buy still capped at 1% of real SOL). */
  stakeLamports: number;
  /** Smallest single buy worth paying the tx fee for. */
  minBuyLamports: number;
  /** Real SOL reserve window at decision time (lamports). */
  minRealSol: number;
  maxRealSol: number;
  /** Creator's own buys in the create slot: lamports window. */
  minDevBuy: number;
  maxDevBuy: number;
  /** Trades seen and distinct (non-creator) buyers seen before entry. */
  minTrades: number;
  minBuyers: number;
  /** Distinct non-creator buyers before entry, at most: a launch bundled by many wallets is a dump in waiting. */
  maxBuyers: number;
  /** Largest single non-creator sell seen, as bps of the real SOL reserve before it, at most. */
  maxBigSellBps: number;
  /** Price now over the create price, as bps: window. */
  minRunupBps: number;
  maxRunupBps: number;
  /** The recent-flow window (slots) and what it must show. */
  flowWindow: number;
  minFlowLamports: number;
  minRecentBuyers: number;
  /** Creator sold before entry: skip the coin. */
  skipDevSold: boolean;
  /** Slippage allowed on buys (bps). */
  buySlippageBps: number;
  /** Exit when the position is worth this much over its cost (bps). */
  tpBps: number;
  /** Exit when it is worth this much under its cost (bps). */
  slBps: number;
  /** Exit after holding this many slots. */
  maxHold: number;
  /** Exit when the creator sells while held. */
  exitOnDevSell: boolean;
  /** Exit when no trade has hit the coin for this many slots. */
  staleSlots: number;
  /** Hourly profit target (lamports of equity change): stop new entries once reached. */
  hourTargetLamports: number;
  /** Hourly loss brake (lamports of equity change, negative): stop new entries once reached. */
  hourBrakeLamports: number;
}

export const DEFAULT_PARAMS: Params = {
  minAge: 5,
  maxAge: 60,
  stakeLamports: 100_000_000,
  minBuyLamports: 10_000_000,
  minRealSol: 1_000_000_000,
  maxRealSol: 30_000_000_000,
  minDevBuy: 0,
  maxDevBuy: 2_500_000_000,
  minTrades: 1,
  minBuyers: 0,
  maxBuyers: 4,
  maxBigSellBps: 10_000,
  minRunupBps: 0,
  maxRunupBps: 100_000,
  flowWindow: 10,
  minFlowLamports: 0,
  minRecentBuyers: 0,
  skipDevSold: true,
  buySlippageBps: 10_000,
  tpBps: 1_500,
  slBps: 1_200,
  maxHold: 30,
  exitOnDevSell: true,
  staleSlots: 1_000_000,
  hourTargetLamports: 15_000_000,
  hourBrakeLamports: -10_000_000,
};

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
  trades: number;
  buyers: Set<Pubkey>;
  bought: bigint;
  soldByOthers: bigint;
  bigSellBps: bigint;
  devSold: boolean;
  lastTradeSlot: number;
  recent: Tick[];
  done: boolean;
  complete: boolean;
}

interface Held {
  openedSlot: number;
  txPaid: bigint;
  devSoldAtOpen: boolean;
}

export interface Strategy {
  onBatch(state: BotState, batch: Batch): OrderInput[];
}

const FEE_BPS = 125n;

/** What selling `tokens` against (vq, vt) would pay after curve fees (protocol + creator, 95 + 30 bps). */
function sellValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const q = (tokens * vq) / (vt + tokens);
  return q - (q * FEE_BPS + BPS - 1n) / BPS;
}

export function createStrategy(params: Params = DEFAULT_PARAMS): Strategy {
  const P = params;
  const coins = new Map<Pubkey, Coin>();
  const held = new Map<Pubkey, Held>();
  /** Mints with a sell in flight. */
  const selling = new Set<Pubkey>();
  const stake = BigInt(P.stakeLamports);
  const minBuy = BigInt(P.minBuyLamports);
  let t0: number | null = null;
  let curHour = 0;
  let hourStartEquity: bigint | null = null;
  let hourGated = false;
  /** 'brake' when the hour hit the loss brake: open positions are closed at once so the hour cannot drift further down. */
  let gateReason: 'target' | 'brake' | null = null;

  function readEvents(batch: Batch): void {
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        coins.set(e.mint, {
          mint: e.mint,
          createSlot: e.slot,
          creator: e.creator,
          vq0: BigInt(e.virtual_quote_reserves),
          vt0: BigInt(e.virtual_token_reserves),
          devBuy: 0n,
          trades: 0,
          buyers: new Set(),
          bought: 0n,
          soldByOthers: 0n,
          bigSellBps: 0n,
          devSold: false,
          lastTradeSlot: e.slot,
          recent: [],
          done: false,
          complete: false,
        });
      } else if (e.event === 'TradeEvent') {
        const c = coins.get(e.mint);
        if (c === undefined) continue;
        const sol = BigInt(e.sol_amount);
        c.trades += 1;
        c.lastTradeSlot = e.slot;
        c.recent.push({ slot: e.slot, isBuy: e.is_buy, sol, user: e.user });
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
      } else {
        const c = coins.get(e.mint);
        if (c !== undefined) {
          c.complete = true;
          c.done = true;
        }
      }
    }
  }

  /** Net lamports bought minus sold and the distinct buyers, over the last flowWindow slots. */
  function flow(c: Coin, slot: number): { net: bigint; buyers: number } {
    const from = slot - P.flowWindow;
    let drop = 0;
    while (drop < c.recent.length && c.recent[drop]!.slot <= from) drop++;
    if (drop > 0) c.recent.splice(0, drop);
    let net = 0n;
    const buyers = new Set<Pubkey>();
    for (const t of c.recent) {
      if (t.isBuy) {
        net += t.sol;
        if (t.user !== c.creator) buyers.add(t.user);
      } else net -= t.sol;
    }
    return { net, buyers: buyers.size };
  }

  function hasPendingBuy(state: BotState, mint: Pubkey): boolean {
    for (const p of state.pending.values()) if (p.order.mint === mint && p.order.side === 'buy') return true;
    return false;
  }

  function hasPendingSell(state: BotState, mint: Pubkey): boolean {
    for (const p of state.pending.values()) if (p.order.mint === mint && p.order.side === 'sell') return true;
    return false;
  }

  /** Mark-to-market equity: cash plus each position's net sell value less one tx fee. */
  function equity(state: BotState, marks: Map<Pubkey, { vq: bigint; vt: bigint }>): bigint {
    const tx = state.txFeeLamports();
    let e = state.cash;
    for (const [mint, pos] of state.positions) {
      let mk = marks.get(mint);
      if (mk === undefined) {
        const cv = state.curves.get(mint);
        if (cv === undefined) continue;
        mk = { vq: cv.virtual_quote_reserves, vt: cv.virtual_token_reserves };
      }
      e += sellValue(pos.token_amount, mk.vq, mk.vt) - tx;
    }
    return e;
  }

  return {
    onBatch(state, batch) {
      readEvents(batch);
      let bt: number | null = null;
      for (const e of batch.events) if (typeof e.block_time === 'number') bt = e.block_time;
      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = state.txFeeLamports();
      const marks = new Map<Pubkey, { vq: bigint; vt: bigint }>();
      for (const m of batch.marks) marks.set(m.mint, { vq: BigInt(m.virtual_quote_reserves), vt: BigInt(m.virtual_token_reserves) });

      // Hourly budget: roll the hour on block_time, snapshot equity at the boundary.
      if (bt !== null) {
        if (t0 === null) {
          t0 = bt;
          hourStartEquity = equity(state, marks);
          hourGated = false;
          gateReason = null;
        } else {
          const h = Math.floor((bt - t0) / 3600);
          if (h !== curHour) {
            curHour = h;
            hourStartEquity = equity(state, marks);
            hourGated = false;
            gateReason = null;
          }
        }
      }
      if (hourStartEquity !== null && !hourGated) {
        const change = equity(state, marks) - hourStartEquity;
        if (change >= BigInt(P.hourTargetLamports)) {
          hourGated = true;
          gateReason = 'target';
        } else if (change <= BigInt(P.hourBrakeLamports)) {
          hourGated = true;
          gateReason = 'brake';
        }
      }

      for (const f of batch.fills) {
        if (f.client_id.startsWith('_')) {
          held.delete(f.mint);
          selling.delete(f.mint);
          continue;
        }
        const h = held.get(f.mint);
        if (f.status !== 'rejected' && h !== undefined) h.txPaid += BigInt(f.tx_fee_lamports);
        if (f.side === 'buy' && f.status === 'filled' && h === undefined) {
          held.set(f.mint, { openedSlot: f.slot, txPaid: BigInt(f.tx_fee_lamports), devSoldAtOpen: coins.get(f.mint)?.devSold ?? false });
        }
      }
      for (const mint of [...selling]) if (!hasPendingSell(state, mint)) selling.delete(mint);
      for (const mint of [...held.keys()]) {
        if (!state.positions.has(mint) && !selling.has(mint) && !hasPendingBuy(state, mint)) held.delete(mint);
      }

      // Exits first: always run, even in a gated hour.
      for (const [mint, pos] of state.positions) {
        if (orders.length >= cap) break;
        if (selling.has(mint)) continue;
        const c = coins.get(mint);
        let h = held.get(mint);
        if (h === undefined) {
          h = { openedSlot: state.slot, txPaid: tx, devSoldAtOpen: c?.devSold ?? false };
          held.set(mint, h);
        }
        let mk = marks.get(mint);
        if (mk === undefined) {
          const cv = state.curves.get(mint);
          if (cv === undefined) continue;
          mk = { vq: cv.virtual_quote_reserves, vt: cv.virtual_token_reserves };
        }
        const value = sellValue(pos.token_amount, mk.vq, mk.vt) - tx;
        const basis = pos.cost_lamports + h.txPaid;
        let exit = false;
        // On a braked hour, close everything at once: the hour is over, do not let open positions drift it further down.
        if (gateReason === 'brake') exit = true;
        if (basis > 0n) {
          if (value * BPS >= basis * (BPS + BigInt(P.tpBps))) exit = true;
          if (value * BPS <= basis * (BPS - BigInt(P.slBps))) exit = true;
        }
        if (state.slot - h.openedSlot >= P.maxHold) exit = true;
        if (c !== undefined) {
          if (P.exitOnDevSell && c.devSold && !h.devSoldAtOpen) exit = true;
          if (state.slot - c.lastTradeSlot >= P.staleSlots) exit = true;
        }
        if (!exit) continue;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        selling.add(mint);
        if (c !== undefined) c.done = true;
      }

      // Entries: skipped for the rest of the hour once the hour is gated.
      if (!hourGated) {
        let free = state.freeCashLamports() - tx * BigInt(orders.length);
        let open = state.committedPositionCount();
        for (const c of coins.values()) {
          if (orders.length >= cap) break;
          if (c.done || c.complete) continue;
          const age = state.slot - c.createSlot;
          if (age > P.maxAge) {
            c.done = true;
            continue;
          }
          if (age < P.minAge) continue;
          if (open >= state.hello.caps.max_open_positions) continue;
          const curve = state.curves.get(c.mint);
          if (curve === undefined || curve.complete) continue;
          if (c.devSold && P.skipDevSold) {
            c.done = true;
            continue;
          }
          // Rug filter.
          const rq = curve.real_quote_reserves;
          if (rq < BigInt(P.minRealSol) || rq > BigInt(P.maxRealSol)) continue;
          if (c.devBuy < BigInt(P.minDevBuy) || c.devBuy > BigInt(P.maxDevBuy)) continue;
          if (c.trades < P.minTrades || c.buyers.size < P.minBuyers || c.buyers.size > P.maxBuyers) continue;
          if (c.bigSellBps > BigInt(P.maxBigSellBps)) continue;
          const runup = (curve.virtual_quote_reserves * c.vt0 * BPS) / (curve.virtual_token_reserves * c.vq0);
          if (runup > BigInt(P.maxRunupBps) || runup < BigInt(P.minRunupBps)) continue;
          const fl = flow(c, state.slot);
          if (fl.net < BigInt(P.minFlowLamports) || fl.buyers < P.minRecentBuyers) continue;
          const maxBuy = state.maxBuyLamports(c.mint);
          const amount = stake < maxBuy ? stake : maxBuy;
          if (amount < minBuy) continue;
          if (free < amount + tx) continue;
          orders.push({ side: 'buy', mint: c.mint, quote_lamports: amount, max_slippage_bps: P.buySlippageBps });
          free -= amount + tx;
          c.done = true;
          open += 1;
        }
      }
      return orders;
    },
  };
}
