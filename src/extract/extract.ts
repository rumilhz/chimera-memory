/**
 * src/extract/extract.ts -- 一次提取 = seed → 独立后台会话（caller delivery）→ 严格 JSON → 写图
 *
 * 与 BTW 的关系（借什么、不借什么）：
 *   - 借：`ctx.subagents.startActivation({ provider, childId, parent, delivery:'caller', ... })`
 *     的起法、`agentOptions.maxTokens = min(上限, 父 maxTokens)` 的继承方式、有界 `dispose()`；
 *   - 不借：fork seed（我们只用落库 episodes 重建输入）、气泡/命令/send_message 回写，
 *     以及 **`outputSchema` / `structured_output`**（见 startActivation 的说明）。
 *
 * 不进主对话的保证（本文件内可核对）：
 *   1. 全程在子 Session 里跑；父 Agent 只作为 `parent` 归属传入；
 *   2. `delivery:'caller'`：父 Agent 收不到 settlement；
 *   3. 本文件不调用任何 `session.append` / `agent.steer` / 消息发送 API；
 *   4. guard（guard.ts）永久拒绝 send_message 与一切非 memory 工具；
 *   5. 结果只写 SQLite；错误只走 job.error + diag。
 *
 * 失败语义：stopReason 非 completed / JSON 解析失败 / 顶层 schema 失败 → 整个 job error，
 * **不部分写入**（单条证据/密钥问题在 apply 里逐条丢弃，属于允许的降级）。
 */

import type { DeltaEvidence, DeltaItem, DeltaOp, ReconcileDelta } from '../types.ts';
import { DELTA_OPS, isMemoryKind } from '../types.ts';
import type { Store } from '../core/store.ts';
import { buildExtractSeed, buildReconcileSeed } from './seed.ts';
import type { ReconcileSeed } from './seed.ts';
import { ExtractValidationError, applyDraft, redactPreview } from './apply.ts';
import {
  normalizeDeclarations,
  readBeforeWrite,
  renderExistingForPrompt,
  normalizeOps,
  applyReconcile,
  RECONCILER_PROMPT,
} from './reconciler.ts';
import type { ExtractorGuard } from './guard.ts';
import type { InternalExtractJobRequest } from './jobs.ts';
import { ensureExtractSchema } from './schema.ts';
import type {
  ActivationLike,
  DiagFn,
  DraftItem,
  ExtractConfig,
  ExtractDraft,
  ExtractJobResult,
  ParentAgentLike,
  ProviderLike,
  SkipRecord,
  SubagentsLike,
} from './types.ts';
import type { EmbedClientLike } from '../recall/vector.ts';

export class ExtractRunError extends Error {
  readonly code: 'disabled' | 'provider' | 'stop' | 'parse' | 'schema' | 'aborted' | 'empty' | 'internal';
  constructor(code: ExtractRunError['code'], message: string) {
    super(message);
    this.name = 'ExtractRunError';
    this.code = code;
  }
}

// ================================================================ reconcile delta
/**
 * 写路径的模型输出契约（**纯文本 JSON**，绝不传 outputSchema）：
 *
 *   { "items": [ { op, memoryId?, title, summary, kind, topic?, body?,
 *                  evidence: [{ episodeId, turn?, quote }], confidence, validFrom?,
 *                  conflicting?, reason? } ], "notes"?: string }
 *
 * 四种 op（applyDelta 消费）：
 *   add        新事实 → 项目内高置信自动落库，其余转候选
 *   reinforce  相关记忆里已有同一事实（memoryId 必填）→ 只补证据，不改写旧条
 *   supersede  单个值被明确替换（memoryId 必填）→ 只在护栏通过时自动替换，否则待审候选
 *   noop       没有 durable 内容 / 已被覆盖且无新证据 → 不写
 *
 * **conflicting 护栏**（本文件只负责标记，applyDelta 决定是否降级为候选）：
 *   confidence < 0.8 或 title/summary/body/quote 出现临时/调试措辞 → conflicting=true。
 *   applyDelta 必须把 conflicting 条目的 supersede 一律降级成候选（旧条保持 active），
 *   不得自动替换。
 */
/**
 * Delta 的**形状**定义在 types.ts（唯一来源：apply/jobs/extract 共用）：
 *   DeltaItem { op, memoryId, title, summary, kind, topic, body?, evidence[], confidence,
 *               validFrom, conflicting, conflictReasons?, status?, reason? }
 * 本文件只负责：解析模型文本 → normalizeDelta → 交给 applyDelta。
 */

/** supersede 自动执行的最低置信度（契约硬要求：低于它绝不自动替换）。 */
export const SUPERSEDE_MIN_CONFIDENCE = 0.8;

/** 单次 delta 最多接受的条目数（超出截断并记 skipped，防止模型刷屏）。 */
export const MAX_DELTA_ITEMS = 12;

/**
 * 临时/调试措辞。命中即把条目标成 conflicting（只进待审候选）。
 * 刻意保守：只认明确的"非长期"词，不做"先/暂时性"这类会把正常偏好误伤的宽匹配。
 */
export const TEMPORARY_OR_DEBUG_RE =
  /(临时|暂定|暂时|占位|权宜|试验|调试|debug|temporary|for now|workaround|TODO|FIXME|HACK|待定)/i;

export interface NormalizeDeltaResult {
  delta: ReconcileDelta;
  skipped: SkipRecord[];
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function pickText(obj: Record<string, unknown>, keys: readonly string[]): string {
  for (const key of keys) {
    const v = obj[key];
    if (typeof v === 'string') {
      const trimmed = v.trim();
      if (trimmed !== '') return trimmed;
    } else if (typeof v === 'number' && Number.isFinite(v) && key !== 'turn') {
      return String(v);
    }
  }
  return '';
}

function clipText(text: unknown, max: number): string {
  const s = String(text ?? '').replace(/\r\n/g, '\n').trim();
  return s.length <= max ? s : s.slice(0, max);
}

/** 临时/调试措辞检测（导出给 applyDelta / 测试复用，口径只此一处）。 */
export function isTemporaryOrDebugWording(text: string): boolean {
  return TEMPORARY_OR_DEBUG_RE.test(String(text ?? ''));
}

/**
 * supersede 是否**不安全**（必须降级为候选、不能自动替换）。
 * 与 applyDelta 的护栏同口径：conflicting / 低置信 / 临时调试措辞，任一命中即不安全。
 */
export function isSupersedeUnsafe(
  item: Pick<DeltaItem, 'op' | 'confidence' | 'conflicting' | 'title' | 'summary' | 'body' | 'evidence'>,
): boolean {
  if (item.op !== 'supersede') return false;
  if (item.conflicting === true) return true;
  if (!(Number(item.confidence) >= SUPERSEDE_MIN_CONFIDENCE)) return true;
  const text = [item.title, item.summary, item.body ?? '', ...(item.evidence ?? []).map((e) => e.quote)].join('\n');
  return isTemporaryOrDebugWording(text);
}

function normalizeEvidence(
  raw: unknown,
  idx: number,
  label: string,
  skipped: SkipRecord[],
): DeltaEvidence[] {
  if (!Array.isArray(raw)) return [];
  const byEpisode = new Map<number, DeltaEvidence>();
  for (const entry of raw) {
    const ev = asRecord(entry);
    if (!ev) {
      skipped.push({ reason: 'evidence 不是对象', idx, title: label });
      continue;
    }
    const idRaw = ev.episodeId ?? ev.episode_id;
    const id = Number(idRaw);
    if (!Number.isInteger(id) || id <= 0) {
      skipped.push({ reason: 'evidence.episodeId 不是正整数', idx, title: label });
      continue;
    }
    const quote = clipText(ev.quote, 400);
    if (quote === '') {
      skipped.push({ reason: `evidence ${id} 缺少 quote`, idx, title: label });
      continue;
    }
    const turnRaw = Number(ev.turn);
    const turn = Number.isFinite(turnRaw) ? Math.trunc(turnRaw) : null;
    const prev = byEpisode.get(id);
    // 同一 episode 多条证据只留最长 quote（apply 侧还会再做一次原文子串校验）
    if (!prev || quote.length > prev.quote.length) byEpisode.set(id, { episodeId: id, turn, quote });
  }
  return [...byEpisode.values()];
}

/**
 * 把模型输出（未知 JSON）严格归一化成 ReconcileDelta。**不写库、不碰 DB。**
 *
 * - 顶层形状错误（非对象 / items 非数组）→ 硬失败（ExtractRunError schema）；
 * - 单条问题（非法 op/kind、缺 memoryId、无 evidence、非法 confidence）→ 丢弃该条并记 skipped；
 * - confidence < 0.8 或临时/调试措辞 → 保留条目但标 conflicting=true（apply 只进候选）。
 *
 * 同时接受 camelCase 与 snake_case 别名（episode_id/memory_id/valid_from），
 * 因为模型偶尔会按旧 schema 写；归一化后 apply 只会看到 canonical 形状。
 */
export function normalizeDelta(raw: unknown): NormalizeDeltaResult {
  const skipped: SkipRecord[] = [];
  const obj = asRecord(raw);
  if (!obj) throw new ExtractRunError('schema', 'delta 顶层不是 JSON 对象');
  if (!Array.isArray(obj.items)) throw new ExtractRunError('schema', 'delta.items 不是数组');

  const rawItems = obj.items as unknown[];
  if (rawItems.length > MAX_DELTA_ITEMS) {
    skipped.push({ reason: `items 超过 ${MAX_DELTA_ITEMS} 条（截断 ${rawItems.length - MAX_DELTA_ITEMS} 条）` });
  }

  const items: DeltaItem[] = [];
  rawItems.slice(0, MAX_DELTA_ITEMS).forEach((rawItem, idx) => {
    const it = asRecord(rawItem);
    if (!it) {
      skipped.push({ reason: 'item 不是对象', idx });
      return;
    }
    const opRaw = pickText(it, ['op']).toLowerCase();
    if (!(DELTA_OPS as readonly string[]).includes(opRaw)) {
      skipped.push({ reason: `非法 op=${opRaw || '(空)'}`, idx });
      return;
    }
    const op = opRaw as DeltaOp;
    const label = clipText(it.title, 40);
    const kindRaw = pickText(it, ['kind']);
    // noop 只是"什么都不做"，kind 缺省按 fact 收纳（不因为模型省略 kind 丢语义）
    const kind = isMemoryKind(kindRaw) ? kindRaw : op === 'noop' ? 'fact' : '';
    if (kind === '') {
      skipped.push({ reason: `非法 kind=${kindRaw || '(空)'}`, idx, title: label });
      return;
    }
    const title = clipText(it.title, 40);
    const summary = clipText(it.summary, 80);
    if (op !== 'noop' && (title === '' || summary === '')) {
      skipped.push({ reason: 'title/summary 为空', idx, title: label });
      return;
    }
    const memoryId = pickText(it, ['memoryId', 'memory_id']) || null;
    if ((op === 'reinforce' || op === 'supersede') && memoryId === null) {
      skipped.push({ reason: `op=${op} 缺少 memoryId`, idx, title: label });
      return;
    }
    const evidence = normalizeEvidence(it.evidence, idx, label, skipped);
    if (op !== 'noop' && evidence.length === 0) {
      skipped.push({ reason: '没有可回查的 evidence', idx, title: label });
      return;
    }
    const confidence = Number(it.confidence);
    if (!Number.isFinite(confidence) || confidence < 0 || confidence > 1) {
      skipped.push({ reason: `非法 confidence=${String(it.confidence)}`, idx, title: label });
      return;
    }
    const body = clipText(it.body, 8_000);
    const conflictReasons: string[] = [];
    if (it.conflicting === true) conflictReasons.push('model-marked');
    if (op !== 'noop' && confidence < SUPERSEDE_MIN_CONFIDENCE) conflictReasons.push('low-confidence');
    if (
      op !== 'noop' &&
      isTemporaryOrDebugWording([title, summary, body, ...evidence.map((e) => e.quote)].join('\n'))
    ) {
      conflictReasons.push('temporary-or-debug-wording');
    }
    const validFrom = pickText(it, ['validFrom', 'valid_from']) || null;
    const reason = pickText(it, ['reason', 'why']) || undefined;
    const topic = pickText(it, ['topic']) || null;
    const item: DeltaItem = {
      op,
      memoryId,
      title,
      summary,
      kind,
      topic,
      evidence,
      confidence,
      validFrom,
      conflicting: conflictReasons.length > 0,
      status: conflictReasons.length > 0 ? 'conflicting' : 'ok',
    };
    if (body !== '') item.body = body;
    if (conflictReasons.length > 0) item.conflictReasons = conflictReasons;
    if (reason !== undefined) item.reason = reason;
    items.push(item);
  });

  const notes = typeof obj.notes === 'string' ? clipText(obj.notes, 2_000) : '';
  const delta: ReconcileDelta = { items };
  if (notes !== '') delta.notes = notes;
  return { delta, skipped };
}

// ---------------------------------------------------------------- applyDelta 契约
/**
 * applyDelta 的输入/输出（与 apply.ts 的实现方冻结）。
 * seed 传整个 ReconcileSeed：apply 用它做 evidence 白名单（seed.episodes）、
 * 项目根、existingMemories 与项目键。
 */
export interface DeltaApplyInput {
  store: Store;
  delta: ReconcileDelta;
  seed: ReconcileSeed;
  job: { id: string; sessionId: string; projectKey: string | null; trigger: string };
  config: ExtractConfig;
  now?: Date;
}

export interface DeltaApplyOutcome {
  written: string[];
  candidates: string[];
  merged: number;
  superseded: string[];
  skipped: unknown[];
  autoWriteLimitHit?: boolean;
}

export type DeltaApplyFn = (input: DeltaApplyInput) => DeltaApplyOutcome | Promise<DeltaApplyOutcome>;

/**
 * 召回 topK 默认值（lead 2026-11-21 裁定）：
 *   项目 8 + global 4，合并去重后按 RRF 分排序，总数 ≤12。
 * backfill 的 window seed 一律 includeGlobal=false，也不产 global 候选。
 */
export const RECONCILE_DEFAULT_PROJECT_TOPK = 8;
export const RECONCILE_DEFAULT_GLOBAL_TOPK = 4;
export const RECONCILE_MAX_RELATED = 12;

/**
 * 把 applyDelta 的返回归一化成稳定形状（apply 侧是另一文件，防御性收口）。
 * 缺字段一律当空/0，不凭空造写入。
 */
export function normalizeApplyOutcome(raw: unknown): DeltaApplyOutcome {
  const obj = asRecord(raw) ?? {};
  const arr = (value: unknown): string[] =>
    Array.isArray(value) ? value.map((x) => String(x)).filter((x) => x !== '') : [];
  const num = (value: unknown): number => {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
  };
  const outcome: DeltaApplyOutcome = {
    written: arr(obj.written),
    candidates: arr(obj.candidates),
    merged: num(obj.merged),
    superseded: arr(obj.superseded),
    skipped: Array.isArray(obj.skipped) ? obj.skipped.slice() : [],
  };
  if (obj.autoWriteLimitHit === true) outcome.autoWriteLimitHit = true;
  return outcome;
}

/**
 * reconcile delta → 旧 DraftItem 的**兼容桥**（只在 apply.ts 尚未导出 applyDelta 时使用）。
 *
 * 为什么需要：reconcile 分支与旧 applyDraft 的写语义不同（op vs target），但 apply.ts 的
 * 落地方可能还没提交 applyDelta。这里不实现第二套写库，只把 delta 映射回旧 applyDraft
 * 能理解的草稿，**复用同一份写语义**；applyDelta 一旦可用，resolveApplyDelta 优先用它。
 *
 * 映射规则：
 *   noop        → 不产草稿
 *   add         → target=child（kind=project 时 root，交给 apply 转候选）
 *   reinforce   → 复用目标条的 title/summary/kind，让 applyDraft 的"同键/近重复只补证据"命中
 *   supersede   → 护栏安全 → supersede；不安全 → contradicts + 压置信，旧条保持 active
 *   conflicting → 一律把置信压到 autoWriteMinConfidence 以下，确保只进候选（applyDraft 无强制候选开关）
 */
export function deltaToLegacyDraft(
  store: Store,
  delta: ReconcileDelta,
  config: ExtractConfig,
): { draft: ExtractDraft; notes: SkipRecord[] } {
  const notes: SkipRecord[] = [];
  const items: DraftItem[] = [];
  for (const item of delta.items) {
    if (item.op === 'noop') continue;
    const draftItem: DraftItem = {
      target: item.kind === 'project' ? 'root' : 'child',
      kind: item.kind,
      title: item.title,
      summary: item.summary,
      confidence: item.confidence,
      evidence: item.evidence.map((e) => ({ episode_id: e.episodeId, quote: e.quote })),
    };
    if (item.body !== undefined && item.body !== '') draftItem.body = item.body;
    if (item.op === 'reinforce' && item.memoryId) {
      const row = store.get(item.memoryId);
      if (!row) {
        notes.push({ reason: `reinforce 目标 ${item.memoryId} 不存在，已丢弃`, title: item.title });
        continue;
      }
      // 复制目标条文本 → applyDraft 的同键去重命中目标，只补证据不新建
      draftItem.title = row.title;
      draftItem.summary = row.summary;
      draftItem.kind = row.kind;
    }
    if (item.op === 'supersede' && item.memoryId) {
      if (isSupersedeUnsafe(item)) {
        draftItem.contradicts = {
          old_id: item.memoryId,
          why: item.reason ?? `supersede 不安全（${(item.conflictReasons ?? []).join(',') || 'unsafe'}）→ 待审`,
        };
        notes.push({ reason: 'supersede 不安全，已降级为待审候选（旧条保持 active）', title: item.title });
      } else {
        draftItem.supersede = { old_id: item.memoryId, why: item.reason ?? 'supersede' };
      }
    }
    if (item.conflicting) {
      draftItem.confidence = Math.min(
        draftItem.confidence,
        Math.max(0, config.autoWriteMinConfidence - 0.01),
      );
      notes.push({ reason: 'legacy 兜底：conflicting 条目只进候选（置信压到自动落库阈值下）', title: item.title });
    }
    items.push(draftItem);
  }
  return { draft: { items }, notes };
}

/** legacy 兜底实现（复用 applyDraft；不新增任何写库逻辑）。 */
function createLegacyDeltaApplier(store: Store, config: ExtractConfig, diag: DiagFn): DeltaApplyFn {
  return async (input) => {
    const { draft, notes } = deltaToLegacyDraft(input.store, input.delta, input.config);
    diag('extract-applydelta-fallback-legacy', { items: input.delta.items.length, droppedByMap: notes.length });
    const legacySeed = buildExtractSeed(input.store, {
      sessionId: input.seed.sessionId,
      turn: input.seed.turn,
      turnFrom: input.seed.turnFrom,
      turnTo: input.seed.turnTo,
      config: input.config,
    });
    const applied = applyDraft({
      store: input.store,
      draft,
      job: { id: input.job.id, sessionId: input.job.sessionId, projectKey: input.seed.projectKey },
      config: input.config,
      episodes: legacySeed.episodes,
      existing: legacySeed.existingMemories,
      projectRootId: legacySeed.project?.rootMemoryId ?? null,
      now: input.now,
    });
    return { ...applied, skipped: [...applied.skipped, ...notes] };
  };
}

export interface ExtractorOptions {
  store: Store;
  subagents: SubagentsLike;
  config: ExtractConfig;
  guard?: ExtractorGuard;
  diag?: DiagFn;
  now?: () => Date;
  /**
   * 可选 embed 客户端（recall B 路）。缺省只走字面/精确/标签三路，
   * B 路会以 notes 形式降级（不抛、不影响 reconcile seed 生成）。
   */
  embedClient?: EmbedClientLike | null;
  /**
   * applyDelta 注入（测试/宿主可覆盖）。缺省动态 import `./apply.ts` 的 `applyDelta`；
   * 两处都没有时 job 直接 error —— **绝不在本文件里自己实现一份写库逻辑**。
   */
  applyDelta?: DeltaApplyFn;
  /** buildReconcileSeed 的覆盖项（topK/window/recall=false 等；测试常用）。 */
  reconcile?: {
    projectTopK?: number;
    globalTopK?: number;
    recentAssistants?: number;
    domains?: string[];
    recall?: boolean;
  };
  /**
   * childId 生成器。默认：动态 import 宿主的 `SessionId()` brand（BTW 同款），
   * 失败就退回裸 UUID（宿主把 branded string 当 string 用；不需要类型层面的 brand）。
   */
  childIdFactory?: () => string | Promise<string>;
}

let sessionIdBrandPromise: Promise<((raw: string) => string) | undefined> | undefined;

function loadSessionIdBrand(): Promise<((raw: string) => string) | undefined> {
  // 变量 specifier：宿主的包只在运行时（profile 解析链）可见，静态 import 会让 tsc 报找不到模块；
  // 也和 BTW 一样用动态 import + catch 做版本漂移兜底。
  const specifier = '@deepseek-ai/dsh-session';
  sessionIdBrandPromise ??= import(specifier)
    .then((mod: { SessionId?: unknown }) =>
      typeof mod?.SessionId === 'function' ? (raw: string): string => String((mod.SessionId as (x: string) => string)(raw)) : undefined,
    )
    .catch(() => {
      sessionIdBrandPromise = undefined;
      return undefined;
    });
  return sessionIdBrandPromise;
}

async function defaultChildId(): Promise<string> {
  const brand = await loadSessionIdBrand();
  const raw = globalThis.crypto.randomUUID();
  return brand ? brand(raw) : raw;
}

/** 模型可能残留的裸工具调用片段（guard 已拒绝执行，这里只清文本）。 */
export function sanitizeModelText(raw: string): string {
  return String(raw ?? '')
    .replace(/<tool_call>[\s\S]*?<\/tool_call>/gi, '')
    .replace(/<function_call>[\s\S]*?<\/function_call>/gi, '')
    .replace(/```(?:tool_call|function_call)[\s\S]*?```/gi, '')
    .trim();
}

/**
 * 从子会话结果里取**未知 JSON 对象**（reconcile delta 或 legacy draft）。
 *
 * **以纯文本 JSON 为准**：不传 outputSchema（宿主会拒绝受限子集之外的 schema，
 * 且会注册被零工具 guard 拒绝的 structured_output 工具）。文本优先；只有文本为空
 * 时才接受 `structured`（兼容历史/其它调用方，正常路径不会出现）。
 */
export function parseJsonObjectFromResult(result: {
  output?: readonly { type?: string; text?: string }[];
  structured?: unknown;
}): unknown {
  const text = sanitizeModelText(
    (result.output ?? [])
      .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
      .map((b) => b.text ?? '')
      .join(''),
  );
  if (text === '') {
    // 正常路径不会走到这里（没传 outputSchema 就没有 structured）；仅作兜底。
    if (result.structured !== undefined && result.structured !== null) {
      if (typeof result.structured !== 'object' || Array.isArray(result.structured)) {
        throw new ExtractRunError('parse', 'structured 不是 JSON 对象');
      }
      return result.structured;
    }
    throw new ExtractRunError('empty', '子会话没有返回文本');
  }
  const fenced = text.replace(/```(?:json)?\s*([\s\S]*?)```/gi, '$1').trim();
  const start = fenced.indexOf('{');
  const end = fenced.lastIndexOf('}');
  if (start < 0 || end <= start) {
    throw new ExtractRunError('parse', `输出里找不到 JSON 对象: ${redactPreview(text)}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(fenced.slice(start, end + 1));
  } catch (error) {
    throw new ExtractRunError(
      'parse',
      `JSON 解析失败: ${error instanceof Error ? error.message : String(error)}；片段: ${redactPreview(fenced.slice(start, end + 1))}`,
    );
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new ExtractRunError('parse', 'JSON 顶层不是对象');
  }
  return parsed;
}

/** 旧契约（items[].target / global_candidates）的草稿。保留给历史调用方/兼容测试。 */
export function parseDraftFromResult(result: {
  output?: readonly { type?: string; text?: string }[];
  structured?: unknown;
}): ExtractDraft {
  return parseJsonObjectFromResult(result) as ExtractDraft;
}

/**
 * 判断模型输出是旧文件草稿还是 reconcile delta。
 *
 * 为什么要兼容：写路径正在从「extractDraft」切到「reconcile delta」，回放/旧客户端
 * 仍可能返回 target/global_candidates 形状。识别到旧形状就走旧 seed+applyDraft，
 * 不把旧输出误当 delta（否则每个旧调用方都会 error）。
 */
export function looksLikeLegacyDraft(parsed: unknown): boolean {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
  const obj = parsed as Record<string, unknown>;
  if (Array.isArray(obj.global_candidates)) return true;
  const items = obj.items;
  if (!Array.isArray(items) || items.length === 0) return false;
  return items.some((raw) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
    const item = raw as Record<string, unknown>;
    return typeof item.target === 'string' || !('op' in item);
  });
}

function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason ?? new Error('aborted'));
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(signal.reason ?? new Error('aborted'));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

async function disposeBounded(activation: ActivationLike, ms: number): Promise<void> {
  const dispose = Promise.resolve()
    .then(() => activation.dispose())
    .catch(() => undefined);
  if (!(ms > 0)) {
    await dispose;
    return;
  }
  const timer = new Promise<void>((resolve) => {
    const t = setTimeout(resolve, ms);
    t.unref?.();
  });
  await Promise.race([dispose, timer]);
}

export class Extractor {
  private readonly store: Store;
  private readonly subagents: SubagentsLike;
  private readonly config: ExtractConfig;
  private readonly guard?: ExtractorGuard;
  private readonly diag: DiagFn;
  private readonly nowFn: () => Date;
  private readonly childIdFactory: () => string | Promise<string>;
  private readonly embedClient: EmbedClientLike | null;
  private readonly applyDeltaOption?: DeltaApplyFn;
  private readonly reconcile: NonNullable<ExtractorOptions['reconcile']>;
  /** 记忆化的 applyDelta 解析结果（动态 import 只做一次） */
  private resolvedApplyDelta?: DeltaApplyFn;

  constructor(opts: ExtractorOptions) {
    this.store = opts.store;
    this.subagents = opts.subagents;
    this.config = opts.config;
    this.guard = opts.guard;
    this.diag = opts.diag ?? (() => {});
    this.nowFn = opts.now ?? (() => new Date());
    this.childIdFactory = opts.childIdFactory ?? defaultChildId;
    this.embedClient = opts.embedClient ?? null;
    this.applyDeltaOption = opts.applyDelta;
    this.reconcile = opts.reconcile ?? {};
    ensureExtractSchema(this.store);
  }

  /** v2 两阶段 Reconciler 的单次子会话调用：返回解析后的 JSON 对象。 */
  private async callChildJson(req: InternalExtractJobRequest, input: string, stage: string): Promise<unknown> {
    const { activation, providerName, releaseId } = await this.startActivation(req, input);
    let result;
    try {
      result = await raceWithAbort(activation.result, req.signal);
    } finally {
      await disposeBounded(activation, this.config.cleanupTimeoutMs);
      try { releaseId(); } catch { /* ignore */ }
    }
    const stopReason = String(result?.stopReason ?? '');
    this.diag('extract-reconcile-stage', {
      jobId: req.jobId, stage, provider: providerName, stopReason,
      chars: (result?.output ?? []).reduce((n, b) => n + String(b?.text ?? '').length, 0),
    });
    if (stopReason !== 'completed') {
      throw new ExtractRunError('stop', `v2/${stage}: 子会话 stopReason=${stopReason}${result?.diagnostic ? `（${result.diagnostic}）` : ''}`);
    }
    return parseJsonObjectFromResult(result);
  }

  /** 给 CREATE/SUPERSEDE/UPDATE_REV 写出的条目补 mem_emb（真实 embed 模型名 + 写路径超时）。 */
  private async backfillVectors(ids: string[]): Promise<number> {
    const client = this.embedClient;
    const embedFn = client && typeof client.embed === 'function' ? client.embed : null;
    if (!embedFn || ids.length === 0) return 0;
    const rows = ids.map((id) => this.store.get(id)).filter((r): r is NonNullable<typeof r> => !!r);
    if (rows.length === 0) return 0;
    const texts = rows.map((r) => `${r.title}\n${r.summary}`);
    let model = '';
    const clientModel = (client as { embedModel?: unknown } | null)?.embedModel;
    if (typeof clientModel === 'string' && clientModel.trim() !== '') model = clientModel;
    if (!model) {
      try {
        const m = this.store.database.prepare('SELECT model FROM mem_emb LIMIT 1').get() as { model?: string } | undefined;
        if (m && typeof m.model === 'string' && m.model.trim() !== '') model = m.model;
      } catch { /* ignore */ }
    }
    if (!model) model = 'unknown';
    const writeTimeoutMs = (client as { embedWriteTimeoutMs?: unknown } | null)?.embedWriteTimeoutMs;
    const embedOpts = typeof writeTimeoutMs === 'number' && Number.isFinite(writeTimeoutMs) && writeTimeoutMs > 0
      ? { timeoutMs: writeTimeoutMs }
      : undefined;
    const raw = await (embedFn as unknown as (texts: string[], opts?: { timeoutMs?: number }) => Promise<unknown>).call(client, texts, embedOpts);
    const vecs = Array.isArray(raw) ? raw : [];
    let n = 0;
    for (let i = 0; i < rows.length; i++) {
      const v = vecs[i];
      if (Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === 'number' && Number.isFinite(x))) {
        this.store.insertVector(rows[i].id, v as number[], model);
        n++;
      }
    }
    return n;
  }

  /**
   * Spec v2 §3.6 两阶段 L2 Reconciler：
   *   Phase 1 只提取 persistent 声明（mutability/stability/slot_key/applies）并过滤 ephemeral；
   *   Phase 2 先用 slot_key + recallAll(top5) 查现有 active 记忆回喂，再让 L2 输出 ReconcileOp[]。
   * reconcileMode='dry_run' 时只打诊断不写库；'v2' 才走 applyReconcile。
   */
  private async runReconcileV2(
    req: InternalExtractJobRequest,
    seed: ReconcileSeed,
    startedAt: number,
    base: { jobId: string; sessionId: string; turnFrom: number; turnTo: number },
    trigger: string,
  ): Promise<ExtractJobResult> {
    const projectKey = String(seed.projectKey ?? '').trim();
    if (projectKey === '') throw new ExtractRunError('internal', 'v2 reconciler: 无法确定 projectKey');
    const clip = (s: string, n: number): string => { const a = Array.from(String(s ?? '')); return a.length <= n ? a.join('') : a.slice(0, n).join('') + '…'; };
    // Phase 1 只喂最近 6 条 episode（每条 ≤400 字）：整窗/10 条会让推理模型 Phase1 单次 50~60s，加上 Phase2 撞 90s 总超时。
    const epText = seed.episodes.slice(-6).map((e) => `## ep ${e.id} | turn ${e.turn} | ${e.role}\n${clip(e.text, 400)}`).join('\n');

    // ---- Phase 1：只提取声明 ----
    const p1 = [
      RECONCILER_PROMPT,
      '',
      '【本轮只做 Phase 1：声明提取】不要输出 ops，不要对账，不要引用现有记忆 id。',
      '只输出一行严格 JSON，不要 markdown/代码围栏，不要解释、不要思考过程。格式：{"declarations":[{"title","summary","kind","mutability","stability","slot_key","applies","observed_at?","confidence?","evidence":[{"episodeId","quote"}]}]}',
      'persistent 声明最多 6 条（超过会被截断；一个 slot 只声明当前最新状态）；summary ≤80 字、evidence 每条 quote ≤60 字且最多 2 条；不要输出 body、不要输出 ops。输出尽量精简。若无持久声明，输出 {"declarations":[]}。',
      'stability=ephemeral 的临时态也要列出（Node 会按协议丢弃并计数）；persistent 必须有非空 slot_key 与合法 mutability。',
      '一律标 ephemeral（不要写成 persistent）：一次性打包/导出文件（zip / review package）、发给外部审阅的临时材料、单次会话里的临时进度播报/阶段汇报、临时排查中间状态、一次性汇报文档。',
      'slot_key 统一用 <域>:<对象>:<属性>（如 net:<device>:uplink、judge:calib:cloud），不要混加 proj: / project: / docs: 前缀。',
      'kind 用现有类别（fact/decision/constraint/procedure/warning/preference/env/project/requirement）；state/rule 是 mutability，不是 kind。',
      '',
      '【窗口 episodes】',
      epText,
    ].join('\n');
    const phase1 = await this.callChildJson(req, clip(p1, this.config.maxInputChars), 'phase1');
    const decl = normalizeDeclarations(phase1);
    this.diag('extract-reconcile-v2', {
      jobId: req.jobId, stage: 'phase1', project: projectKey,
      persistent: decl.declarations.length, droppedEphemeral: decl.droppedEphemeral.length, rejected: decl.rejected.length,
      slots: [...new Set(decl.declarations.map((d) => d.slot_key))],
    });
    if (decl.declarations.length === 0) {
      return {
        ...base, kind: 'success', written: 0, candidates: 0, merged: 0,
        skipped: decl.rejected.length, inputEpisodes: seed.episodes.length,
        costMs: Date.now() - startedAt, projectKey,
        reason: 'v2: no persistent declarations' + (decl.droppedEphemeral.length ? ` (dropped ${decl.droppedEphemeral.length} ephemeral)` : ''),
      };
    }

    // ---- Read-Before-Write：按 slot_key + recallAll(top5) 查现有 active ----
    const rbb = await readBeforeWrite(this.store, decl.declarations, {
      projectKey, sessionId: req.sessionId, useRecall: true, recallTopK: 5, embedClient: this.embedClient,
    });

    // ---- Phase 2：带现有记忆 + 声明，输出 ops ----
    const p2 = [
      RECONCILER_PROMPT,
      '',
      '【本轮只做 Phase 2：对账】只输出严格 JSON：{"ops":[...]}，ops 是以下之一：',
      '{"op":"NOOP","reason":"..."}',
      '{"op":"APPEND_EVIDENCE","targetId":"...","quote":"...","episodeId":N,"reason":"..."}',
      '{"op":"UPDATE_REV","targetId":"...","patch":{"title?","summary?","body?","slot_key?","observed_at?","mutability?"},"reason":"..."}',
      '{"op":"SUPERSEDE","oldIds":["..."],"next":{...MemoryPayload...},"reason":"..."}',
      '{"op":"CREATE","next":{...MemoryPayload...}}',
      '最多 6 条 op；同 slot_key 的持久变更才 SUPERSEDE；不确定/临时态用 NOOP；严禁删除旧行。next/声明里 evidence 直接复用 Phase 1 声明中的 evidence（episodeId+quote），不要自己编 quote。',
      '硬规则：对已有 slot_key 的现有记忆执行 SUPERSEDE 或 UPDATE_REV 时，next/patch 的 slot_key 必须原样复用回喂行里的 slot=...（不要另造同义前缀），否则会被判为跨槽覆写、只能进人工提案。',
      '',
      '【现有 active 同主题记忆（Node 已按 slot_key + recallAll top5 查好；只能引用这些 id）】',
      renderExistingForPrompt(rbb),
      '',
      '【本轮 Phase 1 的 persistent 声明（next 的 evidence 从这里复用）】',
      JSON.stringify(decl.declarations.map((d) => ({ ...d, evidence: d.evidence ?? [] }))),
    ].join('\n');
    const phase2 = await this.callChildJson(req, clip(p2, this.config.maxInputChars), 'phase2');
    const opsNorm = normalizeOps(phase2, this.config.maxOpsPerJob ?? 6);
    const mode = this.config.reconcileMode === 'dry_run' ? 'dry_run' as const : 'apply' as const;
    const applied = applyReconcile(this.store, opsNorm.ops, { projectKey, sessionId: req.sessionId }, { mode, now: this.nowFn().toISOString() });
    // 新写入 / 更新 / 替代后的条目补向量；失败只记诊断，不回滚主写入。
    let embedded = 0;
    if (mode === 'apply' && this.embedClient) {
      const ids = new Set<string>();
      for (const a of applied.applied) {
        if (a.id) ids.add(a.id);
        if (a.op === 'UPDATE_REV' && Array.isArray(a.targetIds)) for (const t of a.targetIds) ids.add(t);
      }
      try {
        embedded = await this.backfillVectors([...ids]);
      } catch (e) {
        this.diag('extract-v2-embed-failed', { jobId: req.jobId, ids: [...ids], msg: String((e as Error)?.message ?? e).slice(0, 200) });
      }
    }
    this.diag('extract-reconcile-v2', {
      jobId: req.jobId, stage: 'phase2', mode, project: projectKey,
      declared: decl.declarations.length, droppedEphemeral: decl.droppedEphemeral.length,
      ops: opsNorm.ops.map((o) => o.op), truncated: opsNorm.truncated,
      plannedAuto: applied.plannedAuto, plannedProposals: applied.plannedProposals,
      applied: applied.applied.length, proposals: applied.proposals.length, rejected: applied.rejected.length + opsNorm.rejected.length,
      embedded, recallErrors: rbb.recallErrors,
      rbbHits: Object.fromEntries([...rbb.bySlot.entries()].map(([slot, rows]) => [slot, rows.map((x) => x.id)])),
    });
    const written = mode === 'apply'
      ? applied.applied.filter((a) => a.op === 'CREATE' || a.op === 'SUPERSEDE' || a.op === 'UPDATE_REV').length
      : 0;
    return {
      ...base, kind: 'success', written,
      candidates: applied.proposals.length,
      merged: applied.applied.filter((a) => a.op === 'APPEND_EVIDENCE').length,
      skipped: applied.rejected.length + opsNorm.rejected.length,
      inputEpisodes: seed.episodes.length,
      costMs: Date.now() - startedAt,
      projectKey,
      reason: mode === 'dry_run' ? 'v2: dry_run (no writes)' + (opsNorm.truncated ? `; truncated ${opsNorm.truncated}` : '') : undefined,
    };
  }

  /** 执行一次提取（由 jobs.ts 调用；不要从 turn-stopping 直接调用）。 */
  async runJob(req: InternalExtractJobRequest): Promise<ExtractJobResult> {
    const startedAt = Date.now();
    const base = {
      jobId: req.jobId,
      sessionId: req.sessionId,
      turnFrom: req.turnFrom,
      turnTo: req.turnTo,
    };

    if (!this.config.enabled) {
      this.diag('extract-disabled', { jobId: req.jobId, sessionId: req.sessionId });
      return { ...base, kind: 'success', written: 0, candidates: 0, merged: 0, skipped: 0, inputEpisodes: 0, costMs: 0, reason: 'disabled' };
    }
    if (req.signal.aborted) throw new ExtractRunError('aborted', 'job 在开始前已取消');

    try {
      // 1) seed：reconcile 写路径
      //    - turn 模式：recall 当前项目 + global（topK：项目 8 + global 4，合并去重后 ≤12）
      //    - backfill：同一构造器，但 window={from,to} 且 includeGlobal=false（不产 global）
      //    seed 只读 SQLite/正文文件，绝不读父会话在飞上下文、绝不注入主会话。
      const trigger = req.trigger ?? 'turn';
      const seed = await buildReconcileSeed(this.store, {
        sessionId: req.sessionId,
        turn: req.turn,
        turnFrom: req.turnFrom,
        turnTo: req.turnTo,
        trigger,
        projectTopK: this.reconcile.projectTopK ?? RECONCILE_DEFAULT_PROJECT_TOPK,
        globalTopK: this.reconcile.globalTopK ?? RECONCILE_DEFAULT_GLOBAL_TOPK,
        recentAssistants: this.reconcile.recentAssistants,
        client: this.embedClient,
        domains: this.reconcile.domains,
        hostId: this.config.hostId,
        now: this.nowFn(),
        maxInputChars: this.config.maxInputChars,
        maxEpisodes: this.config.maxEpisodes,
        maxEpisodeChars: this.config.maxEpisodeChars,
        maxExistingMemories: this.config.maxExistingMemories,
        projectKey: (req as { projectKey?: string | null }).projectKey,
        recall: this.reconcile.recall,
      });
      this.diag('extract-seed', {
        jobId: req.jobId,
        sessionId: req.sessionId,
        trigger,
        turns: `${seed.turnFrom}..${seed.turnTo}`,
        project: seed.projectKey,
        query: redactPreview(seed.query),
        recall: {
          attempted: seed.recall.attempted,
          projectHits: seed.recall.projectHits,
          globalHits: seed.recall.globalHits,
          fused: seed.recall.fused,
          admitted: seed.recall.admitted,
          tookMs: seed.recall.tookMs,
          notes: seed.recall.notes.slice(0, 6),
        },
        ...seed.stats,
      });
      if (seed.input.length === 0) {
        return { ...base, kind: 'success', written: 0, candidates: 0, merged: 0, skipped: 0, inputEpisodes: 0, costMs: Date.now() - startedAt, projectKey: seed.projectKey, reason: 'empty-seed' };
      }
      if (this.config.reconcileMode === 'dry_run' || this.config.reconcileMode === 'v2') {
        return await this.runReconcileV2(req, seed, startedAt, base, trigger);
      }

      // 2) 起独立后台会话（caller delivery），provider 按顺序回落
      const { activation, providerName, releaseId } = await this.startActivation(req, seed.input);
      let result;
      try {
        result = await raceWithAbort(activation.result, req.signal);
      } finally {
        await disposeBounded(activation, this.config.cleanupTimeoutMs);
        // 释放 childId 的"提取器身份"：否则 guard.isOwned 会永远把它当后台会话
        try {
          releaseId();
        } catch {
          /* ignore */
        }
      }

      const stopReason = String(result?.stopReason ?? '');
      this.diag('extract-activation-result', {
        jobId: req.jobId,
        provider: providerName,
        stopReason,
        // 正常路径恒为 false：没传 outputSchema，宿主不会产出 structured。
        structured: result?.structured !== undefined,
        chars: (result?.output ?? []).reduce((n, b) => n + String(b?.text ?? '').length, 0),
      });
      if (stopReason !== 'completed') {
        throw new ExtractRunError(
          'stop',
          `子会话 stopReason=${stopReason}${result?.diagnostic ? `（${result.diagnostic}）` : ''}`,
        );
      }

      // 3) 解析：reconcile delta（新契约）或 legacy draft（旧契约兼容）
      const parsed = parseJsonObjectFromResult(result);
      const mode: 'legacy' | 'reconcile' = looksLikeLegacyDraft(parsed) ? 'legacy' : 'reconcile';
      let applied: DeltaApplyOutcome;
      let normalizeSkipped = 0;
      if (mode === 'legacy') {
        // 旧输出仍走旧 seed + applyDraft：不把 target/global_candidates 形状误当 delta
        const legacySeed = buildExtractSeed(this.store, {
          sessionId: req.sessionId,
          turn: req.turn,
          turnFrom: req.turnFrom,
          turnTo: req.turnTo,
          config: this.config,
        });
        applied = applyDraft({
          store: this.store,
          draft: parsed as ExtractDraft,
          job: { id: req.jobId, sessionId: req.sessionId, projectKey: seed.projectKey },
          config: this.config,
          episodes: legacySeed.episodes,
          existing: legacySeed.existingMemories,
          projectRootId: legacySeed.project?.rootMemoryId ?? null,
          now: this.nowFn(),
        });
      } else {
        const normalized = normalizeDelta(parsed);
        normalizeSkipped = normalized.skipped.length;
        if (normalized.skipped.length > 0) {
          this.diag('extract-delta-normalize-skip', {
            jobId: req.jobId,
            sessionId: req.sessionId,
            skipped: normalized.skipped.length,
            samples: normalized.skipped.slice(0, 8),
          });
        }
        const applier = await this.resolveApplyDelta();
        applied = normalizeApplyOutcome(
          await applier({
            store: this.store,
            delta: normalized.delta,
            seed,
            job: { id: req.jobId, sessionId: req.sessionId, projectKey: seed.projectKey, trigger },
            config: this.config,
            now: this.nowFn(),
          }),
        );
      }
      const costMs = Date.now() - startedAt;
      this.diag('extract-applied', {
        jobId: req.jobId,
        sessionId: req.sessionId,
        project: seed.projectKey,
        mode,
        written: applied.written.length,
        writtenIds: applied.written,
        candidates: applied.candidates.length,
        merged: applied.merged,
        superseded: applied.superseded,
        skipped: applied.skipped.length + normalizeSkipped,
        autoWriteLimitHit: applied.autoWriteLimitHit === true,
        skipSamples: applied.skipped.slice(0, 8),
        ms: costMs,
      });

      return {
        ...base,
        kind: 'success',
        written: applied.written.length,
        candidates: applied.candidates.length,
        merged: applied.merged,
        skipped: applied.skipped.length + normalizeSkipped,
        inputEpisodes: seed.episodes.length,
        costMs,
        projectKey: seed.projectKey,
        reason: applied.autoWriteLimitHit ? 'auto-write hourly limit reached; overflow to candidates' : undefined,
      };
    } catch (error) {
      if (req.signal.aborted || isAbortError(error)) {
        this.diag('extract-aborted', { jobId: req.jobId, sessionId: req.sessionId });
        throw new ExtractRunError('aborted', 'job aborted');
      }
      const message = error instanceof Error ? error.message : String(error);
      this.diag('extract-error', {
        jobId: req.jobId,
        sessionId: req.sessionId,
        code: error instanceof ExtractRunError ? error.code : 'unknown',
        error: redactPreview(message),
        ms: Date.now() - startedAt,
      });
      throw error instanceof ExtractRunError ? error : new ExtractRunError('internal', message);
    }
  }

  // ------------------------------------------------------------ applyDelta
  /**
   * 解析写库入口：注入优先 → 动态 import `./apply.ts` 的 `applyDelta` → legacy applyDraft 兜底。
   *
   * **不实现第二套写语义**：reconcile 的 supersede 护栏、证据校验、候选降级、global 永不自动写
   * 都只在 apply.ts 一处实现；这里只负责解析与调用。动态 import 的理由：applyDelta 由
   * apply.ts owner 落地，静态 import 会让本文件在对方未提交时直接起不来；
   * 探测失败时退回 applyDraft（旧写路径）保证 reconcile 分支在切换期也能跑。
   */
  private async resolveApplyDelta(): Promise<DeltaApplyFn> {
    if (this.applyDeltaOption) return this.applyDeltaOption;
    if (this.resolvedApplyDelta) return this.resolvedApplyDelta;
    try {
      const mod = (await import('./apply.ts')) as { applyDelta?: unknown };
      if (typeof mod.applyDelta === 'function') {
        this.resolvedApplyDelta = mod.applyDelta as DeltaApplyFn;
        return this.resolvedApplyDelta;
      }
      this.diag('extract-applydelta-missing', {});
    } catch (error) {
      this.diag('extract-applydelta-import-failed', {
        error: error instanceof Error ? error.message.slice(0, 300) : String(error).slice(0, 300),
      });
    }
    // 过渡兜底：applyDelta 尚未落地时复用 applyDraft（不新增写库逻辑）。
    this.diag('extract-applydelta-fallback', {});
    this.resolvedApplyDelta = createLegacyDeltaApplier(this.store, this.config, this.diag);
    return this.resolvedApplyDelta;
  }

  // ------------------------------------------------------------ 子会话
  private async startActivation(
    req: InternalExtractJobRequest,
    promptText: string,
  ): Promise<{ activation: ActivationLike; providerName: string; releaseId: () => void }> {
    const parent = req.parentAgent as ParentAgentLike | undefined;
    if (!parent) throw new ExtractRunError('provider', '缺少 parentAgent（startActivation 必需）');

    const order = [...new Set(this.config.providerOrder.filter((n) => n !== ''))];
    if (order.length === 0) throw new ExtractRunError('provider', 'providerOrder 为空');

    const hasLookup = typeof this.subagents.getProvider === 'function';
    const registered: string[] = [];
    if (hasLookup) {
      for (const name of order) {
        try {
          if (this.subagents.getProvider?.(name)) registered.push(name);
        } catch {
          /* 查询失败按未注册处理，下面的兜底会直接试 startActivation */
        }
      }
    }
    // 优先注册表里存在的；一个都不存在时仍然直接试（兼容没有 getProvider 的宿主）
    const attempts = registered.length > 0 ? registered : order;

    const parentMax = Number(parent.options?.maxTokens);
    const maxTokens =
      Number.isFinite(parentMax) && parentMax > 0
        ? Math.min(this.config.maxTokens, Math.trunc(parentMax))
        : this.config.maxTokens;

    let lastError: unknown = null;
    /** preset 名写错/被删时，每个 job 只回落一次（去掉 agentPreset 重试同一 provider）。 */
    let presetFallbackUsed = false;
    for (const providerName of attempts) {
      if (req.signal.aborted) throw new ExtractRunError('aborted', 'job aborted before activation');
      const provider: ProviderLike | undefined = hasLookup ? this.subagents.getProvider?.(providerName) : undefined;
      const childId = String(await this.childIdFactory());
      const releaseId = this.guard?.ownId(childId) ?? (() => {});
      let spec: Parameters<SubagentsLike['startActivation']>[0] | null = null;
      try {
        this.diag('extract-activation-start', {
          jobId: req.jobId,
          sessionId: req.sessionId,
          provider: providerName,
          childId,
          maxTokens,
          // P0 修复：**绝不传 outputSchema**，契约只走 prompt + 纯文本 JSON。
          outputSchema: false,
          inheritsParentContext: provider?.inheritsParentContext ?? null,
        });
        // ⚠️ 这里刻意没有 `outputSchema`：
        //   1) 宿主 `assertObjectJsonSchema` 只接受受限子集（`maxItems`/`minItems`/
        //      `type` 数组都会被判非法），传了会在起子会话前直接抛错 → 每个 job 都 error；
        //   2) 传了之后宿主会注册 `structured_output` 工具，而我们的零工具 guard 会拒绝它，
        //      模型无法交卷 → 结果同样回不来。
        // 所以模型只被 prompt 要求返回文本 JSON，由 parseDraftFromResult 解析。
        spec = {
          provider: providerName,
          label: this.config.label,
          childId,
          parent,
          agentOptions: { maxTokens },
          // 给了极简 preset 就不继承父代（省掉 skill-catalog/time-context/runtime-context）；
          // 空串保持旧行为：加入父方活跃代际。
          ...(this.config.agentPreset !== '' ? { agentPreset: this.config.agentPreset } : {}),
          prompt: [{ type: 'text', text: promptText }],
          signal: req.signal,
          delivery: 'caller',
        };
        const activation = await this.subagents.startActivation(spec);
        return { activation, providerName, releaseId };
      } catch (error) {
        lastError = error;
        releaseId();
        this.diag('extract-provider-failed', {
          jobId: req.jobId,
          provider: providerName,
          error: error instanceof Error ? error.message.slice(0, 300) : String(error).slice(0, 300),
        });
        // 预设不可用（名字写错/被删/该版本不支持）会让每个 job 都 error —— 这是"配了优化
        // 反而更糟"。这里去掉 agentPreset 用同一 provider 再试一次；只回退一次，避免掩盖
        // 真正的启动错误。
        if (!presetFallbackUsed && spec !== null && this.config.agentPreset !== '') {
          presetFallbackUsed = true;
          const retrySpec = { ...(spec as unknown as Record<string, unknown>) };
          delete retrySpec.agentPreset;
          try {
            const retryChildId = String(await this.childIdFactory());
            const retryRelease = this.guard?.ownId(retryChildId) ?? (() => {});
            const activation = await this.subagents.startActivation({
              ...(retrySpec as unknown as Parameters<SubagentsLike['startActivation']>[0]),
              childId: retryChildId,
            });
            this.diag('extract-preset-fallback', {
              jobId: req.jobId,
              provider: providerName,
              preset: this.config.agentPreset,
            });
            return { activation, providerName, releaseId: retryRelease };
          } catch (retryError) {
            lastError = retryError;
            this.diag('extract-provider-failed', {
              jobId: req.jobId,
              provider: providerName,
              error:
                retryError instanceof Error ? retryError.message.slice(0, 300) : String(retryError).slice(0, 300),
            });
          }
        }
      }
    }
    const detail = lastError instanceof Error ? lastError.message : lastError === null ? 'no attempt' : String(lastError);
    throw new ExtractRunError(
      'provider',
      `没有可用的 subagent provider（尝试 ${attempts.join(', ')}；最后错误：${detail.slice(0, 300)}）`,
    );
  }
}

function isAbortError(error: unknown): boolean {
  if (!error) return false;
  if ((error as { name?: unknown } | null)?.name === 'AbortError') return true;
  if (error instanceof ExtractRunError) return error.code === 'aborted';
  return false;
}

/** 便利工厂。 */
export function createExtractor(opts: ExtractorOptions): Extractor {
  return new Extractor(opts);
}

export { ExtractValidationError };
