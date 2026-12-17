/**
 * 睡眠闸自验（2026-12-16 新增）：
 * 主人反馈「状态显示在睡觉，平台1还在发视频」——旧实现睡眠只拦「主动找人」，
 * 画图/视频/评论照走。这里钉住三条：
 *  1) 睡眠窗内 + 休息驱力高 → isAsleep 为真；白天同一状态为假；
 *  2) 睡着时 publishPlatform1Moment 的自主发布必须被拒（reason=sleeping）；
 *  3) 在场开关关掉时不按睡觉算（与状态卡同一判据）。
 */
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Engine } from '../src/core/pipeline.ts';
import { publishPlatform1Moment } from '../src/core/outreach.ts';
import { cleanupDir } from './_util.ts';

const cases: Array<{ name: string; ok: boolean; detail?: string }> = [];
const add = (name: string, ok: boolean, detail?: string) => cases.push({ name, ok, detail });

const root = await mkdtemp(join(tmpdir(), 'p-sleep-'));
try {
  const engine = await Engine.create(root);
  await engine.settings.patch({
    'circadian.sleepStart': '00:30',
    'circadian.sleepEnd': '07:30',
    'circadian.sleepRest': 0.4,
    'circadian.deepSleepRest': 0.32,
    'presence.enabled': true,
  });
  // 直接抬休息驱力：睡眠窗内 + rest≥0.4 就该判睡着
  (engine as unknown as { drive: { value: { rest: number } } }).drive.value.rest = 0.9;

  const at3am = new Date();
  at3am.setHours(3, 0, 0, 0);
  const at2pm = new Date();
  at2pm.setHours(14, 0, 0, 0);

  add('凌晨三点、休息 0.9 → 判为睡着', (await engine.isAsleep(at3am.getTime())) === true);
  add('下午两点同一状态 → 判为清醒', (await engine.isAsleep(at2pm.getTime())) === false);

  // 睡着时自主发布必须被拦（manual 不允许才拦；这里走默认自主路径）
  const r = await publishPlatform1Moment(engine, '测试文案', { videoPath: '' });
  add(
    '睡着时不自动发布视频',
    r.ok === false && String(r.reason ?? '').startsWith('sleeping'),
    JSON.stringify({ ok: r.ok, reason: r.reason }),
  );

  // 在场开关关掉 → 不按睡觉算（避免"睡眠中"显示与行为互相打脸）
  await engine.settings.patch({ 'presence.enabled': false });
  add('在场开关关闭时不判睡着（与状态卡一致）', (await engine.isAsleep(at3am.getTime())) === false);
} finally {
  await cleanupDir(root);
}

for (const c of cases) console.log(`  ${c.ok ? 'ok  ' : 'FAIL'} ${c.name}${c.detail ? '  ⟵ ' + c.detail : ''}`);
const bad = cases.filter((c) => !c.ok);
console.log(`\n睡眠闸：${cases.length - bad.length}/${cases.length} 通过`);
if (bad.length) process.exitCode = 1;