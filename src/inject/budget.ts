/**
 * chimera-memory · 注入预算分配（CONTRACT-v1.md §6）
 *
 * 规则逐条落地：
 *  1. 每轮预算 B（默认 1500）按【字符数】算，不按 token（计量单位是 render.charLen 的码点数）
 *  2. 每段保底 1 条 —— 但仅当该段有候选且过了【闸门】
 *  3. 单段上限 4 条（HARD_SEGMENT_MAX；Segment.max / Budget.perSegmentMax 只能把它调低）
 *  4. 无相关 -> 该段一条都不注入（不硬塞、不保底）
 *  5. 预算没用满 -> 继续加载次优候选，直到 B 或候选耗尽
 *  6. 分配顺序：先全局按 (段内排名, 分数) 排序统一分配，保证高分先占额度
 *
 * ★ 闸门有两条路径（2026-11-10 修订，用户拍板"有就有，没有就没有，不能硬塞"）：
 *
 *   正式路径 gate=judge_abs（opts.judgeScores 存在时）
 *     判官分是【统一量纲的概率】(0..1)，跨通道可比，所以能做绝对阈值：
 *       eligible = hits where judgeScores[h.id] >= judgeThreshold（默认 0.5，可配）
 *     缺分（没判过）一律不算相关 -> 'not_judged'。"整池都弱"在这里自然表现为"全被判低 -> 一条不注入"。
 *     trace 记 judged=true / gate='judge_abs' / judgeThreshold=<n>。
 *
 *   降级路径 gate=quantile_degraded（判官没接上时）
 *     召回分跨通道不可比（lexical = -bm25 无上界；vector = cosine ∈ [-1,1]），
 *     绝对阈值没有普适意义，只能退而用【该通道路由内的分位数】：
 *       pct(hit) = (本通道候选里分数 <= 它的条数) / 本通道候选总数
 *       thresholdQuantile 默认 0.5 -> 必须在自己那条通道里排进前 50%
 *     这是【降级】，不是正式策略：整池都弱时它仍会注入其中最好的一条（相对阈值的天性），
 *     所以真实使用必须接判官；接不上时请配 floors 绝对下限兜底。
 *     trace 记 judged=false / gate='quantile_degraded'。
 *
 * 两条路径共用的硬闸：分数 <= 0 不注入；Segment.minScore 是绝对分数下限（judge 路径下比的是判官分）。
 */

import type { Budget, DedupPair, Hit, Injection, MemoryLayer, MemoryRow, Route, Segment } from '../types.ts';
import { DEFAULT_BUDGET } from '../types.ts';
import type { Store } from '../core/store.ts';
import { renderL1Card } from '../core/card.ts';
import { tokenize } from '../core/tokenize.ts';
import { bodyTextForRow, charLen, renderItem, type RenderOptions } from './render.ts';

/** 契约 §6 硬上限：单段最多 4 条 */
export const HARD_SEGMENT_MAX = 4;
/** 降级路径的默认分位阈值：通道内前 50% */
export const DEFAULT_THRESHOLD_QUANTILE = 0.5;
/** 正式路径的默认判官绝对阈值（判官分是 0..1 概率；0.5 = 过半把握才算相关） */
export const DEFAULT_JUDGE_THRESHOLD = 0.5;

/**
 * ★ 去重阈值：渲染文本的 bigram Jaccard >= 0.85 视为重复，只留决策分高的那条。
 *
 * 为什么是 0.85：实测重复注入的样例是同一段会话产出的多条候选，渲染后几乎逐字相同
 * （只差标点/结尾几个字），Jaccard 在 0.9 以上；而"同一主题的不同条款"实测在 0.5~0.7，
 * 0.85 能把前者合并、把后者留下。可用 opts.dedup.jaccard 覆盖（调参/回归用）。
 */
export const DEDUP_JACCARD = 0.85;
/**
 * ★ 去重规则 2：title 完全相同 + layer 相同 + 决策分差 < 0.05 也合并。
 * 防的是"同一件事换了个说法"（渲染文本相似度不够 0.85，但标题一模一样）；
 * 分差门槛保证它不是"同名但内容不同"的两条（那种分数通常拉得开）。
 */
/**
 * 规则 2 的正文相似度下限（2026-11-10 实测加）：真实语料里同 title 的多条记忆，
 * 正文 Jaccard 常常只有 0.3（同一个提问下的不同事实）。只按 title 合并会误并，
 * 实测掉 5 条标注正例（179->174）。加这条下限后，规则 2 只在"标题同 + 正文也像"时生效。
 */
export const TITLE_MIN_BODY_JACCARD = 0.5;

export const DEDUP_TITLE_SCORE_DELTA = 0.05;

/** 去重的可配项（缺省全开、用上面两个常量） */
export interface DedupOptions {
  /** false = 关闭去重（只给排障/对照用；生产不要关） */
  enabled?: boolean;
  /** 渲染文本 bigram Jaccard 阈值，默认 DEDUP_JACCARD=0.85 */
  jaccard?: number;
  /** 同 title 合并的决策分差门槛，默认 DEDUP_TITLE_SCORE_DELTA=0.05 */
  titleScoreDelta?: number;
  /** 同 title 合并还要求的正文 Jaccard 下限，默认 TITLE_MIN_BODY_JACCARD=0.5 */
  titleMinBodyJaccard?: number;
}

export type GateMode = 'judge_abs' | 'quantile_degraded';

export interface PlanOptions {
  /** 给 store 即可自动 lookup + 读正文（最常用） */
  store?: Store;
  /** 自定义取行（没有 store 时用） */
  lookup?: (id: string) => MemoryRow | null;
  /** 读正文的根目录；默认 store.memoryRoot */
  memoryRoot?: string;
  /** 自定义读正文 */
  bodyOf?: (id: string, row: MemoryRow | null) => string | null;

  /** ★ 判官分（id -> 0..1）。传了就走正式路径 judge_abs；不传走降级分位闸 */
  judgeScores?: Record<string, number>;
  /** ★ 判官绝对阈值，默认 DEFAULT_JUDGE_THRESHOLD=0.5（只在 judge_abs 生效） */
  judgeThreshold?: number;

  /** 降级路径的阈值分位数；<=0 表示关闭分位闸（仍受 score>0 / floors / minScore 约束） */
  thresholdQuantile?: number;
  /** 降级路径按通道的绝对下限（分数必须 >= 它） */
  floors?: Partial<Record<Route, number>>;
  /** 渲染选项（摘要/片段长度等） */
  render?: RenderOptions;
  /** ★ 去重（默认开）。阈值默认 DEDUP_JACCARD=0.85，见文件头"去重"一节 */
  dedup?: DedupOptions;
}

export interface SegmentDrop {
  id: string;
  score: number;
  /**
   * not_judged | below_judge_threshold | non_positive_score | below_route_floor
   * | below_min_score | below_threshold_quantile | over_segment_max
   */
  reason: string;
}

export interface SegmentPlan {
  segment: string;
  label: string;
  priority: number;
  candidates: number;
  eligible: number;
  selected: {
    id: string;
    rank: number;
    /** 决策用的分（judge_abs 时是判官分；降级路径是检索分） */
    score: number;
    /** 检索原始分（-bm25 / cosine），只用于复盘对比 */
    retrievalScore: number;
    chars: number;
    layer: MemoryLayer;
  }[];
  dropped: SegmentDrop[];
  chars: number;
}

export interface PlanResult {
  injections: Injection[];
  plans: SegmentPlan[];
  used: number;
  total: number;
  thresholdQuantile: number;
  /** true=走判官绝对阈值；false=分位降级 */
  judged: boolean;
  gate: GateMode;
  /** 本轮生效的判官阈值（降级路径下仍回显默认值，便于 trace 对齐字段） */
  judgeThreshold: number;
  /** 被判官判到阈值以下的 id（写 trace 的 judgeCut 用；not_judged 的不算"砍"） */
  judgeCut: string[];
  /**
   * ★ 去重合并记录（写进 TraceRec.deduped）：{keep=留下的, drop=被并掉的, sim=两者的相似度}。
   * 复盘要看"为什么这条没进"——它可能根本没被判官砍，而是在这里被合并掉了。
   */
  deduped: DedupPair[];
}

interface Cand {
  id: string;
  segId: string;
  /** 段内排名（0 起，按决策分降序，只统计过闸的候选） */
  rank: number;
  /** 本通道路由内的分位（降级路径用；判官路径只作诊断信息） */
  pct: number;
  /** 决策分：judge_abs 时是判官分，降级时是检索分 */
  score: number;
  /** 检索原始分 */
  retrievalScore: number;
  layer: MemoryLayer;
  title: string;
  text: string;
  chars: number;
}

/**
 * 预算分配前的候选（渲染文本在这里算一次，去重和后面分道都用同一份字符串）。
 * 为什么渲染要提前：去重的比较对象是"渲染后文本"，而渲染只依赖 row + render 选项，
 * 与段无关（renderItem 不使用 segment/score），提前算不会改变任何一条注入的文本。
 */
interface CandMeta {
  hit: Hit;
  layer: MemoryLayer;
  title: string;
  /** 渲染后的注入行（与段无关；段只决定分组和上限） */
  text: string;
  chars: number;
  /** 去重/排序用的决策分：judge_abs 时是判官分，降级路径是检索分 */
  score: number;
  /** 去重比较键：渲染文本去掉 "- [id] " 前缀（id 条条不同，留着会把"同文"伪造成"不同文"） */
  key: string;
}

/** 只覆盖部分字段的 Budget（其余沿用契约默认值） */
export function budgetOf(p: Partial<Budget> = {}): Budget {
  return { ...DEFAULT_BUDGET, ...p };
}

function routePools(hits: Hit[]): Map<Route, number[]> {
  const m = new Map<Route, number[]>();
  for (const h of hits) {
    if (!h || typeof h.id !== 'string' || h.id === '') continue;
    if (!Number.isFinite(h.score)) continue;
    const arr = m.get(h.route);
    if (arr) arr.push(h.score);
    else m.set(h.route, [h.score]);
  }
  for (const arr of m.values()) arr.sort((a, b) => a - b);
  return m;
}

/** 通道内分位数：分数 <= score 的条数 / 本通道条数 */
function pctIn(pool: number[] | undefined, score: number): number {
  if (!pool || pool.length === 0) return 0;
  let lo = 0;
  let hi = pool.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (pool[mid] <= score) lo = mid + 1;
    else hi = mid;
  }
  return lo / pool.length;
}

/** 同一条记忆被多个通道命中时只留一个：取通道内分位最高的（跨通道直接比原始分没有意义） */
function dedupeHits(hits: Hit[], pools: Map<Route, number[]>): Hit[] {
  const best = new Map<string, { hit: Hit; pct: number }>();
  for (const h of hits) {
    if (!h || typeof h.id !== 'string' || h.id === '') continue;
    if (!Number.isFinite(h.score)) continue;
    const pct = pctIn(pools.get(h.route), h.score);
    const cur = best.get(h.id);
    if (cur === undefined || pct > cur.pct || (pct === cur.pct && h.score > cur.hit.score)) {
      best.set(h.id, { hit: h, pct });
    }
  }
  return [...best.values()].map((v) => v.hit);
}

/**
 * bigram Jaccard：两段文本的 CJK bigram/ASCII 词集合的 Jaccard 相似度。
 * 用 core/tokenize 的唯一实现（契约 §3），不另起一套切分。
 * 两条都切不出 token（空文本）时返回 0 —— "都空"不是"重复"的可靠信号，不合并更安全。
 */
export function bigramJaccard(a: string, b: string): number {
  const A = new Set(tokenize(a));
  const B = new Set(tokenize(b));
  if (A.size === 0 || B.size === 0) return 0;
  const [small, big] = A.size <= B.size ? [A, B] : [B, A];
  let inter = 0;
  for (const t of small) if (big.has(t)) inter += 1;
  const union = A.size + B.size - inter;
  return union === 0 ? 0 : inter / union;
}

/** 去重比较键：渲染行的 "- [id] " 前缀去掉，只比内容（标题/摘要/片段） */
export function dedupKeyOf(rendered: string): string {
  return String(rendered ?? '')
    .replace(/^[-*+•]\s*\[[^\]]*\]\s*/, '')
    .trim();
}

/**
 * 候选去重（在预算分配之前跑）。规则（按顺序）：
 *   1. 渲染文本 bigram Jaccard >= 阈值 -> 判为重复，保留决策分更高的那条
 *   2. 同 title + 同 layer 且决策分差 < titleScoreDelta -> 也合并（防"同一件事换了个说法"）
 *   3. 绝不跨 layer（常识层与普通池文本完全相同也不合并，两者是不同的注入职责）
 *
 * 做法：按决策分降序（同分按 id 升序，保证确定性）贪心扫，每条只和"已保留"的同层候选比。
 * 因为已保留的分数不低于当前条，规则 1/2 的"保留高分"自然成立；链式重复也会收敛到最高分那条。
 * sim 恒为两者的 bigram Jaccard（规则 2 触发时也如实记低值，便于复盘区分是哪条规则动的手：
 * sim 低 + 同 title = 规则 2，sim 高 = 规则 1）。
 */
function applyDedup(
  metas: CandMeta[],
  jaccard: number,
  titleScoreDelta: number,
  titleMinBodyJaccard: number = TITLE_MIN_BODY_JACCARD,
): { kept: CandMeta[]; merged: DedupPair[] } {
  const ordered = metas.slice().sort((a, b) =>
    b.score !== a.score ? b.score - a.score : a.hit.id < b.hit.id ? -1 : a.hit.id > b.hit.id ? 1 : 0,
  );
  const kept: CandMeta[] = [];
  const merged: DedupPair[] = [];
  for (const m of ordered) {
    let keep: CandMeta | null = null;
    let sim = 0;
    for (const k of kept) {
      if (k.layer !== m.layer) continue; // 规则 3：不跨 layer
      const js = bigramJaccard(k.key, m.key);
      if (js >= jaccard) {
        keep = k;
        sim = js;
        break; // 规则 1
      }
      if (
        m.title !== '' &&
        k.title === m.title &&
        Math.abs(k.score - m.score) < titleScoreDelta &&
        js >= titleMinBodyJaccard &&
        keep === null
      ) {
        keep = k; // 规则 2（继续找分更高的同层重复，命中规则 1 时以它为准）
        sim = js;
      }
    }
    if (keep !== null) merged.push({ keep: keep.hit.id, drop: m.hit.id, sim });
    else kept.push(m);
  }
  return { kept, merged };
}

function accepts(seg: Segment, row: MemoryRow | null): boolean {
  if (seg.kinds && seg.kinds.length > 0) {
    if (!row || !seg.kinds.includes(row.kind)) return false;
  }
  if (seg.layers && seg.layers.length > 0) {
    if (!row || !seg.layers.includes(row.layer)) return false;
  }
  if (seg.domains && seg.domains.length > 0) {
    if (!row || !row.domains.some((d) => seg.domains!.includes(d))) return false;
  }
  return true;
}

/** 降级路径的闸门 */
function gateOfDegraded(
  h: Hit,
  pct: number,
  segMin: number,
  q: number,
  floors: Partial<Record<Route, number>>,
): string | null {
  if (!Number.isFinite(h.score) || h.score <= 0) return 'non_positive_score';
  const floor = floors[h.route] ?? 0;
  if (floor > 0 && h.score < floor) return 'below_route_floor';
  if (segMin > 0 && h.score < segMin) return 'below_min_score';
  if (q > 0 && pct < q) return 'below_threshold_quantile';
  return null;
}

/**
 * 详细版：除注入结果外，返回每段的候选/淘汰原因/占用字符 + 闸门来源（给 trace 和调试用）。
 */
export function planInjectionDetailed(
  segments: Segment[],
  hits: Hit[],
  budget: Budget | Partial<Budget> = DEFAULT_BUDGET,
  opts: PlanOptions = {},
): PlanResult {
  const segs = Array.isArray(segments) ? segments : [];
  const hitList = Array.isArray(hits) ? hits : [];
  // 只给部分字段也行：缺的一律走契约默认值（1500 / 4 / 1 / 800 / 0）。
  // 放宽的是【类型】，不是行为：传完整 Budget 与以前逐字节一致。
  const b = budgetOf(budget);
  const total = Math.max(0, Math.floor(Number(b.total) || 0));
  const perSegMax = Math.max(
    1,
    Math.min(Math.floor(Number(b.perSegmentMax) || HARD_SEGMENT_MAX), HARD_SEGMENT_MAX),
  );
  const perSegMin = Math.max(0, Math.floor(Number(b.perSegmentMin) || 0));
  const q = opts.thresholdQuantile ?? DEFAULT_THRESHOLD_QUANTILE;
  const floors = opts.floors ?? {};

  const judgeScores = opts.judgeScores;
  const judged = judgeScores !== undefined && judgeScores !== null && typeof judgeScores === 'object';
  const judgeThreshold =
    typeof opts.judgeThreshold === 'number' && Number.isFinite(opts.judgeThreshold)
      ? opts.judgeThreshold
      : DEFAULT_JUDGE_THRESHOLD;
  const gate: GateMode = judged ? 'judge_abs' : 'quantile_degraded';

  const result: PlanResult = {
    injections: [],
    plans: [],
    used: 0,
    total,
    thresholdQuantile: q,
    judged,
    gate,
    judgeThreshold,
    judgeCut: [],
    deduped: [],
  };
  if (segs.length === 0 || hitList.length === 0 || total <= 0) return result;

  const judgeScoreOf = (id: string): number | null => {
    if (!judged) return null;
    const v = (judgeScores as Record<string, number>)[id];
    return typeof v === 'number' && Number.isFinite(v) ? v : null;
  };

  const store = opts.store;
  const lookup: (id: string) => MemoryRow | null =
    opts.lookup ?? (store ? (id: string) => store.get(id) : () => null);
  const memoryRoot = opts.memoryRoot ?? store?.memoryRoot ?? '';
  const bodyOf: (id: string, row: MemoryRow | null) => string | null =
    opts.bodyOf ?? ((_id: string, row: MemoryRow | null) => bodyTextForRow(row, memoryRoot));

  const pools = routePools(hitList);
  // 先按 id 去重（同一条被多路命中只留一条），再按内容去重（下面 applyDedup）
  const uniqHits = dedupeHits(hitList, pools);
  if (uniqHits.length === 0) return result;

  const rowCache = new Map<string, MemoryRow | null>();
  const rowOf = (id: string): MemoryRow | null => {
    if (!rowCache.has(id)) rowCache.set(id, lookup(id));
    return rowCache.get(id) ?? null;
  };

  // ---------------------------------------------------------------- 去重（进入预算分配之前）
  // 为什么在这里：去重后的集合才是"候选"——段归属、单段上限、字符预算都应该只看到它。
  // 渲染也只在这里算一次（renderItem 不依赖段），后面分道直接用同一份字符串，
  // 保证"拿去比的文本"就是"注入的文本"，不会出现两套渲染口径。
  const dedupOpt = opts.dedup ?? {};
  const dedupOn = dedupOpt.enabled !== false;
  const dedupJac =
    typeof dedupOpt.jaccard === 'number' && Number.isFinite(dedupOpt.jaccard) && dedupOpt.jaccard > 0
      ? dedupOpt.jaccard
      : DEDUP_JACCARD;
  const dedupTitleDelta =
    typeof dedupOpt.titleScoreDelta === 'number' &&
    Number.isFinite(dedupOpt.titleScoreDelta) &&
    dedupOpt.titleScoreDelta >= 0
      ? dedupOpt.titleScoreDelta
      : DEDUP_TITLE_SCORE_DELTA;

  const dedupTitleBody =
    dedupOpt && Number.isFinite(dedupOpt.titleMinBodyJaccard) && Number(dedupOpt.titleMinBodyJaccard) >= 0
      ? Number(dedupOpt.titleMinBodyJaccard)
      : TITLE_MIN_BODY_JACCARD;

  const decisionScoreOf = (h: Hit): number => {
    if (!judged) return h.score;
    const js = judgeScoreOf(h.id);
    return js === null ? h.score : js;
  };

  let cands: CandMeta[] = uniqHits.map((h) => {
    const row = rowOf(h.id);
    // Spec v2 §3.2：注入行与判官 doc 同源，走 L1Card；拿不到 row 时才退回旧 renderItem。
    let evidenceCount: number | undefined;
    try {
      const ev = opts.render?.evidenceOf?.(h.id);
      if (typeof ev === 'number' && Number.isFinite(ev)) evidenceCount = ev;
    } catch {
      /* 数证据失败 = 不显示，不影响注入 */
    }
    const text = row
      ? renderL1Card(row, {
          rev: opts.store ? opts.store.latestRev(h.id) : 1,
          treePath: row.scope === 'global' ? 'Global' : String(row.scope_key ?? ''),
          evidenceCount,
          ...(h.borrowedFrom ? { borrowedFrom: h.borrowedFrom } : {}),
        }).textForInject
      : renderItem(
          {
            hitId: h.id,
            title: h.id,
            summary: '',
            layer: 'pool',
          },
          opts.render,
        );
    return {
      hit: h,
      layer: (row?.layer ?? 'pool') as MemoryLayer,
      title: row?.title ?? h.id,
      text,
      chars: charLen(text),
      score: decisionScoreOf(h),
      key: dedupKeyOf(text),
    };
  });
  if (dedupOn && cands.length > 1) {
    const merged = applyDedup(cands, dedupJac, dedupTitleDelta, dedupTitleBody);
    cands = merged.kept;
    result.deduped = merged.merged;
  }

  // 判官路径：把"判到阈值以下"的 id 记下来（trace 的 judgeCut 用；没判过的不算砍）。
  // 只统计去重后仍在候选里的条：被合并掉的条出现在 deduped 里，同一轮不会重复归因
  // （"没进"只保留一个原因，复盘时不会既算被合并又算被判低）。
  if (judged) {
    for (const c of cands) {
      const js = judgeScoreOf(c.hit.id);
      if (js !== null && js < judgeThreshold) result.judgeCut.push(c.hit.id);
    }
  }

  // 段顺序：priority 升序（小的先保底），同优先级按 id 稳定排序
  const segOrder = [...segs].sort(
    (a, b) => (a.priority ?? 0) - (b.priority ?? 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );

  const assignedSeg = new Map<string, string>();
  const eligibleBySeg = new Map<string, Cand[]>();
  const planBySeg = new Map<string, SegmentPlan>();
  const capBySeg = new Map<string, number>();

  for (const seg of segOrder) {
    const mine: CandMeta[] = [];
    for (const c of cands) {
      if (assignedSeg.has(c.hit.id)) continue; // 一条记忆只进一个段，别重复占预算
      if (!accepts(seg, rowOf(c.hit.id))) continue;
      assignedSeg.set(c.hit.id, seg.id);
      mine.push(c);
    }
    const cap = Math.max(1, Math.min(seg.max === undefined ? perSegMax : Math.floor(seg.max), perSegMax));
    capBySeg.set(seg.id, cap);
    const segMin = seg.minScore ?? b.minScore ?? 0;

    // 决策分：judge_abs 用判官分（统一量纲，可跨通道路由直接比）；降级用检索分
    const scored = mine.map((c) => ({
      c,
      rankScore: judged ? (judgeScoreOf(c.hit.id) ?? Number.NEGATIVE_INFINITY) : c.hit.score,
    }));
    scored.sort(
      (a, b) =>
        (b.rankScore !== a.rankScore ? b.rankScore - a.rankScore : 0) ||
        (a.c.hit.id < b.c.hit.id ? -1 : a.c.hit.id > b.c.hit.id ? 1 : 0),
    );

    const eligible: Cand[] = [];
    const dropped: SegmentDrop[] = [];
    for (const { c, rankScore } of scored) {
      const h = c.hit;
      const pct = pctIn(pools.get(h.route), h.score);
      let reason: string | null;
      if (judged) {
        const js = judgeScoreOf(h.id);
        if (js === null) reason = 'not_judged';
        else if (js < judgeThreshold) reason = 'below_judge_threshold';
        else if (segMin > 0 && js < segMin) reason = 'below_min_score';
        else reason = null;
      } else {
        reason = gateOfDegraded(h, pct, segMin, q, floors);
      }
      if (reason !== null) {
        dropped.push({ id: h.id, score: rankScore === Number.NEGATIVE_INFINITY ? h.score : rankScore, reason });
        continue;
      }
      if (eligible.length >= cap) {
        dropped.push({ id: h.id, score: rankScore, reason: 'over_segment_max' });
        continue;
      }
      eligible.push({
        id: h.id,
        segId: seg.id,
        rank: eligible.length,
        pct,
        score: rankScore,
        retrievalScore: h.score,
        layer: c.layer,
        title: c.title,
        text: c.text,
        chars: c.chars,
      });
    }
    eligibleBySeg.set(seg.id, eligible);
    planBySeg.set(seg.id, {
      segment: seg.id,
      label: seg.label ?? seg.id,
      priority: seg.priority ?? 0,
      candidates: mine.length,
      eligible: eligible.length,
      selected: [],
      dropped,
      chars: 0,
    });
  }

  // ---------------------------------------------------------------- 选择
  const selectedIds = new Set<string>();
  const counts = new Map<string, number>();
  const selectedBySeg = new Map<string, Cand[]>();
  let used = 0;

  const take = (c: Cand): boolean => {
    const cnt = counts.get(c.segId) ?? 0;
    if (cnt >= (capBySeg.get(c.segId) ?? 1)) return false;
    if (used + c.chars > total) return false;
    const arr = selectedBySeg.get(c.segId);
    if (arr) arr.push(c);
    else selectedBySeg.set(c.segId, [c]);
    counts.set(c.segId, cnt + 1);
    selectedIds.add(c.id);
    used += c.chars;
    return true;
  };

  // 阶段1 保底：按段优先级各取 min 条（装不下就跳过，绝不超预算）
  for (const seg of segOrder) {
    const need = Math.max(0, Math.floor(seg.min ?? perSegMin));
    if (need <= 0) continue;
    const list = eligibleBySeg.get(seg.id) ?? [];
    for (const c of list) {
      if ((counts.get(seg.id) ?? 0) >= need) break;
      if (take(c)) continue;
      if ((counts.get(seg.id) ?? 0) >= (capBySeg.get(seg.id) ?? 1)) break;
    }
  }

  // 阶段2 填充：全局按 (段内排名, 分数) 统一分配，高分先占额度
  const rest: Cand[] = [];
  for (const seg of segOrder) {
    for (const c of eligibleBySeg.get(seg.id) ?? []) {
      if (!selectedIds.has(c.id)) rest.push(c);
    }
  }
  rest.sort((a, b) => {
    if (a.rank !== b.rank) return a.rank - b.rank;
    // 判官分是统一量纲，直接比；降级路径先比通道内分位再比原始分（跨通道量纲不可比）
    if (judged) {
      if (b.score !== a.score) return b.score - a.score;
    } else {
      if (b.pct !== a.pct) return b.pct - a.pct;
      if (b.score !== a.score) return b.score - a.score;
    }
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
  for (const c of rest) {
    if ((counts.get(c.segId) ?? 0) >= (capBySeg.get(c.segId) ?? 1)) continue;
    take(c);
  }

  // ---------------------------------------------------------------- 输出（按段优先级分组，段内按排名）
  for (const seg of segOrder) {
    const list = (selectedBySeg.get(seg.id) ?? []).slice().sort((a, b) => a.rank - b.rank);
    const plan = planBySeg.get(seg.id);
    if (!plan) continue;
    for (const c of list) {
      result.injections.push({
        segment: seg.id,
        hitId: c.id,
        title: c.title,
        text: c.text,
        layer: c.layer,
        // judge_abs 时这里是判官分（0..1），降级路径是检索分（-bm25 / cosine）
        score: c.score,
        chars: c.chars,
      });
      plan.selected.push({
        id: c.id,
        rank: c.rank,
        score: c.score,
        retrievalScore: c.retrievalScore,
        chars: c.chars,
        layer: c.layer,
      });
      plan.chars += c.chars;
    }
    result.plans.push(plan);
  }
  result.used = used;
  return result;
}

/**
 * 契约签名：planInjection(segments, hits, budget, opts?) -> Injection[]
 * 不做保底注入：没过闸的段，一条都不给。
 */
export function planInjection(
  segments: Segment[],
  hits: Hit[],
  budget: Budget | Partial<Budget> = DEFAULT_BUDGET,
  opts: PlanOptions = {},
): Injection[] {
  return planInjectionDetailed(segments, hits, budget, opts).injections;
}

