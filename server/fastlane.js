'use strict';
// Fills an app's store page from its fastlane folder, the same one that feeds Google Play and the App Store:
//
//   <project>/fastlane/metadata/android/<locale>/
//     short_description.txt  full_description.txt
//     images/phoneScreenshots/*.png|jpg   (shown in file-name order)
//     changelogs/<versionCode>.txt        (or default.txt) -> that build's release notes
//
// Read after every successful build; CI can send the same fields to POST /api/v1/apps/<slug>/listing.
// title.txt is not used: store titles carry keywords, this store shows the plain name.
const fs = require('fs');
const path = require('path');
const db = require('./db');
const storefront = require('./storefront');
const sourceDir = require('./source');

const LOCALES = ['en-US', 'en-GB', 'en'];   // first one present wins, else the app's own language
const LIMITS = { tagline: 80, description: 4000, notes: 4000 };
const IMG = /\.(png|jpe?g|webp)$/i;

const readText = (p) => (fs.existsSync(p) ? fs.readFileSync(p, 'utf8').trim() : null);

function androidDir(root) {
  const base = path.join(root, 'fastlane', 'metadata', 'android');
  if (!fs.existsSync(base)) return null;
  for (const l of LOCALES) if (fs.existsSync(path.join(base, l))) return path.join(base, l);
  const own = fs.readdirSync(base, { withFileTypes: true }).filter((d) => d.isDirectory() && /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(d.name)).map((d) => d.name).sort();
  return own.length ? path.join(base, own[0]) : null;
}

/** Reads a fastlane android/<locale> folder into plain fields + screenshot bytes. */
function readListing(dir, versionCode) {
  const shotsDir = path.join(dir, 'images', 'phoneScreenshots');
  const shots = fs.existsSync(shotsDir)
    ? fs.readdirSync(shotsDir).filter((f) => IMG.test(f)).sort().map((f) => fs.readFileSync(path.join(shotsDir, f)))
    : null;
  const notes = (versionCode != null && readText(path.join(dir, 'changelogs', `${versionCode}.txt`)))
    || readText(path.join(dir, 'changelogs', 'default.txt'));
  return {
    title: readText(path.join(dir, 'title.txt')),
    short_description: readText(path.join(dir, 'short_description.txt')),
    full_description: readText(path.join(dir, 'full_description.txt')),
    screenshots: shots,
    changelog: notes,
  };
}

/**
 * Applies listing fields to an app. Only what is present changes: a missing file leaves the
 * store's value alone, so an app can keep part of its listing in the dashboard.
 * `build` (optional): the build these release notes belong to; notes already on it win.
 */
async function applyListing(app, l, build) {
  const changed = [];
  const patch = {};
  if (l.short_description) patch.tagline = l.short_description.slice(0, LIMITS.tagline);
  if (l.full_description) patch.description = l.full_description.slice(0, LIMITS.description);
  for (const k of Object.keys(patch)) if (patch[k] === app[k]) delete patch[k];
  if (Object.keys(patch).length) { await db.updateApp(app.slug, patch); changed.push(...Object.keys(patch)); }
  if (l.screenshots && l.screenshots.length) {
    const cur = app.screenshots;
    const before = JSON.stringify(Array.isArray(cur) ? cur : JSON.parse(cur || '[]'));
    const after = JSON.stringify(await storefront.setScreenshots(app.slug, l.screenshots));
    if (before !== after) changed.push(`screenshots(${l.screenshots.length})`);
  }
  if (build && l.changelog && !build.release_notes) {
    await db.updateBuild(build.id, { release_notes: l.changelog.slice(0, LIMITS.notes) });
    changed.push('release_notes');
  }
  return changed;
}

/** null = there is no listing folder. */
async function importFromSource(app, build) {
  const root = sourceDir(app), dir = root && androidDir(root);
  return dir ? applyListing(app, readListing(dir, build?.version_code), build) : null;
}

module.exports = { importFromSource, applyListing };
