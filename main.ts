// Conservative paper-trading bot for the pump.fun 6H replay (agent-fun/replay/v2).
//
// The hello message gives the caps and fees; every batch then carries one slot of
// CreateEvent / TradeEvent / CompleteEvent records plus our fills. We answer each
// batch with orders (buys and sells) decided only from what we have seen so far:
// no clock, no randomness, no I/O, so the two graded executions agree byte for byte.
//
// Idea, deliberately defensive because round-trip curve fees alone cost ~2.5%:
// only buy curves that already hold real SOL (someone else took the launch risk),
// where several distinct wallets are still net buying over a short window and the
// price is rising but has not already run away. Stake is small and fixed, at most
// five positions at once, and every position has a take-profit, a stop-loss, a
// trailing stop once it is nicely up, and a hard time limit. A pacing fallback
// relaxes the entry filter late in the run so the 20-coin round-trip guardrail
// is met even in a quiet window.

import { LAMPORTS_PER_SOL, runBot, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

// ---- parameters (v4 tuned: stake 0.25, minBuyers 10, maxHold 600; dev +0.3132 SOL, chosen by local grade + stress; see README) ----
const P = {
  stakeSol: 0.25, // fixed stake per position
  minBuySol: 0.012, // never send a buy below the 0.01 SOL round-trip bar
  windowSlots: 300, // flow window (~2 minutes of slots)
  minAgeSlots: 150, // skip the first minute after creation
  minRealSol: 8, // curve must already hold this much real SOL
  maxRealSol: 70, // near completion the curve is someone else's exit
  minNetInSol: 2.0, // net SOL inflow over the window
  minBuyers: 10, // distinct buying wallets in the window
  maxBuyerShare: 0.6, // one wallet dominating the flow is a setup, skip
  minPriceUp: 0.04, // price must be rising over the window...
  maxPriceUp: 0.5, // ...but not already vertical
  nearHigh: 0.92, // price at least this share of the window high
  maxSellShare: 0.45, // sells / buys in the window, at most
  takeProfit: 0.25,
  stopLoss: 0.08,
  trailArm: 0.16, // trailing stop arms once up this much
  trailGiveBack: 0.09, // exit after giving back this share from the best value
  maxHoldSlots: 600, // ~8 minutes, then out whatever happens
  cooldownSlots: 900,
  maxEntriesPerCoin: 2,
  maxTotalEntries: 50,
  buySlippageBps: 600,
  relaxAfterSlots: 20000, // pacing fallback for the 20-coin guardrail
  probeAfterSlots: 42000,
};

interface TapeTrade {
  slot: number;
  buy: boolean;
  sol: number;
  user: Pubkey;
  price: number;
}

interface Coin {
  createdSlot: number | null;
  creator: Pubkey | null;
  tape: TapeTrade[];
  entries: number;
  cooldownUntil: number;
  creatorSold: boolean;
}

interface Held {
  sinceSlot: number;
  bestValue: number; // best liquidation value seen, in SOL
}

const coins = new Map<Pubkey, Coin>();
const held = new Map<Pubkey, Held>();
let firstSlot: number | null = null;
let totalEntries = 0;
let roundTrips = 0;
const countedRoundTrip = new Set<Pubkey>();

function coinOf(mint: Pubkey): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = { createdSlot: null, creator: null, tape: [], entries: 0, cooldownUntil: 0, creatorSold: false };
    coins.set(mint, c);
  }
  return c;
}

/** SOL we would get for selling `tokens` into the curve now, before curve fees. */
function liquidationSol(tokens: bigint, vQuote: bigint, vToken: bigint): number {
  if (tokens <= 0n || vToken <= 0n) return 0;
  const out = (vQuote * tokens) / (vToken + tokens);
  return Number(out) / 1e9;
}

await runBot({
  onBatch(state, batch) {
    if (firstSlot === null) firstSlot = batch.slot;
    const elapsed = batch.slot - firstSlot;
    const orders: OrderInput[] = [];

    // Fold this batch's events into our tapes.
    for (const e of batch.events) {
      const c = coinOf(e.mint);
      if (e.event === 'CreateEvent') {
        c.createdSlot = e.slot;
        c.creator = e.creator;
      } else if (e.event === 'TradeEvent') {
        const price = Number(BigInt(e.virtual_quote_reserves)) / Number(BigInt(e.virtual_token_reserves));
        c.tape.push({
          slot: e.slot,
          buy: e.is_buy,
          sol: Number(BigInt(e.quote_amount)) / 1e9,
          user: e.user,
          price,
        });
        if (c.creator !== null && e.user === c.creator && !e.is_buy) c.creatorSold = true;
        // Keep the tape bounded: only the flow window plus a little history.
        const cutoff = batch.slot - P.windowSlots * 2;
        while (c.tape.length > 0 && c.tape[0].slot < cutoff) c.tape.shift();
      }
    }

    // Count finished round trips from fills (a sell fill on a coin we bought).
    for (const f of batch.fills) {
      if (f.side === 'sell' && f.status === 'filled' && !countedRoundTrip.has(f.mint)) {
        countedRoundTrip.add(f.mint);
        roundTrips += 1;
      }
    }

    // ---- exits first: freeing a slot matters more than a new entry ----
    for (const [mint, pos] of state.positions) {
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      let h = held.get(mint);
      if (!h) {
        h = { sinceSlot: batch.slot, bestValue: 0 };
        held.set(mint, h);
      }
      const value = liquidationSol(pos.token_amount, curve.virtual_quote_reserves, curve.virtual_token_reserves);
      const cost = Number(pos.cost_lamports) / 1e9;
      if (value > h.bestValue) h.bestValue = value;
      const pnl = cost > 0 ? value / cost - 1 : 0;
      const heldSlots = batch.slot - h.sinceSlot;
      const trailing =
        h.bestValue >= cost * (1 + P.trailArm) && value <= h.bestValue * (1 - P.trailGiveBack);
      if (
        pnl >= P.takeProfit ||
        pnl <= -P.stopLoss ||
        trailing ||
        heldSlots >= P.maxHoldSlots
      ) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        const c = coinOf(mint);
        c.cooldownUntil = batch.slot + P.cooldownSlots;
        held.delete(mint);
      }
    }
    // Forget holds the account no longer reports (completed / flattened).
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint)) held.delete(mint);
    }

    // ---- entries ----
    const relaxed = elapsed > P.relaxAfterSlots && roundTrips + state.positions.size < 24;
    const probing = elapsed > P.probeAfterSlots && roundTrips + state.positions.size < 22;
    const minReal = relaxed ? 3 : P.minRealSol;
    const minBuyers = relaxed ? 3 : P.minBuyers;
    const minNet = relaxed ? 0.4 : P.minNetInSol;

    let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
    let free = state.freeCashLamports();
    const tx = state.txFeeLamports();
    // Sells we just queued will free their slots next batch, not this one.

    for (const e of batch.events) {
      if (orders.length >= state.hello.caps.max_orders_per_batch) break;
      if (slotsFree <= 0 || totalEntries >= P.maxTotalEntries) break;
      if (e.event !== 'TradeEvent') continue;
      const mint = e.mint;
      if (state.positions.has(mint)) continue;
      if ([...state.pending.values()].some((p) => p.order.mint === mint)) continue;
      const c = coinOf(mint);
      if (c.entries >= P.maxEntriesPerCoin || batch.slot < c.cooldownUntil) continue;
      if (c.creatorSold) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const realSol = Number(curve.real_quote_reserves) / 1e9;
      if (realSol < minReal || realSol > P.maxRealSol) continue;
      if (c.createdSlot !== null && batch.slot - c.createdSlot < P.minAgeSlots) continue;

      // Flow over the recent window.
      const win = c.tape.filter((t) => t.slot > batch.slot - P.windowSlots);
      if (win.length < 5) continue;
      let buySol = 0;
      let sellSol = 0;
      const buyers = new Map<Pubkey, number>();
      let high = 0;
      for (const t of win) {
        if (t.price > high) high = t.price;
        if (t.buy) {
          buySol += t.sol;
          buyers.set(t.user, (buyers.get(t.user) ?? 0) + t.sol);
        } else {
          sellSol += t.sol;
        }
      }
      const net = buySol - sellSol;
      const priceNow = win[win.length - 1].price;
      const priceStart = win[0].price;
      const up = priceStart > 0 ? priceNow / priceStart - 1 : 0;
      const topBuyer = Math.max(0, ...buyers.values());
      if (!probing) {
        if (net < minNet) continue;
        if (buyers.size < minBuyers) continue;
        if (buySol <= 0 || topBuyer / buySol > P.maxBuyerShare) continue;
        if (sellSol > buySol * P.maxSellShare) continue;
        if (up < P.minPriceUp || up > P.maxPriceUp) continue;
        if (high > 0 && priceNow < high * P.nearHigh) continue;
      }

      const cap = state.maxBuyLamports(mint);
      const stake = BigInt(Math.round(P.stakeSol * 1e9));
      const amount = cap < stake ? cap : stake;
      if (amount < BigInt(Math.round(P.minBuySol * 1e9))) continue;
      if (free < amount + tx) continue;
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: P.buySlippageBps });
      free -= amount + tx;
      slotsFree -= 1;
      c.entries += 1;
      totalEntries += 1;
      if (!held.has(mint)) held.set(mint, { sinceSlot: batch.slot, bestValue: 0 });
    }

    return orders;
  },
});
