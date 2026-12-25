#!/usr/bin/env node
/**
 * verify.mjs -- chimera-memory 安装后自检（纯云端发行包）。
 *
 *   node scripts/verify.mjs [--offline] [--live] [--dsh-home <dir>] [--root <dir>] [--port <n>] [--meta-dir <dir>]
 *
 * --offline（默认）：包内文件齐全、零本机残留字符串、cordis 目标存在、临时空库 openStore+buildMemoryGraph。
 * --live：plugin-boot 中 hook-registered ready=true、<port> 的 /pending 与 /graph 返回 200、17891 未监听。
 * 不写任何东西到真实数据目录；空库自检只用系统临时目录。
 */
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { join, dirname, resolve, extname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import net from 'node:net';

const args = process.argv.slice(2);
const opt = { offline: false, live: false };
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === '--offline') opt.offline = true;
  else if (a === '--live') opt.live = true;
  else if (a.startsWith('--dsh-home=')) opt.dshHome = a.slice('--dsh-home='.length);
  else if (a === '--dsh-home') opt.dshHome = args[++i];
  else if (a.startsWith('--root=')) opt.root = a.slice('--root='.length);
  else if (a === '--root') opt.root = args[++i];
  else if (a.startsWith('--port=')) opt.port = Number(a.slice('--port='.length));
  else if (a === '--port') opt.port = Number(args[++i]);
  else if (a.startsWith('--meta-dir=')) opt.metaDir = a.slice('--meta-dir='.length);
  else if (a === '--meta-dir') opt.metaDir = args[++i];
  else if (a.startsWith('--profile=')) opt.profile = a.slice('--profile='.length);
  else if (a === '--profile') opt.profile = args[++i];
}
if (!opt.offline && !opt.live) opt.offline = true;
const port = Number.isInteger(opt.port) && opt.port > 0 ? opt.port : 17890;
const profile = opt.profile || 'desktop';
const scriptDir = dirname(fileURLToPath(import.meta.url));
let root = opt.root ? resolve(opt.root) : resolve(scriptDir, '..');
if (!existsSync(join(root, 'src', 'hook', 'plugin-entry.js')) && !existsSync(join(root, 'lib', 'hook', 'plugin-entry.js'))
  && (existsSync(join(process.cwd(), 'src', 'hook', 'plugin-entry.js')) || existsSync(join(process.cwd(), 'lib', 'hook', 'plugin-entry.js')))) {
  root = process.cwd();
}
const dshHome = opt.dshHome ? resolve(opt.dshHome) : join(homedir(), '.dsh');

let pass = 0; let fail = 0;
function check(name, ok, extra) {
  if (ok) { pass++; console.log('  PASS  ' + name); }
  else { fail++; console.log('  FAIL  ' + name + (extra !== undefined ? ' :: ' + String(extra).slice(0, 300) : '')); }
}

const TEXT_EXT = new Set(['.ts', '.js', '.mjs', '.json', '.yml', '.yaml', '.md', '.ps1', '.sh', '.sql', '.txt']);
// Generic leak rules only: personal names/paths/venv/project names are not stored in tracked source.
const LEAK_RULES = [
  [/[A-Za-z]:\\Users\\(?![<\s])[\w.\-]+\\/, 'real user home path (backslash)'],
  [/[A-Za-z]:\/Users\/(?![<\s])[\w.\-]+\//, 'real user home path (slash)'],
  [/sk-[A-Za-z0-9_\-]{16,}/, 'possible API key value'],
  [/(DEEPSEEK_API_KEY|GLM_API_KEY)\s*[:=]\s*['"]?(?!<|\$\{|your|xxx|example|placeholder)[A-Za-z0-9_\-]{16,}/i, 'plaintext API key value'],
  [/-----BEGIN (RSA |EC |OPENSSH )?PRIVATE KEY-----/, 'private key block'],
];
function walk(dir, out = []) {
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    if (ent.isDirectory() && (ent.name === 'node_modules' || ent.name === '.git')) continue;
    const p = join(dir, ent.name);
    if (ent.isDirectory()) walk(p, out);
    else if (ent.isFile()) out.push(p);
  }
  return out;
}
// 只扫会进发行包的范围（src/panel/scripts/lib + 根包文件）；跳过 node_modules/.git 以及
// tmp/docs/test 等非包内目录，保证在仓库根直接运行 npm test 不会扫爆依赖与本地残留。
function collectScanFiles(base) {
  const out = [];
  for (const d of ['src', 'panel', 'scripts', 'lib']) {
    const abs = join(base, d);
    if (!existsSync(abs)) continue;
    for (const p of walk(abs)) {
      const name = p.split(/[\\/]/).pop();
      if (name === 'project-tree-prototype.js') continue; // 不进发行包的原型脚本
      if (/\.bak($|[.\-])/.test(name)) continue; // 构建时排除的备份文件
      out.push(p);
    }
  }
  for (const f of ['package.json', 'cordis.patch.yml', 'LICENSE', 'README.md', 'README.en.md', 'README-INSTALL.md']) {
    const p = join(base, f);
    if (existsSync(p)) out.push(p);
  }
  return out;
}
function scanTree(base) {
  const problems = [];
  for (const p of collectScanFiles(base)) {
    const name = p.split(/[\\/]/).pop();
    if (/\.(sqlite|sqlite-wal|sqlite-shm|db)$/i.test(name)) problems.push(name + ': db file not allowed');
    if (/\.bak($|[.\-])/.test(name)) problems.push(name + ': backup file not allowed');
    if (/credentials\.yaml$/i.test(name)) problems.push(name + ': credentials file not allowed');
    if (/\.jsonl$/i.test(name)) problems.push(name + ': jsonl data not allowed');
    if (!TEXT_EXT.has(extname(name).toLowerCase())) continue;
    let text;
    try { text = readFileSync(p, 'utf8'); } catch { continue; }
    for (const [re, label] of LEAK_RULES) {
      if (re.test(text)) problems.push(name + ': ' + label);
    }
  }
  return problems;
}

async function offlineChecks() {
  console.log('[offline] root=' + root);
  const hasLibLayout = existsSync(join(root, 'lib', 'hook', 'plugin-entry.js'));
  const required = hasLibLayout ? [
    'package.json', 'cordis.patch.yml', 'README-INSTALL.md',
    'lib/hook/plugin-entry.js', 'lib/core/store.js', 'lib/panel/graph.js', 'lib/client.js',
    'panel/package.json', 'panel/index.js', 'panel/client.js', 'panel/cordis.patch.yml',
    'scripts/install.ps1', 'scripts/install.sh', 'scripts/uninstall.ps1', 'scripts/uninstall.sh', 'scripts/verify.mjs',
  ] : [
    'package.json', 'cordis.patch.yml', 'README-INSTALL.md',
    'src/hook/plugin-entry.js', 'src/panel/graph.ts', 'src/core/store.ts',
    'panel/package.json', 'panel/index.js', 'panel/client.js', 'panel/cordis.patch.yml',
    'scripts/install.ps1', 'scripts/install.sh', 'scripts/uninstall.ps1', 'scripts/uninstall.sh', 'scripts/verify.mjs',
  ];
  const missing = required.filter((r) => !existsSync(join(root, r)));
  check('required files present (' + required.length + ')', missing.length === 0, missing.join(', '));
  const problems = scanTree(root);
  check('no personal residue / secrets / data files', problems.length === 0, problems.slice(0, 8).join('; '));

  // cordis: bundle template at package root + (when --dsh-home given) target profile block
  const template = join(root, 'cordis.patch.yml');
  if (existsSync(template)) {
    const t = readFileSync(template, 'utf8');
    check('bundle cordis.patch.yml registers chimera-memory', /id:\s*chimera-memory/.test(t));
  }
  const profileDir = join(dshHome, 'profiles', profile);
  const cordisPath = join(profileDir, 'cordis.patch.yml');
  if (opt.dshHome) {
    const stdEntry = join(profileDir, 'node_modules', 'chimera-memory', 'lib', 'hook', 'plugin-entry.js');
    const stdClient = join(profileDir, 'node_modules', 'chimera-memory', 'lib', 'client.js');
    if (existsSync(stdEntry)) {
      // 标准单包布局（dsh plugin add）：lib 产物 + cordis + profile package.json；不要求 file://、dbPath 或 @local panel。
      check('standard layout: lib/hook/plugin-entry.js present', true);
      check('standard layout: lib/client.js present', existsSync(stdClient), stdClient);
      check('profile cordis.patch.yml exists', existsSync(cordisPath), cordisPath);
      if (existsSync(cordisPath)) {
        const text = readFileSync(cordisPath, 'utf8');
        check('profile cordis mentions chimera-memory', /chimera-memory/.test(text));
      }
      const pp = join(profileDir, 'package.json');
      check('profile package.json exists', existsSync(pp), pp);
    } else {
      // 旧脚本安装布局（file:// + @local panel junction）。
      check('profile cordis.patch.yml exists', existsSync(cordisPath), cordisPath);
      if (existsSync(cordisPath)) {
        const text = readFileSync(cordisPath, 'utf8');
        const block = /id:\s*chimera-memory\b[\s\S]*?name:\s*'file:\/\/([^']+)'/.exec(text);
        check('profile cordis has chimera-memory block with file:// name', !!block);
        if (block) {
          const target = block[1].replace(/\//g, '/');
          let targetPath = target;
          try { targetPath = fileURLToPath('file://' + target); } catch { /* keep raw */ }
          check('plugin-entry.js target exists on disk', existsSync(targetPath), targetPath);
        }
        const dbMatch = /dbPath:\s*'([^']+)'/.exec(text);
        check('profile cordis config has dbPath', !!dbMatch, dbMatch && dbMatch[1]);
      }
      const linkPath = join(profileDir, 'node_modules', '@local', 'chimera-memory-panel');
      const linkOk = existsSync(join(linkPath, 'client.js'));
      check('panel node_modules link resolves to a panel with client.js', linkOk, linkPath);
    }
  }

  // empty-store smoke in a temp dir (never touches real memory data)
  let tmpRoot = null;
  try {
    const storePath = existsSync(join(root, 'lib', 'core', 'store.js'))
      ? join(root, 'lib', 'core', 'store.js')
      : join(root, 'src', 'core', 'store.ts');
    const graphPath = existsSync(join(root, 'lib', 'panel', 'graph.js'))
      ? join(root, 'lib', 'panel', 'graph.js')
      : join(root, 'src', 'panel', 'graph.ts');
    const storeMod = await import(pathToFileURL(storePath).href);
    const graphMod = await import(pathToFileURL(graphPath).href);
    tmpRoot = mkdtempSync(join(tmpdir(), 'chimera-verify-'));
    const store = storeMod.openStore(join(tmpRoot, 'index.sqlite'), { memoryRoot: tmpRoot });
    try {
      const payload = graphMod.buildMemoryGraph(store, {});
      check('empty temp store: buildMemoryGraph ok:true with 0 nodes', payload.ok === true && payload.nodes.length === 0 && payload.edges.length === 0);
      check('empty temp store: version is "0"', payload.version === '0', payload.version);
    } finally { store.close(); }
  } catch (e) {
    check('empty temp store smoke', false, String(e?.message ?? e));
  } finally {
    if (tmpRoot) { try { rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* ignore */ } }
  }
}

async function liveChecks() {
  console.log('[live] port=' + port + ' dshHome=' + dshHome);
  const metaDir = opt.metaDir ? resolve(opt.metaDir) : join(dshHome, 'memory', '_meta');
  const bootPath = join(metaDir, 'plugin-boot.jsonl');
  let bootOk = false; let bootInfo = '';
  try {
    const lines = readFileSync(bootPath, 'utf8').trim().split(/\r?\n/).filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i--) {
      try {
        const r = JSON.parse(lines[i]);
        if (r.stage === 'hook-registered') { bootOk = r.ready === true; bootInfo = JSON.stringify(r); break; }
      } catch { /* skip bad line */ }
    }
  } catch (e) { bootInfo = String(e?.message ?? e); }
  check('plugin-boot.jsonl contains hook-registered ready=true', bootOk, bootInfo || bootPath);

  for (const pathName of ['/pending', '/graph']) {
    let ok = false; let info = '';
    try {
      const res = await fetch(`http://127.0.0.1:${port}${pathName}`, { signal: AbortSignal.timeout(5000) });
      const body = await res.text();
      let j = null;
      try { j = JSON.parse(body); } catch { /* ignore */ }
      ok = res.status === 200 && !!j && j.ok === true;
      info = 'status=' + res.status + ' body=' + body.slice(0, 120);
    } catch (e) { info = String(e?.message ?? e); }
    check(`GET ${pathName} -> 200 ok:true on port ${port}`, ok, info);
  }

  const notListening = await new Promise((resolve) => {
    const sock = net.connect({ host: '127.0.0.1', port: 17891 });
    let settled = false;
    const done = (v) => {
      if (settled) return;
      settled = true;
      try { sock.removeAllListeners(); sock.destroy(); } catch { /* ignore */ }
      resolve(v);
    };
    sock.setTimeout(1500);
    sock.once('connect', () => done(false));
    sock.once('error', () => done(true));
    sock.once('timeout', () => done(false));
  });
  check('port 17891 is not listening (merged into panel port)', notListening);
}

if (opt.offline) await offlineChecks();
if (opt.live) await liveChecks();
console.log('\nPASS ' + pass + ' / FAIL ' + fail);
console.log('RESULT: ' + (fail === 0 ? 'ALL PASS' : 'FAIL (' + fail + ')'));
process.exitCode = fail === 0 ? 0 : 1;
// 给连接池/socket 收尾留一点时间，避免 Windows 上 process.exit 与关闭中的句柄竞态。
setTimeout(() => process.exit(process.exitCode), 300);
