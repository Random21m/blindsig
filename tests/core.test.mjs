import { test } from 'node:test';
import assert from 'node:assert/strict';
import './_env.mjs';
import { MintOperationError, getEncodedToken } from '@cashu/cashu-ts';

const St = await import('../src/store.js');
const { S } = St;
await St.initStore();
const C = await import('../src/core.js');

const MINT = 'https://mint.example.com', KS = '00ad268c4d1f5826';
const proof = (secret, amount = 1) => ({ id: KS, amount, secret, C: '02' + 'ab'.repeat(32) });
const used = (start, count) => ({ keysetId: KS, start, count, next: start + count });
// stands in for a cashu-ts Wallet: `signed` is what the mint would hand back from NUT-09 restore
const fakeWallet = ({ signed = [], spent = [], fail = false } = {}) => ({
  calls: [],
  async restore(start, count, opts) { this.calls.push([start, count, opts.keysetId]); if (fail) throw new Error('offline'); return { proofs: signed }; },
  async groupProofsByState(ps) { const sp = new Set(spent); return { unspent: ps.filter((p) => !sp.has(p.secret)), pending: [], spent: ps.filter((p) => sp.has(p.secret)) }; },
});
const reset = () => { S.recover = []; S.proofs = {}; S.history = []; };

test('withProofLock runs one at a time per mint and unit, and survives a failure', async () => {
  const log = [];
  const slow = (n, ms, fail) => C.withProofLock('u', 'sat', async () => { log.push('in' + n); await new Promise((r) => setTimeout(r, ms)); log.push('out' + n); if (fail) throw new Error('x'); return n; });
  const [a, b, c] = await Promise.allSettled([slow(1, 20, true), slow(2, 5), slow(3, 1)]);
  assert.deepEqual(log, ['in1', 'out1', 'in2', 'out2', 'in3', 'out3']);
  assert.equal(a.status, 'rejected'); assert.equal(b.value, 2); assert.equal(c.value, 3);
});

test('counters: reserve hands out each number once and is on disk before it returns', async () => {
  S.counters = {};
  assert.deepEqual(await C.counterSource.reserve(KS, 3), { start: 0, count: 3 });
  const onDisk = JSON.parse(globalThis.localStorage.getItem(St.KEY) ?? (await import('./_env.mjs')).idb.data.get('state'));
  assert.equal(onDisk.counters[KS], 3);
  assert.deepEqual(await C.counterSource.reserve(KS, 2), { start: 3, count: 2 });
  assert.deepEqual(await C.counterSource.reserve(KS, 0), { start: 5, count: 0 });
  await assert.rejects(C.counterSource.reserveAt(KS, 4, 2), /already used/);
  await C.counterSource.reserveAt(KS, 10, 2);
  await C.counterSource.advanceToAtLeast(KS, 5);
  assert.equal(S.counters[KS], 12);
});

test('output note: removed when the answer arrives', async () => {
  reset();
  const note = C.outputNote(MINT, 'sat');
  const r = await note.run(async (cb) => { cb(used(0, 4)); assert.equal(S.recover.length, 1); return 'ok'; });
  assert.equal(r, 'ok');
  note.done();
  assert.equal(S.recover.length, 0);
});
test('output note: removed when the mint refuses, kept when the answer is lost', async () => {
  reset();
  const a = C.outputNote(MINT, 'sat');
  await assert.rejects(a.run(async (cb) => { cb(used(0, 2)); throw new MintOperationError(11001, 'Token already spent'); }));
  assert.equal(S.recover.length, 0);
  const b = C.outputNote(MINT, 'sat');
  await assert.rejects(b.run(async (cb) => { cb(used(2, 3)); throw new Error('timeout'); }));
  assert.equal(S.recover.length, 1);
  assert.deepEqual({ ...S.recover[0], ts: 0 }, { mint: MINT, unit: 'sat', id: KS, start: 2, count: 3, ts: 0 });
});
test('output note: done() finds its entry after the state object was reloaded', async () => {
  reset();
  const note = C.outputNote(MINT, 'sat');
  await note.run(async (cb) => cb(used(7, 1)));
  S.recover = JSON.parse(JSON.stringify(S.recover));
  note.done();
  assert.equal(S.recover.length, 0);
});

test('recoverOutputs: fetches signed outputs of a lost answer, only the unspent ones, once', async () => {
  reset();
  St.setProofs(MINT, [proof('held')], 'sat');
  const note = C.outputNote(MINT, 'sat');
  await assert.rejects(note.run(async (cb) => { cb(used(5, 3)); throw new Error('timeout'); }));
  const w = fakeWallet({ signed: [proof('held'), proof('new1', 2), proof('gone', 4)], spent: ['gone'] });
  const got = await C.recoverOutputs(async () => w);
  assert.equal(got, 2);
  assert.deepEqual(w.calls, [[5, 3, KS]]);
  assert.deepEqual(St.getProofs(MINT, 'sat').map((p) => p.secret).sort(), ['held', 'new1']);
  assert.equal(S.recover.length, 0);
  assert.equal(await C.recoverOutputs(async () => { throw new Error('must not be called'); }), 0);
});
test('recoverOutputs: leaves a request that is still running alone', async () => {
  reset();
  const note = C.outputNote(MINT, 'sat');
  let release; const gate = new Promise((r) => { release = r; });
  const running = note.run(async (cb) => { cb(used(0, 2)); await gate; return 1; });
  await new Promise((r) => setTimeout(r, 5));
  const w = fakeWallet({ signed: [proof('send-part')] });
  assert.equal(await C.recoverOutputs(async () => w), 0);
  assert.equal(w.calls.length, 0, 'the mint is not even asked');
  release(); await running; note.done();
  assert.equal(St.getProofs(MINT, 'sat').length, 0);
});
test('recoverOutputs: keeps the note while the mint is unreachable or the request is recent', async () => {
  reset();
  S.recover = [{ mint: MINT, unit: 'sat', id: KS, start: 0, count: 2, ts: Date.now() }];
  const warn = console.warn; console.warn = () => {};
  await C.recoverOutputs(async () => fakeWallet({ fail: true }));
  console.warn = warn;
  assert.equal(S.recover.length, 1);
  await C.recoverOutputs(async () => fakeWallet());
  assert.equal(S.recover.length, 1, 'nothing signed yet, but the request is recent');
  S.recover[0].ts = Date.now() - 16 * 60e3;
  await C.recoverOutputs(async () => fakeWallet());
  assert.equal(S.recover.length, 0, 'nothing signed after a quarter of an hour: forgotten');
});

test('sendEcash: 0 or null return time means none; a negative one is still refused', async () => {
  reset(); S.active = 'http://127.0.0.1:1'; S.unit = 'sat';
  await assert.rejects(C.sendEcash(5, { returnAfter: -1 }), /lock return time/);
  for (const returnAfter of [0, null, undefined]) {
    await assert.rejects(C.sendEcash(5, { returnAfter }), (e) => !/lock return time/.test(e.message));
  }
  await assert.rejects(C.sendEcash(5, { hash: 'ab'.repeat(32), returnAfter: 0, mint: MINT }), /doesn’t support|comes back/);
});
test('sendEcash and createInvoice refuse amounts that are not positive whole numbers', async () => {
  for (const a of [0, -1, 1.5, NaN, '5', Infinity]) {
    await assert.rejects(C.sendEcash(a), /invalid amount/);
    await assert.rejects(C.createInvoice(a, MINT, 'sat'), /invalid amount/);
  }
});

test('okUnit', () => {
  for (const u of ['sat', 'msat', 'usd', 'EUR', 'auth', 'x_y-1']) assert.ok(C.okUnit(u), u);
  for (const u of ['', 'a|b', '<b>', 'a b', 'x'.repeat(17), null, 5, {}]) assert.equal(C.okUnit(u), false);
});

test('history: "value then" only from a fresh price', async () => {
  reset(); S.settings.fiat = true; S.settings.fiatCur = 'USD'; S.price = { USD: 50000 };
  assert.equal(C.H({ kind: 'x', unit: 'sat' }).fx, undefined, 'a saved price of unknown age is not used');
  const f = globalThis.fetch;
  globalThis.fetch = async () => ({ json: async () => ({ data: { amount: 'oops' } }) });
  assert.equal(await C.loadPrice(), false);
  assert.ok(C.priceAge() > 1e9, 'a reply without a price does not count as a fresh price');
  globalThis.fetch = async () => ({ json: async () => ({ data: { amount: '60000.5' } }) });
  assert.equal(await C.loadPrice(), true);
  globalThis.fetch = f;
  assert.deepEqual(C.H({ kind: 'x', unit: 'sat' }).fx, { cur: 'USD', rate: 60000.5 });
  assert.equal(C.H({ kind: 'x', unit: 'usd' }).fx, undefined);
});

test('tokens: parse, prefixes, emoji round trip', () => {
  const token = getEncodedToken({ mint: MINT + '/', unit: 'sat', memo: 'hi', proofs: [proof('s1', 2), proof('s2', 8)] });
  const t = C.parseToken('  cashu:' + token + ' ');
  assert.equal(t.mint, MINT); assert.equal(t.unit, 'sat'); assert.equal(t.amount, 10); assert.equal(t.memo, 'hi'); assert.equal(t.str, token);
  assert.equal(C.parseToken('web+cashu://' + token).amount, 10);
  const emoji = C.encodeEmoji(token);
  assert.ok(C.hasEmojiToken(emoji));
  assert.equal(C.decodeEmoji('look: ' + emoji + ' thanks'), token);
  assert.equal(C.parseToken(emoji).amount, 10);
  assert.throws(() => C.parseToken('cashuAnotatoken'));
});

test('parseBitcoin', () => {
  const a = 'bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq';
  assert.deepEqual(C.parseBitcoin(a), { address: a, sats: 0 });
  assert.equal(C.parseBitcoin(`bitcoin:${a.toUpperCase()}?amount=0.00012345`).sats, 12345);
  assert.equal(C.parseBitcoin(`bitcoin:${a}?amount=1e3`), null);
  assert.equal(C.parseBitcoin(`bitcoin:${a}?amount=-1`), null);
  assert.equal(C.parseBitcoin(`bitcoin:${a}?amount=22000000`), null);
  assert.equal(C.parseBitcoin('bitcoin:?lightning=lnbc1xyz').lightning, 'lnbc1xyz');
  assert.equal(C.parseBitcoin('hello'), null);
});

test('htlc codes and pubkeys', () => {
  assert.match(C.newHtlcCode(), /^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/);
  assert.equal(C.htlcPreimage('abcd-efgh-ijkl'), C.htlcPreimage(' ABCDEFGH1JK1 '));
  assert.equal(C.htlcPreimage('AB'.repeat(32)), 'ab'.repeat(32));
  assert.equal(C.parsePubkey('AB'.repeat(32)), '02' + 'ab'.repeat(32));
  assert.throws(() => C.parsePubkey('04' + 'ab'.repeat(32)));
  assert.ok(C.isInvoice('lnbc10n1p') && !C.isInvoice('lnurl1dp68'));
  assert.ok(C.isLnurl('lnurl1dp68gurn8ghj7') && C.isAddress('a.b+c@example.com') && !C.isAddress('a@b'));
});
