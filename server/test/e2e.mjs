// Builds one app for real, through a running store. Needs Docker and the builder image.
//   ENV_FILE=.env node server/test/e2e.mjs <builder> <folder or https:// or git address>
import fs from 'node:fs';
import path from 'node:path';
const env = Object.fromEntries(fs.readFileSync(process.env.ENV_FILE || '.env', 'utf8').split('\n').map((l) => /^([A-Z0-9_]+)=(.*)$/.exec(l)).filter(Boolean).map((m) => [m[1], m[2].trim()]));
const [builder, src] = process.argv.slice(2), local = fs.existsSync(src);
const api = async (method, p, body) => {
  const r = await fetch(`http://localhost:${env.PORT}/api${p}`, { method, headers: { authorization: `Bearer ${env.ADMIN_TOKEN}` }, body: body && JSON.stringify(body) });
  const t = await r.text(); if (!r.ok) throw new Error(`${method} ${p}: ${r.status} ${t}`);
  return p.endsWith('/log') ? t : JSON.parse(t);
};
const name = `e2e ${builder} ${Date.now()}`;
const app = await api('POST', '/apps', { name, builder, ...(local ? { source_type: 'local', source_path: path.resolve(src) } : { source_type: 'git', repo_url: src }) });
let b = await api('POST', `/apps/${app.slug}/build`, {});
while (['queued', 'running'].includes(b.status)) { await new Promise((r) => setTimeout(r, 3000)); b = await api('GET', `/builds/${b.id}`); }
if (b.status !== 'success') { console.log((await api('GET', `/builds/${b.id}/log`)).split('\n').slice(-80).join('\n')); console.error(`✗ ${b.error}`); process.exit(1); }
const file = await fetch(`http://localhost:${env.PUBLIC_PORT}/download/${app.slug}/latest.apk`);
if (!file.ok || (await file.arrayBuffer()).byteLength !== b.size_bytes) throw new Error('the published file is not the built one');
// leave the package id free for the next run
await api('PATCH', `/apps/${app.slug}`, { archived: true }); await api('DELETE', `/apps/${app.slug}/identity/android`);
console.log(`✓ ${builder}: ${b.package_name} ${b.version_name} (${b.version_code}), signed and published`);
