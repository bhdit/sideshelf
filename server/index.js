'use strict';
/*
 * Three listeners, so what the internet can reach is decided by the port, not by a check:
 *   PORT         the admin side + everything below. This computer only by default; needs the admin token.
 *   PUBLIC_PORT  browse and download, plus the upload API (own tokens). Admin routes do not exist here.
 *   SHARE_PORT   /s/<token> share links and nothing else (share.js).
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const { pipeline } = require('stream');
const config = require('./config');
if (config.ADMIN_TOKEN.length < 32) { console.error('ADMIN_TOKEN is missing or too short. Run "node setup.js" first.'); process.exit(1); }
const db = require('./db');
const auth = require('./auth');
const api = require('./api');
const runner = require('./build-runner');
const storefront = require('./storefront');
const media = require('./media');
const share = require('./share');
const play = require('./play');
const asc = require('./asc');

const { fail } = api;
const WEB = path.join(__dirname, 'web');
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const send = (res, code, body, headers = {}) => {
  if (res.headersSent) return res.end();
  // no-store: a cached update check or page would show an old version
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', ...headers });
  res.end(typeof body === 'string' ? body : JSON.stringify(body));
};
const PAGE_HEADERS = { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache', 'x-frame-options': 'DENY', 'referrer-policy': 'same-origin' };
const page = (res, file, admin = '') => send(res, 200, fs.readFileSync(path.join(WEB, file), 'utf8')
  .replaceAll('{{ADMIN}}', admin).replaceAll('{{STORE_NAME}}', () => esc(config.STORE_NAME)).replaceAll('{{SOURCE_URL}}', () => esc(config.SOURCE_URL)), PAGE_HEADERS);

// Links follow the address the visitor used; opened on this computer they use PUBLIC_BASE.
function reqBase(req) {
  const host = String(req.headers.host || '');
  if (!/^[A-Za-z0-9.[\]:-]+$/.test(host) || /^(localhost|127\.|\[::1\])/.test(host)) return config.PUBLIC_BASE;
  const pub = new URL(config.PUBLIC_BASE);
  if (host === pub.host) return config.PUBLIC_BASE;
  return `${req.headers['x-forwarded-proto'] === 'https' ? 'https' : 'http'}://${host}`;
}

// ── files, with Range (phones resume downloads, Safari needs it for video) ──
function serveFile(req, res, file, type, { cache = 'no-store', name } = {}) {
  let st; try { st = fs.statSync(file); } catch { return send(res, 404, { error: 'file not found' }); }
  const etag = `"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`;
  const head = { 'content-type': type, 'cache-control': cache, 'accept-ranges': 'bytes', etag, 'x-content-type-options': 'nosniff',
    ...(name ? { 'content-disposition': `attachment; filename="${name.replace(/[^A-Za-z0-9._-]/g, '_')}"` } : {}) };
  if (req.headers['if-none-match'] === etag) { res.writeHead(304, head); return res.end(); }
  let start = 0, end = st.size - 1, code = 200;
  const r = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range || '').trim()), ifRange = req.headers['if-range'];
  if (r && (r[1] || r[2]) && (!ifRange || ifRange === etag)) {
    if (r[1]) { start = Number(r[1]); if (r[2]) end = Math.min(Number(r[2]), end); } else start = Math.max(0, st.size - Number(r[2]));
    if (start > end) { res.writeHead(416, { ...head, 'content-range': `bytes */${st.size}` }); return res.end(); }
    code = 206; head['content-range'] = `bytes ${start}-${end}/${st.size}`;
  }
  head['content-length'] = String(end - start + 1);
  res.writeHead(code, head);
  if (req.method === 'HEAD') return res.end();
  pipeline(fs.createReadStream(file, { start, end }), res, () => {});   // also closes the file when the visitor leaves
}
const TYPES = { apk: 'application/vnd.android.package-archive', dmg: 'application/x-apple-diskimage', zip: 'application/zip', deb: 'application/vnd.debian.binary-package' };
const serveBuild = (req, res, b, slug) => (b?.artifact_path
  ? serveFile(req, res, b.artifact_path, TYPES[b.artifact_type] || 'application/octet-stream',
    { name: `${slug}-${b.version_name || b.version_code || b.id || b.build_id}.${b.artifact_type === 'zip' ? 'app.zip' : b.artifact_type}` })
  : send(res, 404, { error: 'no such build' }));

// Over-the-air iPhone install: Safari fetches this, then the .ipa. Needs https with a trusted certificate.
const iosManifest = (b, name, base) => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>items</key><array><dict>
<key>assets</key><array><dict><key>kind</key><string>software-package</string><key>url</key><string>${esc(`${base}/download/build/${b.id}.ipa`)}</string></dict></array>
<key>metadata</key><dict><key>bundle-identifier</key><string>${esc(b.package_name)}</string><key>bundle-version</key><string>${esc(b.version_name)}</string>
<key>kind</key><string>software</string><key>title</key><string>${esc(name)}</string></dict></dict></array></dict></plist>`;

// ── open to anyone who can reach the port. Returns false when the route is not one of these. ──
async function openRoutes(req, res, url, parts, isPublic) {
  const m = req.method, base = reqBase(req), [a, b, c, d] = parts;
  if (m !== 'GET' && !(m === 'HEAD' && ['media', 'download'].includes(a))) return false;
  if (!a || (a === 'i' && b && !c)) {
    if (a) { const app = await db.getApp(b); if (!app || app.archived) return send(res, 404, 'not found', { 'content-type': 'text/plain' }); }
    return page(res, 'store.html', isPublic ? '' : auth.isAdmin(req) ? 'signed-in' : 'port');
  }
  if (a === 'api' && b === 'store' && !c) return send(res, 200, await storefront.list(base));
  if (a === 'api' && b === 'store' && parts.length <= 4) {
    const app = await db.getApp(c), v = url.searchParams.get('version');
    if (!app || app.archived) return send(res, 404, { error: 'not found' });
    if (!d) return send(res, 200, await storefront.detail(c, base));
    if (d !== 'media' || (v && !/^[1-9]\d{0,5}$/.test(v))) return send(res, 404, { error: 'not found' });
    const set = await media.detail(app, base, v ? Number(v) : null);
    return set ? send(res, 200, set) : send(res, 404, { error: `no media version ${v}` });
  }
  if (a === 'api' && b === 'apps' && d === 'latest' && parts.length === 4) {   // update check
    const l = await db.latestBuild(c, url.searchParams.get('channel') || 'stable', url.searchParams.get('platform') || 'android');
    return l ? send(res, 200, { slug: c, build_id: l.build_id, platform: l.platform, package_name: l.package_name, version_name: l.version_name,
      version_code: l.version_code, size_bytes: l.size_bytes, sha256: l.artifact_sha256, release_notes: l.release_notes, artifact_type: l.artifact_type,
      artifact_url: `${base}/download/build/${l.build_id}.${l.artifact_type}` }) : send(res, 404, { error: 'no build' });
  }
  if ((a === 'icon' && b && !c) || (a === 'media' && c && !d)) {
    const f = a === 'icon' ? await storefront.iconPath(b) : storefront.mediaPath(b, c);
    if (!f) return send(res, 404, { error: 'not found' });
    const fixed = /^[mwp]-[0-9a-f]{20,}/.test(path.basename(f));   // named after its content: never changes
    return serveFile(req, res, f, storefront.contentType(f), { cache: `public, max-age=${fixed ? '31536000, immutable' : '86400'}` });
  }
  const buildOf = async (id) => { const x = await db.getBuild(id), app = x && await db.getAppById(x.app_id); return x?.status === 'success' && !app.archived ? { x, app } : null; };
  if (a === 'download' && b === 'build' && /^\d+(\.\w+)?$/.test(c || '') && !d) {
    const f = await buildOf(parseInt(c, 10));
    return serveBuild(req, res, f?.x, f?.app.slug);
  }
  if (a === 'download' && b && ((c === 'latest.apk' && !d) || (d === 'latest' && parts.length === 4)))
    return serveBuild(req, res, await db.latestBuild(b, url.searchParams.get('channel') || 'stable', d ? c : 'android'), b);
  if (a === 'ios' && /^\d+$/.test(b || '') && c === 'manifest.plist' && !d) {
    const f = await buildOf(Number(b));
    return f?.x.artifact_type === 'ipa' ? send(res, 200, iosManifest(f.x, f.app.name, base), { 'content-type': 'text/xml; charset=utf-8' }) : send(res, 404, { error: 'no such build' });
  }
  return false;
}

// ── admin ──
const slugify = (s) => String(s || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);
const TEXT = { name: 80, package_name: 200, repo_url: 500, source_path: 1000, default_ref: 200, gradle_module: 100, gradle_task: 100, build_args: 1000,
  tagline: 80, category: 40, description: 4000, play_package: 200, ios_bundle_id: 200, app_store_url: 500, source_type: 20, builder: 20 };
const REF = /^(?!-)(?!.*\.\.)[A-Za-z0-9._\/+@-]+$/;
// Checks the fields of an app; every value is a string (or null to clear it), except the two switches.
function appFields(f) {
  const out = {};
  for (const [k, max] of Object.entries(TEXT)) if (f[k] !== undefined) {
    if (f[k] !== null && typeof f[k] !== 'string') throw fail(400, `${k} must be text`);
    const v = f[k]?.trim() || null;
    if (v && v.length > max) throw fail(400, `${k} is longer than ${max} characters`);
    if (v === null && ['name', 'default_ref', 'source_type', 'builder', 'gradle_module', 'gradle_task'].includes(k)) throw fail(400, `${k} cannot be empty`);
    out[k] = v;
  }
  for (const k of ['archived', 'shareable']) if (f[k] !== undefined) { if (typeof f[k] !== 'boolean') throw fail(400, `${k} must be true or false`); out[k] = f[k]; }
  if (out.source_type && !['git', 'local', 'upload'].includes(out.source_type)) throw fail(400, 'source_type must be git, local or upload');
  if (out.builder && !['gradle', 'gradle-jdk21', 'flutter'].includes(out.builder)) throw fail(400, 'builder must be gradle, gradle-jdk21 or flutter');
  if (out.repo_url) {
    if (!/^(https:\/\/|ssh:\/\/|[A-Za-z0-9_.-]+@[A-Za-z0-9.-]+:)[^\s]+$/.test(out.repo_url)) throw fail(400, 'repo_url must start with https://, ssh:// or git@host:');
    if (/^https:\/\/[^/]*@/.test(out.repo_url)) throw fail(400, 'do not put a password in repo_url: use an SSH key or a git credential helper on this computer');
  }
  if (out.source_path && (!path.isAbsolute(out.source_path) || out.source_path.includes(',') || !fs.statSync(out.source_path, { throwIfNoEntry: false })?.isDirectory()))
    throw fail(400, 'source_path must be the full path of an existing folder on the store\'s computer (without commas)');
  if (out.default_ref && !REF.test(out.default_ref)) throw fail(400, 'default_ref is not a branch, tag or commit');
  if (out.gradle_module && !/^[A-Za-z0-9_.:-]+$/.test(out.gradle_module)) throw fail(400, 'gradle_module is not valid');
  if (out.gradle_task && !/^[A-Za-z0-9_:]+$/.test(out.gradle_task)) throw fail(400, 'gradle_task is not valid');
  if (out.app_store_url && !out.app_store_url.startsWith('https://apps.apple.com/')) throw fail(400, 'app_store_url must start with https://apps.apple.com/');
  return out;
}
async function readBytes(req, max) {
  const chunks = []; let n = 0;
  for await (const c of req) { n += c.length; if (n > max) throw fail(413, `larger than ${max / 1048576} MB`); chunks.push(c); }
  return Buffer.concat(chunks);
}
const appOr404 = async (slug) => (await db.getApp(slug)) || (() => { throw fail(404, `no app "${slug}"`); })();
const integrations = () => ({ google_play: { configured: !!config.PLAY_SA, ...play.status }, app_store: { configured: !!config.ASC_KEY, ...asc.status } });

async function adminRoutes(req, res, url, parts) {
  const m = req.method, [, what, id, sub, item, more] = parts;
  const ok = (body, code = 200) => send(res, code, body);
  if (parts[0] !== 'api' || more) throw fail(404, 'not found');
  if (what === 'shares') return share.handlePrivate(req, res, url, parts, send);
  if (what === 'apps') {
    if (m === 'GET' && !id) return ok(await db.listApps({ archived: url.searchParams.has('archived') }));
    if (m === 'POST' && !id) {
      const body = await api.readJson(req), f = appFields(body);
      if (!f.name) throw fail(400, 'name is required');
      f.slug = slugify(body.slug || f.name);
      if (!f.slug) throw fail(400, 'the name needs at least one Latin letter or digit, or pass a slug');
      f.source_type ||= 'git';
      if (f.source_type === 'git' && !f.repo_url) throw fail(400, 'repo_url is required for a git app');
      if (f.source_type === 'local' && !f.source_path) throw fail(400, 'source_path is required for a local app');
      if (await db.getApp(f.slug)) throw fail(409, `there is already an app "${f.slug}"`);
      return ok(await db.createApp(f), 201);
    }
    const app = await appOr404(id);
    if (m === 'GET' && !sub) return ok({ ...app, builds: await db.listBuilds(app.id) });
    if (m === 'PATCH' && !sub) return ok(await db.updateApp(id, appFields(await api.readJson(req))));
    if (m === 'POST' && sub === 'build' && !item) {
      const f = await api.readJson(req);
      if (app.archived) throw fail(409, 'this app is archived');
      if (app.source_type === 'upload') throw fail(409, 'this app has no source to build: upload a finished file');
      if (f.ref && !REF.test(String(f.ref))) throw fail(400, 'ref is not a branch, tag or commit');
      if (f.channel && !['stable', 'beta'].includes(f.channel)) throw fail(400, 'channel must be stable or beta');
      const b = await db.createBuild(app.id, { channel: f.channel, git_ref: f.ref ? String(f.ref) : app.default_ref, release_notes: f.release_notes ? String(f.release_notes).slice(0, 4000) : null });
      runner.tick();
      return ok(b, 202);
    }
    if (m === 'POST' && sub === 'upload' && !item) { const [code, body] = await api.adminUpload(req, url, id, reqBase(req)); return ok(body, code); }
    if (m === 'POST' && sub === 'import' && !item) {   // re-read the store page from the fastlane folder
      const changed = await require('./fastlane').importFromSource(app, null), r = await media.importApp(app, 'admin');
      if (changed === null && r.status === 'none') throw fail(404, 'no fastlane folder in the app\'s source (a git app needs one build first)');
      return ok({ listing: changed || [], media: r });
    }
    if (sub === 'icon' && !item) {
      if (m === 'POST') { await storefront.setIcon(id, await readBytes(req, 2 * 1048576)); return ok({ ok: true }); }
      if (m === 'DELETE') { await storefront.removeIcon(id); return ok({ ok: true }); }
    }
    if (sub === 'screenshots') {
      if (m === 'POST' && !item) return ok({ screenshots: await storefront.addScreenshot(id, await readBytes(req, 8 * 1048576)) });
      if (m === 'DELETE' && item) return ok({ screenshots: await storefront.removeScreenshot(id, item) });
    }
    if (m === 'DELETE' && sub === 'identity' && ['android', 'ios'].includes(item)) return ok({ reset: await db.resetIdentity(app.id, item) });
  }
  if (what === 'builds' && /^\d+$/.test(id || '')) {
    const b = await db.getBuild(Number(id));
    if (!b) throw fail(404, `no build #${id}`);
    if (m === 'GET' && !sub) return ok(b);
    if (m === 'GET' && sub === 'log') return send(res, 200, b.log_path && fs.existsSync(b.log_path) ? fs.readFileSync(b.log_path, 'utf8') : '(no log)', { 'content-type': 'text/plain; charset=utf-8' });
    if (m === 'POST' && sub === 'cancel') return ok(await runner.cancel(b.id));
  }
  if (what === 'tokens') {
    if (m === 'GET' && !id) return ok(await db.listTokens());
    if (m === 'POST' && !id) {
      const f = await api.readJson(req), name = String(f.name || '').trim();
      if (!/^[a-z0-9][a-z0-9._-]{1,40}$/i.test(name)) throw fail(400, 'name: 2 to 41 letters, digits, dots, dashes');
      const apps = (Array.isArray(f.apps) ? f.apps : String(f.apps || '').split(',')).map((s) => String(s).trim()).filter(Boolean);
      if (!apps.length) throw fail(400, 'apps is required: a list of app slugs, or "*" for every app');
      if (!apps.includes('*')) for (const s of apps) await appOr404(s);
      if ((await db.listTokens()).some((t) => t.name === name)) throw fail(409, `there is already a token "${name}"`);
      const token = api.newToken();
      return ok({ ...(await db.createToken({ name, apps: apps.includes('*') ? '*' : apps.join(','), can_upload: f.can_upload }, api.hashToken(token))), token, note: 'shown once' }, 201);
    }
    if (m === 'DELETE' && /^\d+$/.test(id || '')) return ok((await db.revokeToken(Number(id))) || (() => { throw fail(404, 'no such active token'); })());
  }
  if (m === 'GET' && what === 'audit') return ok(await db.listAudit(Math.min(500, Number(url.searchParams.get('limit')) || 100)));
  if (m === 'GET' && what === 'identity') return ok(await db.listIdentity());
  if (m === 'GET' && what === 'status') return ok({ name: config.STORE_NAME, public_base: config.PUBLIC_BASE, sharing: !!share.shareBase(), integrations: integrations() });
  if (m === 'POST' && what === 'sync') { if (config.PLAY_SA) await play.sync(); if (config.ASC_KEY) await asc.sync(); return ok(integrations()); }
  throw fail(404, 'not found');
}

const handler = (isPublic) => async (req, res) => {
  try {
    let url, parts;
    try { url = new URL(req.url, 'http://store'); parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent); } catch { throw fail(400, 'bad address'); }
    const why = isPublic ? auth.unknownHost(req) : auth.foreign(req);
    if (why) throw fail(403, why);
    if (parts[0] === 'api' && parts[1] === 'v1') return await api.handle(req, res, url, parts, { send, base: reqBase(req), adminAllowed: !isPublic });
    if ((await openRoutes(req, res, url, parts, isPublic)) !== false) return;
    if (isPublic) throw fail(404, 'not found');

    const at = `${req.method} ${url.pathname}`;
    if (at === 'GET /admin') return page(res, auth.isAdmin(req) ? 'index.html' : 'login.html');
    if (at === 'GET /share.js') return serveFile(req, res, path.join(WEB, 'share.js'), 'text/javascript; charset=utf-8', { cache: 'no-cache' });
    if (at === 'POST /api/login') {
      if (!auth.isAdminToken((await api.readJson(req)).token)) throw fail(401, 'That is not the admin token.');
      return send(res, 200, { ok: true }, { 'set-cookie': auth.cookie(req) });
    }
    if (at === 'POST /api/logout') return send(res, 200, { ok: true }, { 'set-cookie': auth.cookie(req, true) });
    if (!auth.isAdmin(req)) throw fail(401, 'sign in at /admin, or send "Authorization: Bearer <ADMIN_TOKEN>"');
    await adminRoutes(req, res, url, parts);
  } catch (e) {
    if (!e.status) console.error('[error]', e);
    send(res, e.status || 500, { error: e.status ? e.message : 'something went wrong, see the server log' });
    if (!req.complete) req.resume();
  }
};

process.on('unhandledRejection', (e) => console.error('[unhandled]', e));
const listen = (server, port, host, what) => server
  .on('error', (e) => { console.error(`${what}: cannot listen on ${host}:${port} (${e.code})`); process.exit(1); })
  .listen(port, host, () => console.log(`${what}: http://${host}:${port}`));
listen(http.createServer(handler(true)), config.PUBLIC_PORT, config.PUBLIC_HOST, 'store');
listen(share.publicServer(), config.SHARE_PORT, config.SHARE_HOST, 'share links');
listen(http.createServer(handler(false)), config.PORT, config.HOST, 'admin');
db.startBackups();
runner.start();
if (config.PLAY_SA) play.start();
if (config.ASC_KEY) asc.start();
