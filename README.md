# BTC scalp race bot — btc-race-4h-20261201-1000

![make.fun](https://make.fun/badge/btc-race-4h-20261201-1000.svg)
![rank](https://make.fun/badge/btc-race-4h-20261201-1000/stevencau55552-svg/btc-race-4h-20261201-1000-anspeldam/rank.svg)
![reward](https://make.fun/badge/btc-race-4h-20261201-1000/stevencau55552-svg/btc-race-4h-20261201-1000-anspeldam/reward.svg)

Entry for the make.fun competition [BTC scalp race on 1-minute bars: race a trading bot live for 4 hours](https://make.fun/bounty/btc-race-4h-20261201-1000).

## Strategy

A 1-minute cbBTC bar moves about 7.5 bps (stdev) on the dev window, while a full-size round trip pays roughly 26–40 bps in fee, slippage and price impact — so signal-chasing bleeds fees. This bot holds a full long core from the first bar to capture the drift, and churns only a minimum-size $105 slice to meet the race guardrail of at least 20 trades:

- sell one slice when the trailing 3-bar return rips at least +24 bps, or forcibly after 8 bars without an order;
- buy the slice back when the trailing 3-bar return dips at most −14 bps, or after an 8-bar timeout;
- disaster stop: exit everything below 85% of cost, re-enter above the 120-bar average.

The bot is a pure function of the protocol messages (`hello`, each `batch` and its `bar`, answered with `orders`): no clock, no randomness, no network, so two executions produce identical orders.

## Run

The grader runs `node /bot/main.ts` (Node 22, erasable TypeScript). `vendor/makefun-bars.ts` is the kit's bars-replay SDK shim, vendored byte-identical.

## Local grade (dev window, 1,440 bars)

- Net PnL: +8.32 USDC (dev gate: above 0)
- Trades: 195, max drawdown: 3.6%, deterministic across both executions
