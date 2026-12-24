// Clean Pump.fun 6H paper-trading strategy.
//
// Idea in one line: rent short bursts of proven momentum, never chase a fresh
// launch and never marry a coin. A curve has to show real SOL already in it,
// a recent tape dominated by several distinct buyers, and a mark price that
// is rising but not vertical. Positions are small and flat-sized, exits are
// mechanical, and an internal pace clock loosens the entry bar over the
// window so the bot always completes enough round trips to qualify.
//
// Everything is a pure function of the batches seen so far: no clock, no
// environment, no randomness, so two runs over the same data agree exactly.

import {
  LAMPORTS_PER_SOL,
  type Batch,
  type BotState,
  type OrderInput,
  type Pubkey,
} from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// ---- sizing ---------------------------------------------------------------
// Flat stake: with 10 SOL of capital and at most 5 open positions, risking
// ~0.08 SOL a trade keeps a full book under 5% of capital, so even a string
// of total losses cannot threaten the 50% drawdown guardrail. The harness
// caps one reply's buys at 1% of a curve's real SOL reserve, so the stake is
// also capped by that; below 0.03 SOL the fixed tx fees start to matter
// against the ~1.25%-per-side curve fees, so smaller caps are skipped
// unless the pace clock says we are badly behind.
const TARGET_STAKE = 80_000_000n; // 0.08 SOL
const MIN_STAKE = 30_000_000n; // 0.03 SOL
const MIN_STAKE_DESPERATE = 12_000_000n; // 0.012 SOL, still above the 0.01 round-trip floor

// ---- entry window ---------------------------------------------------------
// Real reserve band: under ~2 SOL a curve is still mostly its creator and
// one sniper; over ~45 SOL it is late, crowded, and close to completion
// where upside compresses. The sweet spot is a curve that strangers have
// already funded but that still has room to run.
const RESERVE_MIN = 2.0; // SOL
const RESERVE_MAX = 45.0; // SOL
const FLOW_WINDOW = 150; // slots of tape judged for entry (~1 minute)
const PRICE_LOOKBACK = 150; // slots for the momentum check
const CREATOR_SELL_BAN = 300; // slots after a creator sell before we may enter
const MIN_TRADES_SEEN = 15; // a tape, not a single print

// ---- exits ----------------------------------------------------------------
const HARD_STOP = 0.82; // mark value / cost
const TRAIL_ARM = 1.18; // peak ratio that arms the trailing stop
const TRAIL_GIVEBACK = 0.84; // exit at 84% of the peak ratio once armed
const TAKE_PROFIT = 2.2; // bank a double-plus outright
const FADE_MIN_HOLD = 240; // slots before a flat, quiet tape is cut
const QUIET_SLOTS = 500; // no trades at all on the curve: recycle capital
const MAX_HOLD = 2400; // slots (~16 minutes): momentum or out

// ---- pace -----------------------------------------------------------------
// The guardrail needs round trips of >= 0.01 SOL on at least 20 distinct
// coins. We aim for 26 entries, front-loaded: if entries lag the schedule
// below, the entry bar relaxes in tiers rather than failing the guardrail
// while waiting for perfect setups. Slots are counted from the first batch
// seen, since absolute slot numbers say nothing about the window.
const PACE_SCHEDULE: ReadonlyArray<readonly [number, number]> = [
  // [elapsed slots, entries that should exist by then]
  [6_000, 4],
  [15_000, 10],
  [28_000, 17],
  [40_000, 22],
];

interface TapePrint {
  slot: number;
  buy: boolean;
  sol: number; // lamports, as a float; only ratios are taken from it
  user: Pubkey;
  creatorSell: boolean;
}

interface CoinWatch {
  prints: TapePrint[]; // recent prints, oldest first, capped
  priceMarks: Array<readonly [number, number]>; // [slot, mark price], capped
  lastTradeSlot: number;
  lastCreatorSellSlot: number; // -1 if none seen
  creator: Pubkey | null;
}

interface HeldInfo {
  entrySlot: number;
  peakRatio: number;
}

interface SentOrder {
  mint: Pubkey;
  side: 'buy' | 'sell';
}

const MAX_PRINTS = 240;
const MAX_PRICE_MARKS = 240;

export class CleanMomentumStrategy {
  private firstSlot = -1;
  private orderSeq = 0;
  private readonly watch = new Map<Pubkey, CoinWatch>();
  private readonly held = new Map<Pubkey, HeldInfo>();
  private readonly everBought = new Set<Pubkey>(); // one buy per coin, ever
  private readonly attempts = new Map<Pubkey, number>();
  private readonly cooldownUntil = new Map<Pubkey, number>();
  private readonly sent = new Map<string, SentOrder>();
  private entriesFilled = 0;
  private batchesSeen = 0;

  onBatch(state: BotState, batch: Batch): OrderInput[] {
    if (this.firstSlot < 0) this.firstSlot = batch.slot;
    this.batchesSeen += 1;
    this.ingestFills(batch);
    this.ingestEvents(state, batch);
    if (this.batchesSeen % 500 === 0) this.prune(batch.slot, state);

    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;

    // Exits first: freeing a slot and banking a result always outranks a
    // new entry competing for the same reply space.
    for (const mint of [...state.positions.keys()].sort()) {
      if (orders.length >= maxOrders) break;
      const exit = this.exitOrder(state, batch, mint);
      if (exit !== null) orders.push(exit);
    }

    const buys = this.entryOrders(state, batch, maxOrders - orders.length);
    for (const buy of buys) orders.push(buy);
    return orders;
  }

  // ------------------------------------------------------------------ fills
  private ingestFills(batch: Batch): void {
    for (const fill of batch.fills) {
      const mine = this.sent.get(fill.client_id);
      if (mine === undefined) continue; // a harness close, not ours
      this.sent.delete(fill.client_id);
      if (fill.status === 'filled') {
        if (mine.side === 'buy') {
          this.entriesFilled += 1;
          this.everBought.add(mine.mint);
          if (!this.held.has(mine.mint)) {
            this.held.set(mine.mint, { entrySlot: fill.slot, peakRatio: 1 });
          }
        } else {
          this.held.delete(mine.mint);
        }
      } else if (mine.side === 'buy') {
        // Rejected or failed buy: the coin may be retried once after a
        // cooldown (a slippage rejection often means the move already left).
        const tries = this.attempts.get(mine.mint) ?? 0;
        if (tries < 2) this.cooldownUntil.set(mine.mint, batch.slot + 300);
        else this.everBought.add(mine.mint);
      }
      // A rejected/failed sell needs no bookkeeping: the position is still
      // held and the exit rules will simply fire again next batch.
    }
    // Positions the harness closed (completion / flatten / writeoff) drop
    // out of the account; prune() forgets our side of them.
  }

  // ----------------------------------------------------------------- events
  private ingestEvents(state: BotState, batch: Batch): void {
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const w = this.watchFor(e.mint);
        w.creator = e.creator;
        continue;
      }
      if (e.event !== 'TradeEvent') continue;
      const w = this.watchFor(e.mint);
      w.creator = e.creator;
      w.lastTradeSlot = e.slot;
      const creatorSell = !e.is_buy && e.user === e.creator;
      if (creatorSell) w.lastCreatorSellSlot = e.slot;
      w.prints.push({
        slot: e.slot,
        buy: e.is_buy,
        sol: Number(BigInt(e.sol_amount)),
        user: e.user,
        creatorSell,
      });
      if (w.prints.length > MAX_PRINTS) {
        w.prints.splice(0, w.prints.length - MAX_PRINTS);
      }
      const curve = state.curves.get(e.mint);
      if (curve !== undefined && curve.virtual_token_reserves > 0n) {
        const price =
          Number(curve.virtual_quote_reserves) /
          Number(curve.virtual_token_reserves);
        const last = w.priceMarks[w.priceMarks.length - 1];
        if (last === undefined || last[0] !== e.slot) {
          w.priceMarks.push([e.slot, price]);
          if (w.priceMarks.length > MAX_PRICE_MARKS) {
            w.priceMarks.splice(0, w.priceMarks.length - MAX_PRICE_MARKS);
          }
        }
      }
    }
  }

  private watchFor(mint: Pubkey): CoinWatch {
    let w = this.watch.get(mint);
    if (w === undefined) {
      w = {
        prints: [],
        priceMarks: [],
        lastTradeSlot: -1,
        lastCreatorSellSlot: -1,
        creator: null,
      };
      this.watch.set(mint, w);
    }
    return w;
  }

  private prune(slot: number, state: BotState): void {
    for (const [mint, w] of [...this.watch]) {
      if (state.positions.has(mint)) continue;
      if (w.lastTradeSlot >= 0 && slot - w.lastTradeSlot > 4_000) {
        this.watch.delete(mint);
      }
    }
    for (const mint of [...this.held.keys()]) {
      if (!state.positions.has(mint)) this.held.delete(mint);
    }
  }

  // ------------------------------------------------------------------ exits
  /** Gross mark value of the held tokens, in lamports (before sell fees). */
  private markValue(state: BotState, mint: Pubkey): bigint | null {
    const pos = state.positions.get(mint);
    const curve = state.curves.get(mint);
    if (pos === undefined || curve === undefined) return null;
    if (curve.virtual_token_reserves === 0n) return null;
    return (
      (pos.token_amount * curve.virtual_quote_reserves) /
      curve.virtual_token_reserves
    );
  }

  private exitOrder(
    state: BotState,
    batch: Batch,
    mint: Pubkey,
  ): OrderInput | null {
    const pos = state.positions.get(mint);
    const curve = state.curves.get(mint);
    if (pos === undefined || curve === undefined || curve.complete) return null;
    // Never stack a second sell on one already in flight.
    for (const p of state.pending.values()) {
      if (p.order.side === 'sell' && p.order.mint === mint) return null;
    }

    let info = this.held.get(mint);
    if (info === undefined) {
      // Held but not recorded (defensive; fills normally record it).
      info = { entrySlot: batch.slot, peakRatio: 1 };
      this.held.set(mint, info);
    }
    const value = this.markValue(state, mint);
    if (value === null || pos.cost_lamports === 0n) return null;
    const ratio = Number(value) / Number(pos.cost_lamports);
    if (ratio > info.peakRatio) info.peakRatio = ratio;

    const w = this.watch.get(mint);
    const heldSlots = batch.slot - info.entrySlot;
    const creatorDumped =
      w !== undefined && w.lastCreatorSellSlot >= info.entrySlot;

    let reason: string | null = null;
    if (creatorDumped) reason = 'creator-sell';
    else if (ratio <= HARD_STOP) reason = 'hard-stop';
    else if (ratio >= TAKE_PROFIT) reason = 'take-profit';
    else if (
      info.peakRatio >= TRAIL_ARM &&
      ratio <= info.peakRatio * TRAIL_GIVEBACK
    )
      reason = 'trailing-stop';
    else if (heldSlots >= MAX_HOLD) reason = 'max-hold';
    else if (
      w !== undefined &&
      heldSlots >= QUIET_SLOTS &&
      batch.slot - w.lastTradeSlot >= QUIET_SLOTS
    )
      reason = 'quiet-tape';
    else if (heldSlots >= FADE_MIN_HOLD && ratio < 1.02 && this.fading(w, batch.slot))
      reason = 'fade';

    if (reason === null) return null;
    const id = this.nextId('s');
    this.sent.set(id, { mint, side: 'sell' });
    return {
      side: 'sell',
      client_id: id,
      mint,
      token_amount: pos.token_amount, // always the full position
      max_slippage_bps: 1500,
    };
  }

  /** Recent tape is sell-heavy or nearly empty: the burst is over. */
  private fading(w: CoinWatch | undefined, slot: number): boolean {
    if (w === undefined) return true;
    let buySol = 0;
    let sellSol = 0;
    let prints = 0;
    for (const p of w.prints) {
      if (slot - p.slot > FLOW_WINDOW) continue;
      prints += 1;
      if (p.buy) buySol += p.sol;
      else sellSol += p.sol;
    }
    if (prints < 2) return true;
    return sellSol > buySol;
  }

  // ---------------------------------------------------------------- entries
  /** 0 = on pace (full bar), higher = further behind schedule. */
  private paceTier(slot: number): number {
    const elapsed = slot - this.firstSlot;
    let tier = 0;
    for (const [bySlot, shouldHave] of PACE_SCHEDULE) {
      if (elapsed >= bySlot && this.entriesFilled < shouldHave) tier += 1;
    }
    return tier;
  }

  private entryOrders(
    state: BotState,
    batch: Batch,
    room: number,
  ): OrderInput[] {
    if (room <= 0) return [];
    const caps = state.hello.caps;
    let freeSlots = caps.max_open_positions - state.committedPositionCount();
    if (freeSlots <= 0) return [];

    const tier = this.paceTier(batch.slot);
    const tx = state.txFeeLamports();
    let freeCash = state.freeCashLamports();

    // Drawdown brake: if the book is well underwater, halve the stake;
    // the strategy's edge is frequency, not size.
    const equity = this.equityLamports(state);
    const capital = Number(BigInt(state.hello.capital.lamports));
    const stakeCap =
      equity < capital * 0.85 ? TARGET_STAKE / 2n : TARGET_STAKE;

    interface Candidate {
      mint: Pubkey;
      score: number;
      stake: bigint;
    }
    const candidates: Candidate[] = [];

    for (const [mint, curve] of state.curves) {
      if (curve.complete) continue;
      if (this.everBought.has(mint) || state.positions.has(mint)) continue;
      const cool = this.cooldownUntil.get(mint);
      if (cool !== undefined && batch.slot < cool) continue;
      let buyPending = false;
      for (const p of state.pending.values()) {
        if (p.order.mint === mint) buyPending = true;
      }
      if (buyPending) continue;

      const reserveSol = Number(curve.real_quote_reserves) / SOL;
      const reserveMin = tier >= 3 ? 1.05 : tier >= 2 ? 1.4 : RESERVE_MIN;
      if (reserveSol < reserveMin || reserveSol > RESERVE_MAX) continue;

      const cap = state.maxBuyLamports(mint);
      const minStake = tier >= 3 ? MIN_STAKE_DESPERATE : MIN_STAKE;
      if (cap < minStake) continue;
      const stake = cap < stakeCap ? cap : stakeCap;
      if (stake < minStake) continue;

      const w = this.watch.get(mint);
      if (w === undefined) continue;
      const judged = this.judge(w, batch.slot, reserveSol, tier);
      if (judged === null) continue;
      candidates.push({ mint, score: judged, stake });
    }

    // Best score first; mint order breaks ties so runs agree byte for byte.
    candidates.sort((a, b) =>
      b.score !== a.score
        ? b.score - a.score
        : a.mint < b.mint
          ? -1
          : a.mint > b.mint
            ? 1
            : 0,
    );

    // At most two fresh entries per batch while on pace, so one hot minute
    // cannot fill the whole book with correlated coins; behind pace, fill
    // every free slot.
    const perBatch = tier >= 2 ? freeSlots : Math.min(2, freeSlots);
    const orders: OrderInput[] = [];
    for (const c of candidates) {
      if (orders.length >= room || orders.length >= perBatch) break;
      if (freeSlots <= 0) break;
      if (freeCash < c.stake + tx) continue;
      const id = this.nextId('b');
      this.sent.set(id, { mint: c.mint, side: 'buy' });
      this.attempts.set(c.mint, (this.attempts.get(c.mint) ?? 0) + 1);
      orders.push({
        side: 'buy',
        client_id: id,
        mint: c.mint,
        quote_lamports: c.stake,
        max_slippage_bps: 600,
      });
      freeCash -= c.stake + tx;
      freeSlots -= 1;
    }
    return orders;
  }

  /**
   * Score a curve's recent tape, or null to pass. The bar is a buy-dominated
   * tape from several distinct wallets with the mark price climbing gently;
   * a creator sell or a single whale exit vetoes outright. Higher pace
   * tiers lower every threshold but never drop the vetoes.
   */
  private judge(
    w: CoinWatch,
    slot: number,
    reserveSol: number,
    tier: number,
  ): number | null {
    if (w.prints.length < (tier >= 2 ? 6 : MIN_TRADES_SEEN)) return null;
    if (
      w.lastCreatorSellSlot >= 0 &&
      slot - w.lastCreatorSellSlot <= CREATOR_SELL_BAN
    )
      return null;
    if (slot - w.lastTradeSlot > 120) return null; // tape already cold

    let buySol = 0;
    let sellSol = 0;
    let biggestSell = 0;
    const buyers = new Set<Pubkey>();
    for (const p of w.prints) {
      if (slot - p.slot > FLOW_WINDOW) continue;
      if (p.buy) {
        buySol += p.sol;
        buyers.add(p.user);
      } else {
        sellSol += p.sol;
        if (p.sol > biggestSell) biggestSell = p.sol;
      }
    }
    const total = buySol + sellSol;
    if (total <= 0) return null;
    const buyShare = buySol / total;

    const minBuyShare = tier >= 3 ? 0.5 : tier >= 1 ? 0.56 : 0.62;
    const minBuyers = tier >= 3 ? 2 : tier >= 1 ? 3 : 4;
    if (buyShare < minBuyShare) return null;
    if (buyers.size < minBuyers) return null;

    // One wallet leaving hard is distribution, whatever the share says.
    const whaleExit =
      biggestSell > 0.25 * Math.max(buySol, 1) &&
      biggestSell > 0.5 * SOL;
    if (whaleExit && tier < 3) return null;

    // Momentum: mark price versus ~one flow window ago. Rising but not
    // vertical — buying the top of a spike pays the spike's exit liquidity.
    const nowPrice = w.priceMarks[w.priceMarks.length - 1];
    if (nowPrice === undefined) return null;
    let thenPrice: number | null = null;
    for (let i = w.priceMarks.length - 1; i >= 0; i -= 1) {
      const mark = w.priceMarks[i]!;
      if (slot - mark[0] >= PRICE_LOOKBACK) {
        thenPrice = mark[1];
        break;
      }
    }
    let momentum = 0;
    if (thenPrice !== null && thenPrice > 0) {
      momentum = nowPrice[1] / thenPrice - 1;
      const minMomentum = tier >= 2 ? -0.05 : 0.015;
      if (momentum < minMomentum) return null;
      if (momentum > 0.4 && tier < 2) return null; // already exhausted
    } else if (tier < 2) {
      return null; // no history to judge yet; wait for a tape to form
    }

    // Score: flow quality first, then breadth, momentum (capped), and a
    // mild preference for reserves in the proven-but-young band.
    const flowVsReserve = Math.min(buySol / SOL / Math.max(reserveSol, 1), 1);
    const reserveFit = 1 - Math.min(Math.abs(Math.log2(reserveSol / 8)), 3) / 3;
    return (
      buyShare * 3 +
      Math.min(buyers.size, 10) * 0.15 +
      Math.min(Math.max(momentum, 0), 0.3) * 2 +
      flowVsReserve * 0.8 +
      reserveFit * 0.5
    );
  }

  private equityLamports(state: BotState): number {
    let equity = Number(state.cash);
    for (const mint of state.positions.keys()) {
      const value = this.markValue(state, mint);
      if (value !== null) equity += Number(value);
    }
    return equity;
  }

  private nextId(prefix: string): string {
    this.orderSeq += 1;
    return `${prefix}${this.orderSeq}`;
  }
}
