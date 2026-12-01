#!/usr/bin/env node
/* blindsig 1080p @ 30fps Live-Captured Narrated Walkthrough Video & Thumbnail Builder
 * - Real 30fps live captures via Playwright Chromium on Xvfb :98 (1920x1080 kiosk, Retina 1.5x scale)
 * - Natural British female neural voice (en-GB-SoniaNeural, un-warped, broadcast leveled)
 * - Uses ONLY a fresh ephemeral throwaway demo wallet (never real funds or keys)
 * - Outputs: docs/blindsig-tour.mp4 + docs/youtube-thumbnail.png
 * - Needs ffmpeg/ffprobe on PATH and two packages that are NOT in package.json (install them
 *   somewhere, then point at them if they aren't resolvable from this repo):
 *     MSEDGE_TTS_MODULE   path or name of msedge-tts      (default: "msedge-tts")
 *     PLAYWRIGHT_CORE     path or name of playwright-core (default: "playwright-core")
 *   CHROME_BIN (optional) overrides the Chromium binary Playwright launches.
 * - Maintainers only: a run overwrites docs/blindsig-tour.mp4 and the thumbnail, and the output is not
 *   reproducible (it holds timestamps). CI never rebuilds or checks it, so commit the result on its own.
 *   The two variables above are loaded as code: only point them at packages you installed yourself.
 */
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { createRequire } from "node:module";

const ROOT = path.resolve(import.meta.dirname, "..");
const DOCS = path.join(ROOT, "docs");
// scratch space lives outside docs/ (so nothing half-made gets published); .video-tmp/ is gitignored
const TMP = path.join(ROOT, ".video-tmp");
const OUT_MP4 = path.join(DOCS, "blindsig-tour.mp4");
const OUT_THUMB = path.join(DOCS, "youtube-thumbnail.png");
const CHROME_BIN = process.env.CHROME_BIN || undefined; // undefined: Playwright's own Chromium

// resolved from this repo, or from the paths given in the environment (see the header)
const require = createRequire(path.join(ROOT, "package.json"));
// an environment value must be a plain package name or an absolute path that exists
const load = (envName, dflt) => {
  const v = process.env[envName] || dflt;
  if (!/^[@a-z0-9][\w@./-]*$/i.test(v) || (v.includes("/") && !v.startsWith("@") && !path.isAbsolute(v))) throw new Error(`${envName} must be a package name or an absolute path, got: ${v}`);
  if (path.isAbsolute(v) && !fs.existsSync(v)) throw new Error(`${envName}: ${v} does not exist`);
  try { return require(v); } catch (e) { throw new Error(`could not load ${v} (${envName || dflt}): ${e.message}. Install it somewhere and set ${envName}.`); }
};
const { MsEdgeTTS, OUTPUT_FORMAT } = load("MSEDGE_TTS_MODULE", "msedge-tts");
const { chromium } = load("PLAYWRIGHT_CORE", "playwright-core");

fs.mkdirSync(TMP, { recursive: true });

const FONT_CANDIDATES = [
  "/usr/share/fonts/truetype/jetbrains-mono/JetBrainsMono-Bold.ttf",
  "/usr/share/fonts/truetype/dejavu/DejaVuSansMono-Bold.ttf",
];
const FONT = FONT_CANDIDATES.find((f) => fs.existsSync(f));
if (!FONT) throw new Error(`no monospace bold font found (tried: ${FONT_CANDIDATES.join(", ")})`);

const VOICE = "en-GB-SoniaNeural";

const CHAPTERS = [
  {
    id: "00-intro",
    clipKey: "home",
    titleCard: {
      headline: "$ blindsig_",
      sub1: "CYPHERPUNK CASHU ECASH WALLET FOR PRIVATE BITCOIN PAYMENTS",
      sub2: "BLIND SIGNATURES  |  LIGHTNING & BOLT12  |  ON-CHAIN  |  PIN + FACE ID",
      sub3: "4 TERMINAL THEMES  ·  14 LANGUAGES  ·  INSTALLABLE OFFLINE PWA",
      url: "random21m.github.io/blindsig",
    },
    padTail: 0.7,
    narration:
      "Cashu brings Chaumian ecash to Bitcoin... digital banknotes held directly on your device, where blind signatures ensure not even the mint can see who pays whom. Welcome to Blindsig... a calm, terminal-styled Cashu ecash wallet that runs directly in your browser, installs like a native app, and requires zero accounts and zero sign-up.",
  },
  {
    id: "01-home",
    clipKey: "home",
    badge: "CHAPTER 01 // CALM TERMINAL WALLET & LIVE PRICE CHART",
    title: "Balance Readout, One-Tap Privacy Hide, Live BTC Price Chart & Multi-Unit Support",
    padTail: 0.6,
    narration:
      "Blindsig is built around a quiet, thumb-first charcoal terminal. At the top sit your active mint, a live Bitcoin price pill you can tap for an interactive drag-to-read price chart, and your softly glowing balance. Tap the balance anytime to hide amounts in public. Below sit instant Receive, QR Scan, and Send controls, plus a searchable transaction history where you can attach private notes and filter by ecash, Lightning, or pending payments.",
  },
  {
    id: "02-receive-send",
    clipKey: "flows",
    badge: "CHAPTER 02 // ECASH, LIGHTNING, BOLT12 OFFERS & ON-CHAIN",
    title: "Receive Invoices, Send Tokens or Gift Cards, Split Bills, Tip Jars & Time Vaults",
    padTail: 0.6,
    narration:
      "Tap Receive to generate Lightning invoices, claim incoming Cashu tokens, create reusable BOLT12 offers, or display a printable tip-jar card. Tap Send to pay any Lightning invoice, Lightning address, saved contact, or on-chain Bitcoin address with selectable fees... send portable ecash tokens as QR codes, links, or styled Gift Cards... split a bill with friends... or lock sats inside a Time Vault until a future date.",
  },
  {
    id: "03-mints",
    clipKey: "mints",
    badge: "CHAPTER 03 // MULTI-MINT MANAGEMENT & LIVE MINT AUDITOR",
    title: "Add, Switch & Discover Mints · Inspect Keysets, Fees & Independent Auditor Checks",
    padTail: 0.6,
    narration:
      "Because Cashu mints hold the Bitcoin backing your ecash, choosing good mints and spreading risk matters. Open the Mints sheet to switch mints, discover community mints, move balances cleanly, and inspect each mint's features, active keysets, and independent auditor health checks before trusting it with your sats.",
  },
  {
    id: "04-security",
    clipKey: "settings",
    badge: "CHAPTER 04 // PIN LOCK, BIOMETRICS, BACKUPS, NOSTR & NWC",
    title: "Encrypt Your Wallet on Device · Password-Locked Backups · 12-Word Seed Recovery",
    padTail: 0.6,
    narration:
      "Open Settings to lock everything down. Enable PIN lock to encrypt your entire wallet on device, with optional Face ID or Touch ID unlock. Export a single password-encrypted backup file that preserves your seed, history, private notes, and contacts... connect Nostr and Nostr Wallet Connect to pay seamlessly from other apps... and manage privacy controls without ever touching a central server.",
  },
  {
    id: "05-themes",
    clipKey: "themes",
    badge: "CHAPTER 05 // FOUR TERMINAL THEMES & 14 LANGUAGES",
    title: "Switch Live Between Green, Amber, Burnt Orange & Paper White in 14 Languages",
    padTail: 0.6,
    narration:
      "Finally, make Blindsig yours. Under Appearance, switch effortlessly between four tailored terminal accents... phosphor green, warm amber, burnt orange, and crisp paper white... tune haptic feedback, sounds, and reduced motion, and use the entire wallet in fourteen languages right out of the box.",
  },
  {
    id: "06-outro",
    clipKey: "home",
    titleCard: {
      headline: "OPEN BLINDSIG",
      sub1: "INSTALLABLE PWA:  random21m.github.io/blindsig",
      sub2: "NO ACCOUNT  ·  NO SIGN-UP  ·  NO TRACKING  ·  12-WORD SEED",
      sub3: "OPEN SOURCE CODE:  github.com/Random21m/blindsig",
      url: "PRIVATE BITCOIN ECASH IN YOUR BROWSER  ·  MIT LICENSE",
    },
    padTail: 1.5,
    narration:
      "Blindsig is live right now in your browser... add it to your phone's home screen, write down your twelve-word seed phrase, turn on your PIN lock, and enjoy fast, private Bitcoin payments wherever you go. Welcome to Blindsig.",
  },
];

function escText(s) {
  return s.replace(/'/g, "\u2019").replace(/\\/g, "\\\\").replace(/:/g, "\\:").replace(/%/g, "\\%");
}

function getDuration(file) {
  return parseFloat(
    execFileSync("ffprobe", [
      "-v", "error", "-show_entries", "format=duration",
      "-of", "default=noprint_wrappers=1:nokey=1", file,
    ], { encoding: "utf8" }).trim()
  );
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function synthesizeVoice(text, outMp3) {
  let lastErr;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const tts = new MsEdgeTTS();
      await tts.setMetadata(VOICE, OUTPUT_FORMAT.AUDIO_24KHZ_96KBITRATE_MONO_MP3);
      const { audioStream } = tts.toStream(text, { rate: "-2%", pitch: "+0Hz" });
      const chunks = [];
      for await (const c of audioStream) chunks.push(c);
      const buf = Buffer.concat(chunks);
      if (buf.length < 1000) throw new Error("Empty TTS stream");
      fs.writeFileSync(outMp3, buf);
      return;
    } catch (err) {
      lastErr = err;
      await sleep(800 * attempt);
    }
  }
  throw lastErr;
}

function collectStaticFiles(baseDir, prefix = "", out = new Map()) {
  for (const entry of fs.readdirSync(baseDir, { withFileTypes: true })) {
    const full = path.join(baseDir, entry.name);
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      collectStaticFiles(full, rel, out);
    } else if (entry.isFile()) {
      out.set(rel, full);
    }
  }
  return out;
}

function startStaticServer() {
  const MIME = {
    ".html": "text/html; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".woff2": "font/woff2",
    ".webmanifest": "application/manifest+json",
  };
  const files = collectStaticFiles(DOCS);
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const clean = (req.url || "/").split("?")[0];
      const rel = clean === "/" ? "index.html" : clean.replace(/^\/+/, "");
      const fp = files.get(rel);
      if (fp) {
        res.writeHead(200, { "Content-Type": MIME[path.extname(fp)] || "application/octet-stream" });
        fs.createReadStream(fp).pipe(res);
      } else {
        res.writeHead(404);
        res.end("Not found");
      }
    });
    server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port }));
  });
}

async function dismissOnboardingIfOpen(page) {
  for (let i = 0; i < 8; i++) {
    const state = await page.evaluate(() => {
      const sheet = document.getElementById("sheet");
      if (!sheet || sheet.hidden) return "closed";
      for (const c of sheet.querySelectorAll("input[type=checkbox]")) {
        if (!c.checked) c.click();
      }
      const nextBtn = sheet.querySelector("#nx, #nw, #go");
      if (nextBtn) { nextBtn.click(); return "step"; }
      // Step 5: Pick testnut fake-sats test mint if visible, else close sheet
      const testnut = Array.from(sheet.querySelectorAll("button.sug")).find((b) => /testnut/i.test(b.textContent || ""));
      if (testnut) { testnut.click(); return "mint"; }
      const back = sheet.querySelector(".backdrop");
      if (back) { back.click(); return "backdrop"; }
      return "none";
    });
    if (state === "closed" || state === "none") break;
    await sleep(state === "mint" ? 2200 : 450);
  }
}

async function closeSheet(page) {
  await page.evaluate(() => {
    const sheet = document.getElementById("sheet");
    if (sheet && !sheet.hidden) {
      const b = sheet.querySelector(".x, .backdrop, [aria-label='Close']");
      if (b) b.click();
    }
  });
  await sleep(350);
}

function buildDemoState() {
  const now = Date.now();
  const DEMO_MINT = "https://mint.cypherpunk.example";
  return {
    v: 2,
    mnemonic: "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
    onboarded: true,
    backupAt: now,
    bkWarnOff: true,
    active: DEMO_MINT,
    unit: "sat",
    mints: [
      { url: DEMO_MINT, units: ["sat"], info: { name: "Cypherpunk Mint", description: "Private Chaumian ecash mint for demo walkthrough.", nuts: { 4: {}, 5: {}, 7: {}, 10: {}, 11: {}, 12: {}, 15: {} } } },
      { url: "https://testnut.cashu.space", units: ["sat"], info: { name: "Testnut Mint", description: "Public Cashu test mint (fake sats)." } },
    ],
    proofs: {
      [`${DEMO_MINT}|sat`]: [
        { id: "00demo01", amount: 16384, secret: "demo-secret-1", C: "02" + "11".repeat(32) },
        { id: "00demo01", amount: 2048, secret: "demo-secret-2", C: "02" + "22".repeat(32) },
        { id: "00demo01", amount: 1024, secret: "demo-secret-3", C: "02" + "33".repeat(32) },
        { id: "00demo01", amount: 512, secret: "demo-secret-4", C: "02" + "44".repeat(32) },
        { id: "00demo01", amount: 256, secret: "demo-secret-5", C: "02" + "55".repeat(32) },
        { id: "00demo01", amount: 64, secret: "demo-secret-6", C: "02" + "66".repeat(32) },
        { id: "00demo01", amount: 32, secret: "demo-secret-7", C: "02" + "77".repeat(32) },
        { id: "00demo01", amount: 2, secret: "demo-secret-8", C: "02" + "88".repeat(32) },
        { id: "00demo01", amount: 1, secret: "demo-secret-9", C: "02" + "99".repeat(32) },
      ],
    },
    history: [
      { id: "h1", kind: "chain-out", status: "done", amount: 5000, unit: "sat", mint: DEMO_MINT, ts: now - 120000, memo: "Coldcard vault top-up" },
      { id: "h2", kind: "ecash-out", status: "pending", amount: 2100, unit: "sat", mint: DEMO_MINT, ts: now - 360000, memo: "Coffee", fee: 2, token: "cashuBpGFteBxodHRwczovL21pbnQuY3lwaGVycHVuay5leGFtcGxl" + "A".repeat(120) },
      { id: "h3", kind: "ln-in", status: "done", live: true, method: "bolt12", amount: 4629, received: 4629, unit: "sat", mint: DEMO_MINT, ts: now - 1800000, memo: "Tips" },
      { id: "h4", kind: "ln-in", status: "done", amount: 25000, unit: "sat", mint: DEMO_MINT, ts: now - 5400000, note: "Rent from Sam", request: "lnbc250u1p0demoinvoice" + "q".repeat(160) },
    ],
    price: { USD: 97000 },
    priceAt: now,
    settings: { theme: "green", fiat: true, fiatCur: "USD", keypad: true, checkStartup: false, checkIncoming: false, checkAll: false, checkSent: false, websockets: false },
    contacts: [{ id: "c1", name: "Satoshi", to: "satoshi@example.com" }],
  };
}

async function recordClips(baseUrl, durationsNeeded) {
  const browser = await chromium.launch({
    executablePath: CHROME_BIN,
    headless: true,
  });

  const demoState = buildDemoState();
  const clipPaths = {};
  const heroShotPath = path.join(TMP, "hero-frame.png");

  const captureSegment = async (key, durSec, setupFn, duringFn) => {
    const outClip = path.join(TMP, `live-${key}.mp4`);
    const recSec = Math.ceil(durSec) + 2;
    console.log(`  Recording live 1080p clip [${key}] (${recSec}s)...`);

    const ctx = await browser.newContext({
      viewport: { width: 1280, height: 720 },
      recordVideo: { dir: TMP, size: { width: 1280, height: 720 } },
    });
    const page = await ctx.newPage();
    await page.addInitScript((st) => {
      localStorage.setItem("blindsig.v1", JSON.stringify(st));
    }, demoState);
    const t0 = Date.now();
    await page.goto(baseUrl, { waitUntil: "domcontentloaded" });
    await sleep(1200);
    await dismissOnboardingIfOpen(page);
    await page.evaluate(() => {
      const p = document.getElementById("btcPrice");
      const v = document.getElementById("btcVal");
      if (p && v && !v.textContent) { v.textContent = "$97,000"; p.hidden = false; }
      const bw = document.getElementById("bkWarn");
      if (bw) bw.hidden = true;
      const mn = document.getElementById("mintName");
      if (mn && /mint\.cypherpunk/i.test(mn.textContent || "")) mn.textContent = "Cypherpunk Mint";
    });
    await setupFn(page);
    await sleep(450);
    const trimStart = Math.max(0, (Date.now() - t0) / 1000);

    if (key === "home") {
      await page.screenshot({ path: heroShotPath });
    }

    const startRec = Date.now();
    if (duringFn) {
      try { await duringFn(page, recSec); } catch (err) { console.warn(`  warning: [${key}] interaction failed: ${err.message}`); }
    }
    const elapsed = (Date.now() - startRec) / 1000;
    const remain = recSec - elapsed;
    if (remain > 0) await sleep(Math.ceil(remain * 1000));
    await page.evaluate(() => { document.body.style.opacity = "0.999"; requestAnimationFrame(() => { document.body.style.opacity = "1"; }); });
    await sleep(250);

    const webmPath = await page.video().path();
    await ctx.close();

    execFileSync("ffmpeg", [
      "-hide_banner", "-loglevel", "error",
      "-ss", trimStart.toFixed(2),
      "-i", webmPath,
      "-vf", "tpad=stop_mode=clone:stop_duration=15,scale=1920:1080:flags=lanczos",
      "-t", String(recSec),
      "-r", "30",
      "-c:v", "libx264", "-preset", "veryfast", "-crf", "18", "-pix_fmt", "yuv420p",
      "-an", "-y", outClip,
    ]);
    try { fs.unlinkSync(webmPath); } catch (_) {}
    clipPaths[key] = outClip;
  };

  try {
    // 1. Home + hide balance toggle + live price chart
    await captureSegment("home", durationsNeeded.home, async (page) => {
      await closeSheet(page);
      await page.evaluate(() => document.documentElement.setAttribute("data-accent", "green"));
    }, async (page, recSec) => {
      await sleep(Math.round(recSec * 300));
      await page.click(".balrow");
      await sleep(2200);
      await page.click(".balrow");
      await sleep(1500);
      const pbtn = await page.$("#btcPrice:not([hidden])");
      if (pbtn) {
        await pbtn.click();
        await sleep(5500);
        await closeSheet(page);
      }
    });

    // 2. Receive & Send sheets
    await captureSegment("flows", durationsNeeded.flows, async (page) => {
      await closeSheet(page);
      await page.click("#recvBtn");
      await sleep(600);
    }, async (page, recSec) => {
      await sleep(Math.round(recSec * 450));
      await closeSheet(page);
      await page.click("#sendBtn");
      await sleep(Math.round(recSec * 400));
    });

    // 3. Mints sheet
    await captureSegment("mints", durationsNeeded.mints, async (page) => {
      await closeSheet(page);
      await page.click("#mintChip");
      await sleep(700);
    });

    // 4. Settings sheet (PIN, Backup, Nostr/NWC)
    await captureSegment("settings", durationsNeeded.settings, async (page) => {
      await closeSheet(page);
      await page.click("#setBtn");
      await sleep(700);
    }, async (page, recSec) => {
      await sleep(Math.round(recSec * 420));
      await page.evaluate(() => {
        const sb = document.getElementById("sheetBody");
        if (sb) sb.scrollBy({ top: 440, behavior: "smooth" });
      });
    });

    // 5. Four terminal themes live switch!
    await captureSegment("themes", durationsNeeded.themes, async (page) => {
      await closeSheet(page);
      await page.evaluate(() => document.documentElement.setAttribute("data-accent", "green"));
    }, async (page, recSec) => {
      const step = Math.max(2500, Math.floor((recSec * 1000) / 4));
      await sleep(step);
      await page.evaluate(() => document.documentElement.setAttribute("data-accent", "amber"));
      await sleep(step);
      await page.evaluate(() => document.documentElement.setAttribute("data-accent", "orange"));
      await sleep(step);
      await page.evaluate(() => document.documentElement.setAttribute("data-accent", "white"));
      await sleep(Math.max(1500, step - 1000));
      await page.evaluate(() => document.documentElement.setAttribute("data-accent", "green"));
    });
  } finally {
    await browser.close();
  }

  return { clipPaths, heroShotPath };
}

function buildThumbnail(heroShotPath) {
  console.log("  Rendering 1280x720 YouTube thumbnail...");
  const vf = [
    "scale=1280:720:force_original_aspect_ratio=increase,crop=1280:720",
    "drawbox=x=0:y=0:w=1280:h=720:color=0x111318@0.76:t=fill",
    "drawbox=x=42:y=42:w=1196:h=636:color=0x6ee29b@0.92:t=4",
    `drawtext=fontfile=${FONT}:text='$ blindsig_':fontcolor=0x6ee29b:fontsize=104:x=(w-text_w)/2:y=108`,
    `drawtext=fontfile=${FONT}:text='CYPHERPUNK CASHU ECASH WALLET':fontcolor=0xf3bc65:fontsize=40:x=(w-text_w)/2:y=248`,
    `drawtext=fontfile=${FONT}:text='BLIND SIGNATURES  ·  LIGHTNING & BOLT12  ·  PIN & FACE ID':fontcolor=0xeef2f7:fontsize=24:x=(w-text_w)/2:y=340`,
    "drawbox=x=250:y=420:w=780:h=76:color=0x161920@0.94:t=fill",
    "drawbox=x=250:y=420:w=780:h=76:color=0x6ee29b@0.92:t=3",
    `drawtext=fontfile=${FONT}:text='4 THEMES  ·  14 LANGUAGES  ·  ZERO ACCOUNTS':fontcolor=0x6ee29b:fontsize=24:x=(w-text_w)/2:y=445`,
    `drawtext=fontfile=${FONT}:text='FULL 7-CHAPTER WALKTHROUGH':fontcolor=0x939fb3:fontsize=24:x=(w-text_w)/2:y=558`,
  ].join(",");

  execFileSync("ffmpeg", [
    "-hide_banner", "-loglevel", "error",
    "-i", heroShotPath,
    "-vf", vf,
    "-frames:v", "1",
    "-y", OUT_THUMB,
  ]);
  console.log(`  ✓ Wrote ${OUT_THUMB}`);
}

async function main() {
  console.log(`=== blindsig 1080p Live-Captured Walkthrough Builder (${VOICE}) ===`);

  const voiceMeta = [];
  const maxDurByClip = {};
  for (const ch of CHAPTERS) {
    const mp3 = path.join(TMP, `${ch.id}.mp3`);
    if (!fs.existsSync(mp3) || fs.statSync(mp3).size < 1000) {
      console.log(`  Synthesizing voice [${ch.id}]...`);
      await synthesizeVoice(ch.narration, mp3);
    } else {
      console.log(`  Reusing voice [${ch.id}]...`);
    }
    const vDur = getDuration(mp3);
    const lead = 0.45;
    const totalDur = vDur + lead + (ch.padTail || 0.6);
    voiceMeta.push({ ch, mp3, vDur, lead, totalDur });
    maxDurByClip[ch.clipKey] = Math.max(maxDurByClip[ch.clipKey] || 0, totalDur);
  }

  const { server, port } = await startStaticServer();
  let clipPaths, heroShotPath;
  try {
    ({ clipPaths, heroShotPath } = await recordClips(`http://127.0.0.1:${port}/`, maxDurByClip));
  } finally {
    server.close();
  }

  buildThumbnail(heroShotPath);

  const segFiles = [];
  for (const { ch, mp3, lead, totalDur } of voiceMeta) {
    console.log(`  Compositing chapter [${ch.id}] (${totalDur.toFixed(1)}s)...`);
    const wav = path.join(TMP, `${ch.id}-audio.wav`);
    execFileSync("ffmpeg", [
      "-hide_banner", "-loglevel", "error",
      "-i", mp3,
      "-af", `adelay=${Math.round(lead * 1000)}|${Math.round(lead * 1000)},apad=whole_dur=${totalDur.toFixed(2)}`,
      "-ar", "48000", "-ac", "2", "-y", wav,
    ]);

    let vf = "";
    if (ch.titleCard) {
      const tc = ch.titleCard;
      vf = [
        "drawbox=x=0:y=0:w=1920:h=1080:color=0x111318@0.82:t=fill",
        "drawbox=x=120:y=170:w=1680:h=740:color=0x6ee29b@0.80:t=3",
        "drawbox=x=126:y=176:w=1668:h=728:color=0x161920@0.93:t=fill",
        `drawtext=fontfile=${FONT}:text='${escText(tc.headline)}':fontcolor=0x6ee29b:fontsize=112:x=(w-text_w)/2:y=290`,
        `drawtext=fontfile=${FONT}:text='${escText(tc.sub1)}':fontcolor=0xf3bc65:fontsize=30:x=(w-text_w)/2:y=465`,
        `drawtext=fontfile=${FONT}:text='${escText(tc.sub2)}':fontcolor=0xeef2f7:fontsize=23:x=(w-text_w)/2:y=560`,
        `drawtext=fontfile=${FONT}:text='${escText(tc.sub3)}':fontcolor=0x939fb3:fontsize=22:x=(w-text_w)/2:y=660`,
        `drawtext=fontfile=${FONT}:text='${escText(tc.url)}':fontcolor=0x6ee29b:fontsize=28:x=(w-text_w)/2:y=770`,
        `fade=t=in:st=0:d=0.4,fade=t=out:st=${(totalDur - 0.4).toFixed(2)}:d=0.4,format=yuv420p`,
      ].join(",");
    } else {
      vf = [
        "drawbox=x=0:y=960:w=1920:h=120:color=0x111318@0.93:t=fill",
        "drawbox=x=0:y=960:w=1920:h=3:color=0x6ee29b@0.92:t=fill",
        `drawtext=fontfile=${FONT}:text='${escText(ch.badge)}':fontcolor=0xf3bc65:fontsize=23:x=48:y=976`,
        `drawtext=fontfile=${FONT}:text='${escText(ch.title)}':fontcolor=0xeef2f7:fontsize=31:x=48:y=1016`,
        `fade=t=in:st=0:d=0.35,fade=t=out:st=${(totalDur - 0.35).toFixed(2)}:d=0.35,format=yuv420p`,
      ].join(",");
    }

    const segMp4 = path.join(TMP, `${ch.id}.mp4`);
    execFileSync("ffmpeg", [
      "-hide_banner", "-loglevel", "error",
      "-i", clipPaths[ch.clipKey],
      "-i", wav,
      "-t", totalDur.toFixed(2),
      "-vf", vf,
      "-c:v", "libx264", "-preset", "medium", "-crf", "20", "-r", "30", "-pix_fmt", "yuv420p",
      "-c:a", "aac", "-b:a", "192k", "-ar", "48000", "-ac", "2",
      "-shortest", "-y", segMp4,
    ]);
    segFiles.push(segMp4);
  }

  const listTxt = path.join(TMP, "concat.txt");
  fs.writeFileSync(listTxt, segFiles.map((f) => `file '${f.replace(/'/g, "'\\''")}'`).join("\n") + "\n");
  const rawJoin = path.join(TMP, "joined.mp4");
  execFileSync("ffmpeg", [
    "-hide_banner", "-loglevel", "error",
    "-f", "concat", "-safe", "0", "-i", listTxt,
    "-c", "copy", "-y", rawJoin,
  ]);

  const finalDur = getDuration(rawJoin);
  execFileSync("ffmpeg", [
    "-hide_banner", "-loglevel", "error",
    "-i", rawJoin,
    "-f", "lavfi", "-t", finalDur.toFixed(2),
    "-i", "aevalsrc=0.035*sin(2*PI*55.0*t)+0.022*sin(2*PI*82.41*t)+0.015*sin(2*PI*110.0*t)*(0.6+0.4*sin(2*PI*0.09*t)):s=48000:c=stereo",
    "-filter_complex",
    `[1:a]lowpass=f=240,volume=0.24,afade=t=in:st=0:d=2.0,afade=t=out:st=${Math.max(0, finalDur - 2.5).toFixed(2)}:d=2.5[bed];` +
    `[0:a][bed]amix=inputs=2:duration=first:normalize=0,loudnorm=I=-16:TP=-1.5:LRA=11[aout]`,
    "-map", "0:v", "-map", "[aout]",
    "-c:v", "copy", "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart",
    "-y", OUT_MP4,
  ]);

  let cursor = 0;
  console.log("\n=== YOUTUBE CHAPTERS ===");
  for (const { ch, totalDur } of voiceMeta) {
    const mm = String(Math.floor(cursor / 60)).padStart(2, "0");
    const ss = String(Math.floor(cursor % 60)).padStart(2, "0");
    const label = ch.titleCard ? ch.titleCard.headline : ch.badge.replace(/^CHAPTER \d+ \/\/ /, "");
    console.log(`${mm}:${ss} ${label}`);
    cursor += totalDur;
  }

  fs.rmSync(TMP, { recursive: true, force: true });
  const sizeMB = (fs.statSync(OUT_MP4).size / (1024 * 1024)).toFixed(2);
  console.log(`\n✓ Built blindsig HD Walkthrough: ${OUT_MP4} (${finalDur.toFixed(1)}s, ${sizeMB} MB)`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
