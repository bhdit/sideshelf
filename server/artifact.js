'use strict';
/*
 * The way in for every finished file (upload or "download this URL"):
 *   claim a build row -> receive the file -> read its identity -> file it -> mark it published
 * The decisive identity check is in the database (schema.sql, "identity pin"); this module reads
 * the facts out of the file and reports a refusal clearly.
 */
const fs = require('fs');
const path = require('path');
const net = require('net');
const dns = require('dns');
const https = require('https');
const crypto = require('crypto');
const db = require('./db');
const config = require('./config');
const { sh, inspectApk } = require('./apk');

const MAX_BYTES = config.MAX_ARTIFACT_BYTES;

// [platform, type] for something a device installs (or an .aab, kept for Google Play); null for the rest.
function classify(a) {
  const n = String(a.name || '').toLowerCase();
  const t = String(a.type || '').toLowerCase();
  if (n.includes('androidtest')) return null;
  if (t === 'apk' || n.endsWith('.apk')) return ['android', 'apk'];
  if (t === 'aab' || n.endsWith('.aab')) return ['android', 'aab'];
  if (t === 'ipa' || n.endsWith('.ipa')) return ['ios', 'ipa'];
  if (n.endsWith('.dmg')) return ['macos', 'dmg'];
  if (n.endsWith('.pkg')) return ['macos', 'pkg'];
  if (n.endsWith('.app.zip')) return ['macos', 'zip'];
  if (n.endsWith('.msix')) return ['windows', 'msix'];
  if (n.endsWith('.msi')) return ['windows', 'msi'];
  if (n.endsWith('.exe')) return ['windows', 'exe'];
  if (n.endsWith('.appimage')) return ['linux', 'appimage'];
  if (n.endsWith('.deb')) return ['linux', 'deb'];
  return null;
}

// ── identity ──
async function plistValue(file, key) {
  try { return (await sh('/usr/bin/plutil', ['-extract', key, 'raw', '-o', '-', file])).trim(); }
  catch { return null; }
}
// Info.plist for identity/version; embedded.mobileprovision for how it is signed (decides
// whether an iPhone can install it from our page) and by which Apple team (the signer pin).
async function inspectIpa(file) {
  if (process.platform !== 'darwin') throw new Error('an .ipa can only be checked when the store runs on macOS');
  const tmp = fs.mkdtempSync(path.join(config.OUT_DIR, 'ipa-'));
  try {
    const list = (await sh('/usr/bin/unzip', ['-Z1', file]).catch(() => { throw new Error('not a readable IPA'); })).split('\n');
    const info = list.find((l) => /^Payload\/[^/]+\.app\/Info\.plist$/.test(l));
    const prov = list.find((l) => /^Payload\/[^/]+\.app\/embedded\.mobileprovision$/.test(l));
    if (!info) throw new Error('not an IPA (no Payload/*.app/Info.plist)');
    const r = { signer: null, distribution: null };
    await sh('/usr/bin/unzip', ['-o', '-j', file, info, '-d', tmp]);
    const ip = path.join(tmp, 'Info.plist');
    r.package_name = await plistValue(ip, 'CFBundleIdentifier');
    r.version_name = await plistValue(ip, 'CFBundleShortVersionString');
    const build = await plistValue(ip, 'CFBundleVersion');
    r.version_code = /^\d+$/.test(build || '') ? Number(build) : null;
    r.min_os = await plistValue(ip, 'MinimumOSVersion');
    if (prov) {
      await sh('/usr/bin/unzip', ['-o', '-j', file, prov, '-d', tmp]);
      const pp = path.join(tmp, 'profile.plist');
      fs.writeFileSync(pp, await sh('/usr/bin/security', ['cms', '-D', '-i', path.join(tmp, 'embedded.mobileprovision')]));
      const allDevices = await plistValue(pp, 'ProvisionsAllDevices');
      const hasDevices = /<key>ProvisionedDevices<\/key>/.test(fs.readFileSync(pp, 'utf8'));
      const debug = await plistValue(pp, 'Entitlements.get-task-allow');
      r.distribution = allDevices === 'true' ? 'enterprise'
        : hasDevices ? (debug === 'true' ? 'development' : 'ad-hoc') : 'app-store';
      const team = await plistValue(pp, 'TeamIdentifier.0');
      if (team) r.signer = `apple-team:${team}`;
    }
    return r;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
async function inspect(file, type) {
  if (type === 'apk') return inspectApk(file);
  if (type === 'ipa') return inspectIpa(file);
  return {};     // desktop files are stored as they are: the uploader says which version it is
}

// ── fetching a URL someone else gave us ──
// The store sits inside a home or office network, so "download this URL" could be aimed at a router
// or another service there. HTTPS only, and the address every connection really goes to (redirects
// included) is checked after DNS, inside the socket's own lookup, so DNS rebinding cannot swap it.
function isPrivateIp(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254)
      || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || a >= 224;
  }
  const v = ip.toLowerCase();
  // IPv4-mapped / translated forms (::ffff:7f00:1 is 127.0.0.1): never a legitimate
  // artifact host, and easy to get wrong when decoding — refuse them all.
  if (v.startsWith('::ffff:') || v.startsWith('64:ff9b:') || /^::\d/.test(v)) return true;
  return v === '::' || v === '::1' || v.startsWith('fc') || v.startsWith('fd') || v.startsWith('fe8')
    || v.startsWith('fe9') || v.startsWith('fea') || v.startsWith('feb') || v.startsWith('ff');
}
function publicOnlyLookup(host, opts, cb) {
  dns.lookup(host, { all: true }, (err, addrs) => {
    if (err) return cb(err);
    const bad = addrs.find((a) => isPrivateIp(a.address));
    if (bad || !addrs.length) return cb(new Error(`refused: ${host} resolves to a private address`));
    if (opts && opts.all) return cb(null, addrs);
    cb(null, addrs[0].address, addrs[0].family);
  });
}
function fetchToFile(rawUrl, dest, { headers = {}, maxBytes = MAX_BYTES, redirects = 5 } = {}) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(rawUrl); } catch { return reject(new Error('artifact_url is not a URL')); }
    if (u.protocol !== 'https:') return reject(new Error('artifact_url must be https'));
    // Node does not call `lookup` for a literal IP, so check those here.
    const literal = u.hostname.replace(/^\[|\]$/g, '');
    if (net.isIP(literal) && isPrivateIp(literal)) return reject(new Error(`refused: ${literal} is a private address`));
    const req = https.get(u, { headers, lookup: publicOnlyLookup, timeout: 60_000 }, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
        res.resume();
        if (!redirects) return reject(new Error('too many redirects'));
        let next; try { next = new URL(res.headers.location, u); } catch { return reject(new Error('artifact_url redirects to something that is not a URL')); }
        // Credentials go to the host they were meant for, never along a redirect elsewhere
        // (GitHub sends release downloads on to a storage host).
        const keep = next.host === u.host ? headers : {};
        return fetchToFile(next.href, dest, { headers: keep, maxBytes, redirects: redirects - 1 }).then(resolve, reject);
      }
      if (res.statusCode !== 200) { res.resume(); return reject(new Error(`artifact_url answered HTTP ${res.statusCode}`)); }
      receive(res, dest, maxBytes).then(resolve, reject);
    });
    req.on('timeout', () => req.destroy(new Error('artifact_url timed out')));
    req.on('error', reject);
  });
}
// Stream a body to disk, hashing as it goes; refuse past maxBytes.
function receive(stream, dest, maxBytes = MAX_BYTES) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const out = fs.createWriteStream(dest);
    let size = 0, failed = false;
    const fail = (e) => { if (failed) return; failed = true; stream.destroy?.(); out.destroy(); fs.rm(dest, { force: true }, () => reject(e)); };
    stream.on('data', (c) => {
      size += c.length;
      if (size > maxBytes) return fail(new Error(`artifact larger than ${maxBytes} bytes`));
      hash.update(c);
      if (!out.write(c)) { stream.pause(); out.once('drain', () => stream.resume()); }
    });
    stream.on('error', fail);
    stream.on('aborted', () => fail(new Error('upload aborted')));
    stream.on('end', () => { if (!failed) out.end(() => resolve({ sha256: hash.digest('hex'), size })); });
    out.on('error', fail);
  });
}
const tmpPath = (tag) => path.join(config.OUT_DIR, `in-${tag}-${crypto.randomBytes(6).toString('hex')}.part`);


// ── publishing ──
// `row` has status 'running'. On any refusal it becomes 'failed' with the reason and the file goes.
async function publish(row, app, tmp, { sha256, size, expectSha256, hints = {} }) {
  let dest = null;
  try {
    if (expectSha256 && String(expectSha256).toLowerCase() !== sha256) throw new Error(`sha256 mismatch: got ${sha256}`);
    const meta = await inspect(tmp, row.artifact_type);
    const versionName = meta.version_name || hints.version_name || null;
    const versionCode = meta.version_code ?? hints.version_code ?? null;
    const pkg = meta.package_name || null;
    if (row.artifact_type === 'apk' && app.package_name && pkg !== app.package_name)
      throw new Error(`package ${pkg} is not this app's package (${app.package_name})`);
    if (row.artifact_type === 'ipa' && !meta.signer) throw new Error('the .ipa has no provisioning profile, so its signer cannot be checked');
    if (versionCode != null) {
      const max = await db.maxVersionCode(app.id, row.platform, row.channel);
      if (max != null && versionCode < max) throw new Error(`version code ${versionCode} is lower than the published ${max}`);
    }
    const dir = path.join(config.ARTIFACTS_DIR, app.slug, row.platform);
    fs.mkdirSync(dir, { recursive: true });
    const ext = row.artifact_type === 'zip' ? 'app.zip' : row.artifact_type;
    dest = path.join(dir, `${versionCode ?? 'x'}-${sha256.slice(0, 8)}-b${row.id}.${ext}`);
    fs.renameSync(tmp, dest);
    const done = await db.updateBuild(row.id, {
      status: 'success', version_name: versionName, version_code: versionCode, package_name: pkg, artifact_path: dest,
      artifact_sha256: sha256, size_bytes: size, signer: meta.signer || null, signed: !!meta.signer,
      distribution: meta.distribution || null, min_os: meta.min_os || null, finished_at: new Date().toISOString(),
    });
    if (!app.package_name && row.artifact_type === 'apk') await db.updateApp(app.slug, { package_name: pkg });
    return done;
  } catch (e) {
    for (const f of [tmp, dest]) if (f) fs.rmSync(f, { force: true });
    await db.updateBuild(row.id, { status: 'failed', error: e.message, external_id: null, finished_at: new Date().toISOString() });
    throw e;
  }
}

module.exports = { classify, fetchToFile, receive, publish, tmpPath, isPrivateIp };
