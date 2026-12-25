/**
 * src/tools/inspect.js -- Host 工具 memory_inspect（按需展开，**只读**）
 *
 * 定位（lead 2026-11-21 架构）：
 *   写路径是「每轮召回 topK → reconcile → apply」；读路径是「先给模型一张短索引
 *   （标题/摘要），需要细节时再调 memory_inspect 按需展开」。
 *   所以这个工具是读路径的第二段：默认只给「记忆正文 + 证据引文」，**绝不顺带
 *   把整段 episode 原文塞进上下文**（那会让一次 inspect 变成一次全量转录）。
 *
 * API 形状（对齐现状，不引宿主 DSL）：
 *   memory_inspect({ memoryId?, episodeId?, limit? })
 *     - memoryId  ：精确 id（mem-YYYYMMDD-slug）→ 正文 + 证据引文（quote）+ 证据元数据
 *     - episodeId ：精确 episode id → 该条原文，硬上限 12000 字并带截断标记；
 *                   只在显式传 episodeId 时才走这条路（episodeId 优先于 memoryId）
 *     - limit     ：证据/反查条数上限，默认 20，夹在 1..100
 *
 * 硬约束（评审 guardrail c）：
 *   1. 只读：只做 SELECT / 读正文文件，不写库、不写账本、不补证据、不改 state；
 *   2. 默认不吐整段 episode：证据只给 quote（单条再夹 600 字）+ episode 元数据
 *      （id/turn/role/ts/session_id），正文里没有任何 episode 原文；
 *   3. episode 原文有硬 char cap（EPISODE_CHAR_CAP=12000）+ 截断标记，且标记也算在
 *      cap 里，返回文本永远不会超过 cap；
 *   4. 不往主会话写任何消息：工具只返回结构化结果，render 只给一行摘要，
 *      正文/episode 原文都留在工具结果里，不打印进聊天。
 *
 * 失败语义：库没就绪 / 两个 id 都没传 → throw（宿主会显示为工具错误）；
 *           单个 id 查不到 → 返回 { ok:false, mode, error }，不抛（模型可以改用别的 id）。
 */
import { readBodyTextFor } from '../core/store.ts';

const DEPS_KEY = '__chimeraMemoryInspectDeps';
/**
 * 已注册本工具的 ctx 身份集合——按 ctx 身份，不是「进程级注册过一次」的布尔。
 * 实机 bug（2026-11-27）：宿主配置热重载会创建**新的 ctx** 重新 apply 插件，旧守卫
 * 直接 return，新 ctx 拿不到任何工具（plugin-boot.jsonl 热重载装配没有 tool-register 记录）。
 * WeakSet 保证「同一个 ctx 只注册一次」，ctx 被回收后也不残留引用。
 */
const REG_CTX_KEY = '__chimeraMemoryInspectRegisteredCtxs';

/** 取（或惰性建）已注册的 ctx 集合。 */
function registeredCtxs() {
  const cur = globalThis[REG_CTX_KEY];
  if (cur instanceof WeakSet) return cur;
  const set = new WeakSet();
  globalThis[REG_CTX_KEY] = set;
  return set;
}

/** 能当 WeakSet 键的 ctx（宿主 ctx 一定是对象；这里只防手写调用传 null/原始值）。 */
function isCtxObject(ctx) {
  return ctx !== null && (typeof ctx === 'object' || typeof ctx === 'function');
}

/** episode 原文硬上限（字符，不是字节）。截断标记也计入，保证返回长度 <= cap。 */
export const EPISODE_CHAR_CAP = 12000;
/** 记忆正文保险上限：正常正文（六节）远小于它；只防病态大文件撑爆上下文。 */
export const BODY_CHAR_CAP = 20000;
/** 单条证据引文上限；证据是「原话」，超长时用省略号而不是整段。 */
export const QUOTE_CHAR_CAP = 600;
export const DEFAULT_LIMIT = 20;
export const MAX_LIMIT = 100;

/** limit 参数：非法/缺省 → 默认值；夹在 1..MAX_LIMIT。 */
function clampLimit(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n)) return DEFAULT_LIMIT;
  const int = Math.trunc(n);
  if (int < 1) return 1;
  if (int > MAX_LIMIT) return MAX_LIMIT;
  return int;
}

/**
 * 按字符硬截断，并把截断标记算进 cap。
 * @returns {{text: string, truncated: boolean}}
 */
function capText(text, cap, label) {
  const total = text.length;
  if (total <= cap) return { text, truncated: false };
  const marker = `\n\n…[${label}已截断：原文 ${total} 字，仅显示前 ${cap} 字]`;
  const head = text.slice(0, Math.max(0, cap - marker.length));
  return { text: head + marker, truncated: true };
}

function asInteger(value) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.trunc(n) : 0;
}

function asString(value) {
  return value === null || value === undefined ? '' : String(value);
}

/** 证据引文：单条只留 quote，超长夹断。 */
function capQuote(quote) {
  const text = asString(quote);
  if (text.length <= QUOTE_CHAR_CAP) return text;
  return text.slice(0, QUOTE_CHAR_CAP) + '…';
}

/**
 * 记忆模式：正文 + 证据引文（不含 episode 原文）。
 * @param {import('../core/store.ts').Store} store
 */
function inspectMemory(store, memoryId, limit) {
  const row = store.get(memoryId);
  if (!row) return { ok: false, mode: 'memory', error: `记忆不存在: ${memoryId}` };

  let body = '';
  try {
    body = asString(readBodyTextFor(row, store.memoryRoot));
  } catch {
    // 正文文件读失败（权限/损坏）不算致命：元数据 + 证据仍然可读。
    body = '';
  }
  const cappedBody = capText(body, BODY_CHAR_CAP, '正文');

  // 证据只取引文 + 定位元数据；LEFT JOIN 保证即使 episode 丢了也能看到证据行。
  const evidenceRows = store.database
    .prepare(
      `SELECT e.episode_id AS episode_id, e.kind AS kind, e.ts AS ts, e.quote AS quote,
              ep.turn AS turn, ep.role AS role, ep.session_id AS session_id
         FROM memory_evidence e
         LEFT JOIN episodes ep ON ep.id = e.episode_id
        WHERE e.memory_id = ?
        ORDER BY e.ts ASC, e.episode_id ASC, e.kind ASC
        LIMIT ?`,
    )
    .all(memoryId, limit);
  const evidence = evidenceRows.map((r) => ({
    episode_id: asInteger(r.episode_id),
    kind: asString(r.kind),
    ts: asString(r.ts),
    quote: capQuote(r.quote),
    turn: asInteger(r.turn),
    role: asString(r.role),
    session_id: asString(r.session_id),
  }));

  const totalRow = store.database
    .prepare('SELECT COUNT(*) AS c FROM memory_evidence WHERE memory_id = ?')
    .get(memoryId);
  const evidenceTotal = Math.max(0, asInteger(totalRow && totalRow.c));

  return {
    ok: true,
    mode: 'memory',
    memory_id: row.id,
    title: row.title,
    summary: row.summary,
    kind: row.kind,
    scope: row.scope,
    layer: row.layer,
    state: row.state,
    confidence: Number.isFinite(row.confidence) ? row.confidence : 1,
    parent_id: row.parent_id ?? '',
    domains: Array.isArray(row.domains) ? row.domains.map(String) : [],
    created_at: asString(row.created_at),
    updated_at: asString(row.updated_at),
    body: cappedBody.text,
    body_chars: body.length,
    body_truncated: cappedBody.truncated,
    evidence,
    evidence_total: evidenceTotal,
    evidence_truncated: evidence.length < evidenceTotal,
  };
}

/**
 * episode 模式：只在显式传 episodeId 时走这里。硬 cap + 截断标记。
 * 另外反查「哪些记忆引用了这条 episode」，方便从原文跳回记忆。
 */
function inspectEpisode(store, episodeId, limit) {
  const ep = store.database
    .prepare('SELECT id, session_id, turn, ts, role, kind, text, tool_name FROM episodes WHERE id = ?')
    .get(episodeId);
  if (!ep) return { ok: false, mode: 'episode', error: `episode 不存在: ${episodeId}` };

  const text = asString(ep.text);
  const capped = capText(text, EPISODE_CHAR_CAP, '原文');

  const linkedRows = store.database
    .prepare(
      `SELECT memory_id AS memory_id, kind AS kind, quote AS quote
         FROM memory_evidence
        WHERE episode_id = ?
        ORDER BY memory_id ASC, kind ASC
        LIMIT ?`,
    )
    .all(episodeId, limit);
  const linked = linkedRows.map((r) => ({
    memory_id: asString(r.memory_id),
    kind: asString(r.kind),
    quote: capQuote(r.quote),
  }));

  return {
    ok: true,
    mode: 'episode',
    episode_id: asInteger(ep.id),
    session_id: asString(ep.session_id),
    turn: asInteger(ep.turn),
    role: asString(ep.role),
    kind: asString(ep.kind),
    ts: asString(ep.ts),
    tool_name: asString(ep.tool_name),
    text: capped.text,
    text_chars: text.length,
    truncated: capped.truncated,
    linked_memories: linked,
  };
}

function inspectedSessionId(exec) {
  const s = exec && exec.agent && exec.agent.session;
  return String((s && (s.id || s.sessionId)) || '') || null;
}

/** A_inspect：memory_inspect 成功读取即记 inspected（极强正例；绝不写 injected 当标签）。 */
function recordInspected(store, result, exec) {
  try {
    if (!result || result.ok !== true) return;
    const ids = result.mode === 'episode'
      ? (result.linked_memories || []).map((x) => x.memory_id)
      : [result.memory_id];
    const sid = inspectedSessionId(exec);
    const now = new Date().toISOString();
    const ins = store.database.prepare(
      'INSERT INTO memory_feedback(trace_id, session_id, memory_id, signal, detail, created_at) VALUES (?,?,?,?,?,?)',
    );
    for (const id of new Set(ids.filter((x) => typeof x === 'string' && x !== ''))) {
      ins.run(null, sid, id, 'inspected', JSON.stringify({ tool: 'memory_inspect', mode: result.mode }), now);
    }
  } catch { /* fail-open：记账失败不影响读取 */ }
}

/**
 * 工具执行体。args 里 episodeId 优先（"显式 episodeId 才返回原文"）。
 * @param {{getStore: () => import('../core/store.ts').Store, diag?: Function}} deps
 */
export function executeInspect(deps, args, exec) {
  const store = deps && typeof deps.getStore === 'function' ? deps.getStore() : null;
  if (!store) throw new Error('记忆库未就绪');
  const input = args && typeof args === 'object' ? args : {};
  const limit = clampLimit(input.limit);
  const memoryId = typeof input.memoryId === 'string' ? input.memoryId.trim() : '';
  const episodeId = asInteger(input.episodeId);
  let result;
  if (episodeId > 0) result = inspectEpisode(store, episodeId, limit);
  else if (memoryId) result = inspectMemory(store, memoryId, limit);
  else throw new Error('memory_inspect: 需要 memoryId 或 episodeId 之一');
  recordInspected(store, result, exec);
  return result;
}

/** 工具结果摘要：只给一行，正文/原文不打印进聊天（no main-chat output）。 */
function renderSummary(result) {
  if (!result || result.ok !== true) {
    const why = result && result.error ? String(result.error) : '未知错误';
    return `memory_inspect 读取失败：${why}`;
  }
  if (result.mode === 'episode') {
    const cut = result.truncated ? '（已截断）' : '';
    return `已读 episode #${result.episode_id}（${result.role}/${result.kind}，${result.text_chars} 字${cut}），引用它的记忆 ${result.linked_memories.length} 条`;
  }
  const total = result.evidence_total;
  const shown = result.evidence.length;
  const cut = result.evidence_truncated ? '，已截断' : '';
  return `已展开 ${result.memory_id}：正文 ${result.body_chars} 字，证据 ${total} 条（本次返回 ${shown}${cut}）`;
}

/** 每次 apply 更新 deps（store 被 self-heal 换掉后仍拿活的）；同一个 ctx 只注册一次，
 *  ctx 变了（宿主热重载）就为新 ctx 重新注册。 */
export function registerInspectTool(ctx, deps) {
  globalThis[DEPS_KEY] = deps;
  const registered = registeredCtxs();
  if (isCtxObject(ctx) && registered.has(ctx)) return;

  const evidenceSchema = {
    type: 'object',
    additionalProperties: false,
    required: ['episode_id', 'kind', 'ts', 'quote'],
    properties: {
      episode_id: { type: 'integer', description: 'Episode id quoted by this evidence.' },
      kind: { type: 'string', description: 'Evidence kind: quote|decision|change|source.' },
      ts: { type: 'string' },
      quote: { type: 'string', description: 'The original quote; long quotes are clipped at 600 chars.' },
      turn: { type: 'integer', description: 'Episode turn; 0 when unknown.' },
      role: { type: 'string', description: 'Episode role: user|assistant|tool|system.' },
      session_id: { type: 'string' },
    },
  };
  const linkedMemorySchema = {
    type: 'object',
    additionalProperties: false,
    required: ['memory_id', 'kind', 'quote'],
    properties: {
      memory_id: { type: 'string' },
      kind: { type: 'string' },
      quote: { type: 'string' },
    },
  };

  const definition = {
    name: 'memory_inspect',
    description:
      'Read-only on-demand expansion for the memory index. Default (memoryId) returns one memory body plus its evidence quotes and episode pointers — never full episode text. ' +
      'Pass episodeId only when you need the original turn: it returns that episode text capped at 12000 characters with a truncation marker. ' +
      'No writes, no messages; limit bounds evidence/linked rows (1-100, default 20).',
    // 宿主只接受根上的 required: string[]，属性级 required 非法（见 remember.js 的实机踩坑）。
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        memoryId: {
          type: 'string',
          description: 'Exact memory id (mem-YYYYMMDD-slug) to expand: body + evidence quotes only.',
        },
        episodeId: {
          type: 'integer',
          description: 'Exact episode id to read (takes precedence over memoryId). Text is capped at 12000 chars with a truncation marker.',
        },
        limit: {
          type: 'integer',
          description: 'Max evidence rows (memory mode) or linked memories (episode mode); 1-100, default 20.',
        },
      },
    },
    // output.schema 必须用宿主受限 JSON Schema 子集：type 单个字符串、可空用 oneOf、
    // additionalProperties:false 时 execute 返回的每个字段都必须在这里声明。
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['ok', 'mode'],
        properties: {
          ok: { type: 'boolean' },
          mode: { type: 'string', enum: ['memory', 'episode'] },
          error: { type: 'string', description: 'Present only when ok=false.' },
          // ---- memory 模式 ----
          memory_id: { type: 'string' },
          title: { type: 'string' },
          summary: { type: 'string' },
          kind: { type: 'string' },
          scope: { type: 'string' },
          layer: { type: 'string' },
          state: { type: 'string' },
          confidence: { type: 'number' },
          parent_id: { type: 'string', description: 'Empty string when the memory has no parent.' },
          domains: { type: 'array', items: { type: 'string' } },
          created_at: { type: 'string' },
          updated_at: { type: 'string' },
          body: { type: 'string', description: 'Memory body (frontmatter stripped); capped at 20000 chars.' },
          body_chars: { type: 'integer' },
          body_truncated: { type: 'boolean' },
          evidence: { type: 'array', items: evidenceSchema },
          evidence_total: { type: 'integer' },
          evidence_truncated: { type: 'boolean' },
          // ---- episode 模式 ----
          episode_id: { type: 'integer' },
          session_id: { type: 'string' },
          turn: { type: 'integer' },
          role: { type: 'string' },
          ts: { type: 'string' },
          tool_name: { type: 'string' },
          text: { type: 'string', description: 'Episode text, hard-capped at 12000 chars including the truncation marker.' },
          text_chars: { type: 'integer', description: 'Full original length before capping.' },
          truncated: { type: 'boolean' },
          linked_memories: { type: 'array', items: linkedMemorySchema },
        },
      },
      render: (_args, result) => [{ type: 'text', text: renderSummary(result) }],
    },
    execute: (args, exec) => executeInspect(globalThis[DEPS_KEY], args, exec),
  };

  try {
    ctx.tools.register(definition);
    if (isCtxObject(ctx)) registered.add(ctx);
    deps.diag && deps.diag('tool-register', { ok: true, name: 'memory_inspect' });
  } catch (e) {
    deps.diag && deps.diag('tool-register', { ok: false, name: 'memory_inspect', msg: String(e && e.message ? e.message : e).slice(0, 200) });
  }
}
