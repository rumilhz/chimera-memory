/**
 * src/extract/reconciler.ts -- Phase 1 L2 Reconciler（Read-Before-Write 两阶段）。
 *
 * 与旧 extract.ts 的 add/reinforce/supersede/noop 并行存在，不改旧路径；
 * 通过 extract.reconcileMode='dry_run'|'v2' 启用（默认 legacy）。
 *
 * 协议（Spec v2 §3.6）：
 *   Phase 1 声明：强制 mutability / stability / slot_key / applies；ephemeral 直接丢弃。
 *   Phase 2 对账：Node 先按 slot_key + recallAll(top 5 active) 查现有 active 记忆，回喂给 L2；
 *               L2 输出 ReconcileOp[]：NOOP / APPEND_EVIDENCE / UPDATE_REV / SUPERSEDE / CREATE。
 *
 * 自动 vs 提案：
 *   自动：APPEND_EVIDENCE；UPDATE_REV（非 common/rule）；同 slot_key 的 SUPERSEDE；
 *         scope=project 的 CREATE(fact|state|decision)。
 *   仅提案：layer=common 变更；scope=global 新建；跨 slot_key 的 SUPERSEDE；kind=rule 覆写；
 *         其它 kind 的 CREATE（如 rule/lesson/procedure）。
 */
import type { Applies, MemoryKind, MemoryLayer, MemoryMutability, MemoryRow, MemoryScope } from '../types.ts';
import { isMemoryKind, isMemoryMutability, isMemoryScope, isMemoryLayer } from '../types.ts';
import type { Store } from '../core/store.ts';
import { nowIso } from '../core/store.ts';
import { recallAll } from '../recall/index.ts';
import type { EmbedClientLike } from '../recall/vector.ts';

export const EXTRACTOR_JOB_LIMITS = {
  maxInputChars: 12000,
  maxOutputTokens: 4096,
  timeoutMs: 90000,
  maxOpsPerJob: 6,
} as const;

export interface MemoryPayload {
  title: string;
  summary: string;
  body?: string;
  kind: MemoryKind | string;
  mutability: MemoryMutability;
  stability?: 'persistent' | 'ephemeral';
  slot_key?: string | null;
  applies?: Applies;
  scope?: MemoryScope;
  layer?: MemoryLayer;
  observed_at?: string | null;
  confidence?: number;
  domains?: string[];
  evidence?: DeltaEvidenceLike[];
}

export interface DeltaEvidenceLike {
  episodeId: number;
  quote: string;
}

export interface Declaration extends MemoryPayload {
  stability: 'persistent';
}

export type ReconcileOp =
  | { op: 'NOOP'; reason: string }
  | { op: 'APPEND_EVIDENCE'; targetId: string; quote: string; episodeId: number; reason?: string }
  | { op: 'UPDATE_REV'; targetId: string; patch: Partial<MemoryPayload>; reason: string }
  | { op: 'SUPERSEDE'; oldIds: string[]; next: MemoryPayload; reason: string }
  | { op: 'CREATE'; next: MemoryPayload };

export interface ReconcileContext {
  projectKey: string;
  sessionId?: string;
  layer?: MemoryLayer;
  useRecall?: boolean;
  recallTopK?: number;
  /** 向量召回客户端（生产传入 GLM embed 适配器；缺省只走字面/精确） */
  embedClient?: EmbedClientLike | null;
}

export interface ExistingForSlot {
  id: string;
  title: string;
  summary: string;
  kind: string;
  layer: string;
  scope: string;
  scope_key: string | null;
  slot_key: string | null;
  state: string;
  updated_at: string;
}

export interface ReadBeforeWriteResult {
  bySlot: Map<string, ExistingForSlot[]>;
  recallErrors: string[];
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}
function str(v: unknown): string {
  return typeof v === 'string' ? v.trim() : '';
}
function strOrNull(v: unknown): string | null {
  const s = str(v);
  return s === '' ? null : s;
}

function normalizeEvidence(raw: unknown): DeltaEvidenceLike[] {
  if (!Array.isArray(raw)) return [];
  const out: DeltaEvidenceLike[] = [];
  for (const x of raw) {
    const o = asRecord(x);
    if (!o) continue;
    const episodeId = Number(o.episodeId ?? o.episode_id);
    const quote = str(o.quote);
    if (Number.isInteger(episodeId) && episodeId > 0 && quote !== '') out.push({ episodeId, quote });
  }
  return out;
}

function normalizePayload(raw: unknown): MemoryPayload | null {
  const o = asRecord(raw);
  if (!o) return null;
  const title = str(o.title);
  const summary = str(o.summary ?? o.content);
  if (title === '' || summary === '') return null;
  const kindRaw = str(o.kind) || 'fact';
  const kind = isMemoryKind(kindRaw) ? kindRaw : 'fact';
  const mutRaw = str(o.mutability);
  if (!isMemoryMutability(mutRaw)) return null;
  const applies = o.applies === 'always' ? 'always' : 'conditional';
  const scopeRaw = str(o.scope);
  const scope = isMemoryScope(scopeRaw) ? scopeRaw : 'project';
  const layerRaw = str(o.layer);
  const layer = isMemoryLayer(layerRaw) ? layerRaw : 'pool';
  const confRaw = Number(o.confidence);
  const confidence = Number.isFinite(confRaw) ? Math.min(1, Math.max(0, confRaw)) : 0.8;
  const domains = Array.isArray(o.domains) ? o.domains.map(String).filter((x) => x.trim() !== '') : [];
  const out: MemoryPayload = {
    title,
    summary,
    kind,
    mutability: mutRaw,
    applies,
    scope,
    layer,
    confidence,
    domains,
    slot_key: strOrNull(o.slot_key),
    observed_at: strOrNull(o.observed_at),
  };
  if (typeof o.body === 'string' && o.body.trim() !== '') out.body = o.body;
  const evidence = normalizeEvidence(o.evidence);
  if (evidence.length > 0) out.evidence = evidence;
  return out;
}

export interface NormalizeDeclarationsResult {
  declarations: Declaration[];
  droppedEphemeral: Array<{ title: string; slot_key: string | null }>;
  rejected: Array<{ reason: string; title?: string }>;
}

/** 一次性过程产物（打包/审阅材料/临时进度）启发式：Prompt 之外再兜一层，避免碎片进第二大脑。 */
const EPHEMERAL_HINT = /(?:一次性|临时|本轮|这次|本次).{0,16}(?:打包|导出|汇报|进度|审阅|材料|文件|产物|报告)|(?:发给|提交|发送).{0,10}(?:审阅|Gemini|review)|审阅材料|审阅包|review[-_ ]?package|gemini[-_ ]?review|打包.{0,8}(?:发送|发给|审阅)|phase[-_]?1[:._-]?progress/i;

/** Phase 1：校验声明；ephemeral 直接丢弃；缺 mutability/slot_key 的丢弃并记录。 */
export function normalizeDeclarations(raw: unknown): NormalizeDeclarationsResult {
  const out: NormalizeDeclarationsResult = { declarations: [], droppedEphemeral: [], rejected: [] };
  const items = Array.isArray(raw) ? raw : asRecord(raw)?.items ?? asRecord(raw)?.declarations;
  if (!Array.isArray(items)) {
    out.rejected.push({ reason: '声明顶层不是数组（items/declarations）' });
    return out;
  }
  for (const it of items) {
    const o = asRecord(it);
    if (!o) { out.rejected.push({ reason: '声明不是对象' }); continue; }
    const title = str(o.title);
    const stability = str(o.stability);
    const slot = strOrNull(o.slot_key);
    if (stability === 'ephemeral') {
      out.droppedEphemeral.push({ title, slot_key: slot });
      continue;
    }
    // 一次性打包/审阅材料/临时进度：即使模型误标 persistent，也按 ephemeral 丢弃（Prompt 反例的兜底）。
    if (EPHEMERAL_HINT.test(`${title} ${str(o.summary ?? o.content)} ${slot ?? ''}`)) {
      out.droppedEphemeral.push({ title, slot_key: slot });
      continue;
    }
    if (stability !== 'persistent') {
      out.rejected.push({ reason: 'stability 不是 persistent/ephemeral: ' + stability, title });
      continue;
    }
    if (slot === null) {
      out.rejected.push({ reason: '缺 slot_key（persistent 声明必须声明真相槽）', title });
      continue;
    }
    const p = normalizePayload(o);
    if (!p) {
      out.rejected.push({ reason: '缺 title/summary 或 mutability 非法', title });
      continue;
    }
    out.declarations.push({ ...p, stability: 'persistent', slot_key: slot });
    if (out.declarations.length >= EXTRACTOR_JOB_LIMITS.maxOpsPerJob) {
      out.rejected.push({ reason: `persistent 声明超过 maxOpsPerJob=${EXTRACTOR_JOB_LIMITS.maxOpsPerJob}，其余截断` });
      break;
    }
  }
  return out;
}

/**
 * Phase 2 前置：对每个 persistent 声明的 slot_key 查库。
 * 先按 slot_key 精确取该 scope 的 active，再用 recallAll(top 5 active) 补相关条目；去重后每槽 ≤ topK。
 */
export async function readBeforeWrite(
  store: Store,
  declarations: readonly Declaration[],
  ctx: ReconcileContext,
): Promise<ReadBeforeWriteResult> {
  const topK = Math.max(1, Math.min(10, Math.floor(ctx.recallTopK ?? 5)));
  const bySlot = new Map<string, ExistingForSlot[]>();
  const recallErrors: string[] = [];
  const toLite = (r: MemoryRow): ExistingForSlot => ({
    id: r.id,
    title: r.title,
    summary: r.summary,
    kind: r.kind,
    layer: r.layer,
    scope: r.scope,
    scope_key: r.scope_key ?? null,
    slot_key: r.slot_key ?? null,
    state: r.state,
    updated_at: r.updated_at,
  });
  for (const d of declarations) {
    const slot = String(d.slot_key ?? '');
    if (slot === '' || bySlot.has(slot)) continue;
    const found = new Map<string, ExistingForSlot>();
    const exact = store.database
      .prepare(
        `SELECT * FROM memories
          WHERE state = 'active' AND slot_key = ?
            AND (scope = 'global' OR (scope = 'project' AND scope_key = ?))
          ORDER BY updated_at DESC LIMIT ?`,
      )
      .all(slot, ctx.projectKey, topK) as unknown as MemoryRow[];
    for (const r of exact) found.set(r.id, toLite(r));
    if (ctx.useRecall !== false) {
      try {
        // 关键：不能用纯英文 slot_key 去查中文老记忆；用声明的 title + summary（附带 slot 便于精确命中）。
        const recallQuery = [d.title, d.summary, slot].filter((s) => typeof s === 'string' && s.trim() !== '').join(' ');
        const rec = await recallAll({
          store,
          client: ctx.embedClient ?? null,
          query: recallQuery,
          scopeKey: ctx.projectKey,
          perChannelK: 10,
          topN: Math.max(topK * 3, 15),
        });
        for (const h of rec.hits) {
          if (found.size >= topK) break;
          const row = store.get(h.id);
          if (row && row.state === 'active' && (row.scope === 'global' || row.scope_key === ctx.projectKey)) found.set(h.id, toLite(row));
        }
      } catch (e) {
        recallErrors.push(String((e as Error)?.message ?? e).slice(0, 160));
      }
    }
    bySlot.set(slot, [...found.values()].slice(0, topK));
  }
  return { bySlot, recallErrors };
}

/** 把 readBeforeWrite 结果渲染成给 L2 的“现有同主题记忆”文本（不回喂整库）。 */
export function renderExistingForPrompt(r: ReadBeforeWriteResult): string {
  if (r.bySlot.size === 0) return '（没有现有同 slot 记忆）';
  const lines: string[] = [];
  for (const [slot, rows] of r.bySlot) {
    lines.push('## slot: ' + slot);
    if (rows.length === 0) lines.push('- （无 active 条目）');
    for (const m of rows) {
      lines.push(`- ${m.id} [${m.kind}|${m.layer}|${m.state}] slot=${m.slot_key || 'none'} :: ${m.title} :: ${String(m.summary).slice(0, 120)}`);
    }
  }
  return lines.join('\n');
}

export interface NormalizeOpsResult {
  ops: ReconcileOp[];
  truncated: number;
  rejected: Array<{ reason: string; op?: string }>;
}

/** 校验 L2 输出的 ReconcileOp[]；最多 maxOpsPerJob 条，超出截断并记数。 */
export function normalizeOps(raw: unknown, maxOps: number = EXTRACTOR_JOB_LIMITS.maxOpsPerJob): NormalizeOpsResult {
  const out: NormalizeOpsResult = { ops: [], truncated: 0, rejected: [] };
  const items = Array.isArray(raw) ? raw : asRecord(raw)?.ops ?? asRecord(raw)?.items;
  if (!Array.isArray(items)) {
    out.rejected.push({ reason: 'ops 顶层不是数组' });
    return out;
  }
  const capped = items.slice(0, Math.max(0, maxOps));
  out.truncated = Math.max(0, items.length - capped.length);
  for (const it of capped) {
    const o = asRecord(it);
    if (!o) { out.rejected.push({ reason: 'op 不是对象' }); continue; }
    const op = str(o.op);
    if (op === 'NOOP') {
      out.ops.push({ op: 'NOOP', reason: str(o.reason) || 'noop' });
      continue;
    }
    if (op === 'APPEND_EVIDENCE') {
      const targetId = str(o.targetId ?? o.target_id);
      const quote = str(o.quote);
      const episodeId = Number(o.episodeId ?? o.episode_id);
      if (targetId === '' || quote === '' || !Number.isInteger(episodeId) || episodeId <= 0) {
        out.rejected.push({ reason: 'APPEND_EVIDENCE 缺 targetId/quote/episodeId', op });
        continue;
      }
      out.ops.push({ op: 'APPEND_EVIDENCE', targetId, quote, episodeId, ...(str(o.reason) ? { reason: str(o.reason) } : {}) });
      continue;
    }
    if (op === 'UPDATE_REV') {
      const targetId = str(o.targetId ?? o.target_id);
      const patchRaw = asRecord(o.patch);
      const reason = str(o.reason);
      if (targetId === '' || !patchRaw || reason === '') {
        out.rejected.push({ reason: 'UPDATE_REV 缺 targetId/patch/reason', op });
        continue;
      }
      const patch: Partial<MemoryPayload> = {};
      for (const k of ['title', 'summary', 'body', 'kind', 'mutability', 'applies', 'slot_key', 'observed_at', 'confidence']) {
        if (k in patchRaw) (patch as Record<string, unknown>)[k] = patchRaw[k];
      }
      out.ops.push({ op: 'UPDATE_REV', targetId, patch, reason });
      continue;
    }
    if (op === 'SUPERSEDE') {
      const rawOld = o.oldIds ?? o.old_ids;
      const oldIds = Array.isArray(rawOld) ? rawOld.map((x) => String(x)).filter((x) => x !== '') : [];
      const next = normalizePayload(o.next);
      const reason = str(o.reason);
      if (oldIds.length === 0 || !next || reason === '') {
        out.rejected.push({ reason: 'SUPERSEDE 缺 oldIds/next/reason', op });
        continue;
      }
      out.ops.push({ op: 'SUPERSEDE', oldIds, next, reason });
      continue;
    }
    if (op === 'CREATE') {
      const next = normalizePayload(o.next ?? o);
      if (!next) { out.rejected.push({ reason: 'CREATE 的 next 缺 title/summary/mutability', op }); continue; }
      out.ops.push({ op: 'CREATE', next });
      continue;
    }
    out.rejected.push({ reason: '未知 op: ' + op, op });
  }
  return out;
}

export interface ProposalPlan {
  op: string;
  targetIds: string[];
  payload: unknown;
  reason: string;
}

export interface PlanResult {
  auto: ReconcileOp[];
  proposals: ProposalPlan[];
  rejected: Array<{ reason: string }>;
}

/**
 * 护栏分类：哪些自动执行、哪些只进 memory_proposals。
 * 纯函数（只读 store.get 查目标层/kind/slot），不写库。
 */
export function planOps(store: Store, ops: readonly ReconcileOp[]): PlanResult {
  const out: PlanResult = { auto: [], proposals: [], rejected: [] };
  for (const op of ops) {
    if (op.op === 'NOOP' || op.op === 'APPEND_EVIDENCE') {
      if (op.op === 'APPEND_EVIDENCE') {
        const t = store.get(op.targetId);
        if (!t || t.state !== 'active') { out.rejected.push({ reason: 'APPEND_EVIDENCE 目标不存在或非 active: ' + op.targetId }); continue; }
      }
      out.auto.push(op);
      continue;
    }
    if (op.op === 'UPDATE_REV') {
      const t = store.get(op.targetId);
      if (!t || t.state !== 'active') { out.rejected.push({ reason: 'UPDATE_REV 目标不存在或非 active: ' + op.targetId }); continue; }
      const commonOrRule = t.layer === 'common' || String(t.mutability) === 'rule' || String(op.patch.mutability) === 'rule';
      if (commonOrRule) {
        out.proposals.push({ op: 'UPDATE_REV', targetIds: [op.targetId], payload: { patch: op.patch, next: op.patch }, reason: op.reason });
      } else {
        out.auto.push(op);
      }
      continue;
    }
    if (op.op === 'CREATE') {
      const n = op.next;
      const scope = n.scope ?? 'project';
      const layer = n.layer ?? 'pool';
      // 自动仅限 project 下的 fact/state/decision（mutability 口径）；rule/lesson 等走提案。
      const auto = scope === 'project' && layer !== 'common' && ['fact', 'state', 'decision'].includes(String(n.mutability));
      if (auto) out.auto.push(op);
      else out.proposals.push({ op: 'CREATE', targetIds: [], payload: { next: n }, reason: '需审批：' + (scope === 'global' ? 'global 新建' : layer === 'common' ? 'common 层' : 'mutability=' + String(n.mutability)) });
      continue;
    }
    if (op.op === 'SUPERSEDE') {
      const olds = op.oldIds.map((id) => store.get(id)).filter((r): r is MemoryRow => !!r);
      if (olds.length !== op.oldIds.length || olds.some((r) => r.state !== 'active')) {
        out.rejected.push({ reason: 'SUPERSEDE 旧条不存在或非 active' });
        continue;
      }
      const next = op.next;
      const sameSlot = !!next.slot_key && olds.every((r) => r.slot_key === next.slot_key);
      const commonOrRule = olds.some((r) => r.layer === 'common' || String(r.mutability) === 'rule') || next.layer === 'common' || String(next.mutability) === 'rule' || next.scope === 'global';
      if (sameSlot && !commonOrRule) {
        out.auto.push(op);
      } else {
        out.proposals.push({
          op: 'SUPERSEDE',
          targetIds: op.oldIds,
          payload: { next, oldIds: op.oldIds },
          reason: op.reason + (sameSlot ? '' : '｜跨 slot_key 覆写') + (commonOrRule ? '｜common/rule/global 需审批' : ''),
        });
      }
      continue;
    }
  }
  return out;
}

export interface ApplyReconcileResult {
  mode: 'dry_run' | 'apply';
  plannedAuto: number;
  plannedProposals: number;
  applied: Array<{ op: string; id?: string; targetIds?: string[]; reason?: string }>;
  proposals: Array<{ id: string; op: string; targetIds: string[] }>;
  rejected: Array<{ reason: string }>;
}

function slugOf(title: string): string {
  return title
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32) || 'memory';
}

function newMemoryId(store: Store, title: string, date = new Date()): string {
  const stamp = date.toISOString().slice(0, 10).replace(/-/g, '');
  const base = 'mem-' + stamp + '-' + slugOf(title);
  let id = base;
  for (let i = 2; store.get(id); i++) id = base + '-' + i;
  return id;
}

function payloadPatch(p: Partial<MemoryPayload>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of ['title', 'summary', 'kind', 'mutability', 'slot_key', 'observed_at', 'confidence', 'applies'] as const) {
    const v = (p as Record<string, unknown>)[k];
    if (v !== undefined) out[k] = v;
  }
  return out;
}

function rowFromPayload(
  id: string,
  p: MemoryPayload,
  ctx: ReconcileContext,
  parentId: string | null,
  ts: string,
): MemoryRow {
  const kind = isMemoryKind(String(p.kind)) ? (p.kind as MemoryKind) : 'fact';
  const layer: MemoryLayer = p.layer ?? ctx.layer ?? 'pool';
  const scope: MemoryScope = p.scope ?? 'project';
  const row: MemoryRow = {
    id,
    parent_id: parentId,
    kind,
    scope,
    scope_key: scope === 'global' ? null : ctx.projectKey,
    domains: Array.isArray(p.domains) ? p.domains : [],
    layer,
    state: 'active',
    title: p.title,
    summary: p.summary.slice(0, 80),
    mutability: p.mutability,
    slot_key: p.slot_key ?? null,
    observed_at: p.observed_at ?? ts,
    pinned: 0,
    body_path: null,
    content_hash: null,
    confidence: typeof p.confidence === 'number' ? p.confidence : 0.8,
    applies: p.applies === 'always' ? 'always' : 'conditional',
    host: 'any',
    created_at: ts,
    updated_at: ts,
    valid_from: null,
    valid_until: null,
  };
  return row;
}

function validEvidence(store: Store, p: MemoryPayload, ctx: ReconcileContext): DeltaEvidenceLike[] {
  const out: DeltaEvidenceLike[] = [];
  for (const e of p.evidence ?? []) {
    if (!Number.isInteger(e.episodeId) || e.episodeId <= 0 || !e.quote) continue;
    try {
      const ep = store.database.prepare('SELECT text FROM episodes WHERE id = ?').get(e.episodeId) as
        | { text?: string | null }
        | undefined;
      if (ep && String(ep.text ?? '').includes(e.quote)) out.push(e);
    } catch { /* ignore */ }
  }
  return out;
}

function addEvidence(store: Store, id: string, evs: DeltaEvidenceLike[], ctx: ReconcileContext, ts: string): void {
  for (const e of evs) {
    try { store.insertEvidence(id, e.episodeId, e.quote, 'quote', ts, { scopeKey: ctx.projectKey, sessionId: ctx.sessionId ?? null }); } catch { /* ignore */ }
  }
}

function proposalId(store: Store, seq: number): string {
  const stamp = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14);
  let id = 'prop-' + stamp + '-' + seq;
  for (let i = 2; store.database.prepare('SELECT 1 FROM memory_proposals WHERE id = ?').get(id); i++) id = 'prop-' + stamp + '-' + seq + '-' + i;
  return id;
}

/** 执行对账。dry_run 只算计划、绝不写库/写账本/写提案。 */
export function applyReconcile(
  store: Store,
  ops: readonly ReconcileOp[],
  ctx: ReconcileContext,
  opts: { mode: 'dry_run' | 'apply'; now?: string } = { mode: 'dry_run' },
): ApplyReconcileResult {
  const plan = planOps(store, ops);
  const res: ApplyReconcileResult = {
    mode: opts.mode,
    plannedAuto: plan.auto.length,
    plannedProposals: plan.proposals.length,
    applied: [],
    proposals: [],
    rejected: [...plan.rejected],
  };
  if (opts.mode !== 'apply') return res;
  const ts = opts.now ?? nowIso();
  let seq = 0;
  for (const p of plan.proposals) {
    seq++;
    const id = proposalId(store, seq);
    try {
      store.database
        .prepare(
          `INSERT INTO memory_proposals(id, op, target_ids, payload_json, reason, status, created_at)
           VALUES (?,?,?,?,?, 'pending', ?)`,
        )
        .run(id, p.op, JSON.stringify(p.targetIds), JSON.stringify({ ...(p.payload as Record<string, unknown>), projectKey: ctx.projectKey, sessionId: ctx.sessionId ?? null }), p.reason, ts);
      res.proposals.push({ id, op: p.op, targetIds: p.targetIds });
    } catch (e) {
      res.rejected.push({ reason: 'proposal 写入失败: ' + String((e as Error)?.message ?? e).slice(0, 160) });
    }
  }
  for (const op of plan.auto) {
    try {
      if (op.op === 'NOOP') {
        res.applied.push({ op: 'NOOP', reason: op.reason });
      } else if (op.op === 'APPEND_EVIDENCE') {
        const n = store.insertEvidence(op.targetId, op.episodeId, op.quote, 'quote', ts, { scopeKey: ctx.projectKey, sessionId: ctx.sessionId ?? null });
        res.applied.push({ op: 'APPEND_EVIDENCE', targetIds: [op.targetId], reason: 'evidence+' + n });
      } else if (op.op === 'UPDATE_REV') {
        const changes = store.updateMeta(op.targetId, payloadPatch(op.patch) as never, op.reason);
        res.applied.push({ op: 'UPDATE_REV', targetIds: [op.targetId], reason: changes.join(',') || 'noop' });
      } else if (op.op === 'CREATE') {
        const id = newMemoryId(store, op.next.title, new Date(ts));
        const row = rowFromPayload(id, op.next, ctx, null, ts);
        store.insert(row, { actor: 'extractor', actorType: 'host-llm' });
        addEvidence(store, id, validEvidence(store, op.next, ctx), ctx, ts);
        res.applied.push({ op: 'CREATE', id });
      } else if (op.op === 'SUPERSEDE') {
        const newId = newMemoryId(store, op.next.title, new Date(ts));
        // 继承旧条的 parent_id，避免替代后从项目树掉出去（Gemini 复审 2026-12-15）
        const oldsForParent = op.oldIds.map((id) => store.get(id)).filter((r): r is MemoryRow => !!r);
        const parentId = oldsForParent.find((r) => r.parent_id)?.parent_id ?? null;
        const row = rowFromPayload(newId, op.next, ctx, parentId, ts);
        store.insert(row, { actor: 'extractor', actorType: 'host-llm' });
        for (const oldId of op.oldIds) {
          store.updateState(oldId, 'superseded', op.reason);
          store.appendEdge(newId, oldId, 'supersedes', op.reason);
        }
        addEvidence(store, newId, validEvidence(store, op.next, ctx), ctx, ts);
        res.applied.push({ op: 'SUPERSEDE', id: newId, targetIds: op.oldIds });
      }
    } catch (e) {
      res.rejected.push({ reason: op.op + ' 执行失败: ' + String((e as Error)?.message ?? e).slice(0, 160) });
    }
  }
  return res;
}

export const RECONCILER_PROMPT = `你是记忆对账器（只输出严格 JSON）。
Phase 1：从窗口 episodes 提取 persistent 声明；每条必须带 kind、mutability（rule|decision|state|fact|lesson）、
stability（persistent|ephemeral）、slot_key、applies（always|conditional）、title、summary、evidence（episodeId+原文quote）。
临时/调试/一次性状态标 ephemeral（Node 会直接丢弃）。
**ephemeral 反例（必须标 ephemeral，禁止写成 persistent）**：一次性打包/导出文件（如 zip、review package）、
发给外部审阅的临时材料、单次会话里的临时进度播报/阶段汇报、临时排查过程中的中间状态、一次性汇报文档。
slot_key 统一用 <域>:<对象>:<属性>（例如 net:<device>:uplink、judge:calib:cloud），不要随意混加 proj: / project: / docs: 前缀。
Phase 2：Node 会回喂每个 slot_key 的 existing active 记忆（每行带 slot=...）；只根据这些现有记忆输出 ops：
NOOP / APPEND_EVIDENCE{targetId,quote,episodeId} / UPDATE_REV{targetId,patch,reason} /
SUPERSEDE{oldIds,next,reason} / CREATE{next}。
硬规则：对已有 slot_key 的现有记忆执行 SUPERSEDE 或 UPDATE_REV 时，next/patch 的 slot_key 必须原样复用回喂里的 slot（不要另造同义前缀），
否则会被判为跨槽覆写只能进人工提案。同 slot_key 的持久变更才允许 SUPERSEDE；不确定就 NOOP 或只 APPEND_EVIDENCE。绝不删除旧行。`;
