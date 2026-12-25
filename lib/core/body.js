/**
 * chimera-memory · 正文 MD 读写（frontmatter 解析/序列化、六节骨架、sha256）
 *
 * 硬约束（契约 §9.2）：正文不可改写 —— 每次改动新起 revision，旧文件原样保留。
 * 所以本模块只提供“生成/解析”能力，不提供“就地改正文”的 API。
 *
 * frontmatter 用的是 YAML 的【受限子集】（够用且可严格往返）：
 *   标量:  key: 文本 / 数字 / true|false / null / "带: 冒号 的串"
 *   数组:  key: [a, b, c]  或  key:\n  - a\n  - b
 *   映射:  key: {a: 1, b: 文本}
 * 遇到不支持的写法（块标量 |、>，嵌套块映射）一律抛 BodyError，绝不静默丢字段。
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, sep } from 'node:path';
import { isApplies, isMemoryKind, isMemoryLayer, isMemoryScope, isMemoryState, } from "../types.js";
// ---------------------------------------------------------------- 六节骨架
/**
 * 契约只写“六节骨架”，没规定节名。采用的六节是：
 *   - 前五节与仓库里已有的真实记忆文件（memory/agent_dev/mem-20261110-subagent-preference.md）一致
 *   - 第六节“来源与检索线索”承载 source / trigger 这类检索线索，避免它挤进前五节
 * 解析器对缺少/多余的节是宽容的（只报告，不报错），生成器总是产全六节。
 */
export const SECTION_SKELETON = [
    '结论',
    '上下文与当时环境',
    '我怎么要求的',
    '具体怎么判断',
    '反例与边界',
    '来源与检索线索',
];
const SKELETON_HEADING = /^##[ \t]+(.+?)[ \t]*$/;
const FENCE = /^```/;
export class BodyError extends Error {
    line;
    constructor(message, line) {
        super(line === undefined ? message : `${message}（第 ${line} 行）`);
        this.name = 'BodyError';
        this.line = line;
    }
}
// ---------------------------------------------------------------- 切分 frontmatter
/**
 * 把一份 MD 拆成 { frontmatter, body }。
 * - 没有 frontmatter 时返回 {} 与全文（宽容）
 * - frontmatter 未闭合 / 语法不支持 -> 抛 BodyError（不许静默丢）
 * - 换行统一成 \n（写出时也用 \n，保证 sha256 稳定）
 */
export function parseDocument(text) {
    if (typeof text !== 'string')
        throw new BodyError('parseDocument 需要字符串');
    let src = text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
    if (!src.startsWith('---\n')) {
        return { frontmatter: {}, body: src };
    }
    const lines = src.split('\n');
    // lines[0] === '---'
    let close = -1;
    for (let i = 1; i < lines.length; i++) {
        if (lines[i] === '---' || lines[i] === '...') {
            close = i;
            break;
        }
    }
    if (close === -1)
        throw new BodyError('frontmatter 没有闭合的 --- 行', 1);
    const fmLines = lines.slice(1, close);
    const bodyText = lines.slice(close + 1).join('\n').replace(/^\n/, '');
    return { frontmatter: parseFrontmatterLines(fmLines, 2), body: bodyText };
}
/** 只取 frontmatter */
export function parseFrontmatter(text) {
    return parseDocument(text).frontmatter;
}
function parseFrontmatterLines(lines, firstLineNo) {
    const out = {};
    let i = 0;
    while (i < lines.length) {
        const raw = lines[i];
        const lineNo = firstLineNo + i;
        if (raw.trim() === '' || raw.trimStart().startsWith('#')) {
            i++;
            continue;
        }
        if (/^\s+-/.test(raw)) {
            throw new BodyError('孤立的块序列项（缺少上层键）', lineNo);
        }
        const m = /^([A-Za-z0-9_.\-\u4e00-\u9fff]+):(.*)$/.exec(raw);
        if (!m)
            throw new BodyError(`无法解析 frontmatter 行: ${JSON.stringify(raw)}`, lineNo);
        const key = m[1];
        const rest = m[2].trim();
        if (rest === '') {
            // 可能是块序列 / 空值
            const items = [];
            let j = i + 1;
            while (j < lines.length) {
                const l = lines[j];
                if (l.trim() === '') {
                    j++;
                    continue;
                }
                const item = /^\s+-\s?(.*)$/.exec(l);
                if (!item)
                    break;
                items.push(parseScalar(item[1].trim(), firstLineNo + j));
                j++;
            }
            if (items.length > 0) {
                out[key] = items;
                i = j;
            }
            else {
                out[key] = null;
                i++;
            }
            continue;
        }
        if (rest === '|' || rest === '>' || /^[|>][+-]?$/.test(rest)) {
            throw new BodyError('不支持块标量（| 或 >），请写成单行或用引号', lineNo);
        }
        if (Object.prototype.hasOwnProperty.call(out, key)) {
            throw new BodyError(`frontmatter 重复键: ${key}`, lineNo);
        }
        out[key] = parseScalar(rest, lineNo);
        i++;
    }
    return out;
}
function parseScalar(raw, lineNo) {
    const s = raw.trim();
    if (s === '')
        return null;
    if (s === 'null' || s === '~')
        return null;
    if (s === 'true')
        return true;
    if (s === 'false')
        return false;
    if (s.startsWith('"') || s.startsWith("'")) {
        return unquote(s, lineNo);
    }
    if (s.startsWith('[')) {
        if (!s.endsWith(']'))
            throw new BodyError('数组缺少收尾的 ]', lineNo);
        const inner = s.slice(1, -1).trim();
        if (inner === '')
            return [];
        return splitFlow(inner, lineNo).map((p) => parseScalar(p, lineNo));
    }
    if (s.startsWith('{')) {
        if (!s.endsWith('}'))
            throw new BodyError('映射缺少收尾的 }', lineNo);
        const inner = s.slice(1, -1).trim();
        const obj = {};
        if (inner === '')
            return obj;
        for (const part of splitFlow(inner, lineNo)) {
            const idx = firstTopLevelColon(part);
            if (idx === -1)
                throw new BodyError(`映射项缺少冒号: ${JSON.stringify(part)}`, lineNo);
            const k = parseKey(part.slice(0, idx), lineNo);
            obj[k] = parseScalar(part.slice(idx + 1), lineNo);
        }
        return obj;
    }
    if (/^-?\d+$/.test(s))
        return Number(s);
    if (/^-?\d+\.\d+$/.test(s))
        return Number(s);
    return s;
}
/** 键（不经 parseScalar：键永远是字符串，且可能带引号） */
function parseKey(raw, lineNo) {
    const t = raw.trim();
    if (t.startsWith('"') || t.startsWith("'"))
        return unquote(t, lineNo);
    return t;
}
function unquote(s, lineNo) {
    if (s.length < 2)
        throw new BodyError(`引号未闭合: ${JSON.stringify(s)}`, lineNo);
    const head = s[0];
    if (head === '"') {
        try {
            return JSON.parse(s);
        }
        catch {
            throw new BodyError(`双引号字符串无法解析: ${JSON.stringify(s)}`, lineNo);
        }
    }
    // 单引号：YAML 里 '' 表示一个 '
    const last = s[s.length - 1];
    if (last !== "'")
        throw new BodyError(`单引号字符串未闭合: ${JSON.stringify(s)}`, lineNo);
    return s.slice(1, -1).replace(/''/g, "'");
}
/** 按顶层逗号切分 flow 集合（尊重引号与嵌套括号） */
function splitFlow(inner, lineNo) {
    const parts = [];
    let buf = '';
    let depth = 0;
    let quote = null;
    for (let i = 0; i < inner.length; i++) {
        const ch = inner[i];
        if (quote) {
            buf += ch;
            if (ch === '\\') {
                buf += inner[++i] ?? '';
                continue;
            }
            if (ch === quote)
                quote = null;
            continue;
        }
        if (ch === '"' || ch === "'") {
            quote = ch;
            buf += ch;
            continue;
        }
        if (ch === '[' || ch === '{') {
            depth++;
            buf += ch;
            continue;
        }
        if (ch === ']' || ch === '}') {
            depth--;
            buf += ch;
            continue;
        }
        if (ch === ',' && depth === 0) {
            parts.push(buf.trim());
            buf = '';
            continue;
        }
        buf += ch;
    }
    if (quote)
        throw new BodyError('flow 集合里的引号未闭合', lineNo);
    if (buf.trim() !== '' || parts.length > 0)
        parts.push(buf.trim());
    return parts.filter((p) => p !== '');
}
function firstTopLevelColon(s) {
    let quote = null;
    let depth = 0;
    for (let i = 0; i < s.length; i++) {
        const ch = s[i];
        if (quote) {
            if (ch === quote)
                quote = null;
            continue;
        }
        if (ch === '"' || ch === "'") {
            quote = ch;
            continue;
        }
        if (ch === '[' || ch === '{') {
            depth++;
            continue;
        }
        if (ch === ']' || ch === '}') {
            depth--;
            continue;
        }
        if (ch === ':' && depth === 0)
            return i;
    }
    return -1;
}
// ---------------------------------------------------------------- 序列化
/** 已知键的输出顺序（稳定 diff 用）；未知键按插入顺序跟在后面 */
export const FRONTMATTER_KEY_ORDER = [
    'id', 'title', 'kind', 'domain', 'domains', 'scope', 'scope_key', 'layer', 'state',
    'applies', 'host', 'summary', 'trigger', 'confidence', 'created_at', 'updated_at',
    'valid_from', 'valid_until', 'source',
];
const QUOTE_TRIGGER = /[:#\[\]{}"\\\n\t]/;
const LEADING_UNSAFE = /^[-?:,\[\]{}#&*!|>'"%@`]/;
const LOOKS_BOOL_NULL = /^(true|false|null|~|yes|no|on|off)$/i;
const LOOKS_NUMBER = /^-?(\d+)(\.\d+)?([eE][+-]?\d+)?$/;
function needsQuote(s) {
    if (s === '')
        return true;
    if (/^\s|\s$/.test(s))
        return true;
    if (LOOKS_BOOL_NULL.test(s))
        return true;
    if (LOOKS_NUMBER.test(s))
        return true;
    if (LEADING_UNSAFE.test(s))
        return true;
    if (QUOTE_TRIGGER.test(s))
        return true;
    return false;
}
export function formatScalar(v) {
    if (v === null)
        return 'null';
    if (typeof v === 'boolean')
        return v ? 'true' : 'false';
    if (typeof v === 'number') {
        if (!Number.isFinite(v))
            throw new BodyError(`数值不可序列化: ${String(v)}`);
        return String(v);
    }
    if (typeof v === 'string')
        return needsQuote(v) ? JSON.stringify(v) : v;
    throw new BodyError(`这里只接受标量，收到 ${Array.isArray(v) ? 'array' : 'object'}`);
}
function formatValue(v, depth = 0) {
    if (depth > 4)
        throw new BodyError('frontmatter 嵌套过深（>4）');
    if (v === null || typeof v !== 'object')
        return formatScalar(v);
    if (Array.isArray(v)) {
        return '[' + v.map((item) => {
            if (item !== null && typeof item === 'object') {
                throw new BodyError('不支持「对象数组」写法，请用 {id, note} 之类的平铺键');
            }
            return formatScalar(item);
        }).join(', ') + ']';
    }
    const entries = Object.entries(v).map(([k, val]) => `${formatKey(k)}: ${formatValue(val, depth + 1)}`);
    return '{' + entries.join(', ') + '}';
}
function formatKey(k) {
    return needsQuote(k) ? JSON.stringify(k) : k;
}
/** 序列化 frontmatter 块（含首尾 --- 与尾随换行） */
export function serializeFrontmatter(fm) {
    const keys = Object.keys(fm);
    const ordered = [];
    for (const k of FRONTMATTER_KEY_ORDER)
        if (Object.prototype.hasOwnProperty.call(fm, k))
            ordered.push(k);
    for (const k of keys)
        if (!ordered.includes(k))
            ordered.push(k);
    const out = ['---'];
    for (const k of ordered)
        out.push(`${formatKey(k)}: ${formatValue(fm[k])}`);
    out.push('---');
    return out.join('\n') + '\n';
}
/**
 * 拼一份完整 MD：frontmatter + 一个空行 + 正文。
 * 正文只做两种规范化：CRLF -> LF、去掉开头多余空行（那是 frontmatter 分隔用的）。
 * 其余（含结尾是否带换行）原样保留 —— 这样 parseDocument -> serializeDocument -> parseDocument
 * 的正文是逐字节相等的，正文“不可改写”才有可检验的含义。
 */
export function serializeDocument(fm, bodyText) {
    const b = bodyText.replace(/\r\n/g, '\n').replace(/^\n+/, '');
    return serializeFrontmatter(fm) + '\n' + b;
}
// ---------------------------------------------------------------- 六节骨架
/** 解析 "## 节名" 分节；忽略代码块里的伪标题 */
export function parseSections(bodyText) {
    const lines = bodyText.replace(/\r\n/g, '\n').split('\n');
    const out = {};
    let inFence = false;
    let current = null;
    let buf = [];
    const flush = () => {
        if (current !== null)
            out[current] = buf.join('\n').trim();
        buf = [];
    };
    for (const line of lines) {
        if (FENCE.test(line))
            inFence = !inFence;
        if (!inFence) {
            const m = SKELETON_HEADING.exec(line);
            if (m) {
                flush();
                current = m[1];
                continue;
            }
        }
        if (current !== null)
            buf.push(line);
    }
    flush();
    return out;
}
/** 用给定内容生成六节骨架；缺的节写占位符（保持结构，不丢节） */
export function buildSkeleton(sections = {}, opts = {}) {
    const placeholder = opts.placeholder ?? '（待补）';
    const blocks = [];
    for (const name of SECTION_SKELETON) {
        const content = (sections[name] ?? '').trim();
        blocks.push(`## ${name}\n\n${content === '' ? placeholder : content}`);
    }
    for (const [name, content] of Object.entries(sections)) {
        if (SECTION_SKELETON.includes(name))
            continue;
        if (content === undefined || content.trim() === '')
            continue;
        blocks.push(`## ${name}\n\n${content.trim()}`);
    }
    return blocks.join('\n\n') + '\n';
}
/** 检查骨架完整性（缺节只报告，不抛错：历史条目可能只有五节） */
export function checkSkeleton(bodyText) {
    const got = parseSections(bodyText);
    const present = Object.keys(got);
    const missing = SECTION_SKELETON.filter((s) => !(s in got));
    const extra = present.filter((s) => !SECTION_SKELETON.includes(s));
    return { ok: missing.length === 0, present, missing, extra };
}
// ---------------------------------------------------------------- sha256 / 文件
export function sha256(data) {
    return createHash('sha256').update(data).digest('hex');
}
/** 正文相对路径（posix 风格，存进 DB）：rev 1 用 <id>.md，之后 <id>.r<rev>.md */
export function bodyRelPath(id, rev = 1, subdir = '') {
    const name = rev <= 1 ? `${id}.md` : `${id}.r${rev}.md`;
    return subdir === '' ? name : `${normalizeRel(subdir)}/${name}`;
}
/** 把任意路径规范成 posix 相对路径（DB 里只存这种形态） */
export function normalizeRel(p) {
    return p.split(sep).join('/').replace(/^\.\//, '').replace(/\/+/g, '/');
}
/** memoryRoot + 相对路径 -> 绝对路径 */
export function resolveBodyPath(memoryRoot, rel) {
    return join(memoryRoot, ...rel.split('/'));
}
/** 读正文文件（不存在抛错：正文丢失是事故，不是“没有正文”） */
export function readBodyFile(absPath) {
    if (!existsSync(absPath))
        throw new BodyError(`正文文件不存在: ${absPath}`);
    return readFileSync(absPath, 'utf8');
}
/** 写正文文件（自动建目录）。注意：绝不覆盖已存在的 revision 文件 */
export function writeBodyFile(absPath, content, opts = {}) {
    if (!opts.overwrite && existsSync(absPath)) {
        throw new BodyError(`正文文件已存在，拒绝覆盖（正文不可改写，请新起 revision）: ${absPath}`);
    }
    mkdirSync(dirname(absPath), { recursive: true });
    writeFileSync(absPath, content, 'utf8');
}
// ---------------------------------------------------------------- row <-> frontmatter
/** 由 MemoryRow 生成 frontmatter（domain 用单数键，与仓库既有记忆文件一致） */
export function frontmatterFromRow(row, extra = {}) {
    const fm = {
        id: row.id,
        title: row.title,
        kind: row.kind,
        domain: [...row.domains],
        scope: row.scope,
        layer: row.layer,
        state: row.state,
        applies: row.applies,
        host: row.host,
        summary: row.summary,
        confidence: row.confidence,
        created_at: row.created_at,
        updated_at: row.updated_at,
    };
    if (row.scope_key !== null)
        fm.scope_key = row.scope_key;
    if (row.valid_from !== null)
        fm.valid_from = row.valid_from;
    if (row.valid_until !== null)
        fm.valid_until = row.valid_until;
    return { ...fm, ...extra };
}
/**
 * frontmatter -> MemoryRow 的字段（缺省值可注入）。
 * 兼容 domain / domains 两种写法（仓库既有文件用 domain，DDL 用 domains）。
 */
export function rowFromFrontmatter(fm, fallback = {}) {
    const str = (k) => {
        const v = fm[k];
        return typeof v === 'string' && v !== '' ? v : null;
    };
    const domainsRaw = fm.domains ?? fm.domain;
    let domains = [];
    if (Array.isArray(domainsRaw))
        domains = domainsRaw.map((d) => String(d));
    else if (typeof domainsRaw === 'string' && domainsRaw !== '')
        domains = [domainsRaw];
    const id = str('id') ?? fallback.id;
    if (!id)
        throw new BodyError('frontmatter 缺少 id');
    const title = str('title') ?? fallback.title;
    if (!title)
        throw new BodyError('frontmatter 缺少 title');
    const kind = str('kind') ?? fallback.kind ?? 'fact';
    if (!isMemoryKind(kind))
        throw new BodyError(`未知 kind: ${kind}`);
    const scope = str('scope') ?? fallback.scope ?? 'project';
    if (!isMemoryScope(scope))
        throw new BodyError(`未知 scope: ${scope}`);
    const layer = str('layer') ?? fallback.layer ?? 'pool';
    if (!isMemoryLayer(layer))
        throw new BodyError(`未知 layer: ${layer}`);
    const state = str('state') ?? fallback.state ?? 'active';
    if (!isMemoryState(state))
        throw new BodyError(`未知 state: ${state}`);
    const appliesRaw = str('applies') ?? fallback.applies ?? 'conditional';
    if (!isApplies(appliesRaw))
        throw new BodyError(`未知 applies: ${appliesRaw}`);
    const num = (k, d) => {
        const v = fm[k];
        return typeof v === 'number' && Number.isFinite(v) ? v : d;
    };
    const now = new Date().toISOString();
    return {
        id,
        parent_id: str('parent_id') ?? fallback.parent_id ?? null,
        kind,
        scope,
        scope_key: str('scope_key') ?? fallback.scope_key ?? null,
        domains,
        layer,
        state,
        title,
        summary: str('summary') ?? fallback.summary ?? '',
        body_path: str('body_path') ?? fallback.body_path ?? null,
        content_hash: str('content_hash') ?? fallback.content_hash ?? null,
        confidence: num('confidence', fallback.confidence ?? 1.0),
        applies: appliesRaw,
        host: str('host') ?? fallback.host ?? 'any',
        created_at: str('created_at') ?? fallback.created_at ?? now,
        updated_at: str('updated_at') ?? fallback.updated_at ?? now,
        valid_from: str('valid_from') ?? fallback.valid_from ?? null,
        valid_until: str('valid_until') ?? fallback.valid_until ?? null,
    };
}
