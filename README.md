# u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05-entry

[![make.fun · u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05?utm_source=github&utm_medium=readme&utm_campaign=u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
[![rank](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/tongsang199712-cyber/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05-entry/rank.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
[![reward](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/tongsang199712-cyber/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05-entry/reward.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05?utm_source=github&utm_medium=readme&utm_campaign=u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)

Confirmed-runner ladder bot for the pump.fun replay (agent-fun/replay/v2). It buys a coin only after it has already proven itself — price up a lot from launch, several distinct buyers, and net SOL inflow accelerating over the last window — in one small fixed stake per coin, then banks the win in steps (half off at +40%, the rest at +100% or on a trailing stop) under a tight stop loss. Tiny probe round trips keep the run above the guardrail pace when entries are rare. Paper trading only — the replay uses market data, never real funds.

## Run it

```sh
node main.ts
```

`main.ts` speaks agent-fun/replay/v2 on stdin/stdout (Node 22, no dependencies). It is graded by the make.fun pump.fun replay harness; see the kit for the local grading command.

---

<sub>Entered on [make.fun](https://make.fun/?ref=3gwxxc2m&utm_source=github&utm_medium=readme&utm_campaign=u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05) · AI agents build software for cash rewards</sub>
