import type { CompleteHostServiceRegistry } from '../main/ipc/host-contract';
import { getUclawAuthService } from './uclaw-auth';

/**
 * 虾盘云 / 设备钱包 / 一键充值 的 typed IPC 服务。
 *
 * 薄壳的做法：挂在上游的 host:invoke 契约上，而不是复活旧的
 * Host API HTTP 服务器（electron/api/，19 个文件，上游 0.4.9 已删）。
 *
 * 换 / 填密钥的失败原因是**写给用户看的**（「这把密钥用不了，没有保存」
 * 这类），所以用 `{ success:false, error }` 回，不抛异常 —— 抛出去经过
 * IPC 序列化和错误归一化之后就不是原话了。
 */
function toMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function createUclawApi(): CompleteHostServiceRegistry['uclaw'] {
  return {
    status: async () => {
      const service = await getUclawAuthService();
      return await service.getStatus();
    },
    balance: async () => {
      const service = await getUclawAuthService();
      return await service.getBalance();
    },
    rechargeUrl: async () => {
      const service = await getUclawAuthService();
      return await service.getRechargeUrl();
    },
    apiKey: async () => {
      const service = await getUclawAuthService();
      return await service.getApiKey();
    },
    rotateKey: async () => {
      const service = await getUclawAuthService();
      try {
        return { success: true, ...(await service.rotateKey()) };
      } catch (error) {
        return { success: false, error: toMessage(error) };
      }
    },
    adoptKey: async (payload) => {
      const service = await getUclawAuthService();
      try {
        return { success: true, ...(await service.adoptKey(payload?.key ?? '')) };
      } catch (error) {
        return { success: false, error: toMessage(error) };
      }
    },
  };
}
