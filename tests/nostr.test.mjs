import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as env from './_env.mjs';
globalThis.document ??= { addEventListener() {}, removeEventListener() {}, hidden: false }; globalThis.window ??= globalThis;
const St = await import('../src/store.js');
const { S } = St;
await St.initStore();
const C = await import('../src/core.js');
const N = await import('../src/nostr.js');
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
