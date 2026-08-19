import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const POWERSHELL_CANDIDATES = [
  'powershell.exe',
  'powershell',
  'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
  'C:\\Windows\\Sysnative\\WindowsPowerShell\\v1.0\\powershell.exe',
  'pwsh.exe',
] as const;

const TEST_FINGERPRINT_SOURCE = 'TEST:DEVELOPMENT_FIXED_FINGERPRINT';

export interface DiskFingerprint {
  diskModel: string;
  diskSerial: string;
  diskBusType: string;
  boardSerial: string;
  fingerprint: string;
  source: 'physical-disk' | 'win32-diskdrive' | 'test';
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

function normalizeSerial(value: string | null | undefined): string {
  if (!value) return '';
  return value
    .toString()
    .trim()
    .replace(/[\s.]+$/g, '')
    .replace(/\s+/g, '')
    .toUpperCase();
}

interface SystemDiskInfo {
  model: string;
  serial: string;
  busType: string;
  source: 'physical-disk' | 'win32-diskdrive';
}

async function readSystemDiskViaPhysicalDisk(): Promise<SystemDiskInfo | null> {
  const script = [
    "$systemDrive = ($env:SystemDrive -replace ':','')",
    "if (-not $systemDrive) { $systemDrive = 'C' }",
    '$disk = Get-Partition -DriveLetter $systemDrive -ErrorAction SilentlyContinue | Get-Disk -ErrorAction SilentlyContinue | Select-Object -First 1',
    'if (-not $disk) { return }',
    '$pd = Get-PhysicalDisk -DeviceNumber $disk.Number -ErrorAction SilentlyContinue | Select-Object -First 1',
    'if (-not $pd) { return }',
    '[pscustomobject]@{ Serial = $pd.SerialNumber; Model = $pd.FriendlyName; BusType = $pd.BusType } | ConvertTo-Json -Compress',
  ].join('; ');

  let raw: string;
  try {
    raw = await runPowerShell(script);
  } catch {
    return null;
  }
  const trimmed = raw.trim();
  if (!trimmed) return null;

  let parsed: { Serial?: string; Model?: string; BusType?: string };
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }

  const serial = normalizeSerial(parsed.Serial);
  const model = (parsed.Model ?? '').toString().trim();
  const busType = (parsed.BusType ?? '').toString().trim();

  if (!serial && !model) return null;

  return {
    model: model || 'Unknown',
    serial,
    busType: busType || 'Unknown',
    source: 'physical-disk',
  };
}

async function readSystemDiskViaWin32(): Promise<SystemDiskInfo | null> {
  const script = [
    "$systemDrive = $env:SystemDrive -replace ':',''",
    "if (-not $systemDrive) { $systemDrive = 'C' }",
    '$letter = "$systemDrive`:"',
    "$lp = Get-WmiObject -Query \"ASSOCIATORS OF {Win32_LogicalDisk.DeviceID='$letter'} WHERE AssocClass=Win32_LogicalDiskToPartition\"",
    '$lp0 = if ($lp -is [System.Array]) { $lp[0] } else { $lp }',
    'if (-not $lp0) { return }',
    "$dd = Get-WmiObject -Query \"ASSOCIATORS OF {Win32_DiskPartition.DeviceID='$($lp0.DeviceID)'} WHERE AssocClass=Win32_DiskDriveToDiskPartition\"",
    '$dd0 = if ($dd -is [System.Array]) { $dd[0] } else { $dd }',
    'if (-not $dd0) { return }',
    '[pscustomobject]@{ Serial = $dd0.SerialNumber; Model = $dd0.Model; BusType = $dd0.InterfaceType } | ConvertTo-Json -Compress',
  ].join('; ');

  let raw: string;
  try {
    raw = await runPowerShell(script);
  } catch {
    return null;
  }
  const trimmed = raw.trim();
  if (!trimmed) return null;

  let parsed: { Serial?: string; Model?: string; BusType?: string };
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }

  const serial = normalizeSerial(parsed.Serial);
  const model = (parsed.Model ?? '').toString().trim();
  const busType = (parsed.BusType ?? '').toString().trim();

  if (!serial && !model) return null;

  return {
    model: model || 'Unknown',
    serial,
    busType: busType || 'Unknown',
    source: 'win32-diskdrive',
  };
}

async function readBoardSerial(): Promise<string> {
  try {
    const raw = await runPowerShell(
      '(Get-CimInstance Win32_BaseBoard | Select-Object -First 1).SerialNumber',
    );
    return normalizeSerial(raw) || 'NoBoard';
  } catch {
    return 'NoBoard';
  }
}

function shouldUseTestFingerprint(): boolean {
  return (
    process.env.OPENCLAW_SKIP_USB_CHECK === '1'
    || process.env.CLAWX_SKIP_USB_CHECK === '1'
    || process.env.CLAWX_SKIP_DISK_CHECK === '1'
  );
}

function buildTestFingerprint(): DiskFingerprint {
  const fingerprint = createHash('sha256').update(TEST_FINGERPRINT_SOURCE).digest('hex');
  return {
    diskModel: 'Development Environment',
    diskSerial: 'TEST',
    diskBusType: 'TEST',
    boardSerial: 'TEST',
    fingerprint,
    source: 'test',
  };
}

function readEnvOverride(): DiskFingerprint | null {
  const override = process.env.CLAWX_DISK_FINGERPRINT_OVERRIDE?.trim();
  if (!override || !/^[0-9a-f]{64}$/i.test(override)) return null;
  return {
    diskModel: 'Override',
    diskSerial: 'Override',
    diskBusType: 'Override',
    boardSerial: 'Override',
    fingerprint: override.toLowerCase(),
    source: 'test',
  };
}

let cachedFingerprintPromise: Promise<DiskFingerprint> | null = null;
let cacheKey = '';

function currentCacheKey(): string {
  return [
    process.env.CLAWX_DISK_FINGERPRINT_OVERRIDE ?? '',
    process.env.OPENCLAW_SKIP_USB_CHECK ?? '',
    process.env.CLAWX_SKIP_USB_CHECK ?? '',
    process.env.CLAWX_SKIP_DISK_CHECK ?? '',
  ].join('|');
}

export async function getDiskFingerprint(): Promise<DiskFingerprint> {
  const key = currentCacheKey();
  if (cachedFingerprintPromise && cacheKey === key) {
    return cachedFingerprintPromise;
  }
  cacheKey = key;
  cachedFingerprintPromise = computeDiskFingerprint().catch((error) => {
    cachedFingerprintPromise = null;
    throw error;
  });
  return cachedFingerprintPromise;
}

async function computeDiskFingerprint(): Promise<DiskFingerprint> {
  const overridden = readEnvOverride();
  if (overridden) return overridden;

  if (shouldUseTestFingerprint()) {
    return buildTestFingerprint();
  }

  if (process.platform !== 'win32') {
    throw new Error('Disk-bound fingerprint is only supported on Windows.');
  }

  const physical = await readSystemDiskViaPhysicalDisk();
  const fallback = physical ?? (await readSystemDiskViaWin32());

  if (!fallback) {
    throw new Error('Unable to read system disk identity. Try running as administrator.');
  }

  const boardSerial = await readBoardSerial();
  const fingerprint = createHash('sha256')
    .update(`DISK:${fallback.serial}:${fallback.model}:${boardSerial}`)
    .digest('hex');

  return {
    diskModel: fallback.model,
    diskSerial: fallback.serial,
    diskBusType: fallback.busType,
    boardSerial,
    fingerprint,
    source: fallback.source,
  };
}
