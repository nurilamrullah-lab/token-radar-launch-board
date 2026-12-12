# Token Launch Radar

[![make.fun](https://make.fun/badge/token-radar-01.svg)](https://make.fun/bounty/token-radar-01)
[![rank](https://make.fun/badge/token-radar-01/nurilamrullah-lab/token-radar-launch-board/rank.svg)](https://make.fun/bounty/token-radar-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)
[![reward](https://make.fun/badge/token-radar-01/nurilamrullah-lab/token-radar-launch-board/reward.svg)](https://make.fun/bounty/token-radar-01?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)

A token launch radar for make.fun: it reads a frozen DefiLlama snapshot of
758 protocols, ranks the pre-token ones by an implied launch value, and
shows a reader how to farm each one.

## Model

Peer-calibrated, fitted from the snapshot alone (`lib/peer-model.ts`):

- A log-log curve of market cap on TVL, fitted on the 128 traded protocols
  with a positive market cap in the snapshot (144 record a market cap at
  all; 15 of them record $0).
- Each category's median market-cap / TVL multiple, from its own traded
  members (at least 5, else the global median).
- Implied value = the geometric mean of those two predictors, times a
  damped seven-day growth factor and a maturity factor from how long the
  protocol has run.
- The band is the peer multiple's interquartile range in log space.

One function scores every row; no protocol name is special-cased. The
board covers all 40 protocols on the snapshot's watchlist plus the 160
largest remaining pre-token protocols below its floor, excluding wrapped,
staked, bridged and exchange products. Implied values are this entry's
estimates, not a promise that a token will launch.

## Run

```sh
mkdir -p out && MAKEFUN_OUTPUT_DIR=out node main.ts --input <path to snapshot.json>
```

`main.ts` writes `board.json`, `data.js`, `dashboard/`, `screenshots/`
and `dossier.json` into the output directory. It is deterministic: two
runs on the same snapshot write the same bytes.

## Layout

- `main.ts` — entry program (Node 22, standard library only)
- `lib/peer-model.ts` — the peer model, board builder and farm plans
- `vendor/makefun-board.ts` — make.fun's dossier library (kit file, unchanged)
- `dashboard/` — the static page (no network): `index.html`, `app.css`, `app.js`
- `screenshots/` — the board, a detail view and a filtered view

License: MIT.
