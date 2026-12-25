/**
 * src/tools/env.js -- Host 工具 memory_env（本机环境实时查询，**只读**）
 *
 * 定位：把 `src/env/probe.ts` 探到的本机事实做成一个真正可调的「接口」——
 * 模型不必先记住 OS/GPU/Python 是什么，也不必让用户复述；需要时直接查当前值。
 * 这就是 environment 层「可探事实不写记忆」的那一半（另一半是 pre-step 的自动注入）。
 *
 * API 形状：
 *   memory_env({ force?: boolean, detail?: 'compact' | 'full' })
 *     - force  ：true 时同步全量探测（阻塞 2~4s，但拿到的一定是此刻的值）
 *                false/缺省时只读 60s 缓存；缓存没热返回 ok:false + error，不阻塞
 *     - detail ：compact 只回一行（<=400 字）；full 额外回结构化字段
 *
 * 硬约束：
 *   1. 只读：不写库、不写账本、不改任何记忆；探针失败不编造，只带 note。
 *   2. 不探远程机：host 字段只是本机 id，异地环境靠 environment 记忆承载。
 *   3. 结果不打印进聊天：只回结构化数据 + 一行摘要。
 */
import { formatCompact, peekEnv, probeLocal } from '../env/probe.js';

const DEPS_KEY = '__chimeraMemoryEnvDeps';
/**
 * 已注册本工具的 ctx 身份集合——按 ctx 身份，不是「进程级注册过一次」的布尔。
 * 实机 bug（2026-11-27）：宿主配置热重载会创建**新的 ctx** 重新 apply 插件，旧守卫
 * 直接 return，新 ctx 拿不到任何工具（plugin-boot.jsonl 热重载装配没有 tool-register 记录）。
 * WeakSet 保证「同一个 ctx 只注册一次」，ctx 被回收后也不残留引用。
 */
const REG_CTX_KEY = '__chimeraMemoryEnvRegisteredCtxs';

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

const EMPTY = {
  ok: false,
  host: 'local',
  compact: '',
  cached: false,
  ts: '',
  os: '',
  cpu: '',
  mem_gb: 0,
  gpus: [],
  disks: [],
  node: '',
  python: '',
  note: '',
  error: '',
};

function shape(snap) {
  return {
    ok: true,
    host: snap.host,
    compact: formatCompact(snap),
    cached: snap.cached === true,
    ts: snap.ts,
    os: snap.os.type + ' ' + snap.os.release + ' (' + snap.os.arch + ', ' + snap.os.hostname + ')',
    cpu: snap.cpu.model + ' ×' + snap.cpu.cores,
    mem_gb: snap.memGB,
    gpus: Array.isArray(snap.gpus) ? snap.gpus.slice(0, 6) : [],
    disks: Array.isArray(snap.disks) ? snap.disks.slice(0, 8) : [],
    node: snap.node,
    python: snap.python === null || snap.python === undefined ? '' : String(snap.python),
    note: typeof snap.note === 'string' ? snap.note : '',
    error: '',
  };
}

function executeEnv(deps, args) {
  const force = args !== null && args !== undefined && args.force === true;
  const hostId = deps && typeof deps.getHostId === 'function' ? deps.getHostId() : 'local';
  try {
    const snap = force
      ? probeLocal({ hostId: hostId || 'local', force: true })
      : peekEnv({ hostId: hostId || 'local' });
    if (snap === null) {
      return {
        ...EMPTY,
        host: hostId || 'local',
        error: '环境缓存未热（启动后预热中）。传 force:true 立即探测，会阻塞 2~4s。',
      };
    }
    return shape(snap);
  } catch (e) {
    return {
      ...EMPTY,
      host: hostId || 'local',
      error: String(e && e.message ? e.message : e).slice(0, 300),
    };
  }
}

function renderSummary(r) {
  if (!r || r.ok !== true) return 'memory_env 未取到：' + String((r && r.error) || '未知原因');
  return r.compact + (r.note ? '；' + r.note : '');
}

function definition(deps) {
  return {
    name: 'memory_env',
    description:
      'Read-only live probe of THIS machine (OS/CPU/RAM/GPU/disk/Node/Python/paths). ' +
      'Use it instead of asking the user to restate machine facts, and instead of writing static environment memories. ' +
      'Default reads a 60s cache and never blocks; pass force:true to probe now (blocks 2-4s). ' +
      'Only the local host is probed — other machines are covered by environment memories with their own host id.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        force: {
          type: 'boolean',
          description: 'Probe now instead of reading the 60s cache. Blocks 2-4s on Windows.',
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['ok', 'host', 'compact'],
        properties: {
          ok: { type: 'boolean' },
          host: { type: 'string' },
          compact: { type: 'string', description: 'One-line snapshot (<=400 chars), same text pre-step injects.' },
          cached: { type: 'boolean' },
          ts: { type: 'string' },
          os: { type: 'string' },
          cpu: { type: 'string' },
          mem_gb: { type: 'number' },
          gpus: { type: 'array', items: { type: 'string' } },
          disks: { type: 'array', items: { type: 'string' } },
          node: { type: 'string' },
          python: { type: 'string', description: 'Empty string when Python was not found.' },
          note: { type: 'string', description: 'Empty when nothing was missing.' },
          error: { type: 'string', description: 'Present only when ok=false.' },
        },
      },
      render: (_args, result) => [{ type: 'text', text: renderSummary(result) }],
    },
    execute: (args) => executeEnv(globalThis[DEPS_KEY], args),
  };
}

/**
 * 注册 memory_env。与 remember/project_register/memory_inspect/memory_backfill 并列。
 * deps: { getHostId?: () => string, diag?: (stage, detail) => void }
 * 每次 apply 更新 deps；同一个 ctx 只注册一次，ctx 变了（宿主热重载）就为新 ctx 重新注册。
 */
export function registerEnvTool(ctx, deps) {
  globalThis[DEPS_KEY] = deps && typeof deps === 'object' ? deps : {};
  const registered = registeredCtxs();
  if (isCtxObject(ctx) && registered.has(ctx)) return;
  try {
    ctx.tools.register(definition(globalThis[DEPS_KEY]));
    if (isCtxObject(ctx)) registered.add(ctx);
    if (deps && typeof deps.diag === 'function') deps.diag('tool-register', { ok: true, name: 'memory_env' });
  } catch (e) {
    if (deps && typeof deps.diag === 'function') {
      deps.diag('tool-register', {
        ok: false,
        name: 'memory_env',
        msg: String(e && e.message ? e.message : e).slice(0, 200),
      });
    }
  }
}
