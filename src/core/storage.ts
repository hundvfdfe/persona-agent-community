// Restored from the 0.24.0 build output (original .ts was damaged by an encoding conversion).
/**
 * 存储路径切换与迁移（里程碑 A 定义项，也是 B 的前置）
 *
 * 硬要求：
 *  - memoryRoot 与 personaRoot 可分开指定；改完**即时生效**（不重启进程）。
 *  - 路径变更三选项：迁移现有数据（默认）/ 不迁移从空开始 / 取消。
 *  - 迁移 = 复制 → 逐文件哈希校验 → 切换指针 → 旧目录保持原样（可回滚）。
 *  - 迁移后重建派生索引；重建期间标记 degraded（检索降级为仅近期原文）。
 *  - 失败不留半切状态：新根不接管，旧根继续服务。
 */

import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, writeFile, stat, statfs, unlink, chmod } from 'node:fs/promises';
import { join, relative, sep, dirname } from 'node:path';
import { createHash } from 'node:crypto';
import { Store } from './store.ts';
                                                   

                                             

                              
                     
                      
                     
                    
                           
                                                                                                
                    
                  
 

                                
                 
                         
                   
 

                                                                                                    

                                 
                     
               
                
                  
                        
 

                               
              
                   
                     
                      
                      
                      
                    
                 
                    
                   
 

                              
               
                          
                                               
                                
                        
                                    
                         
                        
                             
                                                
 

const SKIP_DIRS = new Set(['.git', 'node_modules']);

async function walk(dir        )                    {
  const out           = [];
  if (!existsSync(dir)) return out;
  for (const ent of await readdir(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(ent.name)) continue;
    const p = join(dir, ent.name);
    if (ent.isDirectory()) out.push(...(await walk(p)));
    else if (ent.isFile()) out.push(p);
  }
  return out;
}

function sha256(buf        )         {
  return createHash('sha256').update(buf).digest('hex');
}

/** 目录可写性 + 空间检查：用一个探测文件验证，不靠猜 */
export async function validateDir(path        )                                                                     {
  try {
    await mkdir(path, { recursive: true });
    const probe = join(path, `.persona-write-probe-${Date.now()}`);
    await writeFile(probe, 'ok', 'utf8');
    await unlink(probe);
  } catch (e) {
    return { ok: false, error: `not_writable:${e instanceof Error ? e.message : String(e)}`, freeBytes: null };
  }
  let freeBytes                = null;
  try {
    const fs = await statfs(path);
    freeBytes = fs.bavail * fs.bsize;
  } catch {
    freeBytes = null;
  }
  return { ok: true, freeBytes };
}

export async function storageInfo(deps             , degraded         )                       {
  const s = deps.store;
  const archiveFiles = existsSync(join(s.memoryRoot, 'archive'))
    ? (await readdir(join(s.memoryRoot, 'archive'))).filter((f) => f.endsWith('.jsonl')).length
    : 0;
  const mem = await s.scanAllMemory();
  let backupCount = 0;
  const bdir = join(s.memoryRoot, 'backups', 'sessions');
  if (existsSync(bdir)) {
    for (const sid of await readdir(bdir)) {
      const sub = join(bdir, sid);
      if (!existsSync(sub)) continue;
      backupCount += (await readdir(sub)).length;
    }
  }
  let totalBytes = 0;
  for (const dir of [join(s.memoryRoot, 'archive'), join(s.memoryRoot, 'memory'), join(s.memoryRoot, 'backups')]) {
    for (const f of await walk(dir)) {
      try {
        totalBytes += (await stat(f)).size;
      } catch {
        /* ignore */
      }
    }
  }
  const v = await validateDir(s.memoryRoot);
  return {
    memoryRoot: s.memoryRoot,
    personaRoot: s.personaRoot,
    backupsDir: join(s.memoryRoot, 'backups'),
    writable: v.ok,
    freeBytes: v.freeBytes,
    sizes: { archiveFiles, memoryItems: mem.length, backupCount, totalBytes },
    degraded,
    exists: existsSync(s.memoryRoot),
  };
}

/** 旧目录只读：写标记文件 + 尽力把文件/目录权限设为只读（Windows 上是属性位，失败不影响结果） */
export async function markReadOnly(dir        )                                                                 {
  try {
    const marker = join(dir, 'READONLY_MARKER.json');
    await writeFile(
      marker,
      JSON.stringify({ at: Date.now(), reason: 'migrated-away', note: '此目录已迁移，仅作只读备份；不要再写入' }, null, 2),
      'utf8',
    );
    let n = 0;
    for (const f of await walk(dir)) {
      if (f.endsWith('READONLY_MARKER.json')) continue;
      try {
        await chmod(f, 0o444);
        n++;
      } catch {
        /* 权限位在部分文件系统上无效，忽略 */
      }
    }
    return { marked: true, chmodded: n };
  } catch (e) {
    return { marked: false, chmodded: 0, error: e instanceof Error ? e.message : String(e) };
  }
}

/** 回滚：直接接管一个已有根目录（不再复制），用于“迁移后发现不对，切回去” */
export async function revertTo(deps             , target        )                        {
  const target2 = target.trim();
  if (!target2) return { ok: false, mode: 'migrate', memoryRoot: deps.store.memoryRoot, personaRoot: deps.store.personaRoot, copiedFiles: 0, copiedBytes: 0, verified: false, error: 'empty_target' };
  if (!existsSync(target2)) return { ok: false, mode: 'migrate', memoryRoot: deps.store.memoryRoot, personaRoot: deps.store.personaRoot, copiedFiles: 0, copiedBytes: 0, verified: false, error: 'target_missing' };
  const v = await validateDir(target2);
  if (!v.ok) return { ok: false, mode: 'migrate', memoryRoot: deps.store.memoryRoot, personaRoot: deps.store.personaRoot, copiedFiles: 0, copiedBytes: 0, verified: false, error: v.error };
  try {
    const prevRoot = deps.store.memoryRoot;
    const next = await Store.open(target2);
    deps.adopt(next);
    await mkdir(dirname(deps.bootstrapPath), { recursive: true });
    await writeFile(
      deps.bootstrapPath,
      JSON.stringify({ memoryRoot: target2, personaRoot: next.personaRoot, previous: { memoryRoot: prevRoot, at: Date.now() }, at: Date.now() }, null, 2),
      'utf8',
    );
    return { ok: true, mode: 'migrate', memoryRoot: target2, personaRoot: next.personaRoot, copiedFiles: 0, copiedBytes: 0, verified: true };
  } catch (e) {
    return { ok: false, mode: 'migrate', memoryRoot: deps.store.memoryRoot, personaRoot: deps.store.personaRoot, copiedFiles: 0, copiedBytes: 0, verified: false, error: e instanceof Error ? e.message : String(e) };
  }
}

/** 复制一棵树，返回复制条目 */
async function copyTree(src        , dst        , onProgress                                                     )                                                                         {
  const files = await walk(src);
  const hashes = new Map                ();
  let bytes = 0;
  let done = 0;
  for (const f of files) {
    const rel = relative(src, f);
    const to = join(dst, rel);
    await mkdir(join(to, '..'), { recursive: true });
    const buf = await readFile(f);
    await writeFile(to, buf);
    hashes.set(rel.split(sep).join('/'), sha256(buf));
    bytes += buf.byteLength;
    done++;
    onProgress?.(done, files.length, `复制 ${rel}`);
  }
  return { files: done, bytes, hashes };
}

/** 逐文件哈希校验：不做抽样 */
async function verifyTree(dst        , hashes                     )                                          {
  const bad           = [];
  for (const [rel, want] of hashes) {
    try {
      const buf = await readFile(join(dst, rel.split('/').join(sep)));
      if (sha256(buf) !== want) bad.push(rel);
    } catch {
      bad.push(rel);
    }
  }
  return { ok: bad.length === 0, bad };
}

/**
 * 执行路径切换。任何一步失败都返回 ok:false，且**不 adopt 新 Store**——旧根继续服务。
 */
export async function switchStorage(
  deps             ,
  opts               ,
  onProgress                              ,
)                        {
  const oldRoot = deps.store.memoryRoot;
  const target = opts.target.trim();
  const personaTarget = (opts.personaTarget ?? '').trim() || join(target, 'persona');
  const report = (phase             , done        , total        , message        ) =>
    onProgress?.({ phase, done, total, message });

  report('validate', 0, 1, '校验目标目录');
  if (!target) return { ok: false, mode: opts.mode, memoryRoot: oldRoot, personaRoot: deps.store.personaRoot, copiedFiles: 0, copiedBytes: 0, verified: false, error: 'empty_target', stillOn: oldRoot };
  if (target === oldRoot) return { ok: false, mode: opts.mode, memoryRoot: oldRoot, personaRoot: deps.store.personaRoot, copiedFiles: 0, copiedBytes: 0, verified: false, error: 'same_as_current', stillOn: oldRoot };
  if (target.startsWith(oldRoot + sep)) return { ok: false, mode: opts.mode, memoryRoot: oldRoot, personaRoot: deps.store.personaRoot, copiedFiles: 0, copiedBytes: 0, verified: false, error: 'target_inside_current', stillOn: oldRoot };

  const v1 = await validateDir(target);
  if (!v1.ok) return { ok: false, mode: opts.mode, memoryRoot: oldRoot, personaRoot: deps.store.personaRoot, copiedFiles: 0, copiedBytes: 0, verified: false, error: v1.error, stillOn: oldRoot };
  const v2 = await validateDir(personaTarget);
  if (!v2.ok) return { ok: false, mode: opts.mode, memoryRoot: oldRoot, personaRoot: deps.store.personaRoot, copiedFiles: 0, copiedBytes: 0, verified: false, error: v2.error, stillOn: oldRoot };

  let copiedFiles = 0;
  let copiedBytes = 0;
  let verified = false;

  if (opts.mode === 'migrate') {
    try {
      report('copy', 0, 1, '复制记忆数据');
      const main = await copyTree(oldRoot, target, (d, t, m) => report('copy', d, t, m));
      copiedFiles += main.files;
      copiedBytes += main.bytes;

      let personaHashes = new Map                ();
      if (deps.store.personaRoot !== join(target, 'persona')) {
        report('copy', copiedFiles, copiedFiles + 1, '复制人格数据');
        const per = await copyTree(deps.store.personaRoot, personaTarget, (d, t, m) => report('copy', d, t, m));
        copiedFiles += per.files;
        copiedBytes += per.bytes;
        personaHashes = per.hashes;
      }

      report('verify', 0, 1, '逐文件哈希校验');
      const mv = await verifyTree(target, main.hashes);
      const pv = personaHashes.size ? await verifyTree(personaTarget, personaHashes) : { ok: true, bad: [] };
      verified = mv.ok && pv.ok;
      if (!verified) {
        return {
          ok: false,
          mode: opts.mode,
          memoryRoot: oldRoot,
          personaRoot: deps.store.personaRoot,
          copiedFiles,
          copiedBytes,
          verified,
          error: `verify_failed:${[...mv.bad, ...pv.bad].slice(0, 3).join(',')}`,
          stillOn: oldRoot,
        };
      }
    } catch (e) {
      return {
        ok: false,
        mode: opts.mode,
        memoryRoot: oldRoot,
        personaRoot: deps.store.personaRoot,
        copiedFiles,
        copiedBytes,
        verified: false,
        error: `copy_failed:${e instanceof Error ? e.message : String(e)}`,
        stillOn: oldRoot,
      };
    }
  }

  // 切换指针：先开新 Store（失败则一切照旧），再更新配置，再 adopt
  report('switch', 0, 1, '切换指针');
  let next       ;
  try {
    next = await Store.open(target, personaTarget);
  } catch (e) {
    return { ok: false, mode: opts.mode, memoryRoot: oldRoot, personaRoot: deps.store.personaRoot, copiedFiles, copiedBytes, verified, error: `open_failed:${e instanceof Error ? e.message : String(e)}`, stillOn: oldRoot };
  }

  deps.setDegraded(true);
  try {
    // 新根自己的配置：把路径写进去（migrate 时 settings.json 已被复制过来，这里只覆盖路径字段）
    const nextSettings = deps.makeSettings(target);
    await nextSettings.patch({ memoryRoot: target, personaRoot: personaTarget === join(target, 'persona') ? '' : personaTarget });
    deps.adopt(next);
    await mkdir(dirname(deps.bootstrapPath), { recursive: true });
    await writeFile(
      deps.bootstrapPath,
      JSON.stringify(
        { memoryRoot: target, personaRoot: personaTarget, previous: { memoryRoot: oldRoot, at: Date.now() }, at: Date.now() },
        null,
        2,
      ),
      'utf8',
    );
    // 旧目录只读（仅迁移模式；从空开始时旧目录还要能被用户继续用）
    if (opts.mode === 'migrate') await markReadOnly(oldRoot);

    // 重建派生索引：校验 l1 可解析、统计条数（重建期间 degraded=true）
    report('rebuild', 0, 1, '重建派生索引');
    const items = await next.scanAllMemory();
    next.replaceAllMemory(items);
    report('rebuild', 1, 1, `重建完成（${items.length} 条记忆）`);
  } catch (e) {
    deps.setDegraded(false);
    return { ok: false, mode: opts.mode, memoryRoot: oldRoot, personaRoot: deps.store.personaRoot, copiedFiles, copiedBytes, verified, error: `switch_failed:${e instanceof Error ? e.message : String(e)}`, stillOn: oldRoot };
  } finally {
    deps.setDegraded(false);
  }

  report('done', copiedFiles, copiedFiles, `已切换到 ${target}`);
  return { ok: true, mode: opts.mode, memoryRoot: target, personaRoot: personaTarget, copiedFiles, copiedBytes, verified };
}
