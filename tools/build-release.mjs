#!/usr/bin/env node
/**
 * build-release.mjs -- 多设备纯云端发行包构建（严格白名单 + 单包 lib/ 编译产物）。
 *
 * 产物：dist/chimera-memory-cloud/（展开目录）+ dist/chimera-memory-cloud-v<version>.zip
 * 先调用 tools/build-lib.mjs 编译纯 JS 入口 lib/（供 `dsh plugin add` 放进 node_modules/ 直接运行），
 * 再按白名单拷贝并执行泄漏扫描。
 */
import { spawnSync } from 'node:child_process';
import {
  chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { dirname, extname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateRawSync } from 'node:zlib';

const toolsDir = dirname(fileURLToPath(import.meta.url));
const root = resolve(toolsDir, '..');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const version = /^[\w.\-]+$/.test(String(pkg.version || '')) ? String(pkg.version) : '0.0.0';
const distRoot = join(root, 'dist');
const outDir = join(distRoot, 'chimera-memory-cloud');
const zipPath = join(distRoot, `chimera-memory-cloud-v${version}.zip`);

const TEXT_EXT = new Set(['.ts', '.js', '.mjs', '.json', '.yml', '.yaml', '.md', '.ps1', '.sh', '.sql', '.txt']);

// 个人路径/用户名/venv/私有项目名的具体脱敏与扫描规则不写进仓库（避免公开源码自身泄漏这些标识）。
// 本机可放置未入库的 tools/private-scrub.local.mjs（已被 .gitignore 的 tools/* 排除）：
//   export const SCRUBS = [...]; export const LEAK_RULES = [...];
// 没有该文件的公开克隆也能正常构建：通用 home 路径/密钥规则始终生效，且源码本身已不含这些标识。
let LOCAL_SCRUBS = [];
let LOCAL_LEAK_RULES = [];
try {
  const localRules = await import('./private-scrub.local.mjs');
  if (Array.isArray(localRules.SCRUBS)) LOCAL_SCRUBS = localRules.SCRUBS;
  if (Array.isArray(localRules.LEAK_RULES)) LOCAL_LEAK_RULES = localRules.LEAK_RULES;
} catch { /* optional local-only rules */ }

/** 发行副本脱敏（仅第二道防线；源码本身应已泛化；本机私有规则从 local 模块追加）。 */
const SCRUBS = [
  [/[A-Za-z]:\\Users\\(?![<\s])[^\\\r\n]+\\/g, '<user-home>\\'],
  ...LOCAL_SCRUBS,
];
const LEAK_RULES = [
  [/[A-Za-z]:\\Users\\(?![<\s])[\w.\-]+\\/, 'real user home path (backslash)'],
  [/[A-Za-z]:\/Users\/(?![<\s])[\w.\-]+\//, 'real user home path (slash)'],
  [/sk-[A-Za-z0-9_\-]{16,}/, 'possible API key value'],
  [/(DEEPSEEK_API_KEY|GLM_API_KEY)\s*[:=]\s*['"]?(?!<|\$\{|your|xxx|example|placeholder)[A-Za-z0-9_\-]{16,}/i, 'plaintext API key value'],
  [/-----BEGIN (RSA |EC |OPENSSH )?PRIVATE KEY-----/, 'private key block'],
  ...LOCAL_LEAK_RULES,
];

function isTextFile(p) { return TEXT_EXT.has(extname(p).toLowerCase()); }
function scrubText(text, rel, report) {
  let out = text;
  for (const [re, rep] of SCRUBS) {
    const next = out.replace(re, rep);
    if (next !== out) { report.push(rel); out = next; }
  }
  return out;
}
function copyFileScrubbed(src, dst, report) {
  mkdirSync(dirname(dst), { recursive: true });
  if (isTextFile(src)) {
    const text = readFileSync(src, 'utf8');
    writeFileSync(dst, scrubText(text, relative(root, dst), report), 'utf8');
  } else {
    cpSync(src, dst);
  }
}
function walkFiles(dir) {
  const out = [];
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, ent.name);
    if (ent.isDirectory()) out.push(...walkFiles(p));
    else if (ent.isFile()) out.push(p);
  }
  return out.sort();
}
const SCRUB_REPORT = [];
const SKIPPED = [];

function copyTree(subName) {
  const treeRoot = join(root, subName);
  if (!existsSync(treeRoot)) throw new Error('source tree missing: ' + subName);
  for (const src of walkFiles(treeRoot)) {
    const name = src.split(sep).pop();
    if (/\.bak($|[.\-])/.test(name)) { SKIPPED.push(relative(root, src)); continue; }
    copyFileScrubbed(src, join(outDir, relative(root, src)), SCRUB_REPORT);
  }
}
function copyWhitelisted(relList) {
  for (const rel of relList) {
    const src = join(root, rel);
    if (!existsSync(src)) throw new Error('whitelist source missing: ' + rel);
    copyFileScrubbed(src, join(outDir, rel), SCRUB_REPORT);
  }
}

function scanDist() {
  const problems = [];
  for (const p of walkFiles(outDir)) {
    const rel = relative(outDir, p);
    const name = p.split(sep).pop();
    if (/\.(sqlite|sqlite-wal|sqlite-shm|db)$/i.test(name)) problems.push(rel + ': db file not allowed');
    if (/\.bak($|[.\-])/.test(name)) problems.push(rel + ': backup file not allowed');
    if (/credentials\.yaml$/i.test(name)) problems.push(rel + ': credentials file not allowed');
    if (/\.jsonl$/i.test(name)) problems.push(rel + ': jsonl data not allowed');
    if (!isTextFile(p)) continue;
    const text = readFileSync(p, 'utf8');
    for (const [re, label] of LEAK_RULES) {
      if (re.test(text)) problems.push(rel + ': ' + label);
    }
  }
  return problems;
}

// ------------------------------------------------------------ minimal ZIP writer (fallback)
const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[n] = c;
  }
  return table;
})();
function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) crc = CRC_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}
function dosDateTime(mtime) {
  const d = new Date(mtime);
  const year = Math.min(2107, Math.max(1980, d.getFullYear()));
  const dosTime = ((d.getHours() & 31) << 11) | ((d.getMinutes() & 63) << 5) | ((Math.floor(d.getSeconds() / 2)) & 31);
  const dosDate = (((year - 1980) & 127) << 9) | (((d.getMonth() + 1) & 15) << 5) | (d.getDate() & 31);
  return { dosTime, dosDate };
}
function writeZip(entries, dest) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, 'utf8');
    const raw = e.data;
    const crc = crc32(raw);
    let method = 8;
    let comp = deflateRawSync(raw, { level: 9 });
    if (comp.length >= raw.length) { method = 0; comp = raw; }
    const { dosTime, dosDate } = dosDateTime(e.mtime || Date.now());
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(dosTime, 10);
    local.writeUInt16LE(dosDate, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(comp.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, nameBuf, comp);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE((3 << 8) | 20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(dosTime, 12);
    central.writeUInt16LE(dosDate, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(comp.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE((0o644 << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);
    offset += local.length + nameBuf.length + comp.length;
  }
  const centralSize = centrals.reduce((a, b) => a + b.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  writeFileSync(dest, Buffer.concat([...locals, ...centrals, end]));
}

function makeZip() {
  if (process.platform === 'win32') {
    const psQuote = (s) => "'" + String(s).replace(/'/g, "''") + "'";
    const cmd = `Compress-Archive -Path ${psQuote(join(outDir, '*'))} -DestinationPath ${psQuote(zipPath)} -Force`;
    const r = spawnSync('powershell.exe', ['-NoProfile', '-Command', cmd], { encoding: 'utf8', timeout: 120000 });
    if (r.status === 0 && existsSync(zipPath)) {
      console.log('[zip] via PowerShell Compress-Archive');
      return;
    }
    console.log('[zip] Compress-Archive unavailable/failed (' + String(r.stderr || r.error || '').slice(0, 200) + '), falling back to built-in writer');
  }
  const entries = walkFiles(outDir).map((p) => ({
    name: relative(outDir, p).split(sep).join('/'),
    data: readFileSync(p),
    mtime: statSync(p).mtime,
  }));
  writeZip(entries, zipPath);
  console.log('[zip] via built-in minimal ZIP writer (' + entries.length + ' entries)');
}

// ------------------------------------------------------------ 0) build lib/ first
const buildLib = spawnSync(process.execPath, [join(toolsDir, 'build-lib.mjs')], { cwd: root, stdio: 'inherit' });
if (buildLib.status !== 0) {
  console.error('[build-release] build-lib.mjs failed with exit code ' + String(buildLib.status));
  process.exit(buildLib.status || 1);
}

// ------------------------------------------------------------ 1) assemble dist/
if (resolve(outDir) !== join(resolve(root), 'dist', 'chimera-memory-cloud')) {
  throw new Error('unexpected output dir, aborting: ' + outDir);
}
mkdirSync(distRoot, { recursive: true });
rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });

copyTree('lib');
copyTree('src');
copyWhitelisted([
  'panel/package.json', 'panel/index.js', 'panel/client.js', 'panel/cordis.patch.yml',
  'package.json', 'cordis.patch.yml',
  'scripts/install.ps1', 'scripts/install.sh', 'scripts/uninstall.ps1', 'scripts/uninstall.sh', 'scripts/verify.mjs',
  'README.md', 'README-INSTALL.md', 'LICENSE',
]);
for (const sh of ['scripts/install.sh', 'scripts/uninstall.sh']) {
  try { chmodSync(join(outDir, sh), 0o755); } catch { /* windows */ }
}

if (SKIPPED.length) console.log('[skip] excluded backup files:\n  ' + SKIPPED.join('\n  '));
if (SCRUB_REPORT.length) console.log('[scrub] release-copy comment sanitized in:\n  ' + [...new Set(SCRUB_REPORT)].join('\n  '));

const problems = scanDist();
if (problems.length) {
  console.error('[leak-scan] FAILED ' + problems.length + ' problem(s):');
  for (const p of problems) console.error('  ' + p);
  process.exit(1);
}
console.log('[leak-scan] clean (no personal paths, usernames, venv names, project names, db/backup files, or plaintext keys)');

try { rmSync(zipPath, { force: true }); } catch { /* ignore */ }
makeZip();

const files = walkFiles(outDir);
let total = 0;
for (const f of files) total += statSync(f).size;
console.log(`[done] ${files.length} files, ${total} bytes -> ${relative(root, outDir)}`);
console.log(`[done] zip: ${relative(root, zipPath)} (${statSync(zipPath).size} bytes)`);
