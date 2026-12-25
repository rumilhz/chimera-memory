#!/usr/bin/env node
/**
 * build-lib.mjs -- 编译标准 DSH 单包双出口产物到 lib/。
 *
 * 为什么必须有这一步：
 *   Node 24/26 禁止对 node_modules/ 内的 .ts 做类型剥离（ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING），
 *   标准 DSH 插件通过 `dsh plugin add` 装进 node_modules/ 后必须运行纯 .js 产物。
 *
 * 产出：
 *   - lib/**\/*.js       由 tsc 编译 src/**\/*.ts（rewriteRelativeImportExtensions）+ 拷贝 src/**\/*.js 并改写相对 .ts 导入
 *   - lib/core/schema.sql 拷贝自 src/core/schema.sql
 *   - lib/client.js      拷贝自 panel/client.js，仅将 ModuleLoader id 改为单包名 'chimera-memory'
 */
import { spawnSync } from 'node:child_process';
import {
  cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const toolsDir = dirname(fileURLToPath(import.meta.url));
const root = resolve(toolsDir, '..');
const srcDir = join(root, 'src');
const libDir = join(root, 'lib');
const tscBin = join(root, 'node_modules', 'typescript', 'bin', 'tsc');

if (!existsSync(tscBin)) {
  throw new Error('typescript compiler not found: ' + tscBin);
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

function rewriteTsSpecifiers(code) {
  // Rewrite relative ESM static/dynamic import & export specifiers ending in .ts -> .js
  return code
    .replace(/(\bfrom\s+['"])(\.\.?\/[^'"]+)\.ts(['"])/g, '$1$2.js$3')
    .replace(/(\bimport\s*\(\s*['"])(\.\.?\/[^'"]+)\.ts(['"]\s*\))/g, '$1$2.js$3');
}

// 1) Clean lib/
rmSync(libDir, { recursive: true, force: true });
mkdirSync(libDir, { recursive: true });

// 2) Compile src/**/*.ts -> lib/**/*.js
console.log('[build-lib] compiling src/**/*.ts via tsc -p tsconfig.build.json');
const tsc = spawnSync(process.execPath, [tscBin, '-p', join(root, 'tsconfig.build.json')], {
  cwd: root,
  stdio: 'inherit',
});
if (tsc.status !== 0) {
  console.error('[build-lib] tsc failed with exit code ' + String(tsc.status));
  process.exit(tsc.status || 1);
}

// 3) Copy src/**/*.js (skipping *.bak*) and rewrite relative .ts specifiers
let jsCopied = 0;
for (const srcFile of walkFiles(srcDir)) {
  const name = srcFile.split(sep).pop();
  if (/\.bak($|[.\-])/.test(name)) continue;
  if (!name.endsWith('.js')) continue;
  const rel = relative(srcDir, srcFile);
  const dstFile = join(libDir, rel);
  mkdirSync(dirname(dstFile), { recursive: true });
  const raw = readFileSync(srcFile, 'utf8');
  writeFileSync(dstFile, rewriteTsSpecifiers(raw), 'utf8');
  jsCopied++;
}
console.log(`[build-lib] copied & rewrote ${jsCopied} .js file(s)`);

// 4) Copy schema.sql
const schemaSrc = join(srcDir, 'core', 'schema.sql');
const schemaDst = join(libDir, 'core', 'schema.sql');
mkdirSync(dirname(schemaDst), { recursive: true });
cpSync(schemaSrc, schemaDst);
console.log('[build-lib] copied core/schema.sql');

// 5) Emit lib/client.js from panel/client.js with single-package ModuleLoader id
const panelClientSrc = join(root, 'panel', 'client.js');
const clientRaw = readFileSync(panelClientSrc, 'utf8');
const targetId = "id: '@local/chimera-memory-panel'";
const occurrences = clientRaw.split(targetId).length - 1;
if (occurrences !== 1) {
  throw new Error(`expected exactly 1 occurrence of ${targetId} in panel/client.js, found ${occurrences}`);
}
const clientOut = clientRaw.replace(targetId, "id: 'chimera-memory'");
writeFileSync(join(libDir, 'client.js'), clientOut, 'utf8');
console.log('[build-lib] emitted lib/client.js (id: chimera-memory)');

// 6) Verify no dangling relative .ts specifiers remain in lib/**/*.js (ignore comments)
const dangling = [];
for (const f of walkFiles(libDir)) {
  if (!f.endsWith('.js')) continue;
  const txt = readFileSync(f, 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
  if (/(\bfrom\s+['"]\.\.?\/[^'"]+\.ts['"]|\bimport\s*\(\s*['"]\.\.?\/[^'"]+\.ts['"]\s*\))/.test(txt)) {
    dangling.push(relative(root, f));
  }
}
if (dangling.length > 0) {
  throw new Error('dangling .ts import specifier(s) in lib/: ' + dangling.join(', '));
}

// 7) Syntax check entry points
for (const checkRel of ['lib/hook/plugin-entry.js', 'lib/client.js']) {
  const chk = spawnSync(process.execPath, ['--check', join(root, checkRel)], { stdio: 'inherit' });
  if (chk.status !== 0) {
    console.error('[build-lib] node --check failed on ' + checkRel);
    process.exit(chk.status || 1);
  }
}

console.log(`[build-lib] done: ${walkFiles(libDir).length} file(s) in lib/`);
