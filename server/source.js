'use strict';
const fs = require('fs');
const path = require('path');
const config = require('./config');

/** The app's source on this computer (a git app's working copy exists after its first build), or null. */
function sourceDir(app) {
  if (app.source_type === 'local') return app.source_path;
  const ws = path.join(config.WORKSPACES_DIR, app.slug);
  if (app.source_type !== 'git' || !fs.existsSync(path.join(ws, 'fastlane'))) return null;
  // What is read here is shown to the public. A link in a cloned project could point at any file on
  // this computer, so a fastlane folder with links is not read at all.
  (function walk(p) {
    const st = fs.lstatSync(p);
    if (st.isSymbolicLink()) throw Object.assign(new Error(`${path.relative(ws, p)} is a link; the fastlane folder of a git app must hold real files`), { status: 400 });
    if (st.isDirectory()) for (const n of fs.readdirSync(p)) walk(path.join(p, n));
  })(path.join(ws, 'fastlane'));
  return ws;
}
module.exports = sourceDir;
