// 单机附件记录（图床二期）：与服务端 attachments 表后端字段同形。
// 正文只认 attachment:<id>（id = 内容 SHA-256，单机内容寻址）；
// backend 决定字节在哪：local 本机 / s3 对象存储 / external 图床外链。
// syncState=pending 表示本应上传图床但失败、已回退本地待重试
// （pendingProfileId 记目标图床），与一期服务端语义一致。
export type AttachmentBackend = "local" | "s3" | "external";

export interface AttachmentRecord {
  id: string;
  mime: string;
  size: number;
  createdAt: number;
  backend: AttachmentBackend;
  objectKey: string | null;
  externalUrl: string | null;
  /** 字节所在的图床配置 id（本机配置，删配置后记录仍在、读取走缓存/外链）。 */
  profileId: string | null;
  syncState: "synced" | "pending";
  pendingProfileId: string | null;
  lastError: string | null;
  /** 本机是否留有字节副本（双写留底/缓存；false = 纯外置，离线不可看）。 */
  hasLocalBytes: boolean;
}

export function normalizeAttachmentRecord(
  raw: Partial<AttachmentRecord> & { id: string },
): AttachmentRecord {
  return {
    id: raw.id,
    mime: raw.mime ?? "application/octet-stream",
    size: raw.size ?? 0,
    createdAt: raw.createdAt ?? 0,
    backend:
      raw.backend === "s3" || raw.backend === "external" ? raw.backend : "local",
    objectKey: raw.objectKey ?? null,
    externalUrl: raw.externalUrl ?? null,
    profileId: raw.profileId ?? null,
    syncState: raw.syncState === "pending" ? "pending" : "synced",
    pendingProfileId: raw.pendingProfileId ?? null,
    lastError: raw.lastError ?? null,
    // 旧数据（图床二期前）字节都在本机
    hasLocalBytes: raw.hasLocalBytes !== false,
  };
}

/** 单机存储实现（IDB/Tauri）提供的附件记录操作。 */
export interface AttachmentRecordStore {
  getAttachmentRecord(id: string): Promise<AttachmentRecord | null>;
  listAttachmentRecords(): Promise<AttachmentRecord[]>;
  putAttachmentRecord(record: AttachmentRecord): Promise<void>;
  /** 写本机字节副本（双写/缓存回填）；不改后端字段。 */
  putAttachmentBytes(id: string, bytes: ArrayBuffer, mime: string): Promise<void>;
  /** 删本机字节副本（清缓存/关双写后回收）；记录保留。 */
  deleteAttachmentBytes(id: string): Promise<void>;
}

export function hasAttachmentRecordStore(
  s: unknown,
): s is AttachmentRecordStore {
  const o = s as Partial<AttachmentRecordStore> | null;
  return Boolean(
    o &&
      typeof o.getAttachmentRecord === "function" &&
      typeof o.listAttachmentRecords === "function" &&
      typeof o.putAttachmentRecord === "function",
  );
}
