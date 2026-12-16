/* Footix reasoning rules.
 *
 * A rule looks at one market in one match and answers: +1 (the evidence supports it),
 * -1 (the evidence argues against it) or 0 (no opinion). The engine multiplies a market's
 * strength by (1 + RULE_EFFECT * learnedWeight * answer) for each rule that has an opinion.
 *
 * The learned weight starts at 1 and moves between 0 and 2 as settled predictions show
 * whether the rule was right. A rule that keeps being wrong drifts toward 0 and stops mattering.
 *
 * THESE ARE STARTER RULES. They are written from patterns visible in the bet history, for example
 * the "Over 0.5" team-goal bets that lost when the team did not score. Replace them or add
 * your own reasoning patterns below. To add a rule, append an object to RULES with:
 *   id       short unique name (also its key in the database)
 *   text     one sentence a human can read
 *   applies  function(market, context) -> -1, 0 or 1
 * The context holds both teams' recent rows and summaries, the head to head, and the goals model.
 *
 * Works in Node (require) and in the browser (window.Rules).
 */
(function (root) {
  'use strict';

  const RULE_EFFECT = 0.06;

  const sideOf = key => {
    if (/^home_/.test(key) || key === 'mg_h13' || key === 'hcp_h2' || key === '1' || key === '1X' || /^1X_/.test(key)) return 'home';
    if (/^away_/.test(key) || key === 'mg_a13' || key === 'hcp_a2' || key === '2' || key === 'X2' || /^X2_/.test(key)) return 'away';
    return null;
  };
  const other = s => (s === 'home' ? 'away' : 'home');

  const RULES = [
    {
      id: 'team_scoring_streak',
      text: 'Team over 0.5 or 1.5 goals: back a team that scores regularly against a leaky defence, and avoid one that failed to score twice in its last five.',
      applies(m, c) {
        const mm = /^(home|away)_o(0\.5|1\.5)$/.exec(m.key); if (!mm) return 0;
        const T = c[mm[1]], O = c[other(mm[1])];
        if (!T.rows.length || !O.rows.length) return 0;
        const failed = T.rows.slice(-5).filter(r => r.gf === 0).length;
        if (failed >= 2) return -1;
        const oppConceded = O.rows.filter(r => r.ga > 0).length / O.rows.length;
        if (mm[2] === '0.5') return T.all.scored >= 0.85 && oppConceded >= 0.7 ? 1 : 0;
        return T.all.gf >= 1.8 && O.all.ga >= 1.3 ? 1 : 0;
      }
    },
    {
      id: 'total_goals_zone',
      text: 'Match over/under: back Over when both teams average well above the line in total goals, and Under when both average well below it.',
      applies(m, c) {
        const mm = /^tot_(o|u)(\d\.\d)$/.exec(m.key); if (!mm) return 0;
        const L = Number(mm[2]);
        const a = c.home.all.gf + c.home.all.ga, b = c.away.all.gf + c.away.all.ga;
        const lo = Math.min(a, b), hi = Math.max(a, b);
        if (mm[1] === 'o') return lo >= L + 0.5 ? 1 : hi <= L - 0.5 ? -1 : 0;
        return hi <= L - 0.5 ? 1 : lo >= L + 0.5 ? -1 : 0;
      }
    },
    {
      id: 'h2h_goal_pattern',
      text: 'Goals and both-teams-to-score: trust a clear pattern in the last meetings (3 or more of them) when it points the same way.',
      applies(m) {
        if (!/^tot_(o|u)(1\.5|2\.5|3\.5)$/.test(m.key) && m.key !== 'gg' && m.key !== 'ng') return 0;
        const x = m.stats && m.stats.h2h; if (!x || x.n < 3) return 0;
        const rate = x.c / x.n;
        return rate >= 0.75 ? 1 : rate <= 0.25 ? -1 : 0;
      }
    },
    {
      id: 'form_gap_result',
      text: 'Result, double chance and combos: back the side that is clearly ahead on points per game (and at its own venue), and avoid the side clearly behind.',
      applies(m, c) {
        if (!['Result', 'Double chance', 'Combo', 'Handicap'].includes(m.family)) return 0;
        const s = sideOf(m.key); if (!s) return 0;
        const gap = c[s].all.ppg - c[other(s)].all.ppg;
        let vg = null;
        if (c.home.venue.n >= 2 && c.away.venue.n >= 2) { vg = c.home.venue.ppg - c.away.venue.ppg; if (s === 'away') vg = -vg; }
        if (gap >= 0.8 && (vg === null || vg >= 0)) return 1;
        if (gap <= -0.8) return -1;
        return 0;
      }
    },
    {
      id: 'btts_pattern',
      text: 'Both teams to score: GG when both teams usually score and concede; NG when one team keeps clean sheets or often fails to score.',
      applies(m, c) {
        if (m.key !== 'gg' && m.key !== 'ng') return 0;
        const H = c.home.all, A = c.away.all;
        const bothScore = H.scored >= 0.75 && A.scored >= 0.75 && H.btts >= 0.6 && A.btts >= 0.6;
        const oneShutsOut = H.cs >= 0.4 || A.cs >= 0.4 || H.scored <= 0.6 || A.scored <= 0.6;
        if (m.key === 'gg') return bothScore ? 1 : oneShutsOut ? -1 : 0;
        return oneShutsOut ? 1 : bothScore ? -1 : 0;
      }
    }
  ];

  /** Evaluate every enabled rule for one market. weights = { ruleId: { weight, enabled } }. */
  function apply(m, ctx, weights) {
    let mult = 1; const fired = [];
    RULES.forEach(r => {
      const w = weights && weights[r.id];
      if (w && w.enabled === false) return;
      const d = r.applies(m, ctx); if (!d) return;
      mult *= 1 + RULE_EFFECT * (w ? w.weight : 1) * d;
      fired.push({ id: r.id, delta: d });
    });
    return { mult, fired };
  }

  const api = { RULES, RULE_EFFECT, apply, sideOf };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.Rules = api;
})(typeof window !== 'undefined' ? window : globalThis);
