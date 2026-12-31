'use strict';
/*
 * Secret scan for share links. Runs in a worker thread (server/share.js), so a large
 * or hostile file never stalls the store's downloads. No database, no network.
 */
const crypto = require('crypto');
const fs = require('fs');
const zlib = require('zlib');
const { parentPort, workerData } = require('worker_threads');

// ── secret scan ──────────────────────────────────────────────────────────────
// A shared file leaves your hands, so refuse (no override) anything that carries a live
// credential. Findings name the rule and where it was found, never the value.
const RULES = [
  ['Cloudflare Access client secret', /CF-Access-Client-Secret/i],
  ['Cloudflare Access client id', /\b[0-9a-f]{32}\.access\b/],
  ['private key (PEM)', /-----BEGIN (?:RSA |EC |DSA |OPENSSH |ENCRYPTED |PGP )?PRIVATE KEY(?: BLOCK)?-----/],
  ['live Stripe key', /\b(?:sk|rk)_live_[A-Za-z0-9]{16,}/],
  ['Stripe webhook secret', /\bwhsec_[A-Za-z0-9]{24,}/],
  ['Anthropic API key', /\bsk-ant-[A-Za-z0-9_-]{20,}/],
  ['OpenAI API key', /\bsk-(?:proj-|svcacct-|admin-)[A-Za-z0-9_-]{32,}|\bsk-[A-Za-z0-9]{48}\b/],
  ['GitHub token', /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{50,})/],
  ['AWS access key', /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/],
  ['Telegram bot token', /\b\d{8,10}:AA[A-Za-z0-9_-]{33}\b/],
  ['Slack token', /\bxox[abposr]-[A-Za-z0-9-]{10,}/],
  ['Supabase secret key', /\bsb_secret_[A-Za-z0-9_-]{20,}/],
  ['Linear API key', /\blin_api_[A-Za-z0-9]{32,}/],
  ['1Password service account token', /\bops_eyJ[A-Za-z0-9_-]{20,}/],
  ['Resend API key', /\bre_[A-Za-z0-9]{8,}_[A-Za-z0-9]{16,}/],
  ['store token', /\bss[ta]_[A-Za-z0-9_-]{43}\b/],
];
const JWT_RE = /eyJ[A-Za-z0-9_-]{8,}\.(eyJ[A-Za-z0-9_-]{8,})\.[A-Za-z0-9_-]{8,}/g;
const B64_RE = /[A-Za-z0-9+/_-]{40,8192}={0,2}/g;
const SLICE = 16 * 1024 * 1024, OVERLAP = 2048;
const MAX_ENTRY = 512 * 1024 * 1024;          // one unpacked entry
const MAX_TOTAL = 2 * 1024 * 1024 * 1024;     // all unpacked bytes, counted as really unpacked
const MAX_FILE = 2 * 1024 * 1024 * 1024, MAX_ENTRIES = 50000, MAX_MS = 10 * 60 * 1000;
const ZIP_TYPES = new Set(['apk', 'zip', 'ipa', 'msix']);
const tick = () => new Promise((r) => setImmediate(r));
const inflateRaw = (b, max) => new Promise((ok, no) => zlib.inflateRaw(b, { maxOutputLength: max }, (e, r) => (e ? no(e) : ok(r))));
const gunzip = (b, max) => new Promise((ok, no) => zlib.gunzip(b, { maxOutputLength: max }, (e, r) => (e ? no(e) : ok(r))));

function scanText(s, where, found, depth = 0) {
  for (const [rule, re] of RULES) if (re.test(s)) found.add(`${rule} — ${where}`);
  for (const m of s.matchAll(JWT_RE)) {
    try { if (/"role"\s*:\s*"service_role"/.test(Buffer.from(m[1], 'base64url').toString('utf8'))) found.add(`Supabase service_role key — ${where}`); } catch {}
  }
  if (depth === 0) {   // a key stored base64-encoded (once)
    for (const m of s.matchAll(B64_RE)) {
      const d = Buffer.from(m[0], /[-_]/.test(m[0]) ? 'base64url' : 'base64').toString('latin1');
      if (/^[\x09\x0a\x0d\x20-\x7e]{20,}/.test(d)) scanText(d, `${where} (base64)`, found, 1);
    }
  }
}
function scanBuffer(buf, where, found) {
  for (let off = 0; off < buf.length; off += SLICE) {
    const s = buf.toString('latin1', off, Math.min(buf.length, off + SLICE + OVERLAP));
    scanText(s, where, found);
    // UTF-16 text (Android string pools, plists, two-byte strings): drop the zero bytes
    if (s.includes('\x00')) scanText(s.replace(/\x00/g, ''), where, found, 1);
  }
}

// Minimal zip reader (no dependency): central directory, stored + deflate entries.
function openZip(read, size) {
  const tail = read(Math.max(0, size - 65557), Math.min(size, 65557));
  let e = -1;
  for (let i = tail.length - 22; i >= 0; i--) if (tail.readUInt32LE(i) === 0x06054b50) { e = i; break; }
  if (e < 0) throw new Error('not a zip');
  const count = tail.readUInt16LE(e + 10), cdSize = tail.readUInt32LE(e + 12), cdOff = tail.readUInt32LE(e + 16);
  if (count === 0xffff || cdSize === 0xffffffff || cdOff === 0xffffffff) throw new Error('zip64');
  if (count > MAX_ENTRIES) throw new Error('too many entries');
  const cd = read(cdOff, cdSize);
  const entries = [];
  for (let p = 0, n = 0; n < count; n++) {
    if (p + 46 > cd.length || cd.readUInt32LE(p) !== 0x02014b50) throw new Error('bad zip directory');
    const method = cd.readUInt16LE(p + 10), comp = cd.readUInt32LE(p + 20), uncomp = cd.readUInt32LE(p + 24);
    const nl = cd.readUInt16LE(p + 28), xl = cd.readUInt16LE(p + 30), cl = cd.readUInt16LE(p + 32), lho = cd.readUInt32LE(p + 42);
    entries.push({ name: cd.toString('utf8', p + 46, p + 46 + nl), method, comp, uncomp, lho });
    p += 46 + nl + xl + cl;
  }
  return { entries, async entryData(en) {
    const lh = read(en.lho, 30);
    if (lh.length < 30 || lh.readUInt32LE(0) !== 0x04034b50) throw new Error('bad zip entry');
    const raw = read(en.lho + 30 + lh.readUInt16LE(26) + lh.readUInt16LE(28), en.comp);
    if (en.method === 0) return raw;
    if (en.method === 8) return inflateRaw(raw, MAX_ENTRY);   // async: the store keeps serving meanwhile
    throw new Error('compression method ' + en.method);
  } };
}

async function scanEntryData(data, where, depth, found, unscanned, budget) {
  scanBuffer(data, where, found);
  if (data.length > 30 && data.readUInt32LE(0) === 0x04034b50) {
    if (depth >= 3) unscanned.add(`${where}: nested too deeply`);
    else await scanZip((p, l) => data.subarray(p, p + l), data.length, where, depth + 1, found, unscanned, budget);
  } else if (data.length > 18 && data[0] === 0x1f && data[1] === 0x8b) {
    if (depth >= 3) { unscanned.add(`${where}: nested too deeply`); return; }
    let g; try { g = await gunzip(data, MAX_ENTRY); } catch (e) { unscanned.add(`${where}: cannot be unpacked (${e.code || e.message})`); return; }
    if ((budget.left -= g.length) < 0) { unscanned.add(`${where}: too much to unpack`); return; }
    await scanEntryData(g, `${where} (gzip)`, depth + 1, found, unscanned, budget);
  }
}

async function scanZip(read, size, label, depth, found, unscanned, budget) {
  let z;
  try { z = openZip(read, size); } catch (e) { unscanned.add(`${label}: cannot read the zip (${e.message})`); return; }
  const seen = new Set();
  for (const en of z.entries) {
    if (en.name.endsWith('/')) continue;
    const where = depth ? `${label} › ${en.name}` : en.name;
    if (seen.has(en.lho)) { unscanned.add(`${where}: entries share data (malformed zip)`); continue; }
    seen.add(en.lho);
    if (Date.now() > budget.until) { unscanned.add('scan took too long'); return; }
    if (en.comp > MAX_ENTRY) { unscanned.add(`${where}: too large to scan`); continue; }
    let data;
    try { data = await z.entryData(en); } catch (e) { unscanned.add(`${where}: cannot be unpacked (${e.code || e.message})`); continue; }
    if ((budget.left -= data.length) < 0) { unscanned.add(`${where}: too much to unpack`); return; }
    await scanEntryData(data, where, depth, found, unscanned, budget);
    await tick();
  }
}

/** Returns { blocked, unscanned, sha256, size }. Never contains a secret value. */
async function scanFileHere(fp, type) {
  const found = new Set(), unscanned = new Set(), hash = crypto.createHash('sha256');
  const st = fs.statSync(fp);
  if (st.size > MAX_FILE) return { blocked: [], unscanned: ['file is too large to scan'], sha256: null, size: st.size };
  const fd = fs.openSync(fp, 'r');
  try {
    const read = (p, l) => { const b = Buffer.allocUnsafe(Math.max(0, l)); let got = 0; while (got < l) { const n = fs.readSync(fd, b, got, l - got, p + got); if (!n) break; got += n; } return b.subarray(0, got); };
    // whole file, byte by byte: catches stored entries, appended data and every non-zip type
    for (let off = 0; off < st.size; off += SLICE) {
      const chunk = read(off, Math.min(SLICE + OVERLAP, st.size - off));
      hash.update(chunk.subarray(0, Math.min(SLICE, chunk.length)));
      scanBuffer(chunk, 'file', found); await tick();
    }
    if (ZIP_TYPES.has(type)) await scanZip(read, st.size, 'file', 0, found, unscanned, { left: MAX_TOTAL, until: Date.now() + MAX_MS });
    else unscanned.add(`cannot look inside a .${type} file`);
  } finally { fs.closeSync(fd); }
  return { blocked: [...found], unscanned: [...unscanned], sha256: hash.digest('hex'), size: st.size };
}

module.exports = { scanFileHere };
if (parentPort && workerData) {
  scanFileHere(workerData.fp, workerData.type)
    .then((r) => parentPort.postMessage(r))
    .catch((e) => parentPort.postMessage({ blocked: [], unscanned: ['the check failed: ' + e.message], sha256: null, size: 0 }));
}
