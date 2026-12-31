import { isLoopbackUrl } from "./llm.js";
import { applyAuthHeader, mergeHeaders, resolveProviderCompat } from "./providers.js";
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
function logitOf(p) {
    const x = Math.min(0.999, Math.max(0.001, p));
    return Math.log(x / (1 - x));
}
function extractRawScores(parsed, docCount) {
    const out = new Array(docCount).fill(Number.NaN);
    const fillFromItems = (items) => {
        for (let i = 0; i < items.length; i++) {
            const it = items[i];
            if (!it || typeof it !== 'object')
                continue;
            const rawIdx = it.index;
            const idx = Number.isInteger(rawIdx) ? rawIdx : i;
            if (idx < 0 || idx >= docCount)
                continue;
            const scoreVal = it.relevance_score ?? it.score;
            const s = Number(scoreVal);
            if (Number.isFinite(s))
                out[idx] = s;
        }
    };
    if (Array.isArray(parsed)) {
        fillFromItems(parsed);
    }
    else if (parsed && typeof parsed === 'object') {
        const obj = parsed;
        const outputObj = obj.output && typeof obj.output === 'object' ? obj.output : null;
        if (Array.isArray(obj.results)) {
            fillFromItems(obj.results);
        }
        else if (outputObj && Array.isArray(outputObj.results)) {
            fillFromItems(outputObj.results);
        }
        else if (Array.isArray(obj.data)) {
            fillFromItems(obj.data);
        }
        else if (Array.isArray(obj.scores)) {
            for (let i = 0; i < obj.scores.length && i < docCount; i++) {
                const s = Number(obj.scores[i]);
                if (Number.isFinite(s))
                    out[i] = s;
            }
        }
        else {
            throw new Error('不支持的 rerank 响应结构');
        }
    }
    else {
        throw new Error('rerank 响应不是 JSON 对象或数组');
    }
    const miss = out.findIndex((v) => !Number.isFinite(v));
    if (miss >= 0) {
        throw new Error('rerank 响应缺候选 index=' + miss);
    }
    return out;
}
export class HttpRerankJudge {
    apiKey;
    baseUrl;
    model;
    timeoutMs;
    scoreSpace;
    topN;
    authHeader;
    extraHeaders;
    extraBody;
    sem;
    version = 'usefulness-v2';
    provider = 'rerank';
    calls = { n: 0, failed: 0, msTotal: 0 };
    constructor(opts) {
        if (!opts || typeof opts.baseUrl !== 'string' || opts.baseUrl.trim() === '') {
            throw new Error('HttpRerankJudge: baseUrl 为空');
        }
        this.baseUrl = opts.baseUrl.trim().replace(/\/+$/, '');
        const compat = resolveProviderCompat({
            preset: opts.preset,
            baseUrl: this.baseUrl,
            headers: opts.headers,
        });
        this.authHeader = compat.authHeader;
        this.extraHeaders = compat.headers;
        this.extraBody = opts.extraBody && typeof opts.extraBody === 'object' ? { ...opts.extraBody } : undefined;
        const key = typeof opts.apiKey === 'string' ? opts.apiKey.trim() : '';
        const hasCustomAuth = Object.keys(this.extraHeaders).some((k) => {
            const lk = k.toLowerCase();
            return lk === 'authorization' || lk === 'x-api-key' || lk === 'api-key';
        });
        if (!key && !hasCustomAuth && !isLoopbackUrl(this.baseUrl) && opts.allowNoKey !== true) {
            throw new Error('HttpRerankJudge: apiKey 为空');
        }
        this.apiKey = key;
        this.model = typeof opts.model === 'string' && opts.model.trim() !== '' ? opts.model.trim() : undefined;
        this.timeoutMs = opts.timeoutMs ?? 6000;
        this.scoreSpace = opts.scoreSpace ?? 'auto';
        this.topN = Number.isInteger(opts.topN) && opts.topN > 0 ? opts.topN : undefined;
        this.sem = new Semaphore(opts.maxConcurrency ?? 4);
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
    async scoreResultInner(query, docs, opts = {}) {
        if (!Array.isArray(docs) || docs.length === 0)
            return { scores: [], truncated: 0, ms: 0 };
        const t0 = Date.now();
        const endpoint = this.baseUrl.endsWith('/rerank') ? this.baseUrl : this.baseUrl + '/rerank';
        const body = {
            query: String(query),
            documents: docs.map((d) => String(d)),
            top_n: Math.min(docs.length, this.topN ?? docs.length),
        };
        if (this.model)
            body.model = this.model;
        if (this.extraBody)
            Object.assign(body, this.extraBody);
        const headers = applyAuthHeader(mergeHeaders({ 'content-type': 'application/json' }, this.extraHeaders), this.apiKey, this.authHeader);
        const ac = new AbortController();
        const timer = setTimeout(() => ac.abort(), opts.timeoutMs ?? this.timeoutMs);
        this.calls.n++;
        try {
            const doFetch = globalThis.fetch;
            const res = (await doFetch(endpoint, {
                method: 'POST',
                headers,
                body: JSON.stringify(body),
                signal: ac.signal,
            }));
            const rawText = typeof res.text === 'function' ? await res.text().catch(() => '') : '';
            if (!res.ok) {
                throw new Error('HTTP ' + res.status + ' ' + rawText.slice(0, 200));
            }
            let parsed;
            try {
                parsed = JSON.parse(rawText);
            }
            catch {
                throw new Error('rerank 响应不是 JSON: ' + rawText.slice(0, 200));
            }
            const rawScores = extractRawScores(parsed, docs.length);
            const allProb = rawScores.every((s) => s >= 0 && s <= 1);
            const useProb = this.scoreSpace === 'prob' || (this.scoreSpace === 'auto' && allProb);
            const scores = useProb ? rawScores.map(logitOf) : rawScores;
            const ms = Date.now() - t0;
            this.calls.msTotal += ms;
            return { scores, truncated: 0, ms };
        }
        catch (e) {
            this.calls.failed++;
            const err = e;
            throw new Error('RERANK_JUDGE_FAILED: ' + (err?.name === 'AbortError' ? 'timeout' : String(err?.message || err)));
        }
        finally {
            clearTimeout(timer);
        }
    }
    async embed() {
        throw new Error('RERANK_JUDGE_NO_EMBED: Rerank 接口不提供向量，请另配 embedProvider');
    }
    async close() { }
}
