/* Footix odds helpers for OddsPapi (https://api.oddspapi.io/v4). Pure functions, no network.
 *
 * What the documentation tells us, and what this file relies on:
 *   GET /v4/tournaments?sportId=10        -> [{ tournamentId, tournamentName, categoryName, ... }]
 *   GET /v4/odds-by-tournaments?bookmaker=pinnacle&tournamentIds=17,8
 *       -> [{ fixtureId, participant1Id, participant2Id, startTime, bookmakerOdds: {
 *             pinnacle: { markets: { "101": { outcomes: { "101": { players: { "0": { price, active } } } } } } } } }]
 *
 * Two gaps in what we know:
 *  1. MARKET IDS. Prices come under numeric ids. The sample shows market 101 with outcomes
 *     101/102/103 labelled home/draw/away, so that one is the match result. The other ids are not
 *     named in the documentation we have. Add them to MARKETS below as they are identified. The
 *     page lists every id it finds, with prices, so the missing ones can be read off a real response.
 *  2. TEAM NAMES. Fixtures carry OddsPapi team ids, not names. So a fixture is matched by kickoff
 *     time, and you confirm it once. Footix then remembers the team ids.
 *
 * Works in the browser (window.Odds) and in Node (require('./odds.js')).
 */
(function (root) {
  'use strict';

  // OddsPapi market id -> { outcome id -> Footix market key }. Keys match engine.js.
  const MARKETS = {
    '101': { name: 'Match result (1X2)', outcomes: { '101': '1', '102': 'X', '103': '2' } }
    // Add more as they are identified, for example:
    // '1010': { name: 'Total goals 2.5', outcomes: { '1010': 'tot_o2.5', '1011': 'tot_u2.5' } },
  };

  const WINDOW_MIN = 30; // minutes either side of kickoff when looking for the same match

  const strip = s => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()
    .replace(/[^a-z0-9 ]/g, ' ').replace(/\b(fc|afc|cf|the)\b/g, ' ').replace(/\s+/g, ' ').trim();

  /** Find the OddsPapi tournament for a football-data competition by name (and country when needed). */
  function pickTournament(list, comp) {
    const name = strip(comp.name), area = strip(comp.area && comp.area.name);
    const exact = (list || []).filter(t => strip(t.tournamentName) === name);
    if (exact.length === 1) return exact[0];
    const byArea = exact.filter(t => strip(t.categoryName) === area);
    return byArea.length === 1 ? byArea[0] : null;
  }

  /** Options for a picker: same-country tournaments first, else all. */
  function tournamentOptions(list, comp) {
    const area = strip(comp.area && comp.area.name);
    const same = (list || []).filter(t => strip(t.categoryName) === area);
    return (same.length ? same : (list || [])).slice().sort((a, b) => String(a.tournamentName).localeCompare(b.tournamentName));
  }

  /** Match a football-data fixture to an OddsPapi fixture. Only auto-matches when team ids are already known. */
  function resolve(f, fixtures, teamMap) {
    const t0 = Date.parse(f.utcDate);
    const cands = (fixtures || [])
      .filter(x => x && x.startTime && Math.abs(Date.parse(x.startTime) - t0) <= WINDOW_MIN * 60000)
      .sort((a, b) => Math.abs(Date.parse(a.startTime) - t0) - Math.abs(Date.parse(b.startTime) - t0));
    const known = cands.find(c => teamMap && teamMap[c.participant1Id] === f.homeTeam.id && teamMap[c.participant2Id] === f.awayTeam.id);
    if (known) return { status: 'matched', fixture: known, how: 'saved team ids' };
    return { status: 'choose', candidates: cands };
  }

  /** Remember which OddsPapi team ids are which football-data teams. Participant 1 is the home side. */
  function learn(teamMap, f, fixture) {
    const m = Object.assign({}, teamMap);
    m[fixture.participant1Id] = f.homeTeam.id;
    m[fixture.participant2Id] = f.awayTeam.id;
    return m;
  }

  /** Pull prices for one bookmaker out of a fixture. Unknown market ids are returned so they can be identified. */
  function prices(fixture, bookmaker) {
    const bk = fixture && fixture.bookmakerOdds && fixture.bookmakerOdds[bookmaker];
    if (!bk) return { found: false, prices: {}, markets: [] };
    const out = {}, markets = [];
    Object.keys(bk.markets || {}).forEach(mid => {
      const map = MARKETS[mid], outs = [];
      const outcomes = (bk.markets[mid] && bk.markets[mid].outcomes) || {};
      Object.keys(outcomes).forEach(oid => {
        const players = outcomes[oid] && outcomes[oid].players || {};
        const pl = players['0'] || players[Object.keys(players)[0]];
        if (!pl) return;
        const price = Number(pl.price), active = pl.active !== false && price > 1;
        outs.push({ outcomeId: oid, price, active, label: pl.bookmakerOutcomeId || '' });
        if (map && map.outcomes[oid] && active) out[map.outcomes[oid]] = price;
      });
      markets.push({ marketId: mid, mapped: Boolean(map), name: map ? map.name : '', outcomes: outs });
    });
    return { found: true, active: bk.bookmakerIsActive !== false, prices: out, markets, updated: fixture.updatedAt || null };
  }

  /** Safety check: does the bookmaker's 1X2 look like the engine's? A big gap means a wrong match or flipped sides. */
  function sanity(p, probs) {
    if (!(p['1'] && p['X'] && p['2'])) return { ok: true, checked: false, maxDiff: 0 };
    const raw = { home: 1 / p['1'], draw: 1 / p['X'], away: 1 / p['2'] };
    const sum = raw.home + raw.draw + raw.away;
    const diff = Math.max(Math.abs(raw.home / sum - probs.home), Math.abs(raw.draw / sum - probs.draw), Math.abs(raw.away / sum - probs.away));
    return { ok: diff <= 0.25, checked: true, maxDiff: diff, margin: sum - 1 };
  }

  const api = { MARKETS, WINDOW_MIN, pickTournament, tournamentOptions, resolve, learn, prices, sanity };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.Odds = api;
})(typeof window !== 'undefined' ? window : globalThis);
