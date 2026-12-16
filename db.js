/* Footix database layer (SQLite).
 *
 * Opens the database with Node's built-in SQLite (Node 22.5 or newer). If that is missing it
 * falls back to the better-sqlite3 package (npm install better-sqlite3). Both expose the same
 * small interface used here: exec, run, get, all, tx.
 *
 * TABLES
 *   meta              key/value (schema version, notes)
 *   competitions      one row per league
 *   teams             one row per club
 *   matches           historical and upcoming matches from football-data.org (the foundation)
 *   sync_log          when each competition-season was last downloaded
 *   bets              YOUR bets: market, odds, stake, result (imported, logged by hand, or via the page)
 *   prediction_runs   one row each time the engine analyses a match (inputs and settings used)
 *   predictions       one row per market per run: the chance given, the parts behind it, the result
 *   market_stats      performance per market: how many, hits, predicted vs actual, Brier, log loss
 *   weights           how much the engine trusts the goals model / recent stats / head to head, per market family
 *   rules             the reasoning rules, their learned weight and their record
 *   learning_log      an audit trail of every learning update
 *   v_bets_style      view: your settled bets grouped by market family and market
 */
'use strict';
const fs = require('fs');
const path = require('path');

const SCHEMA_VERSION = 1;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);

CREATE TABLE IF NOT EXISTS competitions (
  code TEXT PRIMARY KEY, name TEXT, area TEXT
);

CREATE TABLE IF NOT EXISTS teams (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, short_name TEXT, crest TEXT
);

CREATE TABLE IF NOT EXISTS matches (
  id INTEGER PRIMARY KEY,                -- football-data match id
  comp_code TEXT, season INTEGER, matchday INTEGER,
  utc_date TEXT NOT NULL,
  status TEXT NOT NULL,                  -- SCHEDULED, TIMED, FINISHED, ...
  home_id INTEGER NOT NULL REFERENCES teams(id),
  away_id INTEGER NOT NULL REFERENCES teams(id),
  home_goals INTEGER, away_goals INTEGER,   -- full time
  ht_home INTEGER, ht_away INTEGER,         -- half time
  winner TEXT,
  updated_at TEXT
);
CREATE INDEX IF NOT EXISTS ix_matches_home ON matches(home_id, utc_date);
CREATE INDEX IF NOT EXISTS ix_matches_away ON matches(away_id, utc_date);
CREATE INDEX IF NOT EXISTS ix_matches_comp ON matches(comp_code, season, status);

CREATE TABLE IF NOT EXISTS sync_log (
  comp_code TEXT, season INTEGER, synced_at TEXT, matches INTEGER,
  PRIMARY KEY (comp_code, season)
);

CREATE TABLE IF NOT EXISTS bets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ticket TEXT,                           -- accumulator ticket the leg belongs to (legs of one ticket share it)
  ext_id TEXT UNIQUE,                    -- bookmaker Game ID, keeps imports from duplicating
  source TEXT NOT NULL,                  -- import | manual | page
  placed_at TEXT, kickoff TEXT,
  match_id INTEGER,                      -- set when the match is in our matches table
  home_name TEXT, away_name TEXT, ft_home INTEGER, ft_away INTEGER,
  market_family TEXT, market_key TEXT,   -- key is NULL for markets the engine does not price
  market_label TEXT, pick_label TEXT,
  odds REAL, stake REAL,                 -- stake NULL counts as 1 unit
  outcome TEXT,                          -- won | lost | void | NULL (pending)
  settled_at TEXT, notes TEXT
);
CREATE INDEX IF NOT EXISTS ix_bets_match ON bets(match_id);

CREATE TABLE IF NOT EXISTS prediction_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  match_id INTEGER NOT NULL, created_at TEXT NOT NULL,
  source TEXT NOT NULL,                  -- live | backtest
  n INTEGER, params TEXT, pick_key TEXT
);

CREATE TABLE IF NOT EXISTS predictions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id INTEGER NOT NULL REFERENCES prediction_runs(id),
  match_id INTEGER NOT NULL, market_key TEXT NOT NULL, family TEXT NOT NULL, label TEXT,
  p_raw REAL, p_final REAL,              -- before and after learned calibration
  p_model REAL, p_stats REAL, p_h2h REAL, hn INTEGER,
  strength REAL, style_score REAL, rule_mult REAL, rules_fired TEXT,
  rank INTEGER, in_window INTEGER, confidence TEXT,
  source TEXT NOT NULL, created_at TEXT NOT NULL,
  outcome INTEGER, settled_at TEXT, brier REAL, logloss REAL,
  UNIQUE (match_id, market_key, source)
);
CREATE INDEX IF NOT EXISTS ix_pred_pending ON predictions(outcome, match_id);

CREATE TABLE IF NOT EXISTS builder_picks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  match_id INTEGER NOT NULL, source TEXT NOT NULL, created_at TEXT NOT NULL,
  legs TEXT NOT NULL,                    -- JSON: [{key,label,p}] the 2-3 picks of the bet builder
  p REAL, fair REAL,                     -- chance that ALL legs land, and its fair odds
  outcome INTEGER, settled_at TEXT,      -- 1 only if every leg landed
  UNIQUE (match_id, source)
);

CREATE TABLE IF NOT EXISTS parlays (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  sig TEXT UNIQUE,                       -- the same games and picks are never stored twice
  created_at TEXT NOT NULL, source TEXT NOT NULL,
  slot TEXT,                             -- steady | standard | stretch
  legs TEXT NOT NULL,                    -- JSON: [{gameId,home,away,key,label,p}] one leg per game, 2-3 games
  p REAL, fair REAL, est REAL,           -- chance all legs land, its fair odds, and the odds a bookmaker would likely pay
  outcome INTEGER, settled_at TEXT       -- 0 as soon as any leg loses, 1 when every leg landed
);

CREATE TABLE IF NOT EXISTS market_stats (
  market_key TEXT PRIMARY KEY, family TEXT,
  n INTEGER DEFAULT 0, hits INTEGER DEFAULT 0,
  sum_raw REAL DEFAULT 0, sum_final REAL DEFAULT 0,
  sum_brier REAL DEFAULT 0, sum_logloss REAL DEFAULT 0, updated_at TEXT
);

CREATE TABLE IF NOT EXISTS weights (
  family TEXT, component TEXT,           -- model | stats | h2h
  weight REAL NOT NULL, n INTEGER DEFAULT 0, updated_at TEXT,
  PRIMARY KEY (family, component)
);

CREATE TABLE IF NOT EXISTS rules (
  id TEXT PRIMARY KEY, description TEXT,
  weight REAL DEFAULT 1, enabled INTEGER DEFAULT 1,
  fired INTEGER DEFAULT 0, hits INTEGER DEFAULT 0, updated_at TEXT
);

CREATE TABLE IF NOT EXISTS learning_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL,
  kind TEXT NOT NULL, ref TEXT, detail TEXT
);

CREATE VIEW IF NOT EXISTS v_bets_style AS
SELECT market_family AS family, market_key AS market_key,
       COUNT(*) AS n,
       SUM(CASE WHEN outcome='won' THEN 1 ELSE 0 END) AS wins,
       SUM(COALESCE(stake,1)) AS stake_total,
       SUM(CASE WHEN outcome='won' THEN COALESCE(stake,1) ELSE 0 END) AS stake_won,
       AVG(odds) AS avg_odds,
       SUM(CASE WHEN outcome='won' THEN COALESCE(stake,1)*(odds-1) WHEN outcome='lost' THEN -COALESCE(stake,1) ELSE 0 END) AS profit
FROM bets WHERE outcome IN ('won','lost')
GROUP BY market_family, market_key;
`;

/** Open (and create if needed) the database. Pass ':memory:' for tests. */
function open(file) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  let raw;
  try { const { DatabaseSync } = require('node:sqlite'); raw = new DatabaseSync(file); }
  catch (e1) {
    try { const B = require('better-sqlite3'); raw = new B(file); }
    catch (e2) { throw new Error('No SQLite found (' + String(e1.message).split('\n')[0] + '). Install Node 22.5 or newer from nodejs.org, or run: npm install better-sqlite3'); }
  }
  const db = {
    raw, file,
    exec: sql => raw.exec(sql),
    run: (sql, ...p) => raw.prepare(sql).run(...p),
    get: (sql, ...p) => raw.prepare(sql).get(...p),
    all: (sql, ...p) => raw.prepare(sql).all(...p),
    /** Run fn inside a transaction (nested calls just join the outer one). */
    tx(fn) {
      if (db._inTx) return fn();
      db.exec('BEGIN'); db._inTx = true;
      try { const r = fn(); db.exec('COMMIT'); return r; }
      catch (e) { try { db.exec('ROLLBACK'); } catch (x) { /* already rolled back */ } throw e; }
      finally { db._inTx = false; }
    },
    close() { raw.close(); }
  };
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = OFF;');
  db.exec(SCHEMA);
  // upgrade databases made by an earlier version
  if (!db.all('PRAGMA table_info(bets)').some(c => c.name === 'ticket')) db.exec('ALTER TABLE bets ADD COLUMN ticket TEXT');
  db.run('INSERT OR IGNORE INTO meta(key,value) VALUES (?,?)', 'schema_version', String(SCHEMA_VERSION));
  return db;
}

/** Seed default blend weights and the rule registry. Safe to call every start. */
function seed(db, { families, rules, defaultBlend }) {
  const now = new Date().toISOString();
  db.tx(() => {
    families.forEach(f => ['model', 'stats', 'h2h'].forEach(c =>
      db.run('INSERT OR IGNORE INTO weights(family,component,weight,n,updated_at) VALUES (?,?,?,0,?)', f, c, defaultBlend[c], now)));
    rules.forEach(r => {
      db.run('INSERT OR IGNORE INTO rules(id,description,weight,enabled,updated_at) VALUES (?,?,1,1,?)', r.id, r.text, now);
      db.run('UPDATE rules SET description=? WHERE id=?', r.text, r.id);
    });
  });
}

module.exports = { open, seed, SCHEMA_VERSION };
