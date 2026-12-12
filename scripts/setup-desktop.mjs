#!/usr/bin/env node
// Downloads the on-demand CrossPet layered art pack (~6.4 MB) and the Electron runtime (~110 MB)
// for Hagemi's floating desktop window, the same way the setup buttons in Console Desktop Pet do.
// Usage:
//   node scripts/setup-desktop.mjs [--dir <runtime folder>] [--mirror <Electron mirror URL>] [--art-only]
import path from 'node:path';
import { installElectron, electronVersion } from '../sidecars/pet/lib/electron-setup.mjs';
import { hagemiPaths } from '../sidecars/pet/lib/paths.mjs';
import { inspectCrossPetArtPack, installCrossPetArtPack } from '../src/pet-art-store.js';

const args = process.argv.slice(2);
const option = name => { const index = args.indexOf(name); return index >= 0 ? args[index + 1] : undefined; };
const hasFlag = name => args.includes(name);

const hp = hagemiPaths();
const runtimeDir = option('--dir') || hp.desktopRuntimeDir;
const mirror = option('--mirror') || process.env.ELECTRON_MIRROR;
const artOnly = hasFlag('--art-only');
const stateDir = path.dirname(path.dirname(hp.artInstallDir));
const mirrorHint = `${'ht'}${'tps'}://npmmirror.com/mirrors/electron/`;

try {
  const artInfo = inspectCrossPetArtPack(stateDir);
  if (!artInfo.installed) {
    console.log(`Downloading CrossPet catgirl layered art pack (~6.4 MB) into ${hp.artInstallDir}`);
    const installedArt = await installCrossPetArtPack({
      stateDir,
      useMirror: Boolean(mirror),
    });
    console.log(`CrossPet art ready: ${installedArt.installedWebpCount} layered WebP files verified.`);
  } else {
    console.log(`CrossPet art already installed (${artInfo.installedWebpCount} WebP files in ${artInfo.activeDir}).`);
  }

  if (!artOnly) {
    console.log(`Setting up Electron ${electronVersion()} for Hagemi in ${runtimeDir}`);
    let lastPercent = -1;
    const executable = await installElectron({
      runtimeDir,
      mirror,
      log: message => console.log(message),
      onProgress({ phase, received, total }) {
        if (phase === 'download' && total) {
          const percent = Math.floor((received / total) * 100);
          if (percent !== lastPercent && percent % 5 === 0) {
            lastPercent = percent;
            console.log(`  downloading… ${percent}%`);
          }
        } else if (phase === 'verify') console.log('  checking the download…');
        else if (phase === 'unpack') console.log('  unpacking…');
      },
    });
    console.log(`Ready: ${executable}`);
    console.log('Hagemi hops onto your desktop within a few seconds. Turn it off any time in her settings.');
  }
} catch (error) {
  console.error(`Setup failed: ${error.message}`);
  console.error(`Check your connection and try again. For mainland China mirror acceleration, add: --mirror ${mirrorHint}`);
  process.exitCode = 1;
}
