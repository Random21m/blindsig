// Nostr wallet sync (NIP-60): your ecash, encrypted to your nostr key, kept on your relays so other
// Nostr apps that support NIP-60 can use the same wallet (and you can pick it up on another device).
//
// This wallet stays the source of truth. For each mint and unit we publish token events (kind
// 7375) holding exactly the ecash held here; when that changes, new events replace the old ones,
// which are deleted (kind 5) and named in `del`. A spending-history event (kind 7376) records each
// change. On a sync we read every live token event: ecash another app added is checked with the
// mint and taken in, and ecash another app spent (our events were replaced by someone else) is
// checked with the mint and dropped here. The wallet event (kind 17375) carries the mint list and
// the private key nutzaps are locked to (NIP-61), so both apps can redeem them.
import { normalizeProofAmounts } from '@cashu/cashu-ts';
import { S, save, getProofs, setProofs, addProofs, sum, mintOf, fmt, normUrl } from './store.js';
import * as C from './core.js';
import * as N from './nostr.js';

const NIP60_DEF = () => ({ enabled: false, events: {}, sig: {}, bal: {}, lastSync: 0, lastError: '' });
S.nip60 = Object.assign(NIP60_DEF(), S.nip60 && typeof S.nip60 === 'object' ? S.nip60 : {});
const ensureW = () => (S.nip60 && typeof S.nip60 === 'object' ? S.nip60 : (S.nip60 = NIP60_DEF()));
/** @type {ReturnType<typeof NIP60_DEF> & Record<string, any>} */
const W = /** @type {any} */ (new Proxy({}, { get: (_, p) => ensureW()[p], set: (_, p, v) => { ensureW()[p] = v; return true; }, deleteProperty: (_, p) => delete ensureW()[p], has: (_, p) => p in ensureW() }));
const now = () => Math.floor(Date.now() / 1000);
const CHUNK = 100; // proofs per token event: keeps events well under relay size limits
const k2 = (url, unit) => `${url}|${unit}`;
const split = (key) => { const i = key.lastIndexOf('|'); return [key.slice(0, i), key.slice(i + 1)]; };
const num = (a) => (a && typeof a === 'object' && a.toNumber ? a.toNumber() : Number(a));
const plain = (p) => ({ id: p.id, amount: num(p.amount), secret: p.secret, C: p.C, ...(p.witness ? { witness: typeof p.witness === 'string' ? p.witness : JSON.stringify(p.witness) } : {}) });
// what this wallet holds for a mint and unit, as a fingerprint (order doesn't matter)
const fingerprint = (proofs) => proofs.map((p) => p.secret).sort().join(',');
// a proof another app wrote is only taken in if it is well formed: the mint's state check looks at the
// secret alone, so a proof with a bad amount, keyset id or signature would otherwise count as balance
const validProof = (p) => !!p && typeof p === 'object' && typeof p.secret === 'string' && p.secret.length > 0 && p.secret.length <= 2048
  && typeof p.id === 'string' && /^[0-9a-f]{16}$|^[0-9a-f]{66}$|^[A-Za-z0-9+/]{11}[A-Za-z0-9+/=]$/i.test(p.id)
  && typeof p.C === 'string' && /^0[23][0-9a-f]{64}$/i.test(p.C)
  && Number.isSafeInteger(num(p.amount)) && num(p.amount) > 0;
const localKeys = () => Object.entries(S.proofs).filter(([, a]) => a && a.length).map(([k]) => k);

const listeners = new Set();
export const onChange = (f) => listeners.add(f);
const changed = (info) => listeners.forEach((f) => { try { f(info); } catch {} });

export const isOn = () => !!W.enabled;

/* ---------------- reading ---------------- */
async function fetchLive(sg) {
  const rs = N.relays();
  const [rt, rd, rw] = await Promise.all([
    N.queryAnswered(rs, { kinds: [7375], authors: [sg.pubkey] }),
    N.queryAnswered(rs, { kinds: [5], authors: [sg.pubkey] }),
    N.queryAnswered(rs, { kinds: [17375], authors: [sg.pubkey] }),
  ]);
  const tok = rt.events, del = rd.events, wal = rw.events;
  // "no wallet event" is only believable if at least one relay actually answered. A dead network gives
  // the same empty list, and publishing a fresh wallet event then would replace another app's wallet.
  // Every relay has to have answered, not just one: the wallet event may sit on a slow or auth-gated relay while
  // a newly added one is simply empty, and a fresh event would then replace the other app's wallet everywhere.
  // a token or delete query nobody answered looks like "nothing there", and would make everything get republished
  if (rt.answered === 0 || rd.answered === 0) throw new Error('not every relay answered, try again when you are online');
  if (!wal.length && rw.answered < rw.total) throw new Error('not every relay answered, try again when you are online');
  const gone = new Set();
  for (const ev of del) for (const t of ev.tags) if (t[0] === 'e' && t[1]) gone.add(t[1]);
  const seen = new Set(), live = [];
  for (const ev of tok) {
    if (seen.has(ev.id) || gone.has(ev.id)) continue;
    seen.add(ev.id);
    let d; try { d = JSON.parse(await sg.dec(ev.content)); } catch { continue; } // not ours to read
    if (!d || !d.mint || !Array.isArray(d.proofs)) continue;
    const mint = normUrl(d.mint), unit = d.unit || 'sat';
    let okMint = false; try { const u = new URL(mint); okMint = (u.protocol === 'https:' || u.protocol === 'http:') && !!u.hostname; } catch {}
    if (!okMint || !C.okUnit(unit)) continue;
    (d.del || []).forEach((id) => gone.add(id));
    live.push({ id: ev.id, at: ev.created_at, mint, unit, proofs: d.proofs });
  }
  const wallet = wal.sort((a, b) => b.created_at - a.created_at)[0] || null;
  return { live: live.filter((e) => !gone.has(e.id)), wallet };
}
async function readWallet(sg, ev) {
  if (!ev) return null;
  // Never swallow decryption failures on an existing kind: 17375 wallet event: otherwise doSync()
  // would publish a replacement wallet event and overwrite the user's NIP-61 nutzap private key.
  let tags = [];
  if (ev.content) {
    let raw;
    try { raw = await sg.dec(ev.content); }
    catch { throw new Error('Could not decrypt your existing Nostr wallet event; sync aborted to protect your keys.'); }
    try { tags = JSON.parse(raw); } catch { throw new Error('Existing Nostr wallet event is unreadable; sync aborted.'); }
    if (!Array.isArray(tags)) tags = [];
  }
  const all = [...tags, ...ev.tags];
  const pk = (all.find((t) => t[0] === 'privkey') || [])[1] || '';
  return {
    privkey: /^[0-9a-f]{64}$/i.test(pk) ? pk.toLowerCase() : '',
    mints: [...new Set(all.filter((t) => t[0] === 'mint' && t[1]).map((t) => normUrl(t[1])))],
  };
}

/* ---------------- writing ---------------- */
async function publishWallet(sg, remote) {
  const nz = N.nutzapKey();
  const mints = [...new Set([...S.mints.map((m) => m.url), ...((remote && remote.mints) || [])])];
  const content = await sg.enc(JSON.stringify([['privkey', nz.priv], ...mints.map((u) => ['mint', u])]));
  await N.publish(await sg.sign({ kind: 17375, created_at: now(), tags: [], content }));
}
// replace the events for one mint+unit with what this wallet holds now
async function publishKey(sg, key, oldIds, genAtStart) {
  const [url, unit] = split(key);
  const proofs = getProofs(url, unit);
  const ids = [];
  const totalChunks = Math.ceil(proofs.length / CHUNK);
  for (let i = 0; i < proofs.length; i += CHUNK) {
    if (genAtStart !== signerGen) return;
    const isLast = (i / CHUNK) === totalChunks - 1;
    // Only mark oldIds deleted in the final chunk so a mid-upload failure never hides old events
    const content = await sg.enc(JSON.stringify({ mint: url, unit, proofs: proofs.slice(i, i + CHUNK).map(plain), del: isLast ? oldIds : [] }));
    const ev = await N.publish(await sg.sign({ kind: 7375, created_at: now(), tags: [], content }));
    ids.push(ev.id);
  }
  if (genAtStart !== signerGen) return;
  if (oldIds.length) {
    await N.publish(await sg.sign({ kind: 5, created_at: now(), content: '', tags: [...oldIds.map((id) => ['e', id]), ['k', '7375']] })).catch(() => {});
  }
  const before = W.bal[key] || 0, after = sum(proofs);
  if (after !== before) {
    const rows = [['direction', after > before ? 'in' : 'out'], ['amount', String(Math.abs(after - before))], ['unit', unit], ...ids.map((id) => ['e', id, '', 'created']), ...oldIds.map((id) => ['e', id, '', 'destroyed'])];
    N.publish(await sg.sign({ kind: 7376, created_at: now(), tags: [], content: await sg.enc(JSON.stringify(rows)) })).catch(() => {});
  }
  if (ids.length) W.events[key] = ids; else delete W.events[key];
  W.sig[key] = fingerprint(proofs);
  if (after) W.bal[key] = after; else delete W.bal[key];
  save();
}

/* ---------------- sync ---------------- */
let opLock = null; // unified lock shared by sync() and push() so they never race or delete each other's events
let signerGen = 0;
// full sync: take in what other apps changed, then publish what this wallet holds
export function sync() {
  if (!W.enabled) return Promise.resolve(null);
  if (opLock) return opLock;
  const gen = signerGen;
  const p = doSync(gen).finally(() => { if (opLock === p) opLock = null; }); // a stale run must not clear a newer lock
  opLock = p;
  return p;
}
async function doSync(gen) {
  const sg = await N.signer();
  if (gen !== signerGen) return null;
  if (!sg.enc) throw new Error('this signer can’t encrypt wallet data');
  const { live, wallet } = await fetchLive(sg);
  if (gen !== signerGen) return null;
  const remote = await readWallet(sg, wallet);
  if (gen !== signerGen) return null;
  // another app made the wallet first: use its nutzap key too, so nutzaps to either still arrive
  if (remote && remote.privkey && !S.p2pk.some((k) => k.priv === remote.privkey)) {
    const k = C.newP2pkKey(remote.privkey);
    S.p2pk.forEach((x) => { if (x !== k && x.nutzap) delete x.nutzap; });
    k.nutzap = true; k.used = true; save();
    N.nutzapRefreshInfo().catch(() => {});
  }
  const byKey = {};
  for (const e of live) (byKey[k2(e.mint, e.unit)] ||= []).push(e);
  const report = { added: 0, spent: 0, skipped: [] };
  const keys = new Set([...Object.keys(byKey), ...localKeys(), ...Object.keys(W.events)]);
  for (const key of keys) {
    if (gen !== signerGen) return null;
    const [url, unit] = split(key);
    const evs = byKey[key] || [];
    const liveIds = new Set(evs.map((e) => e.id));
    const mine = W.events[key] || [];
    const taken = mine.some((id) => !liveIds.has(id)); // someone else replaced our events
    const others = evs.some((e) => !mine.includes(e.id)); // events another app wrote
    try {
      await C.withProofLock(url, unit, async () => {
        if (gen !== signerGen) return;
        const local = getProofs(url, unit), have = new Set(local.map((p) => p.secret));
        const remoteProofs = new Map();
        // Our own earlier events can list proofs we have since sent or spent: those are gone from the balance on
        // purpose (an offline send is only published by the next push), so only other apps' events add ecash here.
        for (const e of evs) if (!mine.includes(e.id)) for (const p of e.proofs) if (validProof(p)) remoteProofs.set(p.secret, p);
        let foreign = [...remoteProofs.values()].filter((p) => !have.has(p.secret));
        if (foreign.length) { // and never ecash that a pending token or payment of ours is carrying
          const inFlight = C.secretsInFlight(await C.walletFor(url, unit), url);
          foreign = foreign.filter((p) => !inFlight.has(p.secret));
        }
        let hasPending = false;
        if (foreign.length || taken || others) {
          if (!mintOf(url)) await C.addMint(url);
          const w = await C.walletFor(url, unit);
          if (foreign.length) {
            if (w.keyChain?.getKeyset) {
              foreign = foreign.filter((p) => {
                let ks; try { ks = w.keyChain.getKeyset(p.id); } catch {}
                return !ks || !ks.unit || ks.unit === unit;
              });
            }
            if (foreign.length) {
              const g = await w.groupProofsByState(normalizeProofAmounts(foreign));
              if (g.pending.length) { report.skipped.push(key); return; } // in flight elsewhere: wait
              if (g.unspent.length) {
                // the mint's state check looks at the secret only: swap the ecash for our own first, which
                // makes the mint check its signature and amount (and no other app can spend it from under us)
                let taken;
                try {
                  const note = C.outputNote(url, unit);
                  taken = await note.run((cb) => w.receive(C.getEncodedToken({ mint: url, proofs: g.unspent, unit }), { onCountersReserved: cb }));
                  note.done();
                } catch (e) { console.warn('nip60 foreign ecash refused', e); report.skipped.push(key); return; }
                addProofs(url, taken, unit);
                const amt = sum(taken); report.added += unit === 'sat' ? amt : 0;
                C.H({ kind: 'ecash-in', amount: amt, unit, mint: url, status: 'done', memo: 'from your Nostr wallet', sync: true });
              }
            }
          }
          // another app has been at this mint's ecash: whatever it spent is gone here too
          const held = getProofs(url, unit);
          if (held.length) {
            const g = await w.groupProofsByState(held);
            if (g.pending.length) hasPending = true;
            if (g.spent.length) {
              const sp = new Set(g.spent.map((p) => p.secret));
              // Re-read LIVE proofs so concurrent receives/change are never overwritten by stale `held`
              const liveCur = getProofs(url, unit);
              setProofs(url, liveCur.filter((p) => !sp.has(p.secret)), unit);
              const amt = sum(g.spent); report.spent += unit === 'sat' ? amt : 0;
              C.H({ kind: 'ecash-out', amount: amt, unit, mint: url, status: 'done', memo: 'spent in another Nostr app', sync: true });
            }
          }
        }
        if (hasPending) { report.skipped.push(key); return; }
        const cur = fingerprint(getProofs(url, unit));
        if (others || taken || W.sig[key] !== cur) await publishKey(sg, key, evs.map((e) => e.id), gen);
      });
    } catch (e) {
      console.warn('nip60', key, e);
      report.skipped.push(key);
    }
  }
  if (gen !== signerGen) return null;
  if (!wallet || !remote || !remote.privkey || W.mintsSig !== S.mints.map((m) => m.url).join()) {
    await publishWallet(sg, remote);
    W.mintsSig = S.mints.map((m) => m.url).join();
  }
  W.lastSync = Date.now(); W.lastError = ''; save();
  changed(report);
  return report;
}
// light check between syncs: publish any mint+unit whose ecash changed here
export function push() {
  if (!W.enabled || opLock) return opLock;
  const dirty = [...new Set([...localKeys(), ...Object.keys(W.events)])].filter((key) => { const [u, n] = split(key); return W.sig[key] !== fingerprint(getProofs(u, n)); });
  if (!dirty.length) return null;
  const gen = signerGen;
  const p = (async () => {
    const sg = await N.signer();
    for (const key of dirty) {
      if (gen !== signerGen) return;
      await publishKey(sg, key, W.events[key] || [], gen);
    }
  })().catch((e) => { W.lastError = e.message || String(e); save(); }).finally(() => { if (opLock === p) opLock = null; });
  opLock = p;
  return p;
}

/* ---------------- on / off ---------------- */
let timers = [];
export function start() {
  stop();
  if (!W.enabled || !S.mnemonic) return;
  const safeSync = () => sync().catch((e) => { W.lastError = e.message || String(e); save(); changed({ error: W.lastError }); });
  safeSync();
  timers.push(setInterval(() => { if (!document.hidden) push(); }, 15000));
  timers.push(setInterval(() => { if (!document.hidden) safeSync(); }, 5 * 60e3));
  onVis = () => { if (!document.hidden) safeSync(); };
  document.addEventListener('visibilitychange', onVis);
}
let onVis = null;
export function stop() {
  timers.forEach(clearInterval); timers = [];
  if (onVis) document.removeEventListener('visibilitychange', onVis); onVis = null;
}
export async function enable(on) {
  if (on) {
    const sg = await N.signer();
    if (!sg.enc) throw new Error('This signer can’t encrypt wallet data. Use your seed, an nsec, or a signer that supports NIP-44.');
    W.enabled = true; save();
    try { await sync(); } catch (e) { W.enabled = false; save(); throw e; }
    start();
  } else {
    W.enabled = false; save(); stop();
  }
}
N.onLifecycle(() => start(), () => stop());
// a different nostr key means a different wallet on the relays: start over with it
N.on('signer', () => { signerGen++; opLock = null; if (!W.enabled) return; W.events = {}; W.sig = {}; W.bal = {}; W.mintsSig = ''; save(); start(); });
export const summary = () => ({ total: Object.entries(W.bal).filter(([k]) => k.endsWith('|sat')).reduce((t, [, v]) => t + v, 0), events: Object.values(W.events).flat().length, fmt });
