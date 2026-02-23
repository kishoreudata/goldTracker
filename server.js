/**
 * gold.udata.in — Metal Prices Server
 * 
 * Scrapes live Indian metal prices from goodreturns.in and mcxindia.com
 * Caches result for 15 minutes so we don't hammer the source sites.
 * 
 * Run:  node server.js
 * Port: 3000 (change PORT env var to override)
 * 
 * Deploy on your Singapore VPS:
 *   npm install
 *   node server.js   (or use pm2: pm2 start server.js --name gold)
 * 
 * Reverse proxy nginx to this port for gold.udata.in
 */

const http  = require('http');
const https = require('https');
const url   = require('url');
const path  = require('path');
const fs    = require('fs');

const PORT       = process.env.PORT || 3000;
const CACHE_TTL  = 15 * 60 * 1000; // 15 minutes cache

// ─── In-memory cache ─────────────────────────────────────────────
let cache = { data: null, ts: 0 };

// ─── HTTP fetch helper ────────────────────────────────────────────
function fetchUrl(targetUrl, extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(targetUrl);
    const lib    = parsed.protocol === 'https:' ? https : http;
    const opts = {
      hostname: parsed.hostname,
      path: parsed.pathname + parsed.search,
      method: 'GET',
      timeout: 10000,
      headers: {
        'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/120 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml,application/json,*/*',
        'Accept-Language': 'en-IN,en;q=0.9',
        'Cache-Control': 'no-cache',
        ...extraHeaders
      }
    };
    const req = lib.request(opts, res => {
      let body = '';
      res.on('data', d => body += d);
      res.on('end', () => resolve(body));
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('Timeout')); });
    req.end();
  });
}

// ─── Parse number from string (remove commas, rupee symbols) ─────
function parseINR(str) {
  if (!str) return null;
  const n = parseFloat(String(str).replace(/[₹,\s]/g, ''));
  return isNaN(n) ? null : n;
}

// ─── Scrape goodreturns.in for gold & silver ──────────────────────
async function scrapeGoodreturns() {
  const html = await fetchUrl('https://www.goodreturns.in/gold-rates/');

  const result = { gold: {}, silver: {}, source: 'goodreturns.in' };

  // Gold: look for patterns like "₹15,928" near "24 karat" etc.
  // The page embeds structured data in JSON-LD or inline JS vars
  // Try JSON-LD structured data first
  const jsonldMatch = html.match(/<script[^>]+type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/gi);
  if (jsonldMatch) {
    for (const block of jsonldMatch) {
      try {
        const json = JSON.parse(block.replace(/<\/?script[^>]*>/gi, ''));
        // sometimes prices are in offers
      } catch(e) {}
    }
  }

  // Regex patterns for goodreturns gold rate page
  // 24K gold per gram
  const g24match = html.match(/24\s*(?:karat|carat|K)[^₹]*₹\s*([\d,]+)/i)
                || html.match(/999\s*(?:gold)?[^₹]*₹\s*([\d,]+)/i)
                || html.match(/24k[^₹\d]*₹\s*([\d,]+)/i);

  const g22match = html.match(/22\s*(?:karat|carat|K)[^₹]*₹\s*([\d,]+)/i)
                || html.match(/916[^₹]*₹\s*([\d,]+)/i)
                || html.match(/22k[^₹\d]*₹\s*([\d,]+)/i);

  const g18match = html.match(/18\s*(?:karat|carat|K)[^₹]*₹\s*([\d,]+)/i)
                || html.match(/750[^₹]*₹\s*([\d,]+)/i);

  // Ticker strip: "22k Gold ₹ 14,600/gm"
  const tickerMatch = html.match(/22k\s+Gold\s+₹\s*([\d,]+)/i);
  
  // Prefer explicit page match; fallback to ticker
  if (g24match) result.gold.g24_per_gram = parseINR(g24match[1]);
  if (g22match) result.gold.g22_per_gram = parseINR(g22match[1]);
  else if (tickerMatch) result.gold.g22_per_gram = parseINR(tickerMatch[1]);
  // Derive 24K from 22K if not found directly (22K / 0.9167 = 24K spot)
  if (!result.gold.g24_per_gram && result.gold.g22_per_gram) {
    result.gold.g24_per_gram = Math.round(result.gold.g22_per_gram / 0.9167);
  }
  if (g18match) result.gold.g18_per_gram = parseINR(g18match[1]);

  // Derive missing karats
  if (result.gold.g24_per_gram) {
    const g24 = result.gold.g24_per_gram;
    if (!result.gold.g22_per_gram) result.gold.g22_per_gram = Math.round(g24 * 0.9167);
    if (!result.gold.g18_per_gram) result.gold.g18_per_gram = Math.round(g24 * 0.750);
    result.gold.g14_per_gram = Math.round(g24 * 0.585);
  } else if (result.gold.g22_per_gram) {
    const g22 = result.gold.g22_per_gram;
    result.gold.g24_per_gram = Math.round(g22 / 0.9167);
    if (!result.gold.g18_per_gram) result.gold.g18_per_gram = Math.round(g22 * (0.750/0.9167));
    result.gold.g14_per_gram = Math.round(g22 * (0.585/0.9167));
  }

  // Silver ticker: "Silver ₹ 2,75,000/kg" → per gram = /1000
  const silverTicker = html.match(/Silver\s+₹\s*([\d,]+)\s*\/\s*kg/i)
                     || html.match(/Silver\s+₹\s*([\d,]+)/i);
  if (silverTicker) {
    const perKg = parseINR(silverTicker[1]);
    if (perKg) {
      result.silver.s999_per_gram = Math.round(perKg / 1000 * 10) / 10;
    }
  }

  return result;
}

// ─── Scrape ibjarates.com for official IBJA closing rates ─────────
async function scrapeIBJA() {
  try {
    const html = await fetchUrl('https://ibjarates.com/');
    
    // IBJA posts gold 999 and silver 999 rates
    // Look for rate table patterns
    const result = { gold: {}, silver: {} };
    
    // Common pattern: digits around 7000-9000 range for gold, 80-120 for silver per gram
    // IBJA shows rates per 10gm for gold, per kg for silver usually
    
    // Gold 999 per 10gm
    const g999_10g = html.match(/999[^<]*?<[^>]+>([\d,\.]+)/i)
                   || html.match(/Gold 999[^₹\d]*([\d,]+)/i);
    
    // Try to find any number in the 70000-90000 range (gold per 10g) 
    const goldPer10g = html.match(/\b([7-9]\d{4})\b/);
    if (goldPer10g) {
      result.gold.g24_per_gram = Math.round(parseINR(goldPer10g[1]) / 10);
    }
    
    // Silver per kg - around 80000-120000
    const silverPerKg = html.match(/\b([89]\d{4}|[1]\d{5})\b/);
    if (silverPerKg) {
      const perKg = parseINR(silverPerKg[1]);
      if (perKg > 50000 && perKg < 200000) {
        result.silver.s999_per_gram = Math.round(perKg / 1000 * 10) / 10;
      }
    }
    
    return result;
  } catch(e) {
    return null;
  }
}

// ─── Scrape MCX copper price ──────────────────────────────────────
async function scrapeMCXCopper() {
  try {
    // MCX copper is quoted per kg in INR
    // Try goodreturns copper page
    const html = await fetchUrl('https://www.goodreturns.in/copper-price-india.html');
    
    // Look for copper price per kg, typically 700-900 range
    const matchKg = html.match(/Copper[^₹\d]*₹\s*([\d,]+)\s*(?:\/\s*kg|per\s*kg)/i)
                  || html.match(/₹\s*([\d,]+)\s*(?:\/\s*kg|per\s*kg)/i);
    
    if (matchKg) {
      const perKg = parseINR(matchKg[1]);
      if (perKg > 400 && perKg < 2000) {
        return { copper_per_gram: Math.round(perKg / 1000 * 100) / 100 };
      }
    }
    
    // Fallback: search in general number patterns around 700-900 (copper per kg range)
    const nums = [...html.matchAll(/\b([6-9]\d{2})\b/g)]
      .map(m => parseFloat(m[1]))
      .filter(n => n >= 600 && n <= 1200);
    
    if (nums.length > 0) {
      const median = nums.sort()[Math.floor(nums.length/2)];
      return { copper_per_gram: Math.round(median / 1000 * 100) / 100 };
    }

    return null;
  } catch(e) {
    return null;
  }
}

// ─── Main price fetch + assemble ─────────────────────────────────
async function fetchPrices() {
  console.log('[' + new Date().toISOString() + '] Fetching fresh prices...');
  
  const [grData, copperData] = await Promise.allSettled([
    scrapeGoodreturns(),
    scrapeMCXCopper()
  ]);

  const gr     = grData.status === 'fulfilled' ? grData.value : {};
  const copper = copperData.status === 'fulfilled' ? copperData.value : {};

  const gold   = gr.gold   || {};
  const silver = gr.silver || {};

  // ── Build final price object ──────────────────────────────────
  const g24 = gold.g24_per_gram;
  const g22 = gold.g22_per_gram || (g24 ? Math.round(g24 * 0.9167) : null);
  const g18 = gold.g18_per_gram || (g24 ? Math.round(g24 * 0.750)  : null);
  const g14 = gold.g14_per_gram || (g24 ? Math.round(g24 * 0.585)  : null);

  const s999 = silver.s999_per_gram;
  const s925 = s999 ? Math.round(s999 * 0.925 * 10) / 10 : null;
  const s800 = s999 ? Math.round(s999 * 0.800 * 10) / 10 : null;

  const c999 = copper.copper_per_gram;
  const c99  = c999 ? Math.round(c999 * 0.99 * 100) / 100 : null;

  const allOk = g24 && g22 && s999 && c999;

  const result = {
    ok: !!g24,
    ts: Date.now(),
    updated_ist: new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' }),
    source: 'goodreturns.in (scraped)',
    gold: {
      g24_per_gram:    g24,
      g24_per_10gram:  g24  ? g24  * 10 : null,
      g22_per_gram:    g22,
      g22_per_10gram:  g22  ? g22  * 10 : null,
      g18_per_gram:    g18,
      g18_per_10gram:  g18  ? g18  * 10 : null,
      g14_per_gram:    g14,
      g14_per_10gram:  g14  ? g14  * 10 : null,
    },
    silver: {
      s999_per_gram:   s999,
      s999_per_10gram: s999 ? Math.round(s999  * 10) : null,
      s925_per_gram:   s925,
      s925_per_10gram: s925 ? Math.round(s925  * 10) : null,
      s800_per_gram:   s800,
      s800_per_10gram: s800 ? Math.round(s800  * 10) : null,
    },
    copper: {
      c999_per_gram:   c999,
      c999_per_10gram: c999 ? Math.round(c999  * 10 * 100) / 100 : null,
      c99_per_gram:    c99,
      c99_per_10gram:  c99  ? Math.round(c99   * 10 * 100) / 100 : null,
    }
  };

  console.log('[' + new Date().toISOString() + '] Gold 24K: ₹' + g24 + ', Silver 999: ₹' + s999 + '/g, Copper: ₹' + c999 + '/g');
  return result;
}

// ─── Get (possibly cached) prices ────────────────────────────────
async function getPrices() {
  const now = Date.now();
  if (cache.data && (now - cache.ts) < CACHE_TTL) {
    return { ...cache.data, cached: true };
  }
  try {
    const fresh = await fetchPrices();
    cache = { data: fresh, ts: now };
    return fresh;
  } catch(err) {
    console.error('fetchPrices error:', err.message);
    if (cache.data) {
      // Return stale cache with warning
      return { ...cache.data, cached: true, stale: true };
    }
    throw err;
  }
}

// ─── HTTP Server ──────────────────────────────────────────────────
const server = http.createServer(async (req, res) => {
  const parsed = url.parse(req.url);
  const pathname = parsed.pathname;

  // CORS for local dev
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET');

  // API endpoint
  if (pathname === '/api/prices') {
    try {
      const data = await getPrices();
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(data));
    } catch(err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: err.message }));
    }
    return;
  }

  // Health check
  if (pathname === '/health') {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('OK cache_age=' + Math.round((Date.now() - cache.ts)/1000) + 's');
    return;
  }

  // Serve index.html for all other routes
  const indexPath = path.join(__dirname, 'index.html');
  if (fs.existsSync(indexPath)) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    fs.createReadStream(indexPath).pipe(res);
  } else {
    res.writeHead(404);
    res.end('index.html not found');
  }
});

server.listen(PORT, () => {
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  console.log(' gold.udata.in server running on port ' + PORT);
  console.log(' API:    http://localhost:' + PORT + '/api/prices');
  console.log(' Health: http://localhost:' + PORT + '/health');
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  // Warm up cache on start
  getPrices().catch(e => console.error('Warm-up failed:', e.message));
});
