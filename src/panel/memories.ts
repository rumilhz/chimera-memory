/**
 * src/panel/memories.ts -- 17890 面板的只读/人工操作 API 实现（不碰读路径与 Reconciler）。
 *
 * 人工操作（pin / supersede）直接走 Store 的权威写入口：updateMeta / updateState + insertRev，
 * 因此自动写 ledger-memory.jsonl 与 mem_rev；绝不删除旧行，不改其他记忆。
 */
import { resolveBodyPath } from '../core/body.ts';
import type { Store } from '../core/store.ts';
import { nowIso, readBodyTextFor } from '../core/store.ts';

/** 仅回环地址允许访问 17890 本地面板 API（IPv4/IPv6 映射形式）。 */
export function isLoopbackAddress(addr: unknown): boolean {
  const a = String(addr ?? '').trim().toLowerCase();
  return a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1';
}

export interface MemoryListItem {
  id: string;
  title: string;
  summary: string;
  kind: string;
  mutability: string;
  slot_key: string | null;
  state: string;
  pinned: number;
  layer: string;
  scope: string;
  scope_key: string | null;
  updated_at: string;
  observed_at: string | null;
  evidenceCount: number;
}

export interface MemoryListResponse {
  ok: true;
  project: { key: string; name: string } | null;
  total: number;
  counts: { active: number; pinned: number; superseded: number };
  items: MemoryListItem[];
}

export interface MemoryListParams {
  sessionId?: string;
  projectKey?: string;
  state?: string;
  pinned?: string;
  q?: string;
  limit?: number;
}

function resolveProject(store: Store, sessionId: string, projectKey: string): { key: string; name: string } | null {
  let key = String(projectKey ?? '').trim();
  if (key === '' && sessionId !== '') {
    try {
      const r = store.database.prepare('SELECT project_key FROM session_project WHERE session_id = ?').get(sessionId) as
        | { project_key?: string }
        | undefined;
      key = String(r?.project_key ?? '').trim();
    } catch { /* ignore */ }
  }
  if (key === '') return null;
  let name = key;
  try {
    const p = store.database.prepare('SELECT name FROM projects WHERE key = ?').get(key) as { name?: string } | undefined;
    if (p && typeof p.name === 'string' && p.name.trim() !== '') name = p.name;
  } catch { /* ignore */ }
  return { key, name };
}

function countsFor(store: Store, key: string): { active: number; pinned: number; superseded: number } {
  try {
    const r = store.database
      .prepare(`SELECT
        SUM(CASE WHEN state='active' THEN 1 ELSE 0 END) AS active,
        SUM(CASE WHEN state='active' AND pinned=1 THEN 1 ELSE 0 END) AS pinned,
        SUM(CASE WHEN state='superseded' THEN 1 ELSE 0 END) AS superseded
        FROM memories WHERE scope='project' AND scope_key = ?`)
      .get(key) as { active?: number; pinned?: number; superseded?: number } | undefined;
    return { active: Number(r?.active ?? 0), pinned: Number(r?.pinned ?? 0), superseded: Number(r?.superseded ?? 0) };
  } catch {
    return { active: 0, pinned: 0, superseded: 0 };
  }
}

export function listMemories(store: Store, params: MemoryListParams = {}): MemoryListResponse {
  const project = resolveProject(store, String(params.sessionId ?? ''), String(params.projectKey ?? ''));
  if (!project) return { ok: true, project: null, total: 0, counts: { active: 0, pinned: 0, superseded: 0 }, items: [] };
  const counts = countsFor(store, project.key);
  const state = String(params.state ?? 'active').toLowerCase();
  const pinned = String(params.pinned ?? '');
  const q = String(params.q ?? '').trim().toLowerCase();
  const limit = Math.max(1, Math.min(500, Math.floor(Number(params.limit) || 300)));
  let rows: MemoryListItem[] = [];
  try {
    rows = store.database
      .prepare(
        `SELECT m.id, m.title, m.summary, m.kind, m.mutability, m.slot_key, m.state, m.pinned, m.layer, m.scope, m.scope_key,
                m.updated_at, m.observed_at,
                (SELECT COUNT(*) FROM memory_evidence e WHERE e.memory_id = m.id) AS evidenceCount
           FROM memories m
          WHERE m.scope = 'project' AND m.scope_key = ?
          ORDER BY (m.pinned = 1) DESC, m.updated_at DESC, m.id ASC`,
      )
      .all(project.key) as unknown as MemoryListItem[];
  } catch {
    rows = [];
  }
  rows = rows.map((r) => ({ ...r, evidenceCount: Number(r.evidenceCount ?? 0), pinned: Number(r.pinned ?? 0) }));
  let items = rows.filter((r) => {
    if (state === 'active' || state === '' || state === 'pinned') { if (r.state !== 'active') return false; }
    else if (state === 'superseded') { if (r.state !== 'superseded') return false; }
    else if (state !== 'all') { if (r.state !== state) return false; }
    if (pinned === '1' || state === 'pinned') { if (r.pinned !== 1) return false; }
    if (pinned === '0') { if (r.pinned !== 0) return false; }
    if (q !== '') {
      const hay = `${r.id}\n${r.title}\n${r.summary}\n${r.slot_key ?? ''}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
  items = items.slice(0, limit);
  return { ok: true, project, total: items.length, counts, items };
}

export interface MemoryDetail {
  ok: true;
  memory: MemoryListItem & { domains: string[]; applies: string; observed_at: string | null; observedAt: string | null; body_path: string | null; confidence: number; created_at: string };
  body: { text: string; chars: number; truncated: boolean; path: string | null };
  revs: Array<{ rev: number; ts: string; why: string }>;
  edges: Array<{ src: string; dst: string; rel: string; note: string }>;
}

export function getMemoryDetail(store: Store, id: string): MemoryDetail | { ok: false; error: string } {
  const row = store.get(id);
  if (!row) return { ok: false, error: 'NOT_FOUND' };
  let bodyText: string | null = null;
  try { bodyText = readBodyTextFor(row, store.memoryRoot); } catch { bodyText = null; }
  const raw = String(bodyText ?? '');
  const BODY_CAP = 8000;
  const chars = Array.from(raw);
  const truncated = chars.length > BODY_CAP;
  const text = truncated ? chars.slice(0, BODY_CAP).join('') + '\n…（已截断）' : raw;
  const revs = store.revs(id).map((r) => ({ rev: Number(r.rev ?? 0), ts: String(r.ts ?? ''), why: String(r.why ?? '') }));
  const edges = store.database
    .prepare('SELECT src, dst, rel, note FROM mem_edge WHERE src = ? OR dst = ? ORDER BY rel ASC')
    .all(id, id)
    .map((r) => ({ src: String(r.src ?? ''), dst: String(r.dst ?? ''), rel: String(r.rel ?? ''), note: String(r.note ?? '') }));
  const evCount = Number((store.database.prepare('SELECT COUNT(*) c FROM memory_evidence WHERE memory_id = ?').get(id) as { c?: number } | undefined)?.c ?? 0);
  let domains: string[] = [];
  try { domains = Array.isArray(row.domains) ? row.domains : JSON.parse(String(row.domains ?? '[]')); } catch { domains = []; }
  let absPath: string | null = null;
  try { if (row.body_path) absPath = resolveBodyPath(store.memoryRoot, row.body_path); } catch { absPath = null; }
  return {
    ok: true,
    memory: {
      id: row.id, title: row.title, summary: row.summary, kind: row.kind, mutability: row.mutability ?? 'fact',
      slot_key: row.slot_key ?? null, state: row.state, pinned: Number(row.pinned ?? 0), layer: row.layer,
      scope: row.scope, scope_key: row.scope_key ?? null, updated_at: row.updated_at,
      observed_at: row.observed_at ?? null, observedAt: row.observed_at ?? null, evidenceCount: evCount,
      domains, applies: String(row.applies ?? 'conditional'), body_path: row.body_path ?? null, confidence: Number(row.confidence ?? 0),
      created_at: row.created_at,
    },
    body: { text, chars: chars.length, truncated, path: absPath },
    revs,
    edges,
  };
}

export interface MemoryActionResult { ok: boolean; id?: string; error?: string; pinned?: number; state?: string }

/** 面板人工钉选/取消钉选：走 updateMeta（写 ledger + mem_rev）。 */
export function setMemoryPinned(store: Store, id: string, pinned?: number): MemoryActionResult {
  const row = store.get(id);
  if (!row) return { ok: false, error: 'NOT_FOUND' };
  const next = pinned === 0 || pinned === 1 ? pinned : (Number(row.pinned ?? 0) === 1 ? 0 : 1);
  try {
    store.updateMeta(id, { pinned: next }, next === 1 ? '面板人工钉选' : '面板人工取消钉选');
    return { ok: true, id, pinned: next };
  } catch (e) {
    return { ok: false, error: String((e as Error)?.message ?? e).slice(0, 200) };
  }
}

/** 面板人工标为过时：state→superseded（不删除），写 ledger + mem_rev。 */
export function markMemorySuperseded(store: Store, id: string, reason?: string): MemoryActionResult {
  const row = store.get(id);
  if (!row) return { ok: false, error: 'NOT_FOUND' };
  if (row.state === 'superseded') return { ok: true, id, state: 'superseded' };
  if (row.state !== 'active') return { ok: false, error: 'ONLY_ACTIVE_CAN_SUPERSEDE' };
  const why = String(reason ?? '').trim() || '面板人工标记过时';
  try {
    store.updateState(id, 'superseded', why);
    store.insertRev(id, why, { writeFile: false, actor: 'panel', actorType: 'user', ts: nowIso() });
    return { ok: true, id, state: 'superseded' };
  } catch (e) {
    return { ok: false, error: String((e as Error)?.message ?? e).slice(0, 200) };
  }
}
