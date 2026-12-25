/**
 * src/extract/apply.ts -- LLM 草稿 → 记忆图 + 候选（**唯一的写库入口**）
 *
 * 写策略（P0，保守）：
 *   - 项目内、证据可回查、confidence ≥ autoWriteMinConfidence 的 child 才**自动落库**：
 *     memories + mem_rev + memory_evidence + mem_edge(parent)；
 *   - `root` / `cover` / 无项目 / 低置信 / 超小时限额 → 只写 `extract_candidate(pending)`；
 *     小时限额按 trigger 分桶：普通轮次 autoWritePerHour，backfill 走 autoWritePerHourBackfill
 *     （回填不等额占用轮次额度，见 autoWriteBudget）；
 *   - **Global 永远只写候选**，任何路径都不写 scope='global'；
 *   - supersede 只在「同项目、旧条 active、非 global、单值变化、新证据更晚、
 *     置信 ≥ supersedeMinConfidence」时自动执行；否则只留候选（两条都 active）；
 *   - 不确定的矛盾：加 `contradicts` 边 + 待审候选，两条都 active（不误杀）；
 *   - 记忆正文/旧 revision 永不改写；supersede 只改 state/valid_until 并补时间线。
 *
 * 证据校验（硬要求）：episode_id 必须在本次窗口里，quote 必须是该 episode 原文的
 * 连续片段（去空白后子串）；不满足的条目丢弃并记 skip，不写半条记忆。
 *
 * 本文件不 import DSH/cordis；只通过 Store 的公开写 API（外加 valid_until 的
 * 单列 UPDATE + 账本补记，原因见 markSuperseded 注释）。
 */

import { createHash, randomBytes } from 'node:crypto';
import { existsSync, rmSync } from 'node:fs';
import { bodyRelPath, buildSkeleton, parseSections, resolveBodyPath } from '../core/body.ts';
import type { Store } from '../core/store.ts';
import { nowIso } from '../core/store.ts';
import { bigramText } from '../core/tokenize.ts';
import type { EdgeRel, MemoryKind, MemoryRow } from '../types.ts';
import { EDGE_RELS, MEMORY_KINDS, isEdgeRel, isMemoryKind } from '../types.ts';
import { DEFAULT_EXTRACT_CONFIG } from './types.ts';
import type {
  ApplyResult,
  DraftEvidence,
  DraftGlobalCandidate,
  DraftItem,
  ExistingMemoryLite,
  ExtractConfig,
  ExtractDraft,
  SeedEpisode,
  SkipRecord,
  ValidatedEvidence,
  ValidatedGlobal,
  ValidatedItem,
} from './types.ts';

// ---------------------------------------------------------------- 校验错误
export class ExtractValidationError extends Error {
  readonly stage: string;
  constructor(stage: string, message: string) {
    super(`${stage}: ${message}`);
    this.name = 'ExtractValidationError';
    this.stage = stage;
  }
}

// ---------------------------------------------------------------- 小工具
function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function normalizeForKey(text: string): string {
  return String(text ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
}

/** 临时去重键（只用于比较，不写 content_hash；那列是正文文件 hash）。 */
export function dedupeKey(title: string, summary: string): string {
  return sha256(normalizeForKey(title) + '\n' + normalizeForKey(summary));
}

function bigramSet(text: string): Set<string> {
  const out = new Set<string>();
  for (const token of bigramText(text).split(' ')) {
    if (token !== '') out.add(token);
  }
  return out;
}

/** bigram Jaccard；任一侧为空返回 0（不把空文本当"完全相似"）。 */
export function bigramJaccard(a: string, b: string): number {
  const A = bigramSet(a);
  const B = bigramSet(b);
  if (A.size === 0 || B.size === 0) return 0;
  let inter = 0;
  for (const x of A) if (B.has(x)) inter++;
  const union = A.size + B.size - inter;
  return union === 0 ? 0 : inter / union;
}

/** 明文脱敏：命中即整条拒绝（不把密钥写进候选/正文）。 */
const SECRET_PATTERNS: RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\bsk-[A-Za-z0-9_-]{16,}\b/,
  /\bghp_[A-Za-z0-9]{20,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bBearer\s+[A-Za-z0-9._-]{16,}\b/i,
  /\b(api[_-]?key|secret[_-]?key|password|passwd|access[_-]?token)\s*[:=]\s*['"]?[A-Za-z0-9._\/+-]{8,}/i,
  /\bglm-[A-Za-z0-9]{8,}\b/,
];

function hitsSecret(text: string): boolean {
  if (!text) return false;
  return SECRET_PATTERNS.some((re) => re.test(text));
}

/** 诊断/trace 用的脱敏预览：把命中模式替换成 [REDACTED] 后截断。 */
export function redactPreview(text: string): string {
  let out = String(text ?? '');
  for (const re of SECRET_PATTERNS) out = out.replace(re, '[REDACTED]');
  return out.slice(0, 200);
}

function clip(text: string | undefined | null, max: number): { text: string; trimmed: boolean } {
  const s = String(text ?? '').replace(/\r\n/g, '\n').trim();
  if (s.length <= max) return { text: s, trimmed: false };
  return { text: s.slice(0, max), trimmed: true };
}

function removeAllWhitespace(s: string): string {
  return String(s ?? '').replace(/\s+/g, '');
}

function quoteMatches(quote: string, episodeText: string): boolean {
  const q = removeAllWhitespace(quote);
  if (q.length < 4) return false; // 太短容易误命中（"的"、"可以"）
  if (q.length > 400) return false;
  return removeAllWhitespace(episodeText).includes(q);
}

const CHANGE_MARKERS = /(改成|换成|改为|改用|现在是|现在用|不再|以前.{0,20}(现在|改成|换成)|不再用|调到|升级到|降到)/;

/**
 * 自动 supersede 的硬下限（lead 护栏 (b)）。
 * config.supersedeMinConfidence 只能**更严**（取 max），永远不能把阈值放到 0.8 以下。
 */
export const AUTO_SUPERSEDE_MIN_CONFIDENCE = 0.8;

/**
 * 临时/调试措辞（lead 护栏 (b)）：出现在「新条正文 / supersede.why / 证据原话」里时，
 * 一律不自动 supersede，转待审冲突候选（两条都 active）。
 * 理由：「临时把端口改 9090」「调试用 9091」不是单值事实的永久替换；
 * 自动把旧条标 superseded 等于用临时状态杀掉长期事实，是 P0 最危险的误写。
 */
const TEMPORARY_DEBUG_MARKERS =
  /(临时|暂时|暂且|权宜|先这样|先这么|临时性|调试(?:用|中|版本|开关|状态)?|debug|实验性|试验性|试验用|temporary|temp[-_ ]?fix|workaround|hack|for now)/i;

/** 文本里是否含临时/调试措辞（导出给测试与面板 review 提示复用）。 */
export function hasTemporaryDebugWording(text: string): boolean {
  return TEMPORARY_DEBUG_MARKERS.test(String(text ?? ''));
}

/** 自动 supersede 的置信度门槛：0.8 硬下限与 config 取更严者。 */
export function effectiveSupersedeMinConfidence(config: { supersedeMinConfidence?: number }): number {
  const configured = Number(config?.supersedeMinConfidence);
  const base = Number.isFinite(configured) ? configured : AUTO_SUPERSEDE_MIN_CONFIDENCE;
  return Math.max(AUTO_SUPERSEDE_MIN_CONFIDENCE, base);
}

function memoryIdFor(store: Store, title: string, at: Date): string {
  const y = at.getFullYear();
  const m = String(at.getMonth() + 1).padStart(2, '0');
  const d = String(at.getDate()).padStart(2, '0');
  const ascii = normalizeForKey(title)
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  const base = ascii !== '' ? ascii : 'x' + sha256(title).slice(0, 6);
  let id = `mem-${y}${m}${d}-${base}`;
  let seq = 1;
  while (store.get(id)) {
    seq++;
    id = `mem-${y}${m}${d}-${base}-${seq}`;
    if (seq > 50) {
      id = `mem-${y}${m}${d}-${base}-${randomBytes(2).toString('hex')}`;
      break;
    }
  }
  return id;
}

/**
 * 提取器**新插入**记忆的 `created_at`：该条记忆所有 evidence 里最早的有效 `ts`
 * （原话时刻）。返回 Date，供 `memoryIdFor` 算日期和行里写 ISO 两处共用。
 *
 * 为什么：批量回填历史对话时，运行时刻是"提炼日"；只按 created_at 排序会让历史
 * 全塌缩到回填那天。evidence 本来就有原话时间，插入时直接用就行。
 *
 * 护栏（任一不满足 → 回退 `at`，绝不让脏数据写出 Invalid Date / 空串）：
 *   - 开关显式关（config.createdAtFromEvidence === false；缺省按开处理）；
 *   - evidence 为空 / `ts` 缺失或不是合法时间；
 *   - 最早 ts **晚于** `at`（原话不可能在未来；穿越数据比"记成提炼日"更不可信）。
 *
 * 只在插入新行时用：id 由同一结果生成，不会触发"改已有行 id"。
 * `updated_at` 仍用 `at`（"这条记录被写入的时间"），语义不变。
 */
export function createdAtForMemoryRow(
  evidence: readonly { readonly ts?: unknown }[],
  at: Date,
  enabled: boolean,
): Date {
  // 只有显式 false 才回退旧行为：默认开启，调用方漏传字段也按新语义走。
  if (enabled === false) return at;
  let earliest = Number.POSITIVE_INFINITY;
  let candidate: Date | null = null;
  for (const ev of evidence) {
    const raw = typeof ev?.ts === 'string' ? ev.ts.trim() : '';
    if (raw === '') continue;
    const ms = Date.parse(raw);
    if (!Number.isFinite(ms)) continue;
    if (ms < earliest) {
      earliest = ms;
      candidate = new Date(ms);
    }
  }
  if (candidate === null) return at;
  if (earliest > at.getTime()) return at;
  return candidate;
}

function candidateIdFor(store: Store, at: Date): string {
  const stamp = `${at.getFullYear()}${String(at.getMonth() + 1).padStart(2, '0')}${String(at.getDate()).padStart(2, '0')}`;
  for (let i = 0; i < 10; i++) {
    const id = `exc-${stamp}-${randomBytes(3).toString('hex')}`;
    const hit = store.database.prepare('SELECT id FROM extract_candidate WHERE id = ?').get(id);
    if (!hit) return id;
  }
  return `exc-${stamp}-${randomBytes(6).toString('hex')}`;
}

/** 正文统一成六节骨架（缺节写"（待补）"）；空正文返回 ''。 */
export function ensureBodySections(body: string): string {
  const text = String(body ?? '').trim();
  if (text === '') return '';
  const sections = parseSections(text);
  const known = ['结论', '上下文与当时环境', '我怎么要求的', '具体怎么判断', '反例与边界', '来源与检索线索'];
  const hasKnown = known.some((k) => (sections[k] ?? '').trim() !== '');
  if (!hasKnown) return buildSkeleton({ 结论: text });
  return buildSkeleton(sections);
}

// ---------------------------------------------------------------- 校验
export interface ValidateDraftInput {
  draft: ExtractDraft;
  episodes: readonly SeedEpisode[];
  existing: readonly ExistingMemoryLite[];
  config: ExtractConfig;
}

export interface ValidateDraftResult {
  items: ValidatedItem[];
  globals: ValidatedGlobal[];
  skipped: SkipRecord[];
}

function toEvidence(
  raw: DraftEvidence,
  byId: ReadonlyMap<number, SeedEpisode>,
  itemLabel: string,
  skipped: SkipRecord[],
): ValidatedEvidence | null {
  const id = Number((raw as { episode_id?: unknown })?.episode_id);
  if (!Number.isFinite(id) || !Number.isInteger(id)) {
    skipped.push({ reason: 'evidence: episode_id 不是整数', title: itemLabel });
    return null;
  }
  const ep = byId.get(id);
  if (!ep) {
    skipped.push({ reason: `evidence: episode ${id} 不在本次窗口`, title: itemLabel });
    return null;
  }
  const quote = String((raw as { quote?: unknown })?.quote ?? '').trim();
  if (!quoteMatches(quote, ep.text)) {
    skipped.push({ reason: `evidence: quote 不是 episode ${id} 的原文片段`, title: itemLabel });
    return null;
  }
  return { episodeId: ep.id, turn: ep.turn, quote: quote.slice(0, 400), ts: ep.ts };
}

function validEdges(
  raw: unknown,
  existingIds: ReadonlySet<string>,
): { edges: { rel: EdgeRel; dst: string }[]; dropped: number } {
  if (!Array.isArray(raw)) return { edges: [], dropped: 0 };
  const edges: { rel: EdgeRel; dst: string }[] = [];
  let dropped = 0;
  for (const e of raw) {
    const rel = String((e as { rel?: unknown })?.rel ?? '');
    const dst = String((e as { dst?: unknown })?.dst ?? '');
    if (!isEdgeRel(rel) || !existingIds.has(dst)) {
      dropped++;
      continue;
    }
    edges.push({ rel, dst });
  }
  return { edges, dropped };
}

/**
 * 把模型输出严格校验成可落库条目。**不写库**。
 * - 顶层形状错误（items 不是数组、超过 12 条）→ 硬失败/截断；
 * - 单条问题（证据不存在、密钥、非法 kind、global 混进 items）→ 丢弃该条并记 skip。
 */
export function validateDraft(input: ValidateDraftInput): ValidateDraftResult {
  const { draft, config } = input;
  const skipped: SkipRecord[] = [];
  if (!draft || typeof draft !== 'object') throw new ExtractValidationError('schema', '顶层不是对象');
  if (!Array.isArray(draft.items)) throw new ExtractValidationError('schema', 'items 不是数组');

  const byId = new Map<number, SeedEpisode>();
  for (const ep of input.episodes) byId.set(ep.id, ep);
  const existingIds = new Set(input.existing.map((m) => m.id));

  const items: ValidatedItem[] = [];
  const globals: ValidatedGlobal[] = [];
  const rawItems = draft.items as DraftItem[];
  const capped = rawItems.length > 12 ? rawItems.slice(0, 12) : rawItems;
  if (rawItems.length > 12) skipped.push({ reason: `items 超过 12 条（截断 ${rawItems.length - 12} 条）` });

  capped.forEach((raw, idx) => {
    const item = raw as DraftItem;
    const label = String(item?.title ?? '').slice(0, 40);
    if (!item || typeof item !== 'object') {
      skipped.push({ reason: 'item 不是对象', idx });
      return;
    }
    const target = String(item.target ?? '');
    // 模型违反契约把 global 塞进 items：降级为 global 候选，绝不写
    if (target === 'global') {
      skipped.push({ reason: 'items 里出现 target=global，已降级为 global 候选', title: label, idx });
      const evidence: ValidatedEvidence[] = [];
      for (const ev of Array.isArray(item.evidence) ? item.evidence : []) {
        const v = toEvidence(ev, byId, label, skipped);
        if (v) evidence.push(v);
      }
      if (evidence.length > 0) {
        globals.push({
          idx: globals.length,
          kind: isMemoryKind(item.kind) ? item.kind : 'fact',
          title: clip(item.title, 40).text,
          summary: clip(item.summary, 80).text,
          reason: '模型把 Global 放进了 items，已转待审候选',
          evidence,
          projectCount: 1,
          needsScopeConfirm: true,
        });
      }
      return;
    }
    if (!['child', 'root', 'cover'].includes(target)) {
      skipped.push({ reason: `非法 target=${target}`, title: label, idx });
      return;
    }
    if (!isMemoryKind(item.kind)) {
      skipped.push({ reason: `非法 kind=${String(item.kind)}`, title: label, idx });
      return;
    }
    if (item.kind === 'project' && target !== 'root' && target !== 'cover') {
      // 项目根/封面必须 target=root|cover 且只进候选；子记忆不许自称 project。
      // （P0 修复：cover 之前被这里误判成 child 一并丢掉，apply 永远产不出封面候选。）
      skipped.push({ reason: 'kind=project 只允许 target=root/cover（且只待审）', title: label, idx });
      return;
    }
    const title = clip(item.title, 40).text;
    const summary = clip(item.summary, 80).text;
    if (title === '' || summary === '') {
      skipped.push({ reason: 'title/summary 为空', idx });
      return;
    }
    const body = clip(item.body, 8_000).text;
    if (hitsSecret(title + '\n' + summary + '\n' + body)) {
      skipped.push({ reason: '疑似密钥/凭据，整条拒绝', title: title.slice(0, 20), idx });
      return;
    }
    const confidence = Number(item.confidence);
    if (!Number.isFinite(confidence) || confidence < 0 || confidence > 1) {
      skipped.push({ reason: `非法 confidence=${String(item.confidence)}`, title, idx });
      return;
    }
    const evidence: ValidatedEvidence[] = [];
    for (const ev of Array.isArray(item.evidence) ? item.evidence : []) {
      const v = toEvidence(ev, byId, title, skipped);
      if (v) evidence.push(v);
    }
    // 去重 evidence（同 episode 多次出现只保留最长 quote）
    const bestByEpisode = new Map<number, ValidatedEvidence>();
    for (const ev of evidence) {
      const prev = bestByEpisode.get(ev.episodeId);
      if (!prev || ev.quote.length > prev.quote.length) bestByEpisode.set(ev.episodeId, ev);
    }
    const dedupedEvidence = [...bestByEpisode.values()];
    if (dedupedEvidence.length === 0) {
      skipped.push({ reason: '没有可回查的 evidence', title, idx });
      return;
    }
    const edgeResult = validEdges(item.edges, existingIds);
    if (edgeResult.dropped > 0) {
      skipped.push({
        reason: `edges 有 ${edgeResult.dropped} 条非法或引用了白名单外的 dst，已丢弃`,
        title,
        idx,
      });
    }
    const edges = edgeResult.edges;
    const supersede =
      item.supersede && typeof item.supersede === 'object' && existingIds.has(String(item.supersede.old_id))
        ? { oldId: String(item.supersede.old_id), why: String(item.supersede.why ?? '').slice(0, 200) }
        : undefined;
    const contradicts =
      item.contradicts && typeof item.contradicts === 'object' && existingIds.has(String(item.contradicts.old_id))
        ? { oldId: String(item.contradicts.old_id), why: String(item.contradicts.why ?? '').slice(0, 200) }
        : undefined;
    items.push({
      idx,
      target: target as ValidatedItem['target'],
      kind: item.kind as MemoryKind,
      title,
      summary,
      body,
      confidence,
      evidence: dedupedEvidence,
      edges,
      supersede,
      contradicts,
    });
  });

  const rawGlobals = Array.isArray(draft.global_candidates) ? (draft.global_candidates as DraftGlobalCandidate[]) : [];
  if (rawGlobals.length > 5) skipped.push({ reason: `global_candidates 超过 5 条（截断 ${rawGlobals.length - 5} 条）` });
  rawGlobals.slice(0, 5).forEach((g, i) => {
    const item = g as DraftGlobalCandidate;
    const title = clip(item?.title, 40).text;
    const summary = clip(item?.summary, 80).text;
    if (title === '' || summary === '') {
      skipped.push({ reason: 'global 候选 title/summary 为空', idx: i });
      return;
    }
    if (hitsSecret(title + '\n' + summary)) {
      skipped.push({ reason: 'global 候选疑似密钥，拒绝', title: title.slice(0, 20), idx: i });
      return;
    }
    const evidence: ValidatedEvidence[] = [];
    for (const ev of Array.isArray(item.evidence) ? item.evidence : []) {
      const v = toEvidence(ev, byId, title, skipped);
      if (v) evidence.push(v);
    }
    if (evidence.length === 0) {
      skipped.push({ reason: 'global 候选没有可回查 evidence', title, idx: i });
      return;
    }
    const kind = isMemoryKind(item.kind) && item.kind !== 'project' ? item.kind : 'fact';
    globals.push({
      idx: i,
      kind,
      title,
      summary,
      reason: clip(item.reason ?? '', 200).text,
      evidence,
      projectCount: Math.max(1, Math.trunc(Number(item.project_count ?? 1) || 1)),
      needsScopeConfirm: item.needs_scope_confirm !== false,
    });
  });

  // config.maxInput... 暂无其它硬限制；保留参数以便未来按窗口策略收紧
  void config;
  return { items, globals, skipped };
}

// ---------------------------------------------------------------- 落库
export interface ApplyDraftInput {
  store: Store;
  draft: ExtractDraft;
  /** trigger 可选：legacy applyDraft 路径不透传，autoWriteBudget 会回查 extract_job.trigger。 */
  job: { id: string; sessionId: string; projectKey: string | null; trigger?: string };
  config: ExtractConfig;
  episodes: readonly SeedEpisode[];
  existing: readonly ExistingMemoryLite[];
  /** 项目根记忆 id（child 的 parent）；null = 不自动落库 child */
  projectRootId: string | null;
  now?: Date;
}

interface CandidatePayload {
  supersede?: { old_id: string; why: string };
  contradicts?: { old_id: string; why: string };
  edges?: { rel: string; dst: string }[];
  needs_project?: boolean;
  reason?: string;
  project_count?: number;
  needs_scope_confirm?: boolean;
  error?: string;
  /**
   * 本条候选是「本该 supersede 但被护栏拦下」的冲突项（两条记忆都保持 active）。
   * 面板 review 时应优先看：要么确认新条、手动 supersede 旧条；要么驳回。
   */
  conflicting?: boolean;
  /** 拦下自动 supersede 的具体原因（confidence / 临时调试措辞 / 旧条非 active…） */
  conflict_reason?: string;
}

function errorText(error: unknown, max = 200): string {
  const text = error instanceof Error ? error.message : String(error);
  return text.slice(0, max);
}

/**
 * 一次自动落库 = 一个 SAVEPOINT：memories + memory_evidence + 正文 rev + parent 边
 * 要么一起提交，要么一起回滚（docs/28 §13.3「每条记忆一次事务」）。
 * SAVEPOINT 可安全嵌套：调用方若已经开了事务也不会报 "within a transaction"。
 */
let savepointSeq = 0;

function withWriteTransaction<T>(store: Store, fn: () => T): T {
  const name = `extract_sp_${++savepointSeq}`;
  store.database.exec(`SAVEPOINT ${name}`);
  try {
    const out = fn();
    store.database.exec(`RELEASE ${name}`);
    return out;
  } catch (error) {
    try {
      store.database.exec(`ROLLBACK TO ${name}`);
      store.database.exec(`RELEASE ${name}`);
    } catch {
      /* 回滚失败不掩盖原始错误 */
    }
    throw error;
  }
}

/**
 * 严格写证据：任何一条失败都抛给调用方（回滚/转候选），不吞异常。
 * 返回实际新写入的行数（INSERT OR IGNORE 命中重复时为 0）。
 */
function insertEvidenceStrict(
  store: Store,
  memoryId: string,
  evidence: readonly ValidatedEvidence[],
  kind = 'quote',
): number {
  if (evidence.length === 0) return 0;
  let changes = 0;
  for (const ev of evidence) {
    // Store.insertEvidence = INSERT OR IGNORE + (memory_id, episode_id) 唯一护栏
    changes += store.insertEvidence(memoryId, ev.episodeId, ev.quote, kind, ev.ts);
  }
  return changes;
}

/** 两条同项目 active 记忆之间是否已有某条边（避免重试时重复 append）。 */
function hasEdge(store: Store, src: string, dst: string, rel: string): boolean {
  try {
    const row = store.database
      .prepare('SELECT 1 AS found FROM mem_edge WHERE src = ? AND dst = ? AND rel = ? LIMIT 1')
      .get(src, dst, rel);
    return row !== undefined;
  } catch {
    return false;
  }
}

function evidenceCount(store: Store, memoryId: string): number {
  const row = store.database
    .prepare('SELECT COUNT(*) AS c FROM memory_evidence WHERE memory_id = ?')
    .get(memoryId) as { c?: unknown } | undefined;
  return Number(row?.c ?? 0) || 0;
}

function ageCutoffIso(at: Date, ms: number): string {
  return new Date(at.getTime() - ms).toISOString();
}

/** `extract_job.trigger` 里代表「历史回填」的值 = 独立额度桶的键。 */
const BACKFILL_TRIGGER = 'backfill';

/**
 * 小时自动落库上限解析（两个写路径共用）。
 *
 * 非法/缺失（undefined、null、空串、NaN、Infinity、非数字、负数）一律回退**默认值**：
 * 绝不静默压成 0——0 上限会把整批条目全塞进候选（2026-11-25 backfill 事故的形态）。
 * 普通轮次显式 0 仍按旧语义当「关闭自动写」；backfill 显式 0 视为未配置 → 默认值
 * （回填额度一旦被误配成 0，就等于整批历史事实全卡候选，正是要修的问题）。
 */
function resolveHourlyLimit(raw: unknown, fallback: number, zeroMeansDisabled: boolean): number {
  if (raw === null || raw === undefined || raw === '') return fallback;
  const n = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(n)) return fallback;
  const limit = Math.trunc(n);
  if (limit < 0) return fallback;
  if (limit === 0 && !zeroMeansDisabled) return fallback;
  return limit;
}

/**
 * 本次 job 属于哪个额度桶（trigger 口径）。
 *   1) 显式 job.trigger（applyDelta 由 extract.ts 透传）；
 *   2) 否则回查 `extract_job.trigger`——legacy applyDraft 路径不透传 trigger，但 job 行在库里；
 *   3) 都拿不到 → 普通轮次（保守：沿用旧的 10 条/小时，绝不放宽）。
 */
function resolveJobTrigger(store: Store, job: { id?: string; trigger?: string }): string {
  const explicit = String(job.trigger ?? '').trim().toLowerCase();
  if (explicit !== '') return explicit;
  const id = String(job.id ?? '').trim();
  if (id === '') return '';
  try {
    const row = store.database.prepare('SELECT trigger FROM extract_job WHERE id = ? LIMIT 1').get(id) as
      | { trigger?: unknown }
      | undefined;
    return String(row?.trigger ?? '').trim().toLowerCase();
  } catch {
    return '';
  }
}

/**
 * 最近一小时该 session 在**同一个额度桶**里已自动写库的数量（按 extract_job.written 汇总）。
 *
 * 分桶原因：回填一次跑很多窗口，写的都是历史事实；与普通轮次共用一个计数器时，
 * 回填会把轮次额度吃光、后续轮次提取反过来也卡回填。两个桶各算各的。
 * `COALESCE(trigger,'')`：trigger 列可空（旧行/手工行），NULL 归普通轮次桶。
 * 读失败**不能**当成 0（那会静默放开限额）；返回 ok=false 由调用方保守关闭自动写。
 */
function recentAutoWrites(
  store: Store,
  sessionId: string,
  at: Date,
  backfill: boolean,
): { ok: boolean; count: number } {
  try {
    const sql = backfill
      ? "SELECT COALESCE(SUM(written), 0) AS c FROM extract_job\n         WHERE session_id = ? AND updated_at >= ? AND status = 'done' AND COALESCE(trigger, '') = 'backfill'"
      : "SELECT COALESCE(SUM(written), 0) AS c FROM extract_job\n         WHERE session_id = ? AND updated_at >= ? AND status = 'done' AND COALESCE(trigger, '') <> 'backfill'";
    const row = store.database.prepare(sql).get(sessionId, ageCutoffIso(at, 60 * 60_000)) as
      | { c?: unknown }
      | undefined;
    return { ok: true, count: Number(row?.c ?? 0) || 0 };
  } catch {
    return { ok: false, count: 0 };
  }
}

interface AutoWriteBudget {
  /** 本桶每 session 每小时上限 */
  limit: number;
  /** 本次 job 剩余可写条数（限额读失败恒 0 → 全部转候选） */
  budget: number;
  /** 超限时候选 payload 的 reason（applyDraft / applyDelta 共用，只有括号后缀不同） */
  overflowReason: string;
  /** 限额是否读成功 */
  ok: boolean;
  /** 本次 job 是否走 backfill 额度桶 */
  backfill: boolean;
}

/** 两个写路径共用：解析限额 → 选桶计数 → 算本次预算与超限文案。 */
function autoWriteBudget(
  store: Store,
  job: { id?: string; sessionId: string; trigger?: string },
  config: ExtractConfig,
  at: Date,
): AutoWriteBudget {
  const backfill = resolveJobTrigger(store, job) === BACKFILL_TRIGGER;
  const limit = backfill
    ? resolveHourlyLimit(config.autoWritePerHourBackfill, DEFAULT_EXTRACT_CONFIG.autoWritePerHourBackfill, false)
    : resolveHourlyLimit(config.autoWritePerHour, DEFAULT_EXTRACT_CONFIG.autoWritePerHour, true);
  const state = recentAutoWrites(store, job.sessionId, at, backfill);
  const overflowReason = state.ok
    ? `自动写库超过每小时 ${limit} 条上限${backfill ? '（backfill）' : ''}，转候选`
    : '小时写库限额不可读，保守关闭自动落库，转候选';
  return {
    limit,
    budget: state.ok ? Math.max(0, limit - state.count) : 0,
    overflowReason,
    ok: state.ok,
    backfill,
  };
}

/**
 * 自动 supersede：状态 + valid_until + 时间线 + supersedes 边在一个 SAVEPOINT 里。
 * 任何一步失败都抛给调用方（留待审候选），不再出现「state 改了、valid_until 没写」的半截结果。
 */
function markSuperseded(store: Store, oldRow: MemoryRow, newId: string, why: string, at: Date): void {
  const ts = at.toISOString();
  const reason = `extract: superseded by ${newId}${why ? `（${why}）` : ''}`;
  withWriteTransaction(store, () => {
    // 1) 状态（store.updateState 自带账本 state 事件）
    store.updateState(oldRow.id, 'superseded', reason);
    // 2) valid_until：updateState/updateMeta 都不收这个字段（docs/28 §9.4）。
    //    这里只做单列 UPDATE + 补一条 meta 账本，不改旧正文、不删文件。
    store.database
      .prepare('UPDATE memories SET valid_until = ?, updated_at = ? WHERE id = ?')
      .run(ts, ts, oldRow.id);
    store.appendLedger({
      ev: 'meta',
      ts,
      id: oldRow.id,
      actor: 'extractor',
      fields: { valid_until: { from: oldRow.valid_until, to: ts } },
      why: reason,
    });
    // 3) 时间线 + 图
    store.insertRev(oldRow.id, reason, { writeFile: false, actor: 'extractor', actorType: 'host-llm' });
    store.appendEdge(newId, oldRow.id, 'supersedes', reason);
  });
}

interface WriteMemoryInput {
  store: Store;
  row: MemoryRow;
  body: string;
  evidence: readonly ValidatedEvidence[];
  projectRootId: string;
  jobId: string;
}

/**
 * 原子写一条自动落库记忆：memories → evidence（严格、非空）→ 正文 rev → parent 边。
 * - 任一步失败由 SAVEPOINT 整体回滚，调用方只留候选，绝不出现「记忆在、证据没在」；
 * - 正文文件放在事务末尾写；失败时清理本次可能落下的 `<id>.r2.md`，避免重试被
 *   insertRev 的「revision 文件已存在，拒绝覆盖」永久卡住。
 * - 注意：Store 的 _meta/ledger 是 append-only 文件，无法随 SQL 回滚；DB 侧保证
 *   要么完整要么没有，账本侧保留审计事件（按设计只追加）。
 */
function writeMemoryAtomic(input: WriteMemoryInput): void {
  const { store, row, body, evidence, projectRootId, jobId } = input;
  // 新插入的记忆 rev 恒为 1，所以正文 rev 恒为 2、目录为 memoryRoot 根。
  const expectedBodyRel = body === '' ? null : bodyRelPath(row.id, 2, '');
  const expectedBodyAbs = expectedBodyRel === null ? null : resolveBodyPath(store.memoryRoot, expectedBodyRel);
  try {
    withWriteTransaction(store, () => {
      store.insert(row, { actor: 'extractor', actorType: 'host-llm' });
      insertEvidenceStrict(store, row.id, evidence);
      if (evidenceCount(store, row.id) === 0) {
        throw new Error('记忆证据为空，拒绝半条落库');
      }
      if (body !== '' && expectedBodyAbs !== null) {
        // 上一次失败留下的孤儿正文文件：此时 memories 里还没有这个 id，可以安全清掉。
        if (existsSync(expectedBodyAbs)) rmSync(expectedBodyAbs, { force: true });
        store.insertRev(row.id, `提取器写入（job ${jobId}）`, {
          body,
          actor: 'extractor',
          actorType: 'host-llm',
        });
      }
      store.appendEdge(row.id, projectRootId, 'parent', 'extract');
    });
  } catch (error) {
    if (expectedBodyAbs !== null) {
      try {
        rmSync(expectedBodyAbs, { force: true });
      } catch {
        /* 清理失败不掩盖原始错误 */
      }
    }
    throw error;
  }
}

interface CandidateInput {
  target: 'child' | 'root' | 'cover' | 'global';
  kind: MemoryKind;
  title: string;
  summary: string;
  body: string;
  confidence: number;
  evidence: readonly ValidatedEvidence[];
  payload: CandidatePayload;
}

/**
 * 候选去重：同 session + 同 project 的 pending 候选，title+summary 归一化相同则不再重复插入。
 * （跨 job 的重复提取很常见，候选表不该被同一件事刷屏。）
 */
function candidateExists(
  store: Store,
  sessionId: string,
  projectKey: string | null,
  key: string,
): boolean {
  try {
    const rows = store.database
      .prepare(
        "SELECT title, summary FROM extract_candidate WHERE session_id = ? AND status = 'pending' AND (project_key IS ? OR project_key = ?)",
      )
      .all(sessionId, projectKey, projectKey) as { title?: unknown; summary?: unknown }[];
    for (const r of rows) {
      if (dedupeKey(String(r.title ?? ''), String(r.summary ?? '')) === key) return true;
    }
  } catch {
    /* 表异常时按"不存在"处理：宁可多一条候选，不要因为去重失败丢候选 */
  }
  return false;
}

/**
 * 插入一条候选。去重命中返回 null（幂等，不是失败）；DB 写失败**直接抛**，
 * 由 pushCandidate 记进 skip —— 不再静默丢候选。
 */
function insertCandidate(store: Store, job: ApplyDraftInput['job'], idx: number, c: CandidateInput, at: Date): string | null {
  const key = dedupeKey(c.title, c.summary);
  if (candidateExists(store, job.sessionId, job.projectKey, key)) return null;
  const id = candidateIdFor(store, at);
  const ts = at.toISOString();
  store.database
    .prepare(
      `INSERT INTO extract_candidate(
         id, job_id, session_id, project_key, target, idx, kind, title, summary, body,
         status, confidence, evidence, payload_json, created_at, updated_at
       ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    )
    .run(
      id,
      job.id,
      job.sessionId,
      job.projectKey,
      c.target,
      idx,
      c.kind,
      c.title,
      c.summary,
      c.body,
      'pending',
      c.confidence,
      JSON.stringify(c.evidence.map((e) => ({ episode_id: e.episodeId, turn: e.turn, quote: e.quote, ts: e.ts }))),
      JSON.stringify(c.payload),
      ts,
      ts,
    );
  return id;
}

/**
 * 应用一份**已通过顶层校验**的草稿。
 * 所有写操作逐条短事务（Store 每次写自带一次事务）；单条失败不影响其它条。
 */
export function applyDraft(input: ApplyDraftInput): ApplyResult {
  const { store, job, config } = input;
  const at = input.now ?? new Date();
  const result: ApplyResult = {
    written: [],
    candidates: [],
    merged: 0,
    superseded: [],
    skipped: [],
    autoWriteLimitHit: false,
  };

  const validated = validateDraft({
    draft: input.draft,
    episodes: input.episodes,
    existing: input.existing,
    config,
  });
  result.skipped.push(...validated.skipped);

  // 现有 active 记忆：去重键 + 文本（bigram Jaccard）
  const existingById = new Map<string, ExistingMemoryLite>();
  for (const m of input.existing) existingById.set(m.id, m);
  const byKey = new Map<string, ExistingMemoryLite>();
  for (const m of input.existing) byKey.set(dedupeKey(m.title, m.summary), m);

  let candidatesIdx = 0;
  const pushCandidate = (c: CandidateInput): string | null => {
    try {
      const id = insertCandidate(store, job, candidatesIdx++, c, at);
      if (id) result.candidates.push(id);
      return id;
    } catch (error) {
      // 候选是降级路径的最后一环：写失败必须可见（skip），不能静默吞掉。
      result.skipped.push({ reason: `候选写入失败: ${errorText(error)}`, title: c.title });
      return null;
    }
  };

  // 自动写库小时限额（session × trigger 桶；超限一律转候选）。
  // backfill 走 autoWritePerHourBackfill 自己的额度，吃不掉普通轮次的 10 条；
  // 普通轮次也不吃 backfill 的额度。
  // 限额查询失败 → 保守关闭自动写（budget=0），而不是当 0 条已写放开。
  const autoWrite = autoWriteBudget(store, job, config, at);
  let budget = autoWrite.budget;
  const overflowReason = autoWrite.overflowReason;
  if (!autoWrite.ok) {
    result.skipped.push({ reason: '无法读取小时写库限额，本轮自动落库关闭（全部转候选）' });
  }

  // 自动 supersede 门槛：0.8 硬下限（config 只能更严）。见 effectiveSupersedeMinConfidence。
  const supersedeMinConfidence = effectiveSupersedeMinConfidence(config);

  for (const item of validated.items) {
    const bodySections = ensureBodySections(item.body);
    const evidenceTurns = item.evidence.map((e) => e.turn);
    const newestTurn = Math.max(...evidenceTurns);

    // 1) 不可自动写的 target / 项目：只进候选
    if (item.target === 'root' || item.target === 'cover') {
      pushCandidate({
        target: item.target,
        kind: item.kind,
        title: item.title,
        summary: item.summary,
        body: bodySections,
        confidence: item.confidence,
        evidence: item.evidence,
        payload: {
          reason: item.target === 'root' ? '项目根/封面由 review 后应用，提取器不自动落库' : '封面只待审',
          ...(item.supersede ? { supersede: { old_id: item.supersede.oldId, why: item.supersede.why } } : {}),
          ...(item.contradicts ? { contradicts: { old_id: item.contradicts.oldId, why: item.contradicts.why } } : {}),
        },
      });
      continue;
    }
    if (!job.projectKey) {
      pushCandidate({
        target: item.target,
        kind: item.kind,
        title: item.title,
        summary: item.summary,
        body: bodySections,
        confidence: item.confidence,
        evidence: item.evidence,
        payload: { needs_project: true, reason: '会话未绑定项目，候选待人工归类' },
      });
      continue;
    }
    // child 必须有项目根：找不到根就不自动落库（建项目根是 project_register 的职责）
    if (!input.projectRootId) {
      pushCandidate({
        target: item.target,
        kind: item.kind,
        title: item.title,
        summary: item.summary,
        body: bodySections,
        confidence: item.confidence,
        evidence: item.evidence,
        payload: { needs_project: true, reason: '项目没有根记忆（root_memory_id 缺失），候选待审' },
      });
      continue;
    }

    // 2) 置信度 / 限额
    if (item.confidence < config.autoWriteMinConfidence) {
      pushCandidate({
        target: item.target,
        kind: item.kind,
        title: item.title,
        summary: item.summary,
        body: bodySections,
        confidence: item.confidence,
        evidence: item.evidence,
        payload: {
          reason: `confidence ${item.confidence} < ${config.autoWriteMinConfidence}`,
          ...(item.supersede ? { supersede: { old_id: item.supersede.oldId, why: item.supersede.why } } : {}),
          ...(item.contradicts ? { contradicts: { old_id: item.contradicts.oldId, why: item.contradicts.why } } : {}),
          ...(item.edges.length > 0 ? { edges: item.edges } : {}),
        },
      });
      continue;
    }
    if (budget <= 0) {
      result.autoWriteLimitHit = true;
      pushCandidate({
        target: item.target,
        kind: item.kind,
        title: item.title,
        summary: item.summary,
        body: bodySections,
        confidence: item.confidence,
        evidence: item.evidence,
        payload: { reason: overflowReason },
      });
      continue;
    }

    // 防御：没有可回查证据的条目绝不自动落库（validateDraft 已拦，这里是第二道闸）。
    if (item.evidence.length === 0) {
      pushCandidate({
        target: item.target,
        kind: item.kind,
        title: item.title,
        summary: item.summary,
        body: bodySections,
        confidence: item.confidence,
        evidence: item.evidence,
        payload: { reason: '没有可回查证据，转候选' },
      });
      result.skipped.push({ reason: '没有可回查证据，未自动落库', title: item.title });
      continue;
    }

    // 3) 去重：完全同键 / 高相似 → 只补证据，不新建
    const key = dedupeKey(item.title, item.summary);
    const sameKey = byKey.get(key);
    if (sameKey) {
      try {
        const added = insertEvidenceStrict(store, sameKey.id, item.evidence);
        result.merged++;
        result.skipped.push({
          reason: `与现有记忆 ${sameKey.id} 同键，只补证据${added === 0 ? '（证据已存在）' : ''}`,
          title: item.title,
        });
      } catch (error) {
        // 证据没写进去就不能算 merged（否则 job.written/merged 与库不一致）。
        result.skipped.push({ reason: `同键合并补证据失败: ${errorText(error)}`, title: item.title });
      }
      continue;
    }
    let near: ExistingMemoryLite | null = null;
    let nearScore = 0;
    const candidateText = `${item.title}\n${item.summary}\n${bodySections}`;
    for (const m of input.existing) {
      const score = bigramJaccard(candidateText, `${m.title}\n${m.summary}`);
      if (score > nearScore) {
        nearScore = score;
        near = m;
      }
    }
    if (near && nearScore >= 0.9) {
      try {
        const added = insertEvidenceStrict(store, near.id, item.evidence);
        result.merged++;
        result.skipped.push({
          reason: `与现有记忆 ${near.id} bigram Jaccard=${nearScore.toFixed(2)}，只补证据${added === 0 ? '（证据已存在）' : ''}`,
          title: item.title,
        });
      } catch (error) {
        result.skipped.push({ reason: `近重复合并补证据失败: ${errorText(error)}`, title: item.title });
      }
      continue;
    }

    // 4) 自动落库（原子：记忆 + 证据 + 正文 + parent 边一起提交/回滚）
    // created_at = 最早 evidence 的原话时刻；新 id 的日期部分跟着它走（只影响新插入）。
    const createdAt = createdAtForMemoryRow(item.evidence, at, config.createdAtFromEvidence);
    const memoryId = memoryIdFor(store, item.title, createdAt);
    const layer = item.kind === 'env' ? 'environment' : 'pool';
    const host = item.kind === 'env' ? config.hostId : 'any';
    const row: MemoryRow = {
      id: memoryId,
      parent_id: input.projectRootId,
      kind: item.kind,
      scope: 'project',
      scope_key: job.projectKey,
      domains: [],
      layer,
      state: 'active',
      title: item.title,
      summary: item.summary.slice(0, 80),
      body_path: null,
      content_hash: null,
      confidence: item.confidence,
      applies: 'conditional',
      host,
      created_at: createdAt.toISOString(),
      updated_at: at.toISOString(),
      valid_from: null,
      valid_until: null,
    };
    try {
      writeMemoryAtomic({
        store,
        row,
        body: bodySections,
        evidence: item.evidence,
        projectRootId: input.projectRootId,
        jobId: job.id,
      });
    } catch (error) {
      pushCandidate({
        target: item.target,
        kind: item.kind,
        title: item.title,
        summary: item.summary,
        body: bodySections,
        confidence: item.confidence,
        evidence: item.evidence,
        payload: { error: errorText(error, 300) },
      });
      result.skipped.push({ reason: `写记忆失败（已回滚），已转候选: ${errorText(error, 300)}`, title: item.title });
      continue;
    }
    budget--;
    result.written.push(memoryId);

    // 4b) 附加边：单条失败不拆记忆，但必须记录，不静默吞。
    for (const e of item.edges) {
      try {
        store.appendEdge(memoryId, e.dst, e.rel, 'extract');
      } catch (error) {
        result.skipped.push({ reason: `边 ${e.rel}→${e.dst} 写入失败: ${errorText(error)}`, title: item.title });
      }
    }

    // 5) supersede：只有高置信（≥0.8 硬下限）+ 非临时/调试 + 同项目 + 旧条 active + 单值变化标记才自动
    if (item.supersede) {
      const oldRow = store.get(item.supersede.oldId);
      const oldEvidence = maxEvidenceTurn(store, item.supersede.oldId);
      const hasMarker =
        CHANGE_MARKERS.test(item.supersede.why) ||
        item.evidence.some((e) => CHANGE_MARKERS.test(e.quote));
      // 临时/调试措辞：新条本身 + 变更理由 + 证据原话都算（P0 不允许用临时状态杀掉长期事实）
      const temporaryDebugText = [
        item.title,
        item.summary,
        bodySections,
        item.supersede.why,
        ...item.evidence.map((e) => e.quote),
      ].join('\n');
      const temporaryDebug = hasTemporaryDebugWording(temporaryDebugText);
      const autoOk =
        oldRow !== null &&
        oldRow.state === 'active' &&
        oldRow.scope === 'project' &&
        oldRow.scope_key === job.projectKey &&
        oldRow.id !== memoryId &&
        item.confidence >= supersedeMinConfidence &&
        !temporaryDebug &&
        hasMarker &&
        // 旧条证据轮次读不到 → 保守不自动（不能把「查询失败」当成「没有旧证据」）
        oldEvidence.ok &&
        (oldEvidence.turn === null || newestTurn > oldEvidence.turn);
      if (oldRow && autoOk) {
        try {
          markSuperseded(store, oldRow, memoryId, item.supersede.why, at);
          result.superseded.push(oldRow.id);
        } catch (error) {
          const reason = `supersede 失败，已留候选: ${errorText(error)}`;
          result.skipped.push({ reason, title: item.title });
          pushCandidate({
            target: 'child',
            kind: item.kind,
            title: item.title,
            summary: item.summary,
            body: bodySections,
            confidence: item.confidence,
            evidence: item.evidence,
            payload: {
              supersede: { old_id: oldRow.id, why: item.supersede.why },
              conflicting: true,
              conflict_reason: reason,
            },
          });
        }
      } else if (oldRow) {
        // 护栏 (b)：不满足自动条件（低置信 / 临时调试措辞 / 旧条非 active / 无变化标记…）
        // → **不 supersede**，两条都 active，留「冲突待审」候选。
        const blockReasons: string[] = [];
        if (item.confidence < supersedeMinConfidence) {
          blockReasons.push(`confidence ${item.confidence} < ${supersedeMinConfidence}`);
        }
        if (temporaryDebug) blockReasons.push('含临时/调试措辞');
        if (oldRow.state !== 'active') blockReasons.push(`旧条 state=${oldRow.state}`);
        if (oldRow.scope !== 'project' || oldRow.scope_key !== job.projectKey) {
          blockReasons.push('旧条不在本项目');
        }
        if (!hasMarker) blockReasons.push('无明确变化标记');
        if (!oldEvidence.ok) blockReasons.push('旧条证据轮次不可读');
        else if (oldEvidence.turn !== null && newestTurn <= oldEvidence.turn) {
          blockReasons.push('新证据轮次不晚于旧条');
        }
        const conflictReason = blockReasons.length > 0 ? blockReasons.join('；') : '不满足自动 supersede 条件';
        const bothActiveSameProject =
          oldRow.state === 'active' && oldRow.scope === 'project' && oldRow.scope_key === job.projectKey;
        if (bothActiveSameProject && !hasEdge(store, memoryId, oldRow.id, 'contradicts')) {
          // 并存待审：加 contradicts 边（两条都 active），让面板/检索能看到「这两条在打架」
          try {
            store.appendEdge(memoryId, oldRow.id, 'contradicts', `supersede blocked: ${conflictReason}`);
          } catch (error) {
            result.skipped.push({ reason: `conflicting 边写入失败: ${errorText(error)}`, title: item.title });
          }
        }
        pushCandidate({
          target: 'child',
          kind: item.kind,
          title: item.title,
          summary: item.summary,
          body: bodySections,
          confidence: item.confidence,
          evidence: item.evidence,
          payload: {
            supersede: { old_id: oldRow.id, why: item.supersede.why },
            ...(bothActiveSameProject
              ? { contradicts: { old_id: oldRow.id, why: item.supersede.why } }
              : {}),
            conflicting: true,
            conflict_reason: conflictReason,
          },
        });
      }
    }

    // 6) 矛盾：加边（两条都 active）+ 待审候选
    if (item.contradicts) {
      const oldRow = store.get(item.contradicts.oldId);
      if (oldRow) {
        try {
          store.appendEdge(memoryId, oldRow.id, 'contradicts', item.contradicts.why || 'extract');
        } catch (error) {
          result.skipped.push({ reason: `contradicts 边写入失败: ${errorText(error)}`, title: item.title });
        }
        pushCandidate({
          target: 'child',
          kind: item.kind,
          title: item.title,
          summary: item.summary,
          body: bodySections,
          confidence: item.confidence,
          evidence: item.evidence,
          payload: { contradicts: { old_id: oldRow.id, why: item.contradicts.why } },
        });
      }
    }
  }

  // 7) Global：永远只写候选，绝不写 scope='global'
  for (const g of validated.globals) {
    pushCandidate({
      target: 'global',
      kind: g.kind,
      title: g.title,
      summary: g.summary,
      body: '',
      confidence: 0.5,
      evidence: g.evidence,
      payload: {
        reason: g.reason,
        project_count: g.projectCount,
        needs_scope_confirm: g.needsScopeConfirm,
      },
    });
  }

  // 防御：任何遗漏的 global 都不允许落库
  for (const id of result.written) {
    const row = store.get(id);
    if (row && row.scope === 'global') {
      // 理论上不可达（上面只写 scope='project'）；真出现就立刻拉回项目并记录
      try {
        store.updateMeta(id, { scope: 'project', scope_key: job.projectKey }, 'extract: 禁止自动写 Global，已回退项目');
      } catch (error) {
        result.skipped.push({ reason: `Global 回退项目失败: ${errorText(error)}` });
      }
    }
  }

  return result;
}

// ---------------------------------------------------------------- reconcile delta 入口
/**
 * Reconcile 写路径（agent-34 的 per-turn retrieve-then-reconcile）。
 *
 * 与 `applyDraft`（整窗草稿）共用同一套写库/证据/候选/护栏，只是输入是**增量 delta**：
 *   op = add | reinforce | supersede | noop
 *
 * 结构类型而不是 import extract.ts 的 ReconcileDelta：
 *   extract.ts 已经 import apply.ts（applyDraft），这里再 import 回去会形成运行时环；
 *   而且 delta 是契约对象，用结构类型更宽松（多字段不报错、少字段有默认）。
 */
export interface ReconcileEvidenceLike {
  episodeId?: number;
  episode_id?: number;
  turn?: number;
  quote?: string;
}

export interface ReconcileDeltaItemLike {
  op?: string;
  memoryId?: string;
  memory_id?: string;
  title?: string;
  summary?: string;
  kind?: string;
  topic?: string;
  body?: string;
  evidence?: ReconcileEvidenceLike[];
  confidence?: number;
  validFrom?: string;
  /** normalizeDelta 已判定的「不许自动 supersede」（低置信 / 临时调试措辞） */
  conflicting?: boolean;
  reason?: string;
}

export interface ReconcileDeltaLike {
  items?: ReconcileDeltaItemLike[];
  notes?: string;
}

/** seed 的最小结构面（只读窗口 episode 白名单 + 项目/根/现有记忆）。 */
export interface ReconcileSeedLike {
  episodes?: readonly unknown[];
  all?: readonly unknown[];
  existingMemories?: readonly ExistingMemoryLite[];
  projectKey?: string | null;
  project?: { rootMemoryId?: string | null } | null;
  turnFrom?: number;
  turnTo?: number;
}

export interface ApplyDeltaInput {
  store: Store;
  delta: ReconcileDeltaLike;
  seed: ReconcileSeedLike;
  job: { id: string; sessionId: string; projectKey: string | null; trigger?: string };
  config: ExtractConfig;
  now?: Date;
}

interface ReconcileEpisodeLike {
  id?: unknown;
  text?: unknown;
  turn?: unknown;
  ts?: unknown;
}

function reconcileEpisodeMap(seed: ReconcileSeedLike): Map<number, ValidatedEvidence & { text: string }> {
  const out = new Map<number, ValidatedEvidence & { text: string }>();
  const rows = (seed?.all ?? seed?.episodes ?? []) as readonly ReconcileEpisodeLike[];
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const id = Number(row.id);
    if (!Number.isFinite(id) || !Number.isInteger(id)) continue;
    out.set(id, {
      episodeId: id,
      turn: Number.isFinite(Number(row.turn)) ? Math.trunc(Number(row.turn)) : 0,
      quote: '',
      ts: typeof row.ts === 'string' ? row.ts : '',
      text: typeof row.text === 'string' ? row.text : '',
    });
  }
  return out;
}

/** delta.evidence → ValidatedEvidence；episode 不在窗口或 quote 不是原文片段一律丢弃。 */
function reconcileEvidence(
  raw: unknown,
  episodes: ReadonlyMap<number, ValidatedEvidence & { text: string }>,
  label: string,
  skipped: SkipRecord[],
): ValidatedEvidence[] {
  if (!Array.isArray(raw)) return [];
  const best = new Map<number, ValidatedEvidence>();
  for (const ev of raw) {
    const e = ev as ReconcileEvidenceLike;
    const id = Number(e?.episodeId ?? e?.episode_id);
    if (!Number.isFinite(id) || !Number.isInteger(id)) {
      skipped.push({ reason: 'delta evidence: episodeId 不是整数', title: label });
      continue;
    }
    const ep = episodes.get(id);
    if (!ep) {
      skipped.push({ reason: `delta evidence: episode ${id} 不在本次窗口`, title: label });
      continue;
    }
    const quote = String(e?.quote ?? '').trim();
    if (!quoteMatches(quote, ep.text)) {
      skipped.push({ reason: `delta evidence: quote 不是 episode ${id} 的原文片段`, title: label });
      continue;
    }
    const validated: ValidatedEvidence = {
      episodeId: id,
      turn: ep.turn,
      quote: quote.slice(0, 400),
      ts: ep.ts,
    };
    const prev = best.get(id);
    if (!prev || validated.quote.length > prev.quote.length) best.set(id, validated);
  }
  return [...best.values()];
}

function readActiveProjectMemories(store: Store, projectKey: string | null, limit = 300): ExistingMemoryLite[] {
  if (!projectKey) return [];
  try {
    const rows = store.database
      .prepare(
        `SELECT id, parent_id, kind, scope, scope_key, title, summary, confidence
           FROM memories
          WHERE state = 'active' AND scope = 'project' AND scope_key = ?
          ORDER BY updated_at DESC, id ASC
          LIMIT ?`,
      )
      .all(projectKey, Math.max(1, limit)) as Record<string, unknown>[];
    const str = (v: unknown): string => (v === null || v === undefined ? '' : String(v));
    return rows.map((r) => ({
      id: str(r.id),
      parent_id: r.parent_id === null || r.parent_id === undefined ? null : String(r.parent_id),
      kind: str(r.kind),
      scope: str(r.scope),
      scope_key: r.scope_key === null || r.scope_key === undefined ? null : String(r.scope_key),
      title: str(r.title),
      summary: str(r.summary),
      confidence: Number(r.confidence ?? 0) || 0,
    }));
  } catch {
    return [];
  }
}

/**
 * 应用一份 reconcile delta（**唯一写库入口之一**，另一条是 applyDraft）。
 *
 * 护栏与 applyDraft 完全一致（共用常量/函数）：
 *   - 证据必须可回查，否则整条不写；
 *   - 只写 scope='project'，global 永不自动写（delta 里也没有 global 目标）；
 *   - reinforce 只给「本项目（scope_key === job/seed projectKey）+ active」的目标补证据；
 *     global / 跨项目 / 非 active 的目标一律不写证据、不碰目标，只记 skipped；
 *   - supersede：confidence ≥ 0.8（硬下限）且非临时/调试措辞且旧条 active/同项目/新证据更晚
 *     且出现明确变化标记，才自动；否则旧条保持 active，写「冲突待审」候选 + contradicts 边；
 *   - 每条新记忆一个 SAVEPOINT（记忆 + 证据 + 正文 + parent 边 原子提交/回滚）；
 *   - 永不删除 memories / memory_evidence（只补证据、只改 state/valid_until）。
 */
export function applyDelta(input: ApplyDeltaInput): ApplyResult {
  const { store, config } = input;
  const at = input.now ?? new Date();
  const delta = input.delta ?? {};
  const seed = input.seed ?? {};
  const result: ApplyResult = {
    written: [],
    candidates: [],
    merged: 0,
    superseded: [],
    skipped: [],
    autoWriteLimitHit: false,
  };
  const job = {
    id: String(input.job?.id ?? ''),
    sessionId: String(input.job?.sessionId ?? ''),
    projectKey: input.job?.projectKey ?? seed.projectKey ?? null,
    // trigger 决定额度桶（backfill 用 autoWritePerHourBackfill）；缺省由 autoWriteBudget
    // 回查 extract_job.trigger，再缺省按普通轮次。
    trigger: typeof input.job?.trigger === 'string' ? input.job.trigger : undefined,
  };
  const projectRootId = seed.project?.rootMemoryId ?? null;
  const episodes = reconcileEpisodeMap(seed);
  const existing: ExistingMemoryLite[] =
    Array.isArray(seed.existingMemories) && seed.existingMemories.length > 0
      ? seed.existingMemories
      : readActiveProjectMemories(store, job.projectKey);
  const existingById = new Map<string, ExistingMemoryLite>();
  const byKey = new Map<string, ExistingMemoryLite>();
  for (const m of existing) {
    existingById.set(m.id, m);
    byKey.set(dedupeKey(m.title, m.summary), m);
  }

  const supersedeMinConfidence = effectiveSupersedeMinConfidence(config);
  // 与 applyDraft 同一套额度：session × trigger 桶，backfill 用 autoWritePerHourBackfill。
  const autoWrite = autoWriteBudget(store, job, config, at);
  let budget = autoWrite.budget;
  const overflowReason = autoWrite.overflowReason;
  if (!autoWrite.ok) {
    result.skipped.push({ reason: '无法读取小时写库限额，本轮自动落库关闭（全部转候选）' });
  }

  let candidatesIdx = 0;
  const pushCandidate = (c: CandidateInput): string | null => {
    try {
      const id = insertCandidate(store, job, candidatesIdx++, c, at);
      if (id) result.candidates.push(id);
      return id;
    } catch (error) {
      result.skipped.push({ reason: `候选写入失败: ${errorText(error)}`, title: c.title });
      return null;
    }
  };

  const rawItems = Array.isArray(delta.items) ? delta.items : [];
  const items = rawItems.length > 12 ? rawItems.slice(0, 12) : rawItems;
  if (rawItems.length > 12) {
    result.skipped.push({ reason: `delta items 超过 12 条（截断 ${rawItems.length - 12} 条）` });
  }

  for (const raw of items) {
    const item = raw as ReconcileDeltaItemLike;
    const op = String(item?.op ?? '').trim().toLowerCase();
    const label = String(item?.title ?? item?.memoryId ?? '').slice(0, 40);
    if (op === 'noop' || op === '') continue; // 明确无操作：不写库、不产候选
    if (!['add', 'reinforce', 'supersede'].includes(op)) {
      result.skipped.push({ reason: `未知 op=${op}`, title: label });
      continue;
    }

    const evidence = reconcileEvidence(item.evidence, episodes, label, result.skipped);
    if (evidence.length === 0) {
      result.skipped.push({ reason: '没有可回查的 evidence，整条不写', title: label });
      continue;
    }

    if (op === 'reinforce') {
      const targetId = String(item.memoryId ?? item.memory_id ?? '').trim();
      const targetRow = targetId !== '' ? store.get(targetId) : null;
      const targetLite = targetRow === null && targetId !== '' ? existingById.get(targetId) ?? null : null;
      if (!targetRow && !targetLite) {
        result.skipped.push({ reason: `reinforce 目标不存在: ${targetId || '(空)'}`, title: label });
        continue;
      }
      // 护栏（P0）：reinforce 只允许给「同一项目 + active」的记忆补证据。
      // 模型给的 memoryId 可能指向 global / 另一个项目 / archived 的记忆（seed 快照也可能过期）；
      // 这类目标不写任何证据、不改任何字段，只记 skipped，避免把原话钉到不该出现的记忆上。
      if (targetRow === null) {
        result.skipped.push({
          reason: `reinforce 目标只在 seed 摘要里（库里没有此行），state 不可校验，拒绝补证据: ${targetId}`,
          title: label,
        });
        continue;
      }
      if (!job.projectKey) {
        result.skipped.push({
          reason: `reinforce 无法校验目标项目（job.projectKey 为空），拒绝补证据: ${targetId}`,
          title: label,
        });
        continue;
      }
      if (targetRow.scope !== 'project') {
        result.skipped.push({
          reason: `reinforce 目标 scope=${targetRow.scope}（非 project，global 永不自动补证据），拒绝补证据: ${targetId}`,
          title: label,
        });
        continue;
      }
      if (targetRow.scope_key !== job.projectKey) {
        result.skipped.push({
          reason: `reinforce 目标属于其他项目（scope_key=${targetRow.scope_key ?? '(空)'} ≠ ${job.projectKey}），拒绝补证据: ${targetId}`,
          title: label,
        });
        continue;
      }
      if (targetRow.state !== 'active') {
        result.skipped.push({
          reason: `reinforce 目标 state=${targetRow.state}（非 active），拒绝补证据: ${targetId}`,
          title: label,
        });
        continue;
      }
      try {
        insertEvidenceStrict(store, targetRow.id, evidence);
        result.merged++;
        result.skipped.push({ reason: `reinforce: 只补证据到 ${targetRow.id}`, title: label });
      } catch (error) {
        result.skipped.push({ reason: `reinforce 补证据失败: ${errorText(error)}`, title: label });
      }
      continue;
    }

    // op = add / supersede：先做条目级校验
    const title = clip(item.title, 40).text;
    const summary = clip(item.summary, 80).text;
    const bodySections = ensureBodySections(clip(item.body, 8_000).text);
    const kind = isMemoryKind(item.kind) ? item.kind : 'fact';
    const confidence = Number(item.confidence);
    if (title === '' || summary === '') {
      result.skipped.push({ reason: 'title/summary 为空', title: label });
      continue;
    }
    if (hitsSecret(title + '\n' + summary + '\n' + bodySections)) {
      result.skipped.push({ reason: '疑似密钥/凭据，整条拒绝', title: title.slice(0, 20) });
      continue;
    }
    if (!Number.isFinite(confidence) || confidence < 0 || confidence > 1) {
      result.skipped.push({ reason: `非法 confidence=${String(item.confidence)}`, title });
      continue;
    }
    const tempText = [
      title,
      summary,
      bodySections,
      String(item.reason ?? ''),
      ...evidence.map((e) => e.quote),
    ].join('\n');
    const temporaryDebug = hasTemporaryDebugWording(tempText);
    const blockedByNormalizer = item.conflicting === true;
    const newestTurn = Math.max(...evidence.map((e) => e.turn));

    // 只写项目内、且有项目根的记忆（建项目根是 project_register 的职责，不猜）
    if (!job.projectKey) {
      pushCandidate({
        target: 'child',
        kind,
        title,
        summary,
        body: bodySections,
        confidence,
        evidence,
        payload: { needs_project: true, reason: '会话未绑定项目，候选待人工归类' },
      });
      continue;
    }
    if (!projectRootId) {
      pushCandidate({
        target: 'child',
        kind,
        title,
        summary,
        body: bodySections,
        confidence,
        evidence,
        payload: { needs_project: true, reason: '项目没有根记忆（root_memory_id 缺失），候选待审' },
      });
      continue;
    }

    // 去重：完全同键 / 高相似 → 只补证据
    const key = dedupeKey(title, summary);
    const sameKey = byKey.get(key);
    if (sameKey) {
      try {
        insertEvidenceStrict(store, sameKey.id, evidence);
        result.merged++;
        result.skipped.push({ reason: `与现有记忆 ${sameKey.id} 同键，只补证据`, title });
      } catch (error) {
        result.skipped.push({ reason: `同键合并补证据失败: ${errorText(error)}`, title });
      }
      continue;
    }
    let near: ExistingMemoryLite | null = null;
    let nearScore = 0;
    const candidateText = `${title}\n${summary}\n${bodySections}`;
    for (const m of existing) {
      const score = bigramJaccard(candidateText, `${m.title}\n${m.summary}`);
      if (score > nearScore) {
        nearScore = score;
        near = m;
      }
    }
    if (near && nearScore >= 0.9) {
      try {
        insertEvidenceStrict(store, near.id, evidence);
        result.merged++;
        result.skipped.push({ reason: `与 ${near.id} 近重复（Jaccard=${nearScore.toFixed(2)}），只补证据`, title });
      } catch (error) {
        result.skipped.push({ reason: `近重复补证据失败: ${errorText(error)}`, title });
      }
      continue;
    }

    // 低置信 / 临时调试 / 已判冲突 / 限额 → 只进候选（不写新记忆）
    if (confidence < config.autoWriteMinConfidence || temporaryDebug || blockedByNormalizer) {
      const reason = blockedByNormalizer
        ? `normalizeDelta 标记 conflicting（${String(item.reason ?? '低置信或临时/调试措辞')}）`
        : temporaryDebug
          ? '含临时/调试措辞，转候选'
          : `confidence ${confidence} < ${config.autoWriteMinConfidence}`;
      pushCandidate({
        target: 'child',
        kind,
        title,
        summary,
        body: bodySections,
        confidence,
        evidence,
        payload: {
          ...(op === 'supersede' ? { supersede: { old_id: String(item.memoryId ?? ''), why: String(item.reason ?? '') } } : {}),
          conflicting: op === 'supersede' || blockedByNormalizer || temporaryDebug,
          conflict_reason: reason,
          reason,
        },
      });
      continue;
    }
    if (budget <= 0) {
      result.autoWriteLimitHit = true;
      pushCandidate({
        target: 'child',
        kind,
        title,
        summary,
        body: bodySections,
        confidence,
        evidence,
        payload: { reason: overflowReason },
      });
      continue;
    }

    // 写新记忆（原子：记忆 + 证据 + 正文 + parent 边）
    // created_at = 最早 evidence 的原话时刻；新 id 的日期部分跟着它走（只影响新插入）。
    const createdAt = createdAtForMemoryRow(evidence, at, config.createdAtFromEvidence);
    const memoryId = memoryIdFor(store, title, createdAt);
    const layer = kind === 'env' ? 'environment' : 'pool';
    const host = kind === 'env' ? config.hostId : 'any';
    const row: MemoryRow = {
      id: memoryId,
      parent_id: projectRootId,
      kind,
      scope: 'project',
      scope_key: job.projectKey,
      domains: [],
      layer,
      state: 'active',
      title,
      summary: summary.slice(0, 80),
      body_path: null,
      content_hash: null,
      confidence,
      applies: 'conditional',
      host,
      created_at: createdAt.toISOString(),
      updated_at: at.toISOString(),
      valid_from: typeof item.validFrom === 'string' && item.validFrom !== '' ? item.validFrom : null,
      valid_until: null,
    };
    try {
      writeMemoryAtomic({ store, row, body: bodySections, evidence, projectRootId, jobId: job.id });
    } catch (error) {
      pushCandidate({
        target: 'child',
        kind,
        title,
        summary,
        body: bodySections,
        confidence,
        evidence,
        payload: { error: errorText(error, 300) },
      });
      result.skipped.push({ reason: `写记忆失败（已回滚），已转候选: ${errorText(error, 300)}`, title });
      continue;
    }
    budget--;
    result.written.push(memoryId);

    if (op !== 'supersede') continue;

    // op='supersede'：过护栏才自动，否则两条都 active + 冲突候选
    const oldId = String(item.memoryId ?? item.memory_id ?? '').trim();
    const oldRow = oldId !== '' ? store.get(oldId) : null;
    const oldEvidence = oldId !== '' ? maxEvidenceTurn(store, oldId) : { ok: false, turn: null };
    const hasMarker =
      CHANGE_MARKERS.test(String(item.reason ?? '')) ||
      evidence.some((e) => CHANGE_MARKERS.test(e.quote)) ||
      CHANGE_MARKERS.test(`${title}\n${summary}`);
    const autoOk =
      oldRow !== null &&
      oldRow.state === 'active' &&
      oldRow.scope === 'project' &&
      oldRow.scope_key === job.projectKey &&
      oldRow.id !== memoryId &&
      confidence >= supersedeMinConfidence &&
      !temporaryDebug &&
      !blockedByNormalizer &&
      hasMarker &&
      oldEvidence.ok &&
      (oldEvidence.turn === null || newestTurn > oldEvidence.turn);

    if (!oldRow) {
      result.skipped.push({ reason: `supersede 目标不存在，已按 add 落库: ${oldId || '(空)'}`, title });
      continue;
    }
    if (autoOk) {
      try {
        markSuperseded(store, oldRow, memoryId, String(item.reason ?? ''), at);
        result.superseded.push(oldRow.id);
      } catch (error) {
        const reason = `supersede 失败，已留候选: ${errorText(error)}`;
        result.skipped.push({ reason, title });
        pushCandidate({
          target: 'child',
          kind,
          title,
          summary,
          body: bodySections,
          confidence,
          evidence,
          payload: {
            supersede: { old_id: oldRow.id, why: String(item.reason ?? '') },
            conflicting: true,
            conflict_reason: reason,
          },
        });
      }
      continue;
    }

    const blockReasons: string[] = [];
    if (confidence < supersedeMinConfidence) blockReasons.push(`confidence ${confidence} < ${supersedeMinConfidence}`);
    if (temporaryDebug) blockReasons.push('含临时/调试措辞');
    if (blockedByNormalizer) blockReasons.push('normalizeDelta 判 conflict');
    if (oldRow.state !== 'active') blockReasons.push(`旧条 state=${oldRow.state}`);
    if (oldRow.scope !== 'project' || oldRow.scope_key !== job.projectKey) blockReasons.push('旧条不在本项目');
    if (!hasMarker) blockReasons.push('无明确变化标记');
    if (!oldEvidence.ok) blockReasons.push('旧条证据轮次不可读');
    else if (oldEvidence.turn !== null && newestTurn <= oldEvidence.turn) blockReasons.push('新证据轮次不晚于旧条');
    const conflictReason = blockReasons.length > 0 ? blockReasons.join('；') : '不满足自动 supersede 条件';
    const bothActiveSameProject =
      oldRow.state === 'active' && oldRow.scope === 'project' && oldRow.scope_key === job.projectKey;
    if (bothActiveSameProject && !hasEdge(store, memoryId, oldRow.id, 'contradicts')) {
      try {
        store.appendEdge(memoryId, oldRow.id, 'contradicts', `supersede blocked: ${conflictReason}`);
      } catch (error) {
        result.skipped.push({ reason: `conflicting 边写入失败: ${errorText(error)}`, title });
      }
    }
    pushCandidate({
      target: 'child',
      kind,
      title,
      summary,
      body: bodySections,
      confidence,
      evidence,
      payload: {
        supersede: { old_id: oldRow.id, why: String(item.reason ?? '') },
        ...(bothActiveSameProject ? { contradicts: { old_id: oldRow.id, why: String(item.reason ?? '') } } : {}),
        conflicting: true,
        conflict_reason: conflictReason,
      },
    });
  }

  return result;
}

/**
 * 旧条证据的最大 turn。
 * ok=false 表示查询失败；调用方必须**保守放弃自动 supersede**，
 * 不能把「读不到」当成「旧条没有更晚证据」。
 */
function maxEvidenceTurn(store: Store, memoryId: string): { ok: boolean; turn: number | null } {
  try {
    const row = store.database
      .prepare(
        `SELECT MAX(e.turn) AS t
           FROM memory_evidence me
           JOIN episodes e ON e.id = me.episode_id
          WHERE me.memory_id = ?`,
      )
      .get(memoryId) as { t?: unknown } | undefined;
    const t = Number(row?.t);
    return { ok: true, turn: Number.isFinite(t) ? Math.trunc(t) : null };
  } catch {
    return { ok: false, turn: null };
  }
}

export const APPLY_CONSTANTS = {
  MEMORY_KINDS,
  EDGE_RELS,
};

export { nowIso };
