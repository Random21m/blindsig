import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as env from './_env.mjs';
globalThis.document ??= { addEventListener() {}, removeEventListener() {}, hidden: false }; globalThis.window ??= globalThis;
const St = await import('../src/store.js');
const { S } = St;
await St.initStore();
const C = await import('../src/core.js');
const N = await import('../src/nostr.js');
globalThis.__pr = await import('@cashu/cashu-ts');
C.setSeed('abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about');

test('remoteRelays: only ordinary public wss hosts, at most three', () => {
  const ok = N.remoteRelays(['wss://relay.damus.io', 'wss://nos.lol/', 'wss://relay.primal.net', 'wss://extra.example.com', 'wss://relay.damus.io']);
  assert.equal(ok.length, 3);
  for (const bad of ['ws://relay.example.com', 'wss://localhost', 'wss://localhost.', 'wss://printer.local.', 'wss://router.lan', 'wss://x.internal', 'wss://relay.example.com:22', 'wss://192.168.0.5', 'wss://[::1]', 'wss://abc.onion', 'wss://u:p@relay.example.com', 'not a url'])
    assert.deepEqual(N.remoteRelays([bad]), [], bad);
  assert.deepEqual(N.remoteRelays(['wss://relay.example.com:443']), ['wss://relay.example.com:443']);
});

test('signer: never falls back to the seed key when another signer is chosen but not ready', async () => {
  S.nostr.signer = 'nip07'; delete globalThis.nostr;
  await assert.rejects(N.signer(), /isn’t ready|isn't ready/);
  S.nostr.signer = 'nip46'; S.nostr.bunker = null;
  await assert.rejects(N.signer(), /isn’t available|isn't available/);
  S.nostr.signer = 'seed';
  assert.equal((await N.signer()).type, 'seed');
});

test('signer: a slow extension prompt answered after switching back to the seed key is not installed', async () => {
  let release;
  globalThis.nostr = { getPublicKey: () => new Promise((r) => { release = r; }), signEvent: async (t) => t, nip44: {} };
  await N.setSigner('nip07'); // (resets the cache; the extension is only asked on the next signer() call)
  const pending = N.signer();
  pending.catch(() => {});
  await new Promise((r) => setTimeout(r, 5));
  await N.setSigner('seed');
  release('ab'.repeat(32));
  await assert.rejects(pending, /changed/);
  const sg = await N.signer();
  assert.equal(S.nostr.signer, 'seed'); assert.equal(sg.type, 'seed');
  delete globalThis.nostr;
});

test('npcSync: a stopped tab does not claim payments', async () => {
  S.npc.enabled = true; S.npc.host = 'npub.cash';
  const f = globalThis.fetch; let called = false; globalThis.fetch = async () => { called = true; throw new Error('no network in tests'); };
  try { N.stopAll(); assert.equal(await N.npcSync(), 0); } finally { globalThis.fetch = f; S.npc.enabled = false; }
  assert.equal(called, false);
});

test('nutzaps: a flood of events is worked off a few at a time and the queue is bounded', async () => {
  S.nutzap ??= {}; 
  const ev = (i) => ({ id: 'flood' + i, kind: 9321, pubkey: 'p', created_at: 1, tags: [], content: '', sig: 's' }); // no proofs: each is dropped at once
  for (let i = 0; i < 500; i++) N.queueNutzap(ev(i));
  assert.ok(N._nutzapLoad().queued <= 200, 'the queue never grows past its limit');
  for (let i = 0; i < 50 && (N._nutzapLoad().active || N._nutzapLoad().queued); i++) await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(N._nutzapLoad(), { active: 0, queued: 0 });
});

test('payRequest: HTTP POST transport rejects localhost, LAN, IP, and non-HTTPS endpoints before spending', async () => {
  S.active = 'https://mint.example.com'; S.unit = 'sat';
  for (const target of ['http://evil.example/pay', 'https://localhost/pay', 'https://127.0.0.1/pay', 'https://printer.local/pay', 'https://router/pay', 'https://192.168.1.1/pay', 'https://u:p@evil.example/pay']) {
    const r = { unit: 'sat', mints: [], strict: false, methods: [], transport: { type: 'post', target } };
    await assert.rejects(() => N.payRequest(r, 10), /invalid payment request endpoint|must use HTTPS/, target);
  }
});

test('buildWot: refuses nsec or invalid keys without querying relays', async () => {
  const orig = N.pool.querySync; let queried = false;
  N.pool.querySync = async () => { queried = true; return []; };
  try {
    await assert.rejects(() => N.buildWot('nsec1vl029mgpspedva04g90vltkh6fvh240zqtv9k0t9af8935ke9laqsnlfe5'), /valid npub/);
    await assert.rejects(() => N.buildWot('not-a-key'), /valid npub/);
  } finally { N.pool.querySync = orig; }
  assert.equal(queried, false, 'relays were never contacted with invalid or secret input');
});

test('validNpcHost: accepts public domains and rejects local, IP, or path-injected hosts', () => {
  assert.equal(N.validNpcHost('npub.cash'), true);
  assert.equal(N.validNpcHost('pay.example.org:8443'), true);
  for (const bad of ['', 'localhost', '127.0.0.1', '192.168.1.5', 'router.local', 'intranet', 'evil.com/path', 'user@evil.com', 'evil.com?x=1']) {
    assert.equal(N.validNpcHost(bad), false, bad);
  }
});

/* ---- private payment requests: each request has its own seed-derived Nostr key ---- */
test('createRequest: each request names its own Nostr key, never the main one, and its own lock key', async () => {
  const { nip19, getPublicKey } = await import('nostr-tools');
  const { decodePaymentRequest } = await import('@cashu/cashu-ts');
  S.pr.enabled = false; S.pr.requests = []; S.pr.keyNext = 0;
  const main = getPublicKey(N.seedSk());
  const target = (r) => nip19.decode(decodePaymentRequest(r.encoded).transport[0].target).data.pubkey;
  const lockOf = (r) => decodePaymentRequest(r.encoded).nut10?.data;
  const a = N.createRequest({ amount: 5, lock: true }), b = N.createRequest({ amount: 5, lock: true });
  assert.notEqual(target(a), main); assert.notEqual(target(b), main); assert.notEqual(target(a), target(b));
  assert.equal(target(a), N.requestKey(0).pk); assert.equal(target(b), N.requestKey(1).pk);
  assert.equal(a.keyIndex, 0); assert.equal(b.keyIndex, 1); assert.equal(S.pr.keyNext, 2);
  assert.notEqual(lockOf(a), lockOf(b), 'locked requests do not share a lock key');
  assert.ok(S.p2pk.some((k) => k.pub === lockOf(a)) && S.p2pk.some((k) => k.pub === lockOf(b)), 'their lock keys are kept to claim with');
  // the same seed gives the same keys again (nothing extra to back up)
  assert.equal(N.requestKey(1).pk, getPublicKey(N.requestKey(1).sk));
  assert.equal(N.requestKey(-1), null);
});

const captureSubs = () => {
  const subs = [], orig = N.pool.subscribeMany;
  N.pool.subscribeMany = (_r, f, h) => { subs.push({ f, h }); return { close() {} }; };
  return { subs, keys: () => subs.flatMap((x) => x.f['#p']), restore: () => { N.pool.subscribeMany = orig; N.stopInbox(); } };
};
const payTo = async (pk, r, secret) => {
  const { nip17, generateSecretKey } = await import('nostr-tools');
  const { decodePaymentRequest } = await import('@cashu/cashu-ts');
  const body = decodePaymentRequest(r.encoded).encodePayload('https://mint.example.com', [{ id: '00ad268c4d1f5826', amount: 4, secret, C: '02' + 'ab'.repeat(32) }], { unit: 'sat' });
  return nip17.wrapEvent(generateSecretKey(), { publicKey: pk }, body);
};

test('startInbox: listens on the main key and request keys, and reads a payment sent to a request key', async () => {
  const { getPublicKey, generateSecretKey } = await import('nostr-tools');
  S.pr.requests = []; S.pr.keyNext = 0; S.pr.auto = false; S.pr.enabled = false; S.history = [];
  const r = N.createRequest({ amount: 4 });
  const cap = captureSubs();
  try {
    N.startInbox();
    const ks = cap.keys();
    assert.ok(ks.includes(getPublicKey(N.seedSk())));
    assert.ok(ks.includes(N.requestKey(0).pk));
    assert.equal(ks.length, 1 + 1 + N.REQ_AHEAD, 'main key, the one request, and the look-ahead');
    cap.subs[0].h.onevent(await payTo(N.requestKey(0).pk, r, 'pr-secret'));
    await new Promise((res) => setTimeout(res, 30));
    const h = S.history.find((x) => x.kind === 'ecash-in');
    assert.ok(h, 'the payment shows up'); assert.equal(h.amount, 4); assert.equal(h.prId, r.id);
    // something addressed to a key we don't hold is ignored
    const before = S.history.length;
    cap.subs[0].h.onevent(await payTo(getPublicKey(generateSecretKey()), r, 'pr-secret-2'));
    await new Promise((res) => setTimeout(res, 10));
    assert.equal(S.history.length, before);
  } finally { cap.restore(); }
});

test('startInbox: many request keys are split over several subscriptions, oldest beyond REQ_KEYS dropped', () => {
  S.pr.requests = []; S.pr.keyNext = N.REQ_KEYS + 7;
  const cap = captureSubs();
  try {
    N.startInbox();
    const ks = cap.keys();
    assert.equal(ks.length, 1 + N.REQ_KEYS + N.REQ_AHEAD);
    assert.ok(cap.subs.every((x) => x.f['#p'].length <= 100));
    assert.ok(!ks.includes(N.requestKey(6).pk));
    assert.ok(ks.includes(N.requestKey(7).pk));
    assert.ok(ks.includes(N.requestKey(N.REQ_KEYS + 7 + N.REQ_AHEAD - 1).pk));
  } finally { cap.restore(); S.pr.keyNext = 0; }
});

test('startInbox: after a restore from seed words, a payment to an earlier request is seen and the counter moves past it', async () => {
  // this device never made a request (keyNext 0), but request #5 was made before the restore
  S.pr.requests = []; S.pr.keyNext = 0; S.pr.auto = false; S.pr.enabled = true; S.history = [];
  const oldReq = { encoded: (() => { const { PaymentRequest } = globalThis.__pr; return new PaymentRequest([{ type: 'nostr', target: N.nprofile(N.requestKey(5).pk), tags: [['n', '17']] }], 'old5', 4, 'sat').toEncodedRequest(); })() };
  const cap = captureSubs();
  try {
    N.startInbox();
    assert.ok(cap.keys().includes(N.requestKey(5).pk));
    cap.subs[0].h.onevent(await payTo(N.requestKey(5).pk, oldReq, 'restored-secret'));
    await new Promise((res) => setTimeout(res, 30));
    assert.ok(S.history.some((x) => x.kind === 'ecash-in' && x.amount === 4), 'the payment is picked up');
    assert.equal(S.pr.keyNext, 6, 'new requests will not reuse keys 0-5');
    assert.ok(cap.keys().includes(N.requestKey(6 + N.REQ_AHEAD - 1).pk), 'and it listens further ahead');
  } finally { cap.restore(); S.pr.enabled = false; S.pr.keyNext = 0; }
});

test('createRequest: a locked request’s own key is never offered as your general lock key', () => {
  S.pr.requests = []; S.pr.keyNext = 0; S.pr.enabled = false; S.p2pk = [];
  N.createRequest({ amount: 1, lock: true });
  const k = S.p2pk.find((x) => x.request);
  assert.ok(k); assert.equal(C.currentP2pk()?.pub === k.pub, false);
});
