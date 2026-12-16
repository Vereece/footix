/* Footix style module: turns your bet slip wording into engine market keys.
 *
 * Bookmaker wording such as "Man City Over/Under | Over 2.5" or "Double Chance & Over/Under 2.5 |
 * Home/Draw & Over 2.5" is mapped to the engine's keys (for example home_o2.5, 1X_o2.5). A bet on
 * something the engine cannot price (corners, "Under 4" on a whole-number line) keeps its family
 * but has no key, so it still counts toward your style at family level.
 *
 * Pure functions, no database access.
 */
'use strict';
const Engine = require('./engine.js');

const CAT = Engine.catalogue('H', 'A');
const KEYS = new Set(CAT.map(m => m.key));
const FAMILY_OF = Object.fromEntries(CAT.map(m => [m.key, m.family]));

const norm = s => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9 /&:()\-.]/g, ' ').replace(/\s+/g, ' ').trim();

/** Which side does the market text start with a team name for? */
function teamSide(marketText, home, away) {
  const m = norm(marketText);
  const h = norm(home), a = norm(away);
  if (h && (m === h || m.startsWith(h + ' '))) return 'home';
  if (a && (m === a || m.startsWith(a + ' '))) return 'away';
  if (/^home\b/.test(m)) return 'home';
  if (/^away\b/.test(m)) return 'away';
  return null;
}

const result = (key, family, label) => {
  if (key && !KEYS.has(key)) { key = null; }
  return { key: key || null, family: key ? FAMILY_OF[key] : family, label: label || '' };
};

/**
 * @param {{market:string, pick:string, home:string, away:string}} b
 * @returns {{key:string|null, family:string, label:string}}
 */
function parseBet({ market, pick, home, away }) {
  const m = norm(market), p = norm(pick);
  const ou = /(over|under)\s*(\d+(?:\.\d+)?)/.exec(p);
  const side = teamSide(market, home, away);

  if (/corner/.test(m)) return result(null, 'Corners', pick);

  // Over/Under combined with GG/NG, for example "Over 2.5 & Yes": a combo the engine does not price yet
  if (/over\/under/.test(m) && /gg\/ng/.test(m)) return result(null, 'Combo', pick);

  if (/multigoal/.test(m)) {
    const range = /(\d)\s*-\s*(\d)/.exec(p); const r = range ? range[1] + range[2] : '';
    if (side === 'home' && r === '13') return result('mg_h13', 'Multigoals', pick);
    if (side === 'away' && r === '13') return result('mg_a13', 'Multigoals', pick);
    if (!side && r === '13') return result('mg_m13', 'Multigoals', pick);
    if (!side && r === '24') return result('mg_m24', 'Multigoals', pick);
    return result(null, 'Multigoals', pick);
  }

  if (/handicap/.test(m)) {
    // A +1 goal start for a side wins if that side wins or draws, which is the same as double chance.
    if (/^away\b.*\(0:1\)|^away.*0\s*:\s*1/.test(p)) return result('X2', 'Handicap', pick);
    if (/^home\b.*\(1:0\)|^home.*1\s*:\s*0/.test(p)) return result('1X', 'Handicap', pick);
    return result(null, 'Handicap', pick);
  }

  if (/double chance/.test(m) && /&/.test(m + p)) {
    const dc = /(home\s*\/\s*draw|home or draw|1x)/.test(p) ? '1X' : /(draw\s*\/\s*away|draw or away|x2)/.test(p) ? 'X2' : null;
    if (dc && ou) return result(dc + '_' + (ou[1] === 'over' ? 'o' : 'u') + ou[2], 'Combo', pick);
    return result(null, 'Combo', pick);
  }

  if (/double chance/.test(m)) {
    if (/(home\s*\/\s*draw|home or draw|1x)/.test(p)) return result('1X', 'Double chance', pick);
    if (/(draw\s*\/\s*away|draw or away|x2)/.test(p)) return result('X2', 'Double chance', pick);
    if (/(home\s*\/\s*away|home or away|^12$)/.test(p)) return result('12', 'Double chance', pick);
    return result(null, 'Double chance', pick);
  }

  if (/gg\/ng|both teams/.test(m)) {
    if (/^(yes|gg)/.test(p)) return result('gg', 'Both teams', pick);
    if (/^(no|ng)/.test(p)) return result('ng', 'Both teams', pick);
    return result(null, 'Both teams', pick);
  }

  if (/\b1x2\b/.test(m)) {
    if (/^(home|1)$/.test(p)) return result('1', 'Result', pick);
    if (/^(draw|x)$/.test(p)) return result('X', 'Result', pick);
    if (/^(away|2)$/.test(p)) return result('2', 'Result', pick);
    return result(null, 'Result', pick);
  }

  if (/over\/under|total/.test(m) && ou) {
    const dir = ou[1] === 'over' ? 'o' : 'u', line = ou[2];
    if (side) return result(side + '_' + dir + line, 'Team goals', pick);
    return result('tot_' + dir + line, 'Total goals', pick);
  }

  return result(null, 'Other', pick);
}

/** Minimal CSV reader: commas, double quotes, header row. Returns an array of objects. */
function parseCsv(text) {
  const rows = []; let row = [], cell = '', q = false;
  const s = String(text).replace(/^﻿/, '');
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (q) { if (ch === '"') { if (s[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += ch; }
    else if (ch === '"') q = true;
    else if (ch === ',') { row.push(cell); cell = ''; }
    else if (ch === '\n' || ch === '\r') { if (ch === '\r' && s[i + 1] === '\n') i++; row.push(cell); cell = ''; if (row.some(c => c.trim() !== '')) rows.push(row); row = []; }
    else cell += ch;
  }
  row.push(cell); if (row.some(c => c.trim() !== '')) rows.push(row);
  if (!rows.length) return [];
  const head = rows[0].map(h => h.trim().toLowerCase());
  return rows.slice(1).map(r => Object.fromEntries(head.map((h, i) => [h, (r[i] || '').trim()])));
}

module.exports = { parseBet, parseCsv, teamSide, KEYS, FAMILY_OF };
