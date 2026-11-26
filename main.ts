// Tiny bars-replay bot: trend + momentum rotation across the hello universe.
// Speaks agent-fun/bars-replay/v1 directly: one JSON line in, one reply per batch out.
// Deterministic: decisions use only hello/batch data, never the clock or randomness.
import { createInterface } from 'node:readline';

type SymInfo = { symbol: string; price_scale: number; qty_scale: number };
type Bar = { symbol: string; c: string; c_depth: string[] };
type Position = { symbol: string; qty: string; cost_quote_units: string };

const FAST = 6;
const SLOW = 24;
const MOM = 12;
const MAX_POSITIONS = 4;
const MAX_TOTAL_WEIGHT = 0.9;
const REBALANCE_BAND = 0.04;
const STOP_LOSS = 0.97;
const DRAWDOWN_LIMIT = 0.93;
const PAUSE_BARS = 6;
const MAX_HOLD_BARS = 24;
const MIN_TRADE_FRACTION = 0.01;
const IMPACT_CAP_BPS = 40;

let symbols: SymInfo[] = [];
let quoteScale = 6;
let maxWeightBps = 2500;
let minNotional = 1_000_000n;
let warmupBars = 0;

const closes = new Map<string, number[]>();
const emaFast = new Map<string, number>();
const emaSlow = new Map<string, number>();
const heldSince = new Map<string, number>();
const latestDepth = new Map<string, number[]>();

let peakEquity = 0;
let pauseUntilSeq = -1;
let filledTrades = 0;
let orderCounter = 0;

function cid(): string {
  return `o${++orderCounter}`;
}

function priceOf(bar: Bar, info: SymInfo): number {
  return Number(bar.c) / 10 ** info.price_scale;
}

function valueOf(qty: bigint, closeScaled: bigint, info: SymInfo): bigint {
  return (qty * closeScaled * 10n ** BigInt(quoteScale)) / 10n ** BigInt(info.qty_scale + info.price_scale);
}

function momentum(history: number[]): number {
  if (history.length <= MOM) return 0;
  const past = history[history.length - 1 - MOM];
  return past > 0 ? history[history.length - 1] / past - 1 : 0;
}

function volatility(history: number[]): number {
  const rets: number[] = [];
  for (let i = Math.max(1, history.length - MOM); i < history.length; i++) {
    if (history[i - 1] > 0) rets.push(history[i] / history[i - 1] - 1);
  }
  if (rets.length < 3) return 0;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length;
  return Math.sqrt(variance);
}

function impactCapUnits(symbol: string): bigint {
  const depth = latestDepth.get(symbol);
  if (!depth || depth.length === 0) return 0n;
  const invSum = depth.reduce((a, d) => a + (d > 0 ? 1 / d : 0), 0);
  if (invSum <= 0) return 0n;
  const capRaw = (IMPACT_CAP_BPS / 10_000) / invSum;
  return BigInt(Math.floor(capRaw));
}

function decide(seq: number, cash: bigint, equity: bigint, positions: Map<string, { qty: bigint; cost: bigint }>, closeScaled: Map<string, bigint>): unknown[] {
  const orders: unknown[] = [];
  if (seq < warmupBars || equity <= 0n) return orders;
  const equityNum = Number(equity);
  if (equityNum > peakEquity) peakEquity = equityNum;
  const drawdownBreach = peakEquity > 0 && equityNum < peakEquity * DRAWDOWN_LIMIT;
  if (drawdownBreach) pauseUntilSeq = Math.max(pauseUntilSeq, seq + PAUSE_BARS);

  type Signal = { symbol: string; score: number; mom: number; trendUp: boolean };
  const signals: Signal[] = [];
  for (const info of symbols) {
    const history = closes.get(info.symbol) ?? [];
    if (history.length <= MOM) continue;
    const close = history[history.length - 1];
    const slow = emaSlow.get(info.symbol) ?? close;
    const fast = emaFast.get(info.symbol) ?? close;
    const mom = momentum(history);
    const vol = volatility(history);
    const score = 0.6 * (slow > 0 ? close / slow - 1 : 0) + 0.4 * mom - 0.3 * vol;
    signals.push({ symbol: info.symbol, score, mom, trendUp: fast > slow });
  }
  signals.sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));

  const desired = signals.filter((s) => s.trendUp && s.mom > 0.0015 && s.score > 0).slice(0, MAX_POSITIONS);
  const desiredSet = new Set(desired.map((s) => s.symbol));
  const targetWeight = desired.length > 0 ? Math.min(maxWeightBps / 10_000, MAX_TOTAL_WEIGHT / desired.length) : 0;
  const targetOf = (symbol: string): bigint => (desiredSet.has(symbol) ? BigInt(Math.floor(equityNum * targetWeight)) : 0n);

  for (const info of symbols) {
    const pos = positions.get(info.symbol);
    if (!pos || pos.qty <= 0n) continue;
    const close = closeScaled.get(info.symbol);
    if (close === undefined) continue;
    const value = valueOf(pos.qty, close, info);
    const sig = signals.find((s) => s.symbol === info.symbol);
    const since = heldSince.get(info.symbol) ?? seq;
    const stopHit = pos.cost > 0n && value * 100n < pos.cost * 97n;
    const trendBroken = !desiredSet.has(info.symbol) && (!sig || !sig.trendUp || sig.mom < 0);
    const stale = seq - since >= MAX_HOLD_BARS && (!sig || sig.mom < 0.001);
    if (drawdownBreach || stopHit || trendBroken || stale) {
      orders.push({ side: 'sell', client_id: cid(), symbol: info.symbol, qty: pos.qty.toString(), max_slippage_bps: 200 });
      continue;
    }
    const excess = value - targetOf(info.symbol);
    if (desiredSet.has(info.symbol) && excess > BigInt(Math.floor(equityNum * 0.07)) && value > 0n) {
      const sellQty = (pos.qty * excess) / value;
      if (sellQty > 0n) orders.push({ side: 'sell', client_id: cid(), symbol: info.symbol, qty: sellQty.toString(), max_slippage_bps: 200 });
    }
  }

  if (!drawdownBreach && seq > pauseUntilSeq) {
    let cashLeft = (cash * 98n) / 100n;
    const minTrade = BigInt(Math.floor(equityNum * MIN_TRADE_FRACTION));
    const tryBuy = (symbol: string, wanted: bigint): void => {
      const info = symbols.find((s) => s.symbol === symbol);
      if (!info || wanted <= 0n) return;
      const pos = positions.get(symbol);
      const close = closeScaled.get(symbol);
      const held = pos && close !== undefined ? valueOf(pos.qty, close, info) : 0n;
      const room = (BigInt(maxWeightBps) * equity) / 10_000n - held;
      let amount = wanted < room ? wanted : room;
      const cap = impactCapUnits(symbol);
      if (cap > 0n && amount > cap) amount = cap;
      if (amount > cashLeft) amount = cashLeft;
      if (amount < minNotional || amount < minTrade) return;
      orders.push({ side: 'buy', client_id: cid(), symbol, notional_quote_units: amount.toString(), max_slippage_bps: 120 });
      cashLeft -= amount;
    };
    for (const sig of desired) {
      const info = symbols.find((s) => s.symbol === sig.symbol);
      if (!info) continue;
      const pos = positions.get(sig.symbol);
      const close = closeScaled.get(sig.symbol);
      const held = pos && close !== undefined ? valueOf(pos.qty, close, info) : 0n;
      const gap = targetOf(sig.symbol) - held;
      if (gap > BigInt(Math.floor(equityNum * REBALANCE_BAND))) tryBuy(sig.symbol, gap);
    }
    if (orders.length === 0 && filledTrades < 8 && seq >= 18 && seq % 12 === 0 && positions.size === 0) {
      const best = signals.find((s) => s.mom > -0.015);
      if (best) tryBuy(best.symbol, BigInt(Math.floor(equityNum * 0.1)));
    }
  }
  return orders.slice(0, 16);
}

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
let nextSeq = 0;
for await (const line of lines) {
  if (line.trim() === '') continue;
  const msg = JSON.parse(line);
  if (msg.type === 'hello') {
    symbols = msg.symbols;
    quoteScale = msg.capital.quote_scale;
    maxWeightBps = msg.caps.max_weight_bps;
    minNotional = BigInt(msg.fees.min_notional_quote_units);
    warmupBars = msg.warmup_bars ?? 0;
    peakEquity = Number(BigInt(msg.capital.quote_units));
  } else if (msg.type === 'batch') {
    const seq: number = msg.seq;
    nextSeq = seq + 1;
    for (const fill of msg.fills ?? []) if (fill.status === 'filled') filledTrades++;
    const closeScaled = new Map<string, bigint>();
    for (const bar of msg.bars as Bar[]) {
      const info = symbols.find((s) => s.symbol === bar.symbol);
      if (!info) continue;
      closeScaled.set(bar.symbol, BigInt(bar.c));
      latestDepth.set(bar.symbol, (bar.c_depth ?? []).map((d) => Number(d)));
      const price = priceOf(bar, info);
      const history = closes.get(bar.symbol) ?? [];
      history.push(price);
      if (history.length > 200) history.shift();
      closes.set(bar.symbol, history);
      const aF = 2 / (FAST + 1);
      const aS = 2 / (SLOW + 1);
      emaFast.set(bar.symbol, emaFast.has(bar.symbol) ? price * aF + (emaFast.get(bar.symbol) as number) * (1 - aF) : price);
      emaSlow.set(bar.symbol, emaSlow.has(bar.symbol) ? price * aS + (emaSlow.get(bar.symbol) as number) * (1 - aS) : price);
    }
    const positions = new Map<string, { qty: bigint; cost: bigint }>();
    for (const p of msg.account.positions as Position[]) {
      positions.set(p.symbol, { qty: BigInt(p.qty), cost: BigInt(p.cost_quote_units) });
      if (!heldSince.has(p.symbol)) heldSince.set(p.symbol, seq);
    }
    for (const sym of [...heldSince.keys()]) if (!positions.has(sym)) heldSince.delete(sym);
    const orders = decide(seq, BigInt(msg.account.cash_quote_units), BigInt(msg.account.equity_quote_units), positions, closeScaled);
    process.stdout.write(`${JSON.stringify({ type: 'reply', seq, orders })}\n`);
  } else if (msg.type === 'done') {
    break;
  }
}
void nextSeq;
