'use strict';
const fs = require('fs');
const path = require('path');
const config = require('./config');

/** The app's source on this computer (a git app's working copy exists after its first build), or null. */
function sourceDir(app) {
  if (app.source_type !== 'git' && app.source_type !== 'local') return null;
  const ws = app.source_type === 'local' ? app.source_path : path.join(config.WORKSPACES_DIR, app.slug);
  const root = path.join(ws, 'fastlane');
  if (!fs.lstatSync(root, { throwIfNoEntry: false })) return null;
  // What is read here is shown to the public. A link, in the project or left by its build script, could
  // point at any file on this computer, and a pipe would block the store: only plain files and folders.
  (function walk(p) {
    const st = fs.lstatSync(p);
    if (!st.isDirectory() && !st.isFile()) throw Object.assign(new Error(`${path.relative(ws, p)} is a link or a special file; the fastlane folder must hold real files`), { status: 400 });
    // of the top folder only the parts the store reads
    if (st.isDirectory()) for (const n of fs.readdirSync(p)) if (p !== root || ['metadata', 'screenshots', 'previews', 'creative'].includes(n)) walk(path.join(p, n));
  })(root);
  return ws;
}
module.exports = sourceDir;
