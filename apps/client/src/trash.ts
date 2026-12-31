// 回收站自动清理（单机）：保留天数存 localStorage，默认 30 天，0 = 关闭。
// 联机模式由服务端按管理员设置清理，客户端不抢先删（见 App 初始化）。
import { logDegraded } from "./errors";
import type { PageMeta, Storage } from "@xingxing/core";

const KEY = "xx-trash-retention-days";
export const DEFAULT_TRASH_RETENTION_DAYS = 30;

export function getTrashRetentionDays(): number {
  const raw = localStorage.getItem(KEY);
  if (raw === null) return DEFAULT_TRASH_RETENTION_DAYS;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return DEFAULT_TRASH_RETENTION_DAYS;
  return Math.floor(n);
}

export function setTrashRetentionDays(days: number): void {
  localStorage.setItem(KEY, String(Math.max(0, Math.floor(days))));
}

/** 超期回收站页（deletedAt 早于保留期）。days<=0 表示关闭，返回空。 */
export function expiredTrashPages(
  pages: PageMeta[],
  days: number,
  nowMs = Date.now(),
): PageMeta[] {
  if (days <= 0) return [];
  const cutoff = nowMs - days * 24 * 3600 * 1000;
  return pages.filter((p) => p.deletedAt !== null && p.deletedAt < cutoff);
}

/**
 * 打开应用时清理超期回收站页，返回实际清理的页 id。
 * 单页失败不阻断其余（下次打开再清）。
 */
export async function purgeExpiredTrashLocal(
  storage: Storage,
  pages: PageMeta[],
  days = getTrashRetentionDays(),
): Promise<string[]> {
  const expired = expiredTrashPages(pages, days);
  const purged: string[] = [];
  for (const p of expired) {
    try {
      await storage.purgePage(p.id);
      purged.push(p.id);
    } catch (e) {
      /* 单页清理失败跳过，下次打开再试；留日志可查 */
      logDegraded(`回收站超期清理失败（${p.title || p.id}）`, e);
    }
  }
  return purged;
}
