import { logger } from '../utils/logger';
import {
  detectBestEndpoint,
  UCLAW_CLOUD_DEFAULT_PAY_BASE,
  UCLAW_CLOUD_FALLBACK_PAY_BASE,
} from './providers/uclaw-cloud-endpoint';

/**
 * 设备钱包 —— 把「设备身份 / 访问凭证 / 余额」拆成三样东西。
 *
 * # 老体系为什么必须换掉
 *
 * ClawX 原来的凭证是 `sk-${fingerprint}`，fingerprint = sha256(盘Model|序列号|PNPDeviceID)
 * （见 `utils/uclaw-device-fingerprint.ts`），而且**优先读 U 盘自己的序列号**。也就是说：
 *
 * - 我们卖出去的 U 盘，任何人插上读一下它的序列号，就得到那把能花钱的 key；
 * - 这把 key **换不掉** —— 客户端每次从硬件重算出同一把，服务端换了也没用。
 *   某个客户的 key 泄露了，我们只能让他换一个 U 盘。
 *
 * 新体系：凭证由服务端随机签发（`/device/bind`），落在 electron-store 里；
 * 硬件指纹降级成「认领老客户钱包」的一次性凭据，认领完永久作废。
 *
 * # 🔴 这里有个不能装作解决了的窗口
 *
 * 老客户升级**之前**，谁先拿到他的 U 盘序列号、谁先调 migrate，钱包就归谁。
 * 无账号体系下服务端分不出「本人」和「知道他序列号的人」。注意这不是新增的风险 ——
 * 今天任何人拿到那把指纹 key 就能直接把余额花光；迁移只是把「以后」堵上。
 *
 * # 和 U-King 是同一套服务端
 *
 * 两边都打 pay-server 的 `/device/*`，语义、状态机、两阶段提交完全一致。
 * 改协议时两边必须同步改 —— 服务端是唯一真相源，客户端只是它的两个调用方。
 */

const STORE_NAME = 'uclaw-device';
const NETWORK_TIMEOUT_MS = 20_000;

export const KEY_KIND_RANDOM = 'random';
export const KEY_KIND_FINGERPRINT = 'fingerprint';

const PENDING_ROTATE = 'rotate';
const PENDING_MIGRATE = 'migrate';

export type DeviceWalletState = {
  /** 当前该拿去用的凭证。 */
  key: string;
  /** `random` = 服务端签发；`fingerprint` = 还没迁移的老状态。 */
  keyKind: string;
  walletId: string;
  /** 已 mint 但还没生效的新凭证（两阶段提交的中间态）。 */
  pendingKey: string;
  pendingKind: string;
  /**
   * 轮换/迁移的源 key。收尾 commit 要用它，**不能靠「当前 key」推** ——
   * 崩在转正之后、commit 之前时，当前 key 已经是新的了。
   */
  pendingFrom: string;
  /**
   * 🔴 这台机器迁移过、但本地配置丢了 —— 老余额技术上找不回来。
   * 界面必须据此明说「凭充值订单号联系客服」，不能默默给个 ¥0 的新钱包
   * 让客户以为钱蒸发了。丢状态不可怕，丢了还装作没丢才可怕。
   */
  legacyUnrecoverable: boolean;
};

const EMPTY_STATE: DeviceWalletState = {
  key: '',
  keyKind: KEY_KIND_FINGERPRINT,
  walletId: '',
  pendingKey: '',
  pendingKind: '',
  pendingFrom: '',
  legacyUnrecoverable: false,
};

type StoreShape = { device?: Partial<DeviceWalletState> };

export interface DeviceWalletStore {
  get(): Promise<DeviceWalletState>;
  set(state: DeviceWalletState): Promise<void>;
}

export function createMemoryDeviceWalletStore(initial?: Partial<DeviceWalletState>): DeviceWalletStore {
  let state: DeviceWalletState = { ...EMPTY_STATE, ...initial };
  return {
    async get() {
      return { ...state };
    },
    async set(next) {
      state = { ...next };
    },
  };
}

let persistentStorePromise: Promise<DeviceWalletStore> | null = null;

async function createPersistentDeviceWalletStore(): Promise<DeviceWalletStore> {
  const Store = (await import('electron-store')).default;
  // clearInvalidConfig：半截写坏的文件（U 盘拔早了）必须退化成「还没绑定」，
  // 而不是永远抛异常把启动卡死。代价是可能重新绑一个钱包 —— 比起启动不了，这个能接受。
  const store = new Store<StoreShape>({ name: STORE_NAME, clearInvalidConfig: true });
  return {
    async get() {
      return { ...EMPTY_STATE, ...(store.get('device') ?? {}) };
    },
    async set(state) {
      store.set('device', state);
    },
  };
}

async function getPersistentStore(): Promise<DeviceWalletStore> {
  if (!persistentStorePromise) {
    persistentStorePromise = createPersistentDeviceWalletStore();
    // 别缓存一个已经 reject 的 promise：U 盘上文件被临时锁住是常事，
    // 缓存了就等于这次启动之后再也拿不到凭证。
    persistentStorePromise.catch(() => {
      persistentStorePromise = null;
    });
  }
  return persistentStorePromise;
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

type DeviceResponse = {
  status: number;
  body: { walletId?: string; apiKey?: string; balanceTokens?: number; error?: string; message?: string };
};

async function payBases(): Promise<string[]> {
  const envPay = process.env.UCLAW_PAY_BASE_URL?.trim();
  if (envPay) return [envPay];
  const detected = await detectBestEndpoint().catch(() => null);
  const preferred = detected?.payBase;
  const all = [preferred, UCLAW_CLOUD_DEFAULT_PAY_BASE, UCLAW_CLOUD_FALLBACK_PAY_BASE].filter(
    (x): x is string => !!x,
  );
  return Array.from(new Set(all));
}

function joinUrl(baseUrl: string, path: string): string {
  return `${baseUrl.replace(/\/+$/, '')}${path.startsWith('/') ? path : `/${path}`}`;
}

/**
 * 打 pay-server 的设备端点，多个 host 依次试。
 *
 * **状态码不能丢** —— migrate 的 404 和 409 是两个完全不同的处置
 * （当新机器绑 / 提示凭订单号找回），只看 body 分不出来。
 *
 * 4xx 不换 host 重试：那是服务端明确的判决，换个域名再问一遍只会得到同一个答案。
 * 只有网络失败和 5xx 才退到下一个 host。
 */
async function devicePost(
  path: string,
  payload: Record<string, unknown>,
  fetchImpl: typeof fetch = fetch,
): Promise<DeviceResponse> {
  let lastError = 'no endpoint';
  for (const base of await payBases()) {
    try {
      const response = await fetchImpl(joinUrl(base, path), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(NETWORK_TIMEOUT_MS),
      });
      const body = (await response.json().catch(() => ({}))) as DeviceResponse['body'];
      if (response.status < 500) {
        return { status: response.status, body: body ?? {} };
      }
      lastError = `HTTP ${response.status}`;
    } catch (error) {
      lastError = String(error);
    }
  }
  throw new Error(`${path} 请求失败：${lastError}`);
}

/**
 * 这个 404 是「路由不存在」还是「业务上没找到」？
 *
 * 两者处置相反：路由不存在 = 服务端还没升级，退回老路；业务没找到 = 服务端认得这个
 * 接口，只是不认识这把 key。判据是 body 里有没有我们自己写的 `error` 字段 ——
 * gin 的默认 404 是纯文本 `404 page not found`，解析成 JSON 会得到空对象。
 */
function isRouteMissing(res: DeviceResponse): boolean {
  return res.status === 404 && !res.body?.error;
}

// ---------------------------------------------------------------------------
// 收敛
// ---------------------------------------------------------------------------

export type EnsureResult = {
  /** 该拿去配 provider 的凭证。拿不到时是空串（调用方照旧放行，只是不自动配 key）。 */
  apiKey: string;
  walletId: string;
  keyKind: string;
  /** 见 DeviceWalletState.legacyUnrecoverable。 */
  legacyUnrecoverable: boolean;
};

export type EnsureDeps = {
  store?: DeviceWalletStore;
  fetch?: typeof fetch;
  /** 只读校验一把 key 是否真的可用。默认查订阅状态 —— **不消耗额度**。 */
  verifyKey?: (apiKey: string) => Promise<boolean>;
};

/**
 * 首启收敛：绑定 / 迁移 / 把上次没走完的收尾。
 *
 * **绝不抛异常**：凭证拿不到时返回空串，调用方照旧放行（用户还能手动配模型）。
 * 一个联网抖动不该让 ClawX 起不来。
 */
export async function ensureDeviceKey(
  fingerprintKey: string | null,
  deps: EnsureDeps = {},
): Promise<EnsureResult> {
  const fetchImpl = deps.fetch ?? fetch;
  const verify = deps.verifyKey ?? defaultVerifyKey;

  // 🔴 开存储必须也在保护之内。`new Store()` 会抛 —— 目录不可写、U 盘拔了、
  // 配置文件被别的进程锁着，都会。抛出去的话 `getStatus()` 跟着抛，渲染端就
  // 永远停在「正在校验授权」那一屏（正是 delta 26 要求绝不能出现的死法）。
  let store: DeviceWalletStore;
  let state: DeviceWalletState;
  try {
    store = deps.store ?? (await getPersistentStore());
    state = await store.get();
  } catch (error) {
    logger.warn('[uclaw-device] 打不开设备钱包存储，本次启动退回指纹 key:', error);
    return {
      apiKey: fingerprintKey ?? '',
      walletId: '',
      keyKind: KEY_KIND_FINGERPRINT,
      legacyUnrecoverable: false,
    };
  }

  try {
    // ① 有没有上次没走完的？先收尾 —— 半途的状态每多活一次启动，
    //    就多一次「客户端和服务端谁是对的」的分歧机会。
    if (state.pendingKey) {
      state = await finishPending(state, store, fetchImpl, verify);
    }

    // ② 已经是随机凭证 → 完事。
    if (state.keyKind === KEY_KIND_RANDOM && state.key) {
      return toResult(state);
    }

    // ③ 老客户 / 全新机器：拿指纹 key 去认领。
    if (!fingerprintKey) {
      // 读不到硬件指纹（非 Windows 的开发环境等）：没有可认领的老钱包，直接绑一个新的。
      state = await bindFresh(store, fetchImpl, '', false);
      return toResult(state);
    }

    const hwHint = fingerprintKey.replace(/^sk-/, '').slice(0, 16);
    const res = await devicePost(
      '/device/migrate',
      { fingerprintKey, hwHint, platform: process.platform, channel: 'clawx' },
      fetchImpl,
    );

    if (isRouteMissing(res)) {
      // 服务端还没部署 /device/*。**客户端可能比服务端先发出去** ——
      // 退不回去就等于新版一装上就没 key。等存量升完再删这段。
      return legacyFallback(state, store, fingerprintKey);
    }
    if (res.status === 404) {
      state = await bindFresh(store, fetchImpl, hwHint, false);
      return toResult(state);
    }
    if (res.status === 409) {
      // 迁过了、本地配置没了。建个新钱包，但**把这件事标出来**让界面去说。
      logger.warn('[uclaw-device] 本机配置曾丢失，老余额需凭订单号人工找回');
      state = await bindFresh(store, fetchImpl, hwHint, true);
      return toResult(state);
    }
    if (res.status === 200 && res.body.apiKey) {
      const staged: DeviceWalletState = {
        ...state,
        // 🔴 `key` 必须在这里就落成指纹 key。commit 之前它**才是**当前有效的凭证 ——
        // 漏了这一步的话，新 key 验不过时 toResult 会返回空串，客户端就变成
        // 「一把凭证都没有」，而服务端那边指纹 key 明明还好好的。
        // （Rust 侧没这个洞是因为 current_key() 有 fingerprint 兜底，这边没有。）
        key: state.key || fingerprintKey,
        keyKind: state.keyKind || KEY_KIND_FINGERPRINT,
        walletId: res.body.walletId ?? state.walletId,
        pendingKey: res.body.apiKey,
        pendingKind: PENDING_MIGRATE,
        pendingFrom: fingerprintKey,
      };
      await store.set(staged);
      state = await finishPending(staged, store, fetchImpl, verify);
      return toResult(state);
    }
    logger.warn('[uclaw-device] migrate 返回了预期外的结果:', res.status, res.body?.error);
  } catch (error) {
    logger.warn('[uclaw-device] 收敛失败，下次启动重试:', error);
  }

  // 收敛没成功：能用什么用什么，绝不返回空把用户卡在「没有 key」。
  if (state.key) return toResult(state);
  return { apiKey: fingerprintKey ?? '', walletId: '', keyKind: KEY_KIND_FINGERPRINT, legacyUnrecoverable: false };
}

/** 把 pending 走完：验通新 key → commit → 转正。 */
async function finishPending(
  state: DeviceWalletState,
  store: DeviceWalletStore,
  fetchImpl: typeof fetch,
  verify: (apiKey: string) => Promise<boolean>,
): Promise<DeviceWalletState> {
  const pending = state.pendingKey;
  if (!pending) return state;

  // 验证走**只读**查询，不消耗额度。验不过就保留现状（旧 key 还能用），下次重试。
  if (!(await verify(pending))) {
    logger.warn('[uclaw-device] 新密钥还没生效，保留旧密钥，下次重试');
    return state;
  }

  const from = state.pendingFrom || state.key;
  const path = state.pendingKind === PENDING_ROTATE ? '/device/rotate/commit' : '/device/migrate/commit';
  const payload =
    state.pendingKind === PENDING_ROTATE
      ? { currentKey: from, newKey: pending }
      : { fingerprintKey: from, newKey: pending };

  // pendingKind 缺失（老文件 / 写坏了）时**不猜**：两条链路对「源 key 之后还能不能用」
  // 的处置是相反的，猜错会打到另一条上。
  if (state.pendingKind !== PENDING_ROTATE && state.pendingKind !== PENDING_MIGRATE) {
    logger.warn('[uclaw-device] pendingKind 缺失，不猜是哪一种，等人工');
    return state;
  }

  const res = await devicePost(path, payload, fetchImpl);
  if (res.status !== 200) {
    logger.warn('[uclaw-device] commit 失败，保留旧密钥:', res.status, res.body?.error);
    return state;
  }

  const next: DeviceWalletState = {
    ...state,
    key: pending,
    keyKind: KEY_KIND_RANDOM,
    pendingKey: '',
    pendingKind: '',
    pendingFrom: '',
  };
  await store.set(next);
  return next;
}

/**
 * 绑一个全新的钱包。
 *
 * **刻意不收旧 state** —— 走到这里说明旧状态要么不存在、要么已经作废（指纹 key 迁过了）。
 * 从头构造一份，才不会把 pendingKey / legacyUnrecoverable 这类陈旧位带进新钱包。
 */
async function bindFresh(
  store: DeviceWalletStore,
  fetchImpl: typeof fetch,
  hwHint: string,
  legacyLost: boolean,
): Promise<DeviceWalletState> {
  const res = await devicePost(
    '/device/bind',
    { hwHint, platform: process.platform, channel: 'clawx' },
    fetchImpl,
  );
  if (res.status !== 200 || !res.body.apiKey) {
    throw new Error(`bind 失败：HTTP ${res.status} ${res.body?.error ?? ''}`);
  }
  const next: DeviceWalletState = {
    key: res.body.apiKey,
    keyKind: KEY_KIND_RANDOM,
    walletId: res.body.walletId ?? '',
    pendingKey: '',
    pendingKind: '',
    pendingFrom: '',
    legacyUnrecoverable: legacyLost,
  };
  await store.set(next);
  return next;
}

/** 老路：指纹 key 直接当凭证。只在服务端还没部署 `/device/*` 时走。 */
async function legacyFallback(
  state: DeviceWalletState,
  store: DeviceWalletStore,
  fingerprintKey: string,
): Promise<EnsureResult> {
  const next: DeviceWalletState = { ...state, key: fingerprintKey, keyKind: KEY_KIND_FINGERPRINT };
  await store.set(next);
  return toResult(next);
}

function toResult(state: DeviceWalletState): EnsureResult {
  return {
    apiKey: state.key,
    walletId: state.walletId,
    keyKind: state.keyKind,
    legacyUnrecoverable: state.legacyUnrecoverable,
  };
}

/**
 * 默认的「这把 key 能用吗」：查订阅状态。**只读，不消耗额度** ——
 * 用真实模型调用来验的话，一把 0 余额的新 key 永远验不过。
 */
async function defaultVerifyKey(apiKey: string): Promise<boolean> {
  const endpoint = await detectBestEndpoint().catch(() => null);
  const apiBase = endpoint?.apiBase ?? 'https://api.u-claw.org.cn/v1';
  try {
    const res = await fetch(joinUrl(apiBase, '/dashboard/billing/subscription'), {
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(NETWORK_TIMEOUT_MS),
    });
    return res.ok;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// 主动轮换
// ---------------------------------------------------------------------------

/**
 * 填入一把已有的访问密钥（换电脑 / 这台机器上的另一份安装 / 官网自己生成的那把）。
 *
 * # 为什么这件事这么简单
 *
 * 它**不需要任何服务端调用**，除了验一次这把 key 真的能用。凭证的本质是「一张充值卡」：
 * 谁拿着谁能花，服务端认的是卡本身，不关心它躺在哪台机器上。所以「把 A 电脑的 key
 * 抄到 B 电脑」= 把字符串写进配置，没有第二步。
 *
 * 这也是为什么**不做恢复码**：key 自己就是那张要备份的东西，再包一层「用来换 key 的码」
 * 只是多一个可丢的东西。
 *
 * 和 U-King 的 `device::adopt_device_key` 是同一套语义，改一边必须改另一边。
 */
export async function adoptDeviceKey(
  key: string,
  deps: EnsureDeps = {},
): Promise<{ apiKey: string; message: string }> {
  const store = deps.store ?? (await getPersistentStore());
  const verify = deps.verifyKey ?? defaultVerifyKey;
  const trimmed = (key ?? '').trim();

  if (!trimmed) throw new Error('请先填入密钥');
  // 只做最松的形状检查 —— 真正的判据是下面那次验证。
  // 卡格式会误伤：老 key 有 sk-uc- / sk-xp- 等历史前缀，官网生成的长度也未必一样。
  if (!trimmed.startsWith('sk-') || trimmed.length < 8) {
    throw new Error('这不像一把虾盘云密钥（应以 sk- 开头）');
  }
  if (/\s/.test(trimmed)) throw new Error('密钥里混进了空格或换行，请重新复制');

  // 唯一的判据：服务端认不认它。**认了才落盘** —— 填错一个字符就静默保存的话，
  // 客户会得到一台「看起来配好了、一发消息就报错」的机器，而报错指向的是模型不是 key。
  if (!(await verify(trimmed))) {
    throw new Error('这把密钥用不了，没有保存');
  }

  const state = await store.get();
  await store.set({
    ...state,
    key: trimmed,
    keyKind: KEY_KIND_RANDOM, // 服务端认得的 key，下次启动别再拿它去跑迁移
    walletId: '', // 别人的钱包 id 我们不知道，也不需要知道
    pendingKey: '',
    pendingKind: '',
    pendingFrom: '',
    // 换了一把能用的 key，之前那句「老余额找不回」就不该再挂着
    legacyUnrecoverable: false,
  });
  return { apiKey: trimmed, message: '已启用这把密钥' };
}

/**
 * 用户点「更新访问密钥」。两步：mint → 验通 → commit。
 *
 * **失败必须原样抛出来**，不能吞。静默失败会让用户以为换过了、其实旧 key 还在到处能用 ——
 * 「以为自己安全」比「知道自己不安全」更糟。
 */
export async function rotateDeviceKey(deps: EnsureDeps = {}): Promise<{ apiKey: string; message: string }> {
  const store = deps.store ?? (await getPersistentStore());
  const fetchImpl = deps.fetch ?? fetch;
  const verify = deps.verifyKey ?? defaultVerifyKey;
  let state = await store.get();

  if (state.keyKind !== KEY_KIND_RANDOM || !state.key) {
    throw new Error('这台设备还没升级到新的密钥体系，请先联网启动一次');
  }

  // 有没有上次没走完的？有就直接续，别再 mint 一把（会在服务端堆没人用的 token）。
  if (!state.pendingKey) {
    const res = await devicePost('/device/rotate', { currentKey: state.key }, fetchImpl);
    if (res.status !== 200 || !res.body.apiKey) {
      throw new Error(`更新密钥失败：HTTP ${res.status} ${res.body?.error ?? ''}`);
    }
    state = {
      ...state,
      walletId: res.body.walletId ?? state.walletId,
      pendingKey: res.body.apiKey,
      pendingKind: PENDING_ROTATE,
      pendingFrom: state.key,
    };
    await store.set(state);
  }

  const before = state.key;
  state = await finishPending(state, store, fetchImpl, verify);
  if (state.key === before) {
    throw new Error('新密钥验证未通过，已保留旧密钥，请稍后重试');
  }
  return { apiKey: state.key, message: '已更新访问密钥，余额已保留' };
}
