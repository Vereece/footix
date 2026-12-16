/* Footix learner: the continuous-learning loop.
 *
 * settle(db) looks for predictions (and your bets) whose match has now finished, and for each one:
 *   1. works out whether the market hit (using the same tests the engine uses),
 *   2. records the result, Brier score and log loss on the prediction,
 *   3. updates per-market performance (market_stats), which feeds the engine's calibration,
 *   4. updates how much the engine trusts goals model / recent stats / head to head, per family,
 *   5. updates the learned weight of every reasoning rule that had an opinion,
 *   6. writes what changed to learning_log.
 * Each prediction is settled once, so running settle() again is harmless.
 *
 * Everything is simple arithmetic you can read below. No external libraries.
 */
'use strict';
const Engine = require('./engine.js');
const Store = require('./store.js');

const ETA = 0.25;                 // how fast blend weights move (per match, per family)
const W_FLOOR = 0.05, W_CAP = 0.85;
const RULE_LR = 0.03;             // how fast rule weights move (per prediction a rule fired on)
const RULE_MIN = 0, RULE_MAX = 2;

const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));
const TESTS = new Map(Engine.catalogue('H', 'A').map(m => [m.key, m.test]));

/** Did market `key` land in a match that finished h:a ? Returns 1, 0, or null for an unknown market. */
function hit(key, h, a) { const t = TESTS.get(key); return t ? (t(h, a) ? 1 : 0) : null; }

function nudgeBlend(w, losses, useH2h) {
  const comps = useH2h ? ['model', 'stats', 'h2h'] : ['model', 'stats'];
  const total = comps.reduce((s, c) => s + w[c], 0);
  const raw = {}; comps.forEach(c => { raw[c] = w[c] * Math.exp(-ETA * losses[c]); });
  const sum = comps.reduce((s, c) => s + raw[c], 0);
  const out = Object.assign({}, w);
  comps.forEach(c => { out[c] = (raw[c] / sum) * total; });
  // keep every component alive and none dominant, then restore the total
  comps.forEach(c => { out[c] = clamp(out[c], W_FLOOR, W_CAP); });
  const s2 = comps.reduce((s, c) => s + out[c], 0);
  comps.forEach(c => { out[c] = (out[c] / s2) * total; });
  return out;
}

/** Settle every pending prediction and bet whose match has finished. Returns a summary. */
function settle(db, opts) {
  opts = opts || {};
  const now = new Date().toISOString();
  const sum = { matches: 0, predictions: 0, bets: 0, blend: 0, rulesUpdated: 0 };

  const rows = db.all(`SELECT p.*, m.home_goals AS hg, m.away_goals AS ag FROM predictions p JOIN matches m ON m.id=p.match_id
                       WHERE p.outcome IS NULL AND m.status='FINISHED' AND m.home_goals IS NOT NULL ORDER BY m.utc_date, p.match_id`);
  const byMatch = new Map();
  rows.forEach(r => { (byMatch.get(r.match_id) || byMatch.set(r.match_id, []).get(r.match_id)).push(r); });

  db.tx(() => {
    byMatch.forEach((preds, matchId) => {
      sum.matches++;
      const byFam = new Map();
      preds.forEach(p => {
        const y = hit(p.market_key, p.hg, p.ag); if (y === null) return;
        const q = clamp(p.p_final, 0.001, 0.999);
        const brier = (q - y) ** 2, ll = -(y ? Math.log(q) : Math.log(1 - q));
        db.run('UPDATE predictions SET outcome=?, settled_at=?, brier=?, logloss=? WHERE id=?', y, now, brier, ll, p.id);
        db.run(`INSERT INTO market_stats(market_key,family,n,hits,sum_raw,sum_final,sum_brier,sum_logloss,updated_at) VALUES (?,?,1,?,?,?,?,?,?)
                ON CONFLICT(market_key) DO UPDATE SET n=n+1, hits=hits+excluded.hits, sum_raw=sum_raw+excluded.sum_raw, sum_final=sum_final+excluded.sum_final,
                  sum_brier=sum_brier+excluded.sum_brier, sum_logloss=sum_logloss+excluded.sum_logloss, updated_at=excluded.updated_at`,
          p.market_key, p.family, y, p.p_raw, p.p_final, brier, ll, now);
        sum.predictions++;
        (byFam.get(p.family) || byFam.set(p.family, []).get(p.family)).push({ p, y });

        // rules: reward a rule when the market moved the way it said, punish it when not.
        let fired = []; try { fired = JSON.parse(p.rules_fired || '[]'); } catch (e) { fired = []; }
        fired.forEach(f => {
          const right = (f.delta > 0 && y === 1) || (f.delta < 0 && y === 0);
          const err = f.delta * (y - q);   // positive when the rule pushed the right way beyond what the chance already said
          db.run('UPDATE rules SET fired=fired+1, hits=hits+?, weight=MIN(?,MAX(?,weight+?)), updated_at=? WHERE id=?',
            right ? 1 : 0, RULE_MAX, RULE_MIN, RULE_LR * err, now, f.id);
          sum.rulesUpdated++;
        });
      });

      // blend weights: once per match per family, using the mean squared error of each component
      byFam.forEach((list, fam) => {
        const loss = { model: 0, stats: 0, h2h: 0 }; let nh = 0;
        list.forEach(({ p, y }) => {
          loss.model += (p.p_model - y) ** 2; loss.stats += (p.p_stats - y) ** 2;
          if (p.hn >= 3) { loss.h2h += (p.p_h2h - y) ** 2; nh++; }
        });
        const L = list.length; loss.model /= L; loss.stats /= L; loss.h2h = nh ? loss.h2h / nh : 0;
        const w = {}; db.all('SELECT component, weight FROM weights WHERE family=?', fam).forEach(r => { w[r.component] = r.weight; });
        if (w.model == null) return;
        const next = nudgeBlend(w, loss, nh > 0);
        ['model', 'stats', 'h2h'].forEach(c => db.run('UPDATE weights SET weight=?, n=n+1, updated_at=? WHERE family=? AND component=?', next[c], now, fam, c));
        sum.blend++;
      });
    });

    // bet builders: a builder lands only when every one of its legs lands
    db.all(`SELECT b.id, b.legs, m.home_goals AS hg, m.away_goals AS ag FROM builder_picks b JOIN matches m ON m.id=b.match_id
            WHERE b.outcome IS NULL AND m.status='FINISHED' AND m.home_goals IS NOT NULL`).forEach(b => {
      const legs = JSON.parse(b.legs); const hs = legs.map(l => hit(l.key, b.hg, b.ag));
      if (hs.some(x => x === null)) return;
      db.run('UPDATE builder_picks SET outcome=?, settled_at=? WHERE id=?', hs.every(x => x === 1) ? 1 : 0, now, b.id);
      sum.builders = (sum.builders || 0) + 1;
    });

    // parlays: lost the moment any leg loses, won once every leg has landed
    db.all('SELECT id, legs FROM parlays WHERE outcome IS NULL').forEach(pz => {
      let done = true, lost = false;
      JSON.parse(pz.legs).forEach(l => {
        const m = db.get('SELECT status, home_goals AS hg, away_goals AS ag FROM matches WHERE id=?', l.gameId);
        if (!m || m.status !== 'FINISHED' || m.hg == null) { done = false; return; }
        const y = hit(l.key, m.hg, m.ag); if (y === 0) lost = true; else if (y === null) done = false;
      });
      if (lost || done) { db.run('UPDATE parlays SET outcome=?, settled_at=? WHERE id=?', lost ? 0 : 1, now, pz.id); sum.parlays = (sum.parlays || 0) + 1; }
    });

    // your own bets on matches we now know the result of
    db.all(`SELECT b.id, b.market_key, m.home_goals AS hg, m.away_goals AS ag FROM bets b JOIN matches m ON m.id=b.match_id
            WHERE b.outcome IS NULL AND b.market_key IS NOT NULL AND m.status='FINISHED' AND m.home_goals IS NOT NULL`).forEach(b => {
      const y = hit(b.market_key, b.hg, b.ag); if (y === null) return;
      db.run('UPDATE bets SET outcome=?, ft_home=?, ft_away=?, settled_at=? WHERE id=?', y ? 'won' : 'lost', b.hg, b.ag, now, b.id);
      sum.bets++;
    });

    if (sum.predictions || sum.bets) db.run('INSERT INTO learning_log(at,kind,ref,detail) VALUES (?,?,?,?)', now, opts.kind || 'settle', opts.ref || null, JSON.stringify(sum));
  });
  return sum;
}

/** Forget everything learned (weights back to defaults, stats and rule records cleared). Matches and bets stay. */
function resetLearning(db, { dropBacktest } = {}) {
  db.tx(() => {
    db.exec("DELETE FROM market_stats; DELETE FROM weights; DELETE FROM learning_log; UPDATE rules SET weight=1, enabled=1, fired=0, hits=0;");
    if (dropBacktest) db.exec("DELETE FROM predictions WHERE source='backtest'; DELETE FROM prediction_runs WHERE source='backtest'; DELETE FROM builder_picks WHERE source='backtest';");
    else db.exec("UPDATE predictions SET outcome=NULL, settled_at=NULL, brier=NULL, logloss=NULL; UPDATE builder_picks SET outcome=NULL, settled_at=NULL; UPDATE parlays SET outcome=NULL, settled_at=NULL");
  });
  require('./db.js').seed(db, { families: Store.FAMILIES, rules: require('./rules.js').RULES, defaultBlend: Engine.DEFAULT_BLEND });
}

/**
 * Walk-forward backtest. Plays through finished matches in date order. For each one it predicts using only
 * earlier matches and what has been learned so far, then settles it and learns, exactly as live use would.
 * opts: { comp, season, skip (matches per team before predicting, default 6), n, limit, onProgress }
 */
function backtest(db, opts) {
  opts = opts || {};
  const skip = opts.skip == null ? 6 : opts.skip;
  const where = ["status='FINISHED'", 'home_goals IS NOT NULL'], args = [];
  if (opts.comp) { where.push('comp_code=?'); args.push(opts.comp); }
  if (opts.season) { where.push('season=?'); args.push(opts.season); }
  const ms = db.all(`SELECT id, home_id, away_id, utc_date FROM matches WHERE ${where.join(' AND ')} ORDER BY utc_date, id`, ...args);
  const seen = new Map(); const done = [];
  let used = 0;
  for (const m of ms) {
    const ok = (seen.get(m.home_id) || 0) >= skip && (seen.get(m.away_id) || 0) >= skip;
    seen.set(m.home_id, (seen.get(m.home_id) || 0) + 1); seen.set(m.away_id, (seen.get(m.away_id) || 0) + 1);
    if (!ok) continue;
    if (opts.limit && used >= opts.limit) break;
    const learn = Store.loadLearn(db);
    const res = Store.analyzeMatch(db, m.id, { n: opts.n || 8, learn });
    if (res.error) continue;
    Store.savePredictions(db, res, 'backtest');
    settle(db, { kind: 'backtest', ref: String(m.id) });
    used++; done.push(m.id);
    if (opts.onProgress && used % 25 === 0) opts.onProgress(used, ms.length);
  }
  return { predicted: used, ...trend(db, 'backtest') };
}

/** Average Brier score in four equal stages of the predictions made (lower is better). Falling = improving. */
function trend(db, source) {
  const rows = db.all('SELECT match_id, brier, logloss FROM predictions WHERE outcome IS NOT NULL AND source=? ORDER BY match_id', source);
  const ids = [...new Set(db.all("SELECT p.match_id FROM predictions p JOIN matches m ON m.id=p.match_id WHERE p.outcome IS NOT NULL AND p.source=? ORDER BY m.utc_date", source).map(r => r.match_id))];
  if (!ids.length) return { stages: [], brier: null };
  const pos = new Map(ids.map((id, i) => [id, i]));
  const k = Math.min(4, ids.length), size = Math.ceil(ids.length / k);
  const st = Array.from({ length: k }, () => ({ n: 0, brier: 0, logloss: 0 }));
  rows.forEach(r => { const s = st[Math.min(k - 1, Math.floor(pos.get(r.match_id) / size))]; s.n++; s.brier += r.brier; s.logloss += r.logloss; });
  const stages = st.map(s => ({ predictions: s.n, brier: s.n ? s.brier / s.n : null, logloss: s.n ? s.logloss / s.n : null }));
  const all = rows.reduce((s, r) => s + r.brier, 0) / rows.length;
  return { stages, brier: all, matches: ids.length };
}

/** Everything the Learning page shows. */
function report(db) {
  const L = Store.loadLearn(db);
  const markets = db.all(`SELECT market_key AS key, family, n, hits, sum_raw, sum_final, sum_brier, sum_logloss FROM market_stats WHERE n>0 ORDER BY n DESC`)
    .map(s => ({ key: s.key, family: s.family, n: s.n, hitRate: s.hits / s.n, avgRaw: s.sum_raw / s.n, avgFinal: s.sum_final / s.n, brier: s.sum_brier / s.n, logloss: s.sum_logloss / s.n }));
  const families = {};
  markets.forEach(m => { const f = (families[m.family] = families[m.family] || { n: 0, hits: 0, raw: 0, brier: 0 }); f.n += m.n; f.hits += m.hitRate * m.n; f.raw += m.avgRaw * m.n; f.brier += m.brier * m.n; });
  const fam = Object.entries(families).map(([family, f]) => ({ family, n: f.n, hitRate: f.hits / f.n, avgChance: f.raw / f.n, brier: f.brier / f.n, weights: L.weights[family] || null }));
  // reliability: when the engine said ~X%, how often did it happen?
  const bins = db.all(`SELECT CAST(p_final*10 AS INT) AS b, COUNT(*) AS n, AVG(p_final) AS said, AVG(outcome) AS actual FROM predictions WHERE outcome IS NOT NULL GROUP BY b ORDER BY b`)
    .map(r => ({ bin: Math.min(9, r.b) * 10 + '-' + (Math.min(9, r.b) * 10 + 10) + '%', n: r.n, said: r.said, actual: r.actual }));
  const rules = db.all('SELECT id, description, weight, enabled, fired, hits FROM rules ORDER BY id').map(r => ({ ...r, enabled: r.enabled !== 0, accuracy: r.fired ? r.hits / r.fired : null }));
  const bets = db.all('SELECT * FROM v_bets_style ORDER BY n DESC');
  // Your tickets: legs that share a ticket number are one accumulator and all must win.
  const legs = db.all("SELECT ticket, odds, outcome FROM bets WHERE ticket IS NOT NULL AND outcome IN ('won','lost')");
  const tk = new Map(); legs.forEach(l => { const t = tk.get(l.ticket) || tk.set(l.ticket, { ticket: l.ticket, legs: 0, won: 0, odds: 1 }).get(l.ticket); t.legs++; if (l.outcome === 'won') t.won++; t.odds *= l.odds || 1; });
  const tickets = [...tk.values()].map(t => ({ ...t, odds: Math.round(t.odds * 100) / 100, result: t.won === t.legs ? 'won' : 'lost' }));
  const ticketStats = tickets.length ? { count: tickets.length, won: tickets.filter(t => t.result === 'won').length, avgLegs: legs.length / tickets.length, legWinRate: legs.filter(l => l.outcome === 'won').length / legs.length, list: tickets } : null;
  const sum = db.get("SELECT COUNT(*) AS n, SUM(CASE WHEN outcome='won' THEN 1 ELSE 0 END) AS w FROM bets WHERE outcome IN ('won','lost')");
  // how the engine's top pick did (live and backtest separately)
  const top = src => db.get('SELECT COUNT(*) AS n, AVG(outcome) AS hit FROM predictions WHERE rank=1 AND outcome IS NOT NULL AND source=?', src);
  return {
    counts: {
      matches: db.get("SELECT COUNT(*) AS c FROM matches WHERE status='FINISHED'").c,
      bets: db.get('SELECT COUNT(*) AS c FROM bets').c,
      settledPredictions: db.get('SELECT COUNT(*) AS c FROM predictions WHERE outcome IS NOT NULL').c,
      pendingPredictions: db.get('SELECT COUNT(*) AS c FROM predictions WHERE outcome IS NULL').c
    },
    tickets: ticketStats, window: L.window, style: L.style && { total: L.style.total, winRate: L.style.overall, fam: L.style.fam }, bets, betWin: sum.n ? sum.w / sum.n : null,
    families: fam, markets, calibration: bins, rules, trend: { live: trend(db, 'live'), backtest: trend(db, 'backtest') },
    topPick: { live: top('live'), backtest: top('backtest') },
    parlays: db.get('SELECT COUNT(*) AS n, COALESCE(SUM(outcome),0) AS hits, COALESCE(SUM(p),0) AS said FROM parlays WHERE outcome IS NOT NULL'),
    builders: db.get('SELECT COUNT(*) AS n, SUM(outcome) AS hits, AVG(p) AS said FROM builder_picks WHERE outcome IS NOT NULL'),
    log: db.all('SELECT at, kind, ref, detail FROM learning_log ORDER BY id DESC LIMIT 15')
  };
}

module.exports = { settle, backtest, report, trend, resetLearning, hit, nudgeBlend };
