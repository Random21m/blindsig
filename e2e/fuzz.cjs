// Button fuzzer: opens every screen of the wallet, clicks every clickable thing on it (each in a fresh
// browser context restored from a funded-wallet snapshot, so destructive buttons can't poison later probes),
// and reports: JS errors, buttons that do nothing, buttons covered by something else, buttons stuck busy,
// buttons with no accessible name, and tap targets that are too small.
//   node e2e/fuzz.cjs [--depth 3] [--viewport 390x844] [--only "Settings"]
const fs = require('fs');
const { chromium } = require('playwright');
const L = require('./lib.cjs');

const arg = (k, d) => { const i = process.argv.indexOf('--' + k); return i > 0 ? process.argv[i + 1] : d; };
const DEPTH = +arg('depth', 3);
const [VW, VH] = arg('viewport', '390x844').split('x').map(Number);
const ONLY = arg('only', '');
const OUT = arg('out', '/tmp/fuzz-report.json');
const SEL = 'button, a[href], [role=button], [role=tab], [role=switch], summary, select, input[type=checkbox], input[type=radio], .ctc, .chip, .row[tabindex], [tabindex="0"]';

const fingerprint = (page) => page.evaluate(() => {
  const sh = document.querySelector('#sheet');
  const open = !!sh && !sh.hidden;
  const t = document.querySelector('#toast');
  return JSON.stringify({
    open,
    sheet: open ? document.querySelector('#sheetBody').innerHTML.length + ':' + (document.querySelector('#sheetBody').innerText || '').slice(0, 400) : '',
    app: (document.querySelector('.app')?.innerText || '').length + ':' + [...document.querySelectorAll('.app [aria-pressed],.app [aria-expanded]')].map((e) => e.getAttribute('aria-pressed') || e.getAttribute('aria-expanded')).join(''),
    toast: t && t.classList.contains('on') ? t.textContent : '',
    scanner: !document.querySelector('#scanner')?.hidden,
    hash: location.hash, focus: document.activeElement?.id || document.activeElement?.tagName,
    pressed: [...document.querySelectorAll('[aria-pressed="true"],[aria-checked="true"],input:checked')].length,
    disabled: [...document.querySelectorAll('#sheet button:disabled')].length,
    values: [...document.querySelectorAll('#sheet input,#sheet select,#sheet textarea')].map((e) => e.value).join('|'),
  });
});

// visible, enabled controls in the currently active layer (sheet if open, otherwise the home screen)
const controls = (page) => page.evaluate((SEL) => {
  const sheet = document.querySelector('#sheet');
  const scanner = document.querySelector('#scanner');
  const root = scanner && !scanner.hidden ? scanner : sheet && !sheet.hidden ? sheet : document.querySelector('.app') || document.body;
  const seen = new Set(), out = [];
  root.querySelectorAll(SEL).forEach((e) => {
    if (seen.has(e)) return; seen.add(e);
    const r = e.getBoundingClientRect(); const cs = getComputedStyle(e);
    if (!r.width || !r.height || cs.visibility === 'hidden' || cs.display === 'none' || e.closest('[hidden],[inert]') ) return;
    if (r.bottom < 0 || r.top > innerHeight + 2000) return;
    const name = (e.getAttribute('aria-label') || e.textContent || e.title || e.placeholder || e.value || '').trim().replace(/\s+/g, ' ');
    out.push({ idx: out.length, tag: e.tagName.toLowerCase(), id: e.id || '', cls: (e.className && e.className.baseVal === undefined ? e.className : '').toString().slice(0, 40), name: name.slice(0, 50), type: e.type || '', disabled: !!e.disabled, w: Math.round(r.width), h: Math.round(r.height), named: !!(e.getAttribute('aria-label') || e.getAttribute('aria-labelledby') || (e.textContent || '').trim() || e.title || e.labels?.length) });
  });
  return out;
}, SEL);

const DANGEROUS = /wipe|erase|delete all|reset wallet|clear all|forget|log ?out|remove wallet/i;

async function probe(browser, state, path, report, apply) {
  const ctx = await browser.newContext({ viewport: { width: VW, height: VH }, storageState: state, permissions: ['clipboard-read', 'clipboard-write', 'camera'] });
  const page = await ctx.newPage();
  const ev = { errors: [], dialogs: [], popups: 0, downloads: 0, shares: 0 };
  page.on('pageerror', (e) => ev.errors.push('PAGEERROR ' + e.message));
  page.on('console', (m) => { if (m.type() === 'error' && !/ERR_TUNNEL|ERR_NAME|ERR_INTERNET|Failed to load resource|net::/.test(m.text())) ev.errors.push('CONSOLE ' + m.text().slice(0, 300)); });
  page.on('dialog', (d) => { ev.dialogs.push(d.type() + ':' + d.message().slice(0, 80)); d.accept(d.type() === 'prompt' ? 'test' : undefined).catch(() => {}); });
  ctx.on('page', () => ev.popups++);
  page.on('download', () => ev.downloads++);
  await page.addInitScript(() => { navigator.share = async () => { window.__shared = (window.__shared || 0) + 1; }; });
  try {
    await page.goto(L.APP, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#sendBtn', { timeout: 15000 });
    await page.waitForTimeout(500);
    // replay the path
    for (const step of path) {
      const cs = await controls(page);
      const c = cs.find((x) => x.name === step.name && x.id === step.id && x.tag === step.tag && x.cls === step.cls) || cs[step.idx];
      if (!c) return { ok: false, why: 'replay: control missing ' + step.name, ev };
      await clickIdx(page, c);
      await page.waitForTimeout(450);
    }
    return await apply(page, ev, ctx);
  } catch (e) { return { ok: false, why: 'probe failed: ' + e.message.split('\n')[0], ev }; }
  finally { await ctx.close().catch(() => {}); }
}

async function clickIdx(page, c) {
  const root = (await page.$('#scanner:not([hidden])')) ? '#scanner' : (await page.$('#sheet:not([hidden])')) ? '#sheet' : '.app';
  const h = await page.evaluateHandle(({ SEL, root, idx }) => {
    const r = document.querySelector(root) || document.body; const seen = new Set(); const arr = [];
    r.querySelectorAll(SEL).forEach((e) => { if (seen.has(e)) return; seen.add(e); const b = e.getBoundingClientRect(); const cs = getComputedStyle(e); if (!b.width || !b.height || cs.visibility === 'hidden' || cs.display === 'none' || e.closest('[hidden],[inert]')) return; if (b.bottom < 0 || b.top > innerHeight + 2000) return; arr.push(e); });
    return arr[idx];
  }, { SEL, root, idx: c.idx });
  const el = h.asElement();
  if (!el) throw new Error('no element');
  if (c.tag === 'select') { const vals = await el.$$eval('option', (o) => o.map((x) => x.value)); await el.selectOption(vals[vals.length > 1 ? 1 : 0], { timeout: 3000 }); return; }
  if (c.type === 'text' || c.tag === 'textarea') return;
  // styled switches hide the real <input>; a person taps the label, so do the same
  if (c.type === 'checkbox' || c.type === 'radio') {
    const lab = await el.evaluateHandle((e) => e.closest('label') || e.labels?.[0] || e.parentElement);
    await lab.asElement().click({ timeout: 3000 }); return;
  }
  await el.click({ timeout: 3000 });
}

(async () => {
  const browser = await chromium.launch({ args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] });
  // ---- build the funded snapshot ----
  const seed = await browser.newContext({ viewport: { width: VW, height: VH }, permissions: ['clipboard-read', 'clipboard-write'] });
  const sp = await seed.newPage();
  await L.onboard(sp);
  await sp.click('#recvBtn'); await sp.click('.seg button[data-t="ln"]'); await L.amount(sp, 'amt', 5000); await sp.click('#inv');
  await sp.waitForSelector('#dn', { timeout: 20000 }).catch(() => {}); await sp.waitForTimeout(1500);
  if (await sp.$('#dn')) await sp.click('#dn').catch(() => {});
  await sp.waitForTimeout(500);
  // a sent token so history/detail screens have content
  await sp.click('#sendBtn'); await sp.waitForTimeout(400);
  const tabs = await sp.$$eval('#sheet .seg button', (b) => b.map((x) => x.dataset.t)); console.log('send tabs', tabs);
  await sp.keyboard.press('Escape');
  const state = await seed.storageState({ indexedDB: true });
  console.log('snapshot balance', await L.balanceText(sp));
  await seed.close();

  const report = { findings: [], visited: 0, started: new Date().toISOString(), viewport: `${VW}x${VH}`, depth: DEPTH };
  const add = (sev, kind, where, detail) => { report.findings.push({ sev, kind, where: where.join(' > '), detail }); console.log(`[${sev}] ${kind} @ ${where.join(' > ') || '(home)'} :: ${detail}`); };
  const seenStates = new Set();

  async function explore(path, names) {
    if (path.length > DEPTH) return;
    // enumerate controls in this state
    const info = await probe(browser, state, path, report, async (page, ev) => ({ ok: true, ctrls: await controls(page), fp: await fingerprint(page), ev }));
    if (!info.ok) { add('warn', 'unreachable', names, info.why); return; }
    const key = info.fp; if (seenStates.has(key)) return; seenStates.add(key);
    // static checks on this layer
    for (const c of info.ctrls) {
      if (!c.named && c.tag !== 'select' && c.type !== 'checkbox') add('a11y', 'no-accessible-name', names, `${c.tag}#${c.id}.${c.cls}`);
      if (['button', 'a'].includes(c.tag) && (c.h < 32 || c.w < 32) && !/^(i|x|\?)$/i.test(c.name)) add('ux', 'small-tap-target', names, `"${c.name}" ${c.w}x${c.h}`);
    }
    if (info.ev.errors.length) add('error', 'js-error-on-open', names, info.ev.errors.join(' || ').slice(0, 300));
    for (const c of info.ctrls) {
      if (c.disabled) continue;
      if (ONLY && path.length === 0 && !(c.name + c.id).includes(ONLY)) continue;
      const label = `${c.tag}#${c.id}[${c.name}]`;
      const step = { idx: c.idx, name: c.name, id: c.id, tag: c.tag, cls: c.cls };
      const danger = DANGEROUS.test(c.name);
      report.visited++;
      const res = await probe(browser, state, path, report, async (page, ev) => {
        const before = await fingerprint(page);
        const t0 = Date.now();
        let clickErr = null;
        try { await clickIdx(page, c); } catch (e) { clickErr = e.message.split('\n')[0]; }
        await page.waitForTimeout(700);
        const mid = await fingerprint(page);
        // stuck-busy check: wait up to 8s for any aria-busy control to settle
        let stuck = false;
        try { await page.waitForFunction(() => !document.querySelector('[aria-busy="true"]'), null, { timeout: 8000 }); } catch { stuck = true; }
        const after = await fingerprint(page);
        const shared = await page.evaluate(() => window.__shared || 0);
        const alive = await page.evaluate(() => !!document.querySelector('#sendBtn,#nx,#nw,#pin,.pinpad')).catch(() => false);
        return { ok: true, before, mid, after, clickErr, stuck, shared, alive, ev, ms: Date.now() - t0, next: await controls(page), fpNow: after };
      });
      if (!res.ok) { add('warn', 'probe-failed', names.concat(label), res.why); continue; }
      const where = names.concat(label);
      if (res.clickErr) { add('error', 'not-clickable', where, res.clickErr.slice(0, 200)); continue; }
      if (res.ev.errors.length) add('error', 'js-error-on-click', where, res.ev.errors.join(' || ').slice(0, 300));
      if (res.stuck) add('error', 'stuck-busy', where, 'aria-busy still set after 8s');
      const changed = res.before !== res.mid || res.before !== res.after || res.ev.dialogs.length || res.ev.popups || res.ev.downloads || res.shared;
      if (!changed && !['text', 'password', 'number', 'search', 'tel', 'url'].includes(c.type) && c.tag !== 'select') add('dead', 'no-visible-effect', where, '');
      if (danger && !res.ev.dialogs.length && res.before !== res.after) add('safety', 'destructive-without-confirm', where, 'changed state with no confirm dialog');
      // descend when the click opened/changed a layer
      if (changed && !danger && path.length < DEPTH && res.before !== res.after) await explore(path.concat(step), names.concat(label));
    }
  }
  await explore([], []);
  report.finished = new Date().toISOString();
  fs.writeFileSync(OUT, JSON.stringify(report, null, 1));
  const by = {}; report.findings.forEach((f) => (by[f.kind] = (by[f.kind] || 0) + 1));
  console.log('\nvisited', report.visited, 'findings', report.findings.length, by);
  await browser.close();
})();
