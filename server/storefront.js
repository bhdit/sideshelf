'use strict';
// What the store page shows (docs/api.md, "Store data"). One shape for every client.
// Icons come out of the newest APK, so a new build brings its new icon; one uploaded in the admin wins.
const fs = require('fs');
const path = require('path');
const db = require('./db');
const media = require('./media');
const { sh, tool } = require('./apk');
const { ICON_DIR, MEDIA_DIR } = require('./config');

const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/;
const IMG_TYPES = { '.png': 'image/png', '.webp': 'image/webp', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg' };
const FILE_TYPES = { ...IMG_TYPES, '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mov': 'video/quicktime' };   // what /media serves

// Pick the launcher icon from an APK: the highest-density PNG/WebP the badging names; adaptive
// icons (XML) fall back to the largest ic_launcher bitmap in the package.
async function extractIcon(apk, out) {
  const badging = await tool('aapt2', ['dump', 'badging'], apk);
  const named = [...badging.matchAll(/application-icon-(\d+):'([^']+)'/g)]
    .map((m) => ({ dpi: Number(m[1]), p: m[2] }))
    .filter((x) => /\.(png|webp)$/i.test(x.p))
    .sort((a, b) => b.dpi - a.dpi);
  let entry = named[0]?.p;
  if (!entry) {
    // Adaptive icon (XML). Release builds shorten resource paths (res/BW.xml, res/o-.png), so find
    // the resource that owns the declared icon file in the resource table and take its sharpest bitmap.
    const declared = [...badging.matchAll(/application-icon-\d+:'([^']+)'/g)].map((m) => m[1]);
    const table = (await tool('aapt2', ['dump', 'resources'], apk)).split('\n');
    const res = new Map(); let cur = null;
    for (const line of table) {
      const r = line.match(/^\s*resource 0x[0-9a-f]+ (\S+)/);
      if (r) { cur = r[1]; res.set(cur, []); continue; }
      const f = cur && line.match(/^\s*\(([^)]*)\) \(file\) (\S+) type=(\w+)/);
      if (f) res.get(cur).push({ cfg: f[1], p: f[2], type: f[3] });
    }
    const owner = [...res.entries()].find(([, files]) => files.some((x) => declared.includes(x.p)));
    const rank = (cfg) => { const i = ['xxxhdpi', 'xxhdpi', 'xhdpi', 'hdpi', 'mdpi'].findIndex((d) => cfg.includes(d)); return i < 0 ? 9 : i; };
    entry = owner?.[1].filter((x) => /^(PNG|WEBP)$/i.test(x.type) || /\.(png|webp)$/i.test(x.p))
      .sort((a, b) => rank(a.cfg) - rank(b.cfg))[0]?.p;
  }
  if (!entry) return false;
  const bytes = await sh('unzip', ['-p', apk, entry], { binary: true, max: 8 * 1048576 });
  if (!sniffImage(bytes)) return false;
  fs.writeFileSync(out + path.extname(entry).toLowerCase(), bytes);
  return true;
}

// Cached per build: <slug>-<build id>.(png|webp); ".none" remembers that a build has no usable icon.
// Reading one can take seconds, so a page never waits for it: it shows a letter until the icon is there.
const pending = new Set();
function iconFile(app, build) {
  if (!build) return null;
  const base = path.join(ICON_DIR, `${app.slug}-${build.build_id}`);
  for (const ext of ['.png', '.webp']) if (fs.existsSync(base + ext)) return base + ext;
  if (fs.existsSync(base + '.none') || pending.has(base)) return null;
  pending.add(base);
  (async () => {
    const b = await db.getBuild(build.build_id);
    if (!(await extractIcon(b.artifact_path, base))) fs.writeFileSync(base + '.none', '');
    for (const f of fs.readdirSync(ICON_DIR)) {     // icons of this app's older builds
      const id = f.startsWith(`${app.slug}-`) && f.slice(app.slug.length + 1).match(/^(\d+)\./)?.[1];
      if (id && Number(id) !== build.build_id) fs.rmSync(path.join(ICON_DIR, f), { force: true });
    }
  })().catch((e) => { console.error(`[icon] ${app.slug}: ${e.message}`); if (!e.env) fs.writeFileSync(base + '.none', ''); }).finally(() => pending.delete(base));
  return null;
}

const androidLatest = (a) => (a.platforms || []).find((p) => p.platform === 'android' && p.artifact_type === 'apk');
const screenshotsOf = (a) => { try { return (JSON.parse(a.screenshots || '[]') || []).filter((n) => SAFE_NAME.test(n) && !/^icon\./.test(n)); } catch { return []; } };

// A stable colour per app (for monogram icons and page tint when there is no icon yet).
const PALETTE = ['#2563EB', '#0F7B6C', '#A50034', '#7C3AED', '#C2410C', '#0E7490', '#4D7C0F', '#BE185D'];
const accentOf = (slug) => PALETTE[[...slug].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7) % PALETTE.length];

// Where else the app is published. Play comes from play_status (play.js,
// daily); a Play link is only given when it is publicly live (production) — testing tracks need an
// invite. App Store: the URL set in the admin listing.
const PLAY_LABEL = { production: 'live', beta: 'open testing', alpha: 'closed testing', internal: 'internal testing' };
let playCache = { at: 0, rows: [] };
async function playRows() {
  if (Date.now() - playCache.at > 60e3) playCache = { at: Date.now(), rows: await db.playStatus() };
  return playCache.rows;
}
let ascCache = { at: 0, rows: [] };
async function ascRows() {
  if (Date.now() - ascCache.at > 60e3) ascCache = { at: Date.now(), rows: await db.ascStatus() };
  return ascCache.rows;
}
async function publicStores(a) {
  const out = [];
  const p = (await playRows()).find((r) => r.app_id === a.id);
  if (p?.track) out.push({
    store: 'google_play', name: 'Google Play', live: p.track === 'production', status: PLAY_LABEL[p.track] || p.track,
    // Play release names can be "notes-1.0.3-4" or "1.1.1 (27)"; show the version.
    track: p.track, version: (p.version_name || '').match(/\d+(\.\d+)+/)?.[0] || p.version_name || null, package_name: p.package_name,
    url: p.track === 'production' ? `https://play.google.com/store/apps/details?id=${encodeURIComponent(p.package_name)}` : null,
    checked_at: p.checked_at,
  });
  // App Store: what App Store Connect says (asc.js, daily); the link typed in the admin is only a
  // fallback for an app this account's key can't see.
  const ASC_LABEL = { READY_FOR_SALE: 'live', PREPARE_FOR_SUBMISSION: 'preparing', WAITING_FOR_REVIEW: 'waiting for review',
    IN_REVIEW: 'in review', PENDING_DEVELOPER_RELEASE: 'approved, not released', REJECTED: 'rejected', DEVELOPER_REJECTED: 'withdrawn' };
  const s = (await ascRows()).find((r) => r.app_id === a.id);
  if (s?.state) {
    const live = !!s.live_version;
    out.push({ store: 'app_store', name: 'App Store', live, status: live ? 'live' : ASC_LABEL[s.state] || s.state.toLowerCase().replace(/_/g, ' '),
      version: s.live_version || null, package_name: s.bundle_id, url: live ? `https://apps.apple.com/app/id${s.apple_id}` : null, checked_at: s.checked_at });
  } else if (a.app_store_url && /^https:\/\/apps\.apple\.com\//.test(a.app_store_url)) {
    out.push({ store: 'app_store', name: 'App Store', live: true, status: 'live', url: a.app_store_url });
  }
  return out;
}

// Newest media set per app, with its hero image: header art in the default locale.
async function mediaSummaries(base, apps) {
  const rows = await db.mediaSummaries();
  const out = new Map();
  for (const r of rows) {
    const a = apps.find((x) => x.id === r.app_id);
    if (!a) continue;
    const art = (await db.mediaItems(r.set_id)).filter((i) => i.kind === 'header' || i.kind === 'universal');
    const pick = (k) => art.find((i) => i.kind === k && i.locale === 'en-US') || art.find((i) => i.kind === k && i.locale === '*') || art.find((i) => i.kind === k);
    out.set(a.id, media.summaryFor(r, a.slug, base, pick('header') || pick('universal')));
  }
  return out;
}

// An icon uploaded in the admin (data/media/<slug>/icon.png) wins over the one in the APK:
// apps with a vector-only launcher icon have no bitmap to extract.
const iconOverride = (slug) => mediaPath(slug, 'icon.png') || mediaPath(slug, 'icon.webp');
function iconUrl(a, base) {
  const own = iconOverride(a.slug), b = androidLatest(a);
  if (!own && !iconFile(a, b)) return null;
  return `${base}/icon/${a.slug}?v=${own ? Math.floor(fs.statSync(own).mtimeMs / 1000) : b.build_id}`;
}
const updatedAt = (a) => a.platforms.map((p) => p.finished_at).filter(Boolean).sort().pop() || null;

async function toStoreApp(a, base, latestNotes, mediaSum = null) {
  const al = androidLatest(a);
  return {
    slug: a.slug,
    name: a.name,
    tagline: a.tagline || null,
    description: a.description || null,
    category: a.category || 'Other',
    icon_url: iconUrl(a, base),
    accent: accentOf(a.slug),
    screenshots: screenshotsOf(a).map((n) => `${base}/media/${a.slug}/${encodeURIComponent(n)}`),
    package_name: a.package_name || null,
    version_name: al?.version_name ?? null,
    version_code: al?.version_code == null ? null : Number(al.version_code),
    size_bytes: al?.size_bytes == null ? null : Number(al.size_bytes),
    updated_at: updatedAt(a),
    release_notes: latestNotes ?? null,
    apk_url: al ? `${base}/download/${a.slug}/latest.apk` : null,
    install_url: `${base}/i/${a.slug}`,
    public_stores: await publicStores(a),
    media: mediaSum,
    platforms: (a.platforms || []).filter((p) => p.artifact_type !== 'aab').map((p) => ({
      platform: p.platform, version_name: p.version_name, artifact_type: p.artifact_type,
      size_bytes: p.size_bytes == null ? null : Number(p.size_bytes), distribution: p.distribution || null,
      download_url: `${base}/download/build/${p.build_id}.${p.artifact_type}`,
      // ad-hoc / development / enterprise IPAs install over the air from Safari (Apple's itms-services)
      ...(p.artifact_type === 'ipa' && ['ad-hoc', 'development', 'enterprise'].includes(p.distribution)
        ? { install_url: `itms-services://?action=download-manifest&url=${encodeURIComponent(`${base}/ios/${p.build_id}/manifest.plist`)}` } : {}),
    })),
  };
}

// The order shelves appear in; your own categories come after these, "Other" last.
const CATEGORY_ORDER = ['Tools', 'Media', 'Finance', 'Travel', 'Business', 'Productivity', 'Entertainment', 'Games', 'Developer', 'Other'];

async function list(base) {
  // Listed: anything installable from here, plus apps that are live on a public store even
  // without a build here — those get a store link instead of Install.
  const apps = (await db.listApps()).filter((a) => !a.archived);
  const out = [];
  const sums = await mediaSummaries(base, apps);
  for (const a of apps) {
    const al = androidLatest(a);
    const notes = al ? (await db.getBuild(al.build_id))?.release_notes : null;
    const sa = await toStoreApp(a, base, notes, sums.get(a.id) || null);
    if (sa.platforms.length || sa.public_stores.some((x) => x.live)) out.push(sa);
  }
  const rank = (c) => (c === 'Other' ? 99 : CATEGORY_ORDER.includes(c) ? CATEGORY_ORDER.indexOf(c) : 50);
  const cats = [...new Set(out.map((a) => a.category))].sort((x, y) => rank(x) - rank(y) || x.localeCompare(y));
  return { apps: out, categories: cats, generated_at: new Date().toISOString() };
}

async function detail(slug, base) {
  const a = (await db.listApps()).find((x) => x.slug === slug && !x.archived);
  if (!a) return null;
  const history = await db.appHistory(a.id, 20);
  const al = androidLatest(a);
  const notes = al ? history.find((h) => h.build_id === al.build_id)?.release_notes : history[0]?.release_notes;
  const sums = await mediaSummaries(base, [a]);
  // older builds stay installable. The newest build per platform is the page's own
  // Install button (current: true); a row gets links only while its file is still on disk.
  const current = new Set((a.platforms || []).map((p) => p.build_id));
  return {
    ...(await toStoreApp(a, base, notes, sums.get(a.id) || null)),
    history: history.map((h) => {
      const onDisk = !!h.artifact_path && fs.existsSync(h.artifact_path);
      return {
        version_name: h.version_name, version_code: h.version_code == null ? null : Number(h.version_code),
        platform: h.platform, release_notes: h.release_notes || null, size_bytes: h.size_bytes == null ? null : Number(h.size_bytes),
        date: h.finished_at, current: current.has(h.build_id),
        download_url: onDisk ? `${base}/download/build/${h.build_id}.${h.artifact_type}` : null,
        ...(onDisk && h.artifact_type === 'ipa' && ['ad-hoc', 'development', 'enterprise'].includes(h.distribution)
          ? { install_url: `itms-services://?action=download-manifest&url=${encodeURIComponent(`${base}/ios/${h.build_id}/manifest.plist`)}` } : {}),
      };
    }),
  };
}

// Files for GET /icon/<slug> and GET /media/<slug>/<name>; null = 404.
async function iconPath(slug) {
  const a = (await db.listApps()).find((x) => x.slug === slug);
  return a ? iconOverride(slug) || iconFile(a, androidLatest(a)) : null;
}
function mediaPath(slug, name) {
  if (!SAFE_NAME.test(slug) || !SAFE_NAME.test(name)) return null;
  const p = path.join(MEDIA_DIR, slug, name);
  return p.startsWith(MEDIA_DIR + path.sep) && fs.existsSync(p) ? p : null;
}
const contentType = (p) => FILE_TYPES[path.extname(p).toLowerCase()] || 'application/octet-stream';
// A file named by any media set is history and is never deleted from here.
const removable = async (slug, name) => !(await db.mediaFileReferenced(slug, name));

// Admin: add / remove a screenshot. Bytes in, file name derived, list updated in order.
async function addScreenshot(slug, bytes) {
  const app = await db.getApp(slug);
  if (!app) throw Object.assign(new Error('no such app'), { status: 404 });
  const ext = sniffImage(bytes);
  if (!ext) throw Object.assign(new Error('png, webp or jpg only'), { status: 400 });
  if (!bytes.length || bytes.length > 8 * 1024 * 1024) throw Object.assign(new Error('empty or larger than 8 MB'), { status: 400 });
  const dir = path.join(MEDIA_DIR, slug);
  fs.mkdirSync(dir, { recursive: true });
  const name = `shot-${Date.now().toString(36)}${ext}`;
  fs.writeFileSync(path.join(dir, name), bytes);
  const shots = [...screenshotsOf(app), name];
  await db.updateApp(slug, { screenshots: shots });
  return shots;
}
// Replace the whole screenshot set at once (imported from a fastlane metadata folder).
// Names come from the content (fl-<sha>.<ext>), so importing the same images again changes
// nothing, and the order of `images` is the order shown. Images are checked by their bytes,
// not by the name they arrived with. Returns the new list.
const sniffImage = (b) =>
  b.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) ? '.png'
  : b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff ? '.jpg'
  : b.slice(0, 4).toString() === 'RIFF' && b.slice(8, 12).toString() === 'WEBP' ? '.webp' : null;
async function setScreenshots(slug, images) {
  const app = await db.getApp(slug);
  if (!app) throw Object.assign(new Error('no such app'), { status: 404 });
  if (images.length > 10) throw Object.assign(new Error('at most 10 screenshots'), { status: 400 });
  const dir = path.join(MEDIA_DIR, slug);
  fs.mkdirSync(dir, { recursive: true });
  const names = images.map((bytes, i) => {
    const ext = sniffImage(bytes);
    if (!ext) throw Object.assign(new Error(`screenshot ${i + 1} is not a PNG, JPEG or WebP image`), { status: 400 });
    if (bytes.length > 8 * 1024 * 1024) throw Object.assign(new Error(`screenshot ${i + 1} is larger than 8 MB`), { status: 400 });
    return { bytes, name: `fl-${require('crypto').createHash('sha256').update(bytes).digest('hex').slice(0, 16)}${ext}` };
  });
  for (const { bytes, name } of names) if (!fs.existsSync(path.join(dir, name))) fs.writeFileSync(path.join(dir, name), bytes);
  const keep = new Set(names.map((n) => n.name));
  for (const old of screenshotsOf(app)) if (!keep.has(old) && await removable(slug, old)) { const p = mediaPath(slug, old); if (p) fs.rmSync(p, { force: true }); }
  const shots = [...keep];
  await db.updateApp(slug, { screenshots: shots });
  return shots;
}
async function removeScreenshot(slug, name) {
  const app = await db.getApp(slug);
  if (!app) throw Object.assign(new Error('no such app'), { status: 404 });
  const shots = screenshotsOf(app).filter((n) => n !== name);
  const p = mediaPath(slug, name);
  if (p && await removable(slug, name)) fs.rmSync(p, { force: true });
  await db.updateApp(slug, { screenshots: shots });
  return shots;
}

// Admin: icon override (for apps whose APK icon is vector-only, or to replace it).
async function setIcon(slug, bytes) {
  if (!(await db.getApp(slug))) throw Object.assign(new Error('no such app'), { status: 404 });
  const ext = sniffImage(bytes);
  if (!['.png', '.webp'].includes(ext)) throw Object.assign(new Error('the icon must be a PNG or WebP image'), { status: 400 });
  const dir = path.join(MEDIA_DIR, slug);
  fs.mkdirSync(dir, { recursive: true });
  for (const e of ['.png', '.webp']) fs.rmSync(path.join(dir, 'icon' + e), { force: true });
  fs.writeFileSync(path.join(dir, 'icon' + ext), bytes);
}
async function removeIcon(slug) {
  for (const e of ['.png', '.webp']) { const p = mediaPath(slug, 'icon' + e); if (p) fs.rmSync(p, { force: true }); }
}

module.exports = { list, detail, iconPath, mediaPath, contentType, addScreenshot, removeScreenshot, setScreenshots, setIcon, removeIcon };
