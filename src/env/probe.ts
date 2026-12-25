/**
 * src/env/probe.ts -- 本机环境实时探针（本地直读，不让模型"回忆"）。
 *
 * 为什么：environment 记忆一旦写成 static，换了 CPU/GPU/硬盘就过时；而本机事实本来就
 * 能直接查。这里把可探的（OS/CPU/内存/GPU/磁盘/Node/Python/路径）用系统接口读出来，
 * 缓存 60s，模型看到的是"刚刚查到的结果"，不是一个需要先验判断的记忆。
 *
 * 边界：
 *   · 只探本机。远程 NAS / 别的电脑不能本地直查，走 environment 记忆的 host 字段。
 *   · 探不到就留空/写 note，不编造；不让探测失败阻断主流程。
 *   · 输出必须短：compact 一行 <= 400 字；完整 JSON 给工具/面板用。
 *
 * 两种取法（2026-11-27 加，为注入链路服务）：
 *   · probeLocal()  同步全量探测 —— 工具/CLI/测试用，会阻塞；冷启约 2~4s。
 *   · peekEnv()     只读缓存 —— pre-step 注入用；缓存没热就返回 null，【绝不阻塞】。
 *   · warmupEnv()   异步预热 —— 进程启动后调一次，探测结果进缓存，供 peekEnv 读。
 *
 * 为什么注入侧不能直接 probeLocal()：pre-step 有 5s 总预算，而 GPU/磁盘探测靠
 * nvidia-smi + PowerShell（各 1.5~2.5s 超时），冷启一次就能把判官预算吃光。
 */
import { spawn } from 'node:child_process';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import { join } from 'node:path';

export interface EnvSnapshot {
  ts: string;
  host: string;
  os: { type: string; release: string; version: string; arch: string; hostname: string };
  cpu: { model: string; cores: number };
  memGB: number;
  gpus: string[];
  disks: string[];
  node: string;
  python: string | null;
  paths: { repo: string; memory: string; modelCache: string };
  note?: string;
  cached?: boolean;
}

export interface ProbeOptions {
  hostId?: string;
  pythonPath?: string;
  repoPath?: string;
  memoryRoot?: string;
  ttlMs?: number;
  force?: boolean;
  /** 轻量模式：跳过 GPU/磁盘（各 1.5~2.5s），只探 OS/CPU/内存/Node/Python。 */
  fast?: boolean;
}

const DEFAULTS = {
  hostId: 'local',
  // 跨设备红线：本机路径只作环境默认，允许 env/profile 覆盖；不写死 <venv> 这类个人路径。
  pythonPath: process.env.CHIMERA_JUDGE_PYTHON || process.env.JUDGE_PYTHON ||
    (process.platform === 'win32' ? 'python.exe' : 'python3'),
  repoPath: process.env.CHIMERA_REPO_ROOT || process.cwd(),
  memoryRoot: process.env.MEMORY_ROOT || join(os.homedir(), '.dsh', 'memory'),
  ttlMs: 60_000,
};

const cache = new Map<string, { at: number; snap: EnvSnapshot }>();

function runSync(cmd: string, args: string[], timeout: number): string {
  try {
    const r = spawnSync(cmd, args, { encoding: 'utf8', timeout, windowsHide: true });
    if (r.status === 0 && typeof r.stdout === 'string') return r.stdout.trim();
  } catch {
    /* ignore */
  }
  return '';
}

function runAsync(cmd: string, args: string[], timeout: number): Promise<string> {
  return new Promise((resolve) => {
    let settled = false;
    const done = (v: string): void => {
      if (settled) return;
      settled = true;
      resolve(v);
    };
    try {
      const child = spawn(cmd, args, { windowsHide: true });
      let out = '';
      const timer = setTimeout(() => {
        try {
          child.kill();
        } catch {
          /* ignore */
        }
        done('');
      }, timeout);
      child.stdout.on('data', (b: Buffer) => {
        out += b.toString('utf8');
      });
      child.on('error', () => {
        clearTimeout(timer);
        done('');
      });
      child.on('close', (code: number | null) => {
        clearTimeout(timer);
        done(code === 0 ? out.trim() : '');
      });
    } catch {
      done('');
    }
  });
}

/** GPU：先 nvidia-smi；失败退 CIM（只给名字）。返回 null 表示"没探"，不是"确实没有"。 */
function gpuArgs(): { cmd: string; args: string[] } | null {
  if (process.platform !== 'win32') {
    return { cmd: 'nvidia-smi', args: ['--query-gpu=name,memory.total', '--format=csv,noheader'] };
  }
  // Windows 上 nvidia-smi 可能不在 PATH 的中间环节；先试一次，失败再 CIM。
  // 这里返回 nvidia-smi，CIM 兜底在 parseGpus 里做（同步/异步各一份）。
  return { cmd: 'nvidia-smi', args: ['--query-gpu=name,memory.total', '--format=csv,noheader'] };
}

const CIM_GPU_ARGS = [
  '-NoProfile',
  '-Command',
  'Get-CimInstance Win32_VideoController | Select-Object -ExpandProperty Name',
];

function parseGpus(out: string): string[] {
  if (!out) return [];
  return out
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, 3);
}

const DISK_PS_ARGS = [
  '-NoProfile',
  '-Command',
  "Get-CimInstance Win32_LogicalDisk -Filter 'DriveType=3' | ForEach-Object { '{0} {1}/{2}GB' -f $_.DeviceID, [math]::Round($_.Size/1GB), [math]::Round($_.FreeSpace/1GB) }",
];

function parseDisks(out: string): string[] {
  if (!out) return [];
  return out
    .split(/\r?\n/)
    .map((s) => s.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
}

function pythonVersionSync(pythonPath: string): string | null {
  // 不要求绝对路径：python/python3 可能来自 PATH，existsSync 会误判为不存在
  const out = runSync(pythonPath, ['--version'], 2000);
  return out ? out.replace(/^Python\s+/i, '').trim() : null;
}

async function pythonVersionAsync(pythonPath: string): Promise<string | null> {
  const out = await runAsync(pythonPath, ['--version'], 2000);
  return out ? out.replace(/^Python\s+/i, '').trim() : null;
}

function baseSnap(hostId: string, opts: ProbeOptions): Omit<EnvSnapshot, 'gpus' | 'disks' | 'python'> {
  const cpus = os.cpus();
  return {
    ts: new Date().toISOString(),
    host: hostId,
    os: {
      type: os.type(),
      release: os.release(),
      version: typeof os.version === 'function' ? os.version() : os.release(),
      arch: os.arch(),
      hostname: os.hostname(),
    },
    cpu: { model: (cpus[0]?.model ?? 'unknown').replace(/\s+/g, ' ').trim(), cores: cpus.length },
    memGB: Math.round((os.totalmem() / 1024 ** 3) * 10) / 10,
    node: process.version,
    paths: {
      repo: opts.repoPath || DEFAULTS.repoPath,
      memory: opts.memoryRoot || DEFAULTS.memoryRoot,
      modelCache: process.env.HF_HOME || process.env.HUGGINGFACE_HUB_CACHE ||
        join(os.homedir(), '.cache', 'huggingface', 'hub'),
    },
  };
}

function finalize(snap: EnvSnapshot): EnvSnapshot {
  if (snap.gpus.length === 0) snap.note = 'GPU 未探到（nvidia-smi 与 CIM 都失败）';
  if (snap.disks.length === 0 && snap.note === undefined) snap.note = '磁盘未探到（CIM 失败）';
  return snap;
}

/** 本机快照（60s 缓存；force 跳过缓存）。同步阻塞，给工具/测试用。 */
export function probeLocal(opts: ProbeOptions = {}): EnvSnapshot {
  const hostId = opts.hostId || DEFAULTS.hostId;
  const ttl = Number.isFinite(opts.ttlMs) ? (opts.ttlMs as number) : DEFAULTS.ttlMs;
  const hit = cache.get(hostId);
  if (!opts.force && hit && Date.now() - hit.at < ttl) {
    return { ...hit.snap, cached: true };
  }

  const base = baseSnap(hostId, opts);
  let gpus: string[] = [];
  let disks: string[] = [];
  if (opts.fast !== true) {
    const ga = gpuArgs();
    if (ga) gpus = parseGpus(runSync(ga.cmd, ga.args, 1500));
    if (gpus.length === 0 && process.platform === 'win32') {
      gpus = parseGpus(runSync('powershell', CIM_GPU_ARGS, 2500));
    }
    disks =
      process.platform === 'win32'
        ? parseDisks(runSync('powershell', DISK_PS_ARGS, 2500))
        : parseDisks(runSync('df', ['-h', '/', '/home'], 1500).split(/\r?\n/).slice(1, 4).join('\n'));
  }

  const snap = finalize({
    ...base,
    gpus,
    disks,
    python: pythonVersionSync(opts.pythonPath || DEFAULTS.pythonPath),
  });
  cache.set(hostId, { at: Date.now(), snap });
  return snap;
}

/**
 * 异步全量探测（不阻塞事件循环）。预热用；结果写进缓存供 peekEnv 读。
 * 探测失败也写缓存（带 note），避免每轮都重试一遍慢命令。
 */
export async function probeAsync(opts: ProbeOptions = {}): Promise<EnvSnapshot> {
  const hostId = opts.hostId || DEFAULTS.hostId;
  const base = baseSnap(hostId, opts);
  let gpus: string[] = [];
  let disks: string[] = [];

  if (opts.fast !== true) {
    const ga = gpuArgs();
    if (ga) gpus = parseGpus(await runAsync(ga.cmd, ga.args, 1500));
    if (gpus.length === 0 && process.platform === 'win32') {
      gpus = parseGpus(await runAsync('powershell', CIM_GPU_ARGS, 2500));
    }
    if (process.platform === 'win32') {
      disks = parseDisks(await runAsync('powershell', DISK_PS_ARGS, 2500));
    } else {
      const df = await runAsync('df', ['-h', '/', '/home'], 1500);
      disks = parseDisks(df.split(/\r?\n/).slice(1, 4).join('\n'));
    }
  }

  const snap = finalize({
    ...base,
    gpus,
    disks,
    python: await pythonVersionAsync(opts.pythonPath || DEFAULTS.pythonPath),
  });
  cache.set(hostId, { at: Date.now(), snap });
  return snap;
}

/**
 * 只读缓存：热则返回快照，冷则 null。**永远不阻塞**。
 * pre-step 注入侧只准用它 —— 见文件头"为什么注入侧不能直接 probeLocal()"。
 */
export function peekEnv(opts: { hostId?: string; ttlMs?: number } = {}): EnvSnapshot | null {
  const hostId = opts.hostId || DEFAULTS.hostId;
  const ttl = Number.isFinite(opts.ttlMs) ? (opts.ttlMs as number) : DEFAULTS.ttlMs;
  const hit = cache.get(hostId);
  if (!hit) return null;
  if (Date.now() - hit.at >= ttl) return { ...hit.snap, cached: true };
  return { ...hit.snap, cached: true };
}

let warmStarted = false;
/** 幂等异步预热：进程启动后调一次即可；重复调用只跑一次。 */
export function warmupEnv(opts: ProbeOptions = {}): Promise<EnvSnapshot | null> {
  if (warmStarted) return Promise.resolve(null);
  warmStarted = true;
  return probeAsync(opts).catch(() => {
    warmStarted = false;
    return null;
  });
}

/** 测试用：清缓存 + 允许重新预热 */
export function resetEnvCache(): void {
  cache.clear();
  warmStarted = false;
}

/** 一行版，给 pre-step 注入/日志用；硬上限 400 字 */
export function formatCompact(s: EnvSnapshot): string {
  const parts = [
    'OS ' + s.os.type + ' ' + s.os.release,
    'CPU ' + s.cpu.model + ' ×' + s.cpu.cores,
    'RAM ' + s.memGB + 'GB',
    'GPU ' + (s.gpus.length > 0 ? s.gpus.join(' / ') : 'unknown'),
    'Disk ' + (s.disks.length > 0 ? s.disks.join(' / ') : 'unknown'),
    'Node ' + s.node,
    'Python ' + (s.python ?? 'unknown'),
  ];
  const out =
    '【本机环境·实时】' + parts.join('；') + '（探于 ' + s.ts + (s.cached ? '，缓存' : '') + '）';
  return out.length > 400 ? out.slice(0, 397) + '…' : out;
}

/**
 * 环境意图判定：query 命中这些词才注入实时环境行。
 *
 * 为什么不是每轮都注入：environment 是"特殊召回池"，不是常识层；每轮塞 400 字
 * 会挤掉真正的记忆预算。命中意图 = "这轮大概率要谈机器本身"。
 */
const ENV_INTENT_RE =
  /本机|这台|当前(?:机器|设备|电脑|环境)|设备|硬件|配置|环境|路径|目录|安装|部署|端口|驱动|显卡|显存|GPU|CPU|内存|磁盘|硬盘|Python|Node|版本|显存|CUDA|cuDNN|系统|Windows|Linux|WSL|SSH/i;

export function envIntent(text: string): boolean {
  if (typeof text !== 'string' || text === '') return false;
  return ENV_INTENT_RE.test(text);
}
