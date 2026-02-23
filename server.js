/**
 * gold.udata.in — Metal Prices Server
 *
 * Scrapes live Indian metal prices from goodreturns.in
 * Uses the reliable sentence pattern: "₹16,135 per gram for 24 karat gold,
 *   ₹14,790 per gram for 22 karat gold and ₹12,101 per gram for 18 karat gold"
 * Silver  from ticker: "Silver ₹ 3,00,000/kg"
 * Copper  from bankbazaar/goodreturns: "₹1,162/KG"
 *
 * Run:    node server.js
 * Port:   3000  (set PORT env var to override)
 * Deploy: pm2 start server.js --name gold
 * Nginx:  proxy_pass http://localhost:3000;
 */

const http  = require('http');
const https = require('https');
const url   = require('url');
const path  = require('path');
const fs    = require('fs');

const PORT      = process.env.PORT || 3000;
const CACHE_TTL = 15 * 60 * 1000; // 15 min

let cache = { data: null, ts: 0 };

// ── generic HTTPS GET ─────────────────────────────────────────────
function get(targetUrl) {
  return new Promise((resolve, reject) => {
    const u = new URL(targetUrl);
    const opts = {
      hostname: u.hostname,
      path: u.pathname + u.search,
      method: 'GET',
      timeout: 12000,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml,*/*;q=0.8',
        'Accept-Language': 'en-IN,en;q=0.9',
        'Accept-Encoding': 'identity',
        'Cache-Control': 'no-cache',
        'Pragma': 'no-cache',
        'Connection': 'close',
      }
    };
    const req = https.request(opts, res => {
      // Follow one redirect
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
        return get(res.headers.location).then(resolve).catch(reject);
      }
      let body = '';
      res.setEncoding('utf8');
      res.on('data', d => { body += d; });
      res.on('end', () => resolve(body));
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('Timeout: ' + targetUrl)); });
    req.end();
  });
}

function num(str) {
  if (!str) return null;
  const n = parseFloat(String(str).replace(/[₹,\s]/g, ''));
  return isNaN(n) ? null : n;
}

// ── Scrape gold + silver from goodreturns ─────────────────────────
async function scrapeGoldSilver() {
  // Use Hyderabad page — closest to your audience, already seen the pattern works
  const html = await get('https://www.goodreturns.in/gold-rates/hyderabad.html');

  const result = { g24: null, g22: null, g18: null, silver_per_kg: null };

  // PRIMARY: The reliable sentence pattern goodreturns always has:
  // "₹16,135 per gram for 24 karat gold, ₹14,790 per gram for 22 karat gold and ₹12,101 per gram for 18 karat gold"
  const sentence = html.match(
    /₹\s*([\d,]+)\s*per gram for 24[^,]*,\s*₹\s*([\d,]+)\s*per gram for 22[^,]*and\s*₹\s*([\d,]+)\s*per gram for 18/i
  );
  if (sentence) {
    result.g24 = num(sentence[1]);
    result.g22 = num(sentence[2]);
    result.g18 = num(sentence[3]);
  }

  // FALLBACK: ticker strip "22k Gold ₹ 14,790/gm"
  if (!result.g22) {
    const t = html.match(/22k\s+Gold\s+₹\s*([\d,]+)/i);
    if (t) result.g22 = num(t[1]);
  }
  // Derive missing karats from 22K
  if (!result.g24 && result.g22) result.g24 = Math.round(result.g22 / 0.9167);
  if (!result.g18 && result.g24) result.g18 = Math.round(result.g24 * 0.750);

  // Silver from ticker "Silver ₹ 3,00,000/kg"
  const st = html.match(/Silver\s+₹\s*([\d,]+)\s*\/\s*kg/i);
  if (st) result.silver_per_kg = num(st[1]);

  return result;
}

// ── Scrape copper from bankbazaar ─────────────────────────────────
// BankBazaar has clean text: "Today's Copper price is ₹1,162/KG"
async function scrapeCopper() {
  try {
    const html = await get('https://www.bankbazaar.com/commodity-price/copper-price.html');
    // "₹1,162/KG" or "₹ 1,162 per kg"
    const m = html.match(/₹\s*([\d,]+)\s*(?:\/\s*KG|per\s*kg)/i)
           || html.match(/Copper\s+price\s+is\s+₹\s*([\d,]+)/i)
           || html.match(/₹\s*(1[,\d]{3,})\s*(?:per|\/)\s*(?:kg|KG)/i);
    if (m) {
      const perKg = num(m[1]);
      if (perKg > 400 && perKg < 3000) return perKg;
    }
  } catch(e) {
    console.error('[copper bankbazaar]', e.message);
  }

  // Fallback: goodreturns copper page
  try {
    const html = await get('https://www.goodreturns.in/copper-price-india.html');
    // Sentence: "copper price in India today is ₹1,162 per kg"
    const m = html.match(/copper[^₹]{0,60}₹\s*([\d,]+)\s*per\s*(?:kg|KG|Kg)/i)
           || html.match(/₹\s*(1[,\d]{3,})\s*\/\s*(?:kg|KG)/i);
    if (m) {
      const perKg = num(m[1]);
      if (perKg > 400 && perKg < 3000) return perKg;
    }
    // Widen: ticker "Silver ₹ x/kg" is there; look for copper-range numbers 800–1500
    const all = [...html.matchAll(/₹\s*([\d,]+)/g)]
      .map(x => num(x[1]))
      .filter(n => n && n >= 800 && n <= 2000);
    if (all.length) return all[0];
  } catch(e) {
    console.error('[copper goodreturns]', e.message);
  }

  return null; // will use last cached
}

// ── Assemble final price object ───────────────────────────────────
async function fetchAll() {
  console.log('[' + new Date().toISOString() + '] Fetching prices...');

  const [gsResult, copperResult] = await Promise.allSettled([
    scrapeGoldSilver(),
    scrapeCopper(),
  ]);

  const gs     = gsResult.status     === 'fulfilled' ? gsResult.value     : {};
  const cupKg  = copperResult.status === 'fulfilled' ? copperResult.value : null;

  const g24 = gs.g24;
  const g22 = gs.g22 || (g24 ? Math.round(g24 * 0.9167) : null);

  // Silver: per kg → per gram
  const s999 = gs.silver_per_kg ? Math.round(gs.silver_per_kg / 1000 * 10) / 10 : null;
  const s925 = s999 ? Math.round(s999 * 0.925 * 10) / 10 : null;

  // Copper: per kg → per gram (keep 2 decimals)
  const c_per_gram = cupKg ? Math.round(cupKg / 1000 * 100) / 100 : null;

  // Use old cache for any null copper if needed
  if (!c_per_gram && cache.data?.copper?.c_per_gram) {
    // will fall through — handled below
  }

  const result = {
    ok:          !!(g24 && s999),
    ts:          Date.now(),
    updated_ist: new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' }),
    source:      'goodreturns.in / bankbazaar.com',
    gold: {
      g24_per_gram:   g24,
      g24_per_10gram: g24 ? g24 * 10 : null,
      g22_per_gram:   g22,
      g22_per_10gram: g22 ? g22 * 10 : null,
    },
    silver: {
      s999_per_gram:   s999,
      s999_per_10gram: s999 ? Math.round(s999 * 10) : null,
      s925_per_gram:   s925,
      s925_per_10gram: s925 ? Math.round(s925 * 10) : null,
    },
    copper: {
      c_per_gram:     c_per_gram   || (cache.data?.copper?.c_per_gram   || null),
      c_per_10gram:   c_per_gram   ? Math.round(c_per_gram   * 10 * 100) / 100
                                   : (cache.data?.copper?.c_per_10gram  || null),
      c_per_kg:       cupKg        || (cache.data?.copper?.c_per_kg     || null),
    }
  };

  console.log(
    '[prices] Gold 24K ₹' + g24 +
    ' | Silver 999 ₹' + s999 + '/g' +
    ' | Copper ₹' + (cupKg || '?') + '/kg'
  );
  return result;
}

async function getPrices() {
  if (cache.data && (Date.now() - cache.ts) < CACHE_TTL) {
    return { ...cache.data, cached: true };
  }
  try {
    const fresh = await fetchAll();
    cache = { data: fresh, ts: Date.now() };
    return fresh;
  } catch (err) {
    console.error('fetchAll error:', err.message);
    if (cache.data) return { ...cache.data, cached: true, stale: true };
    throw err;
  }
}

// ── HTTP server ───────────────────────────────────────────────────
http.createServer(async (req, res) => {
  const pathname = url.parse(req.url).pathname;
  res.setHeader('Access-Control-Allow-Origin', '*');

  if (pathname === '/api/prices') {
    try {
      const data = await getPrices();
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(data));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: e.message }));
    }
    return;
  }

  if (pathname === '/health') {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('OK age=' + Math.round((Date.now() - cache.ts) / 1000) + 's ok=' + (cache.data?.ok));
    return;
  }

  // Serve index.html
  const fp = path.join(__dirname, 'index.html');
  if (fs.existsSync(fp)) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    fs.createReadStream(fp).pipe(res);
  } else {
    res.writeHead(404); res.end('Not found');
  }

}).listen(PORT, () => {
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  console.log('  gold.udata.in  →  http://localhost:' + PORT);
  console.log('  API     /api/prices');
  console.log('  Health  /health');
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  getPrices().catch(e => console.error('Warm-up error:', e.message));
});
