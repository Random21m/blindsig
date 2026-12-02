import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as env from './_env.mjs';
test('PIN: a tab that sat on the PIN pad unlocks what is stored now, not what it read at startup', async () => {
  const A = await import('../src/store.js?tabA');
  await A.initStore();
  A.S.mnemonic = 'x'; A.S.counters = { ks: 10 }; A.S.proofs = { 'm|sat': [] };
  await A.setPin('1234');
  // tab B opens and shows the PIN pad (it has read the envelope, not yet unlocked)
  const B = await import('../src/store.js?tabB');
  assert.equal((await B.initStore()).locked, true);
  // meanwhile tab A keeps working: receives ecash, uses counters 10..13
  A.S.counters.ks = 14; A.S.proofs['m|sat'] = ['{"id":"ks","amount":8,"secret":"recv","C":"02ab"}'];
  assert.ok(await A.flushSave(true));
  A.freezeStore(); // tab A is closed
  // the PIN is typed into tab B; nobody answers its "hello", so it runs and saves
  assert.ok(await B.unlock('1234'));
  B.S.settings.theme = 'amber'; assert.ok(await B.flushSave(true));
  // what a fresh start now finds
  const D = await import('../src/store.js?tabD');
  await D.initStore(); assert.ok(await D.unlock('1234'));
  assert.equal(D.S.counters.ks, 14, 'counters did not roll back');
  assert.equal(D.S.proofs['m|sat'].length, 1, 'the ecash tab A received is still there');
});

test('two tabs: a tab that wakes up with an old copy gives way instead of overwriting newer saves', async () => {
  env.ls.data.clear(); env.idb.data.clear(); // a fresh browser profile (the test before set a PIN)
  const A = await import('../src/store.js?tabE');
  await A.initStore();
  A.S.mnemonic = 'x'; A.S.counters = { ks: 1 }; assert.ok(await A.flushSave(true));
  const B = await import('../src/store.js?tabF');
  await B.initStore();
  let gaveWay = false; A.onWriteConflict(() => { gaveWay = true; });
  // B (the running tab) keeps saving; A, asleep, wakes and tries to save its stale copy
  B.S.counters.ks = 9; assert.ok(await B.flushSave(true));
  A.S.settings.theme = 'amber';
  assert.equal(await A.flushSave(true), false, 'the stale tab cannot save');
  assert.equal(gaveWay, true);
  const C = await import('../src/store.js?tabG');
  await C.initStore();
  assert.equal(C.S.counters.ks, 9, "B's newer saves survive");
});

test('PIN: a tab sitting on the PIN pad unlocks with the new PIN after another tab changes it', async () => {
  env.ls.data.clear(); env.idb.data.clear();
  const A = await import('../src/store.js?tabH');
  await A.initStore();
  A.S.mnemonic = 'x'; A.S.counters = { ks: 1 };
  await A.setPin('1234');
  // tab B starts and sits on the PIN pad with the old envelope
  const B = await import('../src/store.js?tabI');
  assert.equal((await B.initStore()).locked, true);
  // tab A changes the PIN and updates state
  A.S.counters.ks = 7;
  await A.setPin('5678');
  A.freezeStore();
  // tab B must reject the old PIN and accept the new PIN
  assert.equal(await B.unlock('1234'), false, 'old PIN is refused');
  assert.equal(await B.unlock('5678'), true, 'new PIN unlocks refreshed envelope');
  assert.equal(B.S.counters.ks, 7);
});
