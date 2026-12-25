/**
 * chimera-memory · 注入文本拼装（CONTRACT-v1.md §6）
 *
 * 职责：把「选中的条目」变成可直接拼进 prompt 的文本块，并给出可写进 trace 的 refs。
 * 预算按【字符数】算（契约 §6：1500 字），所以 charLen 数码点，而不是 UTF-16 length（emoji/生僻字会差）。
 *
 * 文本形态（一行一条，便于模型逐条引用、也便于事后归因比对）：
 *   - [mem-20261110-001] 本地模型优先 — 能本地跑就不要走云端 API（证据 3）
 * 为什么带 id：obs/attrib 要按 id 对上；回答里回引 id 时也能直接命中。
 * 为什么带证据数：读路径是「短索引 + 按需 memory_inspect」，模型得先知道哪几条有原话可查；
 *   证据数由调用方通过 RenderOptions.evidenceOf 查 memory_evidence 提供（本模块不碰 DB）。
 * 为什么不再带正文：短索引只留标题+摘要+证据数，正文交给 memory_inspect 按 id 拉——
 *   正文片段（哪怕只在没摘要时兜底）会把 1500 字预算吃掉，而模型看到的有效信息不增加。
 *   正文读取仍有 bodyTextForRow 给别的层用；本模块渲染路径不再读正文。
 *
 * 本模块是纯函数，不碰 DB；读正文只读，不写。
 */
import { existsSync, readFileSync } from 'node:fs';
import { parseDocument, resolveBodyPath } from "../core/body.js";
export const DEFAULT_SUMMARY_CHARS = 80;
export const DEFAULT_SNIPPET_CHARS = 48;
export const ELLIPSIS = '…';
/** 字符数（码点），注入预算的唯一计量单位 */
export function charLen(s) {
    let n = 0;
    for (const _ch of s)
        n += 1;
    return n;
}
/** 按字符数截断，超了补省略号（不切断代理对） */
export function truncateChars(s, max) {
    if (max <= 0)
        return '';
    const chars = Array.from(s);
    if (chars.length <= max)
        return s;
    if (max === 1)
        return ELLIPSIS;
    return chars.slice(0, max - 1).join('') + ELLIPSIS;
}
function collapseWs(s) {
    return s.replace(/\s+/g, ' ').trim();
}
/** 去掉行内 markdown 装饰：**粗**、反引号、[文本](url) */
function stripInline(s) {
    return s
        .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
        .replace(/\*\*([^*]*)\*\*/g, '$1')
        .replace(/\x60([^\x60]*)\x60/g, '$1')
        .replace(/^[-*+]\s+/, '')
        .replace(/^>\s*/, '')
        .trim();
}
/**
 * 从正文里抽「一句话片段」：第一个非空、非标题、非代码围栏的行。
 * 正文缺失/坏 frontmatter 时返回空串 —— 注入不该因为一条坏正文炸掉整轮。
 */
export function snippetFromBody(body, maxChars = DEFAULT_SNIPPET_CHARS) {
    if (!body || body.trim() === '')
        return '';
    let text = body.replace(/\r\n/g, '\n');
    if (text.startsWith('---\n')) {
        try {
            text = parseDocument(text).body;
        }
        catch {
            /* 坏 frontmatter：退回原始文本，继续找可读的行 */
        }
    }
    for (const raw of text.split('\n')) {
        const line = raw.trim();
        if (line === '')
            continue;
        if (line.startsWith('#'))
            continue;
        if (line.startsWith('\x60\x60\x60'))
            continue;
        if (line === '---' || line === '...')
            continue;
        const cleaned = collapseWs(stripInline(line));
        if (cleaned === '')
            continue;
        return truncateChars(cleaned, maxChars);
    }
    return '';
}
/** 读某条记忆的正文纯文本（剥掉 frontmatter）；文件缺失/坏格式返回 null，不抛 */
export function bodyTextForRow(row, memoryRoot) {
    if (!row || !row.body_path || memoryRoot === '')
        return null;
    const abs = resolveBodyPath(memoryRoot, row.body_path);
    if (!existsSync(abs))
        return null;
    try {
        return parseDocument(readFileSync(abs, 'utf8')).body;
    }
    catch {
        return null;
    }
}
/**
 * 证据数后缀：`（证据 N）`；查不到就不加。
 * 计数口径统一取整、下限 0（COUNT 理论上不会负，这里只是不把坏数写进 prompt）。
 */
function evidenceSuffix(item, opts) {
    let n;
    if (typeof item.evidenceCount === 'number' && Number.isFinite(item.evidenceCount)) {
        n = item.evidenceCount;
    }
    else if (typeof opts.evidenceOf === 'function') {
        try {
            const v = opts.evidenceOf(item.hitId);
            if (typeof v === 'number' && Number.isFinite(v))
                n = v;
        }
        catch {
            /* 数证据失败 = 这一条不显示证据数；不让注入因为一次查询挂掉 */
        }
    }
    if (n === undefined)
        return '';
    return '（证据 ' + Math.max(0, Math.floor(n)) + '）';
}
/**
 * 单条注入行：- [id] 标题 — 摘要（证据 N）
 * 标题/摘要都空时退化成 - [id]（有证据数就只退到 - [id]（证据 N）），不编造内容。
 * 不渲染正文（见文件头）：短索引只负责让模型知道「有这条、讲什么、有几条证据」。
 */
export function renderItem(item, opts = {}) {
    const bullet = opts.bullet ?? '- ';
    const title = collapseWs(item.title ?? '');
    const summary = truncateChars(collapseWs(item.summary ?? ''), opts.summaryChars ?? DEFAULT_SUMMARY_CHARS);
    const head = [];
    if (title !== '')
        head.push(title);
    if (summary !== '')
        head.push(summary);
    const line = bullet + '[' + item.hitId + ']' + (head.length > 0 ? ' ' + head.join(' — ') : '');
    return line + evidenceSuffix(item, opts);
}
/** 把多条渲染成一个文本块（hook 层可以直接拼进 prompt） */
export function renderBlock(items, opts = {}) {
    const lines = items.map((it) => renderItem(it, opts));
    const refs = items.map((it, i) => ({
        id: it.hitId,
        segment: it.segment,
        score: it.score,
        chars: charLen(lines[i]),
    }));
    const text = lines.join('\n');
    return { text, chars: charLen(text), refs };
}
/** Injection[] -> trace 用的 InjectedRef[]（"并返回 []=>trace 的数据"） */
export function injectedRefsOf(injections) {
    return injections.map((inj) => ({
        id: inj.hitId,
        segment: inj.segment,
        score: inj.score,
        chars: inj.chars,
    }));
}
