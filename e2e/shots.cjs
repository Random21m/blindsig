// regenerate the README theme screenshots from a funded wallet on the local test mint
const L = require('./lib.cjs');
const OUT = process.argv[2];
(async () => {
  const { browser, page } = await L.launch({ deviceScaleFactor: 2 });
  await L.onboard(page);
  await page.click('#recvBtn');
  await page.click('.seg button[data-t="ln"]');
  await L.amount(page, 'amt', 21000);
  await page.click('#inv');
  await page.waitForSelector('#dn', { timeout: 20000 });
  await page.click('#dn');
  await page.waitForTimeout(800);
  await page.click('#bkWarnX').catch(() => {});
  for (const k of ['green', 'bitcoin', 'nuts', 'sky', 'zap', 'gray']) {
    await page.click('#setBtn');
    await page.click('#sheet button:has-text("Appearance")');
    await page.click(`button.th[data-th="${k}"]`);
    await page.waitForTimeout(300);
    if (k === 'green') await page.screenshot({ path: `${OUT}/appearance.png` });
    await page.keyboard.press('Escape');
    await page.mouse.move(0, 0);
    await page.waitForTimeout(700);
    const c = await page.$eval('#sendBtn', (e) => { const s = getComputedStyle(e); return [s.color, s.backgroundColor, s.backgroundImage.slice(0, 80), s.opacity]; });
    console.log(k, JSON.stringify(c));
    await page.screenshot({ path: `${OUT}/home-${k}.png` });
  }
  await browser.close();
})();
