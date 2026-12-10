#!/usr/bin/env node
/*
 * Union the data files of two commits after publish.sh merges origin/main.
 * Usage: node merge-remote.js <local-ref> <remote-ref>
 *
 * The cloud fallback bot commits to main too, so the textual git merge of
 * snapshots.* is meaningless; this rebuilds them from both sides' JSON instead.
 * Local wins per (date, source); remote-only dates/sources are kept, so a
 * fallback superrich entry survives for days the Mac missed.
 */
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const [localRef, remoteRef] = process.argv.slice(2);
if (!localRef || !remoteRef) { console.error('usage: node merge-remote.js <local-ref> <remote-ref>'); process.exit(2); }

const DATA_DIR = path.join(__dirname, 'data');

function show(ref, file, fallback) {
  try { return JSON.parse(execFileSync('git', ['show', `${ref}:data/${file}`], { cwd: __dirname, encoding: 'utf8', maxBuffer: 1 << 30 })); }
  catch (e) { return fallback; }
}

const local = show(localRef, 'snapshots.json', []);
const remote = show(remoteRef, 'snapshots.json', []);
const byDate = new Map(local.map((s) => [s.date, s]));
for (const r of remote) {
  const l = byDate.get(r.date);
  if (!l) { byDate.set(r.date, r); continue; }
  for (const [src, blk] of Object.entries(r.sources || {})) if (!l.sources[src]) l.sources[src] = blk;
}
const snapshots = [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));

fs.writeFileSync(path.join(DATA_DIR, 'snapshots.json'), JSON.stringify(snapshots, null, 2));
fs.writeFileSync(path.join(DATA_DIR, 'snapshots.js'), 'window.FX_SNAPSHOTS = ' + JSON.stringify(snapshots) + ';\n');
const lines = ['date,captured_at_bkt,source,source_ts,currency,buy,sell'];
for (const s of snapshots) for (const src of Object.keys(s.sources)) {
  const blk = s.sources[src];
  for (const code of Object.keys(blk.rates || {})) {
    const r = blk.rates[code];
    lines.push([s.date, s.captured_at_bkt, src, blk.ts || '', code, r.buy ?? '', r.sell ?? ''].join(','));
  }
}
fs.writeFileSync(path.join(DATA_DIR, 'snapshots.csv'), lines.join('\n') + '\n');

const ls = show(localRef, 'status.json', {});
const rs = show(remoteRef, 'status.json', {});
const status = { ...rs, ...ls };
if (rs.cloud_fallback && (!ls.cloud_fallback || rs.cloud_fallback.at > ls.cloud_fallback.at)) status.cloud_fallback = rs.cloud_fallback;
fs.writeFileSync(path.join(DATA_DIR, 'status.json'), JSON.stringify(status, null, 2) + '\n');

console.log(`merge-remote: ${local.length} local + ${remote.length} remote -> ${snapshots.length} snapshots`);
