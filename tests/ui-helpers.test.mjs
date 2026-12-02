import test from 'node:test';
import assert from 'node:assert/strict';
import './_env.mjs';

const intervals = [];
const realSetInterval = globalThis.setInterval;
globalThis.setInterval = (...a) => { const id = realSetInterval(...a); intervals.push(id); return id; };
globalThis.addEventListener ||= () => {};
globalThis.removeEventListener ||= () => {};
globalThis.document ||= { addEventListener() {}, documentElement: { dataset: {}, dir: 'ltr' }, hidden: false };
globalThis.matchMedia ||= () => ({ matches: false });
globalThis.MutationObserver ||= class { observe() {} disconnect() {} };

const { splitStats, vaultLeft, splitGift, giftMemo, isGiftMemo, LNADDR, seasonDesign } = await import('../src/cards-ui.js');
const { valueThen, monthTotals, monthKey, counted, csvCell, fiatMoney } = await import('../src/history-ui.js');
const { mintRowUnit } = await import('../src/mints-ui.js');
const { settingValue, easyPin } = await import('../src/settings-ui.js');

test.after(() => { intervals.forEach(clearInterval); globalThis.setInterval = realSetInterval; });

test('splitStats computes paid counts and totals from linked history entries', () => {
  const history = [
    { id: 'h1', status: 'done' },
    { id: 'h2', status: 'pending' },
    { id: 'h3', status: 'done' },
  ];
  const sp = {
    parts: [
      { name: 'Alice', amount: 1000, hid: 'h1' },
      { name: 'Bob', amount: 1000, hid: 'h2' },
      { name: 'Carol', amount: 1001, hid: 'h3' },
    ],
  };
  const stats = splitStats(sp, history);
  assert.equal(stats.paid, 2);
  assert.equal(stats.n, 3);
  assert.equal(stats.got, 2001);
  assert.equal(stats.want, 3001);
});

test('vaultLeft formats unlocking, hours, and days cleanly', () => {
  const now = 1_700_000_000_000;
  assert.equal(vaultLeft(now - 1000, now), 'unlocking now');
  assert.equal(vaultLeft(now + 3600e3, now), 'in 1 hour');
  assert.equal(vaultLeft(now + 5 * 3600e3, now), 'in 5 hours');
  assert.equal(vaultLeft(now + 10 * 864e5, now), 'in 10 days');
});

test('gift card memo helpers round-trip message and sender and validate LNADDR', () => {
  const m = giftMemo('Happy birthday!', 'Alice');
  assert.equal(isGiftMemo(m), true);
  assert.deepEqual(splitGift(m), { msg: 'Happy birthday!', from: 'Alice' });
  assert.deepEqual(splitGift('🎁 Just sats'), { msg: 'Just sats', from: '' });
  assert.equal(LNADDR.test('satoshi@example.com'), true);
  assert.equal(LNADDR.test('not-an-address'), false);
  assert.equal(seasonDesign(new Date('2026-12-15T00:00:00Z')), 'winter');
  assert.equal(seasonDesign(new Date('2026-06-15T00:00:00Z')), 'classic');
});

test('history helpers compute valueThen, monthTotals, and escape CSV formulas', () => {
  const ts = new Date(2026, 4, 10, 12, 0, 0).getTime();
  const k = monthKey(ts);
  const history = [
    { kind: 'ln-in', status: 'done', amount: 100_000, unit: 'sat', ts, fx: { cur: 'USD', rate: 100_000 } },
    { kind: 'ln-out', status: 'done', amount: 40_000, fee: 100, unit: 'sat', ts, fx: { cur: 'USD', rate: 100_000 } },
    { kind: 'ln-out', status: 'done', amount: 50_000, fee: 50, unit: 'sat', ts, internal: true }, // excluded
    { kind: 'ecash-out', status: 'pending', amount: 25_000, unit: 'sat', ts }, // excluded
  ];
  assert.equal(counted(history[0]), true);
  assert.equal(counted(history[2]), false);
  assert.equal(counted(history[3]), false);

  const v = valueThen(history[0]);
  assert.equal(v.cur, 'USD');
  assert.ok(Math.abs(v.v - 100) < 1e-9);

  const tot = monthTotals(k, history, { fiat: true, fiatCur: 'USD' });
  assert.equal(tot.in, 100_000);
  assert.equal(tot.out, 40_000);
  assert.equal(tot.fees, 100);
  assert.equal(tot.nIn, 1);
  assert.equal(tot.nOut, 1);
  assert.ok(Math.abs(tot.fIn - 100) < 1e-9);
  assert.ok(Math.abs(tot.fOut - 40) < 1e-9);

  assert.equal(csvCell('=cmd|"/C calc"!A0'), `"'=cmd|""/C calc""!A0"`);
  assert.equal(csvCell('  +1+1'), "'  +1+1");
  assert.equal(csvCell('-42.5'), '-42.5');
  assert.equal(csvCell('normal, value'), '"normal, value"');
  assert.ok(fiatMoney(12.34, 'BADCUR').includes('BADCUR'));
});

test('mintRowUnit falls back to a mint’s own first unit instead of sat', () => {
  assert.equal(mintRowUnit({ units: ['tih'] }, 'sat'), 'tih');
  assert.equal(mintRowUnit({ units: ['usd', 'eur'] }, 'sat'), 'usd');
  assert.equal(mintRowUnit({ units: ['sat', 'usd'] }, 'usd'), 'usd');
  assert.equal(mintRowUnit({ units: [] }, 'sat'), 'sat');
  assert.equal(mintRowUnit({}, 'usd'), 'sat');
});

test('settings helpers reject trivial PINs and render escaped setting values', () => {
  assert.equal(easyPin('111111'), true);
  assert.equal(easyPin('123456'), true);
  assert.equal(easyPin('654321'), true);
  assert.equal(easyPin('121212'), true);
  assert.equal(easyPin('482917'), false);

  assert.equal(settingValue('fiat', true), '<span>On</span>');
  assert.equal(settingValue('theme', 'bitcoin'), '<span>Bitcoin</span>');
  assert.equal(settingValue('mintWarn', 0), '<span>Don’t warn me</span>');
  assert.equal(settingValue('auditorUrl', '<b>x</b>'), '<code>&lt;b&gt;x&lt;/b&gt;</code>');
});
