#!/usr/bin/env node
/**
 * Syntax check for every TypeScript source file under src/.
 *
 * Uses `node --check`, which parses the file without executing it. Node 22.19+
 * / 24 strip the type annotations natively, so this needs no extra dependency
 * (no tsc install required to catch typos / broken template literals).
 *
 * Usage: node scripts/typecheck.mjs   (or: npm run typecheck)
 * Exit code: 0 when every file parses, 1 when at least one file fails.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const root = process.cwd();
const srcRoot = join(root, 'src');

/* ---------- 0) 有 typescript 就跑真正的类型检查 ---------- */
// 2026-11-20 新增：本仓库不默认带 typescript（保持零依赖构建）。
// `npm i -D typescript @types/node` 之后，同一命令会自动改跑 tsc --noEmit，
// 把"只查语法"升级成"真查类型"（tsconfig 已按宽松档配好，先能过再逐步收紧）。
{
  const tscBin = join(root, 'node_modules', 'typescript', 'bin', 'tsc');
  const tsconfig = join(root, 'tsconfig.json');
  if (existsSync(tscBin) && existsSync(tsconfig)) {
    console.log('typescript detected → running tsc --noEmit');
    const res = spawnSync(process.execPath, [tscBin, '--noEmit', '-p', tsconfig], { encoding: 'utf8', stdio: 'inherit' });
    process.exit(res.status === 0 ? 0 : 1);
  }
  console.log('typescript not installed → fallback to syntax check (node --check)');
  console.log('  tip: npm i -D typescript @types/node 可启用完整类型检查');
}

/** @param {string} dir */
function walk(dir, out) {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    const st = statSync(path);
    if (st.isDirectory()) {
      if (name === 'node_modules') continue;
      walk(path, out);
    } else if (name.endsWith('.ts')) {
      out.push(path);
    }
  }
  return out;
}

const files = walk(srcRoot, []).sort();
if (files.length === 0) {
  console.error('typecheck: no .ts file found under src/');
  process.exit(1);
}

let failed = 0;
for (const file of files) {
  const res = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
  if (res.status === 0) {
    console.log('ok   ' + relative(root, file));
  } else {
    failed += 1;
    console.error('FAIL ' + relative(root, file));
    const detail = (res.stderr || res.stdout || '').trim();
    if (detail) console.error(detail);
  }
}

console.log('\n' + (files.length - failed) + '/' + files.length + ' files passed syntax check');
process.exit(failed === 0 ? 0 : 1);
