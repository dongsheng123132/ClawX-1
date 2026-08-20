import { describe, expect, it } from 'vitest';

import {
  resolveOfferedModelIds,
  UCLAW_CLOUD_CURATED_MODEL_IDS,
} from '../../electron/services/providers/uclaw-cloud-curation';

/**
 * 规范：三件事三个源。这里只钉「推荐哪几个、什么顺序」这一件。
 *   能调什么 → /v1/models      多贵 → /api/pricing      推荐 → 本策展清单
 */
describe('模型策展清单', () => {
  it('只存 id —— 不存 label / 价格 / 上下文长度', () => {
    for (const entry of UCLAW_CLOUD_CURATED_MODEL_IDS) {
      expect(typeof entry).toBe('string');
    }
  });

  it('策展 ∩ 服务端目录，保持策展顺序（不是目录顺序）', () => {
    // 目录故意给成乱序 + 多余项
    const available = ['qwen-turbo', 'gpt-4o', 'deepseek-v4-pro', 'deepseek-v4-flash'];

    const offered = resolveOfferedModelIds(available);

    expect(offered).toEqual(['deepseek-v4-flash', 'deepseek-v4-pro', 'qwen-turbo']);
    // 目录里有但没被策展的，不进下拉 —— 近 200 个模型全塞进去没法用
    expect(offered).not.toContain('gpt-4o');
  });

  it('目录问不到时原样返回策展清单 —— 一次网络抖动不该抹掉用户买过的模型', () => {
    expect(resolveOfferedModelIds(null)).toEqual([...UCLAW_CLOUD_CURATED_MODEL_IDS]);
    expect(resolveOfferedModelIds([])).toEqual([...UCLAW_CLOUD_CURATED_MODEL_IDS]);
  });

  it('交集为空时也退回策展清单，而不是给一个空下拉', () => {
    expect(resolveOfferedModelIds(['某个完全没听过的模型'])).toEqual([
      ...UCLAW_CLOUD_CURATED_MODEL_IDS,
    ]);
  });
});
