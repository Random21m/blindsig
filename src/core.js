// Wallet logic: mints, units, Lightning, ecash, P2PK, swaps, multinut, restore.
import {
  Wallet, getEncodedToken, getTokenMetadata, serializeProofs, deserializeProofs,
  getP2PKExpectedWitnessPubkeys, getPubKeyFromPrivKey, OutputData, Amount, setGlobalRequestOptions,
  verifyMintSignatures, maybeDeriveP2BKPrivateKeys, LockBuilder, serializeSwapPreview, deserializeSwapPreview, createHTLCHash, AuthManager, OIDCAuth, isMintOperationError,
} from '@cashu/cashu-ts';
import { sha256 } from '@noble/hashes/sha2.js';
import { mnemonicToSeedSync } from '@scure/bip39';
import { bech32, base64urlnopad } from '@scure/base';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { decode as decodeBolt11 } from 'light-bolt11-decoder';
import { bytesToHex, hexToBytes, randomBytes } from '@noble/hashes/utils.js';
import {
  S, save, flushSave, getProofs, setProofs, addProofs, sum, bal, mintOf, host, uid, normUrl, fmt,
} from './store.js';

// Per-(mint, unit) async mutex to serialize proof-mutating operations and prevent concurrent
// snapshots from clobbering newly received proofs or double-spending the same inputs.
const proofLocks = new Map();
export function withProofLock(url, unit, fn) {
  const k = `${url}|${unit}`;
  const prev = proofLocks.get(k) || Promise.resolve();
  const next = prev.then(fn, fn);
  const settled = next.then(() => {}, () => {});
  proofLocks.set(k, settled);
  settled.then(() => { if (proofLocks.get(k) === settled) proofLocks.delete(k); });
  return next;
}
// Delta proof replacement: removes only exact spent input secrets and appends new proofs,
// preserving any concurrent receives that landed while a mint request was in flight.
function replaceProofs(url, unit, removed, added = []) {
  const drop = new Set((removed || []).map((p) => p.secret));
  const cur = getProofs(url, unit).filter((p) => !drop.has(p.secret));
  const seen = new Set(cur.map((p) => p.secret));
  const fresh = (added || []).filter((p) => !seen.has(p.secret));
  setProofs(url, [...cur, ...fresh], unit);
}

// a mint that stops answering gets 45 s, not the library's 5 minutes. A Lightning payment that is
// still running after that is not lost: it is recorded as in flight and settles later.
setGlobalRequestOptions({ requestTimeout: 45000 });

/* ---------------- seed + counters ---------------- */
let SEED = S.mnemonic ? mnemonicToSeedSync(S.mnemonic) : null;
// Counters and recovery notes go to disk before the mint sees outputs made from them (NUT-13): a
// crash right after must never hand the same numbers out again, and the note must be there to find
// the outputs. If the write fails the request is not sent at all.
const mustSave = async (undo) => {
  save();
  if (await flushSave()) return;
  undo && undo();
  throw new Error('Could not save the wallet on this device, so nothing was sent to the mint. Free up some storage and try again.');
};
const reserveWith = async (note, id, n) => {
  const start = S.counters[id] || 0;
  if (!(n > 0)) return { start, count: n };
  S.counters[id] = start + n;
  const e = note ? note(id, start, n) : null;
  if (e) { (S.recover ||= []).push(e); if (S.recover.length > 200) S.recover.shift(); }
  await mustSave(e && (() => { S.recover = (S.recover || []).filter((x) => x.nid !== e.nid); }));
  return { start, count: n };
};
export const counterSource = {
  reserve: (id, n) => reserveWith(null, id, n),
  async reserveAt(id, start, count) {
    const cur = S.counters[id] || 0;
    if (start < cur) throw new Error(`counter ${start} already used for keyset ${id}`);
    S.counters[id] = start + count; await mustSave(); return { start, count };
  },
  async advanceToAtLeast(id, n) { if ((S.counters[id] || 0) < n) { S.counters[id] = n; save(); } },
  async snapshot() { return { ...S.counters }; },
  async setNext(id, n) { S.counters[id] = n; save(); },
};
export function setSeed(m, { resetCounters = true } = {}) {
  const changed = S.mnemonic && S.mnemonic !== m;
  S.mnemonic = m;
  if (changed && resetCounters) S.counters = {};
  save();
  SEED = mnemonicToSeedSync(m);
  wallets.clear();
  seedListeners.forEach((f) => f());
}
const seedListeners = [];
export const onSeedChange = (f) => seedListeners.push(f);
// ecash that may still arrive at a mint: payments or invoices in flight, unfinished requests, saved swaps.
// Removing the mint would strand it under a mint the wallet no longer lists.
export const mintBusy = (url) => S.history.some((h) => h.mint === url && h.status === 'pending' && (h.inflight || h.kind === 'ln-in' || h.kind === 'chain-in')) || (S.recover || []).some((x) => x.mint === url) || (S.swaps || []).some((x) => x.mint === url);
// requests whose answer we never saw (recovery notes for this seed, saved locked swaps): a new seed must not
// be switched to while any exist, because their counters and outputs belong to the current one
export const pendingRecovery = () => (S.swaps?.length || 0) + (S.recover || []).filter((x) => x.seed === seedTag()).length;
// nostr key derived like cashu.me: first 32 bytes of the BIP39 seed
export const seedNostrSk = () => (SEED ? SEED.slice(0, 32) : null);
// extra private keys that may unlock NUT-20 locked mint quotes (e.g. npub.cash)
let quoteKeyProvider = () => [];
export const setQuoteKeyProvider = (f) => { quoteKeyProvider = f; };

/* ---------------- outputs asked for, not yet received ---------------- */
// A swap or mint request that times out may still have gone through at the mint: the inputs are
// spent (or the quote issued) and the new ecash was signed, but the answer never arrived. The new
// ecash is made from the seed (NUT-13), so the mint can hand the signatures out again (NUT-09) if
// we know which counters were used. Each request notes them in S.recover before it is sent; the
// note is removed when the answer arrives, and recoverOutputs() picks up the ones left behind.
// The note is written by the wallet's counter source, in the same write as the counter, and only
// while a request that asked for notes (outputNote) is running at that mint and unit. Notes carry
// the seed they belong to: after a seed change the same counters mean other outputs.
const noteScopes = new Map(); // `mint|unit` -> requests running with notes
const scopeKey = (mint, unit) => `${mint}|${unit}`;
const seedTag = () => (SEED ? bytesToHex(sha256(SEED)).slice(0, 16) : '');
export function countersFor(mint, unit) {
  const note = (id, start, count) => (noteScopes.get(scopeKey(mint, unit)) > 0 ? { nid: uid(), mint, unit, id, start, count, seed: seedTag(), ts: Date.now() } : null);
  return { ...counterSource, reserve: (id, n) => reserveWith(note, id, n) };
}
export function outputNote(mint, unit) {
  const k = scopeKey(mint, unit), mine = new Set();
  let open = false;
  const close = () => { if (!open) return; open = false; const n = (noteScopes.get(k) || 1) - 1; if (n > 0) noteScopes.set(k, n); else noteScopes.delete(k); };
  const done = () => {
    close();
    if (!mine.size) return;
    S.recover = (S.recover || []).filter((x) => !mine.has(x.nid));
    mine.clear(); save();
  };
  return {
    // pass as onCountersReserved: picks out the notes written for this request
    cb: (u) => {
      if (!u || !(u.count > 0) || !u.keysetId) return;
      const tag = seedTag();
      for (const x of S.recover || []) if (x.mint === mint && x.unit === unit && x.id === u.keysetId && x.seed === tag && x.start >= u.start && x.start + x.count <= u.start + u.count) mine.add(x.nid);
    },
    // call in the same tick as storing the result, so both are saved together
    done,
    // the mint said no: nothing was signed. Anything else (timeout, lost connection): keep the note
    async run(fn) {
      if (!open) { open = true; noteScopes.set(k, (noteScopes.get(k) || 0) + 1); }
      try { return await fn(this.cb); }
      catch (e) { if (isMintOperationError(e)) done(); else close(); throw e; }
    },
  };
}
// forget a mint's notes (when the mint is removed from the wallet)
export function dropNotes(url) {
  if (!S.recover?.some((x) => x.mint === url) && !S.swaps?.some((x) => x.mint === url)) return;
  S.recover = (S.recover || []).filter((x) => x.mint !== url);
  S.swaps = (S.swaps || []).filter((x) => x.mint !== url); // a removed mint's saved swaps must not be carried out later
  save();
}
// a bare entry for a mint whose info can't be fetched right now: ecash must never sit under a mint
// the wallet doesn't list, where nothing shows or spends it
const mintStub = (url, unit) => ({ url, nick: '', motdSeen: '', name: '', pubkey: '', units: [unit], info: { description: '', description_long: '', motd: '', contact: [], icon_url: '', version: '', nuts: [], tos_url: '', urls: [], auth: null, mintMethods: [], meltMethods: [] }, keysets: [], updated: 0 });
async function listMint(url, unit) {
  if (!mintOf(url)) { try { await addMint(url); } catch {} }
  const m = mintOf(url);
  if (!m) { S.mints.push(mintStub(url, unit)); save(); }
  else if (!(m.units || ['sat']).includes(unit)) { m.units = [...(m.units || ['sat']), unit]; save(); }
}
let recovering = false;
export async function recoverOutputs(getWallet = walletFor, ensureMint = listMint) {
  if (recovering || !S.recover?.length) return 0;
  recovering = true;
  let got = 0;
  try {
    const tag = seedTag();
    for (const e of [...S.recover]) {
      const there = () => (S.recover || []).some((x) => x.nid === e.nid);
      const drop = () => { S.recover = (S.recover || []).filter((x) => x.nid !== e.nid); save(); };
      if (!e.nid) { drop(); continue; }
      // made under another seed: these counters now stand for other outputs. Kept, never applied.
      if (e.seed !== tag) continue;
      if (noteScopes.get(scopeKey(e.mint, e.unit)) > 0) continue; // a request is still running there
      try {
        const w = await getWallet(e.mint, e.unit);
        const { proofs } = await w.restore(e.start, e.count, { keysetId: e.id });
        // answered, forgotten or a new request started while we asked: not ours to handle any more
        if (!there() || seedTag() !== tag || noteScopes.get(scopeKey(e.mint, e.unit)) > 0) continue;
        // nothing signed: the request never went through. Give a slow mint a while before forgetting it
        if (!proofs.length) { if (Date.now() - e.ts > 15 * 60e3) drop(); continue; }
        const { unspent } = await w.groupProofsByState(proofs);
        // the mint must be listed in the wallet first (a swap-in interrupted before it was added, or
        // a mint removed since): ecash under an unlisted mint is neither shown nor spendable
        if (unspent.length) await ensureMint(e.mint, e.unit);
        if (!there() || seedTag() !== tag || noteScopes.get(scopeKey(e.mint, e.unit)) > 0) continue;
        await withProofLock(e.mint, e.unit, async () => {
          if (!there() || seedTag() !== tag || noteScopes.get(scopeKey(e.mint, e.unit)) > 0) return;
          const held = new Set(getProofs(e.mint, e.unit).map((p) => p.secret));
          for (const s of secretsInFlight(w, e.mint)) held.add(s); // ecash already inside a pending token or melt is not ours to re-add
          const fresh = unspent.filter((p) => !held.has(p.secret));
          addProofs(e.mint, fresh, e.unit); drop();
          got += sum(fresh);
          if (!fresh.length) return;
          // what that request spent is still listed in the wallet: take it out, or the balance counts both
          const all = getProofs(e.mint, e.unit); if (!all.length) return;
          try {
            const g = await w.groupProofsByState(all);
            if (g.spent.length) replaceProofs(e.mint, e.unit, g.spent, []);
          } catch {}
        });
      } catch (err) { console.warn('recover outputs', err); }
    }
  } finally { recovering = false; }
  return got;
}

/* ---------------- wallets ---------------- */
const wallets = new Map();
export const _wallets = wallets; // for tests: put a stand-in wallet under `${mint}|${unit}|main`
export function walletFor(url, unit = S.unit, seed = SEED, counters = counterSource) {
  const key = `${url}|${unit}|${seed === SEED ? 'main' : 'alt'}`;
  if (seed !== SEED) return makeWallet(url, unit, seed, counters);
  if (!wallets.has(key)) {
    const p = makeWallet(url, unit, seed, counters === counterSource ? countersFor(url, unit) : counters);
    wallets.set(key, p);
    p.catch(() => wallets.delete(key));
    // made from saved keys because the mint didn't answer: try the mint again in a minute
    p.then((w) => { if (w.fromCache) setTimeout(() => { if (wallets.get(key) === p) wallets.delete(key); }, 60000); }, () => {});
  }
  return wallets.get(key);
}
async function makeWallet(url, unit, seed, counters) {
  const c = (S.mintCache ||= {})[url];
  const auth = mintNeedsAuth(url) ? await authFor(url) : undefined;
  /** @type {Wallet & { authed?: boolean, fromCache?: boolean }} */
  const w = new Wallet(url, { unit, bip39seed: seed, counterSource: counters, ...(auth ? { authProvider: auth } : {}) });
  w.authed = !!auth;
  // offline (or the mint is down): carry on with the keys we saved last time, so offline sends and
  // checking the mint's signatures on ecash still work
  if (c && navigator.onLine === false) { w.loadMintFromCache(c.info, c.keys); w.fromCache = true; return w; }
  try { await w.loadMint(); } catch (e) { if (!c) throw e; w.loadMintFromCache(c.info, c.keys); w.fromCache = true; return w; }
  rememberKeys(url, w);
  return w;
}
// a mint's public keys, saved for offline use. Only active keysets keep their keys, to stay small;
// a keyset id is a hash of its keys, so saved keys never go stale.
function rememberKeys(url, w) {
  try {
    const cache = w.keyChain.cache, info = w.getMintInfo().cache;
    const keysets = cache.keysets.map((k) => (k.active ? k : { ...k, keys: undefined }));
    const sig = keysets.map((k) => `${k.id}${k.active ? '+' : '-'}${k.keys ? 'k' : ''}`).join();
    const old = (S.mintCache ||= {})[url];
    if (old && old.sig === sig) return;
    const entry = { sig, info, keys: { ...cache, keysets } };
    // the info comes from the mint as it sent it: a hostile one must not be able to bloat the saved state
    if (JSON.stringify(entry).length > 250000) return;
    S.mintCache[url] = entry;
    // keep keys only for mints in the wallet (and this one, which may be about to join)
    for (const u of Object.keys(S.mintCache)) if (u !== url && !mintOf(u)) delete S.mintCache[u];
    save();
  } catch (e) { console.warn('mint cache', e); }
}
export const dropWallets = () => wallets.clear();
const dropWalletsFor = (url) => { for (const k of [...wallets.keys()]) if (k.startsWith(url + '|')) wallets.delete(k); };
export function forgetMint(url) { dropWalletsFor(url); authMgrs.delete(url); }

/* ---------------- mint login (NUT-21 clear auth, NUT-22 blind auth) ---------------- */
// Some mints only serve people who log in with an account (OpenID Connect). The login gives a
// short-lived token, which the wallet uses only to fetch blind auth tokens; each protected request
// spends one of those, so the mint can't tie requests to the account. We keep the login's refresh
// token and the spare blind tokens, so a restart doesn't mean logging in again.
const authMgrs = new Map();
const authCfg = (url) => mintOf(url)?.info?.auth || null;
export const mintNeedsAuth = (url) => !!authCfg(url);
async function authFor(url) {
  if (authMgrs.has(url)) return authMgrs.get(url);
  const p = (async () => {
    const rec = ((S.mintAuth ||= {})[url] ||= {});
    const cfg = authCfg(url) || {};
    const am = new AuthManager(url, { desiredPoolSize: 10, maxPerMint: 10 });
    if (cfg.discovery) {
      // the record is looked up each time: logging out deletes it, and a new login starts a fresh one
      const recNow = () => ((S.mintAuth ||= {})[url] ||= {});
      const oidc = new OIDCAuth(cfg.discovery, { clientId: cfg.client || 'cashu-client', requestTimeout: 15000, onTokens: (t) => { const r = recNow(); if (t.refresh_token) r.refresh = t.refresh_token; delete r.expired; save(); } });
      am.attachOIDC(oidc); /** @type {any} */ (am).oidc = oidc;
      // a login provider that doesn't answer mustn't hold up the wallet: spare tokens still work
      if (rec.refresh) {
        try { await Promise.race([oidc.refresh(rec.refresh), new Promise((_, no) => setTimeout(() => no(new Error('login provider timed out')), 15000))]); }
        catch (e) { console.warn('mint login refresh', e); if (!/timed out|fetch|network/i.test(String(e?.message))) { recNow().expired = true; save(); } }
      }
    }
    if (rec.pool && rec.pool.length) { try { am.importPool(deserializeProofs(rec.pool), 'replace'); } catch {} }
    return am;
  })();
  authMgrs.set(url, p); p.catch(() => authMgrs.delete(url));
  return p;
}
// spare blind tokens are bearer tokens like ecash: keep them with the wallet
function saveAuth() {
  for (const [url, p] of authMgrs) p.then((am) => {
    const rec = (S.mintAuth ||= {})[url]; if (!rec) return;
    const pool = am.exportPool(), ser = pool.length ? serializeProofs(pool) : [];
    if (JSON.stringify(ser) !== JSON.stringify(rec.pool || [])) { rec.pool = ser; save(); }
  }, () => {});
}
if (typeof addEventListener === 'function') { setInterval(saveAuth, 5000); addEventListener('pagehide', saveAuth); }
export async function authStatus(url) {
  const rec = S.mintAuth?.[url] || {};
  let tokens = Array.isArray(rec.pool) ? rec.pool.length : 0;
  if (authMgrs.has(url)) { try { tokens = (await authMgrs.get(url)).poolSize; } catch {} }
  return { loggedIn: !!rec.refresh && !rec.expired, expired: !!rec.expired, tokens };
}
// device login: show the code and link, then wait() until the person has logged in at the provider
export async function loginStart(url) {
  const am = await authFor(url);
  if (!am.oidc) throw new Error('This mint doesn’t say how to log in.');
  let d;
  try { d = await am.oidc.startDeviceAuth(); }
  catch (e) { throw new Error(/device/i.test(String(e?.message)) ? 'This mint’s login page doesn’t support signing in from another app (device login).' : e?.message || String(e)); }
  return {
    code: d.user_code, link: d.verification_uri_complete || d.verification_uri, cancel: d.cancel,
    wait: async () => { await d.poll(); try { await am.ensure(3); } catch (e) { console.warn('blind auth tokens', e); } saveAuth(); },
  };
}
export async function logout(url) {
  const am = await authFor(url);
  am.setCAT(undefined); am.importPool([], 'replace');
  if (S.mintAuth) delete S.mintAuth[url];
  save();
}
// wallets made from saved keys are swapped for live ones once we're back online
if (typeof addEventListener === 'function') addEventListener('online', () => { for (const [k, p] of wallets) p.then((w) => w.fromCache && wallets.delete(k), () => {}); });

// a unit names the bucket ecash is kept in (`url|unit`) and is shown in the UI
export const okUnit = (u) => typeof u === 'string' && /^[a-z0-9_-]{1,16}$/i.test(u);
const methodList = (x) => (Array.isArray(x) ? x.filter((m) => m && typeof m === 'object') : []);
async function infoSnapshot(w) {
  const info = w.getMintInfo(), c = info.cache || {};
  let ks = [];
  try { ks = (await w.mint.getKeySets()).keysets || []; } catch { ks = w.keyChain.getKeysets().map((k) => ({ id: k.id, unit: k.unit, active: k.isActive, input_fee_ppk: k.fee })); }
  // everything here comes from the mint: keep only what has the shape we expect
  const str = (x) => (typeof x === 'string' ? x : '');
  ks = (Array.isArray(ks) ? ks : []).filter((k) => k && typeof k.id === 'string' && okUnit(k.unit));
  const units = [...new Set(ks.map((k) => k.unit).filter((u) => u !== 'auth'))];
  return {
    name: str(info.name).slice(0, 60), pubkey: str(info.pubkey).slice(0, 80), units: units.length ? units : ['sat'],
    info: {
      description: str(c.description).slice(0, 500), description_long: str(c.description_long).slice(0, 3000), motd: str(c.motd).slice(0, 280),
      contact: (Array.isArray(c.contact) ? c.contact : []).filter(Boolean).slice(0, 10).map((x) => ({ method: str(x.method).slice(0, 30), info: str(x.info).slice(0, 200) })), icon_url: str(c.icon_url).slice(0, 500),
      version: str(c.version), nuts: Object.keys(c.nuts || {}), tos_url: str(c.tos_url), urls: (Array.isArray(c.urls) ? c.urls : []).filter((x) => typeof x === 'string'),
      nut11: !!(c.nuts && c.nuts['11']), nut15: !!(c.nuts && c.nuts['15']), nut17: !!(c.nuts && c.nuts['17']),
      auth: c.nuts && (c.nuts['21'] || c.nuts['22']) ? { discovery: str(c.nuts['21']?.openid_discovery), client: str(c.nuts['21']?.client_id), blind: !!c.nuts['22'] } : null,
      mintMethods: methodList(c.nuts && c.nuts['4'] && c.nuts['4'].methods).map((x) => ({ method: x.method, unit: x.unit, min: x.min_amount ?? null, max: x.max_amount ?? null })),
      meltMethods: methodList(c.nuts && c.nuts['5'] && c.nuts['5'].methods).map((x) => ({ method: x.method, unit: x.unit, min: x.min_amount ?? null, max: x.max_amount ?? null })),
    },
    keysets: ks.map((k) => ({ id: k.id, unit: k.unit, active: !!k.active, fee: Number.isSafeInteger(k.input_fee_ppk) && k.input_fee_ppk > 0 ? k.input_fee_ppk : 0 })),
    updated: Date.now(),
  };
}
export async function addMint(url) {
  url = normUrl(url);
  const w = await walletFor(url, 'sat');
  const snap = await infoSnapshot(w);
  const ex = mintOf(url);
  if (ex) Object.assign(ex, snap);
  else S.mints.push({ url, nick: '', motdSeen: '', ...snap });
  if (!S.active) { S.active = url; S.unit = snap.units.includes('sat') ? 'sat' : snap.units[0]; }
  save();
  // a mint that turns out to need a login: make its wallets again, with the login attached
  if (snap.info.auth && !w.authed) dropWalletsFor(url);
  try { navigator.storage?.persist?.(); } catch {}
  return url;
}
export async function refreshMint(url) {
  const w = await walletFor(url, 'sat');
  try { await w.loadMint(); } catch {}
  const m = mintOf(url); if (m) { Object.assign(m, await infoSnapshot(w)); save(); if (m.info.auth && !w.authed) dropWalletsFor(url); }
  return m;
}
export function selectMint(url) {
  S.active = url;
  const m = mintOf(url);
  if (m && !(m.units || ['sat']).includes(S.unit)) S.unit = (m.units || ['sat'])[0];
  save();
}

/* ---------------- history ---------------- */
const busy = new Set();
// every entry remembers the bitcoin price at that moment (when prices are on), so history can show
// what a payment was worth then as well as now
export const H = (o) => {
  const h = { id: uid(), ts: Date.now(), unit: S.unit, ...o };
  // only a price fetched in the last half hour: an old one would record the wrong "value then"
  const cur = S.settings.fiatCur, rate = S.settings.fiat && priceAt && priceAge() < 30 * 60e3 ? S.price[cur] : 0;
  if (rate > 0 && h.unit === 'sat' && !h.fx) h.fx = { cur, rate };
  S.history.unshift(h); save(); return h;
};

/* ---------------- lightning in ---------------- */
const okAmount = (a) => Number.isSafeInteger(a) && a > 0;
export async function createInvoice(amount, url = S.active, unit = S.unit, memo) {
  if (!okAmount(amount)) throw new Error('invalid amount');
  const w = await walletFor(url, unit);
  // NUT-20: when the mint supports it, lock the quote to a fresh key, so someone who learns the quote
  // id (a log, a shared screen, a leaky proxy) can't mint the ecash we were paid. The key is saved
  // with the history entry, like BOLT12 and on-chain quotes; checkInvoice signs with it.
  let k = null, q = null;
  try { if (w.getMintInfo().isSupported(20).supported) k = newKey(); } catch {}
  // a mint that advertises NUT-20 but answers with an unlocked quote (or refuses the key) still gets paid:
  // fall back to an ordinary quote rather than making Lightning receive fail there
  if (k) { try { q = await w.createLockedMintQuote(amount, k.pub); } catch (e) { console.warn('locked mint quote refused, using an unlocked one', e); k = null; } }
  if (!q) q = await w.createMintQuoteBolt11(amount);
  return H({ kind: 'ln-in', amount, mint: url, unit, status: 'pending', quote: q.quote, request: q.request, expiry: q.expiry, memo, ...(k ? { privkey: k.priv } : {}) });
}
export const supports = (url, dir, method, unit = S.unit) => {
  const m = mintOf(url); const list = m?.info?.[dir === 'mint' ? 'mintMethods' : 'meltMethods'] || [];
  return list.find((x) => x.method === method && x.unit === unit) || null;
};
// BOLT12 offers and on-chain addresses can be paid more than once: mint whatever arrived
async function checkReusable(h) {
  const w = await walletFor(h.mint, h.unit);
  const q = h.method === 'bolt12' ? await w.checkMintQuoteBolt12(h.quote) : await w.checkMintQuoteOnchain(h.quote);
  const delta = q.amount_paid.toNumber() - q.amount_issued.toNumber();
  h.paid = q.amount_paid.toNumber();
  if (delta > 0) {
    const note = outputNote(h.mint, h.unit);
    const proofs = await note.run((cb) => (h.method === 'bolt12' ? w.mintProofsBolt12(delta, q, h.privkey, { onCountersReserved: cb }) : w.mintProofsOnchain(delta, q, h.privkey, { onCountersReserved: cb })));
    note.done(); addProofs(h.mint, proofs, h.unit);
    if (h.status === 'pending') { h.status = 'done'; h.amount = delta; h.ts = Date.now(); }
    else H({ kind: h.kind, method: h.method, amount: delta, unit: h.unit, mint: h.mint, status: 'done', memo: h.method === 'bolt12' ? 'offer payment' : 'deposit', parent: h.id });
    h.received = (h.received || 0) + delta;
    save();
    return 'done';
  }
  if (q.expiry && Date.now() / 1000 > q.expiry) { h.live = false; if (h.status === 'pending') h.status = 'expired'; save(); }
  return h.status === 'pending' ? 'pending' : 'waiting';
}
const newKey = () => { const priv = bytesToHex(randomBytes(32)); return { priv, pub: bytesToHex(getPubKeyFromPrivKey(hexToBytes(priv))) }; };
export async function createOffer(amount, url = S.active, unit = S.unit, description) {
  const w = await walletFor(url, unit), k = newKey();
  const q = await w.createMintQuoteBolt12(k.pub, { ...(amount ? { amount } : {}), ...(description ? { description } : {}) });
  return H({ kind: 'ln-in', method: 'bolt12', amount: amount || 0, mint: url, unit, status: 'pending', live: true, quote: q.quote, request: q.request, expiry: q.expiry, privkey: k.priv, memo: description, received: 0 });
}
export async function createDepositAddress(url = S.active, unit = S.unit, requested) {
  const w = await walletFor(url, unit), k = newKey();
  const q = await w.createMintQuoteOnchain(k.pub);
  return H({ kind: 'chain-in', method: 'onchain', amount: 0, requested: requested || 0, mint: url, unit, status: 'pending', live: true, quote: q.quote, request: q.request, expiry: q.expiry, privkey: k.priv, received: 0 });
}
export async function checkInvoice(h) {
  if (busy.has(h.id)) return h.status;
  if (h.live && (h.method === 'bolt12' || h.method === 'onchain')) {
    busy.add(h.id);
    try { return await checkReusable(h); } finally { busy.delete(h.id); }
  }
  // an invoice marked expired by this device's clock (which may run fast) is still looked at for two days: a
  // payment that arrives after that mark must not be left unminted
  const recentlyExpired = h.status === 'expired' && h.kind === 'ln-in' && Date.now() - (h.ts || 0) < 2 * 864e5;
  if (h.status !== 'pending' && !recentlyExpired) return h.status;
  busy.add(h.id);
  try {
    const w = await walletFor(h.mint, h.unit);
    let q = await w.checkMintQuoteBolt11(h.quote);
    // we locked it (NUT-20): sign even if this status answer left the lock key out, or the mint would refuse
    if (h.privkey && !q.pubkey) q = { ...q, pubkey: bytesToHex(getPubKeyFromPrivKey(hexToBytes(h.privkey))) };
    if (q.state === 'PAID') {
      const cfg = {};
      if (q.pubkey) cfg.privkey = [...quoteKeyProvider(), ...S.p2pk.map((k) => k.priv), h.privkey].filter(Boolean);
      // if the answer gets lost the quote reads ISSUED next time: the note is how the ecash is found again
      const note = outputNote(h.mint, h.unit);
      const proofs = await note.run((cb) => w.mintProofsBolt11(h.amount, q, { ...cfg, onCountersReserved: cb }));
      note.done(); addProofs(h.mint, proofs, h.unit);
      h.status = 'done'; h.ts = Date.now();
    } else if (q.state === 'ISSUED') h.status = 'done';
    else if (h.status === 'pending' && h.expiry && Date.now() / 1000 > h.expiry) h.status = 'expired';
    save();
  } finally { busy.delete(h.id); }
  return h.status;
}
// resolves when paid over websocket (NUT-17); caller aborts via signal
export async function waitInvoiceWs(h, signal) {
  const w = await walletFor(h.mint, h.unit);
  await w.on.onceMintPaid(h.quote, { signal, timeoutMs: 30 * 60e3 });
  return checkInvoice(h);
}

/* ---------------- ecash ---------------- */
// ecash hidden in an emoji with Unicode variation selectors (compatible with cashu.me)
export function encodeEmoji(token) {
  return '🥜' + Array.from(token).map((ch) => { const b = ch.charCodeAt(0); return b < 16 ? String.fromCodePoint(0xfe00 + b) : b < 256 ? String.fromCodePoint(0xe0100 + b - 16) : ''; }).join('');
}
export function decodeEmoji(text) {
  let out = '';
  for (const ch of Array.from(text)) {
    const c = ch.codePointAt(0);
    const b = c >= 0xfe00 && c <= 0xfe0f ? c - 0xfe00 : c >= 0xe0100 && c <= 0xe01ef ? c - 0xe0100 + 16 : null;
    if (b === null) { if (out) break; continue; }
    out += String.fromCharCode(b);
  }
  return out;
}
export const hasEmojiToken = (t) => /[\uFE00-\uFE0F]|\uDB40[\uDD00-\uDDEF]/.test(t);
export function parseToken(str) {
  if (hasEmojiToken(str)) { const d = decodeEmoji(str); if (/^cashu/i.test(d)) str = d; }
  str = str.trim().replace(/^web\+cashu:(\/\/)?/i, '').replace(/^cashu:\/\//i, '').replace(/^cashu:/i, '');
  const meta = getTokenMetadata(str);
  const mint = normUrl(meta.mint);
  let u; try { u = new URL(mint); } catch { throw new Error('invalid token mint'); }
  if ((u.protocol !== 'https:' && u.protocol !== 'http:') || !u.hostname) throw new Error('invalid token mint');
  const unit = meta.unit || 'sat';
  if (!okUnit(unit)) throw new Error('invalid token unit');
  const amount = meta.amount.toNumber();
  if (!okAmount(amount)) throw new Error('invalid token amount');
  return { str, mint, unit, amount, memo: meta.memo };
}
// a binary v4 token (NUT-00: "craw" "B" + CBOR, as NFC cards carry it) is the same CBOR as a cashuB
// string, so it is rewrapped as one without decoding. Decoding happens later with the mint's keysets
// (wallet.decodeToken), which is how short keyset ids are resolved, and what cashu-ts v5 requires.
export function binaryTokenToString(bytes) {
  const head = [99, 114, 97, 119, 66]; // "crawB"
  if (!(bytes instanceof Uint8Array) || bytes.length <= head.length || head.some((b, i) => bytes[i] !== b)) throw new Error('not a binary token');
  return 'cashuB' + base64urlnopad.encode(bytes.subarray(head.length));
}
// inspect P2PK locks after loading the token's mint
export async function tokenLockInfo(t) {
  const w = await walletFor(t.mint, t.unit);
  const { proofs } = w.decodeToken(t.str);
  const locks = new Set(); let until = 0, blinded = false;
  const mineBlinded = new Set();
  for (const p of proofs) {
    try { getP2PKExpectedWitnessPubkeys(p.secret).forEach((k) => locks.add(k)); } catch {}
    try { const [kind, d] = JSON.parse(p.secret); const lt = (kind === 'P2PK' || kind === 'HTLC') && (d.tags || []).find((t) => t[0] === 'locktime'); if (lt) until = Math.max(until, +lt[1] * 1000); } catch {}
    // P2BK (NUT-28): the lock shows only a blinded key; ours if we can derive its private half
    if (p.p2pk_e) {
      blinded = true;
      for (const k of S.p2pk) { try { if (maybeDeriveP2BKPrivateKeys([k.priv], p).length) mineBlinded.add(k.pub); } catch {} }
    }
  }
  const hash = htlcHashOf(proofs);
  if (hash) return { locked: true, htlc: hash, mine: false, keys: [...locks], until: until > Date.now() ? until : 0 };
  if (!locks.size) return { locked: false };
  const mine = S.p2pk.filter((k) => mineBlinded.has(k.pub) || locks.has(k.pub) || locks.has('02' + k.pub.slice(2)) || locks.has('03' + k.pub.slice(2)));
  return { locked: true, mine: mine.length > 0, blinded, keys: [...locks, ...mineBlinded], until: until > Date.now() ? until : 0 };
}
const privkeys = () => S.p2pk.map((k) => k.priv);

// codes for hash-locked ecash (HTLC, NUT-14): 20 characters (100 bits) that are easy to read out. (Codes of 12 characters made by older versions still work.)
// The lock's preimage is derived from the code; a 64-hex preimage is accepted as-is (other wallets,
// atomic swaps).
const CODE_ABC = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
export const newHtlcCode = () => Array.from(randomBytes(20), (x) => CODE_ABC[x & 31]).join('').match(/.{4}/g).join('-');
const normCode = (s) => s.toUpperCase().replace(/[\s-]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1');
export function htlcPreimage(input) {
  const s = String(input || '').trim();
  if (/^[0-9a-f]{64}$/i.test(s)) return s.toLowerCase();
  return bytesToHex(sha256(new TextEncoder().encode('blindsig-htlc:' + normCode(s))));
}
const htlcHashOf = (proofs) => { for (const p of proofs) { try { const [k, d] = JSON.parse(p.secret); if (k === 'HTLC') return d.data; } catch {} } return null; };
const withPreimage = (proofs, preimage) => proofs.map((p) => ({ ...p, witness: JSON.stringify({ preimage, signatures: [] }) }));

// NUT-12: did the mint really sign this ecash? Checked against the mint's public keys, which works
// offline for mints whose keys we've saved. Only the mint can say whether it's already spent.
// state: ok (every note checks out) | partial (some carry no proof) | none (no proofs included)
//        | bad (a proof doesn't match: likely fake) | unknown (we don't have this mint's keys)
export async function checkSignatures(t) {
  let w;
  try { w = await walletFor(t.mint, t.unit); } catch { return { state: 'unknown' }; }
  let proofs;
  try { proofs = w.decodeToken(t.str).proofs; } catch { return { state: 'unknown' }; }
  if (!proofs.length) return { state: 'bad', offline: !!w.fromCache };
  // Reject duplicate proof secrets (prevents offline amount inflation via repeated proofs)
  if (new Set(proofs.map((p) => p.secret)).size !== proofs.length) return { state: 'bad', offline: !!w.fromCache };
  // Verify every proof's keyset matches the token's claimed unit (prevents cross-unit inflation)
  for (const id of new Set(proofs.map((p) => p.id))) {
    try { await w.keyChain.ensureKeysetKeys(id); } catch {}
    let ks; try { ks = w.keyChain.getKeyset(id); } catch {}
    if (!ks) return { state: 'unknown', offline: !!w.fromCache };
    if (ks.unit && ks.unit !== t.unit) return { state: 'bad', offline: !!w.fromCache };
  }
  const signed = proofs.filter((p) => p.dleq);
  if (!signed.length) return { state: 'none', offline: !!w.fromCache };
  for (const id of new Set(signed.map((p) => p.id))) {
    let ks; try { ks = w.keyChain.getKeyset(id); } catch {}
    if (!ks || !ks.hasKeys) return { state: 'unknown', offline: !!w.fromCache };
  }
  const v = await verifyMintSignatures(signed, (id) => w.keyChain.getKeyset(id), { require: true });
  if (v.invalid.length) return { state: 'bad', offline: !!w.fromCache };
  return { state: signed.length === proofs.length ? 'ok' : 'partial', offline: !!w.fromCache };
}
// the same token without signature proofs: about half the size, for NFC cards with little room
export async function compactToken(token) {
  const t = parseToken(token);
  const w = await walletFor(t.mint, t.unit);
  return getEncodedToken(w.decodeToken(t.str), { removeDleq: true });
}

// blind: hide the lock's keys from the mint (P2BK, NUT-28). The receiver's wallet must support it.
// code: lock with a code instead (HTLC); hash: lock to someone else's hash (their preimage claims it)
/** @param {number} amount @param {{ memo?: string, lockTo?: string, returnAfter?: number | null, offline?: boolean, keysetId?: string, blind?: boolean, code?: string, hash?: string, mint?: string, unit?: string }} [opts] */
export async function sendEcash(amount, { memo, lockTo, returnAfter, offline, keysetId, blind, code, hash, mint, unit: unitOpt } = {}) {
  const url = mint || S.active, unit = unitOpt || S.unit;
  if (!okAmount(amount)) throw new Error('invalid amount');
  // 0 or null: no return time
  if (returnAfter === 0 || returnAfter === null) returnAfter = undefined;
  if (offline && (lockTo || code || hash || returnAfter > 0)) throw new Error('offline send cannot use locks or expiry');
  if (lockTo) assertLockKey(/^[0-9a-f]{64}$/i.test(lockTo) ? '02' + lockTo : lockTo); // payment requests and nutzaps hand over keys too
  if (returnAfter !== undefined && !(returnAfter > 0)) throw new Error('lock return time must be in the future');
  const htlc = code ? { code, preimage: htlcPreimage(code) } : hash ? { hash: hash.toLowerCase() } : null;
  if (htlc && !htlc.hash) htlc.hash = createHTLCHash(htlc.preimage).hash;
  if (htlc && lockTo) throw new Error('lock to a person or with a code, not both');
  if (htlc && !mintOf(url)?.info?.nuts?.includes('14')) throw new Error('this mint doesn’t support locking with a code');
  // locked to someone else's hash, only they can claim it: without a way back it could be stuck forever
  if (htlc && !htlc.code && !(returnAfter > 0)) throw new Error('Pick when it comes back to you if they don’t claim it.');
  return withProofLock(url, unit, async () => {
    const w = await walletFor(url, unit);
    const inputProofs = getProofs(url, unit);
    const before = sum(inputProofs);
    if (amount > before) throw new Error('insufficient balance at this mint');
    const refundAt = (lockTo || htlc) && returnAfter > 0 ? Date.now() + returnAfter : 0;
    const note = outputNote(url, unit);
    // Locked outputs get random secrets (not seed counters), so a lost answer could never be recovered
    // from the seed. The prepared swap is saved first: it holds those secrets, and replaying it
    // (NUT-19) makes the mint hand the same signatures out again (see recoverSwaps).
    let pend = null;
    const lockedSwap = async (cb, lock) => {
      const preview = await lock(w.ops.send(amount, inputProofs)).includeFees(true).onCountersReserved(cb).prepare();
      pend = { id: uid(), mint: url, unit, amount, ts: Date.now(), preview: serializeSwapPreview(preview), meta: { memo, lockTo, ...(htlc ? { htlc } : {}), ...(lockTo && blind ? { blind: true } : {}), ...(refundAt ? { refundAt: Math.ceil(refundAt / 1000) * 1000 } : {}) } };
      (S.swaps ||= []).push(pend);
      const mine = pend;
      await mustSave(() => { S.swaps = S.swaps.filter((x) => x.id !== mine.id); });
      inflightSwaps.add(pend.id);
      return w.completeSwap(preview);
    };
    let res;
    try {
      res = await note.run((cb) => {
        if (offline) return w.ops.send(amount, inputProofs).offlineExactOnly(false).includeFees(false).run();
        // built with LockBuilder + asLocked, the lock API cashu-ts v5 keeps (asP2PK is removed there)
        const withRefund = (lb) => (refundAt ? lb.lockUntil(Math.ceil(refundAt / 1000)).addRefundPubkey(refundKey().pub) : lb);
        if (htlc) return lockedSwap(cb, (b) => b.asLocked(withRefund(new LockBuilder().addHashlock(htlc.hash))));
        if (lockTo) { const lb = withRefund(new LockBuilder().addMainPubkey(lockTo)); return lockedSwap(cb, (b) => b.asLocked(blind ? lb.blindKeys() : lb)); }
        return w.send(amount, inputProofs, { includeFees: true, onCountersReserved: cb, ...(keysetId ? { keysetId } : {}) });
      });
    } catch (e) {
      // the mint said no (nothing was signed) or the swap never started: nothing to recover
      if (pend && (isMintOperationError(e) || e?.name === 'StaleKeysetError' || !inflightSwaps.has(pend.id))) { S.swaps = (S.swaps || []).filter((x) => x.id !== pend.id); save(); }
      if (pend) inflightSwaps.delete(pend.id);
      throw e;
    }
    if (pend) { S.swaps = (S.swaps || []).filter((x) => x.id !== pend.id); inflightSwaps.delete(pend.id); }
    // From here to the history entry nothing waits: the wallet is saved once, with the ecash taken
    // out and the token that now carries it both in place. (Saved in two steps, a crash in between
    // left the token's ecash in neither.)
    note.done();
    const keep = Array.isArray(res?.keep) ? res.keep : [], out = Array.isArray(res?.send) ? res.send : [];
    // never record a send unless the token really carries the amount
    if (!out.length || sum(out) < amount) {
      // an online swap has already spent the inputs: what came back is ours, the part meant for the
      // token included (unless it's locked to someone else)
      if (!offline && keep.length + out.length) { replaceProofs(url, unit, inputProofs, lockTo || htlc ? keep : [...keep, ...out]); await flushSave(); }
      throw new Error(offline ? 'no exact match for offline sending' : 'could not prepare the token');
    }
    replaceProofs(url, unit, inputProofs, keep);
    // with the mint's signature proofs (NUT-12) the receiver can check the ecash is real, even offline
    const token = getEncodedToken({ mint: url, proofs: out, unit, ...(memo ? { memo } : {}) }, { removeDleq: !S.settings.dleq });
    const h = H({ kind: 'ecash-out', amount, unit, fee: Math.max(0, before - sum(keep) - amount), mint: url, status: 'pending', token, memo, lockTo, ...(htlc ? { htlc } : {}), ...(lockTo && blind ? { blind: true } : {}), ...(refundAt && !offline ? { refundAt: Math.ceil(refundAt / 1000) * 1000 } : {}) });
    // the token is only shown once this is on disk: if the save failed and the device died, the recovery note
    // would hand the token's proofs back to the balance while the token is still out there
    for (let i = 0; i < 3 && !(await flushSave()); i++) await new Promise((r) => setTimeout(r, 400));
    return h;
  });
}
const inflightSwaps = new Set();
// The mint refused to replay a saved swap but its inputs are spent, so it did sign our outputs: ask
// for those signatures again (NUT-09) using the blinded messages we saved, and unblind them here.
async function restoreSavedOutputs(w, sp) {
  const ods = [...(sp.sendOutputs || []), ...(sp.keepOutputs || [])].map((o) => OutputData.deserialize(o));
  if (!ods.length) return null;
  const r = await w.mint.restore({ outputs: ods.map((o) => o.blindedMessage) });
  const bySig = new Map((r.outputs || []).map((o, i) => [o.B_, r.signatures[i]]));
  const toProofs = async (list) => {
    const out = [];
    for (const s of list || []) {
      const od = OutputData.deserialize(s), sig = bySig.get(od.blindedMessage.B_);
      if (!sig || Amount.from(sig.amount).isZero()) continue;
      // a signature must be for the amount we asked for: a mint could otherwise inflate what we think we hold
      if (Amount.from(sig.amount).toNumber() !== Amount.from(od.blindedMessage.amount).toNumber()) continue;
      await w.keyChain.ensureKeysetKeys(sig.id);
      out.push(od.toProof(sig, w.getKeyset(sig.id)));
    }
    return out;
  };
  return { send: await toProofs(sp.sendOutputs), keep: await toProofs(sp.keepOutputs) };
}
let recoveringSwaps = false;
// Finish locked sends whose answer never arrived. The saved swap is replayed byte for byte: a mint
// that kept its answer (NUT-19) returns it again. If the inputs are still unspent the swap never
// happened and the note is dropped. Otherwise it stays, to be tried again.
export async function recoverSwaps(getWallet = walletFor) {
  if (recoveringSwaps || !S.swaps?.length) return 0;
  recoveringSwaps = true;
  let n = 0;
  try {
    for (const e of [...S.swaps]) {
      if (inflightSwaps.has(e.id)) continue;
      try {
        await withProofLock(e.mint, e.unit, async () => {
          if (!(S.swaps || []).some((x) => x.id === e.id)) return; // finished while we waited for the lock
          const w = await getWallet(e.mint, e.unit);
          const preview = deserializeSwapPreview(e.preview);
          const inputs = preview.inputs;
          // Nothing spent yet means the request never reached the mint (offline, refused, stale keyset):
          // the user was told it failed, so it must NOT be carried out now. Only a swap whose inputs
          // are spent (or still pending) may have happened without us hearing back.
          const g0 = await w.groupProofsByState(inputs);
          if (g0.unspent.length === inputs.length) { S.swaps = S.swaps.filter((x) => x.id !== e.id); save(); return; }
          let res;
          try { res = await w.completeSwap(preview); }
          catch (err) {
            if (!isMintOperationError(err) && err?.name !== 'StaleKeysetError') throw err;
            const g = await w.groupProofsByState(inputs);
            if (g.unspent.length === inputs.length) { S.swaps = S.swaps.filter((x) => x.id !== e.id); save(); return; }
            // the swap happened but the mint won't replay it: fetch the signatures for our saved outputs
            let back = null;
            try { back = await restoreSavedOutputs(w, e.preview); } catch (e2) { console.warn('restore saved outputs', e2); }
            if (!back || back.send.reduce((t, x) => t + Number(x.amount), 0) < e.amount) {
              console.warn('locked send could not be recovered yet', err);
              // the inputs were spent some other way and the mint knows nothing of our outputs: give up after a week
              if (Date.now() - (e.ts || 0) > 7 * 864e5) {
                S.swaps = S.swaps.filter((x) => x.id !== e.id);
                H({ kind: 'ecash-out', amount: e.amount, unit: e.unit, mint: e.mint, status: 'failed', memo: 'locked send could not be recovered' });
                await flushSave();
              }
              return;
            }
            res = back;
          }
          const keep = Array.isArray(res?.keep) ? res.keep : [], out = Array.isArray(res?.send) ? res.send : [];
          if (!out.length || sum(out) < e.amount) return;
          replaceProofs(e.mint, e.unit, inputs, keep);
          S.swaps = S.swaps.filter((x) => x.id !== e.id);
          const token = getEncodedToken({ mint: e.mint, proofs: out, unit: e.unit, ...(e.meta?.memo ? { memo: e.meta.memo } : {}) }, { removeDleq: !S.settings.dleq });
          H({ kind: 'ecash-out', amount: e.amount, unit: e.unit, fee: Math.max(0, sum(inputs) - sum(keep) - e.amount), mint: e.mint, status: 'pending', token, ...e.meta });
          await flushSave();
          n++;
        });
      } catch (err) { console.warn('recover swaps', err); }
    }
  } finally { recoveringSwaps = false; }
  return n;
}
/** @param {any} t @param {{ code?: string }} [opts] */
export async function receiveEcash(t, { code } = {}) {
  await addMint(t.mint);
  const w = await walletFor(t.mint, t.unit);
  const pks = privkeys();
  let src = t.str;
  if (code) {
    // hash-locked: check the code before asking the mint, then add it as the witness
    const tp = w.decodeToken(t.str), preimage = htlcPreimage(code), hash = htlcHashOf(tp.proofs);
    if (!hash || createHTLCHash(preimage).hash !== hash) throw new Error('That code doesn’t unlock this ecash.');
    src = getEncodedToken({ ...tp, proofs: withPreimage(tp.proofs, preimage) });
  }
  const note = outputNote(t.mint, t.unit);
  const proofs = await note.run((cb) => w.receive(src, { ...(pks.length ? { privkey: pks } : {}), onCountersReserved: cb }));
  note.done(); addProofs(t.mint, proofs, t.unit);
  markP2pkUsed(t);
  const got = sum(proofs);
  const pend = S.history.find((x) => x.kind === 'ecash-in' && x.status === 'pending' && x.token === t.str);
  if (pend) { Object.assign(pend, { amount: got, fee: Math.max(0, t.amount - got), status: 'done', ts: Date.now() }); delete pend.token; save(); return pend; }
  return H({ kind: 'ecash-in', amount: got, unit: t.unit, fee: Math.max(0, t.amount - got), mint: t.mint, status: 'done', memo: t.memo });
}
function markP2pkUsed(t) {
  try {
    const keys = new Set();
    // best effort: mark any key whose pubkey appears in the token string's secrets
    for (const k of S.p2pk) if (t.lockKeys && t.lockKeys.includes(k.pub)) { k.used = true; keys.add(k.pub); }
    if (keys.size) save();
  } catch {}
}
// what the mint keeps when this token is received (its input fee), so we can show what you'll get
export async function receiveFee(t) {
  const w = await walletFor(t.mint, t.unit);
  return w.getFeesForProofs(w.decodeToken(t.str).proofs).toNumber();
}
// take all the ecash out of another wallet's state (the decoy) into this one. What moved is taken
// out of `st` as it goes, so a second try picks up only what's left. Returns { got, left }: the sats
// moved, and how many lots couldn't be (a mint offline): those are still in `st`, nothing is lost.
const spentErr = (e) => /already spent|token already|proofs? (are|is) spent|already (been )?(claimed|redeemed)/i.test(String(e?.message || e));
export async function sweepState(st) {
  let got = 0, left = 0;
  for (const [k, arr] of Object.entries(st.proofs || {})) {
    if (!arr || !arr.length) continue;
    const i = k.lastIndexOf('|'), url = k.slice(0, i), unit = k.slice(i + 1);
    try {
      if (!mintOf(url)) await addMint(url);
      const w = await walletFor(url, unit);
      const note = outputNote(url, unit);
      const p = await note.run((cb) => w.receive(getEncodedToken({ mint: url, proofs: deserializeProofs(arr), unit }), { onCountersReserved: cb }));
      note.done(); addProofs(url, p, unit); if (unit === 'sat') got += sum(p);
      st.proofs[k] = [];
    } catch (e) {
      console.error('sweep', e);
      if (!spentErr(e)) { left++; continue; }
      // one spent note fails the whole lot: move the ones that are still good, drop only the spent
      try {
        const w = await walletFor(url, unit), g = await w.groupProofsByState(deserializeProofs(arr));
        const rest = [...g.unspent, ...g.pending];
        st.proofs[k] = rest.length ? serializeProofs(rest) : [];
        if (g.unspent.length) {
          const note = outputNote(url, unit);
          const p = await note.run((cb) => w.receive(g.unspent, { onCountersReserved: cb }));
          note.done(); addProofs(url, p, unit); if (unit === 'sat') got += sum(p);
          st.proofs[k] = g.pending.length ? serializeProofs(g.pending) : [];
        }
        if (g.pending.length) left++;
      } catch (e2) { console.error('sweep', e2); left++; }
    }
  }
  const decoyPks = (st.p2pk || []).map((k) => k.priv).filter(Boolean);
  for (const h of st.history || []) {
    if (h.kind !== 'ecash-in' || h.status !== 'pending' || !h.token) continue;
    try {
      const t = parseToken(h.token); if (!mintOf(t.mint)) await addMint(t.mint);
      const w = await walletFor(t.mint, t.unit), note = outputNote(t.mint, t.unit);
      const p = await note.run((cb) => w.receive(t.str, { ...(decoyPks.length ? { privkey: decoyPks } : {}), onCountersReserved: cb }));
      note.done(); addProofs(t.mint, p, t.unit); if (t.unit === 'sat') got += sum(p); h.status = 'done';
    }
    // already spent: the decoy claimed it (its proofs are swept above) or we took it back ourselves
    catch (e) { if (spentErr(e)) h.status = 'done'; else left++; }
  }
  return { got, left };
}
// the proofs inside a token (v4 tokens need the mint's keyset ids to decode)
export async function tokenProofs(token, url, unit = 'sat') {
  const w = await walletFor(url, unit);
  return w.decodeToken(token).proofs;
}
export async function checkClaimed(h) {
  if (h.kind !== 'ecash-out' || h.status !== 'pending') return h.status;
  const w = await walletFor(h.mint, h.unit);
  const { proofs } = w.decodeToken(h.token);
  const st = await w.checkProofsStates(proofs);
  // (re-checked after the await: it may have been reclaimed or returned while we asked)
  if (h.status === 'pending' && st.length && st.every((s) => s.state === 'SPENT')) { h.status = 'claimed'; save(); }
  return h.status;
}
// live updates for unclaimed tokens over the mint's WebSocket (NUT-17)
const watching = new Map();
export function watchSent(onChange) {
  if (!S.settings.websockets || navigator.onLine === false) return;
  for (const h of S.history) {
    if (h.kind !== 'ecash-out' || h.status !== 'pending' || watching.has(h.id) || !mintOf(h.mint)?.info?.nut17) continue;
    const ac = new AbortController(); watching.set(h.id, ac);
    (async () => {
      try {
        const w = await walletFor(h.mint, h.unit);
        const { proofs } = w.decodeToken(h.token);
        const spent = new Set();
        for await (const u of w.on.proofStatesStream(proofs, { signal: ac.signal })) {
          if (u.state === 'SPENT') spent.add(u.proof.secret);
          if (spent.size === proofs.length) { if (h.status === 'pending') { h.status = 'claimed'; save(); onChange && onChange(h); } break; }
          if (h.status !== 'pending') break;
        }
      } catch {} finally { watching.delete(h.id); }
    })();
  }
}
export function unwatchAll() { for (const ac of watching.values()) ac.abort(); watching.clear(); }
export async function reclaim(h) {
  if (h.status !== 'pending' || busy.has(h.id)) return;
  busy.add(h.id);
  try {
    const w = await walletFor(h.mint, h.unit);
    const pks = privkeys();
    let src = h.token;
    // our own code lock: we know the code, so we can take it back before the deadline too
    if (h.htlc?.preimage && !(h.refundAt && h.refundAt <= Date.now())) { const tp = w.decodeToken(h.token); src = getEncodedToken({ ...tp, proofs: withPreimage(tp.proofs, h.htlc.preimage) }); }
    // a receiver can claim part of a token: one spent note would fail the whole lot, so take back
    // only what's still there
    try {
      const tp = w.decodeToken(src), g = await w.groupProofsByState(tp.proofs);
      if (g.unspent.length && g.unspent.length < tp.proofs.length) src = g.unspent;
    } catch {}
    const note = outputNote(h.mint, h.unit);
    const proofs = await note.run((cb) => w.receive(src, { ...(pks.length ? { privkey: pks } : {}), onCountersReserved: cb }));
    note.done(); addProofs(h.mint, proofs, h.unit);
    h.status = 'reclaimed'; save();
  } finally { busy.delete(h.id); }
}

// Swap a token from another mint into the active mint over Lightning.
export async function swapIncoming(t, dst = S.active) {
  const unit = t.unit;
  if (t.mint === dst) throw new Error('token is already from the active mint');
  const ws = await walletFor(t.mint, unit);
  const note = outputNote(t.mint, unit);
  const proofs = await note.run((cb) => ws.receive(t.str, { ...(privkeys().length ? { privkey: privkeys() } : {}), onCountersReserved: cb }));
  const amt = sum(proofs);
  // saved straight away: if the tab closes mid-swap the ecash is still in the wallet at the source mint
  const knewMint = !!mintOf(t.mint);
  // (kept apart from S.mints until addMint has run, which only reads the mint's info)
  note.done(); addProofs(t.mint, proofs, unit);
  try { await addMint(t.mint); }
  catch (e) {
    // the ecash is ours now, whatever happens next: it must show up under a mint in the wallet
    if (!mintOf(t.mint)) { S.mints.push(mintStub(t.mint, unit)); save(); }
    throw new Error(`${e.message || e} // ecash kept at ${host(t.mint)}`);
  }
  const secrets = new Set(proofs.map((p) => p.secret));
  const drop = () => setProofs(t.mint, getProofs(t.mint, unit).filter((p) => !secrets.has(p.secret)), unit);
  let inv;
  try {
    const inFee = ws.getFeesForProofs(proofs).toNumber();
    let target = amt - inFee, q;
    for (let i = 0; i < 4; i++) {
      if (target <= 0) throw new Error('amount too small to cover swap fees');
      inv = await createInvoice(target, dst, unit, 'swap from ' + host(t.mint));
      q = await ws.createMeltQuoteBolt11(inv.request);
      const need = q.amount.toNumber() + q.fee_reserve.toNumber() + inFee;
      if (need <= amt) break;
      S.history = S.history.filter((x) => x !== inv); save();
      target -= need - amt; q = null;
    }
    if (!q) throw new Error('could not fit swap fees');
    // Under the mint's proof lock: the ecash has been sitting in the wallet while the quotes were
    // made, where another payment could have picked it up.
    const { preview, hOut } = await withProofLock(t.mint, unit, async () => {
      const have = new Set(getProofs(t.mint, unit).map((p) => p.secret));
      if (!proofs.every((p) => have.has(p.secret))) throw new Error('this ecash was used by another payment in the meantime');
      // Prepare melt first so blank NUT-08 change outputs are persisted before sending proofs to the mint.
      // The ecash leaves the wallet only once this has worked, together with the history entry
      // that holds it: if preparing fails it is still where it was.
      const preview = await ws.prepareMelt('bolt11', q, proofs);
      const changeOut = preview.outputData.map((o) => OutputData.serialize(o));
      drop();
      const hOut = H({ kind: 'ln-out', method: 'bolt11', amount: q.amount.toNumber(), unit, mint: t.mint, status: 'pending', quote: q.quote, request: inv.request, memo: 'swap to ' + host(dst), inflight: serializeProofs(proofs), changeOut, reserve: amt - q.amount.toNumber(), internal: true });
      inv.internal = true;
      busy.add(hOut.id); // a background check mustn't hand the ecash back while it is on its way to the mint
      if (!(await flushSave(true))) {
        // the change outputs and the history entry are not on disk (storage full, or this tab was frozen):
        // nothing has gone to the mint yet, so put everything back
        addProofs(t.mint, proofs, unit);
        S.history = S.history.filter((x) => x !== hOut); busy.delete(hOut.id);
        throw new Error('Could not save the wallet on this device, so nothing was sent to the mint. Free up some storage and try again.');
      }
      return { preview, hOut };
    });
    const inFlight = () => Object.assign(new Error('The swap payment is still going through. It settles by itself; check your history in a while.'), { inFlight: true });
    let res;
    try { try { res = await ws.completeMelt(preview); } finally { busy.delete(hOut.id); } }
    catch (e) {
      await settleMelt(hOut).catch(() => {});
      if (hOut.status === 'failed') {
        S.history = S.history.filter((x) => x !== hOut); save();
        throw e;
      }
      if (hOut.status !== 'done') throw inFlight();
      res = { quote: { state: 'PAID' }, change: [] };
    }
    if (res.quote.state === 'UNPAID') {
      await settleMelt(hOut).catch(() => {});
      if (hOut.status === 'failed') { S.history = S.history.filter((x) => x !== hOut); save(); throw new Error('swap payment failed'); }
      throw inFlight();
    }
    if (res.quote.state !== 'PAID') throw inFlight();
    if (res.change?.length) addProofs(t.mint, res.change, unit);
    if (hOut.status !== 'done') { hOut.status = 'done'; delete hOut.inflight; delete hOut.changeOut; }
    for (let i = 0; i < 8 && inv.status === 'pending'; i++) { await checkInvoice(inv).catch(() => {}); if (inv.status === 'pending') await new Promise((r) => setTimeout(r, 1200)); }
    inv.fee = Math.max(0, t.amount - inv.amount);
    // the source mint was only added to keep the ecash safe: tidy it away again if nothing is left there
    if (!knewMint && !(mintOf(t.mint)?.units || ['sat']).some((u) => bal(t.mint, u) > 0)) S.mints = S.mints.filter((m) => m.url !== t.mint);
    save();
    return inv;
  } catch (e) {
    if (e.inFlight) throw e;
    // nothing was paid: drop the invoice we made at the other mint, so it doesn't sit in history
    if (inv && inv.status === 'pending') { S.history = S.history.filter((x) => x !== inv); save(); }
    throw new Error(`${e.message || e} // ecash kept at ${host(t.mint)}`);
  }
}

/* ---------------- lightning out ---------------- */
export function safePublicUrl(raw, label = 'LNURL address') {
  let u;
  try { u = new URL(raw); } catch { throw new Error('invalid ' + label); }
  if (u.username || u.password) throw new Error('invalid ' + label);
  const hn = u.hostname.toLowerCase().replace(/\.+$/, ''); // 'localhost.' is still localhost
  const onion = hn.endsWith('.onion') && hn.length > 6;
  if (u.protocol !== 'https:' && !(onion && u.protocol === 'http:')) throw new Error(`${label === 'LNURL address' ? 'LNURL endpoint' : label} must use HTTPS`);
  if (!hn) throw new Error('invalid ' + label);
  // a service is a public name: never localhost, a LAN name, single-label intranet host or an address literal
  // (those would turn a hostile link into requests to the user's own network)
  if (!onion && (hn === 'localhost' || !hn.includes('.') || /\.(local|localhost|internal|lan|home\.arpa|localdomain|home|corp|intranet)$/.test(hn) || /^[\d.]+$/.test(hn) || hn.startsWith('['))) throw new Error('invalid ' + label);
  return u;
}
const safeLnurlUrl = (raw) => safePublicUrl(raw, 'LNURL address');
export const isInvoice = (s) => /^ln(bc|tb|bcrt|tbs)[0-9]/i.test(s);
export const isAddress = (s) => /^[a-z0-9._+-]+@[a-z0-9.-]+\.[a-z]{2,}$/i.test(s);
// bech32 LNURLs, and the LUD-17 forms (lnurlw://, lnurlp://, keyauth://) that are plain URLs
export const isLnurl = (s) => /^lnurl1[02-9ac-hj-np-z]+$/i.test(s) || /^(lnurl[cwp]|keyauth):\/\/[^\s]+$/i.test(s);
function decodeLnurl(s) {
  const m = s.match(/^(lnurl[cwp]|keyauth):\/\/(.+)$/i);
  const raw = m ? ((/\.onion(?:[:/]|$)/i.test(m[2].split('/')[0]) ? 'http://' : 'https://') + m[2]) : (() => { const { words } = bech32.decode(s.toLowerCase(), 2000); return new TextDecoder().decode(bech32.fromWords(words)); })();
  return safeLnurlUrl(raw).href;
}
// what an LNURL or Lightning address points at: a pay endpoint (payRequest) or a withdraw voucher
// (withdrawRequest, LUD-03). Some services put the whole withdraw request in the link itself.
export async function lnurlResolve(target) {
  const url = isLnurl(target) ? decodeLnurl(target) : safeLnurlUrl((() => { const [u, d] = target.split('@'); return `https://${d}/.well-known/lnurlp/${encodeURIComponent(u)}`; })()).href;
  const q = new URL(url).searchParams;
  if (q.get('tag') === 'withdrawRequest' && q.get('callback') && q.get('k1')) {
    const cb = safeLnurlUrl(q.get('callback')).href;
    return { tag: 'withdrawRequest', callback: cb, k1: q.get('k1'), minWithdrawable: +q.get('minWithdrawable') || 1000, maxWithdrawable: +q.get('maxWithdrawable') || 0, defaultDescription: q.get('defaultDescription') || '' };
  }
  let meta;
  try { meta = await (await fetch(url, { redirect: 'error', referrerPolicy: 'no-referrer' })).json(); } catch { throw new Error('could not reach ' + host(url)); }
  if (!meta || typeof meta !== 'object') throw new Error('invalid LNURL response');
  if (meta.status === 'ERROR') throw new Error(meta.reason || 'lnurl error');
  if (meta.callback) meta.callback = safeLnurlUrl(meta.callback).href;
  else if (meta.tag === 'payRequest' || meta.tag === 'withdrawRequest') throw new Error('invalid LNURL address');
  return meta;
}
export async function lnurlMeta(target) {
  const meta = await lnurlResolve(target);
  if (meta.tag !== 'payRequest') throw new Error('not a lightning pay endpoint');
  return meta;
}
// LNURL-withdraw: make an invoice at our mint and hand it to the service, which pays it.
// Returns the invoice's history entry; it completes like any invoice once the payment lands.
export async function lnurlWithdraw(meta, sats, url = S.active) {
  const minW = Number(meta.minWithdrawable), maxW = Number(meta.maxWithdrawable);
  if (!Number.isFinite(minW) || !Number.isFinite(maxW) || maxW <= 0) throw new Error('invalid withdrawal limits');
  const min = Math.max(1, Math.ceil(minW / 1000)), max = Math.floor(maxW / 1000);
  if (!Number.isSafeInteger(sats) || sats < min || sats > max) throw new Error(min === max ? `amount must be ${min} sat` : `amount must be ${min}–${max} sat`);
  const cb = safeLnurlUrl(meta.callback);
  const h = await createInvoice(sats, url, 'sat', meta.defaultDescription || 'LNURL withdraw');
  h.withdraw = cb.host; save();
  cb.searchParams.set('k1', String(meta.k1 || ''));
  cb.searchParams.set('pr', h.request);
  let r, unreachable = false;
  try { r = await (await fetch(cb, { redirect: 'error', referrerPolicy: 'no-referrer' })).json(); } catch { r = { status: 'ERROR', reason: 'could not reach ' + cb.host }; unreachable = true; }
  // The service may have received the request and may still pay: if we only failed to hear back, the invoice
  // stays in the history (pending), where a payment would still be minted. Only an explicit refusal removes it.
  if (unreachable) throw new Error(`${r.reason}. If the service pays the invoice anyway, it will show up in your history.`);
  if (r.status === 'ERROR') {
    // nothing will pay this invoice: don't leave it waiting in the history
    S.history = S.history.filter((x) => x !== h); save();
    throw new Error(r.reason || 'the service refused the withdrawal');
  }
  return h;
}
export async function lnurlInvoice(meta, sats, comment) {
  const minS = Number(meta.minSendable), maxS = Number(meta.maxSendable);
  if (!Number.isFinite(minS) || !Number.isFinite(maxS) || maxS <= 0) throw new Error('invalid payment limits');
  if (!Number.isSafeInteger(sats) || sats <= 0) throw new Error('invalid amount');
  const msat = sats * 1000;
  if (msat < minS || msat > maxS) throw new Error(`amount must be ${Math.ceil(minS / 1000)}–${Math.floor(maxS / 1000)} sat`);
  const cb = safeLnurlUrl(meta.callback);
  cb.searchParams.set('amount', String(msat));
  const maxCmt = Math.max(0, Math.floor(Number(meta.commentAllowed) || 0));
  if (comment && maxCmt) cb.searchParams.set('comment', String(comment).slice(0, maxCmt));
  let r;
  try { r = await (await fetch(cb, { redirect: 'error', referrerPolicy: 'no-referrer' })).json(); } catch { throw new Error('could not reach ' + cb.host); }
  if (!r || r.status === 'ERROR' || typeof r.pr !== 'string' || !r.pr) throw new Error(r?.reason || 'no invoice returned');
  // LUD-06: the invoice must be for exactly the amount asked for, so a service can't charge more
  let got = null;
  try { got = decodeBolt11(r.pr).sections.find((s) => s.name === 'amount')?.value ?? null; } catch {}
  if (got == null || Number(got) !== msat) throw new Error(`${cb.host} sent an invoice for a different amount than you entered. Nothing was paid.`);
  // LUD-06: the invoice commits to the metadata the person was shown
  let dh = null;
  try { dh = /** @type {any[]} */ (decodeBolt11(r.pr).sections).find((s) => s.name === 'description_hash')?.value ?? null; } catch {}
  if (typeof meta.metadata !== 'string' || !dh || String(dh).toLowerCase() !== bytesToHex(sha256(new TextEncoder().encode(meta.metadata)))) throw new Error(`${cb.host} sent an invoice that doesn’t match what it showed you. Nothing was paid.`);
  return r.pr;
}
export async function quoteInvoice(inv, url = S.active, unit = S.unit, mppMsat) {
  const w = await walletFor(url, unit);
  return mppMsat ? w.createMultiPathMeltQuote(inv, mppMsat) : w.createMeltQuoteBolt11(inv);
}
export const isOffer = (s) => /^lno1[02-9ac-hj-np-z]+$/i.test(s.trim());
// bitcoin: URIs (BIP-21/BIP-321), including ones with no on-chain address that only carry a
// Lightning invoice, a BOLT12 offer or a Cashu payment request, as BIP-353 names usually do
export function parseBitcoin(s) {
  s = s.trim();
  const m = s.match(/^bitcoin:([^?]*)(?:\?(.*))?$/i);
  const addr = m ? m[1] : s;
  const okAddr = /^(bc1|tb1|bcrt1)[02-9ac-hj-np-z]{8,87}$/i.test(addr) || /^[13mn2][1-9A-HJ-NP-Za-km-z]{25,34}$/.test(addr);
  if (!okAddr && !(m && !addr)) return null;
  let sats = 0, lightning = null, lno = null, creq = null;
  if (m && m[2]) {
    const p = new URLSearchParams(m[2]);
    const rawAmt = p.get('amount');
    if (rawAmt != null && rawAmt !== '') {
      if (!/^\d+(?:\.\d{1,8})?$/.test(rawAmt.trim())) return null;
      sats = Math.round(Number(rawAmt.trim()) * 1e8);
      if (!Number.isSafeInteger(sats) || sats < 0 || sats > 21e14) return null;
    }
    lightning = p.get('lightning'); lno = p.get('lno'); creq = p.get('creq');
  }
  if (!okAddr && !lightning && !lno && !creq) return null;
  const address = !okAddr ? '' : /^(bc1|tb1|bcrt1)/i.test(addr) ? addr.toLowerCase() : addr;
  return { address, sats, ...(lightning ? { lightning } : {}), ...(lno ? { lno } : {}), ...(creq ? { creq } : {}) };
}
// BIP-353 names (₿user@domain): the payment instructions, checked with DNSSEC. The checking code
// is a separate file, loaded the first time a name is looked up.
export const isBip353 = (s) => /^₿/.test(s.trim()) && isAddress(s.trim().slice(1));
export async function resolveName(name) {
  const mod = await import(/* separate bundle */ new URL('./bip353.js', import.meta.url).href);
  return mod.resolve(name);
}
export async function quoteOffer(offer, sats, url = S.active, unit = S.unit) {
  const w = await walletFor(url, unit);
  return w.createMeltQuoteBolt12(offer.trim().toLowerCase(), sats ? sats * 1000 : undefined);
}
export async function quoteOnchain(address, amount, url = S.active, unit = S.unit) {
  const w = await walletFor(url, unit);
  return w.createMeltQuoteOnchain(address, amount);
}
// The mint names the amount it will take. For a BOLT11 invoice it must not be more than the invoice asks for
// (a smaller share is fine: multi-path payments cover part of it), or a mint could overcharge unseen.
export function checkQuoteAmount(q, method, unit) {
  if (method !== 'bolt11' || (unit !== 'sat' && unit !== 'msat')) return;
  let msat = null;
  try { const v = decodeBolt11(String(q.request || '')).sections.find((x) => x.name === 'amount')?.value; msat = v == null ? null : Number(v); } catch {}
  if (msat == null) return; // no readable amount: the invoice check in the send screen already refused amountless ones
  const max = unit === 'sat' ? Math.ceil(msat / 1000) : msat;
  if (q.amount.toNumber() > max) throw new Error('The mint asked for more than the invoice amount. Nothing was paid.');
}
export async function payInvoice(q, memo, url = S.active, unit = S.unit, method = 'bolt11', feeIndex) {
  const amount = q.amount.toNumber();
  checkQuoteAmount(q, method, unit);
  let reserve;
  if (method === 'onchain') {
    const opt = (q.fee_options || []).find((f) => f.fee_index === feeIndex) || q.fee_options?.[0];
    if (!opt) throw new Error('mint returned no on-chain fee options');
    reserve = opt.fee_reserve.toNumber();
  } else {
    reserve = q.fee_reserve.toNumber();
  }
  const { w, send, h, spentInputSum } = await withProofLock(url, unit, async () => {
    const w = await walletFor(url, unit);
    const inputProofs = getProofs(url, unit);
    const before = sum(inputProofs);
    if (amount + reserve > before) throw new Error(`need ${fmt(amount + reserve, unit)} incl. fee reserve // have ${fmt(before, unit)} at ${host(url)}`);
    const note = outputNote(url, unit);
    const { keep, send } = await note.run((cb) => w.send(amount + reserve, inputProofs, { includeFees: true, onCountersReserved: cb }));
    note.done(); replaceProofs(url, unit, inputProofs, keep);
    const spentInputSum = before - sum(keep);
    const h = H({ kind: method === 'onchain' ? 'chain-out' : 'ln-out', method, amount, unit, mint: url, status: 'pending', quote: q.quote, request: q.request, memo, inflight: serializeProofs(send), reserve: Math.max(0, spentInputSum - amount) });
    // Until the mint has answered, a background check (settleMelt, releasePending) must leave this
    // payment alone: it would find the quote unpaid and the ecash unspent, hand the ecash back to
    // the wallet, and the payment would then go through with it anyway.
    busy.add(h.id);
    await flushSave(true);
    return { w, send, h, spentInputSum };
  });
  let sent = false; // set just before the mint can see the melt
  try {
    let res;
    try {
      // prepare first so the blank change outputs are stored before the mint sees the melt:
      // async and on-chain melts only hand out change once the quote is paid
      const preview = await w.prepareMelt(method, q, send);
      h.changeOut = preview.outputData.map((o) => OutputData.serialize(o));
      // if the change outputs can't be saved, don't let the mint see the melt: the change could never be recovered
      if (!(await flushSave(true))) throw new Error('Could not save the wallet on this device, so nothing was sent to the mint. Free up some storage and try again.');
      sent = true;
      res = await w.completeMelt(preview, undefined, method === 'onchain' ? { extraPayload: { fee_index: feeIndex ?? q.fee_options[0].fee_index } } : undefined);
    } finally { busy.delete(h.id); }
    if (res.quote.state === 'PAID' || (method === 'onchain' && res.quote.outpoint)) {
      const changeAmt = sum(res.change || []);
      addProofs(url, res.change || [], unit);
      h.status = res.quote.state === 'PAID' ? 'done' : 'pending';
      h.fee = Math.max(0, spentInputSum - changeAmt - amount);
      h.preimage = res.quote.payment_preimage || ''; h.outpoint = res.quote.outpoint || '';
      if (h.status === 'done') { delete h.inflight; delete h.changeOut; }
    } else if (res.quote.state === 'UNPAID') {
      // the mint answered that the payment didn't happen: take the ecash back now, not at the next check
      throw new Error('The payment failed. Nothing was paid.');
    }
    save();
  } catch (e) {
    if (!sent && h.status === 'pending') {
      // it failed before the mint was ever asked: give the ecash back now, without needing the network,
      // instead of reporting a payment "in flight" that was never sent
      addProofs(url, send, unit); delete h.inflight; delete h.changeOut; h.status = 'failed'; save();
      throw e;
    }
    await settleMelt(h).catch(() => {});
    if (h.status === 'failed') throw e;
  }
  return h;
}
export async function settleMelt(h, getWallet = walletFor) {
  if (!(h.kind === 'ln-out' || h.kind === 'chain-out') || h.status !== 'pending' || busy.has(h.id)) return;
  busy.add(h.id);
  try {
    const w = await getWallet(h.mint, h.unit);
    const q = h.method === 'onchain'
      ? await w.checkMeltQuoteOnchain(h.quote)
      : h.method === 'bolt12'
        ? await w.checkMeltQuoteBolt12(h.quote)
        : await w.checkMeltQuoteBolt11(h.request ? { quote: h.quote, request: h.request } : h.quote);
    if (q.outpoint) h.outpoint = q.outpoint;
    if (q.state === 'PAID') {
      const allChange = q.change || [];
      const nonZero = allChange.filter((x) => !Amount.from(x.amount).isZero());
      if (nonZero.length && h.changeOut) {
        try {
          await w.ensureOperableKeysets([...new Set(nonZero.map((x) => x.id))]);
          // Pass UNFILTERED q.change so signature indices match outputData[i] 1:1 (cashu-ts skips zeros internally)
          const changeProofs = w.createMeltChangeProofs(h.changeOut.map((o) => OutputData.deserialize(o)), allChange);
          addProofs(h.mint, changeProofs, h.unit);
          h.change = sum(changeProofs);
        } catch (e) {
          // Do NOT mark done or delete h.changeOut if reconstructing change failed; retry later to prevent fund loss
          console.warn('melt change recovery failed, keeping pending for retry', e);
          save();
          return;
        }
      }
      // change came back but the outputs to rebuild it were never saved: it can't be claimed. Say so,
      // instead of quietly counting it as spent.
      if (nonZero.length && !h.changeOut && !h.change) { h.changeLost = sum(nonZero); console.warn('melt change could not be recovered', h.id); }
      if (h.reserve != null) h.fee = Math.max(0, h.reserve - (h.change || 0) - (h.changeLost || 0));
      h.status = 'done'; h.preimage = q.payment_preimage || ''; delete h.inflight; delete h.changeOut;
    }
    else if (q.state === 'UNPAID' && h.inflight) {
      const proofs = deserializeProofs(h.inflight);
      const g = await w.groupProofsByState(proofs);
      // none still held by the mint for this payment: it is over. Take back what is unspent (all of
      // it, normally; if some was spent some other way the rest mustn't stay stuck here for good)
      if (!g.pending.length) {
        addProofs(h.mint, [...g.unspent], h.unit);
        h.status = 'failed'; delete h.inflight; delete h.changeOut;
      }
    }
    save();
  } finally { busy.delete(h.id); }
}
// pay one invoice from several mints at once (NUT-15 multi-path)
export async function payMultinut(invoice, parts, unit = S.unit) {
  if (unit !== 'sat' && unit !== 'msat') throw new Error(`multinut not supported for unit ${unit}`);
  const mult = unit === 'sat' ? 1000 : 1;
  const quotes = await Promise.all(parts.map(async ([url, amt]) => [url, await quoteInvoice(invoice, url, unit, amt * mult)]));
  const results = await Promise.allSettled(quotes.map(([url, q]) => payInvoice(q, 'multinut', url, unit)));
  const failed = results.filter((r) => r.status === 'rejected');
  if (failed.length) throw failed[0].reason;
  return results.map((r) => /** @type {PromiseFulfilledResult<any>} */ (r).value);
}
// a move between your own mints: both sides are marked `internal` so summaries don't count them
// as money in or out. maxFeePct: give up (before paying) if the Lightning fee would be higher
export async function moveFunds(to, amount, unit = S.unit, from = S.active, maxFeePct = 0) {
  const inv = await createInvoice(amount, to, unit, 'from ' + host(from));
  inv.internal = true;
  let out;
  try {
    const q = await quoteInvoice(inv.request, from, unit);
    const fee = q.fee_reserve.toNumber();
    if (maxFeePct && fee > Math.max(2, (amount * maxFeePct) / 100)) throw Object.assign(new Error('fee-too-high'), { fee });
    out = await payInvoice(q, 'to ' + host(to), from, unit);
    out.internal = true; save();
  } catch (e) {
    // nothing was paid: drop the invoice we made at the other mint, so it doesn't sit in history
    if (inv.status === 'pending' && !out) { S.history = S.history.filter((x) => x !== inv); save(); }
    throw e;
  }
  for (let i = 0; i < 8 && inv.status === 'pending'; i++) { await checkInvoice(inv).catch(() => {}); if (inv.status === 'pending') await new Promise((r) => setTimeout(r, 1500)); }
  return { inv, out };
}
// time vault: lock sats to a key nobody holds (its private half is thrown away), with our refund
// key allowed after `until`. Before then no one can spend them, us included; afterwards returnDue
// takes them back like any unclaimed locked send.
export async function lockVault(amount, until) {
  if (!(until > Date.now())) throw new Error('lock time must be in the future');
  const burn = newKey().pub; // the private key is never kept
  // blinded (P2BK): only this wallet ever spends it, and the mint can't link vaults by our refund key
  const h = await sendEcash(amount, { lockTo: burn, returnAfter: until - Date.now(), blind: true });
  h.vault = true; save();
  return h;
}
// spreading your risk: moves that bring the fullest mint over `limit` down to 90% of it,
// filling your other mints (each kept under that too), fullest room first
export function spreadPlan(limit) {
  if (!limit) return null;
  const target = Math.floor(limit * 0.9);
  const src = S.mints.map((m) => ({ m, b: bal(m.url, 'sat') })).filter((x) => x.b > limit).sort((a, b) => b.b - a.b)[0];
  if (!src) return null;
  const canMint = (m) => { const mm = m.info?.mintMethods; return (m.units || ['sat']).includes('sat') && (!mm || !mm.length || mm.some((x) => x.method === 'bolt11' && x.unit === 'sat')); };
  const dests = S.mints.filter((m) => m.url !== src.m.url && canMint(m)).map((m) => ({ url: m.url, room: target - bal(m.url, 'sat') })).filter((d) => d.room >= 100).sort((a, b) => b.room - a.room);
  let excess = src.b - target; const moves = [];
  for (const d of dests) { if (excess < 100) break; const a = Math.min(d.room, excess); moves.push({ to: d.url, amount: a }); excess -= a; }
  return { from: src.m.url, have: src.b, moves, left: Math.max(0, excess), noOthers: !dests.length };
}
// carry out a plan, one move at a time; onStep(move, result|error)
/** @param {any} plan @param {{ maxFeePct?: number, onStep?: (mv: any, r: any, e?: any) => void }} [opts] */
export async function spreadRun(plan, { maxFeePct = 0, onStep } = {}) {
  let moved = 0;
  for (const mv of plan.moves) {
    try { const r = await moveFunds(mv.to, mv.amount, 'sat', plan.from, maxFeePct); moved += mv.amount; onStep && onStep(mv, r); }
    catch (e) { onStep && onStep(mv, null, e); if (e.message !== 'fee-too-high') break; }
  }
  return moved;
}

/* ---------------- P2PK keys ---------------- */
export function newP2pkKey(privHex) {
  const priv = privHex || bytesToHex(randomBytes(32));
  const pub = bytesToHex(getPubKeyFromPrivKey(hexToBytes(priv)));
  if (S.p2pk.some((k) => k.pub === pub)) return S.p2pk.find((k) => k.pub === pub);
  const k = { pub, priv, used: false, ts: Date.now() };
  S.p2pk.unshift(k); save();
  return k;
}
export function importNsec(nsec) {
  const { prefix, words } = bech32.decode(nsec.trim().toLowerCase(), 200);
  if (prefix !== 'nsec') throw new Error('not an nsec');
  const bytes = bech32.fromWords(words);
  if (bytes.length !== 32) throw new Error('not an nsec');
  return newP2pkKey(bytesToHex(bytes));
}
// accepts hex pubkey (33-byte compressed or 32-byte x-only) or npub
export function parsePubkey(s) {
  s = s.trim();
  if (/^npub1/i.test(s)) {
    const { prefix, words } = bech32.decode(s.toLowerCase(), 200);
    const bytes = bech32.fromWords(words);
    if (prefix !== 'npub' || bytes.length !== 32) throw new Error('not a valid public key or npub');
    return assertLockKey('02' + bytesToHex(bytes));
  }
  if (/^(02|03)[0-9a-f]{64}$/i.test(s)) return assertLockKey(s.toLowerCase());
  if (/^[0-9a-f]{64}$/i.test(s)) return assertLockKey('02' + s.toLowerCase());
  throw new Error('not a valid public key or npub');
}
// a lock key must be a real point on the curve: ecash locked to anything else can never be spent or taken back
export function assertLockKey(k) {
  try { secp256k1.Point.fromHex(k); } catch { throw new Error('not a valid public key or npub'); }
  return k;
}
// our own key for getting locked sends back: kept apart from the keys we hand out for receiving
export function refundKey() {
  let k = S.p2pk.find((x) => x.refund);
  if (!k) { k = newP2pkKey(); k.refund = true; k.used = true; save(); }
  return k;
}
// locked sends whose time is up and that nobody claimed: take them back
let returningDue = false;
export async function returnDue(onReturn) {
  if (returningDue) return;
  returningDue = true;
  try {
    const due = S.history.filter((h) => h.kind === 'ecash-out' && h.status === 'pending' && h.refundAt && h.refundAt <= Date.now());
    for (const h of due) {
      try {
        if ((await checkClaimed(h)) !== 'pending') continue;
        await reclaim(h);
        if (h.status === 'reclaimed') { h.status = 'returned'; save(); onReturn && onReturn(h); }
      } catch {}
    }
  } finally { returningDue = false; }
}
// (a payment request's own lock key is never offered as your general key: sharing it would tie it to that request)
export const currentP2pk = () => S.p2pk.find((k) => !k.used && !k.refund && !k.request) || S.p2pk.find((k) => !k.refund && !k.request) || null;

/* ---------------- maintenance ---------------- */
export async function sweepSpent(onlyActive = false) {
  let removed = 0, firstErr = null;
  // first fetch what an interrupted swap left at the mint, so the balance isn't just cut
  await recoverSwaps().catch(() => {});
  await recoverOutputs().catch(() => {});
  for (const m of S.mints) {
    if (onlyActive && m.url !== S.active) continue;
    for (const unit of m.units || ['sat']) {
      try {
        await withProofLock(m.url, unit, async () => {
          const p = getProofs(m.url, unit); if (!p.length) return;
          const w = await walletFor(m.url, unit);
          const g = await w.groupProofsByState(p);
          if (g.spent.length) {
            removed += sum(g.spent);
            replaceProofs(m.url, unit, g.spent, []);
          }
        });
      } catch (e) { firstErr = firstErr || e; }
    }
  }
  if (firstErr && !removed) throw firstErr;
  return removed;
}
// tidying up: swap each mint's ecash for the fewest notes that make up the same amount. Fewer notes
// mean shorter tokens and, at mints that charge per note spent, lower fees later. The swap itself
// pays that mint's input fee once.
const popcount = (n) => { let c = 0; while (n > 0) { c += n & 1; n = Math.floor(n / 2); } return c; };
export async function tidyPlan() {
  const pairs = S.mints.flatMap((m) => (m.units || ['sat']).map((unit) => [m.url, unit])).filter(([u, n]) => getProofs(u, n).length >= 3);
  // every mint at once, so one slow mint doesn't hold up the list
  const rows = await Promise.all(pairs.map(async ([url, unit]) => {
    let p, fee;
    // count only notes the mint still honours, so the numbers match what the swap will do
    try { const w = await walletFor(url, unit); p = (await w.groupProofsByState(getProofs(url, unit))).unspent; fee = w.getFeesForProofs(p).toNumber(); } catch { return null; }
    if (p.length < 3) return null;
    const amount = sum(p), after = popcount(amount - fee);
    // only worth it when it removes a good share of the notes
    if (amount - fee <= 0 || p.length - after < Math.max(3, p.length / 3)) return null;
    return { url, unit, count: p.length, after, fee, amount };
  }));
  return rows.filter(Boolean);
}
export async function tidy(url, unit) {
  return withProofLock(url, unit, async () => {
    const w = await walletFor(url, unit);
    // notes already spent (elsewhere, or a payment that went through) would make the whole swap fail
    const g = await w.groupProofsByState(getProofs(url, unit));
    if (g.spent.length) replaceProofs(url, unit, g.spent, []);
    const old = g.unspent;
    if (old.length < 2) return { before: old.length, after: old.length, fee: 0 };
    const note = outputNote(url, unit);
    const fresh = await note.run((cb) => w.receive(old, { onCountersReserved: cb }));
    // ecash that arrived while the swap ran stays; only the swapped notes are replaced
    note.done(); replaceProofs(url, unit, old, fresh);
    await flushSave();
    const fee = sum(old) - sum(fresh);
    if (fee > 0) H({ kind: 'ecash-out', amount: fee, unit, mint: url, status: 'done', memo: 'mint fee for tidying up' });
    return { before: old.length, after: fresh.length, fee };
  });
}
// secrets of ecash this wallet has sent that nobody has claimed yet (pending tokens) or that is on its way
// to the mint in a payment: it is not in the balance on purpose, and must not be added back by a restore or sync
export function secretsInFlight(w, url) {
  const out = new Set();
  for (const h of S.history) {
    if (h.status !== 'pending' || h.mint !== url) continue;
    try { if (h.token) for (const p of w.decodeToken(h.token).proofs) out.add(p.secret); } catch {}
    try { if (h.inflight) for (const p of deserializeProofs(h.inflight)) out.add(p.secret); } catch {}
  }
  return out;
}
// restore ecash from a seed (current one by default) into this wallet
/** @param {string} url @param {string} [mnemonic] @param {(msg: string) => void} [log] */
export async function restoreMint(url, mnemonic = S.mnemonic, log = () => {}) {
  const foreign = mnemonic !== S.mnemonic;
  const seed = foreign ? mnemonicToSeedSync(mnemonic) : SEED;
  const tmpCounters = foreign ? { ...counterSource, _c: {}, async reserve(id, n) { const s = this._c[id] || 0; this._c[id] = s + n; return { start: s, count: n }; }, async advanceToAtLeast(id, n) { if ((this._c[id] || 0) < n) this._c[id] = n; }, async reserveAt(id, s, c) { this._c[id] = s + c; return { start: s, count: c }; } } : counterSource;
  await addMint(url);
  const m = mintOf(url);
  const totals = {};
  for (const unit of m.units || ['sat']) {
    const w = await walletFor(url, unit, seed, tmpCounters);
    let found = [];
    for (const ks of w.keyChain.getKeysets()) {
      if (ks.unit !== unit) continue;
      log(`scan ${unit} keyset ${ks.id.slice(0, 12)}…`);
      try {
        await w.keyChain.ensureKeysetKeys(ks.id);
        const { proofs, lastCounterWithSignature } = await w.batchRestore(100, undefined, 0, ks.id);
        if (lastCounterWithSignature != null) await tmpCounters.advanceToAtLeast(ks.id, lastCounterWithSignature + 1);
        found = found.concat(proofs);
      } catch (e) { log(`skip ${ks.id.slice(0, 12)}: ${e.message || e}`); }
    }
    if (!found.length) continue;
    const g = await w.groupProofsByState(found);
    let mine = g.unspent;
    if (foreign && mine.length) {
      log('re-keying to this wallet…');
      const note = outputNote(url, unit), wm = await walletFor(url, unit), old = mine;
      mine = await note.run((cb) => wm.receive(old, { onCountersReserved: cb }));
      note.done();
    }
    // count only ecash this wallet didn't already hold (running a restore twice, or after loading a
    // backup file, mustn't add the same money to the history again)
    const held = new Set(getProofs(url, unit).map((p) => p.secret));
    // ecash this wallet sent that nobody has claimed yet (a token, or a payment in flight) is found
    // again by the scan, but it is not ours to add back: spending it would break what was sent
    if (!foreign) for (const s of secretsInFlight(w, url)) held.add(s);
    const fresh = mine.filter((p) => !held.has(p.secret));
    // add them under the mint's proof lock and look at them once more there: a send may have spent some of
    // them since the scan, and they must not come back as income
    let added = [];
    await withProofLock(url, unit, async () => {
      const now = new Set(getProofs(url, unit).map((p) => p.secret));
      const cand = fresh.filter((p) => !now.has(p.secret));
      added = cand.length ? (await w.groupProofsByState(cand)).unspent : [];
      addProofs(url, added, unit);
    });
    const amt = sum(added);
    if (amt) { H({ kind: 'ecash-in', amount: amt, unit, mint: url, status: 'done', memo: 'restored from seed' }); log(`found ${fmt(amt, unit)}`); }
    totals[unit] = (totals[unit] || 0) + amt;
  }
  return totals;
}
// move every balance onto fresh outputs (used after generating a new seed)
/** @param {(msg: string) => void} [log] */
export async function rekeyAll(log = () => {}) {
  let firstErr = null;
  for (const m of S.mints) for (const unit of m.units || ['sat']) {
    // one unreachable mint must not strand the ecash at the others: carry on, then report the first failure
    try {
      await withProofLock(m.url, unit, async () => {
        if (!getProofs(m.url, unit).length) return;
        const w = await walletFor(m.url, unit);
        // a note that is already spent would make the whole swap fail: drop those first, as tidy does
        const g = await w.groupProofsByState(getProofs(m.url, unit));
        if (g.spent.length) replaceProofs(m.url, unit, g.spent, []);
        const p = g.unspent; if (!p.length) return;
        log(`re-keying ${fmt(sum(p), unit)} at ${host(m.url)}`);
        const note = outputNote(m.url, unit);
        const fresh = await note.run((cb) => w.receive(p, { onCountersReserved: cb }));
        note.done(); replaceProofs(m.url, unit, p, fresh);
        await flushSave();
      });
    } catch (e) { firstErr = firstErr || e; log(`${host(m.url)}: ${e?.message || e}`); }
  }
  if (firstErr) throw firstErr;
}
export async function releasePending(getWallet = walletFor) {
  let n = 0;
  for (const h of S.history) if ((h.kind === 'ln-out' || h.kind === 'chain-out') && h.status === 'pending' && h.inflight && !busy.has(h.id)) {
    busy.add(h.id);
    try {
      const proofs = deserializeProofs(h.inflight);
      let unspent = proofs;
      try { unspent = (await (await getWallet(h.mint, h.unit)).groupProofsByState(proofs)).unspent; } catch { continue; } // can't reach the mint: don't guess
      if (unspent.length < proofs.length) continue; // the mint is still paying (or paid): leave it to settle
      if (h.status !== 'pending' || !h.inflight) continue; // settled while we asked
      addProofs(h.mint, unspent, h.unit); delete h.inflight; delete h.changeOut; h.status = 'failed'; n++;
    } finally { busy.delete(h.id); }
  }
  save();
  return n;
}
export async function settleAll({ invoices = true, sent = true, all = false } = {}) {
  await recoverSwaps().catch(() => {});
  await recoverOutputs().catch(() => {});
  const twoWeeks = Date.now() - 14 * 864e5;
  // payments in flight are always checked, however many other pending items there are (a stranger can send
  // unclaimed-token DMs to fill the short list); the cap only applies to the rest
  const melts = S.history.filter((x) => (x.kind === 'ln-out' || x.kind === 'chain-out') && x.status === 'pending');
  const rest = S.history.filter((x) => (x.status === 'pending' || x.live || (x.status === 'expired' && x.kind === 'ln-in' && Date.now() - (x.ts || 0) < 2 * 864e5)) && (all ? x.ts > twoWeeks : true)).slice(0, all ? 60 : 25);
  const list = [...new Set([...melts, ...rest])];
  for (const h of list) {
    try {
      if ((h.kind === 'ln-in' || h.kind === 'chain-in') && invoices) await checkInvoice(h);
      else if (h.kind === 'ln-out' || h.kind === 'chain-out') await settleMelt(h);
      else if (h.kind === 'ecash-out' && sent) await checkClaimed(h);
    } catch {}
  }
}
// fiat price: refreshed every 30 s while the app is on screen and again when you come back to it
let priceAt = 0;
export const priceAge = () => Date.now() - priceAt;
export async function loadPrice() {
  if (!S.settings.fiat) return false;
  const cur = S.settings.fiatCur;
  try {
    const r = await (await fetch(`https://api.coinbase.com/v2/prices/BTC-${encodeURIComponent(cur)}/spot`)).json();
    const p = parseFloat(r?.data?.amount);
    if (!(p > 0) || !Number.isFinite(p)) return false;
    priceAt = Date.now();
    if (p !== S.price[cur]) { S.price[cur] = p; save(); return true; }
  } catch {}
  return false;
}
export function safeAuditorApi() {
  let u;
  try { u = new URL(String(S.settings.auditorApi || '').trim()); } catch { throw new Error('invalid auditor API URL'); }
  const local = u.hostname === 'localhost' || u.hostname === '127.0.0.1';
  if (u.protocol !== 'https:' && !(local && u.protocol === 'http:')) throw new Error('auditor API must use HTTPS');
  if (u.username || u.password) throw new Error('invalid auditor API URL');
  return (u.origin + u.pathname).replace(/\/+$/, '');
}
export async function auditInfo(url) {
  const api = safeAuditorApi();
  const r = await fetch(`${api}/mints/url?url=${encodeURIComponent(url)}`);
  if (r.status === 404) return null;
  if (!r.ok) throw new Error('auditor error ' + r.status);
  const m = await r.json();
  if (!m) return null;
  let swaps = [];
  if (m.id != null) { try { swaps = await (await fetch(`${api}/swaps/mint/${encodeURIComponent(String(m.id))}?skip=0&limit=50`)).json(); } catch {} }
  return { ...m, swaps: Array.isArray(swaps) ? swaps : [] };
}
// Mint health from MintRadar (mintradar.org), an independent monitor that checks every mint it knows
// every 5 minutes. Only its stable wallet API is used, and only when the mint's details are opened.
export const MINTRADAR_API = 'https://mintradar.org/api/v1/wallets/mints/';
export const MINTRADAR_PAGE = 'https://mintradar.org/mint/';
const pct = (x) => (typeof x === 'number' && Number.isFinite(x) && x >= 0 && x <= 100 ? Math.round(x * 10) / 10 : null);
const isoTime = (x) => { const t = typeof x === 'string' ? Date.parse(x) : NaN; return Number.isFinite(t) ? t : null; };
// what MintRadar said, reduced to what is shown, with every field type-checked (it is a third party)
export function parseMintRadar(body) {
  const m = body && typeof body === 'object' ? body.mint : null;
  if (!m || typeof m !== 'object' || typeof m.url !== 'string') return null;
  const status = ['online', 'degraded', 'offline', 'archived'].includes(m.status) ? m.status : 'offline';
  const swaps = Number.isSafeInteger(m.audit?.swaps7d) && m.audit.swaps7d > 0 ? m.audit.swaps7d : 0;
  const failed = Number.isSafeInteger(m.audit?.attributedFailures) && m.audit.attributedFailures > 0 ? Math.min(m.audit.attributedFailures, swaps) : 0;
  const h = {
    status, score: pct(m.score), scoreStale: m.scoreStale === true,
    uptime7d: pct(m.uptime7dPct), uptime30d: pct(m.uptime30dPct),
    checked: isoTime(m.lastCheckedAt), downSince: isoTime(m.downSince),
    swaps, okRate: swaps ? Math.round(((swaps - failed) / swaps) * 100) : null,
    mintDisabled: m.mintDisabled === true, meltDisabled: m.meltDisabled === true,
    outdated: m.outdated === true, isTest: m.isTest === true,
    page: MINTRADAR_PAGE + encodeURIComponent(m.url),
  };
  // the same bars as Minibits: 95% uptime (MintRadar's own), 85% swap success over at least 10 swaps
  /** @type {string[]} */ const warn = [];
  if (status !== 'online') warn.push(status); // archived, offline or degraded
  if (status !== 'archived' && h.uptime30d != null && h.uptime30d < 95) warn.push('uptime');
  if (swaps >= 10 && h.okRate < 85) warn.push('swaps');
  if (h.mintDisabled) warn.push('mintDisabled');
  if (h.meltDisabled) warn.push('meltDisabled');
  if (h.outdated) warn.push('outdated');
  if (h.isTest) warn.push('test');
  return { ...h, warn };
}
export async function mintHealth(url) {
  const ac = new AbortController(), timer = setTimeout(() => ac.abort(), 8000);
  try {
    const r = await fetch(MINTRADAR_API + encodeURIComponent(url), { headers: { Accept: 'application/json' }, signal: ac.signal, credentials: 'omit', referrerPolicy: 'no-referrer' });
    if (r.status === 404) return null; // not tracked
    if (!r.ok) throw new Error('MintRadar error ' + r.status);
    return parseMintRadar(await r.json());
  } finally { clearTimeout(timer); }
}
export { getEncodedToken };
