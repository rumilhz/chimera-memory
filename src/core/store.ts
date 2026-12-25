/**
 * chimera-memory · SQLite 读写（唯一入口）
 *
 * 硬约束落地：
 *  - 永不删除，只改 state（本文件里没有任何 DELETE FROM memories）
 *  - 正文不可改写：insertRev 只新起 <id>.r<rev>.md，绝不覆盖旧文件
 *  - 所有记忆变更写 append-only 账本 _meta/ledger-memory.jsonl（JSONL，一行一事件）
 *  - FTS 里存的是【预先切好的 bigram 串】（tokenize.ts），tokenizer 用 unicode61
 *
 * 向量：mem_emb 存 Float32 小端 BLOB（已 L2 归一化，norm 记归一化之前的范数）。
 * BLOB 读写与归一化在这里（DB 唯一入口），检索（searchVector）在 indexer.ts 里明确抛 NotImplemented。
 */

import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { StatementSync } from 'node:sqlite';
import type {
  EdgeRel, EdgeRow, EmbRow, IndexEntry, LedgerEvent, MemoryMutability, MemoryRow, MemoryScope, MemoryState, RevRow, YamlValue,
} from '../types.ts';
import {
  isApplies, isEdgeRel, isMemoryKind, isMemoryLayer, isMemoryMutability, isMemoryScope, isMemoryState,
} from '../types.ts';
import {
  bigramText,
} from './tokenize.ts';
import {
  BodyError, bodyRelPath, frontmatterFromRow, normalizeRel, parseDocument, parseSections, resolveBodyPath,
  serializeDocument, sha256,
} from './body.ts';
import { getUserVersion, initDb, SCHEMA_VERSION, schemaSql } from './dbinit.ts';

export class StoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StoreError';
  }
}

export interface StoreOptions {
  /** 正文根目录，默认 = dbPath 所在目录 */
  memoryRoot?: string;
  /** 账本路径，默认 <memoryRoot>/_meta/ledger-memory.jsonl */
  ledgerPath?: string;
  /** 是否在 insert/insertRev 时同步 mem_fts，默认 true（否则要靠 reindex） */
  syncFts?: boolean;
  /** insert 时是否把正文文件也切 bigram 进 FTS，默认 true */
  indexBody?: boolean;
  /** 只读打开（--dry-run/审计）：不迁移、不建表、不写盘；库不存在会直接抛错 */
  readOnly?: boolean;
}

const LAYER_RANK: Record<string, number> = { common: 0, environment: 1, pool: 2 };

/** 写并发护栏：后台队列/面板/钩子共享同一个 SQLite 文件，必须等锁而不是立刻 SQLITE_BUSY。 */
const BUSY_TIMEOUT_MS = 5_000;

/**
 * 每个连接都必须显式设的 PRAGMA（不改 schema、不改 user_version）：
 *   - journal_mode = WAL：读写不互相阻塞（后台提取写 + 注入读可同时进行）；
 *   - busy_timeout = 5000：等锁 5s 再报错，避免瞬时并发直接失败。
 * journal_mode 是持久属性，但仍每连接确认一次；:memory: 只能是 memory，不做硬要求。
 * 返回实际生效值，供 boot 自证/测试直接断言。
 */
export function ensureSqlitePragmas(
  db: DatabaseSync,
  dbPath: string,
): { journalMode: string; busyTimeoutMs: number } {
  db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
  const read = (sql: string): Record<string, unknown> | undefined =>
    db.prepare(sql).get() as Record<string, unknown> | undefined;
  let journalMode = String(read('PRAGMA journal_mode')?.journal_mode ?? '');
  if (dbPath !== ':memory:' && journalMode.toLowerCase() !== 'wal') {
    // 文件库必须是 WAL（initDb 已设；这里再确认一次，防止连接换了默认值/被外部改回 delete）。
    db.exec('PRAGMA journal_mode = WAL');
    journalMode = String(read('PRAGMA journal_mode')?.journal_mode ?? '');
  }
  const busyRaw = read('PRAGMA busy_timeout')?.timeout;
  const busyTimeoutMs = Number(busyRaw ?? 0);
  return { journalMode, busyTimeoutMs: Number.isFinite(busyTimeoutMs) ? busyTimeoutMs : 0 };
}

/** 现在（ISO-8601 UTC，可字典序比较） */
export function nowIso(at: Date = new Date()): string {
  return at.toISOString();
}

/** mem-YYYYMMDD-slug（本地日期） */
export function makeMemoryId(slug: string, at: Date = new Date()): string {
  const y = at.getFullYear();
  const m = String(at.getMonth() + 1).padStart(2, '0');
  const d = String(at.getDate()).padStart(2, '0');
  const s = slug.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  if (s === '') throw new StoreError('makeMemoryId: slug 为空');
  return `mem-${y}${m}${d}-${s}`;
}

function toRow(r: Record<string, unknown>): MemoryRow {
  const str = (v: unknown): string => (typeof v === 'string' ? v : v === null || v === undefined ? '' : String(v));
  let domains: string[] = [];
  const raw = r.domains;
  if (typeof raw === 'string' && raw !== '') {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed)) domains = parsed.map((x) => String(x));
    } catch {
      domains = [];
    }
  }
  return {
    id: str(r.id),
    parent_id: r.parent_id === null || r.parent_id === undefined ? null : String(r.parent_id),
    kind: str(r.kind) as MemoryRow['kind'],
    scope: str(r.scope) as MemoryRow['scope'],
    scope_key: r.scope_key === null || r.scope_key === undefined ? null : String(r.scope_key),
    domains,
    layer: str(r.layer) as MemoryRow['layer'],
    state: str(r.state) as MemoryRow['state'],
    title: str(r.title),
    summary: str(r.summary),
    mutability: isMemoryMutability(r.mutability) ? r.mutability : 'fact',
    slot_key: r.slot_key === null || r.slot_key === undefined ? null : String(r.slot_key),
    observed_at: r.observed_at === null || r.observed_at === undefined ? null : String(r.observed_at),
    pinned: Number(r.pinned ?? 0) === 1 ? 1 : 0,
    body_path: r.body_path === null || r.body_path === undefined ? null : String(r.body_path),
    content_hash: r.content_hash === null || r.content_hash === undefined ? null : String(r.content_hash),
    confidence: typeof r.confidence === 'number' ? r.confidence : Number(r.confidence ?? 1),
    applies: (str(r.applies) || 'conditional') as MemoryRow['applies'],
    host: str(r.host) || 'any',
    created_at: str(r.created_at),
    updated_at: str(r.updated_at),
    valid_from: r.valid_from === null || r.valid_from === undefined ? null : String(r.valid_from),
    valid_until: r.valid_until === null || r.valid_until === undefined ? null : String(r.valid_until),
  };
}

/**
 * domains 容错：类型上是 string[]，但真实调用里有人会传 JSON 字符串（'["a","b"]'）。
 * 收到 string 时先按 JSON 解析，失败再按逗号切；解析不出来的 JSON 明确报错，
 * 绝不把一坨 JSON 文本当成单个 domain 静默吞下。
 */
export function normalizeDomains(input: unknown, id = '?'): string[] {
  if (input === undefined || input === null) return [];
  if (Array.isArray(input)) return input.map((x) => String(x)).filter((x) => x !== '');
  if (typeof input === 'string') {
    const s = input.trim();
    if (s === '') return [];
    try {
      const parsed: unknown = JSON.parse(s);
      if (Array.isArray(parsed)) return parsed.map((x) => String(x)).filter((x) => x !== '');
    } catch {
      /* 不是 JSON，往下走逗号切分 */
    }
    if (s.startsWith('[')) {
      throw new StoreError(`insert(${id}): domains 看起来是 JSON 但解析失败: ${s.slice(0, 80)}`);
    }
    return s.split(',').map((x) => x.trim()).filter((x) => x !== '');
  }
  throw new StoreError(`insert(${id}): domains 必须是 string[]（收到 ${typeof input}）`);
}

/**
 * L1 头部索引文本：标题 + 适用条件 + 摘要 + domain（BM25 权重 2.0）。
 * 不含 kind（避免把 kind 词当内容命中），不含正文（短索引要高信噪比）。
 */
export function composeHeadText(row: MemoryRow): string {
  const parts = [
    row.title ?? '',
    row.applies ? `适用：${row.applies}` : '',
    row.summary ?? '',
    (row.domains ?? []).join(' '),
  ];
  return parts.filter((p) => p.length > 0).join('\n');
}

/**
 * L1 线索索引文本：正文第六节「来源与检索线索」（BM25 权重 0.8）。
 * Spec v2 §3.1 的目标是“召回宽网 / 判官精卡”解耦：报错串、命令、路径只出现在正文第六节时，
 * A 路仍能命中；但整篇正文不进 FTS，避免稀释标题/摘要。
 */
export function composeCluesText(bodyText?: string | null): string {
  if (!bodyText) return '';
  let section6 = '';
  try {
    section6 = (parseSections(bodyText)['来源与检索线索'] ?? '').trim();
  } catch {
    section6 = '';
  }
  // 正文关键词也要能召回（Spec v2 §3.1）：整篇正文最多取前 6000 字，权重 0.8；
  // 第六节放最前，保证长正文被截断时检索线索仍在。
  const body = bodyText.length > 6000 ? bodyText.slice(0, 6000) : bodyText;
  return [section6, body].filter((p) => p.length > 0).join('\n');
}

/** 兼容旧调用方：head + clues 拼成一段（向量工具/调试用，不再写进 FTS 单列） */
export function composeIndexText(row: MemoryRow, bodyText?: string | null): string {
  const parts = [composeHeadText(row), composeCluesText(bodyText)];
  return parts.filter((p) => p.length > 0).join('\n');
}

/** 读正文纯文本（已剥 frontmatter）；文件缺失返回 null（reindex 要能活下来） */
export function readBodyTextFor(row: MemoryRow, memoryRoot: string): string | null {
  if (!row.body_path) return null;
  const abs = resolveBodyPath(memoryRoot, row.body_path);
  if (!existsSync(abs)) return null;
  const parsed = parseDocument(readFileSync(abs, 'utf8'));
  return parsed.body;
}

// ---------------------------------------------------------------- 向量编解码
/** L2 归一化；零向量明确报错（避免下游除以 0） */
export function normalizeVec(v: ArrayLike<number>): { vec: Float32Array; norm: number } {
  const n = v.length;
  if (n === 0) throw new StoreError('normalizeVec: 空向量');
  const out = new Float32Array(n);
  let sum = 0;
  for (let i = 0; i < n; i++) {
    const x = Number(v[i]);
    if (!Number.isFinite(x)) throw new StoreError(`normalizeVec: 第 ${i} 维不是有限数`);
    out[i] = x;
    sum += x * x;
  }
  const norm = Math.sqrt(sum);
  if (!(norm > 0)) throw new StoreError('normalizeVec: 零向量，无法归一化');
  for (let i = 0; i < n; i++) out[i] = out[i] / norm;
  return { vec: out, norm };
}

/** Float32 小端 BLOB（显式 DataView，不依赖平台字节序） */
export function encodeVec(vec: Float32Array): Uint8Array {
  const buf = new ArrayBuffer(vec.length * 4);
  const dv = new DataView(buf);
  for (let i = 0; i < vec.length; i++) dv.setFloat32(i * 4, vec[i], true);
  return new Uint8Array(buf);
}

export function decodeVec(bytes: Uint8Array): Float32Array {
  if (bytes.byteLength % 4 !== 0) throw new StoreError('decodeVec: BLOB 长度不是 4 的倍数');
  const copy = Uint8Array.from(bytes);
  const dv = new DataView(copy.buffer);
  const out = new Float32Array(copy.byteLength / 4);
  for (let i = 0; i < out.length; i++) out[i] = dv.getFloat32(i * 4, true);
  return out;
}

/** 余弦；两边都应是归一化向量，此实现仍做完整除法，便于未归一化数据自检 */
export function cosine(a: Float32Array, b: Float32Array): number {
  if (a.length !== b.length) throw new StoreError(`cosine: 维度不一致 ${a.length} vs ${b.length}`);
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  if (denom === 0) return 0;
  return dot / denom;
}

// ---------------------------------------------------------------- P0 schema（后台提取器）
/**
 * P0：BTW 式「每轮结束后由宿主 LLM 在独立后台会话里抽取」所需 schema。
 * 列口径 = lead 列单 ∪ docs/28 附录 A（超集：多出的列都可空或带默认，写 INSERT 时只写需要的列即可）。
 *
 * 迁移策略（为什么不在 dbinit.ts / schema.sql 里）：
 *   - user_version 归 dbinit.ts 管。这里若擅自把它 +1，下次 Store 打开时 dbinit.migrate() 会
 *     把「库比代码新」当错误拒绝打开；所以 P0 不占版本号，只做**每次打开都跑一遍、纯幂等**的 ensure。
 *   - 表/索引用 IF NOT EXISTS；列先用 PRAGMA table_info 判定，缺了才 ALTER TABLE ADD COLUMN。
 *   - 只加不删、只加不改：旧行一个字节都不动（旧表新增列对旧行是 NULL），
 *     旧 API（insert/insertRev/appendEdge/edges/revs）语义不变。
 *   - 重复调用不产生任何变更（report 为空），见 test/p0-schema-migration.mjs 的幂等与「生产库副本」用例。
 *
 * mem_edge 兼容说明：
 *   本仓库 v2 的 mem_edge 是旧形状（src/dst/rel/note/valid_from/valid_until），P0 需要
 *   (id, src_type, src_id, dst_type, dst_id, rel, weight, meta_json, created_at)。
 *   旧表已存在时**不重建**（旧数据/旧 API 优先），只 ALTER 补新列：
 *     - id 无法经 ALTER 变成 INTEGER PRIMARY KEY（SQLite 限制），补成普通 INTEGER 列：
 *       旧行用 rowid 回填，之后由 AFTER INSERT 触发器继续补 id，语义等价于 rowid 的副本；
 *     - 新旧两种边可以共存；edges() 仍只服务旧形状（src/dst 有值的行）。
 */
export interface V3SchemaReport {
  /** 迁移前备份到的文件；:memory: 或无需迁移时为 null */
  backupPath: string | null;
  addedColumns: string[];
  createdTables: string[];
  /** 旧单列 FTS 已重建（需要调用方在 Store 句柄就绪后 reindex） */
  ftsRebuildNeeded: boolean;
  notes: string[];
}

/**
 * Spec v2 §3.1 的增量迁移：只加列/表，旧行不动。
 *
 * 为什么不用 user_version 3：本仓库已有 ensureP0Schema 的“每次打开幂等 ensure”模式，
 * 生产库可能被多个进程同时打开；把迁移放在这里可以在 Store 拿到 memoryRoot 后
 * 立刻重建 FTS，且不需要在 dbinit 里反向依赖 Store。
 *
 * 备份：任何真实变更前 copy 一份 index.sqlite.bak（已存在则不覆盖，保留最早基线）。
 */
export function ensureV3Schema(db: DatabaseSync, dbPath: string): V3SchemaReport {
  const report: V3SchemaReport = {
    backupPath: null,
    addedColumns: [],
    createdTables: [],
    ftsRebuildNeeded: false,
    notes: [],
  };

  const memCols = p0Columns(db, 'memories');
  const evCols = p0Columns(db, 'memory_evidence');
  const projCols = p0Columns(db, 'projects');
  const projAdd: Array<{ name: string; decl: string }> = [];
  if (projCols.size > 0 && !projCols.has('is_container')) {
    projAdd.push({ name: 'is_container', decl: 'INTEGER NOT NULL DEFAULT 0' });
  }
  const memAdd: Array<{ name: string; decl: string }> = [];
  if (!memCols.has('mutability')) memAdd.push({ name: 'mutability', decl: "TEXT NOT NULL DEFAULT 'fact'" });
  if (!memCols.has('slot_key')) memAdd.push({ name: 'slot_key', decl: 'TEXT' });
  if (!memCols.has('observed_at')) memAdd.push({ name: 'observed_at', decl: 'TEXT' });
  if (!memCols.has('pinned')) memAdd.push({ name: 'pinned', decl: 'INTEGER NOT NULL DEFAULT 0' });
  const evAdd: Array<{ name: string; decl: string }> = [];
  if (!evCols.has('scope_key')) evAdd.push({ name: 'scope_key', decl: 'TEXT' });
  if (!evCols.has('session_id')) evAdd.push({ name: 'session_id', decl: 'TEXT' });

  const tables = ['memory_proposals', 'memory_feedback'];
  const needTables = tables.filter((t) => !p0HasObject(db, 'table', t));
  const needAlter = memAdd.length > 0 || evAdd.length > 0 || projAdd.length > 0;
  const ftsCols0 = p0Columns(db, 'mem_fts');
  const needFts = !ftsCols0.has('head_bigram') || !ftsCols0.has('clues_bigram');
  if (!needAlter && needTables.length === 0 && !needFts) return report;

  if (dbPath !== ':memory:' && existsSync(dbPath)) {
    const backup = dbPath + '.bak';
    if (!existsSync(backup)) {
      copyFileSync(dbPath, backup);
      report.backupPath = backup;
    } else {
      report.backupPath = backup;
      report.notes.push('备份已存在，保留最早基线：' + backup);
    }
  }

  db.exec('BEGIN');
  try {
    for (const c of memAdd) {
      if (!P0_IDENT.test(c.name)) throw new StoreError('ensureV3Schema: 非法列名 ' + c.name);
      db.exec(`ALTER TABLE memories ADD COLUMN ${c.name} ${c.decl}`);
      report.addedColumns.push('memories.' + c.name);
    }
    for (const c of evAdd) {
      if (!P0_IDENT.test(c.name)) throw new StoreError('ensureV3Schema: 非法列名 ' + c.name);
      db.exec(`ALTER TABLE memory_evidence ADD COLUMN ${c.name} ${c.decl}`);
      report.addedColumns.push('memory_evidence.' + c.name);
    }
    for (const c of projAdd) {
      if (!P0_IDENT.test(c.name)) throw new StoreError('ensureV3Schema: 非法列名 ' + c.name);
      db.exec(`ALTER TABLE projects ADD COLUMN ${c.name} ${c.decl}`);
      report.addedColumns.push('projects.' + c.name);
    }
    // 列补齐后再跑 schema.sql：里面的索引/新表会引用新列
    db.exec(schemaSql());
    for (const t of needTables) report.createdTables.push(t);
    const ftsCols = p0Columns(db, 'mem_fts');
    if (!ftsCols.has('head_bigram') || !ftsCols.has('clues_bigram')) {
      db.exec('DROP TABLE IF EXISTS mem_fts');
      db.exec(
        "CREATE VIRTUAL TABLE mem_fts USING fts5(mem_id UNINDEXED, head_bigram, clues_bigram, tokenize='unicode61')",
      );
      report.ftsRebuildNeeded = true;
      report.notes.push('旧 mem_fts 单列形状已替换；Store 打开后按 memories 重建');
    }
    db.exec('COMMIT');
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      /* 保留原始错误 */
    }
    throw err;
  }
  return report;
}

export interface P0SchemaReport {
  /** 本次真正执行的变更；幂等重跑时应全部为空数组 */
  createdTables: string[];
  createdIndexes: string[];
  createdTriggers: string[];
  addedColumns: string[];
  /** 本次真正执行的数据回填（例：mem_edge.id <- rowid） */
  backfilled: Array<{ target: string; rows: number }>;
  /** 现场说明（不算变更）：旧表已存在旧形状、旧表缺失所以跳过等 */
  notes: string[];
}

/** P0 专属表：缺失时创建（不删除、不覆盖已有表） */
const P0_TABLE_DDL: ReadonlyArray<{ name: string; sql: string }> = [
  {
    name: 'session_project_span',
    sql: `CREATE TABLE IF NOT EXISTS session_project_span(
  id INTEGER PRIMARY KEY,               -- 行 id（rowid 别名）；业务唯一键见下面的 UNIQUE
  session_id TEXT NOT NULL,
  project_key TEXT NOT NULL,
  start_turn INTEGER NOT NULL,          -- 从哪个 turn 起属于该项目
  end_turn INTEGER,                     -- NULL = 仍在此项目
  start_ts TEXT,
  end_ts TEXT,
  source TEXT NOT NULL DEFAULT 'binding', -- binding|auto|cwd|user|backfill
  first_episode_id INTEGER,
  last_episode_id INTEGER,
  created_at TEXT NOT NULL,
  UNIQUE(session_id, project_key, start_turn)
)`,
  },
  {
    name: 'extract_job',
    sql: `CREATE TABLE IF NOT EXISTS extract_job(
  id TEXT PRIMARY KEY,                   -- exj-*（调用方生成）
  session_id TEXT NOT NULL,
  turn INTEGER,                          -- 单轮抽取的轮号
  episode_id INTEGER,                    -- 可选：触发/合并到的 episode
  trigger TEXT,                          -- turn|idle|checkpoint|manual|backfill
  tier TEXT,                             -- host-llm（BTW 式每轮宿主 LLM；不用 L1/L2 字样）
  project_key TEXT,
  turn_from INTEGER,
  turn_to INTEGER,
  status TEXT NOT NULL DEFAULT 'queued', -- queued|running|done|error|cancelled
  attempts INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  input_episodes INTEGER,
  candidates INTEGER,
  written INTEGER,
  tokens_in INTEGER,
  tokens_out INTEGER,
  cost_ms INTEGER,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
)`,
  },
  {
    name: 'extract_candidate',
    sql: `CREATE TABLE IF NOT EXISTS extract_candidate(
  id TEXT PRIMARY KEY,                   -- exc-*（调用方生成）
  job_id TEXT NOT NULL,
  session_id TEXT,
  project_key TEXT,
  target TEXT,                           -- root|child|cover|env|global
  idx INTEGER,                           -- 同一 job 内的条目序号
  kind TEXT,
  title TEXT,
  summary TEXT,
  body TEXT,
  status TEXT NOT NULL DEFAULT 'pending', -- pending|approved|edited|rejected|applied|skipped
  confidence REAL,
  evidence TEXT,                         -- JSON [{episode_id,turn,quote,ts}]
  payload_json TEXT NOT NULL DEFAULT '{}', -- JSON：supersede/contradicts/edges/needs_project/reason...
  created_at TEXT NOT NULL,
  updated_at TEXT
)`,
  },
  {
    // 只在缺表时建；本仓库 initDb 会先按 v2 旧形状建出，此时走下面的「补新列」分支
    name: 'mem_edge',
    sql: `CREATE TABLE IF NOT EXISTS mem_edge(
  id INTEGER PRIMARY KEY,
  src TEXT, dst TEXT, rel TEXT, note TEXT, valid_from TEXT, valid_until TEXT, -- 旧形状（兼容 appendEdge/edges()）
  src_type TEXT, src_id TEXT, dst_type TEXT, dst_id TEXT,                     -- P0 新形状：mem|episode|candidate|project
  weight REAL NOT NULL DEFAULT 1.0,
  meta_json TEXT,
  created_at TEXT
)`,
  },
];

/** 旧 mem_edge 缺的 P0 列（ALTER 只能加可空列；weight 是常量默认值） */
const P0_EDGE_COLUMNS: ReadonlyArray<{ column: string; decl: string }> = [
  { column: 'id', decl: 'INTEGER' },
  { column: 'src_type', decl: 'TEXT' },
  { column: 'src_id', decl: 'TEXT' },
  { column: 'dst_type', decl: 'TEXT' },
  { column: 'dst_id', decl: 'TEXT' },
  { column: 'weight', decl: 'REAL DEFAULT 1.0' },
  { column: 'meta_json', decl: 'TEXT' },
  { column: 'created_at', decl: 'TEXT' },
];

/** 索引：缺表/缺列时跳过并记 note，绝不因为旧库形状不同把 Store 打开打挂 */
const P0_INDEX_DDL: ReadonlyArray<{ name: string; table: string; columns: readonly string[]; sql: string }> = [
  { name: 'idx_span_session', table: 'session_project_span', columns: ['session_id', 'start_turn'], sql: 'CREATE INDEX IF NOT EXISTS idx_span_session ON session_project_span(session_id, start_turn)' },
  { name: 'idx_span_project', table: 'session_project_span', columns: ['project_key', 'start_turn'], sql: 'CREATE INDEX IF NOT EXISTS idx_span_project ON session_project_span(project_key, start_turn)' },
  { name: 'idx_span_open', table: 'session_project_span', columns: ['session_id', 'end_turn'], sql: 'CREATE INDEX IF NOT EXISTS idx_span_open ON session_project_span(session_id, end_turn)' },
  { name: 'idx_extract_job_status', table: 'extract_job', columns: ['status', 'created_at'], sql: 'CREATE INDEX IF NOT EXISTS idx_extract_job_status ON extract_job(status, created_at)' },
  { name: 'idx_extract_job_session', table: 'extract_job', columns: ['session_id', 'turn'], sql: 'CREATE INDEX IF NOT EXISTS idx_extract_job_session ON extract_job(session_id, turn)' },
  { name: 'idx_extract_job_window', table: 'extract_job', columns: ['session_id', 'turn_to'], sql: 'CREATE INDEX IF NOT EXISTS idx_extract_job_window ON extract_job(session_id, turn_to)' },
  { name: 'idx_extract_cand_status', table: 'extract_candidate', columns: ['status', 'created_at'], sql: 'CREATE INDEX IF NOT EXISTS idx_extract_cand_status ON extract_candidate(status, created_at)' },
  { name: 'idx_extract_cand_job', table: 'extract_candidate', columns: ['job_id', 'idx'], sql: 'CREATE INDEX IF NOT EXISTS idx_extract_cand_job ON extract_candidate(job_id, idx)' },
  { name: 'idx_extract_cand_session', table: 'extract_candidate', columns: ['session_id', 'created_at'], sql: 'CREATE INDEX IF NOT EXISTS idx_extract_cand_session ON extract_candidate(session_id, created_at)' },
  { name: 'idx_evidence_episode', table: 'memory_evidence', columns: ['episode_id'], sql: 'CREATE INDEX IF NOT EXISTS idx_evidence_episode ON memory_evidence(episode_id)' },
  // 旧 mem_edge 补完新列后才能建；先回填/触发器、后建索引（顺序在 ensureP0Schema 里保证）
  { name: 'idx_edge_id', table: 'mem_edge', columns: ['id'], sql: 'CREATE UNIQUE INDEX IF NOT EXISTS idx_edge_id ON mem_edge(id)' },
  { name: 'idx_edge_generic_src', table: 'mem_edge', columns: ['src_type', 'src_id', 'rel'], sql: 'CREATE INDEX IF NOT EXISTS idx_edge_generic_src ON mem_edge(src_type, src_id, rel)' },
  { name: 'idx_edge_generic_dst', table: 'mem_edge', columns: ['dst_type', 'dst_id', 'rel'], sql: 'CREATE INDEX IF NOT EXISTS idx_edge_generic_dst ON mem_edge(dst_type, dst_id, rel)' },
];

const P0_IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;

function p0HasObject(db: DatabaseSync, type: 'table' | 'index' | 'trigger', name: string): boolean {
  const row = db.prepare('SELECT 1 AS found FROM sqlite_master WHERE type = ? AND name = ?').get(type, name);
  return row !== undefined;
}

function p0Columns(db: DatabaseSync, table: string): Set<string> {
  if (!P0_IDENT.test(table)) throw new StoreError(`ensureP0Schema: 非法表名 ${table}`);
  const rows = db.prepare('SELECT name FROM pragma_table_info(?)').all(table) as Array<{ name?: unknown }>;
  return new Set(rows.map((r) => String(r.name)));
}

/** node:sqlite 的 isTransaction 在旧 @types/node 里可能还没声明，做兼容读取 */
function p0InTransaction(db: DatabaseSync): boolean {
  return (db as unknown as { isTransaction?: boolean }).isTransaction === true;
}

/** 同进程同一 DB 句柄只真正跑一遍 ensure（extract 侧每次 enqueue 都会调，避免重复 PRAGMA） */
const P0_ENSURED = new WeakSet<DatabaseSync>();

function emptyP0Report(): P0SchemaReport {
  return { createdTables: [], createdIndexes: [], createdTriggers: [], addedColumns: [], backfilled: [], notes: [] };
}

/** 证据唯一性对象（库级，名字固定；测试/诊断按名字查 sqlite_master） */
export const EVIDENCE_UNIQUE_INDEX = 'idx_evidence_memory_episode';
export const EVIDENCE_UNIQUE_TRIGGER = 'trg_evidence_unique_pair';

/** (memory_id, episode_id) 重复组数；表缺失/查询失败返回 null（不阻断打开）。 */
function evidenceDuplicateGroups(db: DatabaseSync): number | null {
  try {
    const row = db
      .prepare(
        `SELECT COUNT(*) AS c FROM (
           SELECT 1 AS x FROM memory_evidence
            GROUP BY memory_id, episode_id
           HAVING COUNT(*) > 1
         )`,
      )
      .get() as { c?: unknown } | undefined;
    const n = Number(row?.c ?? 0);
    return Number.isFinite(n) ? n : null;
  } catch {
    return null;
  }
}

/**
 * 证据链唯一护栏：(memory_id, episode_id) 只允许一行。
 *
 * 为什么不是只加 UNIQUE 索引：
 *   memory_evidence 的原 PK 是 (memory_id, episode_id, kind)，旧库可能已经存在
 *   「同记忆同 episode、kind 不同」的重复行。**不删旧行**是硬约束，所以：
 *     1) 先建 BEFORE INSERT 触发器（RAISE(IGNORE)）：从本次打开起，任何重复对直接忽略；
 *        旧库即使有历史重复也能安全升级（不抛、不改旧数据）。
 *     2) 数据干净时再建 UNIQUE 索引：让「唯一」成为 schema 级约束（新库/干净旧库）。
 *        有历史重复则不建索引、只记 note —— 保留证据，绝不为了建索引删行。
 */
function ensureEvidenceUnique(db: DatabaseSync, report: P0SchemaReport): void {
  if (!p0HasObject(db, 'table', 'memory_evidence')) {
    report.notes.push('memory_evidence 不存在：跳过 (memory_id, episode_id) 唯一性迁移');
    return;
  }
  const cols = p0Columns(db, 'memory_evidence');
  if (!cols.has('memory_id') || !cols.has('episode_id')) {
    report.notes.push('memory_evidence 缺 memory_id/episode_id 列：跳过唯一性迁移');
    return;
  }
  if (!p0HasObject(db, 'trigger', EVIDENCE_UNIQUE_TRIGGER)) {
    db.exec(`CREATE TRIGGER IF NOT EXISTS ${EVIDENCE_UNIQUE_TRIGGER}
BEFORE INSERT ON memory_evidence
WHEN EXISTS (
  SELECT 1 FROM memory_evidence
   WHERE memory_id = NEW.memory_id AND episode_id = NEW.episode_id
)
BEGIN
  SELECT RAISE(IGNORE);
END`);
    report.createdTriggers.push(EVIDENCE_UNIQUE_TRIGGER);
  }
  if (p0HasObject(db, 'index', EVIDENCE_UNIQUE_INDEX)) return;
  const dupGroups = evidenceDuplicateGroups(db);
  if (dupGroups === null) {
    report.notes.push('memory_evidence 重复检查失败：本次不建唯一索引（触发器仍阻止新增重复）');
    return;
  }
  if (dupGroups > 0) {
    report.notes.push(
      `memory_evidence 有 ${dupGroups} 组 (memory_id, episode_id) 历史重复：保留旧行、不建唯一索引，由触发器阻止新增重复`,
    );
    return;
  }
  db.exec(
    `CREATE UNIQUE INDEX IF NOT EXISTS ${EVIDENCE_UNIQUE_INDEX} ON memory_evidence(memory_id, episode_id)`,
  );
  report.createdIndexes.push(EVIDENCE_UNIQUE_INDEX);
}

/**
 * 幂等应用 P0 schema。Store 构造时自动调用；也可被 extract 模块/工具箱直接调用。
 * 同一 db 句柄首次调用真正执行迁移，之后直接返回空报告（变更已全部落地）。
 * 注意：内部自带事务；若调用方已开事务则沿用调用方事务（不嵌套 BEGIN）。
 */
export function ensureP0Schema(db: DatabaseSync): P0SchemaReport {
  if (P0_ENSURED.has(db)) return emptyP0Report();
  const report: P0SchemaReport = emptyP0Report();
  const ownTransaction = !p0InTransaction(db);
  if (ownTransaction) db.exec('BEGIN');
  try {
    // ---- 1) P0 专属表：只建缺失的
    for (const t of P0_TABLE_DDL) {
      if (p0HasObject(db, 'table', t.name)) continue;
      db.exec(t.sql);
      report.createdTables.push(t.name);
    }

    // ---- 2) mem_edge：旧形状已存在时补新列（不重建、不删除；旧行原样）
    if (!p0HasObject(db, 'table', 'mem_edge')) {
      report.notes.push('mem_edge 不存在且未被创建（不应发生）');
    } else {
      const edgeCols = p0Columns(db, 'mem_edge');
      if (!edgeCols.has('src_type')) {
        report.notes.push('mem_edge 是 v2 旧形状：只补 P0 新列，不重建、不删除旧行');
      }
      for (const c of P0_EDGE_COLUMNS) {
        if (edgeCols.has(c.column)) continue;
        db.exec(`ALTER TABLE mem_edge ADD COLUMN ${c.column} ${c.decl}`);
        edgeCols.add(c.column);
        report.addedColumns.push(`mem_edge.${c.column}`);
      }
      if (edgeCols.has('id')) {
        // 旧行 id 用 rowid 回填；之后由触发器接管（新形状写入不传 id 也有值）
        const upd = db.prepare('UPDATE mem_edge SET id = rowid WHERE id IS NULL').run();
        const rows = Number(upd.changes ?? 0);
        if (rows > 0) report.backfilled.push({ target: 'mem_edge.id', rows });
        if (!p0HasObject(db, 'trigger', 'trg_mem_edge_id')) {
          db.exec(`CREATE TRIGGER IF NOT EXISTS trg_mem_edge_id
AFTER INSERT ON mem_edge
WHEN NEW.id IS NULL
BEGIN
  UPDATE mem_edge SET id = NEW.rowid WHERE rowid = NEW.rowid;
END`);
          report.createdTriggers.push('trg_mem_edge_id');
        }
      }
    }

    // ---- 3) 旧表 mem_rev 加审计列（旧行 NULL，不猜 actor）
    if (!p0HasObject(db, 'table', 'mem_rev')) {
      report.notes.push('mem_rev 不存在：跳过 actor/actor_type（应先用 initDb 建 v2 schema）');
    } else {
      const revCols = p0Columns(db, 'mem_rev');
      for (const c of [{ column: 'actor', decl: 'TEXT' }, { column: 'actor_type', decl: 'TEXT' }]) {
        if (revCols.has(c.column)) continue;
        db.exec(`ALTER TABLE mem_rev ADD COLUMN ${c.column} ${c.decl}`);
        report.addedColumns.push(`mem_rev.${c.column}`);
      }
    }

    // ---- 4) 索引：缺表/缺列跳过并记录（旧库形状不同也能安全打开）
    for (const ix of P0_INDEX_DDL) {
      if (p0HasObject(db, 'index', ix.name)) continue;
      if (!p0HasObject(db, 'table', ix.table)) {
        report.notes.push(`跳过索引 ${ix.name}：表 ${ix.table} 不存在`);
        continue;
      }
      const cols = p0Columns(db, ix.table);
      const missing = ix.columns.filter((c) => !cols.has(c));
      if (missing.length > 0) {
        report.notes.push(`跳过索引 ${ix.name}：表 ${ix.table} 缺列 ${missing.join(',')}`);
        continue;
      }
      db.exec(ix.sql);
      report.createdIndexes.push(ix.name);
    }

    // ---- 5) memory_evidence：(memory_id, episode_id) 唯一（不删旧行）
    ensureEvidenceUnique(db, report);

    if (ownTransaction) db.exec('COMMIT');
  } catch (err) {
    if (ownTransaction) {
      try {
        db.exec('ROLLBACK');
      } catch {
        /* 回滚失败不掩盖原始错误 */
      }
    }
    throw err;
  }
  P0_ENSURED.add(db);
  return report;
}

// ---------------------------------------------------------------- Store
export class Store {
  readonly dbPath: string;
  readonly memoryRoot: string;
  readonly ledgerPath: string;
  /** 本次打开时 P0 迁移实际做了什么（幂等重开时全空；boot 自证/诊断用） */
  readonly p0SchemaReport: P0SchemaReport;
  /** 本次打开时 Spec v2 §3.1 迁移实际做了什么（备份/加列/FTS 重建） */
  readonly v3SchemaReport: V3SchemaReport;
  /** 本连接实际生效的写入护栏（WAL / busy_timeout；boot 自证与测试直接断言） */
  readonly pragmaState: { journalMode: string; busyTimeoutMs: number };
  private readonly db: DatabaseSync;
  private readonly syncFts: boolean;
  private readonly indexBody: boolean;
  private readonly stmts = new Map<string, StatementSync>();

  constructor(dbPath: string, opts: StoreOptions = {}) {
    if (typeof dbPath !== 'string' || dbPath === '') throw new StoreError('openStore: dbPath 不能为空');
    this.dbPath = dbPath;
    this.memoryRoot = opts.memoryRoot ?? (dbPath === ':memory:' ? process.cwd() : dirname(resolve(dbPath)));
    this.ledgerPath = opts.ledgerPath ?? join(this.memoryRoot, '_meta', 'ledger-memory.jsonl');
    this.syncFts = opts.syncFts ?? true;
    this.indexBody = opts.indexBody ?? true;
    const db = initDb(dbPath, { readOnly: opts.readOnly === true });
    try {
      if (opts.readOnly === true) {
        // 只读：不跑任何 ensure/migrate，也不改 journal_mode/WAL（会写盘）。
        this.pragmaState = { journalMode: '', busyTimeoutMs: 5000 };
        this.p0SchemaReport = { createdTables: [], createdIndexes: [], createdTriggers: [], addedColumns: [], backfilled: [], notes: ['readOnly'] };
        this.v3SchemaReport = { backupPath: null, addedColumns: [], createdTables: [], ftsRebuildNeeded: false, notes: ['readOnly'] };
      } else {
        // 写并发护栏：WAL + busy_timeout（每连接显式设一次，结果留给 boot/测试断言）
        this.pragmaState = ensureSqlitePragmas(db, dbPath);
        // P0 schema（后台提取器）：幂等，只加不删；失败则不放出一个半初始化的 Store
        this.p0SchemaReport = ensureP0Schema(db);
        // Spec v2 §3.1：memories/memory_evidence 新列 + proposals/feedback + FTS 分栏
        this.v3SchemaReport = ensureV3Schema(db, dbPath);
      }
    } catch (err) {
      try {
        db.close();
      } catch {
        /* 关闭失败不掩盖原始错误 */
      }
      throw err;
    }
    this.db = db;
    if (this.v3SchemaReport.ftsRebuildNeeded) {
      // FTS 旧形状已替换：这里已经有 memoryRoot，按 memories 全量重建（失败则关闭并抛出）
      try {
        this.rebuildFtsV3();
      } catch (err) {
        try {
          db.close();
        } catch {
          /* 保留原始错误 */
        }
        throw err;
      }
    }
  }

  /** 数据库句柄（indexer/观测只读用途；写入请走 Store 方法） */
  get database(): DatabaseSync {
    return this.db;
  }

  get schemaVersion(): number {
    return getUserVersion(this.db);
  }

  close(): void {
    this.stmts.clear();
    this.db.close();
  }

  private p(sql: string): StatementSync {
    let s = this.stmts.get(sql);
    if (!s) {
      s = this.db.prepare(sql);
      this.stmts.set(sql, s);
    }
    return s;
  }

  // ------------------------------------------------------------ 账本
  /** 硬约束 3：所有记忆变更写 append-only 账本。只 append，永不改写。 */
  appendLedger(ev: LedgerEvent): void {
    mkdirSync(dirname(this.ledgerPath), { recursive: true });
    appendFileSync(this.ledgerPath, JSON.stringify(ev) + '\n', 'utf8');
  }

  /** 读账本（审计/报表用）；坏行直接抛，不静默跳过 */
  readLedger(): LedgerEvent[] {
    if (!existsSync(this.ledgerPath)) return [];
    const text = readFileSync(this.ledgerPath, 'utf8');
    const out: LedgerEvent[] = [];
    const lines = text.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (line === '') continue;
      try {
        out.push(JSON.parse(line) as LedgerEvent);
      } catch {
        throw new StoreError(`账本第 ${i + 1} 行不是合法 JSON: ${line.slice(0, 120)}`);
      }
    }
    return out;
  }

  // ------------------------------------------------------------ 写
  /**
   * 插入一条记忆。冲突即报错（不可覆盖：改动走 insertRev / updateState）。
   * 同时：写 FTS（bigram_text）、写 mem_rev rev=1、写账本。
   * audit（可选，P0）：把 mem_rev.actor/actor_type 记下来源（例：extractor/host-llm）；
   * 不传则两列为 NULL，旧调用方行为不变。
   */
  insert(m: MemoryRow, audit: { actor?: string | null; actorType?: string | null } = {}): void {
    if (!m || typeof m.id !== 'string' || m.id === '') throw new StoreError('insert: 缺少 id');
    if (typeof m.title !== 'string' || m.title === '') throw new StoreError(`insert(${m.id}): 缺少 title`);
    if (typeof m.summary !== 'string') throw new StoreError(`insert(${m.id}): summary 必须是字符串`);
    if (!isMemoryKind(m.kind)) throw new StoreError(`insert(${m.id}): 非法 kind ${String(m.kind)}`);
    if (!isMemoryScope(m.scope)) throw new StoreError(`insert(${m.id}): 非法 scope ${String(m.scope)}`);
    if (!isMemoryLayer(m.layer)) throw new StoreError(`insert(${m.id}): 非法 layer ${String(m.layer)}`);
    if (!isMemoryState(m.state)) throw new StoreError(`insert(${m.id}): 非法 state ${String(m.state)}`);
    if (!isApplies(m.applies)) throw new StoreError(`insert(${m.id}): 非法 applies ${String(m.applies)}`);
    const mutability: MemoryMutability = m.mutability === undefined ? 'fact' : m.mutability;
    if (!isMemoryMutability(mutability)) throw new StoreError(`insert(${m.id}): 非法 mutability ${String(mutability)}`);
    if (this.get(m.id)) {
      throw new StoreError(`insert: ${m.id} 已存在（不覆盖；改动请用 insertRev / updateState）`);
    }

    const ts = nowIso();
    const created = m.created_at || ts;
    const updated = m.updated_at || created;
    // 容错：调用方可能误传 JSON 字符串（见 normalizeDomains 注释）
    const row: MemoryRow = { ...m, domains: normalizeDomains(m.domains, m.id) };
    const domainsJson = JSON.stringify(row.domains);

    this.p(
      `INSERT INTO memories(
         id, parent_id, kind, scope, scope_key, domains, layer, state, title, summary,
         mutability, slot_key, observed_at, pinned,
         body_path, content_hash, confidence, applies, host, created_at, updated_at, valid_from, valid_until
       ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(
      m.id,
      m.parent_id ?? null,
      m.kind,
      m.scope,
      m.scope_key ?? null,
      domainsJson,
      m.layer,
      m.state,
      m.title,
      m.summary,
      mutability,
      m.slot_key ?? null,
      m.observed_at ?? null,
      m.pinned ?? 0,
      m.body_path ?? null,
      m.content_hash ?? null,
      Number.isFinite(m.confidence) ? m.confidence : 1.0,
      m.applies,
      row.host || 'any',
      created,
      updated,
      row.valid_from ?? null,
      row.valid_until ?? null,
    );

    if (this.syncFts) {
      const bodyText = this.indexBody ? readBodyTextFor(row, this.memoryRoot) : null;
      this.upsertFts(row.id, composeHeadText(row), composeCluesText(bodyText));
    }

    this.p(
      'INSERT INTO mem_rev(mem_id, rev, ts, why, body_path, content_hash, actor, actor_type) VALUES (?,?,?,?,?,?,?,?)',
    ).run(
      m.id,
      1,
      created,
      'create',
      m.body_path ?? null,
      m.content_hash ?? null,
      audit.actor ?? null,
      audit.actorType ?? null,
    );

    this.appendLedger({
      ev: 'insert',
      ts: created,
      id: m.id,
      state: m.state,
      layer: m.layer,
      scope: m.scope,
    });
  }

  /**
   * 写一条证据（唯一入口，INSERT OR IGNORE；同一 (memory_id, episode_id) 只保留一行）。
   * - 返回 changes：0 表示该对已存在（或被唯一触发器忽略），1 表示新写；
   * - **永不删除**旧证据行；旧库历史重复由 ensureP0Schema 的触发器兜底。
   */
  insertEvidence(
    memoryId: string,
    episodeId: number,
    quote: string,
    kind = 'quote',
    ts: string = nowIso(),
    opts: { scopeKey?: string | null; sessionId?: string | null } = {},
  ): number {
    if (typeof memoryId !== 'string' || memoryId === '') {
      throw new StoreError('insertEvidence: memoryId 不能为空');
    }
    const ep = Number(episodeId);
    if (!Number.isInteger(ep) || ep <= 0) {
      throw new StoreError(`insertEvidence(${memoryId}): episode_id 必须是正整数（收到 ${String(episodeId)}）`);
    }
    if (typeof kind !== 'string' || kind === '') throw new StoreError('insertEvidence: kind 不能为空');
    const result = this.p(
      'INSERT OR IGNORE INTO memory_evidence(memory_id, episode_id, quote, kind, scope_key, session_id, ts) VALUES (?,?,?,?,?,?,?)',
    ).run(
      memoryId,
      ep,
      quote ?? null,
      kind,
      opts.scopeKey ?? null,
      opts.sessionId ?? null,
      ts,
    ) as { changes?: number | bigint } | undefined;
    return Number(result?.changes ?? 0) || 0;
  }

  /** 只改 state（硬约束 2：永不删除）；写账本 */
  updateState(id: string, state: string, why: string): void {
    if (!isMemoryState(state)) throw new StoreError(`updateState: 非法 state ${String(state)}`);
    if (typeof why !== 'string' || why.trim() === '') {
      throw new StoreError('updateState: why 不能为空（账本要能解释每次状态变更）');
    }
    const row = this.get(id);
    if (!row) throw new StoreError(`updateState: 不存在 ${id}`);
    if (row.state === state) return; // 幂等：同状态不产生账本噪声
    const ts = nowIso();
    this.p('UPDATE memories SET state = ?, updated_at = ? WHERE id = ?').run(state, ts, id);
    this.appendLedger({ ev: 'state', ts, id, from: row.state, to: state, why });
  }

  /**
   * 改元数据（title/summary/kind/scope/scope_key/domains/layer/applies/host/confidence）。
   * - 不改 state（走 updateState）、不改正文（走 insertRev）。
   * - 写一条账本 meta 事件（逐字段 from/to）+ 追加一条 mem_rev（只记账，不落新正文）。
   * - 为什么需要：以前 layer 这类改动只能 supersede 换 id，历史会断成两条；
   *   现在同一个 id 有连续时间线，历史工具可以按时间回放。
   */
  updateMeta(
    id: string,
    patch: Partial<
      Pick<
        MemoryRow,
        | 'parent_id'
        | 'title'
        | 'summary'
        | 'kind'
        | 'scope'
        | 'scope_key'
        | 'domains'
        | 'layer'
        | 'applies'
        | 'host'
        | 'confidence'
        | 'mutability'
        | 'slot_key'
        | 'observed_at'
        | 'pinned'
      >
    >,
    why: string,
    opts?: { skipRev?: boolean },
  ): string[] {
    if (typeof why !== 'string' || why.trim() === '') {
      throw new StoreError('updateMeta: why 不能为空（账本要能解释每次改动）');
    }
    const row = this.get(id);
    if (!row) throw new StoreError(`updateMeta: 不存在 ${id}`);
    if (!patch || typeof patch !== 'object') return [];

    const fields = new Set([
      'parent_id', 'title', 'summary', 'kind', 'scope', 'scope_key', 'domains', 'layer', 'applies', 'host', 'confidence',
      'mutability', 'slot_key', 'observed_at', 'pinned',
    ]);
    const changes: Record<string, { from: unknown; to: unknown }> = {};
    const sets: string[] = [];
    const values: (string | number | null)[] = [];

    for (const [k, v] of Object.entries(patch)) {
      if (!fields.has(k)) throw new StoreError('updateMeta: 未知字段 ' + k);
      let next: string | number | null;
      if (k === 'parent_id') {
        if (v !== null && typeof v !== 'string') throw new StoreError('updateMeta: parent_id 必须是 string|null');
        if (typeof v === 'string' && v !== '' && !this.get(v)) {
          throw new StoreError('updateMeta: parent 不存在 ' + v);
        }
        next = typeof v === 'string' && v === '' ? null : v;
      } else if (k === 'title') {
        if (typeof v !== 'string' || v.trim() === '') throw new StoreError('updateMeta: title 不能为空');
        next = v;
      } else if (k === 'summary') {
        if (typeof v !== 'string') throw new StoreError('updateMeta: summary 必须是字符串');
        next = v.slice(0, 80);
      } else if (k === 'kind') {
        if (!isMemoryKind(v)) throw new StoreError('updateMeta: 非法 kind ' + String(v));
        next = v;
      } else if (k === 'scope') {
        if (!isMemoryScope(v)) throw new StoreError('updateMeta: 非法 scope ' + String(v));
        next = v;
      } else if (k === 'scope_key') {
        if (v !== null && typeof v !== 'string') throw new StoreError('updateMeta: scope_key 必须是 string|null');
        next = v;
      } else if (k === 'domains') {
        next = JSON.stringify(normalizeDomains(v, id));
      } else if (k === 'layer') {
        if (!isMemoryLayer(v)) throw new StoreError('updateMeta: 非法 layer ' + String(v));
        next = v;
      } else if (k === 'applies') {
        if (!isApplies(v)) throw new StoreError('updateMeta: 非法 applies ' + String(v));
        next = v;
      } else if (k === 'host') {
        if (typeof v !== 'string' || v.trim() === '') throw new StoreError('updateMeta: host 不能为空');
        next = v;
      } else if (k === 'mutability') {
        if (!isMemoryMutability(v)) throw new StoreError('updateMeta: 非法 mutability ' + String(v));
        next = v;
      } else if (k === 'slot_key' || k === 'observed_at') {
        if (v !== null && typeof v !== 'string') throw new StoreError(`updateMeta: ${k} 必须是 string|null`);
        next = v;
      } else if (k === 'pinned') {
        if (v !== 0 && v !== 1) throw new StoreError('updateMeta: pinned 只能是 0|1');
        next = v;
      } else {
        if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 1) {
          throw new StoreError('updateMeta: confidence 必须是 0..1 的有限数');
        }
        next = v;
      }

      const oldVal = (row as unknown as Record<string, unknown>)[k];
      const oldCmp = Array.isArray(oldVal) ? JSON.stringify(oldVal) : oldVal;
      if (JSON.stringify(oldCmp) === JSON.stringify(next)) continue;
      changes[k] = { from: oldVal, to: k === 'domains' ? JSON.parse(String(next)) : next };
      sets.push(k + ' = ?');
      values.push(next);
    }

    if (sets.length === 0) return [];
    const ts = nowIso();
    this.p('UPDATE memories SET ' + sets.join(', ') + ', updated_at = ? WHERE id = ?').run(...values, ts, id);
    this.appendLedger({ ev: 'meta', ts, id, actor: 'agent', fields: changes, why });
    // 记一条 revision（不写新正文）：让 mem_rev 的时间线也包含这次元数据变更；
    // 调用方紧接着会自己 insertRev（带正文）时传 skipRev，避免一次更新产生 +2 个 rev。
    if (!opts || opts.skipRev !== true) this.insertRev(id, why, { writeFile: false });
    return Object.keys(changes);
  }

  /**
   * 起一个新 revision。返回新 revision 号（从 2 开始：rev 1 是 insert 时的初版）。
   * - 带 body 时：写 <id>.r<rev>.md（旧文件绝不改写），并把 memories.body_path/content_hash 指到新版
   * - 不带 body 时：只记一条 revision（例如仅元数据变更），body_path/hash 不变
   */
  insertRev(
    memId: string,
    why: string,
    opts: {
      body?: string;
      frontmatter?: Record<string, YamlValue>;
      /** 正文子目录（相对 memoryRoot），默认沿用当前 body_path 的目录 */
      subdir?: string;
      ts?: string;
      /** false 时只记账不落盘（极少用） */
      writeFile?: boolean;
      /** P0 审计：写入 mem_rev.actor（例：'extractor'）；不传为 NULL */
      actor?: string | null;
      /** P0 审计：写入 mem_rev.actor_type（例：'host-llm'|'user'|'system'）；不传为 NULL */
      actorType?: string | null;
    } = {},
  ): number {
    const row = this.get(memId);
    if (!row) throw new StoreError(`insertRev: 不存在 ${memId}`);
    if (typeof why !== 'string' || why.trim() === '') {
      throw new StoreError('insertRev: why 不能为空（账本要能解释每次改动）');
    }
    const ts = opts.ts ?? nowIso();
    const maxRow = this.p('SELECT MAX(rev) AS m FROM mem_rev WHERE mem_id = ?').get(memId) as
      | { m?: number | null }
      | undefined;
    const prevMax = typeof maxRow?.m === 'number' ? maxRow.m : 0;
    const rev = prevMax + 1;

    let bodyPath = row.body_path;
    let contentHash = row.content_hash;

    if (opts.body !== undefined && opts.writeFile !== false) {
      const subdir = opts.subdir ?? (row.body_path ? dirname(row.body_path.split('/').join('/')).replace(/^\\.$/, '') : '');
      const rel = bodyRelPath(memId, rev, subdir === '.' ? '' : subdir);
      const abs = resolveBodyPath(this.memoryRoot, rel);
      if (existsSync(abs)) {
        throw new StoreError(`insertRev: revision 文件已存在，拒绝覆盖: ${abs}`);
      }
      const fm = opts.frontmatter ?? frontmatterFromRow({ ...row, updated_at: ts });
      const content = serializeDocument(fm, opts.body);
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, content, 'utf8');
      bodyPath = normalizeRel(relative(this.memoryRoot, abs));
      contentHash = sha256(content);
      this.p('UPDATE memories SET body_path = ?, content_hash = ?, updated_at = ? WHERE id = ?').run(
        bodyPath,
        contentHash,
        ts,
        memId,
      );
      if (this.syncFts) {
        const newRow: MemoryRow = { ...row, body_path: bodyPath, content_hash: contentHash, updated_at: ts };
        this.upsertFts(memId, composeHeadText(newRow), composeCluesText(opts.body));
      }
    } else {
      this.p('UPDATE memories SET updated_at = ? WHERE id = ?').run(ts, memId);
    }

    this.p(
      'INSERT INTO mem_rev(mem_id, rev, ts, why, body_path, content_hash, actor, actor_type) VALUES (?,?,?,?,?,?,?,?)',
    ).run(
      memId,
      rev,
      ts,
      why,
      bodyPath ?? null,
      contentHash ?? null,
      opts.actor ?? null,
      opts.actorType ?? null,
    );

    this.appendLedger({
      ev: 'revision',
      ts,
      id: memId,
      rev,
      why,
      body_path: bodyPath ?? null,
      content_hash: contentHash ?? null,
    });
    return rev;
  }

  /** 追加一条边（append-only 的图记录）。rel 必须在契约枚举内。 */
  appendEdge(
    src: string,
    dst: string,
    rel: string,
    note?: string,
    validFrom?: string,
    validUntil?: string,
  ): void {
    if (!isEdgeRel(rel)) throw new StoreError(`appendEdge: 非法 rel ${String(rel)}`);
    if (!src || !dst) throw new StoreError('appendEdge: src/dst 不能为空');
    if (!this.get(src)) throw new StoreError(`appendEdge: src 不存在 ${src}`);
    this.p(
      'INSERT INTO mem_edge(src, dst, rel, note, valid_from, valid_until) VALUES (?,?,?,?,?,?)',
    ).run(src, dst, rel, note ?? null, validFrom ?? null, validUntil ?? null);
    this.appendLedger({ ev: 'edge', ts: nowIso(), src, dst, rel: rel as EdgeRel, note });
  }

  /** 写向量（Float32 小端 BLOB + 归一化 + norm 列） */
  insertVector(id: string, vec: ArrayLike<number>, model: string): { dim: number; norm: number } {
    if (!this.get(id)) throw new StoreError(`insertVector: 不存在 ${id}`);
    const { vec: unit, norm } = normalizeVec(vec);
    this.p('INSERT OR REPLACE INTO mem_emb(id, model, dim, vec, norm) VALUES (?,?,?,?,?)').run(
      id,
      model,
      unit.length,
      encodeVec(unit),
      norm,
    );
    this.appendLedger({ ev: 'embed', ts: nowIso(), id, model, dim: unit.length });
    return { dim: unit.length, norm };
  }

  // ------------------------------------------------------------ 读
  get(id: string): MemoryRow | null {
    const r = this.p('SELECT * FROM memories WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return r ? toRow(r) : null;
  }

  children(pid: string): MemoryRow[] {
    const rows = this.p('SELECT * FROM memories WHERE parent_id = ? ORDER BY created_at ASC, id ASC').all(
      pid,
    ) as Record<string, unknown>[];
    return rows.map(toRow);
  }

  /** 全表（reindex 用；顺序稳定） */
  all(): MemoryRow[] {
    const rows = this.p('SELECT * FROM memories ORDER BY created_at ASC, id ASC').all() as Record<
      string,
      unknown
    >[];
    return rows.map(toRow);
  }

  revs(memId: string): RevRow[] {
    return this.p('SELECT * FROM mem_rev WHERE mem_id = ? ORDER BY rev ASC').all(memId) as unknown as RevRow[];
  }

  /** 当前最大 revision（无修订时为 1，与 insert 写的 rev=1 对齐） */
  latestRev(memId: string): number {
    const row = this.p('SELECT MAX(rev) AS m FROM mem_rev WHERE mem_id = ?').get(memId) as
      | { m?: number | null }
      | undefined;
    const n = Number(row?.m ?? 0);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : 1;
  }

  edges(src?: string): EdgeRow[] {
    const rows = src === undefined
      ? (this.p('SELECT * FROM mem_edge ORDER BY src ASC, rel ASC').all() as Record<string, unknown>[])
      : (this.p('SELECT * FROM mem_edge WHERE src = ? ORDER BY rel ASC').all(src) as Record<string, unknown>[]);
    return rows.map((r) => ({
      src: String(r.src),
      dst: String(r.dst),
      rel: String(r.rel) as EdgeRel,
      note: r.note === null || r.note === undefined ? null : String(r.note),
      valid_from: r.valid_from === null || r.valid_from === undefined ? null : String(r.valid_from),
      valid_until: r.valid_until === null || r.valid_until === undefined ? null : String(r.valid_until),
    }));
  }

  getVector(id: string): EmbRow | null {
    const r = this.p('SELECT id, model, dim, vec, norm FROM mem_emb WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    if (!r) return null;
    const blob = r.vec;
    if (!(blob instanceof Uint8Array)) throw new StoreError(`getVector: ${id} 的 vec 不是 BLOB`);
    const vec = decodeVec(blob);
    return {
      id: String(r.id),
      model: r.model === null || r.model === undefined ? null : String(r.model),
      dim: typeof r.dim === 'number' ? r.dim : vec.length,
      vec,
      norm: typeof r.norm === 'number' ? r.norm : 0,
    };
  }

  vectorCount(): number {
    const r = this.p('SELECT COUNT(*) AS c FROM mem_emb').get() as { c?: number } | undefined;
    return typeof r?.c === 'number' ? r.c : Number(r?.c ?? 0);
  }

  ftsCount(): number {
    const r = this.p('SELECT COUNT(*) AS c FROM mem_fts').get() as { c?: number } | undefined;
    return typeof r?.c === 'number' ? r.c : Number(r?.c ?? 0);
  }

  countByState(): Record<string, number> {
    const rows = this.p('SELECT state, COUNT(*) AS c FROM memories GROUP BY state').all() as {
      state?: string;
      c?: number;
    }[];
    const out: Record<string, number> = {};
    for (const r of rows) out[String(r.state)] = Number(r.c ?? 0);
    return out;
  }

  /**
   * 档1/档2 渲染用列表：只取 active，host 匹配（不匹配=不参与，不是降权），
   * scope 匹配（global 恒包含），domains 有交集时过滤。
   */
  listIndex(
    filter: {
      scope?: MemoryScope | null;
      scope_key?: string | null;
      domains?: string[] | null;
      host?: string | null;
    } = {},
  ): IndexEntry[] {
    const where: string[] = ["state = 'active'"];
    const params: (string | number | null)[] = [];
    if (filter.host != null) {
      where.push("(host = 'any' OR host = ?)");
      params.push(filter.host);
    }
    const rows = this.p(
      `SELECT * FROM memories WHERE ${where.join(' AND ')} ORDER BY created_at ASC, id ASC`,
    ).all(...params) as Record<string, unknown>[];
    const wantDomains = (filter.domains ?? []).filter((d) => d !== '');
    const out: IndexEntry[] = [];
    for (const r of rows) {
      const row = toRow(r);
      if (filter.scope != null) {
        const scopeOk =
          row.scope === 'global' ||
          (row.scope === filter.scope && (filter.scope_key == null || row.scope_key === filter.scope_key));
        if (!scopeOk) continue;
      }
      if (wantDomains.length > 0 && !row.domains.some((d) => wantDomains.includes(d))) continue;
      out.push({
        id: row.id,
        kind: row.kind,
        scope: row.scope,
        scope_key: row.scope_key,
        domains: row.domains,
        layer: row.layer,
        state: row.state,
        title: row.title,
        summary: row.summary,
        applies: row.applies,
        host: row.host,
        hasBody: row.body_path !== null,
        confidence: row.confidence,
        updated_at: row.updated_at,
        valid_until: row.valid_until,
        mutability: row.mutability,
        slot_key: row.slot_key,
        observed_at: row.observed_at,
        pinned: row.pinned,
      });
    }
    out.sort((a, b) => {
      const la = LAYER_RANK[a.layer] ?? 9;
      const lb = LAYER_RANK[b.layer] ?? 9;
      if (la !== lb) return la - lb;
      if (a.kind !== b.kind) return a.kind < b.kind ? -1 : 1;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });
    return out;
  }

  // ------------------------------------------------------------ FTS 维护
  /** 旧 FTS 形状迁移后按 memories 全量重建 head/clues 两栏（只读正文，不改记忆） */
  private rebuildFtsV3(): void {
    const rows = this.all();
    this.db.exec('BEGIN');
    try {
      this.clearFts();
      for (const row of rows) {
        const bodyText = this.indexBody ? readBodyTextFor(row, this.memoryRoot) : null;
        this.upsertFts(row.id, composeHeadText(row), composeCluesText(bodyText));
      }
      this.db.exec('COMMIT');
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        /* 保留原始错误 */
      }
      throw err;
    }
  }

  /**
   * 覆盖某 id 的 FTS 行（先删后插；FTS5 普通表支持按 UNINDEXED 列 DELETE）。
   * head/clues 分栏写入：查询侧用 bm25(mem_fts, 2.0, 0.8) 加权。
   */
  upsertFts(id: string, headText: string, cluesText = ''): void {
    this.p('DELETE FROM mem_fts WHERE mem_id = ?').run(id);
    const head = bigramText(headText);
    const clues = bigramText(cluesText);
    if (head === '' && clues === '') return;
    this.p('INSERT INTO mem_fts(mem_id, head_bigram, clues_bigram) VALUES (?, ?, ?)').run(id, head, clues);
  }

  /** 清空 FTS（reindex 用） */
  clearFts(): void {
    this.db.exec('DELETE FROM mem_fts');
  }
}

/** 打开（必要时创建）索引库 */
export function openStore(dbPath: string, opts: StoreOptions = {}): Store {
  return new Store(dbPath, opts);
}

export { SCHEMA_VERSION, BodyError };
