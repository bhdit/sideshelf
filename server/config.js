'use strict';
// Every setting in one place. Values come from the environment, then from .env, then the default here.
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const envFile = process.env.ENV_FILE || path.join(ROOT, '.env');
if (fs.existsSync(envFile)) {
  for (const line of fs.readFileSync(envFile, 'utf8').split('\n')) {
    const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].trim();
  }
}
const env = (k, d = '') => process.env[k] || d;

const PORT = Number(env('PORT', '8096'));
const PUBLIC_PORT = Number(env('PUBLIC_PORT', '8097'));
const SHARE_PORT = Number(env('SHARE_PORT', '8098'));
const DATA_DIR = path.resolve(ROOT, env('DATA_DIR', 'data'));
const dir = (name) => { const p = path.join(DATA_DIR, name); fs.mkdirSync(p, { recursive: true }); return p; };
fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });

module.exports = {
  ROOT, DATA_DIR, PORT, PUBLIC_PORT, SHARE_PORT,
  STORE_NAME: env('STORE_NAME', 'Sideshelf'),
  // The AGPL asks a changed version to offer its users the source: the store and share pages link here.
  SOURCE_URL: env('SOURCE_URL', 'https://github.com/bhdit/sideshelf'),
  // Admin port: this computer only, unless you change it. Phones use the public port.
  HOST: env('HOST', '127.0.0.1'),
  PUBLIC_HOST: env('PUBLIC_HOST', '127.0.0.1'),
  SHARE_HOST: env('SHARE_HOST', '127.0.0.1'),
  // The address phones use; put into install links.
  PUBLIC_BASE: env('PUBLIC_BASE', `http://localhost:${PUBLIC_PORT}`).replace(/\/+$/, ''),
  ADMIN_TOKEN: env('ADMIN_TOKEN'),
  // Host names the admin port answers to (stops DNS rebinding). Add yours when it sits behind a proxy.
  ADMIN_HOSTS: new Set((env('ADMIN_HOSTS') ? env('ADMIN_HOSTS').split(',') : [])
    .concat(`localhost:${PORT}`, `127.0.0.1:${PORT}`, `[::1]:${PORT}`).map((s) => s.trim().toLowerCase()).filter(Boolean)),
  // Host names the store page answers to, besides PUBLIC_BASE, IP addresses and local names.
  PUBLIC_HOSTS: new Set([new URL(env('PUBLIC_BASE', 'http://localhost')).hostname, ...env('PUBLIC_HOSTS').split(',')].map((s) => s.trim().toLowerCase()).filter(Boolean)),
  DB_PATH: path.join(DATA_DIR, 'store.db'),
  BACKUP_DIR: dir('backup'), ARTIFACTS_DIR: dir('artifacts'), WORKSPACES_DIR: dir('workspaces'),
  OUT_DIR: dir('out'), LOGS_DIR: dir('logs'), ICON_DIR: dir('icons'), MEDIA_DIR: dir('media'),
  KEYSTORE_PATH: path.resolve(ROOT, env('KEYSTORE_PATH', path.join(DATA_DIR, 'keystore', 'store.jks'))),
  KEYSTORE_PASS: env('KEYSTORE_PASS'), KEY_ALIAS: env('KEY_ALIAS', 'store'), KEY_PASS: env('KEY_PASS') || env('KEYSTORE_PASS'),
  DOCKER_PREFIX: env('DOCKER_PREFIX', 'sideshelf'),       // names of images, volumes and containers
  BUILDER_PLATFORM: env('BUILDER_PLATFORM', 'linux/amd64'), // Google ships the Android tools for x86-64 Linux only
  BUILDER_CPUS: env('BUILDER_CPUS'),
  BUILDER_MEMORY: env('BUILDER_MEMORY', '7g'),
  BUILD_TIMEOUT_MIN: Number(env('BUILD_TIMEOUT_MIN', '90')),
  APK_TOOLS: env('APK_TOOLS', 'docker'),                  // or a local .../Android/sdk/build-tools/<version> folder
  MAX_ARTIFACT_BYTES: Number(env('MAX_ARTIFACT_BYTES', String(2 * 1024 ** 3))),
  PLAY_SA: env('PLAY_SA'), ASC_KEY: env('ASC_KEY'),
};
