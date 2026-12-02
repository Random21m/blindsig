// Regression tests for the security audit fixes: lock keys must be real curve points, a melt quote may not
// ask for more than the invoice, LNURL invoices must match the metadata shown, npub.cash can't pick the mint.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import './_env.mjs';
import { Amount } from '@cashu/cashu-ts';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
globalThis.document ??= { addEventListener() {}, removeEventListener() {}, hidden: false }; globalThis.window ??= globalThis;
const St = await import('../src/store.js'); const { S } = St; await St.initStore();
const C = await import('../src/core.js');
const N = await import('../src/nostr.js');
C.setSeed('abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about');

const MINT = 'https://mint.example.com', KS = '00ad268c4d1f5826';
const proof = (secret, amount) => ({ id: KS, amount, secret, C: '02' + 'ab'.repeat(32) });
const TEN_SAT = 'lnbc100n1pj48ugqpp5qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqsp5zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zygsdqz0q9qypqsqxqrrsscqpfnqlkg6lq98vlz65tykqur5hvcxjk6uwsrqea0vl939myxprdxreyq0xkd7mt9wcfcqsw739n99wuwsjwdm9pk3edm4g3ydknvkcvkngpvzp866';
const HASHED_21 = 'lnbc210n1pj48ugqpp5qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqsp5zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zygshp5echqvcq5hknah9h9h2gex0sydt8yqmlx8he7p7nfck8xzezxrncq9qypqsqxqrrsscqpf33aj7y0upn93yc6tq2p7dj8n9rasjdqz4jc3ytd0t5y9yjsq7hv9pr8cxadgflrv7hvckf5xsg6dxe6k55zqurg89fjdm5ltx2sc70gp02s3q0';
const PLAIN_21 = 'lnbc210n1pj48ugqpp5qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqsp5zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zygsdq2wpshjgrdv59qypqsqxqrrsscqpfnqjtvzpm6xe3kwqfu0dycxfggx8lemqvl0huzvyu6axe806gxm3335pcj2krwry99kukyect3n9w2t6kjesgh2lyt8yyl2wterx0z3gpqzq2t3';
const G = '79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798'; // generator point: on the curve
const OFF = '00'.repeat(31) + '05'; // no point on secp256k1 has this x

test('lock keys: only real curve points are accepted, by parsePubkey and by sendEcash', async () => {
  assert.equal(C.parsePubkey(G), '02' + G);
  assert.equal(C.parsePubkey('03' + G), '03' + G);
  assert.throws(() => C.parsePubkey(OFF), /not a valid public key/);
  assert.throws(() => C.parsePubkey('02' + OFF), /not a valid public key/);
  S.mints = [{ url: MINT, units: ['sat'], info: { nuts: [] } }]; S.active = MINT; S.unit = 'sat';
  await assert.rejects(C.sendEcash(2, { lockTo: '02' + OFF }), /not a valid public key/); // payment requests and nutzaps come this way
  await assert.rejects(C.sendEcash(2, { lockTo: OFF }), /not a valid public key/);
});

const quote = (amount, request, fee = 0) => ({ quote: 'q', request, amount: Amount.from(amount), fee_reserve: Amount.from(fee) });
const stubWallet = (sent) => ({
  async send(amount, proofs) { sent.push(amount); return { send: proofs.slice(0, 2), keep: proofs.slice(2) }; },
  async prepareMelt() { return { outputData: [] }; },
  async completeMelt() { return { quote: { state: 'PAID', payment_preimage: 'x' }, change: [] }; },
  async groupProofsByState(p) { return { unspent: p, pending: [], spent: [] }; },
});
test('payInvoice: refuses a quote that asks for more than the invoice, pays one that matches', async () => {
  S.proofs = {}; S.history = []; S.mints = [{ url: MINT, units: ['sat'], info: {} }]; S.active = MINT;
  St.setProofs(MINT, [proof('a', 8192), proof('b', 1024), proof('c', 512)], 'sat');
  const sent = [];
  C._wallets.set(`${MINT}|sat|main`, Promise.resolve(stubWallet(sent)));
  await assert.rejects(C.payInvoice(quote(9000, TEN_SAT), 'x', MINT, 'sat'), /more than the invoice/);
  assert.deepEqual(sent, [], 'nothing was spent');
  assert.equal(S.history.length, 0);
  await C.payInvoice(quote(10, TEN_SAT, 1), 'x', MINT, 'sat');
  assert.deepEqual(sent, [11]);
  // a share of a multi-path payment is fine
  await C.payInvoice(quote(4, TEN_SAT), 'x', MINT, 'sat');
});

test('lnurlInvoice: the invoice must commit to the metadata that was shown', async () => {
  const metadata = '[["text/plain","pay me"]]';
  assert.equal(bytesToHex(sha256(new TextEncoder().encode(metadata))).length, 64);
  const f = globalThis.fetch; let reply;
  globalThis.fetch = async () => ({ json: async () => reply });
  const meta = { callback: 'https://pay.example.com/cb', minSendable: 1000, maxSendable: 1e9, metadata };
  try {
    reply = { pr: HASHED_21 }; assert.equal(await C.lnurlInvoice(meta, 21), HASHED_21);
    await assert.rejects(C.lnurlInvoice({ ...meta, metadata: '[["text/plain","something else"]]' }, 21), /doesn’t match/);
    reply = { pr: PLAIN_21 }; await assert.rejects(C.lnurlInvoice(meta, 21), /doesn’t match/); // no commitment at all
  } finally { globalThis.fetch = f; }
});

test('npub.cash: the mint it must use is the one we set, not what the server answers', async () => {
  S.npc.host = 'npub.cash'; S.npc.mint = '';
  const f = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({ data: { user: { mintUrl: 'https://evil.example' } } }) });
  try { await N.npcSetMint('https://mint.example.com'); } finally { globalThis.fetch = f; }
  assert.equal(S.npc.mint, 'https://mint.example.com');
});
