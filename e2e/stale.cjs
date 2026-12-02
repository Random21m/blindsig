// A second copy of a wallet (old backup / two devices) holds proofs the mint already considers spent.
// The app must not strand the user: show a clear message and self-correct the balance.
const { chromium } = require('playwright'); const L = require('./lib.cjs');
(async () => {
  const br = await chromium.launch();
  const mk = async (state) => { const ctx = await br.newContext({ viewport: { width: 390, height: 844 }, permissions: ['clipboard-read', 'clipboard-write'], storageState: state }); const page = await ctx.newPage(); const errs = []; page.on('pageerror', (e) => errs.push(e.message)); return { ctx, page, errs }; };
  const A = await mk(); await L.onboard(A.page); const a = A.page;
  await a.click('#recvBtn'); await a.click('.seg button[data-t="ln"]'); await L.amount(a, 'amt', 5000); await a.click('#inv'); await a.waitForSelector('#dn', { timeout: 20000 }); await a.click('#dn'); await a.waitForTimeout(800);
  const snap = await A.ctx.storageState({ indexedDB: true });
  // original spends 3000 as a token
  await a.click('#sendBtn'); await a.click('.seg button[data-t="ecash"]'); await L.amount(a, 'amt', 3000); await a.click('.pane:not([hidden]) #mk'); await a.waitForSelector('#cp', { timeout: 15000 }); await a.keyboard.press('Escape'); await a.waitForTimeout(500);
  console.log('A balance', await L.balanceText(a));
  const S = await mk(snap); const s = S.page; await s.goto(L.APP); await s.waitForSelector('#sendBtn'); await s.waitForTimeout(2500);
  console.log('stale copy shows', await L.balanceText(s));
  await s.click('#sendBtn'); await s.click('.seg button[data-t="ecash"]'); await L.amount(s, 'amt', 100); await s.click('.pane:not([hidden]) #mk');
  await s.waitForTimeout(4000);
  console.log('first attempt toast:', await s.$eval('#toast', (e) => e.textContent));
  await s.keyboard.press('Escape'); await s.waitForTimeout(500);
  console.log('stale balance now', await L.balanceText(s), '(true balance is 2000 + whatever was unclaimed 3000 token)');
  const tx = () => s.$eval('#toast', (e) => e.textContent).catch(() => '?');
  for (let k = 1; k <= 6; k++) {
    await s.click('#sendBtn'); await s.click('.seg button[data-t="ecash"]'); await L.amount(s, 'amt', 100); await s.click('.pane:not([hidden]) #mk'); await s.waitForTimeout(3500);
    const got = !!(await s.$('#cp')); console.log('attempt', k, 'token?', got, '| toast:', await tx(), '| bal', await L.balanceText(s));
    await s.keyboard.press('Escape'); await s.waitForTimeout(400); if (got) break;
  }
  console.log('uncaught errors:', S.errs, A.errs); await br.close();
})();
