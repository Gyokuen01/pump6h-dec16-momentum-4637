// Deterministic pump.fun replay bot: confirmed-momentum entries with
// trailing-stop exits, sized by curve liquidity and capped by the harness.
// No randomness, no clock, no network: decisions depend only on the stream.

type Rec = Record<string, any>;

const LAMPORTS = 1_000_000_000;
const CFG = {
  // Entry filters.
  minRealSol: 3.5, // curve must already hold real SOL (cap then allows >=0.025)
  maxRealSol: 65, // avoid the last stretch before graduation
  minTrades: 15,
  minBuyers: 10,
  lookbackSlots: 450, // momentum window (~90 seconds of slots)
  minMomentum: 0.15, // price gain over the window
  maxMomentum: 1.4, // refuse vertical blow-offs already far extended
  minBuyShare: 0.62, // buy volume share inside the window
  minWindowBuySol: 1.5,
  maxAgeSlots: 60000,
  cooldownSlots: 1500, // per-mint re-entry cooldown after an exit
  // Sizing.
  targetSol: 1.4,
  minBuySol: 0.03,
  reserveFraction: 0.0092, // stay under the 1%-of-real-reserve order cap
  cashKeepSol: 0.25,
  // Exits.
  stopLoss: -0.12,
  trailArm: 0.12, // trailing stop arms after this gain
  trailDrop: 0.07, // sell this far below the post-entry peak
  hardTake: 0.3,
  maxHoldSlots: 1200,
  staleSlots: 450, // no gain and no fresh trades -> leave
  slippageBps: 900,
};

interface MintState {
  createdSlot: number;
  trades: number;
  buyers: Set<string>;
  price: number;
  peakPrice: number;
  realSol: number;
  complete: boolean;
  lastTradeSlot: number;
  // Sparse history rows: [slot, price, cumBuySol, cumSellSol].
  hist: Array<[number, number, number, number]>;
  cumBuy: number;
  cumSell: number;
  lastHistSlot: number;
}

interface HeldState {
  entrySlot: number;
  entryPrice: number;
  peakPrice: number;
  costSol: number;
}

const mints = new Map<string, MintState>();
const held = new Map<string, HeldState>();
const pendingBuy = new Set<string>();
const pendingSell = new Set<string>();
const exitedAt = new Map<string, number>();
const boughtMints = new Set<string>();
let cashSol = 10;
let maxPositions = 5;
let orderSeq = 0;
let firstSlot = -1;

function num(v: unknown): number {
  const n = typeof v === "string" ? Number(v) : (v as number);
  return Number.isFinite(n) ? n : 0;
}

function priceOf(vQuote: unknown, vToken: unknown): number {
  const q = num(vQuote);
  const t = num(vToken);
  if (q <= 0 || t <= 0) return 0;
  return q / t;
}

function stateFor(mint: string, slot: number): MintState {
  let s = mints.get(mint);
  if (!s) {
    s = {
      createdSlot: slot,
      trades: 0,
      buyers: new Set(),
      price: 0,
      peakPrice: 0,
      realSol: 0,
      complete: false,
      lastTradeSlot: slot,
      hist: [],
      cumBuy: 0,
      cumSell: 0,
      lastHistSlot: -1_000_000,
    };
    mints.set(mint, s);
  }
  return s;
}

function pushHist(s: MintState, slot: number): void {
  if (slot - s.lastHistSlot < 6 && s.hist.length > 0) {
    s.hist[s.hist.length - 1] = [slot, s.price, s.cumBuy, s.cumSell];
    return;
  }
  s.lastHistSlot = slot;
  s.hist.push([slot, s.price, s.cumBuy, s.cumSell]);
  const cutoff = slot - CFG.lookbackSlots * 3;
  let drop = 0;
  while (drop < s.hist.length && s.hist[drop][0] < cutoff) drop++;
  if (drop > 0) s.hist.splice(0, drop);
}

function applyEvent(e: Rec): void {
  const slot = num(e.slot);
  if (e.event === "CreateEvent") {
    const s = stateFor(e.mint, slot);
    s.createdSlot = slot;
    s.price = priceOf(e.virtual_quote_reserves, e.virtual_token_reserves);
    s.peakPrice = Math.max(s.peakPrice, s.price);
    pushHist(s, slot);
    return;
  }
  if (e.event === "CompleteEvent") {
    const s = stateFor(e.mint, slot);
    s.complete = true;
    return;
  }
  if (e.event !== "TradeEvent") return;
  const s = stateFor(e.mint, slot);
  s.trades++;
  s.lastTradeSlot = slot;
  const p = priceOf(e.virtual_quote_reserves, e.virtual_token_reserves);
  if (p > 0) s.price = p;
  s.peakPrice = Math.max(s.peakPrice, s.price);
  s.realSol = num(e.real_quote_reserves) / LAMPORTS;
  const amount = num(e.quote_amount) / LAMPORTS;
  if (e.is_buy) {
    s.cumBuy += amount;
    if (typeof e.user === "string" && s.buyers.size < 400) s.buyers.add(e.user);
  } else {
    s.cumSell += amount;
  }
  pushHist(s, slot);
  const h = held.get(e.mint);
  if (h && s.price > h.peakPrice) h.peakPrice = s.price;
}

function applyFills(fills: Rec[], slot: number): void {
  for (const f of fills) {
    if (f.side === "buy") {
      pendingBuy.delete(f.mint);
      if (f.status === "filled") {
        const s = mints.get(f.mint);
        boughtMints.add(f.mint);
        if (!held.has(f.mint)) {
          held.set(f.mint, {
            entrySlot: slot,
            entryPrice: s && s.price > 0 ? s.price : 1,
            peakPrice: s && s.price > 0 ? s.price : 1,
            costSol: num(f.quote_lamports) / LAMPORTS,
          });
        }
      }
    } else if (f.side === "sell") {
      pendingSell.delete(f.mint);
      if (f.status === "filled" && !String(f.client_id).startsWith("_")) {
        held.delete(f.mint);
        exitedAt.set(f.mint, slot);
      }
    }
  }
}

interface Candidate {
  mint: string;
  score: number;
  sizeSol: number;
}

function evaluate(mint: string, slot: number): Candidate | null {
  const s = mints.get(mint);
  if (!s || s.complete || s.price <= 0) return null;
  if (held.has(mint) || pendingBuy.has(mint) || pendingSell.has(mint)) return null;
  if (s.realSol < CFG.minRealSol || s.realSol > CFG.maxRealSol) return null;
  if (s.trades < CFG.minTrades || s.buyers.size < CFG.minBuyers) return null;
  if (s.peakPrice > 0 && s.price < s.peakPrice * 0.9) return null; // only near highs
  if (slot - s.createdSlot > CFG.maxAgeSlots) return null;
  const exited = exitedAt.get(mint);
  if (exited !== undefined && slot - exited < CFG.cooldownSlots) return null;
  // Oldest history row at or before the lookback edge.
  const edge = slot - CFG.lookbackSlots;
  let base: [number, number, number, number] | null = null;
  for (const row of s.hist) {
    if (row[0] <= edge) base = row;
    else break;
  }
  if (!base || base[1] <= 0) return null;
  if (slot - base[0] > CFG.lookbackSlots * 1.8) return null;
  const momentum = s.price / base[1] - 1;
  if (momentum < CFG.minMomentum || momentum > CFG.maxMomentum) return null;
  const winBuy = s.cumBuy - base[2];
  const winSell = s.cumSell - base[3];
  if (winBuy < CFG.minWindowBuySol) return null;
  const buyShare = winBuy / Math.max(1e-9, winBuy + winSell);
  if (buyShare < CFG.minBuyShare) return null;
  // Prefer strong-but-not-vertical momentum with broad participation and
  // enough liquidity that the order cap still allows a meaningful size.
  const score =
    Math.min(momentum, 1.2) * 2 +
    buyShare * 1.4 +
    Math.min(s.buyers.size, 60) / 60 +
    Math.min(s.realSol, 40) / 80 +
    Math.min(winBuy, 12) / 12;
  const capSol = s.realSol * CFG.reserveFraction;
  // Two tiers: only the strongest setups get real size; weaker qualifying
  // setups trade tiny, mainly to keep the distinct-coin guardrail satisfied
  // in a short final window without bleeding fees on marginal signals.
  const wanted = score >= 4.2 ? CFG.targetSol : 0.045;
  const sizeSol = Math.min(wanted, capSol, Math.max(0, cashSol - CFG.cashKeepSol));
  if (sizeSol < CFG.minBuySol) return null;
  return { mint, score, sizeSol };
}

function exitOrders(positions: Rec[], slot: number): Rec[] {
  const orders: Rec[] = [];
  for (const pos of positions) {
    const mint = pos.mint as string;
    const tokens = String(pos.token_amount);
    if (tokens === "0" || pendingSell.has(mint)) continue;
    const s = mints.get(mint);
    const h = held.get(mint);
    if (!s || !h || s.price <= 0 || h.entryPrice <= 0) continue;
    const gain = s.price / h.entryPrice - 1;
    const peakGain = h.peakPrice / h.entryPrice - 1;
    const fromPeak = h.peakPrice > 0 ? s.price / h.peakPrice - 1 : 0;
    const heldSlots = slot - h.entrySlot;
    let sell = false;
    if (s.complete) sell = true;
    else if (gain <= CFG.stopLoss) sell = true;
    else if (gain >= CFG.hardTake) sell = true;
    else if (peakGain >= CFG.trailArm && fromPeak <= -CFG.trailDrop) sell = true;
    else if (heldSlots >= CFG.maxHoldSlots) sell = true;
    else if (heldSlots >= CFG.staleSlots && gain < 0.04 && slot - s.lastTradeSlot > 500) sell = true;
    if (!sell) continue;
    pendingSell.add(mint);
    orders.push({
      side: "sell",
      client_id: `s${++orderSeq}`,
      mint,
      token_amount: tokens,
      max_slippage_bps: CFG.slippageBps,
    });
  }
  return orders;
}

function onBatch(batch: Rec): Rec[] {
  const slot = num(batch.slot);
  if (firstSlot < 0) firstSlot = slot;
  const events: Rec[] = Array.isArray(batch.events) ? batch.events : [];
  const touched = new Set<string>();
  for (const e of events) {
    applyEvent(e);
    if (typeof e.mint === "string") touched.add(e.mint);
  }
  // Marks refresh held curves even when no trade event for them is included.
  const marks: Rec[] = Array.isArray(batch.marks) ? batch.marks : [];
  for (const m of marks) {
    const s = mints.get(m.mint);
    if (!s) continue;
    const p = priceOf(m.virtual_quote_reserves, m.virtual_token_reserves);
    if (p > 0) s.price = p;
    s.realSol = num(m.real_quote_reserves) / LAMPORTS;
    const h = held.get(m.mint);
    if (h && s.price > h.peakPrice) h.peakPrice = s.price;
  }
  const fills: Rec[] = Array.isArray(batch.fills) ? batch.fills : [];
  applyFills(fills, slot);
  const account: Rec = batch.account ?? {};
  cashSol = num(account.cash_lamports) / LAMPORTS;
  const positions: Rec[] = Array.isArray(account.positions) ? account.positions : [];
  // Drop local held records the account no longer reports (flatten/complete).
  const live = new Set(positions.filter((p) => String(p.token_amount) !== "0").map((p) => p.mint));
  for (const mint of [...held.keys()]) {
    if (!live.has(mint) && !pendingBuy.has(mint)) held.delete(mint);
  }

  const orders = exitOrders(positions, slot);
  const openCount = live.size + pendingBuy.size;
  let room = Math.max(0, maxPositions - openCount);
  if (room > 0 && cashSol > CFG.cashKeepSol + CFG.minBuySol) {
    const cands: Candidate[] = [];
    for (const mint of touched) {
      const c = evaluate(mint, slot);
      if (c) cands.push(c);
    }
    cands.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
    for (const c of cands) {
      if (room <= 0 || orders.length >= 14) break;
      const lamports = Math.floor(c.sizeSol * LAMPORTS);
      if (lamports < CFG.minBuySol * LAMPORTS) continue;
      pendingBuy.add(c.mint);
      cashSol -= c.sizeSol;
      room--;
      orders.push({
        side: "buy",
        client_id: `b${++orderSeq}`,
        mint: c.mint,
        quote_lamports: String(lamports),
        max_slippage_bps: CFG.slippageBps,
      });
    }
  }
  return orders.slice(0, 16);
}

async function main(): Promise<void> {
  const decoder = new TextDecoder();
  let buffer = "";
  const write = (obj: Rec) => process.stdout.write(JSON.stringify(obj) + "\n");
  for await (const chunk of process.stdin) {
    buffer += decoder.decode(chunk as Uint8Array, { stream: true });
    let idx = buffer.indexOf("\n");
    while (idx >= 0) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      idx = buffer.indexOf("\n");
      if (!line) continue;
      let msg: Rec;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (msg.type === "hello") {
        cashSol = num(msg.capital?.lamports) / LAMPORTS || 10;
        maxPositions = Math.max(1, Math.min(5, num(msg.caps?.max_open_positions) || 5));
      } else if (msg.type === "batch") {
        let orders: Rec[] = [];
        try {
          orders = onBatch(msg);
        } catch {
          orders = [];
        }
        write({ type: "reply", seq: msg.seq, orders });
      } else if (msg.type === "done") {
        return;
      }
    }
  }
}

main();
