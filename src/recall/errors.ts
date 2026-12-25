/**
 * src/recall/errors.ts -- 召回层显式错误（不属于 CONTRACT §1 的目录清单，是本层为了
 * "出错必须看得见" 而加的极薄一层；只有类型 + 构造，没有任何逻辑）。
 *
 * 为什么需要它：召回层到处是 "静默降级" 的诱惑 —— 向量服务没起、embed 返回形状不对、
 * 某个通道挂掉。契约 §5/§9 的精神是宁可显式失败，也不要把 "通道挂了" 伪装成
 * "没有相关记忆"（那正好会把零注入率这个指标做假）。
 */

export type RecallStage =
  | 'lexical'
  | 'vector'
  | 'exact'
  | 'tag'
  | 'fuse'
  | 'admit'
  | 'orchestrate';

/** 阈值/形状/依赖类错误；message 里带 stage 与 code，便于 stats.notes 直接读。 */
export class RecallError extends Error {
  readonly stage: RecallStage;
  readonly code: string;
  readonly detail: string | null;

  constructor(stage: RecallStage, code: string, detail?: string) {
    super(detail === undefined ? stage + '/' + code : stage + '/' + code + ': ' + detail);
    this.name = 'RecallError';
    this.stage = stage;
    this.code = code;
    this.detail = detail === undefined ? null : detail;
  }
}
