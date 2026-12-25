/**
 * src/recall/vector.ts -- B 语义通道：query -> 向量 -> 暴力余弦 top-k（契约 §5.B）
 *
 * 契约给的存储事实（必须按这个接）：
 *   · indexer.searchVectorByVec(store, queryVec: Float32Array, k) 已可用（暴力余弦）
 *   · mem_emb 里存的是【已 L2 归一化】的 Float32，所以余弦≈点积；本层仍调
 *     store.normalizeVec 做一次完整归一化（幂等），顺便把 "零向量 / NaN" 挡在门外。
 *
 * 本层缺的只有 "把 query 变成向量" 这一步，它属于判官服务（契约 §10 追加 op=embed）。
 * 因此这里**不写死**客户端类型，只做鸭子类型适配：
 *   client.embed(q) / client.embedQuery(q) / client.embedding(q)
 * 返回值接受：Float32Array | number[] | {vec|vector|embedding|embeddings|values|data}
 * 这样判官客户端的 op=embed 端点接好之后，不用改召回层一行。
 *
 * 失败策略（重要）：
 *   没有客户端 / 客户端没有 embed 方法 / 返回形状不对 / 维度不匹配 -> 抛 RecallError。
 *   绝不返回 [] 假装 "没有相关记忆"（契约 §5 的反面：悄悄少一路召回且不报错）。
 *   recallAll 会捕获它并写进 stats.notes（除非 strict），见 index.ts。
 */

import type { Hit } from '../types.ts';
import { normalizeVec } from '../core/store.ts';
import type { Store } from '../core/store.ts';
import { searchVectorByVec } from '../core/indexer.ts';
import { RecallError } from './errors.ts';

/** 只描述 "能把文本变成向量" 的能力；判官客户端接上 op=embed 后天然满足。 */
export interface EmbedClientLike {
  embed?: (text: string, opts?: unknown) => unknown;
  embedQuery?: (text: string, opts?: unknown) => unknown;
  embedding?: (text: string, opts?: unknown) => unknown;
}

/** 一次 embed 的可观测信息（观测/轨迹用，不参与打分）。 */
export interface VectorDiag {
  dim?: number;
  model?: string | null;
  /** mem_emb 里的向量总数 */
  vectors?: number;
  /** 因维度不一致被 searchVectorByVec 跳过的条数估计 */
  skippedDim?: number;
  embedMs?: number;
  searchMs?: number;
  /** 这一路为什么是空的（空查询 / 没向量 / 维度不匹配 ...），给 stats.notes 读 */
  note?: string;
}

/** 从客户端返回值里掏出数字序列；形状不认识就返回 null。 */
function vecFromEmbedReply(raw: unknown): Float32Array | null {
  const visit = (v: unknown, depth: number): Float32Array | null => {
    if (v === null || v === undefined || depth > 4) return null;
    if (v instanceof Float32Array) return v;
    if (v instanceof Float64Array) return Float32Array.from(v);
    if (Array.isArray(v)) {
      if (v.length === 0) return null;
      const allNum = v.every((x) => typeof x === 'number');
      if (allNum) {
        const out = new Float32Array(v.length);
        for (let i = 0; i < v.length; i++) out[i] = v[i] as number;
        return out;
      }
      // 嵌套：[[...]] 或 [{embedding:[...]}] -> 取第一个元素再走一遍
      return visit(v[0], depth + 1);
    }
    if (typeof v === 'object') {
      const o = v as Record<string, unknown>;
      for (const key of ['vec', 'vector', 'embedding', 'embeddings', 'values', 'data']) {
        if (Object.prototype.hasOwnProperty.call(o, key)) {
          const got = visit(o[key], depth + 1);
          if (got !== null) return got;
        }
      }
    }
    return null;
  };
  return visit(raw, 0);
}

/** 找一个可用的 embed 方法（不绑定 this，调用时再 call）。 */
function pickEmbedMethod(
  client: EmbedClientLike | null | undefined,
): { name: string; fn: (text: string, opts?: unknown) => unknown } | null {
  if (!client || typeof client !== 'object') return null;
  for (const name of ['embed', 'embedQuery', 'embedding'] as const) {
    const fn = (client as Record<string, unknown>)[name];
    if (typeof fn === 'function') {
      return { name, fn: fn as (text: string, opts?: unknown) => unknown };
    }
  }
  return null;
}

/** 是否具备语义通道的能力（不做任何 I/O，供编排层判断要不要试这一路）。 */
export function hasEmbed(client: EmbedClientLike | null | undefined): boolean {
  return pickEmbedMethod(client) !== null;
}

/**
 * 取查询向量：调客户端 -> 校验形状 -> 归一化。
 * 明确抛错，绝不返回空/零向量。
 */
export async function embedQuery(
  client: EmbedClientLike | null | undefined,
  q: string,
  opts: { expectedDim?: number } = {},
): Promise<{ vec: Float32Array; dim: number; model: string | null; raw: unknown }> {
  if (typeof q !== 'string' || q.trim() === '') {
    throw new RecallError('vector', 'EMPTY_QUERY', 'embedQuery 需要非空查询');
  }
  const picked = pickEmbedMethod(client);
  if (picked === null) {
    throw new RecallError(
      'vector',
      'NO_EMBED_METHOD',
      '客户端没有 embed/embedQuery/embedding 方法（判官 op=embed 未接？）',
    );
  }
  let raw: unknown;
  try {
    raw = await picked.fn.call(client, q);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new RecallError('vector', 'EMBED_FAILED', picked.name + ' 调用失败: ' + msg);
  }
  const got = vecFromEmbedReply(raw);
  if (got === null) {
    throw new RecallError(
      'vector',
      'BAD_EMBED_SHAPE',
      picked.name + ' 返回的形状不认识: ' + previewJson(raw),
    );
  }
  let unit: Float32Array;
  try {
    unit = normalizeVec(got).vec;
  } catch (err) {
    throw new RecallError(
      'vector',
      'BAD_VECTOR',
      err instanceof Error ? err.message : String(err),
    );
  }
  if (opts.expectedDim !== undefined && unit.length !== opts.expectedDim) {
    throw new RecallError(
      'vector',
      'DIM_MISMATCH',
      'query 维度 ' + unit.length + ' != 期望 ' + opts.expectedDim,
    );
  }
  return { vec: unit, dim: unit.length, model: modelOf(raw), raw };
}

function modelOf(raw: unknown): string | null {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const m = (raw as Record<string, unknown>).model;
    if (typeof m === 'string' && m !== '') return m;
  }
  return null;
}

function previewJson(raw: unknown): string {
  try {
    const s = typeof raw === 'string' ? JSON.stringify(raw) : JSON.stringify(descShape(raw));
    return s.length > 200 ? s.slice(0, 200) + '...' : s;
  } catch {
    return typeof raw;
  }
}

function descShape(v: unknown): unknown {
  if (v === null) return null;
  if (Array.isArray(v)) return { type: 'array', len: v.length, first: descShape(v[0]) };
  if (typeof v === 'object') {
    const o = v as Record<string, unknown>;
    const out: Record<string, unknown> = { type: 'object', keys: Object.keys(o).slice(0, 8) };
    const first = o.vec ?? o.vector ?? o.embedding;
    if (first !== undefined) out.sample = descShape(first);
    return out;
  }
  return { type: typeof v };
}

/**
 * B 语义通道（契约 §5.B）：query -> embed -> searchVectorByVec。
 *
 * @returns Hit[]，route='vector'，score=cosine（[-1,1]，越大越相似），detail.cosine 同值。
 *          空查询 / 库里没有任何向量 / 维度全不匹配 -> 返回 [] 并在 diag.note 写明原因
 *          （这三种是 "确实没有可比的东西"，不是 "通道挂了"，所以不抛）。
 */
export async function searchVectorViaEmbed(
  store: Store,
  client: EmbedClientLike | null | undefined,
  q: string,
  k = 20,
  opts: {
    diag?: VectorDiag;
    /** 归一化查询向量算好后回调（供项目内定向召回复用，0 额外 embed 请求） */
    onQueryVec?: (vec: Float32Array) => void;
    /** 可选：只在指定项目 scope_key 内检索 */
    scopeKeys?: string[];
  } = {},
): Promise<Hit[]> {
  const diag = opts.diag;
  const kk = Math.max(1, Math.floor(Number.isFinite(k) ? k : 20));
  if (typeof q !== 'string' || q.trim() === '') {
    if (diag) diag.note = 'empty_query';
    return [];
  }
  const vectors = store.vectorCount();
  if (diag) diag.vectors = vectors;
  if (vectors === 0) {
    if (diag) diag.note = 'no_vectors';
    return [];
  }

  const t0 = performance.now();
  const emb = await embedQuery(client, q);
  if (opts.onQueryVec !== undefined) opts.onQueryVec(emb.vec);
  if (diag) {
    diag.dim = emb.dim;
    diag.model = emb.model;
    diag.embedMs = round2(performance.now() - t0);
  }

  // 维度分组：维度不一致的条目在 searchVectorByVec 里会被静默跳过，
  // 这里先把 "为什么会跳过" 算出来，避免把维度错配当成 "都不相关"。
  const dimRows = store.database
    .prepare('SELECT dim AS d, COUNT(*) AS c FROM mem_emb GROUP BY dim')
    .all() as unknown as Array<{ d?: unknown; c?: unknown }>;
  let total = 0;
  let comparable = 0;
  for (const r of dimRows) {
    const c = Number(r.c ?? 0);
    total += c;
    if (Number(r.d) === emb.dim) comparable += c;
  }
  if (diag) diag.skippedDim = Math.max(0, total - comparable);
  if (comparable === 0) {
    if (diag) {
      const dims = dimRows.map((r) => String(r.d)).join(',');
      diag.note = 'dim_mismatch(query=' + emb.dim + ', stored=[' + dims + '])';
    }
    return [];
  }

  const t1 = performance.now();
  const hits = searchVectorByVec(
    store,
    emb.vec,
    kk,
    opts.scopeKeys !== undefined && opts.scopeKeys.length > 0 ? { scopeKeys: opts.scopeKeys } : {},
  );
  if (diag) {
    diag.searchMs = round2(performance.now() - t1);
    if (diag.skippedDim && diag.skippedDim > 0) {
      diag.note = 'skipped_dim=' + diag.skippedDim;
    }
  }
  return hits;
}

function round2(x: number): number {
  return Math.round(x * 100) / 100;
}
