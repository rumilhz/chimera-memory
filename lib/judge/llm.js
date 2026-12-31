import { applyAuthHeader, applyNoThinkToBody, getProviderPreset, mergeHeaders, resolveProviderCompat, } from "./providers.js";
export function isLoopbackUrl(url) {
    try {
        const h = new URL(String(url || '')).hostname.toLowerCase();
        return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]';
    }
    catch {
        return false;
    }
}
const DEFAULT_BASE = 'https://api.deepseek.com';
const DEFAULT_MODEL = 'deepseek-chat';
/** 统一判官口径（Local service.py 的 QWEN_INSTRUCT 必须与此一致） */
export const UNIFIED_INSTRUCT = '判断给定记忆对[当前片段]是否有实质帮助（能否改变决策、避免踩坑或补全关键事实）。' +
    '[语境参考]仅用于理解代词与背景。仅仅主题相近但本轮用不上的不算有用，记忆本身重要但本轮用不上也不算有用。';
/** 判官的系统提示：输入什么、输出什么，写死在代码里，不让调用方瞎改 */
export const DEFAULT_SYSTEM_PROMPT = [
    '你是"记忆注入判官"。输入是一段【当前片段】和 N 条【候选记忆】（编号 + 标题 + 摘要）。',
    UNIFIED_INSTRUCT,
    '逐条判断：这条记忆如果被注入到这一轮的回答里，是否真的有用。',
    '不能因为记忆本身重要就给高分 —— 重要的东西在这一轮用不上，也是没用。',
    '必须只输出 JSON，不要任何解释、不要 markdown 代码块。格式：',
    '{"scores":[{"i":1,"p":0.93},{"i":2,"p":0.05}]}',
    'i 是候选编号（从 1 开始、必须覆盖全部候选），p 是 0~1 的有用概率。',
].join('\n');
/** 简单信号量：云端一次最多 3 个在途请求，避免 10 段并发触发 429 */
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
export function probToLogit(p) {
    const x = Math.min(0.999, Math.max(0.001, p));
    return Math.log(x / (1 - x));
}
export function extractScoresJson(rawText) {
    const stripped = String(rawText ?? '')
        .replace(/<think>[\s\S]*?<\/think>/gi, '')
        .trim()
        .replace(/^```(?:json)?\s*/i, '')
        .replace(/\s*```$/, '')
        .trim();
    try {
        return JSON.parse(stripped);
    }
    catch {
        const start = stripped.indexOf('{');
        const end = stripped.lastIndexOf('}');
        if (start >= 0 && end > start) {
            return JSON.parse(stripped.slice(start, end + 1));
        }
        throw new Error('响应不是合法 JSON: ' + stripped.slice(0, 120));
    }
}
function extractAnthropicText(payload) {
    const blocks = payload.content;
    if (!Array.isArray(blocks))
        return '';
    const parts = [];
    for (const b of blocks) {
        if (b && typeof b === 'object' && b.type === 'text') {
            const t = b.text;
            if (typeof t === 'string')
                parts.push(t);
        }
    }
    return parts.join('\n').trim();
}
export class LlmJudge {
    apiKey;
    baseUrl;
    model;
    effort;
    timeoutMs;
    systemPrompt;
    noThink;
    jsonMode;
    apiFormat;
    authHeader;
    thinkingFormat;
    extraHeaders;
    extraBody;
    sem;
    version = 'usefulness-v2';
    provider = 'cloud';
    calls = { n: 0, failed: 0, msTotal: 0 };
    constructor(opts) {
        const presetBase = getProviderPreset(opts.preset)?.baseUrl;
        this.baseUrl = (opts.baseUrl || presetBase || DEFAULT_BASE).replace(/\/+$/, '');
        this.model = opts.model || DEFAULT_MODEL;
        const compat = resolveProviderCompat({
            preset: opts.preset,
            baseUrl: this.baseUrl,
            apiFormat: opts.apiFormat,
            authHeader: opts.authHeader,
            thinkingFormat: opts.thinkingFormat,
            headers: opts.headers,
        });
        this.apiFormat = compat.apiFormat;
        this.authHeader = compat.authHeader;
        this.thinkingFormat = compat.thinkingFormat;
        this.extraHeaders = compat.headers;
        this.extraBody = opts.extraBody && typeof opts.extraBody === 'object' ? { ...opts.extraBody } : undefined;
        const key = typeof opts.apiKey === 'string' ? opts.apiKey.trim() : '';
        const hasCustomAuth = Object.keys(this.extraHeaders).some((k) => {
            const lk = k.toLowerCase();
            return lk === 'authorization' || lk === 'x-api-key' || lk === 'api-key';
        });
        if (!key && !hasCustomAuth && !isLoopbackUrl(this.baseUrl) && opts.allowNoKey !== true) {
            throw new Error('LlmJudge: apiKey 为空');
        }
        this.apiKey = key;
        this.effort = opts.effort;
        this.timeoutMs = opts.timeoutMs ?? 6000;
        this.systemPrompt = opts.systemPrompt || DEFAULT_SYSTEM_PROMPT;
        this.noThink = opts.noThink ?? 'auto';
        this.jsonMode = opts.jsonMode ?? 'auto';
        this.sem = new Semaphore(opts.maxConcurrency ?? 3);
    }
    /** 与 JudgeClient.score 同形：返回 **logit** 数组，长度 == docs.length */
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
        const list = docs
            .map((d, i) => (i + 1) + '. ' + String(d).replace(/\s+/g, ' '))
            .join('\n');
        const userContent = '【当前片段】\n' + String(query) + '\n\n【候选记忆】\n' + list;
        let endpoint;
        let body;
        if (this.apiFormat === 'anthropic') {
            endpoint = this.baseUrl.endsWith('/messages')
                ? this.baseUrl
                : this.baseUrl.endsWith('/v1')
                    ? this.baseUrl + '/messages'
                    : this.baseUrl + '/v1/messages';
            body = {
                model: this.model,
                max_tokens: 1024,
                temperature: 0,
                system: this.systemPrompt,
                messages: [{ role: 'user', content: userContent }],
            };
        }
        else {
            endpoint = this.baseUrl.endsWith('/chat/completions')
                ? this.baseUrl
                : this.baseUrl + '/chat/completions';
            body = {
                model: this.model,
                temperature: 0,
                messages: [
                    { role: 'system', content: this.systemPrompt },
                    { role: 'user', content: userContent },
                ],
            };
            if (this.jsonMode !== false)
                body.response_format = { type: 'json_object' };
            if (this.effort)
                body.reasoning_effort = this.effort;
            const noThinkMode = opts.noThink !== undefined ? opts.noThink : this.noThink;
            applyNoThinkToBody(body, {
                noThink: noThinkMode,
                thinkingFormat: this.thinkingFormat,
                baseUrl: this.baseUrl,
                model: this.model,
            });
        }
        if (this.extraBody)
            Object.assign(body, this.extraBody);
        const headers = applyAuthHeader(mergeHeaders({ 'content-type': 'application/json' }, this.extraHeaders), this.apiKey, this.authHeader);
        const ac = new AbortController();
        const timer = setTimeout(() => ac.abort(), opts.timeoutMs ?? this.timeoutMs);
        this.calls.n++;
        try {
            // ⚠️ 用 globalThis.fetch + any：tsconfig 的 lib 只有 ES2023（没有 DOM），
            //    这个 @types/node 版本也不带 fetch 全局声明。为一句调用去加 "DOM" 会把
            //    整个仓库的类型环境带偏，所以只在边界处松一格。
            const doFetch = globalThis.fetch;
            const res = (await doFetch(endpoint, {
                method: 'POST',
                headers,
                body: JSON.stringify(body),
                signal: ac.signal,
            }));
            if (!res.ok) {
                const txt = await res.text().catch(() => '');
                throw new Error('HTTP ' + res.status + ' ' + txt.slice(0, 200));
            }
            const j = (await res.json());
            let text;
            if (this.apiFormat === 'anthropic') {
                text = extractAnthropicText(j);
            }
            else {
                const choices = j.choices || [];
                const msg = choices[0]?.message || {};
                text = String(msg.content ?? '').trim();
            }
            const parsed = extractScoresJson(text);
            const rows = Array.isArray(parsed.scores) ? parsed.scores : [];
            const out = docs.map(() => Number.NaN);
            for (const row of rows) {
                const i = Number(row.i);
                const p = Number(row.p);
                if (!Number.isFinite(i) || !Number.isFinite(p))
                    continue;
                const idx = i - 1;
                if (idx >= 0 && idx < out.length)
                    out[idx] = probToLogit(p);
            }
            // 缺项不许糊弄：有一项没给就整轮失败（上层会 fail-open 不注入）
            const miss = out.findIndex((v) => !Number.isFinite(v));
            if (miss >= 0)
                throw new Error('scores 缺候选 i=' + (miss + 1) + '（模型只回了 ' + rows.length + ' 条）');
            const ms = Date.now() - t0;
            this.calls.msTotal += ms;
            return { scores: out, truncated: 0, ms };
        }
        catch (e) {
            this.calls.failed++;
            const err = e;
            throw new Error('LLM_JUDGE_FAILED: ' + (err?.name === 'AbortError' ? 'timeout' : String(err?.message || err)));
        }
        finally {
            clearTimeout(timer);
        }
    }
    /** 云端没有 embedding 接口（/models 里只有 chat）。向量那条路必须另配，这里显式报错不装死。 */
    async embed() {
        throw new Error('LLM_JUDGE_NO_EMBED: 云端判官不提供向量，向量召回要另配本地嵌入（建议 device=cpu）');
    }
    async close() { }
}
