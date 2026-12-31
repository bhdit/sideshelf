'use strict';
// Run: node --test server/test/   (isolated: temp database, temp HOME, random ports, nothing built)
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const http = require('http');
const zlib = require('zlib');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..', '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'store-test-'));
const ADMIN = 'ssa_' + 'test'.repeat(10);
process.env.DATA_DIR = TMP;
process.env.ENV_FILE = '/nonexistent';
const db = require('../db');
const share = require('../share');
const sq = db.sqlite;

// ── fixtures ────────────────────────────────────────────────────────────────
function zipOf(entries) {   // entries: [[name, Buffer, 'deflate'|'store']]
  const parts = [], cd = []; let off = 0;
  for (const [name, data, how] of entries) {
    const nb = Buffer.from(name), method = how === 'store' ? 0 : 8, body = method ? zlib.deflateRawSync(data) : data;
    const lh = Buffer.alloc(30); lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(method, 8);
    lh.writeUInt32LE(zlib.crc32(data), 14); lh.writeUInt32LE(body.length, 18); lh.writeUInt32LE(data.length, 22); lh.writeUInt16LE(nb.length, 26);
    parts.push(lh, nb, body);
    const c = Buffer.alloc(46); c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(20, 4); c.writeUInt16LE(20, 6); c.writeUInt16LE(method, 10);
    c.writeUInt32LE(zlib.crc32(data), 16); c.writeUInt32LE(body.length, 20); c.writeUInt32LE(data.length, 24); c.writeUInt16LE(nb.length, 28); c.writeUInt32LE(off, 42);
    cd.push(c, nb); off += 30 + nb.length + body.length;
  }
  const dir = Buffer.concat(cd), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10); end.writeUInt32LE(dir.length, 12); end.writeUInt32LE(off, 16);
  return Buffer.concat([...parts, dir, end]);
}
const file = (name, buf) => { const p = path.join(TMP, name); fs.writeFileSync(p, buf); return p; };
const CLEAN = zipOf([['classes.dex', Buffer.from('dex'.repeat(2000))], ['res/a.txt', Buffer.from('hello world')]]);
const SECRET = 'CF-Access-Client-' + 'Secret';
const PEM = '-----BEGIN ' + 'PRIVATE KEY-----';
const LIVE_STRIPE = 'sk_live_' + 'a1B2c3D4e5F6g7H8i9J0';
const clean = file('clean.apk', CLEAN);

let ids;
function seed() {
  const app = (slug, archived = 0) => sq.prepare(`insert into apps (slug,name,source_type,archived,shareable) values (?,?,'upload',?,?) returning id`).get(slug, slug.toUpperCase() + ' <b>app</b>', archived, slug === 'private' ? 0 : 1).id;
  const build = (appId, o) => sq.prepare(`insert into builds (app_id,status,version_name,version_code,artifact_path,artifact_type,size_bytes,platform)
    values (?,?,?,?,?,?,?,?) returning id`).get(appId, o.status || 'success', o.v || '0.4.1', o.code || 329, o.path ?? clean, o.type || 'apk', o.size ?? fs.statSync(o.path ?? clean).size, o.platform || 'android').id;
  const demo = app('demo'), sc = app('private'), gone = app('gone', 1);
  const aabFile = file('a.aab', CLEAN);
  ids = {
    ok: build(demo, {}), failed: build(demo, { status: 'failed' }), aab: build(demo, { type: 'aab', path: aabFile }),
    store: build(sc, {}), archived: build(gone, {}),
    missing: build(demo, { path: path.join(TMP, 'nope.apk'), size: 1 }),
    secretApk: build(demo, { path: file('secret.apk', zipOf([['a.txt', Buffer.from('x')], ['assets/cfg.json', Buffer.from(`{"h":"${SECRET}"}`)]])) }),
    nestedSecret: build(demo, { path: file('nested.apk', zipOf([['inner.zip', zipOf([['k.pem', Buffer.from(PEM + '\nabc')]]), 'deflate']])) }),
    stripe: build(demo, { path: file('stripe.apk', zipOf([['x', Buffer.from(LIVE_STRIPE)]])) }),
    dmg: build(demo, { type: 'dmg', path: file('a.dmg', Buffer.from('plain disk image')), platform: 'macos' }),
  };
}
test.before(seed);

// ── database rules ──────────────────────────────────────────────────────────
const crypto = require('crypto');
const H64 = () => crypto.randomBytes(32).toString('hex');
const fileFields = (build) => {
  const p = sq.prepare('select artifact_path p from builds where id=?').get(build)?.p;
  try { const st = fs.statSync(p); return [crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex'), st.size, `${st.dev}:${st.ino}:${Math.floor(st.mtimeMs)}`]; }
  catch { return ['0'.repeat(64), 1, 'gone']; }
};
const insShare = (build, hash = H64(), extra = {}) =>
  sq.prepare(`insert into shares (build_id, token_hash, expires_at, file_sha256, file_size, file_id) values (?,?,?,?,?,?) returning *`)
    .get(build, hash, extra.exp ?? null, ...fileFields(build));
test('database refuses shares of failed builds, aab, private; allows a good build', () => {
  assert.throws(() => insShare(ids.failed), /only a successful build/);
  assert.throws(() => insShare(ids.aab), /only a successful build/);
  assert.throws(() => insShare(ids.store), /cannot be shared/);
  assert.ok(insShare(ids.ok).id);
});
test('build, token, file and expiry cannot change; switching off is final, even by delete or replace', () => {
  const h = H64();
  const r = insShare(ids.ok, h, { exp: '2099-01-01T00:00:00.000Z' });
  for (const [col, val] of [['build_id', ids.dmg], ['token_hash', H64()], ['expires_at', null], ['created_at', '2020-01-01T00:00:00Z'],
    ['file_sha256', H64()], ['file_size', 5], ['file_id', 'x'], ['id', 9999], ['downloads', -1]])
    assert.throws(() => sq.prepare(`update shares set ${col} = ? where id = ?`).run(val, r.id), /cannot change|CHECK/, col);
  assert.throws(() => sq.prepare(`insert or replace into shares (build_id, token_hash, file_sha256, file_size, file_id) values (?,?,?,?,?)`)
    .run(ids.ok, h, ...fileFields(ids.ok)), /used before/, 'replace cannot reset a link');
  assert.throws(() => sq.prepare(`delete from shares where id = ?`).run(r.id), /switch the link off/);
  sq.prepare(`update shares set revoked_at = '2026-01-01T00:00:00.000Z' where id = ?`).run(r.id);
  assert.throws(() => sq.prepare(`update shares set revoked_at = null where id = ?`).run(r.id), /cannot change/);
  assert.throws(() => sq.prepare(`update shares set revoked_at = '2027-01-01T00:00:00.000Z' where id = ?`).run(r.id), /cannot change/);
  sq.prepare(`delete from shares where id = ?`).run(r.id);
  assert.throws(() => insShare(ids.ok, h), /used before/, 'deleted switched-off token cannot come back');
  assert.throws(() => sq.prepare(`delete from shares_revoked`).run(), /kept for good/);
  assert.throws(() => insShare(ids.ok, H64(), { exp: 'zzz' }), /CHECK/, 'expiry must be a date');
  assert.throws(() => insShare(ids.ok, 'not-a-hash'), /CHECK/);
});
test('a build with a live link keeps its file, status and app; it can be deleted after the link is off', () => {
  const p = file('frozen.apk', CLEAN);
  const b = sq.prepare(`insert into builds (app_id,status,artifact_path,artifact_type,size_bytes) values (1,'success',?,'apk',?) returning id`).get(p, CLEAN.length).id;
  const sh = insShare(b);
  for (const [col, val] of [['artifact_path', '/other'], ['status', 'failed'], ['app_id', 2], ['artifact_sha256', H64()], ['size_bytes', 1], ['artifact_type', 'zip']])
    assert.throws(() => sq.prepare(`update builds set ${col} = ? where id = ?`).run(val, b), /live share link/, col);
  assert.throws(() => sq.prepare(`delete from builds where id = ?`).run(b), /switch the link off/);
  sq.prepare(`update shares set revoked_at = '2026-01-01T00:00:00.000Z' where id = ?`).run(sh.id);
  sq.prepare(`update builds set status = 'failed' where id = ?`).run(b);
  sq.prepare(`delete from builds where id = ?`).run(b);
  assert.equal(sq.prepare(`select count(*) n from shares where id = ?`).get(sh.id).n, 0);
  // a recorded checksum that does not match the file refuses the share
  const b2 = sq.prepare(`insert into builds (app_id,status,artifact_path,artifact_type,artifact_sha256) values (1,'success',?,'apk',?) returning id`).get(p, H64()).id;
  assert.throws(() => insShare(b2), /differs/);
});
test('v_shared_files lists files with a live link only', () => {
  const live = sq.prepare(`select live_shares from v_shared_files where artifact_path = ?`).get(clean);
  assert.ok(live.live_shares >= 1);
  assert.equal(sq.prepare(`select count(*) n from v_shared_files where artifact_path = ?`).get(file('x.apk', CLEAN)).n, 0);
});
// ── secret scan ─────────────────────────────────────────────────────────────
test('scan: clean file passes; secrets are found inside deflated and nested entries; findings carry no value', async () => {
  const c = await share.scanFile(clean, 'apk'); assert.deepEqual([c.blocked, c.unscanned], [[], []]); assert.equal(c.size, CLEAN.length); assert.match(c.sha256, /^[0-9a-f]{64}$/);
  const a = await share.scanFile(sq.prepare('select artifact_path p from builds where id=?').get(ids.secretApk).p, 'apk');
  assert.match(a.blocked.join('|'), /Cloudflare Access client secret — assets\/cfg\.json/);
  const n = await share.scanFile(sq.prepare('select artifact_path p from builds where id=?').get(ids.nestedSecret).p, 'apk');
  assert.match(n.blocked.join('|'), /private key \(PEM\) — file › inner\.zip|inner\.zip › k\.pem|k\.pem/);
  const s = await share.scanFile(sq.prepare('select artifact_path p from builds where id=?').get(ids.stripe).p, 'apk');
  assert.ok(!JSON.stringify(s).includes(LIVE_STRIPE) && s.blocked.length);
});
test('scan: service_role JWT blocked, anon JWT and Google AIza keys allowed; unknown file types need confirmation', async () => {
  const jwt = (role) => `eyJhbGciOiJIUzI1NiJ9.${Buffer.from(JSON.stringify({ role })).toString('base64url')}.c2lnbmF0dXJlc2lnbg`;
  assert.equal((await share.scanFile(file('j1.apk', zipOf([['a', Buffer.from(jwt('service_role'))]])), 'apk')).blocked.length > 0, true);
  const ok = await share.scanFile(file('j2.apk', zipOf([['a', Buffer.from(jwt('anon') + ' AIzaSyA-1234567890abcdefghijklmnopqrstuvw')]])), 'apk');
  assert.deepEqual([ok.blocked, ok.unscanned], [[], []]);
  const d = await share.scanFile(sq.prepare('select artifact_path p from builds where id=?').get(ids.dmg).p, 'dmg');
  assert.equal(d.blocked.length, 0); assert.equal(d.unscanned.length, 1);
});

test('scan: UTF-16, base64, gzip-in-zip and more key formats are found', async () => {
  const cases = {
    utf16: Buffer.from(LIVE_STRIPE, 'utf16le'),
    b64: Buffer.from('cfg=' + Buffer.from('key=' + LIVE_STRIPE + ' end').toString('base64')),
    gz: zlib.gzipSync(Buffer.from('x ' + LIVE_STRIPE)),
    telegram: Buffer.from('123456789:AA' + 'b'.repeat(33)),
    slack: Buffer.from('xoxb-' + '1234567890-abcdefghij'),
    supabase: Buffer.from('sb_secret_' + 'a'.repeat(30)),
    openai: Buffer.from('sk-svcacct-' + 'a'.repeat(40)),
    linear: Buffer.from('lin_api_' + 'a'.repeat(40)),
  };
  for (const [k, data] of Object.entries(cases)) {
    const r = await share.scanFile(file(`c-${k}.apk`, zipOf([['assets/' + k, data]])), 'apk');
    assert.ok(r.blocked.length, k);
  }
});
test('scan: a zip bomb with lying sizes or shared data is not reported clean and does not stall the server', async () => {
  // entry declares 1 byte but really inflates to 64 MB; ten directory entries share one data stream
  const big = Buffer.alloc(64 * 1024 * 1024);
  const z = zipOf([['a', big]]);
  // rewrite the declared uncompressed size to 1 in the local and central headers
  z.writeUInt32LE(1, 22); const cd = z.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02])); z.writeUInt32LE(1, cd + 24);
  const t0 = Date.now(); let maxGap = 0, last = Date.now();
  const iv = setInterval(() => { const n = Date.now(); maxGap = Math.max(maxGap, n - last); last = n; }, 20);
  const r = await share.scanFile(file('bomb.apk', z), 'apk');
  clearInterval(iv);
  assert.ok(Date.now() - t0 < 20000);
  assert.ok(maxGap < 1500, 'event loop kept turning: max gap ' + maxGap + ' ms');
  assert.equal(r.blocked.length, 0);
  // shared-data zip: duplicate local header offsets are flagged, not unpacked again
  const one = zipOf([['a', Buffer.from('x')]]);
  const cdo = one.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02])), eocd = one.indexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  const entry = one.subarray(cdo, eocd), dup = Buffer.concat([one.subarray(0, cdo), entry, entry, entry]);
  const end = Buffer.from(one.subarray(eocd)); end.writeUInt16LE(3, 8); end.writeUInt16LE(3, 10); end.writeUInt32LE(entry.length * 3, 12);
  const d = await share.scanFile(file('dup.apk', Buffer.concat([dup, end])), 'apk');
  assert.match(d.unscanned.join('|'), /share data/);
});

// ── the real server, isolated ───────────────────────────────────────────────
const freePort = () => new Promise((r) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
async function boot(env = {}) {
  const [PORT, PUBLIC_PORT, SHARE_PORT] = [await freePort(), await freePort(), await freePort()];
  const log = []; const child = spawn(process.execPath, ['server/index.js'], { cwd: ROOT, env: {
    PATH: process.env.PATH, HOME: TMP, ENV_FILE: '/nonexistent', DATA_DIR: TMP, ADMIN_TOKEN: ADMIN, PORT, PUBLIC_PORT, SHARE_PORT, ...env } });
  child.stdout.on('data', (d) => log.push(String(d))); child.stderr.on('data', (d) => log.push(String(d)));
  for (let i = 0; i < 100 && !log.join('').includes('admin: http'); i++) await new Promise((r) => setTimeout(r, 100));
  assert.ok(log.join('').includes('admin: http'), log.join(''));
  return { PORT, PUBLIC_PORT, SHARE_PORT, log, stop: () => child.kill() };
}
const req = (port, method, p, { headers = {}, body } = {}) => new Promise((resolve, reject) => {
  const r = http.request({ host: '127.0.0.1', port, method, path: p, headers: { ...headers, ...(body ? { 'content-length': Buffer.byteLength(body) } : {}) } }, (res) => {
    const c = []; res.on('data', (d) => c.push(d)); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(c) }));
  }); r.on('error', reject); r.end(body);
});
const raw = (port, text) => new Promise((resolve) => {
  const s = net.connect(port, '127.0.0.1', () => s.write(text)); let d = '';
  s.on('data', (c) => (d += c)); s.on('close', () => resolve(d)); s.on('error', () => resolve(d)); setTimeout(() => { s.destroy(); }, 1500);
});
const H = (srv, extra = {}) => ({ host: `127.0.0.1:${srv.PORT}`, authorization: `Bearer ${ADMIN}`, ...extra });
const J = { 'content-type': 'application/json' };

test('private API: guarded, creates a link once, lists, switches off; public port refuses it', async () => {
  const srv = await boot({ SHARE_BASE: 'https://share.example.test' });
  try {
    const body = JSON.stringify({ build_id: ids.ok, days: 30 });
    const post = (headers, b = body) => req(srv.PORT, 'POST', '/api/shares', { headers, body: b });
    assert.equal((await post({ ...J, host: `127.0.0.1:${srv.PORT}` })).status, 401, 'no token');
    assert.equal((await post({ ...J, ...H(srv), host: 'evil.example' })).status, 403, 'host');
    assert.equal((await post({ ...J, ...H(srv), origin: 'https://evil.example' })).status, 403, 'origin');
    assert.equal((await req(srv.PORT, 'GET', '/api/shares/status', { headers: { host: `127.0.0.1:${srv.PORT}` } })).status, 401, 'GET needs the token too');
    assert.equal((await req(srv.PORT, 'OPTIONS', '/api/shares', { headers: H(srv) })).status, 404, 'no preflight answer');
    const st = JSON.parse((await req(srv.PORT, 'GET', '/api/shares/status', { headers: H(srv) })).body);
    assert.deepEqual(st, { enabled: true });

    const made = await post({ ...J, ...H(srv) });
    assert.equal(made.status, 201);
    const m = JSON.parse(made.body);
    const token = m.url.split('/s/')[1];
    assert.match(token, /^[A-Za-z0-9_-]{43}$/);
    assert.ok(m.url.startsWith('https://share.example.test/s/'));
    assert.ok(Date.parse(m.expires_at) > Date.now() + 29 * 864e5);
    // only the hash is stored
    assert.equal(sq.prepare(`select count(*) n from shares where token_hash = ?`).get(share.hashToken(token)).n, 1);
    assert.equal(sq.prepare(`select count(*) n from shares where token_hash = ?`).get(token).n, 0);

    const list = JSON.parse((await req(srv.PORT, 'GET', '/api/shares?app=demo', { headers: H(srv) })).body);
    assert.ok(list.find((x) => x.id === m.id && x.state === 'live'));
    assert.ok(!JSON.stringify(list).includes(token));
    const builds = JSON.parse((await req(srv.PORT, 'GET', '/api/shares/builds?app=demo', { headers: H(srv) })).body);
    assert.equal(builds.shareable, true); assert.ok(builds.builds.every((b) => b.artifact_type !== 'aab'));
    assert.equal(JSON.parse((await req(srv.PORT, 'GET', '/api/shares/builds?app=private', { headers: H(srv) })).body).shareable, false);

    // refusals
    const refuse = async (b, code, re) => { const r = await post({ ...J, ...H(srv) }, JSON.stringify(b)); assert.equal(r.status, code, r.body.toString()); if (re) assert.match(r.body.toString(), re); return r; };
    await refuse({ build_id: ids.store, days: 7 }, 403, /switched off/);
    await refuse({ build_id: ids.failed, days: 7 }, 404);
    await refuse({ build_id: ids.aab, days: 7 }, 404);
    await refuse({ build_id: ids.archived, days: 7 }, 404);
    await refuse({ build_id: ids.missing, days: 7 }, 404);
    await refuse({ build_id: ids.ok, days: 5 }, 400);
    const sec = await refuse({ build_id: ids.secretApk, days: 7 }, 422, /credential/);
    assert.ok(!sec.body.toString().includes('Secret-value'));
    await refuse({ build_id: ids.nestedSecret, days: 7 }, 422);
    const need = await refuse({ build_id: ids.dmg, days: 7 }, 409); assert.equal(JSON.parse(need.body).needs_confirmation, true);
    await refuse({ build_id: ids.dmg, days: 7, confirm_unscanned: true }, 201);
    const forever = JSON.parse((await refuse({ build_id: ids.ok, days: 0 }, 201)).body); assert.equal(forever.expires_at, null);

    // public port: none of it exists there
    for (const [mth, p] of [['GET', '/api/shares/status'], ['GET', '/api/shares?app=demo'], ['POST', '/api/shares'], ['POST', `/api/shares/${m.id}/revoke`], ['GET', '/share.js']]) {
      const r = await req(srv.PUBLIC_PORT, mth, p, { headers: { ...J, authorization: `Bearer ${ADMIN}` }, body: mth === 'POST' ? body : undefined });
      assert.equal(r.status, 404, `${mth} ${p} on the public port`);
    }
    // the share port serves none of it either
    assert.equal((await req(srv.SHARE_PORT, 'GET', '/api/shares/status', { headers: H(srv) })).status, 404);
    assert.equal((await req(srv.SHARE_PORT, 'GET', '/', {})).status, 404);

    // revoke -> the link dies at once, final
    const rev = await req(srv.PORT, 'POST', `/api/shares/${m.id}/revoke`, { headers: { ...J, ...H(srv) }, body: '{}' });
    assert.equal(rev.status, 200);
    assert.equal((await req(srv.SHARE_PORT, 'GET', `/s/${token}`)).status, 404);
    assert.equal((await req(srv.PORT, 'POST', `/api/shares/${m.id}/revoke`, { headers: { ...J, ...H(srv) }, body: '{}' })).status, 404);
    assert.ok(!srv.log.join('').includes(token), 'token never reaches the log');
  } finally { srv.stop(); }
});

test('private API: creating is refused while SHARE_BASE is unset', async () => {
  const srv = await boot();
  try {
    assert.deepEqual(JSON.parse((await req(srv.PORT, 'GET', '/api/shares/status', { headers: H(srv) })).body), { enabled: false });
    const r = await req(srv.PORT, 'POST', '/api/shares', { headers: { ...J, ...H(srv) }, body: JSON.stringify({ build_id: ids.ok, days: 7 }) });
    assert.equal(r.status, 503); assert.match(r.body.toString(), /not switched on/);
  } finally { srv.stop(); }
});

test('share port: page, download, range, counters, and one identical 404 for everything else', async () => {
  const srv = await boot({ SHARE_BASE: 'https://share.example.test' });
  const mk = (build, exp = null) => { const t = share.newToken(); insShare(build, share.hashToken(t), { exp }); return t; };
  try {
    const live = mk(ids.ok, new Date(Date.now() + 5 * 864e5).toISOString());
    const page = await req(srv.SHARE_PORT, 'GET', `/s/${live}`);
    assert.equal(page.status, 200);
    const html = page.body.toString();
    assert.match(html, /Download/);
    assert.match(html, /DEMO &lt;b&gt;app&lt;\/b&gt;/, 'escaped app name');
    const src = '<a class="src" href="https://github.com/bhdit/sideshelf"';
    assert.ok(html.includes(src), 'links to the source code');
    assert.ok(!/<script|<link|https?:\/\//.test(html.replace(src, '')), 'no scripts, external resources or other links');
    assert.match(html, new RegExp(`href="/s/${live}/file"`));
    const h = page.headers;
    assert.equal(h['cache-control'], 'private, no-store, no-transform'); assert.match(h['x-robots-tag'], /noindex/);
    assert.equal(h['referrer-policy'], 'no-referrer'); assert.equal(h['x-content-type-options'], 'nosniff'); assert.match(h['content-security-policy'], /default-src 'none'/);

    const before = sq.prepare(`select downloads d from shares where token_hash = ?`).get(share.hashToken(live)).d;
    const f = await req(srv.SHARE_PORT, 'GET', `/s/${live}/file?x=1`);
    assert.equal(f.status, 200); assert.deepEqual(f.body, CLEAN);
    assert.equal(f.headers['content-disposition'], 'attachment; filename="demo-0.4.1.apk"');
    assert.equal(f.headers['cache-control'], 'private, no-store, no-transform');
    assert.equal(f.headers['content-type'], 'application/vnd.android.package-archive');
    const part = await req(srv.SHARE_PORT, 'GET', `/s/${live}/file`, { headers: { range: 'bytes=10-19' } });
    assert.equal(part.status, 206); assert.deepEqual(part.body, CLEAN.subarray(10, 20));
    assert.equal((await req(srv.SHARE_PORT, 'GET', `/s/${live}/file`, { headers: { range: 'bytes=999999999-' } })).status, 416);
    assert.equal((await req(srv.SHARE_PORT, 'HEAD', `/s/${live}/file`)).status, 200);
    const row = sq.prepare(`select downloads d, last_download_at l from shares where token_hash = ?`).get(share.hashToken(live));
    assert.equal(row.d, before + 1, 'one full download counted, ranges and HEAD not'); assert.ok(row.l);

    // every dead link answers byte-for-byte like an unknown one
    const dead = [
      share.newToken(),                                              // unknown
      mk(ids.ok, new Date(Date.now() - 1000).toISOString()),         // expired
      (() => { const t = mk(ids.ok); sq.prepare(`update shares set revoked_at = ? where token_hash = ?`).run(new Date().toISOString(), share.hashToken(t)); return t; })(),
      mk(ids.archived), mk(ids.missing),
    ];
    // the file behind a link replaced after sharing (same path, new file)
    const swapPath = file('swap.apk', CLEAN);
    const swapB = sq.prepare(`insert into builds (app_id,status,artifact_path,artifact_type,size_bytes) values (1,'success',?,'apk',?) returning id`).get(swapPath, CLEAN.length).id;
    dead.push(mk(swapB));
    fs.writeFileSync(swapPath + '.new', CLEAN); fs.renameSync(swapPath + '.new', swapPath);
    const shapes = new Set();
    for (const t of dead) for (const suffix of ['', '/file']) {
      const r = await req(srv.SHARE_PORT, 'GET', `/s/${t}${suffix}`); const key = JSON.stringify([r.status, r.headers, r.body.toString()]);
      assert.equal(r.status, 404, `${t}${suffix}`); shapes.add(key);
    }
    assert.equal(shapes.size, 1, 'all dead links look identical');
    const unknown = await req(srv.SHARE_PORT, 'GET', '/'); assert.equal(JSON.stringify([unknown.status, unknown.headers, unknown.body.toString()]), [...shapes][0]);

    // path tricks, over raw sockets so nothing is normalised for us
    const bad = [`GET /s/${live}/ HTTP/1.1`, `GET /s/${live}/file/ HTTP/1.1`, `GET /s/${live}/../s/${live} HTTP/1.1`, `GET /s/${live}%2ffile HTTP/1.1`,
      `GET /s/${live}%2e%2e/ HTTP/1.1`, `GET //s/${live} HTTP/1.1`, `GET /S/${live} HTTP/1.1`, `GET /s/${live}/file/x HTTP/1.1`, `GET /s/${live.slice(1)} HTTP/1.1`,
      `GET /s/${live}x HTTP/1.1`, `GET /s/ HTTP/1.1`, `GET http://x/s/${live}/../../etc/passwd HTTP/1.1`, `GET /s/${live}\\file HTTP/1.1`,
      `POST /s/${live} HTTP/1.1`, `PUT /s/${live}/file HTTP/1.1`, `DELETE /s/${live} HTTP/1.1`];
    for (const line of bad) {
      const out = await raw(srv.SHARE_PORT, `${line}\r\nHost: x\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
      assert.match(out, /^HTTP\/1\.1 404 /, line); assert.ok(!out.includes('attachment'), line);
    }
    assert.ok(!srv.log.join('').includes(live), 'tokens never reach the log');
  } finally { srv.stop(); }
});

test('one-time link: page and HEAD do not use it up, repeats work inside the window, then it is gone for good', async () => {
  const srv = await boot({ SHARE_BASE: 'https://share.example.test' });
  try {
    const post = (b, p = '/api/shares') => req(srv.PORT, 'POST', p, { headers: { ...J, ...H(srv) }, body: JSON.stringify(b) });
    const m = JSON.parse((await post({ build_id: ids.ok, days: 7, one_time: true })).body);
    const token = m.url.split('/s/')[1], h = share.hashToken(token);
    const get = (p, o) => req(srv.SHARE_PORT, o?.method || 'GET', p, o);
    assert.equal((await get(`/s/${token}`)).status, 200);
    assert.equal((await get(`/s/${token}/file`, { method: 'HEAD' })).status, 200);
    assert.equal(sq.prepare('select opened_at o from shares where token_hash=?').get(h).o, null);
    assert.equal((await get(`/s/${token}/file`)).status, 200);
    assert.equal((await get(`/s/${token}/file`)).status, 200, 'second request inside the window');
    assert.throws(() => sq.prepare('update shares set opened_at = null where token_hash=?').run(h));

    // a link first opened 31 minutes ago
    const old = share.newToken();
    insShare(ids.ok, share.hashToken(old), {});
    const t2 = JSON.parse((await post({ build_id: ids.ok, days: 7, one_time: true })).body);
    const tok2 = t2.url.split('/s/')[1];
    sq.prepare('update shares set opened_at=? where id=?').run(new Date(Date.now() - 31 * 60000).toISOString(), t2.id);
    assert.equal((await get(`/s/${tok2}/file`)).status, 404);
    assert.equal((await get(`/s/${tok2}`)).status, 404);
    const list = JSON.parse((await req(srv.PORT, 'GET', '/api/shares?app=demo', { headers: H(srv) })).body);
    assert.equal(list.find((x) => x.id === t2.id).state, 'used');
    assert.equal((await get(`/s/${old}/file`)).status, 200, 'unlimited links are unaffected');
  } finally { srv.stop(); }
});

test('save the file: same checks as a link, works without a public name', async () => {
  const srv = await boot();
  try {
    const post = (b) => req(srv.PORT, 'POST', '/api/shares/file', { headers: { ...J, ...H(srv) }, body: JSON.stringify(b) });
    const ok = await post({ build_id: ids.ok });
    assert.equal(ok.status, 200, ok.body.toString() + srv.log.join('')); assert.deepEqual(ok.body, CLEAN);
    assert.equal((await post({ build_id: ids.secretApk })).status, 422);
    assert.equal((await post({ build_id: ids.store })).status, 403);
    assert.equal((await req(srv.PUBLIC_PORT, 'POST', '/api/shares/file', { headers: { ...J, authorization: `Bearer ${ADMIN}` }, body: '{}' })).status, 404);
  } finally { srv.stop(); }
});
