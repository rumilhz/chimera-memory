/**
 * chimera-memory · 常识层（CONTRACT-v1.md §6：常识层另算，<= 800 字，必中）
 *
 * 做法：从 store 取 layer='common' 且 state='active' 的条目（active 由 listIndex 保证），
 * 按 (违反代价 × 频率) 排序，贪心装进 <= 800 字的额度。
 *
 * 关于「违反代价 × 频率」这两个量（DDL 里【没有】这两列，必须说清楚代理口径）：
 *   违反代价 violationCost：由 kind 的代价档 × applies(always 更贵) × confidence 折扣 组成。
 *     constraint/requirement 3、warning 2.5、decision 2、preference/procedure/env 1.5、project/fact 1
 *   频率 frequency：可观测代理 = 1 + 0.5×(修订次数-1) + 0.5×(被引用入度) + 调用方喂的 usageCount
 *     修订多 = 现实里反复被改写；入度高 = 被别的记忆依赖/引用；usageCount 由 hook 层按 trace 的实际命中喂。
 *   为什么用代理而不是猜：库里没有真实"违反次数"字段，编一个数不如用可审计的信号。
 *
 * 硬约束（§9.6）：常识层 <= 800 字；装不下的【不在这里返回】，也【不改库】——
 * 不 updateState、不改 layer，条目原样留在 common 层（"降级到 pool"是报告层的建议，不是本函数的写操作）。
 */

import type { Injection, MemoryKind, MemoryRow, MemoryScope } from '../types.ts';
import type { Store } from '../core/store.ts';
import { bodyTextForRow, charLen, renderItem, type RenderOptions } from './render.ts';

/** 契约 §9.6 硬上限：常识层 <= 800 字 */
export const HARD_COMMON_MAX = 800;
export const COMMON_SEGMENT_ID = 'common';

/** 违反代价：按 kind 的"踩了会有多贵"分档（可解释、可审计，不是随机权重） */
export const KIND_VIOLATION_COST: Record<MemoryKind, number> = {
  constraint: 3,
  requirement: 3,
  warning: 2.5,
  decision: 2,
  preference: 1.5,
  procedure: 1.5,
  env: 1.5,
  project: 1,
  fact: 1,
};

export interface CommonOptions {
  /** 字符上限；超过 800 会被压回 800（硬约束，不许配大） */
  cap?: number;
  /** 传了就只取 host 匹配（'any' 或本机）的条目 —— host 不匹配属于"不适用"，不是降权 */
  host?: string;
  scope?: MemoryScope;
  scope_key?: string | null;
  memoryRoot?: string;
  /** 调用方喂的"实际用到次数"（例如按 trace 统计），默认 0 */
  usageCount?: (id: string) => number;
  render?: RenderOptions;
  /** 默认 true：带正文片段 */
  includeBody?: boolean;
  now?: Date;
}

export interface CommonCandidate {
  id: string;
  title: string;
  summary: string;
  violationCost: number;
  frequency: number;
  score: number;
  chars: number;
  text: string;
  selected: boolean;
}

export interface CommonResult {
  /** 已渲染、装进 <= cap 字的常识条目（段 id 固定 'common'） */
  injections: Injection[];
  /** 全部候选（按 score 降序），含未选中的，便于观测 */
  candidates: CommonCandidate[];
  /** 因为装不下而这次没返回的 id（只是没返回，库里没动） */
  demoted: string[];
  /** 时间窗已过期（valid_until < now）而没参与排名的 id */
  expired: string[];
  used: number;
  cap: number;
}

/** 违反代价（见文件头口径） */
export function violationCostOf(row: MemoryRow): number {
  const base = KIND_VIOLATION_COST[row.kind] ?? 1;
  const appliesMul = row.applies === 'always' ? 1.5 : 1;
  const conf = Number.isFinite(row.confidence) ? Math.min(1, Math.max(0, row.confidence)) : 1;
  return base * appliesMul * (0.5 + 0.5 * conf);
}

/** 频率代理（见文件头口径） */
export function frequencyOf(store: Store, row: MemoryRow, opts: CommonOptions = {}): number {
  let revs = 0;
  try {
    revs = store.revs(row.id).length;
  } catch {
    revs = 0;
  }
  let inDegree = 0;
  try {
    const r = store.database.prepare('SELECT COUNT(*) AS c FROM mem_edge WHERE dst = ?').get(row.id) as
      | { c?: number }
      | undefined;
    inDegree = Number(r?.c ?? 0);
  } catch {
    inDegree = 0;
  }
  const usage = opts.usageCount ? Number(opts.usageCount(row.id)) : 0;
  const usageSafe = Number.isFinite(usage) && usage > 0 ? usage : 0;
  return 1 + 0.5 * Math.max(0, revs - 1) + 0.5 * Math.max(0, inDegree) + usageSafe;
}

/**
 * 取常识层并渲染。
 * 不做保底：一条 common 都没有就返回空（那是库的问题，不是这里硬塞一条的理由）。
 */
export function pickCommon(store: Store, opts: CommonOptions = {}): CommonResult {
  const cap = Math.max(0, Math.min(Math.floor(opts.cap ?? HARD_COMMON_MAX), HARD_COMMON_MAX));
  const memoryRoot = opts.memoryRoot ?? store.memoryRoot;
  const nowMs = (opts.now ?? new Date()).getTime();

  const entries = store
    .listIndex({ host: opts.host, scope: opts.scope, scope_key: opts.scope_key ?? undefined })
    .filter((e) => e.layer === 'common');

  const candidates: CommonCandidate[] = [];
  const expired: string[] = [];
  for (const e of entries) {
    if (typeof e.valid_until === 'string' && e.valid_until !== '') {
      const t = Date.parse(e.valid_until);
      if (Number.isFinite(t) && t < nowMs) {
        expired.push(e.id);
        continue;
      }
    }
    const row = store.get(e.id);
    if (!row) continue;
    const violationCost = violationCostOf(row);
    const frequency = frequencyOf(store, row, opts);
    const score = violationCost * frequency;
    const text = renderItem(
      {
        hitId: row.id,
        title: row.title,
        summary: row.summary,
        body: opts.includeBody === false ? null : bodyTextForRow(row, memoryRoot),
        segment: COMMON_SEGMENT_ID,
        score,
        layer: 'common',
      },
      opts.render,
    );
    candidates.push({
      id: row.id,
      title: row.title,
      summary: row.summary,
      violationCost,
      frequency,
      score,
      chars: charLen(text),
      text,
      selected: false,
    });
  }

  candidates.sort((a, b) => (b.score !== a.score ? b.score - a.score : a.id < b.id ? -1 : 1));

  const injections: Injection[] = [];
  const demoted: string[] = [];
  let used = 0;
  for (const c of candidates) {
    if (used + c.chars <= cap) {
      c.selected = true;
      used += c.chars;
      injections.push({
        segment: COMMON_SEGMENT_ID,
        hitId: c.id,
        title: c.title,
        text: c.text,
        layer: 'common',
        score: c.score,
        chars: c.chars,
      });
    } else {
      demoted.push(c.id);
    }
  }

  // 硬约束：这里没有任何写库操作。装不下的只是"这次不返回"。
  return { injections, candidates, demoted, expired, used, cap };
}

