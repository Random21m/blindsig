// Settings menu, sections, PIN/decoy management, encrypted backup files, contacts, export, and wallet reset.
import { generateMnemonic, validateMnemonic } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english.js';
import * as FX from './fx.js';
import {
  S, save, VERSION, DEFAULT_SETTINGS, getProofs, bal, sum, mintOf, mintLabel, esc, fmt,
  FIAT_CURRENCIES, wipeStore, storageKind, pinOn, pinInfo, setPin, clearPin, setLockAfter,
  decoyOn, inDecoy, freshState, setDecoy, editDecoy, clearDecoy, isMainPin, isDecoyPin,
  encryptBackup, decryptBackup, replaceState, changedSettings, resetSettings,
} from './store.js';
import * as L from './lock.js';
import { checkNow } from './update.js';
import * as BIO from './bio.js';
import * as C from './core.js';
import * as N from './nostr.js';
import * as I18N from './i18n.js';

// the developer's Lightning address, for tips (Settings → About)
export const TIP_ADDR = 'keywest@strike.me';

// names and values for the "Reset settings" list, using the words each setting has on its own screen
export const SETTING_NAMES = {
  theme: 'Theme', lang: 'Language', keypad: 'On-screen keypad', btcSymbol: 'Use ₿ symbol',
  sounds: 'Sounds', soundsOnSilent: 'Play on silent', haptics: 'Vibration', motion: 'Animations',
  hideAmounts: 'Hide amounts', hideHistory: 'Hide history', mintWarn: 'Warn me when one mint holds more than', autoSpread: 'Spread automatically',
  fiat: 'Get exchange rate from Coinbase', fiatCur: 'Fiat currency',
  checkIncoming: 'Check incoming invoice', checkStartup: 'Check pending on startup', checkAll: 'Check all invoices', checkSent: 'Check sent ecash',
  websockets: 'Use WebSockets', dleq: 'Include mint signatures', autoPaste: 'Paste ecash automatically', receiveSwaps: 'Receive swaps',
  auditor: 'Mint auditor', mintRadar: 'Mint health', auditorUrl: 'Auditor URL', auditorApi: 'Auditor API URL', multinut: 'Multinut',
  nfcEncoding: 'NFC encoding', nfcQuick: 'Quick access to NFC', p2pkQuick: 'P2PK · Quick access', p2bk: 'Hide the key from the mint (P2BK)',
};

export const THEMES = [['green', 'Default'], ['bitcoin', 'Bitcoin'], ['nuts', 'Nuts'], ['sky', 'Sky'], ['zap', 'Zap'], ['gray', 'Gray']];

export function settingValue(k, v) {
  if (typeof v === 'boolean') return `<span>${v ? 'On' : 'Off'}</span>`;
  if (k === 'theme') return `<span>${esc(Object.fromEntries(THEMES)[v] || v)}</span>`;
  if (k === 'lang') { const n = I18N.LANGS.find(([c]) => c === v); return n ? `<span data-notr>${esc(n[1])}</span>` : '<span>Phone’s language</span>'; }
  if (k === 'mintWarn') return `<span>${v ? esc(fmt(v, 'sat')) : 'Don’t warn me'}</span>`;
  if (k === 'nfcEncoding') return `<span>${esc({ text: 'Text', url: 'URL', binary: 'Binary' }[v] || v)}</span>`;
  return `<code>${esc(v)}</code>`;
}

// common PINs a thief would try first
export const easyPin = (p) => /^(\d)\1+$/.test(p) || '01234567890'.includes(p) || '09876543210'.includes(p) || ['121212', '112233', '123123', '696969', '1212', '6969', '2580', '258025'].includes(p);

const MENU_ICONS = {
  backup: '<svg class="ic" viewBox="0 0 24 24"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/><polyline points="9 12 11 14 15 10"/></svg>',
  lnaddr: '<svg class="ic" viewBox="0 0 24 24"><polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/></svg>',
  nostr: '<svg class="ic" viewBox="0 0 24 24"><circle cx="12" cy="12" r="2.2"/><path d="M16.24 7.76a6 6 0 0 1 0 8.49M7.76 16.24a6 6 0 0 1 0-8.49M19.07 4.93a10 10 0 0 1 0 14.14M4.93 19.07a10 10 0 0 1 0-14.14"/></svg>',
  pr: '<svg class="ic" viewBox="0 0 24 24"><polyline points="22 12 16 12 14 15 10 15 8 12 2 12"/><path d="M5.45 5.11L2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z"/></svg>',
  nwc: '<svg class="ic" viewBox="0 0 24 24"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg>',
  vault: '<svg class="ic" viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><polyline points="12 7 12 12 15.5 14"/></svg>',
  security: '<svg class="ic" viewBox="0 0 24 24"><rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/></svg>',
  contacts: '<svg class="ic" viewBox="0 0 24 24"><path d="M17 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9.5" cy="7" r="3.5"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a3.5 3.5 0 0 1 0 6.75"/></svg>',
  p2pk: '<svg class="ic" viewBox="0 0 24 24"><circle cx="8" cy="15" r="4"/><path d="M11 12l9-9M17 6l3 3M14.5 8.5l2 2"/></svg>',
  privacy: '<svg class="ic" viewBox="0 0 24 24"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7z"/><circle cx="12" cy="12" r="3"/></svg>',
  appearance: '<svg class="ic" viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M12 3a9 9 0 0 0 0 18V3z" fill="currentColor" opacity=".25"/></svg>',
  hardware: '<svg class="ic" viewBox="0 0 24 24"><rect x="3" y="6" width="18" height="12" rx="2"/><path d="M8 12a4 4 0 0 1 0-0.01M12 9.5a3.5 3.5 0 0 1 0 5M15.5 8a5.5 5.5 0 0 1 0 8"/></svg>',
  experimental: '<svg class="ic" viewBox="0 0 24 24"><path d="M9 3h6M10 3v5.5L5.5 17A2.5 2.5 0 0 0 7.7 20.5h8.6A2.5 2.5 0 0 0 18.5 17L14 8.5V3"/></svg>',
  advanced: '<svg class="ic" viewBox="0 0 24 24"><polyline points="4 17 10 11 4 5"/><line x1="12" y1="19" x2="20" y2="19"/></svg>',
  language: '<svg class="ic" viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><line x1="3" y1="12" x2="21" y2="12"/><path d="M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18"/></svg>',
  reset: '<svg class="ic" viewBox="0 0 24 24"><polyline points="1 4 1 10 7 10"/><path d="M3.51 15a9 9 0 1 0 2.13-9.36L1 10"/></svg>',
  about: '<svg class="ic" viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><line x1="12" y1="16" x2="12" y2="12"/><line x1="12" y1="8" x2="12.01" y2="8"/></svg>',
};

const DECOY_AMOUNTS = [0, 1000, 5000, 10000, 21000];

export function saveFile(text, name, type = 'application/json') {
  const blob = new Blob([text], { type });
  const file = typeof File === 'function' ? new File([blob], name, { type }) : null;
  const download = () => { const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name; document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 60e3); };
  // phones: the share sheet has "Save to Files"; computers: a normal download
  if (file && navigator.canShare?.({ files: [file] })) return navigator.share({ files: [file], title: 'blindsig backup' }).then(() => true, (e) => { if (e?.name === 'AbortError') return false; download(); return true; });
  download(); return Promise.resolve(true);
}

export function settingsUI(x) {
  const {
    $, $$, sheet, closeSheet, toast, copy, nope, niceErr, withBusy, kv, toggle, qrSvg, render,
    SVG_CHEV_R, seedGrid, armor, reusableTarget, later, setLocked, schedule,
    vaultSheet, showSeed, restoreRun, welcome, SLIDES, sendSheet, getPendingToken,
  } = x;

  const MENU = [
    ['backup', 'Backup & restore', 'Seed phrase and ecash recovery'],
    ['vault', 'Time vault', 'Lock sats away until a date'],
    ['security', 'PIN lock', 'Lock and encrypt the app with a PIN'],
    ['contacts', 'Contacts', 'People and places you pay often'],
    ['p2pk', 'P2PK', 'Receive ecash locked to your keys'],
    ['privacy', 'Privacy', 'Network checks and Bitcoin price'],
    ['appearance', 'Appearance', 'Theme, sound, vibration and keypad'],
    ['hardware', 'Hardware', 'NFC cards'],
    ['experimental', 'Experimental', 'Swaps, auditor, Multinut'],
    ['advanced', 'Advanced', 'Developer tools and wallet reset'],
    ['language', 'Language', 'Choose your language'],
    ['reset', 'Reset settings', 'Put every setting back to its default'],
    ['about', 'About', 'Version and links'],
  ];

  function settingsSheet() {
    sheet('Settings', `<ul class="menu">${MENU.map(([k, t, d]) => `<li><button data-k="${k}"><span class="mico" aria-hidden="true">${MENU_ICONS[k] || ''}</span><span class="mt"><b>${t}</b><small>${d}</small></span><span class="mchev" aria-hidden="true">${SVG_CHEV_R}</span></button></li>`).join('')}</ul>`, (b) => {
      $$('.menu button', b).forEach((el) => (el.onclick = () => SECTIONS[el.dataset.k]()));
    });
  }

  const back = () => settingsSheet();

  function bindToggles(b, keys, after) {
    keys.forEach((k) => {
      const el = $('#t_' + k, b); if (!el) return;
      el.onchange = () => {
        S.settings[k] = el.checked; save(); render(); after && after(k);
      };
    });
  }

  /** @type {Record<string, () => void>} */
  const SECTIONS = {
    vault() { vaultSheet({ back: settingsSheet }); },
    backup() {
      sheet('Backup & restore', `<h3>Seed phrase</h3><p class="dim">Your seed phrase restores your wallet. Keep it private.</p>
        <button class="btn wide" id="seed">Show seed phrase</button>
        <h3>Restore ecash</h3><p class="dim">Scan your mints for ecash made by a seed phrase: this wallet’s, or another one. Ecash found with another seed is moved into this wallet.</p>
        <textarea id="other" rows="3" aria-label="Leave empty to use this wallet’s seed" placeholder="Leave empty to use this wallet’s seed" spellcheck="false" autocapitalize="off"></textarea>
        <button class="btn wide" id="rst">Restore</button>
        <h3>Backup file</h3><p class="dim">One file with everything: seed phrase, ecash, history, notes and keys, locked with a password. Use it to move to a new phone, or from Safari to the Home Screen app.</p>
        <div class="btnrow"><button class="btn" id="bkc">Create backup file</button><button class="btn" id="bkr">Restore from file</button></div>
        <h3>Export</h3><button class="btn wide" id="exp">Export all ecash as tokens</button>`, (b) => {
        $('#bkc', b).onclick = async () => { if (await L.authorize('Create a backup file')) backupCreateSheet(); };
        $('#bkr', b).onclick = () => backupRestoreSheet(false);
        $('#seed', b).onclick = async () => { if (await L.confirmPin(sheet, 'Show seed phrase', SECTIONS.backup)) showSeed(S.mnemonic, false, SECTIONS.backup); };
        $('#rst', b).onclick = () => {
          const o = $('#other', b).value.trim().toLowerCase().split(/\s+/).filter(Boolean).join(' ');
          if (o && !validateMnemonic(o, wordlist)) return toast('That seed phrase isn’t valid.', 'err');
          if (!S.mints.length) return toast('Add a mint first.', 'warn');
          restoreRun(S.mints.map((m) => m.url), o || undefined);
        };
        $('#exp', b).onclick = async () => { if (await L.authorize('Export all ecash')) exportSheet(false); };
      }, { back });
    },
    contacts() { contactsSheet(back); },
    security() {
      const st = S.settings;
      const info = pinInfo();
      if (!info) {
        sheet('PIN lock', `<p class="dim">Ask for a PIN every time blindsig opens. The PIN also encrypts the wallet on this device, so your seed phrase and ecash can’t be read from it without the PIN.</p>
          <p class="warn">If you forget your PIN, the only way back in is your seed phrase. Make sure it’s written down first.</p>
          <label class="chk"><input type="checkbox" id="ok"> My seed phrase is written down</label>
          <button class="btn primary wide" id="on" disabled>Set up PIN</button>
          <button class="btn wide" id="sd">Show seed phrase</button>`, (b) => {
          $('#ok', b).onchange = (e) => ($('#on', b).disabled = !e.target.checked);
          $('#on', b).onclick = () => choosePin();
          $('#sd', b).onclick = () => showSeed(S.mnemonic, false, SECTIONS.security);
        }, { back });
        return;
      }
      const AFTER = [[0, 'Right away'], [60, 'After 1 minute'], [300, 'After 5 minutes'], [900, 'After 15 minutes'], [3600, 'After 1 hour']];
      sheet('PIN lock', `<p class="okline">PIN lock is on. Your wallet is encrypted on this device.</p>
        <h3>Ask again</h3><p class="dim small">How long blindsig can be in the background before it asks for your PIN again. It always asks when the app starts.</p>
        ${AFTER.map(([v, l]) => `<label class="radio"><input type="radio" name="aft" value="${v}" ${info.after === v ? 'checked' : ''}><span class="mt"><b>${l}</b></span></label>`).join('')}
        <div id="bioRow"></div>
        <h3>Confirm big sends</h3><p class="dim small">Ask for your PIN (or Face ID) before sending more than this, so someone holding your unlocked phone can’t empty the wallet.</p>
        ${[0, 1000, 10000, 100000].map((v) => [v, v ? `Over ${fmt(v, 'sat')}` : 'Never']).map(([v, l]) => `<label class="radio"><input type="radio" name="cov" value="${v}" ${(st.confirmOver || 0) === v ? 'checked' : ''}><span class="mt"><b>${l}</b></span></label>`).join('')}
        ${inDecoy() ? '' : `<h3>Decoy PIN</h3><p class="dim small">A second PIN that opens a separate, small wallet. For when someone forces you to unlock.</p>
        <button class="btn wide" id="dcy">${decoyOn() ? 'Decoy PIN: on' : 'Set up a decoy PIN'}</button>`}
        <button class="btn wide" id="lk">Lock now</button>
        ${inDecoy() ? '' : '<button class="btn wide" id="ch">Change PIN</button><button class="btn wide danger" id="off">Turn off PIN lock</button>'}`, (b) => {
        $$('input[name=aft]', b).forEach((r) => (r.onchange = () => setLockAfter(+r.value)));
        $$('input[name=cov]', b).forEach((r) => (r.onchange = async () => { if (!(await L.authorize('Change the big-send limit'))) return SECTIONS.security(); S.settings.confirmOver = +r.value; save(); toast(+r.value ? `Big sends need your PIN: over ${fmt(+r.value, 'sat')}` : 'Big sends don’t need your PIN'); }));
        // Face ID / Touch ID, where the phone supports it
        BIO.bioAvailable().then((ok) => {
          const row = $('#bioRow', b); if (!ok || !row || inDecoy()) return;
          const apple = BIO.bioLabel() === 'Face ID or Touch ID';
          row.innerHTML = toggle('t_bio', apple ? 'Unlock with Face ID or Touch ID' : 'Unlock with fingerprint or face unlock', 'Your PIN still works, and is still needed to change these settings.', BIO.bioOn());
          I18N.translateTree(row);
          const t = $('#t_bio', row);
          t.onchange = async () => {
            if (!t.checked) { await BIO.clearBio(); return; }
            t.checked = false;
            const pin = await L.confirmPin(sheet, apple ? 'Face ID or Touch ID' : 'Fingerprint or face unlock', SECTIONS.security);
            if (typeof pin !== 'string') return;
            try { await BIO.bioEnroll(pin); toast(apple ? 'Face ID or Touch ID is on' : 'Fingerprint or face unlock is on'); }
            catch (e) { toast(e?.message === 'no-prf' ? 'This phone can’t unlock blindsig this way yet. Your PIN still works.' : e?.name === 'NotAllowedError' ? 'Cancelled.' : niceErr(e), 'warn'); }
            SECTIONS.security();
          };
        });
        $('#lk', b).onclick = () => { closeSheet(); L.relock(); };
        const dcy = $('#dcy', b); if (dcy) dcy.onclick = () => decoySheet();
        if (inDecoy()) return;
        $('#ch', b).onclick = async () => { if (await L.confirmPin(sheet, 'Change PIN', SECTIONS.security)) choosePin(true); };
        $('#off', b).onclick = async () => {
          // the decoy lives inside the PIN lock: remove it first, which moves its ecash back here
          if (decoyOn()) { toast('Remove the decoy PIN first. That moves its ecash back here.', 'warn'); return decoySheet(); }
          if (!(await L.confirmPin(sheet, 'Turn off PIN lock', SECTIONS.security))) return;
          await clearPin(); toast('PIN lock is off'); render(); SECTIONS.security();
        };
      }, { back });
    },
    p2pk() {
      const st = S.settings;
      sheet('P2PK', `<p class="dim">Generate keys to receive ecash locked to you. Experimental: if you lose these keys, ecash locked to them can’t be unlocked. Keys are stored with your wallet but are not derived from your seed.</p>
        <div class="btnrow"><button class="btn primary" id="gen">Generate key</button><button class="btn" id="imp">Import nsec</button></div>
        ${toggle('t_p2pkQuick', 'Quick access', 'Show your locking key in Receive.', st.p2pkQuick)}
        <h3>${`Keys: ${S.p2pk.length}`}</h3>
        <ul class="keys">${S.p2pk.map((k) => `<li><button data-p="${esc(k.pub)}"><code>${esc(k.pub.slice(0, 20))}…${esc(k.pub.slice(-6))}</code>${k.refund ? '<em class="pill">returns</em>' : k.used ? '<em class="pill">used</em>' : ''}</button></li>`).join('')}</ul>`, (b) => {
        $('#gen', b).onclick = () => { C.newP2pkKey(); toast('Key generated'); SECTIONS.p2pk(); };
        $('#imp', b).onclick = () => importNsecSheet();
        bindToggles(b, ['p2pkQuick']);
        $$('.keys button', b).forEach((el) => (el.onclick = () => copy(el.dataset.p, 'Public key copied')));
      }, { back });
    },
    privacy() {
      const st = S.settings;
      sheet('Privacy', `<p class="dim">These settings change how often the wallet talks to mints and other services.</p>
        ${toggle('t_checkIncoming', 'Check incoming invoice', 'Poll the invoice you’re looking at until it’s paid.', st.checkIncoming)}
        ${toggle('t_checkStartup', 'Check pending on startup', 'Check pending invoices and payments when the app opens.', st.checkStartup)}
        ${toggle('t_checkAll', 'Check all invoices', 'Re-check unpaid invoices in the background for up to two weeks.', st.checkAll)}
        ${toggle('t_checkSent', 'Check sent ecash', 'Periodically check whether tokens you sent were claimed.', st.checkSent)}
        ${toggle('t_hideHistory', 'Hide history', 'Fold your transactions away on the main screen for a clean look. Tap History to open it.', st.hideHistory)}
        ${toggle('t_hideAmounts', 'Hide amounts', 'Show •••• instead of your balance and payment amounts on the main screen. Tap the balance to switch.', st.hideAmounts)}
        ${toggle('t_websockets', 'Use WebSockets', 'Instant updates from mints that support it (NUT-17).', st.websockets)}
        ${toggle('t_dleq', 'Include mint signatures', 'Put the mint’s signature proofs (NUT-12) in ecash you send, so the person you pay can check it’s real, even offline. Tokens get about twice as long.', st.dleq)}
        ${toggle('t_fiat', 'Get exchange rate from Coinbase', 'Show your balance in fiat.', st.fiat)}
        <label class="lbl" for="cur">Fiat currency</label>
        <select id="cur" class="field">${FIAT_CURRENCIES.map((c) => `<option ${c === st.fiatCur ? 'selected' : ''}>${c}</option>`).join('')}</select>`, (b) => {
        bindToggles(b, ['hideHistory', 'hideAmounts', 'checkIncoming', 'checkStartup', 'checkAll', 'checkSent', 'websockets', 'dleq', 'fiat'], (k) => { if (k === 'fiat' && S.settings.fiat) C.loadPrice().then(render); schedule(); });
        $('#cur', b).onchange = (e) => { S.settings.fiatCur = e.target.value; save(); C.loadPrice().then(render); };
      }, { back });
    },
    appearance() {
      const st = S.settings;
      sheet('Appearance', `<h3>Theme</h3>
        <div class="themes">${THEMES.map(([k, l]) => `<button class="th" data-th="${k}" aria-pressed="${st.theme === k}"><i class="sw sw-${k}"></i>${l}</button>`).join('')}</div>
        ${toggle('t_keypad', 'On-screen keypad', 'Use the built-in number pad for amounts.', st.keypad)}
        ${toggle('t_btcSymbol', 'Use ₿ symbol', 'Show ₿1,000 instead of 1,000 sat.', st.btcSymbol)}
        <h3>Sound and motion</h3>
        ${toggle('t_sounds', 'Sounds', 'A coin sound when money arrives, a soft pop when it leaves.', st.sounds)}
        ${FX.isIOS ? toggle('t_soundsOnSilent', 'Play on silent', 'Hear sounds even when your iPhone is set to silent. Music from other apps may pause while blindsig is open.', st.soundsOnSilent) : ''}
        ${toggle('t_haptics', 'Vibration', 'A short buzz when money arrives or leaves, on phones that allow it.', st.haptics !== false)}
        ${toggle('t_motion', 'Animations', 'Confetti and a drawn checkmark when a payment completes. Off when your device asks for reduced motion.', st.motion)}`, (b) => {
        $$('.th', b).forEach((el) => (el.onclick = () => { S.settings.theme = el.dataset.th; save(); render(); SECTIONS.appearance(); }));
        bindToggles(b, ['keypad', 'btcSymbol', 'sounds', 'soundsOnSilent', 'haptics', 'motion'], (k) => {
          if (k === 'soundsOnSilent') { FX.setSession(); if (S.settings.sounds) FX.play('received'); }
          if (k === 'sounds' && S.settings.sounds) FX.play('received');
          if (k === 'haptics' && S.settings.haptics) FX.buzz('received');
          if (k === 'motion' && S.settings.motion) FX.confetti(null, true);
        });
      }, { back });
    },
    hardware() {
      const st = S.settings;
      const ok = 'NDEFReader' in window;
      sheet('Hardware', `${ok ? '' : '<p class="warn">This browser doesn’t support Web NFC. It works in Chrome on Android.</p>'}
        <h3>NFC encoding</h3><p class="dim">How tokens are written to NFC cards.</p>
        ${[['text', 'Text', 'Store the token as plain text'], ['url', 'URL', 'Store a link to this wallet with the token'], ['binary', 'Binary', 'Store the token as compact binary']].map(([k, t, d]) => `<label class="radio"><input type="radio" name="enc" value="${k}" ${st.nfcEncoding === k ? 'checked' : ''}><span class="mt"><b>${t}</b><small>${d}</small></span></label>`).join('')}
        ${toggle('t_nfcQuick', 'Quick access to NFC', 'Show an NFC button when receiving ecash.', st.nfcQuick)}`, (b) => {
        $$('input[name=enc]', b).forEach((r) => (r.onchange = () => { S.settings.nfcEncoding = r.value; save(); }));
        bindToggles(b, ['nfcQuick']);
      }, { back });
    },
    experimental() {
      const st = S.settings;
      sheet('Experimental', `<p class="dim">These features are new. Use small amounts.</p>
        ${toggle('t_receiveSwaps', 'Receive swaps', 'Offer to swap ecash from another mint into your active mint when receiving.', st.receiveSwaps)}
        ${FX.isIOS ? '' : toggle('t_autoPaste', 'Paste ecash automatically', 'Fill in a token from your clipboard when you open Receive.', st.autoPaste)}
        ${toggle('t_multinut', 'Multinut', 'Pay one invoice from several mints at once (NUT-15).', st.multinut)}
        ${toggle('t_mintRadar', 'Mint health', 'Show uptime and problems from MintRadar, an independent mint monitor, in mint details.', st.mintRadar)}
        ${toggle('t_auditor', 'Mint auditor', 'Show reliability data from an independent auditor in mint details.', st.auditor)}
        <label class="lbl" for="au">Auditor URL</label><input id="au" class="field" value="${esc(st.auditorUrl)}">
        <label class="lbl" for="aa">Auditor API URL</label><input id="aa" class="field" value="${esc(st.auditorApi)}">`, (b) => {
        bindToggles(b, ['receiveSwaps', 'autoPaste', 'multinut', 'auditor', 'mintRadar']);
        $('#au', b).onchange = (e) => {
          const v = e.target.value.trim();
          if (!v) { S.settings.auditorUrl = DEFAULT_SETTINGS.auditorUrl; save(); return; }
          try { const u = new URL(v); if (u.protocol !== 'https:' && !(u.protocol === 'http:' && (u.hostname === 'localhost' || u.hostname === '127.0.0.1'))) throw 0; S.settings.auditorUrl = (u.origin + u.pathname).replace(/\/+$/, ''); save(); }
          catch { toast('Auditor URL must use HTTPS', 'err'); e.target.value = S.settings.auditorUrl; }
        };
        $('#aa', b).onchange = (e) => {
          const v = e.target.value.trim();
          if (!v) { S.settings.auditorApi = DEFAULT_SETTINGS.auditorApi; save(); return; }
          try { const u = new URL(v); if (u.protocol !== 'https:' && !(u.protocol === 'http:' && (u.hostname === 'localhost' || u.hostname === '127.0.0.1'))) throw 0; S.settings.auditorApi = (u.origin + u.pathname).replace(/\/+$/, ''); save(); }
          catch { toast('Auditor API URL must use HTTPS', 'err'); e.target.value = S.settings.auditorApi; }
        };
      }, { back });
    },
    advanced() {
      const ids = Object.entries(S.counters);
      sheet('Advanced', `<p class="dim">For troubleshooting. Read each description before using it.</p>
        <h3>Remove spent proofs</h3><p class="dim small">Ask your mints which ecash is already spent and remove it. Use if your balance looks wrong.</p>
        <button class="btn wide" id="sw">Remove spent proofs</button>
        <h3>Tidy up ecash</h3><p class="dim small">Swap many small notes for the fewest that make up the same amount. Tokens get shorter, and mints that charge per note cost less later. The mint charges its fee once for the swap.</p>
        <div id="tdy"><p class="dim small">Checking your mints…</p></div>
        <h3>Export active proofs</h3><p class="dim small">Copy the whole balance of the active mint and unit as one token.</p>
        <button class="btn wide" id="ex">Export active proofs</button>
        <h3>Keyset counters</h3><p class="dim small">Tap a keyset to bump its counter by 10. Fixes “outputs have already been signed” errors.</p>
        <ul class="ks">${ids.length ? ids.map(([id, n]) => `<li><button class="kc" data-id="${esc(id)}"><code>${esc(id.slice(0, 18))}…</code><span>counter ${n}</span></button></li>`).join('') : '<li class="dim">No counters yet.</li>'}</ul>
        <h3>Release pending payments</h3><p class="dim small">Return ecash held for in-flight Lightning payments to your balance. If a payment did go through, run “Remove spent proofs” after.</p>
        <button class="btn wide" id="rel">Release pending payments</button>
        <h3>New seed phrase</h3><p class="dim small">Generate a new seed and move your whole balance onto it. Your old seed will no longer restore this ecash.</p>
        <button class="btn wide" id="ns">Generate new seed phrase</button>
        <h3>Debug console</h3><p class="dim small">Opens a JavaScript console for debugging. Never paste anything into it that you don’t understand. A thief might try to trick you into it.</p>
        <button class="btn wide" id="dbg">Toggle debug console</button>
        <h3>Onboarding</h3><button class="btn wide" id="ob">Show onboarding again</button>
        <h3>Reset</h3><p class="dim small">Deletes everything on this device. Back up your seed first.</p>
        <button class="btn wide danger" id="wipe">Reset wallet data</button>`, (b) => {
        const sw = $('#sw', b); sw.onclick = withBusy(sw, async () => { const r = await C.sweepSpent(); render(); toast(r ? `Removed ${fmt(r)} of spent proofs` : 'All proofs are valid'); });
        $('#ex', b).onclick = async () => { if (await L.authorize('Export ecash')) exportSheet(true); };
        const tdy = () => C.tidyPlan().then((plan) => {
          const el = $('#tdy', b); if (!el) return;
          if (!plan.length) { el.innerHTML = '<p class="dim small">Nothing to tidy up.</p>'; return; }
          el.innerHTML = `<ul class="keys">${plan.map((p, i) => `<li><button data-i="${i}"><span class="mt"><b data-notr>${esc(mintLabel(mintOf(p.url)))}</b><small>${esc(`${p.count} notes → ${p.after}`)} · ${esc(p.fee ? `fee ${fmt(p.fee, p.unit)}` : 'no fee')}</small></span><span>Tidy</span></button></li>`).join('')}</ul>`;
          $$('#tdy button', b).forEach((bt) => (bt.onclick = withBusy(bt, async () => {
            const p = plan[+bt.dataset.i];
            const r = await C.tidy(p.url, p.unit); render();
            toast(r.fee ? `Tidied up: ${r.before} notes → ${r.after}, fee ${fmt(r.fee, p.unit)}` : `Tidied up: ${r.before} notes → ${r.after}`);
            tdy();
          })));
        }).catch(() => { const el = $('#tdy', b); if (el) el.innerHTML = '<p class="dim small">Couldn’t reach your mints.</p>'; });
        tdy();
        $$('.kc', b).forEach((el) => (el.onclick = () => { S.counters[el.dataset.id] = (S.counters[el.dataset.id] || 0) + 10; save(); SECTIONS.advanced(); }));
        const rel = $('#rel', b); rel.onclick = withBusy(rel, async () => { const n = await C.releasePending(); render(); toast(n ? `Pending payments released: ${n}` : 'Nothing to release. Payments still in flight are left to settle.'); });
        $('#ns', b).onclick = async () => { if (await L.authorize('Generate a new seed phrase')) newSeedSheet(); };
        $('#ob', b).onclick = () => welcome(0, true);
        $('#dbg', b).onclick = () => {
          const el = document.querySelector('#eruda');
          if (el) { try { window.eruda?.destroy(); } catch {} el.remove(); return; }
          if (window.eruda) { try { window.eruda.init(); } catch {} return; }
          const sc = document.createElement('script'); sc.src = 'vendor/eruda.js';
          sc.onload = () => { try { window.eruda.init(); } catch {} };
          sc.onerror = () => toast('Could not load the debug console.', 'err');
          document.body.appendChild(sc);
        };
        $('#wipe', b).onclick = wipeSheet;
      }, { back });
    },
    reset() {
      const st = S.settings;
      // a language picked by hand that's the phone's own isn't a change anyone would notice
      const ch = changedSettings().filter((k) => !(k === 'lang' && st.lang === I18N.detect()));
      const arrow = document.documentElement.dir === 'rtl' ? '←' : '→';
      sheet('Reset settings', `<p class="dim">Put every setting back to how it was when you first opened blindsig. Handy when something looks or works differently and you can’t remember what you changed.</p>
        <p class="okline">Your seed phrase, ecash, mints, contacts and history stay as they are. So do your PIN lock and big-send confirmation.</p>
        ${ch.length ? `<h3>What will change</h3>${kv(ch.map((k) => [esc(SETTING_NAMES[k] || k), `${settingValue(k, st[k])} ${arrow} <b>${settingValue(k, DEFAULT_SETTINGS[k])}</b>`]))}` : '<p class="dim">Every setting is already at its default.</p>'}
        <button class="btn primary wide" id="go" ${ch.length ? '' : 'disabled'}>Reset settings</button>`, (b) => {
        $('#go', b).onclick = async () => {
          const langWas = S.settings.lang || I18N.detect();
          resetSettings();
          if (langWas !== I18N.detect()) await I18N.setLang(I18N.detect());
          FX.setSession(); schedule(); render();
          if (S.settings.fiat) C.loadPrice().then(render);
          toast('Settings are back to their defaults');
          SECTIONS.reset();
        };
      }, { back });
    },
    language() {
      const cur = S.settings.lang || I18N.detect();
      sheet('Language', `<ul class="langs">${I18N.LANGS.map(([c, n]) => `<li><label class="radio"><input type="radio" name="lg" value="${c}" ${c === cur ? 'checked' : ''}><span class="mt"><b data-notr>${esc(n)}</b></span></label></li>`).join('')}</ul>`, (b) => {
        $$('input[name=lg]', b).forEach((r) => (r.onchange = async () => { S.settings.lang = r.value; save(); await I18N.setLang(r.value); render(); }));
      }, { back });
    },
    about() {
      sheet('About', `<p><b>blindsig ${VERSION}</b></p>
        <p class="dim">A Cashu ecash wallet built on cashu-ts. Ecash and your seed are stored only in this browser. Mints are custodians: use ones you trust and keep amounts small.</p>
        ${kv([['Library', 'cashu-ts 4.14'], ['Proofs held', String(Object.values(S.proofs).reduce((t, a) => t + (a?.length || 0), 0))], ['Mints', String(S.mints.length)], ['Storage', storageKind()], ['Encryption', pinOn() ? 'PIN (AES-256)' : 'Off']])}
        <button class="btn wide" id="upd">Check for updates</button>
        <h3>Support blindsig</h3>
        <p class="dim">blindsig is free and open source. If it’s useful to you, a tip helps keep it going.</p>
        <div class="addrcard"><small class="dim">Lightning address</small><b>${esc(TIP_ADDR)}</b>
          <div class="btnrow"><button class="btn" id="tcp">Copy</button><button class="btn" id="tqr">QR code</button></div><div id="tq"></div>
          ${S.npc?.address === TIP_ADDR ? '' : '<button class="btn primary wide" id="tip">Send a tip</button>'}</div>
        <a class="btn wide" href="https://shop.bitbox.swiss/?ref=bnlrxbhz" target="_blank" rel="noopener noreferrer">BitBox02 hardware wallet (referral)</a>
        <h3>Links</h3>
        <a class="btn wide" href="https://cashu.space" target="_blank" rel="noopener noreferrer">cashu.space</a>
        <a class="btn wide" href="https://github.com/Random21m/blindsig" target="_blank" rel="noopener noreferrer">Source code</a>`, (b) => {
        $('#tcp', b).onclick = () => copy(TIP_ADDR, 'Address copied');
        $('#tqr', b).onclick = () => { const q = $('#tq', b); if (q.innerHTML) { q.innerHTML = ''; return; } qrSvg('lightning:' + TIP_ADDR).then((s) => { q.innerHTML = `<div class="qr">${s}</div>`; }); };
        const tip = $('#tip', b); if (tip) tip.onclick = () => sendSheet('ln', TIP_ADDR);
        const u = $('#upd', b);
        u.onclick = withBusy(u, async () => {
          const r = await checkNow();
          toast(r === 'found' ? 'Downloading the new version. It’s ready in a moment.' : r === 'latest' ? 'You have the latest version.' : 'Couldn’t check for updates. Are you online?', r === 'offline' ? 'warn' : 'ok');
        });
      }, { back });
    },
  };

  /* ================= decoy PIN ================= */
  function decoyAmounts() {
    const have = bal(S.active, 'sat');
    return `<h3>Put some sats in it</h3><p class="dim small">A decoy with a little money in it looks real. Moved from ${esc(mintLabel(mintOf(S.active) || { url: S.active }))} (you have ${esc(fmt(have, 'sat'))}).</p>
      ${DECOY_AMOUNTS.map((v, i) => `<label class="radio"><input type="radio" name="dam" value="${v}" ${i === 0 ? 'checked' : ''} ${v > have ? 'disabled' : ''}><span class="mt"><b>${v ? esc(fmt(v, 'sat')) : 'Nothing for now'}</b></span></label>`).join('')}`;
  }

  async function fundDecoy(amount) {
    if (!amount) return null;
    const h = await C.sendEcash(amount, { unit: 'sat' });
    h.note = I18N.t('Moved to decoy wallet'); save();
    return { id: 'dcy' + Date.now().toString(36), ts: Date.now(), kind: 'ecash-in', status: 'pending', token: h.token, amount, unit: 'sat', mint: h.mint, auto: true };
  }

  function decoySheet() {
    if (inDecoy()) return SECTIONS.security();
    if (decoyOn()) {
      return sheet('Decoy PIN', `<p class="okline">Decoy PIN is on.</p>
        <p class="dim">Enter it instead of your PIN when blindsig opens, and the decoy wallet opens instead of this one. To try it, tap Lock now and enter the decoy PIN.</p>
        <button class="btn wide" id="dlk">Lock now</button>
        <button class="btn wide" id="dadd">Add sats to the decoy</button>
        <button class="btn wide danger" id="drm">Remove decoy PIN</button>
        <p class="dim small">Removing it moves the decoy’s ecash back into this wallet.</p>`, (b) => {
        $('#dlk', b).onclick = () => { closeSheet(); L.relock(); };
        $('#dadd', b).onclick = () => decoyPinThen('Add sats to the decoy', (pin) => sheet('Add sats to the decoy', `${decoyAmounts()}<button class="btn primary wide" id="dgo">Add</button>`, (bb) => {
          const go = $('#dgo', bb);
          go.onclick = withBusy(go, async () => {
            const v = +($('input[name=dam]:checked', bb)?.value || 0); if (!v) return nope('Pick an amount.');
            const e = await fundDecoy(v);
            if (!(await editDecoy(pin, (st) => { st.history.unshift(e); }))) throw new Error('decoy PIN changed');
            render(); toast(`${fmt(v, 'sat')} moved to the decoy wallet`); decoySheet();
          });
        }, { back: decoySheet }));
        $('#drm', b).onclick = () => decoyPinThen('Remove decoy PIN', async (pin) => {
          sheet('Remove decoy PIN', '<p class="dim center">Moving the decoy’s ecash back…</p>', null, { locked: true });
          let r = null;
          // the decoy is saved with whatever moved taken out, so trying again never counts it twice
          try { await editDecoy(pin, async (st) => { r = await C.sweepState(st); }); } catch (e) { console.error(e); }
          setLocked(false);
          // a mint didn't answer: removing the decoy now would throw away the ecash still in it
          if (!r || r.left) {
            render(); decoySheet();
            toast(r?.got ? `${fmt(r.got, 'sat')} moved back, but a mint didn’t answer. The decoy PIN stays on for now. Try again when you’re online.` : 'A mint didn’t answer, so the decoy’s ecash couldn’t move back. The decoy PIN stays on for now. Try again when you’re online.', 'warn');
            return;
          }
          await clearDecoy(); render();
          toast(r.got ? `Decoy removed. ${fmt(r.got, 'sat')} moved back to this wallet.` : 'Decoy removed');
          SECTIONS.security();
        });
      }, { back: SECTIONS.security });
    }
    sheet('Decoy PIN', `<p>A second PIN that opens a separate, small wallet instead of this one.</p>
      <p class="dim">If someone ever forces you to unlock blindsig, enter the decoy PIN. They see only the decoy wallet, with its own balance and history. This wallet stays locked and out of sight.</p>
      <ul class="dim small tips"><li>Put a little in the decoy so it looks real.</li><li>Face ID always opens your real wallet. Use the PIN when it matters.</li><li>Lock now and Ask again work for both: whichever PIN you enter decides the wallet.</li></ul>
      <button class="btn primary wide" id="dgo">Set up a decoy PIN</button>`, (b) => {
      $('#dgo', b).onclick = () => chooseDecoy();
    }, { back: SECTIONS.security });
  }

  function decoyPinThen(title, fn) {
    const info = pinInfo();
    sheet(title, '<div id="pcBox"></div>', (b) => L.pinPad($('#pcBox', b), {
      len: info.len, title: 'Enter your decoy PIN',
      onPin: async (p) => { const ok = await isDecoyPin(p); if (!ok) return 'That isn’t your decoy PIN.'; later(() => fn(p)); return true; },
    }), { back: decoySheet });
  }

  function chooseDecoy() {
    const info = pinInfo();
    sheet('Decoy PIN', '<div id="pcBox"></div>', (b) => {
      const box = $('#pcBox', b);
      const first = (msg = '') => {
        const pad = L.pinPad(box, {
          len: info.len, title: 'Choose a decoy PIN', sub: 'Different from your real PIN, and the same length.',
          onPin: async (p) => (easyPin(p) ? 'That PIN is too easy to guess. Pick another.' : (await isMainPin(p)) ? 'That’s your real PIN. Pick a different one.' : (later(() => again(p)), true)),
        });
        if (msg) pad.setMsg(msg, true);
      };
      const again = (p1) => L.pinPad(box, {
        len: p1.length, title: 'Enter it again', sub: 'To make sure you typed it right.',
        onPin: async (p) => { if (p !== p1) { later(() => first('Those PINs didn’t match. Try again.')); return true; } later(() => decoyFund(p)); return true; },
      });
      first();
    }, { back: decoySheet });
  }

  function decoyFund(pin) {
    sheet('Decoy wallet', `${decoyAmounts()}<button class="btn primary wide" id="dmk">Create decoy wallet</button>`, (b) => {
      const go = $('#dmk', b);
      go.onclick = withBusy(go, async () => {
        const v = +($('input[name=dam]:checked', b)?.value || 0);
        const st = freshState();
        st.mnemonic = generateMnemonic(wordlist, 128); st.onboarded = true;
        st.mints = S.mints.map(({ riskAck, ...m }) => ({ ...m })); st.active = S.active; st.unit = 'sat'; st.price = { ...S.price };
        for (const k of ['theme', 'lang', 'fiat', 'fiatCur', 'sounds', 'haptics', 'soundsOnSilent', 'motion', 'keypad', 'btcSymbol', 'confirmOver']) if (k in S.settings) st.settings[k] = S.settings[k];
        st.settings.backupNagged = Date.now();
        const e = await fundDecoy(v); if (e) st.history.unshift(e);
        await setDecoy(pin, st);
        render(); toast('Decoy PIN is on'); decoySheet();
      });
    }, { back: decoySheet });
  }

  function choosePin(change = false) {
    const title = change ? 'Change PIN' : 'Set up PIN';
    sheet(title, '<div id="pcBox"></div>', (b) => {
      const box = $('#pcBox', b);
      const first = (msg = '') => {
        const pad = L.pinPad(box, {
          len: decoyOn() ? pinInfo().len : 6, lenSwitch: !decoyOn(), title: change ? 'Choose a new PIN' : 'Choose a PIN',
          sub: 'You’ll enter it every time blindsig opens.',
          onPin: async (p) => (easyPin(p) ? 'That PIN is too easy to guess. Pick another.' : (await isDecoyPin(p)) ? 'That’s your decoy PIN. Pick another.' : (later(() => again(p)), true)),
        });
        if (msg) pad.setMsg(msg, true);
      };
      const again = (p1) => L.pinPad(box, {
        len: p1.length, title: 'Enter it again', sub: 'To make sure you typed it right.',
        onPin: async (p) => {
          if (p !== p1) { later(() => first('Those PINs didn’t match. Try again.')); return true; }
          try { await setPin(p); } catch (e) { return niceErr(e); }
          toast(change ? 'PIN changed' : 'PIN lock is on. Your wallet is now encrypted.');
          render(); SECTIONS.security(); return true;
        },
      });
      first();
    }, { back: SECTIONS.security });
  }

  /* ---------- backup file ---------- */
  function backupCreateSheet() {
    sheet('Create backup file', `<p class="dim">Choose a password for the file. You’ll need it to restore. If you lose it, the file can’t be opened.</p>
      <label class="lbl" for="bp1">Password</label><input id="bp1" class="field" type="password" autocomplete="new-password" minlength="8">
      <label class="lbl" for="bp2">Same password again</label><input id="bp2" class="field" type="password" autocomplete="new-password">
      <p class="hint" id="bph">At least 8 characters.</p>
      <button class="btn primary wide" id="bgo">Create backup file</button>`, (b) => {
      const go = $('#bgo', b);
      go.onclick = withBusy(go, async () => {
        const p1 = $('#bp1', b).value, p2 = $('#bp2', b).value;
        if (p1.length < 8) return nope('Use at least 8 characters.');
        if (p1 !== p2) return nope('The passwords don’t match.');
        const text = await encryptBackup(p1);
        const d = new Date(), name = `blindsig-backup-${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}.json`;
        sheet('Backup ready', `<p class="okline">Your backup file is ready.</p>
          <p class="warn">Anyone with this file and its password can take your ecash. Keep both safe, and don’t use the same wallet on two phones at once.</p>
          <button class="btn primary wide" id="bsv">Save file</button>
          <p class="dim small center">${esc(name)}</p>`, (b2) => {
          $('#bsv', b2).onclick = async () => { if (await saveFile(text, name)) { S.lastBackup = Date.now(); save(); toast('Backup file saved'); } };
        }, { back: SECTIONS.backup });
      });
    }, { back: SECTIONS.backup });
  }

  function backupRestoreSheet(onboarding) {
    sheet('Restore from backup file', `<p class="dim">Pick a blindsig backup file and enter its password.</p>
      <input id="bf" aria-label="Backup file" type="file" accept=".json,application/json,text/plain" class="field">
      <label class="lbl" for="bpw">Password</label><input id="bpw" class="field" type="password" autocomplete="current-password">
      <button class="btn primary wide" id="bgo">Restore</button>`, (b) => {
      const go = $('#bgo', b);
      go.onclick = withBusy(go, async () => {
        const f = $('#bf', b).files?.[0];
        if (!f) return nope('Choose the backup file first.');
        let r;
        try { r = await decryptBackup(await f.text(), $('#bpw', b).value); } catch (e) {
          return nope({ 'not-backup': 'That file isn’t a blindsig backup.', 'wrong-password': 'Wrong password, or the file is damaged.', damaged: 'The backup file is damaged.' }[e.message] || niceErr(e));
        }
        const finish = async () => { r.state.afterImport = 1; r.state.onboarded = true; await replaceState(r.state); const pt = getPendingToken(); if (pt) history.replaceState(null, '', location.pathname + '#token=' + encodeURIComponent(pt)); location.reload(); };
        const have = S.mnemonic && (S.mints.some((m) => bal(m.url) > 0) || S.history.length);
        if (onboarding || !have) return finish();
        // replacing a wallet that's in use: make sure its owner can get it back
        const now = S.mints.reduce((t, m) => t + bal(m.url), 0);
        sheet('Replace this wallet?', `<p class="warn">Restoring replaces the wallet on this device. Make sure you have its seed phrase or a backup file first.</p>
          ${kv([['Balance on this device', esc(fmt(now))], ['Backup made', esc(r.created ? new Date(r.created).toLocaleString(I18N.dateLocale()) : '?')]])}
          <label class="chk"><input type="checkbox" id="rok"> I can get the current wallet back</label>
          <button class="btn wide danger" id="rgo" disabled>Replace with backup</button>`, (b2) => {
          $('#rok', b2).onchange = (e) => ($('#rgo', b2).disabled = !e.target.checked);
          const rg = $('#rgo', b2); rg.onclick = withBusy(rg, finish);
        }, { back: () => backupRestoreSheet(false) });
      });
    }, { locked: onboarding, back: onboarding ? () => welcome(SLIDES.length) : SECTIONS.backup });
  }

  /* ---------- contacts ---------- */
  // people and places you pay often: a name and a Lightning address, LNURL or BOLT12 offer.
  // Kept with the wallet on this device (encrypted with the PIN lock, included in backup files).
  function contactsSheet(backTo) {
    const list = [...(S.contacts || [])].sort((a, b) => a.name.localeCompare(b.name));
    sheet('Contacts', `${list.length ? `<ul class="menu">${list.map((c) => `<li><button data-id="${esc(c.id)}"><span class="mt"><b dir="auto" data-notr>${esc(c.name)}</b><small dir="ltr">${esc(c.to.length > 42 ? c.to.slice(0, 26) + '…' + c.to.slice(-10) : c.to)}</small></span><span class="mchev" aria-hidden="true">${SVG_CHEV_R}</span></button></li>`).join('')}</ul>` : '<p class="dim">No contacts yet. Save someone here, or tap “Save as contact” after paying a Lightning address.</p>'}
      <button class="btn primary wide" id="ctAdd">Add contact</button>`, (b) => {
      $$('.menu button', b).forEach((el) => (el.onclick = () => { const c = S.contacts.find((y) => y.id === el.dataset.id); if (c) contactEdit(c, () => contactsSheet(backTo)); }));
      $('#ctAdd', b).onclick = () => contactEdit({}, () => contactsSheet(backTo));
    }, { back: backTo });
  }

  function contactEdit(c, after) {
    const isNew = !c.id;
    sheet(isNew ? 'Add contact' : 'Contact', `<label class="lbl" for="cn">Name</label><input id="cn" class="field" maxlength="40" autocomplete="off" dir="auto" value="${esc(c.name || '')}">
      <label class="lbl" for="ct">Lightning address, LNURL, offer or npub</label><textarea id="ct" rows="2" spellcheck="false" autocapitalize="off" autocomplete="off">${esc(c.to || '')}</textarea>
      <button class="btn primary wide" id="csv">${isNew ? 'Save contact' : 'Save changes'}</button>
      ${isNew ? '' : '<button class="btn wide" id="cpay">Pay</button><button class="btn wide danger" id="cdel">Delete contact</button>'}`, (b) => {
      $('#csv', b).onclick = () => {
        const name = $('#cn', b).value.trim();
        let to = $('#ct', b).value.trim().replace(/^lightning:/i, '');
        if (/^npub1[0-9a-z]{58}$/i.test(to)) to = to.toLowerCase() + '@npub.cash'; // an npub's Lightning address
        if (!name) return nope('Give the contact a name.');
        if (!reusableTarget(to)) return nope('That isn’t a Lightning address, LNURL, offer or npub.');
        to = reusableTarget(to);
        if (S.contacts.some((y) => y.id !== c.id && y.to.toLowerCase() === to.toLowerCase())) return nope('You already have a contact with that address.');
        if (isNew) S.contacts.push({ id: Math.random().toString(36).slice(2, 10), name, to, last: Date.now() });
        else { const ex = S.contacts.find((y) => y.id === c.id); if (ex) Object.assign(ex, { name, to }); }
        save(); toast(isNew ? 'Contact saved' : 'Contact updated'); after();
      };
      const cp = $('#cpay', b); if (cp) cp.onclick = () => sendSheet('ln', c.to);
      const cd = $('#cdel', b); if (cd) cd.onclick = () => { S.contacts = S.contacts.filter((y) => y.id !== c.id); save(); toast('Contact deleted'); after(); };
      if (isNew && !c.to) later(() => $('#cn', b)?.focus());
    }, { back: after });
  }

  function importNsecSheet() {
    sheet('Import nsec', `<p class="dim">Use a nostr private key as a P2PK key, so ecash locked to your npub can be redeemed here.</p>
      <input id="ns" class="field" type="password" placeholder="nsec1…" autocomplete="off" autocapitalize="off" spellcheck="false">
      <button class="btn primary wide" id="go">Import</button>`, (b) => {
      $('#go', b).onclick = () => { try { C.importNsec($('#ns', b).value); toast('Key imported'); SECTIONS.p2pk(); } catch (e) { toast(niceErr(e), 'err'); } };
    }, { back: SECTIONS.p2pk });
  }

  function exportSheet(activeOnly) {
    const list = [];
    for (const m of S.mints) for (const u of m.units || ['sat']) {
      if (activeOnly && (m.url !== S.active || u !== S.unit)) continue;
      const p = getProofs(m.url, u); if (p.length) list.push([m, u, C.getEncodedToken({ mint: m.url, proofs: p, unit: u })]);
    }
    const all = list.map((y) => y[2]).join('\n\n');
    sheet('Export', `<p class="warn">These tokens are your money. Anyone who sees them can spend them.</p>
      ${list.length ? list.map(([m, u, t]) => `<p class="small"><b data-notr>${esc(mintLabel(m))}</b> · ${esc(fmt(sum(getProofs(m.url, u)), u))}</p>${armor(t)}`).join('') + '<button class="btn primary wide" id="cp">Copy all</button>' : '<p class="dim">Nothing to export.</p>'}`, (b) => {
      const cp = $('#cp', b); if (cp) cp.onclick = () => copy(all, 'Tokens copied');
    }, { back: activeOnly ? SECTIONS.advanced : SECTIONS.backup });
  }

  function newSeedSheet() {
    sheet('New seed phrase', `<p class="warn">Your balance will be moved onto the new seed. Write the new words down before continuing.</p>
      <label class="chk"><input type="checkbox" id="ok"> I understand my old seed phrase will stop working</label>
      <button class="btn wide danger" id="go" disabled>Generate new seed</button>`, (b) => {
      $('#ok', b).onchange = (e) => ($('#go', b).disabled = !e.target.checked);
      $('#go', b).onclick = () => {
        const m = generateMnemonic(wordlist, 128);
        sheet('New seed phrase', `${seedGrid(m)}<label class="chk"><input type="checkbox" id="ok2"> I wrote down the new words</label>
          <button class="btn primary wide" id="go2" disabled>Switch to new seed</button><pre class="term" id="lg" hidden></pre>`, (b2) => {
          $('#ok2', b2).onchange = (e) => ($('#go2', b2).disabled = !e.target.checked);
          const g = $('#go2', b2);
          g.onclick = withBusy(g, async () => {
            const lg = $('#lg', b2); lg.hidden = false;
            setLocked(true); // from here on there is no way back until it has finished
            // settle what is still waiting on the mint first: the notes made under the old seed would be lost
            lg.textContent += '> checking for unfinished payments\n';
            await C.recoverSwaps().catch(() => {}); await C.recoverOutputs().catch(() => {});
            if (C.pendingRecovery()) { setLocked(false); throw new Error('Some payments are still being settled with the mint. Try again in a few minutes.'); }
            C.setSeed(m);
            try { await C.rekeyAll((s) => { lg.textContent += '> ' + s + '\n'; }); }
            catch (e) {
              // the new seed is in use already; ecash that didn't move yet is still safe, just not on it
              lg.textContent += `> ${niceErr(e)}\n`;
              setLocked(false);
              if (!$('#ncl', b2)) { g.insertAdjacentHTML('afterend', '<button class="btn wide" id="ncl">Close</button><p class="dim small">Your ecash is safe. Tap “Switch to new seed” again when your mints can be reached, so all of it moves onto the new seed.</p>'); I18N.translateTree($('.sb', b2)); $('#ncl', b2).onclick = () => closeSheet(); }
              throw e;
            }
            lg.textContent += '> done\n'; toast('New seed is active'); render();
            setLocked(false); later(() => { g.textContent = 'Close'; g.onclick = () => closeSheet(); });
          });
        }, { back: newSeedSheet });
      };
    }, { back: SECTIONS.advanced });
  }

  function wipeSheet() {
    sheet('Reset wallet', `<p class="warn">Deletes your seed, mints and all ecash on this device. Without your seed phrase the funds are gone.</p>
      <p>Type “reset” to confirm.</p><input id="cf" class="field" aria-label="Type reset to confirm" autocomplete="off" autocapitalize="off" spellcheck="false">
      <button class="btn wide danger" id="go" disabled>Reset everything</button>`, (b) => {
      $('#cf', b).oninput = (e) => ($('#go', b).disabled = e.target.value.trim().toLowerCase() !== 'reset');
      $('#go', b).onclick = async () => { N.stopAll(); if (!(await wipeStore())) return toast('Couldn’t erase the wallet. Close other tabs and try again.', 'err'); location.replace(location.pathname); };
    }, { back: SECTIONS.advanced });
  }

  return {
    MENU, SECTIONS, settingsSheet, bindToggles,
    decoySheet, backupCreateSheet, backupRestoreSheet, contactsSheet, contactEdit, saveFile,
  };
}
