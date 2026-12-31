'use strict';
// Reads an APK with Google's own tools (aapt2, apksigner). By default they run inside the builder
// image with no network, so the host needs no Android SDK and a hostile file stays in a container.
const path = require('path');
const { spawn } = require('child_process');
const config = require('./config');

// Children never inherit the store's secrets; a step that needs one gets it explicitly.
function childEnv(extra = {}) {
  const e = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
  for (const k of ['ADMIN_TOKEN', 'KEYSTORE_PASS', 'KEY_PASS']) delete e[k];
  return { ...e, ...extra };
}
function sh(cmd, args, { timeout = 180_000, binary = false, max = 128 * 1048576 } = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], env: childEnv() });
    const out = [], err = []; let size = 0, over = false;
    const keep = (to) => (d) => { size += d.length; if (size > max) { over = true; p.kill('SIGKILL'); } else to.push(d); };
    const t = setTimeout(() => p.kill('SIGKILL'), timeout);
    p.stdout.on('data', keep(out));
    p.stderr.on('data', keep(err));
    p.on('error', (e) => { clearTimeout(t); reject(e.code === 'ENOENT' ? new Error(`${cmd} is not installed`) : e); });
    p.on('close', (code, sig) => {
      clearTimeout(t);
      if (over) return reject(new Error(`${path.basename(cmd)}: more than ${Math.round(max / 1048576)} MB of output`));
      const stdout = Buffer.concat(out);
      if (code === 0) return resolve(binary ? stdout : stdout.toString());
      const said = (Buffer.concat(err).toString() || stdout.toString()).trim().slice(0, 400);
      reject(Object.assign(new Error(`${path.basename(cmd)} ${sig ? `killed (${sig})` : `exit ${code}`}: ${said}`), { code }));
    });
  });
}

const baseImage = () => `${config.DOCKER_PREFIX}-builder-gradle:latest`;
function tool(name, args, file) {
  if (config.APK_TOOLS !== 'docker') return sh(path.join(config.APK_TOOLS, name), [...args, file]);
  return sh('docker', ['run', '--rm', '--network', 'none', '--platform', config.BUILDER_PLATFORM,
    '--mount', `type=bind,src=${path.resolve(file)},dst=/in.apk,readonly`,
    '--entrypoint', '/usr/local/bin/android-tool.sh', baseImage(), name, ...args, '/in.apk'])
    .catch((e) => {
      if (/docker is not installed|No such image|pull access denied|Unable to find image|Cannot connect to the Docker/i.test(e.message))
        throw Object.assign(new Error('Docker or the builder image is missing: start Docker, then run "node setup.js"'), { env: true });
      throw e;
    });
}

async function inspectApk(file) {
  const out = await tool('aapt2', ['dump', 'badging'], file).catch((e) => { throw e.env ? e : new Error('not a readable APK'); });
  const pkg = out.match(/^package: name='([^']+)' versionCode='(\d+)' versionName='([^']*)'/m);
  if (!pkg) throw new Error('not a readable APK (aapt2 found no package line)');
  const sdk = out.match(/^(?:minSdkVersion|sdkVersion):'(\d+)'/m);
  // `verify` fails on a missing or broken signature, which is exactly what should be refused.
  const certs = await tool('apksigner', ['verify', '--print-certs'], file)
    .catch((e) => { throw e.env ? e : new Error('the APK is not signed, or its signature does not verify'); });
  const digests = [...certs.matchAll(/certificate SHA-256 digest: ([0-9a-f]{64})/g)].map((m) => m[1]).sort();
  if (!digests.length) throw new Error('the APK has no signer certificate');
  const debug = /certificate DN: .*CN=Android Debug/.test(certs);   // a throwaway key, made per computer
  return {
    package_name: pkg[1], version_code: Number(pkg[2]), version_name: pkg[3], min_os: sdk?.[1] || null,
    signer: `${debug ? 'apk-debug' : 'apk-cert-sha256'}:${digests.join(',')}`,
  };
}
module.exports = { sh, tool, inspectApk, childEnv, baseImage };
