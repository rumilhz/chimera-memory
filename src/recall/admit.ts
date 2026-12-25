/**
 * src/recall/admit.ts -- 准入（契约 §5 的最后一道门）
 *
 *   state = active
 *   且 host ∈ {any, 本机 id}          —— 不匹配是【不适用】，不是降权（契约 §9.8）
 *   且 (scope = global 或 scope_key = 当前)
 *   且 valid_from <= now <= valid_until（"当前" 以调用方传入的 now 为准）
 *
 * 为什么准入放在融合之后而不是每个通道里：融合后的候选集是 super-set，
 * 这样才能统计 "准入砍掉了多少"（stats.dropped / droppedBy）——
 * 零注入率、召回损失这些指标要能解释，就必须看得见被砍的是哪一类。
 *
 * 时间窗的两个坑（都按显式规则处理，不猜）：
 *  1) 仓库里的真实记忆文件用日期（created_at: 2026-11-10），不是完整 ISO。
 *     所以纯日期按 **UTC 当天 00:00:00.000 起 / 23:59:59.999 止** 解释：
 *     valid_until=2026-11-10 在 2026-11-10 12:00 仍然有效（否则会当天就失效，明显不合直觉）。
 *  2) 没有时区的 ISO 串按 UTC 解释（DB 里本来就存 UTC）；解析不了的时间**不放行**，
 *     而是按 valid_from/valid_until 记一次 drop（丢弃 ≠ 删除，条目还在库里，
 *     而且在 stats 里看得见）。
 */

import type { Hit, MemoryRow, MemoryScope } from '../types.ts';
import type { Store } from '../core/store.ts';
import { RecallError } from './errors.ts';

export type DropReason = 'missing' | 'state' | 'host' | 'scope' | 'valid_from' | 'valid_until';

export const DROP_REASONS: DropReason[] = [
  'missing',
  'state',
  'host',
  'scope',
  'valid_from',
  'valid_until',
];

export interface AdmitOptions {
  /** 当前项目/会话键；global 条目不受它限制 */
  scopeKey: string | null;
  /** 本机 host 键；host='any' 的条目恒通过 */
  hostId: string;
  /** "现在"，默认 new Date() */
  now?: Date;
  /** 给了 scope 且 strictScope=true 时，非 global 条目的 scope 也必须相等 */
  scope?: MemoryScope;
  strictScope?: boolean;
  /**
   * 已判定要「借阅」的项目 scope_key（2026-11-27 加）。
   * 借阅 = 本轮 query 在别的项目里也命中了足够多条，就临时放行那个项目的**命中条目**，
   * 但不改绑定、不写库。默认不带 = 硬隔离（原有行为）。
   */
  borrowedScopes?: string[];
  /** 借阅策略；false/省略 = 不借阅 */
  borrow?: BorrowOptions | false;
  /** Q3：query 里被点名的项目 key（提到项目名/别名即挂载，不要求 >=3 命中） */
  mentionScopes?: string[];
  /** Q3：挂载取数；false = 只放行命中条，不主动去别的项目拉 state/decision */
  mount?: {
    maxPerScope?: number;
    /** 点名项目定向召回已覆盖的 id：挂载概览跳过它们，避免重复占名额 */
    excludeIds?: string[];
    /** 按来源项目覆盖挂载上限（如定向命中 >=2 时只补 4 条概览） */
    maxPerScopeByScope?: Record<string, number>;
  } | false;
  /** 借阅来源展示名（scope_key -> 项目名）；缺省用 key */
  projectNames?: Map<string, string>;
}

export interface BorrowOptions {
  /** 别的项目本轮至少命中多少条才借阅（默认 3；夹在 >=2） */
  minHits?: number;
  /** 最多借阅几个项目（默认 1；夹在 >=1） */
  maxScopes?: number;
  /** 显式点名项目最多保留几个（默认 3；夹在 1..8，不受 maxScopes 截断） */
  maxMentionScopes?: number;
}

export interface AdmitVerdict {
  ok: boolean;
  reason: DropReason | null;
  detail: string | null;
}

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
const ISO_LIKE = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2})?(\.\d+)?(Z|[+-]\d{2}:?\d{2})?$/;
const DAY_MS = 86_400_000;

/**
 * 解析时间边界。
 * @returns {ms, dateOnly} 或 null（无法解析 —— 调用方必须把它当"不放行"处理）
 */
export function parseTimeBound(raw: string | null | undefined): { ms: number; dateOnly: boolean } | null {
  if (raw === null || raw === undefined) return null;
  const s = String(raw).trim();
  if (s === '') return null;
  if (DATE_ONLY.test(s)) {
    const ms = Date.parse(s + 'T00:00:00.000Z');
    return Number.isFinite(ms) ? { ms, dateOnly: true } : null;
  }
  if (ISO_LIKE.test(s)) {
    const hasZone = /(Z|[+-]\d{2}:?\d{2})$/.test(s);
    const norm = s.replace(' ', 'T') + (hasZone ? '' : 'Z');
    const ms = Date.parse(norm);
    return Number.isFinite(ms) ? { ms, dateOnly: false } : null;
  }
  if (/^\d{10,}$/.test(s)) {
    const ms = Number(s);
    return Number.isFinite(ms) ? { ms, dateOnly: false } : null;
  }
  return null;
}

/**
 * 只看时间窗（纯函数，便于单测；不判 state/host/scope）。
 * @returns true = 在窗内。valid_from/valid_until 解析不了 -> false（不放行，见文件头说明）
 */
export function timeWindowOk(row: MemoryRow, nowMs: number): boolean {
  if (!Number.isFinite(nowMs)) throw new RecallError('admit', 'BAD_NOW', 'nowMs=' + String(nowMs));
  if (row.valid_from !== null && row.valid_from !== undefined && row.valid_from !== '') {
    const b = parseTimeBound(row.valid_from);
    if (b === null || nowMs < b.ms) return false;
  }
  if (row.valid_until !== null && row.valid_until !== undefined && row.valid_until !== '') {
    const b = parseTimeBound(row.valid_until);
    if (b === null) return false;
    const end = b.dateOnly ? b.ms + DAY_MS - 1 : b.ms;
    if (nowMs > end) return false;
  }
  return true;
}

/** 单条目准入判定（纯函数；不碰 DB） */
export function admitRow(row: MemoryRow | null | undefined, opts: AdmitOptions): AdmitVerdict {
  const deny = (reason: DropReason, detail: string): AdmitVerdict => ({ ok: false, reason, detail });
  if (!row) return deny('missing', '库里没有这条');

  if (row.state !== 'active') return deny('state', 'state=' + String(row.state));

  const host = row.host === undefined || row.host === null || row.host === '' ? 'any' : String(row.host);
  if (!(host === 'any' || host === opts.hostId)) {
    return deny('host', 'host=' + host + ' 需要 any|' + String(opts.hostId));
  }

  const borrowed =
    Array.isArray(opts.borrowedScopes) &&
    opts.borrowedScopes.length > 0 &&
    opts.borrowedScopes.includes(String(row.scope_key));
  if (row.scope !== 'global' && row.scope_key !== opts.scopeKey && !borrowed) {
    return deny(
      'scope',
      'scope=' + String(row.scope) + ' scope_key=' + String(row.scope_key) +
        ' 需要 global|' + String(opts.scopeKey),
    );
  }
  if (
    opts.strictScope === true &&
    opts.scope !== undefined &&
    row.scope !== 'global' &&
    row.scope !== opts.scope
  ) {
    return deny('scope', 'strictScope: scope=' + String(row.scope) + ' != ' + String(opts.scope));
  }

  const now = opts.now ?? new Date();
  const nowMs = now.getTime();
  if (!Number.isFinite(nowMs)) {
    throw new RecallError('admit', 'BAD_NOW', 'now 不是有效时间: ' + String(opts.now));
  }

  if (row.valid_from !== null && row.valid_from !== undefined && row.valid_from !== '') {
    const b = parseTimeBound(row.valid_from);
    if (b === null) return deny('valid_from', '无法解析 valid_from=' + row.valid_from);
    if (nowMs < b.ms) return deny('valid_from', 'valid_from=' + row.valid_from + ' 晚于 now');
  }
  if (row.valid_until !== null && row.valid_until !== undefined && row.valid_until !== '') {
    const b = parseTimeBound(row.valid_until);
    if (b === null) return deny('valid_until', '无法解析 valid_until=' + row.valid_until);
    const end = b.dateOnly ? b.ms + DAY_MS - 1 : b.ms;
    if (nowMs > end) return deny('valid_until', 'valid_until=' + row.valid_until + ' 早于 now');
  }
  return { ok: true, reason: null, detail: null };
}

export interface AdmitResult<T extends Hit> {
  hits: T[];
  dropped: Array<{ id: string; reason: DropReason; detail: string }>;
  droppedBy: Record<DropReason, number>;
  /** 库里已经查不到 id 的条数（也算 dropped.missing） */
  missing: number;
  /** 本轮实际借阅的项目 scope_key（不借阅时不出现，避免改变旧返回形状） */
  borrowed?: string[];
  /** Q3：挂载取数拉来的、原本没被四路召回的条目（调用方应在 topN 截断后追加） */
  mounted?: T[];
}

/**
 * 批量准入。保持输入顺序（融合后的 RRF 次序），不合规的进 dropped 并分类计数。
 *
 * 借阅（2026-11-27）：给了 `borrow` 时，先统计融合候选里各「别的项目」的命中条数，
 * 命中 >= minHits 的项目取 top maxScopes 临时放行。这样"提到某个项目"时它的记忆
 * 能进候选池，但**只放行本轮命中过的那些条**，且不改绑定、不写库。
 */
export function admitHits<T extends Hit>(
  store: Store,
  hits: readonly T[],
  opts: AdmitOptions,
): AdmitResult<T> {
  const droppedBy: Record<DropReason, number> = {
    missing: 0,
    state: 0,
    host: 0,
    scope: 0,
    valid_from: 0,
    valid_until: 0,
  };
  const out: T[] = [];
  const dropped: Array<{ id: string; reason: DropReason; detail: string }> = [];
  let missing = 0;

  // 先取一遍行（下面统计和判定共用，避免同一 id 查两次库）
  const rowOf = new Map<string, MemoryRow | null>();
  for (const hit of hits) {
    if (!hit || typeof hit.id !== 'string' || hit.id === '') continue;
    if (!rowOf.has(hit.id)) rowOf.set(hit.id, store.get(hit.id));
  }

  let borrowed: string[] = [];
  if (opts.borrow !== undefined && opts.borrow !== false) {
    const minHits = Math.max(2, Math.floor(opts.borrow.minHits ?? 3));
    const maxScopes = Math.max(1, Math.floor(opts.borrow.maxScopes ?? 1));
    const rawMaxMentionScopes = Math.floor(Number(opts.borrow.maxMentionScopes ?? 3));
    const maxMentionScopes = Number.isFinite(rawMaxMentionScopes)
      ? Math.max(1, Math.min(8, rawMaxMentionScopes))
      : 3;
    const mentionedKept = [
      ...new Set(
        (opts.mentionScopes ?? [])
          .map((k) => String(k).trim())
          .filter((k) => k !== '' && k !== 'global' && k !== String(opts.scopeKey ?? '')),
      ),
    ].slice(0, maxMentionScopes);
    const counts = new Map<string, number>();
    for (const row of rowOf.values()) {
      if (!row || row.state !== 'active') continue;
      if (row.scope === 'global') continue;
      const k = row.scope_key === null || row.scope_key === undefined ? '' : String(row.scope_key);
      if (k === '' || k === opts.scopeKey) continue;
      counts.set(k, (counts.get(k) ?? 0) + 1);
    }
    const byHits = [...counts.entries()]
      .filter(([, n]) => n >= minHits)
      .sort((a, b) => (b[1] !== a[1] ? b[1] - a[1] : a[0] < b[0] ? -1 : 1))
      .map(([k]) => k);
    // 显式点名与高命中借阅是两条独立预算：点名最多 maxMentionScopes 个，
    // 不会被借阅的 maxScopes 截断；高命中借阅只补点名之外的，仍按 maxScopes 截断。
    const mentionedSet = new Set(mentionedKept);
    const byHitsKept = byHits.filter((k) => !mentionedSet.has(k)).slice(0, maxScopes);
    borrowed = [...mentionedKept, ...byHitsKept];
  }
  const eff: AdmitOptions =
    borrowed.length === 0
      ? opts
      : { ...opts, borrowedScopes: [...(opts.borrowedScopes ?? []), ...borrowed] };

  // Q3：点名即挂载（DLC）。不只放行“已经召回的命中条”，而是主动去被点名项目里
  // 取 state/decision/fact/lesson（只读），让“写论文引用实验项目”能完整捞出实验现状。
  // 每项目最多 maxPerScope 条，防止 DLC 把当前项目真命中挤掉；排序 pinned 优先、状态类优先。
  const mounted: T[] = [];
  if (opts.mount !== false && borrowed.length > 0) {
    const per = Math.max(1, Math.min(12, Math.floor(opts.mount?.maxPerScope ?? 6)));
    const mountExclude = new Set((opts.mount?.excludeIds ?? []).map((id) => String(id)));
    const rank: Record<string, number> = { state: 0, decision: 1, rule: 2, fact: 3, lesson: 4 };
    const byScope = new Map<string, MemoryRow[]>();
    for (const row of store.all()) {
      const k = row.scope_key === null || row.scope_key === undefined ? '' : String(row.scope_key);
      if (!borrowed.includes(k)) continue;
      if (rowOf.has(row.id)) continue; // 四路已召回的不重复
      if (mountExclude.has(row.id)) continue; // 项目内定向召回已覆盖的不重复
      if (!admitRow(row, eff).ok) continue;
      const arr = byScope.get(k);
      if (arr) arr.push(row);
      else byScope.set(k, [row]);
    }
    for (const k of borrowed) {
      const sortedRows = (byScope.get(k) ?? [])
        .sort((a, b) => {
          const pa = Number(a.pinned ?? 0) === 1 ? 0 : 1;
          const pb = Number(b.pinned ?? 0) === 1 ? 0 : 1;
          if (pa !== pb) return pa - pb;
          const ra = rank[String(a.mutability ?? 'fact')] ?? 9;
          const rb = rank[String(b.mutability ?? 'fact')] ?? 9;
          if (ra !== rb) return ra - rb;
          return String(b.updated_at ?? '') < String(a.updated_at ?? '') ? -1 : 1;
        });
      const overrideRaw = opts.mount?.maxPerScopeByScope?.[k];
      const perForScope = typeof overrideRaw === 'number' && Number.isFinite(overrideRaw)
        ? Math.max(1, Math.min(12, Math.floor(overrideRaw)))
        : per;
      const rows = sortedRows.slice(0, perForScope);
      const projectName = opts.projectNames?.get(k) ?? k;
      for (let i = 0; i < rows.length; i++) {
        const row = rows[i] as MemoryRow;
        mounted.push({
          id: row.id,
          score: 0.0001,
          route: 'tag',
          routes: ['tag'],
          ranks: { tag: i + 1 },
          borrowedFrom: projectName,
          detail: { note: 'borrowed_mount:' + k },
        } as T);
      }
    }
  }

  const borrowedSet = new Set(borrowed);
  for (const hit of hits) {
    if (!hit || typeof hit.id !== 'string' || hit.id === '') continue;
    const row = rowOf.get(hit.id) ?? null;
    const verdict = admitRow(row, eff);
    if (verdict.ok) {
      const sourceKey = row && row.scope !== 'global' ? String(row.scope_key ?? '') : '';
      if (
        sourceKey !== '' &&
        borrowedSet.has(sourceKey) &&
        (hit.borrowedFrom === undefined || hit.borrowedFrom === null || hit.borrowedFrom === '')
      ) {
        out.push({
          ...hit,
          borrowedFrom: opts.projectNames?.get(sourceKey) ?? sourceKey,
        });
      } else {
        out.push(hit);
      }
      continue;
    }
    const reason = verdict.reason ?? 'missing';
    droppedBy[reason] += 1;
    if (reason === 'missing') missing += 1;
    dropped.push({ id: hit.id, reason, detail: verdict.detail ?? '' });
  }
  const result: AdmitResult<T> = {
    hits: out,
    dropped,
    droppedBy,
    missing,
  };
  if (borrowed.length > 0) result.borrowed = borrowed;
  if (mounted.length > 0) result.mounted = mounted;
  return result;
}
