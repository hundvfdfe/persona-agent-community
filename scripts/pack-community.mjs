#!/usr/bin/env node
/**
 * 社区版打包（纯净、可审计）：
 *   node scripts/build.js && node scripts/pack-community.mjs
 *
 * 白名单只含：lib/（构建产物）、connectors/（连接器契约与骨架）、docs/、说明文件、package.json。
 * 不含：平台实现、vendor/platform1-toolkit、用户数据、src/core。
 */
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync, statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..');
const STAGE = join(ROOT, '.pack-community');
const PKG = join(STAGE, 'package');

const PAYLOAD = ['lib', 'connectors', 'docs'];
const NOTICES = ['README.md', 'ACCEPTABLE_USE.md', 'LICENSE', 'THIRD_PARTY_NOTICES.md'];

if (!existsSync(join(ROOT, 'lib'))) {
  console.error('lib/ 不存在，请先 node scripts/build.js');
  process.exit(1);
}

await rm(STAGE, { recursive: true, force: true });
await mkdir(PKG, { recursive: true });

for (const dir of PAYLOAD) {
  if (existsSync(join(ROOT, dir))) await cp(join(ROOT, dir), join(PKG, dir), { recursive: true });
}
for (const f of NOTICES) {
  if (existsSync(join(ROOT, f))) await cp(join(ROOT, f), join(PKG, f));
}

const pkg = JSON.parse(await readFile(join(ROOT, 'package.json'), 'utf8'));
const shipped = {
  ...pkg,
  files: PAYLOAD.map((d) => d + '/').concat(NOTICES),
  scripts: {
    start: 'node lib/cli.js serve',
    chat: 'node lib/cli.js chat',
    doctor: 'node lib/cli.js doctor',
    consolidate: 'node lib/cli.js consolidate',
  },
};
await writeFile(join(PKG, 'package.json'), JSON.stringify(shipped, null, 2), 'utf8');

const OUT = join(ROOT, '..', `${pkg.name}-${pkg.version}-community.tgz`);
await rm(OUT, { force: true });
const r = spawnSync('tar', ['-czf', OUT, '-C', STAGE, 'package'], { stdio: 'inherit' });
if (r.status !== 0) {
  console.error('tar 失败：' + r.status);
  process.exit(1);
}
await rm(STAGE, { recursive: true, force: true });
console.log(`packed -> ${OUT} (${(statSync(OUT).size / 1024).toFixed(1)} KB)`);
