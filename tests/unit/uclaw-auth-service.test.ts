import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  createAccount: vi.fn(),
  updateAccount: vi.fn(),
  setDefaultAccount: vi.fn(),
  getAccount: vi.fn(),
  getDefaultAccountId: vi.fn(),
  syncDefaultProviderToRuntime: vi.fn(),
}));

vi.mock('@electron/services/providers/provider-service', () => ({
  getProviderService: () => ({
    createAccount: mocks.createAccount,
    updateAccount: mocks.updateAccount,
    setDefaultAccount: mocks.setDefaultAccount,
    getAccount: mocks.getAccount,
    getDefaultAccountId: mocks.getDefaultAccountId,
  }),
}));

vi.mock('@electron/services/providers/provider-runtime-sync', () => ({
  syncDefaultProviderToRuntime: mocks.syncDefaultProviderToRuntime,
}));

vi.mock('@electron/shared/providers/registry', () => ({
  getProviderDefinition: () => ({ name: '虾盘云', defaultAuthMode: 'api_key' }),
}));

vi.mock('@electron/services/providers/uclaw-cloud-endpoint', () => ({
  UCLAW_CLOUD_DEFAULT_API_BASE: 'https://api.u-claw.org/v1',
}));

// Image seeding pulls in the openclaw config/node:sqlite chain — out of scope here,
// covered by tests/unit/uclaw-cloud-image-defaults.test.ts.
vi.mock('@electron/services/providers/uclaw-cloud-image-defaults', () => ({
  ensureUclawCloudImageDefaults: vi.fn().mockResolvedValue(undefined),
}));

import { createMemoryUclawAuthStore, createUclawAuthService } from '@electron/services/uclaw-auth';

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

const LONG_SESSION_EXPIRES_MS = 15 * 24 * 60 * 60 * 1000;

describe('uclaw auth service', () => {
  let store: ReturnType<typeof createMemoryUclawAuthStore>;
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    store = createMemoryUclawAuthStore();
    fetchMock = vi.fn();
    mocks.getAccount.mockResolvedValue(null);
    mocks.createAccount.mockResolvedValue(undefined);
    mocks.updateAccount.mockResolvedValue(undefined);
    mocks.setDefaultAccount.mockResolvedValue(undefined);
    mocks.getDefaultAccountId.mockResolvedValue(undefined);
    mocks.syncDefaultProviderToRuntime.mockResolvedValue(undefined);
  });

  it('grants access offline via a fingerprint-derived api key (no SMS, no network)', async () => {
    process.env.OPENCLAW_SKIP_USB_CHECK = '1';
    try {
      const service = createUclawAuthService({ store, fetch: fetchMock });

      const status = await service.getStatus();

      expect(status.authenticated).toBe(true);
      expect(status.offline).toBe(true);
      expect(status.apiKeyMasked).toMatch(/^sk-/);
      expect(fetchMock).not.toHaveBeenCalled();
      await expect(store.getSession()).resolves.toEqual(
        expect.objectContaining({ apiKey: expect.stringMatching(/^sk-/) }),
      );
    } finally {
      delete process.env.OPENCLAW_SKIP_USB_CHECK;
    }
  });

  it('ignores any stale saved session and re-grants offline via the fingerprint', async () => {
    process.env.OPENCLAW_SKIP_USB_CHECK = '1';
    try {
      await store.setSession({
        accessToken: 'stale-access-token',
        refreshToken: 'stale-refresh-token',
        expiresAt: Date.now() - (4 * 24 * 60 * 60 * 1000),
        apiKey: `sk-${'a'.repeat(64)}`,
        mobile: '13800138000',
        inviteCode: 'invite-abc',
        dealer: { dealer_key: 'dealer-abc' },
        savedAt: Date.now() - (16 * 24 * 60 * 60 * 1000),
      });
      const service = createUclawAuthService({ store, fetch: fetchMock });

      const status = await service.getStatus();

      expect(status.authenticated).toBe(true);
      expect(status.offline).toBe(true);
      expect(status.balance?.available).toBe(false);
      // The remote claw-admin clock is never consulted: no /me, no /refresh.
      expect(fetchMock).not.toHaveBeenCalled();
      // The stale session is replaced by a fresh fingerprint-derived one.
      await expect(store.getSession()).resolves.toEqual(
        expect.objectContaining({ accessToken: 'local', apiKey: expect.stringMatching(/^sk-/) }),
      );
    } finally {
      delete process.env.OPENCLAW_SKIP_USB_CHECK;
    }
  });

  it('provisions uclaw-cloud from the fingerprint key and claims the free default slot', async () => {
    process.env.OPENCLAW_SKIP_USB_CHECK = '1';
    try {
      const service = createUclawAuthService({ store, fetch: fetchMock });

      await service.getStatus();

      expect(mocks.createAccount).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 'uclaw-cloud',
          vendorId: 'uclaw-cloud',
          baseUrl: 'https://api.u-claw.org/v1',
          model: 'deepseek-v4-flash',
          fallbackModels: ['deepseek-chat', 'qwen-plus', 'qwen-turbo'],
        }),
        expect.stringMatching(/^sk-[0-9a-f]{64}$/),
      );
      expect(mocks.setDefaultAccount).toHaveBeenCalledWith('uclaw-cloud');
      expect(mocks.syncDefaultProviderToRuntime).toHaveBeenCalledWith('uclaw-cloud', undefined);
    } finally {
      delete process.env.OPENCLAW_SKIP_USB_CHECK;
    }
  });

  it('does not steal the default provider when the user picked another account', async () => {
    process.env.OPENCLAW_SKIP_USB_CHECK = '1';
    try {
      mocks.getDefaultAccountId.mockResolvedValue('minimax-1');
      mocks.getAccount.mockImplementation(async (accountId: string) => (
        accountId === 'minimax-1'
          ? { id: 'minimax-1', vendorId: 'minimax', enabled: true }
          : null
      ));
      const service = createUclawAuthService({ store, fetch: fetchMock });

      const status = await service.getStatus();

      expect(status.authenticated).toBe(true);
      expect(mocks.createAccount).toHaveBeenCalled();
      expect(mocks.setDefaultAccount).not.toHaveBeenCalled();
      expect(mocks.syncDefaultProviderToRuntime).not.toHaveBeenCalled();
    } finally {
      delete process.env.OPENCLAW_SKIP_USB_CHECK;
    }
  });

  it('claims the default slot when the stored default account no longer exists', async () => {
    process.env.OPENCLAW_SKIP_USB_CHECK = '1';
    try {
      mocks.getDefaultAccountId.mockResolvedValue('deleted-account');
      mocks.getAccount.mockResolvedValue(null);
      const service = createUclawAuthService({ store, fetch: fetchMock });

      await service.getStatus();

      expect(mocks.setDefaultAccount).toHaveBeenCalledWith('uclaw-cloud');
      expect(mocks.syncDefaultProviderToRuntime).toHaveBeenCalledWith('uclaw-cloud', undefined);
    } finally {
      delete process.env.OPENCLAW_SKIP_USB_CHECK;
    }
  });

  it('preserves a customized uclaw-cloud model when refreshing the account', async () => {
    process.env.OPENCLAW_SKIP_USB_CHECK = '1';
    try {
      mocks.getAccount.mockImplementation(async (accountId: string) => (
        accountId === 'uclaw-cloud'
          ? {
            id: 'uclaw-cloud',
            vendorId: 'uclaw-cloud',
            model: 'qwen-plus',
            fallbackModels: ['deepseek-chat'],
            enabled: true,
          }
          : null
      ));
      const service = createUclawAuthService({ store, fetch: fetchMock });

      await service.getStatus();

      expect(mocks.updateAccount).toHaveBeenCalledWith(
        'uclaw-cloud',
        expect.objectContaining({
          model: 'qwen-plus',
          fallbackModels: ['deepseek-chat'],
        }),
        expect.stringMatching(/^sk-[0-9a-f]{64}$/),
      );
      expect(mocks.createAccount).not.toHaveBeenCalled();
    } finally {
      delete process.env.OPENCLAW_SKIP_USB_CHECK;
    }
  });

  it('reads token balance from new-api token usage endpoint', async () => {
    await store.setSession({
      accessToken: 'access-token',
      refreshToken: 'refresh-token',
      expiresAt: Date.now() + LONG_SESSION_EXPIRES_MS,
      apiKey: `sk-${'d'.repeat(64)}`,
      mobile: '13800138003',
      inviteCode: 'invite-abc',
      dealer: { dealer_key: 'dealer-abc' },
      savedAt: Date.now(),
    });
    fetchMock.mockResolvedValueOnce(jsonResponse({
      success: true,
      data: {
        total_granted: 1_500_000,
        total_used: 250_000,
        total_available: 1_250_000,
      },
    }));
    const service = createUclawAuthService({ store, fetch: fetchMock });

    const balance = await service.getBalance();

    expect(balance.available).toBe(true);
    expect(balance.remainTokens).toBe(1_250_000);
    expect(balance.usedTokens).toBe(250_000);
    expect(balance.quotaTokens).toBe(1_500_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      'https://api.u-claw.org/api/usage/token/',
      expect.objectContaining({
        method: 'GET',
        headers: { Authorization: `Bearer sk-${'d'.repeat(64)}` },
      }),
    );
  });

  it('builds a recharge url from the logged in api key', async () => {
    await store.setSession({
      accessToken: 'access-token',
      refreshToken: 'refresh-token',
      expiresAt: Date.now() + LONG_SESSION_EXPIRES_MS,
      apiKey: `sk-${'f'.repeat(64)}`,
      mobile: '13800138005',
      inviteCode: 'invite-abc',
      dealer: { dealer_key: 'dealer-abc' },
      savedAt: Date.now(),
    });
    const service = createUclawAuthService({ store, fetch: fetchMock });

    await expect(service.getRechargeUrl()).resolves.toEqual({
      url: `https://api.u-claw.org/recharge?key=sk-${'f'.repeat(64)}`,
    });
  });
});
