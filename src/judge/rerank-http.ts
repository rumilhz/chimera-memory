/**
 * src/judge/rerank-http.ts -- 通用 HTTP Rerank 判官客户端。
 *
 * 兼容主流 Rerank API（SiliconFlow / Jina / Cohere / vLLM / Xinference / DashScope / TEI）：
 *   - 端点：若 baseUrl 已以 /rerank 结尾则直发，否则拼接 /rerank
 *   - 请求：{ model?, query, documents, top_n }
 *   - 响应：{ results: [{ index, relevance_score | score }] }
 *         | { data: [{ index, relevance_score | score }] }
 *         | [{ index, score | relevance_score }]  (TEI)
 *         | { scores: number[] }
 *   - 回环地址（127.0.0.1 / localhost / ::1）默认允许免 API Key。
 *
 * 契约同 LlmJudge：
 *   ① 返回 logit 空间分数（上游 prestep 会做 sigmoid 后再比阈值）。
 *   ② 任何异常 / 缺项 / 非 2xx / 超时都抛出 RERANK_JUDGE_FAILED，绝不猜分补 0。
 */
import type { JudgeScoreResult } from './client.ts';
import { isLoopbackUrl } from './llm.ts';
import { applyAuthHeader, mergeHeaders, resolveProviderCompat } from './providers.ts';

export interface HttpRerankJudgeOptions {
  /** Rerank API base URL（到 /rerank 之前，或直接传完整 .../rerank URL） */
  baseUrl: string;
  /** API Key；回环地址或 allowNoKey=true 时可省略 */
  apiKey?: string;
  allowNoKey?: boolean;
  /** 可选内置供应商预设名 */
  preset?: string;
  /** 可选自定义附加请求头 */
  headers?: Record<string, string>;
  /** 可选自定义附加请求体字段 */
  extraBody?: Record<string, unknown>;
  /** 可选模型名（部分本地 TEI 服务不需要 model 字段） */
  model?: string;
  timeoutMs?: number;
  maxConcurrency?: number;
  /**
   * 分数空间：
   *   'auto'  （默认）：若全部有限分数都在 [0, 1]，视作概率转 logit；否则视作原生 logit。
   *   'prob'  ：强制按概率转 logit。
   *   'logit' ：原样作为 logit 透传。
   */
  scoreSpace?: 'auto' | 'prob' | 'logit';
  topN?: number;
}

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

function logitOf(p: number): number {
  const x = Math.min(0.999, Math.max(0.001, p));
  return Math.log(x / (1 - x));
}

function extractRawScores(parsed: unknown, docCount: number): number[] {
  const out: number[] = new Array(docCount).fill(Number.NaN);

  const fillFromItems = (items: unknown[]): void => {
    for (let i = 0; i < items.length; i++) {
      const it = items[i] as Record<string, unknown> | null | undefined;
      if (!it || typeof it !== 'object') continue;
      const rawIdx = it.index;
      const idx = Number.isInteger(rawIdx) ? (rawIdx as number) : i;
      if (idx < 0 || idx >= docCount) continue;
      const scoreVal = it.relevance_score ?? it.score;
      const s = Number(scoreVal);
      if (Number.isFinite(s)) out[idx] = s;
    }
  };

  if (Array.isArray(parsed)) {
    fillFromItems(parsed);
  } else if (parsed && typeof parsed === 'object') {
    const obj = parsed as Record<string, unknown>;
    const outputObj = obj.output && typeof obj.output === 'object' ? (obj.output as Record<string, unknown>) : null;
    if (Array.isArray(obj.results)) {
      fillFromItems(obj.results);
    } else if (outputObj && Array.isArray(outputObj.results)) {
      fillFromItems(outputObj.results);
    } else if (Array.isArray(obj.data)) {
      fillFromItems(obj.data);
    } else if (Array.isArray(obj.scores)) {
      for (let i = 0; i < obj.scores.length && i < docCount; i++) {
        const s = Number(obj.scores[i]);
        if (Number.isFinite(s)) out[i] = s;
      }
    } else {
      throw new Error('不支持的 rerank 响应结构');
    }
  } else {
    throw new Error('rerank 响应不是 JSON 对象或数组');
  }

  const miss = out.findIndex((v) => !Number.isFinite(v));
  if (miss >= 0) {
    throw new Error('rerank 响应缺候选 index=' + miss);
  }
  return out;
}

export class HttpRerankJudge {
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly model?: string;
  private readonly timeoutMs: number;
  private readonly scoreSpace: 'auto' | 'prob' | 'logit';
  private readonly topN?: number;
  private readonly authHeader: 'bearer' | 'x-api-key' | 'api-key';
  private readonly extraHeaders: Record<string, string>;
  private readonly extraBody?: Record<string, unknown>;
  private readonly sem: Semaphore;
  readonly version = 'usefulness-v2';
  readonly provider = 'rerank';
  readonly calls = { n: 0, failed: 0, msTotal: 0 };

  constructor(opts: HttpRerankJudgeOptions) {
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
    this.topN = Number.isInteger(opts.topN) && (opts.topN as number) > 0 ? opts.topN : undefined;
    this.sem = new Semaphore(opts.maxConcurrency ?? 4);
  }

  async score(query: string, docs: string[], opts: { timeoutMs?: number } = {}): Promise<number[]> {
    const r = await this.scoreResult(query, docs, opts);
    return r.scores;
  }

  async scoreResult(
    query: string,
    docs: string[],
    opts: { timeoutMs?: number } = {},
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
    opts: { timeoutMs?: number } = {},
  ): Promise<JudgeScoreResult> {
    if (!Array.isArray(docs) || docs.length === 0) return { scores: [], truncated: 0, ms: 0 };
    const t0 = Date.now();
    const endpoint = this.baseUrl.endsWith('/rerank') ? this.baseUrl : this.baseUrl + '/rerank';
    const body: Record<string, unknown> = {
      query: String(query),
      documents: docs.map((d) => String(d)),
      top_n: Math.min(docs.length, this.topN ?? docs.length),
    };
    if (this.model) body.model = this.model;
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
      };
      const rawText = typeof res.text === 'function' ? await res.text().catch(() => '') : '';
      if (!res.ok) {
        throw new Error('HTTP ' + res.status + ' ' + rawText.slice(0, 200));
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawText);
      } catch {
        throw new Error('rerank 响应不是 JSON: ' + rawText.slice(0, 200));
      }
      const rawScores = extractRawScores(parsed, docs.length);
      const allProb = rawScores.every((s) => s >= 0 && s <= 1);
      const useProb = this.scoreSpace === 'prob' || (this.scoreSpace === 'auto' && allProb);
      const scores = useProb ? rawScores.map(logitOf) : rawScores;
      const ms = Date.now() - t0;
      this.calls.msTotal += ms;
      return { scores, truncated: 0, ms };
    } catch (e) {
      this.calls.failed++;
      const err = e as Error;
      throw new Error('RERANK_JUDGE_FAILED: ' + (err?.name === 'AbortError' ? 'timeout' : String(err?.message || err)));
    } finally {
      clearTimeout(timer);
    }
  }

  async embed(): Promise<number[][]> {
    throw new Error('RERANK_JUDGE_NO_EMBED: Rerank 接口不提供向量，请另配 embedProvider');
  }

  async close(): Promise<void> {}
}
