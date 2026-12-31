'use strict';
// Admin sign-in, app rules, uploads and what the public port gives away. No Docker needed.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const http = require('http');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..', '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'store-test-'));
const ADMIN = 'ssa_' + 'test'.repeat(10);
const freePort = () => new Promise((r) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
let srv;
const call = (port, method, p, { headers = {}, body, json } = {}) => new Promise((resolve, reject) => {
  const data = json === undefined ? body : JSON.stringify(json);
  const r = http.request({ host: '127.0.0.1', port, method, path: p, headers: { ...(json === undefined ? {} : { 'content-type': 'application/json' }), ...(data ? { 'content-length': Buffer.byteLength(data) } : {}), ...headers } }, (res) => {
    const c = []; res.on('data', (d) => c.push(d)); res.on('end', () => { const text = Buffer.concat(c).toString(); let j = null; try { j = JSON.parse(text); } catch {} resolve({ status: res.statusCode, headers: res.headers, text, json: j }); });
  }); r.on('error', reject); r.end(data);
});
const admin = (method, p, o = {}) => call(srv.PORT, method, p, { ...o, headers: { authorization: `Bearer ${ADMIN}`, ...o.headers } });

test.before(async () => {
  const [PORT, PUBLIC_PORT, SHARE_PORT] = [await freePort(), await freePort(), await freePort()];
  const log = [], child = spawn(process.execPath, ['server/index.js'], { cwd: ROOT, env: { PATH: process.env.PATH, HOME: TMP, ENV_FILE: '/nonexistent', DATA_DIR: TMP, ADMIN_TOKEN: ADMIN, PORT, PUBLIC_PORT, SHARE_PORT, STORE_NAME: 'A <b> store', SOURCE_URL: 'https://code.example/?a=1&b="2' } });
  for (const s of [child.stdout, child.stderr]) s.on('data', (d) => log.push(String(d)));
  for (let i = 0; i < 100 && !log.join('').includes('admin: http'); i++) await new Promise((r) => setTimeout(r, 50));
  assert.ok(log.join('').includes('admin: http'), log.join(''));
  srv = { pid: child.pid, PORT, PUBLIC_PORT, SHARE_PORT, stop: () => child.kill() };
});
test.after(() => { srv?.stop(); fs.rmSync(TMP, { recursive: true, force: true }); });

test('refuses to start without a real admin token', () => {
  const r = require('child_process').spawnSync(process.execPath, ['server/index.js'], { cwd: ROOT, env: { PATH: process.env.PATH, ENV_FILE: '/nonexistent', DATA_DIR: path.join(TMP, 'x'), ADMIN_TOKEN: 'short' }, encoding: 'utf8' });
  assert.equal(r.status, 1); assert.match(r.stderr, /setup\.js/);
});
test('every admin route needs a sign-in; none exists on the public port', async () => {
  for (const [m, p] of [['GET', '/api/apps'], ['POST', '/api/apps'], ['PATCH', '/api/apps/x'], ['POST', '/api/apps/x/build'], ['POST', '/api/apps/x/upload'], ['GET', '/api/builds/1/log'],
    ['GET', '/api/tokens'], ['POST', '/api/tokens'], ['GET', '/api/audit'], ['POST', '/api/sync'], ['GET', '/api/shares?app=x'], ['GET', '/api/status']]) {
    assert.equal((await call(srv.PORT, m, p)).status, 401, `${m} ${p}`);
    assert.equal((await call(srv.PORT, m, p, { headers: { authorization: 'Bearer ssa_wrong' } })).status, 401, `${m} ${p} wrong token`);
    assert.equal((await call(srv.PUBLIC_PORT, m, p, { headers: { authorization: `Bearer ${ADMIN}` } })).status, 404, `${m} ${p} public`);
  }
  for (const p of ['/admin', '/share.js']) assert.equal((await call(srv.PUBLIC_PORT, 'GET', p)).status, 404, p);
  assert.equal((await call(srv.PUBLIC_PORT, 'POST', '/api/login', { json: { token: ADMIN } })).status, 404);
  assert.equal((await call(srv.PUBLIC_PORT, 'GET', '/api/v1/apps', { headers: { authorization: `Bearer ${ADMIN}` } })).status, 401, 'the admin token is no upload token out there');
});
test('browser sign-in: cookie works, other sites and unknown hosts are refused', async () => {
  assert.match((await call(srv.PORT, 'GET', '/admin')).text, /Sign in/);
  assert.equal((await call(srv.PORT, 'POST', '/api/login', { json: { token: 'nope' } })).status, 401);
  const r = await call(srv.PORT, 'POST', '/api/login', { json: { token: ADMIN } });
  const set = r.headers['set-cookie'][0], cookie = set.split(';')[0];
  assert.match(set, /HttpOnly; SameSite=Strict/); assert.ok(!set.includes(ADMIN));
  assert.equal((await call(srv.PORT, 'GET', '/api/apps', { headers: { cookie } })).status, 200);
  assert.match((await call(srv.PORT, 'GET', '/admin', { headers: { cookie } })).text, /Add app/);
  for (const headers of [{ origin: 'https://evil.example' }, { host: 'evil.example' }, { 'sec-fetch-site': 'cross-site' }])
    assert.equal((await call(srv.PORT, 'POST', '/api/apps', { headers: { cookie, ...headers }, json: { name: 'x', source_type: 'upload' } })).status, 403, JSON.stringify(headers));
  const [exp, mac] = cookie.split('=')[1].split('.');
  for (const bad of [`${Number(exp) + 1}.${mac}`, `${Date.now() - 1}.${mac}`, `${exp}.${'A'.repeat(43)}`])
    assert.equal((await call(srv.PORT, 'GET', '/api/apps', { headers: { cookie: `store_admin=${bad}` } })).status, 401);
});
test('adding an app checks what it is given', async () => {
  const add = (json) => admin('POST', '/api/apps', { json });
  assert.equal((await add({ name: 'Notes', source_type: 'upload' })).json.slug, 'notes');
  assert.equal((await add({ name: 'Notes', source_type: 'upload' })).status, 409);
  assert.equal((await add({ name: 'Local', source_type: 'local', source_path: TMP })).status, 201);
  assert.equal((await add({ name: 'Git', repo_url: 'git@github.com:you/app.git' })).status, 201);
  for (const bad of [{ name: 'A' }, { name: '   ' }, { name: 'B', repo_url: 'ext::sh -c id' }, { name: 'C', repo_url: '--upload-pack=x' }, { name: 'D', repo_url: 'https://user:pw@github.com/a/b' },
    { name: 'E', source_type: 'local', source_path: 'relative' }, { name: 'F', source_type: 'local', source_path: '/no/such/folder' }, { name: 'G', repo_url: 'https://x.example/a', default_ref: '--force' },
    { name: 'H', repo_url: 'https://x.example/a', gradle_task: 'a; rm' }, { name: 'I', source_type: 'upload', builder: 'evil' }, { name: '日本', source_type: 'upload' }])
    assert.equal((await add(bad)).status, 400, JSON.stringify(bad));
  assert.equal((await admin('POST', '/api/apps/git/build', { json: { ref: '--exec=x' } })).status, 400);
  assert.equal((await admin('POST', '/api/apps/notes/build', { json: {} })).status, 409);
});
test('uploads: tokens only reach their apps; retries, checksums and older versions', async () => {
  const mk = async (name, apps) => (await admin('POST', '/api/tokens', { json: { name, apps } })).json.token;
  const tok = await mk('ci', 'notes'), other = await mk('ci2', 'local');
  const up = (t, q, body = 'file', headers = {}) => call(srv.PUBLIC_PORT, 'POST', `/api/v1/apps/notes/builds?${q}`, { headers: { authorization: `Bearer ${t}`, ...headers }, body });
  assert.equal((await up(other, 'name=a.dmg')).status, 404);
  assert.equal((await up('sst_' + 'a'.repeat(43), 'name=a.dmg')).status, 401);
  assert.equal((await up(tok, 'name=notes.txt')).status, 400);
  const one = await up(tok, 'name=a.dmg&version_name=1.0&version_code=5&key=run1');
  assert.equal(one.status, 201, one.text); assert.equal(one.json.version_name, '1.0');
  const again = await up(tok, 'name=a.dmg&version_name=1.0&version_code=5&key=run1');
  assert.deepEqual([again.status, again.json.id, again.json.duplicate], [200, one.json.id, true]);
  assert.match((await up(tok, 'name=a.dmg&version_code=6', 'x', { 'x-sha256': '0'.repeat(64) })).json.error, /mismatch/);
  assert.match((await up(tok, 'name=a.dmg&version_code=4')).json.error, /lower than/);
  for (const u of ['http://example.com/a.apk', 'https://127.0.0.1/a.apk', 'https://[::1]/a.apk', 'https://192.168.1.1/a.apk']) {
    const r = await call(srv.PUBLIC_PORT, 'POST', '/api/v1/apps/notes/builds', { headers: { authorization: `Bearer ${tok}` }, json: { artifact_url: u } });
    if (r.status === 400) continue;
    await new Promise((s) => setTimeout(s, 300));
    assert.match((await admin('GET', `/api/builds/${r.json.id}`)).json.error, /private address/, u);
  }
  const id = (await admin('GET', '/api/tokens')).json.find((t) => t.name === 'ci').id;
  assert.equal((await admin('DELETE', `/api/tokens/${id}`)).status, 200);
  assert.equal((await up(tok, 'name=a.dmg&version_code=9')).status, 401, 'switched off');
});
test('the public port shows the app and nothing about how it is made; archiving hides it', async () => {
  const list = await call(srv.PUBLIC_PORT, 'GET', '/api/store');
  assert.deepEqual(list.json.apps.map((a) => a.slug), ['notes']);
  for (const s of ['source_path', 'repo_url', 'artifact_path', TMP, 'signer']) assert.ok(!list.text.includes(s), s);
  const d = await call(srv.PUBLIC_PORT, 'GET', '/api/store/notes');
  assert.ok(!d.text.includes(TMP));
  const dl = await call(srv.PUBLIC_PORT, 'GET', '/download/notes/macos/latest', { headers: { range: 'bytes=1-2' } });
  assert.deepEqual([dl.status, dl.text], [206, 'il']);
  const home = await call(srv.PUBLIC_PORT, 'GET', '/');
  assert.ok(home.text.includes('A &lt;b&gt; store') && !home.text.includes('{{'));
  const id = d.json.platforms[0].download_url.match(/build\/(\d+)/)[1];
  await admin('PATCH', '/api/apps/notes', { json: { archived: true } });
  for (const p of ['/i/notes', '/api/store/notes', `/download/build/${id}.dmg`, '/download/notes/macos/latest', '/api/apps/notes/latest?platform=macos'])
    assert.equal((await call(srv.PUBLIC_PORT, 'GET', p)).status, 404, p);
});
test('identity pin: a different signer or package is refused, whoever writes; a debug key never pins', () => {
  process.env.ENV_FILE = '/nonexistent'; process.env.DATA_DIR = path.join(TMP, 'pin');
  const { sqlite } = require('../db');
  sqlite.exec("insert into apps (slug,name,source_type) values ('a','A','upload')");
  const add = (signer, pkg = 'com.a') => sqlite.prepare("insert into builds (app_id,status,artifact_type,signer,package_name) values (1,'success','apk',?,?)").run(signer, pkg);
  add('apk-debug:11'); add('apk-cert-sha256:aa'); add('apk-cert-sha256:aa');
  assert.throws(() => add('apk-cert-sha256:bb'), /different key/);
  assert.throws(() => add('apk-debug:11'), /different key/);
  assert.throws(() => add(null), /different key/);
  assert.throws(() => add('apk-cert-sha256:aa', 'com.b'), /package id differs/);
  sqlite.exec("insert into apps (slug,name,source_type) values ('b','B','upload')");
  assert.throws(() => sqlite.exec("insert into builds (app_id,status,artifact_type,signer,package_name) values (2,'success','apk','apk-cert-sha256:aa','com.a')"), /another app/);
  const q = sqlite.prepare("insert into builds (app_id,status,signer) values (1,'running','apk-cert-sha256:bb') returning id").get().id;
  assert.throws(() => sqlite.prepare("update builds set status='success' where id=?").run(q), /different key/);
});

test('the fastlane folder is read only when it holds plain files, for local apps too', () => {
  const sourceDir = require('../source'), dir = path.join(TMP, 'proj'), meta = path.join(dir, 'fastlane', 'metadata');
  const app = { source_type: 'local', source_path: dir };
  fs.mkdirSync(dir); assert.equal(sourceDir(app), null);
  fs.mkdirSync(meta, { recursive: true }); fs.writeFileSync(path.join(meta, 'a.txt'), 'a'); assert.equal(sourceDir(app), dir);
  fs.symlinkSync('/etc/hosts', path.join(meta, 'b.txt')); assert.throws(() => sourceDir(app), /link or a special file/);
  fs.rmSync(path.join(meta, 'b.txt')); require('child_process').execFileSync('mkfifo', [path.join(meta, 'c.txt')]); assert.throws(() => sourceDir(app), /special file/);
});
test('a program that prints too much is stopped', async () => {
  await assert.rejects(require('../apk').sh('yes', [], { max: 1e6 }), /more than 1 MB/);
});
test('the store page answers to known names only', async () => {
  const as = async (host) => (await call(srv.PUBLIC_PORT, 'GET', '/api/store', { headers: { host } })).status;
  for (const h of ['localhost:1', '192.168.1.5:8097', '[::1]:8097', 'nas:8097', 'store.local']) assert.equal(await as(h), 200, h);
  assert.equal(await as('evil.example:8097'), 403);
  assert.equal((await call(srv.PORT, 'GET', '/api/store', { headers: { host: 'evil.example' } })).status, 403);
});
test('the store page links to the source code that SOURCE_URL names', async () => {
  const { text } = await call(srv.PUBLIC_PORT, 'GET', '/');
  assert.ok(text.includes('href="https://code.example/?a=1&amp;b=&quot;2"')); assert.ok(!text.includes('{{'));
});
test('a download that the visitor stops does not leave the file open', async () => {
  const f = path.join(TMP, 'big.dmg'); fs.writeFileSync(f, Buffer.alloc(8e6, 1));
  await admin('POST', '/api/apps', { json: { name: 'Big', source_type: 'upload' } });
  const up = await admin('POST', '/api/apps/big/upload?name=big.dmg&version_name=1', { body: fs.readFileSync(f) });
  assert.equal(up.status, 201);
  for (let i = 0; i < 5; i++) await new Promise((r) => http.get({ host: '127.0.0.1', port: srv.PUBLIC_PORT, path: `/download/build/${up.json.id}` }, (res) => res.once('data', () => { res.destroy(); setTimeout(r, 30); })));
  await new Promise((r) => setTimeout(r, 300));
  const open = require('child_process').spawnSync('lsof', ['-p', String(srv.pid)], { encoding: 'utf8' });
  if (open.error) return;   // no lsof here
  assert.equal(open.stdout.split('\n').filter((l) => l.includes('.dmg')).length, 0);
});
