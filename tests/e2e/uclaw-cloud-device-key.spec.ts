import { expect, installIpcMocks, test } from './fixtures/electron';

/**
 * 设备钱包在界面上的三条出口：
 *   1. 老余额找不回时**明说**（不能默默给个 ¥0 的新钱包）
 *   2. 换一把密钥（怀疑泄露时用 —— 老体系下这件事做不到）
 *   3. 填入已有密钥（换电脑 / 重装 / 找回老钱包）
 *
 * 引擎逻辑由 `tests/unit/uclaw-device-wallet.test.ts` 覆盖，这里只验
 * 「用户够不够得着、看不看得懂」。
 */

function hostResponse(json: unknown, status = 200) {
  return {
    ok: true,
    data: {
      status,
      ok: status >= 200 && status < 300,
      json,
    },
  };
}

function cloudMocks(overrides: Record<string, unknown> = {}) {
  return {
    '["/api/gateway/status","GET"]': hostResponse({
      state: 'running',
      port: 18789,
      pid: 1234,
      connectedAt: 1,
      gatewayReady: true,
    }),
    '["/api/uclaw-auth/status","GET"]': hostResponse({
      authenticated: true,
      adminBaseUrl: 'https://u-admin.u-claw.org.cn',
      apiKeyMasked: 'sk-live...123456',
      balance: { available: true, remainTokens: 500000, apiKeyMasked: 'sk-live...123456' },
    }),
    '["/api/uclaw-billing/balance","GET"]': hostResponse({
      available: true,
      remainTokens: 500000,
      apiKeyMasked: 'sk-live...123456',
    }),
    '["/api/uclaw-auth/api-key","GET"]': hostResponse({ apiKey: 'sk-live-real-key' }),
    '["/api/provider-accounts","GET"]': hostResponse([]),
    '["/api/provider-accounts/key-info","GET"]': hostResponse([]),
    '["/api/provider-vendors","GET"]': hostResponse([]),
    '["/api/provider-accounts/default","GET"]': hostResponse({ accountId: 'uclaw-cloud' }),
    '["/api/usage/recent-token-history","GET"]': hostResponse([]),
    '["/api/agents","GET"]': hostResponse({ success: true, agents: [] }),
    ...overrides,
  };
}

async function openCloudPanel(
  electronApp: Parameters<typeof installIpcMocks>[0],
  page: Awaited<ReturnType<Parameters<typeof installIpcMocks>[0]['firstWindow']>>,
  overrides: Record<string, unknown> = {},
) {
  await installIpcMocks(electronApp, { hostApi: cloudMocks(overrides) });
  await page.reload();
  await expect(page.getByTestId('main-layout')).toBeVisible();
  await page.getByTestId('sidebar-nav-models').click();
  await expect(page.getByTestId('uclaw-cloud-panel')).toBeVisible();
}

test.describe('虾盘云设备密钥', () => {
  test('老余额找不回时，折叠状态下就能看见警告，展开有可执行的下一步', async ({ electronApp, page }) => {
    await openCloudPanel(electronApp, page, {
      '["/api/uclaw-auth/status","GET"]': hostResponse({
        authenticated: true,
        adminBaseUrl: 'https://u-admin.u-claw.org.cn',
        apiKeyMasked: 'sk-new...abcdef',
        legacyUnrecoverable: true,
        balance: { available: true, remainTokens: 0, apiKeyMasked: 'sk-new...abcdef' },
      }),
    });

    // 客户不会为了看警告去点开面板 —— 折叠着也得看得见。
    await expect(page.getByTestId('uclaw-cloud-legacy-warning-badge')).toBeVisible();

    await page.getByTestId('uclaw-cloud-toggle').click();
    const banner = page.getByTestId('uclaw-cloud-legacy-warning');
    await expect(banner).toBeVisible();
    await expect(banner).toContainText('凭充值订单号联系客服');
  });

  test('正常机器看不到那条警告，但换 / 填密钥的入口都在', async ({ electronApp, page }) => {
    await openCloudPanel(electronApp, page);

    await expect(page.getByTestId('uclaw-cloud-legacy-warning-badge')).toHaveCount(0);

    await page.getByTestId('uclaw-cloud-toggle').click();
    await expect(page.getByTestId('uclaw-cloud-legacy-warning')).toHaveCount(0);
    await expect(page.getByTestId('uclaw-cloud-rotate-key')).toBeVisible();
    await expect(page.getByTestId('uclaw-cloud-adopt-key-input')).toBeVisible();
    // 空输入不能提交 —— 白跑一次网络还给用户一个没头没脑的报错。
    await expect(page.getByTestId('uclaw-cloud-adopt-key')).toBeDisabled();
  });

  test('换密钥必须先确认：旧的当场作废，不该一点就换', async ({ electronApp, page }) => {
    await openCloudPanel(electronApp, page, {
      '["/api/uclaw-auth/rotate-key","POST"]': hostResponse({
        success: true,
        apiKey: 'sk-rotated',
        message: '已换成新密钥',
      }),
    });

    await page.getByTestId('uclaw-cloud-toggle').click();
    await page.getByTestId('uclaw-cloud-rotate-key').click();

    // 确认框必须挡一道，并且说清楚代价。
    const confirmButton = page.getByRole('button', { name: '换', exact: true });
    await expect(confirmButton).toBeVisible();
    await expect(page.getByText('立刻失效')).toBeVisible();

    await confirmButton.click();
    await expect(confirmButton).toHaveCount(0);
  });

  test('填入的密钥被服务端拒掉时，输入框不清空，用户能改了再试', async ({ electronApp, page }) => {
    await openCloudPanel(electronApp, page, {
      '["/api/uclaw-auth/adopt-key","POST"]': hostResponse({
        success: false,
        error: '这把密钥用不了，没有保存',
      }),
    });

    await page.getByTestId('uclaw-cloud-toggle').click();
    const input = page.getByTestId('uclaw-cloud-adopt-key-input');
    await input.fill('sk-typo');
    await page.getByTestId('uclaw-cloud-adopt-key').click();

    await expect(page.getByText('这把密钥用不了，没有保存')).toBeVisible();
    await expect(input).toHaveValue('sk-typo');
  });
});
