# Pulse Scalp — cbBTC 1-minute scalp bot

[![make.fun bounty](https://make.fun/badge/btc-race-4h-20261129-1500.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500)
[![rank](https://make.fun/badge/btc-race-4h-20261129-1500/kokorotomo51/btc-race-4h-20261129-1500/rank.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500)
[![reward](https://make.fun/badge/btc-race-4h-20261129-1500/kokorotomo51/btc-race-4h-20261129-1500/reward.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500)

A paper-money trading bot for the [BTC scalp race](https://make.fun/bounty/btc-race-4h-20261129-1500)
on make.fun: it trades Coinbase Wrapped BTC (cbBTC) against USDC on 1-minute
on-chain bars, long only, starting from 1,000 USDC of paper money. Nothing is
traded for real.

## Strategy

`main.ts` speaks `agent-fun/bars-replay/v1` through the kit's SDK shim
(`vendor/makefun-bars.ts`, a byte-identical copy of the kit shim). It is a
slow trend follower, tuned against the kit's own fill model on the
published practice window (fees, slippage and pool impact included, so
every exit is judged on true value, not on the last close). Fast, tight
variants lost money to fill costs in tuning; generous exits are what clear
the bar. On every closed 1-minute bar it updates two EMAs of the closes (6
and 30 bars) plus a 5-bar momentum read, and:

- enters long only when the fast EMA crosses above the slow EMA with the
  recent momentum push clearing a threshold;
- exits the whole position on a take-profit, a stop, a trailing stop off the
  best close since entry, a bearish EMA cross, or a maximum holding time of
  60 bars;
- sends entries and exits in 9 equal tranches of a 900 USDC trade, which
  keeps each fill's price impact small while the tranches together use most
  of the account.

Position size is fixed at 900 USDC per entry, and every order
carries a slippage cap so a fill far from the close it was decided on is
refused instead of chased. The bot is fully deterministic: same bars, same
orders, every run. It reads no clock, no environment and no file outside the
repository, and uses no network.

## Run locally

Grade it on the published dev window with the kit CLI (process driver, no
sandbox needed):

```sh
node cli/makefun.mjs grade-local --kit <kit dir> --bot <repo dir> --driver process
```

## Layout

- `main.ts` — the bot (Node 22, erasable TypeScript, standard library only)
- `vendor/makefun-bars.ts` — byte-identical copy of the kit's bars-replay SDK shim
- `.makefun/owner.json` — claim file naming the entrant wallet
