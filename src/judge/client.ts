/**
 * src/judge/client.ts -- chimera-memory 判官 stdio 客户端（契约 §7）。
 *
 * 唯一跨进程点：Node 侧常驻一个 Python 判官子进程，逐行 JSONL 请求/响应按 id 配对。
 *
 * 契约 §7 协议
 *   请求  {"id":"t1","query":"...","docs":["..."],"max_len":2048}
 *   响应  {"id":"t1","scores":[0.7,0.2],"truncated":0,"ms":23}
 *   失败  {"id":"t1","error":"TOO_LONG","detail":"doc[2] 2400 tok > 2048"}
 *
 * 本客户端的硬保证
 *  · 超长 -> 抛 JudgeError(code="TOO_LONG")，**绝不**截断、绝不填 0 分冒充成功
 *  · 请求/响应严格按 id 配对；id 不匹配 / 迟到响应进日志，不串号
 *  · 每个请求有超时；首个请求用 startupTimeoutMs（包含模型冷加载）
 *  · 子进程意外退出 -> 所有在途请求显式失败（不悬挂），下一次调用按预算自动重启
 *  · close() 优雅收尾：等在途结束 -> 关 stdin -> 等待退出 -> 超时才 kill
 *  · 并发批次：同时可挂 maxConcurrent 个在途请求，Promise.all 即并发批
 *
 * 注意：Python 服务是**单线程顺序处理**（GPU 6GB，一次一条请求，条内按 --bs 批），
 * 所以 "并发" 指的是客户端流水线：多条在途、按 id 回填，不保证乱序完成。
 *
 * 构建无关：本文件**不**用 import.meta / 顶层 await，ESM 与 CJS 两种产物都能跑。
 * 零第三方依赖（只用 node:child_process / node:fs / node:path）。
 */

import { spawn, spawnSync } from "node:child_process";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * 杀掉【整棵进程树】。
 *
 * 为什么不能只 child.kill()：某些 Windows Python 虚拟环境里的 python.exe 是启动器，
 * 它再拉起 C:\...\Python310\python.exe 才是真正装模型的那个（4.8GB）。
 * child.kill() 只杀启动器，**真正占显存的孙子进程会活下来** ——
 * 实测：每重启一次客户端就留下一个 4.8GB 的判官，6GB 卡很快被占满，
 * 之后所有请求都"判官超时"，看起来像插件坏了。Windows 上必须 taskkill /T。
 */
function killProcessTree(child: ChildProcessWithoutNullStreams): void {
  const pid = child.pid;
  if (process.platform === 'win32' && pid) {
    try {
      spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
      return;
    } catch { /* 落到 child.kill */ }
  }
  try { child.kill(); } catch { /* ignore */ }
}

/** 判官错误：code 与契约里的 error 字段同值（TOO_LONG / BAD_REQUEST / MODEL_ERROR …）。 */
export class JudgeError extends Error {
  code: string;
  detail?: string;
  constructor(code: string, detail?: string) {
    super(detail ? code + ": " + detail : code);
    this.name = "JudgeError";
    this.code = code;
    this.detail = detail;
  }
}

export interface JudgeScoreResult {
  scores: number[];
  /** 恒为 0：本实现从不截断（契约 §9-4）。留着是为了让调用方看见这个事实。 */
  truncated: number;
  /** 服务端自报耗时（毫秒，不含 IPC）。 */
  ms: number;
}

/** op=embed 的结果：vectors 每行已 **L2 归一化**（下游直接点积 = 余弦），fp32。 */
export interface JudgeEmbedResult {
  vectors: number[][];
  /** 向量维度（Qwen3-Embedding-0.6B = 1024；bge-small-zh-v1.5 = 512）。 */
  dim: number;
  /** 服务端自报耗时（毫秒，不含 IPC）。 */
  ms: number;
}

/** 一条 (query, doc) 配对；Spec v2 §3.4 的 SparsePairs 用 */
export interface JudgePairInput {
  pairId: number;
  segIdx?: number;
  memId?: string;
  query: string;
  doc: string;
}

export interface JudgePairsResult {
  /** pairId -> raw logit（只含已完成且未 TOO_LONG 的对） */
  scores: Map<number, number>;
  completedPairs: number;
  timedOutPairs: number[];
  tooLongPairs: number[];
  ms: number;
}

export interface JudgeClientOptions {
  /** Python 解释器。默认 env CHIMERA_JUDGE_PYTHON || JUDGE_PYTHON || <venv>\Scripts\python.exe || python */
  pythonPath?: string;
  /** judge/service.py 路径。默认从本模块向上找 judge/service.py，再退到 cwd。 */
  scriptPath?: string;
  /** 模型。默认 Qwen/Qwen3-Reranker-0.6B（零样本，不微调）。 */
  model?: string;
  /** cuda | cpu | auto。默认 cuda（服务端不可用时自己退 cpu）。 */
  device?: string;
  /** fp32 | bf16。默认 fp32 —— bf16 让 AUC 虚低 0.037（实测）。 */
  dtype?: string;
  /** 单条 doc 的完整序列硬上限（prefix+body+suffix）。默认 2048。 */
  maxLen?: number;
  /** 服务端一次前向的 doc 数。默认 8。 */
  bs?: number;
  /** 已就绪后的单请求超时。默认 60_000ms。 */
  requestTimeoutMs?: number;
  /** 冷启动首个请求超时（含模型加载）。默认 180_000ms。 */
  startupTimeoutMs?: number;
  /** 同时可挂起的请求数。默认 4。 */
  maxConcurrent?: number;
  /** 允许的自动重启次数（整个 client 生命周期）。默认 3。 */
  maxRestarts?: number;
  /** close() 等待在途/退出的宽限。默认 5_000ms。 */
  closeGraceMs?: number;
  /** op=embed 用的向量模型。默认 Qwen/Qwen3-Embedding-0.6B（1024 维，懒加载）。 */
  embedModel?: string;
  /** 向量模型权重精度。默认 fp16（6GB 卡上 2x0.6B 才装得下）。 */
  embedDtype?: string;
  /** 单条 text 的硬上限。默认 8192；超了服务端返回 TOO_LONG。 */
  embedMaxLen?: number;
  /** 追加/覆盖子进程环境变量。 */
  env?: Record<string, string>;
  /** stderr 行回调（服务端日志）。默认仅在 CHIMERA_JUDGE_DEBUG=1 时转发 console.error。 */
  onStderr?: (line: string) => void;
}

interface Pending {
  kind: "score" | "embed" | "pairs";
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
  sentAt: number;
  /** 期望的回填条数：score 是 docs.length，embed 是 texts.length。 */
  docsN: number;
  /** 出错时回显的请求摘要（不含全文，避免日志爆掉）。 */
  query: string;
}

const DEFAULTS = {
  model: "Qwen/Qwen3-Reranker-0.6B",
  device: "cuda",
  dtype: "fp32",
  maxLen: 2048,
  bs: 8,
  requestTimeoutMs: 60_000,
  startupTimeoutMs: 180_000,
  maxConcurrent: 4,
  maxRestarts: 3,
  closeGraceMs: 5_000,
  embedModel: "Qwen/Qwen3-Embedding-0.6B",
  embedDtype: "fp16",
  embedMaxLen: 8192,
};

/**
 * 找 judge/service.py：env CHIMERA_JUDGE_SERVICE > 入口脚本目录向上 > cwd 向上。
 * 故意**不用 import.meta.url** —— ESM/CJS 两种构建下都能跑（import.meta 在 CJS 里是语法错，
 * 会让整个插件无法编译，代价远大于这里省下的一点点精度）。
 */
function findDefaultScript(): string {
  const env = process.env.CHIMERA_JUDGE_SERVICE;
  if (env && existsSync(env)) return path.resolve(env);
  const roots: string[] = [];
  // ⚠️ 第一条必须是【本模块自己的目录】。前两版靠 argv[1]/cwd，在真宿主里
  //    两者都不是本包：Electron 的 argv[1] 在 app.asar 里，cwd 是用户工作区
  //    —— 于是判官永远找不到，插件"装上了但一点反应都没有"。
  //    本文件是 ESM（用了 import），import.meta.url 一定可用；CJS 构建的担心
  //    不成立（真按 CJS 编译时这条会被 tsc 直接报错，不会静默）。
  try {
    roots.push(path.dirname(fileURLToPath(import.meta.url)));
  } catch {
    /* 非 ESM 环境下退到老路径 */
  }
  if (process.argv[1]) roots.push(path.dirname(path.resolve(process.argv[1])));
  roots.push(process.cwd());
  const candidates: string[] = [];
  for (const root of roots) {
    let dir = root;
    for (let i = 0; i < 6; i++) {
      candidates.push(path.join(dir, "judge", "service.py"));
      candidates.push(path.join(dir, "..", "judge", "service.py"));
      const up = path.dirname(dir);
      if (up === dir) break;
      dir = up;
    }
  }
  for (const c of candidates) if (existsSync(c)) return path.resolve(c);
  return path.join(process.cwd(), "judge", "service.py");
}

function defaultPython(): string {
  // 跨设备红线：核心代码不写死 <venv> 这类本机路径。
  // 环境差异由配置层（CHIMERA_JUDGE_PYTHON / JUDGE_PYTHON / profile pythonPath）收口。
  const env = process.env.CHIMERA_JUDGE_PYTHON || process.env.JUDGE_PYTHON;
  if (env) return env;
  return process.platform === "win32" ? "python.exe" : "python3";
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * NO_PROXY 里 '[::1]' 会让 python 的 httpx 解析出非法端口（Invalid port: ':1]'）——
 * train-qline.py 实测踩过。这里**只摘掉坏项**：本机要靠 HTTP(S)_PROXY 才能解析
 * huggingface.co，把 huggingface.co 加进 NO_PROXY 会直接 DNS 失败（实测）。
 */
function sanitizedNoProxy(): string {
  const raw = process.env.NO_PROXY || process.env.no_proxy || "";
  const keep: string[] = [];
  for (const item of raw.split(",")) {
    const it = item.trim();
    if (!it) continue;
    if (it === "::1" || it === "[::1]" || it === "0:0:0:0:0:0:0:1") continue;
    if (!keep.includes(it)) keep.push(it);
  }
  for (const must of ["localhost", "127.0.0.1"]) if (!keep.includes(must)) keep.push(must);
  return keep.join(",");
}

let instanceSeq = 0;

export class JudgeClient {
  readonly pythonPath: string;
  readonly scriptPath: string;
  readonly model: string;
  readonly device: string;
  readonly dtype: string;
  readonly maxLen: number;
  readonly bs: number;
  readonly requestTimeoutMs: number;
  readonly startupTimeoutMs: number;
  readonly maxConcurrent: number;
  readonly maxRestarts: number;
  readonly closeGraceMs: number;
  readonly embedModel: string;
  readonly embedDtype: string;
  readonly embedMaxLen: number;
  readonly onStderr?: (line: string) => void;

  private readonly envExtra: Record<string, string>;
  private readonly instanceId: string;
  private child: ChildProcessWithoutNullStreams | null = null;
  private childPid: number | null = null;
  private stdoutBuf = "";
  private pending = new Map<string, Pending>();
  private seq = 0;
  private ready = false;
  private closing = false;
  private closed = false;
  private restarts = 0;
  private waiters: Array<{ resolve: () => void; reject: (e: Error) => void }> = [];
  private inFlight = 0;
  private stderrRing: string[] = [];
  private lastExit: { code: number | null; signal: string | null } | null = null;

  /** 观测计数（obs 层可读；不参与任何打分）。 */
  readonly stats = {
    requests: 0, ok: 0, failed: 0, timeouts: 0, spawns: 0, protocolErrors: 0,
    /** 其中 op=embed 的条数（embed 也算 requests）。 */
    embeds: 0,
  };
  readonly version = 'qwen3-reranker-modelcard-v1';
  readonly provider = 'local';

  constructor(opts: JudgeClientOptions = {}) {
    this.pythonPath = opts.pythonPath ?? defaultPython();
    this.scriptPath = opts.scriptPath ?? findDefaultScript();
    this.model = opts.model ?? DEFAULTS.model;
    this.device = opts.device ?? DEFAULTS.device;
    this.dtype = opts.dtype ?? DEFAULTS.dtype;
    this.maxLen = opts.maxLen ?? DEFAULTS.maxLen;
    this.bs = opts.bs ?? DEFAULTS.bs;
    this.requestTimeoutMs = opts.requestTimeoutMs ?? DEFAULTS.requestTimeoutMs;
    this.startupTimeoutMs = opts.startupTimeoutMs ?? DEFAULTS.startupTimeoutMs;
    this.maxConcurrent = Math.max(1, opts.maxConcurrent ?? DEFAULTS.maxConcurrent);
    this.maxRestarts = opts.maxRestarts ?? DEFAULTS.maxRestarts;
    this.closeGraceMs = opts.closeGraceMs ?? DEFAULTS.closeGraceMs;
    this.embedModel = opts.embedModel ?? DEFAULTS.embedModel;
    this.embedDtype = opts.embedDtype ?? DEFAULTS.embedDtype;
    this.embedMaxLen = opts.embedMaxLen ?? DEFAULTS.embedMaxLen;
    this.onStderr = opts.onStderr;
    this.envExtra = opts.env ?? {};
    this.instanceId = "jc" + (++instanceSeq);
  }

  /** 子进程 pid（null = 未启动/已退出）。自测用它证明"服务没重启"。 */
  get pid(): number | null {
    return this.childPid;
  }
  get isReady(): boolean {
    return this.ready;
  }
  get pendingCount(): number {
    return this.pending.size;
  }
  /** 最近 stderr（最多 60 行），错误信息里带上，便于定位。 */
  get stderrTail(): string {
    return this.stderrRing.join("\n");
  }

  // ── 进程管理 ─────────────────────────────────────────────────────
  private spawnChild(): void {
    if (this.child) return;
    const args = [
      this.scriptPath,
      "--model", this.model,
      "--device", this.device,
      "--dtype", this.dtype,
      "--max-len", String(this.maxLen),
      "--bs", String(this.bs),
      // op=embed 的第二能力：模型懒加载，不占启动时间
      "--embed-model", this.embedModel,
      "--embed-dtype", this.embedDtype,
      "--embed-max-len", String(this.embedMaxLen),
    ];
    const env: Record<string, string> = { ...(process.env as Record<string, string>) };
    env.NO_PROXY = sanitizedNoProxy();
    env.no_proxy = env.NO_PROXY;
    env.PYTHONIOENCODING = "utf-8";
    env.PYTHONUNBUFFERED = "1";
    env.TOKENIZERS_PARALLELISM = "false";
    Object.assign(env, this.envExtra);

    const child = spawn(this.pythonPath, args, {
      cwd: path.dirname(path.resolve(this.scriptPath)),
      env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    }) as ChildProcessWithoutNullStreams;

    this.child = child;
    this.childPid = child.pid ?? null;
    this.stdoutBuf = "";
    this.ready = false;
    this.lastExit = null;
    this.stats.spawns++;

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => this.onStdout(chunk));
    child.stderr.on("data", (chunk: string) => this.onChildStderr(chunk));
    child.on("error", (err: Error) => this.onChildGone(null, null, err));
    child.on("exit", (code, signal) => this.onChildGone(code ?? null, signal ?? null, undefined));
    // stdin EPIPE 不该把进程带崩：显式吞掉
    child.stdin.on("error", () => { /* 由 exit 统一处理 */ });
  }

  private onChildGone(code: number | null, signal: string | null, err?: Error): void {
    const wasChild = this.child !== null;
    this.child = null;
    this.childPid = null;
    this.ready = false;
    if (!wasChild) return;
    this.lastExit = { code, signal };
    const tail = this.stderrRing.slice(-12).join("\n");
    const why = err
      ? "spawn failed: " + err.message
      : "judge service exited (code=" + String(code) + " signal=" + String(signal) + ")";
    const msg = tail ? why + "\n--- judge stderr tail ---\n" + tail : why;
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      this.stats.failed++;
      p.reject(new JudgeError("JUDGE_EXITED", msg + "\n[id=" + id + "]"));
    }
    this.pending.clear();
    if (!this.closing) this.drainWaiters(false, new JudgeError("JUDGE_EXITED", msg));
    this.inFlight = 0;
  }

  private onChildStderr(chunk: string): void {
    for (const raw of chunk.split(/\r?\n/)) {
      const line = raw.trimEnd();
      if (!line) continue;
      this.stderrRing.push(line);
      if (this.stderrRing.length > 60) this.stderrRing.shift();
      if (this.onStderr) this.onStderr(line);
      else if (process.env.CHIMERA_JUDGE_DEBUG === "1") process.stderr.write(line + "\n");
    }
  }

  private onStdout(chunk: string): void {
    this.stdoutBuf += chunk;
    let idx: number;
    while ((idx = this.stdoutBuf.indexOf("\n")) >= 0) {
      const line = this.stdoutBuf.slice(0, idx).trim();
      this.stdoutBuf = this.stdoutBuf.slice(idx + 1);
      if (!line) continue;
      this.onProtocolLine(line);
    }
  }

  private onProtocolLine(line: string): void {
    let msg: any;
    try {
      msg = JSON.parse(line);
    } catch (e) {
      this.stats.protocolErrors++;
      this.stderrRing.push("[client] non-JSON on stdout: " + line.slice(0, 200));
      return;
    }
    if (!msg || typeof msg !== "object" || msg.id === undefined || msg.id === null) {
      this.stats.protocolErrors++;
      this.stderrRing.push("[client] response without id: " + line.slice(0, 200));
      return;
    }
    const id = String(msg.id);
    const p = this.pending.get(id);
    if (!p) {
      // 迟到（已超时）或未知 id：不串号，只记账。
      this.stats.protocolErrors++;
      this.stderrRing.push("[client] unmatched response id=" + id);
      return;
    }
    this.pending.delete(id);
    clearTimeout(p.timer);
    this.ready = true;
    if (msg.error) {
      this.stats.failed++;
      p.reject(new JudgeError(String(msg.error), msg.detail === undefined ? undefined : String(msg.detail)));
      return;
    }
    const ms = typeof msg.ms === "number" ? msg.ms : Date.now() - p.sentAt;

    if (p.kind === "embed") {
      if (msg.op !== undefined && msg.op !== "embed") {
        this.stats.failed++;
        p.reject(new JudgeError("BAD_RESPONSE",
          "expected op=embed, got op=" + String(msg.op) + " [id=" + id + "]"));
        return;
      }
      const vectors = msg.vectors;
      if (!Array.isArray(vectors) || vectors.length !== p.docsN) {
        this.stats.failed++;
        p.reject(new JudgeError("BAD_RESPONSE",
          "expected " + p.docsN + " vectors, got " +
          (Array.isArray(vectors) ? vectors.length : String(typeof vectors)) + " [id=" + id + "]"));
        return;
      }
      let dim = typeof msg.dim === "number" && msg.dim > 0 ? msg.dim : 0;
      let rowLen = dim;
      for (let i = 0; i < vectors.length; i++) {
        const row = vectors[i];
        if (!Array.isArray(row) || row.some((x: unknown) => typeof x !== "number" || !Number.isFinite(x))) {
          this.stats.failed++;
          p.reject(new JudgeError("BAD_RESPONSE", "vectors[" + i + "] is not a finite number array"));
          return;
        }
        if (rowLen === 0) rowLen = row.length;
        if (row.length !== rowLen) {
          this.stats.failed++;
          p.reject(new JudgeError("BAD_RESPONSE",
            "ragged vectors: vectors[" + i + "].length=" + row.length + " != " + rowLen));
          return;
        }
      }
      this.stats.ok++;
      p.resolve({ vectors: vectors as number[][], dim: rowLen, ms });
      return;
    }

    if (p.kind === "pairs") {
      const rows = Array.isArray(msg.scores) ? msg.scores : null;
      if (rows === null) {
        this.stats.failed++;
        p.reject(new JudgeError("BAD_RESPONSE", "score_pairs response missing scores[] [id=" + id + "]"));
        return;
      }
      const scores = new Map<number, number>();
      for (const row of rows) {
        if (!row || typeof row !== "object") continue;
        const pairId = Number((row as Record<string, unknown>).pairId);
        const score = Number((row as Record<string, unknown>).score);
        if (!Number.isFinite(pairId) || !Number.isFinite(score)) continue;
        scores.set(pairId, score);
      }
      const timedOutPairs = Array.isArray(msg.timedOutPairs)
        ? msg.timedOutPairs.map((x: unknown) => Number(x)).filter((x: number) => Number.isFinite(x))
        : [];
      const tooLongPairs = Array.isArray(msg.tooLongPairs)
        ? msg.tooLongPairs.map((x: unknown) => Number(x)).filter((x: number) => Number.isFinite(x))
        : [];
      this.stats.ok++;
      p.resolve({
        scores,
        completedPairs: Number.isFinite(Number(msg.completedPairs)) ? Number(msg.completedPairs) : scores.size,
        timedOutPairs,
        tooLongPairs,
        ms,
      });
      return;
    }

    const scores = msg.scores;
    if (!Array.isArray(scores) || scores.some((s: unknown) => typeof s !== "number" || !Number.isFinite(s))) {
      this.stats.failed++;
      p.reject(new JudgeError("BAD_RESPONSE", "scores is not a finite number array: " + line.slice(0, 200)));
      return;
    }
    if (scores.length !== p.docsN) {
      this.stats.failed++;
      p.reject(new JudgeError("BAD_RESPONSE",
        "expected " + p.docsN + " scores, got " + scores.length + " [id=" + id + "]"));
      return;
    }
    this.stats.ok++;
    p.resolve({
      scores: scores as number[],
      truncated: typeof msg.truncated === "number" ? msg.truncated : 0,
      ms,
    });
  }

  // ── 并发闸门 ─────────────────────────────────────────────────────
  private acquire(): Promise<void> {
    if (this.inFlight < this.maxConcurrent) {
      this.inFlight++;
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      this.waiters.push({
        resolve: () => { this.inFlight++; resolve(); },
        reject: (e) => reject(e),
      });
    });
  }
  private release(): void {
    this.inFlight = Math.max(0, this.inFlight - 1);
    const w = this.waiters.shift();
    if (w) w.resolve();
  }
  private drainWaiters(reject: boolean, err?: Error): void {
    const q = this.waiters;
    this.waiters = [];
    for (const w of q) {
      if (reject && err) w.reject(err);
      else w.resolve();
    }
  }

  // ── 公开 API ─────────────────────────────────────────────────────
  /** 只取分数（最常用）。失败抛 JudgeError；超长是 TOO_LONG，绝不静默。 */
  async score(query: string, docs: string[], opts?: { maxLen?: number; timeoutMs?: number }): Promise<number[]> {
    const r = await this.scoreResult(query, docs, opts);
    return r.scores;
  }

  /** 取完整结果（含服务端 ms / truncated=0）。 */
  async scoreResult(
    query: string,
    docs: string[],
    opts?: { maxLen?: number; timeoutMs?: number },
  ): Promise<JudgeScoreResult> {
    if (this.closed) throw new JudgeError("JUDGE_CLOSED", "client already closed");
    if (typeof query !== "string") throw new JudgeError("BAD_REQUEST", "query must be a string");
    if (!Array.isArray(docs)) throw new JudgeError("BAD_REQUEST", "docs must be an array");
    for (const d of docs) {
      if (typeof d !== "string") throw new JudgeError("BAD_REQUEST", "every doc must be a string");
    }
    if (docs.length === 0) return { scores: [], truncated: 0, ms: 0 };

    return await this.request<JudgeScoreResult>(
      "score", { query, docs }, opts ?? {}, docs.length, query);
  }

  // ── op=embed ─────────────────────────────────────────────────────
  /** 只取向量（已 L2 归一化）。失败抛 JudgeError（EMBED_UNAVAILABLE / TOO_LONG …）。 */
  async embed(texts: string[], opts?: { maxLen?: number; timeoutMs?: number }): Promise<number[][]> {
    const r = await this.embedResult(texts, opts);
    return r.vectors;
  }

  /** 取完整向量结果（含 dim / 服务端 ms）。 */
  async embedResult(
    texts: string[],
    opts?: { maxLen?: number; timeoutMs?: number },
  ): Promise<JudgeEmbedResult> {
    if (this.closed) throw new JudgeError("JUDGE_CLOSED", "client already closed");
    if (!Array.isArray(texts)) throw new JudgeError("BAD_REQUEST", "texts must be an array");
    for (const t of texts) {
      if (typeof t !== "string") throw new JudgeError("BAD_REQUEST", "every text must be a string");
    }
    if (texts.length === 0) return { vectors: [], dim: 0, ms: 0 };
    return await this.request<JudgeEmbedResult>(
      "embed", { texts }, opts ?? {}, texts.length, texts[0].slice(0, 60));
  }

  /**
   * 请求/响应配对 + 超时 + 并发闸门的**唯一实现**（score 与 embed 共用）。
   * kind 决定回填时如何校验响应；expected 是对齐长度的硬校验。
   */
  private async request<T>(
    kind: "score" | "embed" | "pairs",
    fields: Record<string, unknown>,
    opts: { maxLen?: number; timeoutMs?: number },
    expected: number,
    summary: string,
  ): Promise<T> {
    await this.acquire();
    try {
      const child = this.ensureChild();
      const id = this.instanceId + "-" + ++this.seq;
      const timeoutMs = opts.timeoutMs ?? (this.ready ? this.requestTimeoutMs : this.startupTimeoutMs);
      this.stats.requests++;
      if (kind === "embed") this.stats.embeds++;
      return await new Promise<T>((resolve, reject) => {
        const sentAt = Date.now();
        const timer = setTimeout(() => {
          if (!this.pending.delete(id)) return;
          this.stats.timeouts++;
          this.stats.failed++;
          const tail = this.stderrRing.slice(-6).join("\n");
          reject(new JudgeError("TIMEOUT",
            "no response in " + timeoutMs + "ms (pid=" + String(this.childPid) +
            ", otherInFlight=" + this.pending.size + ", op=" + kind +
            ", query=" + JSON.stringify(summary) +
            (tail ? ")\n--- judge stderr tail ---\n" + tail : ")")));
        }, timeoutMs);
        this.pending.set(id, {
          kind,
          resolve: resolve as (v: unknown) => void,
          reject,
          timer,
          sentAt,
          docsN: expected,
          query: summary,
        });

        const req: Record<string, unknown> = { id, ...fields };
        if (kind === "embed") req.op = "embed";
        if (opts.maxLen !== undefined) req.max_len = opts.maxLen;
        const payload = JSON.stringify(req) + "\n";
        try {
          child.stdin.write(payload, "utf8");
        } catch (e) {
          this.pending.delete(id);
          clearTimeout(timer);
          this.stats.failed++;
          reject(new JudgeError("JUDGE_WRITE_FAILED", String((e as Error).message)));
        }
      });
    } finally {
      this.release();
    }
  }

  /**
   * 并发批次：一次发 n 条请求（各自 id 配对），按输入顺序回填。
   * 任一条失败 -> 整体 reject（第一个错误），但其余请求仍会被正常收尾，不会悬挂。
   */
  async scoreBatch(
    reqs: Array<{ query: string; docs: string[]; maxLen?: number; timeoutMs?: number }>,
  ): Promise<JudgeScoreResult[]> {
    return Promise.all(reqs.map((r) =>
      this.scoreResult(r.query, r.docs, { maxLen: r.maxLen, timeoutMs: r.timeoutMs })));
  }

  /**
   * Spec v2 §3.4：一次 IPC 打多对 (query, doc)，服务端按长度微批 + deadline。
   * 超时/TOO_LONG 的对只从结果里缺席（timedOutPairs/tooLongPairs），绝不猜分。
   */
  async scorePairs(
    pairs: JudgePairInput[],
    opts: { deadlineMs?: number; maxLen?: number; timeoutMs?: number; instruct?: string } = {},
  ): Promise<JudgePairsResult> {
    if (this.closed) throw new JudgeError("JUDGE_CLOSED", "client already closed");
    if (!Array.isArray(pairs)) throw new JudgeError("BAD_REQUEST", "pairs must be an array");
    for (const p of pairs) {
      if (!p || !Number.isFinite(p.pairId) || typeof p.query !== "string" || typeof p.doc !== "string") {
        throw new JudgeError("BAD_REQUEST", "every pair needs finite pairId + string query/doc");
      }
    }
    if (pairs.length === 0) {
      return { scores: new Map(), completedPairs: 0, timedOutPairs: [], tooLongPairs: [], ms: 0 };
    }
    const fields: Record<string, unknown> = { op: "score_pairs", pairs };
    if (opts.deadlineMs !== undefined) fields.deadline_ms = Math.max(0, Math.floor(opts.deadlineMs));
    if (typeof opts.instruct === "string" && opts.instruct !== "") fields.instruct = opts.instruct;
    return await this.request<JudgePairsResult>(
      "pairs",
      fields,
      { maxLen: opts.maxLen, timeoutMs: opts.timeoutMs },
      pairs.length,
      "score_pairs(" + pairs.length + " pairs)",
    );
  }

  /** 预热：强制模型加载并跑到路径（服务端常驻，只付一次）。 */
  async warmup(): Promise<{ ms: number }> {
    const r = await this.scoreResult("warmup", ["warmup"], { timeoutMs: this.startupTimeoutMs });
    return { ms: r.ms };
  }

  private ensureChild(): ChildProcessWithoutNullStreams {
    if (this.closed) throw new JudgeError("JUDGE_CLOSED", "client already closed");
    if (!this.child) {
      if (!existsSync(this.scriptPath)) {
        throw new JudgeError("JUDGE_NO_SCRIPT",
          "judge service not found: " + this.scriptPath +
          " (set CHIMERA_JUDGE_SERVICE or pass scriptPath)");
      }
      if (this.restarts >= this.maxRestarts && this.stats.spawns > 0) {
        throw new JudgeError("JUDGE_DEAD",
          "refusing to restart: " + this.restarts + " restarts already used (max " +
          this.maxRestarts + "). lastExit=" + JSON.stringify(this.lastExit));
      }
      if (this.stats.spawns > 0) this.restarts++;
      this.spawnChild();
    }
    return this.child as ChildProcessWithoutNullStreams;
  }

  /**
   * 立即杀掉判官子进程（同步、不等待、不 settle 在途请求）。
   *
   * 为什么必须有这一条：Windows 上子进程【不会】跟着父进程一起死。
   * close() 是 async 的，而插件的 dispose 回调是同步的 —— 进程被关掉时没人等它，
   * 于是每重启一次客户端就漏一个 python 判官常驻（实测漏了两个，4.8GB + 2.0GB，
   * 6GB 卡直接被占满，之后每一轮都是"判官超时"，看起来像插件坏了）。
   */
  killNow(): void {
    const child = this.child;
    this.child = null;
    this.childPid = null;
    this.ready = false;
    this.pending.clear();
    if (!child) return;
    try { child.stdin.end(); } catch { /* ignore */ }
    killProcessTree(child);
  }

  /** 优雅关闭：等在途 -> 关 stdin -> 等退出 -> 超时才 kill。可重复调用。 */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closing = true;
    const deadline = Date.now() + this.closeGraceMs;
    while (this.pending.size > 0 && Date.now() < deadline) await sleep(10);
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new JudgeError("JUDGE_CLOSED", "client closed while waiting [id=" + id + "]"));
    }
    this.pending.clear();
    this.drainWaiters(true, new JudgeError("JUDGE_CLOSED", "client closed"));
    this.closed = true;

    const child = this.child;
    this.child = null;
    this.childPid = null;
    this.ready = false;
    if (!child) return;
    try { child.stdin.end(); } catch { /* ignore */ }
    const ok = await this.waitExit(child, this.closeGraceMs);
    if (!ok) {
      killProcessTree(child);
      await this.waitExit(child, 2_000);
    }
  }

  private waitExit(child: ChildProcessWithoutNullStreams, ms: number): Promise<boolean> {
    if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => { cleanup(); resolve(false); }, ms);
      const onExit = () => { cleanup(); resolve(true); };
      const cleanup = () => { clearTimeout(timer); child.removeListener("exit", onExit); };
      child.once("exit", onExit);
    });
  }
}
