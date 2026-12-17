/**
 * 测试清理：SQLite 连接可能仍持有句柄（Windows 会 EBUSY），
 * 清理失败不算测试失败——临时目录留给系统回收。
 */
import { rm } from "node:fs/promises";

export async function cleanupDir(dir: string): Promise<void> {
  for (let i = 0; i < 3; i++) {
    try {
      await rm(dir, { recursive: true, force: true });
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 120));
    }
  }
}
