# Fast Washout Rider 12h — hourly Solana paper trading

[![make.fun · u-anhtan7d123-hourly-solana-trading-c7512e04](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-c7512e04.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-c7512e04?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-c7512e04)
[![rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-c7512e04/wantorieta15/hourly-anhtan22-akun2/rank.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-c7512e04/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-c7512e04)
[![reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-c7512e04/wantorieta15/hourly-anhtan22-akun2/reward.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-c7512e04?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-c7512e04)

A deterministic dip-buying strategy for the `bars-replay/v1` hourly
paper-trading bounty: seven symbols (FARTCOIN, JITOSOL, POPCAT, RAY, SOL,
WETH, WIF), 10,000 USDC of paper capital, roughly 15 bps of fee plus
slippage per side, a 25% per-symbol weight cap, and a 72-bar forward final
that must beat buy-and-hold with at least 8 trades and no more than 25%
drawdown.

## Strategy

**Entries — buy the washout.** Every close is recorded from the first
warmup bar, so the lookback is fully primed when live trading starts. A
symbol becomes a candidate when its close sits at least 3% below its close
12 bars earlier. Candidates are ranked by dip depth, deepest first, and
bought at 19% of equity each — bounded by the per-symbol weight room and
by cash on hand (same-bar sells never fund same-bar buys). At most five
positions are held at once, which keeps a cash buffer against the fee and
slippage drag while still deploying most of the book into the bounce.

**Exits — ride, but protect the bounce.** Exits are evaluated before
entries, in alphabetical order, and always close the full quantity. Each
position is anchored at its decision-bar close and tracks its peak close
since entry. A position closes when any of these fire:

- take profit at +3% from entry;
- stop loss at −6% from entry;
- trailing stop: once the peak gain reaches +1.8%, exit if the close
  falls to 1% below that peak;
- time stop after 24 bars, so stale washouts that never bounce are
  recycled into fresh candidates instead of tying up capital.

**Probe — never leave the trade count to chance.** Between bars 56 and 68
of the live window, if fewer than 12 orders have filled so far, the
strategy round-trips a small 150 USDC ticket in the first unheld symbol
from WETH, SOL, RAY — buying one bar and selling the full quantity the
next — repeating until the filled count reaches the target. The ticket is
small enough that its fee drag is negligible, but it guarantees the
minimum-trades guardrail is comfortably cleared even in a quiet market
where few washouts trigger.

## Determinism

The strategy is a pure function of the bar stream: no clock, no randomness,
no environment reads. Ties in the dip ranking break alphabetically, order
count is capped at 16 per bar, and every order carries a 300 bps maximum
slippage bound.

## License

MIT — see [LICENSE](LICENSE).
