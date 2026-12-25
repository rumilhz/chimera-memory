/**
 * src/hook/query-builder.ts -- B1 QueryBuilder（Spec v2 §3.3，纯函数，零 I/O，零第三方依赖）
 *
 * 要解决的问题：`beforeStep` 原来只拿本轮 prompt 切段，上一轮的 user/assistant 语境全丢，
 * 于是"继续干 / 按刚才的改 / 照这个"这类指代段召回不到目标记忆；反过来，如果把上轮 400 字
 * 无脑拼进每一段，又会在话题突变时把上轮无关主题拉进召回（Spec §6 风险表）。
 *
 * 本模块只做"规则装配"，不查库、不调 LLM、不写盘：
 *   1. 切段复用 segment.ts（A1：不设段数上限、默认 80 字重叠、尾部不丢），不另写切段。
 *   2. 上下文提取（默认 maxContextChars = 400）：
 *      - 剥离围栏代码块：> 3 行的替换成 `[code:<lang>]`，替换前先把里面的
 *        文件路径 / 函数名·标识符 / 报错码 / IP 抽进 hardAnchors；
 *      - hardAnchors ≤ 120 字：路径、标识符、命令、mem-* ID（外加报错码 / IP）；
 *      - prevUserSlice ≤ 120 字：首 80 + 省略号 + 尾 39；
 *      - prevAsstSlice ≤ 160 字：取末尾有效段落（结论/下一步在尾部）；
 *      - redactSecrets()：API key / token / password / Bearer / sk-xxx → [REDACTED]。
 *   3. 信号密度判定 isReferential()：有效字数 < 40 或命中指代/承接词，且不含明确
 *      文件路径 / 新专有实体；命中显式实体时**否决**指代判定（见文件末"与 Spec 字面的偏差"）。
 *   4. 召回侧防稀释：指代段才拼上轮硬锚点 + 上轮结论（≤80 字）；强信号独立段 recallQuery
 *      就是 rawSeg 本身；多段长文第 2~N 段挂本轮首段的主题锚点（intra_turn_head）。
 *   5. 判官侧统一模板（Local/Cloud 完全一致）：
 *        [当前片段]\n<rawSeg>\n[语境参考]\n<contextBlock>
 *      无上下文时省略 [语境参考]；judgeQuery ≤ 1200 码点，超了先裁 contextBlock，
 *      绝不在正常配置下裁 rawSeg。
 *
 * 纯函数：同一入参两次调用结果完全一致；不读环境、不读时钟。
 */

import { segment } from './segment.ts';

// ---------------------------------------------------------------- 常量（Spec §3.3 默认值）
/** 上下文字符预算：默认 400 */
export const DEFAULT_MAX_CONTEXT_CHARS = 400;
/** 判官 query 上限：1200 码点（配合 L1Card ≤220 + instruct/模板 ≈1550 token） */
export const JUDGE_QUERY_MAX = 1200;
/** 硬锚点预算：120 字 */
export const HARD_ANCHORS_MAX = 120;
/** 上轮用户切片：首 80 + 尾 39 + 省略号 = 120 字 */
export const PREV_USER_SLICE_MAX = 120;
/** 上轮 assistant 切片：160 字（取末尾有效段落） */
export const PREV_ASST_SLICE_MAX = 160;
/** 指代段召回时拼入的上轮结论长度：80 字 */
export const RECALL_PREV_ASST_MAX = 80;
/** 多段长文里"本轮首段主题锚点"的首句上限：120 字 */
export const INTRA_HEAD_TOPIC_MAX = 120;
/** 有效字数下限：低于它就算弱信号 */
export const REFERENTIAL_MIN_CHARS = 40;
/** 围栏代码块超过这么多行才替换成 `[code:<lang>]` */
export const MAX_INLINE_CODE_LINES = 3;

/** 防超长上下文把 2ms 预算吃穿：只看尾部/两端的窗口就够（结论都在尾部） */
const MAX_USER_CONTEXT_INPUT = 4000;
const MAX_ASST_CONTEXT_INPUT = 8000;

// ---------------------------------------------------------------- 对外类型（Spec §3.3）
/**
 * 上轮语境。**调用方（plugin-entry.js）必须先剥掉框架消息与 plugin:* 注入**；
 * prevAssistant 里的大段工具原始输出也应已剥掉（本模块仍会再剥一次围栏代码块并脱敏）。
 */
export interface TurnContextInput {
  /** 上一轮用户原话（已剥离框架/plugin 消息） */
  prevUser?: string;
  /** 上一轮 assistant 回答（已剥离工具原始大输出与代码块正文） */
  prevAssistant?: string;
  /** 仅当 prevUser 有效字数 < 20 时补取：上上轮用户原话 */
  prev2User?: string;
}

/** 本段上下文来自哪里：无 / 上一轮 / 本轮首段 */
export type ContextSource = 'none' | 'prev_turn' | 'intra_turn_head';

export interface BuiltSegmentQuery {
  /** 段下标（从 0 开始，与 segment() 输出顺序一致） */
  segIdx: number;
  /** 原始段文本（segment() 归一化后的结果，未脱敏；对外写 trace 请用 recallQuery/judgeQuery） */
  rawSeg: string;
  /** 是否弱信号 / 指代依赖段 */
  isReferential: boolean;
  /** 进 3 路召回（字面/向量/精确）。强信号独立段 === rawSeg，防话题切换污染 */
  recallQuery: string;
  /** 进判官（结构化模板，≤ 1200 码点） */
  judgeQuery: string;
  /** 实际进入 judgeQuery 的 contextBlock 码点数（写 trace 用） */
  contextChars: number;
  /** 上下文来源（写 trace 用） */
  contextSource: ContextSource;
}

/** 切段参数（maxChars / overlapChars 透传给 segment.ts；maxContextChars 默认 400） */
export interface BuildSegmentQueriesOptions {
  maxChars: number;
  overlapChars: number;
  maxContextChars?: number;
}

// ---------------------------------------------------------------- 基础工具
const EFFECTIVE_CHAR_RE = /[\p{L}\p{N}]/gu;

/** 码点数（与 inject/render.charLen、segment.ts 同口径） */
function cpLen(s: string): number {
  let n = 0;
  for (const _ch of s) n += 1;
  return n;
}

/** 取前 n 个码点 */
function cpHead(s: string, n: number): string {
  if (n <= 0) return '';
  const arr = Array.from(s);
  return arr.length <= n ? s : arr.slice(0, n).join('');
}

/** 取后 n 个码点（结论在尾部时用这个） */
function cpTail(s: string, n: number): string {
  if (n <= 0) return '';
  const arr = Array.from(s);
  return arr.length <= n ? s : arr.slice(arr.length - n).join('');
}

/** 把连续空白压成一个空格并去首尾 */
function normalizeWs(s: string): string {
  return String(s ?? '').replace(/\s+/g, ' ').trim();
}

/** 有效字数：只数字母/数字（标点、空白不算"实质内容"） */
function effectiveChars(s: string): number {
  const m = String(s ?? '').match(EFFECTIVE_CHAR_RE);
  return m === null ? 0 : m.length;
}

/** 逐行规整，连续空行压成一个，首尾空行去掉（保留段落边界给 prevAsstSlice 用） */
function normalizeProse(text: string): string {
  const lines = String(text ?? '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((l) => l.replace(/[ \t]+/g, ' ').trim());
  const out: string[] = [];
  for (const l of lines) {
    if (l === '' && (out.length === 0 || out[out.length - 1] === '')) continue;
    out.push(l);
  }
  while (out.length > 0 && out[out.length - 1] === '') out.pop();
  return out.join('\n');
}

// ---------------------------------------------------------------- 脱敏（Spec §6：发网前统一过这一关）
/**
 * 隐私脱敏正则（与 src/extract/apply.ts 的 SECRET_PATTERNS 同源，并补了 JWT / 泛 token 赋值）。
 * 为什么放在这里而不是 import：QueryBuilder 必须保持"零依赖、<2ms、纯函数"，不能为了
 * 8 个正则把 extract 整条依赖链（store/ledger）拖进钩子热路径；两边正则需同步维护。
 */
const SECRET_PATTERNS: readonly RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/g,
  /\bsk-[A-Za-z0-9_-]{16,}\b/g,
  /\bghp_[A-Za-z0-9]{20,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bglm-[A-Za-z0-9]{8,}\b/g,
  /\bBearer\s+[A-Za-z0-9._~+/-]{16,}=*/gi,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
  /\b(?:api[_-]?key|secret[_-]?key|access[_-]?token|auth[_-]?token|refresh[_-]?token|token|password|passwd|pwd)\s*[:=]\s*['"]?[A-Za-z0-9._~+/=-]{8,}/gi,
];

/** 把 API key / token / 密码 / Bearer / sk-xxx 等替换成 [REDACTED]（幂等） */
export function redactSecrets(text: string): string {
  let out = String(text ?? '');
  for (const re of SECRET_PATTERNS) out = out.replace(re, '[REDACTED]');
  return out;
}

// ---------------------------------------------------------------- 围栏代码块
interface FencePiece {
  code: boolean;
  /** 信息串的第一个词，如 ts / bash（无则空串） */
  info: string;
  text: string;
}

/** 把文本拆成"散文片 + 代码片"（未闭合的围栏按代码片处理到结尾） */
function splitFences(src: string): FencePiece[] {
  const pieces: FencePiece[] = [];
  const lines = String(src ?? '').replace(/\r\n?/g, '\n').split('\n');
  let buf: string[] = [];
  let inCode = false;
  let fenceChar = '';
  let info = '';
  const push = (code: boolean): void => {
    const text = buf.join('\n');
    buf = [];
    if (text.trim() === '') return;
    pieces.push({ code, info: code ? info : '', text });
  };
  for (const line of lines) {
    const m = /^[ \t]*(`{3,}|~{3,})[ \t]*(.*)$/.exec(line);
    if (m === null) {
      buf.push(line);
      continue;
    }
    const tok = m[1] as string;
    if (!inCode) {
      push(false);
      inCode = true;
      fenceChar = tok[0] as string;
      const rest = (m[2] as string).trim();
      info = rest === '' ? '' : (rest.split(/[ \t]+/)[0] as string);
      continue;
    }
    if (tok[0] === fenceChar) {
      push(true);
      inCode = false;
      fenceChar = '';
      info = '';
      continue;
    }
    // 代码块内部出现另一种围栏字符：当普通内容
    buf.push(line);
  }
  push(inCode);
  return pieces;
}

/** `[code:<lang>]` 标记（无语言时 `[code]`） */
function codeMarker(info: string): string {
  const lang = String(info ?? '')
    .trim()
    .toLowerCase()
    .replace(/^\{?\./, '')
    .replace(/[^a-z0-9+#._-].*$/, '');
  return lang === '' ? '[code]' : '[code:' + lang + ']';
}

interface SanitizedContext {
  /** 可读散文：围栏已剥离/替换，已脱敏；保留段落边界 */
  prose: string;
  /** 被剥离的代码正文拼串（只用来抽硬锚点，不对外输出） */
  codeText: string;
}

/**
 * 剥离围栏代码块：
 *   - 代码正文留进 codeText（供 hardAnchors 抽路径/函数名/报错码/IP）；
 *   - > MAX_INLINE_CODE_LINES 行的代码块在散文里替换成 `[code:<lang>]`；
 *   - ≤ 3 行的短代码原样保留（短命令/短片段本身有信息量）。
 */
function sanitizeForContext(raw: string): SanitizedContext {
  const src = String(raw ?? '');
  if (src.trim() === '') return { prose: '', codeText: '' };
  const proseParts: string[] = [];
  const codeParts: string[] = [];
  for (const p of splitFences(src)) {
    if (!p.code) {
      proseParts.push(p.text);
      continue;
    }
    codeParts.push(p.text);
    const nonEmptyLines = p.text.split('\n').filter((l) => l.trim() !== '');
    if (nonEmptyLines.length > MAX_INLINE_CODE_LINES) {
      proseParts.push(codeMarker(p.info));
    } else {
      const lang = p.info.trim();
      proseParts.push('```' + lang + '\n' + p.text + '\n```');
    }
  }
  return { prose: redactSecrets(normalizeProse(proseParts.join('\n'))), codeText: codeParts.join('\n') };
}

// ---------------------------------------------------------------- 硬锚点提取
/** 可识别的源码/配置扩展名（用于裸文件名锚点） */
const PATH_EXT =
  'ts|tsx|js|jsx|mjs|cjs|py|pyi|md|json|jsonl|yml|yaml|toml|ini|cfg|conf|env|sql|db|sqlite|txt|log|sh|ps1|bat|cmd|c|h|cc|cpp|hpp|rs|go|java|kt|swift|cs|rb|php|css|scss|html|xml|zip|gz|tar|png|jpg|jpeg|webp|onnx|safetensors|gguf';

function fileExtRe(): RegExp {
  return new RegExp('\\b[A-Za-z0-9_-]+\\.(?:' + PATH_EXT + ')\\b', 'g');
}

interface AnchorBuckets {
  paths: string[];
  mem: string[];
  idents: string[];
  errors: string[];
  ips: string[];
  cmds: string[];
}

const COMMAND_WORD =
  'npm|pnpm|npx|yarn|bun|node|deno|python3?|pip3?|uv|git|tsc|sqlite3|curl|wget|docker|ssh|scp|rsync|pwsh|powershell|cd|ls|cat|grep|rg|sed|awk|mkdir|rmdir|rm|cp|mv|chmod|chown|make|cmake|pytest|vitest|jest';

/** 从一段（可能含代码正文的）文本里收集六类锚点候选（未去重、未限量） */
function collectAnchors(text: string): AnchorBuckets {
  const out: AnchorBuckets = { paths: [], mem: [], idents: [], errors: [], ips: [], cmds: [] };
  const src = String(text ?? '');
  if (src.trim() === '') return out;
  // 先把 URL 抹掉：否则 `http://host/a/b` 会被相对路径正则截成 `host/a/b`
  const scrubbed = src.replace(/\bhttps?:\/\/[^\s"'`<>]+/g, ' ');

  // ---- 路径：Windows 绝对 / Unix 绝对 / 相对多级 / 裸文件名
  for (const m of scrubbed.matchAll(/[A-Za-z]:[\\/][^\s"'`<>|，。；;：)）\]】]+/g)) out.paths.push(m[0]);
  // Unix 绝对路径：'/' 前面必须是行首/空白/引号/括号/等号（不能是单词字符，
  // 否则 "src/hook/x.ts" 会被这里截成 "/hook/x.ts"，用短令牌挤掉长令牌）
  for (const m of scrubbed.matchAll(
    /(?:^|[\s"'`(（【=:,，])((?:~|\.{1,2})?\/[A-Za-z0-9_.@+-]+(?:\/[A-Za-z0-9_.@+-]+)+)/g,
  )) {
    const p = m[1];
    if (p !== undefined) out.paths.push(p);
  }
  for (const m of scrubbed.matchAll(/\b[A-Za-z0-9_.@+-]+(?:\/[A-Za-z0-9_.@+-]+)+\b/g)) out.paths.push(m[0]);
  for (const m of scrubbed.matchAll(fileExtRe())) out.paths.push(m[0]);

  // ---- mem-* ID（长期记忆的精确句柄）
  for (const m of scrubbed.matchAll(/\bmem-[0-9]{4,8}-[A-Za-z0-9][A-Za-z0-9-]*/g)) out.mem.push(m[0]);

  // ---- 标识符 / 函数名
  for (const m of scrubbed.matchAll(
    /\b(?:async\s+function|function|class|interface|type|enum|const|let|var|def|fn|func|struct|impl)\s+([A-Za-z_$][\w$]*)/g,
  )) {
    const id = m[1];
    if (id !== undefined) out.idents.push(id);
  }
  for (const m of scrubbed.matchAll(/\b([A-Za-z_$][\w$]*)\(\)/g)) {
    const id = m[1];
    if (id !== undefined) out.idents.push(id);
  }
  for (const m of scrubbed.matchAll(/\b[a-z][a-z0-9]*(?:[A-Z][a-z0-9]*)+\b/g)) out.idents.push(m[0]);
  for (const m of scrubbed.matchAll(/\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b/g)) out.idents.push(m[0]);
  for (const m of scrubbed.matchAll(/`([A-Za-z_$][\w$.-]{1,40})`/g)) {
    const id = m[1];
    if (id !== undefined) out.idents.push(id);
  }

  // ---- 报错码 / 常量码
  for (const m of scrubbed.matchAll(/\b(?:[A-Z][A-Z0-9]*_[A-Z0-9_]{2,}|E[A-Z]{3,}|TS\d{4}|0x[0-9A-Fa-f]{4,8})\b/g)) {
    out.errors.push(m[0]);
  }

  // ---- IP
  for (const m of scrubbed.matchAll(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g)) {
    const parts = m[0].split('.');
    if (parts.every((p) => Number(p) <= 255)) out.ips.push(m[0]);
  }

  // ---- 命令：提示符行 + 已知 CLI 前缀
  for (const line of src.split('\n')) {
    const promptStyle = /^[ \t]*(?:\$|>|PS>)[ \t]*(.+)$/.exec(line);
    if (promptStyle !== null) {
      const cmd = promptStyle[1];
      if (cmd !== undefined) out.cmds.push(cmd);
      continue;
    }
    const cli = new RegExp('^[ \t]*((?:' + COMMAND_WORD + ')(?:[ \\t]+[^\\s]+)?)').exec(line);
    if (cli !== null) {
      const cmd = cli[1];
      if (cmd !== undefined) out.cmds.push(cmd);
    }
  }
  return out;
}

/** 令牌清洗：去引号/括号、截长、含密钥的整条丢弃 */
function cleanToken(raw: string): string {
  let s = String(raw ?? '').trim();
  s = s.replace(/^[`"'(\[【（]+/, '').replace(/[`"')\]】），。；;：:]+$/, '');
  if (s === '') return '';
  if (cpLen(s) > 48) s = cpHead(s, 48);
  // 含密钥的锚点整条丢掉：半截密钥比没有更危险
  if (redactSecrets(s) !== s) return '';
  return s;
}

/**
 * 按优先级装包（路径 → mem ID → 标识符 → 报错码 → IP → 命令），总长 ≤ budget 码点。
 * 放不进的长令牌跳过、继续试后面的短令牌，避免一个长路径堵死全部预算。
 * 同时做"子串去重"：有了 `src/recall/index.ts` 就不再收 `index.ts`。
 */
function packAnchorBuckets(buckets: AnchorBuckets, budget: number): string {
  const order: string[][] = [buckets.paths, buckets.mem, buckets.idents, buckets.errors, buckets.ips, buckets.cmds];
  const picked: string[] = [];
  const total = (): number => picked.reduce((acc, p) => acc + cpLen(p), 0) + Math.max(0, picked.length - 1);
  for (const bucket of order) {
    for (const raw of bucket) {
      const tok = cleanToken(raw);
      if (tok === '') continue;
      const at = picked.findIndex((p) => p === tok || p.includes(tok) || tok.includes(p));
      if (at >= 0) {
        // 已有的是它的子串时，用更具体的替换更短的那个（别让 "/hook/x.ts" 挤掉 "src/hook/x.ts"）
        if (cpLen(tok) > cpLen(picked[at] as string)) {
          const prev = picked[at] as string;
          picked[at] = tok;
          if (total() > budget) picked[at] = prev;
        }
        continue;
      }
      const cost = cpLen(tok) + (picked.length > 0 ? 1 : 0);
      if (total() + cost > budget) continue;
      picked.push(tok);
    }
  }
  return picked.join(' ');
}

/** 从一段文本抽硬锚点（≤120 字）；导出供自测/后续 A2 检索侧复用 */
export function extractHardAnchors(text: string): string {
  return packAnchorBuckets(collectAnchors(text), HARD_ANCHORS_MAX);
}

// ---------------------------------------------------------------- 上下文切片
/** 首 80 + 省略号 + 尾 39 = 120 码点（放不下省略号时本来也 ≤120） */
function userSliceOf(prose: string): string {
  const t = normalizeWs(prose);
  if (t === '') return '';
  if (cpLen(t) <= PREV_USER_SLICE_MAX) return t;
  return cpHead(t, 80) + '…' + cpTail(t, 39);
}

/** 段落切分：优先空行，其次单行（代码块被替换后常只剩单行段落） */
function splitParagraphs(prose: string): string[] {
  const byBlank = prose
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter((p) => p !== '');
  if (byBlank.length > 1) return byBlank;
  const byLine = prose
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l !== '');
  return byLine.length > 0 ? byLine : byBlank;
}

/** 纯排版行（分隔线/标题符/空）不算"有效段落"；`[code:ts]` 标记保留（它指示过代码存在） */
function isEffectiveParagraph(p: string): boolean {
  const t = p.trim();
  if (t === '') return false;
  if (/^[-*_=~`#>\s|]+$/.test(t)) return false;
  return effectiveChars(t) >= 2 || /^\[code(?::[a-z0-9+#._-]+)?\]$/i.test(t);
}

/**
 * 取末尾有效段落（结论/下一步计划通常在尾部），总长 ≤160 码点：
 *   - 从最后一段往前装，装得下就整段带上；
 *   - 装不下时，用该段的**尾部**填满剩余预算（保证结论不被切掉）。
 */
function asstSliceOf(prose: string): string {
  const paras = splitParagraphs(prose).filter(isEffectiveParagraph);
  if (paras.length === 0) return '';
  let out = '';
  for (let i = paras.length - 1; i >= 0; i--) {
    const p = paras[i] as string;
    if (out === '') {
      out = cpLen(p) > PREV_ASST_SLICE_MAX ? cpTail(p, PREV_ASST_SLICE_MAX) : p;
      continue;
    }
    if (cpLen(p) + 1 + cpLen(out) <= PREV_ASST_SLICE_MAX) {
      out = p + ' ' + out;
      continue;
    }
    const room = PREV_ASST_SLICE_MAX - cpLen(out) - 1;
    if (room > 0) out = cpTail(p, room) + ' ' + out;
    break;
  }
  return out;
}

// ---------------------------------------------------------------- 语境块拼装
interface BlockPart {
  label: string;
  text: string;
}

function renderParts(parts: readonly BlockPart[]): string {
  const lines: string[] = [];
  for (const p of parts) {
    if (p.text === '') continue;
    lines.push(p.label + p.text);
  }
  return lines.join('\n');
}

/** 超预算时按"结论 → 上轮用户 → 锚点"的顺序让位（锚点最硬，最后裁） */
function composePrevTurnBlock(user: string, anchors: string, asst: string, max: number): string {
  const buildWith = (u: string, a: string, s: string): string =>
    renderParts([
      { label: '上轮用户：', text: u },
      { label: '关键锚点：', text: a },
      { label: '上轮结论：', text: s },
    ]);

  let block = buildWith(user, anchors, asst);
  if (cpLen(block) <= max) return block;

  // ① 上轮结论先让位，且保留尾部（结论在尾巴上）
  let room = max - cpLen(buildWith(user, anchors, '')) - 1;
  const s = room > 8 ? cpTail(asst, room) : '';
  block = buildWith(user, anchors, s);
  if (cpLen(block) <= max) return block;

  // ② 上轮用户让位，保留首部（话题开头）
  room = max - cpLen(buildWith('', anchors, s)) - 1;
  const u = room > 8 ? cpHead(user, room) : '';
  block = buildWith(u, anchors, s);
  if (cpLen(block) <= max) return block;

  // ③ 锚点最后让位
  room = max - cpLen(buildWith('', '', s)) - 1;
  const a = room > 8 ? cpHead(anchors, room) : '';
  block = buildWith('', a, s);
  return cpLen(block) <= max ? block : cpHead(block, max);
}

/** 多段长文的"本轮首段主题锚点"块：开场首句 + 首段硬锚点 */
function composeIntraHeadBlock(first: string, anchors: string, max: number): string {
  const buildWith = (f: string, a: string): string =>
    renderParts([
      { label: '本轮开场：', text: f },
      { label: '主题锚点：', text: a },
    ]);

  let block = buildWith(first, anchors);
  if (cpLen(block) <= max) return block;

  // 开场先让位（锚点更硬）
  let room = max - cpLen(buildWith('', anchors)) - 1;
  let f = room > 8 ? cpHead(first, room) : '';
  block = buildWith(f, anchors);
  if (cpLen(block) <= max) return block;

  room = max - 1;
  const a = room > 8 ? cpHead(anchors, room) : '';
  f = '';
  block = buildWith(f, a);
  return cpLen(block) <= max ? block : cpHead(block, max);
}

// ---------------------------------------------------------------- 信号密度判定
const REFERENTIAL_RE = /(继续|接着|刚才|上面|前面|那个|这个|它|按你说的|照这个|同理|再改|换回去)/;

/** 明确文件路径（Windows/Unix/相对/裸文件名） */
function hasExplicitPath(text: string): boolean {
  if (/[A-Za-z]:[\\/]/.test(text)) return true;
  if (/(?:~|\.{1,2})\/[A-Za-z0-9_.@+-]+/.test(text)) return true;
  if (/\b[A-Za-z0-9_.@+-]+(?:\/[A-Za-z0-9_.@+-]+)+/.test(text)) return true;
  return fileExtRe().test(text);
}

/** 新专有实体：mem ID / IP / URL / 缩写·常量 / camelCase 标识符 / 点号符号 */
function hasNewEntity(text: string): boolean {
  if (/\bmem-[0-9]{4,8}-[A-Za-z0-9][A-Za-z0-9-]*/.test(text)) return true;
  if (/\b(?:\d{1,3}\.){3}\d{1,3}\b/.test(text)) return true;
  if (/\bhttps?:\/\/\S+/.test(text)) return true;
  if (/\b[A-Z][A-Z0-9_]{1,}\b/.test(text)) return true;
  if (/\b[a-z][a-z0-9]*[A-Z][A-Za-z0-9]*\b/.test(text)) return true;
  if (/\b[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+\b/.test(text)) return true;
  return false;
}

/**
 * 指代/弱信号判定。
 *
 * Spec §3.3 字面是 "有效字数 < 40 **OR**（命中指代词 **AND** 无显式实体）"。
 * 但字面 OR 会把"帮我改下 README 的格式"（12 有效字、含明确实体）也判成指代，
 * 正好重演 §6 的"话题突变污染"反例。这里做一处工程细化：**显式路径/新专有实体优先否决**，
 * 短句但带硬实体的（"删掉 src/recall/admit.ts 的硬截断"）按强信号独立段处理；
 * 不带实体的短句（"继续干"）仍然判指代。详见文件末偏差说明。
 */
export function isReferentialSegment(seg: string): boolean {
  const text = normalizeWs(seg);
  if (text === '') return true; // 空段无法自证 -> 当弱信号
  if (hasExplicitPath(text) || hasNewEntity(text)) return false;
  if (effectiveChars(text) < REFERENTIAL_MIN_CHARS) return true;
  return REFERENTIAL_RE.test(text);
}

// ---------------------------------------------------------------- 上下文构建
interface BuiltTurnContext {
  hasContext: boolean;
  contextBlock: string;
  hardAnchors: string;
  prevUserSlice: string;
  prevAsstSlice: string;
  /** 指代段召回时拼入的上轮结论（≤80 字） */
  prevAsstRecall: string;
}

function emptyTurnContext(): BuiltTurnContext {
  return { hasContext: false, contextBlock: '', hardAnchors: '', prevUserSlice: '', prevAsstSlice: '', prevAsstRecall: '' };
}

/** 超长上下文输入只看窗口：prevUser 两端都看，prevAssistant 只看尾部 */
function clipContextInput(raw: string, max: number, keepTailOnly: boolean): string {
  const s = String(raw ?? '');
  if (cpLen(s) <= max) return s;
  if (keepTailOnly) return cpTail(s, max);
  const half = Math.floor(max / 2);
  return cpHead(s, half) + ' ' + cpTail(s, max - half);
}

function buildTurnContext(input: TurnContextInput | undefined, maxContextChars: number): BuiltTurnContext {
  if (input === undefined || input === null || typeof input !== 'object') return emptyTurnContext();
  const prevUserRaw = clipContextInput(String(input.prevUser ?? ''), MAX_USER_CONTEXT_INPUT, false);
  const prevAsstRaw = clipContextInput(String(input.prevAssistant ?? ''), MAX_ASST_CONTEXT_INPUT, true);
  const prev2Raw = clipContextInput(String(input.prev2User ?? ''), MAX_USER_CONTEXT_INPUT, false);
  if (normalizeWs(prevUserRaw) === '' && normalizeWs(prevAsstRaw) === '' && normalizeWs(prev2Raw) === '') {
    return emptyTurnContext();
  }

  // prev2User 只在 prevUser 几乎没有实质内容（<20 有效字）时补取
  const userRawForSlice =
    normalizeWs(prev2Raw) !== '' && effectiveChars(prevUserRaw) < 20 ? prev2Raw + ' ' + prevUserRaw : prevUserRaw;

  const userSan = sanitizeForContext(userRawForSlice);
  const asstSan = sanitizeForContext(prevAsstRaw);

  // 硬锚点从**原文**抽（含被剥离的代码正文），这样代码块里的路径/函数名/报错码/IP 不会丢
  const anchors = packAnchorBuckets(
    collectAnchors(userRawForSlice + '\n' + prevAsstRaw),
    HARD_ANCHORS_MAX,
  );
  const prevUserSlice = userSliceOf(userSan.prose);
  const prevAsstSlice = asstSliceOf(asstSan.prose);
  const prevAsstRecall = cpHead(prevAsstSlice, RECALL_PREV_ASST_MAX);

  const contextBlock = composePrevTurnBlock(prevUserSlice, anchors, prevAsstSlice, maxContextChars);
  return {
    hasContext: contextBlock !== '',
    contextBlock,
    hardAnchors: anchors,
    prevUserSlice,
    prevAsstSlice,
    prevAsstRecall,
  };
}

interface BuiltIntraHead {
  contextBlock: string;
  headAnchors: string;
}

/** 本轮首段主题锚点：seg[0] 硬锚点 + 首句 ≤120 字 */
function buildIntraHead(seg0: string, maxContextChars: number): BuiltIntraHead {
  const text = normalizeWs(seg0);
  let firstSentence = text;
  const m = /^[\s\S]*?[。！？；…]/.exec(text);
  if (m !== null) firstSentence = m[0];
  firstSentence = cpHead(firstSentence.trim(), INTRA_HEAD_TOPIC_MAX);
  const headAnchors = extractHardAnchors(text);
  const contextBlock = composeIntraHeadBlock(firstSentence, headAnchors, maxContextChars);
  return { contextBlock, headAnchors };
}

// ---------------------------------------------------------------- 召回侧 query
function buildRecallQuery(
  rawSeg: string,
  isReferential: boolean,
  contextSource: ContextSource,
  hardAnchors: string,
  prevAsstRecall: string,
  headAnchors: string,
): string {
  const segText = redactSecrets(normalizeWs(rawSeg));
  if (!isReferential) return segText; // 强信号独立段：只用本段原话，防话题切换拉偏召回
  const parts: string[] = [segText];
  if (contextSource === 'prev_turn') {
    if (hardAnchors !== '') parts.push(hardAnchors);
    if (prevAsstRecall !== '') parts.push(prevAsstRecall);
  } else if (contextSource === 'intra_turn_head') {
    // 长文内部跨段指代：挂本轮首段锚点（不是上轮锚点，避免跨轮污染）
    if (headAnchors !== '') parts.push(headAnchors);
  }
  return normalizeWs(parts.join(' '));
}

// ---------------------------------------------------------------- 判官侧 query
/**
 * 统一模板（Local / Cloud 完全一致）：
 *   [当前片段]
 *   <rawSeg>
 *   [语境参考]
 *   <contextBlock>
 * 无上下文时省略 [语境参考] 段；≤1200 码点，超长先裁 context，不裁 rawSeg。
 */
function composeJudgeQuery(rawSeg: string, contextBlock: string): { judgeQuery: string; contextChars: number } {
  const PREFIX = '[当前片段]\n';
  const CTX_MARK = '\n[语境参考]\n';
  const segText = redactSecrets(normalizeWs(rawSeg));
  const ctxText = redactSecrets(String(contextBlock ?? '')).trim();

  if (ctxText === '') {
    const budget = JUDGE_QUERY_MAX - cpLen(PREFIX);
    // 正常配置（maxChars ≤ 400）永远走不到这里；只有调用方把 maxChars 调到 >1187 才需要兜底
    const s = cpLen(segText) > budget ? cpHead(segText, budget) : segText;
    return { judgeQuery: PREFIX + s, contextChars: 0 };
  }

  const allowed = JUDGE_QUERY_MAX - cpLen(PREFIX) - cpLen(segText) - cpLen(CTX_MARK);
  if (allowed <= 0) {
    // 极端：rawSeg 自身就吃掉预算 -> 保 rawSeg（截断是最后兜底，且不挂 300+ 字语境）
    const budget = JUDGE_QUERY_MAX - cpLen(PREFIX);
    const s = cpLen(segText) > budget ? cpHead(segText, budget) : segText;
    return { judgeQuery: PREFIX + s, contextChars: 0 };
  }

  let finalCtx = ctxText;
  if (cpLen(finalCtx) > allowed) finalCtx = cpHead(finalCtx, allowed - 1) + '…';
  return { judgeQuery: PREFIX + segText + CTX_MARK + finalCtx, contextChars: cpLen(finalCtx) };
}

// ---------------------------------------------------------------- 主入口
/**
 * 按段装配 query。
 *
 * @example
 *   const built = buildSegmentQueries(prompt, input.turnContext, {
 *     maxChars: 400, overlapChars: 80, maxContextChars: 400,
 *   });
 *   for (const b of built) {
 *     recallAll({ query: b.recallQuery, ... });          // 召回侧
 *     judge.score(b.judgeQuery, docs, opts);              // 判官侧
 *     trace.segments.push({ g: b.segIdx, contextChars: b.contextChars, contextSource: b.contextSource });
 *   }
 *
 * 规则：
 *   - 单段 + 指代 + 有上轮语境  -> prev_turn；
 *   - 单段 + 强信号            -> none（recallQuery === rawSeg）；
 *   - 多段：segIdx 0 挂 prev_turn（有语境时），强指代段也挂 prev_turn，
 *           其余 segIdx >= 1 挂本轮首段主题锚点（intra_turn_head）；
 *   - 没有 turnCtx 时 contextSource='none'，judgeQuery 不含 [语境参考]。
 * 纯函数：不读写外部状态，同入参结果稳定。
 */
export function buildSegmentQueries(
  prompt: string,
  turnCtx: TurnContextInput | undefined,
  segOpts: BuildSegmentQueriesOptions = { maxChars: 400, overlapChars: 80 },
): BuiltSegmentQuery[] {
  const rawPrompt = typeof prompt === 'string' ? prompt : '';
  const maxChars = Number.isFinite(segOpts.maxChars) ? Math.floor(segOpts.maxChars) : 400;
  const overlapChars = Number.isFinite(segOpts.overlapChars) ? Math.floor(segOpts.overlapChars) : 80;
  const rawCtxMax = segOpts.maxContextChars;
  const maxContextChars = Math.min(
    4000,
    Math.max(
      40,
      typeof rawCtxMax === 'number' && Number.isFinite(rawCtxMax)
        ? Math.floor(rawCtxMax)
        : DEFAULT_MAX_CONTEXT_CHARS,
    ),
  );

  // 切段一律复用 segment.ts（A1：不设段数上限、默认 80 字重叠、尾部不丢）
  const segs = segment(rawPrompt, { maxChars, overlapChars });
  if (segs.length === 0) return [];

  const ctx = buildTurnContext(turnCtx, maxContextChars);
  const multi = segs.length > 1;
  const head = multi ? buildIntraHead(segs[0] as string, maxContextChars) : null;

  const out: BuiltSegmentQuery[] = [];
  for (let i = 0; i < segs.length; i++) {
    const rawSeg = segs[i] as string;
    const referential = isReferentialSegment(rawSeg);

    let contextSource: ContextSource;
    if (multi) {
      if (i === 0) contextSource = ctx.hasContext ? 'prev_turn' : 'none';
      else if (referential && ctx.hasContext) contextSource = 'prev_turn';
      else contextSource = 'intra_turn_head';
    } else {
      contextSource = referential && ctx.hasContext ? 'prev_turn' : 'none';
    }

    const contextBlock =
      contextSource === 'prev_turn'
        ? ctx.contextBlock
        : contextSource === 'intra_turn_head' && head !== null
          ? head.contextBlock
          : '';

    const recallQuery = buildRecallQuery(
      rawSeg,
      referential,
      contextSource,
      ctx.hardAnchors,
      ctx.prevAsstRecall,
      head === null ? '' : head.headAnchors,
    );
    const judged = composeJudgeQuery(rawSeg, contextBlock);

    out.push({
      segIdx: i,
      rawSeg,
      isReferential: referential,
      recallQuery,
      judgeQuery: judged.judgeQuery,
      contextChars: judged.contextChars,
      contextSource,
    });
  }
  return out;
}

/*
 * 与 Spec §3.3 字面的偏差（刻意为之，均已在自测里覆盖）：
 * 1. isReferential 的 OR 语义：字面"有效字数 < 40 即指代"会让带明确实体的短句也拼上轮语境
 *    （"帮我改下 README 的格式" 12 有效字 -> 拼进上轮"显存泄漏"上下文），正好违反 §6 的
 *    "话题突变不污染"。实现改为"显式路径/新专有实体优先否决指代"。
 * 2. judgeQuery 在"rawSeg 自身 > 1187 码点"（只有调用方把 maxChars 调到 400 以上才会发生）
 *    时才截断 rawSeg；正常 400 字配置下 rawSeg 永远完整，超长只裁 contextBlock。
 * 3. 多段里"指代段但完全没有上轮语境"时，recallQuery 挂本轮首段锚点而不是上轮（上轮不存在）。
 * 4. maxContextChars 超过 400 不会放大各分片上限（分片上限由 Spec 的 120/120/160 固定），
 *    它只作为整块上限；调大只在极小值侧有效。
 */
