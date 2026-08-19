import { create } from 'zustand';
import { hostApi } from '@/lib/host-api';

export type UclawDealerInfo = {
  dealer_key?: string;
  name?: string;
  marker?: string;
  description?: string;
  short_name?: string;
  version?: string;
  [key: string]: unknown;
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
   * 界面必须据此明说「凭充值订单号联系客服」，不能默默给个 ¥0 的新钱包
   * 让客户以为钱蒸发了。
   */
  legacyUnrecoverable?: boolean;
};

type UclawAuthState = {
  status: UclawAuthStatus | null;
  balance: UclawBalance | null;
  loading: boolean;
  error: string | null;
  init: () => Promise<void>;
  refreshStatus: () => Promise<void>;
  refreshBalance: () => Promise<void>;
  getRechargeUrl: () => Promise<string>;
  getApiKey: () => Promise<string | null>;
  /** 换一把凭证，旧的当场作废。失败时抛错，错误信息是给用户看的原话。 */
  rotateKey: () => Promise<string>;
  /** 填入一把已有凭证（换电脑 / 另一份安装）。验通了才落盘。 */
  adoptKey: (key: string) => Promise<string>;
};


function toMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export const useUclawAuthStore = create<UclawAuthState>((set, get) => ({
  status: null,
  balance: null,
  loading: false,
  error: null,

  init: async () => get().refreshStatus(),

  refreshStatus: async () => {
    set({ loading: true, error: null });
    try {
      const status = await hostApi.uclaw.status();
      set({ status, balance: status.balance ?? null });
      if (status.authenticated) {
        void get().refreshBalance();
      }
    } catch (error) {
      set({ error: toMessage(error) });
    } finally {
      set({ loading: false });
    }
  },

  refreshBalance: async () => {
    try {
      const balance = await hostApi.uclaw.balance();
      set({ balance });
    } catch (error) {
      set({
        balance: {
          available: false,
          apiKeyMasked: get().status?.apiKeyMasked,
          error: toMessage(error),
        },
      });
    }
  },

  getRechargeUrl: async () => {
    const result = await hostApi.uclaw.rechargeUrl();
    return result.url;
  },

  getApiKey: async () => {
    const result = await hostApi.uclaw.apiKey();
    return result.apiKey ?? null;
  },

  rotateKey: async () => {
    const result = await hostApi.uclaw.rotateKey();
    if (!result.success) throw new Error(result.error || '换密钥失败');
    // 换完余额挂在同一个钱包上，但掩码变了 —— 刷一次让界面对上。
    await get().refreshStatus();
    return result.message || '';
  },

  adoptKey: async (key: string) => {
    const result = await hostApi.uclaw.adoptKey({ key });
    if (!result.success) throw new Error(result.error || '密钥保存失败');
    // 换的是另一个钱包，余额整个不一样了，必须重新拉。
    await get().refreshStatus();
    return result.message || '';
  },
}));
