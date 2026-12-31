'use strict';
/*
 * Share links: let someone with no account download ONE build of an app.
 *
 * Two halves, kept apart on purpose:
 *  - publicServer(): the ONLY thing the public share name reaches (SHARE_PORT). It answers
 *    GET/HEAD /s/<token> (a small page) and /s/<token>/file (the download); every other
 *    request and every dead link gets the same 404.
 *  - handlePrivate(): create / list / switch off. index.js calls it for a signed-in admin only.
 * The rules that must not be bypassed (only successful builds of shareable apps,
 * build/token/expiry fixed, switching off is final) live in schema/schema.sql as triggers.
 */
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { pipeline } = require('stream');
const { Worker } = require('worker_threads');
const db = require('./db');
const config = require('./config');

const sqlite = db.sqlite;
const nowIso = () => new Date().toISOString();
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
const DAYS = new Set([0, 7, 30, 90]);
// "One time": a phone often asks for the same file several times (in-app browser handing over to the
// system downloader, resume, split ranges), so the link is not burnt on the first request. The first
// download opens this window; after it the link is switched off for good.
const ONE_TIME_MS = 30 * 60 * 1000;
const hashToken = (t) => crypto.createHash('sha256').update(t).digest('hex');
const newToken = () => crypto.randomBytes(32).toString('base64url');
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// Read at call time so a test (or a restart with a new .env) sees the value it set.
const shareBase = () => {
  const b = String(process.env.SHARE_BASE || '').trim().replace(/\/+$/, '');
  return /^https:\/\/[A-Za-z0-9.-]+(:\d+)?$/.test(b) ? b : '';
};

// ── secret scan: server/scan.js in a worker thread, one at a time ─────────────
const SCAN_TIMEOUT_MS = 15 * 60 * 1000;
let scanning = false;
function scanFile(fp, type) {
  if (scanning) return Promise.reject(Object.assign(new Error('Another file is being checked. Try again in a minute.'), { status: 429 }));
  scanning = true;
  return new Promise((resolve) => {
    const w = new Worker(path.join(__dirname, 'scan.js'), { workerData: { fp, type }, resourceLimits: { maxOldGenerationSizeMb: 1536 } });
    let finished = false;
    const done = (r) => { if (finished) return; finished = true; clearTimeout(timer); w.terminate().catch(() => {}).finally(() => { scanning = false; resolve(r); }); };
    const timer = setTimeout(() => done({ blocked: [], unscanned: ['the check took too long'], sha256: null, size: 0 }), SCAN_TIMEOUT_MS);
    w.once('message', done);
    w.once('error', (e) => done({ blocked: [], unscanned: ['the check failed: ' + e.message], sha256: null, size: 0 }));
    w.once('exit', () => done({ blocked: [], unscanned: ['the check stopped early'], sha256: null, size: 0 }));
  });
}

// ── shared lookups ───────────────────────────────────────────────────────────
const fileId = (st) => `${st.dev}:${st.ino}:${Math.floor(st.mtimeMs)}`;
const stateOf = (r) => (r.one_time && r.opened_at && r.revoked_at ? 'used' : r.revoked_at ? 'off' : r.expires_at && r.expires_at <= nowIso() ? 'expired' : 'live');
const safeName = (b) => `${b.slug}-${b.version_name || b.version_code || b.bid || 'build'}.${b.artifact_type}`.replace(/[^A-Za-z0-9._-]/g, '_');
const TYPES = { apk: 'application/vnd.android.package-archive' };

function closeUsed() {
  sqlite.prepare(`update shares set revoked_at = ? where one_time = 1 and revoked_at is null and opened_at <= ?`)
    .run(nowIso(), new Date(Date.now() - ONE_TIME_MS).toISOString());
}

// ── public half ──────────────────────────────────────────────────────────────
const SEC_HEADERS = {
  'cache-control': 'private, no-store, no-transform', 'x-robots-tag': 'noindex, nofollow, noarchive',
  'referrer-policy': 'no-referrer', 'x-content-type-options': 'nosniff', 'cross-origin-resource-policy': 'same-origin',
  'permissions-policy': 'camera=(), microphone=(), geolocation=(), interest-cohort=()', 'strict-transport-security': 'max-age=31536000',
};
const PAGE_CSP = "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const notFound = (res) => { res.writeHead(404, { ...SEC_HEADERS, 'content-type': 'text/plain; charset=utf-8', 'content-length': '9' }); res.end('Not found'); };

function findLive(token) {
  closeUsed();
  const r = sqlite.prepare(`
    select s.id as sid, s.expires_at, s.one_time, b.id as bid, b.version_name, b.version_code, b.platform, b.artifact_type, b.artifact_path,
           s.file_size, s.file_id, a.name, a.slug
    from shares s join builds b on b.id = s.build_id join apps a on a.id = b.app_id
    where s.token_hash = ? and s.revoked_at is null and (s.expires_at is null or s.expires_at > ?)
      and a.archived = 0 and a.shareable = 1 and b.status = 'success' and b.artifact_type <> 'aab' and b.artifact_path is not null`)
    .get(hashToken(token), nowIso());
  if (!r) return null;
  let st; try { st = fs.statSync(r.artifact_path); } catch { return null; }
  if (!st.isFile() || st.size !== Number(r.file_size) || fileId(st) !== r.file_id) return null;
  return { ...r, size: st.size, mtime: st.mtime };
}

const T = {
  once: 'This link is for one download. It stops working 30 minutes after you start it.', note: 'Shared with you privately. Anyone with this link can download this file.',
  android: 'Open the file after it downloads. If Android asks, allow installs from this browser.',
  ios: 'This iPhone build installs only on devices registered by the owner.', other: 'Open the file after it downloads.',
};
const size = (b) => (b >= 1e9 ? (b / 1e9).toFixed(1) + ' GB' : b >= 1e6 ? Math.round(b / 1e6) + ' MB' : Math.max(1, Math.round(b / 1e3)) + ' KB');
const whenText = (iso) => new Intl.DateTimeFormat('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }).format(new Date(iso));
function pageHtml(r) {
  const hint = r.artifact_type === 'apk' ? T.android : r.artifact_type === 'ipa' ? T.ios : T.other;
  const ver = r.version_name || (r.version_code != null ? String(r.version_code) : '');
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow"><meta name="referrer" content="no-referrer"><meta name="color-scheme" content="light dark">
<title>${esc(r.name)}</title><style>
:root{--bg:#F6F7F9;--card:#fff;--ink:#111827;--ink2:#4B5563;--line:rgba(17,24,39,.1);--accent:#2563EB;--accent-ink:#fff}
@media(prefers-color-scheme:dark){:root{--bg:#0B0D12;--card:#151922;--ink:#EEF1F6;--ink2:#B7BECB;--line:rgba(238,241,246,.12);--accent:#6EA0FF;--accent-ink:#0B0D12}}
*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;padding:16px;background:var(--bg);color:var(--ink);font:16px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,system-ui,sans-serif}
main{width:100%;max-width:380px;background:var(--card);border:1px solid var(--line);border-radius:20px;padding:28px 24px}
h1{margin:0 0 4px;font-size:24px;letter-spacing:-.01em;overflow-wrap:anywhere}p{margin:0}.meta{color:var(--ink2);font-size:15px}
a.btn{display:block;margin:22px 0 14px;padding:14px;border-radius:12px;background:var(--accent);color:var(--accent-ink);font-weight:600;text-align:center;text-decoration:none}
a.btn:focus-visible{outline:3px solid var(--ink);outline-offset:2px}.small{color:var(--ink2);font-size:14px;margin-top:10px}.src{color:inherit}</style></head>
<body><main><h1>${esc(r.name)}</h1>
<p class="meta">Version ${esc(ver)} · ${esc(size(r.size))}</p>
<a class="btn" href="/s/${esc(r.token)}/file">Download</a>
<p class="small">${esc(hint)}</p>
<p class="small">${r.expires_at ? `Link works until ${esc(whenText(r.expires_at))}.` : 'Link works until the owner switches it off.'}</p>
<p class="small">${esc(r.one_time ? T.once : T.note)}</p>
<p class="small"><a class="src" href="${esc(config.SOURCE_URL)}" target="_blank" rel="noopener noreferrer">Source code of this store</a></p></main></body></html>`;
}

function serveFile(req, res, r) {
  const { size: total } = r;
  const head = { ...SEC_HEADERS, 'content-type': TYPES[r.artifact_type] || 'application/octet-stream', 'accept-ranges': 'bytes',
    'content-disposition': `attachment; filename="${safeName(r)}"`, 'content-security-policy': "default-src 'none'; sandbox" };
  let start = 0, end = total - 1, code = 200;
  const range = req.headers.range;
  if (range) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(String(range).trim());
    if (m && (m[1] || m[2])) {
      if (m[1]) { start = Number(m[1]); if (m[2]) end = Math.min(Number(m[2]), total - 1); }
      else start = Math.max(0, total - Number(m[2]));
      if (start > end || start >= total) { res.writeHead(416, { ...head, 'content-range': `bytes */${total}` }); return res.end(); }
      code = 206; head['content-range'] = `bytes ${start}-${end}/${total}`;
    }
  }
  head['content-length'] = String(end - start + 1);
  res.writeHead(code, head);
  if (req.method === 'HEAD') return res.end();
  if (r.one_time) sqlite.prepare(`update shares set opened_at = ? where id = ? and opened_at is null`).run(nowIso(), r.sid);
  if (r.sid && start === 0) {   // a resumed or probing range request is not a new download
    try { sqlite.prepare(`update shares set downloads = downloads + 1, last_download_at = ? where id = ?`).run(nowIso(), r.sid); } catch {}
  }
  const rs = fs.createReadStream(r.artifact_path, { start, end });
  // a link switched off mid-download stops within a few MB, not at the end of the file
  const live = r.sid && sqlite.prepare(`select 1 from shares where id = ? and revoked_at is null and (expires_at is null or expires_at > ?)`);
  let sinceCheck = 0;
  if (live) rs.on('data', (c) => { sinceCheck += c.length; if (sinceCheck >= 4 * 1024 * 1024) { sinceCheck = 0; if (!live.get(r.sid, nowIso())) { rs.destroy(); res.destroy(); } } });
  pipeline(rs, res, () => {});
}

function publicServer() {
  return http.createServer((req, res) => {
    try {
      if (req.method !== 'GET' && req.method !== 'HEAD') return notFound(res);
      const raw = String(req.url || ''), q = raw.indexOf('?');
      const m = /^\/s\/([A-Za-z0-9_-]{43})(\/file)?$/.exec(q < 0 ? raw : raw.slice(0, q));
      if (!m) return notFound(res);
      const r = findLive(m[1]);
      if (!r) return notFound(res);
      if (m[2]) return serveFile(req, res, r);
      const body = pageHtml({ ...r, token: m[1] });
      res.writeHead(200, { ...SEC_HEADERS, 'content-type': 'text/html; charset=utf-8', 'content-security-policy': PAGE_CSP,
        'content-length': String(Buffer.byteLength(body)) });
      res.end(req.method === 'HEAD' ? undefined : body);
    } catch { try { notFound(res); } catch {} }
  });
}

// ── private half ─────────────────────────────────────────────────────────────
const { readJson } = require('./api');
const shareRow = (r) => ({ id: r.id, build_id: r.build_id, version_name: r.version_name, version_code: r.version_code, platform: r.platform,
  artifact_type: r.artifact_type, created_at: r.created_at, expires_at: r.expires_at, revoked_at: r.revoked_at,
  one_time: !!r.one_time, downloads: r.downloads, last_download_at: r.last_download_at, state: stateOf(r) });

async function handlePrivate(req, res, url, parts, send) {
  const m = req.method;
  try {
    if (m === 'GET' && parts[2] === 'status' && !parts[3]) { send(res, 200, { enabled: !!shareBase() }); return true; }
    if (m === 'GET' && parts[2] === 'builds' && !parts[3]) {
      const slug = String(url.searchParams.get('app') || '');
      const app = db.sqlite.prepare(`select id, shareable from apps where slug = ?`).get(slug);
      if (!app || !app.shareable) { send(res, 200, { shareable: false, builds: [] }); return true; }
      const rows = sqlite.prepare(`select id as build_id, version_name, version_code, platform, artifact_type, channel, size_bytes, finished_at
        from builds where app_id = ? and status = 'success' and artifact_type <> 'aab' and artifact_path is not null order by coalesce(version_code, 0) desc, id desc limit 40`).all(app.id);
      send(res, 200, { shareable: true, builds: rows.map((r) => ({ ...r })) }); return true;
    }
    if (m === 'GET' && parts.length === 2) {
      closeUsed();
      const slug = String(url.searchParams.get('app') || '');
      const rows = sqlite.prepare(`select s.*, b.version_name, b.version_code, b.platform, b.artifact_type from shares s
        join builds b on b.id = s.build_id join apps a on a.id = b.app_id where a.slug = ? order by s.id desc limit 100`).all(slug);
      send(res, 200, rows.map(shareRow)); return true;
    }
    const asFile = m === 'POST' && parts[2] === 'file' && !parts[3];
    if (asFile || (m === 'POST' && parts.length === 2)) {
      const f = await readJson(req, 8192);
      const base = shareBase();
      if (!base && !asFile) return send(res, 503, { error: 'Share links are not switched on: set SHARE_BASE in .env.', enabled: false }), true;
      const days = Number(f.days ?? 30), buildId = Number(f.build_id);
      if (f.one_time !== undefined && typeof f.one_time !== 'boolean') return send(res, 400, { error: 'one_time must be true or false' }), true;
      if (!DAYS.has(days) || !Number.isInteger(buildId) || buildId < 1) return send(res, 400, { error: 'build_id and days (7, 30, 90 or 0) are required' }), true;
      const b = sqlite.prepare(`select b.id, b.status, b.artifact_type, b.artifact_path, b.version_name, a.slug, a.archived, a.shareable
        from builds b join apps a on a.id = b.app_id where b.id = ?`).get(buildId);
      if (!b || b.status !== 'success' || b.artifact_type === 'aab' || !b.artifact_path || b.archived) return send(res, 404, { error: 'That version cannot be shared.' }), true;
      if (!b.shareable) return send(res, 403, { error: 'Sharing is switched off for this app.' }), true;
      let st; try { st = fs.statSync(b.artifact_path); } catch { return send(res, 404, { error: 'The file for that version is missing.' }), true; }
      if (!st.isFile()) return send(res, 404, { error: 'The file for that version is missing.' }), true;
      const scan = await scanFile(b.artifact_path, b.artifact_type);
      if (scan.blocked.length) return send(res, 422, { error: 'Refused: this file contains a credential and must not be shared.', findings: scan.blocked }), true;
      if (scan.unscanned.length && f.confirm_unscanned !== true) return send(res, 409, { error: 'This file could not be fully checked for credentials.', needs_confirmation: true, reasons: scan.unscanned }), true;
      const token = newToken();
      const expires = days ? new Date(Date.now() + days * 864e5).toISOString() : null;
      let row;
      let st2; try { st2 = fs.statSync(b.artifact_path); } catch { return send(res, 404, { error: 'The file for that version is missing.' }), true; }
      if (!scan.sha256) return send(res, 422, { error: 'This file could not be checked, so it cannot be shared.', findings: scan.unscanned }), true;
      if (st2.size !== scan.size || fileId(st2) !== fileId(st)) return send(res, 409, { error: 'The file changed while it was being checked. Try again.' }), true;
      if (asFile) {   // same refusals and the same check as a link, then the file itself
        serveFile(req, res, { artifact_path: b.artifact_path, artifact_type: b.artifact_type, slug: b.slug, version_name: b.version_name, bid: b.id, size: st2.size });
        return true;
      }
      try { row = sqlite.prepare(`insert into shares (build_id, token_hash, expires_at, file_sha256, file_size, file_id, one_time) values (?,?,?,?,?,?,?) returning *`)
        .get(buildId, hashToken(token), expires, scan.sha256, scan.size, fileId(st), f.one_time ? 1 : 0); }
      catch (e) { return send(res, 400, { error: String(e.message).replace(/^.*?share: /, '') }), true; }
      console.log(`[share] #${row.id} created for build ${buildId} (${days ? days + ' days' : 'no expiry'})`);
      send(res, 201, { ...shareRow({ ...row, version_name: b.version_name, artifact_type: b.artifact_type }), url: `${base}/s/${token}`, note: 'shown once' });
      return true;
    }
    if (m === 'POST' && /^\d+$/.test(parts[2] || '') && parts[3] === 'revoke' && !parts[4]) {
      const row = sqlite.prepare(`update shares set revoked_at = ? where id = ? and revoked_at is null returning id, revoked_at`).get(nowIso(), Number(parts[2]));
      if (row) console.log(`[share] #${row.id} switched off`);
      send(res, row ? 200 : 404, row ? { ...row } : { error: 'No such live link.' }); return true;
    }
  } catch (e) {
    if (!e.status) console.error('[share]', e.message);
    send(res, e.status || 500, { error: e.status ? e.message : 'failed' }); return true;
  }
  send(res, 404, { error: 'not found' }); return true;
}

module.exports = { publicServer, handlePrivate, scanFile, hashToken, newToken, shareBase };
