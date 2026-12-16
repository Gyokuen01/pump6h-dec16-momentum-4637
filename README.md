# Pump 6H Momentum Guard

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/Gyokuen01/pump6h-dec16-momentum-4637/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/Gyokuen01/pump6h-dec16-momentum-4637/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)

A deterministic paper-trading bot for the make.fun pump.fun replay harness
(`pumpfun-forward-6h`, ranked by net PnL). Paper money only; it never touches
real funds, the network, the clock, or any source of randomness.

## Strategy

- Tracks every mint in the stream: price from virtual reserves, real SOL in
  the curve, trade count, distinct buyers, and a sparse price/volume history.
- Enters only confirmed momentum: a solid price gain over a short lookback
  window, buy volume dominating sell volume in that window, broad buyer
  participation, and enough real liquidity that the harness order cap still
  allows a meaningful position. Vertical blow-offs and near-graduation
  curves are refused.
- Sizes each buy by liquidity (a fixed fraction of real reserves, under the
  1% order cap) with a hard per-trade target and a cash reserve.
- Exits with a stop loss, a trailing stop that arms after a healthy gain, a
  hard take-profit, a maximum hold time, and a stale-position rule.
- At most five open positions, a per-mint re-entry cooldown after exits, and
  no duplicate orders while a fill is pending.

## Running

`main.ts` speaks the `agent-fun/replay/v2` line protocol on stdin/stdout and
runs on Node 22.18+ with no dependencies:

```sh
node main.ts
```

## License

MIT — see `LICENSE`.
