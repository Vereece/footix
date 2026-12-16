// Run: node test-engine.js
const E = require('./engine.js');
let fails = 0;
const ok = (c, msg) => { console.log((c ? 'PASS ' : 'FAIL ') + msg); if (!c) fails++; };

let id = 1;
const T = (i, name) => ({ id: i, name, shortName: name });
const day = k => new Date(Date.UTC(2026, 9, 1 + k)).toISOString();
const M = (h, a, hg, ag, k) => ({ id: id++, status: 'FINISHED', utcDate: day(k), homeTeam: h, awayTeam: a, score: { fullTime: { home: hg, away: ag } } });

const strong = T(1, 'Strong'), weak = T(2, 'Weak'), mid = T(3, 'Mid'), o = T(9, 'Other');
const sm = [], wm = [];
for (let k = 0; k < 10; k++) { sm.push(k % 2 ? M(strong, o, 3, 0, k) : M(o, strong, 1, 2, k)); wm.push(k % 2 ? M(weak, o, 0, 2, k) : M(o, weak, 3, 0, k)); }
const h2h = [M(strong, weak, 2, 0, -50), M(weak, strong, 0, 1, -100), M(strong, weak, 3, 1, -150)];
const base = { homeTeam: strong, awayTeam: weak, homeMatches: sm, awayMatches: wm, h2hMatches: h2h, n: 8 };
const P = (r, k) => r.markets.find(m => m.key === k).p;

const r = E.analyze(base);
ok(!r.error, 'analyze runs');
const keys = r.markets.map(m => m.key);
ok(new Set(keys).size === keys.length, 'market keys are unique (' + keys.length + ' markets)');
const fams = [...new Set(r.markets.map(m => m.family))];
ok(['Result', 'Double chance', 'Total goals', 'Team goals', 'Both teams', 'Combo', 'Handicap', 'Multigoals'].every(f => fams.includes(f)), 'covers every family from the results table: ' + fams.join(', '));
ok(Math.abs(P(r, '1') + P(r, 'X') + P(r, '2') - 1) < 1e-9, '1X2 sums to 1');
ok(Math.abs(P(r, 'tot_o2.5') + P(r, 'tot_u2.5') - 1) < 1e-9, 'over + under 2.5 = 1');
ok(Math.abs(P(r, 'gg') + P(r, 'ng') - 1) < 1e-9, 'GG + NG = 1');
ok(Math.abs(P(r, '1X') - (P(r, '1') + P(r, 'X'))) < 1e-9, 'double chance 1X = home + draw');
ok(P(r, 'hcp_h2') < P(r, '1'), 'winning by 2+ is less likely than winning');
ok(P(r, 'home_o1.5') > P(r, 'home_o2.5') && P(r, 'home_o0.5') > P(r, 'home_o1.5'), 'team over lines fall as the line rises');
ok(P(r, '1X_o1.5') <= P(r, '1X') && P(r, '1X_o1.5') <= P(r, 'tot_o1.5'), 'combo is no likelier than either part');
ok(P(r, '1') > 0.6, 'strong home side is a clear favourite (' + (P(r, '1') * 100).toFixed(1) + '%)');
ok(P(r, '1') < 0.95 && r.markets.every(m => m.p <= 0.985), 'no near-certainties');

// stats are part of every market
ok(r.markets.every(m => m.stats.home.n === 8 && m.stats.away.n === 8 && m.stats.h2h.n === 3), 'every market carries stats: 8 + 8 recent matches and 3 meetings');
const hm = r.markets.find(m => m.key === 'home_o1.5');
const manual = sm.slice(-8).filter(m => (m.homeTeam.id === 1 ? m.score.fullTime.home : m.score.fullTime.away) > 1.5).length;
ok(hm.stats.home.c === manual, 'Strong over 1.5 hit count matches a manual count (' + manual + ' of 8)');
const awayHit = r.markets.find(m => m.key === 'away_o0.5').stats.away;
ok(awayHit.c === 0, 'Weak never scored in recent matches, so away over 0.5 shows 0 of 8');
ok(r.markets.find(m => m.key === 'away_o0.5').p < 0.5, 'and its chance stays below 50%');
ok(r.pick.pro.some(t => /Landed in \d+ of \d+/.test(t)), 'pick explains itself with hit counts');

// odds window
ok(r.candidates.length > 0 && r.candidates.every(m => m.fair >= 1.25 - 1e-9 && m.fair <= 1.90 + 1e-9), 'candidates all sit in the 1.25-1.90 fair-odds window');
const wide = E.analyze({ ...base, window: { min: 1.01, max: 3 } });
ok(wide.candidates.length > r.candidates.length, 'widening the window adds candidates');
ok(r.picks.length <= 6 && Object.values(r.picks.reduce((a, m) => (a[m.family] = (a[m.family] || 0) + 1, a), {})).every(c => c <= 2), 'shortlist has at most 2 per family');
ok(r.pick.strength === Math.max(...r.candidates.map(m => m.strength)), 'pick is the strongest candidate');

// odds provider hook
const priced = E.analyze({ ...base, odds: { '1': 1.40, 'tot_o2.5': 3.2 } });
const m1 = priced.markets.find(m => m.key === '1'), mo = priced.markets.find(m => m.key === 'tot_o2.5');
ok(m1.odds === 1.4 && Math.abs(m1.edge - (m1.p * 1.4 - 1)) < 1e-12, 'bookmaker odds produce a value figure');
ok(m1.inWindow && !mo.inWindow, 'window uses bookmaker odds when supplied (3.20 falls outside)');

// real prices replace fair odds
const only = E.analyze({ ...base, oddsLoaded: true, odds: { '1': 1.40, 'X': 4.2, '2': 8 } });
ok(only.pricedCount === 3 && only.candidates.every(m => m.odds), 'with bookmaker prices loaded, only priced markets are candidates');
ok(only.markets.filter(m => !m.odds).every(m => !m.inWindow && m.priceSource === 'none'), 'unpriced markets are not ranked on fair odds');
const mixed = E.analyze({ ...base, oddsLoaded: true, allowFair: true, odds: { '1': 1.40 } });
ok(mixed.candidates.length > only.candidates.length && mixed.markets.find(m => m.key === 'tot_u3.5').priceSource === 'fair', 'allowFair brings unpriced markets back, labelled fair');
ok(only.pick && only.pick.odds, 'pick carries the bookmaker price');
ok(only.bestValue === null || only.bestValue.edge === Math.max(...only.candidates.filter(m => m.confidence !== 'Low').map(m => m.edge)), 'best value is the highest edge among non-Low candidates');
const noWin = E.analyze({ ...base, oddsLoaded: true, odds: { '1': 3.5 } });
ok(noWin.pick === null && noWin.warnings.some(w => /bookmaker price/.test(w)), 'no priced market in the window gives a clear warning');

// venue and mirror
const r2 = E.analyze({ homeTeam: weak, awayTeam: strong, homeMatches: wm, awayMatches: sm, h2hMatches: h2h, n: 8 });
ok(P(r2, '2') > P(r2, '1'), 'swapping venue keeps the strong side favoured');
ok(P(r, '1') > P(r2, '2'), 'home advantage lifts the same team at home');

// even teams
const a = [], b = [];
for (let k = 0; k < 8; k++) { a.push(k % 2 ? M(mid, o, 1, 1, k) : M(o, mid, 1, 1, k)); b.push(k % 2 ? M(T(4, 'Twin'), o, 1, 1, k) : M(o, T(4, 'Twin'), 1, 1, k)); }
const r3 = E.analyze({ homeTeam: mid, awayTeam: T(4, 'Twin'), homeMatches: a, awayMatches: b, h2hMatches: [], n: 6 });
ok(P(r3, '1') < 0.5 && P(r3, '2') < 0.5 && P(r3, 'X') > 0.2, 'even teams: no side above 50%, draw above 20%');
ok(r3.warnings.some(w => /No previous meetings/.test(w)) && r3.markets.every(m => m.stats.h2h.n === 0 && m.samples.length === 2), 'no H2H: warning shown and only two samples used');

// recency
const rec = []; for (let k = 0; k < 8; k++) rec.push(k < 4 ? M(mid, o, 0, 2, k) : M(mid, o, 3, 0, k));
ok(E.summarize(E.toRows(E.recent(rec, 3, 8), 3)).ppg > 1.5, 'recency weighting lifts a hot streak above the plain average');

// thin / empty / junk
ok(E.analyze({ homeTeam: mid, awayTeam: weak, homeMatches: [], awayMatches: wm, h2hMatches: [], n: 8 }).error, 'error when a team has no finished matches');
const r5 = E.analyze({ homeTeam: mid, awayTeam: weak, homeMatches: a.slice(0, 2), awayMatches: wm.slice(0, 2), h2hMatches: [], n: 8 });
ok(r5.pick && r5.pick.confidence === 'Low' && r5.warnings.length > 0, 'thin data is graded Low with a warning');
const junk = [{ id: 999, status: 'SCHEDULED', utcDate: day(20), homeTeam: strong, awayTeam: weak, score: { fullTime: { home: null, away: null } } }];
const r6 = E.analyze({ ...base, homeMatches: sm.concat(junk), awayMatches: wm.concat(junk), h2hMatches: h2h.concat(junk), n: 10 });
ok(r6.home.rows.length === 10 && r6.h2h.n === 3, 'ignores unfinished matches');

console.log('\nExample: top pick', r.pick.label, (r.pick.p * 100).toFixed(1) + '%', 'fair', r.pick.fair.toFixed(2), r.pick.confidence);
console.log('Shortlist:', r.picks.map(m => m.label + ' ' + (m.p * 100).toFixed(0) + '%').join(' | '));
process.exit(fails ? 1 : 0);
