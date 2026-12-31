import { randomUUID } from 'node:crypto';
import { DEFAULT_SYSTEM_PROMPT, extractScoresJson, probToLogit } from "./llm.js";
function cleanText(v, fallback = '') {
    return typeof v === 'string' && v.trim() !== '' ? v.trim() : fallback;
}
function errorText(e) {
    return String(e?.message ?? e ?? 'unknown error').slice(0, 300);
}
function withTimeout(work, timeoutMs, message) {
    const promise = Promise.resolve(work);
    let timer;
    try {
        return Promise.race([
            promise,
            new Promise((_resolve, reject) => {
                timer = setTimeout(() => reject(new Error(message)), Math.max(1, timeoutMs));
            }),
        ]);
    }
    finally {
        // Attach a handler even when the timeout wins so a late rejection is observed.
        promise.then(() => {
            if (timer !== undefined)
                clearTimeout(timer);
        }, () => {
            if (timer !== undefined)
                clearTimeout(timer);
        });
    }
}
/**
 * Optional lookup of the host's public llm service. Deliberately does NOT add
 * `llm` to the plugin's mandatory Cordis `inject`: old/headless compositions
 * without it must still start the memory plugin. `ctx.get('llm')` queries the
 * active service registry without throwing "without inject"; direct property
 * access is a fallback for test doubles and is guarded.
 */
export function resolveHostLlm(ctx) {
    if (!ctx || typeof ctx !== 'object')
        return null;
    const c = ctx;
    try {
        if (typeof c.get === 'function') {
            const got = c.get.call(ctx, 'llm');
            if (got && typeof got === 'object')
                return got;
        }
    }
    catch {
        /* optional service unavailable */
    }
    try {
        if (c.llm && typeof c.llm === 'object')
            return c.llm;
    }
    catch {
        /* property access without inject throws by design */
    }
    return null;
}
/**
 * Classify how a host route is normally authenticated, using only public
 * route metadata — never credential values. Routes are already active only
 * when DSH has admitted them into `listProviders()`.
 */
export function classifyHostAuthKind(providerId, providerName) {
    const hint = (providerId + ' ' + providerName).toLowerCase();
    if (/account|账号|帳號|oauth/.test(hint))
        return 'account';
    if (/(^|[-_\s])(local|localhost|loopback|ollama|vllm|lmstudio|llama\.?cpp|llamacpp)([-_\s]|$)/.test(hint)) {
        return 'other';
    }
    return 'api-key';
}
/**
 * Enumerate the DSH routes that are actually registered right now and their
 * advertised model catalogs. One failing/slow provider does not hide others.
 */
export async function listHostLlmProviders(llm, opts = {}) {
    if (!llm || typeof llm !== 'object') {
        return { available: false, error: 'HOST_LLM_UNAVAILABLE: 当前宿主未提供 llm 服务', providers: [] };
    }
    if (typeof llm.listProviders !== 'function') {
        return { available: false, error: 'HOST_LLM_UNAVAILABLE: llm 服务缺少 listProviders()', providers: [] };
    }
    let rawProviders;
    try {
        rawProviders = llm.listProviders();
    }
    catch (e) {
        return { available: false, error: 'HOST_LLM_UNAVAILABLE: ' + errorText(e), providers: [] };
    }
    if (!Array.isArray(rawProviders)) {
        return { available: false, error: 'HOST_LLM_UNAVAILABLE: listProviders() 返回非数组', providers: [] };
    }
    const seen = new Set();
    const entries = [];
    for (const raw of rawProviders) {
        if (!raw || typeof raw !== 'object')
            continue;
        const r = raw;
        const providerId = cleanText(r.id);
        if (providerId === '' || seen.has(providerId))
            continue;
        seen.add(providerId);
        entries.push({ providerId, providerName: cleanText(r.name, providerId) });
    }
    const timeoutMs = Math.max(200, Math.min(15000, Math.floor(opts.timeoutMs ?? 3500)));
    const providers = await Promise.all(entries.map(async (entry) => {
        const base = {
            providerId: entry.providerId,
            providerName: entry.providerName,
            authKind: classifyHostAuthKind(entry.providerId, entry.providerName),
        };
        if (typeof llm.listModels !== 'function') {
            return { ...base, models: [], error: 'listModels 不可用' };
        }
        try {
            const rawModels = await withTimeout(Promise.resolve().then(() => llm.listModels(entry.providerId)), timeoutMs, '模型目录读取超时');
            const models = [];
            const modelSeen = new Set();
            if (Array.isArray(rawModels)) {
                for (const rawModel of rawModels) {
                    if (!rawModel || typeof rawModel !== 'object')
                        continue;
                    const m = rawModel;
                    const id = cleanText(m.id);
                    if (id === '' || modelSeen.has(id))
                        continue;
                    modelSeen.add(id);
                    models.push({ id, name: cleanText(m.name, id) });
                }
            }
            return { ...base, models };
        }
        catch (e) {
            return { ...base, models: [], error: errorText(e) };
        }
    }));
    return { available: true, providers };
}
class Semaphore {
    active = 0;
    queue = [];
    max;
    constructor(max) {
        this.max = Math.max(1, Math.floor(max));
    }
    async acquire() {
        if (this.active < this.max) {
            this.active += 1;
            return;
        }
        await new Promise((resolve) => this.queue.push(resolve));
        this.active += 1;
    }
    release() {
        this.active = Math.max(0, this.active - 1);
        const next = this.queue.shift();
        if (next)
            next();
    }
}
function abortError() {
    const e = new Error('HOST_LLM_TIMEOUT');
    e.name = 'AbortError';
    return e;
}
function isPromiseLike(v) {
    return !!v && (typeof v === 'object' || typeof v === 'function') && typeof v.then === 'function';
}
function waitWithAbort(value, signal) {
    if (signal.aborted) {
        if (isPromiseLike(value))
            Promise.resolve(value).catch(() => { });
        return Promise.reject(abortError());
    }
    return new Promise((resolve, reject) => {
        const onAbort = () => {
            reject(abortError());
        };
        signal.addEventListener('abort', onAbort, { once: true });
        Promise.resolve(value).then((v) => {
            signal.removeEventListener('abort', onAbort);
            resolve(v);
        }, (e) => {
            signal.removeEventListener('abort', onAbort);
            reject(e);
        });
    });
}
function judgeFailure(code, message) {
    const e = new Error('HOST_LLM_JUDGE_FAILED: ' + code + (message ? ': ' + message : ''));
    e.code = code;
    return e;
}
/**
 * Same scoring contract as LlmJudge: logits in, strict all-docs coverage,
 * bounded concurrency, abortable stream, no fabricated scores.
 */
export class HostLlmJudge {
    llm;
    hostProvider;
    hostModel;
    timeoutMs;
    temperature;
    maxTokens;
    systemPrompt;
    sessionId;
    sem;
    version = 'usefulness-v2';
    provider = 'host';
    hostProvider_;
    hostModel_;
    calls = { n: 0, failed: 0, msTotal: 0 };
    constructor(opts = {}) {
        this.llm = opts.llm && typeof opts.llm === 'object' ? opts.llm : null;
        this.hostProvider = typeof opts.provider === 'string' ? opts.provider.trim() : '';
        this.hostModel = typeof opts.model === 'string' ? opts.model.trim() : '';
        this.hostProvider_ = this.hostProvider;
        this.hostModel_ = this.hostModel;
        this.timeoutMs = Math.max(100, Math.floor(opts.timeoutMs ?? 6000));
        this.temperature = typeof opts.temperature === 'number' && Number.isFinite(opts.temperature)
            ? opts.temperature
            : 0;
        this.maxTokens = typeof opts.maxTokens === 'number' && Number.isFinite(opts.maxTokens) && opts.maxTokens > 0
            ? Math.floor(opts.maxTokens)
            : undefined;
        this.systemPrompt = typeof opts.systemPrompt === 'string' && opts.systemPrompt.trim() !== ''
            ? opts.systemPrompt
            : DEFAULT_SYSTEM_PROMPT;
        this.sessionId = typeof opts.sessionId === 'string' && opts.sessionId.trim() !== ''
            ? opts.sessionId.trim()
            : 'chimera-memory-judge-' + randomUUID();
        this.sem = new Semaphore(opts.maxConcurrency ?? 3);
    }
    async score(query, docs, opts = {}) {
        const r = await this.scoreResult(query, docs, opts);
        return r.scores;
    }
    async scoreResult(query, docs, opts = {}) {
        await this.sem.acquire();
        try {
            return await this.scoreResultInner(query, docs, opts);
        }
        finally {
            this.sem.release();
        }
    }
    async scoreResultInner(query, docs, opts) {
        if (!Array.isArray(docs) || docs.length === 0)
            return { scores: [], truncated: 0, ms: 0 };
        const t0 = Date.now();
        const llm = this.llm;
        if (!llm || typeof llm.stream !== 'function') {
            throw judgeFailure('HOST_LLM_UNAVAILABLE', 'DSH 主路由 llm 服务不可用（当前没有 ctx.llm）');
        }
        if (!this.hostProvider || !this.hostModel) {
            throw judgeFailure('HOST_LLM_UNAVAILABLE', '尚未选择 DSH 主路由的供应商与模型');
        }
        const timeoutMs = Math.max(50, Math.floor(opts.timeoutMs ?? this.timeoutMs));
        const ac = new AbortController();
        const timer = setTimeout(() => ac.abort(), timeoutMs);
        this.calls.n += 1;
        try {
            const list = docs.map((d, i) => (i + 1) + '. ' + String(d).replace(/\s+/g, ' ')).join('\n');
            const userContent = '【当前片段】\n' + String(query) + '\n\n【候选记忆】\n' + list;
            let effort;
            if (typeof llm.resolveModelInfo === 'function') {
                try {
                    const info = await waitWithAbort(Promise.resolve(llm.resolveModelInfo(this.hostProvider, this.hostModel, ac.signal)), ac.signal);
                    const efforts = info?.reasoning?.efforts;
                    if (Array.isArray(efforts)) {
                        const off = efforts.find((x) => String(x?.id ?? '').toLowerCase() === 'off');
                        if (off && typeof off.id === 'string')
                            effort = off.id;
                    }
                }
                catch (e) {
                    if (ac.signal.aborted)
                        throw abortError();
                    // Adapter-specific metadata failures surface through stream() below.
                    void e;
                }
            }
            const request = {
                provider: this.hostProvider,
                model: this.hostModel,
                sessionId: this.sessionId,
                system: this.systemPrompt,
                messages: [{ role: 'user', content: [{ type: 'text', text: userContent }] }],
                temperature: this.temperature,
                signal: ac.signal,
            };
            if (this.maxTokens !== undefined)
                request.maxTokens = this.maxTokens;
            if (effort !== undefined)
                request.reasoningEffort = effort;
            const rawStream = llm.stream(request);
            const stream = isPromiseLike(rawStream) ? await waitWithAbort(rawStream, ac.signal) : rawStream;
            if (!stream || typeof stream[Symbol.asyncIterator] !== 'function') {
                throw judgeFailure('HOST_LLM_BAD_STREAM', 'llm.stream() 没有返回异步可迭代对象');
            }
            const iterator = stream[Symbol.asyncIterator]();
            let deltaText = '';
            let endText = '';
            let sawDelta = false;
            let finish = null;
            try {
                while (true) {
                    const next = await waitWithAbort(iterator.next(), ac.signal);
                    if (next.done)
                        break;
                    const chunk = next.value;
                    if (!chunk || typeof chunk !== 'object')
                        continue;
                    if (chunk.type === 'text-delta' && typeof chunk.text === 'string') {
                        deltaText += chunk.text;
                        sawDelta = true;
                    }
                    else if (chunk.type === 'block-end' && chunk.block && typeof chunk.block === 'object') {
                        const block = chunk.block;
                        if (block.type === 'text' && typeof block.text === 'string')
                            endText += block.text;
                    }
                    else if (chunk.type === 'finish') {
                        finish = chunk;
                    }
                }
            }
            finally {
                try {
                    const ret = iterator.return?.();
                    if (isPromiseLike(ret))
                        ret.catch(() => { });
                }
                catch {
                    /* cleanup only */
                }
            }
            if (finish) {
                const reason = finish.reason;
                if (reason?.kind === 'error' || reason?.kind === 'aborted') {
                    const failure = reason.failure ?? {};
                    const code = cleanText(failure.code, reason.kind === 'aborted' ? 'ABORTED' : 'HOST_LLM_STREAM_ERROR');
                    throw judgeFailure(code, cleanText(failure.message, 'DSH 流式调用失败'));
                }
            }
            const text = (sawDelta ? deltaText : endText || deltaText).trim();
            if (text === '')
                throw judgeFailure('HOST_LLM_EMPTY_RESPONSE', 'DSH 模型返回空文本');
            const parsed = extractScoresJson(text);
            const rows = Array.isArray(parsed.scores) ? parsed.scores : [];
            const out = docs.map(() => Number.NaN);
            for (const row of rows) {
                const i = Number(row.i);
                const p = Number(row.p);
                if (!Number.isFinite(i) || !Number.isFinite(p))
                    continue;
                const idx = i - 1;
                if (Number.isInteger(idx) && idx >= 0 && idx < out.length)
                    out[idx] = probToLogit(p);
            }
            const missing = out.findIndex((v) => !Number.isFinite(v));
            if (missing >= 0) {
                throw judgeFailure('HOST_LLM_BAD_SCORES', 'scores 缺候选 i=' + (missing + 1) + '（模型只回了 ' + rows.length + ' 条）');
            }
            const ms = Date.now() - t0;
            this.calls.msTotal += ms;
            return { scores: out, truncated: 0, ms };
        }
        catch (e) {
            this.calls.failed += 1;
            const err = e;
            if (ac.signal.aborted || err?.name === 'AbortError' || err?.code === 'HOST_LLM_TIMEOUT') {
                throw new Error('HOST_LLM_JUDGE_FAILED: timeout');
            }
            if (typeof err?.message === 'string' && err.message.startsWith('HOST_LLM_JUDGE_FAILED:'))
                throw e;
            throw judgeFailure('HOST_LLM_STREAM_ERROR', String(err?.message ?? e));
        }
        finally {
            clearTimeout(timer);
        }
    }
    async embed() {
        throw new Error('HOST_LLM_NO_EMBED: DSH 主路由判官不提供向量；向量模型请在“向量模型”中单独配置。');
    }
    async close() { }
}
