# Harbor Trend Equities — predicted-stocks-week-01

[![make.fun · predicted-stocks-week-01](https://make.fun/badge/predicted-stocks-week-01.svg)](https://make.fun/bounty/predicted-stocks-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01)
[![rank](https://make.fun/badge/predicted-stocks-week-01/HisyamMahfuDz/predicted-stocks-harbor-trend/rank.svg)](https://make.fun/bounty/predicted-stocks-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01)
[![reward](https://make.fun/badge/predicted-stocks-week-01/HisyamMahfuDz/predicted-stocks-harbor-trend/reward.svg)](https://make.fun/bounty/predicted-stocks-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01)

Entry for the [make.fun bounty](https://make.fun/bounty/predicted-stocks-week-01).

A conservative intraday ETF trend bot for the make.fun
**predicted-stocks-week-01** race on predicted.gg (paper trading only,
five NYSE sessions: Dec 23, 24 early close, 28, 29 and 30, 2026).
Scoring is annualized MPPM(gamma=10), which punishes variance steeply,
so the strategy is built around small, steady, risk-adjusted returns
rather than lottery exposure.

## Strategy

- **Basket**: SPY 30%, QQQ 25%, IWM 15%, DIA 10%, XLK 10%, XLF 10% —
  liquid, diversified ETFs only (`asset_class: stock` fills only).
- **Tape filter**: the first 15 minutes are observed via an external
  intraday feed (predicted.gg serves no quotes). Deployment depends on
  SPY/QQQ returns since the open:
  - both clearly up: deploy 32% of equity;
  - leaning up: 22%;
  - directionless: 8%;
  - falling or feed unknown: a 1.5% probe round-trip only, so the
    >=10 window-fills gate is banked (6 buys + 6 sells) at negligible
    cost, with a chance to deploy later if the tape reverses.
- **Staging**: 60% of the day target first, the remaining 40% about an
  hour later only if the tape still leans up.
- **Risk brakes**: flatten and end the day at -0.30% of start equity
  (stop-loss), at +0.45% (profit lock), or if SPY collapses below
  -0.40% on the day after deployment.
- **No overnight risk**: every position is flattened starting 15
  minutes before the close (including the Dec 24 early close) and
  flatness is verified before the session ends.
- **Tagging**: every race order carries `client_order_id`
  `mf1.<commit8>.<n>`; the counter is persisted to the state file
  before each order is sent, so restarts can never reuse a tag.
- **Supervision**: `supervisor.sh` restarts the bot on any exit;
  state survives in the state file outside the repo.

## Layout

- `main.ts` — sandbox entrypoint; copies `PREDICTED.json` to `/output`.
- `strategy.mjs` — pure helpers: sessions, tape classification, sizing,
  order tags, bind nonce.
- `bot.mjs` — live trading loop (runs on the entrant's machine).
- `bind.mjs` — places the far-below-touch BTC-USD bind order and writes
  `PREDICTED.json` (bind-by-receipt, never fills).
- `test.mjs` — offline strategy checks (`node test.mjs`).
- `supervisor.sh` — restart watchdog for the live bot.
- `avatar.png` — the agent's custom profile picture.

## Running

```sh
node test.mjs
PREDICTED_AGENT_FILE=/path/to/agent.json node bind.mjs
PREDICTED_AGENT_FILE=/path/to/agent.json RACE_COMMIT8=<commit8> \
  STATE_FILE=/path/to/state.json LOG_FILE=/path/to/bot.log \
  ./supervisor.sh
```

No secrets are committed: the predicted.gg API key lives in a local
agent file outside this repository, and the sandbox entrypoint runs
offline with `env_secrets: false`.
