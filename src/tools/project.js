/**
 * src/tools/project.js -- Host 工具 project_register（声明/绑定项目）。
 *
 * 一个工作区可以有很多项目：这个工具把当前会话绑定到声明的项目；
 * 项目可以有多个 root path（例如分散在多个文件夹的同一项目）。
 * 不按会话建项目；同一项目多个会话共享一个 project_key。
 */
import { bindSession, registerProject, workspaceKey } from '../project/registry.ts';

const DEPS_KEY = '__chimeraMemoryProjectDeps';
/**
 * 已注册本工具的 ctx 身份集合——按 ctx 身份，不是「进程级注册过一次」的布尔。
 * 实机 bug（2026-11-27）：宿主配置热重载会创建**新的 ctx** 重新 apply 插件，旧守卫
 * 直接 return，新 ctx 拿不到任何工具（plugin-boot.jsonl 热重载装配没有 tool-register 记录）。
 * WeakSet 保证「同一个 ctx 只注册一次」，ctx 被回收后也不残留引用。
 */
const REG_CTX_KEY = '__chimeraMemoryProjectRegisteredCtxs';

/** 取（或惰性建）某个 global key 下已注册的 ctx 集合（project_register / project_switch 各一份）。 */
function registeredCtxs(key) {
  const cur = globalThis[key];
  if (cur instanceof WeakSet) return cur;
  const set = new WeakSet();
  globalThis[key] = set;
  return set;
}

/** 能当 WeakSet 键的 ctx（宿主 ctx 一定是对象；这里只防手写调用传 null/原始值）。 */
function isCtxObject(ctx) {
  return ctx !== null && (typeof ctx === 'object' || typeof ctx === 'function');
}
const SWITCH_DEPS_KEY = '__chimeraMemoryProjectSwitchDeps';
/** project_switch 的已注册 ctx 集合（与 project_register 各记各的，互不挤占）。 */
const SWITCH_REG_CTX_KEY = '__chimeraMemoryProjectSwitchRegisteredCtxs';
/** project_list（只读）的 deps / 已注册 ctx 集合。 */
const LIST_DEPS_KEY = '__chimeraMemoryProjectListDeps';
const LIST_REG_CTX_KEY = '__chimeraMemoryProjectListRegisteredCtxs';
/** project_delete（软删）的 deps / ctx 集合。 */
const DELETE_DEPS_KEY = '__chimeraMemoryProjectDeleteDeps';
const DELETE_REG_CTX_KEY = '__chimeraMemoryProjectDeleteRegisteredCtxs';

function sessionOf(exec) {
  const session = exec && exec.agent && exec.agent.session;
  const cwd = (session && session.header && session.header.cwd) || (session && session.cwd) || process.cwd();
  const sessionId = (session && (session.id || session.sessionId)) || 'unknown';
  return { cwd: String(cwd || process.cwd()), sessionId: String(sessionId) };
}

export function executeProjectRegister(deps, args, exec) {
  const store = deps.getStore();
  if (!store) throw new Error('记忆库未就绪');
  const { cwd, sessionId: currentSessionId } = sessionOf(exec);
  // 支持对【历史会话】建项目并绑定（整理"全挂在 workspace 容器下"的旧会话）：
  // 显式 sessionId / sessionIds 优先；都不给才是当前会话。
  const explicit = [];
  if (args.sessionId !== undefined && args.sessionId !== null && String(args.sessionId).trim() !== '') {
    explicit.push(String(args.sessionId).trim());
  }
  if (Array.isArray(args.sessionIds)) {
    for (const s of args.sessionIds) {
      const v = String(s ?? '').trim();
      if (v !== '') explicit.push(v);
    }
  }
  const targets = explicit.length > 0 ? [...new Set(explicit)] : [currentSessionId];
  const sessionId = targets[0];
  const name = String(args.name || '').trim();
  if (!name) throw new Error('name 不能为空');
  const parentKey = args.parent_key !== undefined
    ? (args.parent_key === null ? null : String(args.parent_key))
    : (cwd ? workspaceKey(cwd) : null);
  // 显式传 [] 表示"这个项目不按 cwd 认领"（避免把整个 workspace 抢过去）。
  const rootPaths = Array.isArray(args.root_paths)
    ? args.root_paths.map(String).filter((s) => s.trim() !== '')
    : (cwd ? [cwd] : []);
  const aliases = Array.isArray(args.aliases) ? args.aliases.map(String) : [];
  // 建项目前先记下目标会话原来的容器：绑定后就取不到了，而"迁移旧记忆"要用它。
  const prevRow = store.database
    .prepare('SELECT project_key FROM session_project WHERE session_id = ?')
    .get(sessionId);
  const prevKey = prevRow && typeof prevRow.project_key === 'string' ? prevRow.project_key : '';
  const p = registerProject(store, {
    name,
    ...(args.key ? { key: String(args.key) } : {}),
    parentKey,
    rootPaths,
    aliases,
    ...(args.summary ? { summary: String(args.summary) } : {}),
    sessionId,
    source: 'agent',
  });
  // 其余目标会话逐条绑定（第一条已由 registerProject 绑好）。
  for (const sid of targets.slice(1)) {
    try {
      bindSession(store, sid, p.key, 'agent');
    } catch {
      /* 单条失败不影响已建的项目与已绑的会话 */
    }
  }
  // 可选：把原容器下"证据只属于本会话"的记忆迁到新项目。只改 scope_key，不动内容/证据。
  let moved = 0;
  if (args.moveMemories === true && prevKey !== '' && prevKey !== p.key) {
    try {
      const rows = store.database
        .prepare(
          `SELECT m.id FROM memories m
           WHERE m.scope_key = ? AND m.state = 'active'
             AND EXISTS (SELECT 1 FROM memory_evidence e JOIN episodes ep ON ep.id = e.episode_id
                         WHERE e.memory_id = m.id AND ep.session_id = ?)
             AND (SELECT COUNT(DISTINCT ep2.session_id) FROM memory_evidence e2
                  JOIN episodes ep2 ON ep2.id = e2.episode_id WHERE e2.memory_id = m.id) = 1`,
        )
        .all(prevKey, sessionId);
      const now = new Date().toISOString();
      for (const r of rows) {
        store.database.prepare('UPDATE memories SET scope_key = ?, updated_at = ? WHERE id = ?').run(p.key, now, r.id);
        moved++;
      }
    } catch {
      /* 迁移失败不影响项目已建好、会话已绑定 */
    }
  }
  return {
    ok: true,
    key: p.key,
    name: p.name,
    parent_key: p.parent_key || '',
    root_memory_id: p.root_memory_id || '',
    bound: targets.length,
    moved,
    from_key: prevKey,
  };
}

/** 每次 apply 更新 deps；同一个 ctx 只注册一次，ctx 变了（宿主热重载）就为新 ctx 重新注册。 */
export function registerProjectTool(ctx, deps) {
  globalThis[DEPS_KEY] = deps;
  const registered = registeredCtxs(REG_CTX_KEY);
  if (isCtxObject(ctx) && registered.has(ctx)) return;
  const definition = {
    name: 'project_register',
    description:
      'Declare a project for the current session and bind it. Use when a workspace holds several projects or a project spans folders. ' +
      'Creates the project root (six-section brief) and binds this session; later remember calls default to this project. ' +
      'Same project across sessions shares one key; do not create a project per session.',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Project name, e.g. My App.' },
        key: { type: 'string', description: 'Stable project key; omit for proj:<slug>.' },
        parent_key: { type: 'string', description: 'Workspace container key; defaults to the current cwd.' },
        root_paths: { type: 'array', items: { type: 'string' }, description: 'Project root paths; defaults to the current cwd. Multiple paths allowed.' },
        aliases: { type: 'array', items: { type: 'string' }, description: 'Optional aliases for cross-project lookup.' },
        summary: { type: 'string', description: 'One-line project summary; defaults to a stub marker.' },
        sessionId: { type: 'string', description: 'Bind THIS session id instead of the current one (tidy an old session).' },
        sessionIds: {
          type: 'array',
          items: { type: 'string' },
          description: 'Bind several existing sessions to the new project (batch tidy). Takes precedence over the current session.',
        },
        moveMemories: {
          type: 'boolean',
          description:
            'Also move memories that belong ONLY to the bound session(s) from the old container into this project (scope_key only; content and evidence untouched).',
        },
      },
      required: ['name'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['ok', 'key', 'name', 'parent_key', 'root_memory_id', 'bound', 'moved', 'from_key'],
        properties: {
          ok: { type: 'boolean' },
          key: { type: 'string' },
          name: { type: 'string' },
          parent_key: { type: 'string' },
          root_memory_id: { type: 'string' },
          bound: { type: 'integer', description: 'How many sessions were bound to this project.' },
          moved: { type: 'integer', description: 'How many memories were moved from the old container (0 unless moveMemories).' },
          from_key: { type: 'string', description: 'The container/project the session was bound to before this call.' },
        },
      },
      render: (_args, result) => [{
        type: 'text',
        text: result && result.ok
          ? `已绑定项目：${result.name}（${result.key}）`
          : '绑定失败',
      }],
    },
    execute: (args, exec) => executeProjectRegister(globalThis[DEPS_KEY], args, exec),
  };
  try {
    ctx.tools.register(definition);
    if (isCtxObject(ctx)) registered.add(ctx);
    deps.diag && deps.diag('tool-register', { ok: true, name: 'project_register' });
  } catch (e) {
    deps.diag && deps.diag('tool-register', { ok: false, name: 'project_register', msg: String(e && e.message ? e.message : e).slice(0, 200) });
  }
}

/**
 * project_switch -- 把一个【已存在】的项目绑到当前会话（切换项目）。
 *
 * 和 project_register 的分工：register 是"声明新项目"（会建项目根），switch 是
 * "在已声明的项目之间换绑"，不建任何东西、不改项目档案，只写 session_project + span。
 *
 * 为什么需要它：同一会话的 cwd 不会变，光靠路径认领只能确定"进会话时在哪个项目"。
 * 会话中途换项目的话题，交给主 agent 判断后显式调用 —— 不做字符串/别名硬匹配，
 * 避免"项目一多就要一个个补别名"。
 */
export function executeProjectSwitch(deps, args, exec) {
  const store = deps.getStore();
  if (!store) throw new Error('记忆库未就绪');
  const { sessionId } = sessionOf(exec);
  const keyIn = args && args.key !== undefined && args.key !== null ? String(args.key).trim() : '';
  const nameIn = args && args.name !== undefined && args.name !== null ? String(args.name).trim() : '';
  const empty = { ok: false, key: '', name: '', previous_key: '', error: '' };
  if (!keyIn && !nameIn) {
    return { ...empty, error: 'key 或 name 必须给一个（先 project_register 声明过该项目）' };
  }

  let row = null;
  if (keyIn) {
    row = store.database
      .prepare("SELECT * FROM projects WHERE key = ? AND status = 'active'")
      .get(keyIn) || null;
  } else {
    const rows = store.database
      .prepare("SELECT * FROM projects WHERE status = 'active' AND (name = ? OR name LIKE ?)")
      .all(nameIn, '%' + nameIn + '%');
    if (rows.length > 1) {
      return {
        ...empty,
        error: '名字命中多个项目，请改用 key：' + rows.map((r) => r.key).join(', '),
      };
    }
    row = rows[0] || null;
  }
  if (!row) return { ...empty, error: '没有这个项目；先用 project_register 声明' };
  if (row.kind !== 'project') {
    return { ...empty, key: row.key, name: row.name, error: '该 key 是工作区容器，不是项目；请给 proj: 开头的 key' };
  }

  const prev = store.database
    .prepare('SELECT project_key FROM session_project WHERE session_id = ?')
    .get(sessionId);
  bindSession(store, sessionId, row.key, 'user');
  return {
    ok: true,
    key: row.key,
    name: row.name,
    previous_key: prev && typeof prev.project_key === 'string' ? prev.project_key : '',
    error: '',
  };
}

/**
 * project_list -- 只读：列出已声明项目 + 当前会话绑定。
 *
 * 为什么需要它：让"在会话里整理归档"的 agent 先看到有哪些项目可选，
 * 再自己判断是新建 / 绑已有 / 合并 / 不归档。没有它就只能瞎猜或硬编码。
 */
export function executeProjectList(deps, args, exec) {
  const store = deps.getStore();
  if (!store) throw new Error('记忆库未就绪');
  const { sessionId } = sessionOf(exec);
  const cur = store.database
    .prepare(
      `SELECT sp.project_key AS key, p.name AS name, p.kind AS kind
       FROM session_project sp LEFT JOIN projects p ON p.key = sp.project_key
       WHERE sp.session_id = ?`,
    )
    .get(sessionId);
  const rows = store.database
    .prepare(
      `SELECT p.key, p.name, p.kind, p.parent_key, p.root_paths, p.summary,
              (SELECT COUNT(*) FROM memories m WHERE m.scope_key = p.key AND m.state = 'active') AS memories,
              (SELECT COUNT(*) FROM session_project sp2 WHERE sp2.project_key = p.key) AS sessions
       FROM projects p
       WHERE p.status = 'active' AND p.kind = 'project'
       ORDER BY memories DESC, p.key`,
    )
    .all();
  const projects = rows.map((r) => {
    let roots = [];
    try {
      const parsed = JSON.parse(r.root_paths || '[]');
      if (Array.isArray(parsed)) roots = parsed.map(String);
    } catch {
      roots = [];
    }
    return {
      key: String(r.key),
      name: String(r.name ?? ''),
      parent_key: r.parent_key === null || r.parent_key === undefined ? '' : String(r.parent_key),
      root_paths: roots,
      summary: String(r.summary ?? '').slice(0, 120),
      memories: Number(r.memories ?? 0),
      sessions: Number(r.sessions ?? 0),
    };
  });
  return {
    ok: true,
    current_key: cur && cur.key ? String(cur.key) : '',
    current_name: cur && cur.name ? String(cur.name) : '',
    current_kind: cur && cur.kind ? String(cur.kind) : '',
    projects,
  };
}

/**
 * project_delete -- 软删一个空项目（status='archived'，不删任何行、不动记忆）。
 *
 * 为什么是软删：硬约束是"记忆永不删除"，项目行同理；archived 后 project_list
 * 不再列出、claimProjectForCwd 不再认领、也不会吸新会话，但审计痕迹留着。
 *
 * 前置检查（任一不满足都拒绝，绝不"顺手清掉"）：
 *   1. kind 必须是 project（工作区容器不走这里）；
 *   2. 项目下 0 条记忆（任何 state，包括 superseded/tombstoned）；
 *   3. 0 个会话绑在它上面。
 */
export function executeProjectDelete(deps, args, exec) {
  const store = deps.getStore();
  if (!store) throw new Error('记忆库未就绪');
  const key = args && args.key !== undefined && args.key !== null ? String(args.key).trim() : '';
  const base = { ok: false, key, name: '', memories: 0, sessions: 0, action: '', error: '' };
  if (!key) return { ...base, error: 'key 必填（用 project_list 查到的 key）' };
  const p = store.database.prepare('SELECT * FROM projects WHERE key = ?').get(key);
  if (!p) return { ...base, error: '没有这个项目' };
  if (p.kind !== 'project') {
    return { ...base, name: String(p.name ?? ''), error: '只能删 kind=project；工作区容器不在这里删' };
  }
  if (p.status === 'archived') {
    return { ...base, ok: true, name: String(p.name ?? ''), action: 'already-archived' };
  }
  // 根记忆（root_memory_id）是项目自带的，不算"有内容"，否则任何新项目都删不掉。
  const rootId = p.root_memory_id === null || p.root_memory_id === undefined ? '' : String(p.root_memory_id);
  const mem = store.database
    .prepare('SELECT COUNT(*) AS n FROM memories WHERE scope_key = ? AND id <> ?')
    .get(key, rootId);
  const ses = store.database.prepare('SELECT COUNT(*) AS n FROM session_project WHERE project_key = ?').get(key);
  const mn = Number(mem && mem.n ? mem.n : 0);
  const sn = Number(ses && ses.n ? ses.n : 0);
  if (mn > 0) {
    return { ...base, name: String(p.name ?? ''), memories: mn, sessions: sn, error: '项目下还有 ' + mn + ' 条记忆，先迁走再删' };
  }
  if (sn > 0) {
    return { ...base, name: String(p.name ?? ''), memories: mn, sessions: sn, error: '还有 ' + sn + ' 个会话绑在它上面，先把会话切走' };
  }
  const now = new Date().toISOString();
  store.database.prepare("UPDATE projects SET status = 'archived', updated_at = ? WHERE key = ?").run(now, key);
  return { ok: true, key, name: String(p.name ?? ''), memories: 0, sessions: 0, action: 'archived', error: '' };
}

/** 注册 project_delete（软删）。 */
export function registerProjectDeleteTool(ctx, deps) {
  globalThis[DELETE_DEPS_KEY] = deps;
  const registered = registeredCtxs(DELETE_REG_CTX_KEY);
  if (isCtxObject(ctx) && registered.has(ctx)) return;
  const definition = {
    name: 'project_delete',
    description:
      'Retire an EMPTY project (soft delete: sets status=archived; deletes no rows and no memories). ' +
      'Refuses if the project still has any memory or any bound session — migrate/switch first. ' +
      'Use project_list to find the key.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['key'],
      properties: {
        key: { type: 'string', description: 'Project key from project_list, e.g. proj:my-app.' },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['ok', 'key', 'name', 'memories', 'sessions', 'action', 'error'],
        properties: {
          ok: { type: 'boolean' },
          key: { type: 'string' },
          name: { type: 'string' },
          memories: { type: 'integer' },
          sessions: { type: 'integer' },
          action: { type: 'string', description: 'archived | already-archived | (empty when refused)' },
          error: { type: 'string' },
        },
      },
      render: (_args, r) => [
        {
          type: 'text',
          text: r && r.ok
            ? '已归档项目 ' + r.name + '（' + r.key + '）'
            : '未删除：' + String((r && r.error) || '未知原因'),
        },
      ],
    },
    execute: (args, exec) => executeProjectDelete(globalThis[DELETE_DEPS_KEY], args, exec),
  };
  try {
    ctx.tools.register(definition);
    if (isCtxObject(ctx)) registered.add(ctx);
    deps.diag && deps.diag('tool-register', { ok: true, name: 'project_delete' });
  } catch (e) {
    deps.diag && deps.diag('tool-register', { ok: false, name: 'project_delete', msg: String(e && e.message ? e.message : e).slice(0, 200) });
  }
}

/** 注册 project_list（只读）。按 ctx 身份注册：同一 ctx 一次，热重载的新 ctx 重新注册。 */
export function registerProjectListTool(ctx, deps) {
  globalThis[LIST_DEPS_KEY] = deps;
  const registered = registeredCtxs(LIST_REG_CTX_KEY);
  if (isCtxObject(ctx) && registered.has(ctx)) return;
  const definition = {
    name: 'project_list',
    description:
      'Read-only: list declared projects (key, name, parent, root_paths, active memory count, bound session count) and show how the current session is bound. ' +
      'Call it before deciding whether this conversation belongs to an existing project, needs a new one, or should stay unarchived.',
    parameters: { type: 'object', additionalProperties: false, properties: {} },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['ok', 'current_key', 'current_name', 'current_kind', 'projects'],
        properties: {
          ok: { type: 'boolean' },
          current_key: { type: 'string' },
          current_name: { type: 'string' },
          current_kind: { type: 'string', description: 'project | workspace | empty when unbound.' },
          projects: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['key', 'name', 'parent_key', 'root_paths', 'summary', 'memories', 'sessions'],
              properties: {
                key: { type: 'string' },
                name: { type: 'string' },
                parent_key: { type: 'string' },
                root_paths: { type: 'array', items: { type: 'string' } },
                summary: { type: 'string' },
                memories: { type: 'integer' },
                sessions: { type: 'integer' },
              },
            },
          },
        },
      },
      render: (_args, r) => {
        if (!r || r.ok !== true) return [{ type: 'text', text: 'project_list 失败' }];
        const lines = (r.projects || []).map(
          (p) => '- ' + p.name + ' (' + p.key + ') 记忆 ' + p.memories + ' / 会话 ' + p.sessions,
        );
        const head =
          '当前绑定：' + (r.current_key ? r.current_name + ' (' + r.current_key + ', ' + r.current_kind + ')' : '(无)');
        return [{ type: 'text', text: head + (lines.length ? '\n' + lines.join('\n') : '\n(还没有项目)') }];
      },
    },
    execute: (args, exec) => executeProjectList(globalThis[LIST_DEPS_KEY], args, exec),
  };
  try {
    ctx.tools.register(definition);
    if (isCtxObject(ctx)) registered.add(ctx);
    deps.diag && deps.diag('tool-register', { ok: true, name: 'project_list' });
  } catch (e) {
    deps.diag && deps.diag('tool-register', { ok: false, name: 'project_list', msg: String(e && e.message ? e.message : e).slice(0, 200) });
  }
}

/** 注册 project_switch；与 project_register 各自独立注册（互不挤占）。同样按 ctx 身份：
 *  同一个 ctx 只注册一次，宿主热重载（新 ctx）必须重新注册。 */
export function registerProjectSwitchTool(ctx, deps) {
  globalThis[SWITCH_DEPS_KEY] = deps;
  const registered = registeredCtxs(SWITCH_REG_CTX_KEY);
  if (isCtxObject(ctx) && registered.has(ctx)) return;
  const definition = {
    name: 'project_switch',
    description:
      'Switch THIS session to an already-declared project (does not create anything). ' +
      'Use when the conversation moves to another project mid-session: it rebinds the session and cuts the session_project span, ' +
      'so recall and writes follow the new project from the next turn. ' +
      'Pass key (proj:<slug>) when known; otherwise name. Unknown names are rejected — declare with project_register first.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        key: { type: 'string', description: 'Project key, e.g. proj:backend-api.' },
        name: { type: 'string', description: 'Project name (substring match; rejected if ambiguous).' },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['ok', 'key', 'name', 'previous_key', 'error'],
        properties: {
          ok: { type: 'boolean' },
          key: { type: 'string' },
          name: { type: 'string' },
          previous_key: { type: 'string', description: 'Project the session was bound to before the switch; empty when none.' },
          error: { type: 'string', description: 'Present only when ok=false.' },
        },
      },
      render: (_args, result) => [
        {
          type: 'text',
          text: result && result.ok
            ? '已切到项目 ' + result.name + '（' + result.key + '）；原绑定：' + (result.previous_key || '无')
            : '切换失败：' + String((result && result.error) || '未知原因'),
        },
      ],
    },
    execute: (args, exec) => executeProjectSwitch(globalThis[SWITCH_DEPS_KEY], args, exec),
  };
  try {
    ctx.tools.register(definition);
    if (isCtxObject(ctx)) registered.add(ctx);
    deps.diag && deps.diag('tool-register', { ok: true, name: 'project_switch' });
  } catch (e) {
    deps.diag && deps.diag('tool-register', { ok: false, name: 'project_switch', msg: String(e && e.message ? e.message : e).slice(0, 200) });
  }
}
