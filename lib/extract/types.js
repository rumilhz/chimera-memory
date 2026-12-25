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
export const DEFAULT_EXTRACT_CONFIG = {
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
export function resolveConfig(partial) {
    const merged = { ...DEFAULT_EXTRACT_CONFIG, ...(partial ?? {}) };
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
