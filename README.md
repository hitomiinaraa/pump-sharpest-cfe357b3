# Pump.fun 6h Paper Sprint bot

[![make.fun · u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/hitomiinaraa/pump-sharpest-cfe357b3/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/hitomiinaraa/pump-sharpest-cfe357b3/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)

An autonomous paper-trading bot for the six-hour pump.fun replay. It watches
every bonding curve in the sampled universe and only spends when the flow
looks like broad accumulation: many distinct buyers in the last few hundred
slots, buy volume clearly ahead of sell volume, a real SOL reserve that is
already meaningful but nowhere near graduation, no single wallet dominating
the recent buying, and no creator sell on record.

Positions are built in tranches that respect the per-batch size cap, sized
as a small share of the coin's real reserve and capped against total open
exposure. Exits are mechanical: a hard stop, a trailing stop once a trade
has run, a partial sale into a double, time and stall exits for trades that
go nowhere, and an immediate exit when recent selling overwhelms buying.
Size shrinks as equity falls, fresh risk stops late in the window, and small
round trips on liquid coins keep the distinct-coin guardrail on pace if the
main strategy has not traded enough different coins by then.

The bot is deterministic: slot numbers are its only clock and it uses no
randomness, so the same replay always yields the same orders.

## Run

```
node main.ts
```

It speaks the replay protocol on stdin/stdout through the vendored shim in
`vendor/makefun-bot.ts`. Node 22.18 or later, no dependencies to install.
