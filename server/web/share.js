/* Share sheet. Admin port only.
   window.shareReady()                      -> Promise<boolean>: true when the private share API answers
   window.openShare(slug, name, buildId?)   -> opens the sheet; buildId pre-selects a version */
(function () {
  'use strict';
  const HDR = {};
  const JSONH = { 'content-type': 'application/json' };
  const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const size = (b) => b == null ? '' : b >= 1e9 ? (b / 1e9).toFixed(1) + ' GB' : b >= 1e6 ? Math.round(b / 1e6) + ' MB' : Math.max(1, Math.round(b / 1e3)) + ' KB';
  const day = (d) => d ? new Date(d).toLocaleDateString(undefined, { day: 'numeric', month: 'short' }) : '';
  const PLAT = { android: 'Android', ios: 'iPhone', macos: 'Mac', windows: 'Windows', linux: 'Linux' };
  const svg = (d) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
  const I = {
    x: svg('<path d="M6 6l12 12M18 6L6 18"/>'),
    one: svg('<circle cx="12" cy="12" r="9"/><path d="M10.5 9.5L12.5 8v8"/>'),
    many: svg('<path d="M8 8c-5 0-5 8 0 8 4 0 4-8 8-8 5 0 5 8 0 8-4 0-4-8-8-8z"/>'),
    link: svg('<path d="M10 14a4 4 0 0 0 6 .5l3-3a4 4 0 0 0-5.7-5.7L12 7"/><path d="M14 10a4 4 0 0 0-6-.5l-3 3a4 4 0 0 0 5.7 5.7L12 17"/>'),
    file: svg('<path d="M12 4v11M7.5 11L12 15.500l4.500-4.500M5 20h14"/>'),
    globe: svg('<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c3 3 3 15 0 18M12 3c-3 3-3 15 0 18"/>'),
    ok: svg('<path d="M5 12.500l4.500 4.500L19 7.500"/>'),
    copy: svg('<rect x="9" y="9" width="11" height="11" rx="2.500"/><path d="M5 15V6.500A2.500 2.500 0 0 1 7.500 4H15"/>'),
    send: svg('<path d="M12 15V4M8 7.500L12 4l4 3.500M5 13v5a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-5"/>'),
  };
  const api = async (path, opt = {}) => {
    const r = await fetch('/api/shares' + path, { cache: 'no-store', ...opt, headers: { ...(opt.method === 'POST' ? JSONH : HDR) } });
    let j = null; try { j = await r.json(); } catch {}
    return { ok: r.ok, status: r.status, data: j };
  };

  let status = null;
  window.shareReady = async function () {
    try { const r = await api('/status'); status = r.ok ? r.data : null; return !!status; } catch { return false; }
  };

  const CSS = `
  dialog.shr{--s:var(--surface,var(--card,#151922));--s2:var(--surface-2,var(--card2,#1C2230));--i:var(--ink,var(--fg,#EEF1F6));--i3:var(--ink-3,var(--muted,#8A93A3));--l:var(--line,#2a3342);--a:var(--accent,#3b82f6);--ai:var(--accent-ink,#fff);--g:var(--good,#4ADE80);
    border:0;padding:0;border-radius:26px;width:min(420px,calc(100vw - 24px));max-width:none;max-height:calc(100dvh - 24px);overflow:auto;overscroll-behavior:contain;background:var(--s);color:var(--i);box-shadow:0 24px 70px rgba(0,0,0,.4);font:15px/1.4 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,system-ui,sans-serif}
  dialog.shr::backdrop{background:rgba(5,8,14,.55);backdrop-filter:blur(4px);-webkit-backdrop-filter:blur(4px)}
  @media(max-width:559px){dialog.shr{width:100vw;margin:auto 0 0;border-radius:26px 26px 0 0;max-height:92dvh;padding-bottom:env(safe-area-inset-bottom)}}
  @media(prefers-reduced-motion:no-preference){dialog.shr[open]{animation:shr-in .24s cubic-bezier(.2,.8,.2,1)}@keyframes shr-in{from{transform:translateY(24px);opacity:0}}}
  .shr *{box-sizing:border-box}.shr svg{width:20px;height:20px;flex:none}
  .shr .in{padding:20px;display:grid;grid-template-columns:minmax(0,1fr);gap:20px}
  .shr button{font:inherit;color:inherit;background:none;border:0;cursor:pointer;margin:0}
  .shr .hd{display:flex;align-items:center;gap:14px}.shr .hd>div{flex:1;min-width:0}
  .shr .ic{position:relative;width:52px;height:52px;border-radius:22%;overflow:hidden;flex:none;display:grid;place-items:center;background:linear-gradient(135deg,#2563EB,#7C3AED);color:#fff;font-weight:700;font-size:20px}
  .shr .ic img{position:absolute;inset:0;width:100%;height:100%;object-fit:cover}
  .shr h2{margin:0;font-size:19px;line-height:1.25;letter-spacing:-.01em;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .shr .sub{color:var(--i3);font-size:14px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .shr .x{width:44px;height:44px;margin-right:-8px;border-radius:50%;display:grid;place-items:center;color:var(--i3)}.shr .x:hover{background:var(--s2)}
  .shr .f{display:grid;grid-template-columns:minmax(0,1fr);gap:8px;border:0;padding:0;margin:0;min-width:0}.shr .f>span,.shr legend{padding:0;margin:0 0 8px;font-size:13px;font-weight:600;color:var(--i3)}.shr .f>span{margin:0}
  .shr select{appearance:none;-webkit-appearance:none;font:inherit;font-size:16px;color:inherit;width:100%;min-height:48px;padding:0 40px 0 14px;border:0;border-radius:14px;background:var(--s2) url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='%238A93A3' stroke-width='2.500' stroke-linecap='round'%3E%3Cpath d='M7 10l5 5 5-5'/%3E%3C/svg%3E") no-repeat right 12px center/18px;text-overflow:ellipsis}
  .shr .seg{display:flex;padding:4px;gap:2px;border-radius:14px;background:var(--s2)}
  .shr .seg label{flex:1;position:relative;cursor:pointer}.shr .seg input{position:absolute;inset:0;opacity:0;margin:0;cursor:pointer}
  .shr .seg label>span{display:flex;align-items:center;justify-content:center;gap:7px;min-height:44px;border-radius:11px;font-size:14px;font-weight:600;color:var(--i3);white-space:nowrap}
  .shr .seg svg{width:18px;height:18px}.shr .seg input:checked+span{background:var(--s);color:var(--i);box-shadow:0 1px 4px rgba(0,0,0,.16)}
  .shr .seg input:checked+span svg{color:var(--a)}.shr .seg input:focus-visible+span{outline:2px solid var(--a);outline-offset:1px}
  @media(prefers-color-scheme:dark){.shr .seg input:checked+span{background:color-mix(in srgb,var(--i) 15%,var(--s2))}}
  .shr .hint{display:flex;gap:8px;align-items:center;margin:0;font-size:13px;color:var(--i3)}.shr .hint svg{width:16px;height:16px}
  .shr .row{display:flex;gap:10px}
  .shr .b{flex:1;min-width:0;display:flex;align-items:center;justify-content:center;gap:8px;min-height:50px;padding:0 12px;border-radius:15px;font-weight:650;white-space:nowrap;background:var(--s2)}
  .shr .b.go{background:var(--a);color:var(--ai)}.shr .b:active{transform:scale(.98)}.shr .b:disabled{opacity:.6;cursor:default;transform:none}
  .shr .spin{width:18px;height:18px;border-radius:50%;border:2.500px solid currentColor;border-right-color:transparent;animation:shr-r .8s linear infinite}@keyframes shr-r{to{transform:rotate(1turn)}}
  .shr .note{border-radius:14px;padding:12px 14px;font-size:14px;background:color-mix(in srgb,#f59e0b 15%,transparent);overflow-wrap:anywhere}
  .shr .note.bad{background:color-mix(in srgb,#ef4444 15%,transparent)}.shr .note.good{background:color-mix(in srgb,var(--g) 14%,transparent)}
  .shr .done{display:grid;justify-items:center;gap:4px;text-align:center;padding:6px 0 0}
  .shr .tick{width:60px;height:60px;border-radius:50%;display:grid;place-items:center;margin-bottom:8px;color:var(--g);background:color-mix(in srgb,var(--g) 16%,transparent)}.shr .tick svg{width:30px;height:30px;stroke-width:2.500}
  .shr .done b{font-size:20px;letter-spacing:-.01em}.shr .done span{color:var(--i3);font-size:14px}
  .shr .url{width:100%;min-width:0;font:14px/1.4 ui-monospace,SFMono-Regular,Menlo,monospace;color:inherit;background:var(--s2);border:0;border-radius:14px;padding:0 14px;min-height:48px;text-overflow:ellipsis}
  .shr h3{margin:0 0 4px;font-size:13px;font-weight:600;color:var(--i3)}
  .shr .links{border-top:1px solid var(--l);padding-top:16px}.shr ul{list-style:none;margin:0;padding:0}
  .shr li{display:flex;align-items:center;gap:12px;min-height:56px}.shr li+li{border-top:1px solid var(--l)}
  .shr li>i{width:8px;height:8px;border-radius:50%;flex:none;background:var(--i3);opacity:.5}.shr li.live>i{background:var(--g);opacity:1}
  .shr li>div{flex:1;min-width:0}.shr li b{display:block;font-size:15px;font-weight:600}.shr li small{display:block;font-size:13px;color:var(--i3)}
  .shr .off{min-height:44px;padding:0 4px 0 10px;font-size:14px;font-weight:600;color:var(--a);white-space:nowrap}.shr .off:disabled{opacity:.5}
  .shr :focus-visible{outline:2px solid var(--a);outline-offset:2px}`;

  window.openShare = async function (slug, name, buildId) {
    if (!document.getElementById('shr-css')) { const s = document.createElement('style'); s.id = 'shr-css'; s.textContent = CSS; document.head.append(s); }
    document.querySelectorAll('dialog.shr').forEach((d) => d.remove());
    const dlg = document.createElement('dialog'); dlg.className = 'shr'; dlg.setAttribute('aria-label', 'Share ' + name);
    dlg.innerHTML = `<div class="in"><div class="hd"><div class="ic" style="flex:none">${esc(String(name).trim().charAt(0).toUpperCase())}<img alt="" src="/icon/${encodeURIComponent(slug)}"></div>
      <div><h2>Share ${esc(name)}</h2><div class="sub" id="shr-sub"></div></div><button type="button" class="x" id="shr-x" aria-label="Close">${I.x}</button></div>
      <div id="shr-main" class="in" style="padding:0"></div></div>`;
    document.body.append(dlg); dlg.addEventListener('close', () => dlg.remove());
    dlg.addEventListener('click', (e) => { if (e.target === dlg) dlg.close(); });
    const $ = (s) => dlg.querySelector(s);
    $('.ic img').onerror = (e) => e.target.remove();
    $('#shr-x').onclick = () => dlg.close();
    dlg.showModal();
    const main = $('#shr-main');
    const only = (t, bad) => { main.innerHTML = `<div class="note${bad ? ' bad' : ''}">${t}</div>`; };
    if (!status) await window.shareReady();
    if (!status) return only('The share service didn’t answer. Close this and try again.', true);
    const b = (await api('/builds?app=' + encodeURIComponent(slug))).data;
    if (!b?.shareable || !b.builds.length) return only(b?.shareable === false ? 'This app can’t be shared.' : 'There is no finished version to share yet.');

    const label = (x) => [x.version_name || x.version_code || '?', PLAT[x.platform] || x.platform, size(x.size_bytes), x.channel === 'beta' ? 'beta' : ''].filter(Boolean).join(' · ');
    const pick = { build: (b.builds.find((x) => x.build_id === Number(buildId)) || b.builds[0]).build_id, once: '1', days: '30' };
    const seg = (key, title, items) => `<fieldset class="f"><legend>${title}</legend><div class="seg">${items.map(([v, t, ic]) =>
      `<label><input type="radio" name="shr-${key}" value="${v}"${pick[key] === v ? ' checked' : ''}><span>${ic || ''}${t}</span></label>`).join('')}</div></fieldset>`;
    const sub = () => { $('#shr-sub').textContent = label(b.builds.find((x) => x.build_id === pick.build)); };

    const form = () => {
      sub();
      main.innerHTML = `${b.builds.length > 1 ? `<label class="f"><span>Version</span><select id="shr-b">${b.builds.map((x) => `<option value="${x.build_id}"${x.build_id === pick.build ? ' selected' : ''}>${esc(label(x))}</option>`).join('')}</select></label>` : ''}
        ${seg('once', 'Downloads', [['1', 'One time', I.one], ['0', 'No limit', I.many]])}
        ${seg('days', 'Link expires', [['7', '7 days'], ['30', '30 days'], ['90', '90 days'], ['0', 'Never']])}
        <p class="hint">${I.globe}Anyone with the link can download it.</p>
        <div id="shr-msg" aria-live="polite" hidden></div>
        <div class="row"><button type="button" class="b" id="shr-file">${I.file}Save file</button><button type="button" class="b go" id="shr-go">${I.link}Create link</button></div>
        <div class="links" id="shr-links" hidden></div>`;
      main.querySelectorAll('input[type=radio]').forEach((i) => i.onchange = () => { pick[i.name.slice(4)] = i.value; });
      const sel = $('#shr-b'); if (sel) sel.onchange = () => { pick.build = Number(sel.value); sub(); };
      $('#shr-go').onclick = () => create(false);
      $('#shr-file').onclick = () => saveFile(false);
      refresh();
    };
    const msg = (html, kind = '') => { const m = $('#shr-msg'); if (!m) return; m.hidden = !html; m.innerHTML = html ? `<div class="note ${kind}">${html}</div>` : ''; };
    const lines = (a) => (a || []).map((x) => '<br>' + esc(x)).join('');
    // the check can take half a minute on a big app: say so in the button that was pressed
    const busy = (id, on) => {
      main.querySelectorAll('button.b, input, select').forEach((x) => { x.disabled = on; });
      const btn = $(id); if (!btn) return;
      if (on) { btn.dataset.was = btn.innerHTML; btn.innerHTML = '<i class="spin"></i>Checking…'; } else if (btn.dataset.was) btn.innerHTML = btn.dataset.was;
    };
    const confirmRow = (d, text, yes) => {
      msg(`${esc(d.error)}${lines(d.reasons)}<div class="row" style="margin-top:12px"><button type="button" class="b" id="shr-no">Cancel</button><button type="button" class="b" id="shr-yes">${text}</button></div>`);
      $('#shr-no').onclick = () => msg(''); $('#shr-yes').onclick = yes;
    };

    async function refresh() {
      const rows = (await api('/?app=' + encodeURIComponent(slug))).data;
      const box = $('#shr-links'); if (!box || !Array.isArray(rows)) return;
      box.hidden = !rows.length;
      const say = (r) => r.state === 'live' ? (r.expires_at ? 'until ' + day(r.expires_at) : 'no end date') : r.state === 'used' ? 'used' : r.state === 'expired' ? 'expired' : 'switched off';
      box.innerHTML = `<h3>Links</h3><ul>${rows.map((r) => `<li class="${r.state === 'live' ? 'live' : ''}"><i></i><div><b>${esc(r.version_name || r.version_code || '?')} · ${r.one_time ? 'One time' : 'No limit'}</b><small>${esc(say(r))} · ${r.downloads} download${r.downloads === 1 ? '' : 's'}</small></div>${r.state === 'live' ? `<button type="button" class="off" data-off="${r.id}">Switch off</button>` : ''}</li>`).join('')}</ul>`;
      box.querySelectorAll('[data-off]').forEach((btn) => btn.onclick = async () => {
        btn.disabled = true; const r = await api(`/${btn.dataset.off}/revoke`, { method: 'POST', body: '{}' });
        if (!r.ok) msg(esc(r.data?.error || 'Could not switch it off. Try again.'), 'bad');
        refresh();
      });
    }

    const ready = (d) => {
      main.innerHTML = `<div class="done" role="status"><div class="tick">${I.ok}</div><b>Link ready</b><span>${pick.once === '1' ? 'One-time link' : 'No download limit'} · ${d.expires_at ? 'until ' + esc(day(d.expires_at)) : 'no end date'}</span></div>
        <input class="url" id="shr-url" readonly aria-label="Link" value="${esc(d.url)}">
        <div class="row"><button type="button" class="b${navigator.share ? '' : ' go'}" id="shr-copy">${I.copy}Copy</button>${navigator.share ? `<button type="button" class="b go" id="shr-send">${I.send}Send</button>` : ''}</div>
        <p class="hint">${I.link}Copy it now. It won’t be shown again.</p>`;
      const inp = $('#shr-url'); inp.onclick = () => inp.select();
      $('#shr-copy').onclick = async () => {
        try { await navigator.clipboard.writeText(d.url); $('#shr-copy').innerHTML = I.ok + 'Copied'; } catch { inp.focus(); inp.select(); $('#shr-copy').innerHTML = 'Press copy'; }
      };
      const s = $('#shr-send'); if (s) s.onclick = () => navigator.share({ title: name, url: d.url }).catch(() => {});
      $('#shr-copy').focus({ preventScroll: true });
    };
    async function create(confirm) {
      msg(''); busy('#shr-go', true);
      let r; try { r = await api('', { method: 'POST', body: JSON.stringify({ build_id: pick.build, days: Number(pick.days), one_time: pick.once === '1', confirm_unscanned: !!confirm }) }); } catch { r = { status: 0 }; }
      if (r.status === 201) return ready(r.data);
      busy('#shr-go', false);
      if (r.status === 409 && r.data?.needs_confirmation) return confirmRow(r.data, 'Share anyway', () => create(true));
      msg(esc(r.data?.error || 'Could not create the link. Try again.') + lines(r.data?.findings), 'bad');
    }
    async function saveFile(confirm) {
      msg(''); busy('#shr-file', true);
      try {
        const r = await fetch('/api/shares/file', { method: 'POST', cache: 'no-store', headers: JSONH, body: JSON.stringify({ build_id: pick.build, confirm_unscanned: !!confirm }) });
        if (r.ok) {
          const a = document.createElement('a'); a.href = URL.createObjectURL(await r.blob());
          a.download = /filename="([^"]+)"/.exec(r.headers.get('content-disposition') || '')?.[1] || 'app';
          document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 60000);
          busy('#shr-file', false); return msg('Saved to your downloads.', 'good');
        }
        const j = await r.json().catch(() => null); busy('#shr-file', false);
        if (r.status === 409 && j?.needs_confirmation) return confirmRow(j, 'Save anyway', () => saveFile(true));
        msg(esc(j?.error || 'Could not get the file. Try again.') + lines(j?.findings), 'bad');
      } catch { busy('#shr-file', false); msg('Could not get the file. Try again.', 'bad'); }
    }
    form();
  };
})();
