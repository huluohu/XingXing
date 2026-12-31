// 存储管理共享类型（性能专项第2段C）：服务端 API 与单机实现同形，
// 设置页存储面板按模式取数（联机走服务端、单机 IDB/SQLite 估算）。
export interface StorageCategory {
  key: string;
  label: string;
  count: number;
  bytes: number;
}
export interface StorageSettings {
  /** 剪藏快照保留天数，null=关。回收站保留沿用既有机制
   * （默认 30 天，联机管理员后台/单机关于页可调），面板只展示。 */
  snapshotRetentionDays: number | null;
}
export interface StorageStats {
  mode: "linked" | "local";
  totalBytes: number;
  categories: StorageCategory[];
  trashOldestAt: number | null;
  orphans: { count: number; bytes: number; oldestAt: number | null };
  settings: StorageSettings;
  /** 回收站保留天数（既有机制当前值，0=已关闭自动清理）。 */
  trashRetentionDays?: number;
  /** 盘点时间戳（孤儿扫描后台化：面板先出上次结果，时间明示）。 */
  statsAt?: number;
  /** 结果是否已过期（后台刷新中）。 */
  statsStale?: boolean;
  /** 单机：navigator.storage.estimate() 的浏览器估算（注明口径）。 */
  estimateUsage?: number | null;
  estimateQuota?: number | null;
  /** 单机 Web：navigator.storage.persisted()，null=浏览器不支持。 */
  persisted?: boolean | null;
  /** 联机：全库各表物理大小（pg_total_relation_size）。 */
  tables?: { name: string; totalBytes: number }[];
  dbTotalBytes?: number;
  /** 联机：附件后端分布（图床一期）。只含配置状态与占用，无凭据。 */
  attachmentBackends?: {
    s3Configured: boolean;
    s3PublicUrl: boolean;
    backends: Record<
      "local" | "s3" | "external",
      { count: number; bytes: number }
    >;
    pending: { count: number; bytes: number };
  };
}

/** 附件后端迁移任务（管理员触发、后台批量、失败可续跑）。 */
export interface AttachmentMigrationJob {
  id: string;
  workspaceId: string;
  direction: "toS3" | "toLocal";
  status: "running" | "done" | "failed";
  total: number;
  processed: number;
  migrated: number;
  skipped: number;
  failed: { id: string; error: string }[];
  startedAt: number;
  finishedAt: number | null;
}
export interface StorageCleanupOptions {
  trash?: boolean;
  /** 只清删除超过该天数的回收站页；null/缺省=全部。 */
  trashMaxAgeDays?: number | null;
  orphanAttachments?: boolean;
  /** 孤儿宽限小时（默认 24，面板确认后传 0）。 */
  orphanGraceHours?: number;
  expiredSnapshots?: boolean;
  snapshotMaxAgeDays?: number;
  /** 回收已迁移附件的源副本（本地文件/S3 对象）。 */
  reclaimMigratedSources?: boolean;
}
export interface StorageCleanupResult {
  trash?: { pages: number; bytes: number; skipped: number };
  orphans?: {
    count: number; bytes: number; filesRemoved?: number;
    objectsRemoved?: number; keptInGrace: number;
  };
  snapshots?: { pages: number; bytes: number };
  reclaimed?: { localFilesRemoved: number; objectsRemoved: number; bytes: number };
}
/** 单机存储实现（IDB / Tauri）提供的存储管理操作。 */
export interface LocalStorageOps {
  storageStats(workspaceId: string, opts?: { force?: boolean }): Promise<StorageStats>;
  storageCleanup(
    workspaceId: string,
    opts: StorageCleanupOptions,
  ): Promise<{ result: StorageCleanupResult; storage: StorageStats }>;
  rebuildSearchIndex(workspaceId: string): Promise<{ pages: number; ms: number }>;
}
export function hasLocalStorageOps(s: unknown): s is LocalStorageOps {
  const o = s as Partial<LocalStorageOps> | null;
  return Boolean(o && typeof o.storageStats === "function"
    && typeof o.storageCleanup === "function");
}

const LOCAL_SETTINGS_KEY = "xx-storage-settings";
export function loadLocalStorageSettings(): StorageSettings {
  try {
    const raw = JSON.parse(localStorage.getItem(LOCAL_SETTINGS_KEY) ?? "{}") as
      Partial<StorageSettings>;
    const days = (v: unknown) =>
      typeof v === "number" && v > 0 ? Math.floor(v) : null;
    return { snapshotRetentionDays: days(raw.snapshotRetentionDays) };
  } catch {
    return { snapshotRetentionDays: null };
  }
}
export function saveLocalStorageSettings(s: StorageSettings): void {
  localStorage.setItem(LOCAL_SETTINGS_KEY, JSON.stringify(s));
}

export function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let v = n;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  return `${v >= 100 ? v.toFixed(0) : v.toFixed(1)} ${units[i]}`;
}

/** 递归估算一条 IDB 记录的字节数（字符串按 UTF-16 近似，
 * 二进制按 byteLength；与 perf-client 量测同口径）。 */
export function estimateRecordBytes(v: unknown): number {
  if (v instanceof Uint8Array) return v.byteLength;
  if (v instanceof ArrayBuffer) return v.byteLength;
  if (typeof Blob !== "undefined" && v instanceof Blob) return v.size;
  if (Array.isArray(v)) {
    return v.reduce((a, x) => a + estimateRecordBytes(x) + 1, 2);
  }
  if (v && typeof v === "object") {
    return Object.entries(v as Record<string, unknown>).reduce(
      (a, [k, x]) => a + k.length + 3 + estimateRecordBytes(x),
      2,
    );
  }
  if (typeof v === "string") return v.length * 2 + 2;
  return 8;
}

/** 给可能永不 settle 的平台 API（WKWebView 的 IndexedDB /
 * navigator.storage 等）套超时：超时按失败处理，绝不无限等。
 * 2026-12-31 真机：存储盘点卡在「正在盘点…」即此类无超时等待。 */
export function withTimeout<T>(
  p: Promise<T>,
  ms: number,
  label: string,
): Promise<T> {
  return Promise.race([
    p,
    new Promise<T>((_, reject) =>
      setTimeout(() => reject(new Error(`${label}超时（${Math.round(ms / 1000)} 秒）`)), ms),
    ),
  ]);
}

/** 本机向量库（xingxing-rag 独立 IDB）占用估算；库不存在返回零，
 * 不为盘点而新建空库。每步带超时+onblocked，盘点不被它拖死。 */
export async function localVectorStats(): Promise<{ count: number; bytes: number }> {
  try {
    const dbs = await withTimeout(
      indexedDB.databases?.() ?? Promise.resolve(undefined),
      3000,
      "读取本机数据库列表",
    ).catch(() => undefined);
    if (dbs && !dbs.some((d) => d.name === "xingxing-rag")) {
      return { count: 0, bytes: 0 };
    }
    if (!dbs) return { count: 0, bytes: 0 };
    const db = await withTimeout(
      new Promise<IDBDatabase>((resolve, reject) => {
        const req = indexedDB.open("xingxing-rag");
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
        req.onblocked = () => reject(new Error("向量库被其他连接占用"));
      }),
      3000,
      "打开向量库",
    );
    let count = 0;
    let bytes = 0;
    for (const name of ["chunks", "page_meta"]) {
      if (!db.objectStoreNames.contains(name)) continue;
      const all = await withTimeout(
        new Promise<unknown[]>((resolve, reject) => {
          const req = db.transaction(name).objectStore(name).getAll();
          req.onsuccess = () => resolve(req.result as unknown[]);
          req.onerror = () => reject(req.error);
        }),
        10000,
        "读取向量库",
      );
      if (name === "chunks") count = all.length;
      bytes += estimateRecordBytes(all);
    }
    db.close();
    return { count, bytes };
  } catch {
    return { count: 0, bytes: 0 };
  }
}

/** 清空本机向量库（重建入口：清后在 AI 问答面板重新嵌入）。 */
export async function clearLocalVectorIndex(): Promise<number> {
  const before = await localVectorStats();
  await new Promise<void>((resolve) => {
    const req = indexedDB.deleteDatabase("xingxing-rag");
    req.onsuccess = () => resolve();
    req.onerror = () => resolve();
    req.onblocked = () => resolve();
  });
  return before.count;
}
