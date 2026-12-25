/**
 * src/recall/index.ts -- 召回编排：A 字面 / B 语义 / C 精确 / D 标签 -> RRF -> 准入 -> topN
 *
 * 契约 §5 的流程：
 *   A 字面  searchLexical(store, q, k)              （core/indexer.ts；默认 OR 语义，本层不改它的 mode）
 *   B 语义  searchVectorViaEmbed(store, client, q, k)（本层 vector.ts）
 *   C 精确  searchExact(store, q, k)                （本层 exact.ts）
 *   D 标签  searchByTags(store, domains, k, ...)    （本层 tag.ts，是扩展不是过滤）
 *        -> rrfFuse(k=60)  -> admit(store, hits)  -> slice(topN)  -> {hits, stats}
 *   四路共用一个每路截断深度 perChannelK，默认 RRF_ROUTE_DEPTH=10（不是 20，实测依据见该常量）。
 *   stats.channels 记的是【截断后】每路实际交出的条数，也就是真正进 RRF 的条数。
 *   精排（judge）不在本层：本层只保证 "候选池 + 每路排名 + 统计"，
 *   契约里 domain 的软先验 +0.05 用 tag.ts 的 domainPrior() 在精排加（见 tag.ts 注释）。
 *
 * 为什么 recallAll 是 async：B 路必须要模型服务把 query 变成向量（契约 §10 op=embed），
 * 这一步天然是异步的。返回的仍是 {hits, stats}，只是包了一层 Promise。
 *
 * 通道失败策略：
 *   某一路抛错 -> 默认【记进 stats.notes 并继续】（其它三路照常工作），strict=true 时直接抛。
 *   为什么不是静默吞掉：notes 会被写进 TraceRec（契约 §8 层1），不会消失；
 *   为什么不让它整体崩：召回是 pre-step 钩子里的关键路径，一路挂掉不该连字面召回也丢掉。
 *
 * stats 里必须有的（本任务要求）：
 *   channels  每路给了多少候选（准入前）
 *   fused     融合后条数（去重后）
 *   dropped   准入砍掉多少；droppedBy 按原因分类
 *   tookMs    总耗时；tookMsByRoute 每路耗时
 */

import type { Budget, Hit, MemoryRow, MemoryScope, RecallStats, Route } from '../types.ts';
import { ROUTES } from '../types.ts';
import type { Store } from '../core/store.ts';
import { searchLexical, searchVectorByVec } from '../core/indexer.ts';
import { RecallError } from './errors.ts';
import { hasEmbed, searchVectorViaEmbed } from './vector.ts';
import type { EmbedClientLike, VectorDiag } from './vector.ts';
import { searchExact } from './exact.ts';
import type { ExactDiag } from './exact.ts';
import { searchByTags } from './tag.ts';
import type { TagDiag } from './tag.ts';
import { explainFused, rrfFuse } from './fuse.ts';
import type { FusedHit, RouteList } from './fuse.ts';
import { admitHits, admitRow } from './admit.ts';
import type { BorrowOptions, DropReason } from './admit.ts';
import { findMentionedProjects, projectNameMap } from '../project/registry.ts';

/**
 * 每路截断深度（RRF_ROUTE_DEPTH）。默认 10，不是 20。
 *
 * 实测依据（奇美拉包内 "RRF调参-报告 §1 表"，见 03-设计与架构总规格 §3.4）：
 *   depth 8/10  -> recall@4 = 0.9615   ← 最优
 *   depth 12/15 -> recall@4 = 0.8846
 *   depth 50    -> recall@4 = 0.8077   （-15 个点）
 *
 * 为什么：BM25 的长尾（第 11~20 名）大多是共享常见 bigram 的噪声；RRF 是等权排名融合，
 * 一路多给的噪声会直接把别路的真命中挤出最终候选。所以"每路多给点"是负收益。
 * A 路改成 OR 语义后几乎每轮打满 k（193×200 实测平均 19.86 条），这个默认值尤其关键。
 *
 * 调用方仍可用 perChannelK 覆盖（排障/实验用），但默认必须是 10。
 */
export const RRF_ROUTE_DEPTH = 10;
/** 兼容旧名：默认每路条数 = RRF_ROUTE_DEPTH */
export const DEFAULT_PER_CHANNEL_K = RRF_ROUTE_DEPTH;
export const DEFAULT_TOP_N = 20;

/**
 * 调用方入参。命名同时接受本任务书（scopeKey/hostId/domains/k）与 types.ts 的
 * RecallCtx（scope/scope_key/host/perChannelK/topN），谁在就用谁；两者都缺才用默认值。
 * 这是故意的：契约里的 RecallCtx 已经是既成事实，任务书又给了另一套名字，硬选一边都会让另一边出错。
 */
export interface RecallInput {
  store: Store;
  client?: EmbedClientLike | null;
  query: string;
  /** 查询域（D 标签扩展用）。不给 -> D 路返回空，不做全量扩展 */
  domains?: string[];
  scopeKey?: string | null;
  scope_key?: string | null;
  /**
   * 借阅策略（2026-11-27）：别的项目本轮命中 >= minHits 条时临时放行它的命中条目。
   * 省略/false = 硬隔离，保持原有行为。
   */
  borrow?: BorrowOptions | false;
  hostId?: string;
  host?: string;
  scope?: MemoryScope;
  now?: Date;
  /** 最终返回条数（= topN） */
  k?: number;
  topN?: number;
  /** 每路取多少条（默认 RRF_ROUTE_DEPTH = 10；见该常量的实测依据） */
  perChannelK?: number;
  /** RRF 常数，默认 60 */
  rrfK?: number;
  /** 调试用：跳过某些通道（不做对照组实验，只用于排障） */
  skip?: Route[];
  /** true：任一通道失败则整体抛错；默认 false：记 notes 后继续 */
  strict?: boolean;
  /** true：非 global 条目还要求 row.scope === ctx.scope（默认 false，严格按契约文字） */
  strictScope?: boolean;
  /** 通道出错回调（观测层可挂日志；异常不会从这里冒出去） */
  onChannelError?: (route: Route, err: Error) => void;
  budget?: Budget;
  seg?: string;
}

export interface NormalizedRecallCtx {
  store: Store;
  client: EmbedClientLike | null;
  query: string;
  domains: string[];
  scopeKey: string | null;
  /** 借阅策略；false/undefined = 不借阅 */
  borrow?: BorrowOptions | false;
  hostId: string;
  scope: MemoryScope | undefined;
  now: Date;
  topN: number;
  perChannelK: number;
  rrfK: number;
  skip: Route[];
  strict: boolean;
  strictScope: boolean;
  onChannelError: ((route: Route, err: Error) => void) | null;
}

/** 在 RecallStats 之上补齐本任务要求的字段 */
export interface RecallStatsEx extends RecallStats {
  channels: Record<Route, number>;
  fused: number;
  admitted: number;
  /** 准入砍掉的条数 = fused - admitted */
  dropped: number;
  droppedBy: Record<DropReason, number>;
  tookMsByRoute: Record<Route, number>;
  perChannelK: number;
  topN: number;
  rrfK: number;
  domains: string[];
  hostId: string;
  scopeKey: string | null;
  /** 本层不做精排，恒为 0（精排由 judge 模块负责） */
  judged: number;
}

export interface RecallResultEx {
  hits: FusedHit[];
  stats: RecallStatsEx;
}

function intOr(v: unknown, d: number, min: number, max: number): number {
  const n = typeof v === 'number' && Number.isFinite(v) ? Math.floor(v) : d;
  return Math.min(max, Math.max(min, n));
}

function routeListOrThrow(v: unknown): Route[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) throw new RecallError('orchestrate', 'BAD_SKIP', 'skip 必须是 Route[]');
  const out: Route[] = [];
  for (const r of v) {
    if (!(ROUTES as readonly string[]).includes(String(r))) {
      throw new RecallError('orchestrate', 'BAD_SKIP', '未知通道 ' + String(r));
    }
    out.push(String(r) as Route);
  }
  return out;
}

/** 入参归一化（纯函数；任何形状错误都显式抛） */
export function normalizeRecallCtx(input: RecallInput): NormalizedRecallCtx {
  if (!input || typeof input !== 'object') {
    throw new RecallError('orchestrate', 'BAD_CTX', 'recallAll 需要一个对象');
  }
  const store = input.store;
  if (!store || typeof store.get !== 'function' || typeof store.all !== 'function') {
    throw new RecallError('orchestrate', 'BAD_STORE', 'ctx.store 不是 Store');
  }
  const query = typeof input.query === 'string' ? input.query.trim() : '';
  const topN = intOr(input.k ?? input.topN, DEFAULT_TOP_N, 1, 200);
  // 默认 10（RRF_ROUTE_DEPTH），不再随 topN 抬高：每路给得越深，RRF 融合越容易被噪声长尾污染。
  const perChannelK = intOr(input.perChannelK, RRF_ROUTE_DEPTH, 1, 200);
  const rrfK = intOr(input.rrfK, 60, 1, 1000);
  const rawDomains = input.domains;
  let domains: string[] = [];
  if (rawDomains !== undefined && rawDomains !== null) {
    if (!Array.isArray(rawDomains)) {
      throw new RecallError('orchestrate', 'BAD_DOMAINS', 'domains 必须是 string[]');
    }
    domains = [...new Set(rawDomains.filter((d) => typeof d === 'string' && d.trim() !== ''))];
  }
  const scopeKeyRaw = input.scopeKey !== undefined ? input.scopeKey : input.scope_key;
  const scopeKey = scopeKeyRaw === undefined || scopeKeyRaw === null ? null : String(scopeKeyRaw);
  const hostRaw = input.hostId !== undefined ? input.hostId : input.host;
  const hostId = hostRaw === undefined || hostRaw === null ? '' : String(hostRaw);
  const now = input.now instanceof Date ? input.now : new Date();
  if (!Number.isFinite(now.getTime())) {
    throw new RecallError('orchestrate', 'BAD_NOW', 'now 不是有效时间: ' + String(input.now));
  }
  return {
    store,
    client: input.client ?? null,
    query,
    domains,
    scopeKey,
    borrow: input.borrow,
    hostId,
    scope: input.scope,
    now,
    topN,
    perChannelK,
    rrfK,
    skip: routeListOrThrow(input.skip),
    strict: input.strict === true,
    strictScope: input.strictScope === true,
    onChannelError: typeof input.onChannelError === 'function' ? input.onChannelError : null,
  };
}

function zeroChannels(): Record<Route, number> {
  return { lexical: 0, vector: 0, exact: 0, tag: 0 };
}

function zeroTook(): Record<Route, number> {
  return { lexical: 0, vector: 0, exact: 0, tag: 0 };
}

function round2(x: number): number {
  return Math.round(x * 100) / 100;
}

function emptyStats(
  ctx: NormalizedRecallCtx,
  tookMs: number,
  notes: string[],
  tookByRoute: Record<Route, number>,
): RecallStatsEx {
  return {
    query: ctx.query,
    channels: zeroChannels(),
    fused: 0,
    admitted: 0,
    dropped: 0,
    droppedBy: { missing: 0, state: 0, host: 0, scope: 0, valid_from: 0, valid_until: 0 },
    tookMs: round2(tookMs),
    tookMsByRoute: tookByRoute,
    perChannelK: ctx.perChannelK,
    topN: ctx.topN,
    rrfK: ctx.rrfK,
    domains: ctx.domains,
    hostId: ctx.hostId,
    scopeKey: ctx.scopeKey,
    judged: 0,
    notes,
  };
}

/**
 * 召回主入口（契约 §5 的编排）。
 *
 * @example
 *   const { hits, stats } = await recallAll({
 *     store, client: judgeClient, query: userText,
 *     domains: ['agent_dev'], scopeKey: 'ws-chimera', hostId: 'pc-1', k: 20,
 *   });
 */
export async function recallAll(input: RecallInput): Promise<RecallResultEx> {
  const ctx = normalizeRecallCtx(input);
  const tStart = performance.now();
  const notes: string[] = [];
  const tookByRoute = zeroTook();
  const channels = zeroChannels();
  const lists: RouteList[] = [];
  const skip = new Set<Route>(ctx.skip);
  if (ctx.domains.length === 0) {
    notes.push('domains=[]：D 标签扩展通道不参与（无查询域 ≠ 无候选）');
  }
  if (ctx.hostId === '') {
    notes.push('hostId 为空：只有 host=any 的条目能通过准入');
  }

  // 空查询：直接返回空结果，不 embed、不扫表。
  if (ctx.query === '') {
    notes.push('empty_query：查询为空，四路都不跑（不做保底召回）');
    return { hits: [], stats: emptyStats(ctx, performance.now() - tStart, notes, tookByRoute) };
  }

  const fail = (route: Route, err: unknown): void => {
    const e = err instanceof Error ? err : new Error(String(err));
    if (ctx.onChannelError) {
      try {
        ctx.onChannelError(route, e);
      } catch {
        /* 观测回调自己炸了不能影响召回 */
      }
    }
    if (ctx.strict) throw e;
    notes.push(route + ' 通道失败（已降级，结果为该路 0 条）: ' + e.name + ': ' + e.message);
  };

  // ---------------- A 字面 ----------------
  if (!skip.has('lexical')) {
    const t = performance.now();
    try {
      const hits = searchLexical(ctx.store, ctx.query, ctx.perChannelK);
      channels.lexical = hits.length;
      lists.push({ route: 'lexical', hits });
    } catch (err) {
      fail('lexical', err);
    }
    tookByRoute.lexical = round2(performance.now() - t);
  }

  // ---------------- C 精确 ----------------
  if (!skip.has('exact')) {
    const t = performance.now();
    try {
      const diag: ExactDiag = {};
      const hits = searchExact(ctx.store, ctx.query, ctx.perChannelK, { diag });
      channels.exact = hits.length;
      lists.push({ route: 'exact', hits });
      // 只在用了正则时记一笔（字面模式是默认，每轮都写会把 notes 变成噪音）
      if (diag.matcher !== undefined && diag.matcher.startsWith('regex:')) {
        notes.push('exact matcher=' + diag.matcher);
      }
      if (diag.bodyMissing !== undefined && diag.bodyMissing > 0) {
        notes.push('exact 跳过 ' + diag.bodyMissing + ' 条记忆（正文文件缺失，无法读 trigger）');
      }
      if (diag.bodyErrors !== undefined && diag.bodyErrors.length > 0) {
        notes.push('exact 正文 frontmatter 解析失败 ' + diag.bodyErrors.length + ' 条: ' + diag.bodyErrors[0]);
      }
      if (diag.note !== undefined) notes.push('exact ' + diag.note);
    } catch (err) {
      fail('exact', err);
    }
    tookByRoute.exact = round2(performance.now() - t);
  }

  // ---------------- D 标签扩展（A3：融合后扩展，不参与 RRF rank） ----------------
  let tagHits: Hit[] = [];
  if (!skip.has('tag')) {
    const t = performance.now();
    try {
      const diag: TagDiag = {};
      tagHits = searchByTags(ctx.store, ctx.domains, ctx.perChannelK, {}, diag);
      channels.tag = tagHits.length;
      if (diag.note !== undefined) notes.push('tag ' + diag.note);
    } catch (err) {
      fail('tag', err);
    }
    tookByRoute.tag = round2(performance.now() - t);
  }

  // ---------------- B 语义（唯一异步的一路） ----------------
  let queryVec: Float32Array | undefined;
  if (!skip.has('vector')) {
    const t = performance.now();
    const diag: VectorDiag = {};
    try {
      if (!hasEmbed(ctx.client)) {
        throw new RecallError(
          'vector',
          'NO_EMBED_METHOD',
          '没有可用的 embed 客户端（判官 op=embed 未接？B 路本次为 0 条）',
        );
      }
      const hits = await searchVectorViaEmbed(ctx.store, ctx.client, ctx.query, ctx.perChannelK, {
        diag,
        onQueryVec: (vec) => {
          queryVec = vec;
        },
      });
      channels.vector = hits.length;
      lists.push({ route: 'vector', hits });
      if (diag.note !== undefined) notes.push('vector ' + diag.note);
      if (diag.skippedDim !== undefined && diag.skippedDim > 0) {
        notes.push('vector 跳过 ' + diag.skippedDim + ' 条维度不一致的向量');
      }
    } catch (err) {
      fail('vector', err);
    }
    tookByRoute.vector = round2(performance.now() - t);
  }

  // ---------------- RRF 融合（A3：只有 lexical/vector/exact 三路贡献秩） ----------------
  const fused = rrfFuse(lists, { k: ctx.rrfK });

  // A3：标签扩展是融合后的“软先验扩展”，只把没被三路召回的条目追加到候选池尾部，
  // 不改变 RRF 名次（它不再作为第 4 路进 rrfFuse）。
  const fusedIds = new Set(fused.map((h) => h.id));
  const tagExtended = tagHits
    .filter((h) => !fusedIds.has(h.id))
    .map((h, i) => ({
      ...h,
      // A3：tag 不是 RRF 路由，但仍要带 routes/ranks 供 trace/explain 读取
      rrf: 0,
      routes: ['tag' as Route],
      ranks: { tag: i + 1 },
    }));
  if (tagExtended.length > 0) notes.push('tag_ext=' + tagExtended.length);

  // ---------------- 点名项目内的定向相关召回（不占当前项目 topN） ----------------
  // Q3：提到项目名/别名即挂载该项目的 DLC（全类型），同时保留 >=minHits 的旧触发。
  const borrowing = ctx.borrow !== false && ctx.borrow !== undefined;
  const maxMentionRaw = Math.floor(Number(ctx.borrow !== false && ctx.borrow !== undefined ? (ctx.borrow.maxMentionScopes ?? 3) : 3));
  const maxMention = Number.isFinite(maxMentionRaw) ? Math.max(1, Math.min(8, maxMentionRaw)) : 3;
  const mentionScopes = borrowing
    ? findMentionedProjects(ctx.store, ctx.query, { excludeKey: ctx.scopeKey, max: maxMention }).map((m) => m.key)
    : [];
  const projectNames = projectNameMap(ctx.store);
  const scopedHits: FusedHit[] = [];
  const scopedIds = new Set<string>();
  const maxMountByScope: Record<string, number> = {};
  if (borrowing && mentionScopes.length > 0) {
    for (const mScope of mentionScopes) {
      try {
        const scopedLists: RouteList[] = [];
        if (!skip.has('lexical')) {
          scopedLists.push({
            route: 'lexical',
            hits: searchLexical(ctx.store, ctx.query, 6, { scopeKeys: [mScope] }),
          });
        }
        if (queryVec !== undefined) {
          scopedLists.push({
            route: 'vector',
            hits: searchVectorByVec(ctx.store, queryVec, 6, { scopeKeys: [mScope] }),
          });
        }
        const scopedTop = rrfFuse(scopedLists, { k: ctx.rrfK }).slice(0, 6);
        const source = projectNames.get(mScope) ?? mScope;
        let accepted = 0;
        for (const h of scopedTop) {
          if (fusedIds.has(h.id)) continue;
          const row = ctx.store.get(h.id);
          if (!row) continue;
          const verdict = admitRow(row, {
            scopeKey: ctx.scopeKey,
            hostId: ctx.hostId,
            now: ctx.now,
            scope: ctx.scope,
            strictScope: ctx.strictScope,
            borrowedScopes: [mScope],
          });
          if (!verdict.ok) continue;
          scopedHits.push({
            ...h,
            borrowedFrom: source,
            detail: { ...(h.detail ?? {}), note: 'mention_scoped:' + mScope },
          });
          scopedIds.add(h.id);
          accepted++;
        }
        // 定向命中 >=2 时概览只补 4 条（6+4<=10）；否则补 6 条。
        maxMountByScope[mScope] = accepted >= 2 ? 4 : 6;
      } catch (err) {
        const e = err instanceof Error ? err : new Error(String(err));
        if (ctx.strict) throw e;
        notes.push('mention_scoped ' + mScope + ' 失败（已降级）: ' + e.name + ': ' + e.message);
      }
    }
  }

  // ---------------- 准入 ----------------
  const adm = admitHits(ctx.store, [...fused, ...tagExtended], {
    scopeKey: ctx.scopeKey,
    borrow: ctx.borrow,
    mentionScopes,
    mount: !borrowing
      ? false
      : {
          maxPerScope: 6,
          excludeIds: [...scopedIds],
          maxPerScopeByScope: maxMountByScope,
        },
    projectNames,
    hostId: ctx.hostId,
    now: ctx.now,
    scope: ctx.scope,
    strictScope: ctx.strictScope,
  });
  let kept = adm.hits.slice(0, ctx.topN);
  const seenExtra = new Set(kept.map((h) => h.id));
  let scopedAdded = 0;
  for (const h of scopedHits) {
    if (seenExtra.has(h.id)) continue;
    kept.push(h);
    seenExtra.add(h.id);
    scopedAdded++;
  }
  if (scopedHits.length > 0) notes.push('mention_scoped=' + scopedAdded);
  // 挂载条不占 topN：它们是“DLC 额外视图”，但注入预算仍会硬约束总字数。
  if (adm.mounted !== undefined && adm.mounted.length > 0) {
    const seen = seenExtra;
    let mountedAdded = 0;
    for (const h of adm.mounted) {
      if (!seen.has(h.id)) {
        kept.push(h);
        seen.add(h.id);
        mountedAdded++;
      }
    }
    notes.push('mounted=' + mountedAdded);
  }
  if (mentionScopes.length > 0) {
    notes.push('mentioned=' + mentionScopes.join(','));
  }
  if (adm.borrowed !== undefined && adm.borrowed.length > 0) {
    notes.push('borrowed=' + adm.borrowed.join(','));
  }

  const stats: RecallStatsEx = {
    query: ctx.query,
    channels,
    fused: fused.length,
    admitted: adm.hits.length + (adm.mounted?.length ?? 0) + scopedAdded,
    dropped: adm.dropped.length,
    droppedBy: adm.droppedBy,
    tookMs: round2(performance.now() - tStart),
    tookMsByRoute: tookByRoute,
    perChannelK: ctx.perChannelK,
    topN: ctx.topN,
    rrfK: ctx.rrfK,
    domains: ctx.domains,
    hostId: ctx.hostId,
    scopeKey: ctx.scopeKey,
    judged: 0,
    notes,
  };
  if (adm.hits.length > ctx.topN) {
    stats.notes?.push('topN=' + ctx.topN + '：已从 ' + adm.hits.length + ' 条截断');
  }
  return { hits: kept, stats };
}

/** 观测/调参用：把一次召回压成几行文本（写进 TraceRec 或直接打印） */
export function explainRecall(res: { hits: FusedHit[]; stats: RecallStatsEx }): string[] {
  const s = res.stats;
  const lines: string[] = [];
  lines.push(
    'query=' + JSON.stringify(s.query) + '  took=' + s.tookMs + 'ms' +
      '  [' + s.channels.lexical + ' L / ' + s.channels.vector + ' V / ' +
      s.channels.exact + ' E / ' + s.channels.tag + ' T]' +
      '  fused=' + s.fused + ' admitted=' + s.admitted + ' dropped=' + s.dropped,
  );
  const by = Object.entries(s.droppedBy).filter(([, v]) => v > 0);
  if (by.length > 0) lines.push('droppedBy: ' + by.map(([k, v]) => k + '=' + v).join(' '));
  lines.push('tookByRoute: ' + ROUTES.map((r) => r + '=' + s.tookMsByRoute[r]).join(' '));
  for (const line of explainFused(res.hits)) lines.push(line);
  for (const n of s.notes ?? []) lines.push('note: ' + n);
  return lines;
}

/** 下游（注入/渲染）常用：按 hit 顺序取回整行；查不到给 null（不静默丢位次） */
export function rowsFor(store: Store, hits: readonly Hit[]): Array<MemoryRow | null> {
  return hits.map((h) => store.get(h.id));
}
