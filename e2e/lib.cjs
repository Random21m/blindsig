// Shared helpers for the browser end-to-end tests. Needs: a static server on APP (docs/),
// and a Cashu mint (nutshell, FakeWallet) on MINT.
const { chromium } = require('playwright');
const APP = process.env.APP || 'http://localhost:8099/';
const MINT = process.env.MINT || 'http://127.0.0.1:3338';
const SHOTS = process.env.SHOTS || '/tmp';
async function launch(opts = {}) {
  const browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, permissions: ['clipboard-read', 'clipboard-write'], ...opts });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push('PAGEERROR ' + e.message));
  page.on('console', (m) => { if (m.type() === 'error' && !/ERR_TUNNEL|ERR_NAME|Failed to load resource/.test(m.text())) errors.push('CONSOLE ' + m.text()); });
  return { browser, ctx, page, errors };
}
let n = 0;
const shot = (page, name) => page.screenshot({ path: `${SHOTS}/${String(++n).padStart(2, '0')}-${name}.png` });
module.exports = { launch, shot, APP, MINT };

// ---- app-level helpers ----
async function onboard(page, mint = MINT) {
  await page.goto(APP); await page.waitForSelector('#nx');
  for (let i = 0; i < 8 && await page.$('#nx'); i++) { await page.click('#nx'); await page.waitForTimeout(100); }
  await page.click('#nw'); await page.check('#ok', { force: true }); await page.click('#go');
  await page.fill('#mu', mint); await page.click('#ab'); await page.waitForSelector('#fin', { timeout: 20000 });
  await page.click('#fin'); await page.waitForSelector('#sheet', { state: 'hidden', timeout: 10000 });
}
// type an amount whether the app uses the on-screen keypad (readonly input) or a normal field
async function amount(page, id, v) {
  const ro = await page.$eval('#' + id, (e) => e.readOnly);
  if (!ro) return page.fill('#' + id, String(v));
  for (const ch of String(v)) await page.click(`.kp[data-for="${id}"] button[data-k="${ch}"]`);
}
const toastText = (page) => page.$$eval('.toast, #toast, [role=status]', (els) => els.map((e) => e.textContent.trim()).filter(Boolean).join(' | ')).catch(() => '');
const balanceText = (page) => page.$eval('#bal, .bal', (e) => e.textContent.trim()).catch(() => null);
Object.assign(module.exports, { onboard, amount, toastText, balanceText });
