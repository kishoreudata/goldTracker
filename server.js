/**
 * gold.udata.in — Metal Prices Server
 *
 * Strategy: fetch metals.dev API ONCE PER DAY only.
 * - Prices stored in ./cache/prices_YYYY-MM-DD.json
 * - On every request (including after Render spin-down wake), check if
 *   today's cache file exists → serve instantly, zero API calls.
 * - Only calls metals.dev if today's file is missing (i.e. once per day).
 * - This uses ~30 req/month, well within the 100/month free tier.
 *
 * SETUP:
 *   1. Get free API key at https://metals.dev (no credit card)
 *   2. Set env var: METALS_API_KEY=your_key_here
 *      On Render: Dashboard → Environment → Add METALS_API_KEY
 *   3. node server.js
 */

const http  = require('http');
const https = require('https');
const path  = require('path');
const fs    = require('fs');

const PORT       = process.env.PORT || 3000;
const METALS_KEY = process.env.METALS_API_KEY || '';
const CACHE_DIR  = path.join(__dirname, 'cache');

// ── ensure cache dir exists ───────────────────────────────────────
if (!fs.existsSync(CACHE_DIR)) fs.mkdirSync(CACHE_DIR, { recursive: true });

// ── today's date string in IST ────────────────────────────────────
function todayIST() {
  return new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }); // YYYY-MM-DD
}

function cacheFile(dateStr) {
  return path.join(CACHE_DIR, `prices_${dateStr}.json`);
}

// ── delete old cache files (keep only last 3 days) ────────────────
function cleanOldCache() {
  try {
    const today = todayIST();
    const files = fs.readdirSync(CACHE_DIR).filter(f => f.startsWith('prices_') && f.endsWith('.json'));
    files.forEach(f => {
      const d = f.replace('prices_', '').replace('.json', '');
      if (d < today) {
        try { fs.unlinkSync(path.join(CACHE_DIR, f)); } catch(e) {}
      }
    });
  } catch(e) {}
}

// ── HTTPS GET → parsed JSON ───────────────────────────────────────
function getJSON(url) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = https.request({
      hostname: u.hostname,
      path:     u.pathname + u.search,
      method:   'GET',
      timeout:  12000,
      headers: { 'Accept': 'application/json', 'User-Agent': 'gold.udata.in/2.0' }
    }, res => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', d => body += d);
      res.on('end', () => {
        try { resolve(JSON.parse(body)); }
        catch(e) { reject(new Error('Bad JSON from ' + url + ': ' + body.slice(0, 150))); }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('Timeout: ' + url)); });
    req.end();
  });
}

// ── fetch fresh from metals.dev + er-api ─────────────────────────
async function fetchFromAPI() {
  if (!METALS_KEY) throw new Error('METALS_API_KEY not set. Get free key at https://metals.dev');

  console.log('[API] Calling metals.dev for ' + todayIST() + '...');

  const [metals, fx] = await Promise.all([
    getJSON(`https://api.metals.dev/v1/latest?api_key=${METALS_KEY}&currency=INR&unit=g`),
    getJSON('https://open.er-api.com/v6/latest/USD').catch(() => null),
  ]);

  // Log raw response to help diagnose any API issues
  console.log('[API] Raw metals.dev response:', JSON.stringify(metals).slice(0, 300));

  if (!metals?.metals) throw new Error('metals.dev bad response: ' + JSON.stringify(metals).slice(0, 200));

  const m = metals.metals;

  const g24 = Math.round(m.gold);
  const g22 = Math.round(g24 * 0.9167);
  const s999 = Math.round(m.silver * 100) / 100;
  const s925 = Math.round(s999 * 0.925 * 100) / 100;
  const c_per_gram = Math.round((m.copper || 0) * 100) / 100;

  const result = {
    ok:          true,
    date:        todayIST(),
    updated_ist: new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' }),
    source:      'metals.dev',
    usd_inr:     fx?.rates?.INR || null,
    gold: {
      g24_per_gram:   g24,
      g24_per_10gram: g24 * 10,
      g22_per_gram:   g22,
      g22_per_10gram: g22 * 10,
    },
    silver: {
      s999_per_gram:   s999,
      s999_per_10gram: Math.round(s999 * 10 * 100) / 100,
      s925_per_gram:   s925,
      s925_per_10gram: Math.round(s925 * 10 * 100) / 100,
    },
    copper: {
      c_per_gram:   c_per_gram,
      c_per_10gram: Math.round(c_per_gram * 10 * 100) / 100,
      c_per_kg:     Math.round(c_per_gram * 1000),
    }
  };

  console.log('[API] Got: 24K ₹' + g24 + ' | Silver ₹' + s999 + '/g | Copper ₹' + result.copper.c_per_kg + '/kg');
  return result;
}

// ── main: return today's prices (from file cache or API) ──────────
async function getPrices() {
  const today = todayIST();
  const file  = cacheFile(today);

  // 1. Serve from today's cache file if it exists
  if (fs.existsSync(file)) {
    try {
      const cached = JSON.parse(fs.readFileSync(file, 'utf8'));
      console.log('[cache] Serving from file: ' + path.basename(file));
      return { ...cached, from_cache: true };
    } catch(e) {
      console.error('[cache] Read error, will re-fetch:', e.message);
    }
  }

  // 2. No cache for today → call API
  const fresh = await fetchFromAPI();

  // 3. Write to today's cache file
  try {
    fs.writeFileSync(file, JSON.stringify(fresh, null, 2), 'utf8');
    console.log('[cache] Saved to ' + path.basename(file));
    cleanOldCache();
  } catch(e) {
    console.error('[cache] Write error:', e.message);
  }

  return fresh;
}

// ── in-memory fallback for same-request caching ───────────────────
// (so concurrent requests on wake don't all hit the API simultaneously)
let inFlight = null;

async function getPricesSafe() {
  if (inFlight) return inFlight; // deduplicate concurrent requests
  inFlight = getPrices().finally(() => { inFlight = null; });
  return inFlight;
}

// ── HTTP server ───────────────────────────────────────────────────
http.createServer(async (req, res) => {
  const pathname = new URL(req.url, 'http://localhost').pathname;
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Cache-Control', 'no-store');

  if (pathname === '/api/prices') {
    try {
      const data = await getPricesSafe();
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(data));
    } catch(err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: err.message }));
    }
    return;
  }

  if (pathname === '/debug') {
    // Shows raw metals.dev response — useful for diagnosing API key / field issues
    if (!METALS_KEY) {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('METALS_API_KEY is not set in environment variables.');
      return;
    }
    try {
      const raw = await getJSON(`https://api.metals.dev/v1/latest?api_key=${METALS_KEY}&currency=INR&unit=g`);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(raw, null, 2));
    } catch(e) {
      res.writeHead(500, { 'Content-Type': 'text/plain' });
      res.end('Error: ' + e.message);
    }
    return;
  }

  if (pathname === '/health') {
    const today  = todayIST();
    const hasFile = fs.existsSync(cacheFile(today));
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end(
      'OK\n' +
      'today='      + today    + '\n' +
      'cache_file=' + hasFile  + '\n' +
      'api_key_set=' + (!!METALS_KEY) + '\n'
    );
    return;
  }

  const fp = path.join(__dirname, 'index.html');
  if (fs.existsSync(fp)) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    fs.createReadStream(fp).pipe(res);
  } else {
    res.writeHead(404);
    res.end('index.html not found');
  }

}).listen(PORT, () => {
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  console.log('  gold.udata.in  →  http://localhost:' + PORT);
  console.log('  API key:  ' + (METALS_KEY ? '✅ set' : '❌ missing — set METALS_API_KEY'));
  console.log('  Cache dir: ' + CACHE_DIR);
  console.log('  Strategy:  1 API call/day → ~30 req/month (free tier = 100/month)');
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  // warm up on start — loads today's cache or fetches if missing
  getPricesSafe().catch(e => console.error('[startup]', e.message));
});
