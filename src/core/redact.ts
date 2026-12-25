/**
 * src/core/redact.ts -- 发网/落盘前的统一脱敏（Spec v2 §3.3 / §3.7）
 *
 * 规则只处理“看起来像凭据”的串，不改普通中文/代码：
 *   - PEM 私钥块
 *   - sk- / ghp_ / xox?- 前缀 token
 *   - Bearer <token>
 *   - key: value / password=... / token=...
 *
 * 为什么集中一份：QueryBuilder（发云端前）、trace（落盘前）、日志三处必须同口径；
 * 各自写一套正则会漂移，而且容易漏掉一种前缀。
 */

import { createHash } from 'node:crypto';

const PEM_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
const SK_RE = /\bsk-[A-Za-z0-9_-]{10,}\b/g;
const GHP_RE = /\bghp_[A-Za-z0-9]{20,}\b/g;
const XOX_RE = /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g;
const BEARER_RE = /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{10,}/gi;
const KV_RE =
  /((?:api[_-]?key|access[_-]?key|secret[_-]?key|token|password|passwd|secret)\s*[:=]\s*)(["']?)([^\s"',;]{4,})/gi;

/** 把凭据替换成 [REDACTED]；保留 key 名，便于排查“哪类凭据出现过” */
export function redactSecrets(text: string): string {
  if (typeof text !== 'string' || text === '') return text;
  let out = text;
  out = out.replace(PEM_RE, '[REDACTED]');
  out = out.replace(SK_RE, '[REDACTED]');
  out = out.replace(GHP_RE, '[REDACTED]');
  out = out.replace(XOX_RE, '[REDACTED]');
  out = out.replace(BEARER_RE, '$1[REDACTED]');
  out = out.replace(KV_RE, '$1$2[REDACTED]');
  return out;
}

/** trace 的 query 模式：redacted（默认）| full | hash_only */
export type TraceQueryMode = 'redacted' | 'full' | 'hash_only';

/** 按模式处理 query；hash_only 用 sha256 前 16 位，不可逆 */
export function redactQuery(text: string, mode: TraceQueryMode = 'redacted'): string {
  if (typeof text !== 'string' || text === '') return text;
  if (mode === 'full') return text;
  if (mode === 'hash_only') {
    return 'sha256:' + createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 16);
  }
  return redactSecrets(text);
}
