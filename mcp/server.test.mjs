// Starts a real store and talks to the MCP server the way an assistant does: JSON lines over stdio.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import readline from 'node:readline';

const ROOT = path.join(import.meta.dirname, '..'), TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'store-mcp-'));
const TOKEN = 'ssa_' + 'test'.repeat(10);
const freePort = () => new Promise((r) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });

test('an assistant can add an app, publish a file, share it and switch the link off', async () => {
  const [PORT, PUBLIC_PORT, SHARE_PORT] = [await freePort(), await freePort(), await freePort()];
  const env = { PATH: process.env.PATH, HOME: TMP, ENV_FILE: '/nonexistent', ADMIN_TOKEN: TOKEN, PORT };
  const store = spawn(process.execPath, ['server/index.js'], { cwd: ROOT, env: { ...env, DATA_DIR: TMP, PUBLIC_PORT, SHARE_PORT, SHARE_BASE: 'https://share.example.test' }, stdio: ['ignore', 'pipe', 'inherit'] });
  const mcp = spawn(process.execPath, ['mcp/server.mjs'], { cwd: ROOT, env, stdio: ['pipe', 'pipe', 'inherit'] });
  try {
    await new Promise((ok) => { let s = ''; store.stdout.on('data', (d) => { s += d; if (s.includes('admin: http')) ok(); }); });
    const waiting = new Map(); let n = 0;
    readline.createInterface({ input: mcp.stdout }).on('line', (l) => { const m = JSON.parse(l); waiting.get(m.id)?.(m); });
    const rpc = (method, params) => new Promise((ok) => { const id = ++n; waiting.set(id, ok); mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'); });
    const call = async (name, args = {}) => { const { result: r, error } = await rpc('tools/call', { name, arguments: args }); assert.ok(r, JSON.stringify(error)); const text = r.content[0].text; let j = text; try { j = JSON.parse(text); } catch {} return { bad: !!r.isError, j, text }; };

    const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
    assert.equal(init.result.serverInfo.name, 'sideshelf');
    mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    const { result: { tools } } = await rpc('tools/list', {});
    assert.equal(tools.length, 20);
    for (const t of tools) { assert.ok(t.description && t.annotations, t.name); assert.equal(t.inputSchema.type, 'object'); }

    assert.equal((await call('store_status')).j.sharing, true);
    assert.equal((await call('add_app', { name: 'Desk Tool', source_type: 'upload' })).j.slug, 'desk-tool');
    const f = path.join(TMP, 'desk.dmg'); fs.writeFileSync(f, 'plain disk image');
    const up = await call('upload_build', { slug: 'desk-tool', file: f, version_name: '1.0', version_code: 1 });
    assert.equal(up.j.status, 'success', up.text);
    const list = await call('list_apps');
    assert.equal(list.j[0].platforms[0].version_name, '1.0');
    assert.ok(!(await call('get_app', { slug: 'desk-tool' })).text.includes(TMP), 'no paths');
    const no = await call('create_share_link', { build_id: up.j.id });
    assert.ok(no.bad && /could not be fully checked/.test(no.text));
    const yes = await call('create_share_link', { build_id: up.j.id, confirm_unscanned: true });
    assert.match(yes.j.url, /^https:\/\/share\.example\.test\/s\//); assert.equal(yes.j.one_time, true);
    await call('revoke_share_link', { share_id: yes.j.id });
    assert.equal((await call('list_share_links', { slug: 'desk-tool' })).j[0].state, 'off');
    assert.ok((await call('start_build', { slug: 'desk-tool' })).bad, 'upload apps cannot be built');
    assert.ok((await call('get_app', { slug: 'nope' })).bad);
    assert.equal((await call('update_app', { slug: 'desk-tool', archived: true })).j.archived, true);
    assert.deepEqual((await call('list_apps')).j, []);
  } finally { store.kill(); mcp.kill(); fs.rmSync(TMP, { recursive: true, force: true }); }
});
