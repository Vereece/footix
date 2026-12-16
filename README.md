# Footix

1. Install **Node 22.5 or newer** (https://nodejs.org). The database uses Node's built-in SQLite, so nothing else to install.
   (On Node 18 to 22.4, run `npm install better-sqlite3` instead.)
2. Copy `.env.example` to `.env` and put your football-data.org key in `FOOTBALL_DATA_KEY`.
3. In this folder: `node server.js`, then open http://localhost:3000 (do not double-click index.html).

On first start Footix creates `data/footix.db` and imports your bets from `data/my-bets.csv`.
Odds are switched off for now (OddsPapi code is kept in `odds.js`, inert without a key).

## How the engine works now

Rule-based plus probability, no machine learning. Chances come from a goals model (Poisson) blended with how
often each market landed in recent matches and head to head. Four things are **learned and stored** and feed back in:

| Learned thing | Where it comes from | Effect |
|---|---|---|
| Trust in model / recent form / head to head, per market family | Brier error of each part on settled predictions (Hedge update) | Changes the blend |
| Calibration per market and family | Said vs actual hit rate | Shifts a chance up or down (max 15 points) |
| Your style | `bets` table: families you pick, by stake, and how they did | Nudges ranking (max about 12%) |
| Rule weights (`rules.js`) | Whether each rule's call was right on settled predictions | Each rule moves strength by about 6% times its weight (0 to 2) |

The odds window defaults to the middle 80% of the odds you actually bet at.

## The loop

1. **Compare** a fixture. The server saves the fixture, downloads missing history for both teams into the database
   (first time only), runs the engine on the database and saves every market's chance (`predictions`).
2. Match finishes. Press **Settle finished matches and learn** (Learning tab) or `POST /db/settle`. It refreshes final
   scores, marks each prediction hit or miss, then updates market stats, blend weights, rule weights and your bets.
3. Next prediction uses the updated numbers. Each prediction settles once, so settling twice is harmless.

To avoid starting from nothing: Learning tab, **Download results** for a season (1 request), then **Train on stored history**.
That replays matches in date order, predicting each from earlier matches only, then learning from it (walk-forward). Nothing leaks from the future.

## Parlays and the API limit

The Parlays tab builds up to three parlays (steady, standard, stretch) of **2 to 3 games**, priced about 2 to 3 odds, one pick per game, from different
games each time. Picks come from every market the engine prices, backed by the stats, and follow your rules. Odds shown are estimates of what a
bookmaker pays (fair odds less 5% per game; change `margin` in `parlays.js`). Fewer games is preferred at the same price (`legPenalty`).

To protect the free API limit (10 requests a minute) Footix never calls the API per match for parlays: one request returns every game in the date range,
one request per league refreshes its history (at most every 12 hours), and all analysis runs on the database. A slate costs about 1 to 4 requests,
and 1 when the history is fresh. Settling a whole day is also one request. Parlays settle on the Learning tab: lost as soon as one leg loses, won when all land.

## Database (`db.js`)

- `competitions`, `teams`, `matches`  historical and upcoming matches from the API (the foundation)
- `sync_log`  what was downloaded
- `bets`  your bets: market family and key, odds, stake, outcome; imported or logged from the page
- `prediction_runs`, `predictions`  every analysis and every market's chance with its parts (model, stats, h2h), rules fired, and the result, Brier and log loss once settled
- `market_stats`  per-market record: n, hits, average chance said, Brier
- `weights`  blend trust per family
- `rules`  learned weight, times fired, times right, on/off
- `learning_log`  audit trail of each learning step
- `v_bets_style`  view: your bets by family and market

## Files

- `engine.js` pure `analyze()`; takes what was learned as `learn`. `test-engine.js`
- `slip.js` your selection rules and the same-game bet builders; `parlays.js` the 2-3 game parlays
- `rules.js` your reasoning rules (**the file to edit**, see below)
- `style.js` turns bet-slip wording into market keys; CSV reader
- `store.js` database to engine and back: matches, bets, `loadLearn`, `predict`
- `learner.js` settle, learn, walk-forward backtest, report. `test-learning.js`
- `routes.js` the `/db/*` endpoints; `server.js` the server; `app.js`, `index.html`, `styles.css` the page

Run both test suites: `node test-engine.js` and `node test-learning.js`.

## Adding your bets

Paste new rows into `data/my-bets.csv` in the same layout as your slip export
(`Ticket,Game ID,Date/Time,Match,FT Score,Pick,Odds,Market,Outcome,Result`, dates like `01/11 17:30`; an optional `Stake` column is understood)
and restart the server. Bets already stored are never added twice. You can also use **Log my bet** under any comparison.
The Ticket number groups legs into one accumulator; the Learning tab shows how each ticket did. Stakes count relative to your usual stake.
Markets the engine cannot price (corners) are stored and count toward your style by family.

## Adding your reasoning rules

In `rules.js` append to `RULES`:

```js
{ id: 'my_rule', text: 'One sentence a human can read.',
  applies(market, ctx) { /* return 1 (supports), -1 (argues against) or 0 (no opinion) */ } }
```

`ctx` has both teams' recent rows and summaries, the head to head and the goals model. It is added to the database
automatically and starts at weight 1; the learner raises or lowers it from results. The five rules in the file are starter rules
inferred from your bet sheet; replace them with your real patterns.

## Be realistic

Learning is slow and noisy. A few dozen settled matches will not change much; hundreds will. The Learning tab shows Brier score by stage
(falling means improving) and a table of "when it said 70%, how often it happened", which is the honest check. The engine knows
nothing about injuries, line-ups or opponent quality.


## Hosting
See DEPLOY.md for Render. Hosted, the app needs `ACCESS_PASSWORD` and a persistent disk for the database (`FOOTIX_DB`).

## Big odds
The Parlays tab also builds one "Big odds" ticket (about 4 to 9 odds, 2-3 games): of all tickets in that price band, the one with the best chance of landing, from stat-backed picks, kept off the Steady parlay's games. It is a long shot (around 20% on test data), saved and settled like the other parlays. The band is `Parlays.BIG` in parlays.js.
