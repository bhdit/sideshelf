#!/usr/bin/env node
'use strict';
/*
 * Gets the store ready. Safe to run again: it never replaces an existing setting or signing key.
 *   node setup.js                      settings, signing key, Android builder image, MCP server
 *   node setup.js --lan                also open the store page to phones on your network
 *   node setup.js --builder flutter    also prepare a builder: flutter or gradle-jdk21
 *   node setup.js --rebuild            build the images again (newer tools)
 *   node setup.js --no-docker          settings only: a store that takes uploads needs APK_TOOLS then
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const args = process.argv.slice(2);
const has = (f) => args.includes(f);
const extra = args.flatMap((a, i) => (a === '--builder' ? [args[i + 1]] : []));
const known = new Set(['--lan', '--builder', '--rebuild', '--no-docker', ...extra]);
const die = (m) => { console.error(`\n✗ ${m}`); process.exit(1); };
if (args.some((a) => !known.has(a)) || extra.some((b) => !['gradle', 'flutter', 'gradle-jdk21'].includes(b)))
  die('usage: node setup.js [--lan] [--builder flutter|gradle-jdk21] [--rebuild] [--no-docker]');
const [maj, min] = process.versions.node.split('.').map(Number);
if (maj < 22 || (maj === 22 && min < 13)) die(`Node 22.13 or newer is needed (this is ${process.versions.node})`);

// 1. settings
const file = process.env.ENV_FILE || path.join(__dirname, '.env');
const lines = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n') : fs.readFileSync(path.join(__dirname, '.env.example'), 'utf8').split('\n');
const get = (k) => lines.find((l) => l.startsWith(`${k}=`))?.slice(k.length + 1).trim() || '';
const set = (k, v) => { const i = lines.findIndex((l) => l.startsWith(`${k}=`) || l.startsWith(`# ${k}=`)); if (i < 0) lines.push(`${k}=${v}`); else lines[i] = `${k}=${v}`; };
if (!get('ADMIN_TOKEN')) set('ADMIN_TOKEN', `ssa_${crypto.randomBytes(32).toString('base64url')}`);
if (!get('KEYSTORE_PASS')) set('KEYSTORE_PASS', crypto.randomBytes(24).toString('base64url'));
if (has('--lan')) {
  const nets = Object.entries(os.networkInterfaces()).filter(([n]) => !/^(docker|br-|veth|utun|tun|tap|tailscale|bridge|vmnet|virbr)/.test(n)).flatMap(([, a]) => a);
  const ip = nets.find((a) => a.family === 'IPv4' && !a.internal && /^(192\.168|10|172\.(1[6-9]|2\d|3[01]))\./.test(a.address))?.address;
  if (!ip) die('could not find this computer\'s address on your network: set PUBLIC_HOST and PUBLIC_BASE in .env by hand');
  set('PUBLIC_HOST', '0.0.0.0');
  set('PUBLIC_BASE', `http://${ip}:${get('PUBLIC_PORT') || 8097}`);
}
fs.writeFileSync(file, lines.join('\n'), { mode: 0o600 });
fs.chmodSync(file, 0o600);
console.log(`✓ settings in ${file}`);
const config = require('./server/config');

// 2. builder images   3. signing key
if (!has('--no-docker')) {
  const docker = (a, opt = {}) => spawnSync('docker', a, { stdio: 'inherit', ...opt });
  if (docker(['info'], { stdio: 'ignore' }).status !== 0) die('Docker is not running (or not installed). Start it and run this again.');
  const base = `${config.DOCKER_PREFIX}-builder-gradle:latest`;
  // Each image carries a hash of its files (and of the image below it), so an update of this repository rebuilds it.
  const files = (b) => fs.readdirSync(path.join(__dirname, 'builder', b)).sort().map((f) => f + fs.readFileSync(path.join(__dirname, 'builder', b, f), 'utf8')).join();
  const hash = (b) => crypto.createHash('sha256').update(files('gradle') + (b === 'gradle' ? '' : files(b))).digest('hex').slice(0, 16);
  const made = (b) => { const r = spawnSync('docker', ['image', 'inspect', '-f', '{{index .Config.Labels "store.source"}}', `${config.DOCKER_PREFIX}-builder-${b}:latest`]); return r.status === 0 ? r.stdout.toString().trim() : null; };
  for (const b of new Set(['gradle', ...extra, ...['gradle-jdk21', 'flutter'].filter((x) => made(x) !== null)])) {
    const image = `${config.DOCKER_PREFIX}-builder-${b}:latest`;
    if (!has('--rebuild') && made(b) === hash(b)) { console.log(`✓ builder "${b}" is ready`); continue; }
    console.log(`… building "${b}". The first time this downloads 1 to 3 GB.`);
    const r = docker(['build', '--platform', config.BUILDER_PLATFORM, ...(has('--rebuild') ? ['--no-cache'] : []),
      ...(b === 'gradle' ? [] : ['--build-arg', `BASE=${base}`]), '--label', `store.source=${hash(b)}`, '-t', image, path.join(__dirname, 'builder', b)]);
    if (r.status !== 0) die(`the "${b}" builder image did not build, see above`);
    // the volume keeps the old SDK otherwise; it fails harmlessly when there is none
    if (has('--rebuild')) docker(['volume', 'rm', `${config.DOCKER_PREFIX}-sdk-${b}`], { stdio: 'ignore' });
    console.log(`✓ builder "${b}" is ready`);
  }
  if (!fs.existsSync(config.KEYSTORE_PATH)) {
    const dir = path.dirname(config.KEYSTORE_PATH);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const r = docker(['run', '--rm', '--network', 'none', '--platform', config.BUILDER_PLATFORM, '--user', `${process.getuid?.() ?? 0}:${process.getgid?.() ?? 0}`,
      '--mount', `type=bind,src=${dir},dst=/keystore`, '-e', 'KEYSTORE_PASS', '-e', 'KEY_PASS', '--entrypoint', 'keytool', base,
      '-genkeypair', '-keystore', `/keystore/${path.basename(config.KEYSTORE_PATH)}`, '-storetype', 'PKCS12', '-alias', config.KEY_ALIAS,
      '-keyalg', 'RSA', '-keysize', '4096', '-validity', '18250', '-dname', 'CN=App Store', '-storepass:env', 'KEYSTORE_PASS', '-keypass:env', 'KEY_PASS'],
    { env: { ...process.env, KEYSTORE_PASS: config.KEYSTORE_PASS, KEY_PASS: config.KEYSTORE_PASS } });
    if (r.status !== 0 || !fs.existsSync(config.KEYSTORE_PATH)) die('could not make the signing key, see above');
    fs.chmodSync(config.KEYSTORE_PATH, 0o600);
    console.log(`✓ signing key made: ${config.KEYSTORE_PATH}`);
  }
}
// 4. the MCP server's two packages. The store itself needs none, so a failure here is not fatal.
const npm = spawnSync('npm', ['ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund', '--loglevel=error'], { cwd: path.join(__dirname, 'mcp'), stdio: 'inherit', shell: process.platform === 'win32' });
console.log(npm.status === 0 ? '✓ MCP server is ready' : '! MCP packages did not install. The store works without them; try "npm ci" in the mcp folder later.');
console.log(`
Ready. Start the store:   npm start
  Admin:   http://localhost:${config.PORT}/admin   (sign in with ADMIN_TOKEN from ${path.basename(file)})
  Phones:  ${config.PUBLIC_BASE}

Back up ${path.relative(process.cwd(), config.KEYSTORE_PATH) || config.KEYSTORE_PATH} and .env now. Without that key you can never update
an app people have already installed.`);
