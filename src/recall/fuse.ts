/**
 * src/recall/fuse.ts -- RRF 融合（Reciprocal Rank Fusion, k=60；契约 §5）
 *
 * 为什么不把 bm25 和 cosine 硬换算到同一尺度：两者的分布随库/查询剧烈变化，
 * 任何线性加权都要按库调参。RRF 只用**排名**，天然免疫尺度问题（契约 §5 的原话）。
 *
 *   score(d) = Σ_routes  w_route / (K + rank_route(d))        K = 60（契约固定）
 *
 * 名次从 1 开始。K=60 时单路第一名贡献 1/61 ≈ 0.01639。
 *
 * 去重：同一个 id 在同一路里出现多次只算第一次（最好名次）；跨路则**累加**。
 * 每路排名都保留在 ranks 里（"保留每路排名"是契约要求，也是轨迹解释的依据）。
 *
 * 排序：score 降序 -> 命中路数降序 -> 最好名次升序 -> id 升序（完全确定的次序，
 * 便于自测手工核对，也避免不同 V8 版本下排序抖动）。
 */

import type { Hit, Route } from '../types.ts';
import { RecallError } from './errors.ts';

/** 契约 §5 固定的 RRF 常数 */
export const RRF_K = 60;

const ROUTE_ORDER: Record<Route, number> = { lexical: 0, vector: 1, exact: 2, tag: 3 };

/** 单路融合的输入 */
export interface RouteList {
  route: Route;
  hits: Hit[];
}

/** 融合后的命中：在 Hit 之上保留每路排名与路数 */
export interface FusedHit extends Hit {
  /** 参与命中的路（按 lexical/vector/exact/tag 固定顺序） */
  routes: Route[];
  /** 每一路的名次（1 起） */
  ranks: Partial<Record<Route, number>>;
  /** RRF 累加分（= score，冗余一份便于观测时一眼看出这是融合分） */
  rrf: number;
}

/** 单路第 rank 名的 RRF 贡献（导出让自测可以手工核） */
export function rrfScore(rank: number, k = RRF_K): number {
  if (!Number.isFinite(rank) || rank < 1) {
    throw new RecallError('fuse', 'BAD_RANK', 'rank=' + String(rank));
  }
  return 1 / (k + rank);
}

/**
 * RRF 融合多路结果。
 * @param lists 每路一条（顺序无所谓，但同一路只应出现一次）
 * @param opts.k 默认 60；opts.weights 未给则全 1（契约没定义权重，默认等权）
 */
export function rrfFuse(
  lists: RouteList[],
  opts: { k?: number; weights?: Partial<Record<Route, number>> } = {},
): FusedHit[] {
  const k = opts.k ?? RRF_K;
  if (!Number.isFinite(k) || k <= 0) {
    throw new RecallError('fuse', 'BAD_K', 'k=' + String(k) + '（必须 > 0，契约用 60）');
  }
  const weights = opts.weights ?? {};

  interface Acc {
    score: number;
    ranks: Partial<Record<Route, number>>;
    routes: Route[];
    best: Hit;
    bestRank: number;
  }
  const acc = new Map<string, Acc>();
  const seenRoutes = new Set<string>();

  for (const list of lists) {
    if (!list || typeof list.route !== 'string' || !Array.isArray(list.hits)) {
      throw new RecallError('fuse', 'BAD_LIST', '每路需要 {route, hits[]}');
    }
    if (seenRoutes.has(list.route)) {
      // 同一路出现两次会让名次被覆盖而分数被双算 —— 显式拒绝，不猜调用方意图
      throw new RecallError('fuse', 'DUP_ROUTE', '同一路被传了两次: ' + list.route);
    }
    seenRoutes.add(list.route);
    const wRaw = weights[list.route];
    const w = typeof wRaw === 'number' && Number.isFinite(wRaw) ? wRaw : 1;
    const seen = new Set<string>();
    let rank = 0;
    for (const hit of list.hits) {
      if (!hit || typeof hit.id !== 'string' || hit.id === '') continue;
      if (seen.has(hit.id)) continue; // 同路重复：只算最好名次
      seen.add(hit.id);
      rank += 1;
      const contrib = rrfScore(rank, k) * w;
      let row = acc.get(hit.id);
      if (row === undefined) {
        row = { score: 0, ranks: {}, routes: [], best: hit, bestRank: rank };
        acc.set(hit.id, row);
      }
      row.score += contrib;
      row.ranks[list.route] = rank;
      row.routes.push(list.route);
      if (rank < row.bestRank) {
        row.bestRank = rank;
        row.best = hit;
      }
    }
  }

  const out: FusedHit[] = [];
  for (const [id, row] of acc) {
    const routes = row.routes.slice().sort((a, b) => ROUTE_ORDER[a] - ROUTE_ORDER[b]);
    out.push({
      id,
      score: row.score,
      rrf: row.score,
      route: row.best.route,
      detail: row.best.detail === undefined ? undefined : { ...row.best.detail },
      routes,
      ranks: row.ranks,
    });
  }

  out.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (b.routes.length !== a.routes.length) return b.routes.length - a.routes.length;
    const am = minRank(a);
    const bm = minRank(b);
    if (am !== bm) return am - bm;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
  return out;
}

function minRank(h: FusedHit): number {
  let m = Number.POSITIVE_INFINITY;
  for (const r of h.routes) {
    const v = h.ranks[r];
    if (typeof v === 'number' && v < m) m = v;
  }
  return m === Number.POSITIVE_INFINITY ? 0 : m;
}

/** 观测用：把融合结果压成一行行文本（轨迹/自测打印用，不参与打分） */
export function explainFused(hits: FusedHit[]): string[] {
  return hits.map((h, i) => {
    const parts = h.routes.map((r) => r + '#' + String(h.ranks[r]));
    return (
      String(i + 1).padStart(2, ' ') +
      '. ' +
      h.id +
      '  rrf=' +
      h.score.toFixed(6) +
      '  [' +
      parts.join(' ') +
      ']'
    );
  });
}
