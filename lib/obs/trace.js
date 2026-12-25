/**
 * chimera-memory · 层1 决策轨迹（CONTRACT-v1.md §8）
 *
 * 一行一轮，追加到 <memoryRoot>/_meta/trace.jsonl（append-only，不改历史行）。
 * 记什么：seg / standalone / candidates(top10 带分) / judge 砍了哪些 / injected / budget_used
 *        + 闸门来源（judged / gate / judgeThreshold，见 budget.ts 的两条路径）。
 *
 * 为什么 candidates 只留前 10：契约写的就是 top10；整池留着会让 jsonl 涨得比答案还大。
 *
 * 性能（2026-11-10 修订）：turn 号以前是"每次全量 readTraces 求 max"，那是 O(n^2)。
 * 现在：进程内 Map<文件路径, 最后 turn> 做计数器；首次需要时只读文件【尾部 128KiB】，
 * 解析最后一条完整 JSON 行取 turn，之后只自增，不再碰磁盘（写除外）。
 * 尾部解析不出来（半行/坏行/文件被截断）时才退回全量扫一次，并说明原因。
 *
 * 注意：这里【不】做任何分数合成 —— trace 只存原始信号。
 */
import { appendFileSync, closeSync, existsSync, fstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, statSync, unlinkSync, writeFileSync, } from 'node:fs';
import { dirname, join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { redactQuery } from "../core/redact.js";
/** 契约 §8：candidates 只保留前 10 */
export const TRACE_MAX_CANDIDATES = 10;
/** 取最后一行要读的尾部字节数（一条 trace 约 1~3KB，128KiB 足够多轮） */
export const TRACE_TAIL_BYTES = 128 * 1024;
/**
 * trace 轮转：Spec v2 §3.7 的 20MB / 100MB 硬上限。
 * 单文件到 20MB 就 gzip 成 trace-YYYYMMDD-HHmmss.jsonl.gz；
 * 整个目录的 trace 归档总量超过 100MB 时，从最老的 .gz 开始删（只删 trace，不删记忆/ledger）。
 */
const rawMax = Number(process.env.CHIMERA_TRACE_MAX_BYTES);
export const TRACE_MAX_BYTES = Number.isFinite(rawMax) && rawMax > 0 ? rawMax : 20 * 1024 * 1024;
const rawTotal = Number(process.env.CHIMERA_TRACE_TOTAL_MAX_BYTES);
export const TRACE_TOTAL_MAX_BYTES = Number.isFinite(rawTotal) && rawTotal > 0 ? rawTotal : 100 * 1024 * 1024;
/** 兼容旧配置：保留多少个轮转文件（新逻辑以总大小为准，此值只作额外上限） */
const rawKeep = Number(process.env.CHIMERA_TRACE_KEEP);
export const TRACE_KEEP_FILES = Number.isFinite(rawKeep) && rawKeep >= 1 ? Math.floor(rawKeep) : 0;
/** 进程内 turn 计数器：路径 -> 最后写入的 turn（首次由文件尾部推出） */
const lastTurnByFile = new Map();
export function tracePath(store, opts = {}) {
    if (opts.file)
        return opts.file;
    return join(opts.memoryRoot ?? store.memoryRoot, '_meta', 'trace.jsonl');
}
/** 清掉进程内计数器（测试/文件被替换时用；正常调用不需要） */
export function resetTraceCache() {
    lastTurnByFile.clear();
}
/** 从文件尾部读最多 maxBytes 的文本（不读全文） */
function readTailText(path, maxBytes = TRACE_TAIL_BYTES) {
    const fd = openSync(path, 'r');
    try {
        const size = fstatSync(fd).size;
        const len = Math.min(size, maxBytes);
        const buf = Buffer.allocUnsafe(len);
        readSync(fd, buf, 0, len, size - len);
        return buf.toString('utf8');
    }
    finally {
        closeSync(fd);
    }
}
/** 从尾部文本里倒着找第一条能解析的 JSON（尾部半行/坏行跳过） */
function parseLastRecord(text) {
    const lines = text.split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i].trim();
        if (line === '')
            continue;
        try {
            return JSON.parse(line);
        }
        catch {
            continue;
        }
    }
    return null;
}
function readTracesFile(path) {
    if (!existsSync(path))
        return [];
    const text = readFileSync(path, 'utf8');
    const out = [];
    const lines = text.split('\n');
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i].trim();
        if (line === '')
            continue;
        try {
            out.push(JSON.parse(line));
        }
        catch {
            throw new Error('trace 第 ' + (i + 1) + ' 行不是合法 JSON: ' + line.slice(0, 120));
        }
    }
    return out;
}
/**
 * 文件里最后一条轨迹的 turn（只读尾部；尾部解析不出来才全量扫一次）。
 * 文件不存在返回 0。
 */
export function traceLastTurn(store, opts = {}) {
    const p = tracePath(store, opts);
    if (!existsSync(p))
        return 0;
    const tail = readTailText(p);
    const last = parseLastRecord(tail);
    if (last && Number.isInteger(last.turn) && last.turn > 0)
        return last.turn;
    // 兜底：尾部坏（被截断/写了一半）才全量，属于异常路径
    let max = 0;
    for (const r of readTracesFile(p)) {
        if (Number.isInteger(r.turn) && r.turn > max)
            max = r.turn;
    }
    return max;
}
/** 当前轮号（进程内计数器优先；首次由文件尾部推出） */
export function currentTurn(store, opts = {}) {
    const p = tracePath(store, opts);
    const cached = lastTurnByFile.get(p);
    if (cached !== undefined)
        return cached;
    const fromFile = traceLastTurn(store, opts);
    lastTurnByFile.set(p, fromFile);
    return fromFile;
}
function roundScore(x, digits = 6) {
    if (!Number.isFinite(x))
        return x;
    const f = 10 ** digits;
    return Math.round(x * f) / f;
}
/**
 * 规范化一条轨迹：补 ts/turn/zeroHit/budgetUsed，candidates 截 top10，闸门字段做取值校验。
 * 缺 query / injected 直接抛 —— 轨迹是观测的唯一真相，宁可不写也不要写半条。
 */
export function normalizeTrace(rec, prevTurn = 0, opts = {}) {
    if (!rec || typeof rec !== 'object')
        throw new Error('writeTrace: rec 必须是对象');
    if (typeof rec.query !== 'string') {
        throw new Error('writeTrace: query 必须是字符串（可以为空串，但必须显式给）');
    }
    if (!Array.isArray(rec.injected)) {
        throw new Error('writeTrace: injected 必须是数组（可以是空数组，表示本轮零注入）');
    }
    const turn = Number.isInteger(rec.turn) && rec.turn > 0 ? rec.turn : prevTurn + 1;
    const ts = typeof rec.ts === 'string' && rec.ts !== '' ? rec.ts : new Date().toISOString();
    const rawCandidates = Array.isArray(rec.candidates) ? rec.candidates : [];
    const candidates = rawCandidates
        .filter((h) => h && typeof h.id === 'string')
        .slice()
        .sort((a, b) => b.score - a.score)
        .slice(0, TRACE_MAX_CANDIDATES)
        .map((h) => {
        // Spec v2 §3.7：trace 不存候选原文/大数组；只留 id/score/route/融合名次/少量数值 detail。
        const out = { id: h.id, score: roundScore(h.score), route: h.route };
        if (typeof h.rrf === 'number' && Number.isFinite(h.rrf))
            out.rrf = roundScore(h.rrf);
        if (Array.isArray(h.routes))
            out.routes = h.routes.slice();
        if (h.ranks !== undefined && h.ranks !== null && typeof h.ranks === 'object')
            out.ranks = { ...h.ranks };
        if (Array.isArray(h.segs))
            out.segs = h.segs.slice();
        if (h.detail !== undefined && h.detail !== null && typeof h.detail === 'object') {
            const d = {};
            for (const k of ['bm25', 'cosine', 'phraseMatched', 'fallbackAnd']) {
                const v = h.detail[k];
                if (typeof v === 'number' && Number.isFinite(v))
                    d[k] = roundScore(v);
                else if (typeof v === 'boolean')
                    d[k] = v;
            }
            if (Object.keys(d).length > 0)
                out.detail = d;
        }
        return out;
    });
    const injected = rec.injected.map((r) => {
        const out = { ...r };
        if (typeof out.score === 'number')
            out.score = roundScore(out.score);
        return out;
    });
    const budgetUsed = typeof rec.budgetUsed === 'number' && Number.isFinite(rec.budgetUsed)
        ? rec.budgetUsed
        : injected.reduce((a, r) => a + (typeof r.chars === 'number' ? r.chars : 0), 0);
    const zeroHit = typeof rec.zeroHit === 'boolean' ? rec.zeroHit : injected.length === 0;
    const out = { ...rec, turn, ts, candidates, injected, budgetUsed, zeroHit };
    // Spec v2 §3.7：query 落盘前按模式脱敏（默认 redacted）
    out.query = redactQuery(rec.query, opts.queryMode ?? 'redacted');
    if (typeof out.error === 'string' && out.error !== '')
        out.error = redactQuery(out.error, 'redacted');
    // 闸门字段：只接受约定取值，别把脏值写进账本
    if (rec.gate === 'judge_abs' || rec.gate === 'quantile_degraded')
        out.gate = rec.gate;
    else
        delete out.gate;
    if (typeof rec.judged === 'boolean')
        out.judged = rec.judged;
    else
        delete out.judged;
    if (typeof rec.judgeThreshold === 'number' && Number.isFinite(rec.judgeThreshold)) {
        out.judgeThreshold = rec.judgeThreshold;
    }
    else {
        delete out.judgeThreshold;
    }
    // 去重合并记录：只留 keep/drop 都是非空字符串的项，sim 夹到 [0,1] 并保留 4 位
    if (Array.isArray(rec.deduped)) {
        out.deduped = rec.deduped
            .filter((d) => d && typeof d.keep === 'string' && d.keep !== '' && typeof d.drop === 'string' && d.drop !== '')
            .map((d) => {
            const sim = typeof d.sim === 'number' && Number.isFinite(d.sim) ? Math.min(1, Math.max(0, d.sim)) : 0;
            return { keep: d.keep, drop: d.drop, sim: roundScore(sim, 4) };
        });
    }
    else {
        delete out.deduped;
    }
    return out;
}
/** 读全部轨迹（坏行抛错：观测数据坏了要立刻知道，不静默跳过） */
export function readTraces(store, opts = {}) {
    return readTracesFile(tracePath(store, opts));
}
/** 最后一条轨迹（只读尾部，不全量扫） */
export function lastTrace(store, opts = {}) {
    const p = tracePath(store, opts);
    if (!existsSync(p))
        return null;
    return parseLastRecord(readTailText(p));
}
/**
 * 目录内 trace 归档总量清理：只删 trace-*.jsonl(.gz)，绝不碰记忆/ledger。
 * 从最老的开始删；当前 trace.jsonl 不计入“可删”集合，只计入总量。
 */
function cleanupTraceArchives(dir) {
    try {
        const names = readdirSync(dir).filter((f) => /^trace-.*\.jsonl(\.gz)?$/.test(f));
        const files = names.map((name) => {
            const abs = join(dir, name);
            let size = 0;
            let mtimeMs = 0;
            try {
                const st = statSync(abs);
                size = st.size;
                mtimeMs = st.mtimeMs;
            }
            catch {
                /* 读不到就按 0 处理，下轮再清 */
            }
            return { name, abs, size, mtimeMs };
        });
        files.sort((a, b) => a.mtimeMs - b.mtimeMs || (a.name < b.name ? -1 : 1));
        let total = files.reduce((a, f) => a + f.size, 0);
        try {
            total += statSync(join(dir, 'trace.jsonl')).size;
        }
        catch {
            /* 当前文件不存在：只按归档算 */
        }
        let idx = 0;
        while (total > TRACE_TOTAL_MAX_BYTES && idx < files.length) {
            const f = files[idx];
            try {
                unlinkSync(f.abs);
                total -= f.size;
            }
            catch {
                /* 单个删不掉不影响后续 */
            }
            idx += 1;
        }
        if (TRACE_KEEP_FILES > 0 && files.length > TRACE_KEEP_FILES) {
            for (let i = 0; i < files.length - TRACE_KEEP_FILES; i++) {
                try {
                    unlinkSync(files[i].abs);
                }
                catch {
                    /* ignore */
                }
            }
        }
    }
    catch {
        /* 清理失败不阻断写入 */
    }
}
/**
 * 文件超阈值就轮转：trace.jsonl -> trace-<ISO>.jsonl.gz，再按总大小清最老归档。
 * 失败不抛：轮转是磁盘卫生，不能因为 gzip/改名失败把本轮记忆注入搞挂。
 */
function rotateTraceIfNeeded(p) {
    try {
        if (!existsSync(p))
            return;
        if (statSync(p).size < TRACE_MAX_BYTES)
            return;
        const dir = dirname(p);
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        const target = join(dir, 'trace-' + stamp + '.jsonl.gz');
        const buf = readFileSync(p);
        writeFileSync(target, gzipSync(buf, { level: 6 }));
        unlinkSync(p);
        cleanupTraceArchives(dir);
    }
    catch {
        /* 轮转失败不阻断写入 */
    }
}
/**
 * 写一条轨迹（append-only）；返回真正落盘的规范化记录，方便调用方拿它当下一轮 prevTrace。
 * turn 号来自进程内计数器（首次由文件尾部推出），不再每轮全量扫文件。
 */
export function writeTrace(store, rec, opts = {}) {
    const p = tracePath(store, opts);
    rotateTraceIfNeeded(p);
    const prevTurn = currentTurn(store, opts);
    const normalized = normalizeTrace(rec, prevTurn, opts);
    mkdirSync(dirname(p), { recursive: true });
    appendFileSync(p, JSON.stringify(normalized) + '\n', 'utf8');
    lastTurnByFile.set(p, normalized.turn);
    return normalized;
}
/** 供 hook 层/attrib 判"这一轮有没有零注入" */
export function isZeroHit(rec) {
    return typeof rec.zeroHit === 'boolean' ? rec.zeroHit : rec.injected.length === 0;
}
