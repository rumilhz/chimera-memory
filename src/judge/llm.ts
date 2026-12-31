/**
 * src/judge/llm.ts -- 通用 OpenAI 兼容判官客户端（支持任意云端 / 本地 HTTP LLM）。
 *
 * 支持 OpenAI、DeepSeek、OpenRouter、SiliconFlow、DashScope、GLM、Ollama、vLLM、LM Studio 等；
 * 回环地址（127.0.0.1 / localhost / ::1）默认允许免 API Key。
 *
 * 两条硬约束，别踩：
 *   ① 返回的是 **logit**，不是概率。上游 prestep 会对它做 sigmoid 再比阈值 ——
 *      这里直接把 p 转成 logit(p/(1-p))，于是下游的 sigmoid 原样还原成 p，
 *      一行都不用改。若直接返回 p，下游再 sigmoid 一次会把 0.9 压成 0.71，阈值全歪。
 *   ② 必须 **fail-open**：抛出 Error，上层据此"本轮不注入"，绝不猜分、绝不填 0.5。
 */
import type { JudgeScoreResult } from './client.ts';
import {
  applyAuthHeader,
  applyNoThinkToBody,
  getProviderPreset,
  mergeHeaders,
  resolveProviderCompat,
  type ApiFormat,
  type AuthHeaderKind,
  type ThinkingFormat,
} from './providers.ts';

export function isLoopbackUrl(url: string): boolean {
  try {
    const h = new URL(String(url || '')).hostname.toLowerCase();
    return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]';
  } catch {
    return false;
  }
}

export interface LlmJudgeOptions {
  /** API Key；回环地址（127.0.0.1 / localhost / ::1）或 allowNoKey=true 时可省略 */
  apiKey?: string;
  allowNoKey?: boolean;
  baseUrl?: string;
  model?: string;
  /** 可选内置供应商预设名（opencode-go / deepseek / openrouter / glm / qwen / xiaomi / moonshot / siliconflow / anthropic / ollama 等） */
  preset?: string;
  /** 协议格式：'auto'（默认，按 URL/预设自动识别）| 'openai' | 'anthropic' */
  apiFormat?: ApiFormat | 'auto';
  /** 认证头形式：'auto' | 'bearer' | 'x-api-key' | 'api-key' */
  authHeader?: AuthHeaderKind | 'auto';
  /** 关闭思考的字段格式：默认按预设/URL 自动选 */
  thinkingFormat?: ThinkingFormat;
  /** 自定义附加请求头（会覆盖同名默认头，例如 x-opencode-session / HTTP-Referer 等） */
  headers?: Record<string, string>;
  /** 自定义附加请求体字段（浅合并到发出的 JSON body，用于适配任意自定义/中转网关） */
  extraBody?: Record<string, unknown>;
  /** reasoning effort（服务端支持 low/high/max） */
  effort?: string;
  /**
   * 关掉"思考"。默认 'auto'：按预设/URL 自动使用对应供应商的关闭思考字段
   * （DeepSeek/GLM/MiMo/Moonshot 用 thinking.disabled，Qwen/SiliconFlow 用 enable_thinking:false，
   * OpenRouter 用 reasoning.effort='none'），避免对不支持的接口发未知字段报 400。
   * 设为 true 强制附带，设为 false 强制省略。
   */
  noThink?: boolean | 'auto';
  /** 是否附带 `response_format: { type: 'json_object' }`。默认 'auto'（OpenAI 协议除显式 false 外均发送）。 */
  jsonMode?: boolean | 'auto';
  timeoutMs?: number;
  /** 并发上限；默认 3（Spec v2 §3.4） */
  maxConcurrency?: number;
  systemPrompt?: string;
}

const DEFAULT_BASE = 'https://api.deepseek.com';
const DEFAULT_MODEL = 'deepseek-chat';

/** 统一判官口径（Local service.py 的 QWEN_INSTRUCT 必须与此一致） */
export const UNIFIED_INSTRUCT =
  '判断给定记忆对[当前片段]是否有实质帮助（能否改变决策、避免踩坑或补全关键事实）。' +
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
  private active = 0;
  private queue: Array<() => void> = [];
  private readonly max: number;
  constructor(max: number) {
    this.max = Math.max(1, Math.floor(max));
  }
  async acquire(): Promise<void> {
    if (this.active < this.max) {
      this.active += 1;
      return;
    }
    await new Promise<void>((resolve) => this.queue.push(resolve));
    this.active += 1;
  }
  release(): void {
    this.active = Math.max(0, this.active - 1);
    const next = this.queue.shift();
    if (next) next();
  }
}

export function probToLogit(p: number): number {
  const x = Math.min(0.999, Math.max(0.001, p));
  return Math.log(x / (1 - x));
}

export function extractScoresJson(rawText: string): { scores?: Array<{ i?: unknown; p?: unknown }> } {
  const stripped = String(rawText ?? '')
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/, '')
    .trim();
  try {
    return JSON.parse(stripped) as { scores?: Array<{ i?: unknown; p?: unknown }> };
  } catch {
    const start = stripped.indexOf('{');
    const end = stripped.lastIndexOf('}');
    if (start >= 0 && end > start) {
      return JSON.parse(stripped.slice(start, end + 1)) as { scores?: Array<{ i?: unknown; p?: unknown }> };
    }
    throw new Error('响应不是合法 JSON: ' + stripped.slice(0, 120));
  }
}

function extractAnthropicText(payload: Record<string, unknown>): string {
  const blocks = payload.content;
  if (!Array.isArray(blocks)) return '';
  const parts: string[] = [];
  for (const b of blocks) {
    if (b && typeof b === 'object' && (b as Record<string, unknown>).type === 'text') {
      const t = (b as Record<string, unknown>).text;
      if (typeof t === 'string') parts.push(t);
    }
  }
  return parts.join('\n').trim();
}

export class LlmJudge {
  private apiKey: string;
  private baseUrl: string;
  private model: string;
  private effort?: string;
  private timeoutMs: number;
  private systemPrompt: string;
  private noThink: boolean | 'auto';
  private jsonMode: boolean | 'auto';
  private readonly apiFormat: ApiFormat;
  private readonly authHeader: AuthHeaderKind;
  private readonly thinkingFormat: ThinkingFormat;
  private readonly extraHeaders: Record<string, string>;
  private readonly extraBody?: Record<string, unknown>;
  private readonly sem: Semaphore;
  readonly version = 'usefulness-v2';
  readonly provider = 'cloud';
  readonly calls = { n: 0, failed: 0, msTotal: 0 };

  constructor(opts: LlmJudgeOptions) {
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
  async score(query: string, docs: string[], opts: { timeoutMs?: number; noThink?: boolean | 'auto' } = {}): Promise<number[]> {
    const r = await this.scoreResult(query, docs, opts);
    return r.scores;
  }

  async scoreResult(
    query: string,
    docs: string[],
    opts: { timeoutMs?: number; noThink?: boolean | 'auto' } = {},
  ): Promise<JudgeScoreResult> {
    await this.sem.acquire();
    try {
      return await this.scoreResultInner(query, docs, opts);
    } finally {
      this.sem.release();
    }
  }

  private async scoreResultInner(
    query: string,
    docs: string[],
    opts: { timeoutMs?: number; noThink?: boolean | 'auto' } = {},
  ): Promise<JudgeScoreResult> {
    if (!Array.isArray(docs) || docs.length === 0) return { scores: [], truncated: 0, ms: 0 };
    const t0 = Date.now();
    const list = docs
      .map((d, i) => (i + 1) + '. ' + String(d).replace(/\s+/g, ' '))
      .join('\n');
    const userContent = '【当前片段】\n' + String(query) + '\n\n【候选记忆】\n' + list;

    let endpoint: string;
    let body: Record<string, unknown>;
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
    } else {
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
      if (this.jsonMode !== false) body.response_format = { type: 'json_object' };
      if (this.effort) body.reasoning_effort = this.effort;
      const noThinkMode = opts.noThink !== undefined ? opts.noThink : this.noThink;
      applyNoThinkToBody(body, {
        noThink: noThinkMode,
        thinkingFormat: this.thinkingFormat,
        baseUrl: this.baseUrl,
        model: this.model,
      });
    }
    if (this.extraBody) Object.assign(body, this.extraBody);

    const headers = applyAuthHeader(
      mergeHeaders({ 'content-type': 'application/json' }, this.extraHeaders),
      this.apiKey,
      this.authHeader,
    );

    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), opts.timeoutMs ?? this.timeoutMs);
    this.calls.n++;
    try {
      // ⚠️ 用 globalThis.fetch + any：tsconfig 的 lib 只有 ES2023（没有 DOM），
      //    这个 @types/node 版本也不带 fetch 全局声明。为一句调用去加 "DOM" 会把
      //    整个仓库的类型环境带偏，所以只在边界处松一格。
      const doFetch = (globalThis as unknown as { fetch: (u: string, i: unknown) => Promise<unknown> }).fetch;
      const res = (await doFetch(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: ac.signal,
      })) as {
        ok: boolean;
        status: number;
        text: () => Promise<string>;
        json: () => Promise<unknown>;
      };
      if (!res.ok) {
        const txt = await res.text().catch(() => '');
        throw new Error('HTTP ' + res.status + ' ' + txt.slice(0, 200));
      }
      const j = (await res.json()) as Record<string, unknown>;
      let text: string;
      if (this.apiFormat === 'anthropic') {
        text = extractAnthropicText(j);
      } else {
        const choices = (j.choices as Array<Record<string, unknown>>) || [];
        const msg = (choices[0]?.message as Record<string, unknown>) || {};
        text = String(msg.content ?? '').trim();
      }
      const parsed = extractScoresJson(text);
      const rows = Array.isArray(parsed.scores) ? parsed.scores : [];
      const out: number[] = docs.map(() => Number.NaN);
      for (const row of rows) {
        const i = Number(row.i);
        const p = Number(row.p);
        if (!Number.isFinite(i) || !Number.isFinite(p)) continue;
        const idx = i - 1;
        if (idx >= 0 && idx < out.length) out[idx] = probToLogit(p);
      }
      // 缺项不许糊弄：有一项没给就整轮失败（上层会 fail-open 不注入）
      const miss = out.findIndex((v) => !Number.isFinite(v));
      if (miss >= 0) throw new Error('scores 缺候选 i=' + (miss + 1) + '（模型只回了 ' + rows.length + ' 条）');
      const ms = Date.now() - t0;
      this.calls.msTotal += ms;
      return { scores: out, truncated: 0, ms };
    } catch (e) {
      this.calls.failed++;
      const err = e as Error;
      throw new Error('LLM_JUDGE_FAILED: ' + (err?.name === 'AbortError' ? 'timeout' : String(err?.message || err)));
    } finally {
      clearTimeout(timer);
    }
  }

  /** 云端没有 embedding 接口（/models 里只有 chat）。向量那条路必须另配，这里显式报错不装死。 */
  async embed(): Promise<number[][]> {
    throw new Error('LLM_JUDGE_NO_EMBED: 云端判官不提供向量，向量召回要另配本地嵌入（建议 device=cpu）');
  }

  async close(): Promise<void> {}
}
