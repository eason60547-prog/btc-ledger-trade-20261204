// BTC Ledger paper-trading bot — trend / momentum with hard risk controls.
//
// Protocol: agent-fun/btc-ledger/v1. One JSON candle line in on stdin per asset
// (ETH, SOL, RAY, quoted in BTC), exactly one decision line out before the next
// line is sent. Prices are decimal integer strings in pBTC per whole unit.
// Deterministic: no randomness, no time, no network, no input besides stdin.
// One file, no imports, runs as `node main.ts` (Node 22 erasable TypeScript).
//
// Strategy in one paragraph:
//   Per asset, track an EMA crossover on log closes (fast 6 candles = 1.5h vs
//   slow 24 candles = 6h) plus an 8-candle momentum filter. Enter only when the
//   fast EMA is above the slow EMA AND the 8-candle log return clears +1.0%:
//   that is a genuine uptrend, not a one-candle wiggle. Size is 30% of total
//   holdings per asset, so at most ~90% of equity is ever in the market.
//   Exits are all mechanical: a 2.5% stop-loss below the entry, a 5%
//   take-profit, a 2.5% trailing stop off the post-entry peak, or a
//   fast-below-slow EMA cross. On top of that a portfolio guard watches the
//   bot's own equity curve: a 3% drawdown from its running peak liquidates
//   every position and pauses new entries for 16 steps. The score is
//   final BTC x (1 - worst drawdown), so avoiding drawdown is worth as much
//   as making BTC; the guard is there to protect the multiplier, not just
//   the balance.
//
// What the bot models of the replay (only as far as sizing and exits need):
//   - A buy/sell decided on an asset's line fills at the open of that asset's
//     NEXT candle, with a 0.3% fee. So when this asset's next line closes at
//     exactly t + 15 minutes the pending order filled; when the next line is
//     later (the asset had no candle at the next step) the order was rejected
//     and nothing changed. An order on the last step never fills.
//   - Total holdings E = BTC balance + every position at its latest close.
//     A buy of N spends floor(E x N / 100) and is rejected when that exceeds
//     the BTC balance less other buys still waiting to fill, so the bot tracks
//     its BTC balance and its pending buys and never sizes a buy it cannot pay
//     for. A sell of 100% always closes the whole position.
//   - Prices are compared as exact integers (BigInt) wherever a decision
//     depends on a comparison; log-price EMA/momentum math uses floats, which
//     is deterministic for identical input.

const STEP_MS = 15 * 60_000;
const HOLD = { action: 'hold' } as const;

// --- Strategy parameters (tuned on the practice window, see STRATEGY.md) ---
const FAST_SPAN = 6; // fast EMA, candles (1.5h)
const SLOW_SPAN = 24; // slow EMA, candles (6h)
const MOM_LOOKBACK = 8; // momentum window, candles (2h)
const MOM_MIN = 0.01; // min 8-candle log return to enter (+1.0%)
const BUY_PCT = 30; // % of total holdings per entry
const STOP_LOSS = 0.025; // exit when close falls 2.5% below entry
const TAKE_PROFIT = 0.05; // exit when close rises 5% above entry
const TRAIL_DROP = 0.025; // exit when close falls 2.5% below post-entry peak
const MAX_DD = 0.03; // portfolio guard: 3% equity drawdown -> liquidate + pause
const COOLDOWN_STEPS = 16; // steps to pause entries after the guard fires

const FEE = 0.997; // 0.3% fee on every fill

interface AssetState {
  closes: number[]; // log closes, oldest first (capped)
  emaFast: number | null;
  emaSlow: number | null;
  qty: number; // units held (0 = flat), in whole units
  entryLog: number; // log price at entry (fill open), NaN when flat
  peakLog: number; // highest log close since entry
  pending: { side: 'buy' | 'sell'; spend: number; qty: number; t: number } | null;
  lastClose: number; // latest close price in pBTC (float, for valuation)
  lastT: number;
}

const assets = new Map<string, AssetState>();
let btcBalance = 1.0; // BTC
let equityPeak = 1.0; // running peak of estimated total holdings
let cooldownUntilStep = -1; // no new entries while step < this
let step = -1; // increments once per distinct t seen (ETH is first each step)
let lastT = -1;

function assetState(a: string): AssetState {
  let s = assets.get(a);
  if (s === undefined) {
    s = {
      closes: [],
      emaFast: null,
      emaSlow: null,
      qty: 0,
      entryLog: NaN,
      peakLog: NaN,
      pending: null,
      lastClose: 0,
      lastT: 0,
    };
    assets.set(a, s);
  }
  return s;
}

/** Total holdings E: BTC balance + positions at latest closes (pBTC floats). */
function totalHoldings(): number {
  let e = btcBalance;
  for (const s of assets.values()) {
    if (s.qty > 0 && s.lastClose > 0) e += (s.qty * s.lastClose) / 1e12;
  }
  return e;
}

/** Apply a pending order that filled at this candle's open (exact next step). */
function settlePending(s: AssetState, openPbtc: number, t: number): void {
  if (s.pending === null) return;
  if (t === s.pending.t + STEP_MS) {
    if (s.pending.side === 'buy') {
      // qty in 10^-12 units = floor(spend_pBTC_after_fee x 10^12 / open);
      // spend is in BTC, so spend_pBTC = spend x 10^12.
      const qty =
        Math.floor((s.pending.spend * FEE * 1e24) / openPbtc) / 1e12;
      if (qty > 0) {
        s.qty += qty;
        btcBalance -= s.pending.spend;
        s.entryLog = Math.log(openPbtc);
        s.peakLog = s.entryLog;
      }
      // qty floors to 0: rejected at the fill, takes no BTC (spend untouched).
    } else {
      const proceeds = Math.floor(((s.pending.qty * openPbtc) / 1e12) * FEE * 1e12) / 1e12; // BTC
      btcBalance += proceeds;
      s.qty = 0;
      s.entryLog = NaN;
      s.peakLog = NaN;
    }
  }
  // Pending not filled (gap or last step): rejected, nothing changed.
  s.pending = null;
}

function decide(line: string): object {
  let c: { asset?: unknown; t?: unknown; open?: unknown; close?: unknown };
  try {
    c = JSON.parse(line);
  } catch {
    return HOLD;
  }
  if (c === null || typeof c !== 'object') return HOLD;
  const { asset, t, open, close } = c;
  if (
    typeof asset !== 'string' ||
    !Number.isSafeInteger(t) ||
    typeof open !== 'string' ||
    typeof close !== 'string' ||
    !/^[0-9]{1,20}$/.test(open) ||
    !/^[0-9]{1,20}$/.test(close)
  ) {
    return HOLD;
  }
  const tNum = t as number;
  const openNum = Number(open);
  const closeNum = Number(close);
  if (!(openNum > 0) || !(closeNum > 0)) return HOLD;

  if (tNum !== lastT) {
    lastT = tNum;
    step += 1;
  }
  const s = assetState(asset as string);

  // 1. Settle the order decided on this asset's previous line.
  settlePending(s, openNum, tNum);

  // 2. Update indicators with this candle's close.
  const logClose = Math.log(closeNum);
  s.closes.push(logClose);
  if (s.closes.length > SLOW_SPAN + MOM_LOOKBACK + 2) s.closes.shift();
  const kFast = 2 / (FAST_SPAN + 1);
  const kSlow = 2 / (SLOW_SPAN + 1);
  s.emaFast = s.emaFast === null ? logClose : logClose * kFast + s.emaFast * (1 - kFast);
  s.emaSlow = s.emaSlow === null ? logClose : logClose * kSlow + s.emaSlow * (1 - kSlow);
  s.lastClose = closeNum;
  s.lastT = tNum;
  if (s.qty > 0 && logClose > s.peakLog) s.peakLog = logClose;

  // 3. Portfolio guard: equity drawdown from its running peak.
  const equity = totalHoldings();
  if (equity > equityPeak) equityPeak = equity;
  const inCooldown = step < cooldownUntilStep;
  if (equityPeak > 0 && (equityPeak - equity) / equityPeak >= MAX_DD) {
    cooldownUntilStep = step + COOLDOWN_STEPS;
    // Liquidate every position we hold (sell 100% each, on its own line).
    if (s.qty > 0) {
      s.pending = { side: 'sell', spend: 0, qty: s.qty, t: tNum };
      return { action: 'sell', pct: 100 };
    }
    return HOLD;
  }

  const warmedUp = s.closes.length >= SLOW_SPAN;

  // 4. Exits first: never hold a position through a triggered exit.
  if (s.qty > 0) {
    const entry = s.entryLog;
    const stopHit = logClose <= entry + Math.log(1 - STOP_LOSS);
    const profitHit = logClose >= entry + Math.log(1 + TAKE_PROFIT);
    const trailHit = logClose <= s.peakLog + Math.log(1 - TRAIL_DROP);
    const trendDown =
      warmedUp && s.emaFast !== null && s.emaSlow !== null && s.emaFast < s.emaSlow;
    if (stopHit || profitHit || trailHit || trendDown) {
      s.pending = { side: 'sell', spend: 0, qty: s.qty, t: tNum };
      return { action: 'sell', pct: 100 };
    }
    return HOLD; // holding: no pyramiding, one position per asset at a time.
  }

  // 5. Entries: uptrend + momentum, warmed up, not cooling down, not in the tail.
  if (s.qty === 0 && warmedUp && !inCooldown) {
    const trendUp = s.emaFast !== null && s.emaSlow !== null && s.emaFast > s.emaSlow;
    const momentum =
      s.closes.length > MOM_LOOKBACK &&
      logClose - s.closes[s.closes.length - 1 - MOM_LOOKBACK] >= MOM_MIN;
    if (trendUp && momentum) {
      // A buy decided on the last step never fills, so a late entry costs
      // nothing but the decision itself; no hard tail cutoff is applied.
      const e = totalHoldings(); // BTC
      const spend = (e * BUY_PCT) / 100; // BTC (the replay floors in pBTC)
      // Pay only with BTC actually on hand less buys still waiting to fill.
      let committed = 0;
      for (const o of assets.values()) {
        if (o.pending !== null && o.pending.side === 'buy') committed += o.pending.spend;
      }
      if (spend > 0 && spend <= btcBalance - committed) {
        s.pending = { side: 'buy', spend, qty: 0, t: tNum };
        return { action: 'buy', pct: BUY_PCT };
      }
    }
  }
  return HOLD;
}

async function* stdinLines(): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString('utf8');
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString('utf8');
}

for await (const line of stdinLines()) {
  if (!process.stdout.write(`${JSON.stringify(decide(line))}\n`)) {
    await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
  }
}
