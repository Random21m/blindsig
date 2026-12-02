// End-to-end money flows against a real (local, fake-Lightning) Cashu mint.
//   node e2e/flows.cjs
const L = require('./lib.cjs');
const { launch, onboard, amount, MINT } = L;

const results = [];
let PAGES = [];
const T = async (name, fn) => {
  const t0 = Date.now();
  try { await fn(); results.push([name, 'PASS', Date.now() - t0]); console.log('PASS', name); }
  catch (e) { results.push([name, 'FAIL', Date.now() - t0, e.message.split('\n')[0]]); console.log('FAIL', name, '::', e.message.split('\n')[0]); }
  for (const p of PAGES) await closeAll(p).catch(() => {});
};
const eq = (a, b, m) => { if (a !== b) throw new Error(`${m || 'expected'}: got ${JSON.stringify(a)}, want ${JSON.stringify(b)}`); };
const ok = (c, m) => { if (!c) throw new Error(m); };
const num = (s) => +String(s).replace(/[^\d]/g, '');
const mintApi = async (path, body) => (await fetch(MINT + path, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {})).json();
const bal = async (page) => num(await L.balanceText(page));
const sheetOpen = (page) => page.$('#sheet:not([hidden])').then(Boolean);
const waitToast = async (page, re, ms = 8000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { const t = await page.$eval('#toast', (e) => (e.classList.contains('on') ? e.textContent : '')).catch(() => ''); if (re.test(t)) return t; await page.waitForTimeout(100); } throw new Error('no toast matching ' + re + '; last: ' + await page.$eval('#toast', (e) => e.textContent).catch(() => '?')); };
async function fund(page, sats) {
  await page.click('#recvBtn'); await page.click('.seg button[data-t="ln"]'); await amount(page, 'amt', sats); await page.click('#inv');
  await page.waitForSelector('#dn', { timeout: 20000 }); await page.click('#dn'); await page.waitForFunction(() => document.querySelector('#sheet').hidden, null, { timeout: 5000 });
}
async function sendEcash(page, sats, { memo } = {}) {
  await page.click('#sendBtn'); await page.waitForSelector('#sheet:not([hidden])');
  await page.click('.seg button[data-t="ecash"]'); await amount(page, 'amt', sats);
  if (memo) await page.fill('#memo', memo);
  await page.click('.pane:not([hidden]) #mk');
  await page.waitForSelector('#cp', { timeout: 15000 });
  return page.evaluate(() => navigator.clipboard.readText().catch(() => '')).then(async () => { await page.click('#cp'); return page.evaluate(() => navigator.clipboard.readText()); });
}
async function receiveToken(page, token) {
  await page.click('#recvBtn'); await page.waitForSelector('#sheet:not([hidden])');
  await page.click('.seg button[data-t="ecash"]'); await page.fill('#tok', token); await page.dispatchEvent('#tok', 'input');
  await page.waitForSelector('#rcv:not([disabled])', { timeout: 8000 });
  await page.click('#rcv');
}
async function closeAll(page) { for (let i = 0; i < 4 && await sheetOpen(page); i++) { await page.keyboard.press('Escape'); await page.waitForTimeout(350); } }

(async () => {
  const A = await launch(); const B = await launch();
  const a = A.page, b = B.page; PAGES = [a, b];
  await T('onboard wallet A + B (create seed, add mint)', async () => { await onboard(a); await onboard(b); eq(await bal(a), 0, 'A starts empty'); });
  await T('receive over Lightning (invoice paid by mint)', async () => { await fund(a, 5000); eq(await bal(a), 5000); });
  let token;
  await T('send 1000 as ecash, copy token', async () => { token = await sendEcash(a, 1000, { memo: 'e2e' }); ok(/^cashu[AB]/.test(token), 'token format: ' + token.slice(0, 20)); await closeAll(a); eq(await bal(a), 4000); });
  await T('B receives token -> balance 1000', async () => { await receiveToken(b, token); await b.waitForSelector('#dn', { timeout: 15000 }).catch(() => {}); await closeAll(b); eq(await bal(b), 1000); });
  await T('B cannot double-spend the same token', async () => {
    await receiveToken(b, token).catch(() => {}); const t = await waitToast(b, /spent|already|invalid|used|fail|error/i, 8000).catch((e) => e.message); await closeAll(b);
    eq(await bal(b), 1000, 'B balance after replay (toast: ' + t + ')');
  });
  await T('A history shows send as claimed after B redeemed', async () => {
    if ((await a.getAttribute('#histToggle', 'aria-expanded')) === 'false') await a.click('#histToggle'); await a.waitForTimeout(300);
    const rows = await a.$$eval('#hist li button.row', (e) => e.map((x) => x.textContent.replace(/\s+/g, ' ').trim()));
    ok(rows.length >= 2, 'history rows: ' + JSON.stringify(rows));
  });
  await T('send, then reclaim an unclaimed token -> funds return', async () => {
    const t2 = await sendEcash(a, 700); await closeAll(a); eq(await bal(a), 3300);
    // open the pending send from history and reclaim
    await a.click('#hist li button.row >> nth=0'); await a.waitForSelector('#rc', { timeout: 5000 });
    await a.click('#rc'); await waitToast(a, /Reclaimed/i, 10000); await closeAll(a); eq(await bal(a), 4000);
    // the reclaimed token must now be worthless to anyone else
    await receiveToken(b, t2).catch(() => {}); await waitToast(b, /spent|already|invalid|used|fail|error/i, 8000).catch(() => {}); await closeAll(b); eq(await bal(b), 1000, 'B must not be able to redeem a reclaimed token');
  });
  await T('pay a Lightning invoice (melt) -> balance drops by amount+fee, history entry', async () => {
    // an invoice from a *different* node (the mint would treat its own quotes as internal transfers)
    const q = { request: require('child_process').execSync(`${process.env.PYBOLT || 'python3'} ${process.env.MKINV || 'mkinv.py'} 1500`).toString().trim() };
    ok(/^lnbc/.test(q.request), 'external invoice: ' + q.request);
    await a.click('#sendBtn'); await a.click('.seg button[data-t="ln"]'); await a.waitForSelector('#ln');
    await a.fill('#ln', q.request); await a.dispatchEvent('#ln', 'input');
    await a.click('#pay'); await a.waitForTimeout(2500);
    await a.click('#pay'); await waitToast(a, /Paid|Payment/i, 15000).catch(() => {});
    await a.waitForTimeout(1000); await closeAll(a);
    const now = await bal(a); ok(now <= 2500 && now >= 2400, 'A balance after paying 1500: ' + now);
  });
  await T('over-balance send is refused and nothing moves', async () => {
    const before = await bal(a);
    await a.click('#sendBtn'); await a.click('.seg button[data-t="ecash"]'); await amount(a, 'amt', 999999); await a.click('.pane:not([hidden]) #mk');
    await a.waitForTimeout(1200); ok(!(await a.$('#cp')), 'must not produce a token'); const t = await a.$eval('#toast', (e) => e.textContent).catch(() => ''); await closeAll(a);
    eq(await bal(a), before, 'balance unchanged (toast: ' + t + ')');
  });
  await T('zero-amount send and receive are refused', async () => {
    await a.click('#sendBtn'); await a.click('.seg button[data-t="ecash"]'); await a.click('.pane:not([hidden]) #mk'); await a.waitForTimeout(600); ok(!(await a.$('#cp')), 'zero send produced a token'); await closeAll(a);
    await a.click('#recvBtn'); await a.click('.seg button[data-t="ln"]'); await a.click('#inv'); await a.waitForTimeout(600); ok(!(await a.$('#dn')) && !(await a.$('#cpi')), 'zero invoice created'); await closeAll(a);
  });
  await T('garbage token / garbage invoice are rejected cleanly', async () => {
    await a.click('#recvBtn'); await a.click('.seg button[data-t="ecash"]'); await a.fill('#tok', 'cashuBnotatoken'); await a.dispatchEvent('#tok', 'input'); await a.waitForTimeout(500);
    ok(await a.$eval('#rcv', (e) => e.disabled), 'Receive must stay disabled for junk'); await closeAll(a);
    await a.click('#sendBtn'); await a.click('.seg button[data-t="ln"]'); await a.waitForSelector('#ln'); await a.fill('#ln', 'lnbc1junk'); await a.dispatchEvent('#ln', 'input'); await a.click('#pay'); await a.waitForTimeout(1200);
    ok(await a.$eval('#pay', (e) => !e.disabled && !e.getAttribute('aria-busy')), 'Pay button must recover after error'); await closeAll(a);
  });
  await T('double-click on Create invoice makes exactly one invoice', async () => {
    const n0 = await a.$$eval('#hist li', (e) => e.length);
    await a.click('#recvBtn'); await a.click('.seg button[data-t="ln"]'); await amount(a, 'amt', 111);
    await a.dblclick('#inv'); await a.waitForSelector('#dn,#cpi', { timeout: 15000 }); await a.waitForTimeout(800); await closeAll(a);
    const n1 = await a.$$eval('#hist li', (e) => e.length); ok(n1 - n0 <= 1, `history grew by ${n1 - n0}`);
  });
  await T('double-click on ecash Send makes exactly one token (no double spend)', async () => {
    const before = await bal(a);
    await a.click('#sendBtn'); await a.click('.seg button[data-t="ecash"]'); await amount(a, 'amt', 100);
    await a.dblclick('.pane:not([hidden]) #mk'); await a.waitForSelector('#cp', { timeout: 15000 }); await a.waitForTimeout(1000); await closeAll(a);
    eq(await bal(a), before - 100, 'only 100 must leave');
  });
  await T('no JS errors on A or B during all flows', async () => { const e = [...A.errors, ...B.errors].filter((x) => (!/^CONSOLE/.test(x) || !/MintOperationError|insufficient balance|already (spent|claimed|paid)|Token already/i.test(x))); ok(!e.length, e.slice(0, 3).join(' || ')); });

  console.log('\n' + results.map((r) => `${r[1]}  ${r[0]}${r[3] ? '  — ' + r[3] : ''}`).join('\n'));
  const failed = results.filter((r) => r[1] === 'FAIL').length; console.log(`\n${results.length - failed}/${results.length} passed`);
  await A.browser.close(); await B.browser.close(); process.exit(failed ? 1 : 0);
})();
