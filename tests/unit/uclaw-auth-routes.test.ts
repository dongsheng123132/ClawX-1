import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { IncomingMessage, ServerResponse } from 'node:http';

const sendJsonMock = vi.fn();
const serviceMock = {
  getStatus: vi.fn(),
  logout: vi.fn(),
  getBalance: vi.fn(),
  getRechargeUrl: vi.fn(),
  getApiKey: vi.fn(),
  rotateKey: vi.fn(),
  adoptKey: vi.fn(),
};
const electronAppMock = vi.hoisted(() => ({
  relaunch: vi.fn(),
  quit: vi.fn(),
}));

vi.mock('@electron/api/route-utils', () => ({
  sendJson: (...args: unknown[]) => sendJsonMock(...args),
  // 和真实实现一样：把 body 流读干净再 JSON.parse，空 body 退化成 {}。
  parseJsonBody: async (req: AsyncIterable<Buffer>) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString('utf8').trim();
    return raw ? JSON.parse(raw) : {};
  },
}));

vi.mock('@electron/services/uclaw-auth', () => ({
  getUclawAuthService: () => Promise.resolve(serviceMock),
}));

vi.mock('electron', () => ({
  app: electronAppMock,
}));

describe('handleUclawAuthRoutes', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('serves auth status from the uclaw auth service', async () => {
    serviceMock.getStatus.mockResolvedValueOnce({ authenticated: false, reason: 'not_logged_in' });
    const { handleUclawAuthRoutes } = await import('@electron/api/routes/uclaw-auth');

    const handled = await handleUclawAuthRoutes(
      { method: 'GET' } as IncomingMessage,
      {} as ServerResponse,
      new URL('http://127.0.0.1:13210/api/uclaw-auth/status'),
      {} as never,
    );

    expect(handled).toBe(true);
    expect(sendJsonMock).toHaveBeenCalledWith(
      expect.anything(),
      200,
      { authenticated: false, reason: 'not_logged_in' },
    );
  });

  it('serves billing balance through main process only', async () => {
    serviceMock.getBalance.mockResolvedValueOnce({ available: true, remainTokens: 500000 });
    const { handleUclawAuthRoutes } = await import('@electron/api/routes/uclaw-auth');

    const handled = await handleUclawAuthRoutes(
      { method: 'GET' } as IncomingMessage,
      {} as ServerResponse,
      new URL('http://127.0.0.1:13210/api/uclaw-billing/balance'),
      {} as never,
    );

    expect(handled).toBe(true);
    expect(sendJsonMock).toHaveBeenCalledWith(
      expect.anything(),
      200,
      { available: true, remainTokens: 500000 },
    );
  });

  it('serves recharge url through main process only', async () => {
    serviceMock.getRechargeUrl.mockResolvedValueOnce({
      url: 'https://api.u-claw.org/recharge?key=sk-live',
    });
    const { handleUclawAuthRoutes } = await import('@electron/api/routes/uclaw-auth');

    const handled = await handleUclawAuthRoutes(
      { method: 'GET' } as IncomingMessage,
      {} as ServerResponse,
      new URL('http://127.0.0.1:13210/api/uclaw-billing/recharge-url'),
      {} as never,
    );

    expect(handled).toBe(true);
    expect(sendJsonMock).toHaveBeenCalledWith(
      expect.anything(),
      200,
      { url: 'https://api.u-claw.org/recharge?key=sk-live' },
    );
  });

  it('serves the logged in api key through main process only', async () => {
    serviceMock.getApiKey.mockResolvedValueOnce({ apiKey: 'sk-live-real-key' });
    const { handleUclawAuthRoutes } = await import('@electron/api/routes/uclaw-auth');

    const handled = await handleUclawAuthRoutes(
      { method: 'GET' } as IncomingMessage,
      {} as ServerResponse,
      new URL('http://127.0.0.1:13210/api/uclaw-auth/api-key'),
      {} as never,
    );

    expect(handled).toBe(true);
    expect(sendJsonMock).toHaveBeenCalledWith(
      expect.anything(),
      200,
      { apiKey: 'sk-live-real-key' },
    );
  });

  it('rotate-key：换成功后把新掩码和提示带回去', async () => {
    serviceMock.rotateKey.mockResolvedValueOnce({ apiKey: 'sk-new', message: '已换成新密钥' });
    const { handleUclawAuthRoutes } = await import('@electron/api/routes/uclaw-auth');

    const handled = await handleUclawAuthRoutes(
      { method: 'POST' } as IncomingMessage,
      {} as ServerResponse,
      new URL('http://127.0.0.1:13210/api/uclaw-auth/rotate-key'),
      {} as never,
    );

    expect(handled).toBe(true);
    expect(sendJsonMock).toHaveBeenCalledWith(
      expect.anything(),
      200,
      { success: true, apiKey: 'sk-new', message: '已换成新密钥' },
    );
  });

  it('换 / 填失败时用 200 + success:false 回，把**原话**带给用户', async () => {
    // 走 5xx 的话 hostApiFetch 会抛，错误信息经 normalizeAppError 之后就不是原话了。
    serviceMock.rotateKey.mockRejectedValueOnce(new Error('这台机器还没升级到新体系，不能换'));
    const { handleUclawAuthRoutes } = await import('@electron/api/routes/uclaw-auth');

    await handleUclawAuthRoutes(
      { method: 'POST' } as IncomingMessage,
      {} as ServerResponse,
      new URL('http://127.0.0.1:13210/api/uclaw-auth/rotate-key'),
      {} as never,
    );

    expect(sendJsonMock).toHaveBeenCalledWith(
      expect.anything(),
      200,
      { success: false, error: '这台机器还没升级到新体系，不能换' },
    );
  });

  it('adopt-key：把 body 里的 key 原样交给服务层', async () => {
    serviceMock.adoptKey.mockResolvedValueOnce({ apiKey: 'sk-adopted', message: '已启用这把密钥' });
    const { handleUclawAuthRoutes } = await import('@electron/api/routes/uclaw-auth');

    const req = Object.assign(
      (async function* () {
        yield Buffer.from(JSON.stringify({ key: '  sk-adopted  ' }));
      })(),
      { method: 'POST' },
    ) as unknown as IncomingMessage;

    const handled = await handleUclawAuthRoutes(
      req,
      {} as ServerResponse,
      new URL('http://127.0.0.1:13210/api/uclaw-auth/adopt-key'),
      {} as never,
    );

    expect(handled).toBe(true);
    // 去空格是服务层（adoptDeviceKey）的事，路由不该自作主张先处理一遍。
    expect(serviceMock.adoptKey).toHaveBeenCalledWith('  sk-adopted  ');
    expect(sendJsonMock).toHaveBeenCalledWith(
      expect.anything(),
      200,
      { success: true, apiKey: 'sk-adopted', message: '已启用这把密钥' },
    );
  });

  it('does not handle the retired sms/captcha/login/logout/protocol endpoints', async () => {
    const { handleUclawAuthRoutes } = await import('@electron/api/routes/uclaw-auth');

    for (const [path, method] of [
      ['/api/uclaw-auth/captcha', 'GET'],
      ['/api/uclaw-auth/sms/send', 'POST'],
      ['/api/uclaw-auth/login', 'POST'],
      ['/api/uclaw-auth/logout', 'POST'],
      ['/api/uclaw-protocol/user_agreement', 'GET'],
    ] as const) {
      const handled = await handleUclawAuthRoutes(
        { method } as IncomingMessage,
        {} as ServerResponse,
        new URL(`http://127.0.0.1:13210${path}`),
        {} as never,
      );
      expect(handled).toBe(false);
    }
    expect(sendJsonMock).not.toHaveBeenCalled();
  });
});
