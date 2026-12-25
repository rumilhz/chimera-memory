/**
 * src/extract/seed.ts -- 从**已落库的 episodes + 项目档案/文档**重建提取器输入
 *
 * 与 docs/28 §6.4 的 seed 方案有一处刻意不同（lead 2026-11-20 定）：
 *   **不用 fork seed、不读父会话的在飞上下文。**
 *   原因：
 *     1. 提取是后台异步的，父轮可能已关、可能已 rebind 项目，甚至可能跨进程重启；
 *        读在飞事件会让"同一轮"两次提取拿到不同输入，幂等和复现都做不到。
 *     2. 传到子会话的上下文越少，隐私面越小；我们只需要"这一窗口发生了什么"。
 *   代价：模型看不到当前轮的 system prompt/工具 schema；对"抽 durable 事实"够用。
 *
 * 本文件是**纯函数 + 只读 SQL/文件**：不 import DSH/cordis，不写库、不写会话。
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import type { MemoryRow } from '../types.ts';
import type { Store } from '../core/store.ts';
import { readBodyTextFor } from '../core/store.ts';
import { workspaceKey } from '../project/registry.ts';
import { recallAll } from '../recall/index.ts';
import type { EmbedClientLike } from '../recall/vector.ts';
import type {
  ExistingMemoryLite,
  ExtractConfig,
  ExtractSeed,
  ExtractTrigger,
  ProjectContextLite,
  SeedEpisode,
} from './types.ts';

// ---------------------------------------------------------------- 常量
/** 框架文本（宿主每轮追加），不是人在说话 */
const BOILERPLATE_RE =
  /^\s*(<system-reminder>|<available_skills>|<goal_round>|Current runtime context|Objective:)/i;
/** 主 Agent 给子代理的任务提示（被当成 user 句子记进来的情况） */
const SUBAGENT_TASK_RE = /^\s*(你在\s|你是\s|You are\s|Task:)/;
/** assistant 的过程播报，不是可复用知识 */
const PROCESS_NARRATION_RE = /^\s*(本轮|这轮|安全进展)/;

/** 项目文档白名单：只看约定俗成的几份，不做递归扫描（成本/隐私都更可控） */
const ROOT_DOC_NAMES = ['README.md', 'README.zh-CN.md', 'AGENTS.md', 'PROJECT.md', 'CLAUDE.md'];
const DOCS_SUBDIR = 'docs';
const MAX_DOC_FILES = 8;
/** 单文件超过这个大小直接跳过（避免把日志/构建产物读进来） */
const MAX_DOC_BYTES = 256 * 1024;

// ---------------------------------------------------------------- episodes
export interface EpisodeRow {
  id: number;
  session_id: string;
  turn: number;
  ts: string;
  role: string;
  kind: string | null;
  text: string;
  tool_name: string | null;
  meta: string | null;
}

function toEpisodeRow(r: Record<string, unknown>): EpisodeRow {
  const num = (v: unknown): number => (typeof v === 'number' ? v : Number(v ?? 0) || 0);
  const str = (v: unknown): string => (v === null || v === undefined ? '' : String(v));
  return {
    id: num(r.id),
    session_id: str(r.session_id),
    turn: num(r.turn),
    ts: str(r.ts),
    role: str(r.role),
    kind: r.kind === null || r.kind === undefined ? null : String(r.kind),
    text: str(r.text),
    tool_name: r.tool_name === null || r.tool_name === undefined ? null : String(r.tool_name),
    meta: r.meta === null || r.meta === undefined ? null : String(r.meta),
  };
}

/** 读窗口内全部 episode（含被 prompt 过滤掉的，证据校验要用完整集合）。 */
export function readEpisodes(
  store: Store,
  opts: { sessionId: string; turnFrom: number; turnTo: number; maxEpisodes: number },
): EpisodeRow[] {
  if (!opts.sessionId) return [];
  const rows = store.database
    .prepare(
      `SELECT id, session_id, turn, ts, role, kind, text, tool_name, meta
         FROM episodes
        WHERE session_id = ? AND turn >= ? AND turn <= ?
        ORDER BY turn ASC, id ASC`,
    )
    .all(opts.sessionId, opts.turnFrom, opts.turnTo) as Record<string, unknown>[];
  const mapped = rows.map(toEpisodeRow);
  if (mapped.length <= opts.maxEpisodes) return mapped;
  // 超上限保最新（旧轮由更早的 job 覆盖；这里只截断 prompt 输入，不影响证据校验）
  return mapped.slice(mapped.length - opts.maxEpisodes);
}

/** prompt 里要丢掉的 episode：框架块 / 子代理任务 / 过程播报 / 空白。 */
export function shouldSkipEpisode(row: EpisodeRow): boolean {
  const text = String(row.text ?? '').trim();
  if (text === '') return true;
  if (row.role === 'user' && (BOILERPLATE_RE.test(text) || SUBAGENT_TASK_RE.test(text))) return true;
  if (row.role === 'assistant' && PROCESS_NARRATION_RE.test(text)) return true;
  return false;
}

function clip(text: string, max: number): string {
  const s = String(text ?? '').replace(/\r\n/g, '\n').trim();
  if (s.length <= max) return s;
  return s.slice(0, max) + '\n…[截断]';
}

function episodeText(row: SeedEpisode, max: number): string {
  const body = clip(row.text, max);
  if (row.role === 'tool') {
    const name = row.toolName || 'tool';
    return `[工具 ${name}] ${body.replace(/\n/g, '\n  ')}`;
  }
  return body.replace(/\n/g, '\n  ');
}

/** 供证据校验/调试用的预算内视图。 */
export function toSeedEpisode(row: EpisodeRow): SeedEpisode {
  return {
    id: row.id,
    turn: row.turn,
    ts: row.ts,
    role: row.role,
    kind: row.kind,
    text: row.text,
    toolName: row.tool_name,
    meta: row.meta,
  };
}

// ---------------------------------------------------------------- 项目上下文
/** 与 types.ts 的 ProjectContextLite 同形（本文件是构造方）。 */
export type ProjectContext = ProjectContextLite;

interface ProjectRowLike {
  key: string;
  name: string;
  kind: string;
  root_paths: string;
  summary: string;
  root_memory_id: string | null;
}

function projectRow(store: Store, key: string): ProjectRowLike | null {
  const r = store.database
    .prepare('SELECT key, name, kind, root_paths, summary, root_memory_id FROM projects WHERE key = ?')
    .get(key) as Record<string, unknown> | undefined;
  if (!r) return null;
  const str = (v: unknown): string => (v === null || v === undefined ? '' : String(v));
  return {
    key: str(r.key),
    name: str(r.name),
    kind: str(r.kind),
    root_paths: str(r.root_paths),
    summary: str(r.summary),
    root_memory_id: r.root_memory_id === null || r.root_memory_id === undefined ? null : String(r.root_memory_id),
  };
}

function parseRootPaths(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw || '[]');
    if (!Array.isArray(parsed)) return [];
    return parsed.map((x) => String(x)).filter((x) => x.trim() !== '');
  } catch {
    return [];
  }
}

function readDocFile(absPath: string, maxChars: number): string | null {
  try {
    const st = statSync(absPath);
    if (!st.isFile() || st.size > MAX_DOC_BYTES) return null;
    const text = readFileSync(absPath, 'utf8');
    if (text.trim() === '') return null;
    return clip(text, maxChars);
  } catch {
    return null;
  }
}

/** 项目 root_paths 下的约定文档（README/AGENTS/PROJECT/CLAUDE + docs/*.md，最多 8 份/总预算内）。 */
export function readProjectDocs(
  rootPaths: readonly string[],
  maxDocChars: number,
  maxTotalChars = maxDocChars * MAX_DOC_FILES,
): { path: string; text: string }[] {
  const out: { path: string; text: string }[] = [];
  const seen = new Set<string>();
  let total = 0;
  for (const raw of rootPaths) {
    if (out.length >= MAX_DOC_FILES || total >= maxTotalChars) break;
    let base: string;
    try {
      base = resolve(raw);
    } catch {
      continue;
    }
    const candidates: string[] = ROOT_DOC_NAMES.map((n) => join(base, n));
    const docsDir = join(base, DOCS_SUBDIR);
    try {
      if (existsSync(docsDir) && statSync(docsDir).isDirectory()) {
        // 只扫一层 docs/*.md；不递归（成本可控、可预期）
        for (const name of readdirSync(docsDir)) {
          if (!name.toLowerCase().endsWith('.md')) continue;
          candidates.push(join(docsDir, name));
        }
      }
    } catch {
      /* 目录不可读就跳过 */
    }
    for (const abs of candidates) {
      if (out.length >= MAX_DOC_FILES || total >= maxTotalChars) break;
      const norm = resolve(abs);
      if (seen.has(norm)) continue;
      const budgetLeft = Math.max(0, maxTotalChars - total);
      if (budgetLeft <= 0) break;
      const text = readDocFile(norm, Math.min(maxDocChars, budgetLeft));
      if (text === null) continue;
      seen.add(norm);
      total += text.length;
      out.push({ path: norm, text });
    }
  }
  return out;
}

/**
 * `readProjectDocs` 只读一层 docs/*.md；不递归（成本可控、可预期）。
 */
/** 读项目档案（只读；缺失/坏 JSON 一律降级为空，不抛）。 */
export function loadProjectContext(
  store: Store,
  projectKey: string | null,
  maxDocChars: number,
  maxDocsChars = maxDocChars * MAX_DOC_FILES,
): ProjectContext | null {
  if (!projectKey) return null;
  const p = projectRow(store, projectKey);
  if (!p) return null;
  const root = p.root_memory_id ? store.get(p.root_memory_id) : null;
  let rootBody = '';
  if (root) {
    const text = readBodyTextFor(root, store.memoryRoot);
    if (text) rootBody = clip(text, 8_000);
  }
  return {
    key: p.key,
    name: p.name,
    kind: p.kind,
    summary: p.summary,
    rootMemoryId: p.root_memory_id,
    rootTitle: root?.title ?? '',
    rootSummary: root?.summary ?? '',
    rootBody,
    docs: readProjectDocs(parseRootPaths(p.root_paths), maxDocChars, maxDocsChars),
  };
}

// ---------------------------------------------------------------- 归属
/**
 * 该 session 当前所属项目（只读，**不写 session_project**）。
 * 优先级：显式/自动绑定 → 最近 episode 的 meta.cwd 规范化成 workspace 键。
 */
export function resolveProjectKeyForSession(
  store: Store,
  sessionId: string,
  episodes: readonly SeedEpisode[],
): string | null {
  if (sessionId && sessionId !== 'unknown') {
    const row = store.database
      .prepare('SELECT project_key FROM session_project WHERE session_id = ?')
      .get(sessionId) as { project_key?: unknown } | undefined;
    if (row && typeof row.project_key === 'string' && row.project_key.trim() !== '') return row.project_key;
  }
  for (let i = episodes.length - 1; i >= 0; i--) {
    const meta = episodes[i].meta;
    if (!meta) continue;
    try {
      const parsed: unknown = JSON.parse(meta);
      const cwd = (parsed as { cwd?: unknown } | null)?.cwd;
      if (typeof cwd === 'string' && cwd.trim() !== '') return workspaceKey(cwd);
    } catch {
      /* 坏 meta 继续往前找 */
    }
  }
  return null;
}

// ---------------------------------------------------------------- 现有记忆
/** 同项目的 active 记忆（给 LLM 去重/矛盾/supersede 判断，也是 id 白名单）。 */
export function readExistingMemories(store: Store, projectKey: string | null, limit: number): ExistingMemoryLite[] {
  if (!projectKey) return [];
  const rows = store.database
    .prepare(
      `SELECT id, parent_id, kind, scope, scope_key, title, summary, confidence
         FROM memories
        WHERE state = 'active' AND scope = 'project' AND scope_key = ?
        ORDER BY updated_at DESC, id ASC
        LIMIT ?`,
    )
    .all(projectKey, Math.max(1, limit)) as Record<string, unknown>[];
  const str = (v: unknown): string => (v === null || v === undefined ? '' : String(v));
  return rows.map((r) => ({
    id: str(r.id),
    parent_id: r.parent_id === null || r.parent_id === undefined ? null : String(r.parent_id),
    kind: str(r.kind),
    scope: str(r.scope),
    scope_key: r.scope_key === null || r.scope_key === undefined ? null : String(r.scope_key),
    title: str(r.title),
    summary: str(r.summary),
    confidence: typeof r.confidence === 'number' ? r.confidence : Number(r.confidence ?? 1),
  }));
}

// ---------------------------------------------------------------- 输出契约
/**
 * 严格输出 schema —— **只作文档/测试用途，绝不传给 `startActivation`**。
 *
 * 为什么不再当 `outputSchema` 用（P0 修复，2026-11-20）：
 *   1. 宿主 `assertObjectJsonSchema` 只接受受限子集：单值 `type`、`oneOf`、
 *      `properties/required/additionalProperties`、`items`、`enum`、`const`
 *      （+ description/title/default/examples）；**`maxItems`/`minItems` 会被判
 *      “不支持的关键字”，`type: ['string','null']` 会被判“type 数组不支持”**，
 *      于是每次 startActivation 都在起子会话之前抛错 → 每个 job 都 error。
 *   2. 传了 outputSchema 后宿主会注册 `structured_output` 工具并要求模型调用它；
 *      我们的零工具 guard 会拒绝该工具，结果同样回不来。
 *   所以运行时契约只走「prompt 说明 + 纯文本 JSON」，本常量保持与宿主子集兼容，
 *   供文档和回归测试（test/extract-selftest.ts）验证；数量上限由 validateDraft 执行。
 */
export const EXTRACT_OUTPUT_JSON_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['items'],
  properties: {
    items: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['target', 'kind', 'title', 'summary', 'confidence', 'evidence'],
        properties: {
          target: { type: 'string', enum: ['child', 'root', 'cover'] },
          kind: {
            type: 'string',
            enum: ['constraint', 'fact', 'preference', 'procedure', 'warning', 'decision', 'requirement', 'env'],
          },
          title: { type: 'string' },
          summary: { type: 'string' },
          body: { type: 'string' },
          confidence: { type: 'number' },
          evidence: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['episode_id', 'quote'],
              properties: {
                episode_id: { type: 'integer' },
                quote: { type: 'string' },
              },
            },
          },
          edges: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['rel', 'dst'],
              properties: {
                rel: {
                  type: 'string',
                  enum: ['supersedes', 'contradicts', 'depends', 'refines', 'derived_from', 'parent'],
                },
                dst: { type: 'string' },
              },
            },
          },
          supersede: {
            type: 'object',
            additionalProperties: false,
            required: ['old_id'],
            properties: { old_id: { type: 'string' }, why: { type: 'string' } },
          },
          contradicts: {
            type: 'object',
            additionalProperties: false,
            required: ['old_id'],
            properties: { old_id: { type: 'string' }, why: { type: 'string' } },
          },
          // 宿主子集不支持 type 数组；可空值用 oneOf 表达。
          parent_id: { oneOf: [{ type: 'string' }, { type: 'null' }] },
        },
      },
    },
    global_candidates: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['title', 'summary', 'kind', 'evidence'],
        properties: {
          title: { type: 'string' },
          summary: { type: 'string' },
          kind: {
            type: 'string',
            enum: ['constraint', 'fact', 'preference', 'procedure', 'warning', 'decision', 'requirement', 'env'],
          },
          reason: { type: 'string' },
          evidence: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['episode_id', 'quote'],
              properties: { episode_id: { type: 'integer' }, quote: { type: 'string' } },
            },
          },
          project_count: { type: 'integer' },
          needs_scope_confirm: { type: 'boolean' },
        },
      },
    },
    notes: { type: 'string' },
  },
};

const RULES = `你是 chimera-memory 的后台记忆提取器。你的输出只进本机 SQLite 与只读面板，用户看不到你的这段话；不要写给用户看的解释。

任务：从下面的「窗口」片段里，抽取 durable（长期有效）、atomic（一条一个事实）、可验证（每句都能指回原话）、带来源的证据。
硬规则：
1. 只输出一个 JSON 对象，不要 markdown 代码块、不要前后缀。
2. 只写用户明确说过的、或用户确认过的结论；不写助手的过程播报、不写一次性状态、不写猜测。
3. 每条必须带 evidence：episode_id 必须出现在「窗口」里（用方括号里的编号），quote 必须是该 episode 原文的连续片段（可截短，但不能改写、不能拼接）。
4. 项目事实 target=child（或 root）；Global 只放进 global_candidates，绝不放进 items，也绝不声明 scope=global。
5. supersede 只用于「同一事实、单个值被明确替换」（版本号/路径/端口/布尔/模型名等），新旧必须同项目；不确定的用 contradicts，不要猜。
6. edges.dst / supersede.old_id / contradicts.old_id 只能引用「现有同项目记忆」列表里出现过的 id。
7. 没有可靠证据的条目直接不要输出；宁缺毋滥。无法归到当前项目的，不要编造项目。
8. title ≤ 40 字，summary ≤ 80 字，body ≤ 8000 字符；body 用六节 markdown（结论/上下文与当时环境/我怎么要求的/具体怎么判断/反例与边界/来源与检索线索），不确定的节写"（待补）"。
9. 疑似密钥/token/密码/私钥不要输出，连候选也不要。
10. **只以纯文本返回上面这一个 JSON 对象**：不要调用任何工具（包括 structured_output、send_message、run_code）；调用工具会被拒绝且本次提取失败。

输出形状（严格）：
{"items":[{"target":"child|root|cover","kind":"constraint|fact|preference|procedure|warning|decision|requirement|env","title":"≤40字","summary":"≤80字","body":"六节 markdown，可空","confidence":0.0,"evidence":[{"episode_id":123,"quote":"原文连续片段"}],"edges":[{"rel":"refines","dst":"mem-..."}],"supersede":{"old_id":"mem-...","why":"改成 X"},"contradicts":{"old_id":"mem-...","why":"与旧说法不同"}}],"global_candidates":[{"title":"","summary":"","kind":"preference","reason":"为什么跨项目成立","evidence":[{"episode_id":123,"quote":"..."}],"project_count":1,"needs_scope_confirm":true}],"notes":"可选"}`;

// ---------------------------------------------------------------- prompt 拼装
function renderEpisodes(episodes: readonly SeedEpisode[], config: ExtractConfig): string {
  if (episodes.length === 0) return '（窗口内没有可用 episode）';
  const lines: string[] = [];
  for (const ep of episodes) {
    const max = config.maxEpisodeChars[
      ep.role === 'user' ? 'user' : ep.role === 'assistant' ? 'assistant' : 'tool'
    ];
    const meta = ep.toolName && ep.role !== 'tool' ? ` tool=${ep.toolName}` : '';
    lines.push(`[turn ${ep.turn}][${ep.role}${meta}][episode ${ep.id}]`);
    lines.push('  ' + episodeText(ep, max));
  }
  return lines.join('\n');
}

function renderProject(project: ProjectContext | null, rootBodyChars: number): string {
  if (!project) return '（该会话没有绑定项目；只能产出 global_candidates 或空）';
  const parts: string[] = [
    `项目键：${project.key}`,
    `项目名：${project.name}（kind=${project.kind}）`,
    `项目摘要：${project.summary || '（空）'}`,
  ];
  if (project.rootTitle) parts.push(`项目根标题：${project.rootTitle}`);
  if (project.rootSummary) parts.push(`项目根摘要：${project.rootSummary}`);
  if (project.rootBody) {
    parts.push('项目根正文（节选）：');
    parts.push(clip(project.rootBody, rootBodyChars));
  }
  if (project.docs.length > 0) {
    parts.push('项目文档（节选，只作背景，不作为证据）：');
    for (const d of project.docs) {
      parts.push(`--- ${basename(d.path)} ---`);
      parts.push(d.text);
    }
  }
  return parts.join('\n');
}

function renderMemories(memories: readonly ExistingMemoryLite[]): string {
  if (memories.length === 0) return '（同项目暂无 active 记忆）';
  return memories
    .map((m) => `- ${m.id} | ${m.kind} | ${clip(m.title, 80)} | ${clip(m.summary, 120)}`)
    .join('\n');
}

/**
 * 组装提取器输入。窗口 = 当前轮 + 最近 N 轮（默认 8），字符预算默认 24k。
 *
 * @deprecated 写路径已切到 `buildReconcileSeed`（retrieve-then-reconcile：先召回项目+global，
 * 再让模型输出 add/reinforce/supersede/noop）。本函数保留给旧调用方/回放，
 * 不删除、不改签名；新代码请用 `buildReconcileSeed`。
 *
 * 预算顺序：规则/输出契约（固定）→ 项目 → 现有记忆 → episode（从新到旧填充，
 * 放不下的旧轮丢弃并在 stats.truncatedEpisodes 记数）。工具事件只保留摘要。
 */
export function buildExtractSeed(
  store: Store,
  req: { sessionId: string; turn: number; turnFrom?: number; turnTo?: number; config: ExtractConfig },
): ExtractSeed {
  const cfg = req.config;
  const turnTo = Number.isFinite(req.turnTo) ? Number(req.turnTo) : Math.max(0, Math.trunc(req.turn));
  const defaultFrom = Math.max(1, turnTo - Math.max(1, cfg.recentTurns) + 1);
  const turnFrom = Number.isFinite(req.turnFrom)
    ? Math.max(0, Math.trunc(Number(req.turnFrom)))
    : defaultFrom;

  const episodeRows = readEpisodes(store, {
    sessionId: req.sessionId,
    turnFrom,
    turnTo: Math.max(turnFrom, turnTo),
    maxEpisodes: cfg.maxEpisodes,
  });
  const episodes = episodeRows.map(toSeedEpisode);
  const projectKey = resolveProjectKeyForSession(store, req.sessionId, episodes);
  const project = loadProjectContext(store, projectKey, cfg.maxDocChars, cfg.maxDocsChars);
  const memories = readExistingMemories(store, projectKey, cfg.maxExistingMemories);

  const filtered = episodes.filter((ep) => {
    const row: EpisodeRow = {
      id: ep.id,
      session_id: req.sessionId,
      turn: ep.turn,
      ts: ep.ts,
      role: ep.role,
      kind: ep.kind,
      text: ep.text,
      tool_name: ep.toolName,
      meta: null,
    };
    return !shouldSkipEpisode(row);
  });

  const header =
    RULES +
    '\n\n## 窗口范围\n' +
    `session=${req.sessionId}  turn=${turnFrom}..${turnTo}  project=${projectKey ?? '(未绑定)'}`;
  const footer = '\n\n## 输出\n只输出 JSON（不要解释）。';
  const PROJECT_HEADER = '\n\n## 项目上下文\n';
  const MEMORY_HEADER = '\n\n## 现有同项目记忆（只能引用这里出现的 id）\n';
  const EPISODE_HEADER = '\n\n## 窗口（episode 编号可作 evidence.episode_id）\n';

  let truncatedEpisodes = 0;
  let truncatedOthers = 0;

  const projectText = renderProject(project, cfg.maxRootBodyChars);
  const memoriesText = renderMemories(memories);
  const budget = Math.max(2_000, cfg.maxInputChars);

  const compose = (projectNow: string, blocks: readonly string[]): string =>
    header +
    PROJECT_HEADER +
    projectNow +
    MEMORY_HEADER +
    memoriesText +
    EPISODE_HEADER +
    (blocks.length > 0 ? blocks.join('\n') : '（预算内没有可放下的 episode）') +
    footer;

  // 非 episode 部分已经超预算：先砍项目上下文（文档/根正文最大头），再继续放 episode。
  let projectTextNow = projectText;
  let docsChars = project?.docs.reduce((n, d) => n + d.text.length, 0) ?? 0;
  let remaining = budget - compose(projectTextNow, []).length;
  if (remaining < 0 && projectTextNow !== '') {
    const lines = projectTextNow.split('\n');
    const keep = Math.max(1, Math.floor(lines.length * 0.35));
    projectTextNow = lines.slice(0, keep).join('\n') + '\n…[项目上下文截断]';
    truncatedOthers++;
    docsChars = 0;
    remaining = budget - compose(projectTextNow, []).length;
  }

  // episode 从新到旧放，最后按时间正序输出
  const selected: SeedEpisode[] = [];
  const rendered: string[] = [];
  for (let i = filtered.length - 1; i >= 0; i--) {
    const ep = filtered[i];
    const max = cfg.maxEpisodeChars[
      ep.role === 'user' ? 'user' : ep.role === 'assistant' ? 'assistant' : 'tool'
    ];
    const text = `[turn ${ep.turn}][${ep.role}${ep.toolName && ep.role !== 'tool' ? ` tool=${ep.toolName}` : ''}][episode ${ep.id}]\n  ` +
      episodeText(ep, max);
    if (text.length + 1 > remaining) {
      truncatedEpisodes++;
      continue;
    }
    remaining -= text.length + 1;
    selected.push(ep);
    rendered.push(text);
  }
  selected.reverse();
  rendered.reverse();

  let input = compose(projectTextNow, rendered);
  // 精确兜底：拼接头部与实际字符数的差异（分隔符/标题长度）一律在这里收敛
  while (input.length > budget && rendered.length > 0) {
    rendered.shift();
    selected.shift();
    truncatedEpisodes++;
    input = compose(projectTextNow, rendered);
  }

  return {
    sessionId: req.sessionId,
    turnFrom,
    turnTo: Math.max(turnFrom, turnTo),
    projectKey,
    episodes,
    existingMemories: memories,
    project,
    input,
    stats: {
      episodes: selected.length,
      episodeChars: selected.reduce((n, e) => n + e.text.length, 0),
      docs: project?.docs.length ?? 0,
      docChars: docsChars,
      existingMemories: memories.length,
      chars: input.length,
      truncatedEpisodes,
      truncatedOthers,
    },
  };
}

// ================================================================ reconcile seed（写路径）
/**
 * 写路径 = **每轮 retrieve-then-reconcile**（lead 2026-11-21 定）：
 *
 *   1) retrieve：用现有召回模块（src/recall 的 recallAll）召回「当前项目 + global」，
 *      项目 8 条 + global 4 条，合并去重按 RRF 分排序、总数 ≤12（lead 2026-11-21 裁定）；
 *      query = 当前 user prompt + 最近 assistant（不是整窗，避免长句稀释）；
 *   2) reconcile：把 currentEpisode / recentAssistants / recentEpisodes / relatedMemories /
 *      项目 root 一起拼成 prompt，由模型输出 add/reinforce/supersede/noop 的 delta；
 *   3) apply：由 applyDelta 落库（本文件只读，不写库）。
 *
 * 与 buildExtractSeed 的刻意差异：
 *   - **不读项目文档**（docs）：相关性由召回给，不由文件白名单猜；读路径是
 *     「短索引 + memory_inspect 按需拉正文」，所以这里只喂标题/摘要级 relatedMemories。
 *   - **绝不注入主会话**：本函数只读 SQLite/正文文件，不 import 任何 session / 消息 API；
 *     返回对象只交给后台提取器，主对话看不到。
 *   - **backfill 复用同一个构造器**：trigger='backfill' + window={from,to} + includeGlobal=false，
 *     不写一刀式补丁，也不召回/输出 global。
 */

/** 与 types.ts 的 ExtractTrigger 同义；单独用具名，读代码时能看出这是写路径的触发来源。 */
export type ReconcileTrigger = ExtractTrigger;

/** 召回结果里的一条「相关记忆」——只带短索引字段，不带正文（正文走 memory_inspect）。 */
export interface RelatedMemory {
  id: string;
  scope: string;
  scopeKey: string | null;
  kind: string;
  title: string;
  summary: string;
  confidence: number;
  domains: string[];
  layer: string;
  state: string;
  updatedAt: string;
  /** recallAll 的 RRF 融合分（越大越相关；仅用于排序/观测，不写库） */
  score: number;
  routes: string[];
}

/** 项目根记忆的短视图（给提取器做归属/口径上下文，不含证据）。 */
export interface ReconcileRoot {
  id: string;
  title: string;
  summary: string;
}

/** 一次召回的观测信息（写进 seed.recall，供 diag/测试核对，不进 prompt 正文）。 */
export interface ReconcileRecallInfo {
  attempted: boolean;
  query: string;
  /** 项目内召回的配额（默认 8） */
  projectTopK: number;
  /** global 召回配额（默认 4；backfill 恒 0） */
  globalTopK: number;
  includeGlobal: boolean;
  /** 最终返回的 relatedMemories 里 project/global 各多少条 */
  projectHits: number;
  globalHits: number;
  fused: number;
  admitted: number;
  tookMs: number;
  channels: Record<string, number>;
  notes: string[];
}

export interface ReconcileSeedStats {
  episodes: number;
  episodeChars: number;
  currentPromptChars: number;
  relatedMemories: number;
  projectMemories: number;
  globalMemories: number;
  rootChars: number;
  chars: number;
  truncatedEpisodes: number;
  truncatedMemories: number;
  recallMs: number;
}

/** reconcile 写路径的完整输入（buildReconcileSeed 的返回值）。 */
export interface ReconcileSeed {
  sessionId: string;
  turn: number;
  turnFrom: number;
  turnTo: number;
  trigger: ReconcileTrigger;
  includeGlobal: boolean;
  projectKey: string | null;
  /** 当前轮（窗口末轮）最后一条 user episode；窗口没有 user 时为 null。 */
  currentEpisode: SeedEpisode | null;
  /** 当前 user prompt 原文（已按预算截断；用于召回 query 与观测）。 */
  currentPrompt: string;
  /** 最近 N 条 assistant episode（新→旧；用于 query 拼接）。 */
  recentAssistants: SeedEpisode[];
  /** 窗口内通过过滤的 episode（时间正序，**含** currentEpisode）。 */
  recentEpisodes: SeedEpisode[];
  /** 窗口内全部 episode（含框架文本等被 prompt 过滤掉的；apply 证据校验用完整集合）。 */
  episodes: SeedEpisode[];
  relatedMemories: RelatedMemory[];
  /**
   * 同项目 active 记忆（project scope）。
   * 来自「读现有记忆」而不是召回：给 legacy 适配/apply 白名单与去重用，避免模型引用白名单外 id。
   */
  existingMemories: ExistingMemoryLite[];
  root: ReconcileRoot | null;
  /** 项目档案短视图（docs 恒为空：reconcile 不读项目文档）。 */
  project: ProjectContextLite | null;
  /** 实际发给召回的 query。 */
  query: string;
  /** 拼好的完整 prompt 正文（规则 + 相关记忆 + root + 窗口）。 */
  input: string;
  recall: ReconcileRecallInfo;
  stats: ReconcileSeedStats;
}

export interface ReconcileSeedOptions {
  sessionId: string;
  turn: number;
  /** 窗口起点；缺省 = max(1, turnTo - 8 + 1) */
  turnFrom?: number;
  /** 窗口终点；缺省 = turn */
  turnTo?: number;
  /** 显式窗口（backfill 用；优先于 turnFrom/turnTo）。 */
  window?: { from?: number; to?: number };
  trigger?: ReconcileTrigger;
  /** 是否召回/使用 global。缺省 = trigger !== 'backfill'（backfill 恒不碰 global）。 */
  includeGlobal?: boolean;
  /** 项目内召回条数（默认 8；契约 5-10 有实测意义）。 */
  projectTopK?: number;
  /** global 召回条数（默认 4；backfill 恒 0）。 */
  globalTopK?: number;
  /** @deprecated 用 projectTopK；保留兼容旧调用（等价于 projectTopK）。 */
  topK?: number;
  /** query 里拼多少条最近 assistant（默认 2）。 */
  recentAssistants?: number;
  /** 可选 embed 客户端（recall B 路）；缺省只走字面/精确/标签。 */
  client?: EmbedClientLike | null;
  domains?: string[];
  hostId?: string;
  now?: Date;
  /** 显式项目键（缺省从 session_project / episode meta.cwd 推断）。 */
  projectKey?: string | null;
  maxInputChars?: number;
  maxEpisodes?: number;
  maxEpisodeChars?: Partial<{ user: number; assistant: number; tool: number }>;
  maxCurrentPromptChars?: number;
  maxRecentAssistantChars?: number;
  maxRelatedChars?: number;
  maxRootChars?: number;
  maxExistingMemories?: number;
  /** false = 完全不召回（单测/排障用；此时 relatedMemories=[]）。 */
  recall?: boolean;
}

export const RECONCILE_SEED_DEFAULTS = {
  /** 项目内召回条数（默认 8；与 RRF_ROUTE_DEPTH=10 同量级） */
  projectTopK: 8,
  /** global 召回条数（默认 4） */
  globalTopK: 4,
  /** 合并去重后的相关记忆总上限：项目 8 + global 4 ≤ 12 */
  maxRelatedTotal: 12,
  recentAssistants: 2,
  maxInputChars: 24_000,
  maxEpisodes: 300,
  maxCurrentPromptChars: 800,
  maxRecentAssistantChars: 400,
  /** relatedMemories 单行渲染预算（标题+摘要+元信息） */
  maxRelatedChars: 220,
  maxRootChars: 2_000,
  maxExistingMemories: 60,
  maxEpisodeChars: { user: 2_000, assistant: 1_500, tool: 400 },
} as const;

/** 默认窗口跨度（与 DEFAULT_EXTRACT_CONFIG.recentTurns 一致，但本模块不 import 配置对象）。 */
const RECONCILE_RECENT_TURNS = 8;

/** 项目档案短视图 + 根记忆（不读 docs）。 */
export function loadProjectBrief(
  store: Store,
  projectKey: string | null,
  maxRootChars: number,
): { project: ProjectContextLite | null; root: ReconcileRoot | null } {
  if (!projectKey) return { project: null, root: null };
  const p = projectRow(store, projectKey);
  if (!p) return { project: null, root: null };
  const rootRow: MemoryRow | null = p.root_memory_id ? store.get(p.root_memory_id) : null;
  let body = '';
  if (rootRow) {
    const text = readBodyTextFor(rootRow, store.memoryRoot);
    if (text) body = clip(text, Math.max(0, Math.trunc(maxRootChars)));
  }
  const root: ReconcileRoot | null = rootRow
    ? { id: rootRow.id, title: rootRow.title, summary: rootRow.summary }
    : null;
  return {
    root,
    project: {
      key: p.key,
      name: p.name,
      kind: p.kind,
      summary: p.summary,
      rootMemoryId: p.root_memory_id,
      rootTitle: rootRow?.title ?? '',
      rootSummary: rootRow?.summary ?? '',
      rootBody: body,
      // 刻意不读项目文档：读路径是短索引 + memory_inspect，不在写路径重复喂文档
      docs: [],
    },
  };
}

/**
 * 召回 query = 当前 user prompt + 最近 assistant。
 * 为什么不是整窗：窗口里旧轮会把 query 稀释成"什么都相关"，召回的 RRF 名次反而更差。
 */
export function composeReconcileQuery(
  currentPrompt: string,
  assistants: readonly SeedEpisode[],
  limits: { currentPromptChars?: number; assistantChars?: number } = {},
): string {
  const cur = clip(
    currentPrompt,
    limits.currentPromptChars ?? RECONCILE_SEED_DEFAULTS.maxCurrentPromptChars,
  );
  const parts: string[] = [];
  if (cur !== '') parts.push(cur);
  for (const a of assistants) {
    const text = clip(a.text, limits.assistantChars ?? RECONCILE_SEED_DEFAULTS.maxRecentAssistantChars);
    if (text !== '') parts.push(text);
  }
  return parts.join('\n').trim();
}

function toRelated(row: MemoryRow, hit: { score?: number; routes?: readonly string[]; route?: string }): RelatedMemory {
  const score = typeof hit.score === 'number' && Number.isFinite(hit.score) ? hit.score : 0;
  const routes = Array.isArray(hit.routes)
    ? hit.routes.map(String)
    : typeof hit.route === 'string' && hit.route !== ''
      ? [hit.route]
      : [];
  return {
    id: row.id,
    scope: row.scope,
    scopeKey: row.scope_key,
    kind: row.kind,
    title: row.title,
    summary: row.summary,
    confidence: row.confidence,
    domains: row.domains,
    layer: row.layer,
    state: row.state,
    updatedAt: row.updated_at,
    score,
    routes,
  };
}

function emptyRecallInfo(
  query: string,
  projectTopK: number,
  globalTopK: number,
  includeGlobal: boolean,
): ReconcileRecallInfo {
  return {
    attempted: false,
    query,
    projectTopK,
    globalTopK,
    includeGlobal,
    projectHits: 0,
    globalHits: 0,
    fused: 0,
    admitted: 0,
    tookMs: 0,
    channels: { lexical: 0, vector: 0, exact: 0, tag: 0 },
    notes: [],
  };
}

/**
 * 召回相关记忆（项目 + global 由 admit 统一准入：global 恒通过 scope 检查）。
 *
 * 不抛错：召回是写路径的"输入增强"，挂了就退化成无相关记忆（模型只能 add/noop），
 * 但会把原因记进 recall.notes，绝不静默假装"没有相关记忆"。
 */
async function recallRelatedMemories(
  store: Store,
  query: string,
  opts: {
    projectKey: string | null;
    projectTopK: number;
    globalTopK: number;
    includeGlobal: boolean;
    client?: EmbedClientLike | null;
    domains?: string[];
    hostId?: string;
    now: Date;
  },
): Promise<{ related: RelatedMemory[]; info: ReconcileRecallInfo }> {
  const info = emptyRecallInfo(query, opts.projectTopK, opts.globalTopK, opts.includeGlobal);
  if (query === '') {
    info.notes.push('empty_query：当前窗口没有可用 user/assistant 文本，本轮不召回');
    return { related: [], info };
  }
  const wantProject = Math.max(1, Math.trunc(opts.projectTopK));
  const wantGlobal = opts.includeGlobal ? Math.max(0, Math.trunc(opts.globalTopK)) : 0;
  // 多取一些兜住"项目条目挤掉 global/被准入砍掉"的情况；配额仍按 project/global 分别执行。
  const requestK = Math.min(200, Math.max(wantProject + wantGlobal, wantProject * 3) + 8);
  try {
    const res = await recallAll({
      store,
      client: opts.client ?? null,
      query,
      domains: Array.isArray(opts.domains) ? opts.domains : [],
      scopeKey: opts.projectKey,
      scope: 'project',
      // strictScope 只限制"非 global 条目"的 scope，global 仍按契约恒准入
      strictScope: true,
      hostId: opts.hostId ?? '',
      k: requestK,
      now: opts.now,
    });
    info.attempted = true;
    info.fused = Number(res.stats.fused ?? 0) || 0;
    info.admitted = Number(res.stats.admitted ?? 0) || 0;
    info.tookMs = Number(res.stats.tookMs ?? 0) || 0;
    info.channels = {
      lexical: Number(res.stats.channels?.lexical ?? 0) || 0,
      vector: Number(res.stats.channels?.vector ?? 0) || 0,
      exact: Number(res.stats.channels?.exact ?? 0) || 0,
      tag: Number(res.stats.channels?.tag ?? 0) || 0,
    };
    info.notes.push(...(Array.isArray(res.stats.notes) ? res.stats.notes.map(String) : []));

    // 项目配额 + global 配额分别取（契约：项目 8 + global 4），再合并去重按 RRF 排序 ≤12。
    const project: RelatedMemory[] = [];
    const globals: RelatedMemory[] = [];
    const seen = new Set<string>();
    for (const hit of res.hits) {
      if (seen.has(hit.id)) continue;
      const row = store.get(hit.id);
      if (!row) continue;
      if (row.scope === 'global') {
        if (!opts.includeGlobal || globals.length >= wantGlobal) continue;
        seen.add(hit.id);
        globals.push(toRelated(row, hit));
      } else {
        if (project.length >= wantProject) continue;
        seen.add(hit.id);
        project.push(toRelated(row, hit));
      }
      if (project.length >= wantProject && globals.length >= wantGlobal) break;
    }
    const related = [...project, ...globals]
      .sort((a, b) => (b.score !== a.score ? b.score - a.score : a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .slice(0, RECONCILE_SEED_DEFAULTS.maxRelatedTotal);
    info.projectHits = related.filter((m) => m.scope !== 'global').length;
    info.globalHits = related.filter((m) => m.scope === 'global').length;
    return { related, info };
  } catch (error) {
    info.notes.push(`recall_failed：${error instanceof Error ? error.message : String(error)}`);
    return { related: [], info };
  }
}

// ---------------------------------------------------------------- prompt
/** 输出契约（模型只看这段 + 数据；**不传 outputSchema**，见 extract.ts 注释）。 */
export const RECONCILE_RULES = `你是 chimera-memory 的后台记忆提取/对齐器（reconcile）。你的输出只进本机 SQLite 与只读面板，用户看不到这段话；不要写给用户看的解释。

目标：读「窗口」和「相关记忆」，把这一轮值得长期保留的事实对齐到现有记忆图：新增、加固、替换或不动。

硬规则：
1. 只输出一个 JSON 对象（纯文本，不要 markdown 代码块、不要前后缀、不要调用任何工具）。
2. 每条必须带 evidence：episodeId 必须是「窗口」里出现过的编号；quote 必须是该 episode 原文的连续片段（可截短，不能改写、不能拼接）。
3. op 只能是 add / reinforce / supersede / noop：
   - add：窗口里有新的、可复用的事实，且相关记忆里没有覆盖它；
   - reinforce：相关记忆里已有同一条事实（**必须填 memoryId**），这轮又出现了支持它的原话；只补证据，不改写旧条；
   - supersede：相关记忆里同一条事实的单个值被明确替换（**必须填 memoryId**；版本号/路径/端口/布尔/模型名等）。只在新旧同项目、旧条仍 active、且你确信时使用；
   - noop：窗口没有 durable 内容，或已被相关记忆覆盖且没有新证据。
4. 不确定、临时、调试性质的内容（含"临时/暂定/暂时/调试/debug/TODO/FIXME/待定"等措辞）**不要用 supersede**；照常写 add 或 reinforce 并把 confidence 压低（<0.8）。系统会把低置信或临时措辞标成 conflicting，只进待审候选，不会自动替换旧记忆。
5. 只处理当前项目（project）内的事实。相关记忆里的 [global] 只作上下文：不要 reinforce/supersede global，也不要新增 global。补档模式（mode=backfill）不召回 global，也不得引用 global id。
6. 疑似密钥/token/密码/私钥一律不要输出（连候选也不要）。
7. title ≤ 40 字，summary ≤ 80 字；body 可选（六节 markdown：结论/上下文与当时环境/我怎么要求的/具体怎么判断/反例与边界/来源与检索线索），不确定的节写"（待补）"。
8. 没有可靠证据的条目直接不要输出；宁缺毋滥。窗口没有值得记的内容就输出 {"items":[]}。

输出形状（严格，字段名按此写；可选字段可省略）：
{"items":[{"op":"add","memoryId":"mem-...（reinforce/supersede 必填）","title":"≤40字","summary":"≤80字","kind":"fact|constraint|preference|procedure|warning|decision|requirement|env|project","topic":"短主题（可选）","body":"可选，六节 markdown","evidence":[{"episodeId":123,"turn":2,"quote":"原文连续片段"}],"confidence":0.9,"validFrom":"可选 ISO 时间","conflicting":false,"reason":"可选：为什么"}],"notes":"可选"}`;

/** 补档窗口附加规则（只在该 seed 上追加，不改主规则）。 */
export const RECONCILE_BACKFILL_RULES = `补档窗口补充规则（mode=backfill）：本轮是历史窗口补档，窗口可能跨多轮；只处理当前项目事实，不召回/不输出 global；同一事实在多轮里反复出现时合并成一条 add/reinforce，evidence 可给多条；不要因为"轮次旧"就丢掉仍然有效的结论。`;

function renderRelatedMemories(list: readonly RelatedMemory[], maxChars: number): { text: string; truncated: number } {
  if (list.length === 0) {
    return { text: '（召回为空：本轮没有相关记忆；只能 add 或 noop，不要编造 memoryId）', truncated: 0 };
  }
  let truncated = 0;
  const lines = list.map((m) => {
    const scope = m.scope === 'global' ? 'global' : 'project';
    const base = `- ${m.id} | [${scope}] | ${m.kind} | confidence ${m.confidence.toFixed(2)} | ${m.title} | ${m.summary}`;
    if (base.length <= maxChars) return base;
    truncated++;
    return base.slice(0, Math.max(0, maxChars - 1)) + '…';
  });
  return { text: lines.join('\n'), truncated };
}

function renderProjectRoot(
  root: ReconcileRoot | null,
  project: ProjectContextLite | null,
  maxChars: number,
): string {
  if (!project) return '（该会话没有绑定项目：不要产出项目记忆；没有可对齐目标时只输出 {"items":[]}）';
  const parts: string[] = [
    `项目键：${project.key}`,
    `项目名：${project.name}（kind=${project.kind}）`,
    `项目摘要：${project.summary || '（空）'}`,
  ];
  if (root) {
    parts.push(`根记忆：${root.id} | ${root.title} | ${root.summary}`);
    if (project.rootBody) {
      parts.push('根正文（节选，只作背景，不作为证据）：');
      parts.push(clip(project.rootBody, Math.max(0, maxChars)));
    }
  } else {
    parts.push('（该项目没有根记忆：没有可挂靠的父节点，模型只可 add，落库由 apply 决定是否转候选）');
  }
  return parts.join('\n');
}

function renderEpisodeBlock(ep: SeedEpisode, maxChars: number): string {
  const text = episodeText(ep, maxChars);
  const meta = ep.toolName && ep.role !== 'tool' ? ` tool=${ep.toolName}` : '';
  return `[turn ${ep.turn}][${ep.role}${meta}][episode ${ep.id}]\n  ${text}`;
}

/**
 * 构建 reconcile seed（**async**：B 路召回需要把 query 变成向量）。
 *
 * 预算顺序：规则/输出契约（固定）→ 相关记忆 → 项目根 → 窗口 episode（从新到旧填充，
 * 放不下的旧轮丢弃并记 stats.truncatedEpisodes）。相关记忆放不下时从尾部（最不相关）丢。
 */
export async function buildReconcileSeed(store: Store, opts: ReconcileSeedOptions): Promise<ReconcileSeed> {
  const d = RECONCILE_SEED_DEFAULTS;
  const trigger: ReconcileTrigger = opts.trigger ?? 'turn';
  const rawTurn = Math.trunc(Number(opts.turn));
  const turn = Number.isFinite(rawTurn) && rawTurn >= 0 ? rawTurn : 0;
  const toFromWindow = opts.window?.to;
  const fromFromWindow = opts.window?.from;
  const turnToRaw = toFromWindow !== undefined && Number.isFinite(Number(toFromWindow)) ? Number(toFromWindow) : (Number.isFinite(Number(opts.turnTo)) ? Number(opts.turnTo) : turn);
  const turnTo = Math.max(0, Math.trunc(turnToRaw));
  const turnFromRaw =
    fromFromWindow !== undefined && Number.isFinite(Number(fromFromWindow))
      ? Number(fromFromWindow)
      : Number.isFinite(Number(opts.turnFrom))
        ? Number(opts.turnFrom)
        : Math.max(1, turnTo - RECONCILE_RECENT_TURNS + 1);
  const turnFrom = Math.max(0, Math.trunc(turnFromRaw));
  const windowFrom = Math.min(turnFrom, turnTo);
  const windowTo = Math.max(turnFrom, turnTo);
  const includeGlobal = opts.includeGlobal === undefined ? trigger !== 'backfill' : opts.includeGlobal === true;
  const intOr = (value: unknown, fallback: number, min: number, max: number): number => {
    const n = Number(value);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, Math.trunc(n)));
  };
  const projectTopK = intOr(opts.projectTopK ?? opts.topK, d.projectTopK, 1, 50);
  const globalTopK = includeGlobal ? intOr(opts.globalTopK, d.globalTopK, 0, 50) : 0;
  const now = opts.now instanceof Date && Number.isFinite(opts.now.getTime()) ? opts.now : new Date();
  const maxEpisodes = Math.max(1, Math.trunc(Number(opts.maxEpisodes ?? d.maxEpisodes) || d.maxEpisodes));
  const episodeLimits = {
    user: Math.max(0, Math.trunc(Number(opts.maxEpisodeChars?.user ?? d.maxEpisodeChars.user) || d.maxEpisodeChars.user)),
    assistant: Math.max(0, Math.trunc(Number(opts.maxEpisodeChars?.assistant ?? d.maxEpisodeChars.assistant) || d.maxEpisodeChars.assistant)),
    tool: Math.max(0, Math.trunc(Number(opts.maxEpisodeChars?.tool ?? d.maxEpisodeChars.tool) || d.maxEpisodeChars.tool)),
  };
  const budget = Math.max(4_000, Math.trunc(Number(opts.maxInputChars ?? d.maxInputChars) || d.maxInputChars));

  // 1) 窗口 episode（完整集合，证据校验要用）
  const episodeRows = readEpisodes(store, {
    sessionId: opts.sessionId,
    turnFrom: windowFrom,
    turnTo: windowTo,
    maxEpisodes,
  });
  const episodes = episodeRows.map(toSeedEpisode);
  const projectKey =
    opts.projectKey !== undefined ? opts.projectKey : resolveProjectKeyForSession(store, opts.sessionId, episodes);

  // 2) 过滤（框架文本/子代理任务/过程播报不进 prompt，但留在 episodes 里做证据校验）
  const filtered = episodes.filter(
    (ep) =>
      !shouldSkipEpisode({
        id: ep.id,
        session_id: opts.sessionId,
        turn: ep.turn,
        ts: ep.ts,
        role: ep.role,
        kind: ep.kind,
        text: ep.text,
        tool_name: ep.toolName,
        meta: null,
      }),
  );

  // 3) 当前 user prompt：窗口末轮的 user episode；末轮没有就取窗口内最后一条 user
  const currentEpisode =
    [...filtered].reverse().find((ep) => ep.role === 'user' && ep.turn === windowTo) ??
    [...filtered].reverse().find((ep) => ep.role === 'user') ??
    null;
  const currentPrompt = currentEpisode
    ? clip(currentEpisode.text, d.maxCurrentPromptChars).trim()
    : '';
  const recentAssistantsRaw = filtered.filter(
    (ep) => ep.role === 'assistant' && (currentEpisode === null || ep.id !== currentEpisode.id),
  );
  const recentAssistants = recentAssistantsRaw
    .slice(Math.max(0, recentAssistantsRaw.length - Math.max(0, Math.trunc(opts.recentAssistants ?? d.recentAssistants))))
    .reverse();

  // 4) 召回（项目 + global；backfill 不碰 global）
  const query = composeReconcileQuery(currentPrompt, recentAssistants, {
    currentPromptChars: d.maxCurrentPromptChars,
    assistantChars: d.maxRecentAssistantChars,
  });
  const recall =
    opts.recall === false
      ? await Promise.resolve({
          related: [] as RelatedMemory[],
          info: emptyRecallInfo(query, projectTopK, globalTopK, includeGlobal),
        })
      : await recallRelatedMemories(store, query, {
          projectKey,
          projectTopK,
          globalTopK,
          includeGlobal,
          client: opts.client ?? null,
          domains: opts.domains,
          hostId: opts.hostId ?? '',
          now,
        });

  // 5) 项目根 + 同项目 active 记忆（apply 白名单）
  const { project, root } = loadProjectBrief(store, projectKey, d.maxRootChars);
  const existingMemories = readExistingMemories(store, projectKey, opts.maxExistingMemories ?? d.maxExistingMemories);

  // 6) 拼 prompt（相关记忆 → root → 窗口；从新到旧填 episode）
  const relatedLimit = Math.max(40, Math.trunc(Number(opts.maxRelatedChars ?? d.maxRelatedChars) || d.maxRelatedChars));
  let related = recall.related;
  let relatedRender = renderRelatedMemories(related, relatedLimit);
  let rootText = renderProjectRoot(root, project, d.maxRootChars);

  const header =
    RECONCILE_RULES +
    (includeGlobal ? '' : '\n\n' + RECONCILE_BACKFILL_RULES) +
    '\n\n## 窗口范围\n' +
    `session=${opts.sessionId}  turn=${windowFrom}..${windowTo}  project=${projectKey ?? '(未绑定)'}  mode=${trigger}${includeGlobal ? '' : '（不召回 global）'}`;
  const RELATED_HEADER = '\n\n## 相关记忆（已按相关度召回；reinforce/supersede 只能引用这里出现的 id）\n';
  const ROOT_HEADER = '\n\n## 当前项目根\n';
  const EPISODE_HEADER = '\n\n## 窗口 episodes（evidence.episodeId 必须来自这里）\n';
  const footer = '\n\n## 输出\n只输出一个 JSON 对象（纯文本）。没有可记内容就输出 {"items":[]}。';

  const compose = (relatedNow: string, rootNow: string, blocks: readonly string[]): string =>
    header +
    RELATED_HEADER +
    relatedNow +
    ROOT_HEADER +
    rootNow +
    EPISODE_HEADER +
    (blocks.length > 0 ? blocks.join('\n') : '（预算内没有可放下的 episode）') +
    footer;

  const blocks = filtered.map((ep) => ({
    ep,
    text: renderEpisodeBlock(ep, episodeLimits[ep.role === 'user' ? 'user' : ep.role === 'assistant' ? 'assistant' : 'tool']),
  }));

  let remaining = budget - compose(relatedRender.text, rootText, []).length;
  const selected: { ep: SeedEpisode; text: string }[] = [];
  let truncatedEpisodes = 0;
  for (let i = blocks.length - 1; i >= 0; i--) {
    const block = blocks[i];
    if (block.text.length + 1 > remaining) {
      truncatedEpisodes++;
      continue;
    }
    remaining -= block.text.length + 1;
    selected.push(block);
  }
  selected.reverse();

  let input = compose(relatedRender.text, rootText, selected.map((s) => s.text));
  // 预算兜底 1：从最旧 episode 开始丢
  while (input.length > budget && selected.length > 0) {
    selected.shift();
    truncatedEpisodes++;
    input = compose(relatedRender.text, rootText, selected.map((s) => s.text));
  }
  // 预算兜底 2：root 正文太长就截（只保留标题/摘要级信息）
  if (input.length > budget) {
    const room = Math.max(0, budget - compose(relatedRender.text, '', selected.map((s) => s.text)).length);
    rootText = clip(rootText, Math.min(rootText.length, Math.max(0, room)));
    input = compose(relatedRender.text, rootText, selected.map((s) => s.text));
  }
  // 预算兜底 3：仍超预算就丢最不相关的相关记忆（从尾部）
  let truncatedMemories = 0;
  while (input.length > budget && related.length > 0) {
    related = related.slice(0, -1);
    truncatedMemories++;
    relatedRender = renderRelatedMemories(related, relatedLimit);
    input = compose(relatedRender.text, rootText, selected.map((s) => s.text));
  }
  // 终极兜底：只保留规则 + 窗口（仍可能因规则自身很长而超一点，直接截断会破坏 JSON 契约，
  // 所以这里明确返回可解析的短正文，而不是悄悄截半个 JSON 给模型）。
  if (input.length > budget) {
    input = compose('（预算不足：相关记忆已省略）', '（预算不足：项目根已省略）', []);
  }

  const episodeChars = selected.reduce((n, s) => n + s.ep.text.length, 0);
  const projectMemories = related.filter((m) => m.scope !== 'global').length;
  const globalMemories = related.filter((m) => m.scope === 'global').length;
  const stats: ReconcileSeedStats = {
    episodes: selected.length,
    episodeChars,
    currentPromptChars: currentPrompt.length,
    relatedMemories: related.length,
    projectMemories,
    globalMemories,
    rootChars: rootText.length,
    chars: input.length,
    truncatedEpisodes,
    truncatedMemories,
    recallMs: recall.info.tookMs,
  };
  recall.info.projectHits = projectMemories;
  recall.info.globalHits = globalMemories;

  return {
    sessionId: opts.sessionId,
    turn,
    turnFrom: windowFrom,
    turnTo: windowTo,
    trigger,
    includeGlobal,
    projectKey,
    currentEpisode,
    currentPrompt,
    recentAssistants,
    recentEpisodes: filtered,
    episodes,
    relatedMemories: related,
    existingMemories,
    root,
    project,
    query,
    input,
    recall: recall.info,
    stats,
  };
}
