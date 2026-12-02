// Hardware I/O screens and helpers: Web NFC read/write and camera QR / animated UR scanner.
import { getEncodedTokenBinary, getDecodedTokenBinary } from '@cashu/cashu-ts';
import jsQR from 'jsqr';
import { URDecoder } from '@gandlaf21/bc-ur';
import * as FX from './fx.js';
import { S } from './store.js';
import * as C from './core.js';

export const hasNfc = () => 'NDEFReader' in window;

export function ioUI(x) {
  const { $, toast, niceErr } = x;

  async function decodeForBinary(token) {
    const t = C.parseToken(token);
    const w = await C.walletFor(t.mint, t.unit);
    return w.decodeToken(t.str);
  }

  async function nfcWriteRec(rec) {
    const w = new window.NDEFReader();
    toast('Hold the card to your phone…', 'warn');
    await w.write({ records: [rec] });
    toast('Written to NFC card');
    FX.buzz('sent');
  }

  async function nfcWrite(token) {
    // cards hold little: leave out the signature proofs (the phone that taps it is online anyway)
    try { token = await C.compactToken(token); } catch {}
    let rec;
    if (S.settings.nfcEncoding === 'url') rec = { recordType: 'url', data: location.origin + location.pathname + '#token=' + token };
    else if (S.settings.nfcEncoding === 'binary') rec = { recordType: 'mime', mediaType: 'application/octet-stream', data: getEncodedTokenBinary(await decodeForBinary(token)) };
    else rec = { recordType: 'text', data: token };
    return nfcWriteRec(rec);
  }

  // a link on the card: any phone that taps it opens the link, iPhones included
  const nfcWriteUrl = (url) => nfcWriteRec({ recordType: 'url', data: url });

  // read a card: ecash (as text, a link with #token= or binary) or, with `any`, whatever text or link
  // is on it (an invoice, an address, an npub). Returns the AbortController, to stop listening.
  /** @param {(txt: string) => void} cb @param {{ quiet?: boolean, any?: boolean }} [opts] */
  async function nfcRead(cb, { quiet, any } = {}) {
    const ctrl = new AbortController();
    try {
      const r = new window.NDEFReader();
      await r.scan({ signal: ctrl.signal });
      if (!quiet) toast('Hold an NFC card to your phone…', 'warn');
      r.onreading = (ev) => {
        let first = '';
        for (const rec of ev.message.records) {
          let txt = '';
          if (rec.recordType === 'text' || rec.recordType === 'url' || rec.recordType === 'absolute-url') txt = (() => { try { return new TextDecoder(rec.encoding || 'utf-8').decode(rec.data); } catch { return new TextDecoder().decode(rec.data); } })();
          else if (rec.recordType === 'mime') { try { txt = C.getEncodedToken(getDecodedTokenBinary(new Uint8Array(rec.data.buffer, rec.data.byteOffset, rec.data.byteLength))); } catch {} }
          const m = txt.match(/cashu[AB][A-Za-z0-9_\-=+/]+/);
          if (m) { ctrl.abort(); FX.buzz('received'); cb(m[0]); return; }
          first = first || txt.trim();
        }
        if (any && first) { ctrl.abort(); cb(first); return; }
        toast('No token on that card.', 'warn');
      };
    } catch (e) { if (!quiet) toast('NFC: ' + niceErr(e), 'err'); }
    return ctrl;
  }

  let stream = null, raf = 0, onScan = null, urDec = null, urParts = 0;
  let scanNfc = null, scanFocus = null, scanInert = null;
  let scanSeq = 0; // a newer start, or a stop, cancels an older start that is still waiting for the camera

  async function startScan(cb) {
    stopScan();
    const my = ++scanSeq;
    onScan = cb; urDec = null; urParts = 0;
    $('#scanNfc').hidden = !hasNfc();
    const sc = $('#scanner'), v = $('video', sc);
    let cam;
    try { cam = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' }, audio: false }); }
    catch { if (my === scanSeq) { stopScan(); toast('Camera unavailable. Paste instead.', 'warn'); } return; }
    if (my !== scanSeq) { cam.getTracks().forEach((t) => t.stop()); return; } // closed or restarted while the permission prompt was up
    stream = cam;
    // Android: tapping an NFC card works too while the scanner is open (started only after camera succeeds)
    if (hasNfc()) nfcRead((t) => { const f = onScan; stopScan(); f && f(t); }, { quiet: true, any: true }).then((c) => { if (onScan && stream) scanNfc = c; else c?.abort(); });
    const app = $('.app'), sh = $('#sheet');
    scanInert = [app?.inert, sh?.inert];
    scanFocus = document.activeElement;
    if (app) app.inert = true;
    if (sh) sh.inert = true;
    sc.hidden = false; $('#scanProg').textContent = ''; v.srcObject = stream; await v.play().catch(() => {});
    $('#scanClose')?.focus?.({ preventScroll: true });
    const c = document.createElement('canvas'), ctx = c.getContext('2d', { willReadFrequently: true });
    const detector = 'BarcodeDetector' in window ? new window.BarcodeDetector({ formats: ['qr_code'] }) : null;
    let last = 0;
    const loop = async (t) => {
      if (!stream) return;
      raf = requestAnimationFrame(loop);
      if (t - last < 120 || v.readyState < 2) return; last = t;
      let txt = null;
      try {
        if (detector) { const r = await detector.detect(v); txt = r[0]?.rawValue; }
        else {
          const s = Math.min(1, 640 / v.videoWidth); c.width = v.videoWidth * s; c.height = v.videoHeight * s;
          ctx.drawImage(v, 0, 0, c.width, c.height);
          txt = jsQR(ctx.getImageData(0, 0, c.width, c.height).data, c.width, c.height, { inversionAttempts: 'attemptBoth' })?.data;
        }
      } catch {}
      if (!txt) return;
      if (/^ur:/i.test(txt)) {
        // an animated code is a few dozen small parts: refuse anything that would grow without limit
        if (txt.length > 3000 || ++urParts > 2500) { urDec = null; urParts = 0; $('#scanProg').textContent = 'Code too large'; return; }
        urDec = urDec || new URDecoder();
        try { urDec.receivePart(txt.toLowerCase()); } catch {}
        $('#scanProg').textContent = `Animated code · ${Math.round(urDec.estimatedPercentComplete() * 100)}%`;
        if (urDec.isComplete()) {
          // a finished code that fails to decode (or isn't text) starts over instead of failing every frame
          let out = null; try { if (urDec.isSuccess()) out = new TextDecoder().decode(urDec.resultUR().decodeCBOR()); } catch {}
          if (out == null) { urDec = null; $('#scanProg').textContent = ''; return; }
          const f = onScan; stopScan(); f && f(out);
        }
        return;
      }
      const f = onScan; stopScan(); f && f(txt.trim());
    };
    raf = requestAnimationFrame(loop);
  }

  function stopScan() {
    scanSeq++;
    cancelAnimationFrame(raf); onScan = null;
    try { scanNfc?.abort(); } catch {} scanNfc = null;
    stream?.getTracks().forEach((t) => t.stop()); stream = null;
    $('#scanner').hidden = true;
    if (scanInert) {
      const app = $('.app'), sh = $('#sheet');
      if (app) app.inert = !!scanInert[0];
      if (sh) sh.inert = !!scanInert[1];
      scanInert = null;
    }
    if (scanFocus) { const f = scanFocus; scanFocus = null; try { f.focus?.({ preventScroll: true }); } catch {} }
  }

  return { hasNfc, nfcWrite, nfcWriteUrl, nfcRead, startScan, stopScan };
}
