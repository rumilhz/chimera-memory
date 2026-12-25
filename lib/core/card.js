/**
 * src/core/card.ts -- L1 索引卡片（Spec v2 §3.2）
 *
 * 目的：判官看到的 doc 与注入给主模型的短索引严格同源。
 * 之前判官看 title+summary，注入侧却可能带证据数/适用条件，两边口径漂移；
 * 这里把两种视图都从同一行 + 同一套规则渲染出来。
 *
 * 本模块纯函数、不碰 DB：rev / treePath / projectName / evidenceCount 由调用方查好传进来。
 * 这样 card 可以被 prestep（渲染）、judge（doc）、向量工具（embedding）共用。
 */
/** 码点数（与 inject/render.charLen 同口径） */
export function cardCharLen(s) {
    let n = 0;
    for (const _ch of s)
        n += 1;
    return n;
}
function truncate(s, max) {
    const chars = Array.from(s);
    if (chars.length <= max)
        return s;
    if (max <= 1)
        return '…';
    return chars.slice(0, max - 1).join('') + '…';
}
function mutabilityOf(row) {
    return row.mutability ?? 'fact';
}
function kindLabel(row) {
    // 借阅前缀用 mutability（rule/decision/state/fact/lesson），
    // 正文行仍用 kind（constraint/fact/...）保持旧注入可读；两者不混。
    return mutabilityOf(row);
}
function appliesLabel(row) {
    return row.applies === 'always' ? 'always' : '未限定';
}
/**
 * 渲染 L1 卡片。
 *
 * textForJudge（<=220 码点）：
 *   [kind|treePath] title
 *   适用：applies
 *   结论：summary
 *   （状态时间：YYYY-MM-DD）   // 仅 mutability==='state' 且有 observed_at
 *
 * textForInject：
 *   - [借阅自:项目 | state] [id#rN] [kind] title — summary（适用：...）（证据 N）
 */
export function renderL1Card(row, opts = {}) {
    const rev = Number.isInteger(opts.rev) && opts.rev > 0 ? opts.rev : 1;
    const mut = mutabilityOf(row);
    const tag = opts.borrowedFrom ? `[借阅自:${opts.borrowedFrom} | ${mut}] ` : '';
    const kind = kindLabel(row);
    const tree = opts.treePath && opts.treePath.trim() !== '' ? opts.treePath.trim() : '';
    const head = `[${kind}${tree ? '|' + tree : ''}] ${row.title}`;
    const judgeLines = [head, `适用：${appliesLabel(row)}`, `结论：${row.summary}`];
    if (mut === 'state' && row.observed_at) {
        judgeLines.push(`（状态时间：${String(row.observed_at).slice(0, 10)}）`);
    }
    const judgeBody = judgeLines.join('\n');
    const textForJudge = truncate(tag + judgeBody, 220);
    const evidence = typeof opts.evidenceCount === 'number' && Number.isFinite(opts.evidenceCount) && opts.evidenceCount > 0
        ? `（证据 ${Math.floor(opts.evidenceCount)}）`
        : '';
    const applies = row.applies === 'always' ? '（适用：always）' : '';
    const injectLine = `- ${tag}[${row.id}#r${rev}] [${row.kind}] ${row.title} — ${row.summary}` +
        applies +
        evidence;
    return {
        id: row.id,
        rev,
        textForJudge,
        textForInject: injectLine,
    };
}
/** 兼容旧调用：只要注入行 */
export function renderCardInject(row, opts = {}) {
    return renderL1Card(row, opts).textForInject;
}
/** 兼容旧调用：只要判官 doc */
export function renderCardJudge(row, opts = {}) {
    return renderL1Card(row, opts).textForJudge;
}
