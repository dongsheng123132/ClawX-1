import type { GatewayManager } from '../gateway/manager';
import { getUclawAuthService, type UclawAuthStatus } from '../services/uclaw-auth';

export type UclawStartupAuthResult = {
  allowed: boolean;
  status: UclawAuthStatus;
};

export async function prepareUclawAuthorizedGatewayStart(
  gatewayManager: GatewayManager,
): Promise<UclawStartupAuthResult> {
  const service = await getUclawAuthService();
  const status = await service.ensureProviderFromSavedSession(gatewayManager);
  return {
    allowed: status.authenticated,
    status,
  };
}
