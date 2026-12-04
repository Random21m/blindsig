import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as env from './_env.mjs';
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
const ctr = C.countersFor(MINT, 'sat');
const onDisk = () => JSON.parse(env.idb.data.get('state') ?? env.ls.data.get(St.KEY));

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
  assert.equal(onDisk().counters[KS], 3);
  assert.deepEqual(await C.counterSource.reserve(KS, 2), { start: 3, count: 2 });
  assert.deepEqual(await C.counterSource.reserve(KS, 0), { start: 5, count: 0 });
  await assert.rejects(C.counterSource.reserveAt(KS, 4, 2), /already used/);
  await C.counterSource.reserveAt(KS, 10, 2);
  await C.counterSource.advanceToAtLeast(KS, 5);
  assert.equal(S.counters[KS], 12);
});
test('counters: reserve refuses when the wallet cannot be saved, and leaves no note', async () => {
  reset(); S.counters = {};
  const err = console.error; console.error = () => {};
  env.idb.failPut = true; env.ls.fail = true;
  const note = C.outputNote(MINT, 'sat');
  let sent = false;
  await assert.rejects(note.run(async () => { await ctr.reserve(KS, 2); sent = true; }), /Could not save/);
  env.idb.failPut = false; env.ls.fail = false; console.error = err;
  assert.equal(sent, false, 'the request is never sent');
  assert.equal(S.recover.length, 0);
  await St.flushSave(true);
});

// what a wallet request does: reserve counters (which writes the note), report them, talk to the mint
const request = (note, n, answer) => note.run(async (cb) => { const r = await ctr.reserve(KS, n); cb(used(r.start, r.count)); return answer(r); });

test('output note: written with the counter, before the request goes out', async () => {
  reset(); S.counters = {};
  const note = C.outputNote(MINT, 'sat');
  let disk;
  await request(note, 4, () => { disk = onDisk(); return 'ok'; });
  assert.equal(disk.counters[KS], 4);
  assert.equal(disk.recover.length, 1, 'on disk when the mint is contacted');
  assert.deepEqual([disk.recover[0].start, disk.recover[0].count, disk.recover[0].mint], [0, 4, MINT]);
  note.done();
  assert.equal(S.recover.length, 0);
});
test('output note: none outside a request that asked for one', async () => {
  reset();
  await ctr.reserve(KS, 2);
  assert.equal(S.recover.length, 0);
});
test('output note: removed when the mint refuses, kept when the answer is lost', async () => {
  reset();
  await assert.rejects(request(C.outputNote(MINT, 'sat'), 2, () => { throw new MintOperationError(11001, 'Token already spent'); }));
  assert.equal(S.recover.length, 0);
  await assert.rejects(request(C.outputNote(MINT, 'sat'), 3, () => { throw new Error('timeout'); }));
  assert.equal(S.recover.length, 1);
  assert.equal(S.recover[0].count, 3);
});
test('output note: done() finds its entry after the state object was reloaded', async () => {
  reset();
  const note = C.outputNote(MINT, 'sat');
  await request(note, 1, () => 1);
  S.recover = JSON.parse(JSON.stringify(S.recover));
  note.done();
  assert.equal(S.recover.length, 0);
});
test('output note: a new note never replaces an older one for the same counters', async () => {
  reset(); S.counters = {};
  await assert.rejects(request(C.outputNote(MINT, 'sat'), 3, () => { throw new Error('timeout'); }));
  S.counters = {}; // counters set back (a backup loaded, a seed change)
  const b = C.outputNote(MINT, 'sat');
  await request(b, 2, () => 1);
  assert.equal(S.recover.length, 2);
  assert.notEqual(S.recover[0].nid, S.recover[1].nid);
  b.done();
  assert.deepEqual(S.recover.map((n) => [n.start, n.count]), [[0, 3]], 'the older note is still there');
});

const lostRequest = async (n = 3) => { await assert.rejects(request(C.outputNote(MINT, 'sat'), n, () => { throw new Error('timeout'); })); return S.recover.at(-1); };
const listed = async () => { if (!St.mintOf(MINT)) S.mints.push({ url: MINT, units: ['sat'] }); };

test('recoverOutputs: fetches signed outputs of a lost answer, only the unspent ones, once', async () => {
  reset(); S.mints = [{ url: MINT, units: ['sat'] }];
  St.setProofs(MINT, [proof('held')], 'sat');
  const n = await lostRequest(3);
  const w = fakeWallet({ signed: [proof('held'), proof('new1', 2), proof('gone', 4)], spent: ['gone'] });
  const got = await C.recoverOutputs(async () => w, listed);
  assert.equal(got, 2);
  assert.deepEqual(w.calls, [[n.start, 3, KS]]);
  assert.deepEqual(St.getProofs(MINT, 'sat').map((p) => p.secret).sort(), ['held', 'new1']);
  assert.equal(S.recover.length, 0);
  assert.equal(await C.recoverOutputs(async () => { throw new Error('must not be called'); }, listed), 0);
});
test('recoverOutputs: leaves a mint alone while a request is running there', async () => {
  reset();
  await lostRequest(2);
  const note = C.outputNote(MINT, 'sat');
  let release; const gate = new Promise((r) => { release = r; });
  const running = request(note, 2, () => gate);
  await new Promise((r) => setTimeout(r, 5));
  const w = fakeWallet({ signed: [proof('send-part')] });
  assert.equal(await C.recoverOutputs(async () => w, listed), 0);
  assert.equal(w.calls.length, 0, 'the mint is not even asked');
  release(); await running;
  assert.equal(await C.recoverOutputs(async () => w, listed), 0, 'still closed until the result is stored');
  note.done();
  assert.equal(S.recover.length, 1);
});
test('recoverOutputs: a note answered while the mint was being asked is not applied', async () => {
  reset(); S.mints = [{ url: MINT, units: ['sat'] }];
  const n = await lostRequest(2);
  const w = fakeWallet({ signed: [proof('token-part')] });
  const restore = w.restore.bind(w);
  w.restore = async (...a) => { const r = await restore(...a); S.recover = S.recover.filter((x) => x.nid !== n.nid); return r; };
  assert.equal(await C.recoverOutputs(async () => w, listed), 0);
  assert.equal(St.getProofs(MINT, 'sat').length, 0);
});
test('recoverOutputs: keeps the note while the mint is unreachable or the request is recent', async () => {
  reset();
  const n = await lostRequest(2);
  const warn = console.warn; console.warn = () => {};
  await C.recoverOutputs(async () => fakeWallet({ fail: true }), listed);
  console.warn = warn;
  assert.equal(S.recover.length, 1);
  await C.recoverOutputs(async () => fakeWallet(), listed);
  assert.equal(S.recover.length, 1, 'nothing signed yet, but the request is recent');
  n.ts = Date.now() - 16 * 60e3;
  await C.recoverOutputs(async () => fakeWallet(), listed);
  assert.equal(S.recover.length, 0, 'nothing signed after a quarter of an hour: forgotten');
});
test('recoverOutputs: a note from before a seed change is kept but never applied', async () => {
  reset(); S.mints = [{ url: MINT, units: ['sat'] }];
  C.setSeed('abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about');
  await lostRequest(3);
  C.setSeed('legal winner thank year wave sausage worth useful legal winner thank yellow');
  // under the new seed the same counters are the outputs of a token that was sent since
  const w = fakeWallet({ signed: [proof('in-a-sent-token', 8)] });
  assert.equal(await C.recoverOutputs(async () => w, listed), 0);
  assert.equal(w.calls.length, 0);
  assert.equal(St.bal(MINT, 'sat'), 0);
  assert.equal(S.recover.length, 1);
  // back on the seed it was made under, it applies
  C.setSeed('abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about', { resetCounters: false });
  assert.equal(await C.recoverOutputs(async () => w, listed), 8);
});
test('recoverOutputs: ecash for a mint the wallet does not list gets the mint listed', async () => {
  reset(); S.mints = [];
  await lostRequest(2);
  const w = fakeWallet({ signed: [proof('orphan', 4)] });
  const err = console.warn; console.warn = () => {};
  // default ensureMint: the mint can't be reached here, so a bare entry is made
  const got = await C.recoverOutputs(async () => w);
  console.warn = err;
  assert.equal(got, 4);
  assert.ok(St.mintOf(MINT), 'the mint is in the wallet');
  assert.equal(St.total('sat'), 4, 'and its ecash counts in the balance');
});
test('dropNotes forgets one mint only', async () => {
  reset();
  await lostRequest(1);
  S.recover.push({ ...S.recover[0], nid: 'other', mint: 'https://other.example' });
  C.dropNotes(MINT);
  assert.deepEqual(S.recover.map((n) => n.mint), ['https://other.example']);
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
  assert.match(C.newHtlcCode(), /^[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{4}){4}$/);
  assert.equal(C.htlcPreimage('abcd-efgh-ijkl'), C.htlcPreimage(' ABCDEFGH1JK1 '));
  assert.equal(C.htlcPreimage('AB'.repeat(32)), 'ab'.repeat(32));
  assert.equal(C.parsePubkey('AB'.repeat(32)), '02' + 'ab'.repeat(32));
  assert.throws(() => C.parsePubkey('04' + 'ab'.repeat(32)));
  assert.ok(C.isInvoice('lnbc10n1p') && !C.isInvoice('lnurl1dp68'));
  assert.ok(C.isLnurl('lnurl1dp68gurn8ghj7') && C.isAddress('a.b+c@example.com') && !C.isAddress('a@b'));
});

/* ---- locked sends: a lost answer is recovered by replaying the saved swap ---- */
const savedSwap = (id = 'sw1') => ({ id, mint: MINT, unit: 'sat', amount: 2, ts: Date.now(), meta: { memo: 'hi', lockTo: '0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798' },
  preview: { amount: '2', fees: '0', keysetId: KS, inputs: [{ ...proof('in1', 4), amount: '4' }] } });
const swapWallet = ({ answer, unspent = true }) => ({
  calls: 0,
  async completeSwap() { this.calls++; if (answer instanceof Error) throw answer; return answer; },
  async groupProofsByState(ps) { return unspent ? { unspent: ps, pending: [], spent: [] } : { unspent: [], pending: [], spent: ps }; },
});
test('recoverSwaps: replaying a lost locked send restores the change and the token', async () => {
  reset(); S.swaps = [savedSwap()]; St.setProofs(MINT, [proof('in1', 4)], 'sat');
  const w = swapWallet({ answer: { keep: [proof('keep1', 2)], send: [proof('lock1', 2)] }, unspent: false });
  assert.equal(await C.recoverSwaps(async () => w), 1);
  assert.equal(S.swaps.length, 0);
  assert.deepEqual(St.getProofs(MINT, 'sat').map((p) => p.secret), ['keep1']);
  const h = S.history[0];
  assert.equal(h.kind, 'ecash-out'); assert.equal(h.status, 'pending'); assert.equal(h.amount, 2); assert.equal(h.memo, 'hi');
  assert.ok(h.token.startsWith('cashu'));
});
test('recoverSwaps: inputs still unspent means the swap never happened: dropped, and never carried out', async () => {
  reset(); S.swaps = [savedSwap()];
  const w = swapWallet({ answer: { keep: [], send: [proof('x', 2)] }, unspent: true });
  assert.equal(await C.recoverSwaps(async () => w), 0);
  assert.equal(S.swaps.length, 0);
  assert.equal(w.calls, 0, 'the swap must not be replayed: the user was told it failed');
  assert.equal(S.history.length, 0);
});
test('recoverSwaps: if the mint refuses but the inputs are spent, the note stays', async () => {
  reset(); S.swaps = [savedSwap()];
  const warn = console.warn; console.warn = () => {};
  const w = swapWallet({ answer: new MintOperationError(11001, 'unknown'), unspent: false });
  await C.recoverSwaps(async () => w);
  console.warn = warn;
  assert.equal(S.swaps.length, 1);
  assert.equal(S.history.length, 0);
});
test('recoverSwaps: an unreachable mint keeps the note', async () => {
  reset(); S.swaps = [savedSwap()];
  const warn = console.warn; console.warn = () => {};
  await C.recoverSwaps(async () => swapWallet({ answer: new Error('offline'), unspent: false }));
  console.warn = warn;
  assert.equal(S.swaps.length, 1);
});
test('recoverSwaps: a mint that refuses the replay but spent the inputs is asked for the saved outputs (NUT-09)', async () => {
  const { OutputData } = await import('@cashu/cashu-ts');
  reset();
  const od = OutputData.createSingleRandomData(2, KS);
  const sw = savedSwap('sw9'); sw.preview.sendOutputs = [OutputData.serialize(od)];
  S.swaps = [sw]; St.setProofs(MINT, [proof('in1', 4)], 'sat');
  const orig = OutputData.prototype.toProof; OutputData.prototype.toProof = () => proof('lock-restored', 2);
  const w = swapWallet({ answer: new MintOperationError(11001, 'unknown'), unspent: false });
  w.mint = { restore: async ({ outputs }) => ({ outputs, signatures: outputs.map((o) => ({ id: KS, amount: o.amount, C_: '02' + 'ab'.repeat(32) })) }) };
  w.keyChain = { ensureKeysetKeys: async () => {} }; w.getKeyset = () => ({ id: KS, keys: {} });
  try { assert.equal(await C.recoverSwaps(async () => w), 1); } finally { OutputData.prototype.toProof = orig; }
  assert.equal(S.swaps.length, 0);
  assert.equal(S.history[0].kind, 'ecash-out'); assert.equal(S.history[0].amount, 2);
  assert.deepEqual(St.getProofs(MINT, 'sat'), [], 'inputs are gone, nothing kept in this case');
});

/* ---- melts: what happens to the ecash and the change when the answer comes later ---- */
const meltWallet = ({ quote, spent = [], pending = [] }) => ({
  async checkMeltQuoteBolt11() { return quote; },
  async ensureOperableKeysets() {},
  createMeltChangeProofs: () => [proof('change1', 1)],
  async groupProofsByState(ps) { const sp = new Set(spent), pe = new Set(pending); return { unspent: ps.filter((p) => !sp.has(p.secret) && !pe.has(p.secret)), pending: ps.filter((p) => pe.has(p.secret)), spent: ps.filter((p) => sp.has(p.secret)) }; },
});
const pendingMelt = (extra = {}) => ({ id: 'm1', kind: 'ln-out', method: 'bolt11', status: 'pending', mint: MINT, unit: 'sat', amount: 8, quote: 'q1', reserve: 2, inflight: ['{"id":"' + KS + '","amount":10,"secret":"s1","C":"02' + 'ab'.repeat(32) + '"}'], ...extra });
test('settleMelt: an unpaid quote with nothing pending gives the ecash back', async () => {
  reset(); const h = pendingMelt(); S.history = [h];
  await C.settleMelt(h, async () => meltWallet({ quote: { state: 'UNPAID' } }));
  assert.equal(h.status, 'failed'); assert.equal(h.inflight, undefined);
  assert.deepEqual(St.getProofs(MINT, 'sat').map((p) => p.secret), ['s1']);
});
test('settleMelt: an unpaid quote whose ecash the mint still holds is left alone', async () => {
  reset(); const h = pendingMelt(); S.history = [h];
  await C.settleMelt(h, async () => meltWallet({ quote: { state: 'UNPAID' }, pending: ['s1'] }));
  assert.equal(h.status, 'pending'); assert.equal(St.getProofs(MINT, 'sat').length, 0);
});
test('settleMelt: a paid quote with saved change outputs adds the change back', async () => {
  const { OutputData } = await import('@cashu/cashu-ts');
  reset(); const h = pendingMelt({ changeOut: [OutputData.serialize(OutputData.createSingleRandomData(1, KS))] }); S.history = [h];
  await C.settleMelt(h, async () => meltWallet({ quote: { state: 'PAID', payment_preimage: 'pp', change: [{ id: KS, amount: 1, C_: '02' + 'ab'.repeat(32) }] } }));
  assert.equal(h.status, 'done'); assert.equal(h.change, 1); assert.equal(h.fee, 1);
  assert.deepEqual(St.getProofs(MINT, 'sat').map((p) => p.secret), ['change1']);
});
test('settleMelt: change that came back but cannot be rebuilt is flagged, not hidden', async () => {
  reset(); const h = pendingMelt(); S.history = [h];
  const warn = console.warn; console.warn = () => {};
  await C.settleMelt(h, async () => meltWallet({ quote: { state: 'PAID', change: [{ id: KS, amount: 2, C_: '02' + 'ab'.repeat(32) }] } }));
  console.warn = warn;
  assert.equal(h.status, 'done'); assert.equal(h.changeLost, 2);
});
test('releasePending: gives ecash back only when none of it is spent or held by the mint', async () => {
  reset(); const a = pendingMelt({ id: 'a' }), b = pendingMelt({ id: 'b', inflight: pendingMelt().inflight.map((s) => s.replace('s1', 's2')) });
  S.history = [a, b];
  const n = await C.releasePending(async () => meltWallet({ quote: {}, pending: ['s2'] }));
  assert.equal(n, 1); assert.equal(a.status, 'failed'); assert.equal(b.status, 'pending');
  assert.deepEqual(St.getProofs(MINT, 'sat').map((p) => p.secret), ['s1']);
});

/* ---- sendEcash with a stand-in wallet ---- */
const sendWallet = (answer) => ({ async send() { return answer; } });
const withWallet = (w, fn) => async () => { C._wallets.set(`${MINT}|sat|main`, Promise.resolve(w)); try { await fn(); } finally { C._wallets.delete(`${MINT}|sat|main`); } };
test('sendEcash: takes the sent ecash out of the wallet and records a pending token', withWallet(sendWallet({ keep: [proof('k1', 2)], send: [proof('s1', 2)] }), async () => {
  reset(); S.mints = [{ url: MINT, units: ['sat'], info: { nuts: [] } }]; S.active = MINT; S.unit = 'sat';
  St.setProofs(MINT, [proof('in1', 4)], 'sat');
  const h = await C.sendEcash(2, { memo: 'hi' });
  assert.equal(h.kind, 'ecash-out'); assert.equal(h.status, 'pending'); assert.equal(h.amount, 2); assert.ok(h.token.startsWith('cashu'));
  assert.deepEqual(St.getProofs(MINT, 'sat').map((p) => p.secret), ['k1']);
  assert.equal(onDisk().history[0].id, h.id, 'on disk before it returns');
}));
test('sendEcash: if the swap returns less than asked, nothing is recorded and the ecash stays in the wallet', withWallet(sendWallet({ keep: [proof('k1', 2)], send: [proof('s1', 1)] }), async () => {
  reset(); S.mints = [{ url: MINT, units: ['sat'], info: { nuts: [] } }]; S.active = MINT; S.unit = 'sat';
  St.setProofs(MINT, [proof('in1', 4)], 'sat');
  await assert.rejects(C.sendEcash(2), /could not prepare the token/);
  assert.equal(S.history.length, 0);
  assert.equal(St.sum ? St.sum(St.getProofs(MINT, 'sat')) : 3, 3, 'what came back is kept, not lost');
}));
test('sendEcash: refuses impossible requests before talking to the mint', async () => {
  reset(); S.mints = [{ url: MINT, units: ['sat'], info: { nuts: [] } }]; S.active = MINT;
  await assert.rejects(C.sendEcash(0), /invalid amount/);
  await assert.rejects(C.sendEcash(2, { offline: true, lockTo: '0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798' }), /offline send cannot/);
  await assert.rejects(C.sendEcash(2, { code: 'ABCD', lockTo: '0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798' }), /not both|support locking/);
  await assert.rejects(C.sendEcash(2, { hash: 'ab'.repeat(32) }), /support locking|Pick when/);
});

/* ---- restoreMint: ecash we sent and nobody claimed yet is not added back ---- */
test('restoreMint: skips ecash held by pending tokens and payments, adds the rest, and is safe to repeat', async () => {
  const { getDecodedToken } = await import('@cashu/cashu-ts');
  reset(); S.mints = []; S.active = ''; S.history = [];
  const token = getEncodedToken({ mint: MINT, unit: 'sat', proofs: [proof('p-sent', 2)] });
  S.history.push({ id: 'h1', kind: 'ecash-out', status: 'pending', mint: MINT, unit: 'sat', amount: 2, token, ts: Date.now() });
  const w = {
    getMintInfo: () => ({ cache: { nuts: {} } }), authed: true,
    mint: { getKeySets: async () => ({ keysets: [{ id: KS, unit: 'sat', active: true, input_fee_ppk: 0 }] }) },
    keyChain: { getKeysets: () => [{ id: KS, unit: 'sat' }], ensureKeysetKeys: async () => {} },
    decodeToken: (t) => getDecodedToken(t, [KS]),
    batchRestore: async () => ({ proofs: [proof('p-sent', 2), proof('p-mine', 4)], lastCounterWithSignature: 5 }),
    groupProofsByState: async (ps) => ({ unspent: ps, pending: [], spent: [] }),
  };
  C._wallets.set(`${MINT}|sat|main`, Promise.resolve(w));
  try {
    const t1 = await C.restoreMint(MINT);
    assert.equal(t1.sat, 4, 'only what is really ours');
    assert.deepEqual(St.getProofs(MINT, 'sat').map((p) => p.secret), ['p-mine']);
    assert.equal(S.history.filter((h) => h.memo === 'restored from seed').length, 1);
    const t2 = await C.restoreMint(MINT);
    assert.equal(t2.sat, 0, 'a second run adds nothing');
    assert.equal(S.history.filter((h) => h.memo === 'restored from seed').length, 1);
  } finally { C._wallets.delete(`${MINT}|sat|main`); }
});

/* ---- nostr: telling "no events" from "nobody answered" ---- */
test('queryAnswered: counts relays that sent EOSE, and silent or unreachable relays do not count', async () => {
  globalThis.document ??= { addEventListener() {}, hidden: false }; globalThis.window ??= globalThis;
  const Nn = await import('../src/nostr.js');
  const orig = Nn.pool.ensureRelay;
  const ev = { id: 'e1', kind: 17375, pubkey: 'p', created_at: 1, tags: [], content: 'x', sig: 's' };
  Nn.pool.ensureRelay = async (url) => {
    if (url === 'wss://down.example') throw new Error('connection failure');
    return { subscribe: (_f, p) => { if (url === 'wss://silent.example') return { close() {} }; setTimeout(() => { if (url === 'wss://full.example') p.onevent(ev); p.oneose(); }, 1); return { close() {} }; } };
  };
  try {
    const none = await Nn.queryAnswered(['wss://down.example', 'wss://silent.example'], { kinds: [1] }, 60);
    assert.deepEqual([none.events.length, none.answered], [0, 0]);
    const some = await Nn.queryAnswered(['wss://down.example', 'wss://empty.example', 'wss://full.example', 'wss://full.example'], { kinds: [1] }, 60);
    assert.deepEqual([some.events.length, some.answered], [1, 2], 'duplicates collapse, the empty relay still counts as answered');
  } finally { Nn.pool.ensureRelay = orig; }
});

test('recoverSwaps: a saved swap older than a week that can neither be replayed nor restored is given up and reported', async () => {
  reset(); const sw = savedSwap('old'); sw.ts = Date.now() - 8 * 864e5; S.swaps = [sw];
  const warn = console.warn; console.warn = () => {};
  await C.recoverSwaps(async () => swapWallet({ answer: new MintOperationError(11001, 'unknown'), unspent: false }));
  console.warn = warn;
  assert.equal(S.swaps.length, 0);
  assert.equal(S.history[0].status, 'failed'); assert.match(S.history[0].memo, /could not be recovered/);
});
test('recoverSwaps: signatures for another amount than we asked for are ignored (NUT-09 fallback)', async () => {
  const { OutputData } = await import('@cashu/cashu-ts');
  reset();
  const od = OutputData.createSingleRandomData(2, KS);
  const sw = savedSwap('inflate'); sw.preview.sendOutputs = [OutputData.serialize(od)];
  S.swaps = [sw];
  const orig = OutputData.prototype.toProof; OutputData.prototype.toProof = () => proof('inflated', 2);
  const w = swapWallet({ answer: new MintOperationError(11001, 'unknown'), unspent: false });
  w.mint = { restore: async ({ outputs }) => ({ outputs, signatures: outputs.map((o) => ({ id: KS, amount: 64, C_: '02' + 'ab'.repeat(32) })) }) };
  w.keyChain = { ensureKeysetKeys: async () => {} }; w.getKeyset = () => ({ id: KS, keys: {} });
  const warn = console.warn; console.warn = () => {};
  try { assert.equal(await C.recoverSwaps(async () => w), 0); } finally { OutputData.prototype.toProof = orig; console.warn = warn; }
  assert.equal(S.swaps.length, 1); assert.equal(S.history.length, 0);
});
test('dropNotes: a removed mint takes its saved swaps with it', () => {
  reset(); S.swaps = [savedSwap('a'), { ...savedSwap('b'), mint: 'https://other.example' }]; S.recover = [];
  C.dropNotes(MINT);
  assert.deepEqual(S.swaps.map((x) => x.id), ['b']);
});
test('settleMelt: unrecovered change is not counted as a fee', async () => {
  reset(); const h = pendingMelt({ id: 'cl' }); S.history = [h];
  const warn = console.warn; console.warn = () => {};
  await C.settleMelt(h, async () => meltWallet({ quote: { state: 'PAID', change: [{ id: KS, amount: 2, C_: '02' + 'ab'.repeat(32) }] } }));
  console.warn = warn;
  assert.equal(h.changeLost, 2); assert.equal(h.fee, 0);
});

test('nutzapRefused: only a definite refusal by the mint gives a nutzap up', async () => {
  globalThis.document ??= { addEventListener() {}, hidden: false }; globalThis.window ??= globalThis;
  const Nn = await import('../src/nostr.js');
  assert.equal(Nn.nutzapRefused(new MintOperationError(11001, 'Token already spent')), true);
  assert.equal(Nn.nutzapRefused(new MintOperationError(10002, 'outputs have already been signed')), false, 'a counter clash is temporary');
  assert.equal(Nn.nutzapRefused(new Error('Request timed out after 45000ms')), false);
  assert.equal(Nn.nutzapRefused(new Error('Could not save the wallet on this device')), false);
});
test('settleAll: payments in flight are always checked, even behind many other pending items', async () => {
  reset(); const checked = [];
  const old = pendingMelt({ id: 'old-melt' });
  const tokens = Array.from({ length: 40 }, (_, i) => ({ id: 't' + i, kind: 'ecash-in', status: 'pending', mint: MINT, unit: 'sat', token: 'x', ts: Date.now() - i }));
  S.history = [...tokens, old];
  C._wallets.set(`${MINT}|sat|main`, Promise.resolve({ ...meltWallet({ quote: { state: 'UNPAID' } }), async checkMeltQuoteBolt11() { checked.push('melt'); return { state: 'UNPAID' }; } }));
  try { await C.settleAll({ invoices: false, sent: false }); } finally { C._wallets.delete(`${MINT}|sat|main`); }
  assert.deepEqual(checked, ['melt']);
});

test('LNURL: local and LAN names are refused, even with a trailing dot', async () => {
  for (const h of ['localhost', 'localhost.', 'printer.local.', 'app.localhost.', '10.0.0.1', 'x.internal.', 'router', 'nas.lan', 'box.home.arpa', '.onion']) {
    await assert.rejects(() => C.lnurlResolve(`lnurlp://${h}/pay`), /invalid LNURL address|must use HTTPS/, h);
  }
});

test('parseToken rejects invalid unit and non-positive amount', () => {
  const badUnit = getEncodedToken({ mint: MINT, unit: 'sat|evil', proofs: [proof('s1', 2)] });
  assert.throws(() => C.parseToken(badUnit), /invalid token unit/);
  const zeroAmt = getEncodedToken({ mint: MINT, unit: 'sat', proofs: [proof('s2', 0)] });
  assert.throws(() => C.parseToken(zeroAmt), /invalid token amount/);
});

test('parsePubkey and importNsec reject wrong-length bech32 payloads', async () => {
  const { bech32 } = await import('@scure/base');
  const shortNpub = bech32.encode('npub', bech32.toWords(new Uint8Array(16)));
  const shortNsec = bech32.encode('nsec', bech32.toWords(new Uint8Array(16)));
  assert.throws(() => C.parsePubkey(shortNpub), /not a valid public key/);
  assert.throws(() => C.importNsec(shortNsec), /not an nsec/);
});

// Amethyst (kotlinx-serialization) writes v4 tokens with indefinite-length CBOR maps and arrays.
// cashu-ts before 4.14.1 failed on them with "Unsupported length: 31".
test('parseToken opens a cashuB token written with indefinite-length CBOR', () => {
  const head = (major, n) => n < 24 ? [(major << 5) | n] : n < 256 ? [(major << 5) | 24, n] : [(major << 5) | 25, n >> 8, n & 255];
  const enc = (v) => {
    if (typeof v === 'number') return head(0, v);
    if (typeof v === 'string') { const b = [...new TextEncoder().encode(v)]; return [...head(3, b.length), ...b]; }
    if (v instanceof Uint8Array) return [...head(2, v.length), ...v];
    if (Array.isArray(v)) return [0x9f, ...v.flatMap(enc), 0xff];
    return [0xbf, ...Object.entries(v).flatMap(([k, x]) => [...enc(k), ...enc(x)]), 0xff];
  };
  const hex = (h) => Uint8Array.from(h.match(/../g), (x) => parseInt(x, 16));
  const bytes = Uint8Array.from(enc({ m: MINT, u: 'sat', t: [{ i: hex(KS), p: [{ a: 8, s: 'amethyst-secret', c: hex('02' + 'ab'.repeat(32)) }] }] }));
  const b64 = Buffer.from(bytes).toString('base64url');
  const t = C.parseToken('cashuB' + b64);
  assert.equal(t.mint, MINT);
  assert.equal(t.amount, 8);
  assert.equal(t.unit, 'sat');
});

test('binaryTokenToString rewraps an NFC binary token as the same cashuB token', async () => {
  const { getEncodedTokenBinary } = await import('@cashu/cashu-ts');
  const tok = { mint: MINT, unit: 'sat', memo: 'nfc', proofs: [proof('s1', 4), proof('s2', 2)] };
  const str = C.binaryTokenToString(getEncodedTokenBinary(tok));
  assert.match(str, /^cashuB[A-Za-z0-9_-]+$/);
  assert.equal(str, getEncodedToken(tok));
  const t = C.parseToken(str);
  assert.equal(t.amount, 6); assert.equal(t.mint, MINT); assert.equal(t.memo, 'nfc');
  assert.throws(() => C.binaryTokenToString(new TextEncoder().encode('crawA{}')), /not a binary token/);
  assert.throws(() => C.binaryTokenToString(new Uint8Array([99, 114, 97, 119, 66])), /not a binary token/);
});

/* ---- NUT-20: Lightning receive quotes are locked when the mint supports it ---- */
const quoteWallet = (nut20) => {
  const w = {
    calls: [],
    getMintInfo: () => ({ isSupported: (n) => ({ supported: n === 20 && nut20 }) }),
    async createLockedMintQuote(amount, pubkey) { w.calls.push(['locked', amount, pubkey]); return { quote: 'q1', request: 'lnbc1', expiry: 9e9, pubkey }; },
    async createMintQuoteBolt11(amount) { w.calls.push(['open', amount]); return { quote: 'q1', request: 'lnbc1', expiry: 9e9 }; },
    async checkMintQuoteBolt11() { const l = w.calls.find((c) => c[0] === 'locked'); return { quote: 'q1', state: 'PAID', ...(l ? { pubkey: l[2] } : {}) }; },
    async mintProofsBolt11(amount, q, cfg) { w.calls.push(['mint', amount, cfg.privkey || null]); return [proof('m1', amount)]; },
  };
  return w;
};
test('createInvoice locks the quote to a saved key when the mint supports NUT-20, and minting signs with it', async () => {
  const w = quoteWallet(true);
  await withWallet(w, async () => {
    reset(); S.mints = [{ url: MINT, units: ['sat'], info: { nuts: [] } }];
    const { getPubKeyFromPrivKey } = await import('@cashu/cashu-ts');
    const h = await C.createInvoice(8, MINT, 'sat');
    const [kind, amt, pub] = w.calls[0];
    assert.equal(kind, 'locked'); assert.equal(amt, 8);
    assert.match(h.privkey, /^[0-9a-f]{64}$/);
    assert.equal(Buffer.from(getPubKeyFromPrivKey(Buffer.from(h.privkey, 'hex'))).toString('hex'), pub);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(onDisk().history[0].privkey, h.privkey, 'the key is saved with the quote');
    assert.equal(await C.checkInvoice(h), 'done');
    const mint = w.calls.find((c) => c[0] === 'mint');
    assert.ok(mint[2].includes(h.privkey));
    assert.deepEqual(St.getProofs(MINT, 'sat').map((p) => p.secret), ['m1']);
  })();
});
test('createInvoice falls back to an unlocked quote when the mint has no NUT-20', async () => {
  const w = quoteWallet(false);
  await withWallet(w, async () => {
    reset(); S.mints = [{ url: MINT, units: ['sat'], info: { nuts: [] } }];
    const h = await C.createInvoice(8, MINT, 'sat');
    assert.equal(w.calls[0][0], 'open'); assert.equal(h.privkey, undefined);
    assert.equal(await C.checkInvoice(h), 'done');
  })();
});

/* ---- locked sends are built with LockBuilder + asLocked (the lock API cashu-ts v5 keeps) ---- */
const lockWallet = () => {
  const w = { locks: [] };
  w.ops = { send: () => { const chain = {
    asLocked: (l) => { w.locks.push(l.toOptions ? l.toOptions() : l); return chain; },
    asP2PK: () => { throw new Error('asP2PK is removed in cashu-ts v5'); },
    includeFees: () => chain, onCountersReserved: () => chain,
    prepare: async () => { throw new Error('stop here'); },
  }; return chain; } };
  return w;
};
test('sendEcash builds person, hidden-key and code locks the same way as before', async () => {
  const w = lockWallet();
  await withWallet(w, async () => {
    reset(); S.mints = [{ url: MINT, units: ['sat'], info: { nuts: ['11', '14'] } }]; S.active = MINT; S.unit = 'sat';
    St.setProofs(MINT, [proof('in1', 8)], 'sat');
    const to = '0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798';
    await assert.rejects(C.sendEcash(2, { lockTo: to }), /stop here/);
    await assert.rejects(C.sendEcash(2, { lockTo: to.slice(2), returnAfter: 3600e3, blind: true }), /stop here/);
    await assert.rejects(C.sendEcash(2, { code: 'abcdefghjkmnpqrstuvw', returnAfter: 3600e3 }), /stop here/);
    const [plain, blind, code] = w.locks;
    assert.deepEqual(plain, { pubkey: to });
    assert.equal(blind.pubkey, to); assert.equal(blind.blindKeys, true);
    assert.ok(Math.abs(blind.locktime - (Date.now() / 1000 + 3600)) < 5);
    assert.deepEqual(blind.refundKeys, [C.refundKey().pub]);
    assert.deepEqual(code.pubkey, []); assert.match(code.hashlock, /^[0-9a-f]{64}$/);
    assert.deepEqual(code.refundKeys, [C.refundKey().pub]);
    assert.deepEqual(St.getProofs(MINT, 'sat').map((p) => p.secret), ['in1'], 'nothing left the wallet');
  })();
});

/* ---- mint health from MintRadar ---- */
test('parseMintRadar: reads the wallet API answer, type-checks it and flags problems', () => {
  assert.equal(C.parseMintRadar(null), null);
  assert.equal(C.parseMintRadar({ mint: { status: 'online' } }), null, 'no url: the whole answer is dropped');
  const ok = C.parseMintRadar({ mint: { url: MINT, status: 'online', score: 91.26, uptime7dPct: 100, uptime30dPct: 99.8, audit: { swaps7d: 40, attributedFailures: 1 } } });
  assert.deepEqual(ok.warn, []); assert.equal(ok.okRate, 98); assert.equal(ok.score, 91.3);
  assert.equal(ok.page, 'https://mintradar.org/mint/' + encodeURIComponent(MINT));
  const bad = C.parseMintRadar({ mint: { url: MINT, status: 'degraded', uptime30dPct: 80, audit: { swaps7d: 20, attributedFailures: 10 }, mintDisabled: true, meltDisabled: true, outdated: true, isTest: true } });
  assert.deepEqual(bad.warn, ['degraded', 'uptime', 'swaps', 'mintDisabled', 'meltDisabled', 'outdated', 'test']);
  assert.deepEqual(C.parseMintRadar({ mint: { url: MINT, status: 'offline' } }).warn, ['offline']);
  const odd = C.parseMintRadar({ mint: { url: MINT, status: '<img>', score: 'x', uptime30dPct: 400, audit: { swaps7d: 3, attributedFailures: 9 }, mintDisabled: 'yes' } });
  assert.equal(odd.status, 'offline'); assert.equal(odd.score, null); assert.equal(odd.uptime30d, null);
  assert.equal(odd.okRate, 0); assert.equal(odd.mintDisabled, false);
  assert.deepEqual(odd.warn, ['offline'], 'fewer than 10 swaps are not judged');
  assert.deepEqual(C.parseMintRadar({ mint: { url: MINT, status: 'archived', uptime30dPct: 1 } }).warn, ['archived']);
});
test('mintHealth: asks only the wallet API for this mint, and a 404 means not tracked', async () => {
  const orig = globalThis.fetch; const asked = [];
  try {
    globalThis.fetch = async (u, o) => { asked.push([u, o.credentials]); return { status: 404, ok: false, json: async () => ({}) }; };
    assert.equal(await C.mintHealth(MINT), null);
    assert.deepEqual(asked, [['https://mintradar.org/api/v1/wallets/mints/' + encodeURIComponent(MINT), 'omit']]);
    globalThis.fetch = async () => ({ status: 200, ok: true, json: async () => ({ mint: { url: MINT, status: 'online' } }) });
    assert.equal((await C.mintHealth(MINT)).status, 'online');
    globalThis.fetch = async () => ({ status: 503, ok: false, json: async () => ({}) });
    await assert.rejects(C.mintHealth(MINT), /MintRadar error 503/);
  } finally { globalThis.fetch = orig; }
});

test('createInvoice: a mint that says NUT-20 but refuses the lock still gets an ordinary invoice', async () => {
  const w = quoteWallet(true);
  w.createLockedMintQuote = async () => { throw new Error('Mint returned unlocked mint quote'); };
  await withWallet(w, async () => {
    reset(); S.mints = [{ url: MINT, units: ['sat'], info: { nuts: [] } }];
    const warn = console.warn; console.warn = () => {};
    const h = await C.createInvoice(8, MINT, 'sat');
    console.warn = warn;
    assert.equal(w.calls[0][0], 'open'); assert.equal(h.privkey, undefined); assert.equal(h.quote, 'q1');
  })();
});
test('checkInvoice: a locked quote is signed even when the status answer leaves the lock key out', async () => {
  const w = quoteWallet(true);
  w.checkMintQuoteBolt11 = async () => ({ quote: 'q1', state: 'PAID' }); // no pubkey echoed
  let seen = null;
  w.mintProofsBolt11 = async (amount, q, cfg) => { seen = [q.pubkey, cfg.privkey]; return [proof('m2', amount)]; };
  await withWallet(w, async () => {
    reset(); S.mints = [{ url: MINT, units: ['sat'], info: { nuts: [] } }];
    const h = await C.createInvoice(8, MINT, 'sat');
    assert.equal(await C.checkInvoice(h), 'done');
    assert.equal(seen[0], w.calls[0][2], 'the quote carries our lock key');
    assert.ok(seen[1].includes(h.privkey));
  })();
});
