/**
 * src/panel/proposals.ts -- Q1 极简提案审批（17890 本地服务用）。
 *
 * 只有显式用户操作（POST /proposals/:id/approve|reject）才会改 memory_proposals / memories；
 * 审批通过时按 op 落库并写 mem_rev/ledger；拒绝只改 status='rejected'。
 * 旧提案（payload 缺 projectKey）也能处理：从 target 旧条推断 scope_key 或默认 null。
 */
import type { Store } from '../core/store.ts';
import { nowIso } from '../core/store.ts';
import type { MemoryKind, MemoryRow } from '../types.ts';
import { isMemoryKind } from '../types.ts';

export interface ProposalRow {
  id: string;
  op: string;
  target_ids: string | null;
  payload_json: string;
  reason: string | null;
  status: string;
  created_at: string;
}

export function listPending(store: Store): ProposalRow[] {
  return store.database
    .prepare("SELECT id, op, target_ids, payload_json, reason, status, created_at FROM memory_proposals WHERE status='pending' ORDER BY created_at DESC")
    .all() as unknown as ProposalRow[];
}

function parseJson<T>(s: unknown, fallback: T): T {
  try { return JSON.parse(String(s ?? '')) as T; } catch { return fallback; }
}

function slugOf(title: string): string {
  return title.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32) || 'memory';
}

function newId(store: Store, title: string, ts: string): string {
  const stamp = ts.slice(0, 10).replace(/-/g, '') || new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const base = 'mem-' + stamp + '-' + slugOf(title);
  let id = base;
  for (let i = 2; store.get(id); i++) id = base + '-' + i;
  return id;
}

interface Payload {
  next?: Record<string, unknown>;
  oldIds?: string[];
  patch?: Record<string, unknown>;
  projectKey?: string;
  memoryId?: string;
  title?: string;
  summary?: string;
  mutability?: string;
  proposed?: Record<string, unknown>;
  [k: string]: unknown;
}

function kindOf(v: unknown, fallback: MemoryKind = 'fact'): MemoryKind {
  return typeof v === 'string' && isMemoryKind(v) ? v : fallback;
}

function insertRow(store: Store, title: string, summary: string, p: Payload, projectKey: string | null, parentId: string | null, ts: string, scopeOverride?: string): string {
  const scope = String(scopeOverride ?? p.scope ?? 'project');
  const id = newId(store, title, ts);
  const kind = kindOf(p.kind);
  const mut = typeof p.mutability === 'string' && ['rule', 'decision', 'state', 'fact', 'lesson'].includes(p.mutability) ? p.mutability : 'fact';
  const row: MemoryRow = {
    id,
    parent_id: parentId,
    kind,
    scope: scope as MemoryRow['scope'],
    scope_key: scope === 'global' ? null : (projectKey ?? null),
    domains: Array.isArray(p.domains) ? (p.domains as string[]) : [],
    layer: p.layer === 'common' || p.layer === 'environment' || p.layer === 'pool' ? p.layer : 'pool',
    state: 'active',
    title,
    summary: summary.slice(0, 80),
    mutability: mut as MemoryRow['mutability'],
    slot_key: typeof p.slot_key === 'string' && p.slot_key !== '' ? p.slot_key : null,
    observed_at: typeof p.observed_at === 'string' && p.observed_at !== '' ? p.observed_at : ts,
    pinned: 0,
    body_path: null,
    content_hash: null,
    confidence: typeof p.confidence === 'number' && Number.isFinite(p.confidence) ? Math.max(0, Math.min(1, p.confidence)) : 0.85,
    applies: p.applies === 'always' ? 'always' : 'conditional',
    host: 'any',
    created_at: ts,
    updated_at: ts,
    valid_from: null,
    valid_until: null,
  };
  store.insert(row, { actor: 'approval', actorType: 'user' });
  if (typeof p.body === 'string' && p.body.trim() !== '') {
    try { store.insertRev(id, '审批通过：正文', { body: p.body, actor: 'approval', actorType: 'user' }); } catch { /* ignore */ }
  }
  const evs = Array.isArray(p.evidence) ? (p.evidence as Array<{ episodeId?: number; quote?: string }>) : [];
  for (const e of evs) {
    if (!e || !Number.isInteger(Number(e.episodeId)) || Number(e.episodeId) <= 0) continue;
    try { store.insertEvidence(id, Number(e.episodeId), String(e.quote ?? ''), 'quote', ts, { scopeKey: scope === 'global' ? null : projectKey, sessionId: null }); } catch { /* ignore */ }
  }
  return id;
}

export interface ApprovalResult {
  ok: boolean;
  id?: string;
  status?: string;
  op?: string;
  error?: string;
}

export type ProposalEmbedFn = (texts: string[], opts?: { timeoutMs?: number }) => Promise<unknown>;

export interface BackfillVectorOpts {
  embedModel?: string;
  timeoutMs?: number;
  embedWriteTimeoutMs?: number;
}

/** 人工审批落库后补向量（异步；失败只抛出由调用方记录，不影响审批结果）。 */
export async function backfillApprovedVector(store: Store, memoryId: string, embed: ProposalEmbedFn, opts: BackfillVectorOpts = {}): Promise<boolean> {
  const row = store.get(memoryId);
  if (!row) return false;
  let model = typeof opts.embedModel === 'string' && opts.embedModel.trim() !== '' ? opts.embedModel : '';
  if (!model) {
    try {
      const m = store.database.prepare('SELECT model FROM mem_emb LIMIT 1').get() as { model?: string } | undefined;
      if (m && typeof m.model === 'string' && m.model.trim() !== '') model = m.model;
    } catch { /* ignore */ }
  }
  if (!model) model = 'unknown';
  const writeTimeoutMs = typeof opts.timeoutMs === 'number' && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
    ? opts.timeoutMs
    : (typeof opts.embedWriteTimeoutMs === 'number' && Number.isFinite(opts.embedWriteTimeoutMs) && opts.embedWriteTimeoutMs > 0 ? opts.embedWriteTimeoutMs : undefined);
  const raw = await embed([`${row.title}\n${row.summary}`], writeTimeoutMs !== undefined ? { timeoutMs: writeTimeoutMs } : undefined);
  const vec = Array.isArray(raw) && Array.isArray(raw[0]) ? raw[0] : raw;
  if (!Array.isArray(vec) || vec.length === 0 || !vec.every((x) => typeof x === 'number' && Number.isFinite(x))) return false;
  store.insertVector(memoryId, vec as number[], model);
  return true;
}

/** 审批通过：校验 pending + 按 op 落库 + 写 ledger + 置 accepted；可选异步补向量。 */
export function approveProposal(store: Store, proposalId: string, opts: { embed?: ProposalEmbedFn; onEmbedError?: (e: unknown) => void; embedModel?: string; embedTimeoutMs?: number; embedWriteTimeoutMs?: number } = {}): ApprovalResult {
  const row = store.database.prepare("SELECT * FROM memory_proposals WHERE id = ? AND status = 'pending'").get(proposalId) as unknown as ProposalRow | undefined;
  if (!row) return { ok: false, error: 'PROPOSAL_NOT_PENDING' };
  const p = parseJson<Payload>(row.payload_json, {});
  const targets = parseJson<string[]>(row.target_ids, []);
  const ts = nowIso();
  const projectKey = typeof p.projectKey === 'string' && p.projectKey !== ''
    ? p.projectKey
    : (() => { for (const t of targets) { const r = store.get(t); if (r && r.scope_key) return r.scope_key; } return null; })();
  const reason = String(row.reason ?? '用户审批通过');
  let newMemoryId: string | undefined;
  try {
    if (row.op === 'CREATE') {
      const next = (p.next ?? {}) as Record<string, unknown>;
      const title = String(next.title ?? p.title ?? '').trim();
      const summary = String(next.summary ?? p.summary ?? '').trim();
      if (!title || !summary) return { ok: false, error: 'BAD_PAYLOAD_TITLE_SUMMARY' };
      newMemoryId = insertRow(store, title, summary, next, projectKey, null, ts, typeof next.scope === 'string' ? next.scope : undefined);
    } else if (row.op === 'SUPERSEDE') {
      const next = (p.next ?? {}) as Record<string, unknown>;
      const oldIds = Array.isArray(p.oldIds) ? p.oldIds.map(String) : targets;
      if (oldIds.length === 0) return { ok: false, error: 'BAD_PAYLOAD_OLDIDS' };
      const olds = oldIds.map((id) => store.get(id)).filter((r): r is MemoryRow => !!r);
      if (olds.length !== oldIds.length) return { ok: false, error: 'OLD_MISSING' };
      const title = String(next.title ?? p.title ?? '').trim();
      const summary = String(next.summary ?? p.summary ?? '').trim();
      if (!title || !summary) return { ok: false, error: 'BAD_PAYLOAD_TITLE_SUMMARY' };
      const parentId = olds.find((r) => r.parent_id)?.parent_id ?? null;
      newMemoryId = insertRow(store, title, summary, next, projectKey, parentId, ts, typeof next.scope === 'string' ? next.scope : undefined);
      for (const oldId of oldIds) {
        store.updateState(oldId, 'superseded', reason);
        store.appendEdge(newMemoryId, oldId, 'supersedes', reason);
      }
    } else if (row.op === 'UPDATE_REV') {
      const targetId = targets[0];
      if (!targetId || !store.get(targetId)) return { ok: false, error: 'TARGET_MISSING' };
      const patch = (p.patch ?? {}) as Record<string, unknown>;
      const allowed: Record<string, unknown> = {};
      for (const k of ['title', 'summary', 'kind', 'scope', 'scope_key', 'domains', 'layer', 'applies', 'host', 'confidence', 'mutability', 'slot_key', 'observed_at', 'pinned']) {
        if (k in patch) allowed[k] = patch[k];
      }
      if (Object.keys(allowed).length > 0) store.updateMeta(targetId, allowed as never, reason);
      newMemoryId = targetId;
    } else if (row.op === 'PROMOTE_GLOBAL') {
      const proposed = (p.proposed ?? {}) as Record<string, unknown>;
      const title = String(proposed.title ?? p.title ?? '').trim();
      const summary = String(proposed.summary ?? p.summary ?? '').trim();
      if (!title || !summary) return { ok: false, error: 'BAD_PROMOTE_PAYLOAD' };
      newMemoryId = insertRow(store, title, summary, { ...proposed, scope: 'global', slot_key: null, layer: 'pool', kind: 'fact' }, null, null, ts, 'global');
      const src = typeof p.memoryId === 'string' ? p.memoryId : targets[0];
      if (src && store.get(src)) store.appendEdge(newMemoryId, src, 'derived_from', 'PROMOTE_GLOBAL 审批通过');
    } else if (row.op === 'APPEND_EVIDENCE') {
      const targetId = targets[0];
      const episodeId = Number(p.episodeId);
      const quote = String(p.quote ?? '');
      if (!targetId || !store.get(targetId) || !Number.isInteger(episodeId) || !quote) return { ok: false, error: 'BAD_EVIDENCE_PAYLOAD' };
      store.insertEvidence(targetId, episodeId, quote, 'quote', ts, { scopeKey: projectKey, sessionId: null });
      newMemoryId = targetId;
    } else {
      return { ok: false, error: 'UNSUPPORTED_OP:' + row.op };
    }
    const r = store.database.prepare("UPDATE memory_proposals SET status = 'accepted' WHERE id = ? AND status = 'pending'").run(proposalId) as { changes?: number | bigint } | undefined;
    if (Number(r?.changes ?? 0) !== 1) return { ok: false, error: 'STATUS_RACE' };
    try { store.appendLedger({ ev: 'proposal', ts, id: proposalId, action: 'accepted', op: row.op, memoryId: newMemoryId } as never); } catch { /* ignore */ }
    // 人工审批入库的 CREATE/SUPERSEDE/UPDATE_REV/PROMOTE_GLOBAL 同样异步补 mem_emb；失败不回滚审批。
    if (newMemoryId && typeof opts.embed === 'function') {
      void backfillApprovedVector(store, newMemoryId, opts.embed, {
        embedModel: opts.embedModel,
        timeoutMs: opts.embedTimeoutMs,
        embedWriteTimeoutMs: opts.embedWriteTimeoutMs,
      }).catch((e) => { try { opts.onEmbedError?.(e); } catch { /* ignore */ } });
    }
    return { ok: true, id: newMemoryId, status: 'accepted', op: row.op };
  } catch (e) {
    return { ok: false, error: String((e as Error)?.message ?? e).slice(0, 200) };
  }
}

/** 审批拒绝：只改 status='rejected'，不动记忆。 */
export function rejectProposal(store: Store, proposalId: string): ApprovalResult {
  const row = store.database.prepare("SELECT id, op FROM memory_proposals WHERE id = ? AND status = 'pending'").get(proposalId) as { id?: string; op?: string } | undefined;
  if (!row) return { ok: false, error: 'PROPOSAL_NOT_PENDING' };
  const r = store.database.prepare("UPDATE memory_proposals SET status = 'rejected' WHERE id = ? AND status = 'pending'").run(proposalId) as { changes?: number | bigint } | undefined;
  if (Number(r?.changes ?? 0) !== 1) return { ok: false, error: 'STATUS_RACE' };
  try { store.appendLedger({ ev: 'proposal', ts: nowIso(), id: proposalId, action: 'rejected', op: row.op } as never); } catch { /* ignore */ }
  return { ok: true, status: 'rejected', op: row.op };
}

/** 自包含极简审批页（零依赖）；按钮调用同源 POST。 */
export function renderProposalsHtml(rows: readonly ProposalRow[]): string {
  const esc = (s: unknown): string => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string));
  const items = rows.map((r) => {
    const p = parseJson<Payload>(r.payload_json, {});
    const next = (p.next ?? p.proposed ?? {}) as Record<string, unknown>;
    const scope = String(next.scope ?? (r.op === 'PROMOTE_GLOBAL' ? 'global' : 'project'));
    const mut = String(next.mutability ?? p.mutability ?? '');
    const title = String(next.title ?? p.title ?? '');
    const summary = String(next.summary ?? p.summary ?? '');
    return `<div class="card" data-id="${esc(r.id)}">
  <div class="row"><span class="op op-${esc(r.op)}">${esc(r.op)}</span><code>${esc(r.id)}</code><span class="meta">${esc(scope)}${mut ? ' · ' + esc(mut) : ''}</span></div>
  <div class="title">${esc(title || '(无标题)')}</div>
  ${summary ? `<div class="sum">${esc(summary)}</div>` : ''}
  <div class="reason">${esc(r.reason ?? '')}</div>
  <details><summary>payload</summary><pre>${esc(JSON.stringify(p, null, 2))}</pre></details>
  <div class="actions"><button class="ok" onclick="act('${esc(r.id)}','approve')">通过</button><button class="no" onclick="act('${esc(r.id)}','reject')">拒绝</button></div>
</div>`;
  }).join('\n');
  return `<!doctype html><html lang="zh"><head><meta charset="utf-8"><title>记忆待审提案</title>
<style>
body{font:14px/1.6 system-ui,"Microsoft YaHei",sans-serif;background:#f7f5f2;color:#1f2328;margin:0;padding:24px}
h1{font-size:20px;margin:0 0 4px}.hint{color:#6b7280;font-size:12px;margin-bottom:16px}
.card{background:#fff;border:1px solid #e3ddd5;border-left:5px solid #d97706;border-radius:10px;padding:14px 16px;margin:0 0 12px;box-shadow:0 2px 8px rgba(0,0,0,.04)}
.row{display:flex;align-items:center;gap:8px;flex-wrap:wrap}.op{font-weight:700;font-size:12px;padding:2px 8px;border-radius:999px;background:#fef3c7;color:#92400e}
.op-SUPERSEDE{background:#fee2e2;color:#991b1b}.op-PROMOTE_GLOBAL{background:#dbeafe;color:#1e40af}.op-UPDATE_REV{background:#ede9fe;color:#5b21b6}
code{font-size:12px;color:#6b7280}.meta{margin-left:auto;font-size:12px;color:#6b7280}
.title{font-weight:600;margin-top:8px}.sum{color:#374151;margin-top:2px}.reason{color:#6b7280;font-size:12px;margin-top:6px}
details{margin-top:8px;font-size:12px}pre{background:#f3f4f6;padding:8px;border-radius:6px;overflow:auto;max-height:220px}
.actions{display:flex;gap:8px;margin-top:10px}button{cursor:pointer;border:0;border-radius:7px;padding:6px 16px;font:600 13px system-ui;color:#fff}
button.ok{background:#15803d}button.no{background:#b91c1c}button:disabled{opacity:.5;cursor:wait}
.empty{background:#fff;border:1px dashed #d1d5db;border-radius:10px;padding:32px;text-align:center;color:#6b7280}
#msg{position:fixed;right:18px;bottom:18px;background:#111827;color:#fff;padding:8px 14px;border-radius:8px;display:none;font-size:13px}
</style></head><body>
<h1>记忆待审提案</h1><div class="hint">仅本机 127.0.0.1；通过才落库并写账本，拒绝只改状态；不会向主会话注入提示。</div>
${rows.length ? items : '<div class="empty">当前没有待审提案</div>'}
<div id="msg"></div>
<script>
async function act(id,action){
  const card=document.querySelector('.card[data-id="'+CSS.escape(id)+'"]');
  if(card) card.querySelectorAll('button').forEach(b=>b.disabled=true);
  try{
    const r=await fetch('/proposals/'+encodeURIComponent(id)+'/'+action,{method:'POST',headers:{'content-type':'application/json','x-chimera-client':'1'}});
    const j=await r.json();
    const msg=document.getElementById('msg');msg.style.display='block';
    msg.textContent=j.ok?('已'+(action==='approve'?'通过':'拒绝')+'：'+id):('失败：'+(j.error||'unknown'));
    if(j.ok){ if(card) card.remove(); if(!document.querySelector('.card')) location.reload(); }
  }catch(e){ alert('请求失败：'+e); if(card) card.querySelectorAll('button').forEach(b=>b.disabled=false); }
}
</script></body></html>`;
}
