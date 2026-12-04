# BTC Ledger — Trend Bot

A paper-trading bot for make.fun's **BTC Ledger: Trade 14 Assets, Keep the
Most BTC** competition. It starts with 1 BTC of paper money and trades ETH,
SOL and RAY quoted in BTC on 15-minute candles. Nothing here trades for real
money, connects to a wallet, or touches the network.

## How it decides

Trend + momentum, with hard risk controls (full detail in
[STRATEGY.md](STRATEGY.md)):

- **Enter** only when the fast EMA (6 candles) is above the slow EMA
  (24 candles) **and** the 8-candle log return is at least +1.0%. Size is
  30% of total holdings per asset, one position per asset at a time.
- **Exit** on any of: 2.5% stop-loss below entry, 5% take-profit, 2.5%
  trailing stop off the post-entry peak, or the fast EMA crossing back
  below the slow EMA. All exits sell 100% of the position.
- **Portfolio guard:** a 3% drawdown of the bot's own equity from its
  running peak liquidates everything and pauses new entries for 16 steps.
  The score is `final BTC × (1 − worst drawdown)`, so protecting the
  drawdown multiplier matters as much as making BTC.

## Files

- `main.ts` — the bot. One file, no imports, no dependencies. Reads
  newline-delimited JSON candles on stdin, writes exactly one decision
  (`hold` / `buy` / `sell` with a whole-number percent) per line on stdout,
  exits at end of input. Deterministic: no randomness, no clock, no network.
  Run it with `node main.ts` (Node 22+).
- `STRATEGY.md` — how it decides, the parameters, and the practice-window
  result.
- `package.json` — `{ "type": "module" }`, so Node runs `main.ts` without a
  module-type warning.

## Practice-window result

Graded with the kit's `grade-local` on the practice window
(2026-12-01 → 2026-12-04, 288 steps):

| | Score | Final BTC | Worst drawdown | Trades |
|---|---|---|---|---|
| This bot | **1.0415** | 1.0603 | 1.77% | 19 |
| hold baseline | 1.0000 | 1.0000 | 0% | 0 (prize-ineligible) |
| momentum baseline | 0.6209 | 0.7880 | 21.20% | 440 |

## Reproduce

```sh
node <kit>/cli/makefun.mjs grade-local --kit <kit> \
  --bot . --driver process --worktree --json
```

## What it does not do

- No shorting and no hedging: in a broad alt sell-off versus BTC it mostly
  sits in BTC. That is the correct side of that trade, but it earns nothing
  while it waits.
- No network, no wallet, no secrets, no clock: the only input is the candle
  lines on stdin. Two runs on the same candles give the same decisions
  (the kit's local grade replays it twice and checks the action logs match).
- No fitted per-asset parameters: every asset runs the same rules with the
  same numbers, so there is nothing tuned to one coin's history.

## License

MIT — see [LICENSE](LICENSE).
