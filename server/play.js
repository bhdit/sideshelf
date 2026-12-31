'use strict';
// Google Play status per store app: is it live on Play, and on which track?
// Asked once a day, at start, and on POST /api/sync, stored in play_status.
// Read-only: each check opens an "edit", lists the tracks, and deletes the edit unpublished.
// Needs PLAY_SA in .env: the path of a Google Play service account key (JSON). See docs/configuration.md.
const fs = require('fs');
const crypto = require('crypto');
const db = require('./db');
const config = require('./config');

const KEY = config.PLAY_SA;
const DAY = 24 * 3600e3;
// Most public first. A track counts when it has a release that is live (completed) or rolling out.
const ORDER = ['production', 'beta', 'alpha', 'internal'];
const status = { last_run: null, ok: null, error: null, checked: 0 };

async function token() {
  const sa = JSON.parse(fs.readFileSync(KEY, 'utf8'));
  const b64 = (o) => Buffer.from(typeof o === 'string' ? o : JSON.stringify(o)).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const unsigned = `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64({ iss: sa.client_email, scope: 'https://www.googleapis.com/auth/androidpublisher', aud: sa.token_uri, iat: now, exp: now + 3600 })}`;
  const sig = crypto.createSign('RSA-SHA256').update(unsigned).sign(sa.private_key).toString('base64url');
  const r = await fetch(sa.token_uri, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${unsigned}.${sig}` }) });
  if (!r.ok) throw new Error(`Play auth failed (HTTP ${r.status})`);
  return (await r.json()).access_token;
}

async function check(tok, pkg) {
  const base = `https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${encodeURIComponent(pkg)}`;
  const h = { authorization: `Bearer ${tok}` };
  const e = await fetch(`${base}/edits`, { method: 'POST', headers: { ...h, 'content-type': 'application/json' }, body: '{}' });
  if (e.status === 404 || e.status === 403) return { track: null, version: null };   // not on Play (or not ours)
  if (!e.ok) throw new Error(`${pkg}: HTTP ${e.status}`);
  const edit = (await e.json()).id;
  try {
    const t = await fetch(`${base}/edits/${edit}/tracks`, { headers: h });
    const tracks = t.ok ? (await t.json()).tracks || [] : [];
    for (const name of ORDER) {
      const tr = tracks.find((x) => x.track === name);
      const rel = (tr?.releases || []).find((r) => ['completed', 'inProgress'].includes(r.status));
      if (rel) return { track: name, version: rel.name || (rel.versionCodes || []).join(',') || null };
    }
    return { track: null, version: null };
  } finally {
    await fetch(`${base}/edits/${edit}`, { method: 'DELETE', headers: h }).catch(() => {});
  }
}

async function sync() {
  status.last_run = new Date().toISOString();
  try {
    if (!fs.existsSync(KEY)) throw new Error(`no Play key at ${KEY}`);
    const tok = await token();
    const apps = (await db.listApps()).filter((a) => a.play_package || a.package_name);
    let n = 0;
    for (const a of apps) {
      const pkg = a.play_package || a.package_name;
      const r = await check(tok, pkg).catch((e) => { console.error(`[play] ${e.message}`); return null; });
      if (r) { await db.setPlayStatus(a.id, pkg, r.track, r.version); n++; }
    }
    Object.assign(status, { ok: true, error: null, checked: n });
    console.log(`[play] checked ${n} apps`);
  } catch (e) {
    Object.assign(status, { ok: false, error: e.message });
    console.error(`[play] ${e.message}`);
  }
  return status;
}

function start() {
  setTimeout(sync, 20e3).unref?.();
  setInterval(sync, DAY).unref?.();
}

module.exports = { start, sync, status, ORDER };
