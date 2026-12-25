/**
 * src/tools/backfill.js -- Host 工具 memory_backfill（按窗口重跑提取 = 回填）。
 *
 * 契约（lead 2026-11-21）：
 *   - **默认只读**：dryRun 缺省 true，只报「窗口 + 会入队什么」，不写任何表；
 *   - 非 dryRun **只入队**：调 `runtime.enqueueTurn({trigger:'backfill', ...})`，
 *     与 turn 触发走**同一条写路径**（seed → 宿主 LLM → normalizeDelta → applyDelta），
 *     本工具不写 memories/extract_job，也不写主会话（不 append 事件、不发消息）；
 *   - 会话来自一次工具调用所在的 exec（当前会话）；projectKey 可选，显式给就钉死。
 *
 * 为什么不做「按 projectKey 扫全部会话」：seed 读的是**某个会话**的 episode 窗口；
 * 跨会话回填需要一层编排（先选会话再逐个入队），不是这里该偷偷做的事。项目键只决定
 * 串行锁与写库归属，窗口永远落在当前会话上。
 *
 * 注册方式与 remember/project_register/memory_inspect 一致：工具定义**按 ctx 身份**注册，
 * 同一个 ctx 只注册一次；宿主热重载新建 ctx 时必须为新 ctx 重新注册。每次 apply 都更新 deps。
 */
import { readEpisodes, resolveProjectKeyForSession } from '../extract/index.ts';

const DEPS_KEY = '__chimeraMemoryBackfillToolDeps';
/**
 * 已注册本工具的 ctx 身份集合——按 ctx 身份，不是「进程级注册过一次」的布尔。
 * 实机 bug（2026-11-27）：宿主配置热重载会创建**新的 ctx** 重新 apply 插件，旧守卫
 * 直接 return，新 ctx 拿不到任何工具（plugin-boot.jsonl 热重载装配没有 tool-register 记录）。
 * WeakSet 保证「同一个 ctx 只注册一次」，ctx 被回收后也不残留引用。
 */
const REG_CTX_KEY = '__chimeraMemoryBackfillRegisteredCtxs';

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

/** 窗口上限：只做防御，避免一次回填把整段历史塞进一个 job（seed 自己也有 maxEpisodes）。 */
const MAX_WINDOW_TURNS = 500;

function toInt(v) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.trunc(n) : NaN;
}

/** 当前会话 id：与 remember/inspect 同源（exec.agent.session），取不到就直接报错。 */
function sessionOf(exec) {
  const agent = exec && exec.agent;
  const session = agent && agent.session;
  const id = (session && (session.id || session.sessionId)) || (agent && agent.id) || '';
  return String(id || '').trim();
}

/** 校验并归一化窗口：fromTurn >= 1、toTurn >= fromTurn、跨度 <= MAX_WINDOW_TURNS。 */
export function resolveBackfillRange(args) {
  const fromTurn = toInt(args && args.fromTurn);
  const toTurn = toInt(args && args.toTurn);
  if (!Number.isFinite(fromTurn) || fromTurn < 1) {
    throw new Error('fromTurn 必须是 >=1 的整数');
  }
  if (!Number.isFinite(toTurn) || toTurn < fromTurn) {
    throw new Error(`toTurn 必须是 >= fromTurn(${fromTurn}) 的整数`);
  }
  if (toTurn - fromTurn + 1 > MAX_WINDOW_TURNS) {
    throw new Error(`窗口跨度不能超过 ${MAX_WINDOW_TURNS} 轮（${fromTurn}..${toTurn}）`);
  }
  return { fromTurn, toTurn };
}

/** 只读：窗口内的 episode 计数（按 role 分组）+ 覆盖到的轮数。 */
export function readWindowStats(store, sessionId, fromTurn, toTurn) {
  const db = store.database;
  const row = db
    .prepare(
      `SELECT COUNT(*) AS episodes, COUNT(DISTINCT turn) AS turns, MIN(turn) AS min_turn, MAX(turn) AS max_turn
         FROM episodes WHERE session_id = ? AND turn >= ? AND turn <= ?`,
    )
    .get(sessionId, fromTurn, toTurn);
  const byRole = db
    .prepare(
      `SELECT role, COUNT(*) AS episodes FROM episodes
        WHERE session_id = ? AND turn >= ? AND turn <= ?
        GROUP BY role ORDER BY role ASC`,
    )
    .all(sessionId, fromTurn, toTurn);
  const num = (v) => {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
  };
  return {
    episodes: num(row && row.episodes),
    turns: num(row && row.turns),
    minTurn: num(row && row.min_turn),
    maxTurn: num(row && row.max_turn),
    byRole: byRole.map((r) => ({ role: String((r && r.role) || ''), episodes: num(r && r.episodes) })),
  };
}

/** 项目键解析：显式 projectKey 钉死；否则沿用 seed 的口径（绑定 → 最近 episode meta.cwd）。 */
export function resolveBackfillProjectKey(store, sessionId, pinnedProjectKey, fromTurn, toTurn) {
  const pinned = typeof pinnedProjectKey === 'string' ? pinnedProjectKey.trim() : '';
  if (pinned !== '') return pinned;
  try {
    const recent = readEpisodes(store, { sessionId, turnFrom: fromTurn, turnTo: toTurn, maxEpisodes: 1 });
    const key = resolveProjectKeyForSession(store, sessionId, recent);
    return typeof key === 'string' && key.trim() !== '' ? key.trim() : null;
  } catch {
    return null;
  }
}

/**
 * 工具执行体（dryRun 只读 / 非 dryRun 只入队）。
 *
 * 返回字段全部声明在 output.schema 里（宿主 additionalProperties:false，漏声明即判输出非法）。
 * 不 await `outcome.done`：后台 job 自己跑，工具只回 accepted/jobId/range。
 */
export function executeBackfill(deps, args, exec) {
  const store = deps.getStore();
  if (!store) throw new Error('记忆库未就绪');
  const explicitSessionId = args && typeof args.sessionId === 'string' ? args.sessionId.trim() : '';
  const sessionId = explicitSessionId !== '' ? explicitSessionId : sessionOf(exec);
  if (sessionId === '') throw new Error('memory_backfill 需要会话 id（args.sessionId 或 exec.agent.session）');

  const { fromTurn, toTurn } = resolveBackfillRange(args);
  // 回填语义：dryRun 默认 true（只读优先）；force 默认 true（backfill 允许重跑同一窗口）。
  const dryRun = !(args && args.dryRun === false);
  const force = !(args && args.force === false);
  const projectKey = resolveBackfillProjectKey(store, sessionId, args && args.projectKey, fromTurn, toTurn);
  const stats = readWindowStats(store, sessionId, fromTurn, toTurn);

  const base = {
    ok: true,
    mode: dryRun ? 'dry-run' : 'enqueue',
    session_id: sessionId,
    project_key: projectKey || '',
    from_turn: fromTurn,
    to_turn: toTurn,
    turns: stats.turns,
    episode_count: stats.episodes,
    episodes_by_role: stats.byRole,
    trigger: 'backfill',
    force,
    accepted: false,
    job_id: '',
    reason: '',
  };

  if (dryRun) {
    return { ...base, reason: stats.episodes === 0 ? 'window-empty' : '' };
  }

  // runtime 懒装配：extract 关闭/未就绪时为 null；装配抛错也只回 ok:false，不抛给宿主。
  let runtime = null;
  try {
    runtime = typeof deps.getRuntime === 'function' ? deps.getRuntime() : null;
  } catch (e) {
    return { ...base, ok: false, reason: 'extract-runtime-error: ' + String((e && e.message) || e).slice(0, 200) };
  }
  if (!runtime || typeof runtime.enqueueTurn !== 'function') {
    return { ...base, ok: false, reason: 'extract-runtime-unavailable' };
  }

  // startActivation 必需 parentAgent：用调用方 agent 作为父会话模型/预算来源。
  const parentAgent = exec && exec.agent;
  if (!parentAgent) {
    return { ...base, ok: false, reason: 'missing-parent-agent' };
  }

  // 一段 127 条 episode 的窗口一次性交给抽取器会被 char 预算截断（实测 127→38）。
  // 按 turn 切片，每片单独入队；同一项目仍由 jobs 的 projectKey 串行执行。
  const CHUNK_TURNS = 10;
  const chunks = [];
  for (let f = fromTurn; f <= toTurn; f += CHUNK_TURNS) {
    chunks.push({ fromTurn: f, toTurn: Math.min(toTurn, f + CHUNK_TURNS - 1) });
  }

  try {
    const jobIds = [];
    for (const chunk of chunks) {
      const outcome = runtime.enqueueTurn({
        sessionId,
        // 只给窗口时 turn = 窗口终点（与 jobs.normalizeWindow 的口径一致）。
        turn: chunk.toTurn,
        turnFrom: chunk.fromTurn,
        turnTo: chunk.toTurn,
        trigger: 'backfill',
        projectKey,
        force,
        parentAgent,
      });
      if (!outcome || outcome.accepted !== true) {
        return {
          ...base,
          ok: false,
          accepted: false,
          job_id: jobIds.join(','),
          reason: String((outcome && outcome.reason) || 'chunk-not-accepted'),
        };
      }
      jobIds.push(String(outcome.jobId || ''));
    }
    return {
      ...base,
      ok: true,
      accepted: true,
      job_id: jobIds.join(','),
      reason: '',
    };
  } catch (e) {
    return {
      ...base,
      ok: false,
      reason: 'enqueue-failed: ' + String((e && e.message) || e).slice(0, 200),
    };
  }
}

/** 一行摘要（工具结果只回这一行，不进主会话其它地方）。 */
function renderSummary(result) {
  if (!result) return '回填失败：无结果';
  const range = `${result.from_turn}..${result.to_turn}（${result.turns} 轮）`;
  const project = result.project_key || '(未绑定项目)';
  if (result.mode === 'dry-run') {
    return `dry-run：窗口 ${range}，episode ${result.episode_count} 条，项目 ${project}；未入队（dryRun 默认 true，传 dryRun:false 才入队）`;
  }
  if (result.ok && result.accepted) {
    return `已入队 backfill：job ${result.job_id}，窗口 ${range}，episode ${result.episode_count} 条，项目 ${project}，force=${result.force}`;
  }
  if (result.ok && !result.accepted) {
    return `未入队 backfill：窗口 ${range}，项目 ${project}，原因 ${result.reason || '(未说明)'}`;
  }
  return `回填失败：${result.reason || '未知错误'}`;
}

/** 每次 apply 更新 deps；同一个 ctx 只注册一次，ctx 变了（宿主热重载）就为新 ctx 重新注册。 */
export function registerBackfillTool(ctx, deps) {
  globalThis[DEPS_KEY] = deps;
  const registered = registeredCtxs();
  if (isCtxObject(ctx) && registered.has(ctx)) return;
  const definition = {
    name: 'memory_backfill',
    description:
      'Re-run extraction over a turn window of the current session (backfill) through the same write path as turn-time extraction. ' +
      'Default dryRun=true is read-only: it reports the resolved project, the window and how many episodes would be enqueued, and writes nothing. ' +
      'Pass dryRun:false to enqueue exactly one backfill job (force defaults to true so the same window may be re-run). ' +
      'Enqueues only: the job runs in the background and this tool never writes memories or main-chat messages.',
    // 宿主只接受根上的 required: string[]，属性级 required 非法（见 remember.js 的实机踩坑）。
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        sessionId: {
          type: 'string',
          description: 'Target session id to backfill; omit to use the current session. Lets a new session replay an old session.',
        },
        projectKey: {
          type: 'string',
          description: 'Pin the project key for the job lock/write scope; omit to resolve from the session binding (or episode cwd).',
        },
        fromTurn: {
          type: 'integer',
          description: 'First turn of the window; >= 1.',
        },
        toTurn: {
          type: 'integer',
          description: 'Last turn of the window; >= fromTurn. Also becomes turn_to of the enqueued job.',
        },
        force: {
          type: 'boolean',
          description: 'Allow re-running a window that already has a queued/running/done job. Defaults to true for backfill.',
        },
        dryRun: {
          type: 'boolean',
          description: 'Read-only report only. Defaults to true; pass false to actually enqueue.',
        },
      },
      required: ['fromTurn', 'toTurn'],
    },
    // output.schema 仍走宿主受限 JSON Schema 子集：type 单个字符串、additionalProperties:false
    // 时 execute 返回的每个字段都必须声明（否则每次调用都判「工具输出非法」）。
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: [
          'ok',
          'mode',
          'session_id',
          'project_key',
          'from_turn',
          'to_turn',
          'turns',
          'episode_count',
          'episodes_by_role',
          'trigger',
          'force',
          'accepted',
          'job_id',
          'reason',
        ],
        properties: {
          ok: { type: 'boolean' },
          mode: { type: 'string', enum: ['dry-run', 'enqueue'] },
          session_id: { type: 'string' },
          project_key: { type: 'string', description: 'Empty string when the project could not be resolved.' },
          from_turn: { type: 'integer' },
          to_turn: { type: 'integer' },
          turns: { type: 'integer', description: 'Distinct turns that actually have episodes in the window.' },
          episode_count: { type: 'integer' },
          episodes_by_role: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['role', 'episodes'],
              properties: {
                role: { type: 'string' },
                episodes: { type: 'integer' },
              },
            },
          },
          trigger: { type: 'string', enum: ['backfill'] },
          force: { type: 'boolean' },
          accepted: { type: 'boolean', description: 'True only for an accepted enqueue; false for dry-run/rejected.' },
          job_id: { type: 'string' },
          reason: { type: 'string', description: 'Enqueue reason (e.g. inflight/duplicate) or failure/window-empty marker.' },
        },
      },
      render: (_args, result) => [{ type: 'text', text: renderSummary(result) }],
    },
    execute: (args, exec) => executeBackfill(globalThis[DEPS_KEY], args, exec),
  };
  try {
    ctx.tools.register(definition);
    if (isCtxObject(ctx)) registered.add(ctx);
    deps.diag && deps.diag('tool-register', { ok: true, name: 'memory_backfill' });
  } catch (e) {
    deps.diag && deps.diag('tool-register', { ok: false, name: 'memory_backfill', msg: String(e && e.message ? e.message : e).slice(0, 200) });
  }
}
