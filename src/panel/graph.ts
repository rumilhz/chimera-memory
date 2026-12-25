/**
 * src/panel/graph.ts -- UI Spec v2 只读图谱 API：GET /graph 的载荷构建（不碰读路径与 Reconciler）。
 *
 * 载荷（精简视图；键序即线序，gzip 后远低于 100KB 硬指标）：
 *   { ok, version, generatedAt, nodeFields, codes, projects, regions, nodes, edges, activation, stats }
 * - version：memories MAX(updated_at) 的毫秒字符串（空库 "0"）；变化即数据有变更。
 * - nodeFields：nodes 数组每列的含义，固定为
 *   ["id","title","region","mut","pinned","layer","degree","state","weight","hub","pos"]
 *   其中 region 是 regions 下标，mut/layer/state 是 codes 对应下标的索引，pinned/hub 为 0|1，
 *   title 最多 40 个码点，不带 summary/body/revs（详情走既有 GET /memories/:id）。
 * - codes：{ mut:[...], layer:[...], state:["active","superseded"], rel:[...] } 代码字典。
 * - projects：{ regionKey: 项目全名 } 字典表（regionKey="global" 时为 "Global"）。
 * - regions：[{ k:regionKey, n:短名, c:colorForScope 颜色, center:[x,y,z], count, hubId }]
 * - edges：[[srcIdx, dstIdx, relCode, skeleton], ...]；relCode 索引 codes.rel；
 *   parent_id 与 mem_edge(rel='parent') 合并去重，同一对节点语义边优先于 parent；
 *   skeleton=1 表示骨架边（parent 树边，或按关系优先级贪心入选的非 parent 关联边——双端容量约束保证最终骨架图中每节点至多 2 条此类边）。
 * - activation：{ sessionId, turn, activeRegion, borrowedRegions, injectedIds, candidateIds }
 *   取自 <memoryRoot>/_meta/trace.jsonl 中该 sessionId 的最新一行（无 sessionId 时全空），
 *   只保留图中实际存在的节点 id。
 * - 默认仅 active 节点；includeSuperseded 时加 superseded；archived/tombstoned 永不返回。
 * 坐标：全局在核心球域、项目区在 ~0.68R 球壳（Fibonacci + 确定性轻排斥），
 * 区内按 id 哈希的确定性高斯分布；根/pinned/common/超级 Hub 靠近区中心。重开库结果一致。
 */
import { closeSync, openSync, readSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import type { Store } from '../core/store.ts';
import { colorForScope, shortProjectName } from '../project/registry.ts';

export const GRAPH_NODE_FIELDS: readonly string[] = [
  'id', 'title', 'region', 'mut', 'pinned', 'layer', 'degree', 'state', 'weight', 'hub', 'pos',
];

const BASE_MUT = ['fact', 'rule', 'decision', 'state', 'lesson', 'requirement', 'procedure', 'warning', 'constraint', 'preference', 'project', 'env'];
const BASE_LAYER = ['pool', 'common', 'environment'];
const BASE_STATE = ['active', 'superseded'];
const BASE_REL = ['parent', 'contradicts', 'supersedes', 'derived_from', 'depends', 'refines'];

/** 语义边优先于 parent：数值越大优先级越高（未知非 parent 关系取 2）。 */
function relPriority(rel: string): number {
  switch (rel) {
    case 'contradicts': return 5;
    case 'supersedes': return 4;
    case 'derived_from': return 3;
    case 'depends': return 2;
    case 'refines': return 1;
    case 'parent': return 0;
    default: return 2;
  }
}

export interface GraphOptions {
  sessionId?: string;
  includeSuperseded?: boolean;
  projectKey?: string;
}

export type GraphPos = [number, number, number];
/** [id, title, regionIdx, mutCode, pinned01, layerCode, degree, stateCode, weight, hub01, pos] */
export type GraphNodeTuple = [string, string, number, number, number, number, number, number, number, number, GraphPos];
/** [srcIdx, dstIdx, relCode, skeleton01] */
export type GraphEdgeTuple = [number, number, number, number];

export interface GraphRegion {
  k: string;
  n: string;
  c: string;
  center: GraphPos;
  count: number;
  hubId: string | null;
}

export interface GraphActivation {
  sessionId: string;
  turn: number | null;
  activeRegion: string | null;
  borrowedRegions: string[];
  injectedIds: string[];
  candidateIds: string[];
}

export interface GraphPayload {
  ok: true;
  version: string;
  generatedAt: string;
  nodeFields: readonly string[];
  codes: { mut: string[]; layer: string[]; state: string[]; rel: string[] };
  projects: Record<string, string>;
  regions: GraphRegion[];
  nodes: GraphNodeTuple[];
  edges: GraphEdgeTuple[];
  activation: GraphActivation;
  stats: {
    nodes: number;
    edges: number;
    skeletonEdges: number;
    regions: number;
    hubs: number;
    includedSuperseded: boolean;
    projectKey: string | null;
  };
}

interface MemRow {
  id: string;
  parent_id: string | null;
  title: string;
  scope: string;
  scope_key: string | null;
  mutability: string | null;
  pinned: number | null;
  layer: string | null;
  state: string;
  updated_at: string;
  ev?: number | null;
}

function regionKeyOf(scope: string, scopeKey: string | null): string {
  if (scope === 'global' || !scopeKey) return 'global';
  return scopeKey;
}

// ------------------------------------------------------------ 确定性坐标

function hashStr(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) ^ (t >>> 28)) >>> 0;
  };
}

/** 返回 [0,1) 均匀数生成器与高斯并行生成共用（Box-Muller）。 */
function makeRng(seedInput: string): { rand: () => number; gauss: () => number } {
  const next = mulberry32(hashStr(seedInput));
  const rand = () => next() / 4294967296;
  let spare: number | null = null;
  const gauss = () => {
    if (spare !== null) { const v = spare; spare = null; return v; }
    let u = 0; let v = 0;
    do { u = rand(); v = rand(); } while (u <= 1e-12);
    const r = Math.sqrt(-2 * Math.log(u));
    const t = Math.PI * 2 * v;
    spare = r * Math.sin(t);
    return r * Math.cos(t);
  };
  return { rand, gauss };
}

function r3(v: number): number {
  const x = Math.round(v * 1000) / 1000;
  return x === 0 ? 0 : x;
}

const SHELL_R = 0.68;

function regionCenters(projectKeys: string[]): GraphPos[] {
  const m = projectKeys.length;
  const centers: GraphPos[] = projectKeys.map((_, i) => {
    const y = m === 1 ? 0 : 1 - (i / Math.max(1, m - 1)) * 2;
    const rad = Math.sqrt(Math.max(0, 1 - y * y));
    const theta = i * 2.399963229728653;
    return [Math.cos(theta) * rad * SHELL_R, y * SHELL_R, Math.sin(theta) * rad * SHELL_R];
  });
  // 确定性轻排斥：反复把过近的中心互相推开，再归一化回球壳半径。
  for (let iter = 0; iter < 20 && m > 1; iter++) {
    for (let i = 0; i < m; i++) {
      for (let j = i + 1; j < m; j++) {
        const a = centers[i]; const b = centers[j];
        const dx = b[0] - a[0]; const dy = b[1] - a[1]; const dz = b[2] - a[2];
        const dist = Math.sqrt(dx * dx + dy * dy + dz * dz);
        if (dist >= 0.4) continue;
        let ux = dx; let uy = dy; let uz = dz;
        if (dist < 1e-9) {
          const h = makeRng(projectKeys[i] + '|' + projectKeys[j]);
          ux = h.gauss(); uy = h.gauss(); uz = h.gauss();
        }
        const l = Math.sqrt(ux * ux + uy * uy + uz * uz) || 1;
        const push = ((0.4 - Math.max(dist, 0)) * 0.35) / l;
        ux *= push; uy *= push; uz *= push;
        centers[i] = [a[0] - ux, a[1] - uy, a[2] - uz];
        centers[j] = [b[0] + ux, b[1] + uy, b[2] + uz];
      }
    }
    for (let i = 0; i < m; i++) {
      const c = centers[i];
      const l = Math.sqrt(c[0] * c[0] + c[1] * c[1] + c[2] * c[2]) || 1;
      centers[i] = [(c[0] / l) * SHELL_R, (c[1] / l) * SHELL_R, (c[2] / l) * SHELL_R];
    }
  }
  return centers.map((c) => [r3(c[0]), r3(c[1]), r3(c[2])]);
}

function nodePos(id: string, parentId: string, center: GraphPos, regionKey: string, regionCount: number, isHub: boolean): GraphPos {
  const { rand, gauss } = makeRng(id);
  if (regionKey === 'global') {
    // 核心球域：随机方向 + 0.06–0.25R 半径（hub 更靠近原点）。
    let x = gauss(); let y = gauss(); let z = gauss();
    const l = Math.sqrt(x * x + y * y + z * z) || 1;
    x /= l; y /= l; z /= l;
    const radius = isHub ? 0.04 + 0.07 * rand() : 0.06 + 0.19 * rand();
    return [r3(x * radius), r3(y * radius), r3(z * radius)];
  }
  if (isHub) {
    const hb = makeRng(id + '|hub-v21');
    const ox = hb.gauss() * 0.032; const oy = hb.gauss() * 0.03; const oz = hb.gauss() * 0.032;
    return [r3(center[0] + ox), r3(center[1] + oy), r3(center[2] + oz)];
  }
  // UI v2.1：确定性各向异性星云 + 触须分支 + 轻微螺旋扭曲，打破各向同性高斯的正圆球轮廓。
  // 仍完全由 (regionKey, id, parentId) 决定，不跑运行期力导向，重开库逐坐标一致。
  const br = makeRng(regionKey + '|organic-v21');
  const yaw = br.rand() * Math.PI * 2;
  const pitch = (br.rand() - 0.5) * 1.25;
  const roll = (br.rand() - 0.5) * 1.7;
  const twistSign = br.rand() < 0.5 ? -1 : 1;
  const ax = 1.28 + br.rand() * 0.22;
  const ay = 0.82 + br.rand() * 0.16;
  const az = 0.48 + br.rand() * 0.16;
  const sigma = Math.min(0.165, Math.max(0.055, 0.048 + 0.0072 * Math.sqrt(Math.max(1, regionCount))));
  let x = gauss() * sigma * ax;
  let y = gauss() * sigma * ay;
  let z = gauss() * sigma * az;
  // 3–4 条确定性触须：同一 parent 家族的节点仍可分散到不同触须，轮廓呈不规则星云叶片而非圆球。
  const lobe = hashStr((parentId || '') + '|' + id) % 4;
  const lobeAng = lobe * (Math.PI * 2 / 4) + 0.55 * twistSign;
  const baseR = Math.sqrt(x * x + y * y + z * z);
  const t = baseR / (sigma * 1.5 + 1e-9);
  const lobeAmp = 0.075 * (0.55 + 0.45 * rand());
  x += Math.cos(lobeAng) * lobeAmp * (0.35 + 0.8 * Math.min(2.2, t));
  y += Math.sin(lobeAng) * lobeAmp * (0.35 + 0.8 * Math.min(2.2, t));
  z += (lobe % 2 === 0 ? 0.03 : -0.03) * (0.4 + 0.7 * Math.min(2.2, t));
  // 沿局部 Z 的轻微螺旋扭曲。
  const swirl = twistSign * 0.7 * (z / (sigma * az * 1.9 + 1e-9));
  const csw = Math.cos(swirl); const ssw = Math.sin(swirl);
  const sx = x * csw - y * ssw; const sy = x * ssw + y * csw; const sz = z;
  // 欧拉旋转：roll(Z) → pitch(X) → yaw(Y)
  const cr = Math.cos(roll); const sr = Math.sin(roll);
  const rx = sx * cr - sy * sr; const ry = sx * sr + sy * cr; const rz = sz;
  const cp = Math.cos(pitch); const sp = Math.sin(pitch);
  const px = rx; const py = ry * cp - rz * sp; const pz = ry * sp + rz * cp;
  const cy = Math.cos(yaw); const syaw = Math.sin(yaw);
  const fx = px * cy + pz * syaw; const fy = py; const fz = -px * syaw + pz * cy;
  // 软半径包裹：小簇紧凑、大簇有延展触须但绝不相邻脑区糊成一团。
  const maxR = Math.min(0.34, 0.115 + 0.075 * Math.log10(1 + Math.max(1, regionCount)));
  const rr = Math.sqrt(fx * fx + fy * fy + fz * fz);
  let k = 1;
  if (rr > maxR * 0.82) {
    const inside = maxR * 0.82; const extra = maxR * 0.18;
    const rr2 = inside + extra * Math.tanh((rr - inside) / extra);
    k = rr2 / rr;
  }
  return [r3(center[0] + fx * k), r3(center[1] + fy * k), r3(center[2] + fz * k)];
}

// ------------------------------------------------------------ 水印与缓存签名

function safeOne(store: Store, sql: string): Record<string, unknown> | undefined {
  try {
    return store.database.prepare(sql).get() as Record<string, unknown> | undefined;
  } catch {
    return undefined;
  }
}

/** 数据签名：覆盖 memories/evidence/feedback/mem_edge/projects 水印 + PRAGMA data_version。 */
export function graphSignature(store: Store): string {
  const mem = safeOne(store, 'SELECT COUNT(*) AS c, MAX(updated_at) AS m FROM memories');
  const ev = safeOne(store, 'SELECT COUNT(*) AS c FROM memory_evidence');
  const fb = safeOne(store, 'SELECT COUNT(*) AS c FROM memory_feedback');
  let edgeMax: unknown = '';
  try {
    const cols = store.database.prepare('PRAGMA table_info(mem_edge)').all() as Array<Record<string, unknown>>;
    if (cols.some((r) => String(r.name) === 'created_at')) {
      edgeMax = safeOne(store, 'SELECT MAX(created_at) AS m FROM mem_edge')?.m ?? '';
    }
  } catch { /* ignore */ }
  const edgeCount = safeOne(store, 'SELECT COUNT(*) AS c FROM mem_edge')?.c ?? '';
  const proj = safeOne(store, 'SELECT COUNT(*) AS c, MAX(updated_at) AS m FROM projects');
  const dv = safeOne(store, 'PRAGMA data_version')?.data_version ?? '';
  return [
    String(mem?.c ?? ''), String(mem?.m ?? ''),
    String(ev?.c ?? ''), String(fb?.c ?? ''),
    String(edgeCount), String(edgeMax),
    String(proj?.c ?? ''), String(proj?.m ?? ''),
    String(dv),
  ].join('|');
}

function versionString(store: Store): string {
  const m = safeOne(store, 'SELECT MAX(updated_at) AS m FROM memories')?.m;
  if (typeof m !== 'string' || m === '') return '0';
  const ms = Date.parse(m);
  return Number.isFinite(ms) ? String(ms) : m;
}

// ------------------------------------------------------------ activation（trace.jsonl 尾读）

interface TraceRec {
  turn?: unknown;
  injected?: unknown;
  candidates?: unknown;
}

function scanLinesReverse(lines: string[], sessionId: string): TraceRec | null {
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (line === '') continue;
    try {
      const r = JSON.parse(line) as Record<string, unknown>;
      if (String(r.sessionId ?? '') === sessionId) return r as TraceRec;
    } catch { /* 跳过坏行 */ }
  }
  return null;
}

function readTraceLatest(memoryRoot: string, sessionId: string): TraceRec | null {
  if (!sessionId) return null;
  const file = join(memoryRoot, '_meta', 'trace.jsonl');
  let size = 0;
  try { size = statSync(file).size; } catch { return null; }
  if (size <= 0) return null;
  const CHUNK = 1 << 20;
  const readRange = (start: number, length: number): string => {
    const fd = openSync(file, 'r');
    try {
      const buf = Buffer.alloc(length);
      const n = readSync(fd, buf, 0, length, start);
      return buf.subarray(0, n).toString('utf8');
    } finally { closeSync(fd); }
  };
  try {
    if (size <= CHUNK) {
      return scanLinesReverse(readRange(0, size).split(/\r?\n/), sessionId);
    }
    const start = size - CHUNK;
    const tail = readRange(start, CHUNK);
    const nl = tail.indexOf('\n');
    const body = nl >= 0 ? tail.slice(nl + 1) : tail;
    const rec = scanLinesReverse(body.split(/\r?\n/), sessionId);
    if (rec) return rec;
    // 尾部窗口内没有该会话：整文件扫描兜底（trace 量级为 MB 级，一次即可）。
    return scanLinesReverse(readRange(0, size).split(/\r?\n/), sessionId);
  } catch {
    return null;
  }
}

function traceStatSig(memoryRoot: string): string {
  try {
    const st = statSync(join(memoryRoot, '_meta', 'trace.jsonl'));
    return `${st.size}:${Math.round(st.mtimeMs)}`;
  } catch {
    return '';
  }
}

function idsFrom(list: unknown): string[] {
  if (!Array.isArray(list)) return [];
  const out: string[] = [];
  for (const it of list) {
    if (it && typeof it === 'object' && typeof (it as { id?: unknown }).id === 'string') {
      out.push((it as { id: string }).id);
    }
  }
  return out;
}

function buildActivation(
  store: Store,
  sessionId: string,
  nodeRegion: Map<string, string>,
): GraphActivation {
  const empty: GraphActivation = {
    sessionId, turn: null, activeRegion: null, borrowedRegions: [], injectedIds: [], candidateIds: [],
  };
  if (!sessionId) return empty;
  let activeRegion: string | null = null;
  try {
    const r = store.database.prepare('SELECT project_key FROM session_project WHERE session_id = ?').get(sessionId) as
      | { project_key?: string } | undefined;
    activeRegion = r?.project_key ? String(r.project_key) : null;
  } catch { /* ignore */ }
  const rec = readTraceLatest(store.memoryRoot, sessionId);
  if (!rec) return { ...empty, activeRegion };
  const rawTurn = rec.turn;
  const turn = typeof rawTurn === 'number' && Number.isFinite(rawTurn)
    ? rawTurn
    : (typeof rawTurn === 'string' && rawTurn.trim() !== '' && Number.isFinite(Number(rawTurn)) ? Number(rawTurn) : null);
  const injectedIds = idsFrom(rec.injected).filter((id) => nodeRegion.has(id));
  const injectedSet = new Set(injectedIds);
  const candidateIds = idsFrom(rec.candidates).filter((id) => nodeRegion.has(id) && !injectedSet.has(id));
  const borrowed = new Set<string>();
  for (const id of injectedIds) {
    const rk = nodeRegion.get(id);
    if (rk && rk !== 'global' && rk !== activeRegion) borrowed.add(rk);
  }
  return {
    sessionId,
    turn,
    activeRegion,
    borrowedRegions: [...borrowed].sort(),
    injectedIds,
    candidateIds,
  };
}

// ------------------------------------------------------------ 主构建

interface PairEdge { s: string; t: string; rel: string }

function pairKey(a: string, b: string): string {
  return a < b ? a + '\u0001' + b : b + '\u0001' + a;
}

function truncTitle(title: string): string {
  return [...String(title ?? '')].slice(0, 40).join('');
}

function codeTable(base: string[], values: Iterable<string>): { codes: string[]; index: Map<string, number> } {
  const extras = new Set<string>();
  for (const v of values) if (v !== '' && !base.includes(v)) extras.add(v);
  const codes = [...base, ...[...extras].sort()];
  const index = new Map(codes.map((c, i) => [c, i]));
  return { codes, index };
}

export function buildMemoryGraph(store: Store, opts: GraphOptions = {}): GraphPayload {
  const sessionId = String(opts.sessionId ?? '');
  const includeSuperseded = opts.includeSuperseded === true;
  const projectKey = String(opts.projectKey ?? '').trim();

  const states = includeSuperseded ? ['active', 'superseded'] : ['active'];
  const placeholders = states.map((s) => `'${s}'`).join(',');
  let rows: MemRow[] = [];
  try {
    rows = store.database.prepare(
      `SELECT m.id, m.parent_id, m.title, m.scope, m.scope_key, m.mutability, m.pinned, m.layer, m.state, m.updated_at,
              (SELECT COUNT(*) FROM memory_evidence e WHERE e.memory_id = m.id) AS ev
         FROM memories m WHERE m.state IN (${placeholders}) ORDER BY m.id ASC`,
    ).all() as unknown as MemRow[];
  } catch {
    try {
      rows = store.database.prepare(
        `SELECT m.id, m.parent_id, m.title, m.scope, m.scope_key, m.mutability, m.pinned, m.layer, m.state, m.updated_at
           FROM memories m WHERE m.state IN (${placeholders}) ORDER BY m.id ASC`,
      ).all() as unknown as MemRow[];
    } catch {
      rows = [];
    }
  }
  if (projectKey !== '') {
    rows = rows.filter((r) => regionKeyOf(String(r.scope ?? ''), r.scope_key ?? null) === projectKey);
  }

  const nodeIndex = new Map<string, number>();
  rows.forEach((r, i) => nodeIndex.set(String(r.id), i));
  const nodeRegionKey = new Map<string, string>();
  for (const r of rows) nodeRegionKey.set(String(r.id), regionKeyOf(String(r.scope ?? ''), r.scope_key ?? null));

  // ---- 边：parent_id 树边与 mem_edge 合并去重（语义优先），确定性处理顺序
  const pairs = new Map<string, PairEdge>();
  const parentPairs = new Set<string>();
  const addEdge = (s: string, t: string, rel: string, isParentTree: boolean): void => {
    if (!s || !t || s === t) return;
    if (!nodeIndex.has(s) || !nodeIndex.has(t)) return;
    const k = pairKey(s, t);
    if (isParentTree) parentPairs.add(k);
    const cur = pairs.get(k);
    if (!cur || relPriority(rel) > relPriority(cur.rel)) pairs.set(k, { s, t, rel });
  };
  for (const r of rows) {
    if (r.parent_id) addEdge(String(r.parent_id), String(r.id), 'parent', true);
  }
  let edgeRows: Array<Record<string, unknown>> = [];
  try {
    edgeRows = store.database.prepare('SELECT src, dst, rel FROM mem_edge ORDER BY src ASC, dst ASC, rel ASC').all() as Array<Record<string, unknown>>;
  } catch { edgeRows = []; }
  // 语义边优先落位：非 parent 边按优先级降序先处理，同级按 src/dst 升序（SQL 已升序，这里稳定分桶）。
  const semanticRows = edgeRows.filter((e) => String(e.rel ?? '') !== 'parent');
  semanticRows.sort((a, b) => {
    const d = relPriority(String(b.rel ?? '')) - relPriority(String(a.rel ?? ''));
    if (d !== 0) return d;
    const as = String(a.src ?? ''); const bs = String(b.src ?? '');
    return as === bs ? String(a.dst ?? '').localeCompare(String(b.dst ?? '')) : as.localeCompare(bs);
  });
  for (const e of semanticRows) addEdge(String(e.src ?? ''), String(e.dst ?? ''), String(e.rel ?? ''), false);
  for (const e of edgeRows) {
    if (String(e.rel ?? '') === 'parent') addEdge(String(e.src ?? ''), String(e.dst ?? ''), 'parent', true);
  }

  // ---- 度数（合并图）
  const degree = new Map<string, number>();
  for (const e of pairs.values()) {
    degree.set(e.s, (degree.get(e.s) ?? 0) + 1);
    degree.set(e.t, (degree.get(e.t) ?? 0) + 1);
  }

  // ---- 骨架：parent 边恒为骨架；非 parent 边贪心入选，双端容量各 ≤2（最终骨架图里每节点至多 2 条非 parent 骨架边）
  const semList: Array<{ k: string; e: PairEdge }> = [];
  for (const [k, e] of pairs) {
    if (e.rel !== 'parent' && !parentPairs.has(k)) semList.push({ k, e });
  }
  semList.sort((a, b) => {
    const d = relPriority(b.e.rel) - relPriority(a.e.rel);
    if (d !== 0) return d;
    const dd = Math.max(degree.get(b.e.s) ?? 0, degree.get(b.e.t) ?? 0)
      - Math.max(degree.get(a.e.s) ?? 0, degree.get(a.e.t) ?? 0);
    if (dd !== 0) return dd;
    return a.k < b.k ? -1 : a.k > b.k ? 1 : 0;
  });
  const skeletonSemantic = new Set<string>();
  const skeletonCap = new Map<string, number>();
  for (const { k, e } of semList) {
    const cs = skeletonCap.get(e.s) ?? 0;
    const ct = skeletonCap.get(e.t) ?? 0;
    if (cs < 2 && ct < 2) {
      skeletonSemantic.add(k);
      skeletonCap.set(e.s, cs + 1);
      skeletonCap.set(e.t, ct + 1);
    }
  }

  // ---- 代码表
  const mutTable = codeTable(BASE_MUT, rows.map((r) => String(r.mutability ?? 'fact') || 'fact'));
  const layerTable = codeTable(BASE_LAYER, rows.map((r) => String(r.layer ?? 'pool') || 'pool'));
  const relTable = codeTable(BASE_REL, [...pairs.values()].map((e) => e.rel));
  const stateIndex = new Map(BASE_STATE.map((s, i) => [s, i]));

  // ---- 区域与中心（global 固定首位原点，其余按节点数降序、key 升序的 Fibonacci 球壳）
  const regionCount = new Map<string, number>();
  for (const r of rows) {
    const k = regionKeyOf(String(r.scope ?? ''), r.scope_key ?? null);
    regionCount.set(k, (regionCount.get(k) ?? 0) + 1);
  }
  const projectKeys = [...regionCount.keys()]
    .filter((k) => k !== 'global')
    .sort((a, b) => ((regionCount.get(b) ?? 0) - (regionCount.get(a) ?? 0)) || (a < b ? -1 : a > b ? 1 : 0));
  const centers = regionCenters(projectKeys);
  const regionOrder: string[] = [];
  if (regionCount.has('global')) regionOrder.push('global');
  regionOrder.push(...projectKeys);
  const centerByKey = new Map<string, GraphPos>();
  if (regionCount.has('global')) centerByKey.set('global', [0, 0, 0]);
  projectKeys.forEach((k, i) => centerByKey.set(k, centers[i]));
  const regionIdxByKey = new Map(regionOrder.map((k, i) => [k, i]));

  // 项目全名字典
  const projectNames = new Map<string, string>();
  try {
    const prows = store.database.prepare('SELECT key, name FROM projects').all() as Array<Record<string, unknown>>;
    for (const p of prows) projectNames.set(String(p.key ?? ''), String(p.name ?? ''));
  } catch { /* ignore */ }
  const projectsDict: Record<string, string> = {};
  for (const k of regionOrder) {
    projectsDict[k] = k === 'global' ? 'Global' : (projectNames.get(k) || k);
  }

  // 每区 hubId：区内度数最大（同度数按 id 升序）
  const hubByRegion = new Map<string, string>();
  {
    const best = new Map<string, { id: string; d: number }>();
    for (const r of rows) {
      const k = regionKeyOf(String(r.scope ?? ''), r.scope_key ?? null);
      const d = degree.get(String(r.id)) ?? 0;
      const cur = best.get(k);
      if (!cur || d > cur.d || (d === cur.d && String(r.id) < cur.id)) best.set(k, { id: String(r.id), d });
    }
    for (const [k, v] of best) hubByRegion.set(k, v.id);
  }

  const regions: GraphRegion[] = regionOrder.map((k) => ({
    k,
    n: k === 'global' ? 'Global' : shortProjectName(store, k),
    c: colorForScope(k === 'global' ? null : k),
    center: centerByKey.get(k) ?? [0, 0, 0],
    count: regionCount.get(k) ?? 0,
    hubId: hubByRegion.get(k) ?? null,
  }));

  // ---- 节点元组
  const isHubOf = (r: MemRow): boolean => {
    const id = String(r.id);
    return !r.parent_id || Number(r.pinned ?? 0) === 1 || String(r.layer ?? '') === 'common' || (degree.get(id) ?? 0) > 40;
  };
  const nodes: GraphNodeTuple[] = rows.map((r): GraphNodeTuple => {
    const id = String(r.id);
    const rk = regionKeyOf(String(r.scope ?? ''), r.scope_key ?? null);
    const hub = isHubOf(r);
    const ev = Number(r.ev ?? 0) || 0;
    const weight = Math.round((
      0.55
      + Math.min(ev, 12) * 0.09
      + (Number(r.pinned ?? 0) === 1 ? 0.75 : 0)
      + (String(r.layer ?? '') === 'common' ? 0.35 : 0)
      + Math.min(degree.get(id) ?? 0, 40) * 0.01
    ) * 100) / 100;
    return [
      id,
      truncTitle(String(r.title ?? '')),
      regionIdxByKey.get(rk) ?? 0,
      mutTable.index.get(String(r.mutability ?? 'fact') || 'fact') ?? 0,
      Number(r.pinned ?? 0) === 1 ? 1 : 0,
      layerTable.index.get(String(r.layer ?? 'pool') || 'pool') ?? 0,
      degree.get(id) ?? 0,
      stateIndex.get(String(r.state ?? 'active')) ?? 0,
      weight,
      hub ? 1 : 0,
      nodePos(id, String(r.parent_id ?? ''), centerByKey.get(rk) ?? [0, 0, 0], rk, regionCount.get(rk) ?? 0, hub),
    ];
  });

  // ---- 边元组（输出按 srcIdx/dstIdx 稳定排序）
  const edges: GraphEdgeTuple[] = [];
  for (const [k, e] of pairs) {
    const s = nodeIndex.get(e.s) ?? -1;
    const t = nodeIndex.get(e.t) ?? -1;
    if (s < 0 || t < 0) continue;
    const skeleton = (e.rel === 'parent' || parentPairs.has(k) || skeletonSemantic.has(k)) ? 1 : 0;
    edges.push([s, t, relTable.index.get(e.rel) ?? 0, skeleton]);
  }
  edges.sort((a, b) => (a[0] - b[0]) || (a[1] - b[1]) || (a[2] - b[2]));

  const activation = buildActivation(store, sessionId, nodeRegionKey);
  const hubs = nodes.reduce((acc, n) => acc + (n[9] === 1 ? 1 : 0), 0);

  return {
    ok: true,
    version: versionString(store),
    generatedAt: new Date().toISOString(),
    nodeFields: GRAPH_NODE_FIELDS,
    codes: {
      mut: mutTable.codes,
      layer: layerTable.codes,
      state: [...BASE_STATE],
      rel: relTable.codes,
    },
    projects: projectsDict,
    regions,
    nodes,
    edges,
    activation,
    stats: {
      nodes: nodes.length,
      edges: edges.length,
      skeletonEdges: edges.reduce((acc, e) => acc + e[3], 0),
      regions: regions.length,
      hubs,
      includedSuperseded: includeSuperseded,
      projectKey: projectKey === '' ? null : projectKey,
    },
  };
}

// ------------------------------------------------------------ 缓存（明文 + gzip Buffer，最多 8 个 key）

export interface GraphBuffers {
  version: string;
  plain: Buffer;
  gzip: Buffer;
}

const bufferCache = new Map<string, GraphBuffers>();
const CACHE_MAX = 8;

export function clearGraphCache(): void {
  bufferCache.clear();
}

export function graphCacheSize(): number {
  return bufferCache.size;
}

export function getGraphBuffers(store: Store, opts: GraphOptions = {}): GraphBuffers {
  const sessionId = String(opts.sessionId ?? '');
  const includeSuperseded = opts.includeSuperseded === true;
  const projectKey = String(opts.projectKey ?? '').trim();
  const sig = graphSignature(store);
  const traceSig = sessionId ? traceStatSig(store.memoryRoot) : '';
  const key = [sig, includeSuperseded ? '1' : '0', projectKey, sessionId, traceSig].join('|');
  const hit = bufferCache.get(key);
  if (hit) {
    bufferCache.delete(key);
    bufferCache.set(key, hit);
    return hit;
  }
  const payload = buildMemoryGraph(store, { sessionId, includeSuperseded, projectKey: projectKey === '' ? undefined : projectKey });
  const plain = Buffer.from(JSON.stringify(payload), 'utf8');
  const gz = gzipSync(plain);
  const entry: GraphBuffers = { version: payload.version, plain, gzip: gz };
  bufferCache.set(key, entry);
  while (bufferCache.size > CACHE_MAX) {
    const oldest = bufferCache.keys().next().value;
    if (oldest === undefined) break;
    bufferCache.delete(oldest);
  }
  return entry;
}
