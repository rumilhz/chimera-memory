/**
 * 契约 §1 的路径：src/recall/tokenize.ts。
 * 实现只有一份，在 src/core/tokenize.ts（本任务把它划到 core）。
 * 这里只做 re-export，避免两份 bigram 逻辑漂移。
 */
export * from "../core/tokenize.js";
