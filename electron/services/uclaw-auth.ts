import type { GatewayManager } from '../gateway/manager';
import { getUclawDeviceFingerprint } from '../utils/uclaw-device-fingerprint';
import { logger } from '../utils/logger';
import { getProviderDefinition } from '../shared/providers/registry';
import type { ProviderAccount } from '../shared/providers/types';
import { getProviderService } from './providers/provider-service';
import { syncDefaultProviderToRuntime } from './providers/provider-runtime-sync';
import { UCLAW_CLOUD_DEFAULT_API_BASE } from './providers/uclaw-cloud-endpoint';
import { ensureUclawCloudImageDefaults } from './providers/uclaw-cloud-image-defaults';
import { adoptDeviceKey, ensureDeviceKey, rotateDeviceKey } from './uclaw-device-wallet';

const DEFAULT_ADMIN_BASE_URL = 'https://u-admin.u-claw.org.cn';
const UCLAW_CLOUD_PROVIDER_ID = 'uclaw-cloud';
const UCLAW_CLOUD_DEFAULT_MODEL = 'deepseek-v4-flash';
const UCLAW_CLOUD_DEFAULT_FALLBACKS = ['deepseek-chat', 'qwen-plus', 'qwen-turbo'];
const NETWORK_TIMEOUT_MS = 10_000;
// Offline/LAN sessions never expire against a remote clock — the local license
// file is the source of truth. Use a far-future TTL so the existing online code
// paths that read `expiresAt` treat it as valid.
const OFFLINE_SESSION_TTL_MS = 10 * 365 * 24 * 60 * 60 * 1000;

export type UclawDealerInfo = {
  id?: number;
  dealer_key?: string;
  name?: string;
  marker?: string;
  description?: string;
  short_name?: string;
  version?: string;
  license_limit?: number;
  gift_tokens?: number;
  status?: string;
  [key: string]: unknown;
};

export type UclawAuthSession = {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  apiKey: string;
  mobile: string;
  inviteCode: string;
  dealer: UclawDealerInfo;
  savedAt: number;
};

export type UclawBalance = {
  available: boolean;
  remainTokens?: number;
  usedTokens?: number;
  quotaTokens?: number;
  apiKeyMasked?: string;
  updatedAt?: number;
  error?: string;
};

export type UclawAuthStatus = {
  authenticated: boolean;
  reason?: 'missing_license' | 'not_logged_in' | 'invalid_session' | 'dealer_mismatch';
  offline?: boolean;
  license?: string;
  adminBaseUrl: string;
  mobile?: string;
  apiKeyMasked?: string;
  dealer?: UclawDealerInfo;
  balance?: UclawBalance;
  /**
   * 这台机器迁移过、但本地配置丢了，老余额技术上找不回来。
   * 见 `uclaw-device-wallet.ts` 的 `DeviceWalletState.legacyUnrecoverable`：
   * 界面必须据此明说「凭充值订单号联系客服」，不能默默给个 ¥0 的新钱包
   * 让客户以为钱蒸发了。
   */
  legacyUnrecoverable?: boolean;
};

export interface UclawAuthStore {
  getSession(): Promise<UclawAuthSession | null>;
  setSession(session: UclawAuthSession): Promise<void>;
  clearSession(): Promise<void>;
}

type StoreShape = {
  session?: UclawAuthSession;
};

type UclawAuthServiceDeps = {
  adminBaseUrl?: string;
  store?: UclawAuthStore;
  fetch?: typeof fetch;
};

export function createMemoryUclawAuthStore(initial?: UclawAuthSession | null): UclawAuthStore {
  let session = initial ?? null;
  return {
    async getSession() {
      return session;
    },
    async setSession(nextSession) {
      session = nextSession;
    },
    async clearSession() {
      session = null;
    },
  };
}

let persistentStorePromise: Promise<UclawAuthStore> | null = null;

async function createPersistentUclawAuthStore(): Promise<UclawAuthStore> {
  const Store = (await import('electron-store')).default;
  // clearInvalidConfig: a half-written uclaw-auth.json (e.g. USB unplugged
  // mid-write) must degrade to "logged out" instead of throwing forever and
  // pinning the renderer on the auth-check screen.
  const store = new Store<StoreShape>({ name: 'uclaw-auth', clearInvalidConfig: true });
  return {
    async getSession() {
      return store.get('session') ?? null;
    },
    async setSession(session) {
      store.set('session', session);
    },
    async clearSession() {
      store.delete('session');
    },
  };
}

async function getPersistentUclawAuthStore(): Promise<UclawAuthStore> {
  if (!persistentStorePromise) {
    persistentStorePromise = createPersistentUclawAuthStore();
    // Do not cache a rejected promise: a transient failure (locked file on a
    // slow USB drive) would otherwise brick auth until the app restarts.
    persistentStorePromise.catch(() => {
      persistentStorePromise = null;
    });
  }
  return persistentStorePromise;
}

function normalizeBaseUrl(baseUrl: string): string {
  return baseUrl.trim().replace(/\/+$/, '');
}

function adminBaseUrlFromEnv(): string {
  return normalizeBaseUrl(process.env.UCLAW_ADMIN_BASE_URL?.trim() || DEFAULT_ADMIN_BASE_URL);
}

function joinUrl(baseUrl: string, path: string): string {
  const normalizedBase = normalizeBaseUrl(baseUrl);
  const normalizedPath = path.startsWith('/') ? path : `/${path}`;
  return `${normalizedBase}${normalizedPath}`;
}

function timeoutSignal(): AbortSignal | undefined {
  return typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
    ? AbortSignal.timeout(NETWORK_TIMEOUT_MS)
    : undefined;
}

function maskApiKey(apiKey?: string): string {
  if (!apiKey) return '';
  if (apiKey.length <= 13) return `${apiKey.slice(0, 4)}...`;
  return `${apiKey.slice(0, 7)}...${apiKey.slice(-6)}`;
}

/**
 * 硬件指纹派生的老 key。
 *
 * ⚠️ **它不再是凭证** —— 只用来向服务端认领老客户的钱包（`/device/migrate`），
 * 认领完就永久作废。原因见 `uclaw-device-wallet.ts` 文件头：这把 key 是
 * sha256(盘Model|序列号|PNPDeviceID) 算出来的，谁把 U 盘插上谁就能读出来，
 * 而且**换不掉**。
 */
function buildFingerprintApiKey(fingerprint: string | undefined): string | null {
  if (fingerprint && /^[0-9a-f]{64}$/i.test(fingerprint)) {
    return `sk-${fingerprint.toLowerCase()}`;
  }
  return null;
}

function parseApiResponse<T>(payload: unknown): T {
  const response = payload as { success?: boolean; data?: T; msg?: string; error?: string };
  if (response && typeof response === 'object' && 'success' in response) {
    if (response.success === false) {
      throw new Error(response.msg || response.error || '请求失败');
    }
    return response.data as T;
  }
  return payload as T;
}

async function readJsonResponse<T>(response: Response): Promise<T> {
  const payload = await response.json().catch(() => null);
  if (!response.ok) {
    const message = payload && typeof payload === 'object'
      ? String((payload as { msg?: string; error?: string }).msg || (payload as { error?: string }).error || response.statusText)
      : response.statusText;
    throw Object.assign(new Error(message), { status: response.status });
  }
  return parseApiResponse<T>(payload);
}

function buildUclawCloudAccount(accountId: string): ProviderAccount {
  const definition = getProviderDefinition(UCLAW_CLOUD_PROVIDER_ID);
  const now = new Date().toISOString();
  return {
    id: accountId,
    vendorId: UCLAW_CLOUD_PROVIDER_ID,
    label: definition?.name ?? '虾盘云',
    authMode: definition?.defaultAuthMode ?? 'api_key',
    baseUrl: process.env.UCLAW_API_BASE_URL?.trim() || UCLAW_CLOUD_DEFAULT_API_BASE,
    model: UCLAW_CLOUD_DEFAULT_MODEL,
    fallbackModels: [...UCLAW_CLOUD_DEFAULT_FALLBACKS],
    enabled: true,
    isDefault: false,
    createdAt: now,
    updatedAt: now,
  };
}

async function ensureUclawCloudProvider(apiKey: string, gatewayManager?: GatewayManager): Promise<void> {
  const providerService = getProviderService();
  const existing = await providerService.getAccount(UCLAW_CLOUD_PROVIDER_ID);
  const account = buildUclawCloudAccount(UCLAW_CLOUD_PROVIDER_ID);

  if (existing) {
    // Keep the user's model selection on the cloud account across session refreshes.
    account.model = existing.model || account.model;
    if (existing.fallbackModels?.length) {
      account.fallbackModels = [...existing.fallbackModels];
    }
    await providerService.updateAccount(UCLAW_CLOUD_PROVIDER_ID, account, apiKey);
  } else {
    await providerService.createAccount(account, apiKey);
  }

  // Only claim the default slot when no other usable default exists. A
  // user-selected default (e.g. a paid MiniMax account) must survive app
  // restarts, session refreshes and gateway-start auth checks — all of
  // which funnel through this function.
  const defaultAccountId = await providerService.getDefaultAccountId();
  if (defaultAccountId && defaultAccountId !== UCLAW_CLOUD_PROVIDER_ID) {
    const defaultAccount = await providerService.getAccount(defaultAccountId);
    if (defaultAccount) {
      logger.info(
        `[uclaw-auth] Keeping user default provider "${defaultAccountId}"; uclaw-cloud stays as secondary account`,
      );
      return;
    }
  }

  await providerService.setDefaultAccount(UCLAW_CLOUD_PROVIDER_ID);
  await syncDefaultProviderToRuntime(UCLAW_CLOUD_PROVIDER_ID, gatewayManager);
}

function resolveBalanceBaseUrl(): string {
  return process.env.UCLAW_API_BASE_URL?.trim() || UCLAW_CLOUD_DEFAULT_API_BASE;
}

function resolveBalanceOrigin(): string {
  return resolveBalanceBaseUrl().replace(/\/+$/, '').replace(/\/v1$/i, '');
}

function tokenCount(value: unknown): number | undefined {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return undefined;
  return Math.max(0, Math.round(numeric));
}

function tokenUsagePayload(payload: Record<string, unknown>): Record<string, unknown> {
  const data = payload.data;
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    return data as Record<string, unknown>;
  }
  return payload;
}

export class UclawAuthService {
  private readonly adminBaseUrl: string;
  private readonly store: UclawAuthStore;
  private readonly fetchImpl: typeof fetch;

  constructor(deps: UclawAuthServiceDeps = {}) {
    this.adminBaseUrl = normalizeBaseUrl(deps.adminBaseUrl ?? adminBaseUrlFromEnv());
    this.store = deps.store ?? createMemoryUclawAuthStore();
    this.fetchImpl = deps.fetch ?? fetch;
  }

  /**
   * 免登录 / 免激活直进：U-Claw 本地版不走短信验证或激活码门禁。
   *
   * 凭证由**服务端随机签发**（设备钱包，见 `uclaw-device-wallet.ts`）。硬件指纹只用来
   * 向服务端认领老客户已有的钱包，认领完就作废 —— 它自己不再是能花钱的 key。
   * 指纹拿不到时（非 Windows 的开发环境等）仍然放行：直接绑一个新钱包；
   * 连服务端也联不上时同样放行，只是跳过自动配 key，用户可手动配本地/局域网模型。
   */
  async getStatus(): Promise<UclawAuthStatus> {
    let fingerprint: string | undefined;
    try {
      // 薄壳：直接取设备指纹。原来绕 utils/license.ts（309 行的离线 Ed25519
      // 激活码模块）只为拿这一个字段，那套东西不在薄壳范围内。
      fingerprint = (await getUclawDeviceFingerprint()).fingerprint;
    } catch (error) {
      logger.warn('[uclaw-auth] Failed to read device fingerprint:', error);
    }

    const wallet = await ensureDeviceKey(buildFingerprintApiKey(fingerprint));
    const apiKey = wallet.apiKey;
    await this.applyKey(apiKey);

    const apiKeyMasked = apiKey ? maskApiKey(apiKey) : undefined;
    return {
      authenticated: true,
      offline: true,
      adminBaseUrl: this.adminBaseUrl,
      apiKeyMasked,
      balance: { available: false, apiKeyMasked },
      legacyUnrecoverable: wallet.legacyUnrecoverable,
    };
  }

  /**
   * 落盘会话 + 让锁定的 uclaw-cloud provider 用上这把 key。
   *
   * 换 key 的三条路（首启收敛 / 轮换 / 填入已有）都必须走这里 —— 漏掉的话
   * 钱包里已经是新 key、provider 还在拿旧 key 发请求，要重启才对得上。
   *
   * 全程 best-effort：provider 配不上不该让「key 已经换好了」这件事失败。
   */
  private async applyKey(apiKey: string): Promise<void> {
    const now = Date.now();
    const session: UclawAuthSession = {
      accessToken: 'local',
      refreshToken: '',
      expiresAt: now + OFFLINE_SESSION_TTL_MS,
      apiKey,
      mobile: '',
      inviteCode: '',
      dealer: {},
      savedAt: now,
    };
    await this.store.setSession(session).catch((error) => {
      logger.warn('[uclaw-auth] Failed to persist local session:', error);
    });

    if (!apiKey) return;
    try {
      await ensureUclawCloudProvider(apiKey);
    } catch (error) {
      logger.warn('[uclaw-auth] Failed to provision provider from device key:', error);
    }
    // Best-effort (never throws): seed default image generation from the same key.
    await ensureUclawCloudImageDefaults(apiKey);
  }

  /**
   * 换掉本机凭证（旧的当场作废，余额跟着钱包走，不跟着 key 走）。
   *
   * 用在「key 可能泄露了」——老体系下这件事做不到，指纹算出来的 key 换不掉。
   * 失败时抛错让界面显示原因：这是用户主动点的，静默失败比报错更糟。
   */
  async rotateKey(): Promise<{ apiKey: string; message: string }> {
    const result = await rotateDeviceKey();
    await this.applyKey(result.apiKey);
    return result;
  }

  /**
   * 填入一把已有的凭证（换电脑 / 另一份安装 / 官网生成的那把）。
   *
   * 验通了才落盘，见 `adoptDeviceKey`。
   */
  async adoptKey(key: string): Promise<{ apiKey: string; message: string }> {
    const result = await adoptDeviceKey(key);
    await this.applyKey(result.apiKey);
    return result;
  }

  async ensureProviderFromSavedSession(gatewayManager?: GatewayManager): Promise<UclawAuthStatus> {
    const status = await this.getStatus();
    if (!status.authenticated) {
      return status;
    }
    const session = await this.store.getSession();
    if (session?.apiKey) {
      await ensureUclawCloudProvider(session.apiKey, gatewayManager);
    }
    return status;
  }

  async getBalance(): Promise<UclawBalance> {
    const session = await this.store.getSession();
    if (!session?.apiKey) {
      return { available: false, error: 'not_logged_in' };
    }
    const headers = { Authorization: `Bearer ${session.apiKey}` };
    const baseUrl = resolveBalanceOrigin();
    try {
      const usage = tokenUsagePayload(await this.fetchImpl(joinUrl(baseUrl, '/api/usage/token/'), {
        method: 'GET',
        headers,
        signal: timeoutSignal(),
      }).then((res) => readJsonResponse<Record<string, unknown>>(res)));
      const remainTokens = tokenCount(usage.total_available);
      const usedTokens = tokenCount(usage.total_used);
      const quotaTokens = tokenCount(usage.total_granted);
      return {
        available: remainTokens !== undefined,
        remainTokens,
        quotaTokens,
        usedTokens,
        apiKeyMasked: maskApiKey(session.apiKey),
        updatedAt: Date.now(),
      };
    } catch (error) {
      logger.warn('[uclaw-auth] Failed to load balance:', error);
      return {
        available: false,
        apiKeyMasked: maskApiKey(session.apiKey),
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  async getRechargeUrl(): Promise<{ url: string }> {
    const session = await this.store.getSession();
    if (!session?.apiKey) {
      throw new Error('not_logged_in');
    }
    const payBaseUrl = process.env.UCLAW_PAY_BASE_URL?.trim() || 'https://api.u-claw.org';
    const url = new URL('/recharge', payBaseUrl);
    url.searchParams.set('key', session.apiKey);
    return { url: url.toString() };
  }

  async getApiKey(): Promise<{ apiKey: string | null }> {
    const session = await this.store.getSession();
    return { apiKey: session?.apiKey ?? null };
  }
}

export function createUclawAuthService(deps: UclawAuthServiceDeps = {}): UclawAuthService {
  return new UclawAuthService(deps);
}

let sharedServicePromise: Promise<UclawAuthService> | null = null;

export async function getUclawAuthService(): Promise<UclawAuthService> {
  if (!sharedServicePromise) {
    sharedServicePromise = getPersistentUclawAuthStore().then((store) => createUclawAuthService({ store }));
    sharedServicePromise.catch(() => {
      sharedServicePromise = null;
    });
  }
  return sharedServicePromise;
}
