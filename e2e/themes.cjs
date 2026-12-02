// every theme button applies its exact brand colour, persists across reload, and old saved themes migrate
const L = require('./lib.cjs');
const WANT = { green: '#5DB075', bitcoin: '#FF9900', nuts: '#B37436', sky: '#027DFF', zap: '#FFCC00', gray: '#5F6368' };
const LABEL = { green: 'Default', bitcoin: 'Bitcoin', nuts: 'Nuts', sky: 'Sky', zap: 'Zap', gray: 'Gray' };

async function setLegacyTheme(page, theme) {
  await page.evaluate(async (theme) => {
    const db = await new Promise((r) => { const q = indexedDB.open('blindsig'); q.onsuccess = () => r(q.result); });
    const sn = db.objectStoreNames[0];
    const tx = db.transaction(sn, 'readwrite');
    const st = tx.objectStore(sn);
    const keys = await new Promise((r) => { const q = st.getAllKeys(); q.onsuccess = () => r(q.result); });
    for (const k of keys) {
      const v = await new Promise((r) => { const q = st.get(k); q.onsuccess = () => r(q.result); });
      const o = typeof v === 'string' ? JSON.parse(v) : v;
      if (o && o.settings) { o.settings.theme = theme; st.put(typeof v === 'string' ? JSON.stringify(o) : o, k); }
    }
    await new Promise((r) => { tx.oncomplete = r; });
  }, theme);
}

(async () => {
  const { browser, page, errors } = await L.launch();
  let bad = 0;
  const chk = (c, m) => { console.log(c ? 'PASS' : 'FAIL', m); if (!c) bad++; };
  await L.onboard(page);
  const cs = () => page.evaluate(() => ({ ac: getComputedStyle(document.documentElement).getPropertyValue('--ac').trim().toLowerCase(), acc: document.documentElement.dataset.accent }));
  for (const k of Object.keys(WANT)) {
    await page.click('#setBtn');
    await page.click('#sheet button:has-text("Appearance")');
    await page.click(`button.th[data-th="${k}"]`);
    await page.waitForTimeout(300);
    const got = await cs();
    chk(got.acc === k && got.ac === WANT[k].toLowerCase(), `${LABEL[k]}: accent=${got.acc} --ac=${got.ac}`);
    chk((await page.$eval(`button.th[data-th="${k}"]`, (e) => e.textContent.trim())) === LABEL[k], `${LABEL[k]}: label`);
    await page.screenshot({ path: `${process.env.SHOTS || '/tmp'}/theme-${k}.png` });
    await page.keyboard.press('Escape');
    await page.waitForTimeout(300);
    await page.reload();
    await page.waitForSelector('#sendBtn');
    await page.waitForTimeout(300);
    chk((await cs()).acc === k, `${LABEL[k]}: survives reload`);
  }
  for (const [old, want] of [['white', 'green'], ['amber', 'zap'], ['orange', 'nuts'], ['bogus', 'green']]) {
    await setLegacyTheme(page, old);
    await page.reload();
    await page.waitForSelector('#sendBtn');
    await page.waitForTimeout(300);
    const got = (await cs()).acc;
    chk(got === want, `legacy "${old}" -> ${want} (got ${got})`);
  }
  await page.evaluate(() => { document.querySelector('#bkWarn').hidden = false; });
  const hit = await page.$eval('#bkHow', (e) => { const a = getComputedStyle(e, '::after'); return e.getBoundingClientRect().height - parseFloat(a.top) - parseFloat(a.bottom); });
  chk(hit >= 44, `Make a backup hit height ${hit}`);
  chk(!errors.length, 'no JS errors ' + errors.join('|'));
  await browser.close();
  process.exit(bad ? 1 : 0);
})();
