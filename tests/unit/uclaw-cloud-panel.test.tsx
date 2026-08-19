import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const openExternalMock = vi.fn();
const toastMock = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
const authState = {
  status: {
    authenticated: true,
    apiKeyMasked: 'sk-live...123456',
    mobile: '13800138000',
    dealer: { name: '山东经销商' },
    legacyUnrecoverable: false,
  },
  balance: {
    available: true,
    remainTokens: 500000,
    apiKeyMasked: 'sk-live...123456',
  },
  refreshBalance: vi.fn(),
  getRechargeUrl: vi.fn(),
  getApiKey: vi.fn(),
  logout: vi.fn(),
  rotateKey: vi.fn(),
  adoptKey: vi.fn(),
};

vi.mock('sonner', () => ({ toast: toastMock }));

vi.mock('@/stores/uclaw-auth', () => ({
  useUclawAuthStore: (selector: (state: typeof authState) => unknown) => selector(authState),
}));

vi.mock('@/lib/api-client', () => ({
  invokeIpc: (_channel: string, url: string) => openExternalMock(url),
}));

describe('UclawCloudPanel', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    authState.refreshBalance.mockResolvedValue(undefined);
    authState.getRechargeUrl.mockResolvedValue('https://api.u-claw.org/recharge?key=sk-live');
    authState.getApiKey.mockResolvedValue('sk-live-real-key');
    authState.rotateKey.mockResolvedValue('已换成新密钥');
    authState.adoptKey.mockResolvedValue('已启用这把密钥');
    authState.status.legacyUnrecoverable = false;
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: vi.fn().mockResolvedValue(undefined) },
    });
  });

  it('shows balance and opens recharge URL from the logged in api key', async () => {
    const { UclawCloudPanel } = await import('@/components/uclaw-cloud/UclawCloudPanel');

    render(<UclawCloudPanel />);

    expect(screen.getByTestId('uclaw-cloud-key')).toHaveTextContent('sk-live...123456');
    // No-login product: device-bound account badge, no phone number, no logout.
    expect(screen.getAllByText('设备账户').length).toBeGreaterThan(0);
    expect(screen.queryByText('13800138000')).not.toBeInTheDocument();
    expect(screen.getByText('余额 500,000 tokens')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('uclaw-cloud-toggle'));
    expect(screen.getByText('账号信息')).toBeInTheDocument();
    expect(screen.queryByText('山东经销商')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '退出账号' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('uclaw-cloud-recharge-button'));

    await waitFor(() => {
      expect(authState.getRechargeUrl).toHaveBeenCalled();
      expect(openExternalMock).toHaveBeenCalledWith('https://api.u-claw.org/recharge?key=sk-live');
    });
  });

  it('copies the logged in api key from the account status panel', async () => {
    const { UclawCloudPanel } = await import('@/components/uclaw-cloud/UclawCloudPanel');

    render(<UclawCloudPanel />);

    fireEvent.click(screen.getByTestId('uclaw-cloud-toggle'));
    fireEvent.click(screen.getByTestId('uclaw-cloud-copy-api-key'));

    await waitFor(() => {
      expect(authState.getApiKey).toHaveBeenCalled();
      expect(navigator.clipboard.writeText).toHaveBeenCalledWith('sk-live-real-key');
    });
  });

  it('老余额找不回时**明说**，而不是默默给个新钱包', async () => {
    authState.status.legacyUnrecoverable = true;
    const { UclawCloudPanel } = await import('@/components/uclaw-cloud/UclawCloudPanel');

    render(<UclawCloudPanel />);

    // 折叠状态下就得看得见 —— 客户不会为了看警告去点开面板。
    expect(screen.getByTestId('uclaw-cloud-legacy-warning-badge')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('uclaw-cloud-toggle'));
    const banner = screen.getByTestId('uclaw-cloud-legacy-warning');
    expect(banner).toHaveTextContent('老余额需要人工找回');
    // 必须给出可执行的下一步，不能只说「出问题了」。
    expect(banner).toHaveTextContent('凭充值订单号联系客服');
  });

  it('没丢过配置的机器不该看到那条警告', async () => {
    const { UclawCloudPanel } = await import('@/components/uclaw-cloud/UclawCloudPanel');

    render(<UclawCloudPanel />);
    fireEvent.click(screen.getByTestId('uclaw-cloud-toggle'));

    expect(screen.queryByTestId('uclaw-cloud-legacy-warning-badge')).not.toBeInTheDocument();
    expect(screen.queryByTestId('uclaw-cloud-legacy-warning')).not.toBeInTheDocument();
  });

  it('换密钥要先确认 —— 旧的当场作废，不该一点就换', async () => {
    const { UclawCloudPanel } = await import('@/components/uclaw-cloud/UclawCloudPanel');

    render(<UclawCloudPanel />);
    fireEvent.click(screen.getByTestId('uclaw-cloud-toggle'));
    fireEvent.click(screen.getByTestId('uclaw-cloud-rotate-key'));

    expect(authState.rotateKey).not.toHaveBeenCalled();

    fireEvent.click(await screen.findByRole('button', { name: '换' }));

    await waitFor(() => expect(authState.rotateKey).toHaveBeenCalled());
  });

  it('填入已有密钥：空输入时按钮是禁用的，填了才能点', async () => {
    const { UclawCloudPanel } = await import('@/components/uclaw-cloud/UclawCloudPanel');

    render(<UclawCloudPanel />);
    fireEvent.click(screen.getByTestId('uclaw-cloud-toggle'));

    expect(screen.getByTestId('uclaw-cloud-adopt-key')).toBeDisabled();

    fireEvent.change(screen.getByTestId('uclaw-cloud-adopt-key-input'), {
      target: { value: 'sk-someone-elses-wallet' },
    });
    fireEvent.click(screen.getByTestId('uclaw-cloud-adopt-key'));

    await waitFor(() => {
      expect(authState.adoptKey).toHaveBeenCalledWith('sk-someone-elses-wallet');
    });
  });

  it('填入的密钥被拒时报错，且输入框**不清空**（让用户能改，不用重打一遍）', async () => {
    authState.adoptKey.mockRejectedValueOnce(new Error('这把密钥用不了，没有保存'));
    const { UclawCloudPanel } = await import('@/components/uclaw-cloud/UclawCloudPanel');

    render(<UclawCloudPanel />);
    fireEvent.click(screen.getByTestId('uclaw-cloud-toggle'));

    const input = screen.getByTestId('uclaw-cloud-adopt-key-input');
    fireEvent.change(input, { target: { value: 'sk-typo' } });
    fireEvent.click(screen.getByTestId('uclaw-cloud-adopt-key'));

    await waitFor(() => {
      expect(toastMock.error).toHaveBeenCalledWith('这把密钥用不了，没有保存');
    });
    expect(input).toHaveValue('sk-typo');
  });
});
