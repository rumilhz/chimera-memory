/**
 * chimera-memory · 全部类型定义（唯一来源：CONTRACT-v1.md）
 *
 * 约定：
 *  - 只用 const 数组 + 联合类型表示枚举（Node 的类型剥离不支持 enum，见 package.json engines）。
 *  - DDL 里 domains 是 JSON 文本，内存里统一是 string[]；序列化在 store.ts 里做。
 *  - 所有时间戳为 ISO-8601 UTC 字符串（可字典序比较，便于时间窗过滤）。
 */

// ---------------------------------------------------------------- 枚举式字符串
export const MEMORY_KINDS = [
  'constraint', 'fact', 'preference', 'procedure', 'warning', 'decision', 'requirement', 'project', 'env',
] as const;
export type MemoryKind = (typeof MEMORY_KINDS)[number];

export const MEMORY_SCOPES = ['session', 'project', 'global'] as const;
export type MemoryScope = (typeof MEMORY_SCOPES)[number];

/** 注入层：common=常态常识（<=800 字，必中）；environment=环境档；pool=候选池 */
export const MEMORY_LAYERS = ['common', 'environment', 'pool'] as const;
export type MemoryLayer = (typeof MEMORY_LAYERS)[number];

/** 永不删除，只改状态（硬约束 2）；draft 供提案/草稿使用 */
export const MEMORY_STATES = ['active', 'superseded', 'archived', 'draft', 'tombstoned'] as const;
export type MemoryState = (typeof MEMORY_STATES)[number];

/**
 * 易变性分类（Spec v2 §3.1）：决定写路径能否自动 supersede、L1 卡片是否标状态时间。
 * 与 kind 解耦：kind 是内容类别，mutability 是“这条事实有多容易过期”。
 */
export const MEMORY_MUTABILITIES = ['rule', 'decision', 'state', 'fact', 'lesson'] as const;
export type MemoryMutability = (typeof MEMORY_MUTABILITIES)[number];

export const EDGE_RELS = [
  'supersedes', 'contradicts', 'depends', 'refines', 'derived_from', 'parent',
] as const;
export type EdgeRel = (typeof EDGE_RELS)[number];

export const APPLIES = ['always', 'conditional'] as const;
export type Applies = (typeof APPLIES)[number];

/** 召回三打分 + 一扩展（契约 §5） */
export const ROUTES = ['lexical', 'vector', 'exact', 'tag'] as const;
export type Route = (typeof ROUTES)[number];

/**
 * 字面通道的查询语义。
 *  or     默认。任一 bigram 命中即候选，bm25 排序；完整短语出现再给加成（长自然句必须走这条）
 *  phrase 只认完整短语相邻命中（= 真子串，精确但长句会 0 命中）
 *  and    所有 bigram 都必须出现（不保证相邻）
 */
export const LEXICAL_MODES = ['or', 'phrase', 'and'] as const;
export type LexicalMode = (typeof LEXICAL_MODES)[number];

export interface LexicalOptions {
  /** 默认 'or' */
  mode?: LexicalMode;
  /** 可选：只在指定项目 scope_key 内检索（项目内定向召回用；缺省走全库） */
  scopeKeys?: string[];
}

// ---------------------------------------------------------------- 存储行
/** memories 表一行的内存形态 */
export interface MemoryRow {
  /** mem-YYYYMMDD-slug */
  id: string;
  parent_id: string | null;
  kind: MemoryKind;
  scope: MemoryScope;
  scope_key: string | null;
  /**
   * string[]，多值；domain 只做候选扩展 + 软先验，绝不做闸门（硬约束 7）。
   * **必须是数组，不要传 JSON 字符串**（例如 '["a","b"]'）。
   * 为了不被误用，store.insert 做了一层容错：收到 JSON 字符串会先解析，收到逗号串会按逗号切；
   * 但类型上就该给 string[]，容错只是为了不炸。
   */
  domains: string[];
  layer: MemoryLayer;
  state: MemoryState;
  title: string;
  /** <= 80 字 */
  summary: string;
  /** 易变性分类；默认 'fact'（旧行没有该列时由 store 补默认值） */
  mutability?: MemoryMutability;
  /** 状态唯一真相槽，如 net:<device>:uplink / proj:<app>:segment-policy */
  slot_key?: string | null;
  /** 状态/事实成立时间（ISO-8601）；state 类应填 */
  observed_at?: string | null;
  /** 1 = 活跃项目核心目标/决议，压缩后自动锚定 */
  pinned?: number;
  /** 正文相对路径（相对 memoryRoot），只存摘要的条目为 null */
  body_path: string | null;
  content_hash: string | null;
  confidence: number;
  applies: Applies;
  /** 'any' 或具体主机键；不匹配的条目【不参与】，不是降权（契约 §9.8） */
  host: string;
  created_at: string;
  updated_at: string;
  valid_from: string | null;
  valid_until: string | null;
}

/** 档1/档2（常识层/环境档）渲染用的轻量视图，不含正文 */
export interface IndexEntry {
  id: string;
  kind: MemoryKind;
  scope: MemoryScope;
  scope_key: string | null;
  domains: string[];
  layer: MemoryLayer;
  state: MemoryState;
  title: string;
  summary: string;
  applies: Applies;
  host: string;
  hasBody: boolean;
  confidence: number;
  updated_at: string;
  valid_until: string | null;
  mutability?: MemoryMutability;
  slot_key?: string | null;
  observed_at?: string | null;
  pinned?: number;
}

/** 单通道返回的命中。score 越大越好（BM25 取负；cosine 为 [-1,1]） */
export interface Hit {
  id: string;
  score: number;
  route: Route;
  detail?: HitDetail;
  /** 融合后的 RRF 分（召回层 FusedHit 可能带；trace 只记不参与打分） */
  rrf?: number;
  /** 命中过哪些通道（trace 复盘用） */
  routes?: Route[];
  /** 各通道名次（trace 复盘用） */
  ranks?: Partial<Record<Route, number>>;
  /** 命中的召回段下标（SparsePairs 归属用） */
  segs?: number[];
  /** 借阅挂载来源项目名（Spec v2 Q3：L1Card 显式标 [借阅自:项目 | mutability]） */
  borrowedFrom?: string;
}

export interface HitDetail {
  /** FTS5 bm25() 原值（越小越好，通常为负） */
  bm25?: number;
  /** 余弦相似度 */
  cosine?: number;
  /**
   * 字面通道：查询的【完整】bigram 序列在记忆里相邻出现（= 真·子串命中）。
   * OR 模式下这类命中会拿 PHRASE_BOOST 加成，上层可据此区分“整串命中”与“零散词命中”。
   */
  phraseMatched?: boolean;
  /** true 表示这是 AND 兜底（非短语相邻）命中，分数已打折；只在 OR 结果为空时才会出现 */
  fallbackAnd?: boolean;
  /** 实际用于检索的 token（bigram） */
  matched?: string[];
  note?: string;
}

export interface EmbRow {
  id: string;
  model: string | null;
  dim: number;
  /** 已 L2 归一化的 Float32 向量 */
  vec: Float32Array;
  /** 归一化之前的 L2 范数 */
  norm: number;
}

export interface RevRow {
  mem_id: string;
  rev: number;
  ts: string;
  why: string;
  body_path: string | null;
  content_hash: string | null;
}

export interface EdgeRow {
  src: string;
  dst: string;
  rel: EdgeRel;
  note: string | null;
  valid_from: string | null;
  valid_until: string | null;
}

// ---------------------------------------------------------------- 召回（契约 §5）
export interface RecallCtx {
  query: string;
  /** 上一轮的分段标签（可选，仅用于轨迹） */
  seg?: string;
  scope: MemoryScope;
  scope_key: string | null;
  /** 本机 host 键；不匹配 host 的条目不参与 */
  host: string;
  /** 时间窗判定用的“现在”，默认 new Date() */
  now?: Date;
  budget?: Budget;
  /** 每个通道取多少条，默认 20 */
  perChannelK?: number;
  /** 精排后保留几条（在预算内最终注入上限） */
  topN?: number;
  /** 跳过某些通道（调试用，不做对照组实验） */
  skip?: Route[];
}

export interface RecallStats {
  query: string;
  /** 各通道候选条数 */
  channels: Record<Route, number>;
  fused: number;
  admitted: number;
  judged: number;
  injected?: number;
  budgetUsed?: number;
  tookMs: number;
  notes?: string[];
}

export interface RecallResult {
  hits: Hit[];
  stats: RecallStats;
}

// ---------------------------------------------------------------- 注入（契约 §6）
/** 注入分段：常识层 / 环境档 / 候选池；每段保底 1 条（有候选且过阈值才保底） */
export interface Segment {
  id: string;
  label: string;
  /** 该段接受哪些 kind（空=不限） */
  kinds?: MemoryKind[];
  /** 该段接受哪些 layer（空=不限） */
  layers?: MemoryLayer[];
  /** 该段接受哪些 domain（空=不限） */
  domains?: string[];
  /** 该段最少条数（默认 0；契约允许 1，但只有候选过阈值时才保底） */
  min?: number;
  /** 该段最多条数（默认 budget.perSegmentMax） */
  max?: number;
  /** 该段保底/入选的最低分阈值 */
  minScore?: number;
  /** 排序优先级，越小越先 */
  priority?: number;
}

export interface Injection {
  segment: string;
  hitId: string;
  title: string;
  /** 渲染后的注入文本 */
  text: string;
  layer: MemoryLayer;
  score: number;
  /** 占用预算的字符数 */
  chars: number;
}

/**
 * 去重合并记录（PlanResult.deduped 与 TraceRec.deduped 共用）。
 * 复盘口径：keep 是留下的那条，drop 是被并掉的那条，sim 是两条【渲染文本】的 bigram Jaccard。
 * sim 低 + title 相同 = 命中的是"同 title 且分差 < 0.05"规则；sim 高 = 命中的是 0.85 相似度规则。
 */
export interface DedupPair {
  keep: string;
  drop: string;
  sim: number;
}

export interface Budget {
  /** 每轮总预算（字），默认 1500 */
  total: number;
  /** 每段保底条数，默认 1 */
  perSegmentMin: number;
  /** 单段上限条数，默认 4 */
  perSegmentMax: number;
  /** 常识层上限（字），硬约束 <= 800 */
  commonMax: number;
  /** 段保底所需最低分，默认 0（0 表示不看分数，但仍要求“有候选”） */
  minScore: number;
}

/** 契约 §6 的默认预算；不做保底注入：无候选就不注入 */
export const DEFAULT_BUDGET: Budget = {
  total: 1500,
  perSegmentMin: 1,
  perSegmentMax: 4,
  commonMax: 800,
  minScore: 0,
};

// ---------------------------------------------------------------- 监测（契约 §8）
export interface InjectedRef {
  id: string;
  segment?: string;
  score?: number;
  chars?: number;
}

/** 层1 决策轨迹：每轮一条 */
export interface TraceRec {
  turn: number;
  /** 会话 id（面板按 session+turn 定位本轮；旧 trace 行没有这个字段） */
  sessionId?: string;
  ts: string;
  query: string;
  seg?: string;
  standalone?: boolean;
  /** 融合后 top10（带分） */
  candidates: Hit[];
  /** 判官打分（id -> 分数） */
  judgeScores?: Record<string, number>;
  /** 被判官砍掉的 id */
  judgeCut?: string[];
  /**
   * 本轮闸门是否用了判官绝对分（true）还是降级的分位闸（false）。
   * 契约 §8：复盘要能分清"判官觉得没用所以没注入"和"判官没接上、用降级闸闸掉了"。
   */
  judged?: boolean;
  /** 闸门来源：judge_abs=判官绝对阈值；quantile_degraded=判官未接入时的分位降级 */
  gate?: 'judge_abs' | 'quantile_degraded';
  /** 判官绝对阈值（gate=judge_abs 时生效） */
  judgeThreshold?: number;
  /** 运行时校准参数（logit 空间：z/temperature + bias） */
  judgeTemperature?: number;
  judgeBias?: number;
  /**
   * ★ 本轮被去重合并掉的候选（keep 留下 / drop 被并 / sim 相似度）。
   * 为什么必须进 trace：被合并掉的条既不在 injected 里，也不在 judgeCut 里，
   * 没有这个字段复盘时只能看到"少了一条"，无法回答"为什么这条没进"。
   */
  deduped?: DedupPair[];
  injected: InjectedRef[];
  budgetUsed: number;
  budgetTotal: number;
  /** 本轮零注入（无相关记忆，不硬塞） */
  zeroHit?: boolean;
  /** 域分布（A/B/C 不合成单一分数） */
  domains?: Record<string, number>;
  tookMs?: number;
  error?: string;
  /** 判官口径版本（如 usefulness-v2 / qwen3-reranker-modelcard-v1） */
  judgeVersion?: string;
  /** 本轮判官 provider（local|cloud） */
  provider?: string;
  /** 送判官的上下文总字数（B1） */
  contextChars?: number;
  /** 上下文来源：none|prev_turn|intra_turn_head */
  contextSource?: string;
  /** 稀疏配对实际打分数（Spec v2 §3.4） */
  sparsePairCount?: number;
  /** deadline 截断的未打分对数；0/缺省 = 未截断 */
  deadlineCutPairs?: number;
  /** 部分判官超时（已完成批次正常注入，未打分批次放弃） */
  partialTimeout?: boolean;
  /** 本轮被回答引用/被主模型 inspect 的记忆 id */
  citedIds?: string[];
  inspectedIds?: string[];
}

export type FeedbackSignal = 'continue' | 'correct' | 'unknown';

/** 层2 事后归因：三个信号都记，不合成（契约 §8） */
export interface Attrib {
  turn: number;
  memId: string;
  /** A 引用命中：注入条目的独特串出现在下一轮回答里 */
  cited: boolean;
  citedText?: string;
  /** B 用户反馈 */
  feedback: FeedbackSignal;
  /** C 复用：下一轮又被召回 */
  reused: boolean;
}

/** 层3 系统状态 */
export interface SystemStats {
  turns: number;
  zeroHitTurns: number;
  zeroHitRate: number;
  avgInjected: number;
  budgetUtil: number;
  domainHist: Record<string, number>;
}

// ---------------------------------------------------------------- 判官（契约 §7）
export interface JudgeRequest {
  id: string;
  query: string;
  docs: string[];
  max_len?: number;
}

export interface JudgeResponse {
  id: string;
  scores?: number[];
  truncated?: number;
  ms?: number;
  /** 显式失败：TOO_LONG / MODEL_ERROR ...（绝不静默截断） */
  error?: string;
  detail?: string;
}

// ---------------------------------------------------------------- body / frontmatter
export type YamlValue =
  | string
  | number
  | boolean
  | null
  | YamlValue[]
  | { [key: string]: YamlValue };

/** parseDocument 的返回：frontmatter 原样保留未知键，便于往返 */
export interface ParsedDocument {
  frontmatter: Record<string, YamlValue>;
  body: string;
}

/** 记忆正文的六节骨架（body.ts 的 SECTION_SKELETON 是运行时真值） */
export interface BodySections {
  [section: string]: string;
}

// ---------------------------------------------------------------- 账本（硬约束 3）
export type LedgerEvent =
  | { ev: 'insert'; ts: string; id: string; state: string; layer: string; scope: string }
  | { ev: 'state'; ts: string; id: string; from: string; to: string; why: string }
  | {
      ev: 'meta';
      ts: string;
      id: string;
      actor: string;
      fields: Record<string, { from: unknown; to: unknown }>;
      why: string;
    }
  | {
      ev: 'revision';
      ts: string;
      id: string;
      rev: number;
      why: string;
      body_path: string | null;
      content_hash: string | null;
    }
  | { ev: 'edge'; ts: string; src: string; dst: string; rel: EdgeRel; note?: string }
  | { ev: 'embed'; ts: string; id: string; model: string; dim: number };

// ---------------------------------------------------------------- 错误
/**
 * 明确“还没实现”，绝不假装成功。
 * 契约要求向量通道可留接口：searchVector 抛它，而不是返回空数组（返回空数组会被误读成“没有相关记忆”）。
 */
export class NotImplementedError extends Error {
  readonly what: string;
  constructor(what: string, hint?: string) {
    super(hint ? `NOT_IMPLEMENTED: ${what} — ${hint}` : `NOT_IMPLEMENTED: ${what}`);
    this.name = 'NotImplementedError';
    this.what = what;
  }
}

// ---------------------------------------------------------------- 小工具（类型守卫）
export function isMemoryState(v: unknown): v is MemoryState {
  return typeof v === 'string' && (MEMORY_STATES as readonly string[]).includes(v);
}
export function isMemoryMutability(v: unknown): v is MemoryMutability {
  return typeof v === 'string' && (MEMORY_MUTABILITIES as readonly string[]).includes(v);
}
export function isMemoryKind(v: unknown): v is MemoryKind {
  return typeof v === 'string' && (MEMORY_KINDS as readonly string[]).includes(v);
}
export function isMemoryScope(v: unknown): v is MemoryScope {
  return typeof v === 'string' && (MEMORY_SCOPES as readonly string[]).includes(v);
}
export function isMemoryLayer(v: unknown): v is MemoryLayer {
  return typeof v === 'string' && (MEMORY_LAYERS as readonly string[]).includes(v);
}
export function isEdgeRel(v: unknown): v is EdgeRel {
  return typeof v === 'string' && (EDGE_RELS as readonly string[]).includes(v);
}
export function isApplies(v: unknown): v is Applies {
  return typeof v === 'string' && (APPLIES as readonly string[]).includes(v);
}

// ---------------------------------------------------------------- reconcile delta（写路径契约）
/**
 * 写路径（每轮 retrieve-then-reconcile）的模型输出契约。
 *
 * 唯一来源：extract 解析（normalizeDelta）产出、applyDelta 消费、jobs 只透传。
 * 之所以放在 types.ts：apply/jobs/extract 都要引用，避免两份形状漂移。
 *
 * 四种 op：
 *   add        新事实 → 项目内高置信自动落库，其余转候选
 *   reinforce  相关记忆里已有同一事实（memoryId 必填）→ 只补证据，不改写旧条
 *   supersede  单个值被明确替换（memoryId 必填）→ 只在护栏通过时自动替换，否则待审候选
 *   noop       没有 durable 内容 / 已被覆盖且无新证据 → 不写
 *
 * 护栏（契约硬要求）：confidence < 0.8 或出现临时/调试措辞 → status='conflicting'，
 * applyDelta **不得自动 supersede**，只能写候选/冲突记录；旧条保持 active。
 */
export const DELTA_OPS = ['add', 'reinforce', 'supersede', 'noop'] as const;
export type DeltaOp = (typeof DELTA_OPS)[number];

/** 条目状态：ok=可正常参与自动落库判断；conflicting=只进待审候选/冲突。 */
export const DELTA_STATUSES = ['ok', 'conflicting'] as const;
export type DeltaStatus = (typeof DELTA_STATUSES)[number];

/** 一条证据：episodeId 必须在本轮 seed.episodes 里，quote 必须是该 episode 原文连续片段。 */
export interface DeltaEvidence {
  episodeId: number;
  /** 冗余轮号（apply 以 episode 行为准；这里只作模型上下文/诊断） */
  turn: number | null;
  quote: string;
}

export interface DeltaItem {
  op: DeltaOp;
  /** reinforce/supersede 必填；add/noop 为 null */
  memoryId: string | null;
  title: string;
  summary: string;
  kind: string;
  /** 短主题（可选；写库时由 apply 决定映射到 domains 或忽略） */
  topic: string | null;
  body?: string;
  evidence: DeltaEvidence[];
  confidence: number;
  /** 该事实开始生效的时间（ISO；可空 = 以证据轮次为准） */
  validFrom: string | null;
  /** 是否冲突/不确定（低置信或临时调试措辞或模型显式声明） */
  conflicting: boolean;
  /** conflicting 的具体原因（诊断/候选 payload 用） */
  conflictReasons?: string[];
  /** 归一化后的状态（conflicting ⇔ status='conflicting'） */
  status?: DeltaStatus;
  /** supersede/add 的可选理由 */
  reason?: string;
}

export interface ReconcileDelta {
  items: DeltaItem[];
  notes?: string;
}

export function isDeltaOp(v: unknown): v is DeltaOp {
  return typeof v === 'string' && (DELTA_OPS as readonly string[]).includes(v);
}
