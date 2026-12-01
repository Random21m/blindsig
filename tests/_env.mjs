// Minimal browser globals for loading src/store.js and src/core.js in Node.
// localStorage: an in-memory map that can be told to fail. indexedDB: one object store, whose
// writes can be told to fail. Import this before any src module.
export const ls = { data: new Map(), fail: false, writes: [] };
globalThis.localStorage = {
  getItem: (k) => (ls.data.has(k) ? ls.data.get(k) : null),
  setItem: (k, v) => { if (ls.fail) throw new Error('QuotaExceededError'); ls.data.set(k, String(v)); ls.writes.push([k, String(v)]); },
  removeItem: (k) => { ls.data.delete(k); },
};
export const idb = { data: new Map(), failPut: false };
const later = (f) => setTimeout(f, 0);
globalThis.indexedDB = {
  open() {
    const req = {};
    const db = {
      transaction() {
        const tx = {};
        let failed = false;
        tx.objectStore = () => ({
          get(k) { const r = {}; later(() => { r.result = idb.data.get(k); r.onsuccess && r.onsuccess(); }); return r; },
          put(v, k) { if (idb.failPut) failed = true; else idb.data.set(k, v); },
          delete(k) { idb.data.delete(k); },
        });
        later(() => { if (failed) tx.onerror && tx.onerror(); else tx.oncomplete && tx.oncomplete(); });
        return tx;
      },
    };
    later(() => { req.result = db; req.onsuccess && req.onsuccess(); });
    return req;
  },
};
