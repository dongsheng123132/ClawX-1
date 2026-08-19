import { describe, expect, it } from 'vitest';
import { getUclawDeviceFingerprint } from '@electron/utils/uclaw-device-fingerprint';

describe('U-Claw device fingerprint', () => {
  it('uses the USB fingerprint when it can be read', async () => {
    const fingerprint = await getUclawDeviceFingerprint({
      platform: 'win32',
      usbReader: async () => ({
        model: 'USB Stick',
        serialNumber: 'USB123',
        pnpDeviceId: 'USBSTOR\\DISK',
        fingerprint: 'a'.repeat(64),
      }),
      diskReader: async () => {
        throw new Error('disk should not be read');
      },
    });

    expect(fingerprint).toMatchObject({
      fingerprint: 'a'.repeat(64),
      source: 'usb',
      model: 'USB Stick',
    });
  });

  it('falls back to the system disk fingerprint when USB probing fails', async () => {
    const fingerprint = await getUclawDeviceFingerprint({
      platform: 'win32',
      usbReader: async () => {
        throw new Error('No USB disk found');
      },
      diskReader: async () => ({
        diskModel: 'System SSD',
        diskSerial: 'SSD123',
        diskBusType: 'NVMe',
        boardSerial: 'BOARD123',
        fingerprint: 'b'.repeat(64),
        source: 'physical-disk',
      }),
    });

    expect(fingerprint).toMatchObject({
      fingerprint: 'b'.repeat(64),
      source: 'disk',
      model: 'System SSD',
      serialNumber: 'SSD123',
      pnpDeviceId: 'DISK:NVMe:BOARD123',
    });
  });
});
