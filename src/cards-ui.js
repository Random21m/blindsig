// Cards and extras: split the bill, time vault, tip jar card, and gift cards.
import { generateMnemonic } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english.js';
import * as FX from './fx.js';
import { S, save, bal, mintOf, mintLabel, host, esc, fmt, decimals, fiatOf } from './store.js';
import * as C from './core.js';
import * as N from './nostr.js';
import * as I18N from './i18n.js';
import * as GIFT from './gift.js';

export const VAULT_FOR = [[7, 'One week'], [30, 'One month'], [91, 'Three months'], [182, 'Six months'], [365, 'One year']];
export const LNADDR = /^[a-z0-9._+-]+@[a-z0-9-]+(\.[a-z0-9-]+)+$/i;

export const vaults = (history = S.history) => history.filter((h) => h.vault && h.status === 'pending' && (h.unit || 'sat') === 'sat');
export const vaultDay = (ts) => new Date(ts).toLocaleDateString(I18N.dateLocale(), { month: 'short', day: 'numeric', year: new Date(ts).getFullYear() !== new Date().getFullYear() ? 'numeric' : undefined });

export function vaultLeft(ts, now = Date.now()) {
  const d = Math.ceil((ts - now) / 864e5);
  if (ts <= now) return I18N.t('unlocking now');
  if (d <= 1) { const h = Math.max(1, Math.round((ts - now) / 36e5)); return I18N.t(h === 1 ? 'in 1 hour' : 'in {0} hours').replace('{0}', String(h)); }
  return I18N.t('in {0} days').replace('{0}', String(d));
}

export const splitParts = (sp, history = S.history) => sp.parts.map((x) => ({ ...x, h: history.find((h) => h.id === x.hid) }));

export function splitStats(sp, history = S.history) {
  const ps = splitParts(sp, history), paid = ps.filter((x) => x.h?.status === 'done');
  return { ps, paid: paid.length, n: ps.length, got: paid.reduce((t, x) => t + x.amount, 0), want: ps.reduce((t, x) => t + x.amount, 0) };
}

export const isGiftMemo = (m) => typeof m === 'string' && m.startsWith('🎁');
// the message rides in the token's memo ("🎁 Happy holidays! — Sam"), so any Cashu wallet shows it
export const giftMemo = (msg, from) => '🎁 ' + [msg || I18N.t('A gift for you'), from && '— ' + from].filter(Boolean).join(' ');

export function splitGift(memo) {
  const m = String(memo || '').replace(/^🎁\s*/u, ''), i = m.lastIndexOf(' — ');
  return i > 0 ? { msg: m.slice(0, i), from: m.slice(i + 3) } : { msg: m, from: '' };
}

export const giftBanner = (t) => {
  const g = splitGift(t.memo);
  return `<div class="giftr"><span aria-hidden="true">🎁</span><b>A gift for you</b>${g.msg ? `<p dir="auto" data-notr>${esc(g.msg)}</p>` : ''}${g.from ? `<small dir="auto" data-notr>— ${esc(g.from)}</small>` : ''}</div>`;
};

export const seasonDesign = (now = new Date()) => ([10, 11, 0].includes(now.getMonth()) ? 'winter' : 'classic');

export function cardsUI(x) {
  const {
    $, $$, sheet, toast, copy, nope, niceErr, withBusy, qrSvg, amountField, readAmt,
    render, bigAmt, bigOk, stamp, whenShort, livePrice, needMint, later,
    setOnClose, setLocked, addNote, detail, done, sentClaimed,
    receiveSheet, sendSheet, mintsSheet, welcome, showSeed, SLIDES,
    hasNfc, nfcWriteUrl, openLnaddr,
  } = x;

  let splitRefresh = null;
  let pendingToken = null;
  let retryTok = null; // a gift that couldn't be claimed right away: offered again once a mint is set up

  /* ================= split the bill ================= */
  function splitHome() {
    const list = (S.splits || []).slice(0, 10);
    if (!list.length) return splitNew();
    sheet('Split a bill', `<ul class="spl">${list.map((sp) => { const t = splitStats(sp); return `<li><button class="splr" data-id="${esc(sp.id)}"><span><b dir="auto">${esc(sp.title || I18N.t('Bill'))}</b><small class="dim">${esc(stamp(sp.ts))}</small></span><span class="vr"><b>${t.paid}/${t.n}</b><small class="dim">${esc(fmt(t.got, 'sat'))}</small></span></button></li>`; }).join('')}</ul>
      <button class="btn primary wide" id="spN">New split</button>`, (b) => {
      $$('.splr', b).forEach((el) => (el.onclick = () => splitView(el.dataset.id)));
      $('#spN', b).onclick = () => splitNew();
    }, { back: () => receiveSheet('ln') });
  }

  function splitNew() {
    if (needMint()) return;
    if (S.unit !== 'sat') { S.unit = 'sat'; save(); render(); }
    let n = 4;
    sheet('Split a bill', `${amountField('samt', 'The whole bill')}
      <label class="lbl" for="sfor">What for?</label><input id="sfor" class="field" maxlength="40" placeholder="Dinner" autocomplete="off" dir="auto">
      <label class="lbl" id="sSplitL">Split between</label>
      <div class="stepper" role="group" aria-labelledby="sSplitL"><button class="btn" id="sMinus" aria-label="Fewer people">−</button><b id="sN" aria-live="polite">4</b><button class="btn" id="sPlus" aria-label="More people">+</button><span class="dim" id="sPeople"></span></div>
      <label class="check"><input type="checkbox" id="sMe" checked> <span>I’m paying my share too</span></label>
      <label class="lbl" for="sNames">Names</label><input id="sNames" class="field" placeholder="Optional, separated by commas" autocomplete="off" dir="auto">
      <p class="okline center" id="sEach"></p>
      <button class="btn primary wide" id="sGo">Create requests</button>`, (b) => {
      const others = () => n - ($('#sMe', b).checked ? 1 : 0);
      const upd = () => {
        if (!$('#sN', b)) return b.removeEventListener('click', onKp); // this sheet has gone
        $('#sN', b).textContent = String(n); $('#sPeople', b).textContent = I18N.t('people');
        $('#sMinus', b).disabled = n <= 2; $('#sPlus', b).disabled = n >= 12;
        const a = readAmt(b, 'samt');
        $('#sEach', b).textContent = a ? I18N.t('Each pays about {0}. You’ll get {1} requests to share.').replace('{0}', fmt(Math.ceil(a / n), 'sat')).replace('{1}', String(others())) : '';
      };
      $('#sMinus', b).onclick = () => { n = Math.max(2, n - 1); upd(); };
      $('#sPlus', b).onclick = () => { n = Math.min(12, n + 1); upd(); };
      $('#sMe', b).onchange = upd;
      const onKp = (e) => { if (e.target.closest('.kp')) setTimeout(upd, 0); };
      $('#samt', b).addEventListener('input', upd); b.addEventListener('click', onKp);
      setOnClose(() => b.removeEventListener('click', onKp));
      upd();
      const go = $('#sGo', b);
      go.onclick = withBusy(go, async () => {
        const total = readAmt(b, 'samt'); if (!total) return nope('Enter an amount.');
        if (total < n) return nope('That’s less than 1 sat each. Enter a bigger amount or split it fewer ways.');
        const title = $('#sfor', b).value.trim(), names = $('#sNames', b).value.split(',').map((s) => s.trim()).filter(Boolean);
        // shares that add up to the bill exactly: the first few round up
        const base = Math.floor(total / n), extra = total - base * n;
        const shares = Array.from({ length: n }, (_, i) => base + (i < extra ? 1 : 0));
        if ($('#sMe', b).checked) shares.pop();
        const sp = { id: 'sp' + Date.now().toString(36), ts: Date.now(), title, total, n, parts: [] };
        const keep = () => { S.splits = [sp, ...(S.splits || []).filter((y) => y.id !== sp.id)].slice(0, 30); save(); };
        try {
          for (let i = 0; i < shares.length; i++) {
            const name = names[i] || I18N.t('Person {0}').replace('{0}', String(i + 1));
            const h = await C.createInvoice(shares[i], S.active, 'sat', [title || I18N.t('Bill'), name].join(' · '));
            h.split = sp.id;
            sp.parts.push({ name, amount: shares[i], hid: h.id });
          }
        } catch (e) { if (sp.parts.length) keep(); throw e; } // the requests made so far stay usable
        keep();
        splitView(sp.id);
      });
    }, { back: () => ((S.splits || []).length ? splitHome() : receiveSheet('ln')) });
  }

  function splitView(id) {
    const sp = (S.splits || []).find((y) => y.id === id); if (!sp) return splitHome();
    let timer = 0, dead = false, done0 = splitStats(sp).paid === splitStats(sp).n;
    sheet(sp.title || 'Split a bill', `<div id="spHead"></div><ul class="spl" id="spList"></ul>
      <button class="btn wide" id="spAll">Copy all for a group chat</button>
      <p class="dim small">Each person scans or opens their own request. Requests expire after a while; paid ones land in your history.</p>`, (b) => {
      const draw = () => {
        if (dead || !b.isConnected) return;
        const t = splitStats(sp), pct = t.want ? Math.round((t.got / t.want) * 100) : 0;
        $('#spHead', b).innerHTML = `<p class="big">${bigAmt(t.got, 'sat')}</p>
          <p class="dim small center">${esc(I18N.t('{0} of {1} paid').replace('{0}', String(t.paid)).replace('{1}', String(t.n)))} · ${esc(I18N.t('{0} in total').replace('{0}', fmt(t.want, 'sat')))}</p>
          <div class="prog" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${pct}"><i style="width:${pct}%"></i></div>`;
        $('#spList', b).innerHTML = t.ps.map((p, i) => { const s = p.h?.status || 'expired'; return `<li><button class="splr" data-i="${i}" ${s === 'pending' ? '' : 'disabled'}><span><b dir="auto" data-notr>${esc(p.name)}</b><small class="dim">${esc(fmt(p.amount, 'sat'))}</small></span><em class="pill ${s === 'done' ? 'p-done' : s === 'pending' ? 'p-open' : 'p-expired'}">${esc(I18N.t(s === 'done' ? 'Paid' : s === 'pending' ? 'Show request' : 'Expired'))}</em></button></li>`; }).join('');
        $$('#spList .splr', b).forEach((el) => (el.onclick = () => splitShare(sp, +el.dataset.i)));
        if (!done0 && t.paid === t.n) { done0 = true; FX.play('received'); FX.confetti($('#spHead', b), true); toast('Everyone paid'); }
      };
      splitRefresh = draw;
      draw();
      const tick = async () => {
        if (dead) return;
        for (const p of splitParts(sp)) if (p.h && p.h.status === 'pending') { try { await C.checkInvoice(p.h); } catch {} }
        render(); timer = window.setTimeout(tick, S.settings.websockets ? 5000 : 3000);
      };
      timer = window.setTimeout(tick, 1500);
      setOnClose(() => { dead = true; clearTimeout(timer); splitRefresh = null; });
      $('#spAll', b).onclick = () => {
        const lines = splitParts(sp).filter((p) => p.h?.status === 'pending').map((p) => `${p.name} (${fmt(p.amount, 'sat')}): lightning:${p.h.request}`);
        if (!lines.length) return toast('Everyone paid');
        copy(`${sp.title || I18N.t('Bill')}\n\n${lines.join('\n\n')}`, 'Copied');
      };
    }, { back: () => { splitRefresh = null; splitHome(); } });
  }

  function splitShare(sp, i) {
    const p = splitParts(sp)[i]; if (!p?.h) return;
    sheet(p.name, `<p class="big">${bigAmt(p.amount, 'sat')}</p><p class="dim center" dir="auto">${esc(sp.title || I18N.t('Bill'))}</p>
      <div class="qr" id="sq"></div>
      <div class="btnrow"><button class="btn primary" id="ssh">Share</button><button class="btn" id="scp">Copy</button></div>`, (b) => {
      let dead = false, timer = 0;
      qrSvg('lightning:' + p.h.request).then((svg) => { const sq = $('#sq', b); if (!dead && sq) sq.innerHTML = svg; });
      const text = `${sp.title || I18N.t('Bill')} · ${p.name}: ${fmt(p.amount, 'sat')}\nlightning:${p.h.request}`;
      $('#scp', b).onclick = () => copy(p.h.request, 'Invoice copied');
      $('#ssh', b).onclick = async () => { try { if (navigator.share) await navigator.share({ text }); else copy(text, 'Copied'); } catch (e) { if (e?.name !== 'AbortError') copy(text, 'Copied'); } };
      const watch = async () => {
        if (dead) return;
        try {
          const res = await C.checkInvoice(p.h);
          if (dead) return;
          if (res === 'done') { render(); FX.play('received'); toast(`${p.name} paid`); return splitView(sp.id); }
        } catch {}
        if (!dead) timer = window.setTimeout(watch, 2500);
      };
      timer = window.setTimeout(watch, 1500); setOnClose(() => { dead = true; clearTimeout(timer); });
    }, { back: () => splitView(sp.id) });
  }

  /* ================= time vault ================= */
  function vaultSheet(opts = {}) {
    const vs = vaults();
    sheet('Time vault', `<p>Lock sats away until a date you choose. Until then nobody can spend them, not even you. On the day, they come back to your wallet by themselves.</p>
      ${vs.length ? `<ul class="spl">${vs.map((h) => `<li><span><b class="vt">🔒 ${esc(fmt(h.amount, 'sat'))}</b><small class="dim">${esc(mintLabel(mintOf(h.mint) || { url: h.mint }))}</small></span><span class="vr"><b>${esc(vaultDay(h.refundAt))}</b><small class="dim">${esc(vaultLeft(h.refundAt))}</small></span></li>`).join('')}</ul>` : ''}
      <button class="btn primary wide" id="vNew">Lock sats</button>`, (b) => {
      $('#vNew', b).onclick = () => vaultNew();
    }, opts);
  }

  function vaultNew() {
    if (needMint()) return;
    if (mintOf(S.active)?.info?.nut11 === false) return toast('This mint doesn’t support locked ecash.', 'warn');
    if (S.unit !== 'sat') { S.unit = 'sat'; save(); render(); }
    const minDay = new Date(Date.now() + 864e5).toISOString().slice(0, 10), maxDay = new Date(Date.now() + 5 * 365 * 864e5).toISOString().slice(0, 10);
    sheet('Lock sats', `${amountField('vamt', `Available: ${esc(fmt(bal(S.active, 'sat'), 'sat'))}`)}
      <label class="lbl" for="vfor">Lock for</label>
      <select id="vfor" class="field">${VAULT_FOR.map(([d, l]) => `<option value="${d}" ${d === 30 ? 'selected' : ''}>${l}</option>`).join('')}<option value="date">Pick a date…</option></select>
      <input id="vday" aria-label="Unlock date" class="field" type="date" min="${minDay}" max="${maxDay}" hidden>
      <p class="okline small center" id="vwhen"></p>
      <label class="check"><input type="checkbox" id="vok"> <span id="vokT"></span></label>
      <p class="dim small">The mint ${esc(mintLabel(mintOf(S.active) || { url: S.active }))} holds them until then, like all your ecash. Your seed phrase can’t bring a vault back if you lose this phone, so keep a backup file.</p>
      <button class="btn primary wide" id="vGo" disabled>Lock</button>`, (b) => {
      const until = () => {
        const v = $('#vfor', b).value;
        if (v === 'date') { const d = $('#vday', b).value; if (!d) return 0; const t = new Date(d + 'T09:00').getTime(); return Number.isNaN(t) ? 0 : t; }
        return Date.now() + +v * 864e5;
      };
      const upd = () => {
        $('#vday', b).hidden = $('#vfor', b).value !== 'date';
        const u = until();
        $('#vwhen', b).textContent = u ? I18N.t('Unlocks {0}').replace('{0}', whenShort(u)) : '';
        $('#vokT', b).textContent = u ? I18N.t('I understand I can’t get these sats back before {0}.').replace('{0}', vaultDay(u)) : I18N.t('Pick a date.');
        $('#vGo', b).disabled = !u || !$('#vok', b).checked;
      };
      $('#vfor', b).onchange = () => { $('#vok', b).checked = false; upd(); };
      $('#vday', b).oninput = () => { $('#vok', b).checked = false; upd(); };
      $('#vok', b).onchange = upd;
      upd();
      const go = $('#vGo', b);
      go.onclick = withBusy(go, async () => {
        const a = readAmt(b, 'vamt'); if (!a) return nope('Enter an amount.');
        const u = until(); if (!u || u <= Date.now()) return nope('Pick a date.');
        if (!(await bigOk(a))) return;
        await C.lockVault(a, u);
        render(); FX.play('sent'); FX.buzz('sent');
        toast(`${fmt(a, 'sat')} locked until ${vaultDay(u)}`);
        vaultSheet();
      });
    }, { back: () => vaultSheet() });
  }

  /* ================= cards: gift cards and the tip jar ================= */
  // share, save, copy link and print for a card picture. get() returns the current { blob, url }
  function cardTools(b, get, { name, text, link }) {
    const val = (v) => (typeof v === 'function' ? v() : v); // text and link may be getters, so they follow edits
    const file = () => new File([get().blob], name, { type: 'image/png' });
    const canFiles = () => get().blob && typeof File === 'function' && navigator.canShare?.({ files: [file()] });
    const download = () => { const a = document.createElement('a'); a.href = get().url; a.download = name; document.body.appendChild(a); a.click(); a.remove(); };
    $('#gSh', b).onclick = async () => {
      if (!get().blob) return;
      try {
        if (canFiles()) await navigator.share({ files: [file()], text: val(text) });
        else if (navigator.share) await navigator.share({ text: val(text) });
        else return copy(val(link), 'Link copied');
      } catch (e) { if (e?.name !== 'AbortError') copy(val(link), 'Link copied'); }
    };
    // phones: the share sheet has "Save Image"; computers: a normal download
    $('#gSv', b).onclick = async () => { if (!get().blob) return; if (canFiles()) { try { await navigator.share({ files: [file()] }); } catch (e) { if (e?.name !== 'AbortError') download(); } } else download(); };
    const cl = $('#gCl', b); if (cl) cl.onclick = () => copy(val(link), 'Link copied');
    const pr = $('#gPr', b); if (pr) pr.onclick = () => {
      const url = get().url; if (!url) return;
      const area = document.createElement('div'); area.id = 'printArea'; area.innerHTML = `<img src="${url}" alt="">`;
      document.body.appendChild(area); document.documentElement.classList.add('printing');
      const end = () => { area.remove(); document.documentElement.classList.remove('printing'); removeEventListener('afterprint', end); };
      addEventListener('afterprint', end);
      $('img', area).decode().catch(() => {}).then(() => { window.print(); setTimeout(() => { if (area.isConnected && !matchMedia('print').matches) end(); }, 1500); });
    };
  }

  const designPicker = (cur) => `<div class="gds" role="radiogroup" aria-label="Design">${GIFT.DESIGNS.map(([k, l]) => `<button role="radio" class="gd gd-${k}" data-d="${k}" aria-checked="${cur === k}"><i aria-hidden="true"></i>${l}</button>`).join('')}</div>`;

  // a card for a counter, a stream or a stall: your Lightning address as a big QR code
  function tipSheet() {
    const t = { address: S.npc?.address || '', title: '', name: '', design: 'classic', ...(S.tipJar || {}) };
    const canvas = document.createElement('canvas');
    let blob = null, url = '', timer = 0;
    sheet('Tip jar card', `<p class="dim">A card with your Lightning address and a big QR code, for a counter, a stream or a market stall. Anyone can tip you with any Lightning wallet.</p>
      <div class="gcard"><img id="gImg" alt=""></div>
      <label class="lbl" for="tja">Lightning address</label><input id="tja" class="field" maxlength="320" placeholder="you@npub.cash" autocomplete="off" autocapitalize="off" spellcheck="false" value="${esc(t.address)}">
      ${!S.npc?.address ? '<p class="hint">No address yet? <button class="lnk" id="tjs">Set up a free one</button></p>' : ''}
      <label class="lbl" for="tjt">Headline</label><input id="tjt" class="field" maxlength="30" placeholder="Tips welcome" autocomplete="off" dir="auto" value="${esc(t.title)}">
      <label class="lbl" for="tjn">Name</label><input id="tjn" class="field" maxlength="30" placeholder="Your name or shop (optional)" autocomplete="off" dir="auto" value="${esc(t.name)}">
      ${designPicker(t.design)}
      <div class="btnrow"><button class="btn primary" id="gSh">Share</button><button class="btn" id="gSv">Save image</button></div>
      <div class="btnrow"><button class="btn" id="gCl">Copy address</button>${typeof window.print === 'function' ? '<button class="btn" id="gPr">Print</button>' : ''}</div>
      ${hasNfc() ? '<button class="btn wide" id="gNfc">Write to NFC sticker</button><p class="dim small center">Stick it on the counter: a tap opens the payer’s Lightning wallet.</p>' : ''}`, (b) => {
      const img = $('#gImg', b), A = $('#tja', b);
      let dead = false;
      const ok = () => LNADDR.test(A.value.trim());
      const paint = async () => {
        if (dead || !A.isConnected) return;
        const address = A.value.trim().toLowerCase();
        t.address = address; t.title = $('#tjt', b).value.trim(); t.name = $('#tjn', b).value.trim();
        S.tipJar = { address: t.address, title: t.title, name: t.name, design: t.design }; save();
        A.classList.toggle('bad', !!address && !ok());
        await GIFT.drawTip(canvas, { design: t.design, address: ok() ? address : '', name: t.name,
          words: { title: t.title || I18N.t('Tips welcome'), scan: I18N.t('Scan with any Lightning wallet'), none: I18N.t('Add your Lightning address') } });
        const nextBlob = await new Promise((r) => canvas.toBlob(r, 'image/png'));
        if (dead || !nextBlob) return;
        blob = nextBlob;
        if (url) URL.revokeObjectURL(url);
        url = URL.createObjectURL(blob); img.src = url;
        img.alt = `${I18N.t('Tip jar card')}: ${address}`;
        $$('#gSh, #gSv, #gCl, #gPr, #gNfc', b).forEach((el) => (el.disabled = !ok()));
      };
      const later_ = () => { clearTimeout(timer); timer = window.setTimeout(paint, 250); };
      $$('#tja, #tjt, #tjn', b).forEach((el) => (el.oninput = later_));
      $$('.gd', b).forEach((el) => (el.onclick = () => { $$('.gd', b).forEach((y) => y.setAttribute('aria-checked', String(y === el))); t.design = el.dataset.d; paint(); }));
      const tjs = $('#tjs', b); if (tjs) tjs.onclick = () => openLnaddr();
      paint();
      setOnClose(() => { dead = true; clearTimeout(timer); if (url) { const u = url; url = ''; setTimeout(() => URL.revokeObjectURL(u), 1000); } });
      cardTools(b, () => ({ blob, url }), { name: 'blindsig-tip-jar.png', text: () => `⚡ ${t.address}`, link: () => t.address });
      $('#gCl', b).onclick = () => copy(A.value.trim(), 'Address copied');
      const gn = $('#gNfc', b); if (gn) gn.onclick = withBusy(gn, async () => { if (!ok()) return nope('Add your Lightning address'); await nfcWriteUrl('lightning:' + A.value.trim().toLowerCase()); });
    });
  }

  /* ================= gift cards ================= */
  const giftLink = (token) => location.origin + location.pathname + '#token=' + token;

  function giftSheet(amount = 0, msg = '') {
    if (needMint()) return;
    sheet('Gift card', `<p class="dim">Send sats as a card with a QR code. Whoever scans it gets the ecash, even without a wallet yet. Share it, save it or print it.</p>
      ${amountField('gamt', `Available: ${esc(fmt(bal(S.active)))}`)}
      <label class="lbl" for="gm">Message</label><input id="gm" class="field" maxlength="60" placeholder="Happy holidays!" autocomplete="off" dir="auto" value="${esc(isGiftMemo(msg) ? '' : msg)}">
      <label class="lbl" for="gf">From</label><input id="gf" class="field" maxlength="24" placeholder="Your name (optional)" autocomplete="off" dir="auto">
      <button class="btn primary wide" id="gmk">Create gift card</button>`, (b) => {
      if (amount) { $('#gamt', b).value = String(amount / 10 ** decimals(S.unit)); $('#gamt', b).dispatchEvent(new Event('input')); }
      const go = $('#gmk', b);
      go.onclick = withBusy(go, async () => {
        const a = readAmt(b, 'gamt'); if (!a) return nope('Enter an amount.');
        if (!(await bigOk(a))) return;
        const m = $('#gm', b).value.trim(), f = $('#gf', b).value.trim();
        const h = await C.sendEcash(a, { memo: giftMemo(m, f) });
        h.gift = { design: seasonDesign() }; save();
        render(); giftView(h); C.watchSent(sentClaimed);
        FX.play('sent'); FX.buzz('sent');
      });
    }, { back: () => sendSheet('ecash') });
  }

  function giftView(h, fromLog) {
    const st = S.settings;
    const link = giftLink(h.token), g = splitGift(h.memo), canvas = document.createElement('canvas');
    let blob = null, url = '';
    sheet('Gift card', `<div class="gcard"><img id="gImg" alt=""></div>
      ${designPicker(h.gift?.design || 'winter')}
      <div class="btnrow"><button class="btn primary" id="gSh">Share</button><button class="btn" id="gSv">Save image</button></div>
      <div class="btnrow"><button class="btn" id="gCl">Copy link</button>${typeof window.print === 'function' ? '<button class="btn" id="gPr">Print</button>' : ''}</div>
      ${hasNfc() ? '<button class="btn wide" id="gNfc">Write to NFC card</button><p class="dim small center">Any phone that taps the card opens the gift, iPhones too.</p>' : ''}
      ${fromLog ? '<div class="btnrow"><button class="btn" id="chk">Check status</button><button class="btn" id="rc">Reclaim</button></div>' : ''}
      <p class="dim small center">Whoever scans the code gets the ecash. If nobody claims it, you can take it back from your history.</p>`, (b) => {
      addNote(b, h);
      const img = $('#gImg', b);
      let dead = false;
      const paint = async () => {
        if (dead) return;
        const amt = h.unit === 'sat' ? Number(h.amount).toLocaleString('en-US') : fmt(h.amount, h.unit);
        await GIFT.draw(canvas, {
          design: h.gift?.design || 'winter', amount: amt, unit: h.unit === 'sat' ? 'sats' : '', fiat: h.unit === 'sat' && st.fiat && livePrice(st.fiatCur) ? fiatOf(h.amount) : '',
          msg: g.msg, from: g.from, link, words: { title: I18N.t('A gift for you'), scan: I18N.t('Scan with your phone camera to claim'), from: g.from ? I18N.t('from ' + g.from) : '', tooBig: I18N.t('This gift has too many small parts to fit in one code. Send the link instead.'), link: I18N.t('Open the link to claim') },
        });
        const nextBlob = await new Promise((r) => canvas.toBlob(r, 'image/png'));
        if (dead || !nextBlob) return;
        blob = nextBlob;
        if (url) URL.revokeObjectURL(url);
        url = URL.createObjectURL(blob); img.src = url;
        img.alt = `${I18N.t('Gift card')}: ${fmt(h.amount, h.unit)}${g.msg ? ' · ' + g.msg : ''}`;
      };
      paint();
      setOnClose(() => { dead = true; if (url) { const u = url; url = ''; setTimeout(() => URL.revokeObjectURL(u), 1000); } });
      $$('.gd', b).forEach((el) => (el.onclick = () => {
        $$('.gd', b).forEach((y) => y.setAttribute('aria-checked', String(y === el)));
        h.gift = { ...(h.gift || {}), design: el.dataset.d }; save(); paint();
      }));
      cardTools(b, () => ({ blob, url }), { name: 'blindsig-gift.png', text: `${g.msg ? g.msg + ' ' : ''}🎁 ${link}`, link });
      const gn = $('#gNfc', b); if (gn) gn.onclick = withBusy(gn, () => nfcWriteUrl(link));
      if (fromLog) {
        const chk = $('#chk', b), rc = $('#rc', b);
        chk.onclick = withBusy(chk, async () => { const s = await C.checkClaimed(h); toast(s === 'claimed' ? 'The gift was claimed.' : 'Not claimed yet.', s === 'claimed' ? 'ok' : 'warn'); if (s === 'claimed') detail(h); });
        rc.onclick = withBusy(rc, async () => { await C.reclaim(h); toast('Reclaimed into your wallet'); render(); detail(h); });
      }
    });
  }

  // someone opened a gift link without a wallet: show the gift first, then set them up and claim it
  function giftWelcome() {
    let t; try { t = C.parseToken(pendingToken); } catch { pendingToken = null; return welcome(0); }
    sheet('You got a gift', `${isGiftMemo(t.memo) ? giftBanner(t) : '<div class="giftr"><span aria-hidden="true">🎁</span><b>Someone sent you bitcoin</b></div>'}
      <p class="big">${bigAmt(t.amount, t.unit, '+')}</p>
      <p class="dim small center">Held by the mint <span data-notr>${esc(host(t.mint))}</span></p>
      <p class="warn">Unknown mint. Receiving adds it to your wallet. Only accept ecash from mints you trust.</p>
      <p>blindsig is a private bitcoin wallet that runs in your browser. Make one in a few seconds to keep this gift. No account, no email.</p>
      <button class="btn primary wide" id="gc">Claim it</button>
      <button class="btn wide" id="gh">I already have a wallet</button>`, (b) => {
      // (no fee lookup here: that would contact a stranger's mint before the person has agreed to anything)
      $('#gc', b).onclick = () => showSeed(generateMnemonic(wordlist, 128), true);
      $('#gh', b).onclick = () => welcome(SLIDES.length);
    }, { locked: true });
  }

  // right after a new wallet is made or restored: claim the gift that brought them here
  function claimPending() {
    if (!pendingToken && retryTok) { const t = retryTok; retryTok = null; later(() => receiveSheet('ecash', t)); return true; }
    if (!pendingToken) return false;
    const tok = pendingToken; pendingToken = null;
    later(async () => {
      try { const t = C.parseToken(tok); const h = await C.receiveEcash(t); C.selectMint(t.mint); setLocked(false); done(h, 'Gift claimed'); N.backupMints().catch(() => {}); }
      catch (e) { setLocked(false); toast(niceErr(e), 'err'); if (!S.mints.length) { retryTok = tok; mintsSheet(true); } else receiveSheet('ecash', tok); }
    });
    return true;
  }

  return {
    splitHome, splitNew, splitView, splitShare,
    vaultSheet, vaultNew,
    tipSheet, giftSheet, giftView, giftWelcome, claimPending,
    refreshSplit: () => { if (splitRefresh) splitRefresh(); },
    getPendingToken: () => pendingToken,
    setPendingToken: (t) => { pendingToken = t; },
  };
}
