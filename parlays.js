/* Footix parlays: builds 2-3 game parlays across a day's matches.
 *
 * Why this exists: long tickets lose. Every extra game multiplies the chance of a miss, so parlays here
 * are SHORT (2-3 games, never more) and priced at 2-3 odds.
 *
 *   1. LEGS     each analysed match offers a handful of legs, taken from every market the engine prices, not just
 *               its main pick. A leg needs a usable chance, stats that back it (recent form, head to head), and
 *               it must obey your rules (GG only when overly certain). One leg per game.
 *   2. PRICE    games are independent, so a parlay's chance is the product of its legs. Bookmakers pay a bit less
 *               than fair odds on every leg (CFG.margin), so the 2-3 window is checked against that estimate.
 *   3. PICK     every 2-3 game combination is scored on how strong and well-evidenced its legs are, how close it
 *               is to the price slot, and how varied it is (different markets, different leagues).
 *   4. SLOTS    up to three parlays (steady, standard, stretch) built from DIFFERENT games, so one bad game
 *               cannot sink every ticket.
 *
 * fromMain() is the mode the app uses: it groups each game's MAIN pick into parlays instead of searching for new picks.
 * Works in Node (require) and in the browser (window.Parlays). Needs slip.js for the shared stats helpers.
 */
(function (root) {
  'use strict';
  const Slip = root.Slip || (typeof require === 'function' ? require('./slip.js') : null);

  const CFG = {
    minLegs: 2, maxLegs: 3,
    legMin: 0.60, legMax: 0.93,       // chance a leg may have
    minEvidence: 0.50,                // average real hit rate behind the leg
    perMatch: 6, perAngle: 3,         // legs kept per game, and per angle (result, goals, home, away, btts) within a game
    legPenalty: 0.20,                 // fewer games is better at the same price: every extra game is another way to lose
    margin: 0.05,                     // assumed bookmaker margin per leg, so estimated odds = fair odds x (1 - margin) per leg
    ggMinChance: 0.80, ggMinSupport: 0.66,
    slots: [
      { id: 'steady', label: 'Steady', target: 2.2, min: 2.0, max: 2.5 },
      { id: 'standard', label: 'Standard', target: 2.6, min: 2.4, max: 2.8 },
      { id: 'stretch', label: 'Stretch', target: 2.9, min: 2.6, max: 3.0 }
    ]
  };
  const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));
  const merge = (a, b) => { const o = Object.assign({}, a); Object.keys(b || {}).forEach(k => { o[k] = b[k]; }); return o; };

  // how good a leg is: its chance, the strength the engine gave it, real hit rate, and how specific it is to this fixture
  const quality = m => 0.4 * m.p + 0.4 * m.strength + 0.5 * Slip.evidence(m) + 1.0 * Slip.lift(m) - (Slip.lift(m) < 0.03 ? 0.06 : 0);

  /** legsFor(game) -> candidate legs for one analysed match. */
  function legsFor(g, cfg) {
    const ok = g.markets.filter(m => m.p >= cfg.legMin && m.p <= cfg.legMax && Slip.evidence(m) >= cfg.minEvidence &&
      !(m.key === 'gg' && !(m.p >= cfg.ggMinChance && m.support >= cfg.ggMinSupport)));
    ok.sort((x, y) => quality(y) - quality(x));
    const per = {}, out = [];
    ok.forEach(m => {
      if (out.length >= cfg.perMatch) return;
      const ang = Slip.anglesOf(m)[0]; if ((per[ang] || 0) >= cfg.perAngle) return;
      per[ang] = (per[ang] || 0) + 1; out.push({ game: g, m, q: quality(m), angle: ang });
    });
    return out;
  }

  /**
   * build(games, overrides). games: [{ id, home, away, kickoff, comp, markets }] where markets are the engine's
   * markets for that game. Returns { parlays, notes, usable } with parlays [{ slot, label, legs, p, fair, est }].
   */
  function buildTier(games, over) {
    const cfg = merge(CFG, over);
    const pool = games.map(g => ({ g, legs: legsFor(g, cfg) })).filter(x => x.legs.length);
    const notes = [];
    if (pool.length < cfg.minLegs) return { parlays: [], usable: pool.length, notes: ['Only ' + pool.length + ' game' + (pool.length === 1 ? '' : 's') + ' with a strong enough pick. Not enough to build a parlay from.'] };

    // price every combination of 2-3 different games, one leg each
    const combos = [];
    const consider = legs => {
      const p = legs.reduce((s, l) => s * l.m.p, 1), fair = 1 / p, est = legs.reduce((s, l) => s * (1 / l.m.p) * (1 - cfg.margin), 1);
      if (est < cfg.slots[0].min - 1e-9 || est > cfg.slots[cfg.slots.length - 1].max + 1e-9) return;
      const fams = new Set(legs.map(l => l.m.family)).size, comps = new Set(legs.map(l => l.game.comp)).size;
      combos.push({ legs: legs.slice(), p, fair, est, minP: Math.min(...legs.map(l => l.m.p)), q: legs.reduce((s, l) => s + l.q, 0) / legs.length, fams, comps, games: legs.map(l => l.game.id) });
    };
    const walk = (start, chosen) => {
      if (chosen.length >= cfg.minLegs) consider(chosen);
      if (chosen.length >= cfg.maxLegs) return;
      for (let i = start; i < pool.length; i++) pool[i].legs.forEach(l => { chosen.push(l); walk(i + 1, chosen); chosen.pop(); });
    };
    walk(0, []);
    if (!combos.length) return { parlays: [], usable: pool.length, notes: ['No combination of 2-3 games lands between ' + cfg.slots[0].min.toFixed(1) + ' and ' + cfg.slots[cfg.slots.length - 1].max.toFixed(1) + ' odds with these games.'] };

    const picked = [], usedGames = new Set(), famUsed = new Set();
    cfg.slots.forEach(slot => {
      let best = null;
      combos.forEach(c => {
        if (c.est < slot.min || c.est > slot.max) return;
        if (c.games.some(id => usedGames.has(id))) return;                       // different games in every parlay
        const sameFam = c.legs.length - c.fams, repeat = c.legs.filter(l => famUsed.has(l.m.family)).length;
        const score = 0.5 * c.q + 0.4 * c.minP - 1.2 * Math.abs(Math.log(c.est / slot.target)) - cfg.legPenalty * c.legs.length
          - 0.05 * sameFam - 0.03 * repeat + 0.02 * (c.comps - 1);
        if (!best || score > best.score) best = { c, score };
      });
      if (best) {
        best.c.games.forEach(id => usedGames.add(id)); best.c.legs.forEach(l => famUsed.add(l.m.family));
        picked.push({ slot: slot.id, label: slot.label, p: best.c.p, fair: best.c.fair, est: best.c.est,
          legs: best.c.legs.map(l => ({ gameId: l.game.id, home: l.game.home, away: l.game.away, kickoff: l.game.kickoff, comp: l.game.comp,
            key: l.m.key, label: l.m.label, family: l.m.family, p: l.m.p, support: l.m.support, stats: l.m.stats })) });
      }
    });
    if (picked.length < cfg.slots.length) notes.push(picked.length ? 'Only ' + picked.length + ' parlay' + (picked.length === 1 ? '' : 's') + ' could be built from different games. More games on the slate means more parlays.' : 'No parlay could be built from these games.');
    return { parlays: picked, usable: pool.length, notes };
  }

  /**
   * Tries the normal limits first. If nothing fits (a small slate, few strong picks), it tries looser limits and says so,
   * instead of coming back empty. Parlays are never longer than 3 games either way.
   */
  function build(games, over) {
    const first = buildTier(games, over);
    if (first.parlays.length || first.usable < 2) return first;
    const loose = buildTier(games, merge({ legMin: 0.56, minEvidence: 0.40,
      slots: [{ id: 'standard', label: 'Standard (looser limits)', target: 2.4, min: 1.9, max: 3.3 }] }, over && over.looseOver));
    if (!loose.parlays.length) return first;
    loose.relaxed = true;
    loose.notes = ['Nothing fit the normal limits with these games, so this parlay uses looser ones (weaker picks allowed, price 1.9 to 3.3). Treat it as a lower-confidence option.'];
    return loose;
  }

  /**
   * fromMain(games, overrides): TWO-game parlays priced about 2.0 (est odds between min and max), built from each game's
   * shortlist: its main pick (the one the Compare tab leads with) plus the other options under it. One leg per game, each game
   * used once. Main picks are preferred, but two strong main picks only price at about 1.6, so a game's next option is used
   * when that is what brings the pair up to 2.0. The pair with the best chance of landing is the "steady" one (free tier).
   * games: [{ id, home, away, kickoff, comp, main, options }] where main/options are the engine's markets for that game.
   */
  const MAIN = { legMin: 0.60, min: 1.8, max: 2.3, target: 2.0, margin: 0.05, minLegs: 2, maxLegs: 2 };
  const ev = m => { try { return Slip.evidence(m); } catch (e) { return 0.5; } };
  const legOf = (g, m) => ({ gameId: g.id, home: g.home, away: g.away, kickoff: g.kickoff, comp: g.comp,
    key: m.key, label: m.label, family: m.family, p: m.p, support: m.support, stats: m.stats });
  function fromMain(games, over) {
    const cfg = merge(MAIN, over);
    const pool = [], dropped = [];
    games.forEach(g => {
      const opts = (g.options && g.options.length ? g.options : [g.main]).filter(m => m && m.p >= cfg.legMin);
      if (!opts.length) { if (g.main) dropped.push(g); return; }
      pool.push({ g, opts });
    });
    const notes = [];
    if (pool.length < 2) return { parlays: [], usable: pool.length, leftover: pool.map(x => x.g.id), notes: ['Only ' + pool.length + ' game' + (pool.length === 1 ? '' : 's') + ' with a pick strong enough (at least ' + Math.round(cfg.legMin * 100) + '%). A two-game parlay needs two.'] };
    const combos = [];
    for (let i = 0; i < pool.length; i++) for (let j = i + 1; j < pool.length; j++) pool[i].opts.forEach(a => pool[j].opts.forEach(b => {
      const p = a.p * b.p, est = (1 / a.p) * (1 / b.p) * (1 - cfg.margin) * (1 - cfg.margin);
      if (est < cfg.min - 1e-9 || est > cfg.max + 1e-9) return;
      const mains = (a === pool[i].g.main ? 1 : 0) + (b === pool[j].g.main ? 1 : 0);
      combos.push({ c: [{ g: pool[i].g, m: a }, { g: pool[j].g, m: b }], p, est, score: p - 0.3 * Math.abs(Math.log(est / cfg.target)) + 0.1 * (ev(a) + ev(b)) / 2 + 0.02 * mains });
    }));
    const used = new Set(), picked = [];
    for (;;) {
      let best = null;
      combos.forEach(x => { if (x.c.some(l => used.has(l.g.id))) return; if (!best || x.score > best.score) best = x; });
      if (!best) break;
      best.c.forEach(l => used.add(l.g.id)); picked.push(best);
    }
    picked.sort((x, y) => y.p - x.p);
    const parlays = picked.map((x, i) => ({
      slot: i === 0 ? 'steady' : 'parlay' + (i + 1), label: i === 0 ? 'Steady' : 'Parlay ' + (i + 1), free: i === 0, p: x.p, fair: 1 / x.p, est: x.est,
      legs: x.c.map(l => legOf(l.g, l.m))
    }));
    const leftover = pool.filter(x => !used.has(x.g.id)).map(x => x.g.id);
    if (!parlays.length) notes.push('No pair of games lands between ' + cfg.min.toFixed(1) + ' and ' + cfg.max.toFixed(1) + ' odds with these games.');
    else if (leftover.length) notes.push(leftover.length + ' game' + (leftover.length === 1 ? '' : 's') + ' not paired: no partner brings the price into ' + cfg.min.toFixed(1) + ' to ' + cfg.max.toFixed(1) + '.');
    if (dropped.length) notes.push(dropped.length + ' game' + (dropped.length === 1 ? ' has' : 's have') + ' no pick above ' + Math.round(cfg.legMin * 100) + '% and ' + (dropped.length === 1 ? 'was' : 'were') + ' left out.');
    return { parlays, usable: pool.length, leftover, notes };
  }

  /**
   * singles(games, overrides): single picks priced about 2.0 (est odds 1.8 to 2.3, which means a chance of roughly 41% to 53%). For each game
   * it takes the best stat-backed pick in that price window, then keeps the few strongest across different games (default 3).
   * Games in over.exclude (the steady parlay) are skipped when other games can fill the slots. One margin is paid, not two, so a
   * single at 2.0 lands a little more often than a two-game parlay at 2.0.
   */
  const SINGLE = { min: 1.8, max: 2.3, legMin: 0.41, legMax: 0.53, minEvidence: 0.45, perMatch: 6, perAngle: 3, margin: 0.05, count: 3 };
  function singles(games, over) {
    const cfg = merge(merge(CFG, SINGLE), over), skip = new Set((over && over.exclude) || []);
    const best = list => {
      const out = [];
      list.forEach(g => {
        const c = legsFor(g, cfg).filter(l => { const est = (1 / l.m.p) * (1 - cfg.margin); return est >= cfg.min - 1e-9 && est <= cfg.max + 1e-9; });
        c.sort((x, y) => y.q - x.q); if (c.length) out.push(c[0]);
      });
      return out.sort((x, y) => y.q - x.q);
    };
    let legs = best(games.filter(g => !skip.has(g.id)));
    if (legs.length < cfg.count) { const have = new Set(legs.map(l => l.game.id)); legs = legs.concat(best(games.filter(g => skip.has(g.id) && !have.has(g.id)))); }
    legs = legs.slice(0, cfg.count);
    if (!legs.length) return { parlays: [], note: 'No single pick lands between ' + cfg.min.toFixed(1) + ' and ' + cfg.max.toFixed(1) + ' odds with enough stats behind it.' };
    return { parlays: legs.map((l, i) => ({ slot: 'single' + (i + 1), label: 'Single ' + (i + 1), free: false, p: l.m.p, fair: 1 / l.m.p, est: (1 / l.m.p) * (1 - cfg.margin), legs: [legOf(l.game, l.m)] })), note: '' };
  }

  /**
   * bigOdds(games, overrides): ONE longer-priced ticket (default 4 to 9 odds, 2 games, one leg per game). Of every ticket in
   * that price band it takes the one with the best chance of landing, using legs backed by real stats (a lower chance floor than
   * normal parlays, 40%, because a 4+ price cannot be built from 75% legs). It avoids the games in over.exclude (the steady
   * parlay) when enough other games exist. It is a long shot by nature: its chance is shown and is usually well under 25%.
   */
  const BIG = { min: 4, max: 9, target: 6, legMin: 0.40, legMax: 0.93, minEvidence: 0.40, perMatch: 8, perAngle: 4, margin: 0.05, minLegs: 2, maxLegs: 2 };
  function bigOdds(games, over) {
    const cfg = merge(merge(CFG, BIG), over), skip = new Set((over && over.exclude) || []);
    const build = list => list.map(g => ({ g, legs: legsFor(g, cfg) })).filter(x => x.legs.length);
    let pool = build(games.filter(g => !skip.has(g.id)));
    if (pool.length < cfg.minLegs) pool = build(games);
    if (pool.length < cfg.minLegs) return { parlay: null, note: 'Not enough games with stat-backed picks for a big-odds ticket.' };
    let best = null;
    const walk = (start, chosen, est, p) => {
      if (chosen.length >= cfg.minLegs && est >= cfg.min - 1e-9) {
        const ev = chosen.reduce((s, l) => s + Slip.evidence(l.m), 0) / chosen.length;
        const score = p + 0.1 * ev - 0.1 * Math.abs(Math.log(est / cfg.target));
        if (!best || score > best.score) best = { score, c: chosen.slice(), est, p };
      }
      if (chosen.length >= cfg.maxLegs) return;
      for (let i = start; i < pool.length; i++) pool[i].legs.forEach(l => {
        const e = est * (1 / l.m.p) * (1 - cfg.margin);
        if (e > cfg.max + 1e-9) return;                                   // legs only ever raise the price, so stop early
        chosen.push(l); walk(i + 1, chosen, e, p * l.m.p); chosen.pop();
      });
    };
    walk(0, [], 1, 1);
    if (!best) return { parlay: null, note: 'No 2-3 game ticket lands between ' + cfg.min + ' and ' + cfg.max + ' odds with these games.' };
    return { parlay: {
      slot: 'big', label: 'Big odds', free: false, long: true, p: best.p, fair: 1 / best.p, est: best.est,
      legs: best.c.map(l => ({ gameId: l.game.id, home: l.game.home, away: l.game.away, kickoff: l.game.kickoff, comp: l.game.comp,
        key: l.m.key, label: l.m.label, family: l.m.family, p: l.m.p, support: l.m.support, stats: l.m.stats }))
    }, note: '' };
  }

  const api = { CFG, MAIN, BIG, SINGLE, build, fromMain, singles, bigOdds, legsFor, quality };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.Parlays = api;
})(typeof window !== 'undefined' ? window : globalThis);
