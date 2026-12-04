// Mint management screens: mint picker, NUT-21/22 OAuth login, details, removal, risk spread, and inter-mint moves.
import * as FX from './fx.js';
import { S, save, bal, mintOf, mintLabel, host, esc, fmt, unitLabel } from './store.js';
import * as C from './core.js';
import * as N from './nostr.js';
import * as I18N from './i18n.js';

export const SUGGESTED = [
  { url: 'https://testnut.cashu.space', note: 'Test mint. Fake sats, invoices pay themselves.' },
  { url: 'https://mint.minibits.cash/Bitcoin', note: 'Minibits. Real sats.' },
  { url: 'https://mint.coinos.io', note: 'Coinos. Real sats.' },
];

export function mintRowUnit(m, activeUnit = S.unit) {
  const units = Array.isArray(m?.units) && m.units.length ? m.units : ['sat'];
  return units.includes(activeUnit) ? activeUnit : units[0];
}

export function mintsUI(x) {
  const {
    $, $$, sheet, closeSheet, toast, copy, nope, niceErr, withBusy, kv, toggle,
    amountField, readAmt, render, bigOk, safeUrl, HIDDEN,
    setOnClose, setLocked, isRestoring, bindToggles,
    getNU, restoreRun, claimPending, sendSheet,
  } = x;

  function mintsSheet(first = false) {
    const st = S.settings;
    const restoring = isRestoring();
    const rows = S.mints.map((m) => `<li class="mint ${m.url === S.active ? 'act' : ''}">
        <button class="pick" data-u="${esc(m.url)}"><span class="mk" aria-hidden="true">${m.url === S.active ? '●' : '○'}</span>
        ${(() => { const u = mintRowUnit(m, S.unit), amt = st.hideAmounts ? HIDDEN : fmt(bal(m.url, u), u), long = amt.length > 12;
          return `<span class="mt"><b data-notr>${esc(mintLabel(m))}</b><small>${esc(host(m.url))}${(m.units || []).length > 1 ? ' · ' + esc(m.units.map(unitLabel).join(' ')) : ''}</small>${long ? `<span class="mb">${esc(amt)}</span>` : ''}</span>
        ${long ? '<span></span>' : `<span class="mb">${esc(amt)}</span>`}`; })()}</button>
        <button class="info" data-u="${esc(m.url)}" aria-label="Details for ${esc(mintLabel(m))}">i</button></li>`).join('');
    const sugg = SUGGESTED.filter((s) => !mintOf(s.url)).map((s) => `<li><button class="sug" data-u="${esc(s.url)}"><b>+ ${esc(host(s.url))}</b><small>${esc(s.note)}</small></button></li>`).join('');
    sheet(first ? 'Choose a mint' : 'Mints', `
      ${first ? `<p>${restoring ? 'Add the mints you used before. Each one is scanned for your ecash.' : 'A mint issues ecash against bitcoin it holds. You trust it with your funds, so start small.'}</p>` : ''}
      ${rows ? `<ul class="mints">${rows}</ul>` : ''}
      <form id="add" class="addm"><input id="mu" class="field" aria-label="Mint" placeholder="https://mint.url" inputmode="url" autocapitalize="off" spellcheck="false" autocomplete="off"><button class="btn primary" id="ab">Add</button></form>
      ${sugg ? `<h3>Suggested mints</h3><ul class="sugs">${sugg}</ul>` : ''}
      ${restoring ? '<button class="btn wide" id="fnm">Find my mints on nostr</button>' : ''}
      <button class="btn wide" id="dsc">Discover mints</button>
      ${S.mints.length > 1 && !first ? '<button class="btn wide" id="mv">Move funds between mints</button>' : ''}
      ${!first ? `<label class="lbl" for="mw">Warn me when one mint holds more than</label><select id="mw" class="field">${[0, 50000, 100000, 500000, 1000000].map((v) => `<option value="${v}" ${(st.mintWarn ?? 100000) === v ? 'selected' : ''}>${v ? esc(fmt(v, 'sat')) : 'Don’t warn me'}</option>`).join('')}</select>
      ${S.mints.length > 1 ? toggle('t_autoSpread', 'Spread automatically', 'When a mint goes over that, move the extra to your other mints by itself, while blindsig is open. Skips any move whose fee could be over 2%.', st.autoSpread) : ''}` : ''}
      ${first && S.mints.length ? `<button class="btn primary wide" id="fin">${restoring ? 'Scan these mints' : 'Done'}</button>` : ''}`, (b) => {
      $$('.pick', b).forEach((el) => (el.onclick = () => { C.selectMint(el.dataset.u); render(); if (first) mintsSheet(true); else closeSheet(); }));
      $$('.info', b).forEach((el) => (el.onclick = () => mintDetails(el.dataset.u, () => mintsSheet(first))));
      const ab = $('#ab', b);
      const add = withBusy(ab, async (u) => {
        const url = await C.addMint(u); C.selectMint(url); render(); toast('Mint added'); N.backupMints().catch(() => {}); if (N.nutzapsOn()) N.startNutzaps();
        // a mint that needs an account: log in right away
        if (C.mintNeedsAuth(url)) return loginSheet(url, () => (first ? mintsSheet(true) : mintDetails(url, () => mintsSheet())));
        if (first) mintsSheet(true); else closeSheet();
      });
      $('#add', b).onsubmit = (e) => { e.preventDefault(); const u = $('#mu', b).value.trim(); if (u) add(u); };
      $$('.sug', b).forEach((el) => (el.onclick = () => add(el.dataset.u)));
      const mv = $('#mv', b); if (mv) mv.onclick = moveSheet;
      bindToggles(b, ['autoSpread'], () => { if (S.settings.autoSpread) autoSpread(); });
      const mw = $('#mw', b); if (mw) mw.onchange = () => { S.settings.mintWarn = +mw.value; save(); render(); toast(+mw.value ? `You’ll be warned above ${fmt(+mw.value, 'sat')} at one mint` : 'Mint warnings off'); };
      $('#dsc', b).onclick = () => getNU().discover(() => mintsSheet(first));
      const fnm = $('#fnm', b); if (fnm) fnm.onclick = () => getNU().findMints(S.mnemonic, () => mintsSheet(true));
      const fin = $('#fin', b);
      if (fin) fin.onclick = () => { N.startAll(); if (isRestoring()) restoreRun(S.mints.map((m) => m.url)); else { setLocked(false); closeSheet(); claimPending(); } };
    }, { locked: first });
  }

  // logging in to a mint that needs an account: the provider's page opens in another tab, we wait
  function loginSheet(url, back) {
    const m = mintOf(url);
    let dev = null, dead = false;
    sheet('Log in', `<p>${esc(mintLabel(m))} needs you to log in with your account.</p>
      <div id="lgx"><p class="dim">Starting…</p></div>`, (b) => {
      setOnClose(() => { dead = true; try { dev?.cancel(); } catch {} });
      C.loginStart(url).then((d) => {
        dev = d; if (dead) return d.cancel();
        const link = (() => { const u = safeUrl(d.link); return u && /^https:/i.test(u) ? u : ''; })(); // a login page must be https
        const lgx = $('#lgx', b); if (!lgx) return;
        lgx.innerHTML = `<div class="addrcard"><small class="dim">Your code</small><b data-notr>${esc(d.code)}</b></div>
          ${link ? `<a class="btn primary wide" href="${esc(link)}" target="_blank" rel="noopener noreferrer">Open the login page</a><p class="dim small center" data-notr>${esc(host(link))}</p>` : '<p class="warn">The login provider returned an invalid URL.</p>'}
          <p class="wait">Waiting for you to log in<span class="cur">_</span></p>
          <p class="dim small">Check that the login page shows the same code. When you’re done there, come back here.</p>`;
        return d.wait().then(() => { if (dead) return; toast('Logged in'); render(); back ? back() : closeSheet(); });
      }).catch((e) => { if (dead) return; const el = $('#lgx', b); if (el) el.innerHTML = `<p class="warn">${esc(niceErr(e))}</p>`; });
    }, back ? { back } : {});
  }

  function mintDetails(url, back) {
    const st = S.settings;
    const m = mintOf(url); if (!m) return;
    const i = m.info || {};
    // only an icon served by the mint itself: any other host would learn when you opened the details
    const iconUrl = (() => { const u = safeUrl(i.icon_url); try { return u && new URL(u).origin === new URL(url).origin ? u : ''; } catch { return ''; } })();
    const audUrl = safeUrl(st.auditorUrl);
    const balances = (m.units || ['sat']).map((u) => [esc(unitLabel(u)), esc(fmt(bal(url, u), u))]);
    sheet('Mint details', `
      <div class="mhead">${iconUrl ? `<img src="${esc(iconUrl)}" alt="">` : ''}<div><b data-notr>${esc(m.name || host(url))}</b><small data-notr>${esc(host(url))}</small></div></div>
      ${i.motd ? `<p class="warn" dir="auto">${esc(I18N.t('Message from the mint: {0}').replace('{0}', i.motd))}</p>` : ''}
      ${i.description ? `<p data-notr>${esc(i.description)}</p>` : ''}
      ${i.description_long ? `<details class="more"><summary>More about this mint</summary><p class="dim" data-notr>${esc(i.description_long)}</p></details>` : ''}
      ${kv([...balances, ['Version', `<span data-notr>${esc(i.version || '–')}</span>`], ['Units', esc((m.units || ['sat']).join(', '))], ...((i.contact || []).map((c) => [esc(c.method), `<span data-notr>${esc(c.info)}</span>`]))])}
      ${i.auth ? `<h3>Login</h3><p class="dim small">This mint only serves people who log in with an account. Each request then uses a blind token, so the mint can’t tie your payments to your account.</p><div id="lgn" class="dim">Checking…</div>` : ''}
      <label class="lbl" for="nick">Nickname</label>
      <div class="addm"><input id="nick" class="field" value="${esc(m.nick || '')}" placeholder="${esc(m.name || host(url))}" maxlength="40"><button class="btn" id="sv">Save</button></div>
      <h3>Supported features</h3>
      <div class="chips">${(i.nuts || []).sort((a, b) => a - b).map((n) => `<span class="chip ro" data-notr>NUT-${esc(String(n).padStart(2, '0'))}</span>`).join('') || '<span class="dim">Unknown</span>'}</div>
      <h3>Keysets</h3>
      <ul class="ks">${(m.keysets || []).map((k) => `<li><code>${esc(k.id.slice(0, 16))}…</code><span>${esc(k.unit)}</span><span>${k.active ? 'active' : 'inactive'}</span><span>${Number(k.fee) ? esc(String(Number(k.fee))) + ' ppk' : 'no fee'}</span></li>`).join('')}</ul>
      ${st.mintRadar ? '<h3>Health</h3><div id="hlth" class="dim">Checking…</div>' : ''}
      ${st.auditor ? '<h3>Auditor</h3><div id="aud" class="dim">Loading audit data…</div>' : ''}
      <div class="btnrow"><button class="btn" id="cu">Copy URL</button><button class="btn" id="rf">Refresh</button><button class="btn" id="rvw">Reviews</button></div>
      ${url !== S.active ? '<button class="btn primary wide" id="use">Use this mint</button>' : ''}
      <button class="btn wide danger" id="rm">Remove mint</button>`, (b) => {
      const mimg = $('.mhead img', b); if (mimg) mimg.addEventListener('error', () => mimg.remove(), { once: true });
      $('#sv', b).onclick = () => { m.nick = $('#nick', b).value.trim(); save(); render(); toast('Saved'); };
      $('#cu', b).onclick = () => copy(url, 'Mint URL copied');
      $('#rvw', b).onclick = () => getNU().reviews(url, () => mintDetails(url, back), false);
      const rf = $('#rf', b); rf.onclick = withBusy(rf, async () => { await C.refreshMint(url); mintDetails(url, back); });
      const use = $('#use', b); if (use) use.onclick = () => { C.selectMint(url); render(); closeSheet(); };
      $('#rm', b).onclick = () => removeMint(url, back);
      if (i.auth) C.authStatus(url).then((a) => {
        const el = $('#lgn', b); if (!el) return;
        el.className = '';
        el.innerHTML = kv([['Status', a.loggedIn ? '✓ Logged in' : a.expired ? '<span class="warnt">Login expired</span>' : 'Not logged in'], ['Spare tokens', String(a.tokens)]])
          + (a.loggedIn ? '<button class="btn wide" id="lgo">Log out</button>' : '<button class="btn primary wide" id="lgi">Log in</button>');
        const lgi = $('#lgi', b); if (lgi) lgi.onclick = () => loginSheet(url, () => mintDetails(url, back));
        const lgo = $('#lgo', b); if (lgo) lgo.onclick = withBusy(lgo, async () => { await C.logout(url); toast('Logged out'); mintDetails(url, back); });
      }).catch((e) => { const el = $('#lgn', b); if (el) el.textContent = niceErr(e); });
      if (st.mintRadar) C.mintHealth(url).then((h) => {
        const el = $('#hlth', b); if (!el) return;
        if (!h) { el.textContent = 'MintRadar doesn’t track this mint yet.'; return; }
        el.className = '';
        const label = { online: 'Online', degraded: 'Slow or partly working', offline: 'Offline', archived: 'Shut down' }[h.status];
        const warn = {
          offline: 'MintRadar can’t reach this mint right now.', archived: 'MintRadar lists this mint as shut down.', degraded: 'Slow or partly working',
          uptime: 'Online only {0}% of the last 30 days.'.replace('{0}', String(h.uptime30d)),
          swaps: 'Only {0}% of this week’s test swaps worked.'.replace('{0}', String(h.okRate)),
          mintDisabled: 'Not issuing new ecash right now.', meltDisabled: 'Not paying out right now.',
          outdated: 'Runs outdated mint software.', test: 'Test mint: its ecash isn’t backed by real bitcoin.',
        };
        el.innerHTML = (h.warn.length ? h.warn.map((w) => `<p class="warnt small">${esc(warn[w])}</p>`).join('') : '<p class="small">✓ No problems seen.</p>')
          + kv([['Status', esc(label)],
            h.uptime30d != null && ['Uptime, 30 days', `<span data-notr>${esc(h.uptime30d + '%')}</span>`],
            h.uptime7d != null && ['Uptime, 7 days', `<span data-notr>${esc(h.uptime7d + '%')}</span>`],
            h.score != null && !h.scoreStale && ['Reliability score', `<span data-notr>${esc(String(h.score))}/100</span>`],
            h.swaps > 0 && ['Test swaps, 7 days', `<span data-notr>${esc(h.okRate + '%')} ✓ (${esc(String(h.swaps))})</span>`]])
          + `<a class="dim small" href="${esc(h.page)}" target="_blank" rel="noopener noreferrer">Full report at mintradar.org</a>`;
      }).catch((e) => { const el = $('#hlth', b); if (el) el.textContent = 'MintRadar unavailable: {0}'.replace('{0}', niceErr(e)); });
      if (st.auditor) C.auditInfo(url).then((a) => {
        const el = $('#aud', b); if (!el) return;
        if (!a) { el.innerHTML = `This mint isn’t audited yet.${audUrl ? ` <a href="${esc(audUrl)}" target="_blank" rel="noopener noreferrer">${esc(host(audUrl))}</a>` : ''}`; return; }
        const ok = a.swaps.filter((s) => s.state === 'OK').length;
        const bars = a.swaps.slice(0, 40).reverse().map((s) => `<i class="${s.state === 'OK' ? 'ok' : 'bad'}" title="${esc(s.state)}"></i>`).join('');
        el.innerHTML = (a.swaps.length ? `<div class="audbars" aria-label="Recent swaps">${bars}</div><p class="dim small">Recent test swaps, oldest to newest. Tall bars succeeded.</p>` : '') + kv([['State', esc(a.state)], ['Mints / melts', `${Number(a.n_mints) || 0} / ${Number(a.n_melts) || 0}`], ['Errors', String(Number(a.n_errors) || 0)], ['Recent swaps', a.swaps.length ? `${ok}/${a.swaps.length} ok` : '–'], ['Updated', esc(new Date(a.updated_at).toLocaleString(I18N.dateLocale()))]])
          + (audUrl ? `<a class="dim small" href="${esc(audUrl)}" target="_blank" rel="noopener noreferrer">Full report at ${esc(host(audUrl))}</a>` : '')
          + `<p class="dim small">The auditor holds ${esc(fmt(a.balance || 0, 'sat'))} at this mint for testing.</p><button class="btn wide" id="don">Support the auditor</button>`;
        const don = $('#don', b);
        if (don) don.onclick = withBusy(don, async () => {
          const r = await (await fetch(`${C.safeAuditorApi()}/pr?url=${encodeURIComponent(url)}`)).json();
          const pr = String(r?.pr || '').replace(/"/g, '').trim();
          if (!pr || (!N.isRequest(pr) && !C.isInvoice(pr))) throw new Error('The auditor has no payment request right now.');
          C.selectMint(url); render(); sendSheet('ln', pr);
        });
      }).catch((e) => { const el = $('#aud', b); if (el) el.textContent = 'Auditor unavailable: ' + niceErr(e); });
    }, { back });
  }

  function removeMint(url, back) {
    const m = mintOf(url), held = (m.units || ['sat']).reduce((t, u) => t + bal(url, u), 0) || (C.mintBusy(url) ? 1 : 0); // payments still in progress count too
    sheet('Remove mint', `<p>${held ? `<span class="warnt">This mint still holds ecash for you.</span> Removing it deletes those proofs from this device. Move or spend them first.` : 'Remove this mint from your wallet?'}</p>
      ${held ? '<label class="chk"><input type="checkbox" id="ok"> I understand the ecash here will be lost</label>' : ''}
      <button class="btn wide danger" id="go" ${held ? 'disabled' : ''}>Remove ${esc(mintLabel(m))}</button>`, (b) => {
      const ok = $('#ok', b); if (ok) ok.onchange = () => ($('#go', b).disabled = !ok.checked);
      $('#go', b).onclick = () => {
        S.mints = S.mints.filter((y) => y.url !== url);
        for (const k of Object.keys(S.proofs)) if (k.startsWith(url + '|')) delete S.proofs[k];
        C.dropNotes(url); // pending recovery notes would otherwise re-add this mint's ecash
        C.forgetMint(url);
        if (S.mintCache) delete S.mintCache[url];
        if (S.mintAuth) delete S.mintAuth[url];
        if (S.active === url) { S.active = S.mints[0]?.url || null; if (S.active) C.selectMint(S.active); }
        save(); render(); N.backupMints().catch(() => {}); if (N.nutzapsOn()) N.startNutzaps(); mintsSheet();
      };
    }, { back: () => mintDetails(url, back) });
  }

  /* ================= spreading your risk across mints ================= */
  function spreadSheet() {
    const st = S.settings;
    const limit = st.mintWarn || 100000, plan = C.spreadPlan(limit);
    const lbl = (u) => esc(mintLabel(mintOf(u) || { url: u }));
    if (!plan) return mintsSheet();
    if (!plan.moves.length) {
      return sheet('Spread your risk', `<p>${lbl(plan.from)} holds ${esc(fmt(plan.have, 'sat'))}, more than your limit of ${esc(fmt(limit, 'sat'))} at one mint.</p>
        <p class="dim">${plan.noOthers ? 'Add another mint you trust, and blindsig can move some of it there.' : 'Your other mints are full up to the limit too. Add another mint you trust, or raise the limit.'}</p>
        <button class="btn primary wide" id="spAdd">Add a mint</button>`, (b) => { $('#spAdd', b).onclick = () => mintsSheet(); }, { back: () => mintsSheet() });
    }
    const total = plan.moves.reduce((t, m) => t + m.amount, 0);
    sheet('Spread your risk', `<p>${lbl(plan.from)} holds ${esc(fmt(plan.have, 'sat'))}. Move ${esc(fmt(total, 'sat'))} to your other mints so no single mint holds too much.</p>
      <ul class="spl">${plan.moves.map((m) => `<li><span>→ ${lbl(m.to)}</span><b>${esc(fmt(m.amount, 'sat'))}</b></li>`).join('')}</ul>
      ${plan.left ? `<p class="dim small">${esc(fmt(plan.left, 'sat'))} more would need another mint.</p>` : ''}
      <p class="dim small">Each move is a Lightning payment between mints, so a small fee applies (usually under 1%).</p>
      <button class="btn primary wide" id="spGo">Move now</button>
      ${toggle('t_autoSpread', 'Spread automatically', 'When a mint goes over your limit, move the extra to your other mints by itself, while blindsig is open. Skips any move whose fee could be over 2%.', st.autoSpread)}`, (b) => {
      bindToggles(b, ['autoSpread'], () => { if (S.settings.autoSpread) autoSpread(); });
      const go = $('#spGo', b);
      go.onclick = withBusy(go, async () => {
        let ok = 0, fail = '';
        await C.spreadRun(plan, { onStep: (mv, r, e) => { if (r) ok += mv.amount; else fail = e ? niceErr(e) : ''; render(); } });
        render();
        if (ok) { toast(`Moved ${fmt(ok, 'sat')}. Your sats are spread across your mints.`); FX.play('received'); closeSheet(); }
        else throw new Error(fail || 'Nothing was moved.');
      });
    }, { back: () => mintsSheet() });
  }

  // with "Spread automatically" on: check now and then, and after money comes in
  let spreading = false, spreadAt = 0;
  async function autoSpread() {
    const st = S.settings;
    if (!st.autoSpread || spreading || !st.mintWarn || Date.now() - spreadAt < 60e3 || document.hidden) return;
    const plan = C.spreadPlan(st.mintWarn);
    if (!plan || !plan.moves.length) return;
    spreading = true; spreadAt = Date.now();
    try {
      const moved = await C.spreadRun(plan, { maxFeePct: 2, onStep: () => render() });
      if (moved) toast(`Spread ${fmt(moved, 'sat')} from ${mintLabel(mintOf(plan.from) || { url: plan.from })} to your other mints.`);
      else spreadAt = Date.now() + 30 * 60e3; // fees too high or a mint offline: wait a while before asking the mints again
    } catch {} finally { spreading = false; render(); }
  }

  function moveSheet() {
    const others = S.mints.filter((m) => m.url !== S.active && (m.units || []).includes(S.unit));
    if (!others.length) return toast(`No other mint supports ${unitLabel(S.unit)}.`, 'warn');
    sheet('Move funds', `<p class="dim">From ${esc(mintLabel(mintOf(S.active)))}. Pays a Lightning invoice between mints, so fees apply.</p>
      ${amountField('amt', `Available: ${esc(fmt(bal(S.active)))}`)}
      <label class="lbl" for="to">To mint</label>
      <select id="to" class="field">${others.map((m) => `<option value="${esc(m.url)}">${esc(mintLabel(m))}</option>`).join('')}</select>
      <button class="btn primary wide" id="go">Move</button>`, (b) => {
      const go = $('#go', b);
      go.onclick = withBusy(go, async () => {
        const a = readAmt(b); if (!a) return nope('Enter an amount.');
        if (!(await bigOk(a))) return;
        const { inv } = await C.moveFunds($('#to', b).value, a);
        toast(inv.status === 'done' ? `Moved ${fmt(a)}` : 'Paid. Destination mint still settling.', inv.status === 'done' ? 'ok' : 'warn');
        closeSheet();
      });
    }, { back: () => mintsSheet() });
  }

  return { mintsSheet, loginSheet, mintDetails, removeMint, spreadSheet, autoSpread, moveSheet };
}
