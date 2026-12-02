// blindsig service worker: caches the app shell so it opens offline.
// Cross-origin requests (mints, relays, FX/price APIs) are never touched or cached.
// Fonts are served from this site, so no third party sees app loads.
const VERSION = '718d4091187d';
const PREFIX = 'blindsig-shell-';
const CACHE = PREFIX + VERSION;
const SHELL = ['./', './index.html', './app.js', './bip353.js', './manifest.webmanifest', './fonts/fonts.css', './icons/icon.svg', './icons/icon-192.png', './icons/apple-touch-icon.png', './icons/icon-512.png', './icons/maskable-512.png'];
// every language file and the Latin fonts, filled in by the build: a new version is complete before it
// takes over (no old page ever pulls a new build's lazy file) and any language works offline
const LAZY = ["./i18n/ar.json","./i18n/cs.json","./i18n/de.json","./i18n/el.json","./i18n/es.json","./i18n/fr.json","./i18n/it.json","./i18n/ja.json","./i18n/pt.json","./i18n/sv.json","./i18n/th.json","./i18n/tr.json","./i18n/zh.json","./fonts/files/inter-latin-400-normal.woff2","./fonts/files/inter-latin-500-normal.woff2","./fonts/files/inter-latin-600-normal.woff2","./fonts/files/jetbrains-mono-latin-300-normal.woff2","./fonts/files/jetbrains-mono-latin-400-normal.woff2","./fonts/files/jetbrains-mono-latin-500-normal.woff2","./fonts/files/jetbrains-mono-latin-600-normal.woff2"];

self.addEventListener('install', (e) => {
  // cache: 'reload' skips the browser's HTTP cache, so a new version never stores an older app.js
  // (GitHub Pages lets browsers keep files for 10 minutes, and updates can come faster than that).
  // addAll is all-or-nothing: if any file fails, this worker never activates and the old,
  // internally consistent version keeps running (HTML and app.js always come from one build).
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL.concat(LAZY).map((u) => new Request(u, { cache: 'reload' })))).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      // only our own caches (this origin may host other projects); /^shell-<id>$/ is the old naming
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE && (k.startsWith(PREFIX) || /^shell-[0-9a-z]{6,12}$/.test(k))).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

// the page asks which build is running it, so it can tell it is behind even when a deploy kept the version number
self.addEventListener('message', (e) => {
  if (e.data === 'build' && e.ports && e.ports[0]) e.ports[0].postMessage(VERSION);
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);

  if (url.origin !== self.location.origin) return; // mints, relays, APIs: straight to network, never cached
  if (url.pathname.endsWith('/version.json')) return; // update check must always see the live site

  // Serve cached shell index.html first so HTML and app.js stay version-locked and bearer tokens in
  // ?token= / ?share_text= query strings NEVER leave the device to hit origin/CDN access logs.
  if (req.mode === 'navigate') {
    e.respondWith(
      caches.open(CACHE).then((c) =>
        c.match('./index.html').then((hit) =>
          hit || fetch(new Request('./index.html', { cache: 'no-cache' }))
            .catch(() => new Response('blindsig is offline and has not finished installing. Open it once while online.', { status: 503, headers: { 'content-type': 'text/plain; charset=utf-8' } }))
        )
      )
    );
    return;
  }
  e.respondWith(caches.open(CACHE).then((c) => c.match(req, { ignoreSearch: true }).then((hit) => hit || fetch(req).then((r) => {
    // language files and fonts are cached on first use (same-origin, successful responses only)
    if (r.ok && r.type === 'basic' && /\/(i18n|fonts)\//.test(url.pathname)) c.put(req, r.clone());
    return r;
  }))));
});
