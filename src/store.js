// Persistent state, settings and formatting helpers.
import { serializeProofs, deserializeProofs, sumProofs } from '@cashu/cashu-ts';

export const KEY = 'blindsig.v1';
export const VERSION = '1.27.0';

export const DEFAULT_SETTINGS = {
  theme: 'green', // green (the default) | bitcoin | nuts | sky | zap | gray
  lang: '', // '' = follow the device language
  keypad: true,
  sounds: true,
  soundsOnSilent: false, // iPhone: play even with the ring switch on silent
  haptics: true,
  motion: true,
  btcSymbol: false,
  hideAmounts: false,
  hideHistory: false,
  mintWarn: 100000, autoSpread: false, // warn when one mint holds more than this many sats; 0 = never
  confirmOver: 0, // with a PIN set: ask for it (or Face ID) before sending more than this many sats; 0 = never // fold the history away on the main screen, for a clean screen (tap History) // show •••• instead of balances and amounts on the main screen (tap the balance)
  fiat: true,
  fiatCur: 'USD',
  checkIncoming: true,
  checkStartup: true,
  checkAll: false,
  checkSent: true,
  websockets: true,
  autoPaste: false,
  receiveSwaps: false,
  auditor: true,
  mintRadar: true,
  auditorApi: 'https://api.audit.8333.space',
  auditorUrl: 'https://audit.8333.space',
  multinut: false,
  nfcEncoding: 'url', // text | url | binary (url: any phone that taps the card opens the wallet)
  nfcQuick: true,
  p2pkQuick: false,
  p2bk: false, // remember whether locked sends hide the key from the mint (P2BK, NUT-28)
  dleq: true, // put the mint's signature proofs (NUT-12) in tokens we send, so they can be checked offline
};

const blank = () => ({
  v: 2, mnemonic: null, counters: {}, mints: [], active: null, unit: 'sat',
  proofs: {}, history: [], p2pk: [], price: {}, settings: { ...DEFAULT_SETTINGS }, onboarded: false, contacts: [], mintCache: {},
});

function load() {
  let s;
  try { s = JSON.parse(localStorage.getItem(KEY)); } catch {}
  if (!s) return blank();
  s = Object.assign(blank(), s);
  // v1 -> v2 migration: proofs keyed by url, sat only; top-level fiat flag
  if (!s.v || s.v < 2) {
    const np = {};
    for (const [k, v] of Object.entries(s.proofs || {})) np[k.includes('|') ? k : `${k}|sat`] = v;
    s.proofs = np;
    s.history = (s.history || []).map((h) => ({ unit: 'sat', ...h }));
    s.mints = (s.mints || []).map((m) => ({ units: ['sat'], ...m }));
    if (typeof s.fiat === 'boolean') s.settings.fiat = s.fiat;
    delete s.fiat;
    if (typeof s.price === 'number') s.price = { USD: s.price };
    s.onboarded = !!s.mnemonic;
    s.v = 2;
  }
  s.settings = { ...DEFAULT_SETTINGS, ...(s.settings || {}) };
  s.settings.theme = normTheme(s.settings.theme);
  return s;
}

export const FIAT_CURRENCIES = ['USD', 'EUR', 'GBP', 'CAD', 'CHF', 'AUD', 'JPY', 'BRL', 'MXN', 'INR', 'ZAR', 'NZD', 'SEK', 'NOK', 'DKK', 'PLN', 'CZK', 'TRY', 'ARS', 'NGN'];
const BAD_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
function cleanObj(o) {
  if (!o || typeof o !== 'object' || Array.isArray(o)) return {};
  const out = {};
  for (const [k, v] of Object.entries(o)) if (!BAD_KEYS.has(k)) out[k] = v;
  return out;
}
function safeCfgUrl(u, fallback) {
  try {
    const p = new URL(String(u || '').trim());
    const local = p.hostname === 'localhost' || p.hostname === '127.0.0.1';
    if (p.protocol === 'https:' || (local && p.protocol === 'http:')) return (p.origin + p.pathname).replace(/\/+$/, '');
  } catch {}
  return fallback;
}

export const S = load();
// a saved state or backup file may be old, damaged or hand-edited: every top-level field must have
// the shape the wallet expects (an array where it maps, an object where it looks things up), or the
// first payment after loading it would throw half way through
export function normalize(s) {
  const b = blank();
  s = Object.assign(blank(), cleanObj(s));
  for (const k of Object.keys(b)) {
    const want = b[k];
    if (Array.isArray(want)) { if (!Array.isArray(s[k])) s[k] = want; }
    else if (want && typeof want === 'object') { s[k] = cleanObj(s[k]); }
  }
  // counters are whole numbers; anything else would derive the wrong secrets (NUT-13)
  for (const [id, n] of Object.entries(s.counters)) { if (!Number.isSafeInteger(n) || n < 0) delete s.counters[id]; }
  for (const [k, v] of Object.entries(s.proofs)) { if (!Array.isArray(v)) s.proofs[k] = []; }
  if (typeof s.unit !== 'string' || !/^[a-z0-9_-]{1,16}$/i.test(s.unit)) s.unit = 'sat';
  const hadRadar = s.settings && typeof s.settings === 'object' && 'mintRadar' in s.settings;
  s.settings = { ...DEFAULT_SETTINGS, ...cleanObj(s.settings) };
  // someone who had turned the auditor off doesn't get a new outside service switched on for them
  if (!hadRadar && s.settings.auditor === false) s.settings.mintRadar = false;
  s.settings.theme = normTheme(s.settings.theme);
  if (!FIAT_CURRENCIES.includes(s.settings.fiatCur)) s.settings.fiatCur = DEFAULT_SETTINGS.fiatCur;
  s.settings.auditorUrl = safeCfgUrl(s.settings.auditorUrl, DEFAULT_SETTINGS.auditorUrl);
  s.settings.auditorApi = safeCfgUrl(s.settings.auditorApi, DEFAULT_SETTINGS.auditorApi);
  return s;
}

/* ---------- persistence: IndexedDB (no 5 MB limit), localStorage fallback ---------- */
// With a PIN set, the saved state is an encrypted envelope:
// { enc: 1, kdf, iter, salt, chk: {iv, ct}, iv, ct, pub: { theme, lang, len, after } }
// AES-256-GCM with a key derived from the PIN (PBKDF2-SHA256). `pub` holds only what the
// lock screen needs before unlocking. The key lives in memory as a non-extractable CryptoKey.
let db = null;
let key = null; // CryptoKey while a PIN is set and the wallet is unlocked
let env = null; // envelope header (no ciphertext) while a PIN is set
function openDb() {
  return new Promise((res) => {
    try {
      const r = indexedDB.open('blindsig', 1);
      r.onupgradeneeded = () => r.result.createObjectStore('kv');
      r.onsuccess = () => res(r.result);
      r.onerror = () => res(null);
    } catch { res(null); }
  });
}
const idbGet = (k) => new Promise((res) => { try { const r = db.transaction('kv').objectStore('kv').get(k); r.onsuccess = () => res(r.result); r.onerror = () => res(undefined); } catch { res(undefined); } });
const idbDel = (k) => new Promise((res) => { try { const tx = db.transaction('kv', 'readwrite'); tx.objectStore('kv').delete(k); tx.oncomplete = () => res(true); tx.onerror = () => res(false); tx.onabort = () => res(false); } catch { res(false); } });

// in chunks: spreading a large wallet's bytes into one call overflows the stack
export const b64 = (buf) => { const u8 = new Uint8Array(buf); let s = ''; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000)); return btoa(s); };
export const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const enc = new TextEncoder(), dec = new TextDecoder();
const CHECK = 'blindsig-pin-check';
export const PIN_ITER = 600000;
async function deriveKey(pin, salt, iter) {
  const base = await crypto.subtle.importKey('raw', enc.encode(pin), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: iter }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}
async function seal(k, text) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, k, enc.encode(text));
  return { iv: b64(iv), ct: b64(ct) };
}
async function open_(k, box) {
  return dec.decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(box.iv) }, k, unb64(box.ct)));
}

let lockedRaw = null; // encrypted envelope found at startup, waiting for the PIN
// A tiny separate marker holds the revision last written, so a tab can tell cheaply, right before it writes,
// whether another tab has saved since it loaded. (A tab frozen in the background, or one that sat on the PIN
// pad while another worked, would otherwise write its old copy over newer ecash and counters.)
const REVKEY = KEY + '.rev';
const diskRev = () => { try { return Number(localStorage.getItem(REVKEY)) || 0; } catch { return 0; } };
const markRev = (r) => { try { localStorage.setItem(REVKEY, String(r)); } catch {} };
let conflictHandler = null;
export const onWriteConflict = (f) => { conflictHandler = f; };
let rev = 0; // monotonic save revision across IndexedDB & localStorage so stale store never wins
// load the newest saved state before the rest of the app starts.
// Returns { locked: true, pub } when a PIN must be entered first (then call unlock(pin)).
export async function initStore() {
  db = await openDb();
  const rawIdb = db ? await idbGet('state') : undefined;
  let rawLs = null; try { rawLs = localStorage.getItem(KEY); } catch {}
  const parseSafe = (s) => { if (s == null) return null; try { return JSON.parse(s); } catch { return null; } };
  const pIdb = parseSafe(rawIdb), pLs = parseSafe(rawLs);
  // Always prefer an encrypted envelope over plaintext if either store is encrypted (prevents PIN bypass
  // if an IndexedDB write failed during setPin and fell back to localStorage). Between two stores of
  // the same type, pick the higher monotonic revision so stale proofs/counters never roll back.
  let parsed = null;
  if (pIdb && pLs) {
    const eIdb = pIdb.enc === 1, eLs = pLs.enc === 1;
    if (eIdb !== eLs) parsed = eIdb ? pIdb : pLs;
    else parsed = (Number(pLs.rev) || 0) > (Number(pIdb.rev) || 0) ? pLs : pIdb;
  } else {
    parsed = pIdb || pLs;
  }
  if (!parsed) return { locked: false };
  rev = Math.max(Number(pIdb?.rev) || 0, Number(pLs?.rev) || 0, diskRev());
  if (parsed && parsed.enc === 1) {
    lockedRaw = parsed;
    env = { ...parsed }; delete env.iv; delete env.ct;
    for (const k of Object.keys(S)) delete S[k];
    Object.assign(S, blank());
    if (parsed.pub?.theme) S.settings.theme = normTheme(parsed.pub.theme);
    if (parsed.pub?.lang) S.settings.lang = parsed.pub.lang;
    if (parsed.pub?.fx) Object.assign(S.settings, parsed.pub.fx);
    return { locked: true, pub: parsed.pub || {} };
  }
  try { const st = normalize(parsed); for (const k of Object.keys(S)) delete S[k]; Object.assign(S, st); } catch {}
  if (db && (!pIdb || (Number(pLs?.rev) || 0) > (Number(pIdb?.rev) || 0)) && rawLs) save(); // migrate/sync localStorage -> IndexedDB
  return { locked: false };
}
async function refreshLocked() {
  const rawIdb = db ? await idbGet('state') : undefined;
  let rawLs = null; try { rawLs = localStorage.getItem(KEY); } catch {}
  const ps = (s) => { if (s == null) return null; try { return JSON.parse(s); } catch { return null; } };
  const cand = [ps(rawIdb), ps(rawLs)].filter((x) => x && x.enc === 1).sort((a, b) => (Number(b.rev) || 0) - (Number(a.rev) || 0))[0];
  if (cand && (Number(cand.rev) || 0) > (Number(lockedRaw.rev) || 0)) {
    lockedRaw = cand; env = { ...cand }; delete env.iv; delete env.ct;
    rev = Math.max(rev, Number(cand.rev) || 0);
  }
}
// Decoy PIN: a second, separate wallet sealed under its own PIN in env.alt { salt, chk, len, iv, ct }.
// The PIN that's entered at startup decides which wallet opens; the other stays sealed and untouched.
let slot = 'main', mainBox = null; // mainBox: the real wallet's ciphertext, kept as is while the decoy is open
async function tryKey(pin, box) {
  try { const k = await deriveKey(pin, unb64(box.salt), env.iter); return (await open_(k, box.chk)) === CHECK ? k : null; } catch { return null; }
}
// does this PIN open the wallet that's open now? (checks a small sealed value, not the whole state)
export async function checkPin(pin) {
  if (!env) return true;
  return tryKey(pin, slot === 'alt' ? env.alt : env);
}
// is this the decoy's PIN? (from the real wallet only: changing the real PIN)
export async function isDecoyPin(pin) { return !!env?.alt && slot === 'main' && !!(await tryKey(pin, env.alt)); }
// is this the real wallet's PIN? (from the real wallet only: setting up a decoy)
export async function isMainPin(pin) { return !!env && slot === 'main' && !!(await tryKey(pin, env)); }
// first unlock after a cold start: decrypt the saved state into S
export async function unlock(pin) {
  // another tab may have saved (or changed the PIN / decoy) while this one sat on the PIN pad:
  // refresh the envelope BEFORE checking the PIN so new salt/keys are used
  if (lockedRaw) { try { await refreshLocked(); } catch {} }
  if (!env) return false;
  // both checks always run, side by side, so the decoy PIN takes no longer than the real one
  const [k, ka] = await Promise.all([tryKey(pin, env), env.alt ? tryKey(pin, env.alt) : null]);
  if (!k && !ka) return false;
  const useAlt = !k && !!ka;
  // already open: only confirm the PIN of the wallet that is open. Switching the slot here would
  // seal the open wallet's state into the other one's place on the next save.
  if (!lockedRaw && key) return useAlt ? slot === 'alt' : slot === 'main';
  if (lockedRaw) {
    const st = normalize(JSON.parse(await open_(useAlt ? ka : k, useAlt ? env.alt : lockedRaw)));
    for (const x of Object.keys(S)) delete S[x];
    Object.assign(S, st);
    if (useAlt) mainBox = { iv: lockedRaw.iv, ct: lockedRaw.ct };
    lockedRaw = null;
  }
  slot = useAlt ? 'alt' : 'main';
  key = useAlt ? ka : k;
  return true;
}
export const decoyOn = () => !!env?.alt;
export const inDecoy = () => slot === 'alt';
// a fresh, empty wallet state (for the decoy)
export const freshState = () => normalize(blank());
// seal a decoy wallet under its own PIN (from the real wallet)
export async function setDecoy(pin, state) {
  if (!env || slot !== 'main' || !key) throw new Error('PIN lock is off');
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const k = await deriveKey(pin, salt, env.iter);
  env.alt = { salt: b64(salt), chk: await seal(k, CHECK), len: pin.length, ...(await seal(k, JSON.stringify(state))) };
  await flushSave(true);
}
// change the decoy wallet from the real one: needs its PIN; fn edits its state
export async function editDecoy(pin, fn) {
  if (!env?.alt || slot !== 'main') return false;
  const k = await tryKey(pin, env.alt); if (!k) return false;
  const st = normalize(JSON.parse(await open_(k, env.alt)));
  await fn(st);
  env.alt = { ...env.alt, ...(await seal(k, JSON.stringify(st))) };
  await flushSave(true);
  return true;
}
export async function clearDecoy() { if (!env?.alt || slot !== 'main') return; delete env.alt; await flushSave(true); }
/* ---------- backup file: the whole wallet, encrypted with a password ---------- */
// { blindsig: 'backup', v: 1, created, kdf, iter, salt, iv, ct } — AES-256-GCM, key from the password
// with PBKDF2-SHA256. Holds everything in S: seed, ecash, history, notes, keys and settings.
export async function encryptBackup(password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const k = await deriveKey(password, salt, PIN_ITER);
  const box = await seal(k, JSON.stringify(S));
  return JSON.stringify({ blindsig: 'backup', v: 1, created: new Date().toISOString(), kdf: 'pbkdf2-sha256', iter: PIN_ITER, salt: b64(salt), ...box });
}
// returns the wallet inside, or throws 'not-backup' / 'wrong-password' / 'damaged'
export async function decryptBackup(text, password) {
  let f; try { f = JSON.parse(text); } catch { throw new Error('not-backup'); }
  if (!f || f.blindsig !== 'backup' || !f.ct || !f.iv || !f.salt) throw new Error('not-backup');
  const iter = Number(f.iter || PIN_ITER);
  if (!Number.isSafeInteger(iter) || iter < 100000 || iter > 5000000) throw new Error('damaged');
  let json;
  try { json = await open_(await deriveKey(password, unb64(f.salt), iter), f); } catch { throw new Error('wrong-password'); }
  let st; try { st = JSON.parse(json); } catch { throw new Error('damaged'); }
  if (!st || typeof st !== 'object' || !st.mnemonic || !Array.isArray(st.mints)) throw new Error('damaged');
  return { state: normalize(st), created: f.created };
}
// put a wallet from a backup file in place of the current one and write it to disk
export async function replaceState(st) {
  for (const x of Object.keys(S)) delete S[x];
  Object.assign(S, normalize(st));
  await flushSave(true);
}

export const pinOn = () => !!env;
// Face ID / Touch ID: the PIN, sealed with a key that only the passkey's PRF output can make.
// Kept in the readable header (it's encrypted), so the lock screen can offer it before unlocking.
export const bioInfo = () => (env?.bio ? { id: env.bio.id, salt: env.bio.salt } : null);
export async function setBio(id, salt, prfKey, pin) { if (!env || slot === 'alt') return; env.bio = { id, salt, ...(await seal(prfKey, pin)) }; await flushSave(true); }
export async function clearBio() { if (!env?.bio || slot === 'alt') return; delete env.bio; await flushSave(true); }
export async function bioPin(prfKey) { return open_(prfKey, env.bio); }
export const pinInfo = () => (env ? { len: env.pub?.len || 6, after: env.pub?.after ?? 300 } : null);
// turn the PIN on, or change it: re-encrypt everything under a new salt and key
export async function setPin(pin, after) {
  if (slot === 'alt') throw new Error('not available');
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const k = await deriveKey(pin, salt, PIN_ITER);
  // a new PIN drops Face ID: the PIN sealed for it would be the old one. A decoy stays only while
  // its PIN is the same length (the lock screen shows one number of dots for both)
  const alt = env?.alt && env.alt.len === pin.length ? env.alt : undefined;
  env = { enc: 1, kdf: 'pbkdf2-sha256', iter: PIN_ITER, salt: b64(salt), chk: await seal(k, CHECK), pub: { len: pin.length, after: after ?? env?.pub?.after ?? 300 }, ...(alt ? { alt } : {}) };
  key = k;
  await flushSave(true);
}
export async function clearPin() { if (slot === 'alt') return; env = null; key = null; await flushSave(true); }
export async function setLockAfter(sec) { if (!env || slot === 'alt') return; env.pub.after = sec; await flushSave(true); }

let writing = null, queued = false;
let lastOk = true; // did the latest write reach the disk?
let wiped = false;
export function save() {
  if (wiped) return false;
  queued = true;
  // the snapshot is taken at the end of the current tick, not right now: changes made together
  // (ecash taken out of the wallet + the history entry that holds it) land in one write, or none
  if (!writing) writing = Promise.resolve().then(flush);
  return true;
}
async function flush() {
  try {
    while (queued) {
      queued = false;
      // another tab has saved since this one last wrote or loaded: stop, and never overwrite it
      if (diskRev() > rev) { wiped = true; queued = false; try { conflictHandler?.(); } catch {} return; }
      try {
        rev += 1;
        markRev(rev); // claimed right after the check, before anything is awaited, so a second tab sees it
        S.rev = rev;
        const json = JSON.stringify(S);
        let out = json;
        if (env && key) {
          if (slot !== 'alt') {
            env.pub.theme = S.settings.theme; env.pub.lang = S.settings.lang || '';
            env.pub.fx = { sounds: S.settings.sounds !== false, haptics: S.settings.haptics !== false, soundsOnSilent: !!S.settings.soundsOnSilent, motion: S.settings.motion !== false };
          }
          env.rev = rev;
          if (slot === 'alt') { env.alt = { ...env.alt, ...(await seal(key, json)) }; out = JSON.stringify({ ...env, ...mainBox }); }
          else out = JSON.stringify({ ...env, ...(await seal(key, json)) });
        } else if (env) continue; // still locked: never overwrite the encrypted state
        await writeRaw(out, !!env);
        markRev(rev);
        lastOk = true;
      } catch (e) {
        lastOk = false;
        // never fall back to writing plaintext; try again shortly
        console.error('save failed', e);
        setTimeout(save, 1500);
      }
    }
  } finally { writing = null; }
}
// wait until everything is on disk (call before reloading the page). Resolves to false when the
// write failed (it is tried again shortly): what must be on disk before going on, isn't.
export async function flushSave(force) {
  if (force) save();
  while (writing) await writing;
  return lastOk && !wiped;
}
function writeRaw(text, secret) {
  /** @type {Promise<void>} */
  return new Promise((res, rej) => {
    const ls = () => {
      // nothing took the write (IndexedDB failed and localStorage is full or blocked): report it, so
      // flush() tries again, and above all keep the older copy IndexedDB still holds. Deleting it
      // here would leave no saved wallet at all.
      try { localStorage.setItem(KEY, text); } catch (e) { return rej(e); }
      // localStorage now holds the newer (or encrypted) state: clear the stale IndexedDB copy
      if (db) idbDel('state').finally(() => res());
      else res();
    };
    if (!db) return ls();
    try {
      const tx = db.transaction('kv', 'readwrite');
      tx.objectStore('kv').put(text, 'state');
      // once IndexedDB holds the state, drop the old localStorage copy (always, when it would be plaintext)
      tx.oncomplete = () => { try { if (secret || localStorage.getItem(KEY)) localStorage.removeItem(KEY); } catch {} res(); };
      tx.onerror = ls; tx.onabort = ls;
    } catch { ls(); }
  });
}
// a tab that gave way to another one must never write again: it would overwrite the active tab's wallet
export function freezeStore() { wiped = true; queued = false; }
export async function wipeStore() {
  wiped = true; queued = false;
  while (writing) await writing;
  try { localStorage.removeItem(KEY); localStorage.removeItem(KEY + '.lock'); localStorage.removeItem(REVKEY); } catch {}
  env = null; key = null; lockedRaw = null;
  // true only when the stored copy is really gone: otherwise the next start would bring the "wiped" wallet back
  if (db) return (await idbDel('state')) || (await idbDel('state'));
  return true;
}
export const storageKind = () => (db ? 'IndexedDB' : 'localStorage');
// themes that were renamed or removed keep a sensible colour: white -> default, amber -> zap, burnt orange -> nuts
const THEME_KEYS = ['green', 'bitcoin', 'nuts', 'sky', 'zap', 'gray'];
const THEME_LEGACY = { white: 'green', amber: 'zap', orange: 'nuts' };
export const normTheme = (t) => (THEME_KEYS.includes(t) ? t : THEME_LEGACY[t] || 'green');
export const set = () => S.settings;
// "Reset settings" puts preferences back to DEFAULT_SETTINGS. It leaves out the big-send PIN check
// (turning it off would help whoever holds the unlocked phone), and it never touches the seed,
// ecash, mints, contacts, history, or the PIN lock (which lives in the envelope, not in settings).
export const RESET_KEEP = ['confirmOver'];
export const changedSettings = () => Object.keys(DEFAULT_SETTINGS).filter((k) => !RESET_KEEP.includes(k) && S.settings[k] !== DEFAULT_SETTINGS[k]);
// in place: app.js holds a reference to S.settings
export function resetSettings() {
  for (const k of Object.keys(DEFAULT_SETTINGS)) if (!RESET_KEEP.includes(k)) S.settings[k] = DEFAULT_SETTINGS[k];
  save();
}

/* ---------- proofs ---------- */
const pk = (url, unit) => `${url}|${unit}`;
export const getProofs = (url, unit = S.unit) => { const a = S.proofs[pk(url, unit)]; return a && a.length ? deserializeProofs(a) : []; };
export const setProofs = (url, p, unit = S.unit) => { S.proofs[pk(url, unit)] = p.length ? serializeProofs(p) : []; save(); };
export const addProofs = (url, p, unit = S.unit) => {
  if (!p || !p.length) return;
  const have = getProofs(url, unit), seen = new Set(have.map((x) => x.secret));
  setProofs(url, [...have, ...p.filter((x) => !seen.has(x.secret))], unit);
};
export const sum = (p) => (p && p.length ? sumProofs(p).toNumber() : 0);
export const bal = (url, unit = S.unit) => sum(getProofs(url, unit));
export const total = (unit = S.unit) => S.mints.reduce((t, m) => t + bal(m.url, unit), 0);
export const mintOf = (url) => S.mints.find((m) => m.url === url);
export const unitsAll = () => [...new Set(S.mints.flatMap((m) => m.units || ['sat']))];

/* ---------- formatting ---------- */
export const host = (url) => { try { const u = new URL(url); return u.host + (u.pathname === '/' ? '' : u.pathname); } catch { return url; } };
export const mintLabel = (m) => (m ? m.nick || m.name || host(m.url) : '');
export const uid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
export const normUrl = (u) => {
  u = String(u || '').trim().replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(u)) u = 'https://' + u;
  try {
    const p = new URL(u);
    const local = p.hostname === 'localhost' || p.hostname === '127.0.0.1' || p.hostname.endsWith('.onion');
    if (p.protocol === 'http:' && !local) p.protocol = 'https:';
    if (p.protocol !== 'https:' && p.protocol !== 'http:') throw new Error('bad protocol');
    return (p.origin + p.pathname).replace(/\/+$/, '');
  } catch { return u; }
};
export const num = (n) => Number(n || 0).toLocaleString('en-US');
const FIAT = { usd: '$', eur: '€', gbp: '£', jpy: '¥' };
export const isFiatUnit = (u) => Object.prototype.hasOwnProperty.call(FIAT, u);
export const decimals = (u) => (u === 'jpy' ? 0 : isFiatUnit(u) ? 2 : 0);

// full amount string with unit, e.g. "1,234 sat", "₿1,234", "$12.50"
export function fmt(n, unit = S.unit) {
  n = Number(n || 0);
  if (unit === 'sat') return S.settings.btcSymbol ? '₿' + num(n) : num(n) + ' sat';
  if (unit === 'msat') return num(n) + ' msat';
  if (isFiatUnit(unit)) return FIAT[unit] + (n / 10 ** decimals(unit)).toLocaleString('en-US', { minimumFractionDigits: decimals(unit), maximumFractionDigits: decimals(unit) });
  return num(n) + ' ' + unit;
}
// split for big displays: { pre, value, post }
export function fmtParts(n, unit = S.unit) {
  n = Number(n || 0);
  if (unit === 'sat') return S.settings.btcSymbol ? { pre: '₿', value: num(n), post: '' } : { pre: '', value: num(n), post: 'sat' };
  if (isFiatUnit(unit)) return { pre: FIAT[unit], value: (n / 10 ** decimals(unit)).toLocaleString('en-US', { minimumFractionDigits: decimals(unit), maximumFractionDigits: decimals(unit) }), post: '' };
  return { pre: '', value: num(n), post: unit };
}
export const unitLabel = (u) => (u === 'sat' ? (S.settings.btcSymbol ? '₿' : 'sat') : u.toUpperCase());
// parse user-typed amount into the unit's base integer (sats, cents)
export const toBase = (txt, unit = S.unit) => {
  const d = decimals(unit);
  let x = String(txt);
  if (/\d[eE][+-]?\d/.test(x)) return 0; // 1e3 is not an amount
  x = x.replace(/[^0-9.,]/g, '');
  const dot = x.lastIndexOf('.'), com = x.lastIndexOf(',');
  if (dot >= 0 && com >= 0) { // both present: the one that comes last is the decimal point, the other groups thousands
    const at = Math.max(dot, com);
    x = x.slice(0, at).replace(/[.,]/g, '') + '.' + x.slice(at + 1).replace(/[.,]/g, '');
  } else if (com >= 0) { // 12,50 is a decimal comma, 1,234 and 1,234,567 are thousands
    x = d === 0 || x.split(',').length > 2 || /,\d{3}$/.test(x) ? x.replace(/,/g, '') : x.replace(',', '.');
  } else if (x.split('.').length > 2) x = x.replace(/\./g, ''); // 1.234.567
  const v = parseFloat(x);
  if (!isFinite(v) || v <= 0) return 0;
  if (d === 0 && !Number.isInteger(v)) return 0; // never round 1.5 sat up to 2
  return Math.round(v * 10 ** d);
};
export function fiatOf(sats) {
  const p = S.price[S.settings.fiatCur];
  if (!p) return '';
  const v = (sats / 1e8) * p;
  return '≈ ' + v.toLocaleString('en-US', { style: 'currency', currency: S.settings.fiatCur, maximumFractionDigits: v < 1 ? 4 : 2 });
}
