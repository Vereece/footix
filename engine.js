/* Footix comparison engine, version 2: built around the markets in the user's own bet history.
 *
 * Input : finished matches from football-data.org, unchanged
 *         - each team's recent matches   (/teams/{id}/matches?status=FINISHED)
 *         - previous meetings            (/matches/{id}/head2head)
 * Output: every supported market with its chance, the stats behind it, and a ranked
 *         shortlist that fits an odds window (default 1.25 to 1.90).
 *
 * Markets (families)
 *   Result           Home / Draw / Away
 *   Double chance    1X, X2, 12     (1X is also Handicap 1:0 Home, X2 is also Handicap 0:1 Away)
 *   Total goals      Over/Under 1.5, 2.5, 3.5, 4.5
 *   Team goals       Each team Over 0.5, 1.5, 2.5 and Under 1.5, 2.5
 *   Both teams       GG (yes) and NG (no)
 *   Combo            1X or X2, combined with Over 1.5, Over 2.5 or Under 3.5
 *   Handicap         Home wins by 2+ (Handicap 0:1 Home), Away wins by 2+ (Handicap 1:0 Away)
 *   Multigoals       Home 1-3, Away 1-3, Match 1-3, Match 2-4
 *   Not supported    Corners and cards. football-data.org does not provide them.
 *
 * How every chance is made (stats are always part of it)
 *  1. MODEL    Each team's last N matches (5 to 10, newer matches count more) give attack and
 *              defence ratings, with home/away form mixed in. Those give expected goals, and a
 *              Poisson table gives the chance of every scoreline. A market's model chance is the
 *              sum of the scorelines where it lands.
 *  2. STATS    The same market is replayed on the real recent matches of both teams and on their
 *              head to head: "how often did this land?". Those hit rates are blended in.
 *  3. BLEND    chance = model + recent-match hit rate (25%) + head-to-head hit rate (up to 15%).
 *              Small samples are pulled back toward the model, never trusted on their own.
 *  4. CALIBRATE 10% of the scoreline table is typical league scoring, so a short run of results
 *              can't produce a near-certainty.
 *  5. RANK     Candidates are markets whose fair odds (1 / chance) sit in the odds window.
 *              Strength = chance, weighted by how many of the samples back it.
 *
 * LEARNING (version 3)
 *  analyze() is still a pure function. What the engine has learned arrives as o.learn, built from
 *  the database by store.loadLearn():
 *    weights  per market family: how much to trust model / stats / h2h (learned from settled predictions)
 *    calib    per market and per family: how far its chances have been above or below reality
 *    style    your bet history: which markets you favour and how they have done for you
 *    rules    learned weight of each reasoning rule (see rules.js)
 *    window   odds window learned from the odds you usually bet at
 *  Every market in the result carries its parts (pModel, pStats, pH2H, pRaw) so the learner can
 *  grade each part against the real result.
 *
 * It is a statistical estimate from past results. It does not know injuries, line-ups,
 * motivation or the strength of past opponents.
 *
 * Odds provider hook: pass odds = { <market key>: decimalOdds } to analyze(). The window and
 * the value figure (chance x odds - 1) then use real prices instead of fair odds.
 *
 * Works in the browser (window.Engine) and in Node (require('./engine.js')).
 */
(function (root) {
  'use strict';

  const DECAY = 0.85;        // weight multiplier per match further back in time
  const VENUE_MIX = 0.35;    // share of venue-specific form mixed into the rating
  const HOME_BOOST = 1.08;
  const AWAY_DAMP = 0.93;
  const MAX_GOALS = 9;
  const SHRINK_K = 3;        // pulls small samples toward the average
  const LEAGUE_LH = 1.45, LEAGUE_LA = 1.15, CAL = 0.10; // typical scoring and its weight
  const STAT_W = 0.25;       // weight of recent-match hit rates in the blend
  const H2H_MAX_W = 0.15;    // maximum weight of head-to-head hit rates
  const PRIOR = 2;           // pseudo-matches of model belief added to every hit rate
  const DEFAULT_WINDOW = { min: 1.25, max: 1.90 };
  const DEFAULT_BLEND = { model: 0.60, stats: 0.25, h2h: 0.15 };
  const STYLE_W = 0.12;      // how much your betting style can move a market's strength
  const CALIB_CAP = 0.15;    // learned calibration can move a chance by at most this much
  let Slip = root.Slip || null;
  if (!Slip && typeof require === 'function') { try { Slip = require('./slip.js'); } catch (err) { Slip = null; } }
  let Rules = root.Rules || null;
  if (!Rules && typeof require === 'function') { try { Rules = require('./rules.js'); } catch (err) { Rules = null; } }

  const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));
  const pct = x => Math.round(x * 100);
  const f2 = x => x.toFixed(2);

  /* ---------- reading matches ---------- */
  function isDone(m) {
    return m && m.status === 'FINISHED' && m.score && m.score.fullTime &&
      m.score.fullTime.home != null && m.score.fullTime.away != null;
  }
  const byDate = (a, b) => new Date(a.utcDate) - new Date(b.utcDate);

  /** Last n finished matches involving teamId, oldest first, duplicates removed. */
  function recent(matches, teamId, n) {
    const seen = new Set();
    return (matches || [])
      .filter(m => isDone(m) && (m.homeTeam.id === teamId || m.awayTeam.id === teamId))
      .filter(m => (seen.has(m.id) ? false : seen.add(m.id)))
      .sort(byDate)
      .slice(-n);
  }

  /** Matches -> rows seen from teamId's side. gf = their goals, ga = goals against. */
  function toRows(matches, teamId) {
    return matches.map(m => {
      const home = m.homeTeam.id === teamId;
      const gf = home ? m.score.fullTime.home : m.score.fullTime.away;
      const ga = home ? m.score.fullTime.away : m.score.fullTime.home;
      const opp = home ? m.awayTeam : m.homeTeam;
      return { id: m.id, date: m.utcDate, home, gf, ga, res: gf > ga ? 'W' : gf < ga ? 'L' : 'D', opp: opp.shortName || opp.name || '?' };
    });
  }

  function summarize(rows) {
    const n = rows.length;
    const out = { n, W: 0, D: 0, L: 0, ppg: 0, gf: 0, ga: 0, cs: 0, scored: 0, btts: 0, over25: 0, form: '' };
    if (!n) return out;
    const w = rows.map((_, i) => Math.pow(DECAY, n - 1 - i));
    const wsum = w.reduce((a, b) => a + b, 0);
    const wavg = f => rows.reduce((s, r, i) => s + f(r) * w[i], 0) / wsum;
    rows.forEach(r => { out[r.res]++; });
    out.ppg = wavg(r => (r.res === 'W' ? 3 : r.res === 'D' ? 1 : 0));
    out.gf = wavg(r => r.gf);
    out.ga = wavg(r => r.ga);
    out.cs = rows.filter(r => r.ga === 0).length / n;
    out.scored = rows.filter(r => r.gf > 0).length / n;
    out.btts = rows.filter(r => r.gf > 0 && r.ga > 0).length / n;
    out.over25 = rows.filter(r => r.gf + r.ga >= 3).length / n;
    out.form = rows.map(r => r.res).join('');
    return out;
  }

  /* ---------- Poisson ---------- */
  function poissonRow(l) {
    const p = [Math.exp(-l)];
    for (let k = 1; k <= MAX_GOALS; k++) p.push(p[k - 1] * l / k);
    return p;
  }
  function scoreMatrix(lh, la) {
    const ph = poissonRow(lh), pa = poissonRow(la);
    const m = []; let total = 0;
    for (let h = 0; h <= MAX_GOALS; h++) {
      m.push([]);
      for (let a = 0; a <= MAX_GOALS; a++) { const v = ph[h] * pa[a]; m[h].push(v); total += v; }
    }
    for (let h = 0; h <= MAX_GOALS; h++) for (let a = 0; a <= MAX_GOALS; a++) m[h][a] /= total;
    return m;
  }
  const shrink = (x, avg, n) => avg + (x - avg) * (n / (n + SHRINK_K));
  const mixVenue = (all, ven, nVen) => (nVen >= 2 ? (1 - VENUE_MIX) * all + VENUE_MIX * ven : all);

  /* ---------- the market catalogue ----------
   * Every market is a yes/no test on the final score (h = home goals, a = away goals).
   * The same test is later replayed on real matches, so the stats always match the market. */
  function catalogue(hN, aN) {
    const M = [];
    const add = (family, key, label, test, alias) => M.push({ family, key, label, test, alias: alias || '' });

    add('Result', '1', hN + ' to win', (h, a) => h > a);
    add('Result', 'X', 'Draw', (h, a) => h === a);
    add('Result', '2', aN + ' to win', (h, a) => a > h);

    add('Double chance', '1X', hN + ' or draw', (h, a) => h >= a, 'Handicap 1:0 Home');
    add('Double chance', 'X2', 'Draw or ' + aN, (h, a) => a >= h, 'Handicap 0:1 Away');
    add('Double chance', '12', hN + ' or ' + aN + ' (no draw)', (h, a) => h !== a);

    [1.5, 2.5, 3.5, 4.5].forEach(L => {
      add('Total goals', 'tot_o' + L, 'Over ' + L + ' goals', (h, a) => h + a > L);
      add('Total goals', 'tot_u' + L, 'Under ' + L + ' goals', (h, a) => h + a < L);
    });

    [[hN, 'home', g => g.h], [aN, 'away', g => g.a]].forEach(([name, side, pick]) => {
      [0.5, 1.5, 2.5].forEach(L => add('Team goals', side + '_o' + L, name + ' over ' + L, (h, a) => pick({ h, a }) > L));
      [1.5, 2.5].forEach(L => add('Team goals', side + '_u' + L, name + ' under ' + L, (h, a) => pick({ h, a }) < L));
    });

    add('Both teams', 'gg', 'Both teams to score (GG)', (h, a) => h > 0 && a > 0);
    add('Both teams', 'ng', 'One or both fail to score (NG)', (h, a) => h === 0 || a === 0);

    [['1X', hN + ' or draw', (h, a) => h >= a], ['X2', 'Draw or ' + aN, (h, a) => a >= h]].forEach(([k, nm, t]) => {
      add('Combo', k + '_o1.5', nm + ' & Over 1.5', (h, a) => t(h, a) && h + a > 1.5);
      add('Combo', k + '_o2.5', nm + ' & Over 2.5', (h, a) => t(h, a) && h + a > 2.5);
      add('Combo', k + '_u3.5', nm + ' & Under 3.5', (h, a) => t(h, a) && h + a < 3.5);
    });

    add('Handicap', 'hcp_h2', hN + ' wins by 2+ (Handicap 0:1 Home)', (h, a) => h - a >= 2);
    add('Handicap', 'hcp_a2', aN + ' wins by 2+ (Handicap 1:0 Away)', (h, a) => a - h >= 2);

    add('Multigoals', 'mg_h13', hN + ' scores 1-3', (h) => h >= 1 && h <= 3);
    add('Multigoals', 'mg_a13', aN + ' scores 1-3', (h, a) => a >= 1 && a <= 3);
    add('Multigoals', 'mg_m13', 'Match goals 1-3', (h, a) => h + a >= 1 && h + a <= 3);
    add('Multigoals', 'mg_m24', 'Match goals 2-4', (h, a) => h + a >= 2 && h + a <= 4);
    return M;
  }

  /** Recency-weighted and plain hit counts of a test over rows. flip = judge the row from the other side. */
  function hits(rows, test, flip) {
    const n = rows.length; let w = 0, tot = 0, c = 0;
    rows.forEach((r, i) => {
      const wt = Math.pow(DECAY, n - 1 - i); tot += wt;
      if (flip ? test(r.ga, r.gf) : test(r.gf, r.ga)) { w += wt; c++; }
    });
    return { w, tot, c, n };
  }

  /* ---------- main entry ---------- */
  /**
   * @param {object} o
   *   homeTeam, awayTeam           {id, name, shortName}
   *   homeMatches, awayMatches     raw arrays from /teams/{id}/matches
   *   h2hMatches                   raw array from /matches/{id}/head2head
   *   n                            recent matches per team, 5 to 10
   *   window                       {min, max} odds window, default 1.25 to 1.90
   *   odds                         optional { marketKey: decimalOdds } from an odds provider
   */
  function analyze(o) {
    const n = clamp(Math.round(Number(o.n) || 8), 5, 10);
    const H = o.homeTeam, A = o.awayTeam;
    const hN = H.shortName || H.name, aN = A.shortName || A.name;
    const L = o.learn || {};
    const lw = L.window || DEFAULT_WINDOW;
    const win = { min: Number(o.window && o.window.min) || lw.min || DEFAULT_WINDOW.min, max: Number(o.window && o.window.max) || lw.max || DEFAULT_WINDOW.max };
    const odds = o.odds || {};
    const oddsLoaded = Boolean(o.oddsLoaded);   // true when bookmaker prices were fetched for this match
    const allowFair = Boolean(o.allowFair);     // when true, markets without a bookmaker price may use fair odds

    const hRows = toRows(recent(o.homeMatches, H.id, n), H.id);
    const aRows = toRows(recent(o.awayMatches, A.id, n), A.id);
    if (!hRows.length || !aRows.length) {
      return { error: 'Not enough finished matches for ' + (!hRows.length ? hN : aN) + ' to compare. Try a competition that is further into its season.' };
    }
    const warnings = [];
    if (hRows.length < n || aRows.length < n) {
      warnings.push('Fewer than ' + n + ' finished matches found (' + hN + ': ' + hRows.length + ', ' + aN + ': ' + aRows.length + '). Treat the result with extra caution.');
    }

    const sH = summarize(hRows), sA = summarize(aRows);
    const vH = summarize(hRows.filter(r => r.home));
    const vA = summarize(aRows.filter(r => !r.home));

    const h2hMs = recent((o.h2hMatches || []).filter(m =>
      (m.homeTeam.id === H.id && m.awayTeam.id === A.id) || (m.homeTeam.id === A.id && m.awayTeam.id === H.id)), H.id, 10);
    const h2hRows = toRows(h2hMs, H.id);
    const hn = h2hRows.length;
    const h2h = {
      n: hn,
      winsH: h2hRows.filter(r => r.res === 'W').length,
      draws: h2hRows.filter(r => r.res === 'D').length,
      winsA: h2hRows.filter(r => r.res === 'L').length,
      gfH: hn ? h2hRows.reduce((s, r) => s + r.gf, 0) / hn : 0,
      gfA: hn ? h2hRows.reduce((s, r) => s + r.ga, 0) / hn : 0,
      btts: hn ? h2hRows.filter(r => r.gf > 0 && r.ga > 0).length / hn : 0,
      rows: h2hRows
    };
    if (!hn) warnings.push('No previous meetings found for these teams, so head-to-head stats are left out.');

    /* expected goals */
    const g = Math.max(0.6, [...hRows, ...aRows].reduce((s, r) => s + r.gf, 0) / (hRows.length + aRows.length));
    const atkH = shrink(mixVenue(sH.gf, vH.gf, vH.n), g, sH.n);
    const defH = shrink(mixVenue(sH.ga, vH.ga, vH.n), g, sH.n);
    const atkA = shrink(mixVenue(sA.gf, vA.gf, vA.n), g, sA.n);
    const defA = shrink(mixVenue(sA.ga, vA.ga, vA.n), g, sA.n);
    let lh = clamp(atkH * defA / g * HOME_BOOST, 0.15, 4);
    let la = clamp(atkA * defH / g * AWAY_DAMP, 0.15, 4);
    const wGoals = Math.min(0.3, 0.06 * hn);
    if (hn) { lh = (1 - wGoals) * lh + wGoals * h2h.gfH; la = (1 - wGoals) * la + wGoals * h2h.gfA; }
    lh = clamp(lh, 0.15, 4); la = clamp(la, 0.15, 4);

    /* scoreline table, calibrated toward typical league scoring */
    const mine = scoreMatrix(lh, la), typ = scoreMatrix(LEAGUE_LH, LEAGUE_LA);
    const mx = mine.map((row, h) => row.map((v, a) => (1 - CAL) * v + CAL * typ[h][a]));
    let best = { p: -1, h: 0, a: 0 };
    for (let h = 0; h <= MAX_GOALS; h++) for (let a = 0; a <= MAX_GOALS; a++) if (mx[h][a] > best.p) best = { p: mx[h][a], h, a };

    /* ---------- score every market ---------- */
    const ctxFor = (fam, key) => {
      const side = key.startsWith('home') || key === 'hcp_h2' || key === 'mg_h13' ? 'home' : key.startsWith('away') || key === 'hcp_a2' || key === 'mg_a13' ? 'away' : '';
      if (fam === 'Total goals' || key === 'mg_m13' || key === 'mg_m24') return [hN + ' matches average ' + f2(sH.gf + sH.ga) + ' goals, ' + aN + ' ' + f2(sA.gf + sA.ga)];
      if (fam === 'Team goals' || fam === 'Handicap' || key === 'mg_h13' || key === 'mg_a13') {
        return side === 'away'
          ? [aN + ' score ' + f2(sA.gf) + ' per match; ' + hN + ' concede ' + f2(sH.ga)]
          : [hN + ' score ' + f2(sH.gf) + ' per match; ' + aN + ' concede ' + f2(sA.ga)];
      }
      if (fam === 'Both teams') return [hN + ' scored in ' + pct(sH.scored) + '% and kept a clean sheet in ' + pct(sH.cs) + '%; ' + aN + ' scored in ' + pct(sA.scored) + '% and kept a clean sheet in ' + pct(sA.cs) + '%'];
      return ['Points per game: ' + hN + ' ' + f2(sH.ppg) + ', ' + aN + ' ' + f2(sA.ppg)];
    };

    const K = PRIOR;
    const thinSample = Math.min(hRows.length, aRows.length);
    const rctx = { hN, aN, home: { all: sH, venue: vH, rows: hRows }, away: { all: sA, venue: vA, rows: aRows }, h2h, model: { lambdaHome: lh, lambdaAway: la }, thin: thinSample };

    // Learned blend weights for a market family, normalised. Head to head only counts as much as there are meetings.
    const blendFor = fam => {
      const w = Object.assign({}, DEFAULT_BLEND, (L.weights && L.weights[fam]) || {});
      const s = w.model + w.stats + w.h2h;
      const ws = w.stats / s, wh = (w.h2h / s) * Math.min(1, hn / 4);
      return { model: 1 - ws - wh, stats: ws, h2h: wh };
    };
    // Learned calibration: shift a chance by how wrong this market (and its family) has been so far.
    const calibrate = (p, key, fam) => {
      const adj = (s, k) => (s && s.n ? (s.n / (s.n + k)) * (s.hits / s.n - s.sumRaw / s.n) : 0);
      const d = clamp(0.5 * adj(L.calib && L.calib[key], 20) + 0.5 * adj(L.famCalib && L.famCalib[fam], 40), -CALIB_CAP, CALIB_CAP);
      return { p: clamp(p + d, 0.01, 0.985), shift: d };
    };
    // Your style: how much you favour this kind of market, and how your bets on it have done.
    const styleScore = m => {
      const S = L.style; if (!S || !S.total) return 0;
      const f = (S.fam && S.fam[m.family]) || { share: 0 };
      const affinity = Math.min(1, f.share / 0.25);
      const k = S.key && S.key[m.key];
      const rel = k && k.nW > 0 ? clamp((((k.winsW + 3 * S.overall) / (k.nW + 3)) - S.overall) * 4, -1, 1) : 0;
      return 0.6 * affinity + 0.4 * rel;
    };

    const markets = catalogue(hN, aN).map(m => {
      let pm = 0;
      let pTyp = 0;   // the same market in a typical league match: what is generic, not about this fixture
      for (let h = 0; h <= MAX_GOALS; h++) for (let a = 0; a <= MAX_GOALS; a++) if (m.test(h, a)) { pm += mx[h][a]; pTyp += typ[h][a]; }
      const sh = hits(hRows, m.test, false);   // home team's recent matches, judged as the home side
      const sa = hits(aRows, m.test, true);    // away team's recent matches, judged as the away side
      const sx = hits(h2hRows, m.test, false); // meetings, from the home team's side
      const sampleRate = (sh.w + sa.w + K * pm) / (sh.tot + sa.tot + K);
      const h2hRate = hn ? (sx.c + K * pm) / (sx.n + K) : pm;
      const bw = blendFor(m.family);
      const pRaw = clamp(bw.model * pm + bw.stats * sampleRate + bw.h2h * h2hRate, 0.01, 0.985);
      const cal = calibrate(pRaw, m.key, m.family);
      const p = cal.p;

      const samples = [{ who: hN, role: 'as the home side', ...sh }, { who: aN, role: 'as the away side', ...sa }];
      if (hn >= 3) samples.push({ who: 'meetings', role: 'head to head', ...sx });
      const backing = samples.filter(s => s.c / s.n >= 0.5).length;
      const support = backing / samples.length;

      const bookOdds = Number(odds[m.key]) || 0;
      const priced = bookOdds || ((oddsLoaded && !allowFair) ? 0 : 1 / p);
      const mk = {
        ...m, test: undefined, pTyp, p, pRaw, calibShift: cal.shift, pModel: pm, pStats: sampleRate, pH2H: h2hRate, hn, blend: bw,
        fair: 1 / p, odds: bookOdds || null, edge: bookOdds ? p * bookOdds - 1 : null,
        inWindow: priced > 0 && priced >= win.min && priced <= win.max,
        priceSource: bookOdds ? 'bookmaker' : (oddsLoaded && !allowFair ? 'none' : 'fair'),
        stats: { home: { c: sh.c, n: sh.n }, away: { c: sa.c, n: sa.n }, h2h: { c: sx.c, n: sx.n } },
        samples, support, ctx: ctxFor(m.family, m.key)
      };
      const rr = Rules ? Rules.apply(mk, rctx, L.rules) : { mult: 1, fired: [] };
      mk.rulesFired = rr.fired; mk.ruleMult = rr.mult;
      mk.styleScore = styleScore(mk); mk.styleMult = 1 + STYLE_W * mk.styleScore;
      mk.strength = p * (0.8 + 0.2 * support) * mk.styleMult * mk.ruleMult;
      return mk;
    });

    /* ---------- shortlist ---------- */
    const thin = Math.min(hRows.length, aRows.length);
    const grade = m => {
      let gr = m.p >= 0.70 && m.support >= 0.75 ? 'High' : m.p >= 0.58 && m.support >= 0.5 ? 'Medium' : 'Low';
      if (thin < 5 && gr === 'High') gr = 'Medium';
      if (thin < 3) gr = 'Low';
      return gr;
    };
    const explain = m => {
      const pro = [], con = [];
      m.samples.forEach(s => {
        const line = 'Landed in ' + s.c + ' of ' + s.n + ' ' + (s.who === 'meetings' ? 'previous meetings' : s.who + ' recent matches, ' + s.role);
        (s.c / s.n >= 0.5 ? pro : con).push(line);
      });
      pro.push('Goals model: ' + pct(m.pModel) + '% from expected goals ' + f2(lh) + ' to ' + f2(la));
      m.ctx.forEach(t => pro.push(t));
      m.rulesFired.forEach(f => { const r = Rules && Rules.RULES.find(x => x.id === f.id); (f.delta > 0 ? pro : con).push('Rule ' + (f.delta > 0 ? 'supports' : 'warns') + ': ' + (r ? r.text : f.id)); });
      if (m.styleScore >= 0.5) pro.push('A market you favour: ' + Math.round(m.styleScore * 100) + '% style fit from your past bets');
      if (Math.abs(m.calibShift) >= 0.02) (m.calibShift > 0 ? pro : con).push('Learned from past results: this market has run ' + (m.calibShift > 0 ? 'better' : 'worse') + ' than the model said (' + (m.calibShift > 0 ? '+' : '') + Math.round(m.calibShift * 100) + ' points)');
      if (thin < 5) con.push('Small sample: only ' + thin + ' recent matches for one team');
      return { pro, con };
    };
    markets.forEach(m => { m.confidence = grade(m); const e = explain(m); m.pro = e.pro; m.con = e.con; });

    const candidates = markets.filter(m => m.inWindow).sort((x, y) => y.strength - x.strength);
    const picks = []; const perFamily = {};
    candidates.forEach(m => {
      if (picks.length >= 6) return;
      if ((perFamily[m.family] || 0) >= 2) return;
      perFamily[m.family] = (perFamily[m.family] || 0) + 1; picks.push(m);
    });
    // Your selection rules and the bet builder (see slip.js). The slip decides main, others and builder.
    let slip = null;
    if (Slip && markets.length) {
      const tests = {}; catalogue(hN, aN).forEach(c => { tests[c.key] = c.test; });
      try { slip = Slip.refine({ markets, candidates, matrix: mx, tests, builderCalib: L.builder || null }); } catch (err) { slip = null; }
    }
    if (slip) { picks.length = 0; if (slip.main) picks.push(slip.main, ...slip.others); }
    const pick = picks[0] || null;
    const cover = markets.filter(m => m.family === 'Double chance').sort((x, y) => y.p - x.p)[0];
    if (!pick) warnings.push(oddsLoaded && !allowFair
      ? 'No market with a bookmaker price falls between ' + win.min.toFixed(2) + ' and ' + win.max.toFixed(2) + '. Widen the odds window, or tick the box to include markets without a bookmaker price.'
      : 'No market has fair odds between ' + win.min.toFixed(2) + ' and ' + win.max.toFixed(2) + ' for this match. Widen the odds window to see more.');

    /* ---------- compare and contrast ---------- */
    const row = (label, hv, av, fmt, thr, higherIsBetter) => {
      const d = (hv - av) * (higherIsBetter ? 1 : -1);
      return { label, home: fmt(hv), away: fmt(av), edge: d > thr ? 'home' : d < -thr ? 'away' : 'even' };
    };
    const fp = x => pct(x) + '%';
    const table = [
      { label: 'Record (W-D-L)', home: sH.W + '-' + sH.D + '-' + sH.L, away: sA.W + '-' + sA.D + '-' + sA.L,
        edge: sH.W - sH.L > sA.W - sA.L ? 'home' : sH.W - sH.L < sA.W - sA.L ? 'away' : 'even' },
      row('Points per game', sH.ppg, sA.ppg, f2, 0.2, true),
      row('Goals scored per match', sH.gf, sA.gf, f2, 0.15, true),
      row('Goals conceded per match', sH.ga, sA.ga, f2, 0.15, false),
      row('Scored in', sH.scored, sA.scored, fp, 0.1, true),
      row('Clean sheets', sH.cs, sA.cs, fp, 0.1, true),
      row('Both teams scored', sH.btts, sA.btts, fp, 1, true),
      row('Over 2.5 goals', sH.over25, sA.over25, fp, 1, true)
    ];
    if (vH.n >= 2 && vA.n >= 2) table.splice(2, 0, row(hN + ' home / ' + aN + ' away (PPG)', vH.ppg, vA.ppg, f2, 0.25, true));

    const byKey = k => markets.find(m => m.key === k).p;
    const bestValue = candidates.filter(m => m.odds && m.confidence !== 'Low').sort((x, y) => y.edge - x.edge)[0] || null;
    return {
      n, window: win, warnings,
      home: { id: H.id, name: hN, rows: hRows, all: sH, venue: vH },
      away: { id: A.id, name: aN, rows: aRows, all: sA, venue: vA },
      h2h,
      model: { lambdaHome: lh, lambdaAway: la, avgGoals: g, scoreline: best.h + '-' + best.a, scorelineP: best.p },
      probs: { home: byKey('1'), draw: byKey('X'), away: byKey('2') },
      learned: { weights: L.weights || null, styleBets: (L.style && L.style.total) || 0, calibMarkets: L.calib ? Object.keys(L.calib).length : 0 },
      markets, candidates, picks, pick, cover, slip, bestValue, oddsLoaded, pricedCount: markets.filter(m => m.odds).length, table
    };
  }

  const api = { analyze, recent, toRows, summarize, scoreMatrix, catalogue, DEFAULT_WINDOW, DEFAULT_BLEND };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.Engine = api;
})(typeof window !== 'undefined' ? window : globalThis);
