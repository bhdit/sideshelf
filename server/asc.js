'use strict';
// App Store status per store app: is it live on the App Store, and which version?
// Asked once a day, at start, and on POST /api/sync, stored in asc_status. Read-only.
// Needs ASC_KEY in .env: the path of a JSON file {"key_id","issuer_id","p8"}, p8 being the path of the
// App Store Connect API key file. See docs/configuration.md. Matching: apps.ios_bundle_id, else package_name.
const fs = require('fs');
const crypto = require('crypto');
const db = require('./db');
const config = require('./config');

const CFG = config.ASC_KEY;
const API = 'https://api.appstoreconnect.apple.com/v1';
const DAY = 24 * 3600e3;
const status = { last_run: null, ok: null, error: null, checked: 0 };

function jwt() {
  const c = JSON.parse(fs.readFileSync(CFG, 'utf8'));
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const unsigned = `${b64({ alg: 'ES256', kid: c.key_id, typ: 'JWT' })}.${b64({ iss: c.issuer_id, iat: now, exp: now + 900, aud: 'appstoreconnect-v1' })}`;
  const sig = crypto.sign('sha256', Buffer.from(unsigned), { key: fs.readFileSync(c.p8), dsaEncoding: 'ieee-p1363' }).toString('base64url');
  return `${unsigned}.${sig}`;
}
async function get(url, tok) {
  const r = await fetch(url.startsWith('http') ? url : API + url, { headers: { authorization: `Bearer ${tok}` } });
  if (!r.ok) throw new Error(`App Store Connect HTTP ${r.status}`);
  return r.json();
}

async function sync() {
  status.last_run = new Date().toISOString();
  try {
    if (!fs.existsSync(CFG)) throw new Error(`no App Store Connect key at ${CFG}`);
    const tok = jwt();
    const asc = new Map();
    for (let url = '/apps?limit=200&fields[apps]=name,bundleId'; url;) {
      const page = await get(url, tok);
      for (const a of page.data || []) asc.set(a.attributes.bundleId, a.id);
      url = page.links?.next || null;
    }
    let n = 0;
    for (const a of await db.listApps()) {
      const bundle = a.ios_bundle_id || a.package_name;
      if (!bundle || !asc.has(bundle)) continue;
      const appleId = asc.get(bundle);
      const v = await get(`/apps/${appleId}/appStoreVersions?limit=10&filter[platform]=IOS&fields[appStoreVersions]=versionString,appStoreState`, tok);
      const versions = (v.data || []).map((x) => x.attributes);
      const live = versions.find((x) => x.appStoreState === 'READY_FOR_SALE');
      const pending = versions.find((x) => x.appStoreState !== 'READY_FOR_SALE' && x.appStoreState !== 'REPLACED_WITH_NEW_VERSION');
      await db.setAscStatus(a.id, bundle, appleId, live?.versionString || null, live ? 'READY_FOR_SALE' : pending?.appStoreState || null);
      n++;
    }
    Object.assign(status, { ok: true, error: null, checked: n });
    console.log(`[asc] checked ${n} apps`);
  } catch (e) {
    Object.assign(status, { ok: false, error: e.message });
    console.error(`[asc] ${e.message}`);
  }
  return status;
}

function start() {
  setTimeout(sync, 30e3).unref?.();
  setInterval(sync, DAY).unref?.();
}

module.exports = { start, sync, status };
