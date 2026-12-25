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
];
export const MEMORY_SCOPES = ['session', 'project', 'global'];
/** 注入层：common=常态常识（<=800 字，必中）；environment=环境档；pool=候选池 */
export const MEMORY_LAYERS = ['common', 'environment', 'pool'];
/** 永不删除，只改状态（硬约束 2）；draft 供提案/草稿使用 */
export const MEMORY_STATES = ['active', 'superseded', 'archived', 'draft', 'tombstoned'];
/**
 * 易变性分类（Spec v2 §3.1）：决定写路径能否自动 supersede、L1 卡片是否标状态时间。
 * 与 kind 解耦：kind 是内容类别，mutability 是“这条事实有多容易过期”。
 */
export const MEMORY_MUTABILITIES = ['rule', 'decision', 'state', 'fact', 'lesson'];
export const EDGE_RELS = [
    'supersedes', 'contradicts', 'depends', 'refines', 'derived_from', 'parent',
];
export const APPLIES = ['always', 'conditional'];
/** 召回三打分 + 一扩展（契约 §5） */
export const ROUTES = ['lexical', 'vector', 'exact', 'tag'];
/**
 * 字面通道的查询语义。
 *  or     默认。任一 bigram 命中即候选，bm25 排序；完整短语出现再给加成（长自然句必须走这条）
 *  phrase 只认完整短语相邻命中（= 真子串，精确但长句会 0 命中）
 *  and    所有 bigram 都必须出现（不保证相邻）
 */
export const LEXICAL_MODES = ['or', 'phrase', 'and'];
/** 契约 §6 的默认预算；不做保底注入：无候选就不注入 */
export const DEFAULT_BUDGET = {
    total: 1500,
    perSegmentMin: 1,
    perSegmentMax: 4,
    commonMax: 800,
    minScore: 0,
};
// ---------------------------------------------------------------- 错误
/**
 * 明确“还没实现”，绝不假装成功。
 * 契约要求向量通道可留接口：searchVector 抛它，而不是返回空数组（返回空数组会被误读成“没有相关记忆”）。
 */
export class NotImplementedError extends Error {
    what;
    constructor(what, hint) {
        super(hint ? `NOT_IMPLEMENTED: ${what} — ${hint}` : `NOT_IMPLEMENTED: ${what}`);
        this.name = 'NotImplementedError';
        this.what = what;
    }
}
// ---------------------------------------------------------------- 小工具（类型守卫）
export function isMemoryState(v) {
    return typeof v === 'string' && MEMORY_STATES.includes(v);
}
export function isMemoryMutability(v) {
    return typeof v === 'string' && MEMORY_MUTABILITIES.includes(v);
}
export function isMemoryKind(v) {
    return typeof v === 'string' && MEMORY_KINDS.includes(v);
}
export function isMemoryScope(v) {
    return typeof v === 'string' && MEMORY_SCOPES.includes(v);
}
export function isMemoryLayer(v) {
    return typeof v === 'string' && MEMORY_LAYERS.includes(v);
}
export function isEdgeRel(v) {
    return typeof v === 'string' && EDGE_RELS.includes(v);
}
export function isApplies(v) {
    return typeof v === 'string' && APPLIES.includes(v);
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
export const DELTA_OPS = ['add', 'reinforce', 'supersede', 'noop'];
/** 条目状态：ok=可正常参与自动落库判断；conflicting=只进待审候选/冲突。 */
export const DELTA_STATUSES = ['ok', 'conflicting'];
export function isDeltaOp(v) {
    return typeof v === 'string' && DELTA_OPS.includes(v);
}
