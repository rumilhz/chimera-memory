/**
 * src/tools/remember.js -- Host 工具 remember（显式沉淀）。
 *
 * API：ctx.tools.register(definition)。不依赖 @deepseek-ai/dsh-tools 的 defineTool
 * （它只是类型/默认值包装；这里传同形状对象，避免 file:// 插件的裸包解析问题）。
 *
 * 设计：
 * - 默认 scope=project，挂到当前项目根下面；global 必须显式传；
 * - 写入走 Store.insert + insertRev（append-only revision、ledger、FTS）；
 * - 有 id 就更新元数据 + 新 revision，不覆盖旧正文；
 * - 尽量补一条 GLM 向量；失败不影响落库。
 * - 工具定义**按 ctx 身份**注册：同一个 ctx 只注册一次；宿主热重载新建 ctx 时必须为新 ctx
 *   重新注册（否则新 ctx 拿不到任何工具）。每次 apply 只更新 deps（旧 ctx dispose 后新 deps 仍生效）。
 */
import { nowIso } from '../core/store.ts';
import { composeIndexText } from '../core/store.ts';
import { ensureWorkspaceProject, resolveProject } from '../project/registry.ts';

const DEPS_KEY = '__chimeraMemoryToolDeps';
/**
 * 已注册本工具的 ctx 身份集合——按 ctx 身份，不是「进程级注册过一次」的布尔。
 * 实机 bug（2026-11-27）：宿主配置热重载会创建**新的 ctx** 重新 apply 插件，旧守卫
 * 直接 return，新 ctx 拿不到任何工具（plugin-boot.jsonl 热重载装配没有 tool-register 记录）。
 * WeakSet 保证「同一个 ctx 只注册一次」，ctx 被回收后也不残留引用。
 */
const REG_CTX_KEY = '__chimeraMemoryRememberRegisteredCtxs';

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
const KINDS = ['constraint', 'fact', 'preference', 'procedure', 'warning', 'decision', 'requirement', 'project', 'env'];
const LAYERS = ['pool', 'common', 'environment'];

function slug(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40) || 'memory';
}

function sessionOf(exec) {
  const session = exec && exec.agent && exec.agent.session;
  const cwd = (session && session.header && session.header.cwd) || (session && session.cwd) || process.cwd();
  const sessionId = (session && (session.id || session.sessionId)) || 'unknown';
  return { cwd: String(cwd || process.cwd()), sessionId: String(sessionId) };
}

function makeId(store, title) {
  const day = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  let id = `mem-${day}-${slug(title)}`;
  let n = 1;
  while (store.get(id)) id = `mem-${day}-${slug(title)}-${++n}`;
  return id;
}

export async function executeRemember(deps, args, exec) {  const store = deps.getStore();
  if (!store) throw new Error('记忆库未就绪');
  const { cwd, sessionId } = sessionOf(exec);
  const title = String(args.title || '').trim();
  const summary = String(args.summary || '').trim().slice(0, 80);
  if (!title) throw new Error('title 不能为空');
  if (!summary) throw new Error('summary 不能为空（<=80 字）');
  const kind = KINDS.includes(args.kind) ? args.kind : 'fact';
  const layer = LAYERS.includes(args.layer) ? args.layer : 'pool';
  const scope = args.scope === 'global' ? 'global' : 'project';
  const project = scope === 'project' ? (resolveProject(store, sessionId, cwd) || ensureWorkspaceProject(store, cwd)) : null;
  const scopeKey = scope === 'project' ? (project && project.key) || cwd : null;
  const parentId = args.parent_id !== undefined
    ? (args.parent_id === null ? null : String(args.parent_id))
    : (scope === 'project' && project && project.root_memory_id ? project.root_memory_id : null);
  const domains = Array.isArray(args.domains) ? args.domains.map(String).filter(Boolean) : [];
  const why = String(args.why || 'remember：显式沉淀').slice(0, 200);
  const body = String(args.body || '').trim() || `## 结论\n- ${summary}\n\n## 来源\n- 会话：${sessionId}\n`;

  // 更新已有记忆：元数据 + 新 revision，不覆盖旧正文
  const existingId = args.id ? String(args.id) : '';
  if (existingId && store.get(existingId)) {
    const changed = store.updateMeta(existingId, {
      title,
      summary,
      ...(domains.length > 0 ? { domains } : {}),
      ...(parentId !== undefined ? { parent_id: parentId } : {}),
      layer,
      kind,
    }, why, { skipRev: true });
    const rev = store.insertRev(existingId, why, { body });
    const row = store.get(existingId);
    try {
      const client = await deps.getClient();
      if (client && typeof client.embed === 'function') {
        const embedOpts = Number.isFinite(client.embedWriteTimeoutMs) ? { timeoutMs: client.embedWriteTimeoutMs } : undefined;
        const [vec] = await client.embed([composeIndexText(row, body)], embedOpts);
        if (vec) store.insertVector(existingId, vec, client.embedModel || 'unknown');
      }
    } catch (e) {
      deps.diag && deps.diag('remember-embed', { ok: false, msg: String(e && e.message ? e.message : e).slice(0, 160) });
    }
    try {
      const ep = store.database.prepare('SELECT id FROM episodes WHERE session_id=? ORDER BY id DESC LIMIT 1').get(sessionId);
      if (ep && ep.id) store.database.prepare('INSERT OR IGNORE INTO memory_evidence(memory_id,episode_id,quote,kind,ts) VALUES(?,?,?,?,?)').run(existingId, ep.id, summary, 'source', nowIso());
    } catch { /* 证据失败不影响落库 */ }
    return { ok: true, id: existingId, rev, scope: row.scope, layer: row.layer, changed };
  }

  const id = existingId || makeId(store, title);
  const now = nowIso();
  const row = {
    id,
    parent_id: parentId,
    kind,
    scope,
    scope_key: scopeKey,
    domains: domains.length > 0 ? domains : ['project'],
    layer,
    state: 'active',
    title,
    summary,
    body_path: null,
    content_hash: null,
    confidence: 1,
    applies: 'conditional',
    host: 'any',
    created_at: now,
    updated_at: now,
    valid_from: null,
    valid_until: null,
  };
  store.insert(row);
  const rev = store.insertRev(id, why, { body });
  try {
    const client = await deps.getClient();
    if (client && typeof client.embed === 'function') {
      const embedOpts = Number.isFinite(client.embedWriteTimeoutMs) ? { timeoutMs: client.embedWriteTimeoutMs } : undefined;
      const [vec] = await client.embed([composeIndexText(row, body)], embedOpts);
      if (vec) store.insertVector(id, vec, client.embedModel || 'unknown');
    }
  } catch (e) {
    deps.diag && deps.diag('remember-embed', { ok: false, msg: String(e && e.message ? e.message : e).slice(0, 160) });
  }
  try {
    const ep = store.database.prepare('SELECT id FROM episodes WHERE session_id=? ORDER BY id DESC LIMIT 1').get(sessionId);
    if (ep && ep.id) store.database.prepare('INSERT OR IGNORE INTO memory_evidence(memory_id,episode_id,quote,kind,ts) VALUES(?,?,?,?,?)').run(id, ep.id, summary, 'source', nowIso());
  } catch { /* 证据失败不影响落库 */ }
  return { ok: true, id, rev, scope, layer, parent_id: parentId };
}

/** 每次 apply 更新 deps；同一个 ctx 只注册一次，ctx 变了（宿主热重载）就为新 ctx 重新注册。 */
export function registerRememberTool(ctx, deps) {
  globalThis[DEPS_KEY] = deps;
  const registered = registeredCtxs();
  if (isCtxObject(ctx) && registered.has(ctx)) return;
  const definition = {
    name: 'remember',
    description:
      'Save or update a durable memory. Use when the user says remember/记一下, corrects a prior memory, or a decision/install has been verified. ' +
      'Defaults to the current project; pass scope=global only when the fact is cross-project. ' +
      'Body uses six sections: 结论 / 上下文与当时环境 / 我怎么要求的 / 具体怎么判断 / 反例与边界 / 来源与检索线索. Returns id and revision.',
    // 形状必须是【原始 JSON Schema 对象根】—— 对照同 profile 里能正常工作的
    // dsh-ops lib/shells/tool.js：parameters = { type:'object', properties, additionalProperties }。
    //
    // ⚠️ 实机踩坑（2026-11-16）：这里原先写的是 defineTool 的"逐属性 DSL"，
    //    把 required: true 塞进属性里。ctx.tools.register 不做 DSL 归一化，整段原样
    //    发给模型接口，于是每次提问都整轮失败：
    //      Invalid schema for function 'remember':
    //      {"type":"string","required":true,"description":"Short unique title."} is not of type "string"
    //    宿主只承认根上的 required: string[]（见 dsh-tools 的 JsonSchemaNode），
    //    属性级 required 属于非法关键字。必填只能写成根上的数组。
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Existing memory id to update; omit to create a new one.' },
        title: { type: 'string', description: 'Short unique title.' },
        summary: { type: 'string', description: '<=80 characters; what future turns see.' },
        body: { type: 'string', description: 'Full body; keep the six-section structure. Omit for a one-line memory.' },
        kind: { type: 'string', enum: KINDS, description: 'Memory kind. Default fact.' },
        scope: { type: 'string', enum: ['project', 'global'], description: 'Default project; global only when explicitly cross-project.' },
        layer: { type: 'string', enum: LAYERS, description: 'Default pool; common only for every-turn rules; environment for local facts.' },
        domains: { type: 'array', items: { type: 'string' }, description: 'Optional tags.' },
        parent_id: { type: 'string', description: 'Parent memory id; defaults to the current project root.' },
        why: { type: 'string', description: 'One line reason recorded in the ledger.' },
      },
      required: ['title', 'summary'],
      additionalProperties: false,
    },
    // ⚠️ output.schema 也要按宿主的「受限 JSON Schema 子集」写（与 parameters 同一套
    //    assertSupportedJsonSchema）：只认 type/oneOf/properties/required/additionalProperties/
    //    items/enum/const + annotations，type 只能是单个字符串（type: ['string','null'] 会被
    //    宿主在注册时判非法）。且 additionalProperties: false 意味着 execute 的返回值必须
    //    全部声明在 properties 里，否则每个调用都被判「工具输出非法」：
    //      "value.parent_id" is not a declared property (additionalProperties: false)
    //    2026-11-20 实机踩坑：创建路径返回 parent_id、更新路径返回 changed，两者都没声明。
    //    这里补声明：可空用 oneOf 表达（宿主支持 type:"null"），不再退回 undefined。
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['ok', 'id', 'rev', 'scope', 'layer'],
        properties: {
          ok: { type: 'boolean' },
          id: { type: 'string' },
          rev: { type: 'number' },
          scope: { type: 'string' },
          layer: { type: 'string' },
          parent_id: {
            description: 'Parent memory id; null when the memory has no parent (creation path only).',
            oneOf: [{ type: 'null' }, { type: 'string' }],
          },
          changed: {
            description: 'Metadata fields changed by an update; absent on the creation path.',
            type: 'array',
            items: { type: 'string' },
          },
        },
      },
      render: (_args, result) => [{
        type: 'text',
        text: result && result.ok
          ? `已记：${result.id}（${result.scope} / ${result.layer}，rev ${result.rev}）`
          : '保存失败',
      }],
    },
    execute: (args, exec) => executeRemember(globalThis[DEPS_KEY], args, exec),
  };
  try {
    ctx.tools.register(definition);
    if (isCtxObject(ctx)) registered.add(ctx);
    deps.diag && deps.diag('tool-register', { ok: true, name: 'remember' });
  } catch (e) {
    deps.diag && deps.diag('tool-register', { ok: false, name: 'remember', msg: String(e && e.message ? e.message : e).slice(0, 200) });
  }
}
