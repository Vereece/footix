/* Footix database routes. server.js hands every /db/* request to handle().
 *
 *   GET  /db/status            counts and whether history exists
 *   GET  /db/report            everything the Learning tab shows
 *   POST /db/predict           { match, n, window }  analyse a fixture from the database (fetching missing history) and save it
 *   POST /db/settle            refresh finished matches from the API, then learn from every newly settled prediction and bet
 *   POST /db/sync              { comp, season }  download a whole season's results into the database
 *   POST /db/backtest          { comp, season, skip }  replay stored matches in date order, learning as it goes
 *   GET  /db/bets              your bets (newest first)
 *   POST /db/bets              { matchId, market_key, odds, stake }  log a bet from the page
 *   POST /db/rule              { id, enabled }  switch a reasoning rule on or off
 *   POST /db/reset             { dropBacktest }  forget what was learned (matches and bets stay)
 *
 * fdGet(path) must return { status, body } for a football-data.org path such as /teams/57/matches.
 */
'use strict';
const Store = require('./store.js');
const Learner = require('./learner.js');
const Parlays = require('./parlays.js');

const MIN_HISTORY = 10;     // fetch a team's recent matches when the database holds fewer than this
const MAX_CALLS = 8;        // football-data free tier allows 10 requests a minute, so one slate never uses more than this
const SYNC_TTL = 12 * 3600e3; // a league's results are re-downloaded at most this often
const DAY = 864e5;

async function need(fdGet, path) {
  const r = await fdGet(path);
  if (r.status !== 200) { const e = new Error((r.body && r.body.message) || ('football-data.org answered ' + r.status)); e.status = r.status; throw e; }
  return r.body;
}

async function ensureHistory(db, fdGet, match) {
  const hid = match.homeTeam.id, aid = match.awayTeam.id, log = [];
  const count = id => db.get("SELECT COUNT(*) AS c FROM matches WHERE (home_id=? OR away_id=?) AND status='FINISHED'", id, id).c;
  for (const id of [hid, aid]) {
    if (count(id) < MIN_HISTORY) {
      const b = await need(fdGet, `/teams/${id}/matches?status=FINISHED&limit=20`);
      log.push({ path: `/teams/${id}/matches`, saved: Store.upsertMatches(db, b.matches || []) });
    }
  }
  if (db.get("SELECT COUNT(*) AS c FROM matches WHERE ((home_id=? AND away_id=?) OR (home_id=? AND away_id=?)) AND status='FINISHED'", hid, aid, aid, hid).c < 3) {
    try { const b = await need(fdGet, `/matches/${match.id}/head2head?limit=10`); log.push({ path: `/matches/${match.id}/head2head`, saved: Store.upsertMatches(db, b.matches || []) }); }
    catch (e) { log.push({ path: 'head2head', error: e.message }); }
  }
  return log;
}

async function handle(ctx, method, pathname, body) {
  const { db, fdGet } = ctx;
  const route = method + ' ' + pathname;
  switch (route) {
    case 'GET /db/status': {
      return { ok: true, finished: Store.finishedCount(db), bets: db.get('SELECT COUNT(*) AS c FROM bets').c,
        settled: db.get('SELECT COUNT(*) AS c FROM predictions WHERE outcome IS NOT NULL').c, pending: db.get('SELECT COUNT(*) AS c FROM predictions WHERE outcome IS NULL').c,
        file: db.file };
    }
    case 'GET /db/report': return Learner.report(db);
    case 'POST /db/predict': {
      const m = body && body.match; if (!m || !m.id || !m.homeTeam || !m.awayTeam) return { status: 400, error: 'Send the fixture as { match: {...} }.' };
      Store.upsertMatches(db, [m]);
      const fetched = await ensureHistory(db, fdGet, m);
      const res = Store.predict(db, m.id, { n: Number(body.n) || 8, window: body.window || (Store.loadLearn(db).window) || null, asOf: '9999' });
      res.fetched = fetched;
      return res;
    }
    case 'POST /db/settle': {
      const stale = db.all(`SELECT DISTINCT m.id, m.utc_date FROM matches m WHERE m.status!='FINISHED' AND m.utc_date < ? AND
                            (m.id IN (SELECT match_id FROM predictions WHERE outcome IS NULL) OR m.id IN (SELECT match_id FROM bets WHERE outcome IS NULL AND match_id IS NOT NULL)
                             OR m.id IN (SELECT json_extract(j.value, '$.gameId') FROM parlays p, json_each(p.legs) j WHERE p.outcome IS NULL))
                            ORDER BY m.utc_date`, new Date(Date.now() - 2 * 3600e3).toISOString());
      const refreshed = []; const errors = [];
      const stop = e => e.status === 429 || e.status === 401 || e.status === 403;
      if (stale.length > 2) {
        // many matches: ask for whole date ranges (one request covers every match in up to 9 days)
        let i = 0;
        while (i < stale.length && refreshed.length < MAX_CALLS) {
          const from = stale[i].utc_date.slice(0, 10), limit = Date.parse(from) + 9 * DAY; const chunk = [];
          while (i < stale.length && Date.parse(stale[i].utc_date.slice(0, 10)) <= limit) chunk.push(stale[i++]);
          const to = new Date(Date.parse(chunk[chunk.length - 1].utc_date.slice(0, 10)) + DAY).toISOString().slice(0, 10);
          try { const b = await need(fdGet, `/matches?dateFrom=${from}&dateTo=${to}`); Store.upsertMatches(db, b.matches || []); refreshed.push(from); }
          catch (e) { errors.push(`${from}..${to}: ${e.message}`); if (stop(e)) break; }
        }
      } else {
        for (const { id } of stale) {
          try { const b = await need(fdGet, `/matches/${id}`); Store.upsertMatches(db, [b.match || b]); refreshed.push(id); }
          catch (e) { errors.push(`match ${id}: ${e.message}`); if (stop(e)) break; }
        }
      }
      const s = Learner.settle(db, { kind: 'settle' });
      return { ...s, refreshed: refreshed.length, waiting: db.get("SELECT COUNT(DISTINCT match_id) AS c FROM predictions WHERE outcome IS NULL").c, errors };
    }
    case 'POST /db/slate': {
      // One request gets every match in the date range. One request per league fills its history. Everything else is local.
      const re = /^\d{4}-\d{2}-\d{2}$/;
      const from = String(body.dateFrom || ''), to = String(body.dateTo || from);
      if (!re.test(from) || !re.test(to)) return { status: 400, error: 'Give dateFrom and dateTo as YYYY-MM-DD.' };
      if (Date.parse(to) - Date.parse(from) > 9 * DAY) return { status: 400, error: 'Pick a range of 10 days or less.' };
      const calls = [], notes = [];
      const call = async path => { const r = await need(fdGet, path); calls.push(path); return r; };
      // One request covers the range plus two spare days. If the days asked for are thin, the spare days are used too (no extra request).
      // football-data treats dateTo as exclusive, so ask one day past the last day wanted.
      const wide = new Date(Math.min(Date.parse(to) + 2 * DAY, Date.parse(from) + 9 * DAY)).toISOString().slice(0, 10);
      const sl = await call(`/matches?dateFrom=${from}&dateTo=${new Date(Date.parse(wide) + DAY).toISOString().slice(0, 10)}`);
      Store.upsertMatches(db, sl.matches || []);
      const dayOf = m => String(m.utcDate).slice(0, 10);
      const open = (sl.matches || []).filter(m => (m.status === 'SCHEDULED' || m.status === 'TIMED') && dayOf(m) >= from && dayOf(m) <= wide && m.homeTeam && m.awayTeam && m.homeTeam.id && m.awayTeam.id);
      const asked = open.filter(m => dayOf(m) <= to);
      const extended = asked.length < 4 && open.length > asked.length;
      const slate = extended ? open : asked;
      if (extended) notes.push(`Only ${asked.length} game${asked.length === 1 ? '' : 's'} in the days you chose, so the next two days are included.`);
      const byComp = {}; slate.forEach(m => { const c = m.competition && m.competition.code; if (c) byComp[c] = (byComp[c] || 0) + 1; });
      const pendingSync = [];
      for (const code of Object.keys(byComp).sort((a, b) => byComp[b] - byComp[a])) {
        const log = db.get('SELECT synced_at FROM sync_log WHERE comp_code=? ORDER BY synced_at DESC LIMIT 1', code);
        const fresh = log && Date.now() - Date.parse(log.synced_at) < SYNC_TTL;
        if (fresh) continue;
        if (calls.length >= MAX_CALLS) { pendingSync.push(code); continue; }
        try {
          const b = await call(`/competitions/${code}/matches?status=FINISHED`);
          const saved = Store.upsertMatches(db, b.matches || []);
          db.run('INSERT INTO sync_log(comp_code,season,synced_at,matches) VALUES (?,?,?,?) ON CONFLICT(comp_code,season) DO UPDATE SET synced_at=excluded.synced_at, matches=excluded.matches', code, 0, new Date().toISOString(), saved);
        } catch (e) { notes.push(`${code}: ${e.message}`); if (e.status === 429 || e.status === 401 || e.status === 403) { pendingSync.push(code); break; } }
      }
      if (pendingSync.length) notes.push('To stay under the API limit, ' + pendingSync.join(', ') + ' history was not refreshed this time. Run it again in a minute to include them.');
      // everything below reads only the database
      const learn = Store.loadLearn(db), games = [], skipped = [], summary = [];
      slate.forEach(m => {
        const res = Store.analyzeMatch(db, m.id, { n: Number(body.n) || 8, learn });
        const name = `${m.homeTeam.shortName || m.homeTeam.name} v ${m.awayTeam.shortName || m.awayTeam.name}`;
        if (res.error || !res.pick) { skipped.push({ id: m.id, match: name, reason: res.error || 'No market clears the bar for this match.' }); return; }
        if (res.home.rows.length < 5 || res.away.rows.length < 5) { skipped.push({ id: m.id, match: name, reason: `Only ${Math.min(res.home.rows.length, res.away.rows.length)} past matches stored for one side.` }); return; }
        Store.savePredictions(db, res, 'live');
        games.push({ id: m.id, home: res.home.name, away: res.away.name, kickoff: m.utcDate, comp: res.match.competition, markets: res.markets, main: res.markets.find(x => x.key === res.pick.key) || res.pick, options: (res.picks || []).map(x => res.markets.find(m => m.key === x.key) || x) });
        summary.push({ id: m.id, home: res.home.name, away: res.away.name, kickoff: m.utcDate, comp: res.match.competition, main: { label: res.pick.label, p: res.pick.p }, builder: res.slip && res.slip.builder ? { label: res.slip.builder.summary, fair: res.slip.builder.fair } : null });
      });
      const out = Parlays.fromMain(games);
      const bigT = Parlays.bigOdds(games, { exclude: out.parlays.length ? out.parlays[0].legs.map(l => l.gameId) : [] });
      const sing = Parlays.singles(games, { exclude: out.parlays.length ? out.parlays[0].legs.map(l => l.gameId) : [] });
      sing.parlays.forEach(x => out.parlays.push(x)); if (!sing.parlays.length && games.length && sing.note) out.notes.push(sing.note);
      if (bigT.parlay) out.parlays.push(bigT.parlay); else if (games.length >= 2 && bigT.note) out.notes.push(bigT.note);
      if (!games.length) out.notes = [].concat(slate.length ? 'Games were found but none could be analysed, see "Left out" below.' : 'The API returned no scheduled games for this range. Your plan may not include the competitions playing, or there are none on these days.');
      Store.saveParlays(db, out.parlays, 'live');
      return { range: { from, to: extended ? wide : to }, extended, usable: out.usable, relaxed: Boolean(out.relaxed), requests: calls.length, calls, slate: slate.length, analysed: games.length, parlays: out.parlays, notes: notes.concat(out.notes), games: summary, skipped, learnedFrom: learn.style ? learn.style.total : 0 };
    }
    case 'GET /db/parlays': {
      return { parlays: db.all('SELECT id, created_at, slot, legs, p, fair, est, outcome FROM parlays ORDER BY id DESC LIMIT 60').map(r => ({ ...r, legs: JSON.parse(r.legs) })) };
    }
    case 'POST /db/sync': {
      const comp = String(body.comp || '').toUpperCase(); if (!/^[A-Z0-9]{2,6}$/.test(comp)) return { status: 400, error: 'Give a competition code such as PL.' };
      const q = new URLSearchParams({ status: 'FINISHED' }); if (body.season) q.set('season', String(body.season));
      const b = await need(fdGet, `/competitions/${comp}/matches?${q}`);
      return { saved: Store.upsertMatches(db, b.matches || []), finished: Store.finishedCount(db) };
    }
    case 'POST /db/backtest': {
      if (Store.finishedCount(db) < 60) return { status: 400, error: 'Not enough stored matches yet. Download a season first (Sync).' };
      return Learner.backtest(db, { comp: body.comp || null, season: body.season ? Number(body.season) : null, skip: body.skip == null ? 6 : Number(body.skip), n: Number(body.n) || 8 });
    }
    case 'GET /db/bets': {
      return { bets: db.all('SELECT id, source, placed_at, home_name, away_name, market_family, market_key, pick_label, odds, stake, outcome FROM bets ORDER BY COALESCE(kickoff, placed_at) DESC, id DESC LIMIT 200') };
    }
    case 'POST /db/bets': {
      try { return { id: Store.addBet(db, body || {}) }; } catch (e) { return { status: 400, error: e.message }; }
    }
    case 'POST /db/rule': {
      db.run('UPDATE rules SET enabled=? WHERE id=?', body.enabled ? 1 : 0, String(body.id)); return { ok: true };
    }
    case 'POST /db/reset': { Learner.resetLearning(db, { dropBacktest: Boolean(body && body.dropBacktest) }); return { ok: true }; }
    default: return { status: 404, error: 'No such database route.' };
  }
}

module.exports = { handle };
