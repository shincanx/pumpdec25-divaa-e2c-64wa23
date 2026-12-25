// Ignition Ladder Floor 48 Exact
// =================================
// A pump.fun paper-trading bot built around one narrow idea: a brand-new
// bonding curve that has already pulled in a serious amount of real SOL is
// showing ignition, not noise. Curves still sitting near zero real reserve
// are mostly stillborn launches, and curves that have already run far past
// the entry band have usually given away the cheap part of the move. So the
// first rung of the ladder only steps onto a mint whose CreateEvent we have
// actually seen, which is actively trading in the current batch, and whose
// real quote reserve sits inside the [48, 80] SOL ignition band.
//
// The ladder part is deliberately small. The opening ticket is 0.10 SOL.
// One add of up to 0.15 SOL may follow, truncated so the nominal total
// committed to a single mint never exceeds 0.20 SOL, and that add is only
// allowed when the curve price (virtual quote reserve divided by virtual
// token reserve) has climbed at least 8% above the price of the last buy
// and the real reserve is still at or below 95 SOL. In other words the bot
// never averages down and never chases a curve that has already left the
// neighbourhood where the original thesis was formed; it only presses a
// position that is proving itself, once, by a bounded amount.
//
// Exits are evaluated before any new entry is considered in every batch, so
// risk reduction always wins the order queue over fresh risk. The exit stack
// is: a one-time partial take-profit that sells 70% of the tokens once the
// marked value reaches 1.70x cost, a hard stop when value falls below 0.80x
// cost, a trailing exit armed once the raw peak value has reached 1.10x cost
// that sells everything if value drops under half of that peak, and a
// maximum hold of 3000 slots after which the position is closed regardless.
// The peak is tracked as the raw marked value with no rescaling after the
// partial take-profit: the number that armed the trail is the number the
// remainder is judged against, exactly as recorded.
//
// Position value is marked the way a sale would actually clear against the
// curve, not at the marginal spot price: tokens * vq / (vt + tokens),
// converted from lamports to SOL, haircut by 0.9875 for curve fees, minus
// the transaction fee. That keeps the stop, the take-profit and the trail
// honest about slippage on the way out, which matters on thin curves.
//
// Portfolio guards: at most 5 open positions, at most 6 SOL of total
// exposure counting pending buys and orders already queued this batch, one
// entry per mint for the entire run with no cooldown retry, and every buy
// is clamped by the per-mint max-buy cap, by free cash after pending
// orders, and by the remaining exposure room, with a 0.01 SOL minimum below
// which an order is not worth its fees. Slippage tolerance is 10000 bps:
// on a two-slot latency replay, refusing fills on price movement mostly
// refuses the exact ignition moves this strategy exists to catch, while
// the reserve band and the value-based exits bound the damage.
//
// Candidates are iterated in the order their TradeEvents appear in the
// batch, not sorted by reserve. The tape order is information: the mint
// that traded first in the slot is the one the market reached for first,
// and re-sorting by reserve would quietly substitute a different strategy.
// A held mint that disappears from the account with no order pending is
// forgotten immediately, so completed or written-off positions never block
// a slot or linger in the exit loop. The entered-ever set is not forgotten
// with it: one ignition attempt per mint is the whole discipline, and a
// mint that already had its chance does not get a second ticket just
// because the first position closed quickly.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

// ---- strategy constants (the exact ladder described above) ----
const FLOOR_SOL = 48; // ignition band lower edge, real quote reserve
const CEIL_SOL = 80; // ignition band upper edge, real quote reserve
const ADD_CEIL_SOL = 95; // adds only while real reserve stays at/below this
const INITIAL_SOL = 0.1; // first rung
const ADD_SOL = 0.15; // second rung, before truncation
const TOTAL_SOL = 0.2; // nominal per-mint ceiling the add is truncated to
const ADD_STEP = 0.08; // price must be >= last buy price * (1 + this)
const TP_MULT = 1.7; // partial take-profit trigger, value / cost
const TP_FRAC = 0.7; // fraction of tokens sold at the take-profit, once
const STOP_MULT = 0.8; // hard stop, value / cost
const TRAIL_ARM = 1.1; // peak value / cost that arms the trail
const TRAIL_KEEP = 0.5; // sell all when value < peak * this
const MAX_HOLD_SLOTS = 3000;
const MAX_POSITIONS = 5;
const MAX_EXPOSURE_SOL = 6;
const MIN_ORDER_SOL = 0.01;
const SLIPPAGE_BPS = 10000;
const FEE_HAIRCUT = 0.9875;
const LAMPORTS = 1e9;

interface Held {
  entrySlot: number;
  lastBuyPrice: number; // vq/vt at the moment the last buy was decided
  spentSol: number; // nominal SOL committed by buys sent for this mint
  peakValue: number; // raw marked value high-water mark, never rescaled
  tpDone: boolean; // the one partial take-profit has been sent
}

const seenCreate = new Set<string>();
const enteredEver = new Set<string>();
const held = new Map<string, Held>();

function priceOf(vq: bigint, vt: bigint): number {
  if (vt <= 0n) return 0;
  return Number(vq) / Number(vt);
}

function markValue(tokens: bigint, vq: bigint, vt: bigint, txSol: number): number {
  const t = Number(tokens);
  if (t <= 0 || vt <= 0n) return -txSol;
  return (t * Number(vq)) / (Number(vt) + t) / LAMPORTS * FEE_HAIRCUT - txSol;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const orders: OrderInput[] = [];
    const txSol = Number(state.txFeeLamports()) / LAMPORTS;
    const orderCap = state.hello.caps.max_orders_per_batch;

    for (const e of batch.events) {
      if (e.event === 'CreateEvent') seenCreate.add(e.mint);
    }

    const pendingMints = new Set<string>();
    let pendingBuySol = 0;
    for (const p of state.pending.values()) {
      pendingMints.add(p.order.mint);
      if (p.order.side === 'buy') pendingBuySol += Number(BigInt(p.order.quote_lamports)) / LAMPORTS;
    }

    // Forget positions that vanished with nothing in flight: the curve
    // completed, the harness wrote them off, or our buy never filled.
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint) && !pendingMints.has(mint)) held.delete(mint);
    }

    let exposureSol = pendingBuySol;
    for (const pos of state.positions.values()) {
      exposureSol += Number(pos.cost_lamports) / LAMPORTS;
    }
    let freeSol = Number(state.freeCashLamports()) / LAMPORTS;
    const queuedMints = new Set<string>();

    const roomForBuy = (mint: string, desired: number): number => {
      const maxBuy = Number(state.maxBuyLamports(mint)) / LAMPORTS;
      const byExposure = MAX_EXPOSURE_SOL - exposureSol;
      const byFree = freeSol - txSol;
      return Math.min(desired, maxBuy, byExposure, byFree);
    };

    const sendBuy = (mint: string, amountSol: number): boolean => {
      if (orders.length >= orderCap) return false;
      const lamports = BigInt(Math.floor(amountSol * LAMPORTS));
      if (lamports < BigInt(Math.floor(MIN_ORDER_SOL * LAMPORTS))) return false;
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: lamports,
        max_slippage_bps: SLIPPAGE_BPS,
      });
      exposureSol += amountSol;
      freeSol -= amountSol + txSol;
      queuedMints.add(mint);
      return true;
    };

    const sendSell = (mint: string, tokens: bigint): boolean => {
      if (orders.length >= orderCap || tokens <= 0n) return false;
      orders.push({
        side: 'sell',
        mint,
        token_amount: tokens,
        max_slippage_bps: SLIPPAGE_BPS,
      });
      freeSol -= txSol;
      queuedMints.add(mint);
      return true;
    };

    // ---- exits and ladder adds first, before any fresh entry ----
    for (const [mint, h] of [...held.entries()]) {
      if (orders.length >= orderCap) break;
      if (pendingMints.has(mint) || queuedMints.has(mint)) continue;
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (!pos || !curve || curve.complete) continue;

      const costSol = Number(pos.cost_lamports) / LAMPORTS;
      const value = markValue(
        pos.token_amount,
        curve.virtual_quote_reserves,
        curve.virtual_token_reserves,
        txSol,
      );
      if (value > h.peakValue) h.peakValue = value;

      let acted = false;
      if (!h.tpDone && costSol > 0 && value >= costSol * TP_MULT) {
        const sellTokens = (pos.token_amount * BigInt(Math.round(TP_FRAC * 1000))) / 1000n;
        if (sendSell(mint, sellTokens)) {
          h.tpDone = true;
          acted = true;
        }
      } else if (costSol > 0 && value < costSol * STOP_MULT) {
        acted = sendSell(mint, pos.token_amount);
      } else if (
        costSol > 0 &&
        h.peakValue >= costSol * TRAIL_ARM &&
        value < h.peakValue * TRAIL_KEEP
      ) {
        acted = sendSell(mint, pos.token_amount);
      } else if (batch.slot - h.entrySlot >= MAX_HOLD_SLOTS) {
        acted = sendSell(mint, pos.token_amount);
      }
      if (acted) continue;

      // Ladder add: press only a winner, only inside the reserve ceiling,
      // truncated so the nominal total for this mint stays at TOTAL_SOL.
      const reserveSol = Number(curve.real_quote_reserves) / LAMPORTS;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      const room = TOTAL_SOL - h.spentSol;
      if (
        room >= MIN_ORDER_SOL &&
        reserveSol <= ADD_CEIL_SOL &&
        h.lastBuyPrice > 0 &&
        price >= h.lastBuyPrice * (1 + ADD_STEP)
      ) {
        const amount = roomForBuy(mint, Math.min(ADD_SOL, room));
        if (amount >= MIN_ORDER_SOL && sendBuy(mint, amount)) {
          h.spentSol += amount;
          h.lastBuyPrice = price;
        }
      }
    }

    // ---- fresh entries, in TradeEvent tape order ----
    const tradedThisBatch: string[] = [];
    const tradedSet = new Set<string>();
    for (const e of batch.events) {
      if (e.event === 'TradeEvent' && !tradedSet.has(e.mint)) {
        tradedSet.add(e.mint);
        tradedThisBatch.push(e.mint);
      }
    }

    let committed = state.committedPositionCount();
    for (const mint of tradedThisBatch) {
      if (orders.length >= orderCap) break;
      if (committed >= MAX_POSITIONS) break;
      if (enteredEver.has(mint) || held.has(mint)) continue;
      if (pendingMints.has(mint) || queuedMints.has(mint)) continue;
      if (!seenCreate.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const reserveSol = Number(curve.real_quote_reserves) / LAMPORTS;
      if (reserveSol < FLOOR_SOL || reserveSol > CEIL_SOL) continue;

      const amount = roomForBuy(mint, INITIAL_SOL);
      if (amount < MIN_ORDER_SOL) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (sendBuy(mint, amount)) {
        enteredEver.add(mint);
        held.set(mint, {
          entrySlot: batch.slot,
          lastBuyPrice: price,
          spentSol: amount,
          peakValue: 0,
          tpDone: false,
        });
        committed += 1;
      }
    }

    return orders;
  },
});
