/* Footix slip: turns the engine's markets into what you actually bet.
 *
 *   main     the strongest option for the match
 *   others   a few more options, used later to build parlays across matches
 *   builder  a same-game bet builder of 2-3 picks worth about 2.0 odds, made by line manipulation
 *
 * YOUR RULES (edit the numbers in CFG, nothing else needs to change)
 *   - Team multigoals: home or away, never both.
 *   - A team to score (Over 0.5): home or away, never both.
 *   - GG only when overly certain.
 *   - More options means no options: main plus at most 3 others, one per market family, none that contradict each other.
 *
 * BET BUILDERS (same match, 2-3 picks)
 *   The search uses EVERY market the engine prices: results, double chance, totals, team goals (overs and unders),
 *   both teams yes/no, combos, handicaps and multigoals. Nothing is hard-wired to a few markets.
 *   1. CANDIDATES  markets with a usable chance (CFG.builder.legMin to legMax), ranked by strength, which already
 *                  includes the stats (recent form, head to head, how many samples back it), what was learned from
 *                  past results, your style and the reasoning rules. Variety is kept: no more than a few per angle.
 *   2. PAIRS       two legs only go together if they add something: not the same angle (two goal totals, two
 *                  results), not one implying the other (1 and 1X, Over 2.5 and Over 1.5), not near-contradictory.
 *                  Your rules apply: one team to score, one team multigoal, GG only when overly certain.
 *   3. PRICE       the joint chance comes from the scoreline table (so correlation is handled), adjusted by what the
 *                  stats and learning added to each leg, and by how past builders actually landed.
 *   4. LINE MANIPULATION  a leg can be a tighter line than one the engine is already certain about
 *                  (Under 3.5 certain, so Under 2.5 for a better price). Those legs are marked.
 *   5. VARIETY     three builders at different prices (safer, main about 2.0, bolder), each built from different legs.
 *   Odds are fair odds (1 / chance). A bookmaker's bet-builder price will be lower because of its margin.
 *
 * Pure functions. Works in Node (require) and in the browser (window.Slip).
 */
(function (root) {
  'use strict';

  const CFG = {
    maxOthers: 3,
    onePerFamily: true,
    ggMinChance: 0.80, ggMinSupport: 0.66,            // "overly certain"
    contradictionRatio: 0.35,                         // drop an option that almost never happens together with one already chosen
    builder: {
      certain: 0.70,                                  // a line counts as certain from here (used to show tightened lines)
      legMin: 0.52, legMax: 0.93,                     // chance a leg may have: below is too risky, above adds nothing
      poolSize: 18, perAngle: 6,                      // candidate legs kept, and at most this many per angle (result, goals, home, away, btts)
      minTogether: 0.50,                              // two legs must happen together at least this share of the time of the rarer one
      redundant: 0.93,                                // above this share one leg basically implies the other
      minEvidence: 0.45,                              // average hit rate of the leg in the real samples (recent matches, head to head); below this the stats argue against it
      minLegs: 2, maxLegs: 3,
      variants: [                                     // fair joint odds wanted for each builder
        { id: 'main', label: 'Main builder', target: 2.0, min: 1.80, max: 2.30 },
        { id: 'safer', label: 'Safer', target: 1.65, min: 1.45, max: 1.79 },
        { id: 'bolder', label: 'Bolder', target: 2.7, min: 2.31, max: 3.40 }
      ]
    }
  };

  // Lines from loose to tight, used to show line manipulation.
  const LADDERS = [
    ['home_o0.5', 'home_o1.5', 'home_o2.5'], ['away_o0.5', 'away_o1.5', 'away_o2.5'],
    ['home_u2.5', 'home_u1.5'], ['away_u2.5', 'away_u1.5'],
    ['tot_u4.5', 'tot_u3.5', 'tot_u2.5'], ['tot_o1.5', 'tot_o2.5', 'tot_o3.5'],
    ['1X', '1'], ['X2', '2']
  ];
  // The angle of a market: two legs on the same angle do not go in one builder.
  const anglesOf = m => {
    const k = m.key;
    if (/^tot_|^mg_m/.test(k)) return ['goals'];
    if (/^home_|^mg_h/.test(k)) return ['home'];
    if (/^away_|^mg_a/.test(k)) return ['away'];
    if (k === 'gg' || k === 'ng') return ['btts'];
    if (m.family === 'Combo') return ['result', 'goals'];
    return ['result'];                                // result, double chance, handicap
  };

  // How often the market really landed in the samples behind it (each team's recent matches, head to head when 2+ meetings).
  const evidence = m => { const xs = m.stats ? [m.stats.home, m.stats.away, m.stats.h2h].filter(x => x && x.n >= (x === m.stats.h2h ? 2 : 1)) : []; return xs.length ? xs.reduce((s, x) => s + x.c / x.n, 0) / xs.length : m.p; };
  // How far the engine's chance is above a typical league match: what it knows about THIS fixture.
  const lift = m => Math.max(0, m.p - (m.pTyp == null ? m.p : m.pTyp));

  const merge = (a, b) => { const o = Object.assign({}, a); Object.keys(b || {}).forEach(k => { o[k] = b[k] && typeof b[k] === 'object' && !Array.isArray(b[k]) ? merge(a[k] || {}, b[k]) : b[k]; }); return o; };
  const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));

  function refine(inp, over) {
    const cfg = merge(CFG, over);
    const markets = inp.markets, byKey = new Map(markets.map(m => [m.key, m]));
    const mx = inp.matrix, tests = inp.tests || {};

    const jointP = keys => {
      let s = 0;
      for (let h = 0; h < mx.length; h++) for (let a = 0; a < mx[h].length; a++) if (keys.every(k => tests[k] && tests[k](h, a))) s += mx[h][a];
      return s;
    };

    /* ----- main and other options ----- */
    const dropped = [];
    let pool = (inp.candidates || []).filter(m => {
      if (m.key === 'gg' && !(m.p >= cfg.ggMinChance && m.support >= cfg.ggMinSupport)) { dropped.push({ key: m.key, label: m.label, reason: 'GG only when overly certain' }); return false; }
      return true;
    });
    [['home_o0.5', 'away_o0.5', 'A team to score: home or away, not both'], ['mg_h13', 'mg_a13', 'Team multigoals: home or away, not both']].forEach(([a, b, why]) => {
      const A = pool.find(m => m.key === a), B = pool.find(m => m.key === b);
      if (A && B) { const lose = A.strength >= B.strength ? B : A; pool = pool.filter(m => m !== lose); dropped.push({ key: lose.key, label: lose.label, reason: why }); }
    });
    const chosen = [], fams = new Set();
    for (const m of pool) {
      if (chosen.length >= 1 + cfg.maxOthers) break;
      if (cfg.onePerFamily && fams.has(m.family)) continue;
      const clash = chosen.find(c => jointP([c.key, m.key]) < cfg.contradictionRatio * Math.min(c.p, m.p));
      if (clash) { dropped.push({ key: m.key, label: m.label, reason: 'Rarely happens together with ' + clash.label }); continue; }
      chosen.push(m); fams.add(m.family);
    }

    /* ----- bet builders: search every market ----- */
    const b = cfg.builder;
    const bc = inp.builderCalib;
    const builderFactor = bc && bc.n >= 10 && bc.sumP > 0 ? clamp((bc.hits + 8) / (bc.sumP + 8), 0.70, 1.15) : 1;

    // candidate legs, ranked by strength, with variety across angles
    const usable = markets.filter(m => m.p >= b.legMin && m.p <= b.legMax && evidence(m) >= b.minEvidence && !(m.key === 'gg' && !(m.p >= cfg.ggMinChance && m.support >= cfg.ggMinSupport)))
      .sort((x, y) => y.strength - x.strength);
    const perAngle = {}, cand = [];
    usable.forEach(m => {
      if (cand.length >= b.poolSize) return;
      const ang = anglesOf(m)[0]; if ((perAngle[ang] || 0) >= b.perAngle) return;
      perAngle[ang] = (perAngle[ang] || 0) + 1; cand.push(m);
    });

    // which pairs may sit together
    const ruleClash = (x, y) => (x.key === 'home_o0.5' && y.key === 'away_o0.5') || (x.key === 'away_o0.5' && y.key === 'home_o0.5') ||
      (x.key === 'mg_h13' && y.key === 'mg_a13') || (x.key === 'mg_a13' && y.key === 'mg_h13');
    const pairOk = new Map();
    const okPair = (x, y) => {
      const id = x.key + '|' + y.key; if (pairOk.has(id)) return pairOk.get(id);
      let ok = !ruleClash(x, y) && !anglesOf(x).some(t => anglesOf(y).includes(t));
      if (ok) { const j = jointP([x.key, y.key]), lo = Math.min(x.p, y.p); ok = j <= b.redundant * lo && j >= b.minTogether * lo; }
      pairOk.set(id, ok); pairOk.set(y.key + '|' + x.key, ok); return ok;
    };

    // price every valid combination of 2-3 legs
    const combos = [];
    const stats = m => m.stats ? [m.stats.home, m.stats.away, m.stats.h2h] : [];
    const consider = legs => {
      const keys = legs.map(l => l.key);
      let adj = 1; legs.forEach(l => { if (l.pModel > 0.01) adj *= l.p / l.pModel; });
      const joint = clamp(jointP(keys) * clamp(adj, 0.75, 1.25) * builderFactor, 0.01, Math.min(...legs.map(l => l.p)));
      const fair = 1 / joint;
      const minLeg = Math.min(...legs.map(l => l.p)), avgS = legs.reduce((s, l) => s + l.strength, 0) / legs.length;
      const angles = new Set([].concat(...legs.map(anglesOf))).size;
      const evid = legs.reduce((s, l) => s + evidence(l), 0) / legs.length;
      const lift = legs.reduce((s, l) => s + Math.max(0, l.p - (l.pTyp == null ? l.p : l.pTyp)), 0) / legs.length;   // how far the engine's view of this match is above a generic match
      const generic = legs.filter(l => l.p - (l.pTyp == null ? l.p : l.pTyp) < 0.03).length;   // legs that say nothing specific about this match
      combos.push({ legs, keys, joint, fair, minLeg, avgS, angles, evid, lift, generic });
    };
    for (let i = 0; i < cand.length; i++) for (let j = i + 1; j < cand.length; j++) {
      if (!okPair(cand[i], cand[j])) continue;
      consider([cand[i], cand[j]]);
      if (b.maxLegs >= 3) for (let k = j + 1; k < cand.length; k++) if (okPair(cand[i], cand[k]) && okPair(cand[j], cand[k])) consider([cand[i], cand[j], cand[k]]);
    }

    const tightenedFrom = m => {
      const lad = LADDERS.find(l => l.includes(m.key)); if (!lad) return null;
      const idx = lad.indexOf(m.key);
      for (let i = idx - 1; i >= 0; i--) { const r = byKey.get(lad[i]); if (r && r.p >= b.certain) return r; }
      return null;
    };
    const describe = (c, v) => {
      const legs = c.legs.map(l => {
        const from = tightenedFrom(l);
        return { key: l.key, label: l.label, family: l.family, p: l.p, fair: 1 / l.p, support: l.support, confidence: l.confidence, stats: l.stats,
          tightened: Boolean(from), from: from ? { key: from.key, label: from.label, p: from.p } : null };
      });
      return { id: v.id, label: v.label, legs, p: c.joint, fair: c.fair, summary: legs.map(l => l.label).join(' + '),
        manipulation: legs.filter(l => l.tightened).map(l => l.from.label + ' (' + Math.round(l.from.p * 100) + '%) tightened to ' + l.label + ' (' + Math.round(l.p * 100) + '%)') };
    };
    const tightBonus = c => c.legs.reduce((s, l) => s + (tightenedFrom(l) && l.support >= 0.5 ? 0.03 : 0), 0);

    const builders = [], used = [], famUsed = new Set();   // famUsed: families already in an earlier builder, so the three builders look different
    b.variants.forEach(v => {
      let best = null;
      combos.forEach(c => {
        if (c.fair < v.min || c.fair > v.max) return;
        if (used.some(u => u.keys.filter(k => c.keys.includes(k)).length >= 2)) return;     // a different builder, not a variation of one already shown
        const score = 0.4 * c.minLeg + 0.4 * c.avgS + 0.5 * c.evid + 1.0 * c.lift - 0.06 * c.generic - 0.04 * c.legs.filter(l => famUsed.has(l.family)).length - 1.5 * Math.abs(Math.log(c.fair / v.target)) + 0.04 * c.angles - 0.02 * c.legs.length + tightBonus(c);
        if (!best || score > best.score) best = { c, score };
      });
      if (best) { used.push(best.c); best.c.legs.forEach(l => famUsed.add(l.family)); builders.push(describe(best.c, v)); }
    });
    const builder = builders[0] && builders[0].id === 'main' ? builders[0] : null;
    const builderNote = builder ? '' : (cand.length < 2 ? 'Not enough usable markets in this match to build from.' : 'No combination of 2-3 picks lands near ' + b.variants[0].target.toFixed(2) + ' odds in this match.');
    return { main: chosen[0] || null, others: chosen.slice(1), builder, builders, builderNote, builderFactor, dropped, cfg: { builder: b, ggMinChance: cfg.ggMinChance } };
  }

  const api = { CFG, LADDERS, anglesOf, evidence, lift, refine };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.Slip = api;
})(typeof window !== 'undefined' ? window : globalThis);
