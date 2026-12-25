/**
 * src/hook/prestep.ts -- agent/pre-step 的核心决策（**框架无关**：不 import cordis / DSH / LLM SDK）
 *
 * 契约来源（逐条对得上，报告里给了行号）：
 *   · CONTRACT-v1.md §5 召回结构（四路 + RRF + 准入）、§6 注入预算、§7 判官协议、§8 层1 轨迹
 *   · 02-实现规格 §2.1 全链路、§2.2 每步契约、§2.3 超时预算、§2.4 失败矩阵、§2.5 只注入 step 1
 *   · 02-实现规格 §3.4.1 注入片段、§3.4.3 source.kind 不能是 'user'
 *
 * 本函数只做"决策 + 产出一条要追加的合成消息 + 一行轨迹"，
 * 不碰宿主 API（那是 src/hook/plugin-entry.js 薄壳的事），所以可以被 test/hook-selftest.ts 直接调。
 *
 * 流程（任务书定的形态）：
 *   切段(segment.ts) -> 每段 recallAll -> 合并候选(同 id 取最高检索分) -> 判官逐段打分取 max
 *   -> planInjection(判官绝对阈值 0.5) -> 渲染成一条合成 user 消息
 *
 * 三条硬规则：
 *   1. **不做保底注入**：没有候选、或判官判不到阈值，就 inject=false，messages=[]；
 *      绝不塞"无相关内容"这类话（契约 §6、§9.5）。
 *   2. **判官不可用 => 本轮不注入**（任务书硬要求）。这与 inject/budget.ts 的
 *      quantile_degraded 降级闸不是一回事：那个降级只在"明确要求不接判官"时用，
 *      pre-step 这条主链路一律 fail-closed，并在 trace.error 里写清原因。
 *   3. **永不把异常抛给宿主**：任何失败都落成 {inject:false, trace.error} 返回。
 *      02 规格 §2.4 原文："agent/pre-step 的处理函数永远不许把异常抛出去。"
 *
 * 关于判官分数量纲（踩过的坑，见 REPORT-e2e-首测.md §五.2）：
 *   judge/service.py 返回的是 **logit z = logit_yes - logit_no**（service.py L28/L118），
 *   不是 0..1 的概率。所以这里统一做 sigmoid 再和 0.5 比。
 *   如果哪天服务端改成直接回概率，把 opts.judgeOutput 设成 'prob' 即可。
 */

import type { Store } from '../core/store.ts';
import type { StatementSync } from 'node:sqlite';
import type { Budget, Hit, Injection, MemoryRow, Route, Segment, TraceRec } from '../types.ts';
import { recallAll } from '../recall/index.ts';
import type { RecallStatsEx } from '../recall/index.ts';
import type { EmbedClientLike } from '../recall/vector.ts';
import { budgetOf, planInjectionDetailed } from '../inject/budget.ts';
import { pickCommon, COMMON_SEGMENT_ID } from '../inject/common.ts';
import { envIntent, formatCompact, peekEnv } from '../env/probe.ts';
import { charLen, injectedRefsOf } from '../inject/render.ts';
import type { RenderOptions } from '../inject/render.ts';
import { renderCardJudge, renderL1Card } from '../core/card.ts';
import { currentTurn, normalizeTrace, writeTrace } from '../obs/trace.ts';
import type { TraceOptions } from '../obs/trace.ts';
import { segment, segmentChars } from './segment.ts';
import { buildSegmentQueries } from './query-builder.ts';
import type { TurnContextInput } from './query-builder.ts';

// ---------------------------------------------------------------- 常量
/** 外壳硬超时 8s（02 规格 §2.3 自设纪律线）；被 plugin-entry 的 8s race 覆盖 */
export const DEFAULT_DEADLINE_MS = 8000;
/** 每段召回取多少条进合并（不是 RRF 每路深度；RRF 深度由 recall 层固定 10） */
export const DEFAULT_PER_SEGMENT_K = 10;
/** 最多给判官打多少条（按条数上限，不按段数；判官调用次数 = 段数，段数不设固定上限） */
export const DEFAULT_MAX_JUDGE_CANDIDATES = 20;
/** 判官至少要有的时间片；不够就干脆不判、不注入（不硬拖） */
export const MIN_JUDGE_BUDGET_MS = 400;
/** 留给 IPC/序列化/宿主的余量（02 规格 §2.3 的 500ms 安全边界，这里取更保守的 250 是因为预算已经在 8s 内） */
export const JUDGE_RESERVE_MS = 250;
/** 轨迹里 query 最多留多少字（原文可能是一大段粘贴，别把 jsonl 撑爆） */
export const TRACE_QUERY_MAX_CHARS = 2000;
/** 注入消息的 source.kind：绝不能是 'user'（02 规格 §3.4.3，否则会被下一轮当成用户提问再召回） */
export const MEMORY_SOURCE_KIND = 'chimera-memory';

const DEFAULT_HEADER_PREFIX = '【记忆参考】本机记忆库自动召回 ';
const DEFAULT_HEADER_SUFFIX = ' 条既往记录，可能与本轮问题相关，也可能不适用；请自行判断，与本轮无关就忽略。';

// ---------------------------------------------------------------- 对外类型（任务书定死的）
export interface PreStepInput {
  /** 本轮用户原始输入 */
  prompt: string;
  /** B1：上一轮 user/assistant 语境（plugin-entry 已剥框架/plugin 消息） */
  turnContext?: TurnContextInput;
  /** 宿主检测到消息历史回退（上下文压缩）；供后续 injectedCache 清理用 */
  compacted?: boolean;
  sessionId: string;
  /** 工作区键（宿主 cwd），无则 null */
  scopeKey: string | null;
  hostId: string;
  /** 主 Agent 自报的场景（可空）；只做候选扩展，不做闸门（契约 §9.7） */
  domains?: string[];
  /** 本轮轮号；不给就用 trace 文件尾部推出的号 + 1 */
  turn?: number;
}

export interface PreStepOutput {
  /** 是否要注入（messages 非空 <=> true） */
  inject: boolean;
  /** 要追加到 messages 末尾的消息（最多一条合成 user 消息） */
  messages: Array<{ role: 'user' | 'system'; content: string }>;
  /** 写观测的那条记录（已规范化；通常也已落盘） */
  trace: TraceRec;
  stats: PreStepStats;
}

/**
 * 判官客户端的最小面（与 src/judge/client.ts 的 JudgeClient 同形，但不 import 它 ->
 * 本模块保持框架无关，自测可以直接给 mock）。
 */
export interface PreStepClient {
  /** 逐段打分；返回**原始 logit**（默认按 logit 解释，见 opts.judgeOutput） */
  score(query: string, docs: string[], opts?: { maxLen?: number; timeoutMs?: number }): Promise<number[]>;
  /** 可选：Spec v2 §3.4 的稀疏配对批打分（本地 service.py op=score_pairs）。没有就退化为逐段 score */
  scorePairs?(
    pairs: Array<{ pairId: number; query: string; doc: string }>,
    opts?: { deadlineMs?: number; maxLen?: number; timeoutMs?: number; instruct?: string },
  ): Promise<{
    scores: Map<number, number>;
    completedPairs?: number;
    timedOutPairs?: number[];
    tooLongPairs?: number[];
    ms?: number;
  }>;
  /** 可选：文本 -> 向量（批量，与 JudgeClient.embed 同形）。没有就少 B 路，其余三路照跑 */
  embed?(texts: string[], opts?: unknown): Promise<number[][]>;
}

export interface PreStepOptions {
  /** 是否注入常识层（默认 true） */
  commonOn?: boolean;
  /**
   * 是否注入实时环境行（默认 true）。
   * 只读 probe 缓存（peekEnv），缓存没热就跳过 —— 绝不在这条链路上同步跑 nvidia-smi。
   */
  envOn?: boolean;
  /**
   * 是否允许「借阅」别的项目：本轮 query 在某个别的项目里命中 >=3 条时，
   * 临时把该项目的命中条目放进候选池。只读、不改绑定、不写库。
   * 默认 true；置 false 回到硬隔离（只在当前项目 + global 里召回）。
   */
  borrowOn?: boolean;
  /** 覆盖契约默认预算（1500 字 / 单段 4 条 / 常识 800 字） */
  budget?: Partial<Budget>;
  /** 判官绝对阈值，默认 0.5（概率口径） */
  judgeThreshold?: number;
  /** 运行时校准：p = sigmoid(rawLogit / temperature + bias)。来自 judge-calib 的实测拟合。 */
  judgeCalibration?: { temperature?: number; bias?: number };
  /** 判官原始分的解释：'logit'（默认，service.py 口径）或 'prob'（服务端自己 sigmoid 过） */
  judgeOutput?: 'logit' | 'prob';
  /** 每段召回条数，默认 10 */
  perSegmentK?: number;
  /** 最多给判官打多少条，默认 20 */
  maxJudgeCandidates?: number;
  /** 本轮总时限（ms），默认 8000 */
  deadlineMs?: number;
  /** 单段字符上限（默认 400；不设段数上限，段数由输入长度与重叠自然决定） */
  maxSegChars?: number;
  /** 相邻段重叠上限（默认 80 字；0 = 不重叠） */
  segOverlapChars?: number;
  /** B1 上下文总预算（默认 400 码点） */
  maxContextChars?: number;
  /** Q4：pinned=1 的项目决议栈是否独立注入（默认 true） */
  pinnedOn?: boolean;
  /** 本会话已经注入过的 id（薄壳维护；核心据此跳过，省判官开销） */
  excludeIds?: string[];
  /** 是否写 <memoryRoot>/_meta/trace.jsonl，默认 true */
  writeTrace?: boolean;
  /** trace 的 query 落盘模式：redacted（默认）| full | hash_only */
  traceQueryMode?: 'redacted' | 'full' | 'hash_only';
  /** 直接指定 trace 文件 */
  traceFile?: string;
  /** 覆盖 store.memoryRoot（正文/轨迹根目录） */
  memoryRoot?: string;
  render?: RenderOptions;
  now?: Date;
  /** 注入文本的头（改文案用；默认见 DEFAULT_HEADER_*） */
  header?: string;
}

export interface PreStepSegmentStat {
  text: string;
  chars: number;
  hits: number;
  channels: Record<Route, number>;
  tookMs: number;
  /** B1：本段实际带进判官的上下文字数（0 = 无上下文） */
  contextChars?: number;
  /** B1：none|prev_turn|intra_turn_head */
  contextSource?: string;
  error?: string;
}

export interface PreStepStats {
  promptChars: number;
  segments: PreStepSegmentStat[];
  /** 四路融合+准入后、合并去重后的候选条数 */
  candidates: number;
  /** 真正送进判官的条数（<= maxJudgeCandidates） */
  judgedCandidates: number;
  /** 拿到判官分的条数 */
  judged: number;
  judgeCalls: number;
  /** SparsePairs 实际打分数（Spec v2 §3.4：不是 段×全候选 笛卡尔积） */
  sparsePairCount: number;
  judgeMs: number;
  recallMs: number;
  injected: number;
  budgetUsed: number;
  budgetTotal: number;
  tookMs: number;
  traceWritten: boolean;
  traceError?: string;
  /** 非致命的说明（空输入 / 无候选 ……） */
  note?: string;
  /** 致命但已降级的原因（判官挂了 / 超时 / 规划失败） */
  error?: string;
}

// ---------------------------------------------------------------- 小工具
interface ResolvedOptions {
  /** 是否注入常识层（<=800 字，唯一"无条件注入"集合） */
  commonOn: boolean;
  /** 是否注入实时环境行（环境意图命中 + 缓存热时才注入） */
  envOn: boolean;
  /** 是否允许跨项目借阅（默认 true） */
  borrowOn: boolean;
  budget: Partial<Budget>;
  judgeThreshold: number;
  judgeTemperature: number;
  judgeBias: number;
  judgeOutput: 'logit' | 'prob';
  perSegmentK: number;
  maxJudgeCandidates: number;
  deadlineMs: number;
  maxSegChars: number;
  segOverlapChars: number;
  maxContextChars: number;
  pinnedOn: boolean;
  excludeIds: string[];
  writeTrace: boolean;
  traceQueryMode: 'redacted' | 'full' | 'hash_only';
  traceFile?: string;
  memoryRoot?: string;
  render?: RenderOptions;
  now?: Date;
  header?: string;
}

function intOr(v: unknown, d: number, min: number, max: number): number {
  const n = typeof v === 'number' && Number.isFinite(v) ? Math.floor(v) : d;
  return Math.min(max, Math.max(min, n));
}

function numOr(v: unknown, d: number, min: number, max: number): number {
  const n = typeof v === 'number' && Number.isFinite(v) ? v : d;
  return Math.min(max, Math.max(min, n));
}

function resolveOptions(o: PreStepOptions): ResolvedOptions {
  const raw = o !== undefined && o !== null && typeof o === 'object' ? o : {};
  const excludeIds: string[] = [];
  for (const id of Array.isArray(raw.excludeIds) ? raw.excludeIds : []) {
    if (typeof id === 'string' && id !== '') excludeIds.push(id);
  }
  const cal = raw.judgeCalibration !== null && typeof raw.judgeCalibration === 'object'
    ? raw.judgeCalibration as { temperature?: unknown; bias?: unknown }
    : {};
  return {
    budget: raw.budget !== undefined && raw.budget !== null ? raw.budget : {},
    judgeThreshold: numOr(raw.judgeThreshold, 0.5, 0, 1),
    judgeTemperature: numOr(cal.temperature, 1, 0.05, 20),
    judgeBias: numOr(cal.bias, 0, -10, 10),
    judgeOutput: raw.judgeOutput === 'prob' ? 'prob' : 'logit',
    perSegmentK: intOr(raw.perSegmentK, DEFAULT_PER_SEGMENT_K, 1, 50),
    maxJudgeCandidates: intOr(raw.maxJudgeCandidates, DEFAULT_MAX_JUDGE_CANDIDATES, 1, 200),
    deadlineMs: intOr(raw.deadlineMs, DEFAULT_DEADLINE_MS, 50, 60000),
    maxSegChars: intOr(raw.maxSegChars, 400, 40, 4000),
    segOverlapChars: intOr(raw.segOverlapChars, 80, 0, 400),
    maxContextChars: intOr(raw.maxContextChars, 400, 40, 4000),
    pinnedOn: raw.pinnedOn !== false,
    excludeIds,
    writeTrace: raw.writeTrace !== false,
    traceQueryMode:
      raw.traceQueryMode === 'full' || raw.traceQueryMode === 'hash_only' ? raw.traceQueryMode : 'redacted',
    traceFile: typeof raw.traceFile === 'string' ? raw.traceFile : undefined,
    memoryRoot: typeof raw.memoryRoot === 'string' ? raw.memoryRoot : undefined,
    render: raw.render,
    now: raw.now instanceof Date ? raw.now : undefined,
    header: typeof raw.header === 'string' && raw.header !== '' ? raw.header : undefined,
    commonOn: raw.commonOn === false ? false : true,
    envOn: raw.envOn === false ? false : true,
    borrowOn: raw.borrowOn === false ? false : true,
  };
}

function errMsg(cause: unknown): string {
  if (cause instanceof Error) return cause.name + ': ' + cause.message;
  return String(cause);
}

function round1(x: number): number {
  return Math.round(x * 10) / 10;
}

function round6(x: number): number {
  const f = 1e6;
  return Math.round(x * f) / f;
}

function clipTrace(s: string): string {
  const chars = Array.from(s);
  if (chars.length <= TRACE_QUERY_MAX_CHARS) return s;
  return chars.slice(0, TRACE_QUERY_MAX_CHARS).join('') + '…（截断）';
}

/**
 * 判官原始分 -> 概率。
 * logit 模式：先做运行时校准 z' = z / temperature + bias，再 sigmoid(z')；
 *            不传校准时退化为 sigmoid(z)（兼容旧调用/自测）。
 * prob 模式：原样（只夹到 [0,1]）；prob 已是概率，校准应在 provider 侧做，不重复套。
 * 非有限数一律返回 NaN，由调用方显式报错（不猜、不补假分数）。
 */
export function judgeProb(
  raw: number,
  mode: 'logit' | 'prob' = 'logit',
  calibration?: { temperature?: number; bias?: number },
): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return Number.NaN;
  let p: number;
  if (mode === 'prob') {
    p = raw;
  } else {
    const t = typeof calibration?.temperature === 'number' && Number.isFinite(calibration.temperature) && calibration.temperature > 0
      ? calibration.temperature
      : 1;
    const b = typeof calibration?.bias === 'number' && Number.isFinite(calibration.bias) ? calibration.bias : 0;
    p = 1 / (1 + Math.exp(-(raw / t + b)));
  }
  if (!Number.isFinite(p)) return Number.NaN;
  return Math.min(1, Math.max(0, p));
}

/** 渲染一条合成 user 消息的文本（每条一行，带 id + 一句话，不贴 JSON） */
export function renderMemoryMessage(injections: Injection[], header?: string): string {
  const lines = injections.map((inj) => inj.text).filter((t) => t !== '');
  if (lines.length === 0) return '';
  const head =
    header !== undefined && header !== ''
      ? header
      : DEFAULT_HEADER_PREFIX + lines.length + DEFAULT_HEADER_SUFFIX;
  return head + '\n' + lines.join('\n');
}

/** 单段注入的分段（契约 §6 的"段"是注入段：常识层/环境档/候选池，不是召回段） */
function poolSegments(budget: Budget): Segment[] {
  // 环境档先分（priority 小先保底），且一条记忆只进一个段（budget.ts 的 assignedSeg）。
  // pool 段不再按 layer 过滤，保持原行为：common 漏网或其他边角层仍然有地方落。
  return [
    { id: 'environment', label: '环境档', priority: 0, max: budget.perSegmentMax, layers: ['environment'] },
    { id: 'pool', label: '记忆候选池', priority: 1, max: budget.perSegmentMax },
  ];
}

/**
 * Q4：活跃项目决议栈（pinned=1 && kind=decision && active）。
 * 独立 ≤300 字配额；与 common/召回分开，压缩后也不丢项目目标与中途决议。
 */
function pickPinnedDecisions(
  store: Store,
  scopeKey: string | null | undefined,
  cap = 300,
): Injection[] {
  const key = String(scopeKey ?? '');
  const rows = store
    .all()
    .filter(
      (r) =>
        r.state === 'active' &&
        Number(r.pinned ?? 0) === 1 &&
        r.kind === 'decision' &&
        (r.scope === 'global' || (r.scope === 'project' && String(r.scope_key ?? '') === key)),
    )
    .sort((a, b) => (String(b.updated_at ?? '') < String(a.updated_at ?? '') ? -1 : 1));
  const out: Injection[] = [];
  let used = 0;
  for (const row of rows) {
    let text = '';
    try {
      text = renderL1Card(row, {
        rev: store.latestRev(row.id),
        treePath: row.scope === 'global' ? 'Global' : String(row.scope_key ?? ''),
      }).textForInject;
    } catch {
      continue;
    }
    const chars = charLen(text);
    if (used + chars > cap) continue;
    out.push({
      segment: 'pinned',
      hitId: row.id,
      title: row.title,
      text,
      layer: row.layer,
      score: 1,
      chars,
    });
    used += chars;
  }
  return out;
}

/** 判官看到的文档：L1Card 的 textForJudge（Spec v2 §3.2；与注入短索引同源） */
function judgeDoc(row: MemoryRow, rev: number, borrowedFrom?: string): string {
  return renderCardJudge(row, {
    rev,
    treePath: row.scope === 'global' ? 'Global' : String(row.scope_key ?? ''),
    ...(borrowedFrom !== undefined && borrowedFrom !== '' ? { borrowedFrom } : {}),
  });
}

/**
 * 短索引里的「证据 N」：该条记忆在 memory_evidence 里有几个不同 episode 的证据。
 *
 * 口径为什么是 DISTINCT episode_id 而不是 COUNT(*)：
 *   memory_evidence 的语义键是 (memory_id, episode_id)（同一条原话只该挂一次），
 *   但旧库的 PK 还带着 kind，理论上同一 episode 能出现 quote/source 两行；
 *   模型关心的是「有几条原始证据可点回」，不是行数，所以按 episode 去重。
 *
 * 失败语义：查不到就返回 undefined（渲染层据此不写证据数），【不】返回 0 ——
 *   「表缺失/库坏」和「确实 0 条证据」是两件事，后者才是 0。一次失败后本轮不再重试，
 *   避免每条候选都撞同一个错误把注入拖慢。
 */
function evidenceCounter(store: Store): (id: string) => number | undefined {
  const cache = new Map<string, number | undefined>();
  let stmt: StatementSync | null = null;
  let broken = false;
  return (id: string): number | undefined => {
    if (typeof id !== 'string' || id === '') return undefined;
    const cached = cache.get(id);
    if (cached !== undefined || cache.has(id)) return cached;
    let n: number | undefined;
    if (!broken) {
      try {
        if (stmt === null) {
          stmt = store.database.prepare(
            'SELECT COUNT(DISTINCT episode_id) AS c FROM memory_evidence WHERE memory_id = ?',
          );
        }
        const row = stmt.get(id) as { c?: unknown } | undefined;
        const v = Number(row?.c ?? 0);
        n = Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0;
      } catch {
        broken = true;
        n = undefined;
      }
    }
    cache.set(id, n);
    return n;
  };
}

function normalizeEmbedRows(raw: unknown, expected: number): number[][] {
  if (!Array.isArray(raw)) throw new Error('批量 embedding 返回不是数组');
  if (raw.length !== expected) {
    throw new Error('批量 embedding 返回 ' + raw.length + ' 条，期望 ' + expected);
  }
  const out: number[][] = [];
  for (let i = 0; i < expected; i++) {
    const row = raw[i] as unknown;
    if (!Array.isArray(row) && !(row instanceof Float32Array) && !(row instanceof Float64Array)) {
      throw new Error('批量 embedding 第 ' + i + ' 条不是向量数组');
    }
    const vals = Array.from(row as ArrayLike<unknown>);
    if (vals.length === 0) throw new Error('批量 embedding 第 ' + i + ' 条为空向量');
    const nums = new Array<number>(vals.length);
    for (let j = 0; j < vals.length; j++) {
      const n = Number(vals[j]);
      if (!Number.isFinite(n)) throw new Error('批量 embedding 第 ' + i + ' 条含非有限数');
      nums[j] = n;
    }
    out.push(nums);
  }
  return out;
}

/**
 * 一次批量 embedding + 硬超时保护（部分 mock/第三方实现可能忽略 timeoutMs）。
 * 无论正常返回、抛错还是超时都清理计时器，避免热路径遗留句柄。
 */
async function preEmbedRecallQueries(
  client: PreStepClient,
  queries: string[],
  timeoutMs: number,
): Promise<Map<string, number[]>> {
  const embedFn = client.embed;
  if (typeof embedFn !== 'function') throw new Error('NO_EMBED_METHOD');
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const raw = await Promise.race([
      Promise.resolve().then(() => embedFn.call(client, queries, { timeoutMs })),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error('RECALL_EMBED_TIMEOUT：批量 embedding 超过 ' + timeoutMs + 'ms 子时限')),
          timeoutMs,
        );
      }),
    ]);
    const rows = normalizeEmbedRows(raw, queries.length);
    const byQuery = new Map<string, number[]>();
    for (let i = 0; i < queries.length; i++) byQuery.set(queries[i] as string, rows[i] as number[]);
    return byQuery;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function safePrevTurn(store: Store, traceOpts: TraceOptions): number {
  try {
    const t = currentTurn(store, traceOpts);
    return Number.isInteger(t) && t > 0 ? t : 0;
  } catch {
    return 0;
  }
}

interface MergedCand {
  id: string;
  hit: Hit;
  row: MemoryRow;
  /** 哪些召回段命中了它（观测用；判官打分是"每段都过一遍"，不只看这些段） */
  segs: number[];
}

interface RecallOut {
  i: number;
  text: string;
  hits: Hit[];
  stats: RecallStatsEx | null;
  tookMs: number;
  contextChars: number;
  contextSource: string;
  error?: string;
}

function emptyChannels(): Record<Route, number> {
  return { lexical: 0, vector: 0, exact: 0, tag: 0 };
}

// ---------------------------------------------------------------- 主入口
/**
 * agent/pre-step 的核心决策。
 *
 * @example
 *   const out = await beforeStep(store, judgeClient, {
 *     prompt: '翻译任务该走本地还是云端？',
 *     sessionId: 's-1', scopeKey: '/path/to/workspace', hostId: 'my-host', domains: ['agent_dev'],
 *   });
 *   if (out.inject) messages = [...messages, ...out.messages];
 *
 * 本函数**不抛异常**（除非 store 本身在 finish 里连 trace 都算不出来，见实现）。
 */
export async function beforeStep(
  store: Store,
  client: PreStepClient | null | undefined,
  input: PreStepInput,
  options: PreStepOptions = {},
): Promise<PreStepOutput> {
  const t0 = performance.now();
  const opts = resolveOptions(options);
  const budget = budgetOf(opts.budget);
  // 短索引的「证据 N」：从 memory_evidence 按 id 数（同一轮缓存）；调用方显式给的 evidenceOf 优先。
  const renderOpts: RenderOptions = {
    ...(opts.render !== undefined ? opts.render : {}),
    evidenceOf: opts.render?.evidenceOf ?? evidenceCounter(store),
  };
  const prompt = input !== null && input !== undefined && typeof input.prompt === 'string' ? input.prompt : '';
  const built = buildSegmentQueries(prompt, input?.turnContext, {
    maxChars: opts.maxSegChars,
    overlapChars: opts.segOverlapChars,
    maxContextChars: opts.maxContextChars,
  });
  const segments = built.map((b) => b.rawSeg);
  const traceOpts: TraceOptions = { file: opts.traceFile, memoryRoot: opts.memoryRoot, queryMode: opts.traceQueryMode ?? 'redacted' };
  const domains: string[] = [];
  for (const d of Array.isArray(input?.domains) ? input.domains : []) {
    if (typeof d === 'string' && d.trim() !== '') domains.push(d.trim());
  }

  const stats: PreStepStats = {
    promptChars: charLen(prompt),
    segments: [],
    candidates: 0,
    judgedCandidates: 0,
    judged: 0,
    judgeCalls: 0,
    sparsePairCount: 0,
    judgeMs: 0,
    recallMs: 0,
    injected: 0,
    budgetUsed: 0,
    budgetTotal: budget.total,
    tookMs: 0,
    traceWritten: false,
  };

  let merged: MergedCand[] = [];
  let candidates: Hit[] = [];
  // Q4：pinned 项目决议栈要先拉出来；ID 并入 exclude，避免普通池重复注入/重复判官。
  let pinnedInjections: Injection[] = [];
  try {
    pinnedInjections = opts.pinnedOn ? pickPinnedDecisions(store, input?.scopeKey, 300) : [];
  } catch (cause) {
    stats.note = (stats.note ? stats.note + ' | ' : '') + 'PINNED_FAILED：' + errMsg(cause);
  }
  const pinnedIds = new Set(pinnedInjections.map((i) => i.hitId));
  /** 空提问不构成一次决策：连轨迹都不写（02 规格 §2.2 ④：空串 -> 立即返回） */
  let suppressTrace = false;
  let judgeScores: Record<string, number> | undefined;
  let judgeCut: string[] | undefined;
  let judgeVersion: string | undefined;
  let judgeProvider: string | undefined;
  /** 部分段判官失败/超时：已完成段正常注入，未打分段的候选不注入 */
  let partialJudge = false;
  /** 本轮被去重合并掉的候选（P0）：不进注入、也不算 judgeCut，必须单独进 trace 才查得到 */
  let deduped: TraceRec['deduped'];
  const segLabel =
    segments.length === 0 ? undefined : segments.length + '段(' + segmentChars(segments).join('/') + '字)';

  /**
   * 收尾：渲染消息 + 组装 trace + 落盘（写失败只降级记账，不影响注入 —— 02 规格 §2.2 ⑩）。
   */
  /** 常识层：唯一「无条件注入」集合（<=800 字硬上限）。任何出口都要跑，包括「无候选」。 */
  const attachCommon = (base: Injection[]): Injection[] => {
    if (opts.commonOn !== true) return base;
    try {
      const cm = pickCommon(store, {
        cap: Math.min(Number(budget.commonMax ?? 800), 800),
        host: input.hostId,
        scope: 'global',
        render: renderOpts,
      });
      const already = new Set(base.map((x) => x.hitId));
      const out = base.slice();
      for (const it of cm.injections) if (!already.has(it.hitId)) out.push(it);
      if (cm.demoted.length > 0) {
        stats.note = (stats.note ? stats.note + ' | ' : '') + 'common_demoted=' + cm.demoted.length;
      }
      return out;
    } catch (cause) {
      stats.note = (stats.note ? stats.note + ' | ' : '') + 'COMMON_FAILED：' + errMsg(cause);
      return base;
    }
  };

  const finish = (injections: Injection[], error?: string): PreStepOutput => {
    const all = pinnedInjections.length > 0 ? [...pinnedInjections, ...injections] : injections;
    const used = all.reduce(
      (acc, inj) => acc + (typeof inj.chars === 'number' && Number.isFinite(inj.chars) ? inj.chars : charLen(inj.text)),
      0,
    );
    stats.injected = all.length;
    stats.budgetUsed = used;
    stats.tookMs = round1(performance.now() - t0);
    if (error !== undefined) stats.error = error;

    const injectedIds = new Set(all.map((inj) => inj.hitId));
    const domainHist: Record<string, number> = {};
    for (const m of merged) {
      if (!injectedIds.has(m.id)) continue;
      for (const d of m.row.domains) domainHist[d] = (domainHist[d] ?? 0) + 1;
    }

    // 实时环境行：只读 probe 缓存 + 只在环境意图命中时出现（见 src/env/probe.ts 文件头）。
    // 它排在 header 之前、且不计入"N 条记忆" —— 它不是记忆，是本机刚探到的值。
    let envLine: string | null = null;
    if (opts.envOn && envIntent(prompt)) {
      try {
        const snap = peekEnv({ hostId: input?.hostId });
        if (snap !== null) envLine = formatCompact(snap);
      } catch {
        /* 探针失败不阻断注入（peekEnv 自己也不抛，这里只是兜底） */
      }
    }
    const body = all.length > 0 ? renderMemoryMessage(all, opts.header) : '';
    const text = envLine === null ? body : body === '' ? envLine : envLine + '\n' + body;
    if (envLine !== null) stats.note = (stats.note ? stats.note + ' | ' : '') + 'env_injected';
    const messages: PreStepOutput['messages'] = text === '' ? [] : [{ role: 'user', content: text }];

    const turn =
      Number.isInteger(input?.turn) && (input.turn as number) > 0
        ? (input.turn as number)
        : safePrevTurn(store, traceOpts) + 1;

    const judged = judgeScores !== undefined;
    const contextChars = built.reduce((a, b) => a + b.contextChars, 0);
    const sourceSet = new Set(built.map((b) => b.contextSource));
    const contextSource =
      sourceSet.size === 0 ? 'none' : sourceSet.size === 1 ? [...sourceSet][0] : 'mixed';
    const rec: TraceRec = {
      turn,
      ...(input?.sessionId ? { sessionId: input.sessionId } : {}),
      ts: new Date().toISOString(),
      query: clipTrace(prompt),
      ...(segLabel !== undefined ? { seg: segLabel } : {}),
      candidates,
      ...(judgeScores !== undefined ? { judgeScores } : {}),
      ...(judgeCut !== undefined ? { judgeCut } : {}),
      ...(deduped !== undefined ? { deduped } : {}),
      judged,
      ...(judged ? { gate: 'judge_abs' as const, judgeThreshold: opts.judgeThreshold } : {}),
      judgeTemperature: opts.judgeTemperature,
      judgeBias: opts.judgeBias,
      injected: injectedRefsOf(all),
      budgetUsed: used,
      budgetTotal: budget.total,
      zeroHit: injections.length === 0,
      domains: domainHist,
      tookMs: stats.tookMs,
      contextChars,
      contextSource,
      sparsePairCount: stats.sparsePairCount,
      ...(judgeVersion !== undefined ? { judgeVersion } : {}),
      ...(judgeProvider !== undefined ? { provider: judgeProvider } : {}),
      ...(partialJudge ? { partialTimeout: true } : {}),
      ...(error !== undefined ? { error } : {}),
    };

    let trace: TraceRec = rec;
    if (opts.writeTrace && !suppressTrace) {
      try {
        trace = writeTrace(store, rec, traceOpts);
        stats.traceWritten = true;
      } catch (cause) {
        const msg = errMsg(cause);
        stats.traceError = msg;
        stats.traceWritten = false;
        try {
          trace = normalizeTrace(rec, safePrevTurn(store, traceOpts));
        } catch {
          /* 连规范化都失败：把原始记录返回，注入照旧 */
        }
      }
    } else {
      try {
        trace = normalizeTrace(rec, safePrevTurn(store, traceOpts));
      } catch {
        /* 同上 */
      }
    }
    return { inject: messages.length > 0, messages, trace, stats };
  };

  try {
    // ---------------- ⓪ 空输入：不检索、不写轨迹（一次没有用户文本的 step 不构成一次决策）
    if (segments.length === 0) {
      stats.note = 'empty_prompt：没有可检索的用户文本，本轮不注入';
      suppressTrace = true;
      return finish([]);
    }

    // ---------------- ① 逐段召回（四路 + RRF + 准入；段间并发）
    // 长消息先按去重后的 recallQuery 只发一次批量 embedding，再让各段复用缓存。
    // 失败/超时把错误传给 recallAll：向量路在 stats.notes 显式降级，字面/精确/挂载仍进判官。
    let embedClient: EmbedClientLike | null = null;
    if (client !== null && client !== undefined && typeof client.embed === 'function') {
      const uniqueQueries: string[] = [];
      const seenQueries = new Set<string>();
      for (const b of built) {
        const q = typeof b.recallQuery === 'string' ? b.recallQuery.trim() : '';
        if (q === '' || seenQueries.has(q)) continue;
        seenQueries.add(q);
        uniqueQueries.push(q);
      }
      if (uniqueQueries.length > 0) {
        const recallEmbedBudgetMs = Math.min(
          Math.max(1200, Math.floor(opts.deadlineMs * 0.45)),
          Math.max(400, opts.deadlineMs - JUDGE_RESERVE_MS - MIN_JUDGE_BUDGET_MS),
        );
        try {
          const vecByQuery = await preEmbedRecallQueries(client, uniqueQueries, recallEmbedBudgetMs);
          embedClient = {
            embed: (text: string) => {
              const vec = vecByQuery.get(String(text ?? '').trim());
              if (vec === undefined) throw new Error('EMBED_CACHE_MISS：预批量结果里没有该段查询');
              return vec;
            },
          };
        } catch (cause) {
          const embedError = cause instanceof Error ? cause : new Error(String(cause));
          stats.note = (stats.note ? stats.note + ' | ' : '') + 'recall_embed_failed：' + errMsg(embedError);
          embedClient = {
            embed: () => {
              throw embedError;
            },
          };
        }
      }
    }
    const exclude = new Set([...opts.excludeIds, ...pinnedIds]);
    const outs: RecallOut[] = await Promise.all(
      built.map(async (b, i): Promise<RecallOut> => {
        const rt = performance.now();
        try {
          const res = await recallAll({
            store,
            client: embedClient,
            query: b.recallQuery,
            domains,
            scopeKey: input?.scopeKey ?? null,
            borrow: opts.borrowOn ? { minHits: 3, maxScopes: 2, maxMentionScopes: 3 } : false,
            hostId: input?.hostId ?? '',
            // A2：不再按 20 条硬截断；准入后的候选全部进入本段 SparsePairs。
            // 200 只是防极端库的物理护栏，不是业务上限。
            topN: 200,
            perChannelK: opts.perSegmentK,
            seg: 'seg' + (i + 1),
            now: opts.now,
          });
          return {
            i,
            text: b.rawSeg,
            hits: res.hits as Hit[],
            stats: res.stats,
            tookMs: performance.now() - rt,
            contextChars: b.contextChars,
            contextSource: b.contextSource,
          };
        } catch (cause) {
          // recallAll 默认自己吞通道错误；能抛到这里的多半是入参/库级问题 -> 本段记 0 条，不炸整轮
          return {
            i,
            text: b.rawSeg,
            hits: [],
            stats: null,
            tookMs: performance.now() - rt,
            contextChars: b.contextChars,
            contextSource: b.contextSource,
            error: errMsg(cause),
          };
        }
      }),
    );

    for (const o of outs) {
      stats.recallMs += o.tookMs;
      if (o.stats !== null) {
        for (const key of Object.keys(o.stats.channels) as Route[]) {
          if (!Number.isFinite(o.stats.channels[key])) o.stats.channels[key] = 0;
        }
      }
      stats.segments.push({
        text: o.text,
        chars: charLen(o.text),
        hits: o.hits.length,
        channels: o.stats !== null ? { ...o.stats.channels } : emptyChannels(),
        tookMs: round1(o.tookMs),
        contextChars: o.contextChars,
        contextSource: o.contextSource,
        ...(o.error !== undefined ? { error: o.error } : {}),
      });
    }
    stats.recallMs = round1(stats.recallMs);

    // ---------------- ② 合并候选：同 id 只留一条，检索分取各段最高
    const byId = new Map<string, MergedCand>();
    for (const o of outs) {
      for (const hit of o.hits) {
        if (!hit || typeof hit.id !== 'string' || hit.id === '') continue;
        if (exclude.has(hit.id)) continue;
        const prev = byId.get(hit.id);
        if (prev === undefined) {
          const row = store.get(hit.id);
          if (!row) continue; // 召回与读取之间被改状态/删库：跳过，不猜
          byId.set(hit.id, { id: hit.id, hit, row, segs: [o.i] });
          continue;
        }
        if (!prev.segs.includes(o.i)) prev.segs.push(o.i);
        if (hit.score > prev.hit.score) prev.hit = hit;
      }
    }
    stats.candidates = byId.size;
    merged = [...byId.values()].sort((a, b) =>
      b.hit.score !== a.hit.score ? b.hit.score - a.hit.score : a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
    );
    candidates = merged.map((m) => m.hit);
    stats.judgedCandidates = merged.length;

    if (merged.length === 0) {
      stats.note = 'no_candidates：四路召回 + 准入后无候选（常识层仍照常注入）';
      return finish(attachCommon([]));
    }

    // ---------------- ③ 判官：逐段打分，每条取各段最大值
    const judge = client;
    if (judge === null || judge === undefined || typeof judge.score !== 'function') {
      return finish([], 'NO_JUDGE_CLIENT：没有可用的判官客户端；按契约不做保底注入（本轮不注入）');
    }
    judgeVersion = (judge as { version?: string }).version;
    judgeProvider = (judge as { provider?: string }).provider;
    // SparsePairs（Spec v2 §3.4）：第 i 段只给“本段召回并过准入”的候选打分，
    // 不再“全段 × 全候选”笛卡尔积。第 1 段聊 FPGA 的 8 条不会去配第 7 段 SQLite 的 12 条。
    const segRows = built.map((b) => {
      const out = outs.find((o) => o.i === b.segIdx);
      const rows: Array<{ id: string; doc: string }> = [];
      const seen = new Set<string>();
      for (const hit of out?.hits ?? []) {
        if (!hit || typeof hit.id !== 'string' || hit.id === '' || seen.has(hit.id)) continue;
        if (exclude.has(hit.id)) continue;
        const m = byId.get(hit.id);
        if (!m) continue;
        seen.add(hit.id);
        rows.push({ id: hit.id, doc: judgeDoc(m.row, store.latestRev(hit.id), hit.borrowedFrom) });
      }
      return { b, rows };
    });
    stats.judgeCalls = segRows.filter((x) => x.rows.length > 0).length;
    stats.sparsePairCount = segRows.reduce((a, x) => a + x.rows.length, 0);

    const elapsed = performance.now() - t0;
    const judgeBudgetMs = Math.floor(opts.deadlineMs - elapsed - JUDGE_RESERVE_MS);
    if (judgeBudgetMs < MIN_JUDGE_BUDGET_MS) {
      return finish(
        attachCommon([]),
        'DEADLINE_EXCEEDED：召回已用 ' +
          round1(elapsed) +
          'ms，判官只剩 ' +
          judgeBudgetMs +
          'ms（< ' +
          MIN_JUDGE_BUDGET_MS +
          'ms 下限），本轮不注入',
      );
    }
    if (stats.sparsePairCount === 0) {
      stats.note = 'no_pairs：准入后没有任何段-候选配对（常识层仍照常注入）';
      return finish(attachCommon([]));
    }

    const tj = performance.now();
    const best = new Map<string, number>();
    const failedSegs: number[] = [];
    const bad: string[] = [];
    let usedPairs = false;

    // Spec v2 §3.4：本地 service.py 支持一次 IPC 打多对（按长度微批 + deadline）。
    // 云端/LlmJudge 没有 scorePairs，自动走下面的逐段路径。
    if (typeof judge.scorePairs === 'function') {
      const pairList: Array<{ pairId: number; query: string; doc: string }> = [];
      const pairMeta = new Map<number, { id: string; segIdx: number }>();
      let nextPairId = 1;
      for (const { b, rows } of segRows) {
        for (const r of rows) {
          const pairId = nextPairId++;
          pairList.push({ pairId, query: b.judgeQuery, doc: r.doc });
          pairMeta.set(pairId, { id: r.id, segIdx: b.segIdx });
        }
      }
      try {
        const res = await judge.scorePairs(pairList, { deadlineMs: judgeBudgetMs, timeoutMs: judgeBudgetMs });
        usedPairs = true;
        stats.judgeCalls = 1;
        stats.judgeMs = round1(typeof res.ms === 'number' ? res.ms : performance.now() - tj);
        for (const [pairId, raw] of res.scores) {
          const meta = pairMeta.get(pairId);
          if (!meta) continue;
          const p = judgeProb(raw, opts.judgeOutput, { temperature: opts.judgeTemperature, bias: opts.judgeBias });
          if (!Number.isFinite(p)) continue;
          const prev = best.get(meta.id);
          if (prev === undefined || p > prev) best.set(meta.id, p);
        }
        const timed = res.timedOutPairs ?? [];
        const tooLong = res.tooLongPairs ?? [];
        if (timed.length > 0 || tooLong.length > 0) {
          partialJudge = true;
          const segs = new Set<number>();
          for (const pid of [...timed, ...tooLong]) {
            const m = pairMeta.get(pid);
            if (m) segs.add(m.segIdx);
          }
          for (const s of segs) failedSegs.push(s);
          stats.note =
            (stats.note ? stats.note + ' | ' : '') +
            'partialJudgeError：score_pairs 超时 ' + timed.length + ' 对 / 超长 ' + tooLong.length + ' 对（未打分不注入）';
        }
      } catch (cause) {
        // 旧 service.py / 协议失败：不判死整轮，退回逐段 score（下面会跑）
        stats.note =
          (stats.note ? stats.note + ' | ' : '') + 'score_pairs 不可用，退化为逐段 score：' + errMsg(cause);
      }
    }

    if (!usedPairs) {
      await Promise.all(
        segRows.map(async ({ b, rows }) => {
          if (rows.length === 0) return;
          try {
            const scores = await judge.score(b.judgeQuery, rows.map((r) => r.doc), { timeoutMs: judgeBudgetMs });
            if (!Array.isArray(scores) || scores.length !== rows.length) {
              throw new Error(
                '第 ' + (b.segIdx + 1) + ' 段判官返回 ' +
                  (Array.isArray(scores) ? scores.length : typeof scores) + ' 个分数，期望 ' + rows.length,
              );
            }
            for (let j = 0; j < rows.length; j++) {
              const p = judgeProb(scores[j] as number, opts.judgeOutput, {
                temperature: opts.judgeTemperature,
                bias: opts.judgeBias,
              });
              if (!Number.isFinite(p)) throw new Error('判官分不是有限数: ' + String(scores[j]));
              const id = (rows[j] as { id: string }).id;
              const prev = best.get(id);
              if (prev === undefined || p > prev) best.set(id, p);
            }
          } catch (cause) {
            failedSegs.push(b.segIdx);
            bad.push('seg' + (b.segIdx + 1) + ': ' + errMsg(cause));
          }
        }),
      );
      stats.judgeMs = round1(performance.now() - tj);
    }

    if (best.size === 0) {
      if (bad.length === 0) bad.push('score_pairs: 0 completed pairs');
      // 所有段都失败 / 都超时：只放弃按判官挑的记忆，常识层照旧（§3.4）
      return finish(
        attachCommon([]),
        'JUDGE_FAILED：所有段的判官结果都失败（' + bad.join(' | ') + '）；常识层照旧',
      );
    }
    if (failedSegs.length > 0) {
      partialJudge = true;
      stats.note =
        (stats.note ? stats.note + ' | ' : '') +
        'partialJudgeError：seg' + failedSegs.map((i) => i + 1).join(',seg') + ' 未打分（不注入该段候选）';
    }

    const scores: Record<string, number> = {};
    const cut: string[] = [];
    merged.forEach((m) => {
      const p = best.get(m.id);
      if (p === undefined || !Number.isFinite(p)) return;
      scores[m.id] = round6(p);
      if (p < opts.judgeThreshold) cut.push(m.id);
    });
    judgeScores = scores;
    judgeCut = cut;
    stats.judged = Object.keys(scores).length;

    if (cut.length === merged.length) {
      stats.note = 'all_below_threshold：' + cut.length + ' 条全部低于判官阈值 ' + opts.judgeThreshold + '，本轮不注入';
    }

    // ---------------- ④ 注入预算（判官绝对阈值；单段 <= 4 条、总预算 1500 字）
    let injections: Injection[];
    try {
      // 用 Detailed 版本而不是 planInjection：只有它带回 deduped（去重合并记录），
      // 而"为什么这条没进"正是 trace 必须能回答的问题（被合并的条不在 injected，也不在 judgeCut）。
      const plan = planInjectionDetailed(poolSegments(budget), candidates, budget, {
        store,
        judgeScores,
        judgeThreshold: opts.judgeThreshold,
        render: renderOpts,
      });
      injections = plan.injections;
      if (plan.deduped.length > 0) deduped = plan.deduped;
    } catch (cause) {
      return finish(attachCommon([]), 'PLAN_FAILED：' + errMsg(cause));
    }

    injections = attachCommon(injections);

    // ---------------- ⑤ 渲染 + 记轨迹
    return finish(injections);
  } catch (cause) {
    // 兜底：pre-step 抛异常 = 取消本轮提问（02 规格 §2.4），这比"少注入一条"严重一万倍
    try {
      return finish([], 'UNEXPECTED：' + errMsg(cause));
    } catch {
      // 连 trace 都组不出来 —— 只保证"不抛"
      const fallback: TraceRec = {
        turn: 1,
        ts: new Date().toISOString(),
        query: clipTrace(prompt),
        candidates: [],
        injected: [],
        budgetUsed: 0,
        budgetTotal: budget.total,
        zeroHit: true,
        error: 'UNEXPECTED：' + errMsg(cause),
      };
      stats.error = fallback.error;
      stats.tookMs = round1(performance.now() - t0);
      return { inject: false, messages: [], trace: fallback, stats };
    }
  }
}
