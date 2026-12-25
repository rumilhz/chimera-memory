/**
 * src/extract/guard.ts -- 后台提取器的执行期工具守卫（照 BTW 的 tool-guard 骨架，改判定）
 *
 * 目标：**默认零工具**。seed 已经把窗口和项目上下文交过去了，模型只需要回 JSON；
 * 任何工具调用都是越权，尤其是 `send_message`（唯一能把结果写回父会话的通道）。
 *
 * 规则：
 *   1. `send_message` 永远拒绝（即使被配进 allowedTools）。
 *   2. 只有 `memory_` 前缀的工具可能被放行（"memory-only"）；其余一律拒绝。
 *   3. 默认 `allowedTools=[]` ⇒ 所有工具拒绝。
 *   4. 只对我们自己起的子 Agent 生效；父 Agent / 其它子代理的调用原样放行（返回 undefined）。
 *
 * 身份用 BTW 同一套三重判定（修 #21 的教训）：
 *   owned WeakSet（agent/session 对象）+ ownedIds（childId/session.id/header.id）
 *   + `subagent/descriptor` 的 label 兜底。只靠 name 或只靠 id 都会漏。
 */

export interface GuardAgentLike {
  readonly id?: string;
  readonly ctx?: { readonly tools?: { guard?(g: unknown): () => void } } | undefined;
  readonly session?: GuardSessionLike | undefined;
  readonly options?: unknown;
}

export interface GuardSessionLike {
  readonly id?: string;
  readonly header?: { readonly id?: string };
  snapshotEvents?(): readonly GuardEventLike[];
}

export interface GuardEventLike {
  readonly type?: string;
  readonly data?: unknown;
}

export interface GuardExecutionLike {
  readonly agent?: GuardAgentLike | undefined;
  readonly name?: string | undefined;
  readonly arguments?: unknown;
}

export type ToolGuardFn = (execution: Readonly<GuardExecutionLike>) => string | undefined;

export interface ExtractorGuard extends ToolGuardFn {
  own(agent: GuardAgentLike): void;
  /** 登记一个 childId；返回释放函数（job 结束/子会话 dispose 时调用） */
  ownId(id: string): () => void;
  recognize(session: GuardSessionLike, event: GuardEventLike): void;
  /** 判断某个 agent 是否属于提取器（自测/诊断用） */
  isOwned(agent: GuardAgentLike): boolean;
  /** 当前允许的工具名（已过滤成 memory-only） */
  allowed(): readonly string[];
}

/** 无论如何都拒绝的工具（回写父会话/执行任意代码/再起子代理/文件与 shell）。 */
const ALWAYS_DENY = new Set<string>([
  'send_message',
  // P0 修复（double-check）：提取器不传 outputSchema，宿主不会注册该工具；
  // 若将来有人重新打开 outputSchema，这里让失败原因显式化，而不是静默卡住。
  'structured_output',
  'run_code',
  'workflow',
  'subagent',
  'subagent_fork',
  'subagent_control',
  'bash',
  'pwsh',
  'ops_bash',
  'write',
  'edit',
  'delete_file',
  'move',
]);

/** memory-only：允许清单只接受这个前缀（read/write 都在其下，且由 host 侧再校验）。 */
const MEMORY_TOOL_RE = /^memory_[a-z0-9_]+$/i;

const DEFAULT_LABEL = 'memory-extractor';

export interface ExtractorGuardOptions {
  /** 允许工具名的动态读取（设置面板改完下一次生效）。默认 []（零工具）。 */
  allowedTools?: () => readonly string[];
  /** 提取器子会话的 label 集合（默认 {'memory-extractor'}） */
  labels?: ReadonlySet<string>;
  /** 宿主 projection：subagent descriptor 的 label 读取 */
  identityOf?: (session: GuardSessionLike) => { label?: string } | null | undefined;
  /** 拒绝时回调（诊断/测试），不参与判定 */
  onDenied?: (info: { name: string; agentId?: string; reason: 'always-deny' | 'not-allowed' }) => void;
}

function filterMemoryOnly(names: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of names) {
    const name = String(raw ?? '').trim();
    if (name === '' || seen.has(name)) continue;
    if (ALWAYS_DENY.has(name)) continue;
    if (!MEMORY_TOOL_RE.test(name)) continue;
    seen.add(name);
    out.push(name);
    if (out.length >= 32) break;
  }
  return out;
}

function descriptorLabel(data: unknown): string | undefined {
  if (!data || typeof data !== 'object') return undefined;
  const label = (data as { label?: unknown }).label;
  return typeof label === 'string' && label !== '' ? label : undefined;
}

function lastDescriptorLabel(
  session: GuardSessionLike | undefined,
  identityOf: ExtractorGuardOptions['identityOf'],
): string | undefined {
  if (!session) return undefined;
  if (identityOf) {
    try {
      const identity = identityOf(session);
      if (identity && typeof identity.label === 'string' && identity.label !== '') return identity.label;
    } catch {
      /* 兜底继续 */
    }
  }
  if (typeof session.snapshotEvents !== 'function') return undefined;
  try {
    const events = session.snapshotEvents();
    for (let i = events.length - 1; i >= 0; i--) {
      if (events[i]?.type !== 'subagent/descriptor') continue;
      const label = descriptorLabel(events[i].data);
      if (label !== undefined) return label;
    }
  } catch {
    /* 读不到就放弃 label 兜底 */
  }
  return undefined;
}

/** 从 cordis ctx 读宿主 projection（`sessionProjections.snapshot(session,['subagent'])`）。 */
export function identityOfFromContext(ctx: {
  get?(name: string): unknown;
} | null | undefined): ((session: GuardSessionLike) => { label?: string } | null) | undefined {
  if (!ctx || typeof ctx.get !== 'function') return undefined;
  try {
    const projections = ctx.get('sessionProjections') as
      | { snapshot?: (session: GuardSessionLike, keys: string[]) => { values?: { subagent?: unknown } } }
      | undefined;
    if (!projections || typeof projections.snapshot !== 'function') return undefined;
    return (session) => {
      try {
        const snap = projections.snapshot?.(session, ['subagent']);
        const sub = snap?.values?.subagent as { label?: unknown } | null | undefined;
        return sub && typeof sub.label === 'string' ? { label: sub.label } : null;
      } catch {
        return null;
      }
    };
  } catch {
    return undefined;
  }
}

function denyMessage(name: string, allowed: readonly string[]): string {
  if (allowed.length === 0) {
    return `后台提取器禁用工具调用（拒绝 ${name}）：只返回 JSON，不执行任何工具。`;
  }
  return `后台提取器只允许 memory 只读/写工具（${allowed.join(', ')}），拒绝 ${name}。`;
}

export function createExtractorGuard(opts: ExtractorGuardOptions = {}): ExtractorGuard {
  const labels = opts.labels ?? new Set<string>([DEFAULT_LABEL]);
  const allowedNow = (): readonly string[] => {
    let raw: readonly string[] = [];
    try {
      raw = opts.allowedTools?.() ?? [];
    } catch {
      raw = [];
    }
    return filterMemoryOnly(Array.isArray(raw) ? raw : []);
  };

  const owned = new WeakSet<object>();
  const ownedIds = new Set<string>();

  const claim = (value: unknown): void => {
    if (value && typeof value === 'object') owned.add(value as object);
  };
  const claimAgent = (agent: GuardAgentLike | undefined): void => {
    if (!agent) return;
    claim(agent);
    if (agent.session) claim(agent.session);
  };
  const isOwnedId = (agent: GuardAgentLike): boolean => {
    if (ownedIds.size === 0) return false;
    if (typeof agent.id === 'string' && ownedIds.has(agent.id)) return true;
    const session = agent.session;
    if (session) {
      if (typeof session.id === 'string' && ownedIds.has(session.id)) return true;
      if (typeof session.header?.id === 'string' && ownedIds.has(session.header.id)) return true;
    }
    return false;
  };
  const isOwned = (agent: GuardAgentLike): boolean => {
    if (!agent) return false;
    if (isOwnedId(agent)) return true;
    if (owned.has(agent)) return true;
    if (agent.session && owned.has(agent.session)) return true;
    return false;
  };

  const guard = ((execution: Readonly<GuardExecutionLike>): string | undefined => {
    const agent = execution?.agent;
    const name = typeof execution?.name === 'string' ? execution.name : '';
    if (!agent || name === '') return undefined;

    const ownedNow = isOwned(agent);
    if (!ownedNow) {
      // label 兜底：descriptor 事件可能晚于 agent 对象到达
      const label = lastDescriptorLabel(agent.session, opts.identityOf);
      if (!label || !labels.has(label)) return undefined; // 不是提取器 → 放行
      claimAgent(agent);
    }

    if (ALWAYS_DENY.has(name) || name === 'send_message') {
      opts.onDenied?.({ name, agentId: agent.id, reason: 'always-deny' });
      return name === 'send_message'
        ? '后台提取器不允许向任何会话发消息（send_message 永久拒绝）。'
        : denyMessage(name, allowedNow());
    }
    const allowed = allowedNow();
    if (!MEMORY_TOOL_RE.test(name) || !allowed.includes(name)) {
      opts.onDenied?.({ name, agentId: agent.id, reason: 'not-allowed' });
      return denyMessage(name, allowed);
    }
    return undefined;
  }) as ExtractorGuard;

  guard.own = (agent: GuardAgentLike): void => {
    claimAgent(agent);
  };
  guard.ownId = (id: string): (() => void) => {
    const key = String(id ?? '').trim();
    if (key === '') return () => {};
    ownedIds.add(key);
    return () => {
      ownedIds.delete(key);
    };
  };
  guard.recognize = (session: GuardSessionLike, event: GuardEventLike): void => {
    if (!session || !event) return;
    if (event.type !== 'subagent/descriptor') return;
    const label = descriptorLabel(event.data);
    if (label !== undefined && labels.has(label)) claim(session);
  };
  guard.isOwned = (agent: GuardAgentLike): boolean => isOwned(agent);
  guard.allowed = (): readonly string[] => allowedNow();
  return guard;
}

// ---------------------------------------------------------------- 安装
export interface GuardHostCtxLike {
  readonly tools?: {
    guard?(guard: ToolGuardFn): () => void;
  } | undefined;
  on?(name: string, listener: (...args: unknown[]) => unknown): () => void;
  get?(name: string): unknown;
}

export interface InstalledGuard {
  guard: ExtractorGuard;
  /** 撤销 guard（含子 Agent scope 的 guard）；幂等 */
  dispose(): Promise<void>;
}

/**
 * 在插件 scope 装一份 guard，并在 `agent/created` 时给提取器子 Agent 自己的 ctx scope 再装一份
 * （BTW 同款：子 Agent 的工具集是它自己的 scope，插件 scope 的守卫靠继承也可能漏）。
 */
export function installExtractorGuard(
  ctx: GuardHostCtxLike,
  guard: ExtractorGuard = createExtractorGuard({ identityOf: identityOfFromContext(ctx) }),
): InstalledGuard {
  const disposers: Array<() => void> = [];
  const childReleases = new Map<object, () => void>();
  let disposed = false;

  if (typeof ctx.tools?.guard === 'function') {
    disposers.push(ctx.tools.guard(guard));
  }

  const armChild = (agent: GuardAgentLike | undefined): void => {
    if (!agent || !guard.isOwned(agent)) return;
    if (childReleases.has(agent)) return;
    try {
      const childGuard = agent.ctx?.tools?.guard;
      if (typeof childGuard === 'function') {
        const release = childGuard.call(agent.ctx?.tools, guard);
        if (typeof release === 'function') childReleases.set(agent, release);
      }
    } catch {
      /* 子 scope 装不上时插件 scope 的 guard 仍是兜底 */
    }
  };

  if (typeof ctx.on === 'function') {
    disposers.push(
      ctx.on('agent/created', (...args: unknown[]) => {
        const payload = args[0] as { agent?: GuardAgentLike } | undefined;
        armChild(payload?.agent);
        return undefined;
      }),
    );
    disposers.push(
      ctx.on('session/event', (...args: unknown[]) => {
        const [session, event] = args as [GuardSessionLike | undefined, GuardEventLike | undefined];
        if (session && event) guard.recognize(session, event);
        return undefined;
      }),
    );
  }

  return {
    guard,
    async dispose(): Promise<void> {
      if (disposed) return;
      disposed = true;
      for (const release of childReleases.values()) {
        try {
          release();
        } catch {
          /* 忽略 */
        }
      }
      childReleases.clear();
      for (const release of disposers.reverse()) {
        try {
          release();
        } catch {
          /* 忽略 */
        }
      }
    },
  };
}
