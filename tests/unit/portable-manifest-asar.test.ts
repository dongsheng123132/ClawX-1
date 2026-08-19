import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

type ProcessWithNoAsar = NodeJS.Process & { noAsar?: boolean };

const tempDirs: string[] = [];
const originalNoAsar = (process as ProcessWithNoAsar).noAsar;

async function createTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  vi.resetModules();
  vi.doUnmock('node:fs');
  vi.doUnmock('node:fs/promises');
  vi.doUnmock('original-fs');

  const electronProcess = process as ProcessWithNoAsar;
  if (originalNoAsar === undefined) {
    delete electronProcess.noAsar;
  } else {
    electronProcess.noAsar = originalNoAsar;
  }
});

describe('portable manifest ASAR hashing', () => {
  it('temporarily disables ASAR path translation when hashing archive files', async () => {
    const actualFs = await vi.importActual<typeof import('node:fs')>('node:fs');
    const observedNoAsar: Array<boolean | undefined> = [];

    const mockedCreateReadStream = vi.fn((filePath: any, options?: any) => {
      if (typeof filePath === 'string' && /\.asar$/i.test(filePath)) {
        observedNoAsar.push((process as ProcessWithNoAsar).noAsar);
      }
      return actualFs.createReadStream(filePath, options);
    });

    const mockedExistsSync = vi.fn((filePath: any) => {
      if (typeof filePath === 'string' && /\.asar$/i.test(filePath)) {
        observedNoAsar.push((process as ProcessWithNoAsar).noAsar);
      }
      return actualFs.existsSync(filePath);
    });

    vi.doMock('node:fs', () => ({
      ...actualFs,
      createReadStream: mockedCreateReadStream,
      existsSync: mockedExistsSync,
      default: {
        ...actualFs,
        createReadStream: mockedCreateReadStream,
        existsSync: mockedExistsSync,
      },
    }));

    const { verifySha256 } = await import('@electron/utils/portable-manifest');
    const dir = await createTempDir('portable-asar-');
    const filePath = join(dir, 'resources', 'app.asar');
    const expectedHash = createHash('sha256').update('portable-asar').digest('hex');

    await mkdir(dirname(filePath), { recursive: true });
    await writeFile(filePath, 'portable-asar', 'utf8');

    expect(await verifySha256(filePath, expectedHash)).toBe(true);
    expect(observedNoAsar.length).toBeGreaterThanOrEqual(2);
    expect(observedNoAsar.every((value) => value === true)).toBe(true);
    expect((process as ProcessWithNoAsar).noAsar).toBe(originalNoAsar);
  });

  it('temporarily disables ASAR path translation when reading archive size', async () => {
    const { statFileSize } = await import('@electron/utils/portable-manifest');
    const dir = await createTempDir('portable-asar-size-');
    const filePath = join(dir, 'portable-update-staging', 'u-claw', 'resources', 'app.asar');
    const content = 'portable-asar-size';

    await mkdir(dirname(filePath), { recursive: true });
    await writeFile(filePath, content, 'utf8');

    expect(await statFileSize(filePath)).toBe(Buffer.byteLength(content));
    expect((process as ProcessWithNoAsar).noAsar).toBe(originalNoAsar);
  });

  it('temporarily disables ASAR path translation when opening archive write streams', async () => {
    const actualFs = await vi.importActual<typeof import('node:fs')>('node:fs');
    const observedNoAsar: Array<boolean | undefined> = [];

    const mockedCreateWriteStream = vi.fn((filePath: any, options?: any) => {
      if (typeof filePath === 'string' && /\.asar$/i.test(filePath)) {
        observedNoAsar.push((process as ProcessWithNoAsar).noAsar);
      }
      return actualFs.createWriteStream(filePath, options);
    });

    vi.doMock('node:fs', () => ({
      ...actualFs,
      createWriteStream: mockedCreateWriteStream,
      default: {
        ...actualFs,
        createWriteStream: mockedCreateWriteStream,
      },
    }));

    const { createWriteStreamArchiveAware } = await import('@electron/utils/portable-manifest');
    const dir = await createTempDir('portable-asar-write-');
    const filePath = join(dir, 'portable-update-staging', 'u-claw', 'resources', 'app.asar');

    await mkdir(dirname(filePath), { recursive: true });

    const { stream, restore } = createWriteStreamArchiveAware(filePath);
    await new Promise<void>((resolvePromise, reject) => {
      stream.end('portable-asar-write', (error) => {
        if (error) {
          reject(error);
          return;
        }
        restore();
        resolvePromise();
      });
    });

    expect(mockedCreateWriteStream).toHaveBeenCalledTimes(1);
    expect(observedNoAsar).toEqual([true]);
    expect((process as ProcessWithNoAsar).noAsar).toBe(originalNoAsar);
  });
});
