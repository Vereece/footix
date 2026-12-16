// Footix server. Zero dependencies. Needs Node 22.5 or newer for the built-in SQLite.
// Run:  node server.js   then open http://localhost:3000
//
// Why this exists: the browser calls THIS server (/api/...), and this server calls
// football-data.org with your key. That avoids browser cross-site (CORS) blocks and
// keeps the key out of the page.
// Node prints a scary "experimental" notice for its built-in SQLite. It is harmless, so hide just that one.
const _emit = process.emitWarning;
process.emitWarning = (w, ...a) => (/SQLite/i.test(String(w)) ? undefined : _emit.call(process, w, ...a));
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

// Tiny .env reader (so you do not need any packages)
try {
  for (const line of fs.readFileSync(path.join(__dirname, '.env'), 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
} catch (e) { /* no .env file, that is fine */ }

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || (process.env.PORT ? '0.0.0.0' : '127.0.0.1'); // on your computer only you can reach it; on a host (PORT is set) it listens publicly, so ACCESS_PASSWORD is required below
const PUBLIC = !['127.0.0.1', 'localhost', '::1'].includes(HOST);
const PASSWORD = process.env.ACCESS_PASSWORD || '';
const UPSTREAM = (process.env.UPSTREAM || 'https://api.football-data.org/v4').replace(/\/$/, '');
const ENV_KEY = process.env.FOOTBALL_DATA_KEY || '';
const ODDS_UPSTREAM = (process.env.ODDS_UPSTREAM || 'https://api.oddspapi.io/v4').replace(/\/$/, '');
const ODDS_KEY = process.env.ODDSPAPI_KEY || '';

// Password gate. Anyone who can reach a hosted Footix could spend your football-data key and change your database,
// so when it listens publicly it refuses to start without ACCESS_PASSWORD (set ALLOW_OPEN=1 only if you know why).
if (PUBLIC && !PASSWORD && process.env.ALLOW_OPEN !== '1') {
  console.error('Refusing to start: Footix is listening on ' + HOST + ' with no ACCESS_PASSWORD. Set ACCESS_PASSWORD to a long password, then start again.');
  process.exit(1);
}
const sha = x => crypto.createHash('sha256').update(String(x)).digest();
const fails = new Map(); // ip -> { n, t }: 10 wrong passwords in 15 minutes locks that address for the rest of the window
function gate(req, res) {
  if (!PASSWORD) return true;
  const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress || '?';
  const f = fails.get(ip);
  if (f && Date.now() - f.t > 15 * 60 * 1000) fails.delete(ip);
  const cur = fails.get(ip);
  if (cur && cur.n >= 10) { send(res, 429, 'Too many wrong passwords. Try again in 15 minutes.'); return false; }
  const m = /^Basic (.+)$/.exec(req.headers.authorization || '');
  const given = m ? Buffer.from(m[1], 'base64').toString('utf8').split(':').slice(1).join(':') : '';
  if (m && crypto.timingSafeEqual(sha(given), sha(PASSWORD))) { fails.delete(ip); return true; }
  if (m) fails.set(ip, { n: (cur ? cur.n : 0) + 1, t: cur ? cur.t : Date.now() });
  send(res, 401, 'Password needed.', { 'WWW-Authenticate': 'Basic realm="Footix", charset="UTF-8"' });
  return false;
}

const FILES = { '/': 'index.html', '/index.html': 'index.html', '/styles.css': 'styles.css', '/app.js': 'app.js', '/engine.js': 'engine.js', '/rules.js': 'rules.js', '/slip.js': 'slip.js', '/parlays.js': 'parlays.js', '/odds.js': 'odds.js' };

// Database (SQLite). Holds match history, your bets, every prediction and what the engine has learned.
const Store = require('./store.js');
const Routes = require('./routes.js');
const DB_FILE = process.env.FOOTIX_DB || path.join(__dirname, 'data', 'footix.db');
let db = null, dbError = '', seeded = { added: 0 };
try {
  db = Store.init(DB_FILE);
  seeded = Store.importBetsFile(db, path.join(__dirname, 'data', 'my-bets.csv'));
} catch (e) { dbError = e.message; }

async function fdGet(p, hdrKey) {
  const key = ENV_KEY || hdrKey || '';
  if (!key) return { status: 401, body: { message: 'No football-data.org key. Put FOOTBALL_DATA_KEY in .env or paste it into the page.' } };
  console.log('GET', p);
  try {
    const up = await fetch(UPSTREAM + p, { headers: { 'X-Auth-Token': key } });
    let body = null; try { body = await up.json(); } catch (e) { body = null; }
    return { status: up.status, body };
  } catch (err) { return { status: 502, body: { message: 'The server could not reach football-data.org: ' + (err.cause && err.cause.code || err.message) } }; }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let d = ''; req.on('data', c => { d += c; if (d.length > 2e6) { reject(new Error('Body too large')); req.destroy(); } });
    req.on('end', () => { try { resolve(d ? JSON.parse(d) : {}); } catch (e) { reject(new Error('Bad JSON')); } });
    req.on('error', reject);
  });
}

async function dbRoute(req, res, url) {
  if (!db) return json(res, 503, { error: 'The database is not running: ' + dbError, message: 'The database is not running: ' + dbError });
  try {
    const body = req.method === 'POST' ? await readBody(req) : {};
    const hk = req.headers['x-football-key'] || '';
    const out = await Routes.handle({ db, fdGet: p => fdGet(p, hk) }, req.method, url.pathname, body);
    const status = out && out.status && out.error ? out.status : 200;
    json(res, status, out);
  } catch (e) {
    console.log('DB route error:', e.message);
    json(res, e.status && e.status >= 400 && e.status < 600 ? e.status : 500, { error: e.message, message: e.message });
  }
}
const TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8' };
const PASS = ['content-type', 'x-requests-available-minute', 'x-requestcounter-reset', 'x-authenticated-client'];

// OddsPapi has a small monthly quota, so answers are kept in memory for a while.
// Tournament lists change rarely (24 hours). Odds are kept for 30 minutes.
// The page sends X-Refresh: 1 when you press "Refresh odds" to skip this.
const oddsCache = new Map();
const ttlFor = p => (p.endsWith('/tournaments') ? 24 * 3600e3 : 30 * 60e3);

async function oddsProxy(req, res, url) {
  const key = ODDS_KEY || req.headers['x-odds-key'] || '';
  if (!key) return json(res, 401, { message: 'No OddsPapi key. Put ODDSPAPI_KEY=yourkey in the .env file next to server.js and restart, or paste it into the page.' });
  const sub = url.pathname.slice(5); // after "/odds"
  if (!/^\/[a-z0-9\-_\/]+$/i.test(sub)) return json(res, 400, { message: 'Bad path.' });
  const q = new URLSearchParams(url.search); q.delete('apiKey');
  const cacheKey = sub + '?' + q.toString();
  const hit = oddsCache.get(cacheKey);
  if (hit && Date.now() - hit.t < ttlFor(sub) && req.headers['x-refresh'] !== '1') {
    console.log('ODDS cache hit', cacheKey);
    return send(res, 200, hit.body, { 'Content-Type': 'application/json', 'X-Footix-Cache': 'HIT', 'X-Footix-Age': String(Math.round((Date.now() - hit.t) / 1000)) });
  }
  const target = new URL(ODDS_UPSTREAM + sub);
  q.forEach((v, k) => target.searchParams.set(k, v));
  target.searchParams.set('apiKey', key);
  console.log('ODDS GET', cacheKey); // the key is never printed
  const hdrs = { 'User-Agent': 'Footix/1.0', Accept: 'application/json' };
  const tryFetch = async () => { const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 20000); try { return await fetch(target, { headers: hdrs, signal: ctl.signal }); } finally { clearTimeout(t); } };
  try {
    let up;
    try { up = await tryFetch(); }
    catch (first) { console.log('ODDS network error, retrying once:', first.name === 'AbortError' ? 'timeout' : (first.cause && first.cause.code || first.message)); await new Promise(r => setTimeout(r, 1200)); up = await tryFetch(); }
    const body = Buffer.from(await up.arrayBuffer());
    if (up.status === 200) oddsCache.set(cacheKey, { t: Date.now(), body });
    else console.log('ODDS upstream answered', up.status, 'for', cacheKey, '->', body.toString('utf8').replace(/\s+/g, ' ').slice(0, 300));
    send(res, up.status, body, { 'Content-Type': up.headers.get('content-type') || 'application/json', 'X-Footix-Cache': 'MISS' });
  } catch (err) {
    const code = err.name === 'AbortError' ? 'no answer within 20 seconds' : (err.cause && err.cause.code || err.message);
    console.log('ODDS could not connect:', code);
    send(res, 502, JSON.stringify({ message: 'Your Footix server could not reach OddsPapi (' + code + '). This is a connection problem on your computer or network, not an OddsPapi error. Run: node check-odds.js' }), { 'Content-Type': 'application/json', 'X-Footix-Source': 'server' });
  }
}

function send(res, status, body, headers = {}) {
  res.writeHead(status, { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', ...headers });
  res.end(body);
}
const json = (res, status, obj) => send(res, status, JSON.stringify(obj), { 'Content-Type': 'application/json' });

async function proxy(req, res, url) {
  const key = ENV_KEY || req.headers['x-football-key'] || '';
  if (!key) return json(res, 401, { message: 'No API key. Put FOOTBALL_DATA_KEY=yourkey in the .env file next to server.js and restart, or paste the key into the page.' });
  const target = new URL(UPSTREAM + url.pathname.slice(4) + url.search);
  if (!target.href.startsWith(UPSTREAM + '/')) return json(res, 400, { message: 'Bad path.' });
  console.log('GET', target.pathname + target.search);
  try {
    const up = await fetch(target, { headers: { 'X-Auth-Token': key } });
    const headers = {};
    for (const h of PASS) if (up.headers.get(h)) headers[h] = up.headers.get(h);
    send(res, up.status, Buffer.from(await up.arrayBuffer()), headers);
  } catch (err) {
    json(res, 502, { message: 'The server could not reach football-data.org: ' + (err.cause && err.cause.code || err.message) });
  }
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname === '/healthz') return send(res, 200, 'ok');   // for the host's health check; reveals nothing
  if (!gate(req, res)) return;
  if (url.pathname.startsWith('/db/')) return dbRoute(req, res, url);
  if (req.method !== 'GET') return json(res, 405, { message: 'GET only (database routes accept POST).' });
  if (url.pathname === '/api/health') return json(res, 200, { hasKey: Boolean(ENV_KEY), hasOddsKey: Boolean(ODDS_KEY) });
  if (url.pathname.startsWith('/odds/')) return oddsProxy(req, res, url);
  if (url.pathname.startsWith('/api/')) return proxy(req, res, url);
  const file = FILES[url.pathname];
  if (!file) return send(res, 404, 'Not found');
  fs.readFile(path.join(__dirname, file), (err, data) => err ? send(res, 500, 'Read error') : send(res, 200, data, { 'Content-Type': TYPES[path.extname(file)] }));
}).listen(PORT, HOST, () => {
  console.log(`Footix running at http://localhost:${PORT}`);
  console.log('Node ' + process.version);
  if (db) {
    const n = q => db.get(q).c;
    console.log('Database ready: ' + DB_FILE);
    console.log(`  ${n('SELECT COUNT(*) AS c FROM bets')} of your bets${seeded.added ? ` (${seeded.added} just imported from data/my-bets.csv)` : ''} are being learned from`);
    console.log(`  ${n("SELECT COUNT(*) AS c FROM matches WHERE status='FINISHED'")} finished matches stored, ${n('SELECT COUNT(*) AS c FROM predictions')} predictions saved`);
    if (!n("SELECT COUNT(*) AS c FROM matches WHERE status='FINISHED'")) console.log('  No match history yet. It fills as you use Compare, or open the Learning tab and press Download results.');
  } else {
    console.log('DATABASE NOT RUNNING: ' + dbError);
    const [maj, min] = process.versions.node.split('.').map(Number);
    console.log((maj > 22 || (maj === 22 && min >= 5)) ? '  Your Node (' + process.version + ') is new enough, so this is a file or permission problem with the database path above.' : '  Fix: install Node 22.5 or newer (you have ' + process.version + '), or run:  npm install better-sqlite3');
    console.log('  The league tables, fixtures and scorers still work, but Compare and Learning need the database.');
  }
  console.log(ENV_KEY ? 'API key loaded from .env' : 'No key in .env yet. You can paste it into the page instead.');
  console.log(ODDS_KEY ? 'OddsPapi key loaded from .env' : 'No ODDSPAPI_KEY in .env yet. Bookmaker odds stay off until you add it.');
  console.log(PASSWORD ? 'Password protection is ON.' : 'Password protection is off (fine on your own computer).');
});

// The host stops the app on every deploy: finish what is running and close the database cleanly.
['SIGTERM', 'SIGINT'].forEach(sig => process.on(sig, () => {
  console.log(sig + ' received, shutting down');
  setTimeout(() => process.exit(0), 8000).unref();
  server.close(() => { try { if (db) db.close(); } catch (e) { /* already closed */ } process.exit(0); });
}));
