#!/usr/bin/env node
/**
 * publish-portable-update.mjs
 *
 * One-shot publisher for ClawX portable auto-update channel.
 *
 * Generates `release/windows-portable/latest/` from the current
 * `release/win-unpacked/` build, then uploads the 5 files to Aliyun OSS.
 * The app.asar payload is published as app.asar.download so old portable
 * clients do not trip Electron's ASAR integrity checks while downloading.
 *
 * Upload target:
 * `oss://u-claw/u-claw/windows-portable/latest/` so any installed customer
 * with auto-update enabled (or who clicks 设置 → 检查更新) sees the new
 * version on their next check.
 *
 * Prereqs:
 *   1. Built artifacts must exist under `release/win-unpacked/` (run
 *      `pnpm package:win:portable` first).
 *   2. `aliyun` CLI installed and `~/.ossutilconfig` populated with valid
 *      AccessKey credentials for the `u-claw` bucket.
 *   3. Windows: must run from a shell where `tar` resolves to the system
 *      `bsdtar` at `C:\Windows\System32\tar.exe`. Git-bash's `/usr/bin/tar`
 *      mangles Windows paths; the script prepends `C:\Windows\System32` to
 *      PATH for its child processes to ensure the right one is picked.
 *
 * Usage:
 *   node scripts/publish-portable-update.mjs
 *   node scripts/publish-portable-update.mjs --dry-run     # generate manifest, skip upload
 *   node scripts/publish-portable-update.mjs --skip-build  # use existing release/windows-portable/latest/
 */

import { spawn } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir, platform } from 'node:os';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const repoRoot = resolve(__dirname, '..');
const winUnpackedDir = join(repoRoot, 'release', 'win-unpacked');
const manifestRoot = join(repoRoot, 'release', 'windows-portable', 'latest');

const dryRun = process.argv.includes('--dry-run');
const skipBuild = process.argv.includes('--skip-build');

const aliyunConfigPath = join(homedir(), '.aliyun', 'config.json');
const OSS_REGION = 'cn-shenzhen';
const OSS_ENDPOINT = 'oss-cn-shenzhen.aliyuncs.com';

function readAliyunCredentials() {
  const config = JSON.parse(readFileSync(aliyunConfigPath, 'utf8'));
  const profile = (config.profiles ?? []).find((p) => p.name === (config.current ?? 'default')) ?? config.profiles?.[0];
  if (!profile?.access_key_id || !profile?.access_key_secret) {
    fail('No usable access key in ~/.aliyun/config.json');
  }
  return { id: profile.access_key_id, secret: profile.access_key_secret };
}

const OSS_PREFIX = 'oss://u-claw-updates/windows-portable/latest';
const PUBLIC_URL_PREFIX = 'https://u-claw-updates.oss-cn-shenzhen.aliyuncs.com/windows-portable/latest';

const FILES_TO_UPLOAD = [
  ['clawx-manifest.json', 'clawx-manifest.json'],
  ['openclaw-manifest.json', 'openclaw-manifest.json'],
  ['u-claw/resources/app.asar.download', 'u-claw/resources/app.asar.download'],
  ['u-claw/U-Claw.exe', 'u-claw/U-Claw.exe'],
  ['openclaw/openclaw.tar.gz', 'openclaw/openclaw.tar.gz'],
];

function step(label) {
  console.log(`\n==== ${label} ====`);
}

function fail(msg) {
  console.error(`\n[publish] ✗ ${msg}`);
  process.exit(1);
}

function exec(cmd, args, opts = {}) {
  return new Promise((res, rej) => {
    const child = spawn(cmd, args, {
      stdio: 'inherit',
      shell: false,
      ...opts,
      env: {
        ...process.env,
        ...(platform() === 'win32' ? { PATH: `C:\\Windows\\System32;${process.env.PATH ?? ''}` } : {}),
        ...(opts.env ?? {}),
      },
    });
    child.on('error', rej);
    child.on('exit', (code) => {
      if (code === 0) res();
      else rej(new Error(`${cmd} ${args.join(' ')} exited with code ${code}`));
    });
  });
}

async function main() {
  if (!existsSync(winUnpackedDir)) {
    fail(`release/win-unpacked/ not found. Run pnpm package:win:portable first.`);
  }
  if (!existsSync(aliyunConfigPath)) {
    fail(`~/.aliyun/config.json not found. Cannot authenticate to Aliyun OSS.`);
  }

  // ---- 1. Generate manifest ----
  if (!skipBuild) {
    step('1/3 Generate portable update manifest');
    await exec('node', [join(repoRoot, 'scripts', 'generate-portable-manifest.mjs')]);
  } else {
    step('1/3 Skipping manifest generation (--skip-build)');
  }

  if (!existsSync(manifestRoot)) {
    fail(`Manifest output dir missing: ${manifestRoot}`);
  }
  const clawxManifest = join(manifestRoot, 'clawx-manifest.json');
  if (!existsSync(clawxManifest)) {
    fail(`clawx-manifest.json not generated.`);
  }
  const manifestData = JSON.parse(readFileSync(clawxManifest, 'utf8'));
  console.log(`[publish] Manifest version: ${manifestData.version}`);
  console.log(`[publish] Channel: ${manifestData.channel}`);
  console.log(`[publish] Release date: ${manifestData.releaseDate}`);
  for (const f of manifestData.files ?? []) {
    console.log(`[publish]   - ${f.path}: ${f.size} bytes (sha256: ${f.sha256.slice(0, 12)}...)`);
  }

  // ---- 2. Verify all 5 files exist locally ----
  step('2/3 Verify local artifacts');
  for (const [localRel] of FILES_TO_UPLOAD) {
    const p = join(manifestRoot, localRel);
    if (!existsSync(p)) {
      fail(`Local artifact missing: ${p}`);
    }
    const stats = statSync(p);
    console.log(`[publish]   ${localRel}: ${stats.size} bytes`);
  }

  // ---- 3. Upload ----
  if (dryRun) {
    step('3/3 Dry run: skipping upload');
    console.log(`[publish] Would upload to ${OSS_PREFIX}`);
    return;
  }

  step('3/3 Upload to Aliyun OSS (bucket u-claw-updates, region cn-shenzhen)');
  const creds = readAliyunCredentials();
  const ossutilBin = join(homedir(), 'bin', platform() === 'win32' ? 'ossutil.exe' : 'ossutil');
  for (const [localRel, ossRel] of FILES_TO_UPLOAD) {
    const local = join(manifestRoot, localRel);
    const ossPath = `${OSS_PREFIX}/${ossRel}`;
    console.log(`[publish] Uploading ${localRel} -> ${ossPath}`);
    await exec(ossutilBin, [
      'cp', local, ossPath,
      '--region', OSS_REGION,
      '--endpoint', OSS_ENDPOINT,
      '--force',
    ], {
      env: {
        OSS_ACCESS_KEY_ID: creds.id,
        OSS_ACCESS_KEY_SECRET: creds.secret,
      },
    });
  }

  console.log(`\n[publish] ✓ Done. Customers with auto-update enabled (or anyone clicking 设置 → 更新 → 检查更新) will now see v${manifestData.version}.`);
  console.log(`[publish] Public manifest: ${PUBLIC_URL_PREFIX}/clawx-manifest.json`);
}

main().catch((err) => fail(err.message));
