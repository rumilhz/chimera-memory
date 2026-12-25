/**
 * src/project/episodes.ts -- 原始事件 append-only 记录。
 *
 * 定位：这是“第二大脑”的底层，不是注入层。
 * - 记录用户原话 / 助手上一轮回答 / 工具事件，全文进 episodes；
 * - 不进 prompt、不算召回；靠 session_id + turn 回查；
 * - 去重：UNIQUE(session_id,turn,role,hash) + INSERT OR IGNORE；
 * - 失败不阻断 pre-step。
 */
import { createHash } from 'node:crypto';
import { nowIso, type Store } from '../core/store.ts';

export type EpisodeRole = 'user' | 'assistant' | 'tool' | 'system';

export interface EpisodeInput {
  sessionId: string;
  /** 0 = 未知；真实轮号从 1 开始 */
  turn?: number | null;
  role: EpisodeRole;
  /** message|tool_call|tool_result|summary */
  kind?: string | null;
  text: string;
  toolName?: string | null;
  meta?: Record<string, unknown> | null;
  /** 覆盖默认 sha1(role+'\n'+text)，用于 assistant 的 messageId 去重 */
  hash?: string;
  ts?: string;
}

export interface CaptureResult {
  user: number | null;
  assistant: number | null;
  skipped?: string;
}

function sha1(s: string): string {
  return createHash('sha1').update(s).digest('hex');
}

/** 单条 append；重复返回 null。 */
export function recordEpisode(store: Store, input: EpisodeInput): number | null {
  const sessionId = String(input.sessionId || '').trim() || 'unknown';
  const turn = typeof input.turn === 'number' && Number.isFinite(input.turn) && input.turn > 0 ? Math.floor(input.turn) : 0;
  const role: EpisodeRole = input.role;
  const kind = input.kind ?? 'message';
  const text = String(input.text ?? '');
  if (!text.trim()) return null;
  const ts = input.ts ?? nowIso();
  const hash = input.hash ?? sha1(role + '\n' + text);
  try {
    const r = store.database
      .prepare(
        `INSERT OR IGNORE INTO episodes(session_id,turn,ts,role,kind,text,tool_name,meta,hash)
         VALUES(?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        sessionId,
        turn,
        ts,
        role,
        kind,
        text,
        input.toolName ?? null,
        input.meta ? JSON.stringify(input.meta) : null,
        hash,
      );
    if (!r.changes) return null;
    return Number(r.lastInsertRowid);
  } catch {
    return null;
  }
}

function isPluginMessage(m: unknown): boolean {
  const src = (m as { source?: unknown })?.source;
  if (!src || typeof src !== 'object') return false;
  const kind = String((src as { kind?: unknown }).kind ?? '');
  return kind === 'plugin' || kind.startsWith('plugin:');
}

function textOf(m: unknown): string {
  const c = (m as { content?: unknown })?.content;
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) {
    return c
      .map((p) => {
        if (typeof p === 'string') return p;
        if (p && typeof p === 'object' && typeof (p as { text?: unknown }).text === 'string') {
          return (p as { text: string }).text;
        }
        return '';
      })
      .join('');
  }
  if (c && typeof c === 'object' && typeof (c as { text?: unknown }).text === 'string') {
    return (c as { text: string }).text;
  }
  return '';
}

function roleOf(m: unknown): string {
  return String((m as { role?: unknown })?.role ?? '');
}

/**
 * 从 pre-step 的 decision.messages 抓：
 *   - 最后一条真实用户话（本轮）
 *   - 它前面最近的一条助手回答（上一轮）
 * 跳过插件消息（pin/记忆参考），避免把插件合成内容当用户原话。
 */
export function captureDecision(
  store: Store,
  input: {
    sessionId: string;
    turn?: number | null;
    cwd?: string | null;
    step?: number | null;
    messages: readonly unknown[];
    /** 外壳已算好的用户原话（跳过插件/框架文本）；缺省时退回旧扫描 */
    userText?: string | null;
    /** 会话历史里的上一轮 assistant；缺省时退回旧扫描（保留兼容） */
    prevAssistant?: { text: string; messageId?: string | null } | null;
  },
): CaptureResult {
  const messages = Array.isArray(input.messages) ? input.messages : [];
  const real = messages.filter((m) => !isPluginMessage(m));
  const turn = typeof input.turn === 'number' && input.turn > 0 ? Math.floor(input.turn) : 0;
  const meta = {
    cwd: input.cwd ?? null,
    step: input.step ?? null,
    source: 'pre-step',
  };

  // 先写上一轮 assistant（turn-1），插入顺序更接近时间顺序。
  // decision.messages 里没有历史 assistant；优先用 session.deriveMessages() 的 prevAssistant。
  let assistant: number | null = null;
  const prev = input.prevAssistant;
  if (prev && String(prev.text ?? '').trim()) {
    const id = String(prev.messageId ?? '');
    assistant = recordEpisode(store, {
      sessionId: input.sessionId,
      turn: turn > 1 ? turn - 1 : 0,
      role: 'assistant',
      kind: 'message',
      text: String(prev.text),
      hash: sha1('assistant\n' + id + '\n' + String(prev.text)),
      meta: { ...meta, source: 'session-history', messageId: id || null },
    });
  } else {
    // 兼容旧调用：从本批 messages 里找 assistant（新宿主里通常恒为 null）
    let ai = -1;
    for (let i = real.length - 1; i >= 0; i--) {
      if (roleOf(real[i]) === 'assistant' && textOf(real[i]).trim() !== '') { ai = i; break; }
    }
    if (ai >= 0) {
      assistant = recordEpisode(store, {
        sessionId: input.sessionId,
        turn: turn > 1 ? turn - 1 : 0,
        role: 'assistant',
        kind: 'message',
        text: textOf(real[ai]),
        meta,
      });
    }
  }

  // 用户原文：优先用外壳的 prompt（已跳过 <system-reminder> 等框架文本）
  let userText = typeof input.userText === 'string' ? input.userText : '';
  if (!userText.trim()) {
    let ui = -1;
    for (let i = real.length - 1; i >= 0; i--) {
      if (roleOf(real[i]) === 'user' && textOf(real[i]).trim() !== '') { ui = i; break; }
    }
    if (ui >= 0) userText = textOf(real[ui]);
  }
  if (!userText.trim()) return { user: null, assistant, skipped: 'no_user_message' };

  const user = recordEpisode(store, {
    sessionId: input.sessionId,
    turn,
    role: 'user',
    kind: 'message',
    text: userText,
    meta,
  });
  return { user, assistant };
}
