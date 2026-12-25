/**
 * src/extract/jobs.ts -- 提取任务队列（BTW SideJobs 同构，按提取器的约束调参）
 *
 * 为什么需要队列：
 *   `agent/turn-stopping` 是 serial 且被宿主 await 的钩子。钩子里**绝不能**等 LLM：
 *   触发方只做「同步补 episode + L0 + enqueue」后立即 return，LLM 全在这个队列里跑。
 *   （本文件不注册任何事件；触发注册由 trigger 负责，见 index.ts 的接口说明。）
 *
 * 硬要求（逐条实现）：
 *   - **single-flight**：同一 session 同一 turn 只有一条任务；in-flight 直接复用；
 *   - **no duplicate**：`extract_job` 里同 (session_id, turn_to) 已有 queued/running/done
 *     记录就不再起（manual/backfill 可 force）；error/cancelled 允许自动重试一次；
 *   - **timeout**：每个 job 一个 AbortController，默认 120s 硬超时；
 *   - **fire-and-forget**：`enqueueTurn()` 同步返回，`done` 永不 reject；
 *   - **status in extract_job**：queued → running → done/error/cancelled，attempts/cost_ms/
 *     counters 全部回写；DB 写失败只写 diag，不影响主轮；
 *   - **项目串行（lead 护栏 (a)）**：同一个 projectKey 同时最多一个 running job。
 *     不是「同 session 串行」就够 —— 两个会话绑到同一项目时，apply 会同时改同一批
 *     memories（尤其 supersede 的旧条状态/valid_until），并发=竞态。
 *     项目键解析顺序与 seed 一致：session_project 绑定 → 最近 episode meta.cwd → workspaceKey；
 *     调用方也可显式传 projectKey 把它钉死。解析不出（null）时只能按 session 串行，不猜；
 *   - **跨项目并发**仍有上限 maxConcurrent（默认 2），避免写同一 SQLite 的争抢。
 *
 * 不做 stage gate / L1 / L2：每一次触发就是一次提取（tier 记为 'host-llm'）。
 */
import { randomBytes } from 'node:crypto';
import { ensureExtractSchema } from "./schema.js";
import { workspaceKey } from "../project/registry.js";
const RETIRED_TTL_MS = 5 * 60_000;
const TIER = 'host-llm';
const MAX_RETRY_ATTEMPTS = 2;
function nowIso(at = new Date()) {
    return at.toISOString();
}
function shortHex() {
    return randomBytes(3).toString('hex');
}
function parseInteger(v) {
    if (typeof v === 'number' && Number.isFinite(v))
        return Math.trunc(v);
    if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v)))
        return Math.trunc(Number(v));
    return null;
}
function resultError(jobId, sessionId, turnFrom, turnTo, reason) {
    return {
        kind: 'error',
        jobId,
        sessionId,
        turnFrom,
        turnTo,
        written: 0,
        candidates: 0,
        merged: 0,
        skipped: 0,
        inputEpisodes: 0,
        costMs: 0,
        reason,
    };
}
function cancelledResult(jobId, sessionId, turnFrom, turnTo, reason) {
    return { ...resultError(jobId, sessionId, turnFrom, turnTo, reason), kind: 'cancelled' };
}
/** 窗口归一化：{from,to} / {turnFrom,turnTo} / [from,to] 三种写法都收。 */
function normalizeWindow(input) {
    const w = input?.window;
    let rawFrom;
    let rawTo;
    if (Array.isArray(w)) {
        rawFrom = w[0];
        rawTo = w[1];
    }
    else if (w && typeof w === 'object') {
        const obj = w;
        rawFrom = obj.from ?? obj.turnFrom;
        rawTo = obj.to ?? obj.turnTo;
    }
    const turnFrom = parseInteger(rawFrom);
    const turnTo = parseInteger(rawTo);
    // 只给窗口时 turn = 窗口终点（backfill 的语义）；窗口终点缺失才退到起点。
    const turn = parseInteger(input?.turn) ?? turnTo ?? turnFrom;
    return { turn, turnFrom, turnTo };
}
function normalizeProjectKey(v) {
    if (typeof v !== 'string')
        return null;
    const s = v.trim();
    return s === '' ? null : s;
}
/** 只读：session_project 当前绑定（主键查询，热路径安全）。 */
function readBoundProjectKey(store, sessionId) {
    try {
        const row = store.database
            .prepare('SELECT project_key FROM session_project WHERE session_id = ?')
            .get(sessionId);
        return normalizeProjectKey(row?.project_key);
    }
    catch {
        return null;
    }
}
/**
 * 队列侧项目键解析（**只读、带兜底、不抛**），顺序与 seed.resolveProjectKeyForSession 一致：
 *   1) session_project 显式/自动绑定；
 *   2) 最近一条 episode 的 meta.cwd → workspaceKey（覆盖「还没绑定但已有 cwd」的会话）。
 * 解析不出返回 null：只按 session 串行，绝不猜项目（宁可少串行，不把项目挂错）。
 */
function resolveProjectKeyForQueue(store, sessionId) {
    const bound = readBoundProjectKey(store, sessionId);
    if (bound !== null)
        return bound;
    try {
        const row = store.database
            .prepare('SELECT meta FROM episodes WHERE session_id = ? ORDER BY turn DESC, id DESC LIMIT 1')
            .get(sessionId);
        const meta = typeof row?.meta === 'string' ? row.meta : '';
        if (meta === '')
            return null;
        const parsed = JSON.parse(meta);
        const cwd = parsed?.cwd;
        if (typeof cwd === 'string' && cwd.trim() !== '')
            return normalizeProjectKey(workspaceKey(cwd));
    }
    catch {
        /* 归属解析失败不影响入队：退化成按 session 串行 */
    }
    return null;
}
export class ExtractJobs {
    store;
    run;
    config;
    diag;
    nowFn;
    onSettled;
    /** key = sessionId#turnTo */
    jobs = new Map();
    retired = new Map();
    sessionActive = new Map();
    /** projectKey → 正在跑的 job（per-project 串行锁；null 项目不进这里） */
    projectActive = new Map();
    queue = [];
    active = new Set();
    disposed = false;
    constructor(opts) {
        this.store = opts.store;
        this.run = opts.run;
        this.config = opts.config;
        this.diag = opts.diag ?? (() => { });
        this.nowFn = opts.now ?? (() => new Date());
        this.onSettled = opts.onSettled;
        // schema 由 store.ts 的 ensureP0Schema 建；这里只校验，缺表立即硬失败（让 trigger 在装配期就知道）
        ensureExtractSchema(this.store);
    }
    get size() {
        return this.active.size + this.queue.length;
    }
    get activeCount() {
        return this.active.size;
    }
    get isDisposed() {
        return this.disposed;
    }
    /**
     * 触发方入口：同步返回，**永不抛、永不 reject**。
     * 调用方（turn-stopping）拿到 handle 后应立即 return，不要 await handle.done。
     */
    enqueueTurn(input) {
        const reqInput = (input ?? {});
        const sessionId = String(reqInput.sessionId ?? '').trim();
        const win = normalizeWindow(reqInput);
        const rawTurn = win.turn;
        if (sessionId === '' || rawTurn === null || rawTurn < 1) {
            const jobId = this.makeJobId();
            return {
                accepted: false,
                jobId,
                sessionId,
                turnFrom: 0,
                turnTo: 0,
                reason: 'invalid',
                done: Promise.resolve(resultError(jobId, sessionId, 0, 0, 'invalid request: sessionId/turn(或 window) 缺失')),
            };
        }
        // 窗口优先级：显式 turnFrom/turnTo 字段 > window > 默认 recentTurns（backfill 传 window 即可）。
        const turnTo = parseInteger(reqInput.turnTo) ?? win.turnTo ?? rawTurn;
        const recent = Math.max(1, Math.trunc(this.config.recentTurns));
        const turnFrom = parseInteger(reqInput.turnFrom) ?? win.turnFrom ?? Math.max(1, turnTo - recent + 1);
        const trigger = reqInput.trigger ?? 'turn';
        const force = reqInput.force === true && (trigger === 'manual' || trigger === 'backfill');
        const key = `${sessionId}#${turnTo}`;
        // 护栏 (a)：per-projectKey 串行锁的键。显式 projectKey 钉死；否则只读解析，解析不出用 null
        // （null 只退化成本 session 串行，不猜项目、不阻塞任何项目）。
        const pinnedProjectKey = normalizeProjectKey(reqInput.projectKey);
        const projectKey = pinnedProjectKey ?? resolveProjectKeyForQueue(this.store, sessionId);
        if (this.disposed) {
            return {
                accepted: false,
                jobId: this.makeJobId(),
                sessionId,
                turnFrom,
                turnTo,
                reason: 'disposed',
                done: Promise.resolve(resultError('', sessionId, turnFrom, turnTo, 'disposed')),
            };
        }
        const inflight = this.jobs.get(key);
        if (inflight) {
            return {
                accepted: false,
                jobId: inflight.id,
                sessionId,
                turnFrom: inflight.turnFrom,
                turnTo: inflight.turnTo,
                reason: 'inflight',
                done: inflight.done,
            };
        }
        const retired = this.retired.get(key);
        if (retired && !force && Date.now() - retired.time < RETIRED_TTL_MS) {
            return {
                accepted: false,
                jobId: retired.result.jobId,
                sessionId,
                turnFrom: retired.result.turnFrom,
                turnTo: retired.result.turnTo,
                reason: 'duplicate',
                done: Promise.resolve({ ...retired.result, kind: retired.result.kind === 'error' ? 'duplicate' : retired.result.kind }),
            };
        }
        const existing = this.findExistingJob(sessionId, turnTo);
        if (existing && !force) {
            const status = String(existing.status ?? '');
            const attempts = Number(existing.attempts ?? 0) || 0;
            const retryable = (status === 'error' || status === 'cancelled') && attempts < MAX_RETRY_ATTEMPTS;
            if (!retryable) {
                this.diag('extract-job-duplicate', { sessionId, turnTo, existingJobId: existing.id, status });
                const result = {
                    ...resultError(String(existing.id), sessionId, turnFrom, turnTo, `duplicate: existing job status=${status}`),
                    kind: 'duplicate',
                };
                return {
                    accepted: false,
                    jobId: String(existing.id),
                    sessionId,
                    turnFrom,
                    turnTo,
                    reason: 'duplicate',
                    done: Promise.resolve(result),
                };
            }
        }
        const jobId = this.makeJobId();
        this.insertQueuedRow(jobId, sessionId, trigger, turnFrom, turnTo, projectKey);
        const controller = new AbortController();
        let resolveDone;
        const done = new Promise((resolve) => {
            resolveDone = resolve;
        });
        const turnSignal = reqInput.signal;
        const onTurnAbort = () => {
            try {
                controller.abort(turnSignal?.reason ?? new Error('extract: turn aborted'));
            }
            catch {
                /* ignore */
            }
        };
        let detachTurn = () => { };
        if (turnSignal) {
            if (turnSignal.aborted)
                onTurnAbort();
            else {
                turnSignal.addEventListener('abort', onTurnAbort, { once: true });
                detachTurn = () => turnSignal.removeEventListener('abort', onTurnAbort);
            }
        }
        const req = {
            sessionId,
            turn: rawTurn,
            turnFrom,
            turnTo,
            trigger,
            parentAgent: reqInput.parentAgent,
            force,
            jobId,
            projectKey,
            signal: controller.signal,
        };
        const job = {
            key,
            id: jobId,
            sessionId,
            projectKey,
            projectKeyPinned: pinnedProjectKey !== null,
            turnFrom,
            turnTo,
            trigger,
            req,
            controller,
            detachTurn,
            done,
            resolveDone,
            startedAt: 0,
            settled: false,
        };
        job.done = done.then((result) => {
            // fire-and-forget：调用方即使不 catch 也不会产生 unhandledRejection
            return result;
        });
        this.jobs.set(key, job);
        this.queue.push(job);
        this.pump();
        return { accepted: true, jobId, sessionId, turnFrom, turnTo, done: job.done };
    }
    /** 面板/测试：查某 session 最近一次 job 的状态。 */
    query(sessionId, turnTo) {
        const target = parseInteger(turnTo);
        for (const job of this.jobs.values()) {
            if (job.sessionId !== sessionId)
                continue;
            if (target !== null && job.turnTo !== target)
                continue;
            return { state: 'active', jobId: job.id };
        }
        for (const [key, item] of this.retired) {
            if (!key.startsWith(sessionId + '#'))
                continue;
            if (target !== null && item.result.turnTo !== target)
                continue;
            return { state: 'done', jobId: item.result.jobId };
        }
        return { state: 'not-found' };
    }
    /**
     * 面板/测试/重启核对：从 extract_job 读某 job 的**持久**状态。
     * （内存 query() 只覆盖本进程；重启后状态以这张表为准。）
     */
    jobStatus(jobId) {
        try {
            const row = this.store.database
                .prepare(`SELECT id, session_id, project_key, trigger, tier, turn, turn_from, turn_to, status, attempts,
                  error, input_episodes, candidates, written, cost_ms, created_at, updated_at
             FROM extract_job WHERE id = ?`)
                .get(String(jobId ?? ''));
            if (!row)
                return null;
            const str = (v) => (v === null || v === undefined ? '' : String(v));
            const nul = (v) => (v === null || v === undefined ? null : String(v));
            return {
                jobId: str(row.id),
                sessionId: str(row.session_id),
                projectKey: nul(row.project_key),
                trigger: str(row.trigger),
                tier: str(row.tier),
                turn: Number(row.turn ?? 0) || 0,
                turnFrom: Number(row.turn_from ?? 0) || 0,
                turnTo: Number(row.turn_to ?? 0) || 0,
                status: str(row.status),
                attempts: Number(row.attempts ?? 0) || 0,
                error: nul(row.error),
                inputEpisodes: parseInteger(row.input_episodes),
                candidates: parseInteger(row.candidates),
                written: parseInteger(row.written),
                costMs: parseInteger(row.cost_ms),
                createdAt: nul(row.created_at),
                updatedAt: nul(row.updated_at),
            };
        }
        catch (error) {
            this.diag('extract-job-db-read-failed', { jobId, error: String(error) });
            return null;
        }
    }
    /** 有界关闭：abort 全部、排队项标 cancelled、等 cleanup 上限，绝不抛。 */
    async dispose() {
        if (this.disposed)
            return;
        this.disposed = true;
        // 1) 排队但尚未开始的：直接结算为 cancelled（否则它们的 done 永远不算）
        const queued = this.queue.splice(0);
        await Promise.allSettled(queued.map((job) => this.settle(job, cancelledResult(job.id, job.sessionId, job.turnFrom, job.turnTo, 'disposed'))));
        // 2) 正在跑的：abort 后等 cleanup 上限
        const pending = [...this.active];
        for (const job of pending) {
            try {
                job.controller.abort(new Error('extract jobs disposed'));
            }
            catch {
                /* ignore */
            }
        }
        const deadline = new Promise((resolve) => {
            const timer = setTimeout(resolve, this.config.cleanupTimeoutMs);
            timer.unref?.();
        });
        await Promise.race([Promise.allSettled(pending.map((j) => j.done)).then(() => undefined), deadline]);
        // 3) 宿主侧没响应 abort 的（例如 run 卡在 startActivation）：从内存表摘掉并标 cancelled
        for (const job of pending) {
            if (!job.settled) {
                job.settled = true;
                this.jobs.delete(job.key);
                this.sessionActive.delete(job.sessionId);
                if (job.projectKey !== null && this.projectActive.get(job.projectKey) === job) {
                    this.projectActive.delete(job.projectKey);
                }
                this.active.delete(job);
                this.updateRow(job.id, {
                    status: 'cancelled',
                    error: 'cancelled: disposed before settle',
                    cost_ms: 0,
                });
                job.resolveDone(cancelledResult(job.id, job.sessionId, job.turnFrom, job.turnTo, 'disposed'));
                try {
                    job.detachTurn();
                }
                catch {
                    /* ignore */
                }
            }
        }
        this.retired.clear();
    }
    // ------------------------------------------------------------ 调度
    /**
     * 调度一次队列。三道闸（按代价从低到高）：
     *   1) 同 session 串行：同一会话的多轮提取不并发（保持原有语义）；
     *   2) **同 projectKey 串行（lead 护栏 (a)）**：不同会话绑到同一项目也不并发，
     *      否则 apply 会同时 supersede 同一批旧条 / 并发写同一项目记忆图；
     *   3) 全局 maxConcurrent：写同一个 SQLite，压低并发。
     * attempted 防止「被项目闸挡下的 job 立刻被本次循环再次检查」造成死循环。
     */
    pump() {
        if (this.disposed)
            return;
        const max = Math.max(1, this.config.maxConcurrent);
        const attempted = new Set();
        let i = 0;
        while (i < this.queue.length && this.active.size < max) {
            const job = this.queue[i];
            if (attempted.has(job)) {
                i++;
                continue;
            }
            attempted.add(job);
            if (this.sessionActive.has(job.sessionId)) {
                i++;
                continue;
            }
            const projectKey = this.projectKeyOf(job);
            if (projectKey !== null && this.projectActive.has(projectKey)) {
                this.diag('extract-job-project-busy', {
                    jobId: job.id,
                    sessionId: job.sessionId,
                    projectKey,
                    runningJobId: this.projectActive.get(projectKey)?.id ?? null,
                });
                i++;
                continue;
            }
            this.queue.splice(i, 1);
            this.start(job, projectKey);
        }
    }
    /**
     * 解析 job 的串行项目键：
     *   - 调用方显式给过 projectKey → 不重解析（锁稳定，避免 enqueue/start 两次解析不一致）；
     *   - 否则每次调度都重读绑定（入队到真正开跑之间绑定可能变；以开跑时为准更安全）。
     * 解析不出返回 null：该 job 只按 session 串行，绝不猜项目。
     */
    projectKeyOf(job) {
        if (job.projectKeyPinned)
            return job.projectKey;
        const resolved = resolveProjectKeyForQueue(this.store, job.sessionId);
        job.projectKey = resolved;
        return resolved;
    }
    start(job, projectKey) {
        if (this.disposed) {
            void this.settle(job, cancelledResult(job.id, job.sessionId, job.turnFrom, job.turnTo, 'disposed'));
            return;
        }
        this.active.add(job);
        this.sessionActive.set(job.sessionId, job);
        job.projectKey = projectKey;
        job.req.projectKey = projectKey;
        if (projectKey !== null)
            this.projectActive.set(projectKey, job);
        job.startedAt = Date.now();
        job.req.startedAt = job.startedAt;
        this.updateRow(job.id, {
            status: 'running',
            attempts_delta: 1,
            ...(projectKey !== null ? { project_key: projectKey } : {}),
        });
        this.diag('extract-job-start', {
            jobId: job.id,
            sessionId: job.sessionId,
            projectKey,
            turns: `${job.turnFrom}..${job.turnTo}`,
            trigger: job.trigger,
        });
        if (this.config.timeoutMs > 0) {
            job.timer = setTimeout(() => {
                try {
                    job.controller.abort(new Error(`extract job timeout after ${this.config.timeoutMs}ms`));
                }
                catch {
                    /* ignore */
                }
            }, this.config.timeoutMs);
            job.timer.unref?.();
        }
        const runPromise = Promise.resolve()
            .then(() => this.run(job.req))
            .then((result) => this.normalizeResult(job, result))
            .catch((error) => resultError(job.id, job.sessionId, job.turnFrom, job.turnTo, error instanceof Error ? error.message : String(error)));
        // 超时/取消：run 不保证响应 signal 时也要尽快收尾（子会话在 extract.ts 里有界 dispose）
        const abortPromise = new Promise((resolve) => {
            const onAbort = () => {
                resolve(cancelledResult(job.id, job.sessionId, job.turnFrom, job.turnTo, 'aborted'));
            };
            if (job.controller.signal.aborted)
                onAbort();
            else
                job.controller.signal.addEventListener('abort', onAbort, { once: true });
        });
        void Promise.race([runPromise, abortPromise])
            .then((result) => this.settle(job, result))
            .catch((error) => {
            void this.settle(job, resultError(job.id, job.sessionId, job.turnFrom, job.turnTo, error instanceof Error ? error.message : String(error)));
        });
    }
    normalizeResult(job, raw) {
        if (job.controller.signal.aborted) {
            return cancelledResult(job.id, job.sessionId, job.turnFrom, job.turnTo, 'aborted');
        }
        if (!raw || typeof raw !== 'object') {
            return resultError(job.id, job.sessionId, job.turnFrom, job.turnTo, 'run 返回空结果');
        }
        return {
            ...raw,
            jobId: job.id,
            sessionId: job.sessionId,
            turnFrom: job.turnFrom,
            turnTo: job.turnTo,
            written: Number(raw.written ?? 0) || 0,
            candidates: Number(raw.candidates ?? 0) || 0,
            merged: Number(raw.merged ?? 0) || 0,
            skipped: Number(raw.skipped ?? 0) || 0,
            inputEpisodes: Number(raw.inputEpisodes ?? 0) || 0,
            costMs: Number.isFinite(raw.costMs) ? Number(raw.costMs) : Date.now() - job.startedAt,
        };
    }
    async settle(job, result) {
        if (job.settled)
            return;
        job.settled = true;
        if (job.timer)
            clearTimeout(job.timer);
        try {
            job.detachTurn();
        }
        catch {
            /* ignore */
        }
        const status = job.controller.signal.aborted
            ? 'cancelled'
            : result.kind === 'success'
                ? 'done'
                : result.kind === 'cancelled'
                    ? 'cancelled'
                    : 'error';
        const finalResult = status === 'cancelled' && result.kind !== 'duplicate'
            ? { ...result, kind: 'cancelled' }
            : result;
        this.updateRow(job.id, {
            status,
            // run 没回写 projectKey 时保留开跑时解析到的键（不要用 null 覆盖掉）
            project_key: result.projectKey ?? job.projectKey ?? null,
            input_episodes: finalResult.inputEpisodes,
            candidates: finalResult.candidates,
            written: finalResult.written,
            tokens_in: finalResult.tokensIn ?? null,
            tokens_out: finalResult.tokensOut ?? null,
            cost_ms: finalResult.costMs,
            error: status === 'error' ? String(finalResult.reason ?? 'extract failed').slice(0, 1_000) : null,
        });
        this.diag('extract-job-settle', {
            jobId: job.id,
            sessionId: job.sessionId,
            trigger: job.trigger,
            turns: `${job.turnFrom}..${job.turnTo}`,
            status,
            inputEpisodes: finalResult.inputEpisodes,
            candidates: finalResult.candidates,
            written: finalResult.written,
            merged: finalResult.merged,
            skipped: finalResult.skipped,
            tokensIn: finalResult.tokensIn ?? null,
            tokensOut: finalResult.tokensOut ?? null,
            ms: finalResult.costMs,
            error: finalResult.reason ?? null,
        });
        this.active.delete(job);
        this.jobs.delete(job.key);
        if (this.sessionActive.get(job.sessionId) === job)
            this.sessionActive.delete(job.sessionId);
        // 释放 projectKey 串行锁，然后立刻 pump：同项目的下一个 job 才能开跑。
        if (job.projectKey !== null && this.projectActive.get(job.projectKey) === job) {
            this.projectActive.delete(job.projectKey);
        }
        this.retired.set(job.key, { result: finalResult, time: Date.now() });
        this.pruneRetired();
        job.resolveDone(finalResult);
        try {
            this.onSettled?.(finalResult, job.req);
        }
        catch {
            /* 回调不许影响收尾 */
        }
        this.pump();
    }
    // ------------------------------------------------------------ DB
    makeJobId() {
        const at = this.nowFn();
        const stamp = `${at.getFullYear()}${String(at.getMonth() + 1).padStart(2, '0')}${String(at.getDate()).padStart(2, '0')}`;
        try {
            const stmt = this.store.database.prepare('SELECT id FROM extract_job WHERE id = ?');
            for (let i = 0; i < 5; i++) {
                const id = `exj-${stamp}-${shortHex()}`;
                const hit = stmt.get(id);
                if (!hit)
                    return id;
            }
        }
        catch {
            /* 表不可用时退回随机 id */
        }
        return `exj-${stamp}-${shortHex()}`;
    }
    findExistingJob(sessionId, turnTo) {
        try {
            const row = this.store.database
                .prepare(`SELECT id, session_id, project_key, trigger, tier, turn, turn_from, turn_to, status, attempts,
                  input_episodes, candidates, written, tokens_in, tokens_out, cost_ms, error
             FROM extract_job
            WHERE session_id = ? AND turn_to = ?
            ORDER BY created_at DESC
            LIMIT 1`)
                .get(sessionId, turnTo);
            if (!row)
                return null;
            const str = (v) => (v === null || v === undefined ? '' : String(v));
            return {
                id: str(row.id),
                session_id: str(row.session_id),
                project_key: row.project_key === null || row.project_key === undefined ? null : String(row.project_key),
                trigger: str(row.trigger),
                tier: str(row.tier),
                turn: Number(row.turn ?? 0) || 0,
                turn_from: Number(row.turn_from ?? 0) || 0,
                turn_to: Number(row.turn_to ?? 0) || 0,
                status: str(row.status),
                attempts: Number(row.attempts ?? 0) || 0,
                input_episodes: parseInteger(row.input_episodes),
                candidates: parseInteger(row.candidates),
                written: parseInteger(row.written),
                tokens_in: parseInteger(row.tokens_in),
                tokens_out: parseInteger(row.tokens_out),
                cost_ms: parseInteger(row.cost_ms),
                error: row.error === null || row.error === undefined ? null : String(row.error),
            };
        }
        catch (error) {
            this.diag('extract-job-db-read-failed', { sessionId, turnTo, error: String(error) });
            return null;
        }
    }
    insertQueuedRow(jobId, sessionId, trigger, turnFrom, turnTo, projectKey = null) {
        const ts = nowIso(this.nowFn());
        try {
            this.store.database
                .prepare(`INSERT INTO extract_job(
             id, session_id, project_key, trigger, tier, turn, turn_from, turn_to, status, attempts, created_at, updated_at
           ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
                .run(jobId, sessionId, projectKey, trigger, TIER, turnTo, turnFrom, turnTo, 'queued', 0, ts, ts);
        }
        catch (error) {
            this.diag('extract-job-db-insert-failed', { jobId, sessionId, error: String(error) });
        }
    }
    updateRow(jobId, patch) {
        const sets = [];
        const values = [];
        if (patch.status !== undefined) {
            sets.push('status = ?');
            values.push(patch.status);
        }
        if (patch.project_key !== undefined) {
            sets.push('project_key = ?');
            values.push(patch.project_key);
        }
        if (patch.attempts_delta !== undefined) {
            sets.push('attempts = attempts + ?');
            values.push(patch.attempts_delta);
        }
        if (patch.input_episodes !== undefined) {
            sets.push('input_episodes = ?');
            values.push(patch.input_episodes);
        }
        if (patch.candidates !== undefined) {
            sets.push('candidates = ?');
            values.push(patch.candidates);
        }
        if (patch.written !== undefined) {
            sets.push('written = ?');
            values.push(patch.written);
        }
        if (patch.tokens_in !== undefined) {
            sets.push('tokens_in = ?');
            values.push(patch.tokens_in);
        }
        if (patch.tokens_out !== undefined) {
            sets.push('tokens_out = ?');
            values.push(patch.tokens_out);
        }
        if (patch.cost_ms !== undefined) {
            sets.push('cost_ms = ?');
            values.push(patch.cost_ms);
        }
        if (patch.error !== undefined) {
            sets.push('error = ?');
            values.push(patch.error);
        }
        sets.push('updated_at = ?');
        values.push(nowIso(this.nowFn()));
        if (sets.length === 1)
            return;
        try {
            this.store.database
                .prepare(`UPDATE extract_job SET ${sets.join(', ')} WHERE id = ?`)
                .run(...values, jobId);
        }
        catch (error) {
            this.diag('extract-job-db-update-failed', { jobId, error: String(error) });
        }
    }
    pruneRetired() {
        const cutoff = Date.now() - RETIRED_TTL_MS;
        for (const [key, item] of this.retired) {
            if (item.time < cutoff || this.retired.size > 500)
                this.retired.delete(key);
        }
    }
}
/** 便利工厂（trigger 直接用这个）。 */
export function createExtractJobs(opts) {
    return new ExtractJobs(opts);
}
