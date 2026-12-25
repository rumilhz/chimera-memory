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
/** 无论如何都拒绝的工具（回写父会话/执行任意代码/再起子代理/文件与 shell）。 */
const ALWAYS_DENY = new Set([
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
function filterMemoryOnly(names) {
    const out = [];
    const seen = new Set();
    for (const raw of names) {
        const name = String(raw ?? '').trim();
        if (name === '' || seen.has(name))
            continue;
        if (ALWAYS_DENY.has(name))
            continue;
        if (!MEMORY_TOOL_RE.test(name))
            continue;
        seen.add(name);
        out.push(name);
        if (out.length >= 32)
            break;
    }
    return out;
}
function descriptorLabel(data) {
    if (!data || typeof data !== 'object')
        return undefined;
    const label = data.label;
    return typeof label === 'string' && label !== '' ? label : undefined;
}
function lastDescriptorLabel(session, identityOf) {
    if (!session)
        return undefined;
    if (identityOf) {
        try {
            const identity = identityOf(session);
            if (identity && typeof identity.label === 'string' && identity.label !== '')
                return identity.label;
        }
        catch {
            /* 兜底继续 */
        }
    }
    if (typeof session.snapshotEvents !== 'function')
        return undefined;
    try {
        const events = session.snapshotEvents();
        for (let i = events.length - 1; i >= 0; i--) {
            if (events[i]?.type !== 'subagent/descriptor')
                continue;
            const label = descriptorLabel(events[i].data);
            if (label !== undefined)
                return label;
        }
    }
    catch {
        /* 读不到就放弃 label 兜底 */
    }
    return undefined;
}
/** 从 cordis ctx 读宿主 projection（`sessionProjections.snapshot(session,['subagent'])`）。 */
export function identityOfFromContext(ctx) {
    if (!ctx || typeof ctx.get !== 'function')
        return undefined;
    try {
        const projections = ctx.get('sessionProjections');
        if (!projections || typeof projections.snapshot !== 'function')
            return undefined;
        return (session) => {
            try {
                const snap = projections.snapshot?.(session, ['subagent']);
                const sub = snap?.values?.subagent;
                return sub && typeof sub.label === 'string' ? { label: sub.label } : null;
            }
            catch {
                return null;
            }
        };
    }
    catch {
        return undefined;
    }
}
function denyMessage(name, allowed) {
    if (allowed.length === 0) {
        return `后台提取器禁用工具调用（拒绝 ${name}）：只返回 JSON，不执行任何工具。`;
    }
    return `后台提取器只允许 memory 只读/写工具（${allowed.join(', ')}），拒绝 ${name}。`;
}
export function createExtractorGuard(opts = {}) {
    const labels = opts.labels ?? new Set([DEFAULT_LABEL]);
    const allowedNow = () => {
        let raw = [];
        try {
            raw = opts.allowedTools?.() ?? [];
        }
        catch {
            raw = [];
        }
        return filterMemoryOnly(Array.isArray(raw) ? raw : []);
    };
    const owned = new WeakSet();
    const ownedIds = new Set();
    const claim = (value) => {
        if (value && typeof value === 'object')
            owned.add(value);
    };
    const claimAgent = (agent) => {
        if (!agent)
            return;
        claim(agent);
        if (agent.session)
            claim(agent.session);
    };
    const isOwnedId = (agent) => {
        if (ownedIds.size === 0)
            return false;
        if (typeof agent.id === 'string' && ownedIds.has(agent.id))
            return true;
        const session = agent.session;
        if (session) {
            if (typeof session.id === 'string' && ownedIds.has(session.id))
                return true;
            if (typeof session.header?.id === 'string' && ownedIds.has(session.header.id))
                return true;
        }
        return false;
    };
    const isOwned = (agent) => {
        if (!agent)
            return false;
        if (isOwnedId(agent))
            return true;
        if (owned.has(agent))
            return true;
        if (agent.session && owned.has(agent.session))
            return true;
        return false;
    };
    const guard = ((execution) => {
        const agent = execution?.agent;
        const name = typeof execution?.name === 'string' ? execution.name : '';
        if (!agent || name === '')
            return undefined;
        const ownedNow = isOwned(agent);
        if (!ownedNow) {
            // label 兜底：descriptor 事件可能晚于 agent 对象到达
            const label = lastDescriptorLabel(agent.session, opts.identityOf);
            if (!label || !labels.has(label))
                return undefined; // 不是提取器 → 放行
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
    });
    guard.own = (agent) => {
        claimAgent(agent);
    };
    guard.ownId = (id) => {
        const key = String(id ?? '').trim();
        if (key === '')
            return () => { };
        ownedIds.add(key);
        return () => {
            ownedIds.delete(key);
        };
    };
    guard.recognize = (session, event) => {
        if (!session || !event)
            return;
        if (event.type !== 'subagent/descriptor')
            return;
        const label = descriptorLabel(event.data);
        if (label !== undefined && labels.has(label))
            claim(session);
    };
    guard.isOwned = (agent) => isOwned(agent);
    guard.allowed = () => allowedNow();
    return guard;
}
/**
 * 在插件 scope 装一份 guard，并在 `agent/created` 时给提取器子 Agent 自己的 ctx scope 再装一份
 * （BTW 同款：子 Agent 的工具集是它自己的 scope，插件 scope 的守卫靠继承也可能漏）。
 */
export function installExtractorGuard(ctx, guard = createExtractorGuard({ identityOf: identityOfFromContext(ctx) })) {
    const disposers = [];
    const childReleases = new Map();
    let disposed = false;
    if (typeof ctx.tools?.guard === 'function') {
        disposers.push(ctx.tools.guard(guard));
    }
    const armChild = (agent) => {
        if (!agent || !guard.isOwned(agent))
            return;
        if (childReleases.has(agent))
            return;
        try {
            const childGuard = agent.ctx?.tools?.guard;
            if (typeof childGuard === 'function') {
                const release = childGuard.call(agent.ctx?.tools, guard);
                if (typeof release === 'function')
                    childReleases.set(agent, release);
            }
        }
        catch {
            /* 子 scope 装不上时插件 scope 的 guard 仍是兜底 */
        }
    };
    if (typeof ctx.on === 'function') {
        disposers.push(ctx.on('agent/created', (...args) => {
            const payload = args[0];
            armChild(payload?.agent);
            return undefined;
        }));
        disposers.push(ctx.on('session/event', (...args) => {
            const [session, event] = args;
            if (session && event)
                guard.recognize(session, event);
            return undefined;
        }));
    }
    return {
        guard,
        async dispose() {
            if (disposed)
                return;
            disposed = true;
            for (const release of childReleases.values()) {
                try {
                    release();
                }
                catch {
                    /* 忽略 */
                }
            }
            childReleases.clear();
            for (const release of disposers.reverse()) {
                try {
                    release();
                }
                catch {
                    /* 忽略 */
                }
            }
        },
    };
}
