/**
 * U-Claw 的模型策展清单 —— **只存 id，只管顺序**。
 *
 * 规范（三件事、三个源，别混）：
 *
 *   这把 key 能调什么   →  /v1/models          谁都别自己攒清单
 *   多贵                →  /api/pricing        查不到就不显示价格，不许估、不许写死
 *   推荐哪几个、什么顺序 →  **本文件**          不存 label / 价格 / 上下文长度
 *
 * 为什么还要策展：服务端目录有近 200 个模型，全塞进下拉是没法用的。
 * 用户要的是「先用这几个」，不是一份目录。
 *
 * 所以这里**只回答一个问题**：推荐哪几个、什么顺序。
 * 名字、价格、上下文长度一律不存 —— 存了就会和服务端漂，
 * 而漂掉的那份一定是我们这份。
 */
export const UCLAW_CLOUD_CURATED_MODEL_IDS = [
  'deepseek-v4-flash',
  'deepseek-v4-pro',
  'deepseek-chat',
  'qwen-plus',
  'qwen-turbo',
] as const;

/**
 * 策展清单与服务端目录求交，保持策展顺序。
 *
 * `available` 为 null 表示没问到目录（离线 / 服务端抖动）——
 * 这时**原样返回策展清单**，不做过滤：宁可多列一个暂时调不通的，
 * 也别因为一次网络抖动把用户买过的模型从界面上抹掉。
 */
export function resolveOfferedModelIds(available: string[] | null): string[] {
  const curated = [...UCLAW_CLOUD_CURATED_MODEL_IDS];
  if (!available || available.length === 0) return curated;
  const set = new Set(available);
  const hit = curated.filter((id) => set.has(id));
  return hit.length > 0 ? hit : curated;
}
