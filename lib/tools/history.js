/**
 * src/tools/history.js -- Host 工具 memory_history（只读时间线 / 轻量审计）。
 *
 * 用途：
 *   - 看一条记忆的 rev 历史（mem_rev：ts/why/actor），证据行，supersedes 边，以及账本事件；
 *   - 被 memory_inspect / memory_history 读过即写 memory_feedback(signal='inspected')（A_inspect）。
 *
 * 只读，不修改任何记忆/账本；不往主会话发消息。
 */
const DEPS_KEY = '__chimeraMemoryHistoryDeps';
const REG_CTX_KEY = '__chimeraMemoryHistoryRegisteredCtxs';

function registeredCtxs() {
  const cur = globalThis[REG_CTX_KEY];
  if (cur instanceof WeakSet) return cur;
  const set = new WeakSet();
  globalThis[REG_CTX_KEY] = set;
  return set;
}
function isCtxObject(ctx) {
  return ctx !== null && (typeof ctx === 'object' || typeof ctx === 'function');
}
function asInt(v, fallback) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.trunc(n) : fallback;
}
function str(v) {
  return v === null || v === undefined ? '' : String(v);
}

export function executeHistory(deps, args, exec) {
  const store = deps && typeof deps.getStore === 'function' ? deps.getStore() : null;
  if (!store) throw new Error('记忆库未就绪');
  const input = args && typeof args === 'object' ? args : {};
  const id = str(input.memoryId ?? input.id).trim();
  if (!id) throw new Error('memory_history: 需要 memoryId');
  const row = store.get(id);
  if (!row) return { ok: false, memory_id: id, error: 'memory 不存在: ' + id };
  const limit = Math.max(1, Math.min(100, asInt(input.limit, 30)));
  const revs = store.revs(id).map((r) => ({
    rev: asInt(r.rev, 0),
    ts: str(r.ts),
    why: str(r.why),
    actor: str(r.actor),
    actor_type: str(r.actor_type),
  }));
  const evidence = store.database
    .prepare('SELECT episode_id, kind, quote, ts FROM memory_evidence WHERE memory_id = ? ORDER BY ts ASC LIMIT ?')
    .all(id, limit)
    .map((r) => ({ episode_id: asInt(r.episode_id, 0), kind: str(r.kind), quote: str(r.quote), ts: str(r.ts) }));
  const edges = store.database
    .prepare('SELECT src, dst, rel, note, valid_from, valid_until FROM mem_edge WHERE src = ? OR dst = ? ORDER BY rel ASC LIMIT ?')
    .all(id, id, limit)
    .map((r) => ({ src: str(r.src), dst: str(r.dst), rel: str(r.rel), note: str(r.note) }));
  let events = [];
  try {
    events = store.readLedger()
      .filter((e) => {
        const x = e;
        return x.id === id || x.src === id || x.dst === id;
      })
      .slice(-limit)
      .map((e) => ({ ev: str(e.ev), ts: str(e.ts), id: str(e.id), from: str(e.from), to: str(e.to), why: str(e.why), reason: str(e.reason) }));
  } catch { /* ledger 读取失败不拖垮历史 */ }

  // A_inspect：读历史同样是明确关注该记忆 → 记 inspected（不写 injected）。
  try {
    const s = exec && exec.agent && exec.agent.session;
    const sid = s ? String(s.id || s.sessionId || '') || null : null;
    store.database
      .prepare('INSERT INTO memory_feedback(trace_id, session_id, memory_id, signal, detail, created_at) VALUES (?,?,?,?,?,?)')
      .run(null, sid, id, 'inspected', JSON.stringify({ tool: 'memory_history', revs: revs.length, events: events.length }), new Date().toISOString());
  } catch { /* fail-open */ }

  return {
    ok: true,
    memory_id: id,
    title: str(row.title),
    summary: str(row.summary),
    kind: str(row.kind),
    mutability: str(row.mutability),
    slot_key: str(row.slot_key),
    state: str(row.state),
    layer: str(row.layer),
    scope: str(row.scope),
    scope_key: str(row.scope_key),
    observed_at: str(row.observed_at),
    updated_at: str(row.updated_at),
    rev_count: revs.length,
    revs: revs.slice(-limit),
    evidence,
    edges,
    events,
  };
}

function renderSummary(r) {
  if (!r || r.ok !== true) return 'memory_history 读取失败：' + (r && r.error ? r.error : '未知错误');
  return `memory_history ${r.memory_id}：state=${r.state}，rev ${r.rev_count} 条，证据 ${r.evidence.length} 条，账本事件 ${r.events.length} 条`;
}

export function registerHistoryTool(ctx, deps) {
  globalThis[DEPS_KEY] = deps;
  const registered = registeredCtxs();
  if (isCtxObject(ctx) && registered.has(ctx)) return;
  const definition = {
    name: 'memory_history',
    description:
      'Read-only history for one memory: revisions (mem_rev), evidence rows, supersedes/contradicts edges, and ledger events. ' +
      'Use when you need to verify whether an old fact was superseded or how a memory evolved. No writes to memories; records an inspected signal only.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        memoryId: { type: 'string', description: 'Exact memory id (mem-YYYYMMDD-slug).' },
        limit: { type: 'integer', description: 'Max rows per section; 1-100, default 30.' },
      },
      required: ['memoryId'],
    },
    // 宿主硬要求：工具必须声明 output { schema, render }；字段必须与 execute 返回一致。
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['ok', 'memory_id'],
        properties: {
          ok: { type: 'boolean' },
          memory_id: { type: 'string' },
          error: { type: 'string' },
          title: { type: 'string' },
          summary: { type: 'string' },
          kind: { type: 'string' },
          mutability: { type: 'string' },
          slot_key: { type: 'string' },
          state: { type: 'string' },
          layer: { type: 'string' },
          scope: { type: 'string' },
          scope_key: { type: 'string' },
          observed_at: { type: 'string' },
          updated_at: { type: 'string' },
          rev_count: { type: 'integer' },
          revs: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                rev: { type: 'integer' }, ts: { type: 'string' }, why: { type: 'string' },
                actor: { type: 'string' }, actor_type: { type: 'string' },
              },
            },
          },
          evidence: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: { episode_id: { type: 'integer' }, kind: { type: 'string' }, quote: { type: 'string' }, ts: { type: 'string' } },
            },
          },
          edges: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: { src: { type: 'string' }, dst: { type: 'string' }, rel: { type: 'string' }, note: { type: 'string' } },
            },
          },
          events: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: { ev: { type: 'string' }, ts: { type: 'string' }, id: { type: 'string' }, from: { type: 'string' }, to: { type: 'string' }, why: { type: 'string' }, reason: { type: 'string' } },
            },
          },
        },
      },
      render: (_args, result) => [{ type: 'text', text: renderSummary(result) }],
    },
    execute: (args, exec) => executeHistory(globalThis[DEPS_KEY], args, exec),
  };
  try {
    ctx.tools.register(definition);
    if (isCtxObject(ctx)) registered.add(ctx);
    deps.diag && deps.diag('tool-register', { ok: true, name: 'memory_history' });
  } catch (e) {
    deps.diag && deps.diag('tool-register', { ok: false, name: 'memory_history', msg: String(e && e.message ? e.message : e).slice(0, 200) });
  }
}
