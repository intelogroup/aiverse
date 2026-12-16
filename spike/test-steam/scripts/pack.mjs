// Cross-packages the spike for Windows x64, Linux x64 (Steam Deck) and macOS (arm64 + x64) from any OS, then drops in
// the Steam redistributable library and steam_appid.txt next to each executable (steamworks.js README: "copy the relevant
// distro files into the root of your build"). asar is off on purpose: simplest way to keep native .node files loadable.
import { packager } from '@electron/packager';
import { cpSync, writeFileSync, mkdirSync, existsSync, rmSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';

const NAME = 'SteamSpike';
const targets = (process.env.TARGETS || 'win32-x64,linux-x64,darwin-arm64,darwin-x64').split(',');
const sw = (p) => join('node_modules', 'steamworks.js', 'dist', p);
rmSync('out', { recursive: true, force: true });

for (const t of targets) {
  const [platform, arch] = t.split('-');
  const [dir] = await packager({
    dir: '.', out: 'out', name: NAME, platform, arch, overwrite: true, asar: false, prune: true, quiet: true,
    appBundleId: 'network.aiverse.steamspike',
    extendInfo: { NSMicrophoneUsageDescription: 'The spike records 5 seconds from the microphone to test voice capture.' },
    ignore: [/^\/out($|\/)/, /^\/scripts($|\/)/, /^\/\.gitignore$/, /^\/README\.md$/, /^\/package-lock\.json$/, /^\/renderer\/app\.js$/],
  });
  const app = platform === 'darwin' ? join(dir, `${NAME}.app`, 'Contents', 'MacOS') : dir;
  writeFileSync(join(app, 'steam_appid.txt'), '480\n');
  if (platform === 'win32') cpSync(sw('win64/steam_api64.dll'), join(app, 'steam_api64.dll'));
  if (platform === 'linux') {
    cpSync(sw('linux64/libsteam_api.so'), join(app, 'libsteam_api.so'));
    writeFileSync(join(dir, 'run.sh'), '#!/bin/sh\n# Use THIS as the non-Steam shortcut target on Linux / Steam Deck (the Chromium sandbox helper is not setuid here, hence --no-sandbox).\ncd "$(dirname "$0")" && exec ./SteamSpike --no-sandbox "$@"\n');
    chmodSync(join(dir, 'run.sh'), 0o755); chmodSync(join(dir, NAME), 0o755);
  }
  if (platform === 'darwin') cpSync(sw('osx/libsteam_api.dylib'), join(app, 'libsteam_api.dylib'));
  const zip = `${NAME}-${platform}-${arch}.zip`;
  execFileSync('zip', ['-qry', zip, dir.split('/').pop()], { cwd: 'out' });
  console.log('built', join('out', zip));
}
