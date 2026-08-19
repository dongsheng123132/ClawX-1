import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useUclawAuthStore } from '@/stores/uclaw-auth';

// 薄壳：store 改走上游的 typed IPC（hostApi.uclaw.*），不再是旧的
// Host API HTTP 路径（那套 electron/api/ 已随薄壳一起砍掉）。
// vi.mock 会被提升到文件顶部，工厂里不能引用普通顶层变量 —— 用 vi.hoisted。
const uclawMock = vi.hoisted(() => ({
  status: vi.fn(),
  balance: vi.fn(),
  rechargeUrl: vi.fn(),
  apiKey: vi.fn(),
  rotateKey: vi.fn(),
  adoptKey: vi.fn(),
}));

// 薄壳：store 改走上游 typed IPC（hostApi.uclaw.*），
// 不再是旧的 Host API HTTP 路径（electron/api/ 已随薄壳砍掉）。
vi.mock('@/lib/host-api', () => ({
  hostApi: { uclaw: uclawMock },
}));

describe('uclaw auth store', () => {
  beforeEach(() => {
    Object.values(uclawMock).forEach((fn) => fn.mockReset());
    useUclawAuthStore.setState({
      status: null,
      balance: null,
      loading: false,
      error: null,
    });
  });

  it('refreshes the no-login status and balance through the host api', async () => {
    uclawMock.status.mockResolvedValue({
      authenticated: true,
      offline: true,
      adminBaseUrl: 'https://u-admin.u-claw.org.cn',
      apiKeyMasked: 'sk-aaaa...aaaaaa',
      balance: { available: false, apiKeyMasked: 'sk-aaaa...aaaaaa' },
    });
    uclawMock.balance.mockResolvedValue({ available: true, remainTokens: 500_000 });

    await useUclawAuthStore.getState().refreshStatus();

    const state = useUclawAuthStore.getState();
    expect(state.status?.authenticated).toBe(true);
    expect(state.status?.offline).toBe(true);
    expect(state.loading).toBe(false);
    expect(state.error).toBeNull();
    expect(uclawMock.status).toHaveBeenCalled();
  });

  it('degrades to a retryable error when the status check fails', async () => {
    uclawMock.status.mockRejectedValueOnce(new Error('host api not ready'));

    await useUclawAuthStore.getState().refreshStatus();

    const state = useUclawAuthStore.getState();
    expect(state.status).toBeNull();
    expect(state.loading).toBe(false);
    expect(state.error).toBe('host api not ready');
  });

  it('loads recharge url through the host api', async () => {
    uclawMock.rechargeUrl.mockResolvedValueOnce({
      url: 'https://api.u-claw.org/recharge?key=sk-live',
    });

    await expect(useUclawAuthStore.getState().getRechargeUrl()).resolves.toBe(
      'https://api.u-claw.org/recharge?key=sk-live',
    );
    expect(uclawMock.rechargeUrl).toHaveBeenCalled();
  });

  it('loads the logged in api key through the host api', async () => {
    uclawMock.apiKey.mockResolvedValueOnce({ apiKey: 'sk-live-real-key' });

    await expect(useUclawAuthStore.getState().getApiKey()).resolves.toBe('sk-live-real-key');

    expect(uclawMock.apiKey).toHaveBeenCalled();
  });
});
