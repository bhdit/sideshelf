'use strict';
/*
 * Upload API for CI (docs/api.md). Works on the admin and the public port. Every call needs a token:
 * an upload token made in the admin (limited to named apps) or, on the admin port only, the admin token.
 */
const crypto = require('crypto');
const fs = require('fs');
const db = require('./db');
const auth = require('./auth');
const artifact = require('./artifact');

const TOKEN_RE = /^sst_[A-Za-z0-9_-]{43}$/;
const hashToken = (t) => crypto.createHash('sha256').update(t).digest('hex');
const newToken = () => `sst_${crypto.randomBytes(32).toString('base64url')}`;
const ADMIN = { id: null, name: 'admin', apps: '*', can_upload: true };
const allows = (tok, slug) => tok.apps === '*' || tok.apps.split(',').map((s) => s.trim()).includes(slug);
const fail = (status, message) => Object.assign(new Error(message), { status });
const publicBuild = (b, slug) => ({
  id: b.id, app: slug, status: b.status, error: b.error, platform: b.platform, artifact_type: b.artifact_type, channel: b.channel,
  version_name: b.version_name, version_code: b.version_code, package_name: b.package_name, sha256: b.artifact_sha256,
  size_bytes: b.size_bytes, queued_at: b.queued_at, finished_at: b.finished_at,
});
function readJson(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []; let n = 0;
    req.on('data', (c) => { n += c.length; if (n > limit) { reject(fail(413, 'body too large')); req.pause(); } else chunks.push(c); });
    req.on('end', () => {
      try { const v = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); if (!v || typeof v !== 'object' || Array.isArray(v)) throw 0; resolve(v); }
      catch { reject(fail(400, 'the body is not a JSON object')); }
    });
    req.on('error', reject);
  });
}

async function route(req, url, parts, tok, base) {
  const m = req.method, [, , what, id, sub, more] = parts;
  if (more) throw fail(404, 'no such endpoint');
  if (m === 'GET' && what === 'apps' && !id) {
    const apps = (await db.listApps()).filter((a) => allows(tok, a.slug));
    return [200, apps.map((a) => ({ slug: a.slug, name: a.name, package_name: a.package_name,
      platforms: a.platforms.map(({ platform, version_name, version_code, build_id }) => ({ platform, version_name, version_code, build_id })) }))];
  }
  if (m === 'GET' && what === 'builds' && /^\d+$/.test(id || '') && !sub) {
    const b = await db.getBuild(Number(id));
    const app = b && await db.getAppById(b.app_id);
    if (!b || !allows(tok, app.slug)) throw fail(404, 'no such build');
    return [200, { ...publicBuild(b, app.slug), install_url: `${base}/i/${app.slug}` }];
  }
  if (m !== 'POST' || what !== 'apps' || !['builds', 'listing'].includes(sub)) throw fail(404, 'no such endpoint');

  const app = await db.getApp(id);
  if (!app || app.archived || !allows(tok, id)) throw fail(404, 'no such app, or not allowed for this token');
  if (!tok.can_upload) throw fail(403, 'this token may not upload');

  if (sub === 'listing') {
    const q = await readJson(req, 90 * 1024 * 1024);   // up to 10 screenshots of 8 MB, as base64
    const str = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);
    const build = q.version_code == null ? null : (await db.listBuilds(app.id, 50))
      .find((b) => b.status === 'success' && b.platform === 'android' && b.version_code === Number(q.version_code)) || null;
    const changed = await require('./fastlane').applyListing(app, {
      short_description: str(q.short_description), full_description: str(q.full_description), changelog: str(q.changelog),
      screenshots: Array.isArray(q.screenshots) ? q.screenshots.map((b) => Buffer.from(String(b), 'base64')) : null,
    }, build);
    return [200, { ok: true, changed, release_notes_build: build?.id ?? null }];
  }

  const json = /^application\/json/i.test(req.headers['content-type'] || '');
  const q = json ? await readJson(req) : Object.fromEntries(url.searchParams);
  let name = q.name;
  if (!name && q.artifact_url) try { name = decodeURIComponent(new URL(q.artifact_url).pathname.split('/').pop()); } catch {}
  const kind = artifact.classify({ name, type: q.type });
  if (!kind) throw fail(400, `"${String(name || '(no name)').slice(0, 100)}" is not an installable file: pass ?name=<file name with its extension>`);
  const channel = q.channel || 'stable';
  if (!['stable', 'beta'].includes(channel)) throw fail(400, 'channel must be stable or beta');
  if (q.version_code != null && !/^\d{1,15}$/.test(String(q.version_code))) throw fail(400, 'version_code must be a whole number');
  const key = q.key || null;
  if (key) {
    const prev = await db.findUpload(app.id, key, name);
    if (prev) return [200, { ...publicBuild(prev, id), duplicate: true }];
  }
  const claim = async () => {
    const row = await db.insertUpload({
      app_id: app.id, channel, status: 'running', origin: 'api', external_id: key, artifact_name: name, platform: kind[0], artifact_type: kind[1],
      triggered_by: `upload:${tok.name}`, started_at: new Date().toISOString(), git_ref: q.ref || null, git_sha: q.commit || null,
      release_notes: q.notes ? String(q.notes).slice(0, 4000) : null,
    });
    if (!row) throw fail(409, 'an upload with this key is already running');
    return row;
  };
  const opts = { expectSha256: q.sha256 || req.headers['x-sha256'] || null,
    hints: { version_name: q.version_name ? String(q.version_name).slice(0, 64) : null, version_code: q.version_code == null ? null : Number(q.version_code) } };

  if (json) {
    let u = null; try { u = new URL(q.artifact_url); } catch {}
    if (u?.protocol !== 'https:') throw fail(400, 'artifact_url must be an https address (or send the file as the body)');
    const row = await claim(), tmp = artifact.tmpPath('url');
    // Answer first: a big download must not hold the request open.
    artifact.fetchToFile(u.href, tmp, { headers: q.headers && typeof q.headers === 'object' ? q.headers : {} })
      .then((got) => artifact.publish(row, app, tmp, { ...got, ...opts }))
      .catch(async (e) => {
        console.error(`[upload] ${id} #${row.id} refused: ${e.message}`);
        if ((await db.getBuild(row.id))?.status === 'running')
          await db.updateBuild(row.id, { status: 'failed', error: e.message, external_id: null, finished_at: new Date().toISOString() });
      });
    return [202, { ...publicBuild(row, id), status_url: `${base}/api/v1/builds/${row.id}` }];
  }
  const tmp = artifact.tmpPath('up');
  let got;
  try { got = await artifact.receive(req, tmp); } catch (e) { throw fail(/larger/.test(e.message) ? 413 : 400, e.message); }
  let row;
  try { row = await claim(); } catch (e) { fs.rmSync(tmp, { force: true }); throw e; }
  try { return [201, { ...publicBuild(await artifact.publish(row, app, tmp, { ...got, ...opts }), id), install_url: `${base}/i/${id}` }]; }
  catch (e) { return [422, { error: e.message, build_id: row.id }]; }
}

async function handle(req, res, url, parts, { send, base, adminAllowed }) {
  const given = auth.bearer(req);
  const tok = adminAllowed && !auth.foreign(req) && auth.isAdminToken(given) ? ADMIN
    : TOKEN_RE.test(given || '') ? await db.tokenByHash(hashToken(given)) : null;
  let code, body;
  if (!tok) [code, body] = [401, { error: 'missing or invalid token' }];
  else {
    if (tok.id) await db.touchToken(tok.id);
    try { [code, body] = await route(req, url, parts, tok, base); }
    catch (e) {
      if (!e.status) console.error('[api]', e);
      [code, body] = [e.status || 500, { error: e.status ? e.message : 'something went wrong, see the server log' }];
    }
  }
  // only calls with a valid token: strangers must not be able to push the history out
  if (tok) await db.audit({ token_name: tok.name, method: req.method, path: url.pathname, status: code, ip: req.socket.remoteAddress,
    detail: code >= 400 ? body.error : null });
  send(res, code, body);
  if (!req.complete) req.resume();
}
// The admin page's Upload button: the signed-in admin instead of a token, same checks.
async function adminUpload(req, url, slug, base) {
  return route(req, url, ['api', 'v1', 'apps', slug, 'builds'], ADMIN, base);
}
module.exports = { handle, adminUpload, hashToken, newToken, readJson, fail };
