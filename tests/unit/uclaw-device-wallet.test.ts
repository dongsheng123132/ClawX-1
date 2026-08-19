import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  adoptDeviceKey,
  createMemoryDeviceWalletStore,
  ensureDeviceKey,
  KEY_KIND_FINGERPRINT,
  KEY_KIND_RANDOM,
  rotateDeviceKey,
} from '../../electron/services/uclaw-device-wallet';

// 端点探测会打真网。钉死成固定 base，测试才是确定性的。
vi.mock('../../electron/services/providers/uclaw-cloud-endpoint', () => ({
  detectBestEndpoint: async () => ({ apiBase: 'https://pay.test/v1', payBase: 'https://pay.test', origin: 'cn' }),
  UCLAW_CLOUD_DEFAULT_PAY_BASE: 'https://pay.test',
  UCLAW_CLOUD_FALLBACK_PAY_BASE: 'https://pay.test',
}));

vi.mock('../../electron/utils/logger', () => ({
  logger: { warn: () => {}, info: () => {}, error: () => {} },
}));

const FP = `sk-${'a'.repeat(64)}`;

type Route = { status: number; body: Record<string, unknown> };

/** 按「路径 → 依次返回的响应」编排一个假 pay-server，并记下被调用的顺序。 */
function fakeServer(routes: Record<string, Route | Route[]>) {
  const calls: { path: string; body: Record<string, unknown> }[] = [];
  const queues = new Map<string, Route[]>();
  for (const [path, r] of Object.entries(routes)) {
    queues.set(path, Array.isArray(r) ? [...r] : [r]);
  }
  const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
    const path = new URL(String(url)).pathname;
    calls.push({ path, body: JSON.parse(String(init?.body ?? '{}')) });
    const queue = queues.get(path);
    if (!queue || queue.length === 0) {
      return { ok: false, status: 404, json: async () => ({}) } as unknown as Response;
    }
    const next = queue.length > 1 ? queue.shift()! : queue[0];
    return {
      ok: next.status >= 200 && next.status < 300,
      status: next.status,
      json: async () => next.body,
    } as unknown as Response;
  }) as unknown as typeof fetch;
  return { fetchImpl, calls, pathsCalled: () => calls.map((c) => c.path) };
}

const alwaysValid = async () => true;
const neverValid = async () => false;

/** 一个永远打不通的 fetch —— 用在「根本不该走到网络」的用例里。 */
const unreachable = (async () => {
  throw new Error('ENETUNREACH');
}) as unknown as typeof fetch;

describe('ensureDeviceKey — 老客户迁移', () => {
  it('200：拿到新凭证、验通后 commit，指纹 key 不再是凭证', async () => {
    const store = createMemoryDeviceWalletStore();
    const { fetchImpl, pathsCalled } = fakeServer({
      '/device/migrate': { status: 200, body: { walletId: 'wal_1', apiKey: 'sk-new', balanceTokens: 5000 } },
      '/device/migrate/commit': { status: 200, body: { walletId: 'wal_1', balanceTokens: 5000 } },
    });

    const r = await ensureDeviceKey(FP, { store, fetch: fetchImpl, verifyKey: alwaysValid });

    expect(r.apiKey).toBe('sk-new');
    expect(r.keyKind).toBe(KEY_KIND_RANDOM);
    expect(r.walletId).toBe('wal_1');
    expect(r.legacyUnrecoverable).toBe(false);
    expect(pathsCalled()).toEqual(['/device/migrate', '/device/migrate/commit']);

    const saved = await store.get();
    expect(saved.pendingKey).toBe('');
    expect(saved.key).toBe('sk-new');
  });

  it('新 key 验不过时**绝不 commit** —— 旧 key 必须还能用', async () => {
    const store = createMemoryDeviceWalletStore();
    const { fetchImpl, pathsCalled } = fakeServer({
      '/device/migrate': { status: 200, body: { walletId: 'wal_1', apiKey: 'sk-new' } },
      '/device/migrate/commit': { status: 200, body: {} },
    });

    const r = await ensureDeviceKey(FP, { store, fetch: fetchImpl, verifyKey: neverValid });

    expect(pathsCalled()).not.toContain('/device/migrate/commit');
    // 还没转正，仍然拿指纹 key 用 —— 此刻它在服务端依然有效。
    expect(r.apiKey).toBe(FP);
    const saved = await store.get();
    expect(saved.pendingKey).toBe('sk-new'); // 留着，下次启动接着走
  });

  it('404（这台机器从没激活过）→ 绑一个新钱包', async () => {
    const store = createMemoryDeviceWalletStore();
    const { fetchImpl, pathsCalled } = fakeServer({
      '/device/migrate': { status: 404, body: { error: 'unknown key' } },
      '/device/bind': { status: 200, body: { walletId: 'wal_2', apiKey: 'sk-fresh' } },
    });

    const r = await ensureDeviceKey(FP, { store, fetch: fetchImpl, verifyKey: alwaysValid });

    expect(r.apiKey).toBe('sk-fresh');
    expect(r.legacyUnrecoverable).toBe(false);
    expect(pathsCalled()).toEqual(['/device/migrate', '/device/bind']);
  });

  it('409（迁过了但配置丢了）→ 新钱包 + **标记老余额找不回**', async () => {
    const store = createMemoryDeviceWalletStore();
    const { fetchImpl } = fakeServer({
      '/device/migrate': { status: 409, body: { error: 'already-migrated' } },
      '/device/bind': { status: 200, body: { walletId: 'wal_3', apiKey: 'sk-fresh2' } },
    });

    const r = await ensureDeviceKey(FP, { store, fetch: fetchImpl, verifyKey: alwaysValid });

    expect(r.apiKey).toBe('sk-fresh2');
    // 这一位必须为 true —— 界面靠它提示「凭充值订单号联系客服」。
    // 默默给个 ¥0 的新钱包，客户只会以为钱蒸发了。
    expect(r.legacyUnrecoverable).toBe(true);
  });

  it('服务端还没部署 /device/* → 退回老路，指纹 key 继续当凭证', async () => {
    const store = createMemoryDeviceWalletStore();
    // gin 的默认 404 是纯文本，解析成 JSON 是空对象 —— 没有我们自己的 error 字段。
    const { fetchImpl, pathsCalled } = fakeServer({
      '/device/migrate': { status: 404, body: {} },
    });

    const r = await ensureDeviceKey(FP, { store, fetch: fetchImpl, verifyKey: alwaysValid });

    expect(r.apiKey).toBe(FP);
    expect(r.keyKind).toBe(KEY_KIND_FINGERPRINT);
    expect(pathsCalled()).toEqual(['/device/migrate']); // 没去打 bind
  });

  it('读不到硬件指纹（非 Windows 开发环境）→ 直接绑新钱包，不打 migrate', async () => {
    const store = createMemoryDeviceWalletStore();
    const { fetchImpl, pathsCalled } = fakeServer({
      '/device/bind': { status: 200, body: { walletId: 'wal_4', apiKey: 'sk-dev' } },
    });

    const r = await ensureDeviceKey(null, { store, fetch: fetchImpl, verifyKey: alwaysValid });

    expect(r.apiKey).toBe('sk-dev');
    expect(pathsCalled()).toEqual(['/device/bind']);
  });

  it('已经是随机凭证 → 一个网络请求都不发', async () => {
    const store = createMemoryDeviceWalletStore({ key: 'sk-existing', keyKind: KEY_KIND_RANDOM, walletId: 'wal_9' });
    const { fetchImpl, pathsCalled } = fakeServer({});

    const r = await ensureDeviceKey(FP, { store, fetch: fetchImpl, verifyKey: alwaysValid });

    expect(r.apiKey).toBe('sk-existing');
    expect(pathsCalled()).toEqual([]);
  });

  it('网络整个不通时**不能返回空 key** —— 宁可给老的，也不能让用户卡在「没有 key」', async () => {
    const store = createMemoryDeviceWalletStore();
    const fetchImpl = (async () => {
      throw new Error('ENETUNREACH');
    }) as unknown as typeof fetch;

    const r = await ensureDeviceKey(FP, { store, fetch: fetchImpl, verifyKey: alwaysValid });

    expect(r.apiKey).toBe(FP);
  });

  it('存储自己开不起来时**也不能抛** —— 抛了渲染端就停在「正在校验授权」', async () => {
    // 目录不可写 / U 盘拔了 / 配置被别的进程锁着，`new Store()` 都会抛。
    const store = {
      get: async () => {
        throw new Error('EACCES: permission denied');
      },
      set: async () => {},
    };

    const r = await ensureDeviceKey(FP, { store, fetch: unreachable, verifyKey: alwaysValid });

    expect(r.apiKey).toBe(FP);
    expect(r.keyKind).toBe(KEY_KIND_FINGERPRINT);
  });

  it('存储开不起来、又读不到指纹 → 空 key，但仍然是正常返回而不是抛', async () => {
    const store = {
      get: async () => {
        throw new Error('EACCES: permission denied');
      },
      set: async () => {},
    };

    const r = await ensureDeviceKey(null, { store, fetch: unreachable, verifyKey: alwaysValid });

    expect(r.apiKey).toBe('');
  });
});

describe('ensureDeviceKey — 收尾上次没走完的', () => {
  it('启动时先把 pending 走完，再判断要不要迁移', async () => {
    const store = createMemoryDeviceWalletStore({
      key: FP,
      keyKind: KEY_KIND_FINGERPRINT,
      pendingKey: 'sk-staged',
      pendingKind: 'migrate',
      pendingFrom: FP,
    });
    const { fetchImpl, pathsCalled } = fakeServer({
      '/device/migrate/commit': { status: 200, body: { walletId: 'wal_1' } },
    });

    const r = await ensureDeviceKey(FP, { store, fetch: fetchImpl, verifyKey: alwaysValid });

    expect(r.apiKey).toBe('sk-staged');
    expect(r.keyKind).toBe(KEY_KIND_RANDOM);
    // 收完尾就完事了，不该再打一次 migrate
    expect(pathsCalled()).toEqual(['/device/migrate/commit']);
  });

  it('pendingKind 缺失时**不猜**是轮换还是迁移', async () => {
    const store = createMemoryDeviceWalletStore({
      key: 'sk-old',
      keyKind: KEY_KIND_RANDOM,
      pendingKey: 'sk-staged',
      pendingKind: '', // 老文件 / 写坏了
      pendingFrom: 'sk-old',
    });
    const { fetchImpl, pathsCalled } = fakeServer({
      '/device/rotate/commit': { status: 200, body: {} },
      '/device/migrate/commit': { status: 200, body: {} },
    });

    const r = await ensureDeviceKey(FP, { store, fetch: fetchImpl, verifyKey: alwaysValid });

    // 两条链路对「源 key 之后还能不能用」的处置相反，猜错会打到另一条上。
    expect(pathsCalled()).toEqual([]);
    expect(r.apiKey).toBe('sk-old');
  });
});

describe('rotateDeviceKey', () => {
  beforeEach(() => vi.restoreAllMocks());

  it('mint → 验通 → commit，旧 key 换掉', async () => {
    const store = createMemoryDeviceWalletStore({ key: 'sk-old', keyKind: KEY_KIND_RANDOM, walletId: 'wal_1' });
    const { fetchImpl, pathsCalled, calls } = fakeServer({
      '/device/rotate': { status: 200, body: { walletId: 'wal_1', apiKey: 'sk-rotated' } },
      '/device/rotate/commit': { status: 200, body: { balanceTokens: 1234 } },
    });

    const r = await rotateDeviceKey({ store, fetch: fetchImpl, verifyKey: alwaysValid });

    expect(r.apiKey).toBe('sk-rotated');
    expect(pathsCalled()).toEqual(['/device/rotate', '/device/rotate/commit']);
    expect(calls[1].body).toEqual({ currentKey: 'sk-old', newKey: 'sk-rotated' });
    expect((await store.get()).key).toBe('sk-rotated');
  });

  it('新 key 验不过时**抛错**，且旧 key 原封不动', async () => {
    const store = createMemoryDeviceWalletStore({ key: 'sk-old', keyKind: KEY_KIND_RANDOM });
    const { fetchImpl, pathsCalled } = fakeServer({
      '/device/rotate': { status: 200, body: { apiKey: 'sk-bad' } },
      '/device/rotate/commit': { status: 200, body: {} },
    });

    // 静默失败会让用户以为换过了、其实旧 key 还在到处能用。必须出声。
    await expect(rotateDeviceKey({ store, fetch: fetchImpl, verifyKey: neverValid })).rejects.toThrow(/保留旧密钥/);
    expect(pathsCalled()).not.toContain('/device/rotate/commit');
    expect((await store.get()).key).toBe('sk-old');
  });

  it('重试时不再 mint 第二把 —— 续用上次那把 pending', async () => {
    const store = createMemoryDeviceWalletStore({
      key: 'sk-old',
      keyKind: KEY_KIND_RANDOM,
      pendingKey: 'sk-already-minted',
      pendingKind: 'rotate',
      pendingFrom: 'sk-old',
    });
    const { fetchImpl, pathsCalled } = fakeServer({
      '/device/rotate': { status: 200, body: { apiKey: 'sk-SHOULD-NOT-BE-USED' } },
      '/device/rotate/commit': { status: 200, body: {} },
    });

    const r = await rotateDeviceKey({ store, fetch: fetchImpl, verifyKey: alwaysValid });

    expect(r.apiKey).toBe('sk-already-minted');
    // 每次重试都 mint 会在服务端堆一串没人用的 token
    expect(pathsCalled()).toEqual(['/device/rotate/commit']);
  });

  it('还没升级到新体系的机器，拒绝轮换而不是假装成功', async () => {
    const store = createMemoryDeviceWalletStore({ key: FP, keyKind: KEY_KIND_FINGERPRINT });
    const { fetchImpl } = fakeServer({});

    await expect(rotateDeviceKey({ store, fetch: fetchImpl, verifyKey: alwaysValid })).rejects.toThrow(/还没升级/);
  });
});

describe('adoptDeviceKey — 填入已有 Key', () => {
  it('验通了才落盘，并标成 random（下次启动不再跑迁移）', async () => {
    const store = createMemoryDeviceWalletStore({ key: 'sk-old', keyKind: KEY_KIND_RANDOM, walletId: 'wal_1' });
    const { fetchImpl, pathsCalled } = fakeServer({});

    const r = await adoptDeviceKey('sk-from-other-pc', { store, fetch: fetchImpl, verifyKey: alwaysValid });

    expect(r.apiKey).toBe('sk-from-other-pc');
    const saved = await store.get();
    expect(saved.key).toBe('sk-from-other-pc');
    expect(saved.keyKind).toBe(KEY_KIND_RANDOM);
    // 「一张充值卡」的全部代价就是这个：服务端认的是卡本身，不用登记它在哪台机器上。
    expect(pathsCalled()).toEqual([]);
  });

  it('验不过时**绝不落盘** —— 否则客户得到一台「看着配好了、一发消息就报错」的机器', async () => {
    const store = createMemoryDeviceWalletStore({ key: 'sk-old', keyKind: KEY_KIND_RANDOM });
    const { fetchImpl } = fakeServer({});

    await expect(
      adoptDeviceKey('sk-typo-but-long-enough', { store, fetch: fetchImpl, verifyKey: neverValid }),
    ).rejects.toThrow(/用不了/);
    expect((await store.get()).key).toBe('sk-old');
  });

  it('把「老余额找不回」那面旗子清掉 —— 他已经拿回能用的 Key 了', async () => {
    const store = createMemoryDeviceWalletStore({
      key: 'sk-fresh', keyKind: KEY_KIND_RANDOM, legacyUnrecoverable: true,
    });
    const { fetchImpl } = fakeServer({});

    await adoptDeviceKey('sk-the-real-one', { store, fetch: fetchImpl, verifyKey: alwaysValid });

    expect((await store.get()).legacyUnrecoverable).toBe(false);
  });

  it('形状明显不对的直接拒，不白跑一次网络', async () => {
    const store = createMemoryDeviceWalletStore();
    const { fetchImpl } = fakeServer({});
    for (const bad of ['', '   ', 'abc123', 'sk-', 'sk-has space', 'sk-has\nnewline']) {
      await expect(adoptDeviceKey(bad, { store, fetch: fetchImpl, verifyKey: alwaysValid })).rejects.toThrow();
    }
    // 但**不能**卡长度或前缀细节：老 key 有 sk-uc- / sk-xp-，官网生成的长度也未必一样。
    await expect(
      adoptDeviceKey('sk-uc-abcdefgh', { store, fetch: fetchImpl, verifyKey: alwaysValid }),
    ).resolves.toBeTruthy();
    await expect(
      adoptDeviceKey('sk-xp-abcdefgh', { store, fetch: fetchImpl, verifyKey: alwaysValid }),
    ).resolves.toBeTruthy();
  });

  it('填进来的 Key 之后能被「更新」换掉（服务端会现场补钱包记录）', async () => {
    const store = createMemoryDeviceWalletStore();
    const { fetchImpl } = fakeServer({});
    await adoptDeviceKey('sk-adopted-key', { store, fetch: fetchImpl, verifyKey: alwaysValid });

    const rot = fakeServer({
      '/device/rotate': { status: 200, body: { walletId: 'wal_new', apiKey: 'sk-rotated' } },
      '/device/rotate/commit': { status: 200, body: {} },
    });
    const r = await rotateDeviceKey({ store, fetch: rot.fetchImpl, verifyKey: alwaysValid });
    expect(r.apiKey).toBe('sk-rotated');
  });
});
