[![make.fun · u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532?utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)
[![rank](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/edanteuu/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/rank.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)
[![reward](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/edanteuu/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/reward.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532?utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)

# Steady-Hour Banker — Pump.fun Sharpe Sprint

A paper-trading bot for the [Pump.fun Sharpe Sprint — Cleanest Paper Bot Wins](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532) bounty on make.fun. One strategy program, `main.ts` on Node 22, trading paper money on a 6-hour pump.fun forward replay. Places go by **hourly Sharpe ratio**, not by wildest PnL.

## The idea

Hourly Sharpe is mean / std of the six hourly equity returns, so the bot manages each hour like a budget instead of chasing the biggest win:

1. **Enter late, not at the gun.** The bot buys only launches that are 5–60 slots old and still being bought — past the first-seconds spike, where the 2-slot fill latency buys the top. Entry needs a real SOL reserve of 1–30 SOL, a creator who has not sold, at most 4 distinct non-creator buyers, no big single sell, and non-negative recent net flow.
2. **Exit fast.** Take-profit +15% / stop-loss −12% (net of curve fees), a 30-slot max hold, and an immediate exit when the creator sells.
3. **Bank each hour.** Once the hour's mark-to-market equity change reaches the +15,000,000-lamport target, no new positions are opened for the rest of the hour. Once it falls to the −10,000,000-lamport brake, new entries stop too and the open positions are closed at once, so a bad hour cannot drift further down. Good hours bank a small, nearly identical gain; bad hours are cut short.

Everything the bot runs is in this repository. It is a pure function of the replay batches it is fed: no clock, no randomness, no I/O, no network.

## Local validation

Backtested with the kit's own research simulator (`tools/sim.ts` in the kit, extended locally to report hourly returns) on the kit's frozen 24-hour dev window (1/16 sample of pump.fun mints):

- Net PnL **−0.026 SOL** on 10 SOL capital (essentially breakeven)
- Hourly returns: mean **−1.08 bps**, std **18.29 bps**, hourly Sharpe **−0.06**
- 200 fills across 100 distinct mints (guardrail: ≥20), max drawdown **0.6%**

For comparison, the kit's pilot launch sniper scores −0.49 SOL / Sharpe −0.82 on the same window, and its momentum pilot loses −9.47 SOL. The edge here is variance control, not a big win rate: the bot is built to survive a fresh 6-hour window with small, similar hourly returns rather than to overfit the dev window's coins.

## Layout

- `main.ts` — entrypoint: runs the strategy through the replay protocol.
- `strategy.ts` — the strategy (entry filter, exits, hourly target/brake).
- `vendor/makefun-bot.ts` — the kit's replay SDK shim, byte-identical to the kit's `sdk/ts/makefun-bot.ts`.

## Run it

```sh
node cli/makefun.mjs grade-local --kit <kit dir> --bot <this repo> --driver process
```
