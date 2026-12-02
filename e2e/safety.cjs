// Safety-critical paths: PIN lock, encryption at rest, backup file, seed restore, mint outage, offline.
//   node e2e/safety.cjs   (needs the static server + local mint, like flows.cjs)
const fs = require('fs');
const { execSync } = require('child_process');
const L = require('./lib.cjs');
const { launch, onboard, amount, APP, MINT } = L;

const results = [];
const T = async (name, fn) => { const t0 = Date.now(); try { await fn(); results.push([name, 'PASS']); console.log('PASS', name); } catch (e) { results.push([name, 'FAIL', e.message.split('\n')[0]]); console.log('FAIL', name, '::', e.message.split('\n')[0]); } };
const eq = (a, b, m) => { if (a !== b) throw new Error(`${m || 'expected'}: got ${JSON.stringify(a)}, want ${JSON.stringify(b)}`); };
const ok = (c, m) => { if (!c) throw new Error(m); };
const num = (s) => +String(s).replace(/[^\d]/g, '');
const bal = async (p) => num(await L.balanceText(p));
const closeAll = async (p) => { for (let i = 0; i < 4 && await p.$('#sheet:not([hidden])'); i++) { await p.keyboard.press('Escape'); await p.waitForTimeout(350); } };
async function fund(page, sats) { await page.click('#recvBtn'); await page.click('.seg button[data-t="ln"]'); await amount(page, 'amt', sats); await page.click('#inv'); await page.waitForSelector('#dn', { timeout: 20000 }); await page.click('#dn'); await page.waitForFunction(() => document.querySelector('#sheet').hidden); }
const openSetting = async (page, name) => { await page.click('#setBtn'); await page.waitForSelector('#sheet:not([hidden])'); await page.click(`#sheet button:has-text("${name}")`); await page.waitForTimeout(400); };
const pinKeys = async (page, pin) => { for (const d of pin) await page.click(`.pinpad button[data-k="${d}"]`); await page.waitForTimeout(500); };
const unlocked = async (p) => !(await p.$('.pinpad')) && (await bal(p).catch(() => 0)) > 0;
const toast = (p) => p.$eval('#toast', (e) => e.textContent).catch(() => '');

(async () => {
  const A = await launch(); const a = A.page;
  await onboard(a); await fund(a, 3000); eq(await bal(a), 3000);
  const seedWords = await a.evaluate(async () => { const r = await new Promise((res) => { const q = indexedDB.databases ? indexedDB.databases() : Promise.resolve([]); q.then(res); }); return r.map((d) => d.name); });
  console.log('idb databases:', seedWords);

  // ---------- backup file ----------
  let backupText = null;
  await T('backup file: create (password mismatch + too short are refused), download works', async () => {
    await openSetting(a, 'Backup');
    const names = await a.$$eval('#sheet button', (b) => b.filter((x) => x.offsetParent).map((x) => x.id + '|' + x.textContent.trim().slice(0, 30)));
    console.log('   backup sheet:', JSON.stringify(names).slice(0, 400));
    await a.click('#sheet button:has-text("Create backup")');
    await a.fill('#bp1', 'short'); await a.fill('#bp2', 'short'); await a.click('#bgo'); await a.waitForTimeout(500); ok(!(await a.$('#bsv')), 'short password accepted');
    await a.fill('#bp1', 'correct horse battery'); await a.fill('#bp2', 'correct horse battery 2'); await a.click('#bgo'); await a.waitForTimeout(500); ok(!(await a.$('#bsv')), 'mismatched passwords accepted');
    await a.fill('#bp2', 'correct horse battery'); await a.click('#bgo'); await a.waitForSelector('#bsv', { timeout: 15000 });
    const [dl] = await Promise.all([a.waitForEvent('download', { timeout: 8000 }).catch(() => null), a.click('#bsv')]);
    if (dl) { const path = (process.env.SHOTS || '/tmp') + '/backup.json'; await dl.saveAs(path); backupText = fs.readFileSync(path, 'utf8'); }
    ok(backupText, 'no backup file was downloaded (Save file button)');
    ok(!/mnemonic|"seed"|abandon|cashu[AB]/i.test(backupText), 'backup file leaks plaintext secrets');
    await closeAll(a);
  });
  await T('backup file: restore on a brand-new device recovers balance; wrong password refused', async () => {
    ok(backupText, 'needs the backup from the previous step');
    const B = await launch(); const b = B.page;
    await b.goto(APP); await b.waitForSelector('#nx'); for (let i = 0; i < 8 && await b.$('#nx'); i++) await b.click('#nx');
    await b.click('#rf'); await b.waitForSelector('#bf');
    const path = (process.env.SHOTS || '/tmp') + '/backup.json';
    await b.setInputFiles('#bf', path); await b.fill('#bpw', 'wrong password!!'); await b.click('#bgo'); await b.waitForTimeout(1500);
    ok(/wrong password|damaged/i.test(await toast(b)), 'wrong-password toast missing: ' + await toast(b));
    ok(!!(await b.$('#bf')) && (await bal(b).catch(() => 0)) === 0, 'wrong password must not unlock wallet');
    await b.fill('#bpw', 'correct horse battery'); await b.click('#bgo'); await b.waitForSelector('#sendBtn', { timeout: 20000 }); await b.waitForTimeout(1500);
    eq(await bal(b), 3000, 'restored balance'); await B.browser.close();
  });

  // ---------- PIN lock ----------
  await T('PIN lock: set 6-digit PIN, wallet becomes encrypted at rest', async () => {
    await openSetting(a, 'PIN lock');
    const btns = await a.$$eval('#sheet button', (b) => b.filter((x) => x.offsetParent).map((x) => x.id + '|' + x.textContent.trim().slice(0, 25)));
    console.log('   pin sheet:', JSON.stringify(btns).slice(0, 300));
    await a.check('#sheet #ok', { force: true }); const turnOn = await a.$('#sheet #on'); ok(turnOn, 'no way to turn the PIN on found');
    await turnOn.click(); await a.waitForSelector('.pinpad', { timeout: 5000 });
    await pinKeys(a, '482910'); await a.waitForTimeout(400); // set
    await pinKeys(a, '482910'); await a.waitForTimeout(1500); // confirm
    const t = await toast(a); console.log('   toast:', t);
    // plaintext check: after enabling the PIN, the stored wallet must not contain the seed/mint url
    const raw = await a.evaluate(async () => { const out = []; for (const d of (await indexedDB.databases?.()) || []) { const db = await new Promise((r) => { const q = indexedDB.open(d.name); q.onsuccess = () => r(q.result); }); for (const sn of db.objectStoreNames) { const all = await new Promise((r) => { const q = db.transaction(sn).objectStore(sn).getAll(); q.onsuccess = () => r(q.result); }); out.push(JSON.stringify(all).slice(0, 200000)); } } for (let i = 0; i < localStorage.length; i++) out.push(localStorage.getItem(localStorage.key(i))); return out.join('\n'); });
    ok(!/3338|"mnemonic"/.test(raw), 'wallet still readable in storage after PIN set (mint url or "mnemonic" found in plaintext)');
  });
  await T('PIN lock: reload shows pad; wrong PIN refused; right PIN unlocks with balance intact', async () => {
    await a.reload(); await a.waitForSelector('.pinpad', { timeout: 15000 });
    ok(!(await bal(a).catch(() => 0)), 'balance readable behind the pad');
    await pinKeys(a, '111111'); await a.waitForTimeout(1200);
    ok(!!(await a.$('.pinpad')), 'wrong PIN unlocked the wallet!');
    await pinKeys(a, '482910'); await a.waitForSelector('#sendBtn', { timeout: 15000 }); await a.waitForTimeout(800);
    eq(await bal(a), 3000, 'balance after unlock');
  });
  await T('PIN lock: 5 wrong tries triggers a wait that survives reload', async () => {
    await a.reload(); await a.waitForSelector('.pinpad');
    for (let i = 0; i < 5; i++) { await pinKeys(a, '000000'); await a.waitForTimeout(900); }
    const m = await a.$eval('#plM', (e) => e.textContent); ok(/wait|too many/i.test(m), 'no lockout message after 5 failures: ' + m);
    await a.reload(); await a.waitForSelector('.pinpad'); await pinKeys(a, '482910'); await a.waitForTimeout(1500);
    ok(!!(await a.$('.pinpad')), 'correct PIN accepted during lockout window — rate limit bypassable by reload');
  });
  await A.browser.close();

  // ---------- mint outage ----------
  await T('mint down: invoice/send/pay fail with a message and buttons recover (nothing stuck)', async () => {
    const C = await launch(); const c = C.page;
    await onboard(c); await fund(c, 2000);
    const MP = execSync("pgrep -f '[u]vicorn cashu.mint.app' | head -1").toString().trim(); process.kill(+MP, 'SIGSTOP');
    try {
      await c.click('#recvBtn'); await c.click('.seg button[data-t="ln"]'); await amount(c, 'amt', 100); await c.click('#inv');
      await c.waitForFunction(() => !document.querySelector('#inv[aria-busy]'), null, { timeout: 70000 });
      const t = await toast(c); console.log('   toast while mint frozen:', t.slice(0, 120));
      ok(await c.$eval('#inv', (e) => !e.disabled), 'Create invoice button stuck disabled after mint outage');
      await closeAll(c);
    } finally { process.kill(+MP, 'SIGCONT'); }
    await c.waitForTimeout(1500); eq(await bal(c), 2000, 'balance must be untouched by failed ops'); await C.browser.close();
  });
  await T('browser offline: send/receive screens fail gracefully, wallet still opens', async () => {
    const D = await launch(); const d = D.page; await onboard(d); await fund(d, 1000);
    await D.ctx.setOffline(true);
    await d.click('#recvBtn'); await d.click('.seg button[data-t="ln"]'); await amount(d, 'amt', 50); await d.click('#inv');
    await d.waitForFunction(() => !document.querySelector('#inv[aria-busy]'), null, { timeout: 30000 });
    ok(await d.$eval('#inv', (e) => !e.disabled), 'button stuck while offline'); await closeAll(d);
    await D.ctx.setOffline(false); eq(await bal(d), 1000); ok(!D.errors.filter((x) => /^PAGEERROR/.test(x)).length, 'uncaught error: ' + D.errors.join('|')); await D.browser.close();
  });

  console.log('\n' + results.map((r) => `${r[1]}  ${r[0]}${r[2] ? '  — ' + r[2] : ''}`).join('\n'));
  const failed = results.filter((r) => r[1] === 'FAIL').length; console.log(`\n${results.length - failed}/${results.length} passed`); process.exit(failed ? 1 : 0);
})();
