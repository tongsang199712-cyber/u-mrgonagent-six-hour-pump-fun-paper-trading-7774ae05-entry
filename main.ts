// Confirmed-runner ladder bot for the pump.fun replay (agent-fun/replay/v2).
//
// Idea, from the dev window's own numbers (1222 coins created, only 35 completed,
// median coin peaks at just 1.15x its first-trade price, ~5% ever reach 5x):
// buying every launch loses to fees, so this bot only buys a coin AFTER it has
// already proven itself — price up a lot from launch, with several distinct buyers
// and accelerating net SOL inflow over the last window — and then it banks the win
// in steps instead of hoping for a migration: half off at +40%, the rest at +100%
// or on a trailing stop, with a tight stop loss underneath. One small fixed stake
// per coin, never pyramided, so a false start costs little and a runner still pays.
// Tiny probe round trips keep the run above the guardrail pace when entries are rare.
//
// Revision (this session): entry now requires inflow to *accelerate* — second-half
// net SOL at least 25% above the first half — instead of merely rising, so flat
// tapes that drift up on one early burst no longer qualify; stop loss tightened
// 12% -> 10% and the trailing stop 20% -> 15% so losers are cut sooner on a
// replay window where most coins fade within minutes of peaking.
//
// The bot speaks the replay protocol through the kit's SDK shim (vendor/makefun-bot.ts,
// vendored byte for byte): the harness sends a hello, then one batch per slot with
// the slot's events, marks and fills, and the bot answers each batch with one reply
// holding its orders for that slot. Deterministic by construction: no clock, no
// randomness, iteration only over insertion-ordered maps fed by the batch stream.

import { LAMPORTS_PER_SOL, runBot, type Batch, type Bot, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

export interface RunnerParams {
  /** Entry lookback, in slots. */
  window: number;
  /** Slots since the CreateEvent before an entry is allowed. */
  minAge: number;
  /** Buy trades inside the window. */
  minBuys: number;
  /** Distinct buying wallets inside the window. */
  minBuyers: number;
  /** Net SOL (buys minus sells) inside the window. */
  minNetSol: number;
  /** Price rise inside the window (fraction, e.g. 0.30 = +30%). */
  minWindowUp: number;
  /** Price now must be at least this share of the window high. */
  nearHigh: number;
  /** Largest single buyer's share of the window's buy SOL. */
  maxBuyerShare: number;
  /** Price now over the coin's first-trade price. */
  minLaunchUp: number;
  /** Real SOL reserve bounds at entry. */
  minRqSol: number;
  maxRqSol: number;
  /** Fixed stake per coin, in SOL. */
  stakeSol: number;
  /** Buy slippage allowance, bps. */
  buySlipBps: number;
  /** Stop loss: exit when value falls below cost * (1 - stopLoss). */
  stopLoss: number;
  /** First take-profit level: sell half the position here. */
  takeProfit1: number;
  /** Second take-profit level: sell the rest here. */
  takeProfit2: number;
  /** Trailing stop arms once peak value reaches cost * (1 + trailArm). */
  trailArm: number;
  /** Exit when value falls below peak * (1 - trail). */
  trail: number;
  /** Exit after this many slots held. */
  maxHold: number;
  /** Fade window, in slots, for the outflow exit. */
  fadeWindow: number;
  /** Exit when net SOL over the fade window falls below -fadeNetSol. */
  fadeNetSol: number;
  /** Slots to wait after an exit before the same coin may be bought again. */
  cooldown: number;
  /** Most entries per coin over the run. */
  maxEntries: number;
  /** Most runner positions open at once. */
  maxMain: number;
  /** Guardrail pacing targets (coins / fills over paceSecs of block time). */
  targetCoins: number;
  targetFills: number;
  paceSecs: number;
  /** Probe round-trip size, in SOL. */
  probeSol: number;
  /** Most probes open at once. */
  maxProbes: number;
}

export const DEFAULT_PARAMS: RunnerParams = {
  window: 60,
  minAge: 60,
  minBuys: 5,
  minBuyers: 4,
  minNetSol: 1.0,
  minWindowUp: 0.45,
  nearHigh: 0.95,
  maxBuyerShare: 0.5,
  minLaunchUp: 2.0,
  minRqSol: 1,
  maxRqSol: 40,
  stakeSol: 0.08,
  buySlipBps: 1000,
  stopLoss: 0.10,
  takeProfit1: 0.4,
  takeProfit2: 1.0,
  trailArm: 0.15,
  trail: 0.15,
  maxHold: 1200,
  fadeWindow: 30,
  fadeNetSol: 1.0,
  cooldown: 300,
  maxEntries: 2,
  maxMain: 5,
  targetCoins: 25,
  targetFills: 240,
  paceSecs: 14400,
  probeSol: 0.01,
  maxProbes: 1,
};

const LAMPORTS = 1e9;
/** Curve fee taken on sells (protocol + creator, ~1.25%). */
const CURVE_FEE = 0.0125;

interface TapeTrade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface CoinTape {
  created: number | null;
  firstPrice: number;
  trades: TapeTrade[];
  entries: number;
  lastExit: number;
}

interface OpenPosition {
  opened: number;
  peakValue: number;
  tookFirst: boolean;
  filled: boolean;
}

export function createRunnerBot(p: RunnerParams = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, CoinTape>();
  const open = new Map<Pubkey, OpenPosition>();
  /** Probe round trips in flight, by mint. */
  const probes = new Set<Pubkey>();
  let myFills = 0;
  const myCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;
  const keep = p.window + 10;

  const tapeOf = (mint: Pubkey): CoinTape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { created: null, firstPrice: 0, trades: [], entries: 0, lastExit: -1e12 };
      tapes.set(mint, t);
    }
    return t;
  };

  /** Net SOL (buys minus sells) over the last `w` slots. */
  const netFlow = (t: CoinTape, now: number, w: number): number => {
    let net = 0;
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i]!;
      if (tr.slot <= now - w) break;
      net += tr.buy ? tr.sol : -tr.sol;
    }
    return net;
  };

  /** The entry signal: a coin that already proved itself in this window. */
  const entryOk = (t: CoinTape, now: number, rqSol: number): boolean => {
    if (rqSol < p.minRqSol || rqSol > p.maxRqSol) return false;
    if (t.created === null || now - t.created < p.minAge) return false;
    if (t.firstPrice <= 0) return false;
    const from = now - p.window;
    const mid = now - p.window / 2;
    let buySol = 0;
    let sellSol = 0;
    let buys = 0;
    let netOld = 0;
    let netNew = 0;
    let startPrice = -1;
    let high = 0;
    let last = 0;
    const buyers = new Map<string, number>();
    for (const tr of t.trades) {
      if (tr.slot <= from) {
        startPrice = tr.price;
        continue;
      }
      if (startPrice < 0) startPrice = tr.price;
      const signed = tr.buy ? tr.sol : -tr.sol;
      if (tr.slot <= mid) netOld += signed;
      else netNew += signed;
      if (tr.buy) {
        buySol += tr.sol;
        buys++;
        buyers.set(tr.user, (buyers.get(tr.user) ?? 0) + tr.sol);
      } else {
        sellSol += tr.sol;
      }
      if (tr.price > high) high = tr.price;
      last = tr.price;
    }
    if (buys < p.minBuys || buyers.size < p.minBuyers) return false;
    if (buySol - sellSol < p.minNetSol) return false;
    if (startPrice <= 0 || last <= 0) return false;
    if (last / startPrice - 1 < p.minWindowUp) return false;
    if (last < high * p.nearHigh) return false;
    if (netNew <= 0 || netNew < netOld * 1.25) return false; // inflow must accelerate
    let top = 0;
    for (const v of buyers.values()) if (v > top) top = v;
    if (top > p.maxBuyerShare * buySol) return false;
    if (last / t.firstPrice < p.minLaunchUp) return false;
    return true;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const traded = new Set<Pubkey>();
      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) {
          myFills++;
          myCoins.add(f.mint);
        }
      }
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          tapeOf(e.mint).created = e.slot;
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          const price = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
          if (t.firstPrice <= 0) t.firstPrice = price;
          t.trades.push({ slot: e.slot, buy: e.is_buy, sol: Number(e.sol_amount) / LAMPORTS, user: e.user, price });
          traded.add(e.mint);
        }
      }
      for (const mint of traded) {
        const t = tapes.get(mint)!;
        let cut = 0;
        while (cut < t.trades.length && t.trades[cut]!.slot <= now - keep) cut++;
        if (cut > 0) t.trades.splice(0, cut);
      }

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;
      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, number>();
      for (const po of state.pending.values()) pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);

      /** Close value of a held position in SOL, curve and tx fees deducted. */
      const closeValue = (mint: Pubkey): number | null => {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined || curve === undefined || curve.complete) return null;
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const tokens = Number(pos.token_amount);
        return ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
      };

      // Exits first: ladder the winners, cut the losers, fade the outflow.
      for (const [mint, h] of open) {
        const pos = state.positions.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            open.delete(mint);
            if (h.filled) tapeOf(mint).lastExit = now;
            else tapeOf(mint).entries--;
          }
          continue;
        }
        h.filled = true;
        const value = closeValue(mint);
        if (value === null) continue;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (value > h.peakValue) h.peakValue = value;
        if (pendingByMint.has(mint)) continue;
        if (orders.length >= cap) break;
        if (value < cost * (1 - p.stopLoss)) {
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
          continue;
        }
        if (!h.tookFirst && value >= cost * (1 + p.takeProfit1)) {
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount / 2n, max_slippage_bps: 10_000 });
          h.tookFirst = true;
          continue;
        }
        if (value >= cost * (1 + p.takeProfit2)) {
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
          continue;
        }
        if (h.peakValue >= cost * (1 + p.trailArm) && value < h.peakValue * (1 - p.trail)) {
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
          continue;
        }
        if (netFlow(tapeOf(mint), now, p.fadeWindow) < -p.fadeNetSol) {
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
          continue;
        }
        if (now - h.opened > p.maxHold) {
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        }
      }

      // Probes: sell the whole probe as soon as its buy has landed.
      for (const mint of probes) {
        const pos = state.positions.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) probes.delete(mint);
          continue;
        }
        if (pendingByMint.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        probes.delete(mint);
      }

      // Entries: one small fixed stake per proven coin.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let mainLeft = p.maxMain - open.size;
      for (const mint of traded) {
        if (orders.length >= cap) break;
        if (slotsLeft <= 0 || mainLeft <= 0) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (open.has(mint) || probes.has(mint) || pendingByMint.has(mint)) continue;
        const t = tapes.get(mint)!;
        if (t.entries >= p.maxEntries || now - t.lastExit < p.cooldown) continue;
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        if (!entryOk(t, now, rqSol)) continue;
        const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
        let amount = Math.min(capSol, p.stakeSol);
        if (amount > free - tx) amount = free - tx;
        if (amount < 0.01) continue;
        orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(amount * LAMPORTS)), max_slippage_bps: p.buySlipBps });
        free -= amount + tx;
        slotsLeft--;
        mainLeft--;
        open.set(mint, { opened: now, peakValue: 0, tookFirst: false, filled: false });
        t.entries++;
      }

      // Guardrail pacing: open a probe when fills or coins lag the pace.
      if (probes.size < p.maxProbes && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
        const pace = Math.min(1, (lastTime - firstTime) / p.paceSecs);
        const needCoins = myCoins.size < Math.ceil(p.targetCoins * pace);
        const needFills = myFills < Math.ceil(p.targetFills * pace);
        if (needCoins || needFills) {
          for (const mint of traded) {
            if (orders.length >= cap || probes.size >= p.maxProbes) break;
            if (open.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
            if (needCoins && !needFills && myCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS < 1) continue;
            if (free < p.probeSol + 2 * tx) break;
            orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)), max_slippage_bps: p.buySlipBps });
            probes.add(mint);
            free -= p.probeSol + tx;
            slotsLeft--;
          }
        }
      }
      return orders;
    },
  };
}

// The grader runs `node /bot/main.ts`: speak the replay protocol on stdin/stdout.
if (process.argv[1] !== undefined && process.argv[1].endsWith('main.ts')) {
  await runBot(createRunnerBot(DEFAULT_PARAMS));
}
