// Nostr features: signers, relays, inbox (NIP-17/NIP-04), payment requests (NUT-18),
// npub.cash Lightning address, Nostr Wallet Connect (NIP-47), mint discovery and
// reviews (NIP-87), web of trust, and mint list backup. Formats match cashu.me.
import {
  SimplePool, finalizeEvent, getPublicKey, generateSecretKey, nip19, nip04, nip44, nip17, nip98,
} from 'nostr-tools';
import { BunkerSigner, parseBunkerInput } from 'nostr-tools/nip46';
import { mnemonicToSeedSync } from '@scure/bip39';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js';
import { decode as decodeBolt11 } from 'light-bolt11-decoder';
import { PaymentRequest, PaymentRequestTransportType, decodePaymentRequest, getEncodedToken, getTokenMetadata, normalizeProofAmounts, isMintOperationError } from '@cashu/cashu-ts';
import { S, save, getProofs, bal, total, mintOf, host, normUrl, fmt } from './store.js';
import * as C from './core.js';

export const DEFAULT_RELAYS = ['wss://relay.damus.io', 'wss://nos.lol', 'wss://relay.primal.net'];
const now = () => Math.floor(Date.now() / 1000);

/* ---------------- state ---------------- */
const NOSTR_DEF = () => ({ relays: [...DEFAULT_RELAYS], signer: 'seed', nsec: '', bunker: null, lastDM: 0, seenDM: [], wot: null, backup: false, backupTs: 0 });
/** @template T @param {string} k @param {() => T} def @returns {T & Record<string, any>} */
const liveSlice = (k, def) => {
  const ensure = () => (S[k] && typeof S[k] === 'object' ? S[k] : (S[k] = def()));
  S[k] = Object.assign(def(), S[k] && typeof S[k] === 'object' ? S[k] : {});
  return /** @type {any} */ (new Proxy({}, { get: (_, p) => ensure()[p], set: (_, p, v) => { ensure()[p] = v; return true; }, deleteProperty: (_, p) => delete ensure()[p], has: (_, p) => p in ensure() }));
};
const N = liveSlice('nostr', NOSTR_DEF);
S.npc = Object.assign({ enabled: false, host: 'npub.cash', address: '', mint: '', auto: true, showOnReceive: true, lastCheck: 0 }, S.npc || {});
S.pr = Object.assign({ enabled: false, auto: true, requests: [] }, S.pr || {});
S.nwc = Object.assign({ enabled: false, conn: null, seen: [] }, S.nwc || {});
const events = new EventTarget();
export const on = (name, f) => events.addEventListener(name, (e) => f(/** @type {CustomEvent} */ (e).detail));
const emit = (name, detail) => events.dispatchEvent(new CustomEvent(name, { detail }));

export const pool = new SimplePool({ enableReconnect: true });
// Well-formed wss:// relays. Plain ws:// sends everything in clear text, so it is only accepted for
// relays that never cross the public internet (localhost, .local, .onion, private LAN addresses),
// which keeps self-hosted relays (e.g. on an Umbrel) working.
const LOCAL_HOST = /^(localhost|127\.\d+\.\d+\.\d+|\[::1\]|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+|[^/]+\.local|[^/]+\.onion)$/i;
export const isRelayUrl = (r) => {
  try {
    const u = new URL(String(r));
    if (!u.hostname || u.username || u.password) return false;
    return u.protocol === 'wss:' || (u.protocol === 'ws:' && LOCAL_HOST.test(u.hostname));
  } catch { return false; }
};
// Relays named by someone else (a payment request's nprofile, a recipient's relay list) are only
// followed when they are ordinary public wss:// hosts, and at most 3: they must not make the wallet
// probe localhost or the LAN, or open a swarm of connections.
export const remoteRelays = (list) => {
  const ok = (r) => {
    try {
      const u = new URL(String(r));
      const h = u.hostname.toLowerCase().replace(/\.$/, ''); // "localhost." is localhost too
      return u.protocol === 'wss:' && !!h && !u.username && !u.password && (u.port === '' || u.port === '443')
        && !LOCAL_HOST.test(h) && h !== 'localhost' && !/\.(local|localhost|lan|internal|home\.arpa|localdomain|onion)$/.test(h)
        && !/^(\d+\.){3}\d+$|^\[/.test(h) && h.includes('.');
    } catch { return false; }
  };
  return [...new Set((Array.isArray(list) ? list : []).filter(ok))].slice(0, 3);
};
export const relays = () => { const rs = (N.relays || []).filter(isRelayUrl); return rs.length ? rs : DEFAULT_RELAYS; };

/* ---------------- keys + signers ---------------- */
export const seedSk = () => C.seedNostrSk();
export const seedPk = () => { const sk = seedSk(); return sk ? getPublicKey(sk) : ''; };
export const nprofile = (pubkey = seedPk()) => nip19.nprofileEncode({ pubkey, relays: relays().slice(0, 3) });
// Payment requests (NUT-18) each get their own Nostr key, so a payer, or anyone who sees two of your
// requests, can't tie them to your Nostr identity or to each other. The keys are derived from the seed
// by number (no extra secret to save or back up). The inbox listens on the last REQ_KEYS of them and
// REQ_AHEAD past the newest, like an HD wallet's gap limit: after a restore from the seed words alone
// (keyNext back at 0), or on a second device, a payment to an earlier request is still seen, and the
// counter moves past it so new requests don't reuse that key.
export const REQ_KEYS = 200, REQ_AHEAD = 20;
const REQ_CHUNK = 100; // keys per relay subscription
const reqKeys = new Map();
export function requestKey(i) {
  const seed = seedSk();
  if (!seed || !Number.isSafeInteger(i) || i < 0) return null;
  const tag = bytesToHex(sha256(seed)).slice(0, 16) + ':' + i;
  if (reqKeys.has(tag)) return reqKeys.get(tag);
  for (let n = 0; n < 4; n++) {
    const sk = sha256(new Uint8Array([...seed, ...new TextEncoder().encode(`blindsig/nut18-key/${i}/${n}`)]));
    try { const k = { sk, pk: getPublicKey(sk) }; reqKeys.set(tag, k); return k; } catch {} // (out of range: astronomically rare)
  }
  return null;
}
const keyNext = () => (Number.isSafeInteger(S.pr.keyNext) && S.pr.keyNext > 0 ? S.pr.keyNext : 0);
// pubkey -> { sk, i } (i: the request key's number; -1 for the main key)
function inboxKeys() {
  const keys = new Map();
  const sk = seedSk(); if (!sk) return keys;
  keys.set(getPublicKey(sk), { sk, i: -1 });
  const next = keyNext();
  const add = (i) => { const k = requestKey(i); if (k) keys.set(k.pk, { sk: k.sk, i }); };
  for (let i = Math.max(0, next - REQ_KEYS); i < next + REQ_AHEAD; i++) add(i);
  // a saved request outside that range (it can't be, with at most 50 saved, but a backup could hold one)
  for (const r of S.pr.requests || []) if (Number.isSafeInteger(r.keyIndex) && r.keyIndex >= 0 && r.keyIndex < next) add(r.keyIndex);
  return keys;
}

let signerCache = null, signerPromise = null, activeClose = null, signerEpoch = 0;
function resetSignerCache() {
  signerEpoch++; // a signer still being built for the old choice must not be installed when it finishes
  signerCache = null;
  signerPromise = null;
  if (activeClose) { try { activeClose(); } catch {} activeClose = null; }
}
// Build the signer for a given choice ({ signer, nsec, bunker }) without touching the cache. A bunker gets
// its own pool, and everything is closed again if connecting fails (no leaked sockets).
async function buildSigner(cfg) {
  if (cfg.signer === 'nsec' && cfg.nsec) {
    const sk = hexToBytes(cfg.nsec);
    return withSelfCrypt({ type: 'nsec', sk, pubkey: getPublicKey(sk), sign: async (t) => finalizeEvent(t, sk) });
  }
  if (cfg.signer === 'nip07' && window.nostr) {
    const pk = await window.nostr.getPublicKey();
    const n44 = () => { if (!window.nostr.nip44) throw new Error('your signing extension can’t encrypt (NIP-44)'); return window.nostr.nip44; };
    return { type: 'nip07', pubkey: pk, sign: (t) => window.nostr.signEvent(t), enc: (txt) => n44().encrypt(pk, txt), dec: (ct) => n44().decrypt(pk, ct) };
  }
  if (cfg.signer === 'nip46' && cfg.bunker) {
    const bp = await parseBunkerInput(cfg.bunker.uri);
    if (!bp) throw new Error('invalid bunker URI');
    bp.relays = (bp.relays || []).filter(isRelayUrl); // same relay rules as everywhere else
    if (!bp.relays.length) throw new Error('invalid bunker URI');
    const bpool = new SimplePool();
    const bs = BunkerSigner.fromBunker(hexToBytes(cfg.bunker.clientSk), bp, { pool: bpool });
    const close = () => { try { bs.close?.(); } catch {} try { bpool.destroy?.(); } catch {} };
    try {
      await bs.connect().catch(() => {});
      const pk = await bs.getPublicKey();
      return { type: 'nip46', pubkey: pk, _close: close, sign: (t) => bs.signEvent(t), enc: (txt) => bs.nip44Encrypt(pk, txt), dec: (ct) => bs.nip44Decrypt(pk, ct) };
    } catch (e) { close(); throw e; }
  }
  // never fall back to the seed key when another identity was chosen but isn't ready (e.g. the
  // NIP-07 extension hasn't injected window.nostr yet): events would go out under the wrong key
  if (cfg.signer !== 'seed') throw new Error(cfg.signer === 'nip07' ? 'your signing extension isn’t ready yet' : 'your chosen signer isn’t available');
  const sk = seedSk(); if (!sk) throw new Error('wallet has no seed yet');
  return withSelfCrypt({ type: 'seed', sk, pubkey: getPublicKey(sk), sign: async (t) => finalizeEvent(t, sk) });
}
export function signer() {
  if (signerCache) return Promise.resolve(signerCache);
  if (signerPromise) return signerPromise;
  const epoch = signerEpoch;
  const p = (async () => {
    const sg = await buildSigner(N);
    // the choice changed while this was being built (e.g. an extension prompt left open): drop it
    if (epoch !== signerEpoch) { try { sg._close?.(); } catch {} throw new Error('the signer was changed, try again'); }
    signerCache = sg; activeClose = sg._close || null;
    return sg;
  })().finally(() => { if (signerPromise === p) signerPromise = null; });
  signerPromise = p;
  return p;
}
// NIP-44 encryption to our own key (NIP-60 wallet data), for signers that hold the key here
function withSelfCrypt(sg) {
  const ck = nip44.getConversationKey(sg.sk, sg.pubkey);
  return { ...sg, enc: async (txt) => nip44.encrypt(txt, ck), dec: async (ct) => nip44.decrypt(ct, ck) };
}
export async function setSigner(type, data) {
  let nextNsec = '', nextBunker = null;
  if (type === 'nsec') {
    const d = nip19.decode(String(data || '').trim());
    if (d.type !== 'nsec') throw new Error('not an nsec');
    nextNsec = bytesToHex(d.data);
  } else if (type === 'nip46') {
    const uri = String(data || '').trim();
    const bp = await parseBunkerInput(uri);
    if (!bp || !(bp.relays || []).some(isRelayUrl)) throw new Error('invalid bunker URI');
    nextBunker = { uri, clientSk: bytesToHex(generateSecretKey()) };
  } else if (type === 'nip07') {
    if (!window.nostr) throw new Error('no NIP-07 signing extension found');
  } else if (type !== 'seed') {
    throw new Error('unknown signer');
  }
  // a bunker is connected FIRST, before anything is changed: a dead or mistyped one leaves the current
  // setup exactly as it was. (The connection made here is the one that is kept, so a one-time bunker
  // secret is only used once.)
  const built = type === 'nip46' ? await buildSigner({ signer: type, nsec: nextNsec, bunker: nextBunker }) : null;
  N.signer = type;
  N.nsec = nextNsec;
  N.bunker = nextBunker;
  resetSignerCache();
  if (built) { signerCache = built; activeClose = built._close || null; }
  save();
  emit('signer');
}
export const npubOf = (pk) => nip19.npubEncode(pk);
export function nsecOfSigner() {
  if (N.signer === 'nsec' && N.nsec) return nip19.nsecEncode(hexToBytes(N.nsec));
  if (N.signer === 'seed' && seedSk()) return nip19.nsecEncode(seedSk());
  return '';
}
C.onSeedChange(() => { resetSignerCache(); });
// keys that can sign NUT-20 locked mint quotes (npub.cash locks to your nostr key)
C.setQuoteKeyProvider(() => {
  const ks = [];
  if (seedSk()) ks.push(bytesToHex(seedSk()));
  if (N.signer === 'nsec' && N.nsec) ks.push(N.nsec);
  return ks;
});

// Like pool.querySync, but also says how many relays really answered (sent EOSE within the time).
// querySync returns [] both for "nothing stored" and "nobody answered"; callers that act on an empty
// result (publishing a replaceable wallet event) need to tell the two apart.
export async function queryAnswered(urls, filter, ms = 6000) {
  const found = new Map();
  let answered = 0;
  const total = new Set(urls).size;
  await Promise.all([...new Set(urls)].map(async (url) => {
    try {
      const r = await pool.ensureRelay(url, { connectionTimeout: ms });
      await /** @type {Promise<void>} */ (new Promise((res, rej) => {
        let sub; const t = setTimeout(() => { try { sub?.close('timed out'); } catch {} rej(new Error('timed out')); }, ms);
        sub = r.subscribe([filter], {
          eoseTimeout: ms * 2, // our own timer decides; the library's fallback would count a silent relay as answered
          onevent: (ev) => found.set(ev.id, ev),
          oneose: () => { clearTimeout(t); answered++; try { sub.close(); } catch {} res(); },
        });
      }));
    } catch {}
  }));
  return { events: [...found.values()], answered, total };
}

export async function publish(ev, extra = []) {
  const own = relays(), more = remoteRelays(extra).filter((u) => !own.includes(u));
  // relays named by someone else get a throwaway pool without auto-reconnect, closed right after: otherwise a
  // single publish would leave a permanent, re-connecting link to a stranger's server
  const oneShot = more.length ? new SimplePool() : null;
  const res = await Promise.allSettled([...pool.publish(own, ev), ...(oneShot ? oneShot.publish(more, ev) : [])]);
  if (oneShot) { try { oneShot.close(more); } catch {} try { oneShot.destroy?.(); } catch {} }
  if (!res.some((r) => r.status === 'fulfilled')) throw new Error('no relay accepted the event');
  return ev;
}

/* ---------------- inbox: NIP-17 gift wraps + NIP-04 DMs ---------------- */
/** @type {{ close: () => void }[] | null} */
let inboxSub = null;
export function startInbox() {
  stopInbox();
  const keys = inboxKeys(); if (!keys.size) return;
  let restarting = false;
  if (!N.lastDM) { N.lastDM = now(); save(); }
  const seen = new Set(N.seenDM.map((e) => e.id));
  const mark = (ev) => {
    seen.add(ev.id); N.seenDM.push({ id: ev.id, t: ev.created_at });
    const cutoff = now() - 10 * 86400; N.seenDM = N.seenDM.filter((e) => e.t > cutoff).slice(-500);
    N.lastDM = Math.max(N.lastDM, Math.min(now(), ev.created_at)); save();
  };
  const onevent = (ev) => {
      if (seen.has(ev.id)) return;
      // too many unanswered incoming rows already (anyone can send unauthenticated DMs): leave this one for
      // later, unmarked, so it is picked up again once the rows are cleared, instead of being lost
      if (S.history.filter((x) => x.kind === 'ecash-in' && x.status === 'pending').length >= 100) return;
      // decrypt with the key it was sent to: the main one, or one payment request's own key
      const key = keys.get((ev.tags.find((t) => t[0] === 'p') || [])[1]);
      if (!key) return;
      mark(ev);
      let content = '';
      try {
        if (ev.kind === 1059) content = nip17.unwrapEvent(ev, key.sk).content;
        else content = nip04.decrypt(key.sk, ev.pubkey, ev.content);
      } catch { return; }
      // a payment to a request key we haven't handed out on this device (made before a restore, or on
      // another device): move the counter past it, and listen further ahead
      if (key.i >= keyNext() && !restarting) { S.pr.keyNext = key.i + 1; save(); restarting = true; setTimeout(() => { if (S.pr.enabled) startInbox(); }, 0); }
      handleMessage(content).catch((e) => console.warn('inbox', e));
  };
  // the main key and the request keys, a hundred per subscription
  const pks = [...keys.keys()];
  inboxSub = [];
  for (let j = 0; j < pks.length; j += REQ_CHUNK) {
    inboxSub.push(pool.subscribeMany(relays(), { kinds: [1059, 4], '#p': pks.slice(j, j + REQ_CHUNK), since: N.lastDM - 2 * 86400 }, { onevent }));
  }
}
export function stopInbox() { for (const s of inboxSub || []) { try { s.close(); } catch {} } inboxSub = null; }

async function handleMessage(msg) {
  let payload = null;
  try { payload = PaymentRequest.decodePayload(msg); } catch {}
  if (payload && Array.isArray(payload.proofs) && payload.proofs.length <= 500) {
    const memo = typeof payload.memo === 'string' ? payload.memo.slice(0, 280) : undefined;
    const token = getEncodedToken({ mint: payload.mint, proofs: normalizeProofAmounts(payload.proofs), unit: payload.unit || 'sat', ...(memo ? { memo } : {}) });
    const ours = S.pr.requests.find((r) => r.id === payload.id);
    return incoming(token, ours, payload);
  }
  const toks = (msg.match(/cashu[AB][A-Za-z0-9_\-=+/]+/g) || []);
  // one message can carry many tokens: look at a few, and stop once there are too many unanswered rows
  for (const t of toks.slice(0, 5)) {
    if (S.history.filter((x) => x.kind === 'ecash-in' && x.status === 'pending').length >= 100) break;
    await incoming(t, null, null);
  }
}
function satisfies(req, t) {
  if (!req) return true;
  if (req.unit && t.unit !== req.unit) return false;
  if (req.amount && t.amount < req.amount) return false;
  if (req.mint && normUrl(req.mint) !== t.mint) return false;
  return true;
}
// full NUT-18 check against our own request: amount after the mint's fees, the mint, and the
// "lock to my key" setting. Anything short is kept for the owner to look at, not claimed automatically.
async function fullySatisfies(req, t, token) {
  if (!req) return true;
  if (!satisfies(req, t)) return false;
  try {
    const w = await C.walletFor(t.mint, t.unit);
    const { proofs } = w.decodeToken(token);
    return w.isPaymentRequestSatisfied(decodePaymentRequest(req.encoded), proofs, req.amount ? undefined : 1, { privkeys: S.p2pk.map((k) => k.priv) });
  } catch (e) { console.warn('payment request check', e); return false; }
}
// Give up on a nutzap only when the mint itself said no for good (already spent, not our key, bad proofs).
// A timeout, a full disk, a counter clash after a restore or a busy mint is temporary: the nutzap would
// otherwise be marked seen, never retried, and go back to the sender after a week.
export const nutzapRefused = (e) => isMintOperationError(e) && !/already (been )?signed|rate|too many|try again|busy|unavailable/i.test(e?.message || '');
const incomingBusy = new Set();
async function incoming(token, req, payload) {
  if (!token || token.length > 200000 || incomingBusy.has(token) || S.history.some((h) => h.token === token)) return;
  incomingBusy.add(token);
  try {
    let t; try { t = C.parseToken(token); } catch { return; }
    const known = !!mintOf(t.mint);
    // Never auto-fetch mint metadata for unknown mints from unauthenticated incoming DMs (SSRF/IP-leak protection)
    const ok = known ? await fullySatisfies(req, t, token) : satisfies(req, t);
    const memo = (typeof payload?.memo === 'string' && payload.memo ? payload.memo : (req ? 'payment request' : 'nostr message')).slice(0, 280);
    const h = C.H({ kind: 'ecash-in', amount: t.amount, unit: t.unit, mint: t.mint, status: 'pending', token, memo, prId: req?.id, ...(req && !ok ? { warn: 'short' } : {}) });
    if (req) { req.payments = [...(req.payments || []), h.id]; save(); }
    if (S.pr.auto && known && ok) {
      try { await C.receiveEcash(t); emit('received', h); return; } catch (e) { console.warn(e); }
    }
    emit('incoming', h);
  } finally { incomingBusy.delete(token); }
}

/* ---------------- payment requests (NUT-18) ---------------- */
/** @param {{ amount?: number, unit?: string, memo?: string, mint?: string, lock?: boolean }} [opts] */
export function createRequest({ amount, unit = S.unit, memo, mint, lock } = {}) {
  const id = bytesToHex(crypto.getRandomValues(new Uint8Array(8)));
  let nut10;
  // a fresh lock key per request too: a shared one would tie your locked requests together
  if (lock) { const k = C.newP2pkKey(); k.used = true; k.request = true; nut10 = { kind: 'P2PK', data: k.pub, tags: [] }; }
  const keyIndex = keyNext();
  const rk = requestKey(keyIndex);
  if (!rk) throw new Error('wallet has no seed yet');
  const transport = [{ type: PaymentRequestTransportType.NOSTR, target: nprofile(rk.pk), tags: [['n', '17']] }];
  const pr = new PaymentRequest(transport, id, amount || undefined, unit, mint ? [mint] : undefined, memo || undefined, false, nut10);
  const encoded = pr.toEncodedRequest();
  S.pr.keyNext = keyIndex + 1;
  S.pr.requests.unshift({ id, encoded, amount: amount || 0, unit, memo: memo || '', mint: mint || '', lock: !!lock, ts: Date.now(), payments: [], keyIndex });
  S.pr.requests = S.pr.requests.slice(0, REQ_KEYS);
  save();
  if (S.pr.enabled) startInbox(); // (re)subscribe, now including this request's key
  return S.pr.requests[0];
}
export const isRequest = (s) => /^creq[ab]/i.test(s.trim());
export function decodeRequest(s) {
  const pr = decodePaymentRequest(s.trim());
  const unit = pr.unit || 'sat';
  if (!C.okUnit(unit)) throw new Error('invalid payment request unit');
  const amount = pr.amount ? pr.amount.toNumber() : 0;
  if (!Number.isSafeInteger(amount) || amount < 0) throw new Error('invalid payment request amount');
  const mints = (pr.mints || []).map(normUrl).filter((m) => { try { const u = new URL(m); return (u.protocol === 'https:' || u.protocol === 'http:') && !!u.hostname; } catch { return false; } });
  const tr = (pr.transport || []).find((t) => t.type === 'nostr' || t.type === 'post');
  return {
    raw: s.trim(), pr, id: pr.id, amount, unit,
    mints, memo: pr.description || '', lock: pr.nut10 && pr.nut10.kind === 'P2PK' ? pr.nut10.data : '',
    transport: tr || null, ours: S.pr.requests.some((r) => r.id === pr.id),
    // NUT-18: a list marked "preferred" (not strict) also accepts other mints, sometimes for a fee
    strict: pr.isMintListStrict !== false, methods: (pr.supportedMethods || []).map((m) => ({ method: m.method, fee: m.fee ? m.fee.toNumber() : 0 })),
  };
}
const meltMethodsOf = (url, unit) => (mintOf(url)?.info?.meltMethods || []).filter((m) => m.unit === unit).map((m) => m.method);
// can `url` pay request `r`?  listed mints always; others only if the list isn't strict and the mint
// can melt via one of the methods the request accepts (when it names any)
export function requestMintOk(r, url) {
  if (!r.mints.length || r.mints.includes(url)) return true;
  if (r.strict) return false;
  return !r.methods.length || r.methods.some((m) => meltMethodsOf(url, r.unit).includes(m.method));
}
// extra the payer adds when paying from a mint the request doesn't list (0 from a listed mint)
export function requestFee(r, url) {
  try { return r.pr.feesFor(url, meltMethodsOf(url, r.unit)).toNumber(); } catch { return 0; }
}
export function deleteRequest(id) { S.pr.requests = S.pr.requests.filter((r) => r.id !== id); save(); }
// create the token and deliver it over the request's transport, or with `deliver(token)` for a
// request that has none (a shop terminal read over NFC takes the token back the same way)
/** @param {any} r @param {number} amount @param {{ deliver?: (token: string) => Promise<any> }} [opts] */
export async function payRequest(r, amount, { deliver } = {}) {
  if (!r.transport && !deliver) throw new Error('this request has no way to deliver the payment');
  if (!requestMintOk(r, S.active)) throw new Error('select one of the mints the request accepts');
  if (r.unit !== S.unit) throw new Error(`the request is in ${r.unit}; switch unit first`);
  // Validate transport target BEFORE swapping/spending proofs
  let postUrl = null, nostrPk = null, nostrRelays = [];
  if (r.transport) {
    if (r.transport.type === 'post') {
      postUrl = C.safePublicUrl(r.transport.target, 'payment request endpoint').href;
    } else {
      let d;
      try { d = nip19.decode(r.transport.target); } catch { throw new Error('invalid Nostr recipient in payment request'); }
      if (d.type === 'nprofile') { nostrPk = d.data.pubkey; nostrRelays = remoteRelays(d.data.relays); }
      else if (d.type === 'npub') { nostrPk = d.data; }
      else throw new Error('invalid Nostr recipient in payment request');
    }
  }
  const fee = requestFee(r, S.active);
  const h = await C.sendEcash(amount + fee, { memo: r.memo || 'payment request', lockTo: r.lock || undefined });
  if (fee) { h.fee = (h.fee || 0) + fee; save(); }
  const w = await C.walletFor(h.mint, h.unit);
  const { proofs } = w.decodeToken(h.token);
  const rawMint = (r.pr.mints || []).find((m) => normUrl(m) === h.mint) || h.mint;
  const body = r.pr.encodePayload(rawMint, proofs, { unit: h.unit, memo: r.memo || undefined });
  try {
    if (!r.transport) { await deliver(h.token); h.memo = r.memo || 'shop terminal'; save(); return h; }
    if (r.transport.type === 'post') {
      const res = await fetch(postUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body, redirect: 'error', referrerPolicy: 'no-referrer' });
      if (!res.ok) throw new Error('recipient returned ' + res.status);
    } else {
      const ev = nip17.wrapEvent(seedSk() || generateSecretKey(), { publicKey: nostrPk }, body);
      await publish(ev, nostrRelays);
    }
    h.status = 'pending'; h.memo = 'payment request'; save();
    return h;
  } catch (e) {
    throw new Error(`${e.message || e}. The token is saved in your history; you can reclaim it.`);
  }
}

/* ---------------- npub.cash Lightning address ---------------- */
export function validNpcHost(h) {
  const s = String(h || '').trim();
  if (!s || /[/\\@\s]/.test(s)) return false;
  try {
    const u = C.safePublicUrl('https://' + s, 'npub.cash host');
    return u.protocol === 'https:' && u.pathname === '/' && !u.search && !u.hash;
  } catch { return false; }
}
const npcHost = () => { if (!validNpcHost(S.npc.host)) throw new Error('invalid npub.cash server host'); return S.npc.host.trim(); };
const npcUrl = (p) => `https://${npcHost()}${p}`;
async function npcFetch(path, opts = {}, authPath) {
  const s = await signer();
  const url = npcUrl(path);
  const authUrl = authPath ? npcUrl(authPath) : url;
  const token = await nip98.getToken(authUrl, opts.method || 'GET', (t) => s.sign(t), false);
  const r = await fetch(url, { ...opts, headers: { ...(opts.headers || {}), authorization: `Nostr ${token}` } });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.error) throw new Error(j.message || `npub.cash error ${r.status}`);
  return j;
}
export async function npcRefresh() {
  const s = await signer();
  const h = S.npc.host;
  S.npc.address = npubOf(s.pubkey) + '@' + h;
  const info = await npcFetch('/api/v2/user/info');
  const u = info.data.user;
  if (u.name) S.npc.address = u.name + '@' + h;
  S.npc.lock = !!u.lockQuote;
  if (u.mintUrl && mintOf(normUrl(u.mintUrl))) S.npc.mint = normUrl(u.mintUrl);
  else if (S.active) await npcSetMint(S.active);
  save();
  return S.npc;
}
// quote locking: npub.cash creates every incoming payment's quote locked to your nostr key (NUT-20),
// so only a wallet holding that key can claim it. blindsig can sign for it only when it holds the key
// itself (seed or pasted nsec), not through a browser extension or remote signer.
// read-only: what npub.cash currently has for the lock setting
export async function npcLockState() {
  const info = await npcFetch('/api/v2/user/info');
  S.npc.lock = !!info?.data?.user?.lockQuote; save();
  return S.npc.lock;
}
export const npcCanLock = () => (N.signer === 'seed' && !!seedSk()) || (N.signer === 'nsec' && !!N.nsec);
export async function npcSetLock(on) {
  if (on && !npcCanLock()) throw new Error('locking needs your nostr key in this wallet (seed or nsec), not an extension or remote signer');
  const j = await npcFetch('/api/v2/user/lock', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ lockQuotes: !!on }) });
  S.npc.lock = j?.data?.user?.lockQuote ?? !!on; save();
  return S.npc.lock;
}
// public description of what the server offers (username price, mint, whether it's on sale)
let npcInfoCache = null;
export async function npcInfo() {
  if (npcInfoCache && npcInfoCache.host === S.npc.host && Date.now() - npcInfoCache.at < 5 * 60e3) return npcInfoCache.data;
  const r = await fetch(npcUrl('/api/v2/info'));
  const j = await r.json();
  if (!r.ok || j.error) throw new Error(j.message || `npub.cash error ${r.status}`);
  npcInfoCache = { host: S.npc.host, at: Date.now(), data: j.data };
  return j.data;
}
export async function npcSetMint(url) {
  const j = await npcFetch('/api/v2/user/mint', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mint_url: url }) });
  void j; S.npc.mint = normUrl(url); save(); // the mint is the one we asked for, never what the server says it is
}
let npcBusy = false;
export async function npcSync() {
  if (!S.npc.enabled || npcBusy || stopped) return 0; // a stopped (or given-way) tab must not claim payments it can't save
  npcBusy = true;
  let added = 0;
  try {
    let offset = 0, totalQ = 0, latest = 0, pages = 0;
    do {
      const q = new URLSearchParams({ limit: '50', offset: String(offset) });
      if (S.npc.lastCheck) q.set('since', String(Math.max(0, S.npc.lastCheck - 1)));
      const j = await npcFetch('/api/v2/wallet/quotes?' + q, {}, '/api/v2/wallet/quotes');
      const page = j.data.quotes || [];
      totalQ = j.metadata?.total || 0; offset += page.length;
      for (const qt of page) {
        latest = Math.max(latest, qt.paidAt || qt.createdAt || 0);
        if (!qt.mintUrl || !/^https:\/\//i.test(String(qt.mintUrl).trim())) continue;
        if (typeof qt.quoteId !== 'string' || !qt.quoteId || !Number.isSafeInteger(qt.amount) || qt.amount <= 0) continue;
        const mint = normUrl(qt.mintUrl);
        if (S.history.some((h) => h.quote === qt.quoteId && h.mint === mint)) continue;
        // Only auto-claim from mints already trusted by the user (or their configured npub.cash mint)
        const trusted = !!mintOf(mint) || (S.npc.mint && normUrl(S.npc.mint) === mint);
        if (trusted && !mintOf(mint)) await C.addMint(mint).catch(() => {});
        const h = C.H({ kind: 'ln-in', amount: qt.amount, unit: 'sat', mint, status: 'pending', quote: qt.quoteId, request: qt.request, expiry: qt.expiresAt, memo: 'Lightning address' });
        added++;
        if (S.npc.auto && trusted && mintOf(mint)) { const st = await C.checkInvoice(h).catch(() => 'pending'); if (st === 'done') emit('received', h); }
      }
      if (!page.length) break;
    } while (offset < totalQ && ++pages < 40); // the server sets totalQ: never loop on its word alone
    if (latest) { S.npc.lastCheck = latest; save(); }
  } finally { npcBusy = false; }
  return added;
}

// live updates from npub.cash (same challenge/response protocol as cashu.me)
let npcWs = null, npcRetry = 0, npcRetryT = null, stopped = false, npcWsHost = '';
export function npcConnect() {
  if (npcWs && npcWsHost !== S.npc.host) npcDisconnect(); // server changed: drop the old socket
  if (!S.npc.enabled || npcWs || stopped || typeof WebSocket === 'undefined') return;
  if (!validNpcHost(S.npc.host)) return;
  const hostNow = S.npc.host.trim();
  const wsUrl = `wss://${hostNow}/api/v2/ws/quote`;
  let ws;
  try { ws = new WebSocket(wsUrl); } catch { return; }
  npcWs = ws; npcWsHost = hostNow;
  ws.onmessage = async (e) => {
    let m; try { m = JSON.parse(e.data); } catch { return; }
    try {
      if (m.type === 'challenge') {
        const p = m.payload, rich = p && typeof p === 'object';
        const authUrl = rich ? p.url : wsUrl, method = rich ? String(p.method || 'GET').toUpperCase() : 'GET';
        if (method !== 'GET') { ws.close(); return; }
        const u = new URL(authUrl), exp = new URL(wsUrl);
        if (!['https:', 'wss:'].includes(u.protocol) || u.hostname !== exp.hostname || u.port !== exp.port || u.pathname !== exp.pathname || u.search || u.hash) { ws.close(); return; }
        const sg = await signer();
        const token = await nip98.getToken(authUrl, 'GET', (t) => sg.sign(t), false);
        if (ws.readyState === 1) ws.send(JSON.stringify(rich ? { type: 'challenge-response', payload: `Nostr ${token}` } : { type: 'auth', token: `Nostr ${token}` }));
      } else if (m.type === 'ok' || m.type === 'challenge-success') { npcRetry = 0; npcSync().catch(() => {}); }
      else if (m.type === 'update') npcSync().catch(() => {});
      else if (m.type === 'error') ws.close();
    } catch { ws.close(); }
  };
  ws.onclose = () => {
    // a socket we already replaced or dropped: don't clear the current one or schedule a second reconnect
    if (npcWs !== ws) return;
    npcWs = null;
    if (S.npc.enabled && !stopped) { clearTimeout(npcRetryT); npcRetryT = setTimeout(npcConnect, Math.min(30000, 1000 * 2 ** npcRetry++)); }
  };
}
function npcDisconnect() { clearTimeout(npcRetryT); const ws = npcWs; npcWs = null; try { ws?.close(); } catch {} }
// claim a username: npub.cash answers 402 with a cashu payment request in X-Cashu
async function npcUsernameCall(name, token) {
  const sg = await signer();
  const url = npcUrl('/api/v2/user/username');
  const auth = await nip98.getToken(url, 'POST', (t) => sg.sign(t), false);
  const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', authorization: `Nostr ${auth}`, ...(token ? { 'X-Cashu': token } : {}) }, body: JSON.stringify({ username: name }) });
  const j = await r.json().catch(() => ({}));
  if (r.status === 402 && !token) { const creq = r.headers.get('X-Cashu'); if (!creq) throw new Error('npub.cash did not return a payment request'); return { creq }; }
  if (!r.ok || j.error) throw new Error(j.message || `npub.cash error ${r.status}`);
  S.npc.address = `${j?.data?.user?.name || name}@${npcHost()}`; save();
  return { done: true };
}
export const npcUsernameQuote = (name) => npcUsernameCall(name);
// npub.cash checks the token's mint letter for letter and reads tokens with an older cashu-ts, so pay
// with a classic (cashuA, full keyset ids) token carrying the mint address exactly as it was asked for
// chunked base64url: avoids call-stack overflow on large proof arrays
const b64url = (str) => {
  const u8 = new TextEncoder().encode(str);
  let bin = '';
  for (let i = 0; i < u8.length; i += 0x8000) bin += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};
const plainAmount = (a) => (a && typeof a === 'object' && a.toNumber ? a.toNumber() : Number(a));
function classicToken(mint, proofs, unit, memo) {
  const ps = proofs.map((p) => ({ id: p.id, amount: plainAmount(p.amount), secret: p.secret, C: p.C, ...(p.witness ? { witness: typeof p.witness === 'string' ? p.witness : JSON.stringify(p.witness) } : {}) }));
  return 'cashuA' + b64url(JSON.stringify({ token: [{ mint, proofs: ps }], unit, ...(memo ? { memo } : {}) }));
}
// npub.cash's server (cashu-ts 2.8) can't read ecash on the newer "01…" keysets: it would need the
// mint's key list, which it doesn't pass. So pay with an older "00…" keyset if the mint still has one.
export async function npcPayableKeyset(url, unit) {
  await C.refreshMint(url).catch(() => {});
  const ks = (mintOf(url)?.keysets || []).filter((k) => k.unit === unit && k.active);
  const old = ks.find((k) => /^00/.test(k.id));
  return old ? old.id : ks.length ? null : undefined; // id, null = can't, undefined = unknown
}
export async function npcBuyUsername(name, creq) {
  const r = decodeRequest(creq);
  if (r.unit !== S.unit) throw new Error(`npub.cash wants ${r.unit}; switch unit first`);
  if (r.mints.length && !r.mints.includes(S.active)) throw new Error(`npub.cash only takes ecash from ${host(r.mints[0])}. Switch to that mint first.`);
  const raw = (r.pr.mints || []).find((m) => normUrl(m) === S.active) || S.active;
  const keysetId = await npcPayableKeyset(S.active, S.unit);
  const h = await C.sendEcash(r.amount, { memo: 'npub.cash username', ...(keysetId ? { keysetId } : {}) });
  const w = await C.walletFor(h.mint, h.unit);
  const { proofs } = w.decodeToken(h.token); // full keyset ids
  try {
    await npcUsernameCall(name, classicToken(raw, proofs, h.unit, 'npub.cash username'));
  } catch (e) {
    // npub.cash didn't take it: the ecash is still ours, so take it straight back
    let back = false, spent = false;
    try { await C.reclaim(h); back = true; } catch (er) { spent = /spent|already/i.test(String(er.message || er)); }
    if (spent) { h.status = 'claimed'; save(); throw new Error('The connection to npub.cash dropped after it received the payment. Reopen this page in a minute to see if your username is set.'); }
    const why = String(e.message || e).replace(/^Invalid payment:\s*/i, '');
    throw new Error(`npub.cash refused the payment (${why}). ${back ? 'Your sats are back in your wallet.' : 'The ecash is in your history; you can reclaim it there.'}`);
  }
  h.status = 'claimed'; save();
  return h;
}
export const ODELL = '04c915daefee38317fa734444acee390a8269fe5810b2241e5e6dd343dfbecc9';

/* ---------------- Nostr Wallet Connect (NIP-47) ---------------- */
const NWC_METHODS = ['pay_invoice', 'make_invoice', 'get_balance', 'get_info', 'list_transactions', 'lookup_invoice'];
const NWC_WINDOW = 300; // accept NWC requests within ±5 minutes to block replays after eviction
let nwcSub = null, nwcGen = 0;
let nwcQueue = Promise.resolve();
const enqueueNwc = (fn) => { const p = nwcQueue.then(fn, fn); nwcQueue = p.then(() => {}, () => {}); return p; };
export function nwcNewConnection(allowance = 1000) {
  const wsk = generateSecretKey(), csk = generateSecretKey();
  S.nwc.conn = { walletSk: bytesToHex(wsk), walletPk: getPublicKey(wsk), secret: bytesToHex(csk), clientPk: getPublicKey(csk), allowance, allowanceLeft: allowance, created: Date.now() };
  S.nwc.seen = []; save();
  return S.nwc.conn;
}
export const nwcString = (c = S.nwc.conn) => c ? `nostr+walletconnect://${c.walletPk}?${relays().map((r) => 'relay=' + encodeURIComponent(r)).join('&')}&secret=${c.secret}` : '';
export async function startNwc() {
  stopNwc();
  const gen = nwcGen;
  const c = S.nwc.conn; if (!S.nwc.enabled || !c || stopped) return;
  const wsk = hexToBytes(c.walletSk);
  try {
    const info = finalizeEvent({ kind: 13194, created_at: now(), content: NWC_METHODS.join(' '), tags: [['encryption', 'nip44_v2 nip04']] }, wsk);
    await publish(info);
  } catch (e) { console.warn('nwc info', e); }
  // stopped, restarted or handed to another tab while publishing: a second live subscription would
  // run every payment twice (and keep paying after stopAll), so only the latest start subscribes
  if (gen !== nwcGen || stopped || !S.nwc.enabled || S.nwc.conn !== c) return;
  // Normalize seen entries as { id, t } and prune by clock window rather than a fixed count
  let seenList = (S.nwc.seen || []).map((x) => (typeof x === 'string' ? { id: x, t: now() } : x)).filter((x) => x && x.id && x.t > now() - NWC_WINDOW * 2);
  const seen = new Set(seenList.map((x) => x.id));
  const createdSec = Math.floor((c.created || 0) / 1000);
  nwcSub = pool.subscribeMany(relays(), { kinds: [23194], authors: [c.clientPk], '#p': [c.walletPk], since: Math.max(createdSec, now() - NWC_WINDOW) }, {
    onevent: async (ev) => {
      // Only accept events from this connection's client key within the fresh replay window
      if (!S.nwc.enabled || seen.has(ev.id) || ev.pubkey !== S.nwc.conn?.clientPk || ev.pubkey !== c.clientPk) return;
      const curNow = now();
      if (ev.created_at < createdSec || Math.abs(curNow - ev.created_at) > NWC_WINDOW) return;
      const expTag = (ev.tags.find((t) => t[0] === 'expiration') || [])[1];
      if (expTag && Number(expTag) <= curNow) return;
      seen.add(ev.id);
      seenList.push({ id: ev.id, t: ev.created_at });
      const cutoff = curNow - NWC_WINDOW * 2;
      if (seenList.length > 64) {
        const drop = seenList.filter((x) => x.t <= cutoff);
        for (const d of drop) seen.delete(d.id);
        seenList = seenList.filter((x) => x.t > cutoff);
      }
      S.nwc.seen = seenList.filter((x) => x.t > cutoff);
      save();
      const enc = (ev.tags.find((t) => t[0] === 'encryption') || [])[1] === 'nip44_v2' ? 'nip44' : 'nip04';
      let cmd;
      try {
        const txt = enc === 'nip44' ? nip44.decrypt(ev.content, nip44.getConversationKey(wsk, ev.pubkey)) : nip04.decrypt(wsk, ev.pubkey, ev.content);
        cmd = JSON.parse(txt);
      } catch { return; }
      if (!cmd || typeof cmd !== 'object' || typeof cmd.method !== 'string') return;
      let res;
      try {
        const mutating = cmd.method === 'pay_invoice' || cmd.method === 'make_invoice';
        res = mutating ? await enqueueNwc(() => nwcHandle(cmd, c)) : await nwcHandle(cmd, c);
      } catch (e) { res = { result_type: cmd.method, error: { code: 'INTERNAL', message: String(e.message || e) } }; }
      const body = JSON.stringify(res);
      const content = enc === 'nip44' ? nip44.encrypt(body, nip44.getConversationKey(wsk, ev.pubkey)) : nip04.encrypt(wsk, ev.pubkey, body);
      const tags = [['p', ev.pubkey], ['e', ev.id]]; if (enc === 'nip44') tags.push(['encryption', 'nip44_v2']);
      await publish(finalizeEvent({ kind: 23195, created_at: now(), content, tags }, wsk)).catch((e) => console.warn('nwc reply', e));
      emit('nwc', { cmd, res });
    },
  });
}
export function stopNwc() { nwcGen++; try { nwcSub?.close(); } catch {} nwcSub = null; }
const payHash = (inv) => { try { return decodeBolt11(inv).sections.find((s) => s.name === 'payment_hash')?.value; } catch { return undefined; } };
function nwcTx(h) {
  return {
    type: h.kind === 'ln-in' ? 'incoming' : 'outgoing', invoice: h.request || '', description: h.memo || '', payment_hash: h.request ? payHash(h.request) : undefined,
    preimage: h.preimage || undefined, amount: h.amount * 1000, fees_paid: (h.fee || 0) * 1000,
    created_at: Math.floor(h.ts / 1000), settled_at: h.status === 'done' ? Math.floor(h.ts / 1000) : null, expires_at: h.expiry || undefined,
  };
}
async function nwcHandle(cmd, conn) {
  const m = cmd.method, p = (cmd.params && typeof cmd.params === 'object') ? cmd.params : {}, c = S.nwc.conn;
  const err = (code, message) => ({ result_type: m, error: { code, message } });
  if (!S.nwc.enabled || !c || (conn && c !== conn)) return err('UNAUTHORIZED', 'connection revoked');
  if (m === 'get_info') return { result_type: m, result: { alias: 'blindsig', color: '#6ee29b', pubkey: c.walletPk, network: 'mainnet', block_height: 1, block_hash: '', methods: NWC_METHODS } };
  if (m === 'get_balance') return { result_type: m, result: { balance: total('sat') * 1000 } };
  if (m === 'pay_invoice') {
    const mint = S.active;
    if (!mint) return err('INTERNAL', 'no active mint');
    const inv = typeof p.invoice === 'string' ? p.invoice.trim().toLowerCase() : '';
    if (!inv || !C.isInvoice(inv)) return err('OTHER', 'valid BOLT11 invoice required');
    const q = await C.quoteInvoice(inv, mint, 'sat');
    // Re-check connection & active mint after awaiting quote (prevents revoked connection or mint-switch race)
    if (!S.nwc.enabled || S.nwc.conn !== c || S.active !== mint) return err('UNAUTHORIZED', 'connection or active mint changed');
    const qAmt = q.amount.toNumber(), qRes = q.fee_reserve.toNumber();
    if (!(qAmt > 0)) return err('OTHER', 'invoice must have a positive amount');
    const w = await C.walletFor(mint, 'sat');
    let estInFee = 0;
    try {
      const held = getProofs(mint, 'sat');
      const sel = typeof w.selectProofsToSend === 'function' ? w.selectProofsToSend(held, qAmt + qRes, true) : null;
      estInFee = w.getFeesForProofs(sel?.send?.length ? sel.send : held).toNumber();
    } catch {}
    const need = qAmt + qRes + estInFee;
    if (need > c.allowanceLeft) return err('QUOTA_EXCEEDED', `allowance left: ${c.allowanceLeft} sat`);
    if (need > bal(mint, 'sat')) return err('INSUFFICIENT_BALANCE', 'not enough balance at the active mint');
    // take it off the allowance before paying, so requests that arrive together can't each spend it
    c.allowanceLeft -= need; save();
    let h;
    try { h = await C.payInvoice(q, 'Nostr Wallet Connect', mint, 'sat'); }
    catch (e) { c.allowanceLeft = Math.min(c.allowance, c.allowanceLeft + need); save(); throw e; } // nothing was paid
    // still in flight: keep it reserved until we know
    if (h.status !== 'done') return err('INTERNAL', 'payment pending');
    c.allowanceLeft = Math.min(c.allowance, Math.max(0, c.allowanceLeft + need - h.amount - (h.fee || 0))); save();
    return { result_type: m, result: { preimage: h.preimage || '', fees_paid: (h.fee || 0) * 1000 } };
  }
  if (m === 'make_invoice') {
    const mint = S.active;
    if (!mint) return err('INTERNAL', 'no active mint');
    const sats = Math.floor(Number(p.amount) / 1000);
    if (!Number.isSafeInteger(sats) || sats <= 0) return err('OTHER', 'positive amount required');
    const desc = typeof p.description === 'string' ? p.description.slice(0, 200) : 'Nostr Wallet Connect';
    const h = await C.createInvoice(sats, mint, 'sat', desc || 'Nostr Wallet Connect');
    watchInvoice(h);
    return { result_type: m, result: nwcTx(h) };
  }
  if (m === 'list_transactions') {
    const from = Math.max(0, Number(p.from) || 0), until = Number(p.until) || now();
    const lim = Math.min(100, Math.max(0, Math.floor(Number(p.limit) || 10)));
    const off = Math.max(0, Math.floor(Number(p.offset) || 0));
    const list = S.history.filter((h) => h.kind.startsWith('ln') && h.unit === 'sat')
      .filter((h) => { const t = h.ts / 1000; return t >= from && t <= until; })
      .filter((h) => (p.type !== 'incoming' && p.type !== 'outgoing') || (p.type === 'incoming') === (h.kind === 'ln-in'))
      .filter((h) => p.unpaid || h.status === 'done')
      .slice(off, off + lim).map(nwcTx);
    return { result_type: m, result: { transactions: list } };
  }
  if (m === 'lookup_invoice') {
    const inv = typeof p.invoice === 'string' && p.invoice.trim() ? p.invoice.trim() : '';
    const hash = (typeof p.payment_hash === 'string' && p.payment_hash.trim()) || (inv ? payHash(inv) : null);
    if (!inv && !hash) return err('NOT_FOUND', 'invoice or payment_hash required');
    const h = S.history.find((x) => x.request && ((inv && x.request === inv) || (hash && payHash(x.request) === hash)));
    return h ? { result_type: m, result: nwcTx(h) } : err('NOT_FOUND', 'invoice not found');
  }
  return err('NOT_IMPLEMENTED', 'method not supported');
}
export function watchInvoice(h, ms = 15 * 60e3) {
  const end = Date.now() + ms;
  const tick = async () => {
    if (h.status !== 'pending' || Date.now() > end || stopped) return;
    try { const s = await C.checkInvoice(h); if (s === 'done') { emit('received', h); return; } } catch {}
    setTimeout(tick, 4000);
  };
  setTimeout(tick, 2500);
}

/* ---------------- mint discovery + reviews (NIP-87) ---------------- */
const parseReview = (content) => {
  const m = (content || '').match(/^\s*\[(\d)\s*\/\s*5\]\s*([\s\S]*)$/);
  if (!m) return { rating: null, comment: content || '' };
  const r = parseInt(m[1], 10);
  return { rating: r >= 1 && r <= 5 ? r : null, comment: m[2].trim() };
};
const uTag = (ev) => ev.tags
  .filter((t) => t[0] === 'u' && typeof t[1] === 'string' && t[1].trim() && (!t[2] || t[2] === 'cashu'))
  .map((t) => {
    try {
      const u = new URL(normUrl(t[1]));
      return u.protocol === 'https:' && u.hostname ? (u.origin + u.pathname).replace(/\/+$/, '') : '';
    } catch { return ''; }
  }).filter(Boolean);
export async function discoverMints() {
  const [ann, recs] = await Promise.all([
    pool.querySync(relays(), { kinds: [38172], limit: 2000 }, { maxWait: 6000 }),
    pool.querySync(relays(), { kinds: [38000], '#k': ['38172'], limit: 3000 }, { maxWait: 6000 }),
  ]);
  const map = new Map();
  const get = (url) => { if (!map.has(url)) map.set(url, { url, reviews: [], announced: false, info: null, _at: 0 }); return map.get(url); };
  for (const ev of ann) for (const u of uTag(ev)) {
    const m = get(u); m.announced = true;
    // The content of an announcement is not authenticated (anyone can publish one for any mint), so it is never
    // used for names or descriptions: the list shows the mint's address. Details come from the mint itself once added.
  }
  const latest = new Map(); // one review per author per mint
  for (const ev of recs) for (const u of uTag(ev)) {
    if (!/^https?:\/\//.test(u)) continue;
    const k = ev.pubkey + '|' + u;
    if (!latest.has(k) || latest.get(k).created_at < ev.created_at) latest.set(k, { ...ev, _u: u });
  }
  for (const ev of latest.values()) {
    const { rating, comment } = parseReview(ev.content);
    get(ev._u).reviews.push({ pubkey: ev.pubkey, rating, comment, at: ev.created_at });
  }
  const wot = N.wot ? new Set(N.wot.pubkeys) : null;
  return [...map.values()].map((m) => {
    const rs = m.reviews.filter((r) => r.rating), wr = wot ? m.reviews.filter((r) => wot.has(r.pubkey)) : [];
    return { ...m, count: m.reviews.length, avg: rs.length ? rs.reduce((a, r) => a + r.rating, 0) / rs.length : 0, wotCount: wr.length };
  }).sort((a, b) => b.wotCount - a.wotCount || b.count - a.count || b.avg - a.avg);
}
export async function mintReviews(url) {
  const all = await discoverMintsFor(url);
  const wot = N.wot ? new Set(N.wot.pubkeys) : null;
  return all.map((r) => ({ ...r, trusted: wot ? wot.has(r.pubkey) : false })).sort((a, b) => b.at - a.at);
}
async function discoverMintsFor(url) {
  const evs = await pool.querySync(relays(), { kinds: [38000], '#k': ['38172'], '#u': [url, url + '/'], limit: 500 }, { maxWait: 5000 });
  const latest = new Map();
  for (const ev of evs) if (!latest.has(ev.pubkey) || latest.get(ev.pubkey).created_at < ev.created_at) latest.set(ev.pubkey, ev);
  return [...latest.values()].map((ev) => ({ pubkey: ev.pubkey, ...parseReview(ev.content), at: ev.created_at }));
}
export async function publishReview(url, rating, text) {
  const s = await signer();
  let content = ''; if (rating) content += `[${rating}/5]`; if (text) content += (content ? ' ' : '') + text.trim();
  const tags = [['k', '38172'], ['u', url, 'cashu']];
  const m = mintOf(url); if (m?.pubkey) tags.push(['d', m.pubkey]);
  const ev = await s.sign({ kind: 38000, created_at: now(), content, tags });
  return publish(ev);
}

/* ---------------- web of trust ---------------- */
/** @param {string} [rootNpubOrHex] @param {(msg: string) => void} [onProgress] */
export async function buildWot(rootNpubOrHex, onProgress = () => {}) {
  let root = rootNpubOrHex?.trim();
  if (!root) root = (await signer()).pubkey;
  else if (/^npub1/i.test(root)) {
    const d = /** @type {any} */ (nip19.decode(root));
    if (d.type !== 'npub') throw new Error('Enter a valid npub or 64-character hex public key');
    root = d.data;
  } else if (/^[0-9a-f]{64}$/i.test(root)) {
    root = root.toLowerCase();
  } else {
    throw new Error('Enter a valid npub or 64-character hex public key');
  }
  const contacts = async (authors) => {
    const evs = await pool.querySync(relays(), { kinds: [3], authors }, { maxWait: 6000 });
    const latest = new Map();
    for (const e of evs) if (!latest.has(e.pubkey) || latest.get(e.pubkey).created_at < e.created_at) latest.set(e.pubkey, e);
    return [...latest.values()].flatMap((e) => e.tags.filter((t) => t[0] === 'p' && /^[0-9a-f]{64}$/.test(t[1])).map((t) => t[1]));
  };
  const hop1 = [...new Set(await contacts([root]))];
  onProgress(`${hop1.length} follows`);
  const set = new Set([root, ...hop1]);
  for (let i = 0; i < hop1.length && set.size < 20000; i += 150) {
    (await contacts(hop1.slice(i, i + 150))).forEach((p) => set.add(p));
    onProgress(`${Math.min(i + 150, hop1.length)} / ${hop1.length} · ${set.size} keys`);
  }
  N.wot = { root, pubkeys: [...set].slice(0, 20000), updated: Date.now() }; save();
  return N.wot.pubkeys.length;
}

/* ---------------- mint list backup (kind 30078, same as cashu.me) ---------------- */
function backupKeys(mnemonic = S.mnemonic) {
  const seed = mnemonicToSeedSync(mnemonic);
  const sep = new TextEncoder().encode('cashu-mint-backup');
  const buf = new Uint8Array(seed.length + sep.length); buf.set(seed); buf.set(sep, seed.length);
  const sk = sha256(buf);
  return { sk, pk: getPublicKey(sk) };
}
export async function backupMints() {
  if (!N.backup || !S.mnemonic || !S.mints.length) return false;
  const { sk, pk } = backupKeys();
  const ts = now();
  const content = nip44.encrypt(JSON.stringify({ mints: S.mints.map((m) => m.url), timestamp: ts }), nip44.getConversationKey(sk, pk));
  await publish(finalizeEvent({ kind: 30078, created_at: ts, content, tags: [['d', 'mint-list'], ['client', 'cashu.me']] }, sk));
  N.backupTs = ts; save();
  return true;
}
export async function findBackedUpMints(mnemonic = S.mnemonic) {
  const { sk, pk } = backupKeys(mnemonic);
  const evs = await pool.querySync(relays(), { kinds: [30078], authors: [pk], '#d': ['mint-list'], limit: 10 }, { maxWait: 6000 });
  const urls = new Set();
  for (const ev of evs) { try { JSON.parse(nip44.decrypt(ev.content, nip44.getConversationKey(sk, pk))).mints.forEach((u) => urls.add(normUrl(u))); } catch {} }
  return [...urls];
}

/* ---------------- nutzaps (NIP-61) ---------------- */
// Receiving: we publish kind 10019 (our relays, mints, and a P2PK key just for nutzaps) and listen
// for kind 9321 events tagged with our pubkey; their proofs are locked to that key, so we redeem them.
// Sending: read their 10019, lock ecash to their key on a mint they accept, and publish a 9321.
const NZ = liveSlice('nutzap', () => ({ enabled: false, since: 0, seen: [] }));
const xonly = (pub) => (pub.length === 66 ? pub.slice(2) : pub);
const lockKeyOf = (k) => (k.length === 64 ? '02' + k : k);
export const nutzapsOn = () => !!NZ.enabled;
export function nutzapKey() {
  let k = S.p2pk.find((x) => x.nutzap);
  // a key with an even y, so the x-only key we publish and the 02-prefixed lock are the same key
  while (!k) { const c = C.newP2pkKey(); if (c.pub.startsWith('02')) { c.nutzap = true; c.used = true; k = c; } else S.p2pk = S.p2pk.filter((x) => x !== c); }
  save(); return k;
}
async function publishNutzapInfo(on) {
  const sg = await signer();
  const tags = on ? [
    ...relays().map((r) => ['relay', r]),
    ...S.mints.filter((m) => (m.units || ['sat']).includes('sat')).map((m) => ['mint', m.url, 'sat']),
    ['pubkey', xonly(nutzapKey().pub)],
  ] : [];
  return publish(await sg.sign({ kind: 10019, created_at: now(), tags, content: '' }));
}
export async function nutzapEnable(on) {
  if (on) { await publishNutzapInfo(true); NZ.enabled = true; NZ.pubHash = JSON.stringify([relays(), S.mints.map((m) => m.url), N.signer, N.bunker?.uri || '']); if (!NZ.since) NZ.since = now() - 3 * 86400; }
  else { NZ.enabled = false; await publishNutzapInfo(false).catch(() => {}); }
  save(); startNutzaps();
}
// keep the published mint list in step with ours
export async function nutzapRefreshInfo() { if (NZ.enabled) await publishNutzapInfo(true); }
let nzSub = null, nzGen = 0;
export function stopNutzaps() { nzGen++; try { nzSub?.close(); } catch {} nzSub = null; nzQueue.length = 0; }
export async function startNutzaps() {
  stopNutzaps();
  const gen = nzGen;
  if (!NZ.enabled || stopped) return;
  let pk; try { pk = (await signer()).pubkey; } catch { return; }
  if (gen !== nzGen || stopped || !NZ.enabled) return; // restarted or stopped meanwhile: don't leak a second subscription
  // our mints or relays changed since we last published: publish again
  const hash = JSON.stringify([relays(), S.mints.map((m) => m.url), N.signer, N.bunker?.uri || '']);
  if (NZ.pubHash !== hash) { publishNutzapInfo(true).then(() => { NZ.pubHash = hash; save(); }).catch(() => {}); }
  nzSub = pool.subscribeMany(relays(), { kinds: [9321], '#p': [pk], since: Math.max(0, (NZ.since || now()) - 86400) }, {
    onevent: (ev) => { queueNutzap(ev); },
  });
}
const nzBusy = new Set();
// oldest nutzap that failed on a network error: `since` must not move past it. Persisted so a reload
// can't skip it; ignored after a week (nutzap locks have expired by then anyway).
const nzRetryAt = () => (NZ.retryAt && NZ.retryAt > now() - 7 * 86400 ? NZ.retryAt : Infinity);
async function redeemNutzap(ev) {
  if (NZ.seen.includes(ev.id) || nzBusy.has(ev.id)) return;
  nzBusy.add(ev.id);
  try {
    const tag = (k) => (ev.tags.find((t) => t[0] === k) || [])[1];
    const url = normUrl(tag('u') || ''), unit = tag('unit') || 'sat';
    const proofs = ev.tags.filter((t) => t[0] === 'proof').map((t) => { try { return JSON.parse(t[1]); } catch { return null; } }).filter(Boolean);
    // Clamp NZ.since to now() so a forged future created_at can never poison nutzap sync permanently
    const done = () => { if (NZ.tries) delete NZ.tries[ev.id]; NZ.seen = [ev.id, ...NZ.seen].slice(0, 500); NZ.since = Math.max(NZ.since || 0, Math.min(now(), ev.created_at, nzRetryAt())); if (NZ.retryAt && ev.created_at <= NZ.retryAt) NZ.retryAt = 0; save(); };
    if (!url || !C.okUnit(unit) || !proofs.length || !mintOf(url)) return done(); // only from mints we listed
    let t;
    try { t = C.parseToken(getEncodedToken({ mint: url, proofs, unit, memo: ev.content || undefined })); }
    catch { return done(); } // malformed proof payload: mark done so it doesn't error forever
    let h;
    // a network hiccup: try again next time; anything else (spent, not our key, bad proofs): give up on it
    try { h = await C.receiveEcash(t); } catch (e) { const n = ((NZ.tries ||= {})[ev.id] || 0) + 1; NZ.tries[ev.id] = n; if (nutzapRefused(e) || n >= 8) done(); else { NZ.retryAt = Math.min(nzRetryAt(), ev.created_at); save(); } throw e; }
    h.nutzap = { from: ev.pubkey, id: ev.id }; if (ev.content) h.memo = ev.content.slice(0, 140);
    done(); emit('nutzap', h);
  } finally { nzBusy.delete(ev.id); }
}
// someone's nutzap info: the key to lock to, the mints they accept, the relays they read
export async function nutzapInfo(target) {
  const d = /** @type {any} */ (nip19.decode(target.trim().replace(/^nostr:/i, '')));
  const pk = d.type === 'npub' ? d.data : d.type === 'nprofile' ? d.data.pubkey : null;
  if (!pk) throw new Error('not an npub');
  const extra = d.type === 'nprofile' ? remoteRelays(d.data.relays) : [];
  const evs = await pool.querySync([...new Set([...relays(), ...extra])], { kinds: [10019], authors: [pk] }, { maxWait: 5000 });
  const ev = evs.sort((a, b) => b.created_at - a.created_at)[0];
  const key = ev && (ev.tags.find((t) => t[0] === 'pubkey') || [])[1];
  if (!ev || !key || !/^(02|03)?[0-9a-f]{64}$/i.test(key)) return { pk, ok: false };
  return {
    pk, ok: true, key: lockKeyOf(key),
    mints: ev.tags.filter((t) => t[0] === 'mint' && t[1] && (!t[2] || t.slice(2).includes('sat'))).map((t) => normUrl(t[1])),
    relays: ev.tags.filter((t) => t[0] === 'relay' && /^wss:\/\//i.test(t[1] || '')).map((t) => t[1]),
  };
}
// the mint to send from: one they accept where we have enough
export function nutzapMint(info, amount) {
  const ok = info.mints.filter((u) => mintOf(u) && bal(u, 'sat') >= amount);
  return ok.includes(S.active) ? S.active : ok.sort((a, b) => bal(b, 'sat') - bal(a, 'sat'))[0] || null;
}
export async function sendNutzap(info, amount, comment, url) {
  // ecash on a mint they don't list can't be redeemed by them (it would sit locked to their key for a week)
  if (!info || !info.ok || !info.key || !(info.mints || []).includes(url)) throw new Error('they don’t accept ecash from this mint');
  // Pass mint & unit explicitly so we never mutate global S.active / S.unit across await
  const h = await C.sendEcash(amount, { mint: url, unit: 'sat', lockTo: info.key, returnAfter: 7 * 864e5, memo: comment || undefined });
  const proofs = (await C.tokenProofs(h.token, url, 'sat')).map((p) => ({ id: p.id, amount: p.amount.toNumber ? p.amount.toNumber() : Number(p.amount), secret: p.secret, C: p.C }));
  const sg = await signer();
  const ev = await sg.sign({ kind: 9321, created_at: now(), content: comment || '', tags: [...proofs.map((p) => ['proof', JSON.stringify(p)]), ['u', url], ['unit', 'sat'], ['p', info.pk]] });
  await publish(ev, info.relays);
  h.nutzap = { to: info.pk, id: ev.id }; save();
  return h;
}

/* ---------------- lifecycle ---------------- */
let npcTimer = null;
// other modules (Nostr wallet sync) start and stop along with the rest
const hooks = [];
export const onLifecycle = (start, stop) => hooks.push({ start, stop });
export function stopAll() {
  stopped = true; stopInbox(); stopNwc(); stopNutzaps(); clearInterval(npcTimer); npcDisconnect(); resetSignerCache();
  clearInterval(relayWatch); relayWatch = null; clearInterval(nip07Wait); nip07Wait = null;
  hooks.forEach((h) => { try { h.stop(); } catch {} });
}
// a signing extension can inject window.nostr a moment after the page loads: wait for it, then start again
let nip07Wait = null;
function waitForNip07() {
  if (nip07Wait || N.signer !== 'nip07' || window.nostr) return;
  let tries = 0;
  nip07Wait = setInterval(() => {
    if (window.nostr || ++tries > 60 || stopped || N.signer !== 'nip07') { clearInterval(nip07Wait); nip07Wait = null; if (window.nostr && !stopped) startAll(); }
  }, 500);
}
// A relay that reconnects by itself resumes subscriptions only from "now" on, so a NIP-17 payment that was
// back-dated and sent during the gap would be filtered out: when any relay comes back, listen again from lastDM.
let relayUp = new Set(), relayWatch = null;
function watchRelays() {
  if (relayWatch) return;
  relayWatch = setInterval(() => {
    if (stopped) return;
    const up = new Set([...pool.listConnectionStatus().entries()].filter(([, ok]) => ok).map(([u]) => u));
    const back = [...up].some((u) => !relayUp.has(u) && relays().includes(u)) && relayUp.size > 0;
    relayUp = up;
    if (back) { if (S.pr.enabled) startInbox(); startNutzaps().catch(() => {}); }
  }, 15000);
}
export function startAll() {
  if (!S.mnemonic) return;
  stopped = false;
  waitForNip07(); watchRelays();
  hooks.forEach((h) => { try { h.start(); } catch {} });
  if (S.pr.enabled) startInbox(); else stopInbox();
  if (S.nwc.enabled) startNwc(); else stopNwc();
  startNutzaps().catch(() => {});
  clearInterval(npcTimer);
  if (S.npc.enabled) { npcSync().catch(() => {}); npcConnect(); npcTimer = setInterval(() => { if (!document.hidden) npcSync().catch(() => {}); }, 120000); }
  else npcDisconnect();
}
document.addEventListener('visibilitychange', () => { if (!document.hidden && S.npc.enabled && !stopped) npcSync().catch(() => {}); });
export { fmt, host, getTokenMetadata };

// Nutzap redeems run a few at a time: a flood of junk events (anyone can publish kind 9321 naming your mint) must not
// turn into a flood of simultaneous swap attempts.
const NZ_PARALLEL = 3, NZ_QUEUE_MAX = 200;
let nzActive = 0; const nzQueue = [];
export function queueNutzap(ev) {
  // a dropped event is not marked seen; remember how far back to look so a later one can't move the window past it
  if (nzQueue.length >= NZ_QUEUE_MAX) { NZ.retryAt = Math.min(nzRetryAt(), ev.created_at); return; }
  nzQueue.push(ev); pumpNutzaps();
}
function pumpNutzaps() {
  while (nzActive < NZ_PARALLEL && nzQueue.length) {
    const ev = nzQueue.shift(); nzActive++;
    redeemNutzap(ev).catch((e) => console.error('nutzap', e)).finally(() => { nzActive--; pumpNutzaps(); });
  }
}
export const _nutzapLoad = () => ({ active: nzActive, queued: nzQueue.length }); // for tests
// a different signer is a different identity: listen for its nutzaps and publish its info
on('signer', () => { startNutzaps().catch(() => {}); });
