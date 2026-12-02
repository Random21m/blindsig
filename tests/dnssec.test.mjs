import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign, createPublicKey } from 'node:crypto';
import * as env from './_env.mjs';
const { verify } = await import('../src/dnssec-shim.js');

// a DNSKEY public key in RFC 3110 form: exponent length, exponent, modulus
const dnskeyRaw = (n, e) => { const eb = Buffer.from(e.toString(16).padStart(e.toString(16).length + (e.toString(16).length % 2), '0'), 'hex'); return Buffer.concat([Buffer.from([eb.length]), eb, n]); };
test('RSA/SHA-256 signatures verify, a wrong message does not', () => {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, publicExponent: 65537 });
  const jwk = publicKey.export({ format: 'jwk' });
  const raw = dnskeyRaw(Buffer.from(jwk.n, 'base64url'), 65537);
  const msg = Buffer.from('hello dns'), sig = sign('sha256', msg, privateKey);
  assert.equal(verify('sha256', msg, { dnssecRaw: raw, alg: 8 }, sig), true);
  assert.equal(verify('sha256', Buffer.from('other'), { dnssecRaw: raw, alg: 8 }, sig), false);
});
test('a huge exponent or modulus is refused at once instead of keeping the page busy', () => {
  const n = Buffer.alloc(256, 0xff); n[0] = 0x7f;
  const bigE = Buffer.concat([Buffer.from([0, 0xff, 0xff]), Buffer.alloc(0xffff, 0xff), n]); // 65535-byte exponent
  const t0 = Date.now();
  assert.equal(verify('sha256', Buffer.from('x'), { dnssecRaw: bigE, alg: 8 }, Buffer.alloc(256, 1)), false);
  const bigN = Buffer.concat([Buffer.from([3, 1, 0, 1]), Buffer.alloc(2048, 0xff)]); // 16384-bit modulus
  assert.equal(verify('sha256', Buffer.from('x'), { dnssecRaw: bigN, alg: 8 }, Buffer.alloc(2048, 1)), false);
  assert.ok(Date.now() - t0 < 500, 'refused without doing the maths');
});
test('short buffers, even exponents, and even moduli are refused; leading-zero moduli verify cleanly', () => {
  assert.equal(verify('sha256', Buffer.from('x'), { dnssecRaw: Buffer.from([1]), alg: 8 }, Buffer.alloc(128, 1)), false);
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, publicExponent: 65537 });
  const jwk = publicKey.export({ format: 'jwk' });
  const nBuf = Buffer.from(jwk.n, 'base64url');
  const msg = Buffer.from('hello dns'), sig = sign('sha256', msg, privateKey);
  // even exponent refused
  assert.equal(verify('sha256', msg, { dnssecRaw: dnskeyRaw(nBuf, 4), alg: 8 }, sig), false);
  // even modulus refused
  const evenN = Buffer.from(nBuf); evenN[evenN.length - 1] &= 0xfe;
  assert.equal(verify('sha256', msg, { dnssecRaw: dnskeyRaw(evenN, 65537), alg: 8 }, sig), false);
  // modulus with leading zero bytes still verifies
  const paddedN = Buffer.concat([Buffer.from([0, 0]), nBuf]);
  assert.equal(verify('sha256', msg, { dnssecRaw: dnskeyRaw(paddedN, 65537), alg: 8 }, sig), true);
});
