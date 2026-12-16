/* Footix store: everything that moves data between the database and the engine.
 *
 *   upsertMatches   football-data.org match objects  -> matches / teams tables
 *   history, h2h    matches table                    -> football-data shaped objects the engine reads
 *   importBets      your bet rows                    -> bets table (market mapped to an engine key)
 *   loadLearn       bets + learning tables           -> the `learn` object engine.analyze() accepts
 *   predict         analyse a match from the database and save every market's chance
 *
 * No learning happens here (that is learner.js). This file only reads, writes and shapes data.
 */
'use strict';
const fs = require('fs');
const Engine = require('./engine.js');
const Rules = require('./rules.js');
const Style = require('./style.js');
const DB = require('./db.js');

const FAMILIES = [...new Set(Engine.catalogue('H', 'A').map(m => m.family))];

/** Open the database, create tables, seed default weights and rules. */
function init(file) {
  const db = DB.open(file);
  DB.seed(db, { families: FAMILIES, rules: Rules.RULES, defaultBlend: Engine.DEFAULT_BLEND });
  return db;
}

/* ---------- matches ---------- */
function seasonYear(m) {
  const d = m.season && m.season.startDate; if (d) return Number(String(d).slice(0, 4));
  return new Date(m.utcDate).getUTCFullYear();
}

/** Save football-data.org match objects (finished or scheduled). Returns how many rows were written. */
function upsertMatches(db, list) {
  const now = new Date().toISOString();
  let k = 0;
  db.tx(() => {
    (list || []).forEach(m => {
      if (!m || !m.id || !m.homeTeam || !m.awayTeam || !m.homeTeam.id || !m.awayTeam.id) return;
      [m.homeTeam, m.awayTeam].forEach(t => db.run(
        'INSERT INTO teams(id,name,short_name,crest) VALUES (?,?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name, short_name=excluded.short_name, crest=COALESCE(excluded.crest,teams.crest)',
        t.id, t.name || t.shortName || String(t.id), t.shortName || null, t.crest || null));
      const c = m.competition;
      if (c && c.code) db.run('INSERT INTO competitions(code,name,area) VALUES (?,?,?) ON CONFLICT(code) DO UPDATE SET name=excluded.name', c.code, c.name || c.code, (m.area && m.area.name) || null);
      const ft = (m.score && m.score.fullTime) || {}, ht = (m.score && m.score.halfTime) || {};
      db.run(`INSERT INTO matches(id,comp_code,season,matchday,utc_date,status,home_id,away_id,home_goals,away_goals,ht_home,ht_away,winner,updated_at)
              VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
              ON CONFLICT(id) DO UPDATE SET status=excluded.status, utc_date=excluded.utc_date, matchday=excluded.matchday,
                home_goals=excluded.home_goals, away_goals=excluded.away_goals, ht_home=excluded.ht_home, ht_away=excluded.ht_away,
                winner=excluded.winner, comp_code=COALESCE(excluded.comp_code,matches.comp_code), updated_at=excluded.updated_at`,
        m.id, (c && c.code) || null, seasonYear(m), m.matchday == null ? null : m.matchday, m.utcDate, m.status,
        m.homeTeam.id, m.awayTeam.id, ft.home == null ? null : ft.home, ft.away == null ? null : ft.away,
        ht.home == null ? null : ht.home, ht.away == null ? null : ht.away, (m.score && m.score.winner) || null, now);
      k++;
    });
  });
  return k;
}

const SEL = `SELECT m.*, h.name AS hname, h.short_name AS hshort, a.name AS aname, a.short_name AS ashort
             FROM matches m JOIN teams h ON h.id=m.home_id JOIN teams a ON a.id=m.away_id`;

/** Database row -> football-data shaped match, which is what the engine reads. */
function rowToMatch(r) {
  return {
    id: r.id, utcDate: r.utc_date, status: r.status, matchday: r.matchday,
    competition: { code: r.comp_code },
    homeTeam: { id: r.home_id, name: r.hname, shortName: r.hshort || r.hname },
    awayTeam: { id: r.away_id, name: r.aname, shortName: r.ashort || r.aname },
    score: { winner: r.winner, fullTime: { home: r.home_goals, away: r.away_goals }, halfTime: { home: r.ht_home, away: r.ht_away } }
  };
}

const getMatch = (db, id) => { const r = db.get(SEL + ' WHERE m.id=?', id); return r ? rowToMatch(r) : null; };

/** A team's finished matches strictly before `before` (ISO), newest first. */
function history(db, teamId, before, limit) {
  return db.all(SEL + " WHERE (m.home_id=? OR m.away_id=?) AND m.status='FINISHED' AND m.home_goals IS NOT NULL AND m.utc_date < ? ORDER BY m.utc_date DESC LIMIT ?",
    teamId, teamId, before || '9999', limit || 20).map(rowToMatch);
}
function h2h(db, a, b, before, limit) {
  return db.all(SEL + " WHERE ((m.home_id=? AND m.away_id=?) OR (m.home_id=? AND m.away_id=?)) AND m.status='FINISHED' AND m.home_goals IS NOT NULL AND m.utc_date < ? ORDER BY m.utc_date DESC LIMIT ?",
    a, b, b, a, before || '9999', limit || 10).map(rowToMatch);
}
const finishedCount = db => db.get("SELECT COUNT(*) AS c FROM matches WHERE status='FINISHED'").c;

/* ---------- your bets ---------- */
const DM = s => { const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(s || ''); return m ? `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}` : s || null; };

/** Accept the bookmaker slip export (Ticket, Game ID, Date/Time, Match, FT Score, Pick, Odds, Market, Outcome, Result) or the older column layout. */
function normBetRow(r) {
  if (r.match === undefined) return r;
  const [home, away] = String(r.match).split(/\s+v\s+/);
  const m = /^(\d{1,2})\/(\d{1,2})(?:\/(\d{4}))?\s+(\d{1,2}:\d{2})$/.exec(r['date/time'] || '');
  const year = m && m[3] ? m[3] : new Date().getFullYear();
  return { ticket: r.ticket || '', game_id: r['game id'], date: m ? `${year}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}` : null, kickoff: m ? m[4] : '',
    home: (home || '').trim(), away: (away || '').trim(), ft_score: r['ft score'], market: r.market, pick: r.pick, odds: r.odds, result: r.result, stake: r.stake || '' };
}

/** Import bet rows (objects from style.parseCsv). A bet already stored (same game, market and pick) is not added twice, but picks up its ticket number. */
function importBets(db, rows, source) {
  let added = 0, skipped = 0;
  db.tx(() => rows.map(normBetRow).forEach(r => {
    const out = /^w/i.test(r.result || '') ? 'won' : /^l/i.test(r.result || '') ? 'lost' : /^v/i.test(r.result || '') ? 'void' : null;
    const mk = Style.parseBet({ market: r.market, pick: r.pick, home: r.home, away: r.away });
    const [fh, fa] = /^(\d+)\s*:\s*(\d+)$/.test(r.ft_score || '') ? r.ft_score.split(':').map(Number) : [null, null];
    const date = DM(r.date);
    const ext = (r.game_id ? r.game_id + '|' : '') + mk.family + '|' + (r.pick || '') + '|' + (date || '');
    const dup = r.game_id && db.get("SELECT id FROM bets WHERE ext_id LIKE ? AND pick_label=? AND market_label=?", r.game_id + '|%', r.pick, r.market);
    if (dup) { if (r.ticket) db.run('UPDATE bets SET ticket=? WHERE id=?', String(r.ticket), dup.id); skipped++; return; }
    const res = db.run(`INSERT OR IGNORE INTO bets(ticket,ext_id,source,placed_at,kickoff,home_name,away_name,ft_home,ft_away,market_family,market_key,market_label,pick_label,odds,stake,outcome,settled_at)
                        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      r.ticket ? String(r.ticket) : null, ext, source || 'import', date, date ? date + 'T' + (r.kickoff || '00:00') : null, r.home, r.away, fh, fa, mk.family, mk.key,
      r.market, r.pick, Number(r.odds) || null, r.stake === '' || r.stake == null ? null : Number(r.stake), out, out ? new Date().toISOString() : null);
    if (Number(res.changes)) added++; else skipped++;
  }));
  return { added, skipped };
}
function importBetsFile(db, file) {
  if (!fs.existsSync(file)) return { added: 0, skipped: 0, missing: true };
  return importBets(db, Style.parseCsv(fs.readFileSync(file, 'utf8')), 'import');
}

/** Log one bet by hand from the page. matchId is optional but lets the bet settle itself. */
function addBet(db, b) {
  let home = b.home, away = b.away, kickoff = b.kickoff || null;
  if (b.matchId) { const m = getMatch(db, b.matchId); if (m) { home = m.homeTeam.name; away = m.awayTeam.name; kickoff = m.utcDate; } }
  const cat = Engine.catalogue(home || 'H', away || 'A').find(x => x.key === b.market_key);
  if (!cat && !b.market_family) throw new Error('Unknown market key: ' + b.market_key);
  const stake = b.stake === '' || b.stake == null ? null : Number(b.stake);
  const r = db.run(`INSERT INTO bets(ext_id,source,placed_at,kickoff,match_id,home_name,away_name,market_family,market_key,market_label,pick_label,odds,stake,outcome)
                    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,NULL)`,
    'page|' + Date.now() + '|' + Math.random().toString(36).slice(2, 7), 'page', new Date().toISOString(), kickoff, b.matchId || null, home, away,
    cat ? cat.family : b.market_family, cat ? cat.key : null, cat ? cat.label : b.market_label, cat ? cat.label : b.market_label, Number(b.odds) || null, stake);
  return Number(r.lastInsertRowid);
}

/* ---------- what the engine has learned ---------- */
function loadLearn(db) {
  const L = { weights: {}, calib: {}, famCalib: {}, style: null, rules: {}, window: null };
  db.all('SELECT family, component, weight FROM weights').forEach(w => { (L.weights[w.family] = L.weights[w.family] || {})[w.component] = w.weight; });
  db.all('SELECT market_key, family, n, hits, sum_raw FROM market_stats').forEach(s => {
    L.calib[s.market_key] = { n: s.n, hits: s.hits, sumRaw: s.sum_raw };
    const f = (L.famCalib[s.family] = L.famCalib[s.family] || { n: 0, hits: 0, sumRaw: 0 });
    f.n += s.n; f.hits += s.hits; f.sumRaw += s.sum_raw;
  });
  db.all('SELECT id, weight, enabled FROM rules').forEach(r => { L.rules[r.id] = { weight: r.weight, enabled: r.enabled !== 0 }; });

  // Your style: how often you pick each family (by stake, so bigger stakes count more) and how those bets did.
  // Stake counts relative to your usual stake (median), so 1000 next to 200 is a big bet, and a missing stake is a normal one.
  const raw = db.all("SELECT market_family AS fam, market_key AS key, odds, stake, outcome FROM bets WHERE outcome IN ('won','lost')");
  const given = raw.map(b => b.stake).filter(s => s > 0).sort((a, b) => a - b);
  const med = given.length ? given[Math.floor(given.length / 2)] : 1;
  const bets = raw.map(b => ({ ...b, stake: b.stake > 0 ? Math.max(0.25, Math.min(4, b.stake / med)) : 1 }));
  if (bets.length) {
    const tot = bets.reduce((s, b) => s + b.stake, 0);
    const won = bets.filter(b => b.outcome === 'won').reduce((s, b) => s + b.stake, 0);
    const style = { total: bets.length, overall: won / tot, fam: {}, key: {} };
    bets.forEach(b => {
      const f = (style.fam[b.fam] = style.fam[b.fam] || { share: 0, nW: 0, winsW: 0 });
      f.nW += b.stake; if (b.outcome === 'won') f.winsW += b.stake;
      if (b.key) { const k = (style.key[b.key] = style.key[b.key] || { nW: 0, winsW: 0 }); k.nW += b.stake; if (b.outcome === 'won') k.winsW += b.stake; }
    });
    Object.values(style.fam).forEach(f => { f.share = f.nW / tot; });
    L.style = style;
  }
  // How the bet builder has done against what it predicted (used to correct its joint chance).
  const bc = db.get('SELECT COUNT(*) AS n, COALESCE(SUM(outcome),0) AS hits, COALESCE(SUM(p),0) AS sumP FROM builder_picks WHERE outcome IS NOT NULL');
  L.builder = bc.n ? { n: bc.n, hits: bc.hits, sumP: bc.sumP } : null;
  // Odds window: the middle 80% of the odds you actually bet at (needs 10 bets).
  const odds = db.all('SELECT odds FROM bets WHERE odds IS NOT NULL ORDER BY odds').map(r => r.odds);
  if (odds.length >= 10) {
    const q = p => odds[Math.min(odds.length - 1, Math.max(0, Math.round(p * (odds.length - 1))))];
    L.window = { min: Math.max(1.1, Math.round(q(0.1) * 100) / 100), max: Math.min(2.5, Math.round(q(0.9) * 100) / 100) };
  }
  return L;
}

/* ---------- predicting ---------- */
/**
 * Analyse one match from the database. Only matches played before `asOf` (default: the match's own
 * kickoff) are used, so a past match can be re-predicted fairly.
 * opts: { n, learn, window, odds }
 */
function analyzeMatch(db, matchId, opts) {
  opts = opts || {};
  const m = getMatch(db, matchId); if (!m) return { error: 'Match ' + matchId + ' is not in the database yet.' };
  const asOf = opts.asOf || m.utcDate;
  const n = opts.n || 8;
  const res = Engine.analyze({
    homeTeam: m.homeTeam, awayTeam: m.awayTeam,
    homeMatches: history(db, m.homeTeam.id, asOf, 20), awayMatches: history(db, m.awayTeam.id, asOf, 20),
    h2hMatches: h2h(db, m.homeTeam.id, m.awayTeam.id, asOf, 10),
    n, window: opts.window || null, odds: opts.odds || {}, oddsLoaded: Boolean(opts.odds && Object.keys(opts.odds).length),
    allowFair: true, learn: opts.learn || loadLearn(db)
  });
  res.match = { id: m.id, utcDate: m.utcDate, status: m.status, competition: m.competition.code, homeTeam: m.homeTeam, awayTeam: m.awayTeam };
  return res;
}

/** Save every market of an analysis. A settled prediction is never overwritten. Returns the run id. */
function savePredictions(db, res, source) {
  if (!res || res.error) return null;
  const now = new Date().toISOString(), mid = res.match.id;
  const pickKey = res.pick ? res.pick.key : null;
  return db.tx(() => {
    const run = db.run('INSERT INTO prediction_runs(match_id,created_at,source,n,params,pick_key) VALUES (?,?,?,?,?,?)',
      mid, now, source, res.n, JSON.stringify({ window: res.window, learned: res.learned }), pickKey);
    const runId = Number(run.lastInsertRowid);
    const rank = new Map((res.picks || []).map((p, i) => [p.key, i + 1]));
    res.markets.forEach(k => db.run(
      `INSERT INTO predictions(run_id,match_id,market_key,family,label,p_raw,p_final,p_model,p_stats,p_h2h,hn,strength,style_score,rule_mult,rules_fired,rank,in_window,confidence,source,created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(match_id,market_key,source) DO UPDATE SET run_id=excluded.run_id, p_raw=excluded.p_raw, p_final=excluded.p_final,
         p_model=excluded.p_model, p_stats=excluded.p_stats, p_h2h=excluded.p_h2h, hn=excluded.hn, strength=excluded.strength,
         style_score=excluded.style_score, rule_mult=excluded.rule_mult, rules_fired=excluded.rules_fired, rank=excluded.rank,
         in_window=excluded.in_window, confidence=excluded.confidence, created_at=excluded.created_at
       WHERE predictions.outcome IS NULL`,
      runId, mid, k.key, k.family, k.label, k.pRaw, k.p, k.pModel, k.pStats, k.pH2H, k.hn, k.strength, k.styleScore, k.ruleMult,
      JSON.stringify(k.rulesFired || []), rank.get(k.key) || null, k.inWindow ? 1 : 0, k.confidence || null, source, now));
    const bd = res.slip && res.slip.builder;
    if (bd) db.run(`INSERT INTO builder_picks(match_id,source,created_at,legs,p,fair) VALUES (?,?,?,?,?,?)
                    ON CONFLICT(match_id,source) DO UPDATE SET created_at=excluded.created_at, legs=excluded.legs, p=excluded.p, fair=excluded.fair WHERE builder_picks.outcome IS NULL`,
      mid, source, now, JSON.stringify(bd.legs.map(l => ({ key: l.key, label: l.label, p: l.p }))), bd.p, bd.fair);
    return runId;
  });
}

/** Save parlays. The same games and picks are stored once. */
function saveParlays(db, parlays, source) {
  const now = new Date().toISOString(); let added = 0;
  db.tx(() => parlays.forEach(pz => {
    const sig = pz.legs.map(l => l.gameId + ':' + l.key).sort().join('|');
    const legs = JSON.stringify(pz.legs.map(l => ({ gameId: l.gameId, home: l.home, away: l.away, key: l.key, label: l.label, p: l.p })));
    const r = db.run('INSERT OR IGNORE INTO parlays(sig,created_at,source,slot,legs,p,fair,est) VALUES (?,?,?,?,?,?,?,?)', sig, now, source || 'live', pz.slot, legs, pz.p, pz.fair, pz.est);
    if (Number(r.changes)) added++;
  }));
  return added;
}

/** Analyse a match, save the predictions as `live`, return the analysis. */
function predict(db, matchId, opts) {
  const res = analyzeMatch(db, matchId, opts);
  if (!res.error) res.runId = savePredictions(db, res, (opts && opts.source) || 'live');
  return res;
}

module.exports = { saveParlays, init, FAMILIES, upsertMatches, getMatch, history, h2h, finishedCount, importBets, importBetsFile, addBet, loadLearn, analyzeMatch, savePredictions, predict, rowToMatch };
