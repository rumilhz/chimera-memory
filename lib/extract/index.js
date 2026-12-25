/**
 * src/extract/index.ts -- 后台提取器的公开入口（trigger 只需要碰这里）
 *
 * ## 给 trigger 的接口契约（P0）
 *
 * 装配（插件 apply 里一次）：
 * ```ts
 * import { createExtractRuntime, EXTRACT_INJECT } from './extract/index.ts'
 * export const inject = [...oldInject, ...EXTRACT_INJECT]   // = ['subagents','tools']
 * const runtime = createExtractRuntime({
 *   ctx,                       // 提供 ctx.tools.guard / ctx.on；用于装 guard
 *   store,                     // 同一个 Store（schema 由 store.ts 的 ensureP0Schema 保证）
 *   subagents: ctx.subagents,  // 宿主服务
 *   config: config.extract,    // 可选；默认见 DEFAULT_EXTRACT_CONFIG
 *   diag,                      // 可选；写 _meta/extract-trace.jsonl 的函数
 * })
 * ctx.effect(() => () => runtime.dispose())   // 卸载时有界清理
 * ```
 *
 * 每轮触发（`agent/turn-stopping`，serial；**只做同步小活**）：
 * ```ts
 * ctx.on('agent/turn-stopping', (payload) => {
 *   const sessionId = String(payload.agent.session?.header?.id ?? payload.agent.id ?? '')
 *   try {
 *     // ① 同步补本轮 episode（assistant/tool 摘要，hash 与 prestep 一致）——不在本模块
 *     // ②（可选）同步 L0 规则——不在本模块
 *     // ③ 入队后立刻返回，绝不 await
 *     runtime.enqueueTurn({
 *       sessionId,
 *       turn: payload.turn,
 *       parentAgent: payload.agent,
 *       signal: payload.signal,   // 只做取消转发
 *       trigger: 'turn',
 *     })
 *   } catch { // 永不把异常抛给宿主
 *   }
 * })
 * ```
 *
 * 其余可选入口：`runtime.enqueueTurn({trigger:'manual', force:true, ...})`（面板补跑）、
 * `runtime.enqueueTurn({trigger:'backfill', window:{from:1,to:20}, projectKey, force:true})`
 * （回填：**只入队**，与 turn 触发走同一条写路径，不直接写库）、
 * `runtime.jobs.query(sessionId, turnTo)`（状态）、`runtime.dispose()`。
 *
 * ## 触发方**不要**做的事
 *   - 不要 await `handle.done`（turn-stopping 会被拖慢；后台任务自己跑）；
 *   - 不要在钩子里 await 任何网络/LLM；
 *   - 不要自己写 extract_job/extract_candidate（jobs/apply 是唯一入口）；
 *   - 不要往父会话写消息（本模块所有路径都不写）。
 */
import { applyDraft } from "./apply.js";
import { createExtractor } from "./extract.js";
import { createExtractorGuard, identityOfFromContext, installExtractorGuard, } from "./guard.js";
import { createExtractJobs } from "./jobs.js";
import { ensureExtractSchema, extractSchemaReady } from "./schema.js";
import { buildExtractSeed } from "./seed.js";
import { DEFAULT_EXTRACT_CONFIG, resolveConfig } from "./types.js";
/** 插件 inject 必须包含这两个服务：subagents（起后台会话）+ tools（装 guard）。 */
export const EXTRACT_INJECT = ['subagents', 'tools'];
/**
 * 装配整套提取器。schema 缺失时**构造期硬失败**（ExtractSchemaError），
 * 让 trigger 在 boot 自证里记录并禁用，而不是每轮静默不写。
 */
export function createExtractRuntime(opts) {
    const config = resolveConfig(opts.config);
    ensureExtractSchema(opts.store);
    const guard = createExtractorGuard({
        allowedTools: () => config.allowedTools,
        labels: new Set([config.label]),
        identityOf: identityOfFromContext(opts.ctx ?? null),
    });
    const installed = opts.ctx ? installExtractorGuard(opts.ctx, guard) : null;
    const extractor = createExtractor({
        store: opts.store,
        subagents: opts.subagents,
        config,
        guard,
        diag: opts.diag,
        now: opts.now,
        embedClient: opts.embedClient ?? null,
    });
    const jobs = createExtractJobs({
        store: opts.store,
        config,
        diag: opts.diag,
        now: opts.now,
        run: (req) => extractor.runJob(req),
    });
    const isExtractorAgent = (agent) => {
        if (!agent)
            return false;
        try {
            if (guard.isOwned(agent))
                return true;
            // label 兜底：agent/created 尚未到达时也能认出来（guard 只对提取器身份返回拒绝）
            return guard({ agent: agent, name: '__extractor_identity_probe__' }) !== undefined;
        }
        catch {
            return false;
        }
    };
    return {
        config,
        guard,
        guardInstalled: installed !== null,
        extractor,
        jobs,
        isExtractorAgent,
        enqueueTurn(req) {
            try {
                // 防递归：提取器自己的子会话收轮时即使 trigger 漏判，也不在这里再起一个提取器。
                if (isExtractorAgent({ id: req?.sessionId })) {
                    opts.diag?.('extract-skip-self', { sessionId: req?.sessionId });
                    const turn = Number(req?.turn ?? 0) || 0;
                    return {
                        accepted: false,
                        jobId: '',
                        sessionId: String(req?.sessionId ?? ''),
                        turnFrom: turn,
                        turnTo: turn,
                        reason: 'invalid',
                        done: Promise.resolve({
                            kind: 'duplicate',
                            jobId: '',
                            sessionId: String(req?.sessionId ?? ''),
                            turnFrom: turn,
                            turnTo: turn,
                            written: 0,
                            candidates: 0,
                            merged: 0,
                            skipped: 0,
                            inputEpisodes: 0,
                            costMs: 0,
                            reason: 'extractor session is excluded from extraction',
                        }),
                    };
                }
                return jobs.enqueueTurn(req);
            }
            catch (error) {
                const sessionId = String(req?.sessionId ?? '');
                const jobId = '';
                opts.diag?.('extract-enqueue-failed', {
                    sessionId,
                    error: error instanceof Error ? error.message.slice(0, 300) : String(error).slice(0, 300),
                });
                return {
                    accepted: false,
                    jobId,
                    sessionId,
                    turnFrom: Number(req?.turnFrom ?? req?.turn ?? 0) || 0,
                    turnTo: Number(req?.turnTo ?? req?.turn ?? 0) || 0,
                    reason: 'invalid',
                    done: Promise.resolve({
                        kind: 'error',
                        jobId,
                        sessionId,
                        turnFrom: 0,
                        turnTo: 0,
                        written: 0,
                        candidates: 0,
                        merged: 0,
                        skipped: 0,
                        inputEpisodes: 0,
                        costMs: 0,
                        reason: error instanceof Error ? error.message : String(error),
                    }),
                };
            }
        },
        async dispose() {
            try {
                await jobs.dispose();
            }
            catch {
                /* 有界关闭，绝不抛 */
            }
            if (installed) {
                try {
                    await installed.dispose();
                }
                catch {
                    /* 同上 */
                }
            }
        },
    };
}
/** 启动自证用：schema 是否就绪（只探测，不建表）。 */
export function extractReady(store) {
    return extractSchemaReady(store);
}
// ---------------------------------------------------------------- 再导出（trigger/测试用）
export { DEFAULT_EXTRACT_CONFIG, resolveConfig, } from "./types.js";
export { applyDraft, applyDelta, validateDraft, ExtractValidationError, dedupeKey, bigramJaccard } from "./apply.js";
export { buildExtractSeed, buildReconcileSeed, readEpisodes, readExistingMemories, resolveProjectKeyForSession, EXTRACT_OUTPUT_JSON_SCHEMA } from "./seed.js";
export { createExtractor, Extractor, ExtractRunError, normalizeDelta, parseDraftFromResult, sanitizeModelText } from "./extract.js";
export { createExtractJobs, ExtractJobs } from "./jobs.js";
export { createExtractorGuard, installExtractorGuard, identityOfFromContext } from "./guard.js";
export { ensureExtractSchema, extractSchemaReady, ExtractSchemaError } from "./schema.js";
export { EXTRACT_JOB_COLUMNS, EXTRACT_CANDIDATE_COLUMNS } from "./schema.js";
