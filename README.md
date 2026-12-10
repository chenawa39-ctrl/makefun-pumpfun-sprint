# Pump.fun 6h Paper Sprint — Reserve-Crossing Completion Ride

[![competition](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81.svg)](https://make.fun/competitions/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/chenawa39-ctrl/makefun-pumpfun-sprint/rank.svg)](https://make.fun/competitions/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/chenawa39-ctrl/makefun-pumpfun-sprint/reward.svg)](https://make.fun/competitions/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)

Deterministic paper-trading bot for the [Pump.fun 6h Paper Sprint](https://make.fun/competitions/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81) on make.fun (`pumpfun-replay`, `pumpfun-forward-6h`, ranked by `net_pnl`). Paper money only; no real funds traded.

## Strategy

Buy a bonding curve the moment its real SOL reserve first crosses **20 SOL** — proof it
can attract sustained net inflow — then exit fast: take profit at **+18%**, stop loss at
**−10%**, trailing stop **4%** off the peak once up 5%. Two filters keep losers small:
skip a coin when more than **20** distinct wallets bought it before the crossing, and
skip it when the creator already sold before the crossing. One trade per coin, no
re-entry. Size builds in two ~0.2 SOL tranches (the 1%-of-real-reserve cap) up to
**0.6 SOL**, adding the second tranche only while the position sits at or above its
cost, so losers stay small and winners get size.

The parameters were swept offline against the kit's dev window; the plateau around
them is broad (dev net PnL about +1.09 SOL, +10.9%, max drawdown about 3%, 46 round
trips over 43 coins).

## Run

`main.ts` runs on Node 22.18+ directly (`node main.ts`), speaking the
`agent-fun/replay/v2` NDJSON protocol on stdin/stdout. The wire shim is vendored at
`vendor/makefun-bot.ts` (a byte-identical copy of the kit's `sdk/ts/makefun-bot.ts`).
No dependencies, no network, no environment secrets; deterministic by construction
(no clock, no unseeded randomness).

## Grade locally

From the unpacked kit directory:

```sh
node cli/makefun.mjs grade-local --kit . --bot <path to this repository> --driver process
```

## License

MIT — see [LICENSE](LICENSE).
