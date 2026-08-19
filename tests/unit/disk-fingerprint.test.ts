import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getDiskFingerprint } from '@electron/utils/disk-fingerprint';

describe('disk fingerprint', () => {
  const envKeys = [
    'CLAWX_DISK_FINGERPRINT_OVERRIDE',
    'OPENCLAW_SKIP_USB_CHECK',
    'CLAWX_SKIP_USB_CHECK',
    'CLAWX_SKIP_DISK_CHECK',
  ] as const;
  const originalEnv = Object.fromEntries(envKeys.map((key) => [key, process.env[key]])) as Record<(typeof envKeys)[number], string | undefined>;

  beforeEach(() => {
    for (const key of envKeys) {
      delete process.env[key];
    }
  });

  afterEach(() => {
    for (const key of envKeys) {
      const originalValue = originalEnv[key];
      if (originalValue === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = originalValue;
      }
    }
  });

  it('returns the override fingerprint when provided', async () => {
    process.env.CLAWX_DISK_FINGERPRINT_OVERRIDE = 'c'.repeat(64);

    const fingerprint = await getDiskFingerprint();

    expect(fingerprint.fingerprint).toBe('c'.repeat(64));
    expect(fingerprint.source).toBe('test');
  });

  it('returns a stable test fingerprint when disk checks are skipped', async () => {
    process.env.CLAWX_SKIP_DISK_CHECK = '1';

    const first = await getDiskFingerprint();
    const second = await getDiskFingerprint();

    expect(first.fingerprint).toBe(second.fingerprint);
    expect(first.source).toBe('test');
  });
});
