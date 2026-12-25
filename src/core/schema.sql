-- chimera-memory · 索引库 DDL（CONTRACT-v1.md §2，user_version = 2）
-- v2 新增：projects 项目注册表 / session_project 会话绑定 / episodes 原始事件 / memory_evidence 证据链
-- 所有 v1 表保持不变；v1→v2 只加表，不改旧数据。
-- 落地说明（唯一一处语法修正）：
--   契约 §2 写作 `CREATE TABLE mem_fts USING fts5(...)`，SQLite 不接受该写法，
--   FTS5 虚表必须以 `CREATE VIRTUAL TABLE` 创建。这里用正确语法，表名/列名/tokenizer 与契约完全一致。
-- 再说明：mem_fts.bigram_text 存的是【预先切好的 bigram 串】（空格分隔），
--   由 src/core/tokenize.ts 生成，tokenizer 保持 unicode61（见契约 §3）。

CREATE TABLE IF NOT EXISTS memories(
  id TEXT PRIMARY KEY,          -- mem-YYYYMMDD-slug
  parent_id TEXT,               -- 项目条 -> 子条
  kind TEXT NOT NULL,           -- constraint|fact|preference|procedure|warning|decision|requirement|project|env
  scope TEXT NOT NULL,          -- session|project|global
  scope_key TEXT,               -- project 时的 workspace 键
  domains TEXT NOT NULL DEFAULT '[]',  -- JSON 数组，多值
  layer TEXT NOT NULL,          -- common|environment|pool
  state TEXT NOT NULL,          -- active|superseded|archived|tombstoned
  title TEXT NOT NULL,
  summary TEXT NOT NULL,        -- <=80 字
  mutability TEXT NOT NULL DEFAULT 'fact', -- rule|decision|state|fact|lesson（Spec v2 §3.1）
  slot_key TEXT,                -- 状态唯一真相槽，如 net:<device>:uplink
  observed_at TEXT,             -- 状态/事实成立时间（ISO-8601），state 类必填
  pinned INTEGER NOT NULL DEFAULT 0, -- 1 = 活跃项目核心目标/决议，压缩后自动锚定
  body_path TEXT,               -- 正文相对路径，可为 NULL（只存摘要的条目）
  content_hash TEXT,
  confidence REAL NOT NULL DEFAULT 1.0,
  applies TEXT NOT NULL DEFAULT 'conditional',  -- always|conditional
  host TEXT NOT NULL DEFAULT 'any',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  valid_from TEXT, valid_until TEXT
);

-- 严格按 Spec v2 §3.1：分栏 FTS，head 权重 2.0 / clues 权重 0.8。
-- 旧库（单列 bigram_text）由 Store 的 ensureV3Schema 备份后重建；新库直接建新形状。
CREATE VIRTUAL TABLE IF NOT EXISTS mem_fts USING fts5(
  mem_id UNINDEXED,
  head_bigram,      -- title + applies + summary 预切 bigram（BM25 权重 2.0）
  clues_bigram,     -- body 第六节「来源与检索线索」+ 正文关键词预切 bigram（BM25 权重 0.8）
  tokenize='unicode61'
);

CREATE TABLE IF NOT EXISTS mem_emb(
  id TEXT PRIMARY KEY,
  model TEXT,
  dim INT,
  vec BLOB,          -- Float32 小端，已 L2 归一化（cosine = 点积）
  norm REAL          -- 归一化之前的 L2 范数
);

CREATE TABLE IF NOT EXISTS mem_edge(
  src TEXT, dst TEXT, rel TEXT, note TEXT, valid_from TEXT, valid_until TEXT
  -- rel: supersedes|contradicts|depends|refines|derived_from|parent
);

CREATE TABLE IF NOT EXISTS mem_rev(
  mem_id TEXT, rev INT, ts TEXT, why TEXT, body_path TEXT, content_hash TEXT
);

CREATE INDEX IF NOT EXISTS idx_mem_scope ON memories(scope, scope_key, state);
CREATE INDEX IF NOT EXISTS idx_mem_layer ON memories(layer, state);
-- Spec v2 §3.1：按 slot 找活跃同主题记忆（写路径 Read-Before-Write / 召回对账）
CREATE INDEX IF NOT EXISTS idx_memories_slot_active
  ON memories(scope, scope_key, slot_key) WHERE state = 'active';

-- 契约外补充索引（纯性能，不改语义）：children() 与 mem_edge 的反查
CREATE INDEX IF NOT EXISTS idx_mem_parent ON memories(parent_id);
CREATE INDEX IF NOT EXISTS idx_edge_src ON mem_edge(src, rel);
CREATE INDEX IF NOT EXISTS idx_rev_mem ON mem_rev(mem_id, rev);

-- ================================================================ v2
-- 项目注册表：工作区是容器（kind=workspace），项目是施工单元（kind=project，可多个 root_path）
CREATE TABLE IF NOT EXISTS projects(
  key TEXT PRIMARY KEY,                 -- workspace 用规范化 cwd；project 用 proj:<slug>
  name TEXT NOT NULL,
  kind TEXT NOT NULL,                   -- workspace|project
  parent_key TEXT,                      -- 项目 -> 所属工作区容器
  root_paths TEXT NOT NULL DEFAULT '[]',-- JSON 数组；一个项目可以跨多个目录
  aliases TEXT NOT NULL DEFAULT '[]',   -- JSON 数组；按需跨项目查询用
  status TEXT NOT NULL DEFAULT 'active',-- active|archived
  is_container INTEGER NOT NULL DEFAULT 0, -- 1 = 工作区根/杂物容器：会话落这里时只作临时容器，不应当长期混写记忆
  summary TEXT NOT NULL DEFAULT '',
  root_memory_id TEXT,                  -- 项目根记忆 id（六节目录）
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_projects_parent ON projects(parent_key, status);

-- 会话只绑定项目，不建项目；归档会话的绑定保留
CREATE TABLE IF NOT EXISTS session_project(
  session_id TEXT PRIMARY KEY,
  project_key TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'auto',  -- auto|agent|user
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_session_project_key ON session_project(project_key);

-- 原始事件：append-only，不进注入上下文；将来做全文搜索/证据回查
CREATE TABLE IF NOT EXISTS episodes(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  turn INTEGER,
  ts TEXT NOT NULL,
  role TEXT NOT NULL,                   -- user|assistant|tool|system
  kind TEXT,                            -- message|tool_call|tool_result|summary
  text TEXT NOT NULL,
  tool_name TEXT,
  meta TEXT,                            -- JSON：cwd/turn/step/来源等
  hash TEXT NOT NULL,                   -- 去重
  UNIQUE(session_id, turn, role, hash)
);
CREATE INDEX IF NOT EXISTS idx_episodes_session ON episodes(session_id, ts);
CREATE INDEX IF NOT EXISTS idx_episodes_turn ON episodes(session_id, turn);

-- 记忆 -> 原始证据：让“项目决策/细节”能点回具体原话/某轮
CREATE TABLE IF NOT EXISTS memory_evidence(
  memory_id TEXT NOT NULL,
  episode_id INTEGER NOT NULL,
  quote TEXT,
  kind TEXT NOT NULL DEFAULT 'quote',   -- quote|decision|change|source
  scope_key TEXT,                       -- 证据所属项目（跨项目复用统计用）
  session_id TEXT,                      -- 证据来自哪个会话（跨会话复用统计用）
  ts TEXT NOT NULL,
  PRIMARY KEY(memory_id, episode_id, kind)
);
CREATE INDEX IF NOT EXISTS idx_evidence_episode ON memory_evidence(episode_id);
CREATE INDEX IF NOT EXISTS idx_evidence_mem_scope
  ON memory_evidence(memory_id, scope_key);

-- Spec v2 §3.1：高风险写操作提案队列（用户审批；不往主会话塞提示）
CREATE TABLE IF NOT EXISTS memory_proposals(
  id TEXT PRIMARY KEY,
  op TEXT NOT NULL,              -- 'CREATE' | 'SUPERSEDE' | 'PROMOTE_GLOBAL'
  target_ids TEXT,               -- JSON array
  payload_json TEXT NOT NULL,
  reason TEXT,
  status TEXT NOT NULL DEFAULT 'pending', -- 'pending' | 'accepted' | 'rejected'
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_proposals_status ON memory_proposals(status, created_at);

-- Spec v2 §3.7：A/B/C 三信号（cited/inspected/user_pos/user_neg/reused）
CREATE TABLE IF NOT EXISTS memory_feedback(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  trace_id TEXT,
  session_id TEXT,
  memory_id TEXT NOT NULL,
  signal TEXT NOT NULL,          -- 'cited' | 'inspected' | 'user_pos' | 'user_neg' | 'reused'
  detail TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_feedback_memory ON memory_feedback(memory_id, signal);
CREATE INDEX IF NOT EXISTS idx_feedback_session ON memory_feedback(session_id, created_at);
