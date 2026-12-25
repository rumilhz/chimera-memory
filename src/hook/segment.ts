/**
 * src/hook/segment.ts -- 钩子层的切段（纯函数，零依赖，单独可测）
 *
 * 为什么切段：agent/pre-step 每轮只拿到一条用户输入，但一条输入里常混着
 * "背景 + 具体问题 + 约束"。用整条长句去检索，BM25/embedding 都会被无关部分稀释，
 * 所以先切成几段分别召回，再由判官逐段打分取 max（见 prestep.ts）。
 *
 * 规则（docs/00 §4 + docs/05 A1）：
 *   1. 单段 <= maxChars（默认 400，按【码点】数，与 inject/render.charLen 同口径）
 *   2. 按句末标点切：。！？；… 与换行；ASCII . ! ? ; 只在【后面跟空白或到结尾】时才算句末
 *      —— 否则 "3.14" / "v1.2" / "a.b" 会被切开，检索词就废了
 *   3. **不设段数上限**：一直切到文本末尾，最后一段必须包含尾部（A1 的核心）
 *   4. 相邻段重叠 <= overlapChars（默认 80）：
 *      - 能落在整句起点就落整句起点（干净的查询）
 *      - 整句比重叠窗口还长（长句/代码硬切）时，按字符重叠
 *      —— 这是为了防止关键词正好卡在段边界、两边都只拿到半截
 *   5. 单句本身就超过 maxChars（贴长命令行/长代码）时按 maxChars 硬切
 *
 * 为什么不再"最多 3 段"：3 段是早期为了压 e2e 延迟拍的默认值，不是设计。
 * 用户 2026-11-11 已确认：段数按输入长度与重叠自然决定，不设固定上限；
 * 超出部分丢弃会让长语音输入的尾部永远进不了判官（docs/00 §4、docs/05 A1）。
 *
 * 本文件不 import 任何东西（不依赖 store / 判官 / DSH），
 * 所以 test/hook-selftest.ts 可以只测它，不需要建库。
 */

/** 单段字符上限：400（02 规格 §2.1/§2.2 的粗切段口径） */
export const MAX_SEG_CHARS = 400;
/** 相邻段默认重叠字数：80（20% of 400；可按目标小模型的 max pair length 调） */
export const DEFAULT_SEG_OVERLAP = 80;

export interface SegmentOptions {
  /** 单段字符上限，默认 MAX_SEG_CHARS(400)；下限 1 */
  maxChars?: number;
  /** 相邻段重叠上限，默认 DEFAULT_SEG_OVERLAP(80)；0 = 不重叠；会被夹到 maxChars-1 */
  overlapChars?: number;
}

/** 句末标点（全角/半角）+ 换行：切在这里，标点留在前一段 */
const HARD_END = new Set(['。', '！', '？', '；', '…', '\n', '\u2028', '\u2029']);
/** ASCII 句末标点：只有后面跟空白或到结尾才算句末（避免切开小数/版本号/域名） */
const SOFT_END = new Set(['.', '!', '?', ';']);
/** 中文句末/分隔标点：合并两片时**不插空格**（否则会出现"CPU。 问题："这种中英混排的空格） */
const CJK_PUNCT = new Set(['。', '！', '？', '；', '…', '，', '、', '：']);

/** 码点数（注入预算的唯一计量单位，与 inject/render.charLen 一致） */
function cpLen(s: string): number {
  let n = 0;
  for (const _ch of s) n += 1;
  return n;
}

/** 把连续空白压成一个空格并去首尾：段是"一句话查询"，不该带排版换行 */
function normalizeWs(s: string): string {
  return s.replace(/\s+/g, ' ').trim();
}

/** 第一步：把原文切成"句子片"（片不等于段；片还要按长度装箱） */
function splitPieces(text: string): string[] {
  const chars = Array.from(text);
  const pieces: string[] = [];
  let cur = '';
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i] as string;
    if (ch === '\r') {
      // CRLF：\r 只当分隔符，不把 \r 写进段里
      if (cur !== '') {
        pieces.push(cur);
        cur = '';
      }
      if (chars[i + 1] === '\n') i += 1;
      continue;
    }
    cur += ch;
    let end = HARD_END.has(ch);
    if (!end && SOFT_END.has(ch)) {
      const next = chars[i + 1];
      end = next === undefined || /\s/.test(next);
    }
    if (end) {
      pieces.push(cur);
      cur = '';
    }
  }
  if (cur !== '') pieces.push(cur);
  return pieces;
}

/**
 * 把句子片拼成一条连续的字符流，并记下每个句子片的结束位置（码点下标）。
 *
 * 为什么不直接对原文切片：原文里有 CRLF、连续空白、Markdown 换行；
 * 先归一化成"句子 + 单个分隔符"的流，段与段的边界才稳定可测。
 */
function buildFlat(pieces: readonly string[]): { cps: string[]; bounds: number[] } {
  const cps: string[] = [];
  const bounds: number[] = [];
  for (const piece of pieces) {
    const p = normalizeWs(piece);
    if (p === '') continue;
    if (cps.length > 0) {
      const tail = cps[cps.length - 1] as string;
      if (!CJK_PUNCT.has(tail)) cps.push(' ');
    }
    for (const ch of p) cps.push(ch);
    bounds.push(cps.length);
  }
  return { cps, bounds };
}

/** 第一个 >= x 的下标（bounds 递增） */
function lowerBound(bounds: readonly number[], x: number): number {
  let lo = 0;
  let hi = bounds.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if ((bounds[mid] as number) < x) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** 最后一个 <= x 的句界；没有（或 <= floor）返回 -1 */
function lastBoundaryAtMost(bounds: readonly number[], x: number, floor: number): number {
  let i = lowerBound(bounds, x + 1) - 1;
  while (i >= 0 && (bounds[i] as number) > x) i -= 1;
  const v = i >= 0 ? (bounds[i] as number) : -1;
  return v > floor ? v : -1;
}

/**
 * 切段主入口。
 *
 * @example
 *   segment('背景：本机只有 CPU。问题：翻译任务该走本地还是云端？')
 *   // => ['背景：本机只有 CPU。问题：翻译任务该走本地还是云端？']   （<=400，合并成 1 段）
 *   segment(长文本) // => 不设上限；每段 <= 400；相邻段有 <=80 字重叠；尾部不丢
 */
export function segment(text: string, opts: SegmentOptions = {}): string[] {
  const maxChars = Math.max(1, Math.floor(opts.maxChars ?? MAX_SEG_CHARS));
  const overlapChars = Math.min(
    Math.max(0, Math.floor(opts.overlapChars ?? DEFAULT_SEG_OVERLAP)),
    maxChars - 1,
  );
  const raw = typeof text === 'string' ? text : '';
  if (raw.trim() === '') return [];

  const { cps, bounds } = buildFlat(splitPieces(raw));
  const n = cps.length;
  if (n === 0) return [];

  const out: string[] = [];
  /**
   * 句界离段首太近时不要在此收尾：否则"一句很短 + 下一句很长"会切出一个
   * 只有几个字的段，白烧一次判官调用。1/8 是经验阈值（400 字 -> 50 字）。
   */
  const minSnap = Math.max(1, Math.floor(maxChars / 8));
  let start = 0;

  while (start < n) {
    while (start < n && /\s/.test(cps[start] as string)) start += 1;
    if (start >= n) break;

    let end = Math.min(n, start + maxChars);
    if (end < n) {
      const b = lastBoundaryAtMost(bounds, end, start);
      if (b > start && b - start >= minSnap) end = b;
    }

    const seg = normalizeWs(cps.slice(start, end).join(''));
    if (seg !== '') out.push(seg);
    if (end >= n) break;

    // 下一段从"本段末尾往前 overlapChars"开始；能落在整句起点就落整句起点。
    let next = Math.max(0, end - overlapChars);
    const nb = lowerBound(bounds, next);
    if (nb < bounds.length) {
      const at = bounds[nb] as number;
      if (at > next && at < end) next = at;
    }
    // 段长 <= overlap 时 next 会 <= start；强制前进，绝不死循环。
    if (next <= start) next = end;
    start = next;
  }

  return out;
}

/** 段的字符数（给 stats/trace 用；省得每个调用点自己数） */
export function segmentChars(segments: readonly string[]): number[] {
  return segments.map((s) => cpLen(s));
}
