import { build } from 'esbuild';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync, rmSync, renameSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { dnssecBrowser } from './tools/dnssec-esbuild.mjs';

// always work from the repo root, wherever the build is started from
process.chdir(import.meta.dirname);

const OUT = 'docs';
const STAGE = '.docs-build'; // everything is built here and only swapped into docs/ once it's complete
const OLD = '.docs-old';
const KEEP_FILES = ['blindsig-tour.mp4', 'youtube-thumbnail.png']; // large media, not rebuilt here
const ICONS = ['icon-192.png', 'icon-512.png', 'maskable-512.png', 'apple-touch-icon.png'];
const SVG = 'public/icons/icon.svg';
const BG_RECT = '<rect width="512" height="512" rx="96" fill="#161512"/>';

const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
const fail = (msg) => { throw new Error(`build failed: ${msg}`); };
const st = (p) => join(STAGE, p);
const ensureDir = (p) => mkdirSync(p, { recursive: true });

// sha256 over every file's path and bytes, in sorted order: same sources, same id
function treeHash(dir) {
  const h = createHash('sha256');
  const walk = (d, rel) => {
    for (const name of readdirSync(d).sort()) {
      const p = join(d, name), r = rel ? `${rel}/${name}` : name;
      if (statSync(p).isDirectory()) walk(p, r);
      else { h.update(r + '\0'); h.update(readFileSync(p)); h.update('\0'); }
    }
  };
  walk(dir, '');
  return h.digest('hex').slice(0, 12);
}

function hasCommand(cmd) {
  try { execFileSync(cmd, ['--version'], { stdio: 'ignore' }); return true; } catch { return false; }
}

rmSync(STAGE, { recursive: true, force: true });
mkdirSync(STAGE);
const work = mkdtempSync(join(tmpdir(), 'blindsig-build-'));
try {
  // 1. media and PNG icons from the last build (kept as they are unless rebuilt below)
  for (const name of KEEP_FILES) {
    if (existsSync(join(OUT, name))) cpSync(join(OUT, name), st(name));
    else console.warn(`warning: ${OUT}/${name} not found, so the site will not have it`);
  }

  // 2. static files from public/ (these always win over anything kept from the last build)
  cpSync('public', STAGE, { recursive: true });
  if (existsSync(join(OUT, 'icons'))) {
    for (const f of readdirSync(join(OUT, 'icons'))) {
      if (f.endsWith('.png') && !existsSync(st(`icons/${f}`))) {
        ensureDir(st('icons'));
        cpSync(join(OUT, 'icons', f), st(`icons/${f}`));
      }
    }
  }

  // 3. self-hosted fonts: no request to Google on page load
  ensureDir(st('fonts/files'));
  const faces = [['inter', [400, 500, 600]], ['jetbrains-mono', [300, 400, 500, 600]]];
  let css = '';
  for (const [pkgName, weights] of faces) for (const w of weights) {
    const src = readFileSync(`node_modules/@fontsource/${pkgName}/${w}.css`, 'utf8').replace(/, url\(\.\/files\/[^)]+\.woff\) format\('woff'\)/g, '');
    for (const f of src.matchAll(/url\(\.\/files\/([^)]+\.woff2)\)/g)) cpSync(`node_modules/@fontsource/${pkgName}/files/${f[1]}`, st(`fonts/files/${f[1]}`));
    css += src.replace(/url\(\.\/files\//g, 'url(files/');
  }
  if (!css) fail('no font CSS was produced');
  writeFileSync(st('fonts/fonts.css'), css);

  // 4. debug console, served from this site instead of a CDN, loaded only when switched on
  ensureDir(st('vendor'));
  cpSync('node_modules/eruda/eruda.js', st('vendor/eruda.js'));

  // 5. JavaScript bundles
  await build({
    entryPoints: ['src/main.js'],
    bundle: true,
    minify: true,
    format: 'esm',
    target: ['es2022', 'safari16'],
    outfile: st('app.js'),
    legalComments: 'eof',
  });

  // BIP-353 names (₿user@domain): DNSSEC checking, loaded only when a name is looked up.
  await build({
    entryPoints: ['src/bip353.js'],
    bundle: true,
    minify: true,
    format: 'esm',
    target: ['es2022', 'safari16'],
    outfile: st('bip353.js'),
    legalComments: 'eof',
    plugins: [dnssecBrowser('src/dnssec-shim.js')],
  });

  // 6. icons
  const svgText = readFileSync(SVG, 'utf8');
  // PNG icons are regenerated only on request (npm run icons), so the output never depends on
  // whether or which rsvg-convert happens to be installed (CI compares docs/ byte for byte).
  if (process.env.REGEN_ICONS === '1' && !hasCommand('rsvg-convert')) fail('REGEN_ICONS=1 needs rsvg-convert');
  if (process.env.REGEN_ICONS === '1') {
    ensureDir(st('icons'));
    const r = (size, out, src = SVG) => execFileSync('rsvg-convert', ['-w', String(size), '-h', String(size), src, '-o', st(`icons/${out}`)]);
    r(192, 'icon-192.png');
    r(512, 'icon-512.png');

    // maskable: square background, art scaled into the safe zone
    if (!svgText.includes(BG_RECT)) fail(`${SVG} no longer has the background rect that the maskable and Apple icons are made from`);
    const maskSvg = join(work, 'maskable.svg');
    writeFileSync(maskSvg, svgText
      .replace(BG_RECT, '<rect width="512" height="512" fill="#161512"/><g transform="translate(51 51) scale(.8)">')
      .replace('</svg>', '</g></svg>'));
    r(512, 'maskable-512.png', maskSvg);
    // iPhone icon: same art on a full square (iOS adds its own rounded corners; transparent corners turn black)
    const appleSvg = join(work, 'apple.svg');
    writeFileSync(appleSvg, svgText.replace(BG_RECT, '<rect width="512" height="512" fill="#161512"/>'));
    r(180, 'apple-touch-icon.png', appleSvg);
  } else {
    console.log('keeping the committed PNG icons (npm run icons regenerates them)');
  }
  for (const f of ICONS) if (!existsSync(st(`icons/${f}`))) fail(`icons/${f} is missing (run npm run icons with rsvg-convert installed)`);

  // 7. version, checked against package.json so the two can't drift apart
  const storeSrc = readFileSync('src/store.js', 'utf8');
  const vm = storeSrc.match(/^export const VERSION = '(\d+\.\d+\.\d+)';/m);
  if (!vm) fail("src/store.js has no `export const VERSION = 'x.y.z';` line");
  const ver = vm[1];
  if (ver !== pkg.version) fail(`src/store.js VERSION is ${ver} but package.json is ${pkg.version}`);
  if (!readFileSync('README.md', 'utf8').includes(`badge/version-${ver}-`)) fail(`README.md version badge is not ${ver}`);
  // PNG icons are carried over from the last build: anything else in icons/ is a stale leftover
  for (const f of readdirSync(st('icons'))) if (f.endsWith('.png') && !ICONS.includes(f)) fail(`icons/${f} is not in the ICONS list (stale file?)`);

  // 8. service worker build id. It's a hash of the built files, so unchanged sources give
  //    byte-identical output, and any change gets a new cache name. Only the id goes in
  //    version.json; the page itself doesn't use it.
  writeFileSync(st('.nojekyll'), '');
  const swPath = st('sw.js');
  const swTemplate = readFileSync(swPath, 'utf8');
  if (swTemplate.split('__BUILD__').length !== 2) fail('public/sw.js must contain __BUILD__ exactly once');
  if (swTemplate.split('__LAZY__').length !== 2) fail('public/sw.js must contain __LAZY__ exactly once');
  // files the worker precaches besides its fixed shell: every language file and the Latin fonts
  const lazy = [
    ...readdirSync(st('i18n')).filter((f) => f.endsWith('.json')).sort().map((f) => `./i18n/${f}`),
    ...readdirSync(st('fonts/files')).filter((f) => /-latin-\d+-normal\.woff2$/.test(f)).sort().map((f) => `./fonts/files/${f}`),
  ];
  const shellList = (swTemplate.match(/const SHELL = (\[[^\]]*\])/) || [])[1];
  if (!shellList) fail('public/sw.js has no SHELL list');
  // the worker's whole install is all-or-nothing, so one missing file would stop every update
  for (const u of [...JSON.parse(shellList.replace(/'/g, '"')), ...lazy]) {
    const rel = u.replace(/^\.\//, '');
    if (rel && !existsSync(st(rel))) fail(`public/sw.js precaches ${u} but the build did not produce it`);
  }
  const swDone = swTemplate.replace('__LAZY__', JSON.stringify(lazy));
  const id = treeHash(STAGE);
  writeFileSync(swPath, swDone.replace('__BUILD__', id));
  // what the live site is running, so the app can tell when it's behind (Settings → About)
  writeFileSync(st('version.json'), JSON.stringify({ version: ver, build: id }));

  // 9. everything the site needs must be there before docs/ is touched
  for (const f of ['index.html', 'app.js', 'bip353.js', 'sw.js', 'version.json', 'fonts/fonts.css', 'vendor/eruda.js', '.nojekyll']) {
    if (!existsSync(st(f))) fail(`${f} was not produced`);
  }

  // 10. swap in. docs/ is replaced only here, so a failed build leaves the last good copy alone.
  rmSync(OLD, { recursive: true, force: true });
  if (existsSync(OUT)) renameSync(OUT, OLD);
  try {
    renameSync(STAGE, OUT);
  } catch (err) {
    if (existsSync(OLD)) renameSync(OLD, OUT);
    throw err;
  }
  rmSync(OLD, { recursive: true, force: true });
  console.log('built', id);
} finally {
  rmSync(work, { recursive: true, force: true });
  rmSync(STAGE, { recursive: true, force: true });
}
