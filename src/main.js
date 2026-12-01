// Load saved state from IndexedDB before any module reads it, then start the app.
// With a PIN set, the saved state is encrypted: show the PIN pad and decrypt first.
// Browsers ignore `frame-ancestors` in a <meta> policy (and GitHub Pages can't send the header), so
// refuse to run inside another page's frame: it could overlay clicks on the seed phrase or payments.
if (window.top !== window.self) {
  const a = document.createElement('a');
  a.href = location.href; a.target = '_top'; a.rel = 'noopener'; a.textContent = 'Open blindsig on its own';
  document.body.replaceChildren(document.createTextNode('blindsig can’t run inside another page. '), a);
  document.body.style.cssText = 'font:16px system-ui;padding:2rem;background:#161512;color:#eee';
  throw new Error('blindsig does not run in a frame');
}
import { initStore } from './store.js';
import { initUpdates } from './update.js';
initUpdates();
const r = await initStore();
if (r.locked) await (await import('./lock.js')).coldUnlock(r.pub);
await import('./app.js');
