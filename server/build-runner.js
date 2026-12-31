'use strict';
/*
 * Builds apps, one at a time (Gradle is hungry). For each queued build:
 *   1. get the source: git clone/fetch into data/workspaces, or a folder on this computer
 *   2. build it in a container that has the source and nothing else -> unsigned APK
 *   3. sign it in a second container that has the key and no network. The project's own build
 *      scripts never see the keystore or its password.
 *   4. inspect the signed APK, file it, publish it
 */
const fs = require('fs');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const db = require('./db');
const config = require('./config');
const { inspectApk, childEnv, baseImage } = require('./apk');

const image = (builder) => `${config.DOCKER_PREFIX}-builder-${builder}:latest`;
const container = (id) => `${config.DOCKER_PREFIX}-build-${id}`;
const bind = (src, dst, ro) => ['--mount', `type=bind,src=${src},dst=${dst}${ro ? ',readonly' : ''}`];
let current = null;   // { id, stop } while a build runs

// Runs a command, writes its output to the log, resolves with the exit code.
function run(cmd, args, log, env) {
  return new Promise((resolve) => {
    log.write(`\n$ ${cmd} ${args.join(' ')}\n`);
    const p = spawn(cmd, args, { env: childEnv(env), stdio: ['ignore', 'pipe', 'pipe'] });
    p.stdout.on('data', (d) => log.write(d));
    p.stderr.on('data', (d) => log.write(d));
    p.on('close', (code) => resolve(code));
    p.on('error', (e) => { log.write(`could not start ${cmd}: ${e.message}\n`); resolve(-1); });
  });
}
const ok = (cmd, args) => { try { execFileSync(cmd, args, { stdio: 'ignore', env: childEnv() }); return true; } catch { return false; } };

async function prepareSource(app, ref, log) {
  if (app.source_type === 'upload') throw new Error('this app has no source: upload a finished file instead');
  if (app.source_type === 'local') {
    if (!fs.existsSync(app.source_path)) throw new Error(`source folder not found: ${app.source_path}`);
    return app.source_path;
  }
  const ws = path.join(config.WORKSPACES_DIR, app.slug);
  const git = (...a) => run('git', ['-C', ws, ...a], log);
  // A new clone every time. The last build could write to this folder, .git included, and git runs
  // hooks and commands it finds there: used again, it would let a project run code outside its container.
  fs.rmSync(ws, { recursive: true, force: true });
  if (await run('git', ['clone', '--', app.repo_url, ws], log)) throw new Error('git clone failed: check the address, and that this computer may read the repository');
  // a branch means its newest commit on the server; a tag or commit id is used as it is
  const remote = ok('git', ['-C', ws, 'rev-parse', '--verify', '--quiet', `refs/remotes/origin/${ref}`]);
  if (await git('checkout', '--detach', '--force', remote ? `origin/${ref}` : ref)) throw new Error(`git has no branch, tag or commit "${ref}"`);
  if (fs.existsSync(path.join(ws, '.gitmodules'))) {
    // The project chooses these addresses, so they are fetched without this user's keys, passwords or git
    // settings: otherwise a project could name one of your private repositories and read it.
    const home = fs.mkdtempSync(path.join(config.OUT_DIR, 'home-'));
    try {
      if (await run('git', ['-C', ws, 'submodule', 'update', '--init', '--recursive'], log, { HOME: home, XDG_CONFIG_HOME: home, GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_SYSTEM: '/dev/null', GIT_ASKPASS: 'false', SSH_ASKPASS: 'false', GIT_SSH_COMMAND: 'false', SSH_AUTH_SOCK: '', GIT_ALLOW_PROTOCOL: 'https' }))
        throw new Error('a git submodule could not be fetched. Only public https submodules work; for private ones use a folder on this computer');
    } finally { fs.rmSync(home, { recursive: true, force: true }); }
  }
  return ws;
}

async function runBuild(build) {
  const app = await db.getAppById(build.app_id);
  const ref = build.git_ref || app.default_ref;
  const logPath = path.join(config.LOGS_DIR, `build-${build.id}.log`);
  const log = fs.createWriteStream(logPath, { flags: 'w' });
  // Two folders: the project can write to the first, only our signing step writes to the second,
  // and only the second is ever read back here.
  const work = path.join(config.OUT_DIR, String(build.id)), built = path.join(work, 'built'), signed = path.join(work, 'signed');
  fs.rmSync(work, { recursive: true, force: true });
  for (const d of [built, signed]) fs.mkdirSync(d, { recursive: true });
  let stopped = null;
  const name = container(build.id);
  const stop = (why) => { stopped = why; spawn('docker', ['kill', name], { stdio: 'ignore', env: childEnv() }).on('error', () => {}); };
  current = { id: build.id, stop };
  const timer = setTimeout(() => stop(`the build took longer than ${config.BUILD_TIMEOUT_MIN} minutes`), config.BUILD_TIMEOUT_MIN * 60_000);
  const step = (code, msg) => { if (stopped) throw new Error(stopped); if (code !== 0) throw new Error(`${msg} (exit ${code})`); };

  await db.updateBuild(build.id, { status: 'running', started_at: new Date().toISOString(), log_path: logPath });
  log.write(`=== build #${build.id}: ${app.name} (${app.slug}) ${app.source_type === 'git' ? ref : app.source_path} ===\n`);
  try {
    if (!ok('docker', ['info'])) throw new Error('Docker is not running');
    for (const i of new Set([image(app.builder), baseImage()]))
      if (!ok('docker', ['image', 'inspect', i])) throw new Error(`builder image missing: run "node setup.js --builder ${app.builder}"`);
    if (!config.KEYSTORE_PASS || !fs.existsSync(config.KEYSTORE_PATH)) throw new Error('no signing key: run "node setup.js"');

    const src = await prepareSource(app, ref, log);
    step(0);
    let sha = null;
    try { sha = execFileSync('git', ['-C', src, 'rev-parse', 'HEAD'], { stdio: ['ignore', 'pipe', 'ignore'], env: childEnv() }).toString().trim(); } catch {}

    ok('docker', ['rm', '-f', name]);     // left over from a crash
    step(await run('docker', ['run', '--rm', '--name', name, '--platform', config.BUILDER_PLATFORM,
      '--cpu-shares', '256', ...(config.BUILDER_CPUS ? ['--cpus', config.BUILDER_CPUS] : []),
      '--memory', config.BUILDER_MEMORY, '--memory-swap', config.BUILDER_MEMORY,
      // SDK parts and packages fetched by a build are kept, one SDK volume per builder
      '-v', `${config.DOCKER_PREFIX}-sdk-${app.builder}:/opt/android-sdk`,
      '-v', `${config.DOCKER_PREFIX}-gradle-cache:/gradle-cache`, '-v', `${config.DOCKER_PREFIX}-pub-cache:/pub-cache`,
      ...bind(src, '/workspace'), ...bind(built, '/out'),
      // your own repository: a build must not leave git hooks that run when you next use git there
      ...(app.source_type === 'local' && fs.existsSync(path.join(src, '.git')) ? bind(path.join(src, '.git'), '/workspace/.git', true) : []),
      '-e', `SOURCE_TYPE=${app.source_type}`, '-e', `GRADLE_MODULE=${app.gradle_module}`, '-e', `GRADLE_TASK=${app.gradle_task}`, '-e', `BUILD_ARGS=${app.build_args || ''}`,
      ...(process.platform === 'linux' ? ['-e', `HOST_UID=${process.getuid()}`, '-e', `HOST_GID=${process.getgid()}`] : []),
      image(app.builder)], log), 'the build failed, see the log');

    // "-e NAME" without a value takes it from the environment, so no password reaches the log or `ps`.
    step(await run('docker', ['run', '--rm', '--name', name, '--platform', config.BUILDER_PLATFORM, '--network', 'none',
      ...bind(built, '/in', true), ...bind(signed, '/out'), ...bind(path.dirname(config.KEYSTORE_PATH), '/keystore', true),
      '-e', `KEYSTORE=/keystore/${path.basename(config.KEYSTORE_PATH)}`, '-e', `KEY_ALIAS=${config.KEY_ALIAS}`, '-e', 'KEYSTORE_PASS', '-e', 'KEY_PASS',
      '--entrypoint', '/usr/local/bin/sign.sh', baseImage()], log, { KEYSTORE_PASS: config.KEYSTORE_PASS, KEY_PASS: config.KEY_PASS }), 'signing failed, see the log');

    const apk = path.join(signed, 'app.apk');
    const meta = await inspectApk(apk);
    const newest = await db.maxVersionCode(app.id, 'android', build.channel);
    if (newest != null && meta.version_code < newest) throw new Error(`version code ${meta.version_code} is lower than the published ${newest}`);
    const sha256 = require('crypto').createHash('sha256').update(fs.readFileSync(apk)).digest('hex');
    const destDir = path.join(config.ARTIFACTS_DIR, app.slug, 'android');
    fs.mkdirSync(destDir, { recursive: true });
    const dest = path.join(destDir, `${meta.version_code}-${sha256.slice(0, 8)}-b${build.id}.apk`);
    fs.copyFileSync(apk, dest);
    try {
      await db.updateBuild(build.id, { status: 'success', ...meta, git_sha: sha, artifact_path: dest, artifact_sha256: sha256,
        size_bytes: fs.statSync(dest).size, signed: true, finished_at: new Date().toISOString() });
    } catch (e) { fs.rmSync(dest, { force: true }); throw e; }   // refused by the identity pin
    if (!app.package_name) await db.updateApp(app.slug, { package_name: meta.package_name });

    // Store page from the project's fastlane folder. A broken listing never fails a good build.
    const fastlane = require('./fastlane'), media = require('./media');
    try {
      const changed = await fastlane.importFromSource(app, { id: build.id, version_code: meta.version_code, release_notes: build.release_notes });
      if (changed) log.write(`==> store listing: ${changed.join(', ') || 'unchanged'}\n`);
      const r = await media.importApp(app, `build #${build.id}`, (l) => log.write(l + '\n'));
      if (r.status !== 'none') log.write(`==> store media: ${r.status} (v${r.version})\n`);
    } catch (e) { log.write(`==> store listing not imported: ${e.message}\n`); }
    log.write(`\n=== SUCCESS: ${meta.package_name} v${meta.version_name} (${meta.version_code}) ===\n`);
  } catch (e) {
    await db.updateBuild(build.id, { status: stopped === 'canceled' ? 'canceled' : 'failed', error: e.message, finished_at: new Date().toISOString() });
    log.write(`\n=== FAILED: ${e.message} ===\n`);
  } finally {
    clearTimeout(timer); current = null; log.end();
    try { fs.rmSync(work, { recursive: true, force: true }); } catch (e) { console.error('[build] cleanup:', e.message); }
  }
}

let running = false;
async function tick() {
  if (running) return;
  running = true;
  try { for (let b; (b = await db.nextQueued());) await runBuild(b); }
  catch (e) { console.error('[build]', e); }
  finally { running = false; }
}
async function cancel(id) {
  const b = await db.getBuild(id);
  if (!b) return null;
  if (b.status === 'queued') return db.updateBuild(id, { status: 'canceled', error: 'canceled', finished_at: new Date().toISOString() });
  if (current?.id === id) { current.stop('canceled'); return { ...b, status: 'canceling' }; }
  throw Object.assign(new Error(`build #${id} is already ${b.status}`), { status: 409 });
}
async function start() { await db.resetStaleBuilds(); setInterval(tick, 5000); tick(); }
module.exports = { start, tick, cancel };
