// Footix connection checker. Run:  node check-odds.js
// It tests, step by step, whether THIS computer can reach OddsPapi, and prints what went wrong.
// Your key is read from .env and is never printed.
const fs = require('fs');
const path = require('path');
const dns = require('dns').promises;

try {
  for (const line of fs.readFileSync(path.join(__dirname, '.env'), 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
} catch (e) { /* no .env */ }

const KEY = process.env.ODDSPAPI_KEY || '';
const BASE = (process.env.ODDS_UPSTREAM || 'https://api.oddspapi.io/v4').replace(/\/$/, '');
const host = new URL(BASE).hostname;
const line = (ok, text) => console.log((ok === true ? '  OK    ' : ok === false ? '  FAIL  ' : '        ') + text);
const why = e => (e && e.cause && (e.cause.code || e.cause.message)) || (e && e.message) || String(e);

async function get(url, headers = {}) {
  const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 20000);
  const t0 = Date.now();
  try {
    const r = await fetch(url, { headers, signal: ctl.signal });
    const body = await r.text();
    return { status: r.status, ms: Date.now() - t0, type: r.headers.get('content-type') || '', server: r.headers.get('server') || '', body };
  } catch (e) { return { error: e.name === 'AbortError' ? 'no answer within 20 seconds (timeout)' : why(e), ms: Date.now() - t0 }; }
  finally { clearTimeout(t); }
}
const snip = s => String(s).replace(/\s+/g, ' ').slice(0, 220);

(async () => {
  console.log('\nFootix connection check\n');
  line(null, 'Node ' + process.version + (parseInt(process.version.slice(1)) < 18 ? '  (too old, install Node 18 or newer)' : ''));
  line(KEY ? true : false, KEY ? 'ODDSPAPI_KEY found in .env (' + KEY.length + ' characters)' : 'No ODDSPAPI_KEY in .env');

  // 1. DNS
  let dnsOk = false;
  try { const a = await dns.lookup(host); dnsOk = true; line(true, host + ' found at ' + a.address); }
  catch (e) { line(false, 'Cannot look up ' + host + ' (' + why(e) + '). Your network, DNS or ISP is not resolving it.'); }

  // 2. Can we reach anything else? (separates "my internet" from "OddsPapi")
  const fd = await get('https://api.football-data.org/v4/competitions/PL');
  line(!fd.error, fd.error ? 'football-data.org is also unreachable (' + fd.error + '). This looks like your internet connection or firewall.' : 'football-data.org reachable (HTTP ' + fd.status + ')');

  if (!dnsOk) return verdict('dns');

  // 3. OddsPapi without the key: any HTTP answer, even 401, proves the route works
  const bare = await get(BASE + '/tournaments?sportId=10');
  if (bare.error) { line(false, 'Cannot connect to OddsPapi (' + bare.error + ')'); return verdict(fd.error ? 'internet' : 'blocked'); }
  line(true, 'OddsPapi answered without a key: HTTP ' + bare.status + ' (' + bare.ms + ' ms)' + (bare.server ? ', server: ' + bare.server : ''));
  if (bare.status >= 500) console.log('        Body: ' + snip(bare.body));

  // 4. With the key, default client
  if (!KEY) return verdict('nokey');
  const u = BASE + '/tournaments?sportId=10&apiKey=' + encodeURIComponent(KEY);
  const a = await get(u);
  report('With your key', a);

  // 5. With a plain User-Agent, in case the default one is refused
  const b = await get(u, { 'User-Agent': 'Footix/1.0', Accept: 'application/json' });
  report('With a plain User-Agent', b);

  // 6. The odds call
  if (a.status === 200 || b.status === 200) {
    const o = await get(BASE + '/odds-by-tournaments?bookmaker=pinnacle&tournamentIds=17&apiKey=' + encodeURIComponent(KEY), { 'User-Agent': 'Footix/1.0', Accept: 'application/json' });
    report('Odds request (pinnacle, Premier League)', o);
  }
  verdict((a.status === 200 || b.status === 200) ? 'ok' : (a.status === 401 || a.status === 403) ? 'key' : (a.status >= 500 || b.status >= 500) ? 'upstream' : 'other');

  function report(label, r) {
    if (r.error) return line(false, label + ': ' + r.error);
    line(r.status === 200, label + ': HTTP ' + r.status + ' (' + r.ms + ' ms)' + (r.status === 200 ? '' : '  ' + snip(r.body)));
  }
  function verdict(v) {
    const msg = {
      ok: 'Everything works from this computer. If the page still fails, restart "node server.js" and send me the red line in its window.',
      dns: 'Your computer cannot find OddsPapi\'s address. Try another network or a different DNS (for example 1.1.1.1 or 8.8.8.8), or a VPN, then run this again.',
      internet: 'Your internet connection or firewall is blocking outgoing requests. Fix that first.',
      blocked: 'Other sites work but OddsPapi does not. Your network or ISP may be blocking it. Try a VPN or another network (for example your phone hotspot) and run this again.',
      nokey: 'Add ODDSPAPI_KEY=yourkey to the .env file and run this again.',
      key: 'OddsPapi reached but refused the key. Copy the key again from your OddsPapi account settings.',
      upstream: 'OddsPapi itself is returning server errors. Nothing on your side is wrong. Wait and retry, or write to contact@55-tech.com with the lines above.',
      other: 'Unexpected answer. Send me this whole output.'
    }[v];
    console.log('\nResult: ' + msg + '\n');
  }
})();
