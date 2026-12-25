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

import type { Store } from '../core/store.ts';
import { applyDraft } from './apply.ts';
import { createExtractor } from './extract.ts';
import type { Extractor } from './extract.ts';
import {
  createExtractorGuard,
  identityOfFromContext,
  installExtractorGuard,
} from './guard.ts';
import type { ExtractorGuard, GuardAgentLike, GuardHostCtxLike } from './guard.ts';
import { createExtractJobs } from './jobs.ts';
import type { EnqueueTurnInput, ExtractJobs, InternalExtractJobRequest } from './jobs.ts';
import { ensureExtractSchema, extractSchemaReady } from './schema.ts';
import { buildExtractSeed } from './seed.ts';
import type { EmbedClientLike } from '../recall/vector.ts';
import { DEFAULT_EXTRACT_CONFIG, resolveConfig } from './types.ts';
import type {
  DiagFn,
  EnqueueOutcome,
  ExtractConfig,
  ExtractJobRequest,
  ExtractJobResult,
  SubagentsLike,
} from './types.ts';

/** 插件 inject 必须包含这两个服务：subagents（起后台会话）+ tools（装 guard）。 */
export const EXTRACT_INJECT = ['subagents', 'tools'] as const;

export interface ExtractRuntimeOptions {
  store: Store;
  subagents: SubagentsLike;
  /** 有 ctx 时自动装执行期 guard（推荐）；null 只报告未安装，不阻断 */
  ctx?: GuardHostCtxLike | null;
  config?: Partial<ExtractConfig>;
  diag?: DiagFn;
  now?: () => Date;
  /** 召回/新写入补向量用（生产传 GLM 适配器；缺省只走字面/精确，且不写向量） */
  embedClient?: EmbedClientLike | null;
}

export interface ExtractRuntime {
  config: ExtractConfig;
  guard: ExtractorGuard;
  guardInstalled: boolean;
  extractor: Extractor;
  jobs: ExtractJobs;
  /**
   * trigger 唯一入口：同步返回，永不抛、永不 reject。
   *
   * 入参是 `EnqueueTurnInput`（= 旧 `ExtractJobRequest` + 两个可选字段），旧调用方
   * 原样传 `{sessionId, turn, trigger}` 仍然有效：
   *   - `window`：backfill/manual 按窗口入队（{from,to} / {turnFrom,turnTo} / [from,to]）；
   *   - `projectKey`：调用方已知项目键时显式钉死（串行锁/写库都按它；缺省自动解析）。
   */
  enqueueTurn(req: EnqueueTurnInput): EnqueueOutcome;
  /**
   * 判断某个 agent/session 是否属于提取器自己的后台子会话。
   *
   * ⚠️ trigger 与已有钩子**必须**在以下两处先调用它并直接 return：
   *   1. `agent/turn-stopping` —— 否则提取器自己的子会话收轮时也会触发提取（递归）；
   *   2. `agent/pre-step`（现有召回/注入钩子）—— 否则会把"【记忆参考】…"注入进提取器的
   *      prompt，污染 JSON 输出。
   * 身份用 guard 的三重判定（owned/ownedIds/descriptor label），不会误伤普通会话。
   */
  isExtractorAgent(agent: { id?: string; session?: { id?: string; header?: { id?: string } } }): boolean;
  /** 有界关闭；幂等、不抛 */
  dispose(): Promise<void>;
}

/**
 * 装配整套提取器。schema 缺失时**构造期硬失败**（ExtractSchemaError），
 * 让 trigger 在 boot 自证里记录并禁用，而不是每轮静默不写。
 */
export function createExtractRuntime(opts: ExtractRuntimeOptions): ExtractRuntime {
  const config = resolveConfig(opts.config);
  ensureExtractSchema(opts.store);

  const guard = createExtractorGuard({
    allowedTools: () => config.allowedTools,
    labels: new Set<string>([config.label]),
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
    run: (req: InternalExtractJobRequest): Promise<ExtractJobResult> => extractor.runJob(req),
  });

  const isExtractorAgent = (agent: {
    id?: string;
    session?: { id?: string; header?: { id?: string }; snapshotEvents?(): readonly { type?: string; data?: unknown }[] };
  }): boolean => {
    if (!agent) return false;
    try {
      if (guard.isOwned(agent as GuardAgentLike)) return true;
      // label 兜底：agent/created 尚未到达时也能认出来（guard 只对提取器身份返回拒绝）
      return guard({ agent: agent as GuardAgentLike, name: '__extractor_identity_probe__' }) !== undefined;
    } catch {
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
    enqueueTurn(req: EnqueueTurnInput): EnqueueOutcome {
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
      } catch (error) {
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
    async dispose(): Promise<void> {
      try {
        await jobs.dispose();
      } catch {
        /* 有界关闭，绝不抛 */
      }
      if (installed) {
        try {
          await installed.dispose();
        } catch {
          /* 同上 */
        }
      }
    },
  };
}

/** 启动自证用：schema 是否就绪（只探测，不建表）。 */
export function extractReady(store: Store): boolean {
  return extractSchemaReady(store);
}

// ---------------------------------------------------------------- 再导出（trigger/测试用）
export {
  DEFAULT_EXTRACT_CONFIG,
  resolveConfig,
} from './types.ts';
export type {
  ApplyResult,
  DiagFn,
  DraftItem,
  EnqueueOutcome,
  ExtractConfig,
  ExtractDraft,
  ExtractJobRequest,
  ExtractJobResult,
  ExtractSeed,
  ExtractTarget,
  ExtractTrigger,
  ParentAgentLike,
  SubagentsLike,
  ValidatedItem,
} from './types.ts';

export { applyDraft, applyDelta, validateDraft, ExtractValidationError, dedupeKey, bigramJaccard } from './apply.ts';
export type { ApplyDeltaInput } from './apply.ts';
export { buildExtractSeed, buildReconcileSeed, readEpisodes, readExistingMemories, resolveProjectKeyForSession, EXTRACT_OUTPUT_JSON_SCHEMA } from './seed.ts';
export type { ReconcileSeed, ReconcileSeedOptions, ReconcileTrigger } from './seed.ts';
export { createExtractor, Extractor, ExtractRunError, normalizeDelta, parseDraftFromResult, sanitizeModelText } from './extract.ts';
export type { NormalizeDeltaResult } from './extract.ts';
export { createExtractJobs, ExtractJobs } from './jobs.ts';
export type { EnqueueTurnInput, ExtractTurnWindow, InternalExtractJobRequest, RunExtractJob } from './jobs.ts';
export { createExtractorGuard, installExtractorGuard, identityOfFromContext } from './guard.ts';
export type { ExtractorGuard, GuardHostCtxLike } from './guard.ts';
export { ensureExtractSchema, extractSchemaReady, ExtractSchemaError } from './schema.ts';
export { EXTRACT_JOB_COLUMNS, EXTRACT_CANDIDATE_COLUMNS } from './schema.ts';
