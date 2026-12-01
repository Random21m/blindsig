import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as env from './_env.mjs';
globalThis.document ??= { addEventListener() {}, removeEventListener() {}, hidden: false }; globalThis.window ??= globalThis;
const St = await import('../src/store.js');
const { S } = St;
await St.initStore();
const C = await import('../src/core.js');
const Nn = await import('../src/nostr.js');
const W60 = await import('../src/nip60.js');

const MINT = 'https://mint.example.com', KS = '00ad268c4d1f5826';
const proof = (secret, amount = 1) => ({ id: KS, amount, secret, C: '02' + 'ab'.repeat(32) });

// in-memory relay
const store = [];
const match = (f, ev) => (!f.kinds || f.kinds.includes(ev.kind)) && (!f.authors || f.authors.includes(ev.pubkey));
Nn.pool.ensureRelay = async () => ({ subscribe: ([f], p) => { setTimeout(() => { for (const ev of store) if (match(f, ev)) p.onevent(ev); p.oneose(); }, 1); return { close() {} }; } });
Nn.pool.publish = (targets, ev) => { if (!store.some((e) => e.id === ev.id)) store.push(ev); return [Promise.resolve('ok')]; };

test('NIP-60: an offline send is NOT re-imported from our own stale token event by the next sync', async () => {
  C.setSeed('abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about');
  S.mints = [{ url: MINT, units: ['sat'], info: { nuts: [] } }]; S.active = MINT; S.unit = 'sat'; S.history = [];
  St.setProofs(MINT, [proof('a', 2), proof('b', 4)], 'sat');
  const w = {
    async groupProofsByState(ps) { return { unspent: ps, pending: [], spent: [] }; }, // receiver hasn't claimed yet
    ops: { send: (amt, ps) => { const chain = { offlineExactOnly: () => chain, includeFees: () => chain, run: async () => ({ keep: ps.filter((p) => p.secret !== 'a'), send: ps.filter((p) => p.secret === 'a') }) }; return chain; } },
  };
  C._wallets.set(`${MINT}|sat|main`, Promise.resolve(w));
  S.nip60.enabled = true;
  await W60.sync(); // publishes our token event with a + b
  assert.equal(store.filter((e) => e.kind === 7375).length, 1);
  const h = await C.sendEcash(2, { offline: true });
  assert.equal(St.bal(MINT, 'sat'), 4, 'a is in the token now');
  // app comes back to the foreground (or restarts) before push() published the new state
  const rep = await W60.sync();
  assert.equal(h.status, 'pending');
  const secrets = St.getProofs(MINT, 'sat').map((p) => p.secret).sort();
  assert.deepEqual(secrets, ['b'], 'the sent proof a stays out of the balance while the token holding it is pending');
  assert.equal(S.history.find((x) => x.memo === 'from your Nostr wallet'), undefined);
  C._wallets.delete(`${MINT}|sat|main`);
});

test('NIP-60: one empty relay is not enough to publish a fresh wallet event while another relay has not answered', async () => {
  const orig = Nn.pool.ensureRelay, origPub = Nn.pool.publish;
  let published = 0;
  S.nostr.relays = ['wss://slow.example.com', 'wss://empty.example.com'];
  Nn.pool.publish = () => { published++; return [Promise.resolve('ok')]; };
  Nn.pool.ensureRelay = async (url) => ({ subscribe: ([f], p) => { if (url !== 'wss://slow.example.com') setTimeout(() => p.oneose(), 1); return { close() {} }; } });
  store.length = 0; S.nip60.enabled = true;
  try { await assert.rejects(W60.sync(), /not every relay answered/); } finally { Nn.pool.ensureRelay = orig; Nn.pool.publish = origPub; }
  assert.equal(published, 0, 'nothing was published over the other app\'s wallet');
});
