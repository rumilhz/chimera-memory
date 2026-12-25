/**
 * chimera-memory · 层3 系统状态 / 周复盘（CONTRACT-v1.md §8）
 *
 * 从 _meta/trace.jsonl 汇总，不做任何分数合成：
 *   零注入率 / 平均注入条数 / 预算利用率 / 各域命中分布（外加分段分布，便于看"常识层吃掉了多少预算"）。
 *
 * 分母为 0 时一律返回 0（不产生 NaN）—— 空库第一周不该让报表崩掉。
 */

import type { SystemStats, TraceRec } from '../types.ts';
import type { Store } from '../core/store.ts';
import { readTraces } from './trace.ts';

const DAY_MS = 24 * 60 * 60 * 1000;

export interface ReportOptions {
  /** 统计窗口天数，默认 7（周报） */
  days?: number;
  /** "现在"，默认 new Date() */
  now?: Date;
  /** 显式窗口（给了就覆盖 days） */
  from?: string;
  to?: string;
  /** 直接喂轨迹（不给就读 store 的 trace.jsonl） */
  traces?: TraceRec[];
  /** 自定义域解析（默认查 memories.domains） */
  domainOf?: (id: string) => string[];
  /** topDomains 返回几条，默认 10 */
  topDomains?: number;
}

export interface WeeklyReport extends SystemStats {
  from: string;
  to: string;
  days: number;
  /** 窗口内实际参与统计的轨迹条数 */
  turnsWithTrace: number;
  injectedTotal: number;
  charsUsed: number;
  charsTotal: number;
  topDomains: { domain: string; count: number }[];
  bySegment: Record<string, number>;
  /** ts 无法解析而跳过的轨迹条数（明确报出来，不静默丢） */
  skippedInvalidTs: number;
}

function inc(m: Record<string, number>, k: string, by = 1): void {
  m[k] = (m[k] ?? 0) + by;
}

export function weeklyReport(store: Store, opts: ReportOptions = {}): WeeklyReport {
  const days = Math.max(1, Math.floor(opts.days ?? 7));
  const nowMs = (opts.now ?? new Date()).getTime();
  const fromMs = opts.from ? Date.parse(opts.from) : nowMs - days * DAY_MS;
  const toMs = opts.to ? Date.parse(opts.to) : nowMs;
  const fromSafe = Number.isFinite(fromMs) ? fromMs : nowMs - days * DAY_MS;
  const toSafe = Number.isFinite(toMs) ? toMs : nowMs;

  const all = opts.traces ?? readTraces(store);
  const inWindow: TraceRec[] = [];
  let skippedInvalidTs = 0;
  for (const rec of all) {
    const ts = typeof rec.ts === 'string' ? Date.parse(rec.ts) : NaN;
    if (!Number.isFinite(ts)) {
      skippedInvalidTs += 1;
      continue;
    }
    if (ts >= fromSafe && ts <= toSafe) inWindow.push(rec);
  }

  let turns = 0;
  let zeroHitTurns = 0;
  let injectedTotal = 0;
  let charsUsed = 0;
  let charsTotal = 0;
  const domainHist: Record<string, number> = {};
  const bySegment: Record<string, number> = {};

  for (const rec of inWindow) {
    turns += 1;
    const injected = Array.isArray(rec.injected) ? rec.injected : [];
    injectedTotal += injected.length;
    const zero = typeof rec.zeroHit === 'boolean' ? rec.zeroHit : injected.length === 0;
    if (zero) zeroHitTurns += 1;

    const used = typeof rec.budgetUsed === 'number' && Number.isFinite(rec.budgetUsed) ? rec.budgetUsed : 0;
    const totalB = typeof rec.budgetTotal === 'number' && Number.isFinite(rec.budgetTotal) ? rec.budgetTotal : 0;
    charsUsed += used;
    charsTotal += totalB;

    for (const ref of injected) {
      const id = typeof ref.id === 'string' ? ref.id : '';
      if (id !== '') {
        const domains = opts.domainOf ? opts.domainOf(id) : (store.get(id)?.domains ?? null);
        if (domains === null) inc(domainHist, '(missing)');
        else if (domains.length === 0) inc(domainHist, '(none)');
        else for (const d of domains) inc(domainHist, d === '' ? '(empty)' : d);
      }
      inc(bySegment, typeof ref.segment === 'string' && ref.segment !== '' ? ref.segment : '(none)');
    }
  }

  const zeroHitRate = turns === 0 ? 0 : zeroHitTurns / turns;
  const avgInjected = turns === 0 ? 0 : injectedTotal / turns;
  const budgetUtil = charsTotal === 0 ? 0 : charsUsed / charsTotal;

  const topDomains = Object.entries(domainHist)
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
    .slice(0, Math.max(1, Math.floor(opts.topDomains ?? 10)))
    .map(([domain, count]) => ({ domain, count }));

  return {
    turns,
    zeroHitTurns,
    zeroHitRate,
    avgInjected,
    budgetUtil,
    domainHist,
    from: new Date(fromSafe).toISOString(),
    to: new Date(toSafe).toISOString(),
    days,
    turnsWithTrace: inWindow.length,
    injectedTotal,
    charsUsed,
    charsTotal,
    topDomains,
    bySegment,
    skippedInvalidTs,
  };
}

function pct(x: number, digits = 1): string {
  return (x * 100).toFixed(digits) + '%';
}

/** 人读的周报文本（不含结论、不编趋势：只报数） */
export function formatReport(r: WeeklyReport): string {
  const lines: string[] = [];
  lines.push('记忆系统周报  ' + r.from + ' ~ ' + r.to + '（' + r.days + ' 天）');
  lines.push('  轮数            ' + r.turns + (r.skippedInvalidTs > 0 ? '（跳过 ' + r.skippedInvalidTs + ' 条 ts 坏的轨迹）' : ''));
  lines.push('  零注入率        ' + pct(r.zeroHitRate) + '（' + r.zeroHitTurns + '/' + r.turns + '）');
  lines.push('  平均注入条数    ' + r.avgInjected.toFixed(2));
  lines.push('  预算利用率      ' + pct(r.budgetUtil) + '（' + r.charsUsed + '/' + r.charsTotal + ' 字）');
  const segs = Object.entries(r.bySegment).sort((a, b) => b[1] - a[1]);
  lines.push('  分段分布        ' + (segs.length === 0 ? '(无)' : segs.map(([k, v]) => k + '=' + v).join('  ')));
  lines.push('  域命中分布      ' + (r.topDomains.length === 0 ? '(无)' : r.topDomains.map((d) => d.domain + '=' + d.count).join('  ')));
  return lines.join('\n');
}

