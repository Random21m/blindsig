// App updates: the service worker fetches a new version in the background, then a bar offers a
// one-tap reload. This starts before the PIN screen, so an update found while the app is still
// locked isn't missed.
import { flushSave, VERSION } from './store.js';

const ok = 'serviceWorker' in navigator && location.protocol !== 'file:';
let hadController = ok && !!navigator.serviceWorker.controller;
let reg = null;

function showBar(hard) {
  if (document.getElementById('updBar')) return;
  const bar = document.createElement('button');
  bar.id = 'updBar'; bar.className = 'updbar'; bar.textContent = 'New version ready. Tap to update.';
  bar.onclick = async () => {
    if (bar.disabled) return;
    bar.disabled = true;
    // a failed save or cache clear must not leave the bar dead: still reload, which also picks up the new version
    try { await flushSave(); } catch {}
    try { if (hard) await clearShell(); } catch {}
    location.reload();
  };
  document.body.appendChild(bar);
}
// last resort when the service worker is stuck on an old copy: verify network reachability and
// unregister the worker BEFORE dropping caches so an offline tap never bricks the app shell
async function clearShell() {
  try {
    // version.json is never in the worker's cache (index.html is, so it would answer even offline)
    const probe = await fetch('version.json?t=' + Date.now(), { cache: 'no-store' });
    if (!probe.ok) return;
  } catch { return; }
  try { await reg?.unregister(); } catch {}
  try {
    for (const k of await caches.keys()) {
      if (k.startsWith('blindsig-shell-') || /^shell-[0-9a-z]{6,12}$/.test(k)) await caches.delete(k);
    }
  } catch {}
  try { await Promise.all(['./', './index.html', './app.js'].map((u) => fetch(u, { cache: 'reload' }))); } catch {}
}
// which build the controlling service worker is (null if it can't say: an older worker, or none)
const swBuild = () => new Promise((res) => {
  const c = navigator.serviceWorker?.controller;
  if (!c) return res(null);
  const ch = new MessageChannel();
  const t = setTimeout(() => res(null), 1500);
  ch.port1.onmessage = (e) => { clearTimeout(t); res(typeof e.data === 'string' ? e.data : null); };
  try { c.postMessage('build', [ch.port2]); } catch { clearTimeout(t); res(null); }
});
// is the live site on a newer version than the one running here?
async function behind() {
  // true / false, or null when the site couldn't be reached
  try {
    const r = await fetch('version.json?t=' + Date.now(), { cache: 'no-store' });
    if (!r.ok) return null;
    const j = await r.json();
    if (!j || typeof j.version !== 'string' || !j.version) return null;
    if (j.version !== VERSION) return true;
    // same version number: a redeploy still counts if the live build differs from the one running
    const mine = await swBuild();
    return !!(mine && typeof j.build === 'string' && j.build && mine !== j.build);
  } catch { return null; }
}
// a normal update shows the bar through controllerchange; if the site is newer but nothing is
// installing after a while, the copy here is stuck, so offer the hard reload instead
async function stuckCheck() {
  if ((await behind()) !== true) return;
  setTimeout(async () => { if (!reg?.installing && !reg?.waiting && (await behind()) === true) showBar(true); }, 12000);
}
const check = () => reg?.update().catch(() => {});

export function initUpdates() {
  if (!ok) return;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (hadController) showBar();
    else hadController = true;
  });
  navigator.serviceWorker.register('./sw.js').then((r) => {
    reg = r;
    check();
    setTimeout(stuckCheck, 4000);
    setInterval(() => { if (!document.hidden) check(); }, 30 * 60e3);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) { check(); setTimeout(stuckCheck, 4000); } });
  }).catch(() => {});
}
// Settings → About: look for a new version now. Resolves 'found', 'latest' or 'offline'.
export async function checkNow() {
  const newer = await behind();
  if (reg) { try { await reg.update(); } catch {} }
  const w = reg && (reg.installing || reg.waiting);
  if (w) { if (w.state === 'installed' || w.state === 'activating') showBar(); return 'found'; }
  if (newer === true) { showBar(true); return 'found'; }
  return newer === null ? 'offline' : 'latest';
}
