// Builds Chrome/Edge/Brave and Firefox MV3 bundles into dist/ and zips them into release/.
import { build } from 'esbuild';
import { cpSync, mkdirSync, rmSync, readFileSync, writeFileSync, existsSync, statSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { zipDirectory } from './zip.mjs';

const root = resolve(new URL('..', import.meta.url).pathname);
const dist = join(root, 'dist');
const release = join(root, 'release');

rmSync(dist, { recursive: true, force: true });
mkdirSync(release, { recursive: true });

// Icons
execFileSync(process.execPath, [join(root, 'scripts/make-icons.mjs')], { stdio: 'inherit' });

const targets = ['chrome', 'firefox'];
for (const target of targets) {
  const out = join(dist, target);
  mkdirSync(join(out, 'icons'), { recursive: true });
  await build({
    entryPoints: [join(root, 'src/popup/popup.ts')],
    bundle: true,
    outfile: join(out, 'popup.js'),
    format: 'esm',
    target: ['chrome110', 'firefox115'],
    minify: false,
    sourcemap: false,
    logLevel: 'warning',
  });
  await build({
    entryPoints: [join(root, 'src/content/content.ts')],
    bundle: true,
    outfile: join(out, 'content.js'),
    format: 'iife',
    target: ['chrome110', 'firefox115'],
    minify: false,
    sourcemap: false,
    logLevel: 'warning',
  });
  cpSync(join(root, 'src/popup/popup.html'), join(out, 'popup.html'));
  cpSync(join(root, 'src/popup/popup.css'), join(out, 'popup.css'));
  for (const s of [16, 32, 48, 128]) cpSync(join(root, `icons/icon-${s}.png`), join(out, `icons/icon-${s}.png`));
  cpSync(join(root, `manifests/${target}.json`), join(out, 'manifest.json'));

  // Validate manifest references exist
  const manifest = JSON.parse(readFileSync(join(out, 'manifest.json'), 'utf8'));
  const refs = [
    manifest.action?.default_popup,
    ...Object.values(manifest.icons ?? {}),
    ...Object.values(manifest.action?.default_icon ?? {}),
    ...(manifest.content_scripts ?? []).flatMap((c) => [...(c.js ?? []), ...(c.css ?? [])]),
  ].filter(Boolean);
  for (const r of refs) if (!existsSync(join(out, r))) throw new Error(`${target}: manifest references missing file ${r}`);
  if (!existsSync(join(out, 'popup.js'))) throw new Error('popup.js missing');

  const zipPath = join(release, `garmin-zwift-patcher-${target}.zip`);
  rmSync(zipPath, { force: true });
  zipDirectory(out, zipPath);
  console.log(`${target}: ${zipPath} (${statSync(zipPath).size} bytes), files: ${readdirSync(out).join(', ')}`);
}
