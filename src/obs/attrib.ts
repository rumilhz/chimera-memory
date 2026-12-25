/**
 * src/obs/attrib.ts -- A/B/C 三信号（Spec v2 §3.7）。
 *
 *   A_inspect：memory_inspect / memory_history 成功读取 → memory_feedback(signal='inspected')（在 tools 里记）。
 *   A_cited  ：turn-stopping 时对比本轮 assistantReply 与当轮 injected + top5_not_injected：
 *              去 prompt 词后的独有实体/短语重叠，或显式引用 memory id → signal='cited'；
 *              injected 但未 cited 且未 inspected → signal='soft_negative'（待审软负例，不自动降权）。
 *   C_reused ：active 的 project lesson/rule/fact，被 cited|inspected 覆盖 ≥2 个不同 scope_key 且 ≥2 次
 *              → memory_feedback(signal='reused') + memory_proposals(PROMOTE_GLOBAL, pending)。
 *
 * 严禁把 injected 当正例；本模块只写 feedback / proposal，不改记忆 state/权重。
 */
import { closeSync, fstatSync, openSync, readSync } from 'node:fs';
import type { Store } from '../core/store.ts';
import { nowIso } from '../core/store.ts';

export interface TraceLike {
  turn?: number;
  sessionId?: string;
  injected?: Array<{ id?: string; score?: number; segment?: string; chars?: number }>;
  candidates?: Array<{ id?: string; score?: number; route?: string; rrf?: number; segs?: number[] }>;
}

export interface AttributionItem {
  id: string;
  title: string;
  summary: string;
  injected: boolean;
}

export interface AttributionResult {
  cited: string[];
  softNegative: string[];
  inspected: string[];
  citedDetail: Record<string, { method: 'explicit_id' | 'token_overlap'; tokens: string[] }>;
}

const ASCII_TOKEN = /[A-Za-z0-9][A-Za-z0-9_.:/-]{2,}/g;
const CJK_RUN = /[\u4e00-\u9fff]{2,}/g;
const STOP_CJK = new Set(['这个', '那个', '一个', '我们', '你们', '他们', '可以', '已经', '就是', '不是', '还是', '如果', '因为', '所以', '然后', '现在', '这样', '那样', '什么', '怎么', '没有', '需要', '应该', '这里', '那里', '一下', '一起', '项目', '记忆', '继续', '一步']);

const STOP_ASCII = new Set([
  'json', 'true', 'false', 'null', 'type', 'file', 'test', 'const', 'return', 'function', 'this', 'that', 'with', 'from',
  'have', 'will', 'default', 'string', 'number', 'object', 'array', 'export', 'import', 'async', 'await', 'class', 'void',
  'else', 'then', 'catch', 'throw', 'error', 'value', 'undefined', 'memory', 'note', 'data', 'text', 'code', 'node', 'yes',
  'the', 'and', 'for', 'not', 'are', 'you', 'can', 'was', 'has', 'had', 'but', 'its', 'our', 'all', 'any', 'use', 'used',
]);

/** 提取“独有关键实体/短语”：ASCII 标识/数字/路径（过滤常见停用词）+ 中文 2 字非重叠片段。 */
export function keyTokens(text: string): string[] {
  const s = String(text ?? '');
  const out = new Set<string>();
  for (const m of s.match(ASCII_TOKEN) ?? []) {
    const t = m.toLowerCase();
    if (t.length >= 3 && !/^\d{1,2}$/.test(t) && !STOP_ASCII.has(t)) out.add(t);
  }
  // 中文不再切所有 2~4 字滑动窗口（一个“上下文”会切出 3 个重叠 token，误报 cited）；
  // 改成每 2 字步进的非重叠片段，并要求至少 2 个不同片段命中才判中文引用。
  const re = new RegExp(CJK_RUN.source, 'g');
  let m: RegExpExecArray | null;
  while ((m = re.exec(s)) !== null) {
    const chars = Array.from(m[0]);
    for (let i = 0; i + 2 <= chars.length; i += 2) {
      const t = chars.slice(i, i + 2).join('');
      if (!STOP_CJK.has(t)) out.add(t);
    }
  }
  return [...out];
}

/** 单条记忆是否被本轮回复引用：显式 id 优先；否则看“记忆独有 token（不在 user prompt 里）”命中回复。 */
export function detectCited(
  replyText: string,
  userPromptText: string,
  items: readonly AttributionItem[],
): AttributionResult {
  const reply = String(replyText ?? '');
  const replyLower = reply.toLowerCase();
  const promptTokens = new Set(keyTokens(userPromptText));
  const cited: string[] = [];
  const detail: AttributionResult['citedDetail'] = {};
  for (const it of items) {
    if (!it.id) continue;
    if (reply.includes(it.id)) {
      cited.push(it.id);
      detail[it.id] = { method: 'explicit_id', tokens: [] };
      continue;
    }
    const tokens = keyTokens(`${it.title}\n${it.summary}`).filter((t) => !promptTokens.has(t));
    const hit = tokens.filter((t) => replyLower.includes(t));
    // ASCII 专有标识/数字命中 1 个即可；纯中文短语至少 2 个不同命中，避免“端口/项目”这类泛词误报。
    const asciiHit = hit.filter((t) => /[a-z0-9]/.test(t));
    const cjkHit = hit.filter((t) => !/[a-z0-9]/.test(t));
    const ok = asciiHit.length >= 1 || cjkHit.length >= 2;
    if (ok) {
      cited.push(it.id);
      detail[it.id] = { method: 'token_overlap', tokens: (asciiHit.length >= 1 ? asciiHit : cjkHit).slice(0, 8) };
    }
  }
  return { cited, softNegative: [], inspected: [], citedDetail: detail };
}

export function readLastTrace(traceFile: string, sessionId: string, turn: number): TraceLike | null {
  // 只读尾部 64KB：trace.jsonl 最大 20MB，每轮同步 readFileSync 会卡事件循环。
  let fd: number | null = null;
  try {
    fd = openSync(traceFile, 'r');
    const size = fstatSync(fd).size;
    const len = Math.min(size, 64 * 1024);
    if (len <= 0) return null;
    const buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, size - len);
    const lines = buf.toString('utf8').split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i].trim();
      if (!line || !line.startsWith('{')) continue;
      try {
        const r = JSON.parse(line) as TraceLike;
        if (r.sessionId === sessionId && Number(r.turn) === Number(turn)) return r;
      } catch { /* 首行可能被 64KB 截断，跳过 */ }
    }
  } catch {
    return null;
  } finally {
    if (fd !== null) { try { closeSync(fd); } catch { /* ignore */ } }
  }
  return null;
}

function feedbackExists(store: Store, sessionId: string, memoryId: string, signal: string, turn: number): boolean {
  try {
    const rows = store.database
      .prepare('SELECT detail FROM memory_feedback WHERE session_id = ? AND memory_id = ? AND signal = ?')
      .all(sessionId, memoryId, signal) as Array<{ detail?: string | null }>;
    return rows.some((r) => {
      try { return Number(JSON.parse(String(r.detail ?? '{}')).turn) === Number(turn); } catch { return false; }
    });
  } catch {
    return false;
  }
}

function insertFeedback(
  store: Store,
  sessionId: string,
  memoryId: string,
  signal: string,
  detail: Record<string, unknown>,
  traceId?: string | null,
): boolean {
  try {
    store.database
      .prepare('INSERT INTO memory_feedback(trace_id, session_id, memory_id, signal, detail, created_at) VALUES (?,?,?,?,?,?)')
      .run(traceId ?? null, sessionId, memoryId, signal, JSON.stringify(detail), nowIso());
    return true;
  } catch {
    return false;
  }
}

/**
 * 回合结束的 cited / soft_negative 记账；由 plugin-entry 的 turn-stopping 调用（fail-open）。
 * 只处理本轮 trace 里的 injected + top5_not_injected；无 trace 或非 root 会话时由调用方跳过。
 */
export function recordTurnAttribution(
  store: Store,
  traceFile: string,
  input: { sessionId: string; turn: number; replyText: string },
): AttributionResult {
  const empty: AttributionResult = { cited: [], softNegative: [], inspected: [], citedDetail: {} };
  const reply = String(input.replyText ?? '').trim();
  if (!reply) return empty;
  const tr = readLastTrace(traceFile, input.sessionId, input.turn);
  if (!tr) return empty;
  const injectedIds = (tr.injected ?? []).map((x) => String(x?.id ?? '')).filter((x) => x !== '');
  const top5 = (tr.candidates ?? []).slice(0, 5).map((x) => String(x?.id ?? '')).filter((x) => x !== '');
  const ids = [...new Set([...injectedIds, ...top5])];
  if (ids.length === 0) return empty;

  const userRows = (() => {
    try {
      return store.database
        .prepare("SELECT text FROM episodes WHERE session_id = ? AND turn = ? AND role = 'user' ORDER BY id")
        .all(input.sessionId, input.turn) as Array<{ text?: string | null }>;
    } catch { return []; }
  })();
  const promptText = userRows.map((r) => String(r.text ?? '')).join('\n');

  const items: AttributionItem[] = [];
  for (const id of ids) {
    const row = store.get(id);
    if (!row) continue;
    items.push({ id, title: row.title, summary: row.summary, injected: injectedIds.includes(id) });
  }
  const res = detectCited(reply, promptText, items);
  for (const id of res.cited) {
    if (!feedbackExists(store, input.sessionId, id, 'cited', input.turn)) {
      insertFeedback(store, input.sessionId, id, 'cited', {
        turn: input.turn, tool: 'turn-stopping', ...res.citedDetail[id],
      });
    }
  }
  for (const it of items) {
    if (!it.injected || res.cited.includes(it.id)) continue;
    let inspected = false;
    try {
      const r = store.database
        .prepare("SELECT 1 AS x FROM memory_feedback WHERE memory_id = ? AND signal = 'inspected' AND session_id = ? LIMIT 1")
        .get(it.id, input.sessionId);
      inspected = !!r;
    } catch { /* ignore */ }
    if (inspected) { res.inspected.push(it.id); continue; }
    if (!feedbackExists(store, input.sessionId, it.id, 'soft_negative', input.turn)) {
      insertFeedback(store, input.sessionId, it.id, 'soft_negative', {
        turn: input.turn, reason: 'injected_not_cited_not_inspected', note: '待审软负例；不自动降权',
      });
      res.softNegative.push(it.id);
    }
  }
  return res;
}

export interface PromoteResult {
  scanned: number;
  created: Array<{ memoryId: string; proposalId: string; scopes: string[]; signals: number }>;
  skipped: number;
}

// ================================================================ 旧版 attrib API（inject-selftest / report 依赖，保留）
/** 事后归因的三信号结果；字段固定，绝不出现合成分数。 */
export interface Attribution {
  turn: number;
  memId: string;
  cited: boolean;
  citedText?: string;
  feedback: 'continue' | 'correct' | 'unknown';
  reused: boolean;
}

export interface AttribOptions {
  store?: Store;
  nextUserText?: string;
  reusedIds?: string[];
  /** 自定义词表（B 信号）；否定优先于肯定。 */
  feedbackWords?: { positive?: string[]; negative?: string[] };
}

const DEFAULT_POSITIVE_WORDS = ['继续', '按这个', '就按', '好的', '可以', '没问题', '就这样', '对', '行', 'ok', 'yes'];
const DEFAULT_NEGATIVE_WORDS = ['不对', '错了', '不是', '不要', '别', '停', '取消', '纠正', '改一下', '删了', '过期', '无效'];

/** B 信号：下一轮用户反馈粗分类（continue=肯定 / correct=纠偏 / unknown=中性）。否定优先。 */
export function classifyFeedback(
  nextUserText: string | null | undefined,
  words: { positive?: string[]; negative?: string[] } = {},
): 'continue' | 'correct' | 'unknown' {
  const s = String(nextUserText ?? '');
  if (!s.trim()) return 'unknown';
  const neg = words.negative ?? DEFAULT_NEGATIVE_WORDS;
  const pos = words.positive ?? DEFAULT_POSITIVE_WORDS;
  for (const w of neg) if (w && s.includes(w)) return 'correct';
  for (const w of pos) if (w && s.includes(w)) return 'continue';
  return 'unknown';
}

/** 从回答/记忆里抽“独特串”：路径、英文标识、型号、数字（过滤泛词）。 */
export function extractUniqueStrings(text: string): string[] {
  const s = String(text ?? '');
  const out = new Set<string>();
  for (const m of s.match(/[A-Za-z0-9][A-Za-z0-9_./:-]{2,}/g) ?? []) {
    const t = m.replace(/[.,;:]+$/g, '');
    const low = t.toLowerCase();
    if (t.length < 4) continue;
    if (['this', 'that', 'with', 'from', 'have', 'will', 'true', 'false', 'null', 'default', 'return', 'const', 'function'].includes(low)) continue;
    out.add(t);
  }
  for (const m of s.match(/[0-9]{3,}/g) ?? []) out.add(m);
  return [...out];
}

/**
 * 旧版三信号归因（纯函数，不写库）：A 引用 / B 用户反馈 / C 复用，各自独立，不合成。
 * 由 inject-selftest 与周报链路使用；新的 turn-stopping 记账见 recordTurnAttribution。
 */
export function computeAttrib(
  trace: TraceLike | null | undefined,
  assistantText: string,
  opts: AttribOptions = {},
): Attribution[] {
  if (!trace || !Array.isArray(trace.injected) || trace.injected.length === 0) return [];
  const reply = String(assistantText ?? '');
  const reusedIds = new Set((opts.reusedIds ?? []).map(String));
  const feedback = classifyFeedback(opts.nextUserText, opts.feedbackWords ?? {});
  const out: Attribution[] = [];
  for (const inj of trace.injected) {
    const memId = String(inj?.id ?? '');
    if (!memId) continue;
    let text = '';
    try {
      const row = opts.store?.get(memId);
      if (row) text = `${row.title}\n${row.summary}`;
    } catch { /* ignore */ }
    const memStrings = extractUniqueStrings(text).filter((t) => !['mem'].includes(t));
    const hits = memStrings.filter((t) => reply.includes(t));
    const item: Attribution = {
      turn: Number(trace.turn ?? 0),
      memId,
      cited: hits.length > 0,
      feedback,
      reused: reusedIds.has(memId),
    };
    if (hits.length > 0) item.citedText = hits.slice(0, 6).join(', ');
    out.push(item);
  }
  return out;
}

/** 契约别名。 */
export const scan = computeAttrib;

/**
 * C_reused + PROMOTE_GLOBAL：跨 ≥2 个不同 scope_key 被 cited|inspected ≥2 次的相关条目，
 * 写 reused 反馈并生成 pending 提案。幂等：同目标已有 pending 提案或已 reused 则跳过。
 */
export function generatePromoteProposals(store: Store): PromoteResult {
  const out: PromoteResult = { scanned: 0, created: [], skipped: 0 };
  const ts = nowIso();
  type Row = {
    id: string; title: string; summary: string; mutability: string; scope_key: string | null;
    fb_scopes: string | null; fb_count: number; ev_scopes: string | null;
  };
  let rows: Row[] = [];
  try {
    rows = store.database.prepare(`
      SELECT m.id, m.title, m.summary, m.mutability, m.scope_key,
        (SELECT GROUP_CONCAT(DISTINCT sp.project_key) FROM memory_feedback f
           JOIN session_project sp ON sp.session_id = f.session_id
          WHERE f.memory_id = m.id AND f.signal IN ('cited','inspected')) AS fb_scopes,
        (SELECT COUNT(*) FROM memory_feedback f
          WHERE f.memory_id = m.id AND f.signal IN ('cited','inspected')) AS fb_count,
        (SELECT GROUP_CONCAT(DISTINCT e.scope_key) FROM memory_evidence e
          WHERE e.memory_id = m.id AND e.scope_key IS NOT NULL AND e.scope_key <> '') AS ev_scopes
      FROM memories m
      WHERE m.state = 'active' AND m.scope = 'project' AND m.mutability IN ('lesson','rule','fact')
    `).all() as unknown as Row[];
  } catch {
    return out;
  }
  out.scanned = rows.length;
  let seq = 0;
  for (const r of rows) {
    const scopes = new Set<string>();
    for (const field of [r.fb_scopes, r.ev_scopes]) {
      for (const s of String(field ?? '').split(',')) {
        const k = s.trim();
        if (k !== '') scopes.add(k);
      }
    }
    const signals = Number(r.fb_count ?? 0);
    if (scopes.size < 2 || signals < 2) { out.skipped++; continue; }
    try {
      const pending = store.database
        .prepare("SELECT id FROM memory_proposals WHERE op = 'PROMOTE_GLOBAL' AND status = 'pending' AND target_ids LIKE ? LIMIT 1")
        .get('%' + JSON.stringify(r.id).slice(1, -1) + '%');
      if (pending) { out.skipped++; continue; }
      const reused = store.database
        .prepare("SELECT 1 AS x FROM memory_feedback WHERE memory_id = ? AND signal = 'reused' LIMIT 1")
        .get(r.id);
      if (reused) { out.skipped++; continue; }
      seq++;
      const id = 'prop-' + ts.replace(/[-:.TZ]/g, '').slice(0, 14) + '-promote-' + seq + '-' + Math.random().toString(36).slice(2, 6);
      const scopeList = [...scopes];
      const payload = {
        memoryId: r.id, title: r.title, summary: r.summary, mutability: r.mutability, fromScope: r.scope_key,
        reusedScopes: scopeList, signals,
        proposed: { scope: 'global', mutability: r.mutability, title: r.title, summary: r.summary },
      };
      store.database
        .prepare("INSERT INTO memory_proposals(id, op, target_ids, payload_json, reason, status, created_at) VALUES (?, 'PROMOTE_GLOBAL', ?, ?, ?, 'pending', ?)")
        .run(id, JSON.stringify([r.id]), JSON.stringify(payload), '跨 ' + scopeList.length + ' 个项目复用 ' + signals + ' 次（cited/inspected）', ts);
      store.database
        .prepare('INSERT INTO memory_feedback(trace_id, session_id, memory_id, signal, detail, created_at) VALUES (?,?,?,?,?,?)')
        .run(null, null, r.id, 'reused', JSON.stringify({ scopes: scopeList, signals, proposalId: id }), ts);
      out.created.push({ memoryId: r.id, proposalId: id, scopes: scopeList, signals });
    } catch {
      out.skipped++;
    }
  }
  return out;
}
