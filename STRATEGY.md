# STRATEGY.md — BTC Ledger trend bot

## What it trades

The bot starts with 1 BTC of paper money and trades ETH, SOL and RAY quoted
in BTC on 15-minute candles. It can only go long an asset against BTC (buy
with BTC, sell back to BTC); there is no shorting. Every trade pays a 0.3%
fee and must be 20–100% of total holdings. The score is
`final BTC × (1 − worst drawdown)`, so a strategy that makes BTC but gives a
lot back in drawdowns scores badly. This bot is built around that: it trades
rarely, only into confirmed uptrends, and it exits mechanically.

## Entry (all conditions must hold, per asset)

- **Trend:** fast EMA (6 candles = 1.5 h) above slow EMA (24 candles = 6 h)
  of log closes. The slow EMA is the trend; the fast EMA is the trigger.
- **Momentum:** the 8-candle (2 h) log return is at least **+1.0%**. A
  one-candle pop is not enough — the move must have lasted two hours.
- **Warm-up:** at least 24 closes seen for the asset (the slow EMA needs
  history before it means anything).
- **No cooldown:** entries pause for 16 steps after the portfolio guard fires.
- **Affordability:** the bot tracks its own BTC balance and its buys still
  waiting to fill, and never sizes a buy it cannot pay for (a buy the replay
  rejects for insufficient BTC wastes the signal and the fill).

Size is **30% of total holdings** per entry. With three assets the maximum
invested is ~90%, but in practice at most one or two trends line up at once.
One position per asset at a time — no pyramiding.

## Exits (checked on every candle while holding; any one fires)

- **Stop-loss:** close 2.5% below the entry (fill) price.
- **Take-profit:** close 5% above the entry price.
- **Trailing stop:** close 2.5% below the highest close since entry.
- **Trend break:** fast EMA crosses back below slow EMA.
- **Portfolio guard:** if the bot's own estimated equity falls 3% from its
  running peak, every position is sold (100% each) and new entries pause for
  16 steps (4 h). This directly protects the `(1 − drawdown)` multiplier in
  the score.

All exits sell 100% of the position, which always closes it (a sell asking
for more than the position holds sells the whole position).

## What it models of the replay

- Orders fill at the **open of the asset's next candle**, with the 0.3% fee.
  The bot tracks pending orders: when the asset's next line closes exactly
  15 minutes after the order's line, the order filled; when the next line is
  later (the asset had no candle at the next step) the order was rejected
  and nothing changed. An order on the last step never fills.
- Total holdings = BTC balance + positions at latest closes. The bot
  replays its own fills approximately (float math) to size buys and to run
  the drawdown guard; the replay itself keeps the exact integers.
- Prices are compared as exact integers (BigInt) where a decision depends
  on a comparison; EMA/momentum math uses floats on log prices, which is
  deterministic for identical input. No randomness, no clock, no network,
  no input besides stdin. Two runs on the same candles give the same
  decisions.

## Parameters (tuned on the practice window only)

| Parameter | Value |
|---|---|
| Fast EMA / Slow EMA | 6 / 24 candles |
| Momentum window / minimum | 8 candles / +1.0% log return |
| Buy size | 30% of total holdings |
| Stop-loss / Take-profit / Trailing | 2.5% / 5% / 2.5% |
| Portfolio guard / cooldown | 3% drawdown / 16 steps |

Tuning was a coarse grid over these parameters on the practice window
(2026-12-01 → 2026-12-04), not a fine fit: neighbouring parameter sets
score 1.03–1.04 as well, so the result is a plateau, not a sharp peak.
The final window (2026-12-11 → 2026-12-14) is different data; the
parameters were chosen for robustness across that neighbourhood, not for
the single best practice-window number.

## Practice-window result (kit `grade-local`, process driver)

- Score **1.0415 BTC** (final 1.0603 BTC, worst drawdown 1.77%)
- 19 trades (11 buys, 8 sells; 3 positions still open at the end, closed by the final auto-sale), 0 rejected, 0.0202 BTC fees
- Reference: hold baseline 1.0000 BTC (0 trades, ineligible for prizes),
  momentum baseline 0.6209 BTC (440 trades, 21.20% drawdown)

## Risks / known limits

- A 3-day practice window is a small sample; a trend strategy can whipsaw
  in a ranging final window, and the 0.6% round-trip fee punishes churn.
  The momentum filter (+1.0% over 2 h) and the 24-candle slow EMA are the
  main defences, and the trailing stop caps how much any single trade can
  give back.
- The bot never shorts and never hedges: in a broad alt sell-off versus
  BTC it mostly sits in BTC, which is the correct side of that trade but
  earns nothing.
- The portfolio guard keys off the bot's own float estimate of equity, not
  the replay's exact integers; the estimate is close (fills at observed
  opens) but a borderline 3% call could differ by a hair.
