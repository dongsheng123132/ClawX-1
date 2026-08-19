import { logger } from '../../utils/logger';
import { readOpenClawConfig } from '../../utils/channel-config';
import { readOpenAiCompatibleImageRelayState } from '../../utils/openclaw-auth';
import {
  applyOpenAiImageRelaySettings,
  readImageGenerationConfig,
  setImageGenerationConfig,
} from '../../utils/openclaw-image-generation';
import {
  CLAWX_OPENAI_IMAGE_DEFAULT_MODEL,
  CLAWX_OPENAI_IMAGE_DEFAULT_REF,
  CLAWX_OPENAI_IMAGE_PROVIDER_KEY,
} from '../../utils/openclaw-image-relay-constants';
import { detectBestEndpoint, UCLAW_CLOUD_DEFAULT_API_BASE } from './uclaw-cloud-endpoint';

/**
 * Seed the default image-generation stack from the uclaw-cloud account so a
 * fresh portable boot can generate images without manual setup: enable the
 * OpenAI-compatible image relay against the uclaw-cloud endpoint using the
 * fingerprint api key, then point agents.defaults.imageGenerationModel at
 * clawx-openai-image/gpt-image-2.
 *
 * Never overrides user choices: bails when a primary image model is already
 * configured, or when the relay is owned by a non-ClawX provider (legacy
 * models.providers.openai relays users configured themselves).
 */
export async function ensureUclawCloudImageDefaults(apiKey: string, apiBaseUrl?: string): Promise<void> {
  const key = apiKey?.trim();
  if (!key) {
    return;
  }

  try {
    const current = await readImageGenerationConfig();
    if (current.primary) {
      return;
    }

    const config = await readOpenClawConfig();
    const relay = readOpenAiCompatibleImageRelayState(config as Record<string, unknown>);
    if (relay.enabled && relay.providerKey !== CLAWX_OPENAI_IMAGE_PROVIDER_KEY) {
      return;
    }

    if (!relay.enabled) {
      const baseUrl = apiBaseUrl?.trim() || (await detectBestEndpoint().catch(() => ({
        apiBase: UCLAW_CLOUD_DEFAULT_API_BASE,
      }))).apiBase;
      await applyOpenAiImageRelaySettings({
        enabled: true,
        baseUrl,
        apiKey: key,
        model: CLAWX_OPENAI_IMAGE_DEFAULT_MODEL,
      });
    }

    await setImageGenerationConfig({
      primary: CLAWX_OPENAI_IMAGE_DEFAULT_REF,
      fallbacks: [],
      timeoutMs: null,
    });
    logger.info('[uclaw-cloud] Seeded default image generation (relay + primary model)');
  } catch (error) {
    // Image defaults are best-effort — never block provider bootstrap on them.
    logger.warn('[uclaw-cloud] Failed to seed default image generation:', error);
  }
}
