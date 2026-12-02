// Transaction history details, private notes, historical fiat value, and monthly summary / CSV export.
import { S, save, host, esc, fmt } from './store.js';
import * as C from './core.js';
import * as I18N from './i18n.js';
import * as CH from './chart.js';

export const amountOf = (h) => (h.live ? h.received || 0 : h.amount || 0);

// a backup can carry a currency code the browser doesn't know
export const fiatMoney = (v, cur) => {
  const o = { maximumFractionDigits: Math.abs(v) < 1 ? 4 : 2 };
  try { return v.toLocaleString('en-US', { ...o, style: 'currency', currency: cur }); }
  catch { return `${v.toLocaleString('en-US', o)} ${String(cur || '').slice(0, 8)}`; }
};

// what this entry was worth when it happened, in the currency of that moment: { v, cur, est }
export function valueThen(h) {
  if (!h.fx || (h.unit || 'sat') !== 'sat') return null;
  return { v: (amountOf(h) / 1e8) * h.fx.rate, cur: h.fx.cur, est: !!h.fx.est };
}

// what counts: money that really moved (not pending, failed, expired, or sent and taken back)
export const counted = (h) => (h.unit || 'sat') === 'sat' && amountOf(h) > 0 && !h.internal && (h.live || ['done', 'claimed'].includes(h.status));
export const monthKey = (ts) => { const d = new Date(ts); return d.getFullYear() * 100 + d.getMonth(); };
export const monthName = (k, long) => new Date(Math.floor(k / 100), k % 100, 1).toLocaleDateString(I18N.dateLocale(), { month: long ? 'long' : 'short', year: long ? 'numeric' : undefined });

export function monthTotals(k, history = S.history, settings = S.settings) {
  const t = { in: 0, out: 0, fees: 0, nIn: 0, nOut: 0, fIn: 0, fOut: 0, fFees: 0, missing: 0 };
  for (const h of history) {
    if (!counted(h) || monthKey(h.ts) !== k) continue;
    const out = h.kind.endsWith('out'), a = amountOf(h), fee = h.fee || 0, then = valueThen(h);
    const rate = then && then.cur === settings.fiatCur ? h.fx.rate / 1e8 : 0;
    if (out) { t.out += a; t.nOut++; t.fees += fee; } else { t.in += a; t.nIn++; }
    if (rate) { if (out) { t.fOut += a * rate; t.fFees += fee * rate; } else t.fIn += a * rate; } else if (settings.fiat) t.missing++;
  }
  return t;
}

// CSV cell escaping with spreadsheet formula-injection protection
export function csvCell(v) {
  let x = String(v ?? '');
  if (/^[\t\r\n]|^\s*[=+\-@]/.test(x) && !/^-?\d+(\.\d+)?$/.test(x)) x = "'" + x;
  return /[",\r\n]/.test(x) ? '"' + x.replace(/"/g, '""') + '"' : x;
}

export function historyUI(x) {
  const {
    $, $$, sheet, closeSheet, toast, copy, withBusy, kv, render, bigAmt, kindOf, livePrice, later,
    isSheetOpen, setFlushNote, liveView, invoiceView, vaultSheet, giftView, tokenView, receiveSheet, saveFile,
  } = x;

  let shownDetail = null; // the entry whose details are on screen (to refresh them once its old price is found)

  // a private note on any transaction: kept with your history on this device (encrypted with the
  // PIN lock), never sent anywhere
  function addNote(b, h, before) {
    const sb = $('.sb', b); if (!sb || $('#hn', b) || !h.id) return; // no history entry, nowhere to keep a note
    (before || sb).insertAdjacentHTML(before ? 'beforebegin' : 'beforeend', `<div class="note"><label class="lbl" for="hn">Note</label>
      <textarea id="hn" rows="2" maxlength="280" placeholder="Add a private note" dir="auto" autocapitalize="sentences"></textarea>
      <p class="dim small" id="hns">Only saved on this device.</p></div>`);
    const t = $('#hn', b), st2 = $('#hns', b);
    t.value = h.note || '';
    let tm = null;
    const store = () => { clearTimeout(tm); tm = null; const v = t.value.trim(); if ((h.note || '') === v) return; if (v) h.note = v; else delete h.note; save(); render(); st2.textContent = v ? 'Note saved.' : 'Only saved on this device.'; };
    t.oninput = () => { clearTimeout(tm); tm = setTimeout(store, 500); };
    t.onblur = store;
    setFlushNote(() => { if (tm) store(); });
  }

  function valueRows(h) {
    const st = S.settings;
    if ((h.unit || 'sat') !== 'sat' || !st.fiat || !amountOf(h)) return [];
    const then = valueThen(h), nowP = livePrice(st.fiatCur);
    const now = nowP ? (amountOf(h) / 1e8) * nowP : 0;
    const rows = [];
    if (then) rows.push(['Value then', `${esc(fiatMoney(then.v, then.cur))}${then.est ? ` <small class="dim">${esc(I18N.t('(estimated)'))}</small>` : ''}`]);
    if (now) {
      const pct = then && then.cur === st.fiatCur && then.v ? ((now - then.v) / then.v) * 100 : null;
      rows.push(['Value now', `${esc(fiatMoney(now, st.fiatCur))}${pct != null && Math.abs(pct) >= 0.05 ? ` <small class="${pct < 0 ? 'dn' : 'up'}">${pct < 0 ? '▼' : '▲'} ${Math.abs(pct).toFixed(1)}%</small>` : ''}`]);
    }
    return rows;
  }

  // older entries (from before this was recorded): estimate the price from the year's or all-time
  // price history. The same requests the price chart makes, so no payment dates leave the phone.
  async function fillFx(list) {
    const st = S.settings;
    if (!st.fiat) return 0;
    const cur = st.fiatCur, need = list.filter((h) => !h.fx && (h.unit || 'sat') === 'sat' && h.ts);
    if (!need.length) return 0;
    const yearAgo = Date.now() - 360 * 864e5;
    let year = [], all = [];
    try { year = await CH.series(cur, 'year'); } catch {}
    if (need.some((h) => h.ts < yearAgo)) { try { all = await CH.series(cur, 'all'); } catch {} }
    const near = (pts, t) => { if (!pts.length || t < pts[0][0] - 30 * 864e5) return 0; let best = pts[0]; for (const p of pts) if (Math.abs(p[0] - t) < Math.abs(best[0] - t)) best = p; return best[1]; };
    let n = 0;
    for (const h of need) { const r = h.ts >= yearAgo ? near(year, h.ts) || near(all, h.ts) : near(all, h.ts); if (r > 0) { h.fx = { cur, rate: r, est: 1 }; n++; } }
    if (n) save();
    return n;
  }

  function summarySheet(k) {
    const st = S.settings;
    const months = [...new Set(S.history.filter(counted).map((h) => monthKey(h.ts)))].sort((a, b) => b - a);
    const nowK = monthKey(Date.now());
    if (!months.includes(nowK)) months.unshift(nowK);
    k = k ?? months[0];
    const fiat = st.fiat && S.price[st.fiatCur];
    const draw = (b) => {
      const t = monthTotals(k), net = t.in - t.out - t.fees, fNet = t.fIn - t.fOut - t.fFees;
      const fm = (v) => (fiat ? `<small class="dim">${esc(fiatMoney(v, st.fiatCur))}</small>` : '');
      $('#smBody', b).innerHTML = `<p class="big">${bigAmt(Math.abs(net), 'sat', net < 0 ? '−' : '+')}</p>
        ${fiat ? `<p class="dim small center">${esc(I18N.t('Net'))} · ${esc(fiatMoney(fNet, st.fiatCur))} ${esc(I18N.t('at the time'))}</p>` : ''}
        ${kv([[`${I18N.t('In')} (${t.nIn})`, `<b>${esc(fmt(t.in, 'sat'))}</b> ${fm(t.fIn)}`], [`${I18N.t('Out')} (${t.nOut})`, `<span class="ink">${esc(fmt(t.out, 'sat'))}</span> ${fm(t.fOut)}`], ['Fees', `${esc(fmt(t.fees, 'sat'))} ${fm(t.fFees)}`]])}
        ${t.missing ? `<p class="dim small">${esc(I18N.t('{0} payments have no price from the time.').replace('{0}', t.missing))}</p>` : ''}`;
      I18N.translateTree($('#smBody', b));
      // the last six months, in and out
      const last = []; for (let i = 5; i >= 0; i--) { const d = new Date(); d.setDate(1); d.setMonth(d.getMonth() - i); last.push(monthKey(d)); }
      const tots = last.map((m) => monthTotals(m)), max = Math.max(1, ...tots.map((y) => Math.max(y.in, y.out + y.fees)));
      $('#smBars', b).innerHTML = last.map((m, i) => `<button class="smb ${m === k ? 'on' : ''}" data-k="${m}" aria-label="${esc(monthName(m, true))}"><span class="bars"><i class="bi" style="height:${(tots[i].in / max) * 100}%"></i><i class="bo" style="height:${((tots[i].out + tots[i].fees) / max) * 100}%"></i></span><small>${esc(monthName(m))}</small></button>`).join('');
      $$('.smb', b).forEach((el) => (el.onclick = () => { k = +el.dataset.k; const sel = $('#smMonth', b); if (![...sel.options].some((o) => o.value === String(k))) sel.add(new Option(monthName(k, true), String(k))); sel.value = String(k); draw(b); }));
    };
    sheet('Summary', `<select id="smMonth" class="field" aria-label="Month">${months.slice(0, 36).map((m) => `<option value="${m}" ${m === k ? 'selected' : ''}>${esc(monthName(m, true))}</option>`).join('')}</select>
      <div id="smBody"></div>
      <div class="smbars" id="smBars"></div>
      <p class="smleg dim small"><span><i class="bi"></i>In</span><span><i class="bo"></i>Out</span></p>
      <p class="dim small">Completed payments in sats. Pending, failed and taken-back sends aren’t counted.</p>
      <button class="btn wide" id="smCsv">Export history (CSV)</button>`, (b) => {
      $('#smMonth', b).onchange = (e) => { k = +e.target.value; draw(b); };
      draw(b);
      if (st.fiat && S.history.some((h) => counted(h) && !h.fx)) fillFx(S.history.filter(counted)).then((n) => { if (n && b.isConnected) draw(b); });
      const csv = $('#smCsv', b);
      csv.onclick = withBusy(csv, async () => {
        if (st.fiat) await fillFx(S.history.filter((h) => h.amount || h.received));
        const rows = [['date', 'type', 'via', 'status', 'amount', 'unit', 'fee', 'value_then', 'currency', 'estimated', 'mint', 'memo', 'note']];
        for (const h of [...S.history].reverse()) {
          const [verb, via] = kindOf(h), then = valueThen(h);
          rows.push([new Date(h.ts).toISOString(), verb.toLowerCase(), via.toLowerCase(), h.live ? 'live' : h.status, amountOf(h), h.unit || 'sat', h.fee || 0, then ? then.v.toFixed(Math.abs(then.v) < 1 ? 4 : 2) : '', then ? then.cur : '', then?.est ? 'yes' : '', h.mint || '', h.memo || '', h.note || '']);
        }
        if (await saveFile(rows.map((r) => r.map(csvCell).join(',')).join('\n') + '\n', `blindsig-history-${new Date().toISOString().slice(0, 10)}.csv`, 'text/csv')) toast('History exported');
      });
    });
  }

  function detail(h) {
    const st = S.settings;
    if (h.live) return liveView(h);
    if (h.kind === 'ln-in' && h.status === 'pending') return invoiceView(h);
    if (h.vault && h.status === 'pending') return vaultSheet();
    if (h.kind === 'ecash-out' && h.status === 'pending') return h.gift ? giftView(h, true) : tokenView(h, true);
    if (h.kind === 'ecash-in' && h.status === 'pending' && h.token) {
      receiveSheet('ecash', h.token);
      later(() => addNote($('#sheetBody'), h));
      if (h.warn) later(() => $('#sheet .sb')?.insertAdjacentHTML('afterbegin', '<p class="warn">This payment doesn’t fully match your request: after the mint’s fees it comes up short, it isn’t from a mint you asked for, or it isn’t locked to your key as requested. You can still claim it.</p>'));
      return;
    }
    const [verb, via] = kindOf(h);
    if ((h.unit || 'sat') === 'sat' && st.fiat && !h.fx && counted(h)) fillFx([h]).then((n) => { if (n && isSheetOpen() && shownDetail === h) detail(h); });
    const stx = { pending: 'Pending', done: 'Complete', claimed: 'Claimed', reclaimed: 'Reclaimed', returned: 'Came back: not claimed in time', expired: 'Expired', failed: 'Failed, ecash returned' }[h.status];
    sheet(`${verb} · ${via}`, `<p class="big">${bigAmt(h.amount, h.unit, h.kind.endsWith('out') ? '−' : '+')}</p>
      ${kv([['Status', stx], h.kind === 'chain-out' && ['To', `<code>${esc(h.request)}</code>`], ['Mint', esc(host(h.mint))], ['Time', new Date(h.ts).toLocaleString(I18N.dateLocale())], h.fee && ['Fee', esc(fmt(h.fee, h.unit))], h.changeLost && ['Change not recovered', esc(fmt(h.changeLost, h.unit))], ...valueRows(h), h.memo && h.memo !== h.request && ['Memo', `<span dir="auto" data-notr>${esc(h.memo)}</span>`], h.preimage && ['Preimage', `<code>${esc(h.preimage)}</code>`], h.outpoint && ['Transaction', `<code>${esc(h.outpoint)}</code>`]])}
      ${h.request && h.kind !== 'chain-out' ? `<details class="more"><summary>${h.method === 'bolt12' ? 'Offer' : 'Invoice'}</summary><pre class="armor sm">${esc(h.request)}</pre><button class="btn wide" id="cpi">${h.method === 'bolt12' ? 'Copy offer' : 'Copy invoice'}</button></details>` : ''}
      ${(h.kind === 'ln-out' || h.kind === 'chain-out') && h.status === 'pending' ? '<button class="btn wide" id="st">Check payment</button>' : ''}
      ${h.kind === 'ln-in' && h.status === 'expired' ? '<button class="btn wide" id="re">Check again</button>' : ''}
      ${h.status !== 'pending' ? '<button class="btn wide danger" id="del">Delete from history</button>' : ''}`, (b) => {
      shownDetail = h;
      addNote(b, h); const dl = $('#del', b); if (dl) $('.sb', b).appendChild(dl);
      const del = $('#del', b); if (del) del.onclick = () => { S.history = S.history.filter((y) => y !== h); save(); render(); closeSheet(); };
      const cpi = $('#cpi', b); if (cpi) cpi.onclick = () => copy(h.request, h.method === 'bolt12' ? 'Offer copied' : 'Invoice copied');
      const s2 = $('#st', b); if (s2) s2.onclick = withBusy(s2, async () => { await C.settleMelt(h); render(); detail(h); });
      const re = $('#re', b); if (re) re.onclick = withBusy(re, async () => {
        h.status = 'pending';
        let s;
        // the mint can't be reached: it's still expired, not waiting for payment again
        try { s = await C.checkInvoice(h); } catch (e) { h.status = 'expired'; save(); throw e; }
        if (s === 'pending') { h.status = 'expired'; save(); toast('Still unpaid.', 'warn'); }
        render(); detail(h);
      });
    });
  }

  return {
    addNote, valueRows, fillFx, summarySheet, detail,
    clearShownDetail: () => { shownDetail = null; },
  };
}
