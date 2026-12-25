/**
 * chimera-memory · 索引维护 + 字面通道（FTS5 BM25） + 向量通道接口
 *
 * 关键设计（硬约束 1）：mem_fts.bigram_text 里存的是【预先切好的 bigram 串】，
 * tokenizer 仍是 unicode61。查询侧同样先 bigram 化。
 *
 * A 路查询语义（2026-11-10 修）：**默认 OR**。
 *   实测（193 条真实记忆 × 200 条真实提问，p50=117 字）：
 *     短语/AND 语义 → 零命中 190/200 = 95.0%，平均命中 0.10 条   ← A 路事实上是死的
 *     OR  语义     → 零命中   0/200 =  0.0%，平均命中 19.86 条
 *   原因：短语/AND 都要求查询的【每一个】bigram 都出现在同一条记忆里；
 *   真实用户 117 字的长句不可能满足 → 整路归零。OR + bm25 让 IDF 自己压低高频 bigram。
 *   为了不丢“整串命中”这个强信号，OR 命中里凡是查询完整 bigram 序列相邻出现的，
 *   分数 × PHRASE_BOOST(1.5) 并标 detail.phraseMatched=true。
 *
 * 向量通道：mem_emb 的 BLOB 编解码/归一化在 store.ts（DB 唯一入口）已写对；
 *   查询向量需要外部模型服务，本模块【没有】实现，searchVector 明确抛 NotImplementedError。
 *   为什么不是返回 []：空数组会被判官/预算层误读成“没有相关记忆”，
 *   那正好踩中“不做保底注入”的反面——悄悄少一路召回，且不会报错。
 */
import { NotImplementedError } from "../types.js";
import { cosine, decodeVec } from "./store.js";
import { composeCluesText, composeHeadText, readBodyTextFor } from "./store.js";
import { bigramText, ftsAndFromTerms, ftsOrQuery, ftsPhraseFromTerms, MAX_FTS_TERMS, tokenizeUnique, } from "./tokenize.js";
/** 完整短语（真子串）命中的分数加成 */
export const PHRASE_BOOST = 1.5;
/** OR/AND 表达式最多用多少个 bigram（长句会到 110+，表达式必须截断） */
export const MAX_OR_TERMS = MAX_FTS_TERMS;
/** 短语模式最多保留多少个 bigram（短语截断会改变语义，所以上限放宽，且只在极端长句触发） */
export const MAX_PHRASE_TERMS = 256;
/** AND 兜底命中的分数折扣：只在 OR 结果为空时启用（正常不可达，保留为防御） */
export const FALLBACK_AND_PENALTY = 0.5;
/**
 * 重建 FTS（mem_emb 不动：向量要模型，重建由向量模块负责）。
 * 幂等：清空 mem_fts 后按 memories 逐条重建。
 */
export function reindex(store, opts = {}) {
    const root = opts.memoryRoot ?? store.memoryRoot;
    const rows = store.all();
    const db = store.database;
    db.exec('BEGIN');
    try {
        store.clearFts();
        let retok = 0;
        for (const row of rows) {
            const bodyText = readBodyTextFor(row, root);
            const head = composeHeadText(row);
            const clues = composeCluesText(bodyText);
            if (bigramText(head) === '' && bigramText(clues) === '')
                continue;
            store.upsertFts(row.id, head, clues);
            retok++;
        }
        db.exec('COMMIT');
        return { n: rows.length, retok };
    }
    catch (err) {
        try {
            db.exec('ROLLBACK');
        }
        catch {
            /* 保留原始错误 */
        }
        throw err;
    }
}
function dedupeBest(rows) {
    const best = new Map();
    for (const r of rows) {
        const id = String(r.id);
        const bm = Number(r.bm);
        if (!Number.isFinite(bm))
            continue;
        const prev = best.get(id);
        if (prev === undefined || bm < prev)
            best.set(id, bm);
    }
    return [...best.entries()].map(([id, bm]) => ({ id, bm }));
}
function byScoreDesc(a, b) {
    if (b.score !== a.score)
        return b.score - a.score;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}
/**
 * A 字面通道：BM25 over mem_fts。
 *
 * @param k 返回条数上限（默认 20）
 * @param opts.mode 'or'（默认）| 'phrase' | 'and'
 * @returns Hit[]，score = -bm25（越大越相关），短语命中再 ×1.5；
 *          route='lexical'；detail 带 bm25 / matched / phraseMatched / fallbackAnd
 */
export function searchLexical(store, q, k = 20, opts = {}) {
    const mode = opts.mode ?? 'or';
    if (typeof q !== 'string' || q.trim() === '')
        return [];
    const kk = Math.max(1, Math.floor(k));
    const allTerms = tokenizeUnique(q);
    if (allTerms.length === 0)
        return []; // 纯标点/空白：不崩，返回空
    const db = store.database;
    const scopeKeys = Array.isArray(opts.scopeKeys)
        ? [...new Set(opts.scopeKeys.map((x) => String(x ?? '').trim()).filter((x) => x !== ''))]
        : [];
    const scopeSql = scopeKeys.length > 0
        ? 'SELECT mem_id AS id, bm25(mem_fts, 2.0, 0.8) AS bm FROM mem_fts '
            + 'JOIN memories m ON m.id = mem_fts.mem_id '
            + "WHERE mem_fts MATCH ? AND m.state = 'active' AND m.scope_key IN ("
            + scopeKeys.map(() => '?').join(', ') + ') ORDER BY bm ASC LIMIT ?'
        : null;
    const globalSql = 'SELECT mem_id AS id, bm25(mem_fts, 2.0, 0.8) AS bm FROM mem_fts WHERE mem_fts MATCH ? ORDER BY bm ASC LIMIT ?';
    const runMatch = (expr) => {
        try {
            const stmt = db.prepare(scopeSql ?? globalSql);
            return (scopeSql === null
                ? stmt.all(expr, kk)
                : stmt.all(expr, ...scopeKeys, kk));
        }
        catch (err) {
            // 查询语法/索引异常必须显式暴露，而不是当成“没命中”
            throw new Error(`searchLexical: FTS 查询失败 (expr=${JSON.stringify(expr)}): ${err.message}`);
        }
    };
    /** 组装 Hit：score = -bm25 ×（短语加成）×（AND 兜底折扣） */
    const mkHit = (id, bm, terms, extra) => {
        const boost = extra.phraseMatched === true ? PHRASE_BOOST : 1;
        const damp = extra.fallbackAnd === true ? FALLBACK_AND_PENALTY : 1;
        return {
            id,
            score: -bm * boost * damp,
            route: 'lexical',
            detail: { bm25: bm, matched: terms, ...extra },
        };
    };
    const noteTrunc = (kept, total) => total > kept ? `terms ${total}>${kept}，已截断（只影响召回面，不报错不静默丢结果）` : undefined;
    // ---------------- 默认：OR（主路径）
    if (mode === 'or') {
        const or = ftsOrQuery(q, MAX_OR_TERMS);
        if (or.expr === null)
            return [];
        const terms = or.terms;
        const note = noteTrunc(terms.length, allTerms.length);
        const orRows = dedupeBest(runMatch(or.expr));
        // 单 bigram：查询本身就是那一个 token，无需“短语加成”（否则只是等比放大）
        if (terms.length === 1) {
            return orRows
                .map((r) => {
                const hit = mkHit(r.id, r.bm, terms, { phraseMatched: true });
                if (note)
                    hit.detail.note = note;
                return hit;
            })
                .sort(byScoreDesc)
                .slice(0, kk);
        }
        // 短语查询：只为给“完整 bigram 序列相邻出现”的条目加成/标注，不再是唯一路径
        const phraseExpr = ftsPhraseFromTerms(terms);
        const phraseRows = phraseExpr ? dedupeBest(runMatch(phraseExpr)) : [];
        const phraseIds = new Set(phraseRows.map((r) => r.id));
        const best = new Map();
        for (const r of orRows)
            best.set(r.id, r.bm);
        // 只被短语命中、但没进 OR top-k 的条目也要留下来
        for (const r of phraseRows)
            if (!best.has(r.id))
                best.set(r.id, r.bm);
        const hits = [...best.entries()]
            .map(([id, bm]) => {
            const hit = mkHit(id, bm, terms, { phraseMatched: phraseIds.has(id) });
            if (note)
                hit.detail.note = note;
            return hit;
        })
            .sort(byScoreDesc)
            .slice(0, kk);
        if (hits.length === 0) {
            // 防御：OR 为空意味着每个 bigram 都缺席，AND 理论上也必空（因此这条基本不可达）。
            // 保留通道 + 打折，是为了万一 FTS 行为变化时有明确痕迹，而不是静默返回空。
            const andExpr = ftsAndFromTerms(terms);
            if (andExpr) {
                for (const r of dedupeBest(runMatch(andExpr))) {
                    const hit = mkHit(r.id, r.bm, terms, { fallbackAnd: true });
                    hit.detail.note = (note ? note + '; ' : '') + 'OR 为空，退到 AND 兜底（分数 ×0.5）';
                    hits.push(hit);
                }
                hits.sort(byScoreDesc);
            }
        }
        return hits.slice(0, kk);
    }
    // ---------------- 显式：短语（真子串，精确但长句会 0 命中）
    if (mode === 'phrase') {
        const phraseTerms = allTerms.slice(0, MAX_PHRASE_TERMS);
        const note = noteTrunc(phraseTerms.length, allTerms.length);
        const expr = ftsPhraseFromTerms(phraseTerms);
        if (expr === null)
            return [];
        const rows = dedupeBest(runMatch(expr));
        const hits = rows.map((r) => {
            const hit = mkHit(r.id, r.bm, phraseTerms, { phraseMatched: true });
            if (note)
                hit.detail.note = note;
            return hit;
        });
        if (hits.length === 0) {
            // 老语义的兜底：短语 0 命中时退到 AND（打折），保证短查询不至于全空
            const andExpr = ftsAndFromTerms(phraseTerms);
            if (andExpr) {
                for (const r of dedupeBest(runMatch(andExpr))) {
                    const hit = mkHit(r.id, r.bm, phraseTerms, { fallbackAnd: true });
                    hit.detail.note = (note ? note + '; ' : '') + '短语 0 命中，退到 AND 兜底（分数 ×0.5）';
                    hits.push(hit);
                }
            }
        }
        return hits.sort(byScoreDesc).slice(0, kk);
    }
    // ---------------- 显式：AND（所有 bigram 都要出现，不保证相邻）
    const terms = allTerms.slice(0, MAX_OR_TERMS);
    const note = noteTrunc(terms.length, allTerms.length);
    const andExpr = ftsAndFromTerms(terms);
    if (andExpr === null)
        return [];
    return dedupeBest(runMatch(andExpr))
        .map((r) => {
        const hit = mkHit(r.id, r.bm, terms, {});
        if (note)
            hit.detail.note = note;
        return hit;
    })
        .sort(byScoreDesc)
        .slice(0, kk);
}
/**
 * B 语义通道（契约签名）。查询向量需要外部模型服务 —— 本模块不实现。
 * 明确抛错，绝不返回空数组假装“没相关记忆”。
 */
export function searchVector(_store, _q, _k = 20) {
    throw new NotImplementedError('searchVector(query: string)', 'base64/查询向量由模型服务模块（另一分支）提供；本层只做 BLOB 读写 + 归一化 + 余弦。' +
        '若需要按【已有向量】检索，请用 searchVectorByVec(store, queryVec, k)。');
}
/**
 * B 语义通道的可用部分：给定已归一化的查询向量，对 mem_emb 做暴力余弦 top-k。
 * （库里向量已归一化，这里仍用完整余弦，容忍早期未归一化数据。）
 * 这不需要模型服务，所以可以实现；缺的只是“把 query 变成向量”那一步。
 */
export function searchVectorByVec(store, queryVec, k = 20, opts = {}) {
    const kk = Math.max(1, Math.floor(k));
    const q = Float32Array.from(queryVec);
    const scopeKeys = Array.isArray(opts.scopeKeys)
        ? [...new Set(opts.scopeKeys.map((x) => String(x ?? '').trim()).filter((x) => x !== ''))]
        : [];
    const rows = (scopeKeys.length > 0
        ? store.database
            .prepare('SELECT e.id, e.model, e.dim, e.vec, e.norm FROM mem_emb e '
            + 'JOIN memories m ON m.id = e.id '
            + "WHERE m.state = 'active' AND m.scope_key IN ("
            + scopeKeys.map(() => '?').join(', ') + ')')
            .all(...scopeKeys)
        : store.database.prepare('SELECT id, model, dim, vec, norm FROM mem_emb').all());
    const hits = [];
    for (const r of rows) {
        // 直接解 BLOB，不再对每条调 getVector(id) —— 旧实现是 N+1 次点查，
        // 10k 条时就是每轮 1 万次 SQL；这里 SQL 已经一次性取回了 vec。
        const blob = r.vec;
        if (!(blob instanceof Uint8Array))
            continue;
        const vec = decodeVec(blob);
        if (vec.length !== q.length)
            continue; // 维度不一致的条目跳过（模型换代的残留）
        const s = cosine(q, vec);
        hits.push({ id: String(r.id), score: s, route: 'vector', detail: { cosine: s } });
    }
    hits.sort((a, b) => (b.score !== a.score ? b.score - a.score : a.id < b.id ? -1 : 1));
    return hits.slice(0, kk);
}
/** 观测用：索引规模 */
export function indexStats(store) {
    return { memories: store.all().length, fts: store.ftsCount(), vectors: store.vectorCount() };
}
