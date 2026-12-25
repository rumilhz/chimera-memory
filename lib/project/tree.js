import { nowIso } from "../core/store.js";
import { parseDocument, readBodyFile, resolveBodyPath } from "../core/body.js";
const SECTIONS = [
    { key: 'goal', title: '目标与边界' },
    { key: 'stack', title: '技术栈与命令' },
    { key: 'dirs', title: '目录与入口' },
    { key: 'progress', title: '当前进度与下一步' },
    { key: 'pitfalls', title: '约定与坑' },
    { key: 'sources', title: '来源' },
];
const MAX_DEPTH = 4;
const MAX_CHILDREN = 50;
const MAX_EVIDENCE = 20;
function projectRow(store, key) {
    return store.database.prepare('SELECT * FROM projects WHERE key = ?').get(key) ?? null;
}
function resolveKey(store, opts) {
    const direct = typeof opts.key === 'string' && opts.key.trim() !== '' ? opts.key.trim() : '';
    if (direct)
        return direct;
    const sid = typeof opts.sessionId === 'string' && opts.sessionId.trim() !== '' ? opts.sessionId.trim() : '';
    if (!sid)
        return null;
    const r = store.database.prepare('SELECT project_key FROM session_project WHERE session_id = ?').get(sid);
    return r?.project_key ?? null;
}
function bodyOf(store, row) {
    if (!row || !row.body_path)
        return '';
    try {
        return parseDocument(readBodyFile(resolveBodyPath(store.memoryRoot, row.body_path))).body;
    }
    catch {
        return '';
    }
}
function pathOf(store, row) {
    if (!row || !row.body_path)
        return null;
    try {
        return resolveBodyPath(store.memoryRoot, row.body_path);
    }
    catch {
        return null;
    }
}
function evidenceOf(store, memoryId, limit, textLimit) {
    const countRow = store.database.prepare('SELECT COUNT(*) c FROM memory_evidence WHERE memory_id = ?').get(memoryId);
    const count = Number(countRow?.c ?? 0);
    const rows = store.database
        .prepare(`SELECT me.episode_id, me.quote, me.kind, e.id AS eid, e.session_id, e.turn, e.ts, e.role, e.text
       FROM memory_evidence me LEFT JOIN episodes e ON e.id = me.episode_id
       WHERE me.memory_id = ? ORDER BY me.ts DESC LIMIT ?`)
        .all(memoryId, Math.max(1, Math.min(MAX_EVIDENCE, limit)));
    const items = rows.map((r) => {
        const text = String(r.text ?? '');
        return {
            episodeId: r.episode_id === null || r.episode_id === undefined ? null : Number(r.episode_id),
            kind: String(r.kind ?? 'quote'),
            quote: String(r.quote ?? ''),
            role: r.role === null || r.role === undefined ? null : String(r.role),
            turn: r.turn === null || r.turn === undefined ? null : Number(r.turn),
            ts: r.ts === null || r.ts === undefined ? null : String(r.ts),
            sessionId: r.session_id === null || r.session_id === undefined ? null : String(r.session_id),
            text: text.length > textLimit ? text.slice(0, textLimit) : text,
            textTruncated: text.length > textLimit,
            path: null,
        };
    });
    return { items, count };
}
function nodeOf(store, row, depth, evidenceLimit, textLimit) {
    const ev = evidenceOf(store, row.id, evidenceLimit, textLimit);
    const kids = depth < MAX_DEPTH
        ? (store.children(row.id) ?? []).filter((k) => k.state === 'active')
        : [];
    const children = kids.slice(0, MAX_CHILDREN).map((k) => nodeOf(store, k, depth + 1, evidenceLimit, textLimit));
    return {
        id: row.id,
        title: row.title,
        summary: row.summary,
        kind: row.kind,
        state: row.state,
        layer: row.layer,
        section: null,
        path: pathOf(store, row),
        createdAt: row.created_at,
        evidenceCount: ev.count,
        evidenceTruncated: ev.count > ev.items.length,
        evidence: ev.items,
        childrenCount: kids.length,
        childrenTruncated: kids.length > children.length,
        children,
    };
}
export function buildProjectTree(store, opts) {
    const key = resolveKey(store, opts);
    if (!key)
        return { ok: false, error: 'NO_PROJECT' };
    const p = projectRow(store, key);
    if (!p)
        return { ok: false, error: 'NO_PROJECT' };
    const rootId = typeof p.root_memory_id === 'string' ? p.root_memory_id : '';
    const rootRow = rootId ? store.get(rootId) : null;
    if (!rootRow)
        return { ok: false, error: 'NO_ROOT' };
    const evidenceLimit = typeof opts.evidence === 'number' && Number.isFinite(opts.evidence)
        ? Math.max(1, Math.min(MAX_EVIDENCE, Math.floor(opts.evidence))) : 3;
    const textLimit = typeof opts.text === 'number' && Number.isFinite(opts.text)
        ? Math.max(100, Math.min(10000, Math.floor(opts.text))) : 1200;
    const body = bodyOf(store, rootRow);
    const headings = new Set(Array.from(body.matchAll(/^##\s+(.+?)\s*$/gm)).map((m) => m[1].trim()));
    const sections = SECTIONS.map((s) => ({ ...s, present: headings.has(s.title) }));
    const rootNode = nodeOf(store, rootRow, 0, evidenceLimit, textLimit);
    rootNode.section = null;
    const rootPathsRaw = typeof p.root_paths === 'string' ? p.root_paths : '[]';
    let rootPaths = [];
    try {
        const parsed = JSON.parse(rootPathsRaw);
        if (Array.isArray(parsed))
            rootPaths = parsed.map(String);
    }
    catch { /* ignore */ }
    const memCount = store.database.prepare("SELECT COUNT(*) c FROM memories WHERE state='active' AND scope_key = ?").get(key);
    const evCount = store.database
        .prepare('SELECT COUNT(*) c FROM memory_evidence me JOIN memories m ON m.id = me.memory_id WHERE m.scope_key = ?')
        .get(key);
    return {
        ok: true,
        key,
        project: {
            key,
            name: String(p.name ?? key),
            kind: String(p.kind ?? 'workspace'),
            status: String(p.status ?? 'active'),
            summary: String(p.summary ?? ''),
            rootPaths,
            rootMemoryId: rootId,
            rootPath: pathOf(store, rootRow),
        },
        root: {
            id: rootNode.id,
            title: rootNode.title,
            summary: rootNode.summary,
            state: rootNode.state,
            updatedAt: rootRow.updated_at,
            sections,
            childrenCount: rootNode.childrenCount,
            childrenTruncated: rootNode.childrenTruncated,
            children: rootNode.children,
            path: rootNode.path,
        },
        stats: {
            memories: Number(memCount?.c ?? 0),
            evidence: Number(evCount?.c ?? 0),
            sections: sections.length,
        },
        generatedAt: nowIso(),
    };
}
