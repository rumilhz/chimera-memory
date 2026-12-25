/**
 * chimera-memory · 中文 bigram 切分（CONTRACT-v1.md §3，硬约束 1）
 *
 * 契约原例：
 *   输入: "翻译任务一律走本地"
 *   输出: "翻译 译任 任务 务一 一律 律走 走本 本地"
 *   规则: 只对 CJK 连续段切 bigram；ASCII/数字原样保留为整词；标点做分隔。
 *
 * 为什么必须这样：FTS5 的 unicode61 把一整段连续中文当成【一个】 token，
 * 于是 "翻译任务" 这种子串永远查不到（自测里有对照实验，见 test/core-selftest.ts 的 1b）。
 *
 * 落到 mem_fts：bigram_text = 这里产出的 token 用空格连起来，
 * 列上仍然用 tokenize='unicode61'（契约 §2），因为每个 bigram 之间已经有空格。
 */

/** CJK 码点范围：扩展A + 基本区 + 兼容区 + 假名 + 谚文（尽量覆盖到中文/日文/韩文正文） */
export function isCJKChar(ch: string): boolean {
  if (!ch) return false;
  const cp = ch.codePointAt(0)!;
  return (
    (cp >= 0x3400 && cp <= 0x4dbf) || // CJK Ext-A
    (cp >= 0x4e00 && cp <= 0x9fff) || // CJK 基本区
    (cp >= 0xf900 && cp <= 0xfaff) || // CJK 兼容
    (cp >= 0x3040 && cp <= 0x30ff) || // 平假名 / 片假名
    (cp >= 0xac00 && cp <= 0xd7af)    // 谚文音节
  );
}

/** 非 CJK 的“词字符”：Unicode 字母/数字/组合符 + 下划线（ASCII 原样保留为整词） */
const WORD_CHAR = /[\p{L}\p{N}\p{M}_]/u;

/**
 * 切分文本为 token 序列（保留原始顺序与重复）。
 * - CJK 连续段：重叠 bigram（长度 1 的段退化为单字本身，否则永远查不到单字）
 * - 非 CJK 词字符连续段：整词保留（"SQLite"/"fts5"/"x86_64" 原样）
 * - 其余一律当分隔符（标点、空白、emoji）
 */
export function tokenize(text: string): string[] {
  const out: string[] = [];
  if (!text) return out;

  let cjk: string[] = [];
  let word = '';

  const flushCjk = (): void => {
    if (cjk.length === 1) {
      // 单字成段：保留本身。bigram 无法覆盖单字，丢它等于丢掉可检索性。
      out.push(cjk[0]);
    } else if (cjk.length >= 2) {
      for (let i = 0; i + 1 < cjk.length; i++) out.push(cjk[i] + cjk[i + 1]);
    }
    cjk = [];
  };
  const flushWord = (): void => {
    if (word.length > 0) {
      out.push(word);
      word = '';
    }
  };

  for (const ch of text) {
    if (isCJKChar(ch)) {
      flushWord();
      cjk.push(ch);
    } else if (WORD_CHAR.test(ch)) {
      flushCjk();
      word += ch;
    } else {
      flushCjk();
      flushWord();
    }
  }
  flushCjk();
  flushWord();
  return out;
}

/** 写进 mem_fts.bigram_text 的形态：空格分隔的 bigram 串 */
export function bigramText(text: string): string {
  return tokenize(text).join(' ');
}

/** 去重、保序（构造 FTS 查询用） */
export function tokenizeUnique(text: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const t of tokenize(text)) {
    if (!seen.has(t)) {
      seen.add(t);
      out.push(t);
    }
  }
  return out;
}

/**
 * 短语查询串：'"a b c"'。
 * 相邻性由 FTS5 的 phrase 语义保证 => 对应“中文子串”语义（真·子串命中）。
 * token 只含字母/数字/组合符/下划线，不含引号，无需转义。
 */
export function ftsPhraseQuery(input: string): string | null {
  const toks = tokenize(input);
  if (toks.length === 0) return null;
  return '"' + toks.join(' ') + '"';
}

/**
 * FTS5 表达式里最多塞多少个 token。
 * 真实用户提问 p50=117 字，bigram 在 110+ 个；OR 表达式无限长会把 parser/计划搞爆，
 * 所以统一截断到 64 项（截断要能被上层看见：调用方把 dropped 记进 Hit.detail.note）。
 */
export const MAX_FTS_TERMS = 64;

/**
 * OR 查询（A 路的默认语义）：任一个 bigram 出现就算候选，排序交给 bm25。
 * 为什么不是 AND/短语：真实长句里只要有一个 bigram 不在这条记忆里，AND/短语就整条死掉
 * （实测 200 条真实提问，短语/AND 零命中 95%）。BM25 的 IDF 天然压低“怎么/什么”这类高频 bigram。
 */
export function ftsOrQuery(
  input: string,
  maxTerms = MAX_FTS_TERMS,
): { expr: string | null; terms: string[]; dropped: number } {
  const all = tokenizeUnique(input);
  const terms = all.slice(0, Math.max(1, maxTerms));
  if (terms.length === 0) return { expr: null, terms: [], dropped: 0 };
  return {
    expr: terms.map((t) => '"' + t + '"').join(' OR '),
    terms,
    dropped: all.length - terms.length,
  };
}

/** 由已切好的 token 直接拼短语查询（调用方已做过去重/截断） */
export function ftsPhraseFromTerms(terms: readonly string[]): string | null {
  if (terms.length === 0) return null;
  return '"' + terms.join(' ') + '"';
}

/** 由已切好的 token 直接拼 AND 查询 */
export function ftsAndFromTerms(terms: readonly string[]): string | null {
  if (terms.length === 0) return null;
  return terms.map((t) => '"' + t + '"').join(' AND ');
}

/** AND 兜底查询串：所有 token 都出现即可（不保证相邻）。'tok1' AND 'tok2' ... */
export function ftsAndQuery(input: string): string | null {
  const toks = tokenizeUnique(input);
  if (toks.length === 0) return null;
  return toks.map((t) => '"' + t + '"').join(' AND ');
}

/** 调试/观测用：返回 token 数与 bigram 串，不参与检索 */
export function tokenizeInfo(text: string): { tokens: number; unique: number; bigramText: string } {
  const toks = tokenize(text);
  return {
    tokens: toks.length,
    unique: new Set(toks).size,
    bigramText: toks.join(' '),
  };
}
