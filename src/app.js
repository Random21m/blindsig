import * as FX from './fx.js';
import { Buffer } from 'buffer';
globalThis.Buffer = globalThis.Buffer || Buffer;
import { generateMnemonic, validateMnemonic } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english.js';
import QRCode from 'qrcode';
import { decode as decodeBolt11 } from 'light-bolt11-decoder';
import { UR, UREncoder } from '@gandlaf21/bc-ur';
import {
  S, save, getProofs, bal, total, sum, mintOf, mintLabel, host, esc, fmt, fmtParts, unitLabel,
  toBase, isFiatUnit, decimals, fiatOf, freezeStore, onWriteConflict, pinOn, pinInfo,
} from './store.js';
import * as L from './lock.js';
import * as C from './core.js';
import * as N from './nostr.js';
import { nostrUI } from './nostr-ui.js';
import * as I18N from './i18n.js';
import * as CH from './chart.js';
import { ioUI, hasNfc } from './io-ui.js';
import { historyUI, counted } from './history-ui.js';
import { cardsUI, vaults, vaultDay, isGiftMemo, giftBanner } from './cards-ui.js';
import { mintsUI } from './mints-ui.js';
import { settingsUI, saveFile } from './settings-ui.js';

/** @type {(s: string, r?: ParentNode) => any} */
const $ = (s, r = document) => r.querySelector(s);
/** @type {(s: string, r?: ParentNode) => any[]} */
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const st = S.settings;

/* ================= feedback ================= */
let tt;
function toast(msg, kind = 'ok') {
  const t = $('#toast'); t.textContent = msg; t.dataset.kind = kind; t.classList.add('on');
  clearTimeout(tt); tt = setTimeout(() => t.classList.remove('on'), 3600);
}
async function copy(text, label = 'Copied') {
  try { await navigator.clipboard.writeText(text); toast(label); } catch { toast('Copy blocked. Long-press to select instead.', 'warn'); }
}
async function pasteInto(el) {
  try { el.value = (await navigator.clipboard.readText()).trim(); el.dispatchEvent(new Event('input')); } catch { el.focus(); toast('Long-press the field to paste.', 'warn'); }
}
// a gentle "no": warning toast, error sound and a shake of the amount being typed
function nope(msg) { toast(msg, 'warn'); FX.fail($('#sheet .amt:not([hidden])') || $('#sheet .sb')); }
function niceErr(e) {
  const m = String(e?.message || e);
  if (/time(d)? ?out|aborted/i.test(m)) return 'The mint is taking too long to answer. Try again in a moment.';
  if (/failed to fetch|networkerror|load failed/i.test(m)) return 'Mint unreachable. Check your connection.';
  if (/not enough|insufficient/i.test(m)) return 'Not enough balance, including fees.';
  if (/already spent|token already/i.test(m)) return 'That ecash was already claimed.';
  if (/outputs (have )?already (been )?signed/i.test(m)) return 'This wallet is out of sync with the mint, maybe because it is also open on another device. Try again. If it keeps failing, see Advanced settings.';
  if (/blind auth|clear auth|auth token|authenticat/i.test(m)) return 'This mint needs you to log in. Open its details under Mints and tap Log in.';
  return m.length > 160 ? m.slice(0, 160) + '…' : m;
}
function withBusy(btn, fn) {
  return async (...a) => {
    if (btn.disabled) return;
    // keep the button's name for screen readers and its width so neighbors don't jump while spinning
    const html = btn.innerHTML, label = btn.getAttribute('aria-label'), name = label || btn.textContent.trim();
    const prevMinW = btn.style.minWidth;
    if (btn.offsetWidth) btn.style.minWidth = btn.offsetWidth + 'px';
    btn.disabled = true; btn.setAttribute('aria-busy', 'true'); if (name) btn.setAttribute('aria-label', name); btn.innerHTML = '<span class="spin"></span>';
    try { await fn(...a); } catch (e) { console.error(e); toast(niceErr(e), 'err'); FX.fail(btn); } finally {
      if (btn.isConnected) {
        btn.disabled = false; btn.innerHTML = html; btn.style.minWidth = prevMinW; btn.removeAttribute('aria-busy');
        if (label === null) btn.removeAttribute('aria-label'); else btn.setAttribute('aria-label', label);
      }
    }
  };
}
const later = (f) => setTimeout(f, 0);

/* ================= QR ================= */
const SVG_DOWN = '<svg class="ic" viewBox="0 0 24 24"><line x1="12" y1="5" x2="12" y2="19"/><polyline points="19 12 12 19 5 12"/></svg>';
const SVG_UP = '<svg class="ic" viewBox="0 0 24 24"><line x1="12" y1="19" x2="12" y2="5"/><polyline points="5 12 12 5 19 12"/></svg>';
const SVG_BACK = '<svg class="ic ic-sm" viewBox="0 0 24 24"><polyline points="15 18 9 12 15 6"/></svg>';
const SVG_CLOSE = '<svg class="ic ic-sm" viewBox="0 0 24 24"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>';
const SVG_CHEV_R = '<svg class="ic ic-sm" viewBox="0 0 24 24"><polyline points="9 18 15 12 9 6"/></svg>';
async function qrSvg(text) {
  try { return await QRCode.toString(text, { type: 'svg', margin: 0, errorCorrectionLevel: 'L', color: { dark: '#111318', light: '#f6f4ef' } }); }
  catch { return '<p class="qrerr">Too large for one QR. Use the animated code or copy.</p>'; }
}
function qrInvoice(box, inv) { qrSvg('lightning:' + inv.toUpperCase()).then((s) => { if (box.isConnected) box.innerHTML = s; }); }
// static or animated (BC-UR, compatible with cashu.me) QR for tokens
function qrToken(wrap, token) {
  /** @type {Array<[number, string]>} */
  const SPEEDS = [[500, 'slow'], [250, 'medium'], [150, 'fast']];
  /** @type {Array<[number, string]>} */
  const SIZES = [[50, 'S'], [100, 'M'], [150, 'L']];
  let animated = token.length > 700, sp = 1, sz = 1, timer = null, enc = null;
  wrap.innerHTML = `<div class="qr" data-q></div><div class="qrctl"></div>`;
  const box = $('[data-q]', wrap), ctl = $('.qrctl', wrap);
  const stop = () => { clearInterval(timer); timer = null; };
  const draw = async () => {
    stop();
    if (!animated) { box.innerHTML = await qrSvg(token); }
    else {
      enc = new UREncoder(UR.fromBuffer(Buffer.from(token)), SIZES[sz][0], 0);
      const tick = async () => { const s = await qrSvg(enc.nextPart().toUpperCase()); if (box.isConnected) box.innerHTML = s; else stop(); };
      await tick(); timer = setInterval(tick, SPEEDS[sp][0]);
    }
    ctl.innerHTML = `<button class="chip" data-a="mode">${animated ? 'Animated' : 'Static'}</button>${animated ? `<button class="chip" data-a="speed">Speed: ${SPEEDS[sp][1]}</button><button class="chip" data-a="size">Size: ${SIZES[sz][1]}</button>` : ''}`;
    $$('button', ctl).forEach((b) => (b.onclick = () => {
      if (b.dataset.a === 'mode') animated = !animated;
      if (b.dataset.a === 'speed') sp = (sp + 1) % 3;
      if (b.dataset.a === 'size') sz = (sz + 1) % 3;
      draw();
    }));
  };
  draw();
  return stop;
}

/* ================= amount input + keypad ================= */
function amountField(id, hint, unit = S.unit) {
  const p = fmtParts(0, unit);
  return `<div class="amtwrap"><label class="amt"><span class="amt-pre">${esc(p.pre)}</span><input id="${id}" data-unit="${esc(unit)}" ${st.keypad ? 'inputmode="none" readonly' : `inputmode="${decimals(unit) > 0 ? 'decimal' : 'numeric'}"`} placeholder="0" autocomplete="off" aria-label="Amount"><span class="amt-post">${esc(p.post)}</span></label>
    <p class="hint" data-hint="${id}">${hint}</p>
    ${st.keypad ? `<div class="kp" data-for="${id}">${['1', '2', '3', '4', '5', '6', '7', '8', '9', decimals(unit) > 0 ? '.' : '', '0', '⌫'].map((k) => (k ? `<button type="button" data-k="${k}"${k === '⌫' ? ' aria-label="Backspace"' : ''}>${k}</button>` : '<span></span>')).join('')}</div>` : ''}</div>`;
}
function bindKeypads(b) {
  $$('.kp', b).forEach((kp) => {
    const inp = $('#' + kp.dataset.for, b);
    const press = (k) => {
      if (!k) return;
      let v = inp.value;
      if (k === '⌫') v = v.slice(0, -1);
      else if (k === '.') { if (!v.includes('.')) v = (v || '0') + '.'; }
      else if (v.replace('.', '').length < 12) { if (v.includes('.') && v.split('.')[1].length >= 2) return FX.shake(inp.closest('.amt')); v = v === '0' ? k : v + k; }
      else return FX.shake(inp.closest('.amt'));
      inp.value = v; inp.dispatchEvent(new Event('input'));
    };
    let lastPd = 0;
    kp.addEventListener('pointerdown', (e) => {
      if (e.button > 0) return;
      const k = e.target.closest('button')?.dataset.k;
      if (!k) return;
      e.preventDefault();
      lastPd = performance.now();
      press(k);
    });
    kp.onclick = (e) => {
      if (e.detail > 0 && performance.now() - lastPd < 500) return;
      press(e.target.closest('button')?.dataset.k);
    };
  });
  $$('.amt input', b).forEach((i) => i.addEventListener('input', () => {
    if (!st.keypad) i.value = i.value.replace(decimals(i.dataset.unit) > 0 ? /,/g : /(?!)/g, '.').replace(decimals(i.dataset.unit) > 0 ? /[^0-9.]/g : /\D/g, '');
    // long amounts: widen the box to fit every digit and shrink the digits to fit the screen
    const n = i.value.length;
    if (n <= 7) { i.style.fontSize = ''; i.style.maxWidth = ''; return; }
    const room = i.closest('.amtwrap').clientWidth - 70; // leave space for the unit
    i.style.maxWidth = (n + 0.6) + 'ch';
    i.style.fontSize = Math.max(20, Math.min(56, room / ((n + 0.6) * 0.62))) + 'px';
  }));
}
const readAmt = (b, id = 'amt') => { const i = $('#' + id, b); return toBase(i.value, i.dataset.unit); };

/* ================= home ================= */
const safeUrl = (u) => { const s = String(u || '').trim(); return /^https?:\/\//i.test(s) ? s : ''; };
const safeDecode = (s) => { try { return decodeURIComponent(s); } catch { return s; } };
let shownBal = null, scrambleGen = 0;
function scramble(el, txt) {
  const my = ++scrambleGen; // a newer balance cancels an older animation still running
  el.closest('.hero')?.removeAttribute('aria-busy');
  if (!FX.motionOn() || shownBal === null || txt === shownBal) { el.textContent = txt; shownBal = txt; return; }
  shownBal = txt;
  const hero = el.closest('.hero');
  if (hero) hero.setAttribute('aria-busy', 'true');
  const g = '0123456789#$%&*+=?', L = txt.length; let f = 0;
  const run = () => {
    if (my !== scrambleGen) return;
    f++;
    if (f < 6 + L * 2) {
      el.textContent = [...txt].map((c, i) => (/[,.]/.test(c) || f > 4 + i * 2 ? c : g[(Math.random() * g.length) | 0])).join('');
      requestAnimationFrame(run);
    } else {
      el.textContent = txt;
      if (hero) hero.removeAttribute('aria-busy');
    }
  };
  run();
}
const KIND = {
  'ln-in': ['Received', 'Lightning'], 'ln-out': ['Sent', 'Lightning'], 'ecash-in': ['Received', 'Ecash'], 'ecash-out': ['Sent', 'Ecash'],
  'chain-in': ['Received', 'On-chain'], 'chain-out': ['Sent', 'On-chain'],
};
const RETURN_AFTER = [[0, 'Never'], [3600e3, '1 hour'], [864e5, '1 day'], [7 * 864e5, '1 week'], [30 * 864e5, '30 days']];
// contacts saved with an npub can be picked as the person to lock ecash to
const keyContacts = () => (S.contacts || []).map((c) => ({ ...c, npub: (String(c.to).match(/^(npub1[02-9ac-hj-np-z]+)(@|$)/i) || [])[1] })).filter((c) => c.npub);
const whenShort = (ts) => new Date(ts).toLocaleString(I18N.dateLocale(), { weekday: 'short', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
const kindOf = (h) => { const k = KIND[h.kind] || ['Payment', '']; return h.vault ? ['Locked', 'Time vault'] : h.nutzap ? [k[0], 'Nutzap'] : (h.gift || (h.kind === 'ecash-in' && isGiftMemo(h.memo)) ? [k[0], 'Gift card'] : k); };
const STATUS = { pending: 'Pending', done: '', claimed: '', reclaimed: 'Reclaimed', returned: 'Came back', expired: 'Expired', failed: 'Failed' };
let logFilter = 'all', logLimit = 100;
function stamp(ts) {
  const d = new Date(ts), s = (Date.now() - ts) / 1000;
  if (s < 60) return 'just now'; if (s < 3600) return Math.floor(s / 60) + ' min ago';
  if (new Date().toDateString() === d.toDateString()) return d.toLocaleTimeString(I18N.dateLocale(), { hour: '2-digit', minute: '2-digit' });
  return d.toLocaleDateString(I18N.dateLocale(), { month: 'short', day: 'numeric' });
}
// small live BTC price in the top bar, in the theme's accent colour
let shownPrice = 0, dirTimer;
// the saved price only while it's recent: an old one (offline for a while) would show wrong fiat values
const livePrice = (cur) => (C.priceAge() < 30 * 60e3 ? S.price[cur] || 0 : 0);
function btcPrice() {
  const el = $('#btcPrice'), price = st.fiat ? livePrice(st.fiatCur) : 0;
  el.hidden = !price;
  if (!price) return;
  $('#btcVal').textContent = price.toLocaleString('en-US', { style: 'currency', currency: st.fiatCur, maximumFractionDigits: 0 });
  el.title = `1 BTC · ${st.fiatCur}`;
  if (shownPrice && price !== shownPrice) {
    $('#btcDir').textContent = price > shownPrice ? '▲' : '▼';
    el.classList.remove('moved'); void el.offsetWidth; el.classList.add('moved');
    clearTimeout(dirTimer); dirTimer = setTimeout(() => el.classList.remove('moved'), 4000);
  }
  shownPrice = price;
}
// tap the price chip: a live chart of the bitcoin price, drag along it to read any point
let chartPeriod = 'day';
const money = (n, cur) => n.toLocaleString('en-US', { style: 'currency', currency: cur, maximumFractionDigits: n < 100 ? 2 : 0 });
function priceChart() {
  const cur = st.fiatCur;
  sheet('Bitcoin price', `<div class="pch" data-notr>
      <div class="pcp" id="pcP">${S.price[cur] ? money(S.price[cur], cur) : '…'}</div>
      <div class="pcc" id="pcC">&nbsp;</div>
    </div>
    <div class="pcw" id="pcW" tabindex="0" role="slider" aria-orientation="horizontal" aria-label="Bitcoin price chart" aria-valuemin="0" aria-valuemax="0" aria-valuenow="0"><div class="pcmsg dim small" id="pcM">Loading…</div></div>
    <div class="pct dim small" data-notr><span id="pcT0"></span><span id="pcT1"></span></div>
    ${seg(CH.RANGES.map(([k, p]) => [p, k]), chartPeriod)}
    <dl class="kv" id="pcK"></dl>
    <p class="dim small center">Prices from Coinbase · live while open</p>
    <button class="btn wide" id="pcS">Price settings</button>`, (b) => {
    let pts = null, geo = null, ctrl = null, scrub = -1, dead = false;
    const W = $('#pcW', b), P = $('#pcP', b), Cc = $('#pcC', b);
    const label = () => CH.RANGES.find((r) => r[1] === chartPeriod)[2];
    function head() {
      if (!pts) return;
      const s = CH.stats(pts);
      if (scrub >= 0) {
        const [t, p] = pts[scrub], d = p - s.first;
        P.textContent = money(p, cur);
        W.setAttribute('aria-valuenow', String(scrub)); W.setAttribute('aria-valuetext', `${money(p, cur)}, ${CH.when(t, chartPeriod)}`);
        Cc.className = 'pcc ' + (d < 0 ? 'dn' : 'up');
        Cc.innerHTML = `<bdi>${d < 0 ? '▼' : '▲'} ${esc(money(Math.abs(d), cur))} (${Math.abs((d / s.first) * 100).toFixed(2)}%)</bdi> · <bdi>${esc(CH.when(t, chartPeriod))}</bdi>`;
        return;
      }
      P.textContent = money(s.last, cur);
      W.setAttribute('aria-valuemax', String(pts.length - 1)); W.setAttribute('aria-valuenow', String(pts.length - 1)); W.setAttribute('aria-valuetext', `${money(s.last, cur)}, ${CH.when(pts[pts.length - 1][0], chartPeriod)}`);
      Cc.className = 'pcc ' + (s.change < 0 ? 'dn' : 'up');
      Cc.innerHTML = `<bdi>${s.change < 0 ? '▼' : '▲'} ${esc(money(Math.abs(s.change), cur))} (${Math.abs(s.pct).toFixed(2)}%)</bdi> · <span>${esc(I18N.t(label()))}</span>`;
    }
    function draw() {
      if (!pts || dead) return;
      const w = W.clientWidth || 320, h = W.clientHeight || 200, s = CH.stats(pts);
      geo = CH.geometry(pts, w, h);
      const tone = s.change < 0 ? 'var(--err)' : 'var(--up,var(--ac))';
      const [lx, ly] = geo.xy[geo.xy.length - 1];
      W.innerHTML = `<svg width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" aria-hidden="true">
        <defs><linearGradient id="pcG" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${tone}" stop-opacity=".28"/><stop offset="1" stop-color="${tone}" stop-opacity="0"/></linearGradient></defs>
        <path d="${geo.area}" fill="url(#pcG)"/>
        <path d="${geo.line}" fill="none" stroke="${tone}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>
        <circle class="pcnow" cx="${lx}" cy="${ly}" r="4" fill="${tone}"/>
        <g id="pcX" style="display:none"><line x1="0" x2="0" y1="0" y2="${h}" stroke="var(--dim)" stroke-dasharray="3 3"/><circle r="5" fill="${tone}" stroke="var(--bg)" stroke-width="2"/></g>
      </svg>`;
      W.setAttribute('aria-label', `${I18N.t('Bitcoin price chart')}: ${I18N.t(label())}, ${money(s.first, cur)} → ${money(s.last, cur)}`);
      $('#pcT0', b).textContent = CH.when(pts[0][0], chartPeriod);
      $('#pcT1', b).textContent = CH.when(pts[pts.length - 1][0], chartPeriod);
      $('#pcK', b).innerHTML = `<dt>Low</dt><dd data-notr>${esc(money(s.lo, cur))}</dd><dt>High</dt><dd data-notr>${esc(money(s.hi, cur))}</dd>`;
      I18N.translateTree($('#pcK', b));
      mark(); head();
    }
    function mark() {
      const g = $('#pcX', W); if (!g || !geo) return;
      g.style.display = scrub < 0 ? 'none' : ''; if (scrub < 0) return;
      const [x, y] = geo.xy[scrub];
      g.firstElementChild.setAttribute('x1', x); g.firstElementChild.setAttribute('x2', x);
      g.lastElementChild.setAttribute('cx', x); g.lastElementChild.setAttribute('cy', y);
    }
    const at = (e) => { if (!geo) return; const r = W.getBoundingClientRect(); scrub = CH.nearest(geo.xy, e.clientX - r.left); mark(); head(); };
    const off = () => { if (scrub < 0) return; scrub = -1; mark(); head(); };
    W.onpointerdown = (e) => { at(e); };
    W.onpointermove = (e) => { if (e.pointerType === 'mouse' || e.buttons) at(e); };
    W.onpointerup = W.onpointercancel = (e) => { if (e.pointerType !== 'mouse') off(); };
    W.onpointerleave = off;
    W.onkeydown = (e) => {
      if (!pts) return;
      const k = { ArrowLeft: -1, ArrowRight: 1 }[e.key];
      if (k) { e.preventDefault(); scrub = Math.max(0, Math.min(pts.length - 1, (scrub < 0 ? pts.length - 1 : scrub) + k * Math.max(1, Math.round(pts.length / 60)))); mark(); head(); }
      else if (e.key === 'Escape' && scrub >= 0) { e.stopPropagation(); off(); }
    };
    W.onblur = off;
    // nothing from the last range stays on screen while the next one loads or fails
    const blank = () => { Cc.className = 'pcc'; Cc.innerHTML = '&nbsp;'; P.textContent = S.price[cur] ? money(S.price[cur], cur) : '…'; $('#pcK', b).innerHTML = ''; $('#pcT0', b).textContent = $('#pcT1', b).textContent = ''; };
    async function load(quiet) {
      ctrl?.abort(); ctrl = new AbortController();
      const period = chartPeriod;
      if (!quiet && !CH.fresh(cur, period)) { pts = null; blank(); W.innerHTML = '<div class="pcmsg dim small">Loading…</div>'; I18N.translateTree(W); }
      try {
        const raw = await CH.series(cur, period, ctrl.signal);
        if (dead || period !== chartPeriod) return;
        pts = CH.withSpot(raw, S.price[cur]); draw();
      } catch (e) {
        if (dead || e.name === 'AbortError' || period !== chartPeriod) return;
        if (quiet && pts) return;
        pts = null; geo = null; blank();
        W.innerHTML = '<div class="pcmsg"><p class="dim small">Couldn’t load the chart. Check your connection.</p><button class="btn" id="pcR">Try again</button></div>';
        I18N.translateTree(W);
        $('#pcR', W).onclick = () => load();
      }
    }
    bindSeg(b, (p) => { chartPeriod = p; scrub = -1; load(); });
    $('#pcS', b).onclick = () => SECTIONS.privacy();
    // live: the spot price every 30 s, and the history again once it goes stale
    const tick = async () => { if (document.hidden || dead) return; if (await C.loadPrice()) render(); load(true); };
    const timer = setInterval(tick, 30000);
    let rz; const onRz = () => { clearTimeout(rz); rz = setTimeout(draw, 120); };
    addEventListener('resize', onRz);
    onClose = () => { dead = true; clearInterval(timer); clearTimeout(rz); removeEventListener('resize', onRz); ctrl?.abort(); };
    load();
  });
}
// shrink the balance digits until the whole line fits the screen
function fitBal() {
  const row = $('.balrow'), el = $('#bal');
  el.style.fontSize = '';
  // every item uses min-width:0, so add up the parts' natural widths instead of trusting the row
  const gap = parseFloat(getComputedStyle(row).columnGap) || 0;
  const need = [...row.children].reduce((t, c) => t + c.scrollWidth, 0) + gap * (row.children.length - 1), have = row.clientWidth;
  if (need > have) {
    const fixed = need - el.scrollWidth;
    el.style.fontSize = Math.max(22, parseFloat(getComputedStyle(el).fontSize) * ((have - fixed) / el.scrollWidth) * 0.96) + 'px';
  }
}
addEventListener('resize', () => fitBal());
function render() {
  document.documentElement.dataset.accent = st.theme;
  $('#lockBtn').hidden = !pinOn();
  document.documentElement.dataset.motion = st.motion === false ? 'off' : 'on';
  const m = mintOf(S.active);
  $('#mintName').textContent = m ? mintLabel(m) : I18N.t('No mint selected');
  $('#mintHost').textContent = m && m.nick ? host(m.url) : '';
  const units = m ? m.units || ['sat'] : ['sat'];
  const uc = $('#unitChip'); uc.textContent = unitLabel(S.unit); uc.hidden = units.length < 2; uc.disabled = units.length < 2;
  const p = st.hideAmounts ? { pre: '', value: HIDDEN, post: '' } : fmtParts(total(), S.unit);
  $('#balPre').textContent = p.pre; $('#balPost').textContent = p.post;
  scramble($('#bal'), p.value);
  fitBal();
  $('.balrow').setAttribute('aria-pressed', String(!!st.hideAmounts));
  // screen readers hear the balance too, not only what tapping it does
  $('.balrow').setAttribute('aria-label', st.hideAmounts ? 'Show or hide amounts' : `${p.pre}${p.value}${p.post ? ' ' + p.post : ''} · Show or hide amounts`);
  $('#fiat').textContent = S.unit === 'sat' && st.fiat && livePrice(st.fiatCur) && !st.hideAmounts ? fiatOf(total('sat')) : '';
  btcPrice();
  $('#mintBal').textContent = S.mints.length > 1 && m && !st.hideAmounts ? `${fmt(bal(m.url))} at this mint` : '';
  // backup reminder: never backed up (or not for a month) once there's money and some history;
  // dismissing it waits a month. Not shown together with the Safari-tab warning.
  const MONTH = 30 * 864e5, now = Date.now();
  // mint risk: one mint holding more than the limit (sats). Dismissing waits until it grows by half again.
  const risky = st.mintWarn ? S.mints.find((x) => { const v = bal(x.url, 'sat'); return v > st.mintWarn && v > (x.riskAck || 0) * 1.5; }) : null;
  $('#riskWarn').hidden = !(risky && $('#tabWarn').hidden);
  if (risky && st.autoSpread) later(autoSpread);
  if (risky) { $('#riskText').textContent = `${mintLabel(risky)} holds ${st.hideAmounts ? HIDDEN : fmt(bal(risky.url, 'sat'), 'sat')}. A mint holds the bitcoin behind your ecash, so keep large amounts across a few mints you trust.`; $('#riskWarn').dataset.u = risky.url; }
  $('#bkWarn').hidden = !(S.mnemonic && $('#tabWarn').hidden && $('#riskWarn').hidden && (total('sat') >= 1000 || S.history.length >= 3) && total('sat') > 0
    && (!S.lastBackup || now - S.lastBackup > MONTH) && now - (st.backupNagged || 0) > MONTH);
  // motd
  const motd = m?.info?.motd;
  $('#motd').hidden = !(motd && motd !== m.motdSeen);
  if (motd) $('#motdText').textContent = motd;
  // log
  // folded history: just the "History ▸" line, for a clean main screen
  $('#histToggle').setAttribute('aria-expanded', String(!st.hideHistory));
  $('#logBody').hidden = !!st.hideHistory; $('#logTabs').hidden = !!st.hideHistory;
  const q = histQ.trim().toLowerCase();
  $('#histQ').hidden = S.history.length < 2 && !q;
  const list = S.history.filter((h) => !(h.split && h.status !== 'done')).filter((h) => logFilter === 'all' || (logFilter === 'pending' ? h.status === 'pending' : logFilter === 'ln' ? h.kind.startsWith('ln') || h.kind.startsWith('chain') : h.kind.startsWith('ecash')))
    .filter((h) => !q || q.split(/\s+/).every((w) => searchText(h).includes(w)));
  const shown = list.slice(0, logLimit);
  $('#moreHist').hidden = list.length <= logLimit;
  $$('#logTabs button').forEach((b) => b.setAttribute('aria-pressed', b.dataset.f === logFilter));
  const nextHistHtml = shown.map((h) => {
    const out = h.kind.endsWith('out');
    const [verb, via] = kindOf(h);
    const open = h.kind === 'ecash-out' && h.status === 'pending';
    const claim = h.kind === 'ecash-in' && h.status === 'pending';
    if (h.live) {
      const title = h.method === 'onchain' ? 'Deposit address' : 'Lightning offer';
      return `<li><button class="row s-live" data-id="${esc(h.id)}">
      <span class="ri in" aria-hidden="true">${SVG_DOWN}</span>
      <span class="rt"><b>${title}</b><small><span>${stamp(h.ts)}</span>${h.note ? ' · <span dir="auto" data-notr>✎ ' + esc(h.note) + '</span>' : h.memo ? ' · <span dir="auto" data-notr>' + esc(h.memo) + '</span>' : ''}</small></span>
      <span class="ra"><span class="amtv in">${st.hideAmounts ? HIDDEN : '+' + esc(fmt(h.received || 0, h.unit || 'sat'))}</span><em class="pill p-live">Reusable</em></span></button></li>`;
    }
    const stx = h.vault ? (h.status === 'pending' ? `🔒 ${vaultDay(h.refundAt)}` : h.status === 'returned' ? I18N.t('Unlocked') : STATUS[h.status] ?? '') : open ? 'Unclaimed' : claim ? 'Tap to claim' : STATUS[h.status] ?? '';
    const sub = h.note ? '✎ ' + h.note : h.kind === 'chain-out' && h.memo === h.request ? '' : h.memo;
    return `<li><button class="row s-${esc(h.status)}" data-id="${esc(h.id)}">
      <span class="ri ${out ? 'out' : 'in'}" aria-hidden="true">${out ? SVG_UP : SVG_DOWN}</span>
      <span class="rt"><b>${verb} · ${via}</b><small><span>${stamp(h.ts)}</span>${sub ? ' · <span dir="auto" data-notr>' + esc(sub) + '</span>' : ''}</small></span>
      <span class="ra"><span class="amtv ${out ? 'out' : 'in'}">${st.hideAmounts ? HIDDEN : (out ? '−' : '+') + esc(fmt(h.amount, h.unit || 'sat'))}</span>${stx ? `<em class="pill p-${h.vault && h.status === 'pending' ? 'vault' : open || claim ? 'open' : esc(h.status)}">${esc(stx)}</em>` : ''}</span></button></li>`;
  }).join('');
  const histKey = I18N.lang + '\0' + nextHistHtml;
  if (histKey !== lastHistHtml) { lastHistHtml = histKey; $('#hist').innerHTML = nextHistHtml; }
  $('#empty').hidden = list.length > 0;
  $('#sumBtn').hidden = !S.history.some(counted);
  CU.refreshSplit();
  const vs = vaults(), vc = $('#vaultChip');
  vc.hidden = !vs.length;
  if (vs.length) vc.textContent = `🔒 ${st.hideAmounts ? HIDDEN : fmt(vs.reduce((t, h) => t + h.amount, 0), 'sat')} ${I18N.t('in the time vault')}`;
  $('#chkAll').hidden = !(logFilter === 'pending' && list.length);
  $('#empty').textContent = q ? 'No matches.' : S.history.length ? 'Nothing in this view.' : 'No transactions yet. Receive some ecash or top up over Lightning.';
}

// big sends: with a PIN set, ask for it (or Face ID) before more than st.confirmOver sats leave
async function bigOk(amount, unit = S.unit) {
  // fiat units: converted at the current price; with no price (or an unknown unit) always ask
  const fp = isFiatUnit(unit) ? S.price[unit.toUpperCase()] : 0;
  const sats = unit === 'sat' ? amount : unit === 'msat' ? amount / 1000 : fp > 0 ? ((amount / 10 ** decimals(unit)) / fp) * 1e8 : Infinity;
  if (!st.confirmOver || !pinOn() || sats <= st.confirmOver) return true;
  return L.authorize(`Sending ${fmt(amount, unit)}`);
}
// hidden amounts (like cashu.me): tap the balance to switch
const HIDDEN = '••••';
// history search: notes, memos, amounts (as shown and as plain digits), kind, status and mint
let histQ = '', lastHistHtml = null;
function searchText(h) {
  const [verb, via] = (KIND[h.kind] && kindOf(h)) || ['', ''];
  return [I18N.t(verb), I18N.t(via), verb, via, h.note, h.memo, fmt(h.amount || h.received || 0, h.unit || 'sat'), String(h.amount || h.received || 0), I18N.t(STATUS[h.status] || ''), host(h.mint || '')].filter(Boolean).join(' ').toLowerCase();
}

/* ================= sheet system ================= */
let open = false, locked = false, onClose = null, lastFocus = null, flushNote = null, closeTimer = null, ignorePop = 0;
function sheet(title, html, mount, opts = {}) {
  locked = !!opts.locked; HU.clearShownDetail();
  clearTimeout(closeTimer); closeTimer = null;
  if (flushNote) { const f = flushNote; flushNote = null; f(); }
  if (onClose) { const f = onClose; onClose = null; f(); }
  const body = $('#sheetBody');
  body.innerHTML = `<div class="bar">${opts.back ? `<button class="back" aria-label="Back">${SVG_BACK}</button>` : ''}<h2 id="sheetTitle" tabindex="-1">${esc(title)}</h2>${locked ? '' : `<button class="x" aria-label="Close">${SVG_CLOSE}</button>`}</div><div class="sb">${html}</div>`;
  const x = $('.x', body); if (x) x.onclick = () => closeSheet();
  const bk = $('.back', body); if (bk) bk.onclick = opts.back;
  if (!open) {
    history.pushState({ sheet: 1 }, ''); open = true;
    const sh = $('#sheet');
    sh.hidden = false; void sh.offsetWidth; sh.classList.add('on');
    // keyboard and screen readers stay inside the panel; the page behind is out of reach until it closes
    lastFocus = document.activeElement; $('.app').inert = true;
  }
  body.scrollTop = 0;
  bindKeypads(body);
  mount && mount(body);
  $('#sheetTitle', body).focus({ preventScroll: true });
}
function closeSheet(fromPop) {
  if (!open) return;
  if (locked) { if (fromPop) history.pushState({ sheet: 1 }, ''); return; }
  open = false;
  if (flushNote) { const f = flushNote; flushNote = null; f(); }
  if (onClose) { const f = onClose; onClose = null; f(); }
  $('.app').inert = false;
  if (lastFocus?.isConnected) lastFocus.focus({ preventScroll: true }); lastFocus = null;
  $('#sheet').classList.remove('on');
  clearTimeout(closeTimer);
  closeTimer = setTimeout(() => { closeTimer = null; if (!open) { $('#sheet').hidden = true; $('#sheetBody').innerHTML = ''; } }, 240);
  if (!fromPop) { ignorePop++; history.back(); }
  render();
}
addEventListener('popstate', () => { if (ignorePop > 0) { ignorePop--; return; } if (open) closeSheet(true); });
addEventListener('keydown', (e) => { if (e.key === 'Escape') { if (!$('#scanner').hidden) stopScan(); else closeSheet(); } });

const seg = (items, which) => `<div class="seg" role="group">${items.map(([k, l]) => `<button data-t="${k}" aria-pressed="${k === which}">${l}</button>`).join('')}</div>`;
function bindSeg(b, onSwitch) {
  $$('.seg button', b).forEach((t) => (t.onclick = () => {
    $$('.seg button', b).forEach((x) => x.setAttribute('aria-pressed', x === t));
    $$('.pane', b).forEach((p) => (p.hidden = p.dataset.p !== t.dataset.t));
    onSwitch && onSwitch(t.dataset.t);
  }));
}
const bigAmt = (n, unit, sign = '') => { const p = fmtParts(n, unit); return `${sign}${esc(p.pre)}${esc(p.value)}${p.post ? ` <small>${esc(p.post)}</small>` : ''}`; };
const kv = (rows) => `<dl class="kv">${rows.filter(Boolean).map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join('')}</dl>`;
const armor = (t) => `<pre class="armor"><span>-----BEGIN CASHU TOKEN-----</span>\n${esc(t)}\n<span>-----END CASHU TOKEN-----</span></pre>`;
const toggle = (id, label, desc, on) => `<label class="tg"><span class="tgt"><b>${label}</b>${desc ? `<small>${desc}</small>` : ''}</span><input type="checkbox" id="${id}" ${on ? 'checked' : ''}><i aria-hidden="true"></i></label>`;
// every switch says what it just did ("Sounds: on"); runs before the switch's own handler, so a
// handler with its own message (an error, "Mint list backed up") still has the last word
document.addEventListener('change', (e) => {
  const el = /** @type {HTMLInputElement} */ (e.target);
  if (!el.matches?.('.tg input[type=checkbox]') || !el.closest('#sheet') || el.id === 't_bio') return;
  const name = el.closest('.tg').querySelector('b')?.textContent || '';
  if (name) toast(`${name}: ${el.checked ? 'on' : 'off'}`);
}, true);
const needMint = () => { if (!S.active) { mintsSheet(true); return true; } return false; };

/* ================= onboarding ================= */
const SLIDES = [
  ['Ecash is digital cash', 'Tokens you hold on your device, like notes in a wallet. Payments are private: the mint can’t see who pays whom.'],
  ['Mints hold the bitcoin', 'A mint issues ecash against bitcoin it keeps. You trust the mint with your funds, so pick carefully and start small.'],
  ['Your seed is your backup', 'A 12-word phrase can restore your ecash if you lose this device. Write it down and keep it offline.'],
];
function welcome(i = 0, replay = false) {
  if (i < SLIDES.length) {
    const [h, p] = SLIDES[i];
    return sheet(`${i + 1} / ${SLIDES.length}`, `${i === 0 ? `<pre class="ascii" aria-hidden="true"> _     _ _           _     _
| |__ | (_)_ __   __| |___(_) __ _
| '_ \\| | | '_ \\ / _\` / __| |/ _\` |
| |_) | | | | | | (_| \\__ \\ | (_| |
|_.__/|_|_|_| |_|\\__,_|___/_|\\__, |
                             |___/</pre>` : ''}
      <h3 class="slh">${h}</h3><p class="lead">${p}</p>
      <div class="dots">${SLIDES.map((_, k) => `<i class="${k === i ? 'on' : ''}"></i>`).join('')}</div>
      <button class="btn primary wide" id="nx">Next</button>${i > 0 ? '<button class="btn wide" id="pv">Back</button>' : ''}`, (b) => {
      $('#nx', b).onclick = () => welcome(i + 1, replay);
      const pv = $('#pv', b); if (pv) pv.onclick = () => welcome(i - 1, replay);
    }, { locked: !replay });
  }
  if (replay) { locked = false; return closeSheet(); }
  sheet('Set up', `<p class="lead">Create a new wallet, or restore one from your seed phrase.</p>
    <button class="btn primary wide" id="nw">Create new wallet</button>
    <button class="btn wide" id="rs">Restore from seed phrase</button>
    <button class="btn wide" id="rf">Restore from backup file</button>
    <p class="dim small">Keys are generated on this device and never leave it.</p>`, (b) => {
    $('#nw', b).onclick = () => showSeed(generateMnemonic(wordlist, 128), true);
    $('#rs', b).onclick = () => restoreSheet(true);
    $('#rf', b).onclick = () => backupRestoreSheet(true);
  }, { locked: true });
}
const seedGrid = (m) => `<ol class="seed" dir="ltr">${m.split(' ').map((w, i) => `<li><span>${String(i + 1).padStart(2, '0')}</span>${esc(w)}</li>`).join('')}</ol>`;
function showSeed(m, isNew, back) {
  sheet('Seed phrase', `<p>${isNew ? 'Write these 12 words down in order and keep them offline. They restore your ecash if this device is lost.' : 'Anyone with these words can take your ecash. Never share them.'}</p>
    ${seedGrid(m)}
    ${isNew ? `<label class="chk"><input type="checkbox" id="ok"> I wrote it down</label><button class="btn primary wide" id="go" disabled>Continue</button>`
    : '<button class="btn wide" id="cp">Copy seed phrase</button>'}`, (b) => {
    if (isNew) {
      $('#ok', b).onchange = (e) => ($('#go', b).disabled = !e.target.checked);
      $('#go', b).onclick = () => { C.setSeed(m); S.onboarded = true; save(); if (!claimPending()) mintsSheet(true); };
    } else $('#cp', b).onclick = () => copy(m, 'Seed copied. Clear your clipboard after.');
  }, { locked: isNew, back });
}
let restoring = false;
function restoreSheet(onboarding) {
  sheet('Restore', `<p>Enter your 12 or 24 word seed phrase.</p>
    <textarea id="words" rows="4" placeholder="word1 word2 word3 …" spellcheck="false" autocapitalize="off" autocomplete="off"></textarea>
    <p class="hint" id="wh">&nbsp;</p>
    <button class="btn primary wide" id="go" disabled>Restore</button>`, (b) => {
    const ta = $('#words', b), go = $('#go', b);
    const norm = () => ta.value.trim().toLowerCase().split(/\s+/).filter(Boolean).join(' ');
    ta.oninput = () => {
      const n = norm().split(' ').filter(Boolean).length, ok = validateMnemonic(norm(), wordlist);
      $('#wh', b).textContent = ok ? '✓ Valid phrase' : `${n} words${n === 12 || n === 24 ? ' · checksum doesn’t match' : ''}`;
      go.disabled = !ok;
    };
    go.onclick = () => { C.setSeed(norm()); S.onboarded = true; save(); restoring = true; mintsSheet(true); };
  }, { locked: onboarding, back: onboarding ? () => welcome(SLIDES.length) : undefined });
}
function restoreRun(urls, mnemonic, afterBackup) {
  sheet(afterBackup ? 'Checking your mints' : 'Restoring', `${afterBackup ? '<p class="dim small">Your backup is loaded. Now checking which ecash is still unspent and picking up anything newer than the backup.</p>' : ''}<pre class="term" id="lg"></pre><button class="btn primary wide" id="dn" disabled>Done</button>`, async (b) => {
    const lg = $('#lg', b), log = (s) => { lg.textContent += '> ' + s + '\n'; lg.scrollTop = lg.scrollHeight; };
    const got = {};
    if (afterBackup) {
      log('checking for spent ecash');
      try { const r = await C.sweepSpent(); log(r ? `removed ${fmt(r)} already spent` : 'all ecash is unspent'); } catch (e) { log('error: ' + niceErr(e)); }
    }
    for (const u of urls) {
      log('mint ' + host(u));
      try { const r = await C.restoreMint(u, mnemonic || S.mnemonic, log); for (const [k, v] of Object.entries(r)) got[k] = (got[k] || 0) + v; } catch (e) { log('error: ' + niceErr(e)); }
    }
    const parts = Object.entries(got).filter(([, v]) => v).map(([k, v]) => fmt(v, k));
    log(`done · restored ${parts.length ? parts.join(' + ') : 'nothing'}`);
    restoring = false; render();
    const dn = $('#dn', b); dn.disabled = false; dn.onclick = () => { locked = false; closeSheet(); claimPending(); };
  }, { locked: true });
}

/* ================= receive ================= */
// what the mint signature check (NUT-12) found, for the receive preview
function sigLine(s) {
  const off = s.offline ? ' <small class="dim">(checked offline)</small>' : '';
  if (s.state === 'ok') return '✓ Signed by this mint' + off;
  if (s.state === 'partial') return '<span class="warnt">Only part of it carries the mint’s signature</span>' + off;
  if (s.state === 'bad') return '<span class="warnt">Doesn’t match the mint’s keys</span>';
  if (s.state === 'none') return '<span class="dim">Not included. The mint checks it when you receive.</span>';
  return '<span class="dim">Can’t check without this mint’s keys</span>';
}
function receiveSheet(tab = 'ecash', prefill = '') {
  if (needMint()) return;
  const k = C.currentP2pk();
  const tabs = [['ecash', 'Ecash'], ['ln', 'Lightning'], ['req', 'Request']];
  const chain = C.supports(S.active, 'mint', 'onchain'), b12 = C.supports(S.active, 'mint', 'bolt12');
  if (chain) tabs.splice(2, 0, ['btc', 'Bitcoin']);
  if (st.p2pkQuick && k) tabs.push(['lock', 'Lock key']);
  sheet('Receive', `${seg(tabs, tab)}
    <div class="pane" data-p="ecash" ${tab !== 'ecash' ? 'hidden' : ''}>
      <textarea id="tok" rows="4" placeholder="Paste a cashu token" spellcheck="false" autocapitalize="off" autocomplete="off"></textarea>
      <div class="btnrow"><button class="btn" id="pst">Paste</button><button class="btn" id="scn">Scan</button>${st.nfcQuick && 'NDEFReader' in window ? '<button class="btn" id="nfc">NFC</button>' : ''}</div>
      <div id="prev"></div>
      <input id="hcode" class="field" placeholder="Code to unlock it" autocomplete="off" autocapitalize="characters" spellcheck="false" hidden>
      <button class="btn primary wide" id="rcv" disabled>Receive</button>
      <div id="swpbox" hidden><label class="lbl" for="swto">Swap to mint</label><select id="swto" class="field"></select>
      <p class="dim small">This swap will incur Lightning network fees.</p><button class="btn wide" id="swp">Swap</button></div>
      <button class="btn wide" id="later" hidden>Receive later</button>
    </div>
    <div class="pane" data-p="ln" ${tab !== 'ln' ? 'hidden' : ''}>
      ${S.npc.enabled && S.npc.showOnReceive && S.npc.address ? `<div class="addrcard"><small class="dim">Your Lightning address</small><b>${esc(S.npc.address)}</b><div class="btnrow"><button class="btn" id="cpa">Copy</button><button class="btn" id="qra">QR code</button><button class="btn" id="tjb">Tip jar</button></div><div id="aq"></div></div><p class="dim small center">Or create a one-time invoice:</p>` : ''}
      ${amountField('amt', `Into ${esc(mintLabel(mintOf(S.active)))}`)}
      <input id="desc" class="field" placeholder="Description (optional)" maxlength="80">
      ${b12 ? '<label class="chk"><input type="checkbox" id="b12"> <span>Reusable offer (BOLT12)</span></label>' : ''}
      <button class="btn primary wide" id="inv">Create invoice</button>
      <p class="center small lnks"><button class="lnk" id="spl">Split a bill</button><button class="lnk" id="tjl">Make a tip jar card</button><button class="lnk" id="wdl">Scan a withdraw code</button></p>
    </div>
    ${chain ? `<div class="pane" data-p="btc" ${tab !== 'btc' ? 'hidden' : ''}>
      <p class="dim">Deposit bitcoin on-chain. The mint credits ecash after the transaction confirms.</p>
      ${amountField('camt', 'Optional amount for the QR code')}
      ${limitNote(chain)}
      <button class="btn primary wide" id="addr">Get deposit address</button>
    </div>` : ''}
    <div class="pane" data-p="req" ${tab !== 'req' ? 'hidden' : ''}>
      <p class="dim">A payment request (NUT-18) lets someone pay you ecash over nostr, even when you’re not online at the same time.</p>
      <button class="btn primary wide" id="nreq">Create payment request</button>
      ${S.pr.requests[0] ? '<button class="btn wide" id="lreq">Show last request</button>' : ''}
    </div>
    ${st.p2pkQuick && k ? `<div class="pane" data-p="lock" ${tab !== 'lock' ? 'hidden' : ''}>
      <p class="dim">Share this key. Ecash locked to it can only be redeemed by this wallet.</p>
      <div class="qrwrap" id="pkq"></div><pre class="armor sm">${esc(k.pub)}</pre>
      <button class="btn wide" id="pkc">Copy key</button></div>` : ''}`, (b) => {
    bindSeg(b, (t) => { if (t === 'ecash') autoPaste(); });
    const ta = $('#tok', b), rcv = $('#rcv', b), swp = $('#swp', b);
    let parsed = null, seq = 0, dead = false, nfcCtrl = null;
    onClose = () => { dead = true; try { nfcCtrl?.abort(); } catch {} nfcCtrl = null; };
    ta.oninput = async () => {
      parsed = null; rcv.disabled = true; $('#swpbox', b).hidden = true; $('#later', b).hidden = true; $('#prev', b).innerHTML = ''; $('#hcode', b).hidden = true;
      if (!ta.value.trim()) return;
      const raw = ta.value.trim().replace(/^lightning:/i, '');
      if (C.isLnurl(raw)) {
        const me = ++seq;
        $('#prev', b).innerHTML = '<p class="dim">Checking the LNURL…</p>';
        return C.lnurlResolve(raw).then((m) => {
          if (dead || me !== seq) return;
          if (m.tag === 'withdrawRequest') return withdrawSheet(m);
          const pr = $('#prev', b); if (pr) pr.innerHTML = '<p class="warn">That LNURL is for paying, not receiving. Use Send.</p>';
        }).catch((e) => {
          if (dead || me !== seq) return;
          const pr = $('#prev', b); if (pr) pr.innerHTML = `<p class="warn">${esc(niceErr(e))}</p>`;
        });
      }
      try { parsed = C.parseToken(ta.value); } catch { $('#prev', b).innerHTML = '<p class="warn">That isn’t a valid cashu token.</p>'; return; }
      const known = mintOf(parsed.mint), me = ++seq;
      let lock = null, sig = null;
      const draw = () => {
        if (dead) return;
        const pr = $('#prev', b); if (!pr) return;
        pr.innerHTML = (isGiftMemo(parsed.memo) ? giftBanner(parsed) : '') + kv([['Amount', `<b>${esc(fmt(parsed.amount, parsed.unit))}</b>`], ['Mint', `<span data-notr>${esc(host(parsed.mint))}</span>`], parsed.memo && !isGiftMemo(parsed.memo) && ['Memo', `<span dir="auto" data-notr>${esc(parsed.memo)}</span>`],
          lock && lock.htlc && ['Lock', 'Needs a code'],
          lock && lock.locked && !lock.htlc && ['Lock', (lock.mine ? '✓ Locked to your key' : '<span class="warnt">Locked to someone else</span>') + (lock.blinded ? '<br><small class="dim">Key hidden from the mint (P2BK)</small>' : '')],
          lock && lock.until && ['Claim by', `${esc(whenShort(lock.until))}<br><small class="dim">After that it goes back to the sender.</small>`],
          sig && ['Signature', sigLine(sig)]])
          + (sig && sig.state === 'bad' ? '<p class="warn">The mint’s signature on this ecash doesn’t check out. It may be fake. Don’t accept it as payment.</p>' : '')
          + (known ? '' : '<p class="warn">Unknown mint. Receiving adds it to your wallet. Only accept ecash from mints you trust.</p>');
        // ecash that fails the signature check can't be parked for later: there'd be nothing to claim
        const lt = $('#later', b); if (lt) lt.hidden = !!(sig && sig.state === 'bad') || !!(lock && lock.htlc);
      };
      draw();
      rcv.textContent = known ? 'Receive' : 'Trust mint and receive';
      rcv.disabled = false;
      $('#later', b).hidden = false;
      const targets = S.mints.filter((m) => m.url !== parsed.mint && (m.units || ['sat']).includes(parsed.unit));
      if (st.receiveSwaps && targets.length) { $('#swpbox', b).hidden = false; $('#swto', b).innerHTML = targets.map((m) => `<option value="${esc(m.url)}" ${m.url === S.active ? 'selected' : ''}>${esc(mintLabel(m))}</option>`).join(''); }
      C.tokenLockInfo(parsed).then((l) => {
        if (dead || me !== seq) return;
        parsed.lockKeys = l.keys; lock = l;
        const hc = $('#hcode', b); if (hc) hc.hidden = !l.htlc;
        const sb = $('#swpbox', b); if (l.htlc && sb) sb.hidden = true;
        draw();
      }).catch(() => {});
      // the signature check asks the mint for its keys: only done for mints already in the wallet, so a token
      // link alone doesn't make the wallet contact a stranger's mint a second time (the lock check above still does)
      if (known) C.checkSignatures(parsed).then((s) => { if (!dead && me === seq) { sig = s; draw(); } }).catch(() => {});
    };
    $('#pst', b).onclick = () => pasteInto(ta);
    $('#scn', b).onclick = () => startScan((t) => { ta.value = t; ta.oninput(); });
    const nfc = $('#nfc', b); if (nfc) nfc.onclick = () => {
      try { nfcCtrl?.abort(); } catch {}
      nfcRead((t) => { if (!dead && ta.isConnected) { ta.value = t; ta.oninput(); } }).then((c) => { if (dead) c?.abort(); else nfcCtrl = c; });
    };
    rcv.onclick = withBusy(rcv, async () => {
      const hc = $('#hcode', b);
      if (!parsed) return;
      if (!hc.hidden && !hc.value.trim()) return nope('Enter the code.');
      done(await C.receiveEcash(parsed, hc.hidden ? {} : { code: hc.value }), 'Received');
    });
    swp.onclick = withBusy(swp, async () => parsed && done(await C.swapIncoming(parsed, $('#swto', b).value), 'Swapped in'));
    $('#later', b).onclick = () => {
      if (S.history.some((h) => h.kind === 'ecash-in' && h.token === parsed.str)) return toast('Ecash already in history', 'warn');
      C.H({ kind: 'ecash-in', amount: parsed.amount, unit: parsed.unit, mint: parsed.mint, status: 'pending', token: parsed.str, memo: parsed.memo || 'receive later' });
      toast('Ecash added to history'); closeSheet();
    };
    const autoPaste = async () => {
      // iPhone shows a Paste bubble for every clipboard read, which blocks the page until it's tapped
      if (!st.autoPaste || ta.value || FX.isIOS) return;
      try { const t = (await navigator.clipboard.readText()).trim(); if (/^(cashu:)?cashu[AB]/i.test(t) || C.hasEmojiToken(t)) { ta.value = t; ta.oninput(); } } catch {}
    };
    if (prefill) { ta.value = prefill; ta.oninput(); } else if (tab === 'ecash') autoPaste();
    const ib = $('#inv', b);
    ib.onclick = withBusy(ib, async () => {
      const a = readAmt(b);
      const desc = $('#desc', b).value.trim() || undefined;
      if ($('#b12', b)?.checked) return liveView(await C.createOffer(a || 0, S.active, S.unit, desc));
      if (!a) return nope('Enter an amount.');
      invoiceView(await C.createInvoice(a, S.active, S.unit, desc));
    });
    const ad = $('#addr', b);
    if (ad) ad.onclick = withBusy(ad, async () => liveView(await C.createDepositAddress(S.active, S.unit, readAmt(b, 'camt'))));
    const tjb = $('#tjb', b); if (tjb) tjb.onclick = () => tipSheet();
    $('#tjl', b).onclick = () => tipSheet();
    $('#spl', b).onclick = () => splitHome();
    // LNURL-withdraw vouchers, faucets and ATMs
    $('#wdl', b).onclick = () => startScan((t) => { const v = t.trim().replace(/^lightning:/i, ''); if (!C.isLnurl(v)) return toast('That isn’t an LNURL withdraw code.', 'warn'); C.lnurlResolve(v).then((m) => (m.tag === 'withdrawRequest' ? withdrawSheet(m) : toast('That LNURL is for paying, not receiving. Use Send.', 'warn'))).catch((e) => toast(niceErr(e), 'err')); });
    const cpa = $('#cpa', b); if (cpa) { cpa.onclick = () => copy(S.npc.address, 'Address copied'); $('#qra', b).onclick = () => qrSvg('lightning:' + S.npc.address).then((s) => { const aq = $('#aq', b); if (aq) aq.innerHTML = `<div class="qr">${s}</div>`; }); N.npcSync().then((n) => n && render()).catch(() => {}); }
    $('#nreq', b).onclick = () => NU.newRequest(() => receiveSheet('req'));
    const lreq = $('#lreq', b); if (lreq) lreq.onclick = () => NU.showRequest(S.pr.requests[0], () => receiveSheet('req'));
    if (st.p2pkQuick && k) { qrSvg(k.pub).then((s) => { const q = $('#pkq', b); if (q) q.innerHTML = `<div class="qr">${s}</div>`; }); $('#pkc', b).onclick = () => copy(k.pub, 'Key copied'); }
  });
}
function invoiceView(h) {
  // an LNURL withdrawal: the service pays our invoice itself, so there's no code to show
  const wd = h.withdraw;
  sheet(wd ? 'Withdraw' : 'Invoice', `${wd ? '' : '<div class="qr" id="iq"></div>'}
    <p class="big">${bigAmt(h.amount, h.unit)}</p>
    <p class="wait" id="ws">${wd ? `Waiting for ${esc(wd)} to pay` : 'Waiting for payment'}<span class="cur">_</span></p>
    ${wd ? '' : '<button class="btn wide" id="cp">Copy invoice</button>'}
    <button class="btn wide" id="ck">Check now</button>
    <p class="dim small center">Safe to close. Pending invoices are checked again later.</p>`, (b) => {
    addNote(b, h);
    if (!wd) { qrInvoice($('#iq', b), h.request); $('#cp', b).onclick = () => copy(h.request, 'Invoice copied'); }
    let timer, dead = false;
    const ctrl = new AbortController();
    const finish = (s) => { if (dead) return; if (s === 'done') { dead = true; done(h, 'Received'); } else if (s === 'expired') $('#ws', b).textContent = 'Invoice expired.'; };
    const ck = $('#ck', b);
    ck.onclick = withBusy(ck, async () => { const s = await C.checkInvoice(h); if (s === 'pending') toast('Not paid yet.', 'warn'); finish(s); });
    if (st.websockets && mintOf(h.mint)?.info?.nut17) C.waitInvoiceWs(h, ctrl.signal).then(finish).catch(() => {});
    if (st.checkIncoming) {
      const tick = async () => { if (dead) return; try { const s = await C.checkInvoice(h); finish(s); if (s !== 'pending') return; } catch {} timer = setTimeout(tick, st.websockets ? 6000 : 2500); };
      timer = setTimeout(tick, 2000);
    }
    onClose = () => { dead = true; clearTimeout(timer); ctrl.abort(); };
  });
}

function limitNote(m) {
  if (!m || (m.min == null && m.max == null)) return '';
  const f = (v) => fmt(v);
  const t = m.min != null && m.max != null ? `Deposits outside ${f(m.min)}–${f(m.max)} won’t be credited.` : m.min != null ? `Deposits below ${f(m.min)} won’t be credited.` : `Deposits above ${f(m.max)} won’t be credited.`;
  return `<p class="warn small">${esc(t)}</p>`;
}
// reusable receive targets: BOLT12 offers and on-chain deposit addresses
function liveView(h) {
  const chain = h.method === 'onchain';
  const qrText = chain ? `bitcoin:${h.request}${h.requested ? `?amount=${(h.requested / 1e8).toFixed(8)}` : ''}` : h.request.toUpperCase();
  sheet(chain ? 'Deposit address' : 'Lightning offer', `<div class="qr" id="lq"></div>
    ${h.amount && !chain ? `<p class="big">${bigAmt(h.amount, h.unit)}</p>` : h.requested ? `<p class="big">${bigAmt(h.requested, h.unit)}</p>` : ''}
    <pre class="armor sm">${esc(h.request)}</pre>
    <p class="wait" id="ws">${chain ? 'Waiting for a deposit' : 'Waiting for payment'}<span class="cur">_</span></p>
    ${kv([['Received so far', `<b id="rsf">${esc(fmt(h.received || 0, h.unit))}</b>`], ['Reusable', chain ? 'Yes, send more anytime' : 'Yes, pay as often as you like']])}
    ${chain ? limitNote(C.supports(h.mint, 'mint', 'onchain', h.unit)) : ''}
    <button class="btn wide" id="cp">${chain ? 'Copy address' : 'Copy offer'}</button>
    <button class="btn wide" id="ck">Check now</button>
    <p class="dim small center">${chain ? 'On-chain deposits need confirmations before the mint credits them.' : 'Safe to close. The offer keeps working.'}</p>`, (b) => {
    addNote(b, h);
    qrSvg(qrText).then((x) => { const q = $('#lq', b); if (q) q.innerHTML = x; });
    $('#cp', b).onclick = () => copy(h.request, chain ? 'Address copied' : 'Offer copied');
    let timer, dead = false, seen = h.received || 0;
    const update = () => { const r = $('#rsf', b); if (r) r.textContent = fmt(h.received || 0, h.unit); if ((h.received || 0) > seen) { toast(`Received ${fmt(h.received - seen, h.unit)}`); FX.success('received'); seen = h.received; render(); } };
    const ck = $('#ck', b);
    ck.onclick = withBusy(ck, async () => { await C.checkInvoice(h); update(); if ((h.received || 0) === seen) toast('Nothing new yet.', 'warn'); });
    const tick = async () => { if (dead || !h.live) return; try { await C.checkInvoice(h); update(); } catch {} timer = setTimeout(tick, chain ? 15000 : 4000); };
    if (st.checkIncoming) timer = setTimeout(tick, 3000);
    onClose = () => { dead = true; clearTimeout(timer); };
  });
}

// from a bitcoin: URI with several ways to pay: ecash straight to their mint when our mint is one
// they take, otherwise a BOLT12 offer, a Lightning invoice, a payment request, or on-chain
function pickFromUri(info) {
  if (info.creq) { try { const r = N.decodeRequest(info.creq); if (N.requestMintOk(r, S.active) && r.unit === S.unit) return info.creq; } catch {} }
  return info.lno || info.lightning || info.creq || (info.address ? `bitcoin:${info.address}${info.sats ? `?amount=${(info.sats / 1e8).toFixed(8)}` : ''}` : '');
}
// LNURL-withdraw (LUD-03): a voucher, faucet or ATM pays sats into the active mint
async function withdrawSheet(meta) {
  if (needMint()) return;
  const minW = Number(meta.minWithdrawable), maxW = Number(meta.maxWithdrawable);
  if (!Number.isFinite(minW) || !Number.isFinite(maxW) || maxW < 0) return toast('Invalid withdrawal limits.', 'err');
  const min = Math.max(1, Math.ceil(minW / 1000)), max = Math.floor(maxW / 1000);
  const canSat = (mintOf(S.active)?.units || ['sat']).includes('sat');
  let from; try { from = new URL(meta.callback).host; } catch { return toast('Invalid LNURL address.', 'err'); }
  sheet('Withdraw', `<p class="dim">${esc(from)} will pay into ${esc(mintLabel(mintOf(S.active)))}.</p>
    ${meta.defaultDescription ? `<p dir="auto" data-notr>${esc(meta.defaultDescription)}</p>` : ''}
    ${max < 1 ? '<p class="warn">Nothing left to withdraw here.</p>' : amountField('wamt', min === max ? `${min.toLocaleString()} sat` : `${min.toLocaleString()}–${max.toLocaleString()} sat`, 'sat')}
    ${canSat ? '' : '<p class="warn">This mint has no sat balance. Pick a mint that holds sats first.</p>'}
    <button class="btn primary wide" id="wd" ${max < 1 || !canSat ? 'disabled' : ''}>Withdraw</button>`, (b) => {
    const f = $('#wamt', b); if (f) { f.value = String(max); f.dispatchEvent(new Event('input', { bubbles: true })); }
    const wd = $('#wd', b);
    wd.onclick = withBusy(wd, async () => {
      const a = readAmt(b, 'wamt'); if (!a) return nope('Enter an amount.');
      if (a < min || a > max) return nope(min === max ? `The amount must be ${min} sat.` : `The amount must be between ${min} and ${max} sat.`);
      const h = await C.lnurlWithdraw(meta, a, S.active);
      render(); invoiceView(h);
    });
  });
}

/* ================= send ================= */
function sendSheet(tab = 'ecash', prefill = '') {
  if (needMint()) return;
  const have = bal(S.active);
  sheet('Send', `${seg([['ecash', 'Ecash'], ['ln', 'Lightning']], tab)}
    <div class="pane" data-p="ecash" ${tab !== 'ecash' ? 'hidden' : ''}>
      ${amountField('amt', `Available: ${esc(fmt(have))}`)}
      <input id="memo" class="field" placeholder="Memo (optional)" maxlength="80" autocomplete="off">
      <label class="chk"><input type="checkbox" id="off"> <span>Send offline (exact amount only, no mint contact)</span></label>
      <details class="more" id="lockBox"><summary>Lock it (to a person or with a code)</summary>
        <label class="chk"><input type="checkbox" id="hlc"> <span>Lock with a code (HTLC)</span></label>
        <p class="hint" id="hlcH">Whoever gets the token also needs a code, which you share another way. You can take it back any time until it’s claimed.</p>
        <input id="hhash" class="field" placeholder="Or a hash (for swaps)" autocomplete="off" autocapitalize="off" spellcheck="false" hidden>
        <div id="p2pkF">
        ${keyContacts().length ? `<div class="cts" role="group" aria-label="Contacts">${keyContacts().map((c) => `<button type="button" class="ctc" data-k="${esc(c.npub)}"><b dir="auto" data-notr>${esc(c.name)}</b></button>`).join('')}</div>` : ''}
        <input id="lock" class="field" placeholder="Public key or npub" autocomplete="off" autocapitalize="off" spellcheck="false">
        <p class="hint">Only the holder of the matching private key can redeem it.</p>
        <label class="chk"><input type="checkbox" id="blk" ${st.p2bk ? 'checked' : ''}> <span>Hide the key from the mint (P2BK)</span></label>
        <p class="hint">The mint can’t link this payment to their key. Their wallet must support NUT-28: blindsig and wallets built on Nutshell or CDK do.</p></div>
        ${mintOf(S.active)?.info?.nut11 === false ? '<p class="warn small">This mint doesn’t support locked ecash.</p>' : `<label class="lbl" for="ret">If they don’t claim it, send it back to me after</label>
        <select id="ret" class="field">${RETURN_AFTER.map(([v, l]) => `<option value="${v}" ${v === 864e5 ? 'selected' : ''}>${l}</option>`).join('')}</select>
        <p class="hint">Until then only they can claim it. Afterwards it comes back to you automatically.</p>`}</details>
      <button class="btn primary wide" id="mk">Create token</button>
      <button class="btn wide" id="gft"><span aria-hidden="true">🎁</span> Make a gift card</button>
    </div>
    <div class="pane" data-p="ln" ${tab !== 'ln' ? 'hidden' : ''}>
      ${S.contacts?.length ? `<div class="cts" role="group" aria-label="Contacts">${[...S.contacts].sort((p, q) => (q.last || 0) - (p.last || 0)).slice(0, 8).map((c) => `<button class="ctc" data-id="${esc(c.id)}"><b dir="auto" data-notr>${esc(c.name)}</b></button>`).join('')}${S.contacts.length > 8 ? '<button class="ctc more" id="ctAll">All contacts</button>' : ''}</div>` : ''}
      <textarea id="ln" rows="3" placeholder="Invoice, address, LNURL, offer, request or bitcoin address" spellcheck="false" autocapitalize="off" autocomplete="off"></textarea>
      <div class="btnrow"><button class="btn" id="pst">Paste</button><button class="btn" id="scn">Scan</button></div>
      ${hasNfc() ? '<button class="btn wide" id="tap">Tap a payment terminal (NFC)</button>' : ''}
      <div id="lnx"></div>
      <button class="btn primary wide" id="pay" disabled>Continue</button>
    </div>`, (b) => {
    bindSeg(b);
    const mk = $('#mk', b);
    mk.onclick = withBusy(mk, async () => {
      const a = readAmt(b); if (!a) return nope('Enter an amount.');
      const lockRaw = $('#lock', b).value.trim();
      const lockTo = lockRaw ? C.parsePubkey(lockRaw) : undefined;
      const offline = $('#off', b).checked;
      const withCode = $('#hlc', b).checked, hashRaw = $('#hhash', b).value.trim();
      if (withCode && hashRaw && !/^[0-9a-f]{64}$/i.test(hashRaw)) return nope('A hash is 64 hexadecimal characters.');
      if (withCode && lockTo) return nope('Lock to a person or with a code, not both.');
      if (withCode && offline) return nope('Locked ecash can’t be sent offline. Turn off offline mode.');
      if (withCode && !(mintOf(S.active)?.info?.nuts || []).includes('14')) return nope('This mint doesn’t support locking with a code.');
      if (lockTo && offline) return nope('Locked ecash can’t be sent offline. Turn off offline mode.');
      if (lockTo && mintOf(S.active)?.info?.nut11 === false) return nope('This mint doesn’t support locked ecash.');
      if (!(await bigOk(a))) return;
      const returnAfter = lockTo || withCode ? +($('#ret', b)?.value || 0) : 0;
      const code = withCode && !hashRaw ? C.newHtlcCode() : undefined, hash = withCode && hashRaw ? hashRaw : undefined;
      let h;
      const blind = !!(lockTo && $('#blk', b).checked);
      try { h = await C.sendEcash(a, { memo: $('#memo', b).value.trim() || undefined, lockTo, returnAfter: returnAfter > 0 ? returnAfter : undefined, offline, blind, code, hash }); }
      catch (e) { if (offline && /no exact match/i.test(e?.message || '')) throw new Error('No exact match for offline sending. Turn off offline mode or pick another amount.'); throw e; }
      render(); tokenView(h); C.watchSent(sentClaimed);
      FX.play('sent'); FX.buzz('sent'); // money leaving: the send sound, no confetti
    });
    $('#blk', b).onchange = (e) => { st.p2bk = e.target.checked; save(); };
    $('#hlc', b).onchange = (e) => { const on = e.target.checked; $('#hhash', b).hidden = !on; $('#p2pkF', b).hidden = on; if (on) $('#lock', b).value = ''; };
    $$('#lockBox .ctc', b).forEach((x) => (x.onclick = () => { $('#lock', b).value = x.dataset.k; $$('#lockBox .ctc', b).forEach((y) => y.classList.toggle('on', y === x)); }));
    $('#gft', b).onclick = () => giftSheet(readAmt(b), $('#memo', b).value.trim());
    const ln = $('#ln', b), pay = $('#pay', b), x = $('#lnx', b);
    let stage = null, quote = null, meta = null, label = '', invoice = '', req = null, chainInfo = null, method = 'bolt11', feeIndex;
    // a request read from a shop terminal (like Numo) over NFC: the token goes back the same way
    let terminal = false;
    const toTerminal = async (token) => {
      toast('Hold your phone to the terminal…', 'warn');
      await new window.NDEFReader().write({ records: [{ recordType: 'text', lang: 'en', data: token }] });
      FX.buzz('sent');
    };
    const setPay = (t, dis = false) => later(() => { pay.textContent = t; pay.disabled = dis; });
    let gen = 0; // bumped on every edit: an answer that arrives after the text changed belongs to the old text
    ln.oninput = () => {
      gen++;
      bipName = ''; terminal = false;
      const v = ln.value.trim().replace(/^lightning:/i, '');
      // a new target starts from scratch: a method left over from an offer or an on-chain address
      // would send the next Lightning payment down the wrong path
      stage = quote = meta = null; x.innerHTML = ''; method = 'bolt11'; feeIndex = undefined; invoice = '';
      chainInfo = C.parseBitcoin(v);
      if (chainInfo && (chainInfo.lightning || chainInfo.lno || chainInfo.creq)) { ln.value = pickFromUri(chainInfo); return ln.oninput(); }
      if (C.isBip353(v)) { stage = 'bip353'; label = v; }
      else if (chainInfo) { stage = 'chain'; label = chainInfo.address; }
      else if (C.isOffer(v)) { stage = 'offer'; label = 'BOLT12 offer'; }
      else if (N.isRequest(v)) { stage = 'creq'; label = 'payment request'; }
      else if (C.isInvoice(v)) { stage = 'invoice'; label = ''; }
      else if (C.isAddress(v) || C.isLnurl(v)) { stage = 'lnurl'; label = C.isAddress(v) ? v.toLowerCase() : 'LNURL'; }
      else if (isNpub(v)) { stage = 'npub'; label = 'nutzap'; }
      pay.textContent = 'Continue'; pay.disabled = !stage;
    };
    // a BIP-353 name, checked with DNSSEC: pay what it points at, and remember the name
    let bipName = '';
    const useName = async (name) => {
      x.innerHTML = '<p class="dim">Checking the name…</p>';
      const uri = await C.resolveName(name);
      const info = C.parseBitcoin(uri);
      if (!info) throw new Error('This name points to something blindsig can’t pay.');
      const to = info.lightning || info.lno || info.creq ? pickFromUri(info) : uri;
      ln.value = to; ln.oninput();
      bipName = name.trim(); label = bipName;
      toast(`✓ ${bipName} checked with DNSSEC`);
      later(() => pay.click());
    };
    const showQuote = () => {
      const a = quote.amount.toNumber(), f = quote.fee_reserve.toNumber(), haveNow = bal(S.active);
      const short = a + f > haveNow;
      const others = S.mints.filter((m) => m.url !== S.active && (m.units || []).includes(S.unit) && bal(m.url) > 0);
      x.innerHTML = kv([label && ['To', esc(label)], ['Amount', esc(fmt(a))], ['Lightning fee', `up to ${esc(fmt(f))}`], ['Total', `<b>${esc(fmt(a + f))}</b>`], ['Balance', esc(fmt(haveNow))]])
        + (short ? '<p class="warn">Not enough at this mint.</p>' : '<p class="dim small">Unused fee reserve comes back as change.</p>')
        + (method === 'bolt11' && st.multinut && others.length && mintOf(S.active)?.info?.nut15 ? '<button class="btn wide" id="mn">Pay from several mints (Multinut)</button>' : '');
      stage = 'pay'; setPay(`Pay ${fmt(a)}`, short);
      const mn = $('#mn', b); if (mn) mn.onclick = () => multinutSheet(invoice, a);
    };
    pay.onclick = withBusy(pay, async () => {
      const v = ln.value.trim().replace(/^lightning:/i, ''), my = gen;
      if (isNpub(v)) return nutzapSheet(v);
      if (stage === 'offer' || stage === 'chain') {
        const kind = stage === 'offer' ? 'bolt12' : 'onchain';
        if (!C.supports(S.active, 'melt', kind)) return toast(kind === 'bolt12' ? 'This mint can’t pay BOLT12 offers.' : 'This mint can’t send on-chain.', 'err');
        x.innerHTML = amountField('oamt', kind === 'bolt12' ? 'Leave empty if the offer has an amount' : `Available: ${esc(fmt(bal(S.active)))}`, kind === 'bolt12' ? 'sat' : S.unit) + (kind === 'onchain' ? limitNote(C.supports(S.active, 'melt', 'onchain')) : '');
        bindKeypads(x);
        if (chainInfo?.sats && S.unit === 'sat') { const oa = $('#oamt', b); oa.value = String(chainInfo.sats); oa.dispatchEvent(new Event('input')); }
        stage = stage === 'offer' ? 'offeramt' : 'chainamt'; setPay('Get quote'); return;
      }
      if (stage === 'offeramt') { const q = await C.quoteOffer(v, readAmt(b, 'oamt')); if (my !== gen) return; method = 'bolt12'; quote = q; return showQuote(); }
      if (stage === 'chainamt') {
        const a = readAmt(b, 'oamt'); if (!a) return nope('Enter an amount.');
        const q = await C.quoteOnchain(chainInfo.address, a); if (my !== gen) return;
        method = 'onchain'; quote = q;
        const opts = quote.fee_options || [];
        feeIndex = opts[0]?.fee_index;
        x.innerHTML = kv([['To', `<code>${esc(chainInfo.address)}</code>`], ['Amount', esc(fmt(quote.amount.toNumber()))]])
          + '<h3>Network fee</h3>' + opts.map((o, i) => `<label class="radio"><input type="radio" name="fee" value="${esc(o.fee_index)}" ${i === 0 ? 'checked' : ''}><span class="mt"><b>${esc(fmt(o.fee_reserve.toNumber()))}</b><small>${`~${Math.max(0, Math.floor(Number(o.estimated_blocks) || 0))} blocks`}</small></span></label>`).join('')
          + `<p class="dim small">Balance: ${esc(fmt(bal(S.active)))}</p>`;
        $$('input[name=fee]', x).forEach((r) => (r.onchange = () => { feeIndex = +r.value; }));
        stage = 'pay'; setPay(`Pay ${fmt(quote.amount.toNumber())}`); return;
      }
      if (stage === 'creq') {
        req = N.decodeRequest(v);
        const okMint = N.requestMintOk(req, S.active), fee = okMint ? N.requestFee(req, S.active) : 0;
        const alt = req.mints.find((u) => mintOf(u));
        const short = req.amount && req.amount + fee > bal(S.active);
        x.innerHTML = kv([['Amount', req.amount ? `<b>${esc(fmt(req.amount, req.unit))}</b>` : 'Payer chooses'], fee && ['Fee from this mint', esc(fmt(fee, req.unit))], fee && req.amount && ['Total', `<b>${esc(fmt(req.amount + fee, req.unit))}</b>`], req.memo && ['For', `<span dir="auto" data-notr>${esc(req.memo)}</span>`], ['Mints', req.mints.length ? esc(req.mints.map(host).join(', ')) + (req.strict ? '' : ' (preferred)') : 'Any'], req.lock && ['Lock', esc(req.lock.slice(0, 14)) + '…'], ['Delivery', req.transport ? (req.transport.type === 'post' ? 'HTTP POST' : 'nostr') : terminal ? 'Back to the terminal (NFC)' : 'none']])
          + (req.unit !== S.unit ? `<p class="warn">This request is in ${esc(unitLabel(req.unit))}. Switch unit first.</p>` : '')
          + (okMint ? '' : `<p class="warn">The request only accepts ${esc(req.mints.map(host).join(', '))}.</p>${alt ? `<button class="btn wide" id="swm">Switch to ${esc(host(alt))}</button>` : ''}`)
          + (fee ? '<p class="dim small">This mint isn’t on the request’s list, so the recipient adds a fee to move the ecash to theirs.</p>' : '')
          + (short ? '<p class="warn">Not enough at this mint.</p>' : '')
          + (req.amount ? '' : amountField('ramt', `Available: ${esc(fmt(bal(S.active)))}`));
        bindKeypads(x);
        const swm = $('#swm', b); if (swm) swm.onclick = () => { C.selectMint(alt); render(); sendSheet('ln', v); };
        stage = 'creqpay'; setPay(req.amount ? `Pay ${fmt(req.amount + fee, req.unit)}` : 'Pay', !okMint || req.unit !== S.unit || short); return;
      }
      if (stage === 'creqpay') {
        const a = req.amount || readAmt(b, 'ramt'); if (!a) return nope('Enter an amount.');
        if (!(await bigOk(a + (N.requestMintOk(req, S.active) ? N.requestFee(req, S.active) : 0), req.unit))) return;
        const h = await N.payRequest(req, a, terminal && !req.transport ? { deliver: toTerminal } : {});
        render(); done(h, 'Sent'); if (terminal) toast('Sent to the terminal. Check that it shows the payment.'); return;
      }
      if (stage === 'invoice') { const inv = v.toLowerCase(); invoiceCheck(inv); const q = await C.quoteInvoice(inv); if (my !== gen) return; method = 'bolt11'; invoice = inv; quote = q; return showQuote(); }
      if (stage === 'bip353') return useName(v);
      if (stage === 'lnurl') {
        try { const m = await C.lnurlResolve(v); if (my !== gen) return; meta = m; }
        catch (e) {
          if (my !== gen) return;
          // not a Lightning address: maybe it's a BIP-353 name without the ₿
          if (C.isAddress(v)) { try { return await useName('₿' + v); } catch {} }
          throw e;
        }
        if (meta.tag === 'withdrawRequest') return withdrawSheet(meta);
        if (meta.tag !== 'payRequest') throw new Error('This LNURL isn’t for paying or withdrawing.');
        const minS = Number(meta.minSendable), maxS = Number(meta.maxSendable);
        if (!Number.isFinite(minS) || !Number.isFinite(maxS) || maxS <= 0) throw new Error('invalid payment limits');
        let desc = ''; try { desc = (JSON.parse(meta.metadata).find((e) => e[0] === 'text/plain') || [])[1] || ''; } catch {}
        const maxCmt = Math.max(0, Math.floor(Number(meta.commentAllowed) || 0));
        x.innerHTML = `${desc ? `<p class="dim" data-notr>${esc(desc)}</p>` : ''}${amountField('lamt', `${Math.ceil(minS / 1000).toLocaleString()}–${Math.floor(maxS / 1000).toLocaleString()} sat · have ${esc(fmt(bal(S.active)))}`, 'sat')}
          ${maxCmt ? `<input id="cmt" class="field" placeholder="Comment (optional)" maxlength="${maxCmt}">` : ''}`;
        bindKeypads(x);
        stage = 'lnamt'; setPay('Get quote'); return;
      }
      if (stage === 'lnamt') {
        const a = readAmt(b, 'lamt'); if (!a) return nope('Enter an amount.');
        const inv = await C.lnurlInvoice(meta, a, $('#cmt', b)?.value.trim());
        const q = await C.quoteInvoice(inv); if (my !== gen) return;
        invoice = inv; method = 'bolt11'; quote = q; return showQuote();
      }
      if (stage === 'pay') {
        const feeRes = method === 'onchain'
          ? Number(((quote?.fee_options || []).find((f) => f.fee_index === feeIndex) || quote?.fee_options?.[0])?.fee_reserve?.toNumber?.() ?? 0)
          : Number(quote?.fee_reserve?.toNumber?.() ?? quote?.fee_reserve ?? 0);
        const qa = Number(quote?.amount?.toNumber?.() ?? quote?.amount ?? 0) + feeRes;
        if (!(await bigOk(qa)) || my !== gen) return;
        const h = await C.payInvoice(quote, label || undefined, S.active, S.unit, method, feeIndex);
        const target = bipName || reusableTarget(v); // what was paid, not whatever the field holds now
        const known = target && S.contacts.find((c) => c.to.toLowerCase() === target.toLowerCase());
        if (known) { known.last = Date.now(); save(); }
        if (h.status === 'done') done(h, 'Paid', target && !known ? target : undefined); else { toast(method === 'onchain' ? 'Transaction submitted. It confirms on-chain.' : 'Payment in flight. It will settle.', 'warn'); render(); closeSheet(); }
      }
    });
    $('#pst', b).onclick = () => pasteInto(ln);
    $('#scn', b).onclick = () => startScan((t) => { ln.value = t; ln.oninput(); later(() => pay.click()); });
    let sendDead = false, sendNfc = null;
    onClose = () => { sendDead = true; try { sendNfc?.abort(); } catch {} sendNfc = null; };
    const tap = $('#tap', b);
    if (tap) tap.onclick = () => {
      toast('Hold your phone to the terminal…', 'warn');
      try { sendNfc?.abort(); } catch {}
      nfcRead((t) => {
        if (sendDead || !ln.isConnected) return;
        const v = t.trim(), info = C.parseBitcoin(v);
        ln.value = info && (info.creq || info.lightning || info.lno) ? pickFromUri(info) : v;
        ln.oninput(); terminal = N.isRequest(ln.value);
        later(() => { if (!sendDead && pay.isConnected) pay.click(); });
      }, { any: true, quiet: true }).then((c) => { if (sendDead) c?.abort(); else sendNfc = c; });
    };
    $$('.ctc[data-id]', b).forEach((x) => (x.onclick = () => { const c = S.contacts.find((y) => y.id === x.dataset.id); if (!c) return; ln.value = c.to; ln.oninput(); later(() => pay.click()); }));
    const cta = $('#ctAll', b); if (cta) cta.onclick = () => contactsSheet(() => sendSheet('ln'));
    // a link or QR that carries an address to look up (LNURL, user@domain, ₿name) must not make the wallet
    // contact that host by itself: the person taps Continue
    const needsLookup = (v) => /^(lnurl|keyauth)/i.test(v.trim()) || /^₿/.test(v.trim()) || /^[^\s:@]+@[^\s@]+$/.test(v.trim());
    if (prefill) { ln.value = prefill; ln.oninput(); if (!needsLookup(prefill)) later(() => pay.click()); }
  });
}
// before asking the mint: an invoice with no amount or one that has already expired can't be paid
function invoiceCheck(inv) {
  let d; try { d = decodeBolt11(inv); } catch { return; } // undecodable: the mint has the last word
  const sec = (n) => d.sections.find((x) => x.name === n)?.value;
  if (sec('amount') == null) throw new Error('This invoice has no amount. Ask for one with an amount.');
  const ts = Number(sec('timestamp')), exp = Number(sec('expiry') ?? 3600);
  if (ts > 0 && (ts + exp) * 1000 < Date.now()) throw new Error('Invoice expired.');
}
function multinutSheet(invoice, amount) {
  const ms = S.mints.filter((m) => (m.units || []).includes(S.unit) && bal(m.url) > 0 && m.info?.nut15);
  sheet('Multinut', `<p class="dim">Split ${esc(fmt(amount))} across mints. Each mint needs extra balance for its Lightning fee reserve.</p>
    <ul class="mn">${ms.map((m) => `<li><label class="chk"><input type="checkbox" data-u="${esc(m.url)}" checked><span class="mt"><b data-notr>${esc(mintLabel(m))}</b><small>${esc(fmt(bal(m.url)))} available</small></span></label><input class="field mnamt" data-u="${esc(m.url)}" inputmode="numeric" aria-label="Amount from ${esc(mintLabel(m))}"></li>`).join('')}</ul>
    <p class="hint" id="mh"></p>
    <button class="btn primary wide" id="go">Pay ${esc(fmt(amount))}</button>`, (b) => {
    const boxes = $$('input[type=checkbox]', b), fields = $$('.mnamt', b);
    const alloc = () => {
      const sel = boxes.filter((c) => c.checked).map((c) => c.dataset.u);
      const tot = sel.reduce((t, u) => t + bal(u), 0);
      let left = amount;
      fields.forEach((f) => { f.disabled = !sel.includes(f.dataset.u); f.value = ''; });
      sel.forEach((u, i) => { const share = i === sel.length - 1 ? left : Math.min(left, Math.floor((amount * bal(u)) / tot)); left -= share; $(`.mnamt[data-u="${CSS.escape(u)}"]`, b).value = share; });
      check();
    };
    const check = () => { const s = fields.filter((f) => !f.disabled).reduce((t, f) => t + (parseInt(f.value, 10) || 0), 0); $('#mh', b).textContent = s === amount ? '✓ Amounts add up' : `Parts add up to ${s} of ${amount}`; $('#go', b).disabled = s !== amount; };
    boxes.forEach((c) => (c.onchange = alloc)); fields.forEach((f) => (f.oninput = check));
    alloc();
    const go = $('#go', b);
    go.onclick = withBusy(go, async () => {
      const parts = fields.filter((f) => !f.disabled && parseInt(f.value, 10) > 0).map((f) => [f.dataset.u, parseInt(f.value, 10)]);
      if (!(await bigOk(amount))) return;
      const res = await C.payMultinut(invoice, parts);
      // show the total, but keep a note on a real history entry (the first part's), so it is really saved
      const total = { amount, fee: res.reduce((t, h) => t + (h.fee || 0), 0) };
      done(res[0] ? new Proxy(res[0], { get: (t, k) => (k in total ? total[k] : t[k]) }) : { kind: 'ln-out', amount, unit: S.unit, fee: total.fee }, 'Paid');
    });
  }, { back: () => sendSheet('ln', invoice) });
}
function tokenView(h, fromLog) {
  const link = location.origin + location.pathname + '#token=' + h.token;
  let stop = () => {};
  sheet('Ecash token', `<div class="qrwrap" id="tq"></div>
    <p class="big">${bigAmt(h.amount, h.unit)}</p>
    ${h.fee ? `<p class="dim small center">Includes ${esc(fmt(h.fee, h.unit))} mint fee</p>` : ''}
    ${h.lockTo ? `<p class="dim small center">Locked to ${esc(lockName(h.lockTo))}${h.blind ? ' · key hidden from the mint' : ''}</p>` : ''}
    ${h.htlc?.code ? `<div class="addrcard"><small class="dim">Code to unlock it</small><b data-notr>${esc(h.htlc.code)}</b><div class="btnrow"><button class="btn" id="cpc">Copy code</button></div><small class="dim">Send the code another way than the token. For other wallets, the preimage is <code data-notr style="word-break:break-all">${esc(h.htlc.preimage)}</code></small></div>` : ''}
    ${h.htlc && !h.htlc.code ? `<p class="dim small center">Locked to hash <code data-notr>${esc(h.htlc.hash.slice(0, 16))}…</code></p>` : ''}
    ${h.refundAt && h.status === 'pending' ? `<p class="okline small center">If it isn’t claimed by ${esc(whenShort(h.refundAt))}, it comes back to you.</p>` : ''}
    ${armor(h.token)}
    <div class="btnrow"><button class="btn primary" id="cp">Copy</button><button class="btn" id="cl">Copy link</button><button class="btn" id="ce" aria-label="Copy as emoji" title="Copy as emoji"><span aria-hidden="true">🥜</span> Emoji</button>${navigator.share ? '<button class="btn" id="sh">Share</button>' : ''}</div>
    ${'NDEFReader' in window ? '<button class="btn wide" id="nfw">Write to NFC card</button>' : ''}
    ${fromLog ? `<div class="btnrow"><button class="btn" id="chk">Check status</button>${!h.lockTo || (h.refundAt && h.refundAt <= Date.now()) ? '<button class="btn" id="rc">Reclaim</button>' : ''}</div>` : ''}
    <p class="dim small center">${h.lockTo ? 'Only the person it’s locked to can claim it.' : h.htlc ? 'It can only be claimed with the code. Until then you can reclaim it from your history.' : 'Whoever holds this token can spend it. Until it’s claimed you can reclaim it from your history.'}</p>`, (b) => {
    const cpc = $('#cpc', b); if (cpc) cpc.onclick = () => copy(h.htlc.code, 'Code copied');
    addNote(b, h);
    stop = qrToken($('#tq', b), h.token);
    onClose = () => stop();
    $('#cp', b).onclick = () => copy(h.token, 'Token copied');
    $('#cl', b).onclick = () => copy(link, 'Link copied');
    $('#ce', b).onclick = () => copy(C.encodeEmoji(h.token), 'Emoji copied. Paste it anywhere.');
    const sh = $('#sh', b); if (sh) sh.onclick = () => navigator.share({ text: h.token }).catch(() => {});
    const nw = $('#nfw', b); if (nw) nw.onclick = withBusy(nw, () => nfcWrite(h.token));
    if (fromLog) {
      const chk = $('#chk', b), rc = $('#rc', b);
      chk.onclick = withBusy(chk, async () => { const s = await C.checkClaimed(h); toast(s === 'claimed' ? 'The token was claimed.' : 'Not claimed yet.', s === 'claimed' ? 'ok' : 'warn'); if (s === 'claimed') detail(h); });
      if (rc) rc.onclick = withBusy(rc, async () => { await C.reclaim(h); toast('Reclaimed into your wallet'); render(); detail(h); });
    }
  });
}
// a lock target shown as the contact's name when we know it
function lockName(pub) {
  const c = keyContacts().find((x) => { try { return C.parsePubkey(x.npub) === pub; } catch { return false; } });
  return c ? c.name : pub.slice(0, 12) + '…';
}
/* ================= nutzaps ================= */
const isNpub = (t) => /^(nostr:)?(npub1[02-9ac-hj-np-z]{58}|nprofile1[02-9ac-hj-np-z]+)$/i.test(t.trim());
const shortNpub = (t) => { const x = t.replace(/^nostr:/i, ''); return x.length > 24 ? x.slice(0, 12) + '…' + x.slice(-6) : x; };
function nutzapSheet(target) {
  if (needMint()) return;
  target = target.trim().replace(/^nostr:/i, '');
  sheet('Nutzap', `<p class="dim center">To <b dir="ltr" data-notr>${esc(shortNpub(target))}</b></p><div id="nzb"><p class="dim center">Looking up their nutzap settings<span class="cur">_</span></p></div>`, async (b) => {
    let dead = false;
    onClose = () => { dead = true; };
    let info;
    try { info = await N.nutzapInfo(target); }
    catch (e) { const el = $('#nzb', b); if (!dead && el) el.innerHTML = `<p class="warn">${esc(niceErr(e))}</p>`; return; }
    if (dead || !$('#nzb', b)) return;
    if (!info.ok) {
      const npub = target.startsWith('npub1') ? target : N.npubOf(info.pk);
      $('#nzb', b).innerHTML = `<p>They haven’t set up nutzaps yet.</p><p class="dim">You can pay their npub.cash Lightning address instead, if they use one.</p><button class="btn primary wide" id="nzl">Pay ${esc(shortNpub(npub))}@npub.cash</button>`;
      I18N.translateTree($('#nzb', b));
      $('#nzl', b).onclick = () => sendSheet('ln', npub + '@npub.cash');
      return;
    }
    const shared = info.mints.filter((u) => mintOf(u));
    $('#nzb', b).innerHTML = `${amountField('nzamt', `${I18N.t('They accept')}: ${esc(info.mints.map(host).join(', ') || '—')}`)}
      <label class="lbl" for="nzc">Comment</label><input id="nzc" class="field" maxlength="140" placeholder="Optional" autocomplete="off" dir="auto">
      ${shared.length ? '' : `<p class="warn small">${esc(I18N.t('None of the mints they accept is in your wallet. Add one of them to send a nutzap.'))}</p>`}
      <p class="dim small">The ecash is locked to their key and sent over Nostr. If they don’t take it within a week, it comes back to you.</p>
      <button class="btn primary wide" id="nzgo" ${shared.length ? '' : 'disabled'}>Send nutzap</button>`;
    bindKeypads($('#nzb', b)); I18N.translateTree($('#nzb', b));
    const go = $('#nzgo', b);
    go.onclick = withBusy(go, async () => {
      const a = readAmt(b, 'nzamt'); if (!a) return nope('Enter an amount.');
      const url = N.nutzapMint(info, a);
      if (!url) return nope(`Not enough at a mint they accept (${info.mints.map(host).join(', ')}).`);
      if (!(await bigOk(a))) return;
      const h = await N.sendNutzap(info, a, $('#nzc', b).value.trim(), url);
      render(); FX.play('sent'); FX.buzz('sent'); done(h, 'Nutzapped');
    });
  });
}
/* ================= completion & shared callbacks ================= */
// an address worth saving as a contact: Lightning address, LNURL or BOLT12 offer (not one-time invoices)
const reusableTarget = (v) => (C.isBip353(v) ? v.trim().toLowerCase() : C.isAddress(v) ? v.toLowerCase() : (C.isLnurl(v) && !/^(lnurlw|keyauth):/i.test(v)) || C.isOffer(v) ? v : "");
function done(h, verb, saveTo) {
  const out = h.kind.endsWith("out");
  sheet(verb, `<div class="okb" aria-hidden="true"><svg viewBox="0 0 84 84"><circle class="ring" cx="42" cy="42" r="38"/><circle class="disc" cx="42" cy="42" r="38"/><path class="tick" d="M26 43.5l10.5 10.5L58.5 31"/></svg></div>
    <p class="big" id="dnAmt">${bigAmt(h.amount, h.unit, out ? "−" : "+")}</p>
    ${h.fee ? `<p class="dim small center">Fee ${esc(fmt(h.fee, h.unit))}</p>` : ""}
    <button class="btn primary wide" id="dn">Done</button>`, (b) => {
    $("#dn", b).onclick = () => closeSheet();
    addNote(b, h, $("#dn", b));
    if (saveTo) { $("#dn", b).insertAdjacentHTML("beforebegin", `<button class="btn wide" id="svc">Save as contact</button>`); I18N.translateTree($("#svc", b)); $("#svc", b).onclick = () => contactEdit({ to: saveTo }, () => closeSheet()); }
    if (h.amount) FX.countUp($("#dnAmt", b), h.amount, (n) => bigAmt(n, h.unit, out ? "−" : "+"));
    setTimeout(() => FX.success(out ? "sent" : "received", $(".okb", b)), 120);
  });
  render();
}
const sentClaimed = () => { render(); };
// a locked send nobody claimed in time is back in the wallet
const cameBack = (h) => { toast(h.vault ? `${fmt(h.amount, h.unit)} from your time vault is back in your wallet.` : `${fmt(h.amount, h.unit)} came back to you. It wasn’t claimed in time.`); FX.play("received"); render(); };

/* ================= extracted UI modules ================= */
const setOnClose = (fn) => { onClose = fn; };
const setLocked = (v) => { locked = !!v; };
const IO = ioUI({ $, toast, niceErr });
const { nfcWrite, nfcWriteUrl, nfcRead, startScan, stopScan } = IO;
const HU = historyUI({
  $, $$, sheet, closeSheet, toast, copy, withBusy, kv, render, bigAmt, kindOf, livePrice, later,
  isSheetOpen: () => open, setFlushNote: (fn) => { flushNote = fn; },
  liveView, invoiceView, vaultSheet: (...a) => CU.vaultSheet(...a), giftView: (...a) => CU.giftView(...a),
  tokenView, receiveSheet, saveFile,
});
const { addNote, summarySheet, detail } = HU;
const CU = cardsUI({
  $, $$, sheet, toast, copy, nope, niceErr, withBusy, qrSvg, amountField, readAmt,
  render, bigAmt, bigOk, stamp, whenShort, livePrice, needMint, later,
  setOnClose, setLocked, addNote, detail, done, sentClaimed,
  receiveSheet, sendSheet, mintsSheet: (...a) => MU.mintsSheet(...a), welcome, showSeed, SLIDES,
  hasNfc, nfcWriteUrl, openLnaddr: () => SU.SECTIONS.lnaddr(),
});
const { splitHome, vaultSheet, tipSheet, giftSheet, giftWelcome, claimPending } = CU;
const MU = mintsUI({
  $, $$, sheet, closeSheet, toast, copy, nope, niceErr, withBusy, kv, toggle,
  amountField, readAmt, render, bigOk, safeUrl, HIDDEN,
  setOnClose, setLocked, isRestoring: () => restoring, bindToggles: (...a) => SU.bindToggles(...a),
  getNU: () => NU, restoreRun, claimPending, sendSheet,
});
const { mintsSheet, spreadSheet, autoSpread } = MU;
const SU = settingsUI({
  $, $$, sheet, closeSheet, toast, copy, nope, niceErr, withBusy, kv, toggle, qrSvg, render,
  SVG_CHEV_R, seedGrid, armor, reusableTarget, later, setLocked, schedule,
  vaultSheet, showSeed, restoreRun, welcome, SLIDES, sendSheet,
  getPendingToken: () => CU.getPendingToken(),
});
const { MENU, SECTIONS, settingsSheet, backupCreateSheet, backupRestoreSheet, contactsSheet, contactEdit } = SU;
function route(txt) {
  const t = txt.trim().replace(/^lightning:/i, '');
  if (/^(cashu:)?cashu[AB]/i.test(t) || /^web\+cashu:/i.test(t)) return receiveSheet('ecash', t);
  if (C.isInvoice(t) || C.isAddress(t) || C.isBip353(t) || C.isLnurl(t) || N.isRequest(t) || C.isOffer(t) || C.parseBitcoin(t)) return sendSheet('ln', t);
  if (C.hasEmojiToken(t)) return receiveSheet('ecash', t);
  if (isNpub(t)) return nutzapSheet(t);
  if (/[#?]token=/.test(t)) { const m = t.match(/token=([^&]+)/); if (m) return receiveSheet('ecash', safeDecode(m[1])); }
  if (/^https?:\/\//i.test(t)) { mintsSheet(); later(() => { const f = $('#mu'); if (f) f.value = t; }); return; }
  toast('Didn’t recognise that code.', 'warn');
}

/* ================= background checks ================= */
let bg = [];
function schedule() {
  bg.forEach(clearInterval); bg = [];
  if (st.checkSent) bg.push(setInterval(() => { if (!document.hidden) C.settleAll({ invoices: false, sent: true }).then(render); }, 45000));
  if (st.checkAll) bg.push(setInterval(() => { if (!document.hidden) C.settleAll({ invoices: true, sent: false, all: true }).then(render); }, 60000));
  if (st.fiat) bg.push(setInterval(() => { if (!document.hidden) C.loadPrice().then((ch) => ch && render()); }, 30000));
  bg.push(setInterval(render, 60000));
  bg.push(setInterval(() => { if (!document.hidden) C.returnDue(cameBack); }, 30000));
  bg.push(setInterval(autoSpread, 90000));
}

document.addEventListener('visibilitychange', () => {
  if (!document.hidden && st.fiat && C.priceAge() > 15000) C.loadPrice().then((ch) => ch && render());
});

/* ================= install prompt ================= */
let installEvt = null;
addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); installEvt = e; $('#instBtn').hidden = false; });
function installHelp() {
  if (installEvt) { installEvt.prompt(); installEvt = null; $('#instBtn').hidden = true; return; }
  sheet('Install', `<p>On iPhone: tap Share, then Add to Home Screen.</p><p>On Android: open the browser menu, then Install app.</p><p class="dim small">The Home Screen app keeps its own storage, separate from Safari. If you’ve been using blindsig in a Safari tab, write down your seed phrase first (Settings → Backup & restore), then restore it in the installed app.</p>`);
}

/* ================= boot ================= */
const NU = nostrUI({ $, $$, sheet, closeSheet, toast, copy, withBusy, kv, toggle, qrSvg, render, niceErr, amountField, readAmt, settingsSheet, isLocked: () => locked });
MENU.splice(1, 0, ...NU.menu);
Object.assign(SECTIONS, NU.sections);
N.on('incoming', (h) => { toast(h.warn ? `A payment of ${fmt(h.amount, h.unit)} doesn’t fully match your request. Check it in your history before claiming.` : `Incoming ecash: ${fmt(h.amount, h.unit)}. Tap it in your history to claim.`, 'warn'); render(); });
N.on('received', (h) => { toast(`Received ${fmt(h.amount, h.unit)}`); FX.success('received'); render(); });
N.on('nwc', () => render());
N.on('nutzap', (h) => { toast(`⚡ ${I18N.t('Nutzap')}: +${fmt(h.amount, h.unit)}${h.memo ? ' · ' + h.memo : ''}`); FX.success('received'); render(); });
$('#recvBtn').onclick = () => receiveSheet();
$('#sendBtn').onclick = () => sendSheet();
$('#scanBtn').onclick = () => (needMint() ? null : startScan(route));
$('#mintChip').onclick = () => mintsSheet();
$('#unitChip').onclick = () => { const m = mintOf(S.active); const u = m?.units || ['sat']; S.unit = u[(u.indexOf(S.unit) + 1) % u.length]; save(); render(); };
$('#setBtn').onclick = () => (S.mnemonic ? settingsSheet() : welcome());
$('#sumBtn').onclick = () => summarySheet();
$('#vaultChip').onclick = () => vaultSheet();
$('#btcPrice').onclick = () => { if (S.price[st.fiatCur]) priceChart(); };
$('#instBtn').onclick = installHelp;
$('#bkHow').onclick = async () => { if (await L.authorize('Create a backup file')) backupCreateSheet(); };
$('#riskMove').onclick = () => spreadSheet();
$('#riskX').onclick = () => { const m = mintOf($('#riskWarn').dataset.u); if (m) { m.riskAck = bal(m.url, 'sat'); save(); } render(); };
$('#bkWarnX').onclick = () => { st.backupNagged = Date.now(); save(); render(); };
$('#lockBtn').onclick = () => L.relock();
// ask for the PIN again after time in the background ("Right away" also hides the app-switcher snapshot)
{
  let hiddenAt = 0;
  document.addEventListener('visibilitychange', () => {
    const p = pinInfo(); if (!p) return;
    if (document.hidden) { hiddenAt = Date.now(); if (p.after === 0) L.relock(); }
    else if (hiddenAt && Date.now() - hiddenAt >= p.after * 1000) L.relock();
  });
}
$('#scanClose').onclick = stopScan;
$('#motdX').onclick = () => { const m = mintOf(S.active); if (m) { m.motdSeen = m.info.motd; save(); render(); } };
$('#sheet .backdrop').onclick = () => closeSheet();
$('#logTabs').onclick = (e) => { const b = e.target.closest('button'); if (b) { logFilter = b.dataset.f; logLimit = 100; render(); } };
$('#moreHist').onclick = () => { logLimit += 100; render(); };
{
  const flip = () => { st.hideAmounts = !st.hideAmounts; save(); shownBal = null; render(); toast(st.hideAmounts ? 'Amounts hidden. Tap the balance to show them.' : 'Amounts shown'); };
  const br = $('.balrow'); br.onclick = flip;
  $('#histToggle').onclick = () => { st.hideHistory = !st.hideHistory; save(); render(); };
  br.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); flip(); } };
}
{ let t = null; $('#histQ').oninput = (e) => { clearTimeout(t); t = setTimeout(() => { histQ = e.target.value; logLimit = 100; render(); }, 120); }; }
$('#chkAll').onclick = withBusy($('#chkAll'), async () => { await C.settleAll({ invoices: true, sent: true, all: true }); render(); toast('Checked all pending'); });
$('#hist').onclick = (e) => { const r = e.target.closest('.row'); if (r) { const h = S.history.find((x) => x.id === r.dataset.id); if (h) detail(h); } };
if (!navigator.standalone && !matchMedia('(display-mode: standalone)').matches && FX.isIOS) $('#instBtn').hidden = false;
// iPhone Safari tab (not installed): Safari may clear site data after ~7 days without a visit.
// Remind wallet owners once a week until they install it.
{
  const inTab = FX.isIOS && !navigator.standalone && !matchMedia('(display-mode: standalone)').matches;
  const tw = $('#tabWarn');
  if (inTab && S.mnemonic && Date.now() - (st.tabWarnDismissed || 0) > 7 * 864e5) tw.hidden = false;
  $('#tabWarnX').onclick = () => { tw.hidden = true; st.tabWarnDismissed = Date.now(); save(); };
  $('#tabHow').onclick = installHelp;
}

I18N.startObserver();
I18N.setLang(st.lang || I18N.detect()).then(render);
render();

/* only one tab may run the wallet at a time (two tabs could reuse the same secrets) */
const tabId = Math.random().toString(36).slice(2);
const chan = 'BroadcastChannel' in window ? new BroadcastChannel('blindsig') : null;
let blocked = false;
function blockTab() {
  if (blocked) return;
  blocked = true;
  N.stopAll(); C.unwatchAll(); bg.forEach(clearInterval); bg = [];
  freezeStore();
  $('#tabLock').hidden = false;
}
// another tab saved since this one loaded (this one was asleep, or sat on the PIN pad): give way, never overwrite it
onWriteConflict(blockTab);
if (chan) {
  chan.onmessage = (e) => {
    const d = e.data || {};
    if (d.from === tabId) return;
    if (d.type === 'hello' && !blocked) chan.postMessage({ type: 'running', from: tabId });
    else if (d.type === 'running' || d.type === 'takeover') blockTab();
  };
  chan.postMessage({ type: 'hello', from: tabId });
}
$('#tlUse').onclick = () => { chan?.postMessage({ type: 'takeover', from: tabId }); location.reload(); };
setTimeout(() => {
  if (blocked) return;
  schedule();
  if (!S.mnemonic) { if (CU.getPendingToken()) giftWelcome(); else welcome(0); }
  else if (!S.mints.length) mintsSheet(true);
  else if (S.afterImport) { delete S.afterImport; save(); restoreRun(S.mints.map((m) => m.url), undefined, true); C.watchSent(sentClaimed); }
  else {
    if (st.checkStartup) C.settleAll({ invoices: true, sent: st.checkSent }).then(render);
    C.returnDue(cameBack);
    S.mints.forEach((m) => { if (!m.updated || Date.now() - m.updated > 6 * 3600e3) C.refreshMint(m.url).then(render).catch(() => {}); });
    C.watchSent(sentClaimed);
  }
  C.loadPrice().then(render);
  if (S.mnemonic) N.startAll();
  // ecash moved in for us (the decoy's starting sats): claim it quietly
  for (const h of S.history.filter((x) => x.auto && x.kind === 'ecash-in' && x.status === 'pending' && x.token)) C.receiveEcash(C.parseToken(h.token)).then(render).catch(() => {});
}, chan ? 350 : 0);
// relays drop quietly while the app sleeps or the network changes: listen again when it comes back
let hiddenAt = 0;
const relisten = () => { if (!blocked && !L.isShowing() && S.mnemonic) N.startAll(); };
document.addEventListener('visibilitychange', () => { if (document.hidden) hiddenAt = Date.now(); else if (hiddenAt && Date.now() - hiddenAt > 60000) relisten(); });
window.addEventListener('online', relisten);
document.addEventListener('visibilitychange', () => { if (!blocked && !document.hidden && S.mints.length) { if (st.checkStartup) C.settleAll({ invoices: true, sent: st.checkSent }).then(render); C.returnDue(cameBack); } });

const incoming = (location.hash.match(/token=([^&]+)/) || [])[1] || new URLSearchParams(location.search).get('token');
if (incoming && S.mnemonic) { history.replaceState(null, '', location.pathname); setTimeout(() => { if (!blocked) route(safeDecode(incoming)); }, 500); }
else if (incoming) { history.replaceState(null, '', location.pathname); CU.setPendingToken(safeDecode(incoming)); }
// a token link opened while the app is already open (same page, only the #token part changes)
addEventListener('hashchange', () => {
  const t = (location.hash.match(/token=([^&]+)/) || [])[1];
  if (!t || !S.mnemonic || blocked) return;
  history.replaceState(null, '', location.pathname); route(safeDecode(t));
});
// shared to blindsig from another app (Android share sheet): pick out the ecash, invoice or
// address from whatever text came with it
function fromShared(txt) {
  const tok = txt.match(/cashu[AB][A-Za-z0-9_\-=+/]+/);
  if (tok) return tok[0];
  if (C.hasEmojiToken(txt)) return txt;
  const words = txt.split(/\s+/).map((w) => w.replace(/^[<("']+|[>)"'.,;]+$/g, '')).filter(Boolean);
  return words.find((w) => /^(lightning:|bitcoin:|lnbc|lntb|lnbcrt|lno1|lnurl|creq[ab]|npub1|nprofile1|₿)/i.test(w) || /[#?]token=/.test(w) || C.isAddress(w)) || txt.trim();
}
{
  const q = new URLSearchParams(location.search);
  const shared = [q.get('share_text'), q.get('share_url'), q.get('share_title')].filter(Boolean).join(' ');
  if (shared) {
    history.replaceState(null, '', location.pathname);
    const v = fromShared(shared);
    if (S.mnemonic) setTimeout(() => { if (!blocked && !needMint()) route(v); }, 500);
    else if (/^cashu[AB]/.test(v)) CU.setPendingToken(v);
  }
}
// home-screen shortcuts (long-press the app icon on Android): Receive, Send, Scan
const action = new URLSearchParams(location.search).get('action');
if (action && S.mnemonic) {
  history.replaceState(null, '', location.pathname);
  setTimeout(() => { if (blocked || needMint()) return; if (action === 'receive') receiveSheet(); else if (action === 'send') sendSheet(); else if (action === 'scan') startScan(route); }, 500);
}

