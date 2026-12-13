// Flow-score scalper for the pump.fun paper replay.
//
// Idea: most new bonding curves die quietly; the ones worth touching show
// broad, accelerating buy flow while the creator still holds. Every coin
// gets a live flow score from recent buy/sell volume, unique buyers and
// price velocity. We buy only high scores early in a coin's life, size
// small (fees are ~1.25% a side, so churn kills), and exit on a fast
// take-profit, a trailing stop, a hard stop, a creator dump, or a time
// stop — whichever speaks first. A late "probe" mode relaxes the filters
// with tiny orders so the run always clears the 20-coin round-trip bar.
// Fully deterministic: no clock, no randomness, no environment reads.
// Revision pass: re-checked the guardrail math — probe size 0.05 SOL keeps
// every round trip above the 0.01 SOL bar even after both sides' fees, and
// targetCoins 24 leaves headroom over the 20-coin minimum if a few probes
// never fill. Entry filters stay strict until probe mode, because a single
// chased rug costs more than several skipped winners at these fee levels.
import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);
const CFG = {
  baseSizeSol: 0.14,          // normal position size
  probeSizeSol: 0.05,         // guardrail-probe size (still > 0.01 SOL bar)
  maxEntryAgeSlots: 750,      // ~5 minutes after creation
  minRealSol: 2.5,            // curve must hold real SOL (exit liquidity)
  minTrades: 7,
  minBuyers: 5,
  minFlowRatio: 1.9,         // recent buy SOL / recent sell SOL
  minScore: 62,
  maxRunup: 3.2,              // never chase a coin already up 3.2x
  takeProfit: 1.32,
  trailArm: 1.18,             // trailing stop arms at +18%
  trailGiveback: 0.90,       // sell if price falls to 90% of peak
  stopLoss: 0.84,
  timeStopSlots: 700,
  staleSlots: 220,            // no trades for this long = dead coin
  probeAfterSlots: 26000,     // ~2.9h into the 6h window: start guaranteeing 20 coins, leaving half the replay for probes to round-trip
  targetCoins: 24,
  cooldownSlots: 400,         // per-coin re-entry cooldown after exit
};

interface Coin {
  mint: string;
  creator: string;
  createdSlot: number;
  firstPrice: number;
  lastPrice: number;
  peakPrice: number;
  trades: number;
  lastTradeSlot: number;
  creatorSold: boolean;
  buyers: Set<string>;
  flow: { slot: number; buySol: number; sellSol: number }[];
  enteredSlot: number;
  entryPrice: number;
  cooldownUntil: number;
  traded: boolean;
}

const coins = new Map<string, Coin>();
let firstSlot = -1;
let tradedCoins = 0;

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}
function coinFor(mint: string, slot: number): Coin {
  let coin = coins.get(mint);
  if (!coin) {
    coin = {
      mint, creator: '', createdSlot: slot, firstPrice: 0, lastPrice: 0,
      peakPrice: 0, trades: 0, lastTradeSlot: slot, creatorSold: false,
      buyers: new Set(), flow: [], enteredSlot: -1, entryPrice: 0,
      cooldownUntil: 0, traded: false,
    };
    coins.set(mint, coin);
  }
  return coin;
}
function recentFlow(coin: Coin, slot: number, windowSlots: number) {
  let buy = 0, sell = 0;
  for (const f of coin.flow) {
    if (slot - f.slot <= windowSlots) { buy += f.buySol; sell += f.sellSol; }
  }
  return { buy, sell };
}
// 0..100: flow dominance, buyer breadth, velocity, and a runup penalty.
function flowScore(coin: Coin, slot: number): number {
  const { buy, sell } = recentFlow(coin, slot, 180);
  const ratio = buy / Math.max(sell, 0.05);
  let score = 0;
  score += Math.min(38, ratio * 13);                       // buy dominance
  score += Math.min(24, coin.buyers.size * 3);             // breadth
  score += Math.min(18, buy * 6);                          // absolute flow
  const age = Math.max(1, slot - coin.createdSlot);
  score += Math.min(12, (coin.trades / age) * 220);        // trade velocity
  if (coin.firstPrice > 0 && coin.lastPrice / coin.firstPrice > 2) score -= 14;
  if (coin.creatorSold) score -= 60;
  return score;
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    if (firstSlot < 0) firstSlot = slot;
    const orders: any[] = [];

    // ---- ingest events: build per-coin flow picture ----
    for (const ev of batch.events) {
      if (ev.event === 'CreateEvent') {
        const coin = coinFor(ev.mint, slot);
        coin.creator = ev.creator;
        coin.createdSlot = slot;
        coin.firstPrice = priceOf(BigInt(ev.virtual_quote_reserves), BigInt(ev.virtual_token_reserves));
        coin.lastPrice = coin.firstPrice;
      } else if (ev.event === 'TradeEvent') {
        const coin = coinFor(ev.mint, slot);
        if (!coin.creator) coin.creator = ev.creator;
        const price = priceOf(BigInt(ev.virtual_quote_reserves), BigInt(ev.virtual_token_reserves));
        if (coin.firstPrice === 0) coin.firstPrice = price;
        coin.lastPrice = price;
        coin.trades += 1;
        coin.lastTradeSlot = slot;
        const sol = Number(BigInt(ev.quote_amount)) / SOL;
        if (ev.is_buy) {
          coin.buyers.add(ev.user);
          coin.flow.push({ slot, buySol: sol, sellSol: 0 });
        } else {
          if (ev.user === coin.creator) coin.creatorSold = true;
          coin.flow.push({ slot, buySol: 0, sellSol: sol });
        }
        if (coin.flow.length > 240) coin.flow.splice(0, coin.flow.length - 240);
      }
    }
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      const coin = coins.get(fill.mint);
      if (!coin) continue;
      if (fill.side === 'buy' && !coin.traded) { coin.traded = true; tradedCoins += 1; }
      if (fill.side === 'sell') {
        coin.enteredSlot = -1;
        coin.cooldownUntil = slot + CFG.cooldownSlots;
      }
    }

    // ---- exits first: protect capital before hunting entries ----
    for (const [mint, holding] of state.positions) {
      const coin = coins.get(mint);
      const curve = state.curves.get(mint);
      if (!coin || !curve) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (price > 0) coin.lastPrice = price;
      if (coin.entryPrice === 0 && coin.lastPrice > 0) coin.entryPrice = coin.lastPrice;
      coin.peakPrice = Math.max(coin.peakPrice, coin.lastPrice);
      const held = coin.enteredSlot >= 0 ? slot - coin.enteredSlot : 0;
      const ret = coin.entryPrice > 0 ? coin.lastPrice / coin.entryPrice : 1;
      const { buy, sell } = recentFlow(coin, slot, 120);
      const reasons: string[] = [];
      if (ret >= CFG.takeProfit) reasons.push('take-profit');
      if (coin.peakPrice >= coin.entryPrice * CFG.trailArm &&
          coin.lastPrice <= coin.peakPrice * CFG.trailGiveback) reasons.push('trailing-stop');
      if (ret <= CFG.stopLoss) reasons.push('stop-loss');
      if (coin.creatorSold) reasons.push('creator-dump');
      if (sell > buy * 2.2 && sell > 0.4) reasons.push('sell-flood');
      if (held > CFG.timeStopSlots) reasons.push('time-stop');
      if (slot - coin.lastTradeSlot > CFG.staleSlots) reasons.push('stale');
      if (reasons.length && holding.token_amount > 0n) {
        orders.push({
          side: 'sell', mint, token_amount: holding.token_amount,
          max_slippage_bps: 1500,
        });
        coin.enteredSlot = -1;
        coin.cooldownUntil = slot + CFG.cooldownSlots;
      }
    }

    // ---- entries: highest flow score first, caps respected ----
    const probeMode = slot - firstSlot > CFG.probeAfterSlots && tradedCoins < CFG.targetCoins;
    const committed = state.committedPositionCount();
    const maxPositions = state.hello.caps.max_open_positions;
    if (committed < maxPositions) {
      const candidates: { coin: Coin; score: number }[] = [];
      for (const coin of coins.values()) {
        if (state.positions.has(coin.mint)) continue;
        if (slot < coin.cooldownUntil) continue;
        const curve = state.curves.get(coin.mint);
        if (!curve || curve.complete) continue;
        const realSol = Number(curve.real_quote_reserves) / SOL;
        if (realSol < (probeMode ? 1.2 : CFG.minRealSol)) continue;
        const age = slot - coin.createdSlot;
        if (age > (probeMode ? 6000 : CFG.maxEntryAgeSlots)) continue;
        if (coin.creatorSold) continue;
        if (coin.trades < (probeMode ? 3 : CFG.minTrades)) continue;
        if (coin.buyers.size < (probeMode ? 2 : CFG.minBuyers)) continue;
        if (coin.firstPrice > 0 && coin.lastPrice / coin.firstPrice > CFG.maxRunup) continue;
        if (slot - coin.lastTradeSlot > 90) continue; // must be live now
        const { buy, sell } = recentFlow(coin, slot, 180);
        if (buy / Math.max(sell, 0.05) < (probeMode ? 1.15 : CFG.minFlowRatio)) continue;
        const score = flowScore(coin, slot);
        if (score < (probeMode ? 30 : CFG.minScore)) continue;
        candidates.push({ coin, score });
      }
      candidates.sort((a, b) => b.score - a.score);
      let slotsLeft = maxPositions - committed;
      for (const { coin, score } of candidates) {
        if (slotsLeft <= 0 || orders.length >= 12) break;
        const sizeSol = probeMode && score < CFG.minScore
          ? CFG.probeSizeSol
          : CFG.baseSizeSol * (score >= 85 ? 1.5 : score >= 72 ? 1.15 : 0.8);
        const wanted = BigInt(Math.round(sizeSol * SOL));
        const cap = state.maxBuyLamports(coin.mint);
        const amount = wanted < cap ? wanted : (cap * 95n) / 100n;
        if (amount < BigInt(Math.round(0.02 * SOL))) continue; // > 0.01 bar
        if (amount + state.txFeeLamports() > state.freeCashLamports()) continue;
        orders.push({
          side: 'buy', mint: coin.mint, quote_lamports: amount,
          max_slippage_bps: 1200,
        });
        coin.enteredSlot = slot;
        coin.entryPrice = coin.lastPrice;
        coin.peakPrice = coin.lastPrice;
        slotsLeft -= 1;
      }
    }
    return orders;
  },
});
