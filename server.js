// Minimal static file server for the dashboard (no dependencies).
// Also exposes POST /mc — the Mastercard capture browser extension posts the
// daily network-rate JSON here; we persist it and run merge + publish.
const http = require('http');
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

const ROOT = __dirname;
const PORT = process.env.PORT || 8777;

// Record a capture's outcome in data/status.json. Called AFTER publish, and checks
// what today's snapshot on disk actually holds for the source rather than trusting
// the merge log ("Merged kjourney into …: 20 currencies"): on 2026-12-12 the merge
// succeeded, a concurrent publish then dropped it, and status still said ok/20.
// ok is true only if the merge succeeded AND the snapshot still has at least as many
// currencies as the merge reported.
function recordCapture(name, mergeLog, received, mergeOk) {
  const m = (mergeLog || '').match(/:\s*(\d+)\s+currencies/);
  const merged = m ? +m[1] : null;
  let inSnapshot = 0;
  try { inSnapshot = (todayProgress().sources[name] || []).length; } catch { /* no snapshot */ }
  const entry = { ok: false, at: new Date().toISOString(), count: inSnapshot };
  if (!mergeOk) entry.error = `merge failed: ${(mergeLog || '').trim().slice(0, 200) || 'no output'}`;
  else if (!inSnapshot) entry.error = `merged ${merged ?? received} but today's snapshot has no ${name} block after publish`;
  else if (merged != null && inSnapshot < merged) entry.error = `merged ${merged} but today's snapshot has only ${inSnapshot} after publish`;
  else entry.ok = true;
  if (!entry.ok) console.log(`[capture ${name}] NOT ok: ${entry.error}`);
  statusMerge({ captures: { [name]: entry } });
}

// status.json is rewritten by publish.sh/merge-remote.js too, so write it under the
// same cross-process lock (lock.sh) instead of in-process.
function statusMerge(patch, cb) {
  execFile('/bin/sh', ['lock.sh', 'node', 'status.js', 'merge', JSON.stringify(patch)], { cwd: ROOT }, (err, out, errOut) => {
    if (err) console.log(`[status] write failed: ${((errOut || '') + (out || '')).trim() || err.message}`);
    if (cb) cb(err);
  });
}
const TYPES = { '.html':'text/html', '.js':'text/javascript', '.json':'application/json',
  '.css':'text/css', '.csv':'text/csv', '.png':'image/png', '.svg':'image/svg+xml' };

// Captures run in real Chrome tabs on these origins and POST cross-origin to this
// localhost server, so we must answer CORS preflight + allow those origins.
const ALLOWED_ORIGINS = ['https://www.mastercard.com', 'https://www.kasikornbank.com'];
function cors(res, origin) {
  const allow = ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0];
  res.setHeader('Access-Control-Allow-Origin', allow);
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Vary', 'Origin');
}

// Sources allowed via the generic /src endpoint (buy/sell rates -> sources.<name>).
const ALLOWED_SOURCES = ['kjourney'];

function bangkokDate() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Bangkok' }).format(new Date());
}

// Does today's (BKT) snapshot already exist? The Mastercard merge needs it.
function hasTodaySnapshot() {
  try {
    const s = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'snapshots.json'), 'utf8'));
    const today = bangkokDate();
    return Array.isArray(s) && s.some((x) => x.date === today);
  } catch { return false; }
}

// Currencies today's (BKT) snapshot already has, per source.
function todayProgress() {
  const s = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'snapshots.json'), 'utf8'));
  const today = bangkokDate();
  const d = s.find((x) => x.date === today);
  const out = { date: today, sources: {} };
  for (const [k, v] of Object.entries((d && d.sources) || {})) out.sources[k] = Object.keys(v.rates || {});
  return out;
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

// Backfill work list: "date:CCY" for every configured currency that an existing past
// snapshot in [from, to] lacks in its Mastercard block.
function backfillTodo(from, to) {
  const s = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'snapshots.json'), 'utf8'));
  const want = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'mc-config.json'), 'utf8')).currencies || [];
  const today = bangkokDate();
  const items = [];
  for (const x of s) {
    if (x.date < from || x.date > to || x.date >= today) continue;
    const have = Object.keys(((x.sources || {}).mastercard || {}).rates || {});
    for (const c of want) if (!have.includes(c)) items.push(`${x.date}:${c}`);
  }
  return items;
}

// Wait for the 09:00 collector to write today's snapshot before merging. Normally
// the collector finishes in seconds so this returns immediately; the polling only
// matters if Mastercard fires before a slow collector. After ~3 min with no
// snapshot (collector failed / Mac was asleep) we run collect.js ourselves.
function ensureSnapshot(cb) {
  const MAX_ATTEMPTS = 18; // 18 × 10s = 180s
  let n = 0;
  const tick = () => {
    if (hasTodaySnapshot()) return cb(null);
    if (++n >= MAX_ATTEMPTS) {
      console.log('[/mc] snapshot still missing after wait — running collect.js fallback');
      return execFile('/bin/sh', ['lock.sh', 'node', 'collect.js'], { cwd: ROOT }, () => cb('fallback-collect'));
    }
    setTimeout(tick, 10000);
  };
  tick();
}

// Merge scripts rewrite snapshots.json whole, so two running at once (a backfill post
// and a late daily capture) could drop one's update. Run them one at a time in this
// process, and under the cross-process data-write lock (lock.sh) so they also never
// overlap collect.js or a publish.sh started by run.sh.
let mergeChain = Promise.resolve();
function runMerge(args, cb) {
  mergeChain = mergeChain.then(() => new Promise((done) =>
    execFile('/bin/sh', ['lock.sh', 'node', ...args], { cwd: ROOT }, (err, out, errOut) => { done(); cb(err, out, errOut); })));
}

function handleMcPost(req, res) {
  let body = '';
  let tooBig = false;
  req.on('data', (c) => { body += c; if (body.length > 1e5) { tooBig = true; req.destroy(); } });
  req.on('end', () => {
    if (tooBig) { res.writeHead(413); return res.end('payload too large'); }
    let payload;
    try { payload = JSON.parse(body); } catch { res.writeHead(400); return res.end('bad json'); }
    // Validate shape: { fxDate: string|null, rates: { CCY: number, ... } }
    const rates = payload && payload.rates;
    if (!rates || typeof rates !== 'object' || !Object.keys(rates).length) {
      res.writeHead(422); return res.end('no rates');
    }
    const clean = {};
    for (const [k, v] of Object.entries(rates)) {
      if (/^[A-Z]{3}$/.test(k) && isFinite(+v) && +v > 0) clean[k] = +v;
    }
    if (!Object.keys(clean).length) { res.writeHead(422); return res.end('no valid rates'); }
    const out = { fxDate: typeof payload.fxDate === 'string' ? payload.fxDate : null, rates: clean };
    if (payload.snapshotDate !== undefined) return mergeBackfill(res, payload.snapshotDate, out);
    fs.writeFileSync(path.join(ROOT, 'data', 'mc-input.json'), JSON.stringify(out, null, 2));
    // Ensure today's snapshot exists, then merge + publish. Fixed scripts only — no
    // shell-injection surface.
    ensureSnapshot((waitNote) => {
      runMerge(['merge-mastercard.js'], (mErr, mOut, mErrOut) => {
        const mergeLog = (mOut || '') + (mErrOut || '');
        execFile('/bin/zsh', ['publish.sh'], { cwd: ROOT }, (pErr, pOut, pErrOut) => {
          const pubLog = (pOut || '') + (pErrOut || '');
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            ok: !mErr,
            received: Object.keys(clean).length,
            fxDate: out.fxDate,
            wait: waitNote || 'snapshot-ready',
            merge: mergeLog.trim(),
            publish: pubLog.trim(),
          }));
          console.log(`[/mc] ${new Date().toISOString()} received ${Object.keys(clean).length} rates (fxDate ${out.fxDate}). ${mergeLog.trim()} | ${pubLog.trim()}`);
          recordCapture('mastercard', mergeLog, Object.keys(clean).length, !mErr);
        });
      });
    });
  });
}

// Generic source endpoint: { source, ts, rates: { CCY: {buy, sell} } } -> sources.<source>.
// Used by the K-Journey (KBank debit) capture; mastercard keeps its own /mc.
function handleSrcPost(req, res) {
  let body = '';
  let tooBig = false;
  req.on('data', (c) => { body += c; if (body.length > 1e5) { tooBig = true; req.destroy(); } });
  req.on('end', () => {
    if (tooBig) { res.writeHead(413); return res.end('payload too large'); }
    let payload;
    try { payload = JSON.parse(body); } catch { res.writeHead(400); return res.end('bad json'); }
    const source = payload && payload.source;
    if (!ALLOWED_SOURCES.includes(source)) { res.writeHead(422); return res.end('unknown source'); }
    const rates = payload && payload.rates;
    if (!rates || typeof rates !== 'object' || !Object.keys(rates).length) {
      res.writeHead(422); return res.end('no rates');
    }
    const clean = {};
    for (const [k, v] of Object.entries(rates)) {
      if (!/^[A-Z]{3}$/.test(k) || !v || typeof v !== 'object') continue;
      const buy = isFinite(+v.buy) && +v.buy > 0 ? +v.buy : null;
      const sell = isFinite(+v.sell) && +v.sell > 0 ? +v.sell : null;
      if (buy != null || sell != null) clean[k] = { buy, sell };
    }
    if (!Object.keys(clean).length) { res.writeHead(422); return res.end('no valid rates'); }
    const out = { ts: typeof payload.ts === 'string' ? payload.ts : null, rates: clean };
    fs.writeFileSync(path.join(ROOT, 'data', `${source}-input.json`), JSON.stringify(out, null, 2));
    ensureSnapshot((waitNote) => {
      runMerge(['merge-source.js', source], (mErr, mOut, mErrOut) => {
        const mergeLog = (mOut || '') + (mErrOut || '');
        execFile('/bin/zsh', ['publish.sh'], { cwd: ROOT }, (pErr, pOut, pErrOut) => {
          const pubLog = (pOut || '') + (pErrOut || '');
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            ok: !mErr, source, received: Object.keys(clean).length,
            wait: waitNote || 'snapshot-ready', merge: mergeLog.trim(), publish: pubLog.trim(),
          }));
          console.log(`[/src ${source}] ${new Date().toISOString()} received ${Object.keys(clean).length} rates. ${mergeLog.trim()} | ${pubLog.trim()}`);
          recordCapture(source, mergeLog, Object.keys(clean).length, !mErr);
        });
      });
    });
  });
}

// A capture tab that ends short reports why. Captures otherwise only write status.json
// on success, so a source that stops working keeps showing its last good run.
const CAPTURE_SOURCES = ['mastercard', ...ALLOWED_SOURCES];
function handleCaptureFailed(req, res) {
  let body = '';
  req.on('data', (c) => { body += c; if (body.length > 1e4) req.destroy(); });
  req.on('end', () => {
    let p;
    try { p = JSON.parse(body); } catch { res.writeHead(400); return res.end('bad json'); }
    if (!p || !CAPTURE_SOURCES.includes(p.source)) { res.writeHead(422); return res.end('unknown source'); }
    const missing = (Array.isArray(p.missing) ? p.missing : []).filter((c) => /^[A-Z]{3}$/.test(c)).slice(0, 20);
    const error = String(p.error || 'capture incomplete').slice(0, 300);
    let count = 0;
    try { count = (todayProgress().sources[p.source] || []).length; } catch { /* no snapshot yet */ }
    console.log(`[/capture-failed ${p.source}] ${new Date().toISOString()} have ${count}, missing ${missing.join(',') || '-'}: ${error}`);
    statusMerge({ captures: { [p.source]: { ok: false, at: new Date().toISOString(), count, missing, error } } }, () => execFile('/bin/zsh', ['publish.sh'], { cwd: ROOT }, (pErr, pOut, pErrOut) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, count, publish: ((pOut || '') + (pErrOut || '')).trim() }));
    }));
  });
}

// Backfill post: merge into an earlier snapshot only. No status record (that tracks
// today's capture) and no publish per post — /mc-backfill-done publishes once.
function mergeBackfill(res, date, out) {
  if (!ISO_DATE.test(date) || date >= bangkokDate()) { res.writeHead(422); return res.end('bad snapshotDate'); }
  runMerge(['merge-mastercard.js', date, JSON.stringify(out)], (mErr, mOut, mErrOut) => {
    const mergeLog = ((mOut || '') + (mErrOut || '')).trim();
    console.log(`[/mc backfill] ${new Date().toISOString()} ${mergeLog}`);
    res.writeHead(mErr ? 422 : 200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: !mErr, merge: mergeLog }));
  });
}

function handleBackfillDone(req, res) {
  let body = '';
  req.on('data', (c) => { body += c; if (body.length > 1e5) req.destroy(); });
  req.on('end', () => {
    let p;
    try { p = JSON.parse(body); } catch { res.writeHead(400); return res.end('bad json'); }
    if (!p || !ISO_DATE.test(p.from) || !ISO_DATE.test(p.to)) { res.writeHead(422); return res.end('need from/to'); }
    let remaining = null;
    try { remaining = backfillTodo(p.from, p.to).length; } catch { /* snapshots unreadable */ }
    const dropped = (Array.isArray(p.dropped) ? p.dropped : []).filter((x) => /^\d{4}-\d{2}-\d{2}:[A-Z]{3}$/.test(x));
    const error = p.error && remaining !== 0 ? String(p.error).slice(0, 300) : null;
    console.log(`[/mc-backfill-done] ${p.from}..${p.to}: ${remaining} still missing, ${dropped.length} unavailable${error ? ' — last error: ' + error : ''}`);
    statusMerge({ backfill: { at: new Date().toISOString(), from: p.from, to: p.to, remaining, dropped: dropped.slice(0, 40), error } }, () => execFile('/bin/zsh', ['publish.sh'], { cwd: ROOT }, (pErr, pOut, pErrOut) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ remaining, dropped: dropped.length, publish: ((pOut || '') + (pErrOut || '')).trim() }));
    }));
  });
}

http.createServer((req, res) => {
  const origin = req.headers.origin || '';
  const urlPath = req.url.split('?')[0];

  if (urlPath === '/mc') {
    if (req.method === 'OPTIONS') { cors(res, origin); res.writeHead(204); return res.end(); }
    if (req.method === 'POST') { cors(res, origin); return handleMcPost(req, res); }
    res.writeHead(405); return res.end('method not allowed');
  }

  if (urlPath === '/src') {
    if (req.method === 'OPTIONS') { cors(res, origin); res.writeHead(204); return res.end(); }
    if (req.method === 'POST') { cors(res, origin); return handleSrcPost(req, res); }
    res.writeHead(405); return res.end('method not allowed');
  }

  if (urlPath === '/capture-failed') {
    if (req.method === 'OPTIONS') { cors(res, origin); res.writeHead(204); return res.end(); }
    if (req.method === 'POST') { cors(res, origin); return handleCaptureFailed(req, res); }
    res.writeHead(405); return res.end('method not allowed');
  }

  if (urlPath === '/mc-backfill') {
    cors(res, origin);
    if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
    if (req.method !== 'GET') { res.writeHead(405); return res.end('method not allowed'); }
    const q = new URL(req.url, 'http://localhost').searchParams;
    const from = q.get('from') || '', to = q.get('to') || '';
    if (!ISO_DATE.test(from) || !ISO_DATE.test(to)) { res.writeHead(422); return res.end('need from/to as YYYY-MM-DD'); }
    try {
      const items = backfillTodo(from, to);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ items }));
    } catch (e) { res.writeHead(500); return res.end('{}'); }
  }

  if (urlPath === '/mc-backfill-done') {
    if (req.method === 'OPTIONS') { cors(res, origin); res.writeHead(204); return res.end(); }
    if (req.method === 'POST') { cors(res, origin); return handleBackfillDone(req, res); }
    res.writeHead(405); return res.end('method not allowed');
  }

  // What has ALREADY been captured today, per source — the extension consults this
  // before opening a capture tab (skip if complete) and before capturing (only fetch
  // the missing currencies). Makes the server the source of truth for "done", instead
  // of per-tab completion flags that let sleep-interrupted days spawn redundant
  // full-run tabs (seen 2026-08-12/13).
  if (urlPath === '/progress') {
    cors(res, origin);
    if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
    if (req.method !== 'GET') { res.writeHead(405); return res.end('method not allowed'); }
    try {
      const out = todayProgress();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(out));
    } catch (e) { res.writeHead(500); return res.end('{}'); }
  }

  // Tunable capture settings the browser extension reads each run — lets us change the
  // currency list / timing WITHOUT reloading the extension. Served fresh from disk so
  // edits to data/mc-config.json take effect on the next daily run (no server restart).
  if (urlPath === '/mc-config') {
    cors(res, origin);
    if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
    if (req.method !== 'GET') { res.writeHead(405); return res.end('method not allowed'); }
    return fs.readFile(path.join(ROOT, 'data', 'mc-config.json'), (err, buf) => {
      if (err) { res.writeHead(404); return res.end('{}'); }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(buf);
    });
  }

  // Static file serving (GET).
  let p = decodeURIComponent(urlPath);
  if (p === '/') p = '/dashboard.html';
  const file = path.join(ROOT, p);
  if (!file.startsWith(ROOT)) { res.writeHead(403); return res.end('forbidden'); }
  fs.readFile(file, (err, buf) => {
    if (err) { res.writeHead(404); return res.end('not found'); }
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream' });
    res.end(buf);
  });
}).listen(PORT, '127.0.0.1', () => console.log('Dashboard server on http://localhost:' + PORT + ' (POST /mc enabled)'));
