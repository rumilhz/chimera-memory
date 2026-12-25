/**
 * src/project/registry.ts -- 项目注册表 / 会话绑定 / 项目根 stub / 小钉文本。
 *
 * 三层：
 *   workspace 容器（key = 规范化 cwd，kind=workspace）
 *     └─ project（key = proj:<slug>，可多个 root_paths；P0 先只落工作区容器）
 *          └─ 项目根记忆（kind=project, scope=project, scope_key=key）
 * 会话只绑定项目（session_project），不建项目；归档会话的绑定保留。
 *
 * P0 的范围：每个工作区自动一个容器档案 + 会话默认绑定到容器 + 小钉文本。
 * 显式项目（同工作区多个子项目）由 project_register 工具在 P1 建，key=proj:<slug>。
 */
import { basename, normalize, resolve } from 'node:path';
import { nowIso, type Store } from '../core/store.ts';
import {
  parseDocument, readBodyFile, resolveBodyPath,
} from '../core/body.ts';

export interface ProjectRow {
  key: string;
  name: string;
  kind: 'workspace' | 'project';
  parent_key: string | null;
  root_paths: string;
  aliases: string;
  status: string;
  /** 1 = 工作区根/杂物容器（如 /path/to/workspace）；会话落这里时只作临时容器 */
  is_container?: number;
  summary: string;
  root_memory_id: string | null;
  created_at: string;
  updated_at: string;
}

/** 规范化工作区键：绝对路径、Windows 分隔符、去尾斜杠 */
export function workspaceKey(cwd: string): string {
  const n = normalize(resolve(String(cwd)));
  return n.length > 3 && /[\\/]$/.test(n) ? n.slice(0, -1) : n;
}

function safeSlug(s: string): string {
  const x = String(s)
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return x || 'workspace';
}

function projectRow(store: Store, key: string): ProjectRow | null {
  const r = store.database.prepare('SELECT * FROM projects WHERE key = ?').get(key) as ProjectRow | undefined;
  return r ?? null;
}

function findRootMemoryId(store: Store, key: string): string | null {
  const r = store.database
    .prepare(
      "SELECT id FROM memories WHERE state='active' AND scope='project' AND scope_key = ? AND parent_id IS NULL AND kind='project' ORDER BY created_at LIMIT 1",
    )
    .get(key) as { id?: string } | undefined;
  return r?.id ?? null;
}

// ---------------------------------------------------------------- 会话↔项目 span
/**
 * session_project_span 的写入约定（docs/28 §7）：
 *
 *   - `session_project` 只表示「当前绑定」；span 是「哪几轮属于哪个项目」的审计时间线。
 *     迟到的抽取靠它把 episode 归属到当时的项目，而不是抽取时的新项目。
 *   - **append-only**：项目变化时只 UPDATE 旧 span 的 end_turn/end_ts，从不 DELETE、
 *     不改旧行的 project_key/start_turn/start_ts。闭合的区间即使抽取出错也还能回查。
 *   - **幂等**：同一 project_key 重复绑定不写 span；已有健康开区间时零写入。
 *   - **不变量**：每个非 unknown 会话最多一个 end_turn IS NULL 的 span，且属于当前绑定。
 *   - **fail-open**：span 是审计辅助，写失败不能把 pre-step / project_register 拖挂。
 */
export type SessionBindSource = 'auto' | 'agent' | 'user' | 'backfill';

/** session_project_span.source 取值（store.ts P0 DDL 注释：binding|auto|cwd|user|backfill） */
export type SessionSpanSource = 'binding' | 'auto' | 'cwd' | 'user' | 'backfill';

interface SessionSpanRow {
  id: number;
  project_key: string;
  start_turn: number;
  end_turn: number | null;
  start_ts: string | null;
  end_ts: string | null;
  source: string;
}

function positiveTurn(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : null;
}

/** 会话已落库 episode 的轮号/时间边界（没有 episodes / 旧库缺表 → null） */
function episodeTurnBounds(
  store: Store,
  sessionId: string,
): { minTurn: number | null; maxTurn: number | null; minTs: string | null } {
  try {
    const row = store.database
      .prepare(
        'SELECT MIN(turn) AS min_turn, MAX(turn) AS max_turn, MIN(ts) AS min_ts FROM episodes WHERE session_id = ? AND turn > 0',
      )
      .get(sessionId) as { min_turn?: unknown; max_turn?: unknown; min_ts?: unknown } | undefined;
    return {
      minTurn: positiveTurn(row?.min_turn),
      maxTurn: positiveTurn(row?.max_turn),
      minTs: typeof row?.min_ts === 'string' && row.min_ts !== '' ? row.min_ts : null,
    };
  } catch {
    return { minTurn: null, maxTurn: null, minTs: null };
  }
}

/** 调用方可能已经在事务里（Store 写方法自带事务），此时沿用而不是嵌套 BEGIN */
function inTransaction(store: Store): boolean {
  return (store.database as unknown as { isTransaction?: boolean }).isTransaction === true;
}

function withSpanTransaction<T>(store: Store, fn: () => T): T {
  if (inTransaction(store)) return fn();
  store.database.exec('BEGIN');
  try {
    const out = fn();
    store.database.exec('COMMIT');
    return out;
  } catch (err) {
    try {
      store.database.exec('ROLLBACK');
    } catch {
      /* 回滚失败不掩盖原始错误 */
    }
    throw err;
  }
}

/** 把 bindSession 的来源映射成 span 来源：显式 project_register 记为 binding。 */
export function spanSourceFor(source: SessionBindSource): SessionSpanSource {
  switch (source) {
    case 'agent':
      return 'binding';
    case 'user':
      return 'user';
    case 'backfill':
      return 'backfill';
    default:
      return 'auto';
  }
}

function normalizeBindSource(v: unknown): SessionBindSource {
  const s = String(v ?? '');
  return s === 'agent' || s === 'user' || s === 'backfill' ? s : 'auto';
}

function openSpansOf(store: Store, sessionId: string): SessionSpanRow[] {
  return store.database
    .prepare(
      `SELECT id, project_key, start_turn, end_turn, start_ts, end_ts, source
         FROM session_project_span
        WHERE session_id = ? AND end_turn IS NULL
        ORDER BY start_turn ASC, id ASC`,
    )
    .all(sessionId) as unknown as SessionSpanRow[];
}

function spanHistoryCount(store: Store, sessionId: string): number {
  const row = store.database
    .prepare('SELECT COUNT(*) AS c FROM session_project_span WHERE session_id = ?')
    .get(sessionId) as { c?: unknown } | undefined;
  return Number(row?.c ?? 0) || 0;
}

/**
 * 开一条开区间 span。
 * UNIQUE(session_id, project_key, start_turn) 冲突时：
 *   - 已存在开区间 → 已经写好（幂等，直接返回）；
 *   - 已存在闭合区间（A→B→A 落在同一轮这类病理序列）→ 顺延到它 end_turn+1，绝不改旧行。
 */
function insertOpenSpan(
  store: Store,
  input: {
    sessionId: string;
    projectKey: string;
    startTurn: number;
    startTs?: string | null;
    source: SessionSpanSource;
    now: string;
  },
): void {
  let start = Math.max(1, Math.floor(input.startTurn));
  const startTs = input.startTs ?? input.now;
  for (let i = 0; i < 64; i++) {
    const r = store.database
      .prepare(
        `INSERT OR IGNORE INTO session_project_span(
           session_id, project_key, start_turn, end_turn, start_ts, end_ts, source, created_at
         ) VALUES(?,?,?,NULL,?,NULL,?,?)`,
      )
      .run(input.sessionId, input.projectKey, start, startTs, input.source, input.now);
    if (Number(r.changes ?? 0) > 0) return;
    const row = store.database
      .prepare('SELECT end_turn FROM session_project_span WHERE session_id = ? AND project_key = ? AND start_turn = ?')
      .get(input.sessionId, input.projectKey, start) as { end_turn?: unknown } | undefined;
    if (!row) return;
    if (row.end_turn === null || row.end_turn === undefined) return;
    start = Math.max(start + 1, Number(row.end_turn) + 1);
  }
}

/**
 * 补一条已闭合的 span（只用于「升级前历史 + 重绑」的 backfill）。
 * INSERT OR IGNORE：冲突说明历史已记录，绝不改写旧行。
 */
function insertClosedSpan(
  store: Store,
  input: {
    sessionId: string;
    projectKey: string;
    startTurn: number;
    endTurn: number;
    startTs: string;
    now: string;
  },
): void {
  const start = Math.max(1, Math.floor(input.startTurn));
  const end = Math.max(start, Math.floor(input.endTurn));
  store.database
    .prepare(
      `INSERT OR IGNORE INTO session_project_span(
         session_id, project_key, start_turn, end_turn, start_ts, end_ts, source, created_at
       ) VALUES(?,?,?,?,?,?,?,?)`,
    )
    .run(input.sessionId, input.projectKey, start, end, input.startTs, input.now, 'backfill', input.now);
}

/**
 * 把 span 时间线同步到「当前绑定 = projectKey」。
 *
 * 是否关/开区间只看「当前开区间是否就等于 projectKey」：相等 → 幂等零写入；
 * 不等 → 关旧（只 UPDATE end_turn/end_ts）+ 开新。因此同一 project_key 重复绑定天然幂等。
 *
 * changed 只用于一个分支：从没有 span 的历史会话第一次被重绑时，先用 previousProjectKey
 * 补一条**闭合**的 backfill span 盖住旧历史，再开新区间——否则 [1..当前轮] 会被错挂到
 * 新项目上（docs/28 §7 最容易造成脏数据的一环）。
 *
 * 轮号来源：调用方显式给的 turn 优先；否则用该会话已落库 episodes 的最大轮号。
 * （project_register 在工具执行时调用，本轮 user episode 已经落库，所以这个值就是当前轮。）
 */
function syncSessionSpan(
  store: Store,
  input: {
    sessionId: string;
    projectKey: string;
    source: SessionSpanSource;
    changed: boolean;
    previousProjectKey?: string | null;
    turn?: number | null;
  },
): void {
  if (!input.sessionId || input.sessionId === 'unknown' || !input.projectKey) return;
  try {
    const opens = openSpansOf(store, input.sessionId);
    // 健康状态：恰好一条开区间且就是当前项目 → 幂等返回，零写入（热路径只读这一条）。
    if (opens.length === 1 && opens[0].project_key === input.projectKey) return;

    const bounds = episodeTurnBounds(store, input.sessionId);
    const currentTurn = positiveTurn(input.turn) ?? bounds.maxTurn ?? 1;
    const now = nowIso();
    withSpanTransaction(store, () => {
      const historyBefore = spanHistoryCount(store, input.sessionId);
      const prevKey = String(input.previousProjectKey ?? '').trim();
      if (
        historyBefore === 0
        && input.changed
        && prevKey !== ''
        && prevKey !== input.projectKey
        && bounds.minTurn !== null
        && bounds.minTurn <= currentTurn - 1
      ) {
        // 升级前的历史会话第一次重绑：旧历史属于旧绑定，补一条闭合 span（不改任何旧行）。
        insertClosedSpan(store, {
          sessionId: input.sessionId,
          projectKey: prevKey,
          startTurn: bounds.minTurn,
          endTurn: currentTurn - 1,
          startTs: bounds.minTs ?? now,
          now,
        });
      }
      // 正常情况 end_turn = 当前轮-1。若旧 span 是同一轮刚建的（还没覆盖任何 turn，例如
      // 同一轮里 pre-step 先自动绑工作区、随后 project_register 换项目），end_turn 落到 0 或
      // 小于 start_turn，表示空区间——不伪造「覆盖过这一轮」，也避免两个 span 同时命中。
      const end = Math.max(0, currentTurn - 1);
      for (const span of openSpansOf(store, input.sessionId)) {
        store.database
          .prepare('UPDATE session_project_span SET end_turn = ?, end_ts = ? WHERE id = ? AND end_turn IS NULL')
          .run(end, now, span.id);
      }
      const hasHistory = spanHistoryCount(store, input.sessionId) > 0;
      // 从来没写过 span（升级前就存在的会话）：从最早 episode 轮补起，尽量不漏历史。
      // 已有 span 历史（真正的重绑定）：新 span 从当前轮开始，绝不改写旧区间。
      const startTurn = hasHistory ? currentTurn : (bounds.minTurn ?? currentTurn);
      insertOpenSpan(store, {
        sessionId: input.sessionId,
        projectKey: input.projectKey,
        startTurn,
        startTs: hasHistory ? now : (bounds.minTs ?? now),
        source: input.source,
        now,
      });
    });
  } catch {
    // fail-open：span 写不进去也不能阻断绑定/召回；成功路径由 test/registry-span-selftest.ts 覆盖。
  }
}

function insertProject(
  store: Store,
  input: {
    key: string;
    name: string;
    kind: 'workspace' | 'project';
    parentKey: string | null;
    rootPaths: string[];
    aliases?: string[];
    summary?: string;
    rootMemoryId: string | null;
  },
): ProjectRow {
  const now = nowIso();
  store.database
    .prepare(
      `INSERT INTO projects(key,name,kind,parent_key,root_paths,aliases,status,summary,root_memory_id,created_at,updated_at)
       VALUES(?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(key) DO UPDATE SET
         name=excluded.name, kind=excluded.kind, parent_key=excluded.parent_key,
         root_paths=excluded.root_paths, aliases=excluded.aliases,
         summary=excluded.summary, root_memory_id=excluded.root_memory_id, updated_at=excluded.updated_at`,
    )
    .run(
      input.key,
      input.name,
      input.kind,
      input.parentKey,
      JSON.stringify(input.rootPaths),
      JSON.stringify(input.aliases ?? []),
      'active',
      input.summary ?? '',
      input.rootMemoryId,
      now,
      now,
    );
  return projectRow(store, input.key) as ProjectRow;
}

const STUB_BODY = (name: string, key: string) =>
  `## 目标与边界
- 待补：这个项目/工作区要做什么、不做什么、验收是什么。

## 技术栈与命令
- 待补：语言/框架/版本、启动/测试/构建命令、环境路径。

## 目录与入口
- 待补：关键目录、入口文件、配置/数据/日志位置。

## 当前进度与下一步
- 待补：已完成/进行中/卡点/下一步。

## 约定与坑
- 待补：命名/权限/禁则/踩过的坑。

## 来源
- 自动建档：${new Date().toISOString()}
- 工作区键：${key}
- 名称：${name}
`;

/** 确保某个 key 有项目根记忆；幂等；返回 root_memory_id。 */
function ensureRootMemory(
  store: Store,
  input: { key: string; name: string; title: string; summary: string; domains: string[]; idPrefix: 'ws' | 'proj' },
): string | null {
  const existing = findRootMemoryId(store, input.key);
  if (existing) return existing;
  const date = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  let id = `mem-${date}-${input.idPrefix}-${safeSlug(input.name)}`;
  let seq = 1;
  while (store.get(id)) id = `mem-${date}-${input.idPrefix}-${safeSlug(input.name)}-${++seq}`;
  const now = nowIso();
  const body = STUB_BODY(input.name, input.key);
  const row = {
    id,
    parent_id: null,
    kind: 'project' as const,
    scope: 'project' as const,
    scope_key: input.key,
    domains: input.domains,
    layer: 'pool' as const,
    state: 'active' as const,
    title: input.title,
    summary: input.summary,
    body_path: null,
    content_hash: null,
    confidence: 1,
    applies: 'conditional' as const,
    host: 'any',
    created_at: now,
    updated_at: now,
    valid_from: null,
    valid_until: null,
  };
  try {
    store.insert(row as never);
    // 正文用 revision 落盘（<id>.r2.md），FTS 才会把正文 bigram 也收进去
    store.insertRev(id, '自动创建项目根：六节待补', { body });
    return id;
  } catch {
    return findRootMemoryId(store, input.key);
  }
}

/** 确保工作区容器档案存在；幂等；返回项目行。会补一个项目根记忆 stub（如果还没有）。 */
export function ensureWorkspaceProject(store: Store, cwd: string): ProjectRow | null {
  if (!cwd || typeof cwd !== 'string') return null;
  const key = workspaceKey(cwd);
  if (!key) return null;

  const existing = projectRow(store, key);
  if (existing && existing.root_memory_id) {
    return existing;
  }

  const name = basename(key) || key;
  const memoryId = ensureRootMemory(store, {
    key,
    name,
    title: '工作区：' + name,
    summary: '工作区容器档案（自动创建，待补全）',
    domains: ['project', 'workspace'],
    idPrefix: 'ws',
  });
  const rootRow = memoryId ? store.get(memoryId) : null;
  const displayName = rootRow?.title && !rootRow.title.startsWith('工作区：')
    ? rootRow.title
    : name;
  const summary = rootRow?.summary ?? (existing?.summary ?? '工作区容器档案（自动创建，待补全）');
  return insertProject(store, {
    key,
    name: displayName,
    kind: 'workspace',
    parentKey: null,
    rootPaths: [key],
    summary,
    rootMemoryId: memoryId ?? null,
  });
}

export interface RegisterProjectInput {
  name: string;
  key?: string;
  parentKey?: string | null;
  rootPaths?: string[];
  aliases?: string[];
  summary?: string;
  sessionId?: string;
  /** 当前轮号（可选；不给就用该会话已落库 episode 的最大轮）——只用于 span 切分 */
  turn?: number | null;
  source?: SessionBindSource;
}

/** 声明一个项目（可跨多个 root path），建项目根，并把当前会话绑定过去。 */
export function registerProject(store: Store, input: RegisterProjectInput): ProjectRow {
  const name = String(input.name || '').trim();
  if (!name) throw new Error('project_register: name 不能为空');
  const key = String(input.key || '').trim() || 'proj:' + safeSlug(name);
  const summary = String(input.summary || '').trim() || '项目档案（自动创建，待补全）';
  const rootPaths = (input.rootPaths && input.rootPaths.length > 0 ? input.rootPaths : []).map(String);
  const aliases = (input.aliases ?? []).map(String);
  const rootId = ensureRootMemory(store, {
    key,
    name,
    title: name,
    summary,
    domains: ['project'],
    idPrefix: 'proj',
  });
  const row = insertProject(store, {
    key,
    name,
    kind: 'project',
    parentKey: input.parentKey ?? null,
    rootPaths,
    aliases,
    summary,
    rootMemoryId: rootId,
  });
  if (input.sessionId) bindSession(store, input.sessionId, key, input.source ?? 'agent', { turn: input.turn ?? null });
  return row;
}

/**
 * 绑定会话到项目；不建项目，只写绑定。
 *
 * 同时维护 `session_project_span`：project_key 变化时关旧开区间、开新开区间；
 * 同 key 重复绑定不写 span（幂等）。历史会话（只有 session_project、没有 span）第一次
 * 走到这里时会补一条覆盖已落库历史的开区间。详见文件上方 span 约定。
 */
export function bindSession(
  store: Store,
  sessionId: string,
  projectKey: string,
  source: SessionBindSource = 'auto',
  opts: { turn?: number | null } = {},
): void {
  if (!sessionId || !projectKey) return;
  const now = nowIso();
  const prev = store.database
    .prepare('SELECT project_key FROM session_project WHERE session_id = ?')
    .get(sessionId) as { project_key?: string } | undefined;
  const previousProjectKey = prev && typeof prev.project_key === 'string' ? prev.project_key : null;
  const changed = previousProjectKey === null || previousProjectKey !== projectKey;
  store.database
    .prepare(
      `INSERT INTO session_project(session_id,project_key,source,created_at,updated_at)
       VALUES(?,?,?,?,?)
       ON CONFLICT(session_id) DO UPDATE SET project_key=excluded.project_key, source=excluded.source, updated_at=excluded.updated_at`,
    )
    .run(sessionId, projectKey, source, now, now);
  syncSessionSpan(store, {
    sessionId,
    projectKey,
    source: spanSourceFor(source),
    changed,
    previousProjectKey,
    turn: opts.turn ?? null,
  });
}

/** 统一路径口径：绝对、反斜杠、小写（只用于前缀比较） */
function normPath(p: string): string {
  return workspaceKey(String(p)).replace(/\//g, '\\').toLowerCase();
}

/** cwd 是否等于 root 或落在 root 之下 */
function isUnder(cwd: string, root: string): boolean {
  const c = normPath(cwd);
  const r = normPath(root);
  if (!c || !r) return false;
  return c === r || c.startsWith(r.endsWith('\\') ? r : r + '\\');
}

/**
 * 按 cwd 认领【已声明】的项目：cwd 落在某个 `kind=project` 的 root_paths 内。
 *
 * 为什么这是查表而不是"语义判断"：`docs/14 §6.1` 说"项目边界是语义判断，不是 cwd
 * 字符串能推出来的"——那句针对的是**还没建的项目**。项目一旦由 `project_register`
 * 声明过、root_paths 明确登记了这个目录，会话进来就是一次确定性查表，不该再让人
 * 手绑一次（否则新会话开局吃不到已绑定项目的记忆）。
 *
 * 歧义处理：多个项目都覆盖同一 cwd 时取 **root 最长（最具体）** 的那个；长度相同
 * 则放弃认领、退回工作区容器 —— 宁可少认，不可乱认。
 */
export function claimProjectForCwd(store: Store, cwd: string): ProjectRow | null {
  if (!cwd || typeof cwd !== 'string') return null;
  const rows = store.database
    .prepare("SELECT * FROM projects WHERE kind = 'project' AND status = 'active'")
    .all() as unknown as ProjectRow[];
  let best: { row: ProjectRow; len: number } | null = null;
  let tie = false;
  for (const r of rows) {
    let roots: unknown = [];
    try {
      roots = JSON.parse(r.root_paths || '[]');
    } catch {
      roots = [];
    }
    if (!Array.isArray(roots)) continue;
    for (const root of roots) {
      if (typeof root !== 'string' || root === '') continue;
      if (!isUnder(cwd, root)) continue;
      const len = normPath(root).length;
      if (best === null || len > best.len) {
        best = { row: r, len };
        tie = false;
      } else if (len === best.len && r.key !== best.row.key) {
        tie = true;
      }
    }
  }
  if (best === null || tie) return null;
  return projectRow(store, best.row.key);
}

/**
 * 解析当前会话的项目：有绑定用绑定；没有绑定就先按 cwd 认领已声明项目，
 * 认不到再归到工作区容器并写默认绑定。
 * 有绑定但缺 span 的历史会话也会在这里补 span（幂等：健康时零写入）。
 *
 * 升级规则（2026-11-27 加）：auto 绑在 workspace 容器上的会话，如果 cwd 落在某个
 * 已声明 project 的 root 内，就切到该项目（写 span 开关区间）。`agent`/`user`/
 * `backfill` 的显式绑定一律尊重，不被自动改写。
 */
export function resolveProject(
  store: Store,
  sessionId: string,
  cwd: string,
  opts: { turn?: number | null } = {},
): ProjectRow | null {
  const ws = ensureWorkspaceProject(store, cwd);
  if (!ws) return null;
  const bound = store.database
    .prepare('SELECT project_key, source FROM session_project WHERE session_id = ?')
    .get(sessionId) as { project_key?: string; source?: string } | undefined;
  if (bound?.project_key) {
    const p = projectRow(store, bound.project_key);
    if (p) {
      // 升级：auto 绑在容器上，但 cwd 明确落在某个已声明 project 的 root 内 → 认领该项目。
      // 只对 workspace 容器 + source=auto 生效，显式绑定（agent/user/backfill）不动。
      if (p.kind === 'workspace' && normalizeBindSource(bound.source) === 'auto') {
        const claimed = claimProjectForCwd(store, cwd);
        if (claimed !== null && claimed.key !== p.key) {
          bindSession(store, sessionId, claimed.key, 'auto', opts);
          return claimed;
        }
      }
      // 升级前写下的绑定没有 span；这里补一次（正常会话已有健康开区间 → 零写入）。
      syncSessionSpan(store, {
        sessionId,
        projectKey: p.key,
        source: spanSourceFor(normalizeBindSource(bound.source)),
        changed: false,
        turn: opts.turn ?? null,
      });
      return p;
    }
  }
  // 没绑定（或绑定指向已不存在的项目）：先按 cwd 认领已声明项目，认不到才落容器。
  const claimed = claimProjectForCwd(store, cwd);
  if (claimed !== null) {
    bindSession(store, sessionId, claimed.key, 'auto', opts);
    return claimed;
  }
  bindSession(store, sessionId, ws.key, 'auto', opts);
  return ws;
}

/** 取项目根记忆正文里的“当前进度与下一步”第一行 */
function nextStepLine(store: Store, rootMemoryId: string | null): string {
  if (!rootMemoryId) return '待补全';
  const row = store.get(rootMemoryId);
  if (!row || !row.body_path) return '待补全';
  try {
    const body = parseDocument(readBodyFile(resolveBodyPath(store.memoryRoot, row.body_path))).body;
    const m = body.match(/##\s*当前进度与下一步\s*([\s\S]*?)(?=\n##\s|$)/);
    if (!m) return '待补全';
    const lines = m[1]
      .split(/\r?\n/)
      .map((x) => x.replace(/^\s*[-*]\s*/, '').trim())
      .filter((x) => x !== '' && !x.startsWith('待补'));
    const next = lines.find((x) => x.startsWith('下一步'))
      ?? lines.find((x) => !x.startsWith('已完成') && !x.startsWith('当前'))
      ?? lines[0];
    return next ? next.replace(/^下一步(?:（[^）]*）)?[:：]\s*/, '') : '待补全';
  } catch {
    return '待补全';
  }
}

/** 查询里点名的项目（Spec v2 Q3：提到项目名/别名即挂载 DLC，不要求 >=3 命中） */
export interface ProjectMention {
  key: string;
  name: string;
  /** 实际命中的名字/别名 */
  matched: string;
  kind: string;
}

/**
 * 从 query 里找被点名的项目（只读；不写库）。
 *
 * 规则：
 *   - 只看 status='active' 的 kind='project'（workspace 容器不挂，避免把别的工作区杂物带进来）
 *   - 名字（含去末尾括号后的名字）/key slug/别名命中：CJK 用 includes（>=2 字），
 *     ASCII 用词边界（>=3 字符，大小写不敏感）
 *   - 同一项目取最长命中；按命中长度降序；排除当前项目与 global
 */
export function findMentionedProjects(
  store: Store,
  text: string,
  opts: { excludeKey?: string | null; max?: number; minCjk?: number; minAscii?: number } = {},
): ProjectMention[] {
  const q = typeof text === 'string' ? text : '';
  if (q.trim() === '') return [];
  const exclude = String(opts.excludeKey ?? '').trim();
  const max = Math.max(1, Math.min(8, Math.floor(opts.max ?? 3)));
  const minCjk = Math.max(2, Math.floor(opts.minCjk ?? 2));
  const minAscii = Math.max(3, Math.floor(opts.minAscii ?? 3));
  const rows = store.database
    .prepare("SELECT key, name, aliases, kind FROM projects WHERE status = 'active' AND kind = 'project'")
    .all() as unknown as Array<{ key?: string; name?: string; aliases?: string; kind?: string }>;

  const found = new Map<string, ProjectMention>();
  for (const r of rows) {
    const key = String(r.key ?? '').trim();
    if (!key || key === 'global' || key === exclude) continue;
    const name = String(r.name ?? '').trim();
    const aliases: string[] = [];
    try {
      const parsed: unknown = JSON.parse(String(r.aliases ?? '[]'));
      if (Array.isArray(parsed)) for (const a of parsed) if (typeof a === 'string' && a.trim() !== '') aliases.push(a.trim());
    } catch {
      /* 坏 aliases 不影响 name 匹配 */
    }
    const strippedName = name.replace(/[（(][^（）()]*[）)]\s*$/g, '').trim();
    const keySlug = key.startsWith('proj:') ? key.slice('proj:'.length) : key;
    const terms = [...new Set([name, strippedName, keySlug, ...aliases].map((t) => t.trim()).filter((t) => t !== ''))];
    let best = '';
    for (const term of terms) {
      const isAscii = /^[A-Za-z0-9]/.test(term);
      const minLen = isAscii ? minAscii : minCjk;
      if (Array.from(term).length < minLen) continue;
      let hit = false;
      if (isAscii) {
        const esc = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        hit = new RegExp('(^|[^A-Za-z0-9_])' + esc + '([^A-Za-z0-9_]|$)', 'i').test(q);
      } else {
        hit = q.includes(term);
      }
      if (hit && term.length > best.length) best = term;
    }
    if (best === '') continue;
    const prev = found.get(key);
    if (!prev || best.length > prev.matched.length) {
      found.set(key, { key, name: name || key, matched: best, kind: String(r.kind ?? 'project') });
    }
  }
  return [...found.values()]
    .sort((a, b) => b.matched.length - a.matched.length || (a.key < b.key ? -1 : 1))
    .slice(0, max);
}

export function isContainerProject(store: Store, key: string | null | undefined): boolean {
  const k = String(key ?? '').trim();
  if (!k) return false;
  try {
    const r = store.database.prepare('SELECT is_container FROM projects WHERE key = ?').get(k) as
      | { is_container?: number | null }
      | undefined;
    return Number(r?.is_container ?? 0) === 1;
  } catch {
    return false;
  }
}

/** 项目 key -> 展示名（借阅来源前缀用；一次查询，失败返回空 Map） */
export function projectNameMap(store: Store): Map<string, string> {
  const out = new Map<string, string>();
  try {
    const rows = store.database.prepare('SELECT key, name FROM projects').all() as unknown as Array<{
      key?: string;
      name?: string;
    }>;
    for (const r of rows) {
      const k = String(r.key ?? '').trim();
      if (k) out.set(k, String(r.name ?? k).trim() || k);
    }
  } catch {
    /* 面板/召回不能因为项目表缺失挂掉 */
  }
  return out;
}

/** 面板/标签用的项目短名：Global 或项目短标题；不暴露路径。 */
export function shortProjectName(store: Store, scopeKey: string | null | undefined): string {
  const key = String(scopeKey || '').trim();
  if (!key || key === 'global') return 'Global';
  let name = '';
  try {
    const row = store.database.prepare('SELECT name FROM projects WHERE key = ?').get(key) as { name?: string } | undefined;
    name = String(row?.name || '').trim();
  } catch { /* ignore */ }
  if (!name) name = key.split(/[\\/]/).filter(Boolean).pop() || '项目';
  const cleaned = name.replace(/[（(].*?[）)]/g, '').trim();
  const ascii = cleaned.match(/^[A-Za-z0-9][A-Za-z0-9._-]*/);
  const short = ascii ? ascii[0] : Array.from(cleaned).slice(0, 3).join('');
  return short || '项目';
}

const PROJECT_COLORS = ['#f97316', '#10b981', '#8b5cf6', '#ec4899', '#f59e0b', '#06b6d4', '#84cc16', '#ef4444'];

/** 项目/全局标签颜色：Global 固定蓝，项目按 key 稳定取色。 */
export function colorForScope(scopeKey: string | null | undefined): string {
  const key = String(scopeKey || '').trim();
  if (!key || key === 'global') return '#3b82f6';
  let h = 0;
  for (const ch of key) h = (h * 31 + (ch.codePointAt(0) || 0)) >>> 0;
  return PROJECT_COLORS[h % PROJECT_COLORS.length];
}

/** 小钉：项目名 + 摘要 + 下一步；硬上限 140 字。workspace 只给容器摘要，不冒充项目。 */
export function projectPinText(store: Store, sessionId: string, cwd: string): string {
  const p = resolveProject(store, sessionId, cwd);
  if (!p) return '';
  const name = p.name || '未命名工作区';

  if (p.kind === 'workspace') {
    if (Number(p.is_container ?? 0) === 1) {
      // 工作区根容器：提醒主模型先绑定具体项目，避免"在根目录开杂活会话→记忆全塞进容器"。
      const out = '【工作区容器】' + name + '：当前未绑定具体项目；临时杂活也请先 project_register 新建/绑定项目，否则本会话记忆会混在容器里';
      return out.length > 140 ? out.slice(0, 137) + '…' : out;
    }
    const raw = String(p.summary || '').replace(/\s+/g, ' ').trim();
    const s = raw && !raw.includes('待补全') ? raw : '工作区容器，具体项目请 project_register';
    // 只给容器信息，不列子项目：否则模型会把“其他项目”误当当前项目。
    const out = '【工作区】' + name + '：' + s;
    return out.length > 140 ? out.slice(0, 137) + '…' : out;
  }

  const root = p.root_memory_id ? store.get(p.root_memory_id) : null;
  const summary = (root?.summary ?? p.summary ?? '').replace(/\s+/g, ' ').trim();
  const next = nextStepLine(store, p.root_memory_id);
  const s = summary && !summary.includes('待补全') ? summary : '档案待补全';
  const out = '【项目】' + name + '：' + s + '｜下一步：' + next;
  return out.length > 140 ? out.slice(0, 137) + '…' : out;
}
