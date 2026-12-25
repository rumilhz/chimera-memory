/**
 * src/extract/schema.ts -- extract_job / extract_candidate 的**只读校验**（不建表）
 *
 * 分工（2026-11-20 与 P0-schema owner 对齐）：
 *   DDL 由 `src/core/store.ts` 的 `ensureP0Schema(db)` 在 Store 构造时幂等执行；
 *   本文件**不写任何 CREATE/ALTER**，只负责：
 *     1. 若 store.ts 已导出 ensureP0Schema，调用它（兼容尚未升级的调用方）；
 *     2. 用 PRAGMA 校验两表 + 用到的列确实存在，列名口径漂移时**立刻硬失败**，
 *        而不是在写一半时才发现。
 *
 * 为什么列校验写死在这里：jobs/apply 的 SQL 是固定列名，DDL 是另一处维护的；
 * 两处一旦漂移（例如 payload vs payload_json），最坏情况是"提取静默没写"。
 * 这里把漂移变成立即报错，测试直接覆盖。
 */

import * as storeModule from '../core/store.ts';

/** jobs.ts 会 INSERT/UPDATE 的 extract_job 列（与 store.ts ensureP0Schema 口径一致）。 */
export const EXTRACT_JOB_COLUMNS = [
  'id',
  'session_id',
  'project_key',
  'trigger',
  'tier',
  'turn',
  'turn_from',
  'turn_to',
  'status',
  'attempts',
  'input_episodes',
  'candidates',
  'written',
  'tokens_in',
  'tokens_out',
  'cost_ms',
  'error',
  'created_at',
  'updated_at',
] as const;

/** apply.ts 会 INSERT 的 extract_candidate 列（payload 列名 = payload_json）。 */
export const EXTRACT_CANDIDATE_COLUMNS = [
  'id',
  'job_id',
  'session_id',
  'project_key',
  'target',
  'idx',
  'kind',
  'title',
  'summary',
  'body',
  'status',
  'confidence',
  'evidence',
  'payload_json',
  'created_at',
  'updated_at',
] as const;

export interface StoreSchemaLike {
  readonly database: {
    prepare(sql: string): {
      all(...params: unknown[]): unknown[];
      get(...params: unknown[]): unknown;
      run(...params: unknown[]): unknown;
    };
    exec(sql: string): unknown;
  };
}

export class ExtractSchemaError extends Error {
  readonly missing: string[];
  constructor(missing: string[]) {
    super(
      'extract schema 缺失或漂移: ' +
        missing.join(', ') +
        ' —— 需要 src/core/store.ts 的 ensureP0Schema(db) 建表（本模块不重复 DDL）',
    );
    this.name = 'ExtractSchemaError';
    this.missing = missing;
  }
}

function columnsOf(store: StoreSchemaLike, table: string): Set<string> {
  const rows = store.database.prepare(`PRAGMA table_info(${table})`).all() as { name?: unknown }[];
  const out = new Set<string>();
  for (const r of rows) {
    if (typeof r?.name === 'string') out.add(r.name);
  }
  return out;
}

function hasTable(store: StoreSchemaLike, table: string): boolean {
  const row = store.database
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(table) as { name?: unknown } | undefined;
  return typeof row?.name === 'string' && row.name === table;
}

/**
 * 幂等校验（可每进程/每 Store 调多次）。
 * - 有 store.ts 的 ensureP0Schema 就让它先把表建好（它是 DDL 的唯一 owner）；
 * - 然后校验表与列；缺失即抛 ExtractSchemaError。
 *
 * 注意：不修改 user_version，不改旧表，不删除任何东西。
 */
export function ensureExtractSchema(store: StoreSchemaLike): void {
  const maybeEnsure = (storeModule as { ensureP0Schema?: (db: unknown) => void }).ensureP0Schema;
  if (typeof maybeEnsure === 'function' && store.database) {
    // DDL owner 在 store.ts；重复调用是幂等的（IF NOT EXISTS）。
    maybeEnsure(store.database);
  }

  const missing: string[] = [];
  if (!hasTable(store, 'extract_job')) {
    missing.push('table extract_job');
  } else {
    const cols = columnsOf(store, 'extract_job');
    for (const c of EXTRACT_JOB_COLUMNS) if (!cols.has(c)) missing.push(`extract_job.${c}`);
  }
  if (!hasTable(store, 'extract_candidate')) {
    missing.push('table extract_candidate');
  } else {
    const cols = columnsOf(store, 'extract_candidate');
    for (const c of EXTRACT_CANDIDATE_COLUMNS) if (!cols.has(c)) missing.push(`extract_candidate.${c}`);
  }
  if (missing.length > 0) throw new ExtractSchemaError(missing);
}

/** 仅探测：不建表、不抛错（trigger 启动时上报能力用）。 */
export function extractSchemaReady(store: StoreSchemaLike): boolean {
  try {
    if (!hasTable(store, 'extract_job') || !hasTable(store, 'extract_candidate')) return false;
    const jobCols = columnsOf(store, 'extract_job');
    const candCols = columnsOf(store, 'extract_candidate');
    return (
      EXTRACT_JOB_COLUMNS.every((c) => jobCols.has(c)) &&
      EXTRACT_CANDIDATE_COLUMNS.every((c) => candCols.has(c))
    );
  } catch {
    return false;
  }
}
