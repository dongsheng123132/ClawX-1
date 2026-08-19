/**
 * @vitest-environment node
 *
 * 跑在 node 环境而非默认的 jsdom：本文件（直接或经由 electron/utils/plugin-install-index.ts）
 * 用到 node:sqlite —— OpenClaw 2026.6+ 把插件安装记录落 SQLite 之后引入的依赖。
 * jsdom 环境下 vitest 会给 client 环境设 noExternal，vite 随即试图把这个 Node 内置
 * 模块打进 bundle，报 "Cannot bundle built-in module"，**整个测试文件一个用例都跑不了**。
 * 这些都是主进程侧的测试，本来也不需要 DOM。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  ensureProviderStoreMigrated: vi.fn(),
  listProviderAccounts: vi.fn(),
  getDefaultAccountId: vi.fn(),
  createAccount: vi.fn(),
  setDefaultAccount: vi.fn(),
  getProviderDefinition: vi.fn(),
  getOpenClawProvidersConfig: vi.fn(),
  getActiveOpenClawProviders: vi.fn(),
  getApiKey: vi.fn(),
  storeApiKey: vi.fn(),
  getUclawDeviceFingerprint: vi.fn(),
  syncDefaultProviderToRuntime: vi.fn(),
  detectBestEndpoint: vi.fn(),
}));

vi.mock('@electron/services/providers/provider-migration', () => ({
  ensureProviderStoreMigrated: mocks.ensureProviderStoreMigrated,
}));

vi.mock('@electron/services/providers/provider-store', () => ({
  listProviderAccounts: mocks.listProviderAccounts,
}));

vi.mock('@electron/services/providers/provider-service', () => ({
  getProviderService: () => ({
    getDefaultAccountId: mocks.getDefaultAccountId,
    createAccount: mocks.createAccount,
    setDefaultAccount: mocks.setDefaultAccount,
  }),
}));

vi.mock('@electron/shared/providers/registry', () => ({
  getProviderDefinition: mocks.getProviderDefinition,
}));

vi.mock('@electron/utils/openclaw-auth', () => ({
  getOpenClawProvidersConfig: mocks.getOpenClawProvidersConfig,
  getActiveOpenClawProviders: mocks.getActiveOpenClawProviders,
}));

vi.mock('@electron/utils/secure-storage', () => ({
  getApiKey: mocks.getApiKey,
  storeApiKey: mocks.storeApiKey,
}));

vi.mock('@electron/utils/uclaw-device-fingerprint', () => ({
  getUclawDeviceFingerprint: mocks.getUclawDeviceFingerprint,
}));

vi.mock('@electron/services/providers/provider-runtime-sync', () => ({
  syncDefaultProviderToRuntime: mocks.syncDefaultProviderToRuntime,
}));

vi.mock('@electron/services/providers/uclaw-cloud-endpoint', () => ({
  detectBestEndpoint: mocks.detectBestEndpoint,
  UCLAW_CLOUD_DEFAULT_API_BASE: 'https://api.u-claw.org/v1',
  UCLAW_CLOUD_DEFAULT_PAY_BASE: 'https://api.u-claw.org',
  UCLAW_CLOUD_FALLBACK_API_BASE: 'https://api.u-claw.org.cn/v1',
  UCLAW_CLOUD_FALLBACK_PAY_BASE: 'https://api.u-claw.org.cn',
}));

vi.mock('@electron/utils/logger', () => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}));

import { ensureUclawCloudDefaultBootstrap } from '@electron/services/providers/uclaw-cloud-bootstrap';

describe('ensureUclawCloudDefaultBootstrap', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('fetch', vi.fn());
    mocks.ensureProviderStoreMigrated.mockResolvedValue(undefined);
    mocks.listProviderAccounts.mockResolvedValue([]);
    mocks.getDefaultAccountId.mockResolvedValue(undefined);
    mocks.createAccount.mockResolvedValue(undefined);
    mocks.setDefaultAccount.mockResolvedValue(undefined);
    mocks.getProviderDefinition.mockReturnValue({ name: '虾盘云', defaultAuthMode: 'api_key' });
    mocks.getOpenClawProvidersConfig.mockResolvedValue({ providers: {}, defaultModel: 'anthropic/claude-opus-4-6' });
    mocks.getActiveOpenClawProviders.mockResolvedValue(new Set());
    mocks.getApiKey.mockResolvedValue(null);
    mocks.storeApiKey.mockResolvedValue(true);
    mocks.getUclawDeviceFingerprint.mockResolvedValue({ fingerprint: 'a'.repeat(64), source: 'usb' });
    mocks.syncDefaultProviderToRuntime.mockResolvedValue(undefined);
    mocks.detectBestEndpoint.mockResolvedValue({
      apiBase: 'https://api.u-claw.org/v1',
      payBase: 'https://api.u-claw.org',
      origin: 'oversea',
    });
  });

  it('does not create a uclaw-cloud account from device fingerprint without login session', async () => {
    await ensureUclawCloudDefaultBootstrap();

    expect(mocks.createAccount).not.toHaveBeenCalled();
    expect(mocks.storeApiKey).not.toHaveBeenCalled();
    expect(mocks.setDefaultAccount).not.toHaveBeenCalled();
  });

  it('syncs an existing default uclaw-cloud account that already has a login api key', async () => {
    mocks.getDefaultAccountId.mockResolvedValue('uclaw-cloud');
    mocks.listProviderAccounts.mockResolvedValue([
      {
        id: 'uclaw-cloud',
        vendorId: 'uclaw-cloud',
        baseUrl: 'https://api.u-claw.org/v1',
      },
    ]);
    mocks.getApiKey.mockResolvedValue(`sk-${'z'.repeat(64)}`);
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ hard_limit_usd: 1 }), { status: 200 }));

    await ensureUclawCloudDefaultBootstrap();

    expect(mocks.createAccount).not.toHaveBeenCalled();
    expect(mocks.storeApiKey).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledWith(
      'https://api.u-claw.org/v1/dashboard/billing/subscription',
      expect.objectContaining({
        headers: { Authorization: `Bearer sk-${'z'.repeat(64)}` },
      }),
    );
    expect(mocks.syncDefaultProviderToRuntime).toHaveBeenCalledWith('uclaw-cloud', undefined);
  });

  it('does not restore a missing existing uclaw-cloud key from device fingerprint', async () => {
    mocks.listProviderAccounts.mockResolvedValue([
      {
        id: 'uclaw-cloud-custom',
        vendorId: 'uclaw-cloud',
      },
    ]);
    mocks.getOpenClawProvidersConfig.mockResolvedValue({ providers: {}, defaultModel: 'uclaw-cloud/deepseek-v4-flash' });
    mocks.getApiKey.mockResolvedValue(null);

    await ensureUclawCloudDefaultBootstrap();

    expect(mocks.createAccount).not.toHaveBeenCalled();
    expect(mocks.storeApiKey).not.toHaveBeenCalled();
    expect(mocks.setDefaultAccount).not.toHaveBeenCalled();
  });

  it('does nothing when a default provider account already exists', async () => {
    mocks.getDefaultAccountId.mockResolvedValue('openai-personal');

    await ensureUclawCloudDefaultBootstrap();

    expect(mocks.createAccount).not.toHaveBeenCalled();
    expect(mocks.setDefaultAccount).not.toHaveBeenCalled();
    expect(mocks.syncDefaultProviderToRuntime).not.toHaveBeenCalled();
  });

  it('does nothing when another stored provider account already exists', async () => {
    mocks.listProviderAccounts.mockResolvedValue([
      {
        id: 'openai-personal',
        vendorId: 'openai',
      },
    ]);

    await ensureUclawCloudDefaultBootstrap();

    expect(mocks.createAccount).not.toHaveBeenCalled();
    expect(mocks.setDefaultAccount).not.toHaveBeenCalled();
  });

  it('does nothing when the stock anthropic default already has auth', async () => {
    mocks.getActiveOpenClawProviders.mockResolvedValue(new Set(['anthropic']));

    await ensureUclawCloudDefaultBootstrap();

    expect(mocks.createAccount).not.toHaveBeenCalled();
    expect(mocks.setDefaultAccount).not.toHaveBeenCalled();
  });
});
