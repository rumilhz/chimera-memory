/**
 * src/recall/exact.ts -- C 精确通道：memories.title / trigger 的正则或子串命中（契约 §5.C）
 *
 * 为什么单开一路：字面 BM25 走的是 bigram 短语（要求整串相邻），而 "精确通道" 要的是
 * "用户这句话里出现了某条记忆的 trigger 关键词"（方向相反：trigger ∈ query），
 * 或 "这条记忆的标题就是用户在说的东西"（title ∈ query / query ∈ title）。
 * 这类命中在 BM25 里权重很低甚至为零，所以必须单独成路，用 RRF 的排名给它话语权。
 *
 * trigger 从哪来：DDL 的 memories 表里**没有** trigger 列（契约 §2），
 * trigger 只存在于正文 frontmatter（仓库里真实记忆文件就是这么写的），
 * 所以本层必须读正文文件的 frontmatter。为此加了按 (id, body_path, content_hash)
 * 记忆的进程内缓存：内容一变 hash 就变，缓存自然失效，不会读到旧 trigger。
 *
 * 本层**不做** state/host/scope 过滤 —— 与 searchLexical 一致，可见性统一由 admit 决定。
 * （所以 superseded 的条目也会进候选池，然后被 admit 按 state 砍掉；这不是浪费，是让
 *  "砍掉了多少" 可以被统计到。）
 *
 * 打分（越大越好；RRF 只用排名，所以这个尺度只影响本路内部顺序）：
 *   W_TRIGGER_IN_QUERY     = 1.0   某条 trigger 是用户查询的子串
 *   W_TITLE_CONTAINS_QUERY = 1.4   整条查询是标题的子串
 *   W_QUERY_CONTAINS_TITLE = 1.2   标题是整条查询的子串
 *   W_TERM_IN_TITLE        = 0.8   查询里的某个词是标题的子串（整条命中时不再算）
 *   score = max(weights) * (1 + 0.1 * (命中条数 - 1))
 */

import { existsSync, readFileSync } from 'node:fs';
import type { Hit, MemoryRow } from '../types.ts';
import { parseDocument, resolveBodyPath } from '../core/body.ts';
import type { Store } from '../core/store.ts';
import { RecallError } from './errors.ts';

export const W_TRIGGER_IN_QUERY = 1.0;
export const W_TITLE_CONTAINS_QUERY = 1.4;
export const W_QUERY_CONTAINS_TITLE = 1.2;
export const W_TERM_IN_TITLE = 0.8;
export const MATCH_EXTRA = 0.1;

const TRIGGER_CACHE_MAX = 4096;
const triggerCache = new Map<string, string[]>();

/** 测试用：清 trigger 缓存（正常情况下靠 content_hash 自动失效）。 */
export function clearTriggerCache(): void {
  triggerCache.clear();
}

export interface ExactDiag {
  scanned?: number;
  bodiesRead?: number;
  bodyMissing?: number;
  triggerCached?: number;
  triggerTotal?: number;
  matcher?: string;
  /** 正文 frontmatter 解析失败等（不抛错，但必须能被看见） */
  bodyErrors?: string[];
  note?: string;
}

export interface ExactOptions {
  /** 只看 active（默认 false：可见性交给 admit，与 searchLexical 一致） */
  onlyActive?: boolean;
  /** 是否读 trigger（默认 true） */
  useTrigger?: boolean;
  /** auto: 查询写成 /re/flags 就当正则，否则按字面；literal 强制字面；regex 强制正则 */
  matcher?: 'auto' | 'literal' | 'regex';
  /** 单字查询段丢弃阈值（默认 2；"的" 这种单字当词会产生海量噪声命中） */
  minTermLen?: number;
  /** 最多扫多少条记忆（默认 5000，防止全表 + 全正文读把一轮召回拖垮） */
  maxScan?: number;
  memoryRoot?: string;
  diag?: ExactDiag;
}

/** 把 frontmatter 里的 trigger / triggers / keywords 归一成 string[] */
function asStringList(v: unknown): string[] {
  const one = (s: string): string => s.trim();
  if (typeof v === 'string') {
    return v.split(/[,，、]/).map(one).filter((s) => s !== '');
  }
  if (Array.isArray(v)) {
    const out: string[] = [];
    for (const x of v) {
      if (typeof x === 'string') {
        const s = one(x);
        if (s !== '') out.push(s);
      } else if (typeof x === 'number' && Number.isFinite(x)) {
        out.push(String(x));
      }
    }
    return out;
  }
  return [];
}

/**
 * 读一条记忆的 trigger 列表（来自正文 frontmatter；没有正文/没有 trigger -> []）。
 * 命中缓存时零 I/O。正文解析失败不抛错，但会记进 diag.bodyErrors（要在 stats.notes 里露出来）。
 */
export function readTriggers(row: MemoryRow, memoryRoot: string, diag?: ExactDiag): string[] {
  const key = row.id + '|' + (row.body_path ?? '') + '|' + (row.content_hash ?? '');
  const cached = triggerCache.get(key);
  if (cached !== undefined) {
    if (diag) diag.triggerCached = (diag.triggerCached ?? 0) + 1;
    return cached;
  }
  let out: string[] = [];
  if (row.body_path) {
    const abs = resolveBodyPath(memoryRoot, row.body_path);
    if (existsSync(abs)) {
      if (diag) diag.bodiesRead = (diag.bodiesRead ?? 0) + 1;
      try {
        const fm = parseDocument(readFileSync(abs, 'utf8')).frontmatter;
        out = asStringList(fm.trigger ?? fm.triggers ?? fm.keywords ?? fm.trigger_words);
      } catch (err) {
        if (diag) {
          const list = diag.bodyErrors ?? (diag.bodyErrors = []);
          if (list.length < 8) {
            list.push(row.id + ': ' + (err instanceof Error ? err.message : String(err)));
          }
        }
      }
    } else if (diag) {
      diag.bodyMissing = (diag.bodyMissing ?? 0) + 1;
    }
  }
  if (triggerCache.size >= TRIGGER_CACHE_MAX) triggerCache.clear();
  triggerCache.set(key, out);
  return out;
}

interface Matcher {
  kind: 'literal' | 'regex';
  /** 大小写不敏感；入参是原始串 */
  test(raw: string): boolean;
  source: string;
}

function makeMatcher(query: string, mode: 'auto' | 'literal' | 'regex'): Matcher {
  let pat = query;
  let flags = '';
  let useRegex = mode === 'regex';
  if (mode === 'auto') {
    const m = /^\/(.+)\/([A-Za-z]*)$/s.exec(query);
    if (m !== null && m[1].trim() !== '') {
      pat = m[1];
      flags = m[2];
      useRegex = true;
    }
  }
  if (!useRegex) {
    const needle = pat.toLowerCase();
    return {
      kind: 'literal',
      source: pat,
      test(raw: string): boolean {
        return raw.toLowerCase().includes(needle);
      },
    };
  }
  // g/y 会让 lastIndex 影响后续 test；统一去掉，靠每次调用前的 lastIndex=0 也可，但更简单是删掉
  const safeFlags = flags.replace(/[gy]/g, '');
  if (/[^imsu]/.test(safeFlags)) {
    throw new RecallError('exact', 'BAD_REGEX_FLAGS', '不支持的正则 flag: ' + flags);
  }
  let re: RegExp;
  try {
    re = new RegExp(pat, safeFlags);
  } catch (err) {
    throw new RecallError(
      'exact',
      'BAD_REGEX',
      '/' + pat + '/' + flags + ' 编译失败: ' + (err instanceof Error ? err.message : String(err)),
    );
  }
  return {
    kind: 'regex',
    source: '/' + pat + '/' + safeFlags,
    test(raw: string): boolean {
      re.lastIndex = 0;
      return re.test(raw);
    },
  };
}

/** 查询里的"词"：按非词字符切段，CJK 长段再补 4 字滑窗（步长 2），兜住 "向量检索怎么做" 里的 "向量检索" */
export function queryTerms(query: string, minTermLen = 2): string[] {
  const out = new Set<string>();
  const runs = query.split(/[^\p{L}\p{N}_]+/u).filter((s) => s !== '');
  for (const r of runs) {
    const low = r.toLowerCase();
    if (r.length >= minTermLen) out.add(low);
    if (r.length > 4 && /[\u3400-\u9fff]/.test(r)) {
      let i = 0;
      for (; i + 4 <= r.length; i += 2) out.add(r.slice(i, i + 4).toLowerCase());
      if (i < r.length) out.add(r.slice(r.length - 4).toLowerCase());
    }
  }
  return [...out];
}

/** 去掉空白后比较（"SQLite 索引" 与 "SQLite索引" 视为同一个串） */
function compact(s: string): string {
  return s.toLowerCase().replace(/\s+/g, '');
}

/**
 * C 精确通道。
 * @returns Hit[]，route='exact'；detail.matched 是被命中的 trigger/词（便于轨迹解释）。
 */
export function searchExact(
  store: Store,
  q: string,
  k = 20,
  opts: ExactOptions = {},
): Hit[] {
  if (typeof q !== 'string' || q.trim() === '') {
    if (opts.diag) opts.diag.note = 'empty_query';
    return [];
  }
  const query = q.trim();
  const kk = Math.max(1, Math.floor(Number.isFinite(k) ? k : 20));
  const matcher = makeMatcher(query, opts.matcher ?? 'auto');
  const diag = opts.diag;
  if (diag) diag.matcher = matcher.kind + ':' + matcher.source;

  const root = opts.memoryRoot ?? store.memoryRoot;
  const minTermLen = opts.minTermLen ?? 2;
  const terms = queryTerms(query, minTermLen);
  const qCompact = compact(query);
  const maxScan = Math.max(1, Math.floor(opts.maxScan ?? 5000));

  const rows = store.all();
  const scanRows = rows.slice(0, maxScan);
  if (diag) {
    diag.scanned = scanRows.length;
    if (rows.length > scanRows.length) {
      diag.note = 'max_scan=' + maxScan + ' 只扫了 ' + scanRows.length + '/' + rows.length;
    }
  }

  const hits: Hit[] = [];
  for (const row of scanRows) {
    if (opts.onlyActive === true && row.state !== 'active') continue;
    const titleHit = matcher.test(row.title);
    const matched: string[] = [];
    let best = 0;
    let n = 0;
    const push = (w: number): void => {
      n += 1;
      if (w > best) best = w;
    };

    if (titleHit) push(W_TITLE_CONTAINS_QUERY);
    // title ∈ query：单字标题（如 "我"）会让任何查询都命中，所以要求 >= 2 字
    const titleC = compact(row.title);
    if (titleC.length >= 2 && qCompact.includes(titleC)) push(W_QUERY_CONTAINS_TITLE);
    if (!titleHit) {
      for (const t of terms) {
        if (row.title.toLowerCase().includes(t)) {
          push(W_TERM_IN_TITLE);
          if (matched.length < 8) matched.push(t);
        }
      }
    }
    if (opts.useTrigger !== false) {
      const triggers = readTriggers(row, root, diag);
      if (diag) diag.triggerTotal = (diag.triggerTotal ?? 0) + triggers.length;
      for (const g of triggers) {
        const gc = compact(g);
        if (gc === '') continue;
        if (qCompact.includes(gc)) {
          push(W_TRIGGER_IN_QUERY);
          if (matched.length < 8) matched.push(g);
        }
      }
    }
    if (n === 0) continue;
    const score = best * (1 + MATCH_EXTRA * (n - 1));
    hits.push({
      id: row.id,
      score,
      route: 'exact',
      detail: {
        matched,
        note: 'exact:' + (matcher.kind === 'regex' ? matcher.source : 'literal') + ', hits=' + n,
      },
    });
  }

  hits.sort((a, b) => (b.score !== a.score ? b.score - a.score : a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return hits.slice(0, kk);
}
