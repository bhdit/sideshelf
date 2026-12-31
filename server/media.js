'use strict';
// Versioned app media: everything an app's fastlane folders hold for a store page,
// imported into the store as numbered sets so a visitor can see when the media is new.
//
//   fastlane/metadata/android/<locale>/images/phoneScreenshots/*   Google Play phone screenshots
//   fastlane/metadata/android/<locale>/images/featureGraphic.png    Google Play feature graphic
//   fastlane/screenshots/ios/<locale>/*                              App Store iPhone / iPad screenshots
//   fastlane/previews/ios/<locale>/*.mp4 (+ <name>.poster)           App Store preview videos
//   fastlane/creative/ios[/<locale>]/{header_21x9,search_3x2,universal_16x9}.png   iOS 27 page art
//
// An import reads all of it, checks each file (image size from its header, videos with
// ffprobe), and compares the result with the app's latest set by content (sha256 per
// store/kind/device/locale/position). Only a difference makes a new set (version + 1); the
// same content again is a no-op. Files are stored once, by content hash, under
// data/media/<slug>/ and are never deleted — old sets stay viewable.
//
// A file that fails its check is left out with a log line; a missing tool (ffprobe) aborts
// the whole import instead, so a broken environment can never record "previews removed".
// Nothing here may fail a build: callers catch and log.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
const db = require('./db');

const { MEDIA_DIR } = require('./config');
const sourceDir = require('./source');
const { childEnv } = require('./apk');
const NEW_DAYS = 14;
const IMG = /\.(png|jpe?g|webp)$/i;
const VID = /\.(mp4|m4v|mov)$/i;
const LOCALE = /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/;
const tool = (name) => ['/opt/homebrew/bin/' + name, '/usr/local/bin/' + name, '/usr/bin/' + name].find((p) => fs.existsSync(p)) || name;
const FFPROBE = tool('ffprobe'), FFMPEG = tool('ffmpeg'), SIPS = '/usr/bin/sips';   // sips: macOS's own image tool

const run = (cmd, args, timeout = 60000) => new Promise((resolve, reject) =>
  execFile(cmd, args, { timeout, maxBuffer: 16 * 1024 * 1024, env: childEnv() }, (err, stdout, stderr) => {
    if (err) {
      // ENOENT = the tool itself is missing: an environment fault, not a bad file.
      if (err.code === 'ENOENT') return reject(Object.assign(new Error(`${cmd} not found`), { env: true }));
      return reject(new Error((stderr || err.message).toString().trim().split('\n').pop()));
    }
    resolve(stdout.toString());
  }));
const natural = (a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });
const listDir = (d) => { try { return fs.readdirSync(d).filter((f) => !f.startsWith('.')).sort(natural); } catch { return []; } };
const isDir = (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };

// ── image size from the file header (PNG / JPEG / WebP) ─────────────────────
function imageInfo(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const head = Buffer.alloc(64 * 1024);
    const n = fs.readSync(fd, head, 0, head.length, 0);
    const b = head.subarray(0, n);
    if (b.length >= 24 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])))
      return { type: 'png', ext: '.png', width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
    if (b[0] === 0xff && b[1] === 0xd8) {
      // walk the JPEG markers to the first SOFn (the whole file if the header is long)
      const all = fs.readFileSync(file);
      let i = 2;
      while (i + 9 < all.length) {
        if (all[i] !== 0xff) { i++; continue; }
        const m = all[i + 1];
        if (m >= 0xc0 && m <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(m))
          return { type: 'jpeg', ext: '.jpg', height: all.readUInt16BE(i + 5), width: all.readUInt16BE(i + 7) };
        if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7)) { i += 2; continue; }
        i += 2 + all.readUInt16BE(i + 2);
      }
      return null;
    }
    if (b.length >= 30 && b.subarray(0, 4).toString() === 'RIFF' && b.subarray(8, 12).toString() === 'WEBP') {
      const c = b.subarray(12, 16).toString();
      if (c === 'VP8X') return { type: 'webp', ext: '.webp', width: 1 + b.readUIntLE(24, 3), height: 1 + b.readUIntLE(27, 3) };
      if (c === 'VP8L') { const v = b.readUInt32LE(21); return { type: 'webp', ext: '.webp', width: 1 + (v & 0x3fff), height: 1 + ((v >> 14) & 0x3fff) }; }
      if (c === 'VP8 ') return { type: 'webp', ext: '.webp', width: b.readUInt16LE(26) & 0x3fff, height: b.readUInt16LE(28) & 0x3fff };
    }
    return null;
  } finally { fs.closeSync(fd); }
}

async function videoInfo(file) {
  const out = JSON.parse(await run(FFPROBE, ['-v', 'error', '-show_entries',
    'format=duration,format_name:stream=codec_type,codec_name,width,height,r_frame_rate', '-of', 'json', file]));
  const v = (out.streams || []).find((s) => s.codec_type === 'video');
  if (!v) throw new Error('no video stream');
  const [num, den] = String(v.r_frame_rate || '30/1').split('/').map(Number);
  return { codec: v.codec_name, width: v.width, height: v.height, duration: Number(out.format?.duration), fps: den ? num / den : 30,
           container: out.format?.format_name || '' };
}

const sha256File = (file) => new Promise((resolve, reject) => {
  const h = crypto.createHash('sha256');
  fs.createReadStream(file).on('error', reject).on('data', (c) => h.update(c)).on('end', () => resolve(h.digest('hex')));
});

// ── what each store accepts (the checks that turn junk into a log line) ───────
const both = (list) => list.flatMap(([w, h]) => [`${w}x${h}`, `${h}x${w}`]);
const APPLE_SHOT = {
  iphone: new Set(both([[1320, 2868], [1290, 2796], [1260, 2736], [1284, 2778], [1242, 2688], [1206, 2622], [1179, 2556],
    [1170, 2532], [1125, 2436], [1080, 2340], [1242, 2208]])),
  ipad: new Set(both([[2064, 2752], [2048, 2732], [1668, 2420], [1668, 2388], [1640, 2360], [1668, 2224], [1488, 2266], [1620, 2160], [1536, 2048]])),
};
const ART = { header: 21 / 9, search: 3 / 2, universal: 16 / 9 };
const deviceFromName = (name) => (/ipad/i.test(name) ? 'ipad' : /iphone/i.test(name) ? 'iphone' : null);
const MAX = { app_store_shot: 10, app_store_preview: 3, play_shot: 8 };

function checkImage(file, want) {
  const st = fs.statSync(file);
  if (!st.size) throw new Error('empty file');
  if (st.size > 30 * 1024 * 1024) throw new Error('larger than 30 MB');
  const info = imageInfo(file);
  if (!info || !info.width || !info.height) throw new Error('not a PNG, JPEG or WebP image');
  const { width: w, height: h } = info;
  if (want.kind === 'screenshot' && want.store === 'app_store') {
    const dims = `${w}x${h}`;
    const bySize = APPLE_SHOT.iphone.has(dims) ? 'iphone' : APPLE_SHOT.ipad.has(dims) ? 'ipad' : null;
    if (!bySize) throw new Error(`${dims} is not an App Store iPhone or iPad screenshot size`);
    if (want.device && want.device !== bySize) throw new Error(`named ${want.device} but ${dims} is an ${bySize} size`);
    want.device = bySize;
  } else if (want.kind === 'screenshot') {
    if (Math.min(w, h) < 320 || Math.max(w, h) > 3840) throw new Error(`${w}x${h}: Play needs each side 320–3840 px`);
    // Play's help page says 2:1, but its API accepts modern 20:9
    // phone shots like 1080x2400; refuse only shapes no phone has.
    if (Math.max(w, h) > 2.5 * Math.min(w, h)) throw new Error(`${w}x${h}: longer than 2.5:1, not a phone screenshot`);
  } else if (want.kind === 'feature_graphic') {
    if (w !== 1024 || h !== 500) throw new Error(`${w}x${h}: a feature graphic is 1024x500`);
  } else if (ART[want.kind]) {
    if (Math.abs(w / h - ART[want.kind]) / ART[want.kind] > 0.015) throw new Error(`${w}x${h} is not ${want.kind === 'header' ? '21:9' : want.kind === 'search' ? '3:2' : '16:9'}`);
  }
  return { ...info, bytes: st.size };
}

const parsePoster = (txt, fps) => {
  const m = String(txt).trim().match(/^(\d{1,2}):(\d{2}):(\d{2})[:;.](\d{1,3})$/);
  if (!m) return null;
  return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) + Number(m[4]) / (fps || 30);
};

async function checkVideo(file, want) {
  const st = fs.statSync(file);
  if (!st.size) throw new Error('empty file');
  if (st.size > 500 * 1024 * 1024) throw new Error('larger than 500 MB (App Store limit)');
  let v;
  try { v = await videoInfo(file); } catch (e) { if (e.env) throw e; throw new Error(`ffprobe: ${e.message}`); }
  if (!['h264', 'hevc', 'prores'].includes(v.codec)) throw new Error(`codec ${v.codec}: H.264, HEVC or ProRes expected`);
  if (!(v.duration >= 14.5 && v.duration <= 30.5)) throw new Error(`${v.duration.toFixed(1)} s: an App Store preview is 15–30 s`);
  const portrait = v.height >= v.width, r = Math.max(v.width, v.height) / Math.min(v.width, v.height);
  const bySize = r > 1.9 ? 'iphone' : r < 1.5 ? 'ipad' : null;
  if (!want.device) want.device = bySize;
  if (!want.device) throw new Error(`${v.width}x${v.height}: can't tell iPhone from iPad (put iphone/ipad in the name)`);
  if (bySize && bySize !== want.device) throw new Error(`named ${want.device} but ${v.width}x${v.height} is an ${bySize} shape`);
  let poster_s = null;
  const posterFile = file.replace(VID, '.poster');
  if (fs.existsSync(posterFile)) {
    poster_s = parsePoster(fs.readFileSync(posterFile, 'utf8'), v.fps);
    if (poster_s == null) throw new Error(`${path.basename(posterFile)}: expected HH:MM:SS:FF`);
    if (poster_s >= v.duration) throw new Error(`poster frame ${poster_s.toFixed(2)} s is past the end (${v.duration.toFixed(2)} s)`);
  }
  return { ext: path.extname(file).toLowerCase() === '.mov' ? '.mov' : '.mp4', width: v.width, height: v.height,
           duration_s: Math.round(v.duration * 1000) / 1000, poster_s: poster_s == null ? null : Math.round(poster_s * 1000) / 1000,
           bytes: st.size, portrait };
}

// ── reading an app's fastlane folders into candidate items ───────────────────
function candidates(root) {
  const fl = path.join(root, 'fastlane');
  const out = [];
  // Google Play
  const play = path.join(fl, 'metadata', 'android');
  for (const loc of listDir(play)) {
    if (!LOCALE.test(loc) || !isDir(path.join(play, loc))) continue;
    const img = path.join(play, loc, 'images');
    listDir(path.join(img, 'phoneScreenshots')).filter((f) => IMG.test(f))
      .forEach((f, i) => out.push({ src: path.join(img, 'phoneScreenshots', f), kind: 'screenshot', store: 'google_play', device: 'phone', locale: loc, order: i }));
    const fg = listDir(img).find((f) => /^featureGraphic\.(png|jpe?g)$/i.test(f));
    if (fg) out.push({ src: path.join(img, fg), kind: 'feature_graphic', store: 'google_play', device: 'any', locale: loc, order: 0 });
  }
  // App Store screenshots + previews
  for (const [sub, re, kind] of [['screenshots', IMG, 'screenshot'], ['previews', VID, 'preview']]) {
    const base = path.join(fl, sub, 'ios');
    for (const loc of listDir(base)) {
      if (!LOCALE.test(loc) || !isDir(path.join(base, loc))) continue;
      listDir(path.join(base, loc)).filter((f) => re.test(f))
        .forEach((f, i) => out.push({ src: path.join(base, loc, f), kind, store: 'app_store', device: deviceFromName(f), locale: loc, order: i }));
    }
  }
  // iOS 27 product-page art: creative/ios/*.png (every locale) or creative/ios/<locale>/*.png
  const cr = path.join(fl, 'creative', 'ios');
  const art = (dir, loc) => listDir(dir).filter((f) => IMG.test(f) && fs.statSync(path.join(dir, f)).isFile()).forEach((f) => {
    const kind = f.match(/^(header|search|universal)[_.-]/i)?.[1].toLowerCase();
    out.push({ src: path.join(dir, f), kind: kind || 'unknown-art', store: 'app_store', device: 'any', locale: loc, order: 0 });
  });
  art(cr, '*');
  for (const loc of listDir(cr)) if (LOCALE.test(loc) && isDir(path.join(cr, loc))) art(path.join(cr, loc), loc);
  return { exists: fs.existsSync(fl), list: out };
}

const slotOf = (it) => `${it.store}/${it.kind}/${it.device}/${it.locale}/${it.position}`;
const LABEL = { app_store: 'App Store', google_play: 'Google Play', iphone: 'iPhone', ipad: 'iPad', phone: 'phone', any: '',
  screenshot: 'screenshot', preview: 'preview video', header: 'header art', search: 'search art', universal: 'universal art', feature_graphic: 'feature graphic' };
const describe = (it) => [LABEL[it.store], LABEL[it.device], it.locale === '*' ? '' : it.locale, LABEL[it.kind],
  ['screenshot', 'preview'].includes(it.kind) ? `#${it.position}` : ''].filter(Boolean).join(' ');
const signatureOf = (items) => crypto.createHash('sha256').update(JSON.stringify(
  items.map((it) => [slotOf(it), it.sha256, it.poster_s ?? null]).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)))).digest('hex');

function diff(prev, next) {
  const p = new Map(prev.map((i) => [slotOf(i), i])), n = new Map(next.map((i) => [slotOf(i), i]));
  const added = [], removed = [], changed = [];
  for (const [k, i] of n) {
    const o = p.get(k);
    if (!o) added.push(describe(i));
    else if (o.sha256 !== i.sha256) changed.push(describe(i));
    else if ((o.poster_s ?? null) !== (i.poster_s ?? null)) changed.push(describe(i) + ' (poster frame)');
  }
  for (const [k, i] of p) if (!n.has(k)) removed.push(describe(i));
  return { added, removed, changed };
}

// Store a file under data/media/<slug>/ by content (atomic: tmp + rename; never overwritten).
function store(slug, src, name) {
  const dir = path.join(MEDIA_DIR, slug);
  fs.mkdirSync(dir, { recursive: true });
  const dest = path.join(dir, name);
  if (!fs.existsSync(dest)) {
    const tmp = path.join(dir, `.tmp-${process.pid}-${name}`);
    fs.copyFileSync(src, tmp);
    fs.renameSync(tmp, dest);
  }
  return name;
}
// Smaller JPEG for the page (tiles and the hero); the full file stays the lightbox/download.
async function webCopy(slug, src, sha, maxPx, info) {
  if (Math.max(info.width, info.height) <= maxPx && info.bytes < 400 * 1024) return null;
  const name = `w-${sha.slice(0, 20)}-${maxPx}.jpg`;
  const dest = path.join(MEDIA_DIR, slug, name);
  if (fs.existsSync(dest)) return name;
  const tmp = path.join(MEDIA_DIR, slug, `.tmp-${process.pid}-${name}`);
  if (fs.existsSync(SIPS)) await run(SIPS, ['-Z', String(maxPx), '-s', 'format', 'jpeg', '-s', 'formatOptions', '82', src, '--out', tmp]);
  else if (path.isAbsolute(FFMPEG)) await run(FFMPEG, ['-v', 'error', '-y', '-i', src, '-frames:v', '1', '-vf', `scale=${maxPx}:${maxPx}:force_original_aspect_ratio=decrease`, '-q:v', '3', '-f', 'image2', tmp]);
  else return null;   // no image tool: the page uses the full file
  fs.renameSync(tmp, dest);
  return name;
}
async function posterCopy(slug, src, sha, at) {
  const name = `p-${sha.slice(0, 20)}-${Math.round(at * 1000)}.jpg`;
  const dest = path.join(MEDIA_DIR, slug, name);
  if (fs.existsSync(dest)) return name;
  const tmp = path.join(MEDIA_DIR, slug, `.tmp-${process.pid}-${name}`);
  await run(FFMPEG, ['-v', 'error', '-y', '-ss', String(at), '-i', src, '-frames:v', '1', '-vf', 'scale=-2:min(1280\\,ih)', '-q:v', '3', '-f', 'image2', tmp], 120000);
  fs.renameSync(tmp, dest);
  return name;
}

const locks = new Map();
/**
 * Import one app's media. `source` names who asked ('build #42', 'admin').
 * Returns { status: 'created'|'unchanged'|'none', version, changes?, counts, rejected[] }.
 */
async function importApp(app, source = 'admin', log = console.log) {
  const prev = locks.get(app.slug) || Promise.resolve();
  const p = prev.catch(() => {}).then(() => doImport(app, source, log));
  locks.set(app.slug, p);
  try { return await p; } finally { if (locks.get(app.slug) === p) locks.delete(app.slug); }
}

async function doImport(app, source, log) {
  const root = sourceDir(app);
  if (!root) return { status: 'none', reason: 'app has no source folder' };
  const { exists, list } = candidates(root);
  if (!exists || !list.length) return { status: 'none', reason: 'no fastlane media in the source folder' };

  const rejected = [], items = [];
  for (const c of list) {
    const rel = path.relative(root, c.src);
    try {
      if (c.kind === 'unknown-art') throw new Error('creative art must be named header_*, search_* or universal_*');
      const want = { kind: c.kind, store: c.store, device: c.device };
      const info = c.kind === 'preview' ? await checkVideo(c.src, want) : checkImage(c.src, want);
      items.push({ ...c, device: want.device, info, sha256: await sha256File(c.src) });
    } catch (e) {
      if (e.env) throw new Error(`media import aborted (${e.message}) — nothing recorded`);
      rejected.push({ file: rel, why: e.message });
      log(`[media] ${app.slug}: rejected ${rel}: ${e.message}`);
    }
  }
  // Positions per group in file-name order; extras beyond what the store allows are dropped.
  const groups = new Map();
  for (const it of items) {
    const g = `${it.store}/${it.kind}/${it.device}/${it.locale}`;
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g).push(it);
  }
  const final = [];
  for (const [g, arr] of groups) {
    arr.sort((a, b) => a.order - b.order);
    const max = g.startsWith('app_store/screenshot') ? MAX.app_store_shot : g.startsWith('app_store/preview') ? MAX.app_store_preview
      : g.startsWith('google_play/screenshot') ? MAX.play_shot : 1;
    arr.forEach((it, i) => {
      if (i >= max) { const rel = path.relative(root, it.src); rejected.push({ file: rel, why: `more than ${max} in ${g}` }); log(`[media] ${app.slug}: rejected ${rel}: more than ${max} in ${g}`); return; }
      final.push({ ...it, position: i + 1, poster_s: it.info.poster_s ?? null });
    });
  }

  const signature = signatureOf(final);
  const latest = await db.latestMediaSet(app.id);
  const prevItems = latest ? await db.mediaItems(latest.id) : [];
  const counts = countOf(final);
  if (latest && latest.signature === signature) return { status: 'unchanged', version: latest.version, counts, rejected };

  // Files first (content-named, so writing one that a racing import also writes is harmless).
  const rows = [];
  for (const it of final) {
    const file = store(app.slug, it.src, `m-${it.sha256.slice(0, 32)}${it.info.ext}`);
    let web_file = null, poster_file = null;
    try {
      if (it.kind === 'preview') poster_file = await posterCopy(app.slug, it.src, it.sha256, it.poster_s ?? Math.min(5, it.info.duration_s / 2));
      else web_file = await webCopy(app.slug, it.src, it.sha256, ['header', 'search', 'universal', 'feature_graphic'].includes(it.kind) ? 2400 : 1400, it.info);
    } catch (e) {
      if (e.env) throw new Error(`media import aborted (${e.message}) — nothing recorded`);
      log(`[media] ${app.slug}: no web copy for ${path.relative(root, it.src)}: ${e.message}`);   // page falls back to the full file
    }
    rows.push({ kind: it.kind, store: it.store, device: it.device, locale: it.locale, position: it.position, file, web_file, poster_file,
      sha256: it.sha256, width: it.info.width, height: it.info.height, duration_s: it.info.duration_s ?? null, poster_s: it.poster_s, bytes: it.info.bytes });
  }
  const changes = diff(prevItems, rows);
  const r = db.insertMediaSet(app.id, { source, signature, changes }, rows);
  if (!r.created) return { status: 'unchanged', version: r.set.version, counts, rejected };
  log(`[media] ${app.slug}: v${r.set.version} (${source}) — ${summary(changes)}`);
  return { status: 'created', version: r.set.version, changes, counts, rejected };
}

function countOf(items) {
  const c = {};
  for (const it of items) { const k = `${it.kind}:${it.device}`; c[k] = (c[k] || 0) + 1; }
  return c;
}
function summary(ch) {
  const parts = [];
  if (ch.added?.length) parts.push(`${ch.added.length} added`);
  if (ch.changed?.length) parts.push(`${ch.changed.length} changed`);
  if (ch.removed?.length) parts.push(`${ch.removed.length} removed`);
  return parts.join(', ') || 'no changes';
}

// ── read side (storefront) ──────────────────────────────────────────────────
const isNew = (createdAt) => !!createdAt && Date.now() - new Date(createdAt).getTime() < NEW_DAYS * 864e5;
const fileUrl = (base, slug, name) => (name ? `${base}/media/${slug}/${encodeURIComponent(name)}` : null);
const CT = { '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.mp4': 'video/mp4', '.mov': 'video/quicktime' };

// Short form for StoreApp.media (from db.mediaSummaries(), one row per app).
function summaryFor(row, slug, base, heroRow) {
  if (!row) return null;
  const raw = JSON.parse(row.counts || '{}');
  const n = (k) => Object.entries(raw).filter(([key]) => key.startsWith(k)).reduce((s, [, v]) => s + v, 0);
  return {
    version: row.version, updated_at: row.created_at, new: isNew(row.created_at),
    counts: { iphone: raw['screenshot:iphone'] || 0, ipad: raw['screenshot:ipad'] || 0, phone: raw['screenshot:phone'] || 0,
              previews: n('preview:'), art: n('header:') + n('search:') + n('universal:'), feature_graphic: n('feature_graphic:') },
    locales: JSON.parse(row.locales || '[]'),
    hero_url: heroRow ? fileUrl(base, slug, heroRow.web_file || heroRow.file) : null,
    url: `${base}/api/store/${slug}/media`,
  };
}

/** GET /api/store/<slug>/media[?version=N] */
async function detail(app, base, version) {
  const sets = await db.mediaSets(app.id);
  if (!sets.length) return { slug: app.slug, version: null, versions: [], groups: {}, locales: [] };
  const set = version ? sets.find((s) => s.version === version) : sets[0];
  if (!set) return null;
  const items = await db.mediaItems(set.id);
  const groups = {};
  for (const it of items) {
    const g = ((groups[it.store] ||= {})[it.device] ||= {});
    (g[it.locale] ||= []).push({
      kind: it.kind, position: it.position, url: fileUrl(base, app.slug, it.file),
      web_url: fileUrl(base, app.slug, it.web_file || it.file), poster_url: fileUrl(base, app.slug, it.poster_file),
      content_type: CT[path.extname(it.file)] || 'application/octet-stream', width: it.width, height: it.height,
      duration_s: it.duration_s, poster_s: it.poster_s, bytes: it.bytes, sha256: it.sha256,
    });
  }
  const locales = [...new Set(items.map((i) => i.locale).filter((l) => l !== '*'))].sort((a, b) => (a === 'en-US' ? -1 : b === 'en-US' ? 1 : a.localeCompare(b)));
  return {
    slug: app.slug, version: set.version, created_at: set.created_at, source: set.source,
    changes: JSON.parse(set.changes || '{}'), new: set === sets[0] && isNew(set.created_at), latest_version: sets[0].version,
    locales, default_locale: locales[0] || null, groups,
    versions: sets.map((s) => ({ version: s.version, date: s.created_at, source: s.source, items: s.items, changes: JSON.parse(s.changes || '{}') })),
  };
}

module.exports = { importApp, detail, summaryFor, summary, isNew, candidates, imageInfo, NEW_DAYS, MEDIA_DIR };
