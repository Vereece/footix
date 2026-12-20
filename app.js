/* Footix front end. All API calls go through api() below, which talks to server.js. */
(() => {
  const BASE = 'https://api.football-data.org/v4'; // the real API, shown in the log
  const ODDS_BASE = 'https://api.oddspapi.io/v4';   // OddsPapi, shown in the log
  const PROXY = '/api';                              // what the browser actually calls: our own server.js
  const $ = (s, r = document) => r.querySelector(s);
  const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));

  const state = { key: '', comps: [], code: 'PL', tab: 'standings', matchday: '', status: '', limit: 10, n: 8, oddsMin: null, oddsMax: null, fixture: null, health: {}, oddsForce: false, useAnyway: {}, matchIndex: new Map(), cache: new Map(), log: [], seq: 0, run: 0 };
  try { state.key = localStorage.getItem('footix_key') || ''; } catch (e) {}
  if (state.key) $('#key').value = state.key;
  // Auto-connect when opened through the server, so you see data without any clicks.
  async function showDb() {
    const el = $('#dbstat'); if (!el) return;
    try {
      const r = await fetch('/db/status'); const d = await r.json();
      if (!r.ok) throw new Error(d.error || d.message || 'no answer');
      el.className = 'meta'; el.textContent = `Database working: learning from ${d.bets} of your bets · ${d.finished} matches stored · ${d.pending} predictions waiting for results.`;
    } catch (e) { el.className = 'meta bad-text'; el.textContent = 'Database problem: ' + e.message; }
  }
  showDb();
  fetch('/api/health').then(r => r.json()).then(h => { state.health = h; if (h.hasKey || state.key) connect(); }).catch(() => {});

  class ApiError extends Error { constructor(msg, status) { super(msg); this.status = status; } }

  const maskKey = () => '(added by server.js, never visible in the browser)';

  function friendly(status, body) {
    const msg = body && typeof body === 'object' && body.message ? body.message : '';
    if (status === 429) return 'Rate limit reached. The free plan allows 10 requests per minute. Wait a minute and try again.';
    if (status === 403) return msg || 'Your plan does not include this resource.';
    if (status === 404) return msg || 'That resource was not found.';
    return msg || ('The API answered with status ' + status + '.');
  }

  function friendlyOdds(status, body, path) {
    let detail = '';
    if (body && typeof body === 'object') {
      const m = body.message || body.error || body.detail;
      detail = typeof m === 'string' ? m : (m ? JSON.stringify(m) : JSON.stringify(body));
    } else if (typeof body === 'string') detail = body;
    detail = detail.replace(/\s+/g, ' ').slice(0, 200);
    const where = path ? ' on ' + path.split('?')[0] : '';
    if (status === 401 || status === 403) return 'OddsPapi refused the key' + where + '. Check ODDSPAPI_KEY in .env. ' + detail;
    if (status === 429) return 'OddsPapi limit reached' + where + '. The free plan has a small monthly quota and a short wait between calls. Try again in a minute. ' + detail;
    if (status === 502 && /could not reach OddsPapi/.test(detail)) return detail + ' (see the terminal window running server.js for the exact reason)';
    if (status >= 500) return 'OddsPapi had a server error (' + status + ')' + where + '. ' + (detail ? 'It said: ' + detail + '. ' : 'It gave no details. ') + 'This is often temporary, so try Refresh odds in a minute. If it repeats, check the bookmaker name in the box, then see the red entry in the request log.';
    return (detail || 'OddsPapi answered with status ' + status + '') + where + '.';
  }

  /* Calls to the local database routes (/db/...). They show in the request log like any other call. */
  async function dbApi(method, path, body, why) {
    const t0 = performance.now(); let res;
    const headers = { 'Content-Type': 'application/json' }; if (state.key) headers['X-Football-Key'] = state.key;
    try { res = await fetch(path, { method, headers, body: method === 'POST' ? JSON.stringify(body || {}) : undefined }); }
    catch (err) {
      addLog({ url: path, via: path, src: 'db', method, status: 'FAILED', ok: false, ms: performance.now() - t0, why, reads: '', body: { error: String(err) } });
      throw new ApiError('Cannot reach the local server. In a terminal run "node server.js", then open http://localhost:3000.', 0);
    }
    const text = await res.text(); let data; try { data = JSON.parse(text); } catch (e) { data = text; }
    addLog({ url: path, via: path, src: 'db', method, status: res.status, ok: res.ok, ms: performance.now() - t0, why, reads: '', body: data });
    if (!res.ok) throw new ApiError((data && (data.error || data.message)) || ('The server answered ' + res.status), res.status);
    return data;
  }

  /* One function does every API call: build the URL, add the key header, log the result. */
  async function api(path, opts = {}) {
    const { force = false, why = '', reads = '', src = 'fd' } = opts;
    const odds = src === 'odds';
    const url = (odds ? ODDS_BASE : BASE) + path;
    const via = (odds ? '/odds' : PROXY) + path;
    if (!force && state.cache.has(url)) {
      const hit = state.cache.get(url);
      addLog({ ...hit.meta, cached: true, ms: 0, why, reads });
      return hit.data;
    }
    const t0 = performance.now();
    let res;
    try {
      const headers = {};
      if (odds) { if (state.oddsKey) headers['X-Odds-Key'] = state.oddsKey; if (force) headers['X-Refresh'] = '1'; }
      else if (state.key) headers['X-Football-Key'] = state.key;
      res = await fetch(via, { headers });
    } catch (err) {
      const ms = performance.now() - t0;
      addLog({ url, via, src, status: 'FAILED', ok: false, ms, why, reads, body: { error: String(err), hint: 'The page could not reach the local server. Run: node server.js  then open http://localhost:3000' } });
      throw new ApiError('Cannot reach the local server. In a terminal run "node server.js", then open http://localhost:3000 (do not open index.html directly).', 0);
    }
    const ms = performance.now() - t0;
    const text = await res.text();
    let body; try { body = JSON.parse(text); } catch (e) { body = text; }
    const rate = { left: res.headers.get('X-Requests-Available-Minute'), reset: res.headers.get('X-RequestCounter-Reset') };
    const meta = { url, via, src, status: res.status, ok: res.ok, ms, why, reads, body, rate: odds ? null : rate, srvCache: res.headers.get('X-Footix-Cache') };
    addLog(meta);
    if (!res.ok) throw new ApiError(odds ? friendlyOdds(res.status, body, path) : friendly(res.status, body), res.status);
    state.cache.set(url, { data: body, meta });
    return body;
  }

  /* request log */
  function addLog(e) {
    e.id = ++state.seq; e.open = true;
    state.log.forEach(x => { x.open = false; });
    state.log.unshift(e);
    if (state.log.length > 30) state.log.length = 30;
    if (e.rate && e.rate.left != null) $('#quota').textContent = 'Requests left this minute: ' + e.rate.left;
    renderLog();
  }
  const REQTXT = e => { const path = e.url.replace(e.src === 'odds' ? ODDS_BASE : BASE, ''); return `Browser  ->  GET ${esc(e.via || (PROXY + path))}   (your local server)\nServer   ->  GET ${esc(e.url)}\n            ${e.src === 'odds' ? 'apiKey' : 'X-Auth-Token'}: ${esc(maskKey())}${e.srvCache === 'HIT' ? '\n(answered from the server cache, no OddsPapi request used)' : ''}`; };
  function renderLog() {
    const box = $('#log');
    box.innerHTML = state.log.map(e => {
      const isHit = e.cached || e.srvCache === 'HIT';
      const cls = isHit ? 'cache' : (e.ok ? 'ok' : 'bad');
      const label = isHit ? 'cache' : e.status;
      const path = e.src === 'db' ? e.url : e.url.replace(e.src === 'odds' ? ODDS_BASE : BASE, '');
      const tag = e.src === 'odds' ? '<span class="famtag">odds</span>' : e.src === 'db' ? '<span class="famtag">database</span>' : '';
      let json = typeof e.body === 'string' ? e.body : JSON.stringify(e.body, null, 2);
      let cut = '';
      if (json.length > 20000) { json = json.slice(0, 20000); cut = '\n… (shortened for display)'; }
      const rate = e.rate && e.rate.left != null ? `<p><code>Requests left this minute: ${esc(e.rate.left)}</code></p>` : '';
      return `<details class="entry" data-id="${e.id}"${e.open ? ' open' : ''}>
        <summary><span class="pill ${cls}">${esc(label)}</span><span class="path">${tag} ${esc(e.method || 'GET')} ${esc(path)}</span><span class="ms">${Math.round(e.ms)} ms</span></summary>
        <div class="entry-body">
          ${e.why ? `<p>${esc(e.why)}</p>` : ''}
          ${e.reads ? `<p>The page reads: <code>${esc(e.reads)}</code></p>` : ''}
          <div class="l">Request</div>
          <pre>${e.src === 'db' ? 'Browser  ->  ' + esc(e.method || 'GET') + ' ' + esc(e.url) + '   (your local server, which reads and writes data/footix.db)' : REQTXT(e)}</pre>
          ${rate}
          <div class="l">Response body</div>
          <pre>${esc(json)}${cut}</pre>
        </div></details>`;
    }).join('') || '<p class="empty">No requests yet. Connect your key and the first call appears here.</p>';
  }
  $('#log').addEventListener('toggle', ev => {
    const d = ev.target; if (!d.dataset || !d.dataset.id) return;
    const entry = state.log.find(x => x.id === Number(d.dataset.id)); if (entry) entry.open = d.open;
  }, true);

  /* helpers for display */
  const comp = () => state.comps.find(c => c.code === state.code);
  const fmtWhen = iso => new Intl.DateTimeFormat(undefined, { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }).format(new Date(iso));
  const fmtTime = iso => new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit' }).format(new Date(iso));
  const crest = u => u ? `<img class="crest" src="${esc(u)}" alt="" width="22" height="22" loading="lazy" onerror="this.style.visibility='hidden'">` : '<span class="crest"></span>';
  const statusInfo = s => ({ SCHEDULED: ['Upcoming', ''], TIMED: ['Upcoming', ''], IN_PLAY: ['Live', 'ok'], PAUSED: ['Half time', 'ok'], FINISHED: ['Full time', ''], POSTPONED: ['Postponed', 'warn'], SUSPENDED: ['Suspended', 'warn'], CANCELLED: ['Cancelled', 'bad'], AWARDED: ['Awarded', ''] }[s] || [s || '', '']);
  const seasonLabel = s => { if (!s) return ''; const a = new Date(s.startDate).getFullYear(), b = new Date(s.endDate).getFullYear(); return a === b ? String(a) : a + '/' + String(b).slice(2); };
  const setStat = (id, v) => { $(id).textContent = v; };
  const setStatus = (msg, cls = '') => { const s = $('#status'); s.textContent = msg; s.className = 'status ' + cls; };

  function updateMeta() {
    const c = comp(); if (!c) { $('#compmeta').textContent = ''; return; }
    const cs = c.currentSeason;
    const bits = [c.area && c.area.name, c.type && c.type.toLowerCase().replace('_', ' '), cs && 'Season ' + seasonLabel(cs), cs && cs.currentMatchday ? 'Matchday ' + cs.currentMatchday : ''];
    $('#compmeta').textContent = bits.filter(Boolean).join(' · ');
  }

  /* views */
  const empty = t => `<p class="empty">${esc(t)}</p>`;

  const canCompare = m => ['SCHEDULED', 'TIMED'].includes(m.status) && m.homeTeam && m.awayTeam && m.homeTeam.id && m.awayTeam.id;
  const cmpBtn = m => canCompare(m) ? `<button class="btn small cmp" type="button" data-cmp="${m.id}">Compare</button>` : '';

  function viewStandings(d) {
    const groups = (d.standings || []).filter(s => s.type === 'TOTAL');
    if (!groups.length) return empty('No table for this competition yet.');
    return groups.map(g => {
      const title = g.group ? g.group.replace(/_/g, ' ').toLowerCase().replace(/\b\w/g, c => c.toUpperCase()) : '';
      const rows = (g.table || []).map(r => {
        const form = r.form ? `<span class="form">${r.form.split(',').map(f => `<i class="${esc(f)}">${esc(f)}</i>`).join('')}</span>` : '';
        return `<tr><td>${r.position}</td><td><span class="team">${crest(r.team.crest)}${esc(r.team.shortName || r.team.name)}</span></td><td>${r.playedGames}</td><td>${r.won}</td><td>${r.draw}</td><td>${r.lost}</td><td>${r.goalDifference > 0 ? '+' : ''}${r.goalDifference}</td><td class="pts">${r.points}</td><td>${form}</td></tr>`;
      }).join('');
      return (title ? `<h3 class="grp">${esc(title)}</h3>` : '') + `<div class="tablewrap"><table><thead><tr><th>#</th><th>Team</th><th>P</th><th>W</th><th>D</th><th>L</th><th>GD</th><th>Pts</th><th>Form</th></tr></thead><tbody>${rows}</tbody></table></div>`;
    }).join('');
  }

  function viewMatches(d) {
    const statuses = [['', 'All'], ['SCHEDULED', 'Scheduled'], ['LIVE', 'Live'], ['FINISHED', 'Finished']];
    const ctl = `<div class="ctl"><label for="md">Matchday</label><input class="num-in" id="md" data-ctl="matchday" type="number" min="1" value="${esc(state.matchday)}">
      <label for="st">Status</label><select id="st" data-ctl="status">${statuses.map(([v, l]) => `<option value="${v}"${state.status === v ? ' selected' : ''}>${l}</option>`).join('')}</select></div>`;
    const ms = d.matches || [];
    if (!ms.length) return ctl + empty('No matches for this matchday and status.');
    ms.forEach(m => state.matchIndex.set(m.id, m));
    const list = ms.map(m => {
      const s = m.score && m.score.fullTime; const has = s && s.home != null && s.away != null;
      const [lab, cls] = statusInfo(m.status);
      const hn = m.homeTeam.shortName || m.homeTeam.name || 'TBD', an = m.awayTeam.shortName || m.awayTeam.name || 'TBD';
      return `<li class="match"><div class="m-when">${esc(fmtWhen(m.utcDate))}</div>
        <div class="m-teams"><div class="t home"><span>${esc(hn)}</span>${crest(m.homeTeam.crest)}</div><div class="score">${has ? s.home + ' – ' + s.away : esc(fmtTime(m.utcDate))}</div><div class="t away">${crest(m.awayTeam.crest)}<span>${esc(an)}</span></div></div>
        <div class="m-status"><span class="pill ${cls}">${esc(lab)}</span>${cmpBtn(m)}</div></li>`;
    }).join('');
    return ctl + `<ul class="matches">${list}</ul>`;
  }

  function viewScorers(d) {
    const ctl = `<div class="ctl"><label for="lim">Show</label><select id="lim" data-ctl="limit">${[5, 10, 20, 30].map(n => `<option value="${n}"${state.limit === n ? ' selected' : ''}>Top ${n}</option>`).join('')}</select></div>`;
    const sc = d.scorers || [];
    if (!sc.length) return ctl + empty('No scorers yet for this season.');
    const rows = sc.map((s, i) => `<tr><td>${i + 1}</td><td><span class="team">${esc(s.player.name)}</span></td><td><span class="team">${crest(s.team.crest)}${esc(s.team.shortName || s.team.name)}</span></td><td>${s.playedMatches ?? '–'}</td><td class="pts">${s.goals ?? 0}</td><td>${s.assists ?? '–'}</td><td>${s.penalties ?? '–'}</td></tr>`).join('');
    return ctl + `<div class="tablewrap"><table><thead><tr><th>#</th><th>Player</th><th style="text-align:left">Team</th><th>Played</th><th>Goals</th><th>Assists</th><th>Pens</th></tr></thead><tbody>${rows}</tbody></table></div>`;
  }

  function viewTeams(d) {
    const ts = d.teams || [];
    if (!ts.length) return empty('No teams listed.');
    return `<div class="cards">${ts.map(t => `<div class="card">${crest(t.crest).replace('width="22" height="22"', 'width="40" height="40"')}<h3>${esc(t.name)}</h3><p>${esc([t.venue, t.founded ? 'Founded ' + t.founded : ''].filter(Boolean).join(' · '))}</p>${t.clubColors ? `<p>${esc(t.clubColors)}</p>` : ''}</div>`).join('')}</div>`;
  }

  /* loading each tab: choose the endpoint, call it, draw the result */
  /* ---------- Compare: three calls, then the engine does the rest ---------- */
  async function viewFixtures(code, force) {
    const d = await api(`/competitions/${code}/matches?status=SCHEDULED`, { force, why: 'Lists matches still to be played. The Compare buttons use these.', reads: 'matches[]: id, utcDate, homeTeam.id, awayTeam.id' });
    const ms = (d.matches || []).filter(canCompare).sort((x, y) => new Date(x.utcDate) - new Date(y.utcDate)).slice(0, 12);
    ms.forEach(m => state.matchIndex.set(m.id, m));
    const bar = nBar();
    if (!ms.length) return bar + empty('No upcoming matches found for this competition.');
    return bar + '<p class="meta">Pick an upcoming match. The engine compares each team\'s recent results and their head to head.</p><ul class="matches">' + ms.map(m => `<li class="match"><div class="m-when">${esc(fmtWhen(m.utcDate))}</div>
      <div class="m-teams"><div class="t home"><span>${esc(m.homeTeam.shortName || m.homeTeam.name)}</span>${crest(m.homeTeam.crest)}</div><div class="score">v</div><div class="t away">${crest(m.awayTeam.crest)}<span>${esc(m.awayTeam.shortName || m.awayTeam.name)}</span></div></div>
      <div class="m-status">${cmpBtn(m)}</div></li>`).join('') + '</ul>';
  }

  function nBar(extra = '') {
    return `<div class="ctl">${extra}<label for="nsel">Recent matches per team</label><select id="nsel" data-ctl="n">${[5, 6, 7, 8, 9, 10].map(v => `<option value="${v}"${state.n === v ? ' selected' : ''}>Last ${v}</option>`).join('')}</select>
      <span class="owin"><label for="omin" title="Fair odds (1 divided by the chance) the shortlist is limited to. Blank = learned from the odds you usually bet at.">Odds window</label><input class="num-in" id="omin" data-ctl="oddsMin" type="number" min="1.01" max="10" step="0.05" placeholder="auto" value="${state.oddsMin == null ? '' : state.oddsMin}"><span aria-hidden="true">to</span><input class="num-in" id="omax" data-ctl="oddsMax" type="number" min="1.01" max="10" step="0.05" placeholder="auto" value="${state.oddsMax == null ? '' : state.oddsMax}" aria-label="Highest odds"></span></div>`;
  }

  /* ---------- Bookmaker odds (OddsPapi) ---------- */
  const lsGet = (k, d) => { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch (e) { return d; } };
  const lsSet = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) {} };
  state.oddsBook = lsGet('footix_book', 'pinnacle');
  state.tourn = lsGet('footix_tourn', {});
  state.teamMap = lsGet('footix_teams', {});
  state.allowFair = lsGet('footix_allowfair', false);
  state.oddsKey = lsGet('footix_okey', '');

  async function loadOdds(f, c, refresh) {
    if (!state.health.hasOddsKey && !state.oddsKey) return { status: 'nokey' };
    const bk = state.oddsBook;
    let list;
    try { list = await api('/tournaments?sportId=10', { src: 'odds', why: 'Lists OddsPapi tournaments so we can find this competition. Kept 24 hours on your server.', reads: 'tournamentId, tournamentName, categoryName' }); }
    catch (e) { return { status: 'error', message: e.message }; }
    if (!Array.isArray(list)) return { status: 'error', message: 'OddsPapi answered in an unexpected shape. Open the request log to see it.' };
    let tid = state.tourn[state.code];
    if (!tid) { const t = Odds.pickTournament(list, c); if (t) tid = t.tournamentId; }
    if (!tid) return { status: 'tournament', options: Odds.tournamentOptions(list, c) };
    let fixtures;
    try { fixtures = await api(`/odds-by-tournaments?bookmaker=${encodeURIComponent(bk)}&tournamentIds=${tid}`, { src: 'odds', force: refresh, why: 'Upcoming fixtures and prices from ' + bk + ' for this tournament. One request covers every fixture. Kept 30 minutes on your server.', reads: 'fixtureId, participant1Id, participant2Id, startTime, bookmakerOdds[' + bk + '].markets[marketId].outcomes[outcomeId].players[0].price' }); }
    catch (e) { return { status: 'error', message: e.message }; }
    if (!Array.isArray(fixtures)) return { status: 'error', message: 'OddsPapi answered in an unexpected shape. Open the request log to see it.' };
    const r = Odds.resolve(f, fixtures, state.teamMap);
    if (r.status === 'matched') {
      const p = Odds.prices(r.fixture, bk);
      return p.found ? { status: 'matched', bk, fixture: r.fixture, ...p } : { status: 'nobook', bk, fixture: r.fixture };
    }
    state.lastOddsCandidates = r.candidates;
    return { status: r.candidates.length ? 'choose' : 'nofixture', bk, candidates: r.candidates.map(x => ({ fx: x, p: Odds.prices(x, bk) })) };
  }

  /* ---------- Compare: three football-data calls, then odds, then the engine ---------- */
  async function runCompare(code, force) {
    const f = state.fixture, n = Number(state.n) || 8;
    const win = state.oddsMin != null && state.oddsMax != null ? { min: state.oddsMin, max: state.oddsMax } : null;
    const res = await dbApi('POST', '/db/predict', { match: f, n, window: win }, 'Stores this fixture, downloads any missing history from football-data.org into the database, then runs the engine on the database with everything it has learned so far.');
    return renderCompare(f, res, n, null);
  }

  const P = x => Math.round(x * 100) + '%';
  const formStrip = rows => `<span class="form">${rows.map(r => `<i class="${r.res}" title="${esc(r.opp)} ${r.gf}-${r.ga}">${r.res}</i>`).join('')}</span>`;
  const hit = s => (s.n ? s.c + '/' + s.n : '–');
  const statLine = m => `${hit(m.stats.home)} · ${hit(m.stats.away)} · ${hit(m.stats.h2h)}`;
  const edgeTxt = e => (e >= 0 ? '+' : '') + Math.round(e * 100) + '%';
  const priceCell = m => m.odds ? `<b>${m.odds.toFixed(2)}</b>` : `<span class="fairf" title="No bookmaker price. Fair odds from the model.">${m.fair.toFixed(2)}f</span>`;
  const fx1x2 = p => p.prices['1'] ? `${p.prices['1']} / ${p.prices['X'] || '–'} / ${p.prices['2'] || '–'}` : 'no 1X2 price';
  const fmtKick = iso => new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }).format(new Date(iso));

  function oddsBox(od, r) {
    const bkRow = `<div class="ctl"><label for="bk">Bookmaker</label><input class="txt-in" id="bk" data-ctl="book" value="${esc(state.oddsBook)}" spellcheck="false" autocomplete="off"><button class="btn small" type="button" data-oddsrefresh="1">Refresh odds</button></div>`;
    let body = '';
    if (od.status === 'nokey') {
      body = `<p>Bookmaker odds are off. Add <code>ODDSPAPI_KEY=yourkey</code> to the .env file, restart the server and reload. Until then every price below is a fair odd (the model's own price, marked with f).</p>
        <div class="ctl"><label for="okey">Or paste the key here</label><input class="txt-in" id="okey" data-ctl="okey" type="password" autocomplete="off" placeholder="OddsPapi key"></div>`;
      return `<section class="oddsbox" aria-label="Bookmaker odds"><h4 class="sec" style="margin-top:0">Bookmaker odds</h4>${body}</section>`;
    }
    if (od.status === 'error') body = `<div class="err">${esc(od.message)}</div>`;
    else if (od.status === 'tournament') body = `<p>Pick this competition's tournament on OddsPapi. Footix remembers it.</p><div class="ctl"><label for="tp">Tournament</label><select id="tp" data-ctl="tournpick"><option value="">Choose…</option>${od.options.map(t => `<option value="${t.tournamentId}">${esc(t.tournamentName)} · ${esc(t.categoryName)}</option>`).join('')}</select></div>`;
    else if (od.status === 'nofixture') body = `<p class="warnbox">OddsPapi has no match within ${Odds.WINDOW_MIN} minutes of this kickoff for this tournament. The match may not be listed yet.</p>`;
    else if (od.status === 'nobook') body = `<p class="warnbox">OddsPapi has no prices from "${esc(od.bk)}" for this match. Try another bookmaker slug, for example pinnacle.</p>`;
    else if (od.status === 'mismatch') body = `<p class="warnbox">The ${esc(od.bk)} 1X2 prices (${esc(fx1x2(od))}) look very different from the engine's view (largest gap ${Math.round(od.sanity.maxDiff * 100)} points). This is probably the wrong match, so the prices were not used.</p><p><button class="btn small" type="button" data-useodds="1">Use these prices anyway</button></p>`;
    else if (od.status === 'choose') body = `<p>Which of these is ${esc(r.home.name)} v ${esc(r.away.name)}? OddsPapi lists team ids, not names, so check the kickoff time and the 1X2 prices (home / draw / away). You pick once and Footix remembers both teams.</p>
        <ul class="cands">${od.candidates.map(x => `<li><span>${esc(fmtKick(x.fx.startTime))} · teams ${esc(x.fx.participant1Id)} v ${esc(x.fx.participant2Id)}</span><span class="s-stat">${esc(fx1x2(x.p))}</span><button class="btn small" type="button" data-oddsfix="${esc(x.fx.fixtureId)}">This one</button></li>`).join('')}</ul>`;
    else if (od.status === 'matched') {
      const total = r.markets.length, priced = r.pricedCount;
      const un = od.markets.filter(m => !m.mapped);
      body = `<p>Prices from <strong>${esc(od.bk)}</strong>${od.updated ? ' · updated ' + esc(fmtWhen(od.updated)) : ''} · ${priced} of ${total} markets priced. Other markets have no bookmaker price yet because their OddsPapi market ids are not identified.</p>
        <label class="chk"><input type="checkbox" id="af" data-ctl="allowfair"${state.allowFair ? ' checked' : ''}> Also rank markets without a bookmaker price, using fair odds</label>
        ${un.length ? `<details class="unm"><summary>Bookmaker markets found but not yet identified (${un.length})</summary><p class="meta">Each row is a market id with its outcome ids and prices. Send this list to map them to markets.</p><pre id="unm">${esc(un.map(m => 'market ' + m.marketId + ': ' + m.outcomes.map(o => o.outcomeId + '=' + o.price).join('  ')).join('\n'))}</pre><button class="btn small" type="button" data-copy="unm">Copy list</button></details>` : ''}`;
    }
    return `<section class="oddsbox" aria-label="Bookmaker odds"><h4 class="sec" style="margin-top:0">Bookmaker odds</h4>${body}${bkRow}</section>`;
  }

  const RULE_NAMES = { team_scoring_streak: 'team scoring streak', total_goals_zone: 'total goals zone', h2h_goal_pattern: 'head-to-head pattern', form_gap_result: 'form gap', btts_pattern: 'both-teams pattern' };
  const signed = x => (x >= 0 ? '+' : '') + (x * 100).toFixed(1) + '%';
  function learnedLine(m) {
    const bits = [];
    if (m.calibShift) bits.push('calibration ' + signed(m.calibShift));
    if (m.styleScore) bits.push('your style ' + (m.styleScore >= 0 ? 'favours' : 'avoids') + ' this market (' + (m.styleScore >= 0 ? '+' : '') + m.styleScore.toFixed(2) + ')');
    (m.rulesFired || []).forEach(x => bits.push((RULE_NAMES[x.id] || x.id) + (x.delta > 0 ? ' supports' : ' argues against')));
    return `<p class="pk-cover"><strong>Learned adjustments:</strong> ${bits.length ? esc(bits.join(' · ')) : 'none yet, the engine has little settled history to learn from.'}</p>`;
  }
  function builderBox(r) {
    const sl = r.slip, bs = (sl && sl.builders) || [];
    const left = sl && sl.dropped && sl.dropped.length ? `<details class="tech"><summary>Left out by your rules</summary><ul class="bul">${sl.dropped.map(d => `<li>${esc(d.label)}: ${esc(d.reason)}</li>`).join('')}</ul></details>` : '';
    if (!bs.length) return `<section class="builder"><h4 class="sec">Bet builder</h4><p class="meta">${esc((sl && sl.builderNote) || 'No bet builder for this match.')}</p>${left}</section>`;
    const card = (b, i) => {
      const lis = b.legs.map(l => `<li><strong>${esc(l.label)}</strong> <span class="pv">${P(l.p)}</span>
        <small>Landed ${esc(statLine(l))} (${esc(r.home.name)} · ${esc(r.away.name)} · head to head)${l.tightened ? ' · tightened from ' + esc(l.from.label) + ' (' + P(l.from.p) + ')' : ''}</small></li>`).join('');
      return `<div class="bcard${i === 0 ? ' main' : ''}"><div class="bhead"><span class="blab">${esc(b.label)}</span><span class="bodds">${b.fair.toFixed(2)}</span></div>
        <ul class="blegs">${lis}</ul><p class="bsum">All ${b.legs.length} together: ${P(b.p)} chance</p></div>`;
    };
    return `<section class="builder" aria-label="Bet builders"><h4 class="sec">Bet builders from this match</h4>
      <div class="bgrid">${bs.map(card).join('')}</div>
      <p class="meta">Built from every market, using the stats behind each pick. Odds shown are fair odds; a bookmaker's bet builder will pay a little less.</p>${left}</section>`;
  }
  function betForm(f, r) {
    const opts = r.markets.slice().sort((a, b) => b.p - a.p).map(m => `<option value="${esc(m.key)}"${r.pick && r.pick.key === m.key ? ' selected' : ''}>${esc(m.label)} (${P(m.p)})</option>`).join('');
    return `<section class="betform" aria-label="Log a bet on this match"><h4 class="sec">Log my bet on this match</h4>
      <div class="ctl"><label for="bm">Market</label><select id="bm">${opts}</select>
      <label for="bo">Odds</label><input class="num-in" id="bo" type="number" min="1.01" step="0.01" placeholder="1.50">
      <label for="bs">Stake</label><input class="num-in" id="bs" type="number" min="0" step="any" placeholder="optional">
      <button class="btn small" type="button" data-act="logbet" data-match="${f.id}">Save bet</button></div>
      <p class="meta" id="betmsg">The bet settles itself after the match and teaches the engine about your style. Predictions for this match are already saved and settle the same way.</p></section>`;
  }

  function renderCompare(f, r, n, od) {
    const back = `<button class="btn small" type="button" data-back="1">All fixtures</button>`;
    if (r.error) return nBar(back) + `<div class="err">${esc(r.error)}</div>`;
    const pk = r.pick, cv = r.cover, w = r.window, h = r.h2h;
    const real = r.oddsLoaded;
    const li = a => a.map(t => `<li>${esc(t)}</li>`).join('');
    const chips = m => `<div class="chips"><span class="chip"><b>${hit(m.stats.home)}</b> ${esc(r.home.name)} (home side)</span><span class="chip"><b>${hit(m.stats.away)}</b> ${esc(r.away.name)} (away side)</span><span class="chip"><b>${hit(m.stats.h2h)}</b> head to head</span></div>`;
    const bar = (label, p, hot) => `<div class="pbar${hot ? ' hot' : ''}"><span class="pl">${esc(label)}</span><span class="pt"><i style="width:${Math.round(p * 100)}%"></i></span><span class="pv">${P(p)}</span></div>`;
    const maxP = Math.max(r.probs.home, r.probs.draw, r.probs.away);
    const conf = c => ({ High: 'ok', Medium: 'warn', Low: 'bad' }[c]);
    const priceLine = m => m.odds
      ? `Bookmaker odds <strong>${m.odds.toFixed(2)}</strong> (${esc(od.bk)}) · fair ${m.fair.toFixed(2)} · edge <span class="${m.edge >= 0 ? 'pos' : 'neg'}">${edgeTxt(m.edge)}</span>`
      : `Fair odds ${m.fair.toFixed(2)} (no bookmaker price)`;

    const pickBox = pk ? `
      <section class="pickbox" aria-label="Strongest option">
        <div class="pk-top"><span class="pk-lab">Strongest option · ${esc(pk.family)}</span><span class="pill ${conf(pk.confidence)}">${esc(pk.confidence)} confidence</span></div>
        <div class="pk-main"><strong>${esc(pk.label)}</strong><span class="pk-p">${P(pk.p)}</span></div>
        <p class="pk-sub">${priceLine(pk)} · likely score ${esc(r.model.scoreline)}${pk.alias ? ' · same as ' + esc(pk.alias) : ''}</p>
        ${chips(pk)}
        <p class="chipnote">Times this market landed in each team's recent matches and in their meetings.</p>
        <div class="two"><div><h4>Why</h4><ul class="bul">${li(pk.pro)}</ul></div>
        <div><h4>Against</h4><ul class="bul">${li(pk.con) || '<li>Nothing in the stats points the other way.</li>'}</ul></div></div>
        ${learnedLine(pk)}
        ${r.bestValue && r.bestValue !== pk ? `<p class="pk-cover">Best value: <strong>${esc(r.bestValue.label)}</strong> at ${r.bestValue.odds.toFixed(2)}, edge <span class="${r.bestValue.edge >= 0 ? 'pos' : 'neg'}">${edgeTxt(r.bestValue.edge)}</span> · ${P(r.bestValue.p)} chance · ${statLine(r.bestValue)}</p>` : ''}
        ${cv ? `<p class="pk-cover">Safer cover: <strong>${esc(cv.label)}</strong> at ${P(cv.p)} (${cv.odds ? 'bookmaker ' + cv.odds.toFixed(2) : 'fair ' + cv.fair.toFixed(2)}) · ${statLine(cv)}</p>` : ''}
      </section>` : `<div class="err">${r.warnings.length ? '' : 'No market fits the odds window. Widen it above.'}</div>`;

    const short = r.picks.slice(1).map(m => `<li><div class="s-main"><strong>${esc(m.label)}</strong><span class="famtag">${esc(m.family)}</span></div><div class="s-nums"><span>${P(m.p)}</span><span>${priceCell(m)}</span><span class="s-stat" title="Landed: ${esc(r.home.name)} · ${esc(r.away.name)} · head to head">${statLine(m)}</span></div></li>`).join('');

    const order = [...new Set(r.markets.map(m => m.family))];
    const groups = order.map(fam => {
      const rows = r.markets.filter(m => m.family === fam).sort((x, y) => y.p - x.p);
      return `<tr class="grp-row"><th colspan="5" scope="colgroup">${esc(fam)}</th></tr>` + rows.map(m => `<tr class="${m.inWindow ? 'in' : ''}"><td>${esc(m.label)}${m.alias ? `<small>also ${esc(m.alias)}</small>` : ''}</td><td>${P(m.p)}</td><td>${priceCell(m)}</td><td>${m.edge != null ? `<span class="${m.edge >= 0 ? 'pos' : 'neg'}">${edgeTxt(m.edge)}</span>` : '–'}</td><td>${statLine(m)}</td></tr>`).join('');
    }).join('');

    const tbl = r.table.map(t => `<tr><td class="${t.edge === 'home' ? 'lead' : ''}">${esc(t.home)}</td><th scope="row">${esc(t.label)}</th><td class="${t.edge === 'away' ? 'lead' : ''}">${esc(t.away)}</td></tr>`).join('');
    const h2hRows = h.rows.slice().reverse().slice(0, 5).map(x => `<li><span>${esc(new Date(x.date).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }))}</span><span>${esc(x.home ? r.home.name : r.away.name)} ${x.home ? x.gf + '–' + x.ga : x.ga + '–' + x.gf} ${esc(x.home ? r.away.name : r.home.name)}</span></li>`).join('');
    const winTxt = real ? 'bookmaker odds' : 'fair odds';

    return `
      ${nBar(back)}
      <div class="cmp-head"><h3>${esc(r.home.name)} <span>v</span> ${esc(r.away.name)}</h3><p>${esc(fmtWhen(f.utcDate))} · last ${n} matches each, plus ${h.n} head-to-head ${h.n === 1 ? 'meeting' : 'meetings'}</p></div>
      ${od ? oddsBox(od, r) : ''}
      ${r.warnings.map(x => `<p class="warnbox">${esc(x)}</p>`).join('')}
      ${pickBox}
      ${builderBox(r)}
      ${betForm(f, r)}
      ${short ? `<h4 class="sec">Other options for your parlays, ${winTxt} ${w.min.toFixed(2)} to ${w.max.toFixed(2)}</h4>
      <ul class="short"><li class="s-head"><span>Market</span><span class="s-nums"><span>Chance</span><span>Odds</span><span class="s-stat">Landed</span></span></li>${short}</ul>
      <p class="meta">Landed shows how many times the market hit in ${esc(r.home.name)}'s recent matches, ${esc(r.away.name)}'s, and their meetings. An odds figure ending in f is a fair odd, not a bookmaker price.</p>` : ''}
      <h4 class="sec">Match result chances</h4>
      <div class="pbars">${bar(r.home.name, r.probs.home, r.probs.home === maxP)}${bar('Draw', r.probs.draw, r.probs.draw === maxP)}${bar(r.away.name, r.probs.away, r.probs.away === maxP)}</div>
      <h4 class="sec">Compare and contrast</h4>
      <div class="tablewrap"><table class="ctab"><thead><tr><th>${esc(r.home.name)}</th><th></th><th>${esc(r.away.name)}</th></tr></thead><tbody>
        <tr><td>${formStrip(r.home.rows)}</td><th scope="row">Recent form (oldest to newest)</th><td>${formStrip(r.away.rows)}</td></tr>${tbl}</tbody></table></div>
      <p class="meta">Shaded marks the leader on each row. Points per game and goals count recent matches more. Expected goals: ${r.model.lambdaHome.toFixed(2)} v ${r.model.lambdaAway.toFixed(2)}.</p>
      <h4 class="sec">Head to head</h4>
      ${h.n ? `<p class="h2hsum"><strong>${esc(r.home.name)}</strong> ${h.winsH}W · ${h.draws}D · <strong>${esc(r.away.name)}</strong> ${h.winsA}W · ${(h.gfH + h.gfA).toFixed(1)} goals per game · both scored ${P(h.btts)}</p><ul class="h2h">${h2hRows}</ul>` : '<p class="meta">No previous meetings found.</p>'}
      <details class="tech"><summary>Every market (technical)</summary>
      <h4 class="sec">Every market</h4>
      <div class="tablewrap"><table class="mtab"><thead><tr><th>Market</th><th>Chance</th><th>Odds</th><th>Edge</th><th>Landed</th></tr></thead><tbody>${groups}</tbody></table></div>
      <p class="meta">Shaded rows fit your odds window. Edge = chance × bookmaker odds − 1, so a positive edge means the bookmaker pays more than the model thinks is fair. Corners and cards are not available from football-data.org.</p>
      </details>
      <p class="meta">This is a statistical estimate from past results only. It does not know about injuries, line-ups or the strength of past opponents.</p>`;
  }

  /* ---------- Parlays tab ---------- */
  const ymd = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const DAYS = { one: 'That day only', three: '3 days', week: '7 days' };
  const dayRange = (k, start) => { const a = start ? new Date(start + 'T12:00:00') : new Date(), b = new Date(a); b.setDate(b.getDate() + ({ one: 0, three: 2, week: 6 }[k] || 0)); return { dateFrom: ymd(a), dateTo: ymd(b) }; };
  const clock = iso => new Date(iso).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' });
  function parlayCard(pz) {
    const legs = pz.legs.map(l => `<li><span class="pg">${esc(l.home)} v ${esc(l.away)} <small>${esc(clock(l.kickoff))}${l.comp ? ' · ' + esc(l.comp) : ''}</small></span><strong>${esc(l.label)}</strong> <span class="pv">${P(l.p)}</span>${l.stats ? `<small>Landed ${esc(statLine(l))}</small>` : ''}</li>`).join('');
    return `<div class="bcard pz"><div class="bhead"><span class="blab">${esc(pz.label)}${pz.free ? ' · free tier' : ''} · ${pz.legs.length} game${pz.legs.length === 1 ? '' : 's'}</span><span class="bodds">${pz.est.toFixed(2)}</span></div>
      <ul class="blegs pzlegs">${legs}</ul><p class="bsum">${pz.legs.length === 1 ? 'Landing:' : 'All ' + pz.legs.length + ' landing:'} ${P(pz.p)} chance · fair odds ${pz.fair.toFixed(2)}${pz.long ? ' · long shot, keep the stake small' : ''}</p></div>`;
  }
  function slateHtml(r) {
    const cards = r.parlays.length ? `<div class="bgrid">${r.parlays.map(parlayCard).join('')}</div>` : '';
    const notes = (r.notes || []).map(n => `<p class="meta">${esc(n)}</p>`).join('');
    const games = r.games.map(g => `<li><span>${esc(g.home)} v ${esc(g.away)}</span><span>${esc(g.main.label)} ${P(g.main.p)}</span></li>`).join('');
    const skipped = r.skipped.length ? `<h4 class="sec">Left out</h4><ul class="h2h">${r.skipped.map(x => `<li><span>${esc(x.match)}</span><span>${esc(x.reason)}</span></li>`).join('')}</ul>` : '';
    const funnel = `<p class="meta"><strong>${r.slate}</strong> game${r.slate === 1 ? '' : 's'} found${r.extended ? ' (next two days included)' : ''} · <strong>${r.analysed}</strong> analysed · <strong>${r.usable}</strong> with a pick strong enough to use.</p>`;
    const why = !r.parlays.length && r.skipped.length ? `<h4 class="sec">Why games were left out</h4><ul class="h2h">${r.skipped.map(x => `<li><span>${esc(x.match)}</span><span>${esc(x.reason)}</span></li>`).join('')}</ul>` : '';
    return `${cards}${funnel}${notes}${why}<p class="meta">Looked at ${r.analysed} of ${r.slate} games. Used ${r.requests} request${r.requests === 1 ? '' : 's'} to football-data.org (the day's matches, plus a league's history only when it is out of date). Everything else came from the database.</p>
      <details class="tech"><summary>All games analysed</summary><ul class="h2h">${games}</ul>${skipped}</details>`;
  }
  async function viewParlays() {
    const past = await dbApi('GET', '/db/parlays', null, 'Parlays built earlier and how they ended. Read from the database, no football-data.org request.');
    const rows = past.parlays.slice(0, 15).map(p => `<li><span>${esc(p.slot)} ${Number(p.est).toFixed(2)}</span><span>${p.legs.map(l => esc(l.label) + ' (' + esc(l.home) + ')').join(' + ')} · <strong>${p.outcome == null ? 'waiting' : p.outcome ? 'won' : 'lost'}</strong></span></li>`).join('');
    return `
      <div class="cmp-head"><h3>Parlays</h3><p>Two-game parlays priced at about 2 odds, built from each game's main pick and the options under it, each game used once. The most likely to land is the Steady parlay, the free-tier ticket. Singles are single picks priced at about 2 odds. Big odds is one longer-priced ticket (about 4 to 9) with the best chance of landing at that price.</p></div>
      <div class="ctl"><label for="pstart">Starting</label><input class="txt-in" id="pstart" type="date" value="${esc(state.pstart || ymd(new Date()))}"><label for="pday">For</label><select id="pday">${Object.entries(DAYS).map(([k, v]) => `<option value="${k}"${(state.pday || 'three') === k ? ' selected' : ''}>${v}</option>`).join('')}</select>
        <button class="btn small" type="button" data-act="slate">Build parlays</button></div>
      <p class="meta" id="pmsg">Uses about 1 to 4 football-data.org requests: one for the games, one per league only when its history is out of date.</p>
      <div id="pzout"></div>
      <h4 class="sec">Earlier parlays</h4>
      <ul class="h2h">${rows || '<li><span>None yet.</span></li>'}</ul>
      <p class="meta">Odds shown are estimates of what a bookmaker would pay (fair odds less a small margin per game). Press Settle on the Learning tab after the games to record how they ended.</p>`;
  }

  /* ---------- Learning tab ---------- */
  const f1 = x => (x == null ? '–' : (x * 100).toFixed(1) + '%');
  const f3 = x => (x == null ? '–' : x.toFixed(3));
  async function viewLearning() {
    const r = await dbApi('GET', '/db/report', null, 'Everything the engine has stored: results, your bets, predictions and what it learned from them.');
    const c = r.counts, tr = r.trend; showDb();
    // The short, plain version. The numbers behind it are in the collapsed section below.
    const famsTop = r.style ? Object.entries(r.style.fam).sort((a, b) => b[1].share - a[1].share).slice(0, 3).map(x => x[0]) : [];
    const bst = tr.backtest.stages || []; const sets = [];
    let improving = 'Not enough settled results yet to tell whether it is improving.';
    if (tr.backtest.matches >= 60 && bst.length >= 2) { const d = bst[0].brier - bst[bst.length - 1].brier; improving = d > 0.003 ? 'Its predictions are getting more accurate as it learns.' : d < -0.003 ? 'Its accuracy has not improved yet.' : 'Its accuracy is about flat so far.'; }
    if (r.style) sets.push(`Learned from <strong>${r.style.total}</strong> of your bets (${Math.round(r.betWin * 100)}% won) and <strong>${c.matches}</strong> stored matches.`);
    if (famsTop.length) sets.push(`It leans toward the markets you favour most: ${famsTop.map(esc).join(', ')}.`);
    if (r.window) sets.push(`Default odds window follows how you bet: ${r.window.min.toFixed(2)} to ${r.window.max.toFixed(2)}.`);
    if (r.tickets) sets.push(`Your ${r.tickets.count} tickets averaged ${r.tickets.avgLegs.toFixed(1)} legs; ${r.tickets.won ? r.tickets.won + ' came in' : 'none has come in yet'}.`);
    sets.push(esc(improving));
    if (r.builders && r.builders.n) sets.push(`Bet builders: ${r.builders.hits || 0} of ${r.builders.n} landed (the engine expected about ${(r.builders.said * r.builders.n).toFixed(1)}).`);
    sets.push(`${c.settledPredictions} predictions settled, ${c.pendingPredictions} waiting for a result.`);
    const stage = t => t && t.stages && t.stages.length ? t.stages.map(s => f3(s.brier)).join(' → ') + ` (${t.matches} matches)` : 'not enough settled predictions yet';
    const famRows = r.families.map(f => `<tr><td>${esc(f.family)}</td><td>${f.n}</td><td>${f1(f.avgChance)}</td><td>${f1(f.hitRate)}</td><td>${f3(f.brier)}</td><td>${f.weights ? Math.round(f.weights.model * 100) + ' / ' + Math.round(f.weights.stats * 100) + ' / ' + Math.round(f.weights.h2h * 100) : '–'}</td></tr>`).join('');
    const mkRows = r.markets.slice(0, 14).map(m => `<tr><td>${esc(m.key)}</td><td>${m.n}</td><td>${f1(m.avgRaw)}</td><td>${f1(m.hitRate)}</td><td>${f3(m.brier)}</td></tr>`).join('');
    const calRows = r.calibration.map(b => `<tr><td>${esc(b.bin)}</td><td>${b.n}</td><td>${f1(b.said)}</td><td>${f1(b.actual)}</td></tr>`).join('');
    const ruleRows = r.rules.map(x => `<tr><td>${esc(RULE_NAMES[x.id] || x.id)}<small>${esc(x.description)}</small></td><td>${x.weight.toFixed(2)}</td><td>${x.fired}</td><td>${x.accuracy == null ? '–' : f1(x.accuracy)}</td><td><label class="chk"><input type="checkbox" data-act="rule" data-id="${esc(x.id)}"${x.enabled ? ' checked' : ''}> on</label></td></tr>`).join('');
    const styleRows = (r.bets || []).slice(0, 12).map(b => `<tr><td>${esc(b.family)}${b.market_key ? ' · ' + esc(b.market_key) : ''}</td><td>${b.n}</td><td>${b.wins}</td><td>${(b.avg_odds || 0).toFixed(2)}</td></tr>`).join('');
    const logRows = (r.log || []).map(l => { let d = {}; try { d = JSON.parse(l.detail); } catch (e) {} return `<li><span>${esc(new Date(l.at).toLocaleString())}</span><span>${esc(l.kind)}: ${d.predictions || 0} predictions, ${d.bets || 0} bets, ${d.blend || 0} weight updates, ${d.rulesUpdated || 0} rule updates</span></li>`; }).join('');
    const tp = x => x && x.n ? `${f1(x.hit)} of ${x.n}` : 'none yet';
    return `
      <div class="cmp-head"><h3>What the engine has learned</h3></div>
      <ul class="bul learnsum">${sets.map(x => `<li>${x}</li>`).join('')}</ul>
      <div class="ctl"><button class="btn small" type="button" data-act="settle">Settle finished matches and learn</button>
        <label for="sy">Download season</label><input class="txt-in" id="sc" placeholder="PL" size="4" value="${esc(state.code)}"><input class="num-in" id="sy" placeholder="2025" value="${new Date().getFullYear() - 1}">
        <button class="btn small" type="button" data-act="sync">Download results</button>
        <button class="btn small" type="button" data-act="backtest">Train on stored history</button></div>
      <p class="meta" id="lmsg">Settle checks matches you have predicted, fetches their final scores, and updates what the engine has learned. Train replays stored matches in date order (predict, check, learn) so the engine does not start from zero.</p>
      <details class="tech"><summary>Technical details (tables)</summary>
      <h4 class="sec">Is it improving? Brier score (lower is better)</h4>
      <p class="meta">Training run: ${esc(stage(tr.backtest))}<br>Live predictions: ${esc(stage(tr.live))}<br>Its top-ranked pick landed: training ${tp(r.topPick.backtest)} · live ${tp(r.topPick.live)}</p>
      <h4 class="sec">Trust per market family</h4>
      <div class="tablewrap"><table class="mtab"><thead><tr><th>Family</th><th>Predictions</th><th>Avg chance</th><th>Happened</th><th>Brier</th><th title="Trust in goals model / recent matches / head to head, in %">Trust %</th></tr></thead><tbody>${famRows || '<tr><td colspan="6">Nothing settled yet.</td></tr>'}</tbody></table></div>
      <h4 class="sec">Reasoning rules</h4>
      <div class="tablewrap"><table class="mtab"><thead><tr><th>Rule</th><th>Weight</th><th>Fired</th><th>Right</th><th></th></tr></thead><tbody>${ruleRows}</tbody></table></div>
      <p class="meta">A rule's weight starts at 1.00 and moves between 0 and 2 as its calls prove right or wrong. These are starter rules; your own reasoning patterns replace them in rules.js.</p>
      <h4 class="sec">When it said X%, how often did it happen?</h4>
      <div class="tablewrap"><table class="mtab"><thead><tr><th>Said</th><th>Predictions</th><th>Avg said</th><th>Happened</th></tr></thead><tbody>${calRows || '<tr><td colspan="4">Nothing settled yet.</td></tr>'}</tbody></table></div>
      <h4 class="sec">Markets with most results</h4>
      <div class="tablewrap"><table class="mtab"><thead><tr><th>Market</th><th>n</th><th>Avg chance</th><th>Happened</th><th>Brier</th></tr></thead><tbody>${mkRows || '<tr><td colspan="5">Nothing settled yet.</td></tr>'}</tbody></table></div>
      <h4 class="sec">Your betting style</h4>
      <p class="meta">${r.style ? `${r.style.total} settled bets, ${f1(r.betWin)} won.` : 'No bets stored.'} ${r.window ? `You usually bet between ${r.window.min.toFixed(2)} and ${r.window.max.toFixed(2)}, which is the default window.` : ''}</p>
      <div class="tablewrap"><table class="mtab"><thead><tr><th>Market</th><th>Bets</th><th>Won</th><th>Avg odds</th></tr></thead><tbody>${styleRows}</tbody></table></div>
      ${r.tickets ? `<h4 class="sec">Your tickets</h4><p class="meta">${r.tickets.count} accumulators, ${r.tickets.won} won. Average ${r.tickets.avgLegs.toFixed(1)} legs; each leg wins ${f1(r.tickets.legWinRate)} of the time, but a ticket needs every leg, so one miss loses it.</p>
      <div class="tablewrap"><table class="mtab"><thead><tr><th>Ticket</th><th>Legs won</th><th>Combined odds</th><th>Result</th></tr></thead><tbody>${r.tickets.list.map(t => `<tr><td>${esc(t.ticket)}</td><td>${t.won} / ${t.legs}</td><td>${t.odds.toFixed(2)}</td><td>${esc(t.result)}</td></tr>`).join('')}</tbody></table></div>` : ''}
      <h4 class="sec">Learning log</h4><ul class="h2h">${logRows || '<li><span>No learning yet.</span></li>'}</ul>
      </details>
      <p class="meta"><button class="btn small" type="button" data-act="reset">Reset what was learned</button> Matches and your bets are kept.</p>`;
  }

  async function loadTab(force = false) {
    if (state.tab !== 'learning' && state.tab !== 'parlays' && !state.comps.length) return;
    const code = state.code, run = ++state.run, panel = $('#panel');
    panel.innerHTML = '<p class="loading">Loading…</p>';
    try {
      let html;
      if (state.tab === 'standings') {
        const d = await api(`/competitions/${code}/standings`, { force, why: 'Asks for the league table of one competition.', reads: 'standings[].table[]: position, team.name, playedGames, won, draw, lost, goalDifference, points, form' });
        const n = (d.standings || []).filter(s => s.type === 'TOTAL').reduce((a, g) => a + (g.table || []).length, 0);
        if (run === state.run) { setStat('#s-teams', n || '—'); $('#d-teams').textContent = 'In ' + (comp() ? comp().name : code) + '. Source: standings table'; }
        html = viewStandings(d);
      } else if (state.tab === 'matches') {
        const q = new URLSearchParams();
        if (state.matchday) q.set('matchday', state.matchday);
        if (state.status) q.set('status', state.status);
        const qs = q.toString();
        const d = await api(`/competitions/${code}/matches${qs ? '?' + qs : ''}`, { force, why: 'Lists matches of one competition. Matchday and status are query filters in the URL.', reads: 'matches[]: utcDate, status, homeTeam, awayTeam, score.fullTime' });
        html = viewMatches(d);
      } else if (state.tab === 'scorers') {
        const d = await api(`/competitions/${code}/scorers?limit=${state.limit}`, { force, why: 'Lists top scorers. The limit filter controls how many come back (default is 10).', reads: 'scorers[]: player.name, team.name, playedMatches, goals, assists, penalties' });
        html = viewScorers(d);
      } else if (state.tab === 'parlays') {
        html = await viewParlays();
      } else if (state.tab === 'learning') {
        html = await viewLearning();
      } else if (state.tab === 'compare') {
        html = state.fixture ? await runCompare(code, force) : await viewFixtures(code, force);
      } else {
        const d = await api(`/competitions/${code}/teams`, { force, why: 'Lists every team in the competition.', reads: 'teams[]: name, crest, venue, founded, clubColors' });
        if (run === state.run) { setStat('#s-teams', d.count ?? (d.teams || []).length); $('#d-teams').textContent = 'In ' + (comp() ? comp().name : code) + '. Source: /teams'; }
        html = viewTeams(d);
      }
      if (run === state.run) panel.innerHTML = html;
    } catch (e) {
      if (run === state.run) panel.innerHTML = `<div class="err">${esc(e.message)}</div>`;
    }
  }

  async function loadToday() {
    try {
      const d = await api('/matches', { why: 'Asks for today\'s matches across the competitions on your plan.', reads: 'resultSet.count, matches[]' });
      setStat('#s-today', d.resultSet && d.resultSet.count != null ? d.resultSet.count : (d.matches || []).length);
      $('#d-today').textContent = 'Across your plan. Source: /matches';
    } catch (e) { setStat('#s-today', '—'); $('#d-today').textContent = e.message; }
  }

  function populateSelect() {
    const sel = $('#comp');
    sel.innerHTML = state.comps.map(c => `<option value="${esc(c.code)}">${esc(c.name)}${c.area ? ' · ' + esc(c.area.name) : ''}</option>`).join('');
    if (!state.comps.some(c => c.code === state.code)) state.code = state.comps[0] && state.comps[0].code;
    sel.value = state.code; sel.disabled = false; $('#refresh').disabled = false;
    const c = comp(); state.matchday = c && c.currentSeason && c.currentSeason.currentMatchday ? c.currentSeason.currentMatchday : '';
    updateMeta();
  }

  async function connect() {
    const v = $('#key').value.trim();
    state.key = v; try { v ? localStorage.setItem('footix_key', v) : localStorage.removeItem('footix_key'); } catch (e) {}
    state.cache.clear();
    setStatus('Connecting…');
    try {
      const d = await api('/competitions', { force: true, why: 'First call: lists every competition your plan can see.', reads: 'competitions[]: name, code, area.name, currentSeason (dates and currentMatchday)' });
      state.comps = d.competitions || [];
      if (!state.comps.length) { setStatus('Connected, but your plan lists no competitions.', 'bad'); return; }
      populateSelect();
      setStat('#s-comps', d.count ?? state.comps.length);
      $('#d-comps').textContent = 'Available on your plan. Source: /competitions';
      setStatus('Connected. ' + state.comps.length + ' competitions available.', 'ok');
      await Promise.allSettled([loadToday(), loadTab()]);
    } catch (e) { setStatus(e.message, 'bad'); }
  }

  /* events */
  $('#connect-btn').addEventListener('click', connect);
  $('#key').addEventListener('keydown', e => { if (e.key === 'Enter') connect(); });
  $('#start').addEventListener('click', () => setTimeout(() => $('#key').focus(), 350));
  $('#comp').addEventListener('change', e => {
    state.code = e.target.value; state.fixture = null;
    const c = comp(); state.matchday = c && c.currentSeason && c.currentSeason.currentMatchday ? c.currentSeason.currentMatchday : '';
    updateMeta(); loadTab();
  });
  $('#refresh').addEventListener('click', () => loadTab(true));
  document.querySelectorAll('.tab').forEach(b => b.addEventListener('click', () => {
    state.tab = b.dataset.tab;
    document.querySelectorAll('.tab').forEach(x => x.setAttribute('aria-selected', String(x === b)));
    loadTab();
  }));
  function goTab(t) {
    state.tab = t;
    document.querySelectorAll('.tab').forEach(x => x.setAttribute('aria-selected', String(x.dataset.tab === t)));
  }
  $('#panel').addEventListener('click', async e => {
    const act = e.target.closest('[data-act]');
    if (act && act.dataset.act !== 'rule') {
      const a = act.dataset.act, say = t => { const el = $('#pmsg') || $('#lmsg') || $('#betmsg'); if (el) el.textContent = t; };
      try {
        if (a === 'slate') {
          state.pday = $('#pday').value; state.pstart = $('#pstart').value || ymd(new Date()); act.disabled = true; say('Fetching the games and checking league history, then analysing every game. This can take a few seconds…');
          const r = await dbApi('POST', '/db/slate', dayRange(state.pday, state.pstart), 'One request for the games in the range, one per league whose history is out of date, then all analysis from the database.');
          $('#pzout').innerHTML = slateHtml(r); act.disabled = false;
          say(r.parlays.length ? `Built ${r.parlays.length} parlay${r.parlays.length === 1 ? '' : 's'}.` : 'No parlay could be built. The reason is below.');
        } else if (a === 'logbet') {
          const odds = parseFloat($('#bo').value), stake = $('#bs').value === '' ? null : parseFloat($('#bs').value);
          if (!(odds > 1)) return say('Enter the odds you took, for example 1.50.');
          await dbApi('POST', '/db/bets', { matchId: Number(act.dataset.match), market_key: $('#bm').value, odds, stake }, 'Saves your bet. It settles itself once the match is finished.');
          say('Saved. It will settle automatically and count toward your style.');
        } else if (a === 'settle') {
          act.disabled = true; say('Checking results…');
          const s = await dbApi('POST', '/db/settle', {}, 'Fetches final scores for matches you predicted, settles predictions and bets, and updates the learned weights.');
          await loadTab(); say(`Settled ${s.predictions} predictions and ${s.bets} bets across ${s.matches} matches. ${s.waiting} matches still waiting.${s.errors && s.errors.length ? ' ' + s.errors[0] : ''}`);
        } else if (a === 'sync') {
          act.disabled = true; say('Downloading…');
          const out = await dbApi('POST', '/db/sync', { comp: $('#sc').value.trim(), season: $('#sy').value.trim() }, 'Downloads a whole season of finished matches into the database (one request).');
          await loadTab(); say(`Saved ${out.saved} matches. The database now holds ${out.finished} finished matches.`);
        } else if (a === 'backtest') {
          act.disabled = true; say('Training, this can take a little while…');
          const out = await dbApi('POST', '/db/backtest', { comp: $('#sc').value.trim() || null }, 'Replays stored matches in date order: predict from earlier results only, check, learn.');
          await loadTab(); say(`Trained on ${out.predicted} matches.`);
        } else if (a === 'reset') {
          await dbApi('POST', '/db/reset', { dropBacktest: true }, 'Clears learned weights and training predictions. Matches and bets stay.');
          await loadTab();
        }
      } catch (err) { say(err.message); act.disabled = false; }
      return;
    }
    const o = e.target.closest('[data-oddsfix],[data-oddsrefresh],[data-useodds],[data-copy]');
    if (o) {
      if (o.dataset.copy) {
        const el = document.getElementById(o.dataset.copy);
        try { navigator.clipboard.writeText(el.textContent).then(() => { o.textContent = 'Copied'; }, () => { o.textContent = 'Select the text and copy'; }); } catch (err) { o.textContent = 'Select the text and copy'; }
        return;
      }
      if (o.dataset.oddsfix) {
        const cand = (state.lastOddsCandidates || []).find(x => String(x.fixtureId) === o.dataset.oddsfix);
        if (cand) { state.teamMap = Odds.learn(state.teamMap, state.fixture, cand); lsSet('footix_teams', state.teamMap); }
      }
      if (o.dataset.oddsrefresh) state.oddsForce = true;
      if (o.dataset.useodds) state.useAnyway[state.fixture.id] = true;
      loadTab(); return;
    }
    const b = e.target.closest('[data-cmp],[data-back]'); if (!b) return;
    if (b.dataset.cmp) { state.fixture = state.matchIndex.get(Number(b.dataset.cmp)) || null; goTab('compare'); }
    else { state.fixture = null; }
    loadTab();
  });
  $('#panel').addEventListener('change', e => {
    if (e.target.dataset && e.target.dataset.act === 'rule') { dbApi('POST', '/db/rule', { id: e.target.dataset.id, enabled: e.target.checked }, 'Turns one reasoning rule on or off.').catch(() => {}); return; }
    const k = e.target.dataset && e.target.dataset.ctl; if (!k) return;
    if (k === 'book') { state.oddsBook = e.target.value.trim().toLowerCase() || 'pinnacle'; lsSet('footix_book', state.oddsBook); }
    else if (k === 'okey') { state.oddsKey = e.target.value.trim(); lsSet('footix_okey', state.oddsKey); }
    else if (k === 'tournpick') { if (!e.target.value) return; state.tourn[state.code] = Number(e.target.value); lsSet('footix_tourn', state.tourn); }
    else if (k === 'allowfair') { state.allowFair = e.target.checked; lsSet('footix_allowfair', state.allowFair); }
    else if (k === 'limit' || k === 'n') state[k] = Number(e.target.value); else if (k === 'oddsMin' || k === 'oddsMax') state[k] = parseFloat(e.target.value) || null; else state[k] = e.target.value.trim();
    loadTab();
  });
  $('#try').addEventListener('submit', async e => {
    e.preventDefault();
    let p = $('#custom').value.trim();
    if (!p) return;
    if (p.startsWith(BASE)) p = p.slice(BASE.length);
    if (!p.startsWith('/')) p = '/' + p;
    try { await api(p, { force: true, why: 'A request you typed yourself.', reads: 'Nothing. The page only shows the raw response here.' }); } catch (err) { /* the log already shows what happened */ }
  });
})();
