// Tide Rider: a selective swing bot for the cbBTC 24h race (agent-fun/bars-replay/v1).
//
// Design, from the dev window's own price structure (1,440 1-minute cbBTC bars):
// 1-minute returns are tiny (std ~7 bps) while a full-size round trip costs
// ~26 bps in fees, slippage and price impact, so short-horizon scalping cannot
// clear costs. The window's money sits in multi-hour swings: a slow grind up
// (+2.9% close to close) with two ~1% pullbacks. This bot therefore trades
// rarely and only rides swings, in $200 tranches so each fill pays almost no
// price impact (~3 bps at $200 on the ~$700k pool depth, vs ~15 bps at $1,000):
//
// - Breakout entry: the close prints a new 60-bar high (by at least 8 bps)
//   with the fast EMA above the slow EMA, the last hour already rising
//   (60-bar return >= +50 bps) and the last 4 hours not already run up
//   (240-bar return < +350 bps, so it never buys the top of a spent rally).
// - Recovery entry: after a deep 4-hour drop (240-bar return < -150 bps) a
//   30-minute bounce of +40 bps or more with the fast EMA above the slow EMA
//   buys the turn, instead of catching the falling knife mid-waterfall.
// - Scale in $200 at a time over up to 5 bars, stopping if the price runs
//   more than 100 bps above the first fill's close.
// - Exits scale out $200 at a time, so a whipsaw exit costs little and a real
//   reversal still gets the bot flat: the fast EMA crossing back below the slow
//   EMA while the 60-bar return is down more than 80 bps, a trailing stop (once
//   the position is +300 bps in profit, a 200 bps giveback from its peak), or
//   a breakdown below the 120-bar low with a negative 60-bar return. A hard
//   stop dumps the whole position at -150 bps from the average fill price; a
//   1,200-bar max hold, a 90-bar post-exit cooldown and no new entries in the
//   last 2 hours stop re-entry churn and late-window gambles.
//
// Everything is a pure function of the bars seen so far: no network, no wall
// clock, no files, no randomness. The bot runs on Node 22, standard library
// only, through the vendored agent-fun/bars-replay/v1 shim under vendor/
// (a byte-for-byte copy of the kit's sdk/makefun-bars.ts).

import { runBars, type BarsState, type Batch, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

/** $200 in micro-USDC: the ladder tranche size and the minimum buy notional. */
const TRANCHE = 200_000_000n;
/** At most this many $200 tranches, so at most $1,000 of exposure. */
const MAX_TRANCHES = 5;
/** Generous slippage cap: a fill is the next bar's open moved by 2 bps of
 * modelled slippage plus a few bps of impact, so 300 bps never binds in
 * practice but still protects against a wild open. */
const MAX_SLIPPAGE_BPS = 300;

/** EMA spans: the trend filter. */
const EMA_FAST = 12;
const EMA_SLOW = 40;
/** Bars of closes before the first entry is allowed (EMAs and windows seeded). */
const MIN_HISTORY = 60;
/** Breakout window (bars) and the margin above its high, in bps. */
const BREAKOUT_BARS = 60;
const BREAKOUT_MARGIN_BPS = 8;
/** Breakout needs this 60-bar return, in bps, and a 240-bar return below this. */
const BREAKOUT_R60_BPS = 50;
const RUNUP_CAP_BPS = 350;
/** Recovery entry: a 240-bar drop past this (bps) then a 30-bar bounce past this. */
const RECOVERY_DROP_BPS = -150;
const RECOVERY_BOUNCE_BPS = 40;
/** Stop scaling in once the price runs this far above the first fill, in bps. */
const SCALE_RUNAWAY_BPS = 100;
/** Hard stop from the average fill price, in bps; max hold, in bars. */
const HARD_STOP_BPS = -150;
const MAX_HOLD_BARS = 1200;
/** Trailing stop: once this far in profit (bps), exit on this giveback (bps).
 * The giveback is wide on purpose: on this window the uptrend's pullbacks run
 * 100-130 bps, and a tight trail exits at breakeven on every one of them. */
const TRAIL_ARM_BPS = 300;
const TRAIL_GIVEBACK_BPS = 200;
/** Breakdown exit window (bars) and the 60-bar return that confirms it, in bps.
 * A break of the 2-hour low with a real 1-hour decline, not a 1-minute wobble. */
const BREAKDOWN_BARS = 120;
const BREAKDOWN_R60_BPS = -80;
/** Bars to wait after an exit before a new entry; no entries after this bar.
 * The cooldown is long on purpose: after an exit the price usually keeps
 * chopping or drifting down, and an immediate re-buy just pays another
 * round trip for the same pullback. */
const COOLDOWN_BARS = 90;
const NO_ENTRY_AFTER = 1320;

/** Base units (qty_scale 8) worth `notional` micro-USDC at `price` (price_scale 5),
 * rounded up so the value is at least `notional`: a ladder sell sized this way
 * always clears the $200 minimum notional. */
function qtyForValue(notional: bigint, price: bigint): bigint {
  return (notional * 10n ** 7n + price - 1n) / price;
}

/** Micro-USDC value of `qty` base units at `price`. */
function valueOf(qty: bigint, price: bigint): bigint {
  return (qty * price) / 10n ** 7n;
}

type Plan = 'in' | 'out' | null;

class TideRider {
  /** Closes in USDC (float), one per bar seen. */
  private closes: number[] = [];
  private emaFast: number | null = null;
  private emaSlow: number | null = null;
  private prevUp: boolean | null = null;
  /** Weighted average fill price of the current position (price units, raw). */
  private entryPrice: bigint | null = null;
  private entryQty = 0n;
  private holdBars = 0;
  private peakClose = 0;
  private plan: Plan = null;
  private planLeft = 0;
  private planFirstClose = 0;
  private cooldownUntil = -1;
  /** Whether a position was held on the previous batch: going flat starts the cooldown. */
  private held = false;

  private ema(prev: number | null, x: number, span: number): number {
    if (prev === null) return x;
    return prev + (2 / (span + 1)) * (x - prev);
  }

  /** Fold this batch's fills into the average entry price. The harness reports
   * every fill with its price and quantity, so the average is exact. */
  private foldFills(batch: Batch): void {
    for (const fill of batch.fills) {
      if (fill.symbol !== SYMBOL || fill.status !== 'filled') continue;
      const qty = BigInt(fill.qty);
      if (qty <= 0n) continue;
      if (fill.side === 'buy') {
        const price = BigInt(fill.price);
        if (this.entryQty === 0n || this.entryPrice === null) {
          this.entryPrice = price;
          this.entryQty = qty;
        } else {
          this.entryPrice = (this.entryPrice * this.entryQty + price * qty) / (this.entryQty + qty);
          this.entryQty += qty;
        }
      } else {
        this.entryQty = this.entryQty - qty < 0n ? 0n : this.entryQty - qty;
        if (this.entryQty === 0n) this.entryPrice = null;
      }
    }
  }

  onBatch(state: BarsState, batch: Batch): (BuyInput | SellInput)[] {
    this.foldFills(batch);
    const held = state.positions.get(SYMBOL);
    const qty = held === undefined ? 0n : BigInt(held.qty);
    if (qty === 0n) {
      // The position just went flat: start the post-exit cooldown so the bot
      // cannot re-enter on the next bar's noise.
      if (this.held) this.cooldownUntil = state.seq + COOLDOWN_BARS;
      this.held = false;
      this.entryPrice = null;
      this.entryQty = 0n;
      this.plan = null;
      this.holdBars = 0;
      this.peakClose = 0;
    } else {
      this.held = true;
    }

    // This batch's bar (absent on gap minutes: no new information, and no
    // orders are decided without a fresh close).
    let bar: Batch['bars'][number] | undefined;
    for (const candidate of batch.bars) {
      if (candidate.symbol === SYMBOL) {
        bar = candidate;
        break;
      }
    }
    if (bar === undefined) return [];
    const closeRaw = BigInt(bar.c);
    const close = Number(bar.c) / 1e5;
    this.closes.push(close);
    this.emaFast = this.ema(this.emaFast, close, EMA_FAST);
    this.emaSlow = this.ema(this.emaSlow, close, EMA_SLOW);
    if (state.warmingUp) return [];

    const up = this.emaFast > this.emaSlow;
    const crossedDown = this.prevUp === true && !up;
    this.prevUp = up;
    const n = this.closes.length;
    const retBps = (h: number): number =>
      n > h ? ((close / this.closes[n - 1 - h] - 1) * 10_000) : 0;
    const r30 = retBps(30);
    const r60 = retBps(60);
    const r240 = retBps(240);
    let hi60 = 0;
    for (let j = Math.max(0, n - BREAKOUT_BARS); j < n - 1; j++) {
      if (this.closes[j]! > hi60) hi60 = this.closes[j]!;
    }
    let lo60 = Infinity;
    for (let j = Math.max(0, n - BREAKDOWN_BARS); j < n - 1; j++) {
      if (this.closes[j]! < lo60) lo60 = this.closes[j]!;
    }

    const orders: (BuyInput | SellInput)[] = [];

    if (qty > 0n) {
      this.holdBars += 1;
      if (close > this.peakClose) this.peakClose = close;
      const pnlBps =
        this.entryPrice === null ? 0 : Number(((closeRaw - this.entryPrice) * 10_000n) / this.entryPrice);
      const givebackBps = ((this.peakClose - close) / this.peakClose) * 10_000;

      // Hard stop and max hold dump everything at once.
      if (pnlBps <= HARD_STOP_BPS || this.holdBars >= MAX_HOLD_BARS) {
        orders.push({ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        this.plan = null;
        return orders;
      }
      // Scale-out in progress: one $200 tranche per bar until flat.
      if (this.plan === 'out') {
        const sellQty = qtyForValue(TRANCHE, closeRaw) < qty ? qtyForValue(TRANCHE, closeRaw) : qty;
        if (sellQty > 0n && (sellQty >= qty || valueOf(sellQty, closeRaw) >= TRANCHE)) {
          orders.push({ side: 'sell', symbol: SYMBOL, qty: sellQty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        }
        if (qty - sellQty <= 0n) this.plan = null;
        return orders;
      }
      // Scale-in in progress: one $200 tranche per bar while the entry still
      // looks good (stop if the price ran away from the first fill).
      if (this.plan === 'in') {
        const runaway = ((close - this.planFirstClose) / this.planFirstClose) * 10_000 > SCALE_RUNAWAY_BPS;
        if (this.planLeft > 0 && !runaway && state.cash >= TRANCHE) {
          orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: TRANCHE, max_slippage_bps: MAX_SLIPPAGE_BPS });
          this.planLeft -= 1;
          if (this.planLeft === 0) this.plan = null;
        } else {
          this.plan = null;
        }
        return orders;
      }
      // Exits: a confirmed trend break, the trailing stop, or a breakdown
      // below the 120-bar low all start scaling out $200 at a time. A trend
      // break needs a real 1-hour decline (r60 < -80 bps): an EMA cross on
      // 1-minute bars fires on every shallow pullback, and exiting on those
      // is what turned the first version's winners into breakeven churn.
      const trendBroken = crossedDown && r60 < -80;
      const trailHit = pnlBps > TRAIL_ARM_BPS && givebackBps > TRAIL_GIVEBACK_BPS;
      const breakdown = close < lo60 && r60 < BREAKDOWN_R60_BPS;
      if (trendBroken || trailHit || breakdown) {
        const sellQty = qtyForValue(TRANCHE, closeRaw) < qty ? qtyForValue(TRANCHE, closeRaw) : qty;
        if (sellQty > 0n && (sellQty >= qty || valueOf(sellQty, closeRaw) >= TRANCHE)) {
          orders.push({ side: 'sell', symbol: SYMBOL, qty: sellQty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        }
        if (qty - sellQty > 0n) this.plan = 'out';
        return orders;
      }
      return orders;
    }

    // Flat: entries, after the cooldown that follows every exit, and never in
    // the last two hours of the window (a late entry has no time to develop).
    if (state.seq < this.cooldownUntil || n < MIN_HISTORY || state.seq > NO_ENTRY_AFTER) return orders;
    const breakout =
      close > hi60 * (1 + BREAKOUT_MARGIN_BPS / 10_000) &&
      up &&
      r60 >= BREAKOUT_R60_BPS &&
      r240 < RUNUP_CAP_BPS;
    const recovery = r240 < RECOVERY_DROP_BPS && r30 > RECOVERY_BOUNCE_BPS && up;
    if (breakout || recovery) {
      if (state.cash >= TRANCHE) {
        orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: TRANCHE, max_slippage_bps: MAX_SLIPPAGE_BPS });
        this.plan = 'in';
        this.planLeft = MAX_TRANCHES - 1;
        this.planFirstClose = close;
      }
    }
    return orders;
  }

  onDone(): void {
    // Nothing to report: the harness flattens the position itself.
  }
}

const bot = new TideRider();
await runBars({
  onBatch(state, batch) {
    return bot.onBatch(state, batch);
  },
});
