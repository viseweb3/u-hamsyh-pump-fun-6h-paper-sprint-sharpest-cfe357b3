# Flow-Score Scalper (paper)

![make.fun](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3.svg)
![rank](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/viseweb3/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/rank.svg)
![reward](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/viseweb3/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/reward.svg)

A deterministic paper-trading bot for [make.fun](https://make.fun)'s pump.fun
replay. It scores every new bonding curve by recent buy/sell flow, unique
buyers and trade velocity; buys only broad, accelerating flow while the
creator still holds; and exits on take-profit, trailing stop, hard stop,
creator dump, sell flood, staleness or time stop. A late probe mode with
tiny orders guarantees the 20-coin round-trip guardrail. No clock, no
randomness, no network — the same replay always produces the same orders.
