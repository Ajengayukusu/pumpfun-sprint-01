// Surge Sniper: an original paper-trading bot for pump.fun bonding curves.
//
// Idea: most newly listed pump.fun coins die flat, while a small minority surge
// early and keep running for a while. This bot only buys the surge, and only
// while it is still young:
//
//   - it watches every coin from its first trade, tracking price and
//     buy/sell volume;
//   - it enters when, inside a short window after the first trade, the price
//     has risen clearly above its first price, buyers dominate the volume,
//     and at least 10 SOL of buying has already shown up: only proven demand;
//   - it never chases a coin that already ran too far, and it never buys
//     before the curve holds enough real SOL for a meaningful stake;
//   - every position exits on take-profit, stop-loss, a trailing stop off its
//     peak, or a hard time limit, whichever comes first.
//
// The bot speaks agent-fun/replay/v2 on stdin/stdout directly (hello, batch,
// done), using only the Node 22 standard library. It reads no clock, no
// environment and no randomness, so two runs on the same data decide the
// exact same orders.
//
// Pricing: price is virtual SOL reserves over virtual token reserves (SOL per
// token). All ratios are computed from that one number, so no unit can drift.

import { createInterface } from 'node:readline';

// ---------------------------------------------------------------- constants

const LAMPORTS_PER_SOL = 1_000_000_000n;
const BPS = 10_000n;

// Sizing: one stake per coin, at most five coins open at once.
const STAKE_LAMPORTS = 50_000_000n; // 0.05 SOL target buy
const MIN_BUY_LAMPORTS = 20_000_000n; // 0.02 SOL: smallest buy worth entering
const MAX_OPEN_POSITIONS = 5;

// Entry: the coin must prove itself quickly after its first trade.
const ENTRY_WINDOW_SLOTS = 1500; // about five minutes of chain time
const MIN_TRADES = 6;
const MIN_BUYS = 5;
const MIN_BUY_SHARE = 0.70; // buyers must dominate the early volume
const MIN_BUY_VOL_LAMPORTS = 10_000_000_000n; // 10 SOL of early buying: only proven demand
const MIN_RISE = 1.12; // price must be at least 12% above its first price
const MAX_RISE = 2.2; // never chase a coin that already ran past 2.2x
const BUY_SLIPPAGE_BPS = 500; // 5%: refuse a buy whose fill ran away
const BUY_RETRIES = 1; // one retry after a rejected buy, then give up

// Exit: scalp the surge and get out at the first sign of weakness. The dev
// data shows a coin's first pullback usually keeps going, so the bot takes
// a small profit early, cuts a small loss early, and trails the peak
// tightly; it never waits for a runner that may never come.
const TAKE_PROFIT = 1.20; // sell at +20% over the filled entry price
const STOP_LOSS = 0.93; // sell at -7% under the filled entry price
const TRAILING_STOP = 0.95; // sell at -5% under the peak since entry
const MAX_HOLD_SLOTS = 4000; // about fifteen minutes, a backstop only
const SELL_SLIPPAGE_BPS = 10_000; // always exit: never let slippage trap a sale

// ---------------------------------------------------------------- wire types

type U64 = string;
type Pubkey = string;

interface Hello {
  type: 'hello';
  protocol: string;
  seed: U64;
  universe: unknown;
  capital: { lamports: U64 };
  caps: {
    max_open_positions: number;
    max_order_bps_of_real_reserve: number;
    max_orders_per_batch: number;
    shorts: boolean;
    leverage: boolean;
  };
  latency_slots: number;
  fees: {
    protocol_bps_fallback: number;
    creator_bps_fallback: number;
    base_fee_lamports: U64;
    priority_fee_lamports: U64;
    failed_tx_bps: number;
  };
}

interface ChainEvent {
  event: string;
  mint: Pubkey;
  slot: number;
  [key: string]: unknown;
}

interface Mark {
  mint: Pubkey;
  slot: number;
  virtual_token_reserves: U64;
  virtual_quote_reserves: U64;
  real_token_reserves: U64;
  real_quote_reserves: U64;
}

interface Fill {
  client_id: string;
  mint: Pubkey;
  side: 'buy' | 'sell';
  status: 'filled' | 'rejected' | 'failed';
  reason: string | null;
  decided_slot: number;
  slot: number;
  quote_lamports: U64;
  token_amount: U64;
  fee_lamports: U64;
  tx_fee_lamports: U64;
  fee_fallback: boolean;
}

interface Position {
  mint: Pubkey;
  token_amount: U64;
  cost_lamports: U64;
}

interface Batch {
  type: 'batch';
  seq: number;
  slot: number;
  events: ChainEvent[];
  marks: Mark[];
  fills: Fill[];
  account: { cash_lamports: U64; positions: Position[] };
}

interface Done {
  type: 'done';
  seq: number;
  reason: string;
  account: { cash_lamports: U64; positions: Position[] };
}

type Order =
  | { side: 'buy'; client_id: string; mint: Pubkey; quote_lamports: string; max_slippage_bps: number }
  | { side: 'sell'; client_id: string; mint: Pubkey; token_amount: string; max_slippage_bps: number };

// ---------------------------------------------------------------- coin state

interface Coin {
  mint: Pubkey;
  firstSlot: number;
  firstPrice: number;
  lastPrice: number;
  peak: number;
  buyVol: bigint;
  sellVol: bigint;
  trades: number;
  buys: number;
  realSol: bigint;
  complete: boolean;
  decided: boolean; // entry decided: bought, skipped, or out of window
  buyAttempts: number;
  entered: boolean;
  entryPrice: number;
  entrySlot: number;
  peakSinceEntry: number;
}

interface PendingOrder {
  mint: Pubkey;
  side: 'buy' | 'sell';
  amount: bigint;
  decisionPrice: number;
}

// ---------------------------------------------------------------- bot state

let hello: Hello | null = null;
let cash = 0n;
const positions = new Map<Pubkey, { tokens: bigint; cost: bigint }>();
const coins = new Map<Pubkey, Coin>();
const pending = new Map<string, PendingOrder>();
let nextClientId = 1;

function txFeeLamports(): bigint {
  return BigInt(hello!.fees.base_fee_lamports) + BigInt(hello!.fees.priority_fee_lamports);
}

function maxBuyLamports(mint: Pubkey): bigint {
  const c = coins.get(mint);
  if (c === undefined || c.complete) return 0n;
  return (c.realSol * BigInt(hello!.caps.max_order_bps_of_real_reserve)) / BPS;
}

function committedPositionCount(): number {
  const mints = new Set<Pubkey>(positions.keys());
  for (const p of pending.values()) if (p.side === 'buy') mints.add(p.mint);
  return mints.size;
}

function freeCashLamports(): bigint {
  const tx = txFeeLamports();
  let free = cash;
  for (const p of pending.values()) {
    free -= tx;
    if (p.side === 'buy') free -= p.amount;
  }
  return free;
}

function priceOf(virtualSol: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualSol) / Number(virtualToken);
}

function getCoin(mint: Pubkey, slot: number, price: number): Coin {
  let c = coins.get(mint);
  if (c === undefined) {
    c = {
      mint,
      firstSlot: slot,
      firstPrice: price,
      lastPrice: price,
      peak: price,
      buyVol: 0n,
      sellVol: 0n,
      trades: 0,
      buys: 0,
      realSol: 0n,
      complete: false,
      decided: false,
      buyAttempts: 0,
      entered: false,
      entryPrice: 0,
      entrySlot: 0,
      peakSinceEntry: 0,
    };
    coins.set(mint, c);
  }
  return c;
}

// ---------------------------------------------------------------- batch work

function applyBatch(batch: Batch): void {
  // Fills first: pending orders resolve, positions learn their true cost.
  for (const f of batch.fills) {
    const p = pending.get(f.client_id);
    pending.delete(f.client_id);
    if (p === undefined) continue; // a harness close (_complete_, _flatten_, ...)
    const c = coins.get(f.mint);
    if (c === undefined) continue;
    if (p.side === 'buy') {
      if (f.status === 'filled') {
        const tokens = BigInt(f.token_amount);
        const quote = BigInt(f.quote_lamports);
        if (tokens > 0n && quote > 0n) {
          c.entered = true;
          c.entryPrice = Number(quote) / Number(tokens);
          c.entrySlot = f.slot;
          c.peakSinceEntry = c.entryPrice;
        }
      } else {
        // Rejected or failed: one retry, then the coin is done.
        c.buyAttempts += 1;
        if (c.buyAttempts > BUY_RETRIES) c.decided = true;
        else c.decided = false;
      }
    } else if (f.status === 'filled' || f.status === 'failed') {
      // A sell resolved: the position is gone either way.
      c.entered = false;
      c.decided = true;
    }
  }

  // Account: cash and positions as the harness reports them.
  cash = BigInt(batch.account.cash_lamports);
  positions.clear();
  for (const pos of batch.account.positions) {
    const tokens = BigInt(pos.token_amount);
    if (tokens > 0n) {
      positions.set(pos.mint, { tokens, cost: BigInt(pos.cost_lamports) });
    }
  }

  // Marks: latest reserves for coins we hold or have pending.
  for (const m of batch.marks) {
    const price = priceOf(BigInt(m.virtual_quote_reserves), BigInt(m.virtual_token_reserves));
    if (price <= 0) continue;
    const c = getCoin(m.mint, m.slot, price);
    c.lastPrice = price;
    if (price > c.peak) c.peak = price;
    c.realSol = BigInt(m.real_quote_reserves);
    if (c.entered && price > c.peakSinceEntry) c.peakSinceEntry = price;
  }

  // Events, in chain order.
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      const price = priceOf(
        BigInt(e.virtual_sol_reserves as U64),
        BigInt(e.virtual_token_reserves as U64),
      );
      const c = getCoin(e.mint, e.slot, price > 0 ? price : 0);
      if (price > 0) {
        c.lastPrice = price;
        if (price > c.peak) c.peak = price;
      }
    } else if (e.event === 'TradeEvent') {
      const price = priceOf(
        BigInt(e.virtual_sol_reserves as U64),
        BigInt(e.virtual_token_reserves as U64),
      );
      if (price <= 0) continue;
      const c = getCoin(e.mint, e.slot, price);
      c.lastPrice = price;
      if (price > c.peak) c.peak = price;
      c.realSol = BigInt(e.real_sol_reserves as U64);
      c.trades += 1;
      const sol = BigInt(e.sol_amount as U64);
      if (e.is_buy === true) {
        c.buys += 1;
        c.buyVol += sol;
      } else {
        c.sellVol += sol;
      }
      if (c.entered && price > c.peakSinceEntry) c.peakSinceEntry = price;
    } else if (e.event === 'CompleteEvent') {
      const c = coins.get(e.mint);
      if (c !== undefined) {
        c.complete = true;
        c.decided = true;
        c.entered = false;
      }
    }
  }

  // Coins whose entry window closed without a decision are done.
  for (const c of coins.values()) {
    if (!c.decided && !c.entered && batch.slot - c.firstSlot > ENTRY_WINDOW_SLOTS) {
      c.decided = true;
    }
  }
}

// ---------------------------------------------------------------- strategy

function decideOrders(batch: Batch): Order[] {
  const orders: Order[] = [];
  const caps = hello!.caps;
  const tx = txFeeLamports();

  // 1. Exits first: protect every open position before spending on entries.
  const selling = new Set<Pubkey>();
  for (const p of pending.values()) if (p.side === 'sell') selling.add(p.mint);
  for (const [mint, pos] of positions) {
    if (selling.has(mint)) continue;
    const c = coins.get(mint);
    if (c === undefined || c.complete || !c.entered || c.entryPrice <= 0) continue;
    const price = c.lastPrice;
    if (price <= 0) continue;
    const age = batch.slot - c.entrySlot;
    const takeProfit = price >= c.entryPrice * TAKE_PROFIT;
    const stopLoss = price <= c.entryPrice * STOP_LOSS;
    const trailing = price <= c.peakSinceEntry * TRAILING_STOP;
    const timedOut = age >= MAX_HOLD_SLOTS;
    if (!takeProfit && !stopLoss && !trailing && !timedOut) continue;
    const id = `o${nextClientId++}`;
    orders.push({
      side: 'sell',
      client_id: id,
      mint,
      token_amount: pos.tokens.toString(),
      max_slippage_bps: SELL_SLIPPAGE_BPS,
    });
    pending.set(id, { mint, side: 'sell', amount: pos.tokens, decisionPrice: price });
    selling.add(mint);
  }

  // 2. Entries: coins that traded on this batch, in chain order.
  let free = freeCashLamports();
  let slots = MAX_OPEN_POSITIONS - committedPositionCount();
  if (slots < 0) slots = 0;
  for (const e of batch.events) {
    if (orders.length >= caps.max_orders_per_batch) break;
    if (slots <= 0) break;
    if (e.event !== 'TradeEvent' && e.event !== 'CreateEvent') continue;
    const c = coins.get(e.mint);
    if (c === undefined || c.decided || c.entered || c.complete) continue;
    if (batch.slot - c.firstSlot > ENTRY_WINDOW_SLOTS) {
      c.decided = true;
      continue;
    }
    if (c.trades < MIN_TRADES || c.buys < MIN_BUYS) continue;
    const totalVol = c.buyVol + c.sellVol;
    if (totalVol === 0n) continue;
    const buyShare = Number(c.buyVol) / Number(totalVol);
    if (buyShare < MIN_BUY_SHARE) continue;
    if (c.buyVol < MIN_BUY_VOL_LAMPORTS) continue;
    if (c.firstPrice <= 0 || c.lastPrice <= 0) continue;
    const rise = c.lastPrice / c.firstPrice;
    if (rise < MIN_RISE || rise > MAX_RISE) continue;
    // Big enough for a meaningful stake: the size cap must allow MIN_BUY.
    const cap = maxBuyLamports(e.mint);
    if (cap < MIN_BUY_LAMPORTS) continue;
    const amount = cap < STAKE_LAMPORTS ? cap : STAKE_LAMPORTS;
    if (free < amount + tx) continue;
    const id = `o${nextClientId++}`;
    orders.push({
      side: 'buy',
      client_id: id,
      mint: e.mint,
      quote_lamports: amount.toString(),
      max_slippage_bps: BUY_SLIPPAGE_BPS,
    });
    pending.set(id, { mint: e.mint, side: 'buy', amount, decisionPrice: c.lastPrice });
    c.decided = true;
    c.buyAttempts += 1;
    free -= amount + tx;
    slots -= 1;
  }
  return orders;
}

// ---------------------------------------------------------------- wire loop

function fail(message: string): never {
  console.error(`pumpfun-sprint-01: ${message}`);
  process.exit(1);
}

async function main(): Promise<void> {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of rl) {
    if (line.trim() === '') continue;
    let msg: unknown;
    try {
      msg = JSON.parse(line);
    } catch {
      fail('input line is not JSON');
    }
    if (typeof msg !== 'object' || msg === null || Array.isArray(msg)) {
      fail('input line is not an object');
    }
    const type = (msg as { type?: unknown }).type;
    if (type === 'hello') {
      if (hello !== null) fail('a second hello');
      const h = msg as Hello;
      if (h.protocol !== 'agent-fun/replay/v2') fail(`unsupported protocol ${h.protocol}`);
      hello = h;
      cash = BigInt(h.capital.lamports);
    } else if (type === 'batch') {
      if (hello === null) fail('a batch before hello');
      const batch = msg as Batch;
      applyBatch(batch);
      const orders = decideOrders(batch);
      const reply = JSON.stringify({ type: 'reply', seq: batch.seq, orders });
      process.stdout.write(`${reply}\n`);
    } else if (type === 'done') {
      const done = msg as Done;
      cash = BigInt(done.account.cash_lamports);
      process.exit(0);
    } else {
      fail(`unknown message type ${String(type)}`);
    }
  }
  fail('input ended before done');
}

await main();
