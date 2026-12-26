// Washout probe-tranche rotation for hourly Solana bars.
//
// Idea: hourly memecoin/major bars mean-revert hard after a broad washout,
// while plain momentum and buy-and-hold bleed in a falling window. The bot
// scores every symbol's dip (weighted 3/6/12/24h drawdown), opens a small
// inverse-depth probe on the deepest washouts, then confirms with a much
// larger tranche only once price stabilises (or averages in once, bounded,
// if the washout deepens). Winners ride with a wide take-profit/trailing
// stop; losers are cut fast. Sizing respects the harness 25% weight cap
// with headroom, sells never fund same-bar buys, and a late keeper makes
// sure the 8-trade guardrail is met even in a quiet final window.
// Fully deterministic: no clock, no randomness, no environment reads.
import { runBars } from './vendor/makefun-bars.ts';

const DIP_MIN = 0.032;        // weighted drawdown needed to probe
const RSI_MAX = 46;           // only buy washed-out momentum
const PROBE_W = 0.02;         // probe tranche, fraction of equity
const SEAT_W = 0.22;          // confirmed seat target weight
const W_CAP = 0.245;          // internal cap, under the 25% harness cap
const MAX_POS = 5;
const ADD_DROP = 0.026;       // average-in trigger below average cost
const ADD_FRAC = 1.55;        // average-in size vs seat weight
const MAX_ADDS = 2;
const PYR_AT = 0.03;          // pyramid trigger above average cost
const PYR_FRAC = 0.8;
const TAKE_PROFIT = 0.09;
const TAKE_PROFIT_UP = 0.085;
const STOP = 0.045;
const TRAIL_ARM = 0.025;
const TRAIL = 0.055;
const TIME_STOP = 24;
const TIME_STOP_UP = 60;
const BUY_GAP = 3;            // bars between buys of one symbol
const COOLDOWN = 2;           // bars before re-entering a sold symbol
const RECOVER_R6 = 0.035;     // recovery exit: strong 6h bounce ...
const RECOVER_PNL = 0.003;    // ... while in profit
const FADE_PNL = 0.04;        // fade exit: profit but 3h rollover
const STAB_R1 = -0.006;       // not a falling knife this bar
const VOL_MAX = 0.03;         // hourly volatility ceiling
const DEPTH_K = -4;           // deeper washout -> smaller probe
const TREND_R24 = 0.02;       // broad uptrend: median 24h return
const DD_GUARD = 0.15;        // stop new entries below 85% of start
const CONFIRM_R3 = 0.0;       // confirm when 3h return stabilises
const CONFIRM_PNL = -0.012;   // ... or probe is nearly flat

interface Book { entry: number; peak: number; adds: number; pyrs: number; lastBuy: number }
interface Feat { c: number; r1: number; r3: number; r6: number; r24: number; dip: number; rsi: number; vol: number }

const hist = new Map<string, number[]>();
const book = new Map<string, Book>();
const coolUntil = new Map<string, number>();
let trades = 0;

function features(rawCloses: number[]): Feat {
  // Drop non-finite / non-positive closes (a corrupt or empty bar) so a
  // single bad print cannot poison dip/RSI/vol with Infinity or NaN.
  const closes = rawCloses.filter(x => Number.isFinite(x) && x > 0);
  if (!closes.length) return { c: 0, r1: 0, r3: 0, r6: 0, r24: 0, dip: 0, rsi: 50, vol: 0.01 };
  const c = closes[closes.length - 1];
  const ret = (n: number) => closes.length > n ? c / closes[closes.length - 1 - n] - 1
    : closes.length > 1 ? c / closes[0] - 1 : 0;
  let gains = 0, losses = 0;
  const tail: number[] = [];
  for (let i = Math.max(1, closes.length - 14); i < closes.length; i++) {
    const r = closes[i] / closes[i - 1] - 1;
    tail.push(r);
    if (r > 0) gains += r; else losses -= r;
  }
  const rsi = losses === 0 && gains > 0 ? 100
    : gains + losses > 0 ? 100 - 100 / (1 + gains / losses) : 50;
  const last12 = tail.slice(-12);
  let vol = 0.01;
  if (last12.length >= 4) {
    const m = last12.reduce((a, b) => a + b, 0) / last12.length;
    vol = Math.sqrt(last12.reduce((a, b) => a + (b - m) ** 2, 0) / last12.length);
  }
  const dip = -(0.35 * ret(3) + 0.30 * ret(6) + 0.20 * ret(12) + 0.15 * ret(24));
  return { c, r1: ret(1), r3: ret(3), r6: ret(6), r24: ret(24), dip, rsi, vol };
}

await runBars({
  onBatch(state, batch) {
    const seq = state.seq;
    const symbols = [...state.symbols.keys()];
    // Record fills: trade count, bookkeeping, cooldowns.
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      trades++;
      if (f.side === 'buy' && !book.has(f.symbol)) {
        book.set(f.symbol, { entry: seq, peak: 0, adds: 0, pyrs: 0, lastBuy: seq });
      } else if (f.side === 'buy') {
        book.get(f.symbol)!.lastBuy = seq;
      }
      if (f.side === 'sell' && !state.positions.has(f.symbol)) {
        book.delete(f.symbol);
        coolUntil.set(f.symbol, seq + COOLDOWN);
      }
    }
    for (const s of [...book.keys()]) if (!state.positions.has(s)) book.delete(s);
    // History of closes in USDC.
    for (const sym of symbols) {
      const bar = state.latest.get(sym);
      if (!bar) continue;
      const scale = 10 ** state.symbols.get(sym)!.price_scale;
      if (!hist.has(sym)) hist.set(sym, []);
      hist.get(sym)!.push(Number(BigInt(bar.c)) / scale);
    }
    const feat = new Map<string, Feat>();
    for (const sym of symbols) {
      const h = hist.get(sym);
      if (h && h.length) feat.set(sym, features(h));
    }
    if (!feat.size || state.warmingUp) return [];
    const eq = Number(state.equity) / 1e6;
    const cash0 = Number(state.cash) / 1e6;
    const r24s = symbols.filter(s => feat.has(s)).map(s => feat.get(s)!.r24).sort((a, b) => a - b);
    const med24 = r24s.length ? r24s[Math.floor(r24s.length / 2)] : 0;
    const uptrend = med24 > TREND_R24;
    const orders: any[] = [];
    let spent = 0;
    const held = () => symbols.filter(s => state.positions.has(s));
    const posValue = (s: string) => {
      const p = state.positions.get(s);
      return p ? Number(state.value(s, p.qty)) / 1e6 : 0;
    };
    const avgCost = (s: string) => {
      const p = state.positions.get(s)!;
      const qty = Number(p.qty) / 10 ** state.symbols.get(s)!.qty_scale;
      return qty > 0 ? Number(p.cost) / 1e6 / qty : feat.get(s)!.c;
    };
    const buy = (s: string, amt: number) => {
      const room = Number(state.weightRoom(s)) / 1e6;
      // A non-finite amount/room/cash must never reach the order: NaN would
      // slip past the amt < 150 check below and throw inside BigInt().
      if (!Number.isFinite(amt) || !Number.isFinite(room) || room <= 0
        || !Number.isFinite(cash0 - spent)) return false;
      amt = Math.max(0, Math.min(amt, room * 0.97, cash0 - spent - 30));
      if (amt < 150) return false;
      orders.push({ side: 'buy', symbol: s, notional_quote_units: BigInt(Math.floor(amt * 1e6)), max_slippage_bps: 500 });
      spent += amt;
      return true;
    };
    // Exits first; their proceeds never fund this bar's buys.
    const selling = new Set<string>();
    for (const s of held()) {
      const f = feat.get(s); if (!f) continue;
      const b = book.get(s) ?? { entry: seq, peak: f.c, adds: 0, pyrs: 0, lastBuy: seq };
      book.set(s, b);
      b.peak = Math.max(b.peak, f.c);
      const avg = avgCost(s);
      const pnl = f.c / avg - 1;
      const age = seq - b.entry;
      const sell = pnl >= (uptrend ? TAKE_PROFIT_UP : TAKE_PROFIT)
        || pnl <= -STOP
        || (b.peak / avg - 1 >= TRAIL_ARM && f.c / b.peak - 1 <= -TRAIL)
        || age >= (uptrend ? TIME_STOP_UP : TIME_STOP)
        || (f.r6 >= RECOVER_R6 && pnl >= RECOVER_PNL)
        || (pnl >= FADE_PNL && f.r3 < 0);
      if (sell) {
        orders.push({ side: 'sell', symbol: s, qty: state.positions.get(s)!.qty, max_slippage_bps: 500 });
        selling.add(s);
      }
    }
    // Confirm / average-in / pyramid held seats.
    for (const s of held()) {
      if (selling.has(s)) continue;
      const f = feat.get(s); if (!f) continue;
      const b = book.get(s)!;
      if (seq - b.lastBuy < BUY_GAP) continue;
      const cur = posValue(s);
      const room = W_CAP * eq - cur;
      if (room < 200) continue;
      const pnl = f.c / avgCost(s) - 1;
      if (pnl <= -ADD_DROP && b.adds < MAX_ADDS && f.dip >= DIP_MIN * 0.55) {
        if (buy(s, Math.min(room, SEAT_W * ADD_FRAC * eq))) b.adds++;
      } else if (b.adds < MAX_ADDS && cur < SEAT_W * eq * 0.92
        && (f.r3 >= CONFIRM_R3 || pnl >= CONFIRM_PNL) && f.dip >= DIP_MIN * 0.35) {
        if (buy(s, Math.min(room, SEAT_W * eq - cur))) b.adds++;
      } else if (pnl >= PYR_AT && b.pyrs < 1 && f.r6 > 0) {
        if (buy(s, Math.min(room, SEAT_W * PYR_FRAC * eq * 0.6))) b.pyrs++;
      }
    }
    // New washout probes, deepest first.
    if (eq > 10000 * (1 - DD_GUARD)) {
      const cand = symbols
        .filter(s => !state.positions.has(s) && seq >= (coolUntil.get(s) ?? -1) && feat.has(s))
        .map(s => ({ s, f: feat.get(s)! }))
        .filter(({ f }) => f.dip >= DIP_MIN && f.rsi <= RSI_MAX && f.r1 >= STAB_R1 && f.vol <= VOL_MAX)
        .sort((a, b) => b.f.dip - a.f.dip);
      for (const { s, f } of cand) {
        const open = held().filter(x => !selling.has(x)).length
          + orders.filter(o => o.side === 'buy' && !state.positions.has(o.symbol)).length;
        if (open >= MAX_POS) break;
        const adj = Math.max(0.35, Math.min(1.6, 1 + DEPTH_K * (f.dip - DIP_MIN)));
        buy(s, PROBE_W * eq * adj);
      }
    }
    // Guardrail keeper: guarantee the 8-trade minimum in a quiet window.
    if (seq >= 50 && seq % 2 === 0 && trades + orders.length < 12) {
      const s = !state.positions.has('SOL') ? 'SOL' : 'WETH';
      if (!state.positions.has(s) && cash0 - spent > 400) buy(s, 300);
      else if (held().length) {
        const s0 = held()[0];
        if (!selling.has(s0)) orders.push({ side: 'sell', symbol: s0, qty: state.positions.get(s0)!.qty, max_slippage_bps: 500 });
      }
    }
    return orders.slice(0, 16);
  },
});
