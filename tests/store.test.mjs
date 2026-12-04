import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ls, idb } from './_env.mjs';

const St = await import('../src/store.js');
const { S, KEY } = St;
await St.initStore();
const saved = () => JSON.parse(idb.data.get('state') ?? ls.data.get(KEY) ?? 'null');

test('normalize repairs wrong shapes from a backup or old state', () => {
  const s = St.normalize({ mnemonic: 'x', counters: null, proofs: [], history: {}, mints: 'no', p2pk: null, price: 3, settings: null, unit: 7 });
  assert.deepEqual(s.counters, {});
  assert.deepEqual(s.proofs, {});
  assert.deepEqual(s.history, []);
  assert.deepEqual(s.mints, []);
  assert.deepEqual(s.p2pk, []);
  assert.deepEqual(s.price, {});
  assert.equal(s.unit, 'sat');
  assert.equal(s.settings.theme, 'green');
  assert.equal(s.mnemonic, 'x');
});
test('normalize drops counters that are not whole numbers, keeps good ones', () => {
  const s = St.normalize({ counters: { a: 5, b: -1, c: '7', d: 1.5, e: 0 }, proofs: { 'https://m|sat': 'junk', 'https://n|sat': [] } });
  assert.deepEqual(s.counters, { a: 5, e: 0 });
  assert.deepEqual(s.proofs, { 'https://m|sat': [], 'https://n|sat': [] });
});
test('normalize survives non-objects', () => {
  for (const x of [null, undefined, 5, 'str', []]) assert.deepEqual(St.normalize(x).mints, []);
});
test('normalize strips prototype-polluting keys and sanitizes invalid backup settings', () => {
  const raw = JSON.parse('{"__proto__":{"polluted":1},"unit":"bad|unit","settings":{"__proto__":{"polluted":2},"fiatCur":"USD/../evil","auditorUrl":"javascript:alert(1)","auditorApi":"http://evil.example"}}');
  const s = St.normalize(raw);
  assert.equal(({}).polluted, undefined);
  assert.equal(Object.getPrototypeOf(s), Object.prototype);
  assert.equal(s.unit, 'sat');
  assert.equal(s.settings.fiatCur, 'USD');
  assert.equal(s.settings.auditorUrl, St.DEFAULT_SETTINGS.auditorUrl);
  assert.equal(s.settings.auditorApi, St.DEFAULT_SETTINGS.auditorApi);
});

test('normUrl', () => {
  assert.equal(St.normUrl('mint.example.com/'), 'https://mint.example.com');
  assert.equal(St.normUrl('http://mint.example.com/Bitcoin//'), 'https://mint.example.com/Bitcoin');
  assert.equal(St.normUrl('http://localhost:3338'), 'http://localhost:3338');
  assert.equal(St.normUrl('https://user:pw@mint.example.com/?a=1#frag'), 'https://mint.example.com');
  assert.equal(St.normUrl('http://abc.onion/x'), 'http://abc.onion/x');
});
test('toBase and fmt', () => {
  assert.equal(St.toBase('1,234', 'sat'), 1234);
  assert.equal(St.toBase('12.50', 'usd'), 1250);
  assert.equal(St.toBase('12,50', 'usd'), 1250); // comma-decimal keyboards
  assert.equal(St.toBase('-5', 'sat'), 5);
  assert.equal(St.toBase('abc', 'sat'), 0);
  assert.equal(St.toBase('1,234.50', 'usd'), 123450); // thousands comma, decimal point
  assert.equal(St.toBase('1.234,50', 'usd'), 123450); // thousands point, decimal comma
  assert.equal(St.toBase('1,234', 'usd'), 123400);
  assert.equal(St.toBase('1e3', 'sat'), 0); // not an amount
  assert.equal(St.toBase('1.5', 'sat'), 0); // a fraction of a sat is refused, not rounded up
  assert.equal(St.fmt(1250, 'usd'), '$12.50');
  assert.equal(St.fmt(1234, 'msat'), '1,234 msat');
});
test('b64 round trip on a large buffer', () => {
  const u = new Uint8Array(100000).map((_, i) => i % 251);
  assert.deepEqual(St.unb64(St.b64(u)), u);
});

test('changes made in one tick are saved in one write', async () => {
  await St.flushSave();
  const rev0 = saved()?.rev || 0;
  S.proofs['https://m|sat'] = []; St.save();
  S.history.unshift({ id: 'h1', kind: 'ecash-out', token: 'tok' }); St.save();
  await St.flushSave();
  const st = saved();
  assert.equal(st.rev, rev0 + 1, 'exactly one write');
  assert.equal(st.history[0].id, 'h1');
});

test('a write that lands nowhere keeps the older IndexedDB copy, then retries', async () => {
  S.marker = 'before'; await St.flushSave(true);
  assert.equal(saved().marker, 'before');
  idb.failPut = true; ls.fail = true;
  const err = console.error; console.error = () => {};
  S.marker = 'after'; await St.flushSave(true);
  console.error = err;
  assert.ok(idb.data.has('state'), 'the last good copy is still there');
  assert.equal(JSON.parse(idb.data.get('state')).marker, 'before');
  idb.failPut = false; ls.fail = false;
  await St.flushSave(true);
  assert.equal(saved().marker, 'after');
});
test('IndexedDB failing alone falls back to localStorage and clears the stale copy', async () => {
  idb.failPut = true;
  S.marker = 'ls'; await St.flushSave(true);
  idb.failPut = false;
  assert.equal(idb.data.has('state'), false);
  assert.equal(JSON.parse(ls.data.get(KEY)).marker, 'ls');
  await St.flushSave(true);
  assert.equal(JSON.parse(idb.data.get('state')).marker, 'ls');
  assert.equal(ls.data.has(KEY), false);
});

test('proof helpers: addProofs ignores duplicates', () => {
  const p = (secret, amount) => ({ id: '00ad268c4d1f5826', amount, secret, C: '02'.padEnd(66, 'a') });
  St.setProofs('https://m', [p('a', 1), p('b', 2)], 'sat');
  St.addProofs('https://m', [p('b', 2), p('c', 4)], 'sat');
  assert.equal(St.bal('https://m', 'sat'), 7);
  assert.equal(St.getProofs('https://m', 'sat').length, 3);
});

test('PIN: state is sealed, checkPin works, unlock never switches an open wallet', async () => {
  S.mnemonic = 'secret words'; S.nostr = { nsec: 'deadbeef' };
  await St.setPin('123456');
  const raw = idb.data.get('state');
  assert.equal(JSON.parse(raw).enc, 1);
  assert.ok(!raw.includes('secret words') && !raw.includes('deadbeef'), 'seed and nostr key are not readable on disk');
  assert.equal(ls.data.has(KEY), false, 'no plaintext copy left in localStorage');
  assert.ok(await St.checkPin('123456'));
  assert.equal(await St.checkPin('000000'), null);
  await St.setDecoy('654321', St.freshState());
  assert.equal(await St.unlock('654321'), false, 'the decoy PIN does not take over the open real wallet');
  assert.equal(St.inDecoy(), false);
  assert.equal(await St.unlock('123456'), true);
  S.marker = 'still-main'; await St.flushSave(true);
  const env = JSON.parse(idb.data.get('state'));
  assert.ok(env.ct && env.iv && env.alt?.ct, 'both wallets are still sealed on disk');
  await St.clearPin();
  assert.equal(saved().marker, 'still-main');
});

test('backup round trip and wrong password', async () => {
  S.mnemonic = 'abandon ability'; S.mints = [];
  const file = await St.encryptBackup('pw');
  const { state } = await St.decryptBackup(file, 'pw');
  assert.equal(state.mnemonic, 'abandon ability');
  await assert.rejects(St.decryptBackup(file, 'nope'), /wrong-password/);
  await assert.rejects(St.decryptBackup('{"x":1}', 'pw'), /not-backup/);
  const f = JSON.parse(file); f.iter = 10;
  await assert.rejects(St.decryptBackup(JSON.stringify(f), 'pw'), /damaged/);
});
test('normalize: mint health is on by default, but stays off for someone who had turned the auditor off', () => {
  assert.equal(St.normalize({}).settings.mintRadar, true);
  assert.equal(St.normalize({ settings: { auditor: true } }).settings.mintRadar, true);
  assert.equal(St.normalize({ settings: { auditor: false } }).settings.mintRadar, false);
  assert.equal(St.normalize({ settings: { auditor: false, mintRadar: true } }).settings.mintRadar, true, 'a choice made later is kept');
});
