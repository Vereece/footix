// Run: node test-odds.js  (uses the exact shapes shown in the OddsPapi documentation)
const O = require('./odds.js');
let fails = 0;
const ok = (c, msg) => { console.log((c ? 'PASS ' : 'FAIL ') + msg); if (!c) fails++; };

const pl = (price, id) => ({ players: { '0': { active: true, betslip: null, bookmakerOutcomeId: id, price, exchangeMeta: {} } } });
const fx = (id, p1, p2, start, odds) => ({
  fixtureId: id, participant1Id: p1, participant2Id: p2, sportId: 10, tournamentId: 17, startTime: start, updatedAt: '2025-12-02T08:01:48.812Z', hasOdds: true,
  bookmakerOdds: { pinnacle: { bookmakerIsActive: true, markets: {
    '101': { outcomes: { '101': pl(odds[0], 'home'), '102': pl(odds[1], 'draw'), '103': pl(odds[2], 'away') } },
    '104': { outcomes: { '104': pl(1.709, '1620599418'), '105': pl(2.2, '1620599419') } } } } }
});
const fixtures = [fx('A', 3, 35, '2025-12-08T20:00:00.000Z', [5.01, 4.32, 1.649]), fx('B', 2820, 2849, '2025-12-08T20:00:00.000Z', [1.751, 3.89, 4.81]), fx('C', 7, 8, '2025-12-09T15:00:00.000Z', [2, 3, 3])];

const p = O.prices(fixtures[0], 'pinnacle');
ok(p.found && p.prices['1'] === 5.01 && p.prices['X'] === 4.32 && p.prices['2'] === 1.649, 'reads the 1X2 prices from market 101 as in the docs sample');
ok(p.markets.length === 2 && p.markets.find(m => m.marketId === '104' && !m.mapped).outcomes.length === 2, 'unknown market 104 is listed, unmapped, with its prices');
ok(!O.prices(fixtures[0], 'bet365').found, 'a bookmaker with no prices is reported as not found');
const sus = JSON.parse(JSON.stringify(fixtures[0])); sus.bookmakerOdds.pinnacle.markets['101'].outcomes['102'].players['0'].active = false;
ok(!('X' in O.prices(sus, 'pinnacle').prices), 'inactive prices are ignored');

const f = { id: 1, utcDate: '2025-12-08T20:00:00Z', homeTeam: { id: 57 }, awayTeam: { id: 65 } };
const r1 = O.resolve(f, fixtures, {});
ok(r1.status === 'choose' && r1.candidates.length === 2, 'same kickoff time gives two candidates and asks you to choose (no guessing)');
const map = O.learn({}, f, fixtures[0]);
ok(map[3] === 57 && map[35] === 65, 'choosing remembers both team ids');
const r2 = O.resolve(f, fixtures, map);
ok(r2.status === 'matched' && r2.fixture.fixtureId === 'A', 'next time the same teams match automatically');
const later = { ...f, utcDate: '2025-12-20T20:00:00Z' };
ok(O.resolve(later, fixtures, map).candidates.length === 0, 'no candidates when nothing kicks off near that time');
const swapped = { ...f, homeTeam: { id: 65 }, awayTeam: { id: 57 } };
ok(O.resolve(swapped, fixtures, map).status === 'choose', 'a saved pair does not auto-match with home and away reversed');

ok(O.sanity(p.prices, { home: 0.2, draw: 0.25, away: 0.55 }).ok, 'sanity: bookmaker and engine agree, accepted');
ok(!O.sanity(p.prices, { home: 0.6, draw: 0.25, away: 0.15 }).ok, 'sanity: opposite favourite is rejected (wrong match or flipped sides)');
ok(O.sanity({}, { home: 0.3, draw: 0.3, away: 0.4 }).checked === false, 'sanity: skipped when there is no 1X2');

const tl = [{ tournamentId: 17, tournamentName: 'Premier League', categoryName: 'England' }, { tournamentId: 8, tournamentName: 'LaLiga', categoryName: 'Spain' }, { tournamentId: 99, tournamentName: 'Premier League', categoryName: 'Ghana' }];
ok(O.pickTournament(tl, { name: 'Premier League', area: { name: 'England' } }).tournamentId === 17, 'tournament matched by name and country');
ok(O.pickTournament(tl, { name: 'Primera Division', area: { name: 'Spain' } }) === null, 'no guess when names differ (you pick once)');
ok(O.tournamentOptions(tl, { name: 'Primera Division', area: { name: 'Spain' } }).map(t => t.tournamentId).join() === '8', 'picker lists same-country tournaments first');
process.exit(fails ? 1 : 0);
