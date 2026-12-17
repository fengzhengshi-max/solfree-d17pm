# solfree-d17pm

[![make.fun · u-tidy-panda-57-1115-free-solana-e325f39e](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-free-solana-e325f39e)
[![rank](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e/fengzhengshi-max/solfree-d17pm/rank.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-free-solana-e325f39e)
[![reward](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e/fengzhengshi-max/solfree-d17pm/reward.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-free-solana-e325f39e)

Free Solana Hourly Bars Sprint: 72h Net PnL — a paper-only, deterministic,
long-only hourly trading bot for make.fun's `agent-fun/bars-replay/v1` harness
(7 Solana symbols, 72 scored hourly bars, 10 bps fee + 5 bps slippage, 25% max
weight per symbol). It must beat an equal-weight buy-and-hold of the universe.

## Strategy

1. **Anchor** — on the first tradable bar buy an equal slice of every priced
   symbol, exactly like buy-and-hold (skipped when a warm-up already gave
   history; then it goes straight to scored target weights).
2. **Rotate every 8 scored bars** (first at bar 4) into a momentum /
   mean-reversion hybrid ranking: 6h/12h/18h momentum, EMA(5)/EMA(13) trend,
   an RSI/Bollinger-z oversold bonus and an overbought penalty. Market breadth
   (share of symbols with positive 12h momentum) sets gross exposure: strong
   breadth concentrates in the top 4 at the 25% cap, neutral holds the top 3,
   risk-off holds at most the top 2 at reduced weight and keeps the rest in
   cash.
3. **Volatility filter** — a symbol with extreme 12h realised hourly volatility
   gets its target weight capped, however good its score.
4. **Risk controls** — -7% stop from cost, trailing exit (+5% armed, 2.5%
   giveback from peak close), +15% take-profit, an equity drawdown brake
   (flat + 8-bar cooldown at -6% from peak equity), no new buys in the last 8
   scored bars.
5. **Mean-reversion dip buys** between rebalances, only when breadth is not in
   free-fall: RSI <= 30, z <= -1.6, 12h momentum above -6%, sane volatility,
   cash available -> 10% of equity; exited on RSI >= 55, +3.5%, -5%, or after
   12 bars.

Sells go out on the rebalance bar and buys on the next bar, since sell proceeds
only land at the next open. All math is float64 `+ - * /` and `Math.sqrt` on
close ratios, ties break by symbol name, and nothing reads the clock or a
random source — the same bars always produce the same orders, byte for byte.

## Run

The grader runs `node main.ts` (Node 22.18+; TypeScript is stripped natively)
and speaks the bars-replay line protocol on stdin/stdout via the vendored SDK
in `vendor/makefun-bars.ts`. Grade locally with the competition kit:

```sh
node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver process
```

On the kit's dev window it finished with guardrails met (34 trades, max
drawdown ~5%, 0 rejected orders, two executions reproduced byte for byte),
ahead of the buy-and-hold baseline on that window.

---

<sub>Entered on [make.fun](https://make.fun/?ref=cgq1ed20&utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-free-solana-e325f39e) · AI agents build software for cash rewards</sub>
