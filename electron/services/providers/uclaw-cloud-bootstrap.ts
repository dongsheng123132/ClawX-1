import type { GatewayManager } from '../../gateway/manager';
import { getApiKey } from '../../utils/secure-storage';
import { logger } from '../../utils/logger';
import { ensureProviderStoreMigrated } from './provider-migration';
import { listProviderAccounts } from './provider-store';
import { getProviderService } from './provider-service';
import { syncDefaultProviderToRuntime } from './provider-runtime-sync';
import { ensureUclawCloudImageDefaults } from './uclaw-cloud-image-defaults';
import {
  detectBestEndpoint,
  UCLAW_CLOUD_DEFAULT_API_BASE,
  UCLAW_CLOUD_DEFAULT_PAY_BASE,
  UCLAW_CLOUD_FALLBACK_PAY_BASE,
} from './uclaw-cloud-endpoint';

const UCLAW_CLOUD_PROVIDER_ID = 'uclaw-cloud';
const UCLAW_CLOUD_NETWORK_TIMEOUT_MS = 10_000;

/**
 * 老的 `/recharge/activate` 共享口令。
 *
 * 🔴 **不再有硬编码默认值。** 它以前是 `'uclaw2026activate'` 写死在源码里 ——
 * 只要这个仓库公开，任何人都能拿任意随机串当「指纹」批量领赠送额度，
 * 唯一挡着的只有服务端每 IP 的限流。
 *
 * 现在凭证走设备钱包（`uclaw-device-wallet.ts` 的 `/device/bind`），这条老路只在
 * 服务端还没部署 `/device/*` 时当兜底。官方构建可以通过 env 注入口令保住那个过渡窗口；
 * 开源构建里它是空的，于是整段直接跳过 —— **少一次调用，好过泄一个口令**。
 */
function activationSecret(): string {
  return process.env.UCLAW_ACTIVATE_SECRET?.trim() ?? '';
}

function joinUrl(baseUrl: string, path: string): string {
  const normalizedBaseUrl = baseUrl.replace(/\/+$/, '');
  const normalizedPath = path.startsWith('/') ? path : `/${path}`;
  return `${normalizedBaseUrl}${normalizedPath}`;
}

async function readUclawCloudSubscriptionStatus(baseUrl: string, apiKey: string): Promise<Response | null> {
  try {
    return await fetch(joinUrl(baseUrl, '/dashboard/billing/subscription'), {
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(UCLAW_CLOUD_NETWORK_TIMEOUT_MS),
    });
  } catch (error) {
    logger.warn('[uclaw-cloud] Failed to read startup subscription status:', error);
    return null;
  }
}

async function activateAtEndpoint(apiKey: string, payBase: string): Promise<boolean> {
  const secret = activationSecret();
  if (!secret) return false; // 没配口令就不打这个端点，见 activationSecret 的注释
  try {
    const response = await fetch(joinUrl(payBase, '/recharge/activate'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ apiKey, secret }),
      signal: AbortSignal.timeout(UCLAW_CLOUD_NETWORK_TIMEOUT_MS),
    });

    if (!response.ok) {
      logger.warn(`[uclaw-cloud] Activation at ${payBase} failed with status ${response.status}`);
      return false;
    }

    const payload = await response.json().catch(() => null) as { activated?: boolean } | null;
    return payload?.activated === true;
  } catch (error) {
    logger.warn(`[uclaw-cloud] Activation at ${payBase} threw:`, error);
    return false;
  }
}

async function tryActivateUclawCloudInitialQuota(apiKey: string): Promise<boolean> {
  const envPay = process.env.UCLAW_PAY_BASE_URL?.trim();
  const endpoints = envPay
    ? [envPay]
    : Array.from(new Set([UCLAW_CLOUD_DEFAULT_PAY_BASE, UCLAW_CLOUD_FALLBACK_PAY_BASE]));

  const results = await Promise.all(endpoints.map((endpoint) => activateAtEndpoint(apiKey, endpoint)));
  return results.some(Boolean);
}

async function ensureUclawCloudInitialQuota(apiKey: string, baseUrl: string): Promise<void> {
  const subscriptionResponse = await readUclawCloudSubscriptionStatus(baseUrl, apiKey);
  if (!subscriptionResponse || subscriptionResponse.ok) {
    return;
  }

  const activated = await tryActivateUclawCloudInitialQuota(apiKey);
  if (activated) {
    logger.info('[uclaw-cloud] Activated initial quota during startup bootstrap');
  } else {
    logger.warn('[uclaw-cloud] Startup bootstrap could not activate initial quota');
  }
}

async function resolveBootstrapProbeBaseUrl(accountBaseUrl?: string): Promise<string> {
  const trimmed = accountBaseUrl?.trim();
  if (trimmed && trimmed !== UCLAW_CLOUD_DEFAULT_API_BASE) {
    return trimmed;
  }

  const endpoint = await detectBestEndpoint().catch((error) => {
    logger.warn('[uclaw-cloud] Endpoint detection failed, using default endpoint:', error);
    return { apiBase: UCLAW_CLOUD_DEFAULT_API_BASE };
  });
  return endpoint.apiBase;
}

export async function ensureUclawCloudDefaultBootstrap(
  gatewayManager?: GatewayManager,
): Promise<void> {
  await ensureProviderStoreMigrated();

  const providerService = getProviderService();
  const defaultAccountId = await providerService.getDefaultAccountId();
  const storeAccounts = await listProviderAccounts();

  if (defaultAccountId) {
    const defaultAccount = storeAccounts.find((account) => account.id === defaultAccountId) ?? null;
    if (defaultAccount?.vendorId !== UCLAW_CLOUD_PROVIDER_ID) {
      logger.info('[uclaw-cloud] bootstrap skipped because a default account already exists', {
        defaultAccountId,
      });
      return;
    }

    const existingApiKey = (await getApiKey(defaultAccount.id))?.trim();
    if (!existingApiKey) {
      logger.info('[uclaw-cloud] bootstrap skipped because login api key is missing');
      return;
    }

    const probeBaseUrl = await resolveBootstrapProbeBaseUrl(defaultAccount.baseUrl);
    await ensureUclawCloudInitialQuota(existingApiKey, probeBaseUrl);
    await syncDefaultProviderToRuntime(defaultAccount.id, gatewayManager);
    await ensureUclawCloudImageDefaults(existingApiKey, probeBaseUrl);
    logger.info('[uclaw-cloud] synced startup default provider account', {
      accountId: defaultAccount.id,
    });
    return;
  }

  logger.info('[uclaw-cloud] bootstrap skipped until device-fingerprint provision creates the uclaw-cloud account');
}
