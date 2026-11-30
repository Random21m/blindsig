import { build } from 'esbuild';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { dnssecBrowser } from './tools/dnssec-esbuild.mjs';

const tmp = mkdtempSync(join(tmpdir(), 'blindsig-build-'));
try {
  // Preserve large media & pre-rendered PNG icons (never clobbering public/icons/icon.svg)
  const KEEP_FILES = ['blindsig-tour.mp4', 'youtube-thumbnail.png'];
  for (const name of KEEP_FILES) {
    if (existsSync(`docs/${name}`)) cpSync(`docs/${name}`, join(tmp, name));
  }
  const pngStash = join(tmp, 'icon-pngs');
  mkdirSync(pngStash, { recursive: true });
  if (existsSync('docs/icons')) {
    for (const f of readdirSync('docs/icons')) {
      if (f.endsWith('.png')) cpSync(`docs/icons/${f}`, join(pngStash, f));
    }
  }

  rmSync('docs', { recursive: true, force: true });
  mkdirSync('docs/icons', { recursive: true });
  // Restore pre-rendered PNGs before copying public/ so updated public/ files always win
  for (const f of readdirSync(pngStash)) cpSync(join(pngStash, f), `docs/icons/${f}`);
  cpSync('public', 'docs', { recursive: true });
  for (const name of KEEP_FILES) {
    if (existsSync(join(tmp, name))) cpSync(join(tmp, name), `docs/${name}`);
  }

  // self-hosted fonts: no request to Google on page load
  mkdirSync('docs/fonts/files', { recursive: true });
  const faces = [['inter', [400, 500, 600]], ['jetbrains-mono', [300, 400, 500, 600]]];
  let css = '';
  for (const [pkg, weights] of faces) for (const w of weights) {
    const src = readFileSync(`node_modules/@fontsource/${pkg}/${w}.css`, 'utf8').replace(/, url\(\.\/files\/[^)]+\.woff\) format\('woff'\)/g, '');
    for (const f of src.matchAll(/url\(\.\/files\/([^)]+\.woff2)\)/g)) cpSync(`node_modules/@fontsource/${pkg}/files/${f[1]}`, `docs/fonts/files/${f[1]}`);
    css += src.replace(/url\(\.\/files\//g, 'url(files/');
  }
  writeFileSync('docs/fonts/fonts.css', css);
  // debug console, served from this site instead of a CDN, loaded only when switched on
  mkdirSync('docs/vendor', { recursive: true });
  cpSync('node_modules/eruda/eruda.js', 'docs/vendor/eruda.js');

  await build({
    entryPoints: ['src/main.js'],
    bundle: true,
    minify: true,
    format: 'esm',
    target: ['es2022', 'safari16'],
    outfile: 'docs/app.js',
    legalComments: 'eof',
  });

  // BIP-353 names (₿user@domain): DNSSEC checking, loaded only when a name is looked up.
  await build({
    entryPoints: ['src/bip353.js'],
    bundle: true,
    minify: true,
    format: 'esm',
    target: ['es2022', 'safari16'],
    outfile: 'docs/bip353.js',
    legalComments: 'eof',
    plugins: [dnssecBrowser('src/dnssec-shim.js')],
  });

  const id = Date.now().toString(36);
  writeFileSync('docs/sw.js', readFileSync('docs/sw.js', 'utf8').replace('__BUILD__', id));
  // what the live site is running, so the app can tell when it's behind (Settings → About)
  const ver = readFileSync('src/store.js', 'utf8').match(/VERSION = '([^']+)'/)[1];
  writeFileSync('docs/version.json', JSON.stringify({ version: ver, build: id }));

  const svg = 'public/icons/icon.svg';
  let hasRsvg = false;
  try { execFileSync('rsvg-convert', ['--version'], { stdio: 'ignore' }); hasRsvg = true; } catch {}
  if (hasRsvg) {
    const r = (size, out, src = svg) => execFileSync('rsvg-convert', ['-w', String(size), '-h', String(size), src, '-o', `docs/icons/${out}`]);
    r(192, 'icon-192.png');
    r(512, 'icon-512.png');

    // maskable: square background, art scaled into the safe zone
    const maskSvg = join(tmp, 'maskable.svg');
    const m = readFileSync(svg, 'utf8')
      .replace('<rect width="512" height="512" rx="96" fill="#161512"/>', '<rect width="512" height="512" fill="#161512"/><g transform="translate(51 51) scale(.8)">')
      .replace('</svg>', '</g></svg>');
    writeFileSync(maskSvg, m);
    r(512, 'maskable-512.png', maskSvg);
    // iPhone icon: same art on a full square (iOS adds its own rounded corners; transparent corners turn black)
    const appleSvg = join(tmp, 'apple.svg');
    writeFileSync(appleSvg, readFileSync(svg, 'utf8').replace('<rect width="512" height="512" rx="96" fill="#161512"/>', '<rect width="512" height="512" fill="#161512"/>'));
    r(180, 'apple-touch-icon.png', appleSvg);
  } else {
    console.log('rsvg-convert not installed — keeping preserved docs/icons/*.png');
  }
  console.log('built', id);
  writeFileSync('docs/.nojekyll', '');
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
