import { createHash } from 'node:crypto';
import { access, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { generatePortableManifestBundle } from '../../scripts/generate-portable-manifest-lib.mjs';

const tempDirs: string[] = [];

async function createTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function expectMissing(path: string): Promise<void> {
  await expect(access(path)).rejects.toThrow();
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('generate-portable-manifest script', () => {
  it('publishes app.asar under a non-.asar download URL while keeping the final install path', async () => {
    const repoRoot = await createTempDir('portable-manifest-project-');
    const sourceRoot = join(repoRoot, 'release', 'win-unpacked');
    const resourcesDir = join(sourceRoot, 'resources');
    const openClawDir = join(resourcesDir, 'openclaw');
    const appAsarContent = 'fake asar payload';
    const appExeContent = 'fake exe payload';

    await mkdir(openClawDir, { recursive: true });
    await writeFile(join(repoRoot, 'package.json'), JSON.stringify({ version: '4.1.7' }), 'utf8');
    await writeFile(join(sourceRoot, 'U-Claw.exe'), appExeContent, 'utf8');
    await writeFile(join(resourcesDir, 'app.asar'), appAsarContent, 'utf8');
    await writeFile(join(openClawDir, 'package.json'), JSON.stringify({ version: '2026.4.23' }), 'utf8');
    await writeFile(join(openClawDir, 'openclaw.mjs'), 'export {};\n', 'utf8');

    const result = await generatePortableManifestBundle({ repoRoot });
    const outputRoot = join(repoRoot, 'release', 'windows-portable', 'latest');
    const manifest = JSON.parse(await readFile(join(outputRoot, 'clawx-manifest.json'), 'utf8')) as {
      files: Array<{ path: string; url: string; sha256: string; size: number }>;
    };
    const asarEntry = manifest.files.find((file) => file.path === 'resources/app.asar');
    const exeEntry = manifest.files.find((file) => file.path === 'U-Claw.exe');

    expect(result.outputRoot).toBe(outputRoot);
    expect(exeEntry?.url).toBe('u-claw/U-Claw.exe');
    expect(asarEntry).toMatchObject({
      path: 'resources/app.asar',
      url: 'u-claw/resources/app.asar.download',
      sha256: createHash('sha256').update(appAsarContent).digest('hex'),
      size: Buffer.byteLength(appAsarContent),
    });
    await expect(readFile(join(outputRoot, 'u-claw', 'resources', 'app.asar.download'), 'utf8')).resolves.toBe(appAsarContent);
    await expectMissing(join(outputRoot, 'u-claw', 'resources', 'app.asar'));
  });
});
