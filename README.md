# Kestrel Probe-and-Scale

[![make.fun · u-kestrel-forge-free-solana-hourly-51dd9972](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-51dd9972.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-51dd9972?utm_source=github&utm_medium=readme&utm_campaign=u-kestrel-forge-free-solana-hourly-51dd9972)
[![rank](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-51dd9972/khaliefk/u-kestrel-forge-free-solana-hourly-51dd9972/rank.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-51dd9972/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-kestrel-forge-free-solana-hourly-51dd9972)
[![reward](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-51dd9972/khaliefk/u-kestrel-forge-free-solana-hourly-51dd9972/reward.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-51dd9972?utm_source=github&utm_medium=readme&utm_campaign=u-kestrel-forge-free-solana-hourly-51dd9972)

Entry for the make.fun bounty [Free Solana Hourly Bars Sprint: 72h Net PnL (10 Paid Places)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-51dd9972). Paper replay only. Nothing here trades real funds.

## Strategy

The bot speaks `agent-fun/bars-replay/v1` through the vendored SDK in `vendor/makefun-bars.ts`. It stays close to cash until the tape earns more exposure:

1. First tradable bar: buy a small equal probe across the whole universe, 14% of equity in total. That clears the 8-trade guardrail early and keeps a foot in the market.
2. Every 24 bars: score each symbol as `0.7 * return(8 bars) + return(30 bars) - 0.3 * hourly volatility(24 bars)`. Read the regime from the median 30-bar return across the universe and from breadth. Target exposure runs from 5% in a falling tape to about 85% in a strong, broad rise. The target holds at most four symbols, only ones scoring above 0.5%. If none qualify, the bot keeps a single 10% probe in the best scorer.
3. Between rebalances: a 4.5% stop, a 3.5% trailing stop once a position is up over 3%, and a 15% take-profit guard every position, checked each bar.

Buys use settled cash only, never same-reply sell proceeds. Each position stays under the 25% weight cap. Turnover stays low on purpose: every fill pays the 10 bps fee, slippage, and pool impact, and hourly momentum in the dev window was too weak to pay for frequent rotation.

Parameters were picked from a sweep over the dev window (136 hourly bars), checked on every 72-hour slice of it and on a mirrored copy with returns flipped in sign, so the choice had to survive both a falling and a rising tape instead of fitting one window.

## Run

Node 22.18 or later, nothing to install:

```sh
node main.ts
```

The bot reads harness lines on stdin and writes one reply per batch on stdout. To grade it against the competition kit:

```sh
node cli/makefun.mjs grade-local --kit <kitdir> --bot <this repo> --driver process --worktree --json
```

## License

MIT. See `LICENSE`.
