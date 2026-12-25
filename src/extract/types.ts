/**
 * src/extract/types.ts -- 后台提取器的公共类型与默认配置（P0，无 frame 依赖）
 *
 * 架构口径（2026-11-20，lead 定）：
 *   每一轮在 L0（同步、纯规则）之后，都起一个 **独立 caller-delivered 宿主会话**
 *   跑一次 LLM 提取。**没有 L1/L2 分级、没有 stage gate**：每轮就是一次提取，
 *   差别只在触发来源（turn / manual / backfill）。
 *
 * 设计约束（全部由本目录实现）：
 *   - 输入只来自已经落库的 episodes + 项目档案/文档；**不读父会话的在飞上下文**
 *     （不 import DSH session、不碰 snapshotEvents），所以迟到的触发也能重放。
 *   - 结果只写 SQLite（memories / mem_rev / memory_evidence / mem_edge /
 *     extract_job / extract_candidate）和 _meta 账本；不写父会话、不发消息。
 *   - Global 永不自动写；项目内高置信才自动落库，其余进候选待审。
 */

import type { MemoryKind } from '../types.ts';

// ---------------------------------------------------------------- 宿主最小面
/**
 * 父 Agent 的最小结构面。
 *
 * 只用 `id` / `session.header.id` 做身份、`options.maxTokens` 做输出预算继承；
 * 其余一律不碰（尤其不读 snapshotEvents，那是"在飞上下文"）。
 */
export interface ParentAgentLike {
  readonly id?: string;
  readonly options?: { readonly maxTokens?: number } | undefined;
  readonly session?: {
    readonly id?: string;
    readonly header?: { readonly id?: string; readonly cwd?: string } | undefined;
  } | undefined;
}

/**
 * 宿主 `subagents` 服务的最小结构面（只用到这两个方法）。
 *
 * 刻意**不镜像 `capabilities.outputSchema`**：本提取器永远不传 outputSchema
 * （原因见 extract.ts `startActivation` 的注释），所以也没有理由去探测这个能力。
 */
export interface ProviderLike {
  readonly name?: string;
  readonly capabilities?: {
    readonly agentOptions?: boolean;
    readonly agentPreset?: boolean;
    readonly depthLimit?: boolean;
  } | undefined;
  readonly inheritsParentContext?: boolean;
}

export interface ActivationResultLike {
  readonly output?: readonly { readonly type?: string; readonly text?: string }[];
  readonly structured?: unknown;
  readonly stopReason?: string;
  readonly diagnostic?: string;
}

export interface ActivationLike {
  readonly childId?: string;
  readonly result: Promise<ActivationResultLike>;
  dispose(): Promise<void>;
}

export interface ActivationSpecLike {
  provider: string;
  label: string;
  childId: string;
  parent: ParentAgentLike;
  agentOptions?: { maxTokens?: number };
  /**
   * 可选：显式指定子会话的 agent preset（spawn 支持）。
   * 不给 = 加入父方活跃代际（会继承父 preset 的 skills / context 插件 → 每次多注入
   * skill-catalog + time-context + runtime-context 约 1k token）。
   * 给一个 `plugins: []` 的极简 preset 就能把这三段全部去掉。
   */
  agentPreset?: string;
  prompt: readonly { type: 'text'; text: string }[];
  signal: AbortSignal;
  delivery: 'caller';
}

export interface SubagentsLike {
  getProvider?(name: string): ProviderLike | undefined;
  startActivation(spec: ActivationSpecLike): Promise<ActivationLike>;
}

/** 诊断输出（落 _meta/extract-trace.jsonl；永不抛、永不影响主轮）。 */
export type DiagFn = (stage: string, detail?: Record<string, unknown>) => void;

// ---------------------------------------------------------------- 配置
export interface ExtractConfig {
  /**
   * 总开关。真正的启用判定在 trigger 侧；这里默认 true，方便自测和手动触发。
   * （trigger 应只在配置打开时 enqueue；本模块不做 stage gate。）
   */
  enabled: boolean;
  /**
   * provider 尝试顺序。优先 `spawn`：**干净上下文**，只凭我们拼的 seed 干活；
   * `fork` 作为回落（它会把父会话前缀塞进子会话，隐私面更大，但可用性高）。
   */
  providerOrder: readonly string[];
  /** 写路径模式：legacy=现有 add/reinforce/supersede；dry_run/v2=Spec v2 L2 Reconciler（需显式启用） */
  reconcileMode?: 'legacy' | 'dry_run' | 'v2';
  /** 单 job 最多接受的 ReconcileOp 数（Spec v2 §3.6） */
  maxOpsPerJob?: number;
  /** 输出预算上限（token）。实际取 min(此值, 父会话 maxTokens)（父 >0 时） */
  maxTokens: number;
  /** 单 job 硬超时（ms） */
  timeoutMs: number;
  /** 同时运行的 job 上限（写同一个 SQLite，压低到 2） */
  maxConcurrent: number;
  /** dispose 时等待子会话清理的上限（ms） */
  cleanupTimeoutMs: number;
  /** seed 默认带入最近多少轮（含当前轮） */
  recentTurns: number;
  /** seed 最多多少条 episode */
  maxEpisodes: number;
  /** seed 输入字符预算（prompt 正文） */
  maxInputChars: number;
  /** 每篇项目文档节选上限（字符） */
  maxDocChars: number;
  /** 项目文档总预算（字符） */
  maxDocsChars: number;
  /** 项目根正文节选上限（字符） */
  maxRootBodyChars: number;
  /** 喂给 LLM 的“现有同项目记忆”条数上限 */
  maxExistingMemories: number;
  /** episode 单条截断（按 role 不同，见 seed.ts） */
  maxEpisodeChars: { user: number; assistant: number; tool: number };
  /** 项目内自动落库的最低置信度 */
  autoWriteMinConfidence: number;
  /** 自动 supersede 的最低置信度 */
  supersedeMinConfidence: number;
  /**
   * 新记忆的 `created_at`（以及新 id 的 `mem-YYYYMMDD-*` 日期部分）取该条记忆最早
   * evidence 的 `ts`（原话时刻），而不是提炼运行时刻。
   *
   * 默认 true。设 false 回退旧行为（所有历史塌缩到提炼日）——只在排错时用。
   * 只影响提取器**插入**的 memories 行；`updated_at`、remember 工具、
   * supersede（markSuperseded）的时间语义都不变。
   */
  createdAtFromEvidence: boolean;
  /** 每 session 每小时自动落库上限；超出转候选 */
  autoWritePerHour: number;
  /**
   * **backfill 触发**的 job 每 session 每小时自动落库上限（独立额度，与 autoWritePerHour 互不占用）。
   *
   * 为什么单独一份（2026-11-25）：回填一次要跑很多窗口，判官提炼出的都是 0.8~0.95 的
   * 历史事实；和普通轮次共用 10 条/小时时，回填第二批就被挤进候选
   * （实测 `reason=自动写库超过每小时 10 条上限，转候选` 卡住 7 条 Gyro-L 调优事实）。
   * 计数器按 trigger 分桶：backfill 只统计 trigger='backfill' 的已写数，普通轮次只统计
   * 非 backfill（含 trigger 为空的旧行）。
   *
   * 默认 200；缺失/非法回退本默认值——**绝不回退成 0**（0 上限会把整批写入都变候选）。
   */
  autoWritePerHourBackfill: number;
  /** 本机 host 键（env 事实用） */
  hostId: string;
  /** 后台会话 label（guard 身份 + 列表可见名） */
  label: string;
  /**
   * 子会话用的 agent preset ID；空串 = 不传，继承父方活跃代际（默认，保持旧行为）。
   * 配一个零插件的 preset（如 memory-extractor）可省掉每 job 的 skill-catalog /
   * time-context / runtime-context 注入。
   */
  agentPreset: string;
  /** 允许的工具名（执行期再过滤成只读/写内存工具；默认空=零工具） */
  allowedTools: readonly string[];
}

export const DEFAULT_EXTRACT_CONFIG: ExtractConfig = {
  enabled: true,
  providerOrder: ['spawn', 'fork'],
  maxTokens: 4096,
  timeoutMs: 90_000,
  maxConcurrent: 2,
  cleanupTimeoutMs: 5_000,
  recentTurns: 8,
  maxEpisodes: 300,
  maxInputChars: 12_000,
  reconcileMode: 'legacy',
  maxOpsPerJob: 6,
  maxDocChars: 4_000,
  maxDocsChars: 8_000,
  maxRootBodyChars: 4_000,
  maxExistingMemories: 80,
  maxEpisodeChars: { user: 2_000, assistant: 1_500, tool: 400 },
  autoWriteMinConfidence: 0.8,
  supersedeMinConfidence: 0.8,
  createdAtFromEvidence: true,
  autoWritePerHour: 10,
  autoWritePerHourBackfill: 200,
  hostId: 'local',
  label: 'memory-extractor',
  agentPreset: '',
  allowedTools: [],
};

export function resolveConfig(partial?: Partial<ExtractConfig>): ExtractConfig {
  const merged: ExtractConfig = { ...DEFAULT_EXTRACT_CONFIG, ...(partial ?? {}) };
  merged.maxEpisodeChars = {
    ...DEFAULT_EXTRACT_CONFIG.maxEpisodeChars,
    ...(partial?.maxEpisodeChars ?? {}),
  };
  merged.providerOrder = (partial?.providerOrder ?? DEFAULT_EXTRACT_CONFIG.providerOrder)
    .map((x) => String(x ?? '').trim())
    .filter((x) => x !== '');
  merged.allowedTools = (partial?.allowedTools ?? DEFAULT_EXTRACT_CONFIG.allowedTools)
    .map((x) => String(x ?? '').trim())
    .filter((x) => x !== '');
  // 只认显式 false：缺省/其它垃圾值一律按默认 true（开关默认开启，避免配错就静默丢时间）。
  merged.createdAtFromEvidence = partial?.createdAtFromEvidence !== false;
  merged.agentPreset = typeof partial?.agentPreset === 'string' ? partial.agentPreset.trim() : '';
  return merged;
}

// ---------------------------------------------------------------- job
export type ExtractTrigger = 'turn' | 'idle' | 'manual' | 'backfill';
export type ExtractJobStatus = 'queued' | 'running' | 'done' | 'error' | 'cancelled';

/**
 * 触发方（turn-stopping / 面板 / 手动补档）交给队列的请求。
 *
 * `parentAgent` 只用于 `startActivation` 的归属与路由继承，**不用于读上下文**；
 * seed 一律从 episodes/文档重建。
 */
export interface ExtractJobRequest {
  sessionId: string;
  /** 当前轮（必须是已经落完 episodes 的那一轮） */
  turn: number;
  /** 窗口起点；缺省 = max(1, turn - recentTurns + 1) */
  turnFrom?: number;
  /** 窗口终点；缺省 = turn */
  turnTo?: number;
  trigger?: ExtractTrigger;
  parentAgent?: ParentAgentLike;
  /** 当前轮 signal：只做取消转发，不把 job 生命周期绑在轮上 */
  signal?: AbortSignal;
  /** manual/backfill 允许重跑同一窗口（默认 false，幂等优先） */
  force?: boolean;
}

export interface ExtractJobResult {
  kind: 'success' | 'error' | 'cancelled' | 'duplicate';
  jobId: string;
  sessionId: string;
  turnFrom: number;
  turnTo: number;
  written: number;
  candidates: number;
  merged: number;
  skipped: number;
  inputEpisodes: number;
  tokensIn?: number;
  tokensOut?: number;
  costMs: number;
  /** 本次窗口解析出的项目键（jobs 回写 extract_job.project_key） */
  projectKey?: string | null;
  /** duplicate 时指向已有 job；error 时为错误摘要 */
  reason?: string;
}

export interface EnqueueOutcome {
  accepted: boolean;
  jobId: string;
  sessionId: string;
  turnFrom: number;
  turnTo: number;
  reason?: 'inflight' | 'duplicate' | 'disposed' | 'invalid';
  /** 只给测试/面板等待用；trigger **不要 await** */
  done: Promise<ExtractJobResult>;
}

// ---------------------------------------------------------------- LLM 草稿
export type ExtractTarget = 'child' | 'root' | 'cover' | 'env' | 'global';

export interface DraftEvidence {
  episode_id: number;
  quote: string;
}

export interface DraftEdge {
  rel: string;
  dst: string;
  note?: string;
}

export interface DraftSupersede {
  old_id: string;
  why?: string;
}

export interface DraftItem {
  target: ExtractTarget;
  kind: string;
  title: string;
  summary: string;
  body?: string;
  confidence: number;
  evidence: DraftEvidence[];
  edges?: DraftEdge[];
  supersede?: DraftSupersede;
  contradicts?: DraftSupersede;
  parent_id?: string | null;
}

export interface DraftGlobalCandidate {
  title: string;
  summary: string;
  kind: string;
  reason?: string;
  evidence: DraftEvidence[];
  project_count?: number;
  needs_scope_confirm?: boolean;
}

export interface ExtractDraft {
  items: DraftItem[];
  global_candidates?: DraftGlobalCandidate[];
  notes?: string;
}

/** 校验后、准备落库的条目（evidence 已解析成 episode 行信息）。 */
export interface ValidatedEvidence {
  episodeId: number;
  turn: number;
  quote: string;
  ts: string;
}

export interface ValidatedItem {
  idx: number;
  /** 校验后只可能是 child/root/cover（global 会被降级为候选、env 走 child+kind=env） */
  target: 'child' | 'root' | 'cover';
  kind: MemoryKind;
  title: string;
  summary: string;
  body: string;
  confidence: number;
  evidence: ValidatedEvidence[];
  edges: { rel: string; dst: string }[];
  supersede?: { oldId: string; why: string };
  contradicts?: { oldId: string; why: string };
}

export interface ValidatedGlobal {
  idx: number;
  kind: MemoryKind;
  title: string;
  summary: string;
  reason: string;
  evidence: ValidatedEvidence[];
  projectCount: number;
  needsScopeConfirm: boolean;
}

export interface SkipRecord {
  reason: string;
  title?: string;
  idx?: number;
}

// ---------------------------------------------------------------- apply
export interface ApplyResult {
  written: string[];
  candidates: string[];
  merged: number;
  superseded: string[];
  skipped: SkipRecord[];
  autoWriteLimitHit: boolean;
}

/** seed 产物：给 extract.ts 用的输入与统计。 */
export interface ExtractSeed {
  sessionId: string;
  turnFrom: number;
  turnTo: number;
  projectKey: string | null;
  episodes: SeedEpisode[];
  /** 同项目 active 记忆（apply 去重/supersede/edge 白名单用） */
  existingMemories: ExistingMemoryLite[];
  /** 项目上下文（含 root_memory_id）；未绑定项目时为 null */
  project: ProjectContextLite | null;
  /** 拼好的完整 prompt 正文（system 规则 + 窗口 + 项目上下文 + schema） */
  input: string;
  stats: {
    episodes: number;
    episodeChars: number;
    docs: number;
    docChars: number;
    existingMemories: number;
    chars: number;
    truncatedEpisodes: number;
    truncatedOthers: number;
  };
}

/** 与 seed.ts 的 ExistingMemoryLite 同形（extract/apply 共用）。 */
export interface ExistingMemoryLite {
  id: string;
  parent_id: string | null;
  kind: string;
  scope: string;
  scope_key: string | null;
  title: string;
  summary: string;
  confidence: number;
}

/** seed 侧项目上下文的稳定子集（避免 extract.ts 再查一遍库）。 */
export interface ProjectContextLite {
  key: string;
  name: string;
  kind: string;
  summary: string;
  rootMemoryId: string | null;
  rootTitle: string;
  rootSummary: string;
  rootBody: string;
  docs: { path: string; text: string }[];
}

export interface SeedEpisode {
  id: number;
  turn: number;
  ts: string;
  role: string;
  kind: string | null;
  text: string;
  toolName: string | null;
  /** episodes.meta 原文（JSON 字符串）；seed 归属兜底用它读 cwd */
  meta: string | null;
}
