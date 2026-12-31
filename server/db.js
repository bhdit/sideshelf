'use strict';
// The only place that talks to the database (schema/schema.sql, SQLite built into Node).
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const config = require('./config');

const sqlite = new DatabaseSync(config.DB_PATH);
sqlite.exec('pragma journal_mode = wal; pragma busy_timeout = 5000; pragma foreign_keys = on;');
sqlite.exec(fs.readFileSync(path.join(config.ROOT, 'schema', 'schema.sql'), 'utf8'));

// SQLite has no boolean type: store 0/1, hand callers true/false.
const BOOL_COLS = ['archived', 'signed', 'can_upload', 'shareable'];
const toParam = (v) => (typeof v === 'boolean' ? (v ? 1 : 0) : v === undefined ? null : v);
const fromRow = (r) => {
  if (!r) return r;
  const o = { ...r };
  for (const c of BOOL_COLS) if (c in o && o[c] !== null) o[c] = o[c] === 1;
  return o;
};
const all = (sql, params = []) => sqlite.prepare(sql).all(...params.map(toParam)).map(fromRow);
const one = (sql, params = []) => fromRow(sqlite.prepare(sql).get(...params.map(toParam))) || null;
const run = (sql, params = []) => sqlite.prepare(sql).run(...params.map(toParam));
const NOW = `strftime('%Y-%m-%dT%H:%M:%fZ','now')`;

// After a crash: a build made here starts again; a half-received upload fails and gives its key back.
async function resetStaleBuilds() {
  run(`update builds set status='queued', started_at=null where status='running' and origin='farm'`);
  run(`update builds set status='failed', error='the store restarted during the upload: send it again',
         external_id=null, finished_at=${NOW} where status='running' and origin='api'`);
}

// ── apps ──
const LATEST = `app_id, platform, build_id, version_name, version_code, artifact_type, distribution, size_bytes, finished_at, origin`;
async function listApps({ archived = false } = {}) {
  const apps = all(`select * from apps ${archived ? '' : 'where archived = 0'} order by name`);
  const latest = all(`select ${LATEST} from v_latest_build where channel = 'stable' order by platform`);
  for (const a of apps) a.platforms = latest.filter((l) => l.app_id === a.id);
  return apps;
}
async function appHistory(appId, limit = 20) {
  return all(`select id as build_id, platform, artifact_type, version_name, version_code, release_notes, size_bytes,
                     finished_at, artifact_path, distribution
              from builds where app_id = ? and status = 'success' and channel = 'stable' and artifact_type <> 'aab'
              order by finished_at desc limit ?`, [appId, limit]);
}
async function playStatus() { return all(`select * from play_status`); }
async function setPlayStatus(appId, pkg, track, version) {
  run(`insert into play_status (app_id, package_name, track, version_name, checked_at) values (?,?,?,?,strftime('%Y-%m-%dT%H:%M:%fZ','now'))
       on conflict(app_id) do update set package_name=excluded.package_name, track=excluded.track,
         version_name=excluded.version_name, checked_at=excluded.checked_at`, [appId, pkg, track, version]);
}
async function ascStatus() { return all(`select * from asc_status`); }
async function setAscStatus(appId, bundle, appleId, liveVersion, state) {
  run(`insert into asc_status (app_id, bundle_id, apple_id, live_version, state, checked_at) values (?,?,?,?,?,strftime('%Y-%m-%dT%H:%M:%fZ','now'))
       on conflict(app_id) do update set bundle_id=excluded.bundle_id, apple_id=excluded.apple_id,
         live_version=excluded.live_version, state=excluded.state, checked_at=excluded.checked_at`, [appId, bundle, appleId, liveVersion, state]);
}
const getApp = async (slug) => one('select * from apps where slug=?', [slug]);
const getAppById = async (id) => one('select * from apps where id=?', [id]);
const APP_FIELDS = ['name', 'package_name', 'source_type', 'repo_url', 'source_path', 'default_ref', 'builder', 'gradle_module',
  'gradle_task', 'build_args', 'tagline', 'category', 'description', 'screenshots', 'shareable', 'archived', 'play_package',
  'ios_bundle_id', 'app_store_url'];
const value = (k, v) => (k === 'screenshots' && Array.isArray(v) ? JSON.stringify(v) : v);
async function createApp(f) {
  const keys = ['slug', ...APP_FIELDS.filter((k) => f[k] !== undefined && f[k] !== null)];
  return one(`insert into apps (${keys.join(',')}) values (${keys.map(() => '?').join(',')}) returning *`, keys.map((k) => value(k, f[k])));
}
async function updateApp(slug, f) {
  const keys = APP_FIELDS.filter((k) => f[k] !== undefined);
  if (!keys.length) return getApp(slug);
  return one(`update apps set ${keys.map((k) => `${k}=?`).join(',')} where slug=? returning *`, [...keys.map((k) => value(k, f[k])), slug]);
}

// ── builds ──
async function createBuild(appId, f) {
  return one(`insert into builds (app_id,channel,git_ref,release_notes,triggered_by) values (?,?,?,?,?) returning *`,
    [appId, f.channel || 'stable', f.git_ref, f.release_notes, f.triggered_by || 'admin']);
}
const BUILD_FIELDS = ['status', 'git_sha', 'version_name', 'version_code', 'package_name', 'artifact_path', 'artifact_sha256', 'size_bytes',
  'signed', 'log_path', 'error', 'started_at', 'finished_at', 'signer', 'distribution', 'min_os', 'release_notes', 'external_id'];
async function updateBuild(id, f) {
  const keys = BUILD_FIELDS.filter((k) => k in f);
  return one(`update builds set ${keys.map((k) => `${k}=?`).join(',')} where id=? returning *`, [...keys.map((k) => f[k]), id]);
}
const getBuild = async (id) => one('select * from builds where id=?', [id]);
const listBuilds = async (appId, limit = 30) => all('select * from builds where app_id=? order by id desc limit ?', [appId, limit]);
const nextQueued = async () => one(`select * from builds where status='queued' order by id limit 1`);
async function latestBuild(slug, channel = 'stable', platform = 'android') {
  return one(`select lb.* from v_latest_build lb join apps a on a.id = lb.app_id
              where a.slug=? and a.archived=0 and lb.channel=? and lb.platform=?`, [slug, channel, platform]);
}
async function insertUpload(f) {   // null when this key was already used: the unique index decides
  const keys = Object.keys(f);
  return one(`insert or ignore into builds (${keys.join(',')}) values (${keys.map(() => '?').join(',')}) returning *`, keys.map((k) => f[k]));
}
const findUpload = async (appId, key, name) => one('select * from builds where app_id=? and external_id=? and artifact_name=?', [appId, key, name]);
async function maxVersionCode(appId, platform, channel) {
  return one(`select max(version_code) v from builds where app_id=? and platform=? and channel=? and status='success'`, [appId, platform, channel]).v;
}

// ── upload tokens, audit, identity ──
async function createToken(f, hash) {
  return one(`insert into api_tokens (name, token_hash, apps, can_upload) values (?,?,?,?) returning id,name,apps,can_upload,created_at`,
    [f.name, hash, f.apps || '*', f.can_upload !== false]);
}
const tokenByHash = async (h) => one('select * from api_tokens where token_hash=? and revoked_at is null', [h]);
const touchToken = async (id) => run(`update api_tokens set last_used_at=${NOW} where id=?`, [id]);
const listTokens = async () => all('select id,name,apps,can_upload,created_at,last_used_at,revoked_at from api_tokens order by id');
const revokeToken = async (id) => one(`update api_tokens set revoked_at=${NOW} where id=? and revoked_at is null returning id,name,revoked_at`, [id]);
async function audit(e) {
  run('insert into api_audit (token_name,method,path,status,ip,detail) values (?,?,?,?,?,?)',
    [e.token_name, e.method, String(e.path).slice(0, 300), e.status, e.ip, e.detail ? String(e.detail).slice(0, 500) : null]);
  run('delete from api_audit where id <= (select max(id) from api_audit) - 5000');
}
const listAudit = async (limit = 100) => all('select * from api_audit order by id desc limit ?', [limit]);
const listIdentity = async () => all('select a.slug, i.* from app_identity i join apps a on a.id = i.app_id order by a.slug, i.platform');
const resetIdentity = async (appId, platform) => run('delete from app_identity where app_id=? and platform=?', [appId, platform]).changes > 0;

// ── versioned app media ──────────────────────────────────────────
// Sets are history: written once (one transaction: the set row + its items), never edited.
// The version number and "must differ from the latest" are also checked by triggers in
// schema.sql, so a second writer (the CLI next to the server) cannot slip a duplicate in.
async function latestMediaSet(appId) {
  return one(`select * from media_sets where app_id=? order by version desc limit 1`, [appId]);
}
async function mediaSet(appId, version) {
  return one(`select * from media_sets where app_id=? and version=?`, [appId, version]);
}
async function mediaSets(appId) {
  return all(`select s.*, (select count(*) from media_items i where i.set_id = s.id) as items
              from media_sets s where app_id=? order by version desc`, [appId]);
}
async function mediaItems(setId) {
  return all(`select * from media_items where set_id=? order by store, device, locale, kind, position`, [setId]);
}
// Latest set of every app with per-kind counts, for the store list (one query, not one per app).
async function mediaSummaries() {
  return all(`select s.app_id, s.id as set_id, s.version, s.created_at,
                     (select json_group_object(k, n) from (select kind || ':' || device as k, count(*) n
                        from media_items i where i.set_id = s.id group by kind, device)) as counts,
                     (select json_group_array(distinct locale) from media_items i where i.set_id = s.id and locale <> '*') as locales
              from media_sets s
              where s.version = (select max(version) from media_sets x where x.app_id = s.app_id)`);
}
async function mediaFileReferenced(slug, name) {
  return !!one(`select 1 from media_items i join media_sets s on s.id = i.set_id join apps a on a.id = s.app_id
                where a.slug = ? and ? in (i.file, i.web_file, i.poster_file) limit 1`, [slug, name]);
}
/**
 * Writes a new set if (and only if) `signature` differs from the latest set's. Re-checked
 * inside an IMMEDIATE transaction, so two importers racing produce one set, not two.
 * Returns { created: false, set } when the content is unchanged.
 */
function insertMediaSet(appId, f, items) {
  sqlite.exec('begin immediate');
  try {
    const latest = one(`select * from media_sets where app_id=? order by version desc limit 1`, [appId]);
    if (latest && latest.signature === f.signature) { sqlite.exec('rollback'); return { created: false, set: latest }; }
    const set = one(`insert into media_sets (app_id, version, source, changes, signature) values (?,?,?,?,?) returning *`,
      [appId, (latest?.version || 0) + 1, f.source || null, JSON.stringify(f.changes || {}), f.signature]);
    const cols = ['kind', 'store', 'device', 'locale', 'position', 'file', 'web_file', 'poster_file', 'sha256',
      'width', 'height', 'duration_s', 'poster_s', 'bytes'];
    const ins = sqlite.prepare(`insert into media_items (set_id, ${cols.join(',')}) values (?, ${cols.map(() => '?').join(',')})`);
    for (const it of items) ins.run(set.id, ...cols.map((c) => toParam(it[c])));
    sqlite.exec('commit');
    return { created: true, set };
  } catch (e) {
    try { sqlite.exec('rollback'); } catch {}
    throw e;
  }
}

// ── backup: one consistent copy a day, last 7 kept ──
function backup() {
  try {
    const dest = path.join(config.BACKUP_DIR, `store-${new Date().toISOString().slice(0, 10)}.db`);
    if (!fs.existsSync(dest)) sqlite.prepare('vacuum into ?').run(dest);
    const old = fs.readdirSync(config.BACKUP_DIR).filter((f) => /^store-\d{4}-\d{2}-\d{2}\.db$/.test(f)).sort();
    for (const f of old.slice(0, -7)) fs.rmSync(path.join(config.BACKUP_DIR, f));
  } catch (e) { console.error('[backup] failed:', e.message); }
}
function startBackups() { backup(); setInterval(backup, 6 * 3600e3).unref(); }

module.exports = {
  sqlite, resetStaleBuilds, listApps, appHistory, playStatus, setPlayStatus, ascStatus, setAscStatus, getApp, getAppById,
  createApp, updateApp, createBuild, updateBuild, getBuild, listBuilds, nextQueued, latestBuild, insertUpload, findUpload,
  maxVersionCode, createToken, tokenByHash, touchToken, listTokens, revokeToken, audit, listAudit, listIdentity, resetIdentity,
  latestMediaSet, mediaSet, mediaSets, mediaItems, mediaSummaries, mediaFileReferenced, insertMediaSet, startBackups,
};
