import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { dirname, parse, resolve } from 'node:path';
import { promisify } from 'node:util';
import { app } from 'electron';
import { getDiskFingerprint, type DiskFingerprint } from './disk-fingerprint';

/** exe 所在目录。便携模式下即 U 盘上的应用目录。 */
function getAppRoot(): string {
  try {
    return dirname(app?.getPath?.('exe') ?? process.execPath);
  } catch {
    return dirname(process.execPath);
  }
}

const execFileAsync = promisify(execFile);
const TEST_FINGERPRINT_SOURCE = 'TEST:DEVELOPMENT_FIXED_FINGERPRINT';
const POWERSHELL_CANDIDATES = [
  'powershell.exe',
  'powershell',
  'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
  'C:\\Windows\\Sysnative\\WindowsPowerShell\\v1.0\\powershell.exe',
  'pwsh.exe',
] as const;

export interface UsbFingerprint {
  model: string;
  serialNumber: string;
  pnpDeviceId: string;
  fingerprint: string;
}

export interface UclawDeviceFingerprint extends UsbFingerprint {
  source: 'usb' | 'disk' | 'test';
}

interface DiskInfo {
  Model?: string | null;
  SerialNumber?: string | null;
  PNPDeviceID?: string | null;
}

interface UclawDeviceFingerprintOptions {
  platform?: NodeJS.Platform;
  usbReader?: () => Promise<UsbFingerprint>;
  diskReader?: () => Promise<DiskFingerprint>;
}

async function runPowerShell(script: string): Promise<string> {
  const wrappedScript = `$OutputEncoding = [Console]::OutputEncoding = [System.Text.Encoding]::UTF8; ${script}`;
  let lastError: Error | null = null;

  for (const candidate of POWERSHELL_CANDIDATES) {
    try {
      const { stdout } = await execFileAsync(candidate, ['-NoProfile', '-Command', wrappedScript], {
        windowsHide: true,
        encoding: 'utf8',
        maxBuffer: 1024 * 1024,
      });
      return stdout;
    } catch (error) {
      const normalized = error as NodeJS.ErrnoException;
      if (normalized.code === 'ENOENT') continue;
      lastError = normalized;
    }
  }

  throw lastError ?? new Error('PowerShell is not available on this system.');
}

function normalizeDiskList(rawJson: string): DiskInfo[] {
  const trimmed = rawJson.trim();
  if (!trimmed) {
    throw new Error('No disk information was returned by PowerShell.');
  }

  const parsed = JSON.parse(trimmed) as DiskInfo | DiskInfo[];
  return Array.isArray(parsed) ? parsed : [parsed];
}

function createFingerprint(model: string, serialNumber: string, pnpDeviceId: string): UsbFingerprint {
  const normalizedSerial = serialNumber.trim().replace(/[\s.]+$/g, '').toUpperCase();
  const normalizedPnp = pnpDeviceId.trim().toUpperCase();
  const fingerprint = createHash('sha256')
    .update(`${model.trim()}|${normalizedSerial}|${normalizedPnp}`)
    .digest('hex');
  return {
    model: model.trim(),
    serialNumber: normalizedSerial,
    pnpDeviceId: normalizedPnp,
    fingerprint,
  };
}

function createTestFingerprint(): UclawDeviceFingerprint {
  return {
    model: 'Development Environment',
    serialNumber: 'N/A',
    pnpDeviceId: 'N/A',
    fingerprint: createHash('sha256').update(TEST_FINGERPRINT_SOURCE).digest('hex'),
    source: 'test',
  };
}

function getWindowsDriveId(appRoot: string): string {
  const parsed = parse(resolve(appRoot));
  const match = parsed.root.match(/^([a-zA-Z]:)[\\/]*$/);
  if (!match) {
    throw new Error(`Unsupported Windows drive root: ${parsed.root}`);
  }
  return match[1];
}

export async function getPortableUsbFingerprint(): Promise<UsbFingerprint> {
  const appRoot = getAppRoot();
  const driveLetter = getWindowsDriveId(appRoot);
  const driveMappingScript = [
    `$p = Get-WmiObject -Query "ASSOCIATORS OF {Win32_LogicalDisk.DeviceID='${driveLetter}'} WHERE AssocClass=Win32_LogicalDiskToPartition"`,
    '$p0 = if ($p -is [System.Array]) { $p[0] } else { $p }',
    '$d = if ($p0) { Get-WmiObject -Query "ASSOCIATORS OF {Win32_DiskPartition.DeviceID=\'$($p0.DeviceID)\'} WHERE AssocClass=Win32_DiskDriveToDiskPartition" } else { $null }',
    '$d0 = if ($d -is [System.Array]) { $d[0] } else { $d }',
    "if ($d0) { $d0.PNPDeviceID } else { '' }",
  ].join('; ');

  let targetPnpId = '';
  try {
    targetPnpId = (await runPowerShell(driveMappingScript)).trim().toUpperCase();
  } catch {
    targetPnpId = '';
  }

  const rawDiskJson = await runPowerShell(
    'Get-WmiObject Win32_DiskDrive | Select-Object Model, SerialNumber, PNPDeviceID | ConvertTo-Json -Compress',
  );
  const disks = normalizeDiskList(rawDiskJson);
  if (disks.length === 0) {
    throw new Error('No physical disks were detected.');
  }

  const exactMatch = targetPnpId
    ? disks.find((disk) => (disk.PNPDeviceID ?? '').toUpperCase() === targetPnpId)
    : undefined;
  const usbFallback = exactMatch ?? disks.find((disk) => {
    const pnp = (disk.PNPDeviceID ?? '').toUpperCase();
    return pnp.includes('USB') || pnp.includes('USBSTOR');
  });

  if (!usbFallback) {
    throw new Error(`No USB disk matching drive ${driveLetter} was found.`);
  }

  return createFingerprint(
    usbFallback.Model?.trim() || 'Unknown',
    usbFallback.SerialNumber?.trim() || 'Unknown',
    usbFallback.PNPDeviceID?.trim() || 'Unknown',
  );
}

function diskToDeviceFingerprint(disk: DiskFingerprint): UclawDeviceFingerprint {
  return {
    model: disk.diskModel,
    serialNumber: disk.diskSerial,
    pnpDeviceId: `DISK:${disk.diskBusType}:${disk.boardSerial}`,
    fingerprint: disk.fingerprint,
    source: disk.source === 'test' ? 'test' : 'disk',
  };
}

export async function getUclawDeviceFingerprint(
  options: UclawDeviceFingerprintOptions = {},
): Promise<UclawDeviceFingerprint> {
  if (process.env.OPENCLAW_SKIP_USB_CHECK === '1' || process.env.CLAWX_SKIP_USB_CHECK === '1') {
    return createTestFingerprint();
  }

  const platform = options.platform ?? process.platform;
  const usbReader = options.usbReader ?? getPortableUsbFingerprint;
  const diskReader = options.diskReader ?? getDiskFingerprint;

  if (platform === 'win32') {
    try {
      return { ...(await usbReader()), source: 'usb' };
    } catch {
      // Fall through to disk identity. U-Claw should still work on internal disks
      // and on USB devices whose controller hides USB serial metadata.
    }
  }

  return diskToDeviceFingerprint(await diskReader());
}
