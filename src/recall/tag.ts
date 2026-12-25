/**
 * src/recall/tag.ts -- D 标签扩展通道：查询域 ∩ 记忆域 -> 直接进候选池（契约 §5.D）
 *
 * 这是【扩展】，不是过滤。契约 §9.7 与用户拍板的硬约束：
 *   domain 只做候选扩展 + 软先验(+0.05)，绝不做闸门（硬切会把召回砍到 39.7%，Qdrant 实测）。
 *
 * 三个刻意的选择：
 *  1) domains 为空 -> 返回 []（不是返回全部）。理由：没有查询域时，任何 "同域" 都无从谈起；
 *     返回全部等于给池子灌水，反而会稀释 RRF 里真正相关的条目。
 *  2) 只做并集式加入，不排除任何东西 —— 别的域的条目照常由 A/B/C 路召回。
 *     所以这一路永远不可能 "把东西挡在门外"。
 *  3) 软先验 +0.05 不在这里加到 RRF 分上（RRF 分是 0.016 量级，+0.05 会直接变成硬闸门）。
 *     它由 domainPrior() 暴露，用在**精排**：judge 分（0~1）之上 +0.05，才是契约想要的那个量级。
 *
 * 本层同样不做 state/host/scope 过滤（可见性统一在 admit）。
 */

import type { Hit, MemoryRow } from '../types.ts';
import type { Store } from '../core/store.ts';

/** 契约 §9.7 的软先验：域命中，精排分数 +0.05。绝不用在 RRF 分上。 */
export const SOFT_DOMAIN_PRIOR = 0.05;

/** 本路内部的排序尺度（RRF 只看排名，不影响融合权重） */
export const TAG_BASE = 1.0;
export const TAG_EXTRA_DOMAIN = 0.5;
export const TAG_CONFIDENCE_W = 0.1;

export interface TagOptions {
  /** 只看 active（默认 false：可见性交给 admit） */
  onlyActive?: boolean;
}

export interface TagDiag {
  /** 查询域（去重后） */
  want?: string[];
  scanned?: number;
  /** 至少命中一个域的记忆数（未准入前） */
  matched?: number;
  note?: string;
}

/** 两个域集合的交集（保序，按 want 的顺序） */
export function intersectDomains(rowDomains: readonly string[], want: readonly string[]): string[] {
  if (want.length === 0) return [];
  const set = new Set(rowDomains.filter((d) => d !== ''));
  const out: string[] = [];
  for (const w of want) if (w !== '' && set.has(w)) out.push(w);
  return out;
}

/**
 * 软先验：这条记忆的域与查询域有交集 -> +0.05，否则 0。
 * 用法（精排）：finalScore = judgeScore + domainPrior(row, ctx.domains)
 * 不要加到 RRF 分上（那会让它变成事实上的闸门）。
 */
export function domainPrior(row: MemoryRow | null | undefined, domains: readonly string[]): number {
  if (!row) return 0;
  if (!Array.isArray(domains) || domains.length === 0) return 0;
  return intersectDomains(row.domains, domains).length > 0 ? SOFT_DOMAIN_PRIOR : 0;
}

/**
 * D 标签扩展通道。
 * @param domains 查询域（调用方传入；空数组 -> 返回 []，不做 "全量扩展"）
 * @returns Hit[]，route='tag'，detail.note 里写命中的域
 */
export function searchByTags(
  store: Store,
  domains: readonly string[],
  k = 20,
  opts: TagOptions = {},
  diag?: TagDiag,
): Hit[] {
  const want = [...new Set((domains ?? []).filter((d) => typeof d === 'string' && d.trim() !== ''))];
  if (diag) diag.want = want;
  if (want.length === 0) {
    if (diag) diag.note = 'no_query_domains';
    return [];
  }
  const kk = Math.max(1, Math.floor(Number.isFinite(k) ? k : 20));
  const rows = store.all();
  if (diag) diag.scanned = rows.length;

  const hits: Array<{ hit: Hit; matched: number }> = [];
  for (const row of rows) {
    if (opts.onlyActive === true && row.state !== 'active') continue;
    const inter = intersectDomains(row.domains, want);
    if (inter.length === 0) continue;
    const conf = Number.isFinite(row.confidence) ? row.confidence : 1.0;
    const score = TAG_BASE + TAG_EXTRA_DOMAIN * (inter.length - 1) + TAG_CONFIDENCE_W * conf;
    hits.push({
      hit: {
        id: row.id,
        score,
        route: 'tag',
        detail: { note: 'domain_expand: ' + inter.join(',') },
      },
      matched: inter.length,
    });
  }
  if (diag) diag.matched = hits.length;

  hits.sort((a, b) => {
    if (b.hit.score !== a.hit.score) return b.hit.score - a.hit.score;
    return a.hit.id < b.hit.id ? -1 : a.hit.id > b.hit.id ? 1 : 0;
  });
  return hits.slice(0, kk).map((x) => x.hit);
}
