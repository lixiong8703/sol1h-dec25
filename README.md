# Solana 1H Breadth-Exposure Paper Bot

[![make.fun](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-e74995a9.svg)](https://make.fun/c/u-bryanphan-solana-1h-bar-paper-e74995a9)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-e74995a9/lixiong8703/sol1h-dec25/rank.svg)](https://make.fun/c/u-bryanphan-solana-1h-bar-paper-e74995a9)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-e74995a9/lixiong8703/sol1h-dec25/reward.svg)](https://make.fun/c/u-bryanphan-solana-1h-bar-paper-e74995a9)

Entry for [make.fun](https://make.fun/c/u-bryanphan-solana-1h-bar-paper-e74995a9):
Solana 1H Bar Paper Sprint (Dec 25 Wave 2), template `solana-bars-1h`,
`bars-forward-72h`, ranked by net PnL against a buy-and-hold baseline that must
be beaten for a prize. Paper money only.

## Strategy in one paragraph

Cash loses to a near-fully-invested buy-and-hold baseline in any rising 72h
window, so total exposure follows market breadth exactly: count symbols (of 7)
with a positive volatility-damped momentum score (6h/12h/24h returns) and step
exposure from a 35% floor at breadth 0 to 97% at breadth 7 (80%+ from breadth
3). Before 13 bars of history exist there is no signal, so the bot opens a 60%
core starter (SOL/WETH/JITOSOL at 20% each, retried per name until filled)
instead of sitting in cash. Selection inside the exposure budget is
rank-tilted momentum, per-name target capped at 23% (cap is 25%). Rebalancing
runs every 5 bars behind a 2.5%-of-equity deadband, the between-rebalance
idle-cash check only buys, orders are shrunk to a ~60 bps pool-impact budget,
and buys are issued best-score first. A drawdown brake (9% from a
never-resetting peak, resume at 96% of peak, absolute equity floor) plus
per-position stop/trailing exits with absolute cooldowns (never backfilled)
protect the max-drawdown guardrail; a tail-aware probe/top-up insurance that
counts confirmed fills only covers the 8-trade minimum even in a dead market
(probes only in unheld names, sell capped at the exact probe quantity and
retried if rejected, top-up retries every bar from bar 62).

## Honest limitations

The dev window is a single 136-bar regime; a good dev score there is not proof
of alpha, and this bot does not claim any. The final window is 72 future hours
of unknown regime. The design bets only on two structural facts: exposure
close to the baseline is required to beat it when the market rises, and every
trade pays fee + slippage + impact, so turnover must be rationed. In a sharp
V-shaped reversal the breadth tiers and brake will lag; in a flat, choppy
window the deadband limits bleed but momentum selection can still whipsaw.

## Layout

- `main.ts` — the bot (Node 22.18+, no dependencies, deterministic: no clock,
  no randomness, no network, no environment reads).
- `vendor/makefun-bars.ts` — the kit SDK, vendored unmodified.
