# Ignition Ladder Floor 48 Exact

[![make.fun](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899.svg)](https://make.fun/c/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)
[![rank](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/shincanx/pumpdec25-divaa-e2c-64wa23/rank.svg)](https://make.fun/c/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)
[![reward](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/shincanx/pumpdec25-divaa-e2c-64wa23/reward.svg)](https://make.fun/c/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)

Entry for the make.fun bounty: https://make.fun/c/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899 — [bounty page](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899).

A pump.fun paper-trading bot. It enters a mint only when its CreateEvent has
been seen, it trades in the current batch, and its real quote reserve is in
the [48, 80] SOL ignition band, iterating candidates in TradeEvent order.
The opening ticket is 0.10 SOL with one ladder add of up to 0.15 SOL
(truncated to a 0.20 SOL nominal total) when the curve price is at least 8%
above the last buy price and the reserve is at most 95 SOL. Exits run before
entries every batch: a one-time 70% partial take-profit at 1.70x cost, a
0.80x stop, a raw-peak trail armed at 1.10x cost selling below half the
peak, and a 3000-slot maximum hold. At most 5 positions, 6 SOL exposure, one
entry per mint ever.

Run: `node main.ts` (Node 22.18+, zero dependencies; the vendored
`vendor/makefun-bot.ts` shim speaks the replay protocol).
