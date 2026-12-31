/**
 * src/recall/embed-http.ts -- 通用 OpenAI 兼容的 embedding 客户端（云端或本地 HTTP）。
 *
 * 支持 OpenAI、GLM / 智谱、SiliconFlow、Jina、Voyage、Ollama、vLLM、LM Studio、TEI 等；
 * 回环地址（127.0.0.1 / localhost / ::1）默认允许免 API Key。
 *
 * 契约：
 *   · 返回顺序与输入一致（按响应里的 index 回填，不假设服务端顺序）。
 *   · 每条向量长度必须一致；仅在显式配置 dim 时校验期望维度，否则自动接受任意正维度。
 *   · L2 归一化由 store.insertVector / recall 层做；这里只保证是有限数。
 *   · key 只从参数进，不打印、不落日志。
 */

import { applyAuthHeader, getProviderPreset, mergeHeaders, resolveProviderCompat } from '../judge/providers.ts';

function isLoopbackUrl(url: string): boolean {
  try {
    const h = new URL(String(url || '')).hostname.toLowerCase();
    return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]';
  } catch {
    return false;
  }
}

export interface HttpEmbedderOptions {
  /** API Key；回环地址（127.0.0.1 / localhost / ::1）或 allowNoKey=true 时可省略 */
  apiKey?: string;
  allowNoKey?: boolean;
  /** 到 /embeddings 之前的 base（或直接传完整 .../embeddings URL），例如 https://open.bigmodel.cn/api/paas/v4 */
  baseUrl?: string;
  model?: string;
  /** 可选内置供应商预设名 */
  preset?: string;
  /** 可选自定义附加请求头 */
  headers?: Record<string, string>;
  /** 可选自定义附加请求体字段 */
  extraBody?: Record<string, unknown>;
  timeoutMs?: number;
  /** 单次请求最多几条（默认 16，失败面小） */
  batchSize?: number;
  /** 可选期望维度；给了就严格校验，不给则自动适应任意一致维度 */
  dim?: number;
  /** 可选请求体 dimensions 参数（供支持降维的模型如 text-embedding-3-* / embedding-3 使用） */
  dimensions?: number;
}

export class HttpEmbedder {
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly model: string;
  private readonly timeoutMs: number;
  private readonly batchSize: number;
  private readonly dim?: number;
  private readonly dimensions?: number;
  private readonly authHeader: 'bearer' | 'x-api-key' | 'api-key';
  private readonly extraHeaders: Record<string, string>;
  private readonly extraBody?: Record<string, unknown>;
  readonly calls = { n: 0, failed: 0, msTotal: 0 };

  constructor(opts: HttpEmbedderOptions) {
    const presetBase = getProviderPreset(opts?.preset)?.baseUrl;
    this.baseUrl = ((opts && opts.baseUrl) || presetBase || 'https://open.bigmodel.cn/api/paas/v4').replace(/\/+$/, '');
    const compat = resolveProviderCompat({
      preset: opts?.preset,
      baseUrl: this.baseUrl,
      headers: opts?.headers,
    });
    this.authHeader = compat.authHeader;
    this.extraHeaders = compat.headers;
    this.extraBody = opts?.extraBody && typeof opts.extraBody === 'object' ? { ...opts.extraBody } : undefined;
    const key = opts && typeof opts.apiKey === 'string' ? opts.apiKey.trim() : '';
    const hasCustomAuth = Object.keys(this.extraHeaders).some((k) => {
      const lk = k.toLowerCase();
      return lk === 'authorization' || lk === 'x-api-key' || lk === 'api-key';
    });
    if (!key && !hasCustomAuth && !isLoopbackUrl(this.baseUrl) && opts?.allowNoKey !== true) {
      throw new Error('HttpEmbedder: apiKey 为空');
    }
    this.apiKey = key;
    this.model = opts?.model || 'embedding-2';
    this.timeoutMs = Math.max(1000, Math.floor(opts?.timeoutMs ?? 8000));
    this.batchSize = Math.max(1, Math.min(64, Math.floor(opts?.batchSize ?? 16)));
    this.dim = Number.isInteger(opts?.dim) && (opts?.dim as number) > 0 ? opts?.dim : undefined;
    this.dimensions = Number.isInteger(opts?.dimensions) && (opts?.dimensions as number) > 0
      ? opts?.dimensions
      : undefined;
  }

  get modelName(): string {
    return this.model;
  }

  /** 单批请求；返回与输入同序的向量 */
  private async oneBatch(texts: string[], timeoutMs?: number): Promise<number[][]> {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), Math.max(1000, timeoutMs ?? this.timeoutMs));
    this.calls.n += 1;
    const t0 = Date.now();
    try {
      const endpoint = this.baseUrl.endsWith('/embeddings')
        ? this.baseUrl
        : this.baseUrl + '/embeddings';
      const headers = applyAuthHeader(
        mergeHeaders({ 'content-type': 'application/json' }, this.extraHeaders),
        this.apiKey,
        this.authHeader,
      );
      const payload: Record<string, unknown> = { model: this.model, input: texts };
      if (this.dimensions !== undefined) payload.dimensions = this.dimensions;
      if (this.extraBody) Object.assign(payload, this.extraBody);
      const doFetch = (globalThis as unknown as { fetch: (u: string, i: unknown) => Promise<unknown> }).fetch;
      const res = (await doFetch(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal: ac.signal,
      })) as { ok?: boolean; status?: number; text?: () => Promise<string>; json?: () => Promise<unknown> };
      const rawText = typeof res.text === 'function' ? await res.text() : '';
      if (res.ok !== true) {
        this.calls.failed += 1;
        throw new Error('HTTP ' + String(res.status) + ': ' + rawText.slice(0, 300));
      }
      let body: unknown;
      try {
        body = JSON.parse(rawText);
      } catch {
        throw new Error('embedding 响应不是 JSON: ' + rawText.slice(0, 200));
      }
      const data = (body as { data?: unknown })?.data;
      if (!Array.isArray(data) || data.length !== texts.length) {
        throw new Error('embedding 返回条数 ' + (Array.isArray(data) ? data.length : typeof data) + ' != 输入 ' + texts.length);
      }
      const out: number[][] = new Array(texts.length);
      for (let i = 0; i < data.length; i++) {
        const item = data[i] as { index?: number; embedding?: unknown };
        const idx = Number.isInteger(item?.index) ? (item.index as number) : i;
        if (idx < 0 || idx >= texts.length) throw new Error('embedding index 越界: ' + idx);
        const vec = item?.embedding;
        if (!Array.isArray(vec) || vec.length === 0) throw new Error('embedding[' + idx + '] 不是非空数组');
        const nums = vec.map((x) => Number(x));
        if (!nums.every((x) => Number.isFinite(x))) throw new Error('embedding[' + idx + '] 含非有限数');
        if (this.dim !== undefined && nums.length !== this.dim) {
          throw new Error('embedding 维度 ' + nums.length + ' != 期望 ' + this.dim);
        }
        out[idx] = nums;
      }
      const dims = new Set(out.map((v) => v.length));
      if (dims.size !== 1) throw new Error('同批向量维度不一致: ' + [...dims].join(','));
      return out;
    } finally {
      clearTimeout(timer);
      this.calls.msTotal += Date.now() - t0;
    }
  }

  /** 批量：自动分片；顺序稳定 */
  async embed(texts: string[], opts: { timeoutMs?: number } = {}): Promise<number[][]> {
    if (!Array.isArray(texts) || texts.length === 0) return [];
    const clean = texts.map((t) => String(t ?? ''));
    const out: number[][] = [];
    for (let i = 0; i < clean.length; i += this.batchSize) {
      const part = clean.slice(i, i + this.batchSize);
      const vecs = await this.oneBatch(part, opts.timeoutMs);
      for (const v of vecs) out.push(v);
    }
    return out;
  }

  /** 单条（给只接受 string 的调用方） */
  async embedOne(text: string, opts: { timeoutMs?: number } = {}): Promise<number[]> {
    const rows = await this.embed([text], opts);
    return rows[0] as number[];
  }

  async close(): Promise<void> {}
  killNow(): void {}
}
