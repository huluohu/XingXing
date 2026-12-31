// 单机图床服务（图床二/三期）：上传分流/去重/失败回退/待同步重试、
// 读取解析（预签名/公开直链/外链/本地缓存）、批量迁移、缓存清理。
// 只在单机模式用；联机附件走服务端后端（一期），本机图床配置不上传、
// 不随绑定同步。凭据只经 clients 直达用户自己的图床。
import type { PageMeta, Storage } from "@xingxing/core";
import { logDegraded } from "../errors";
import {
  defaultProfile,
  emptyProfile,
  loadImgHostSettings,
  profileById,
  type HostProfile,
  type ImgHostSettings,
} from "./config";
import {
  fetchFromProfile,
  s3ReadUrl,
  uploadToProfile,
} from "./clients";
import {
  hasAttachmentRecordStore,
  type AttachmentRecord,
  type AttachmentRecordStore,
} from "./records";
import {
  currentPicgoAvailability,
  errorSummary,
  sha256Hex,
} from "./transport";

export type LocalStorageWithRecords = Storage & AttachmentRecordStore;

export function asRecordStore(storage: Storage): LocalStorageWithRecords | null {
  return hasAttachmentRecordStore(storage)
    ? (storage as LocalStorageWithRecords)
    : null;
}

export type PageVisibility = "workspace" | "restricted" | "private";

export interface UploadResult {
  /** 正文引用 attachment:<id>。 */
  ref: string;
  id: string;
  backend: AttachmentRecord["backend"];
  /** 上传图床失败已回退本地待同步（不丢图、不卡编辑）。 */
  pending: boolean;
  /** 因私有/受限页或非图片分流，未走外链。 */
  diverted: boolean;
}

/**
 * 选目标图床：
 * - 工作区默认未设 → 本地；
 * - 外链模式只收图片，非图片分流本地；
 * - 私有/受限页面强制不走外链（图片即公开）：有 S3 配置分流 S3，
 *   否则本地（方案 §4.3）；
 * - PicGo 在当前形态不可用（Web 联机/移动端）时同理分流，不留
 *   永远补传不上的 pending。
 */
export function pickTargetProfile(
  settings: ImgHostSettings,
  workspaceId: string,
  mime: string,
  visibility: PageVisibility,
): { profile: HostProfile | null; diverted: boolean } {
  const fallback = defaultProfile(settings, workspaceId);
  if (!fallback) return { profile: null, diverted: false };
  if (fallback.kind === "s3") return { profile: fallback, diverted: false };
  const isImage = mime.startsWith("image/");
  const restricted = visibility !== "workspace";
  const picgoUnavailable =
    fallback.kind === "picgo" && !currentPicgoAvailability().available;
  if (isImage && !restricted && !picgoUnavailable) {
    return { profile: fallback, diverted: false };
  }
  if (restricted || picgoUnavailable) {
    const s3 = settings.profiles.find((p) => p.kind === "s3");
    if (s3) return { profile: s3, diverted: true };
  }
  return { profile: null, diverted: true };
}

async function ensureLocalBytes(
  store: LocalStorageWithRecords,
  id: string,
  bytes: ArrayBuffer,
  mime: string,
): Promise<void> {
  await store.putAttachmentBytes(id, bytes, mime);
}

/**
 * 单机附件入口（编辑器图片/文件、封面、移动端共用）：
 * 算哈希去重 → 按策略上传图床 → 落记录；失败回退本地标 pending。
 * 双写留底默认开：图床成功后本机仍留副本（离线可看/失效切回）。
 */
export async function uploadLocalAttachment(
  store: LocalStorageWithRecords,
  workspaceId: string,
  file: Blob,
  visibility: PageVisibility = "workspace",
  settings: ImgHostSettings = loadImgHostSettings(),
): Promise<UploadResult> {
  const bytes = await file.arrayBuffer();
  const mime = file.type || "application/octet-stream";
  const id = await sha256Hex(bytes);
  const ref = `attachment:${id}`;
  const existing = await store.getAttachmentRecord(id);
  const { profile, diverted } = pickTargetProfile(
    settings,
    workspaceId,
    mime,
    visibility,
  );

  // 去重：同内容已在目标图床（或无目标且本地已有）直接复用，不重复上传。
  if (existing && existing.syncState === "synced") {
    const alreadyThere = profile
      ? existing.profileId === profile.id &&
        existing.backend === (profile.kind === "s3" ? "s3" : "external")
      : existing.backend === "local" || existing.hasLocalBytes;
    if (alreadyThere) {
      if (!existing.hasLocalBytes && settings.keepLocalCopy) {
        await ensureLocalBytes(store, id, bytes, mime);
        await store.putAttachmentRecord({ ...existing, hasLocalBytes: true });
      }
      return {
        ref,
        id,
        backend: existing.backend,
        pending: false,
        diverted,
      };
    }
  }

  const now = Date.now();
  const base: AttachmentRecord = {
    id,
    mime,
    size: bytes.byteLength,
    createdAt: existing?.createdAt ?? now,
    backend: "local",
    objectKey: existing?.objectKey ?? null,
    externalUrl: existing?.externalUrl ?? null,
    profileId: existing?.profileId ?? null,
    syncState: "synced",
    pendingProfileId: null,
    lastError: null,
    hasLocalBytes: true,
  };

  if (!profile) {
    // 纯本地：字节落本机。已有外置记录且本机无副本时补副本，不降级后端
    // （私有页分流不该把已公开的同一张图记录改回 local 丢外链映射）。
    await ensureLocalBytes(store, id, bytes, mime);
    const record: AttachmentRecord =
      existing && existing.backend !== "local"
        ? { ...existing, hasLocalBytes: true, syncState: "synced", pendingProfileId: null }
        : base;
    await store.putAttachmentRecord(record);
    return { ref, id, backend: record.backend, pending: false, diverted };
  }

  // 先落本地副本再上传：上传中途关页/失败都不丢图。
  await ensureLocalBytes(store, id, bytes, mime);
  try {
    const outcome = await uploadToProfile(
      profile,
      id,
      new Uint8Array(bytes),
      mime,
    );
    const record: AttachmentRecord = {
      ...base,
      backend: outcome.backend,
      objectKey: outcome.objectKey,
      externalUrl: outcome.externalUrl,
      profileId: profile.id,
      syncState: "synced",
      pendingProfileId: null,
      lastError: null,
      hasLocalBytes: settings.keepLocalCopy,
    };
    await store.putAttachmentRecord(record);
    if (!settings.keepLocalCopy) {
      await store.deleteAttachmentBytes(id).catch((e) =>
        logDegraded("图床上传后回收本地副本失败", e),
      );
    }
    return { ref, id, backend: record.backend, pending: false, diverted };
  } catch (e) {
    const record: AttachmentRecord = {
      ...base,
      backend: "local",
      // 保留旧外置映射（同图曾传过别的图床）：重试成功后覆盖
      objectKey: existing?.objectKey ?? null,
      externalUrl: existing?.externalUrl ?? null,
      profileId: existing?.profileId ?? null,
      syncState: "pending",
      pendingProfileId: profile.id,
      lastError: errorSummary(e),
      hasLocalBytes: true,
    };
    await store.putAttachmentRecord(record);
    logDegraded("图床上传失败，已回退本地待同步", e);
    return { ref, id, backend: "local", pending: true, diverted };
  }
}

/** 待同步重试：逐个补传 pending 记录，失败保留 pending 可再跑。 */
export async function retryPendingUploads(
  store: LocalStorageWithRecords,
  settings: ImgHostSettings = loadImgHostSettings(),
): Promise<{ total: number; done: number; failed: { id: string; error: string }[] }> {
  const records = await store.listAttachmentRecords();
  const pending = records.filter((r) => r.syncState === "pending");
  let done = 0;
  const failed: { id: string; error: string }[] = [];
  for (const record of pending) {
    const profile = profileById(settings, record.pendingProfileId);
    if (!profile) {
      failed.push({ id: record.id, error: "目标图床配置已被删除" });
      continue;
    }
    const bytes = await store.getAttachment(record.id);
    if (!bytes) {
      failed.push({ id: record.id, error: "本地副本缺失，无法补传" });
      continue;
    }
    try {
      const outcome = await uploadToProfile(
        profile,
        record.id,
        new Uint8Array(bytes),
        record.mime,
      );
      await store.putAttachmentRecord({
        ...record,
        backend: outcome.backend,
        objectKey: outcome.objectKey,
        externalUrl: outcome.externalUrl,
        profileId: profile.id,
        syncState: "synced",
        pendingProfileId: null,
        lastError: null,
        hasLocalBytes: settings.keepLocalCopy,
      });
      if (!settings.keepLocalCopy) {
        await store.deleteAttachmentBytes(record.id).catch(() => {});
      }
      done += 1;
    } catch (e) {
      const error = errorSummary(e);
      await store.putAttachmentRecord({ ...record, lastError: error });
      failed.push({ id: record.id, error });
    }
  }
  return { total: pending.length, done, failed };
}

/* ---------- 读取 ---------- */

const blobUrlCache = new Map<string, string>();

async function localBlobUrl(
  store: LocalStorageWithRecords,
  record: AttachmentRecord,
): Promise<string | null> {
  const cached = blobUrlCache.get(record.id);
  if (cached) return cached;
  const bytes = await store.getAttachment(record.id);
  if (!bytes) return null;
  const url = URL.createObjectURL(new Blob([bytes], { type: record.mime }));
  blobUrlCache.set(record.id, url);
  return url;
}

/**
 * 展示 URL 解析：在线走外链/公开直链/预签名；离线或本地/待同步走
 * 本地缓存副本（blob）。配置已被删的 S3 记录退回本地副本。
 */
export async function resolveDisplayUrl(
  store: LocalStorageWithRecords,
  id: string,
  settings: ImgHostSettings = loadImgHostSettings(),
): Promise<string | null> {
  const record = await store.getAttachmentRecord(id);
  if (!record) {
    // 无记录（旧附件/联机镜像）：有字节就 blob 显示
    const bytes = await store.getAttachment(id);
    if (!bytes) return null;
    return URL.createObjectURL(new Blob([bytes]));
  }
  const offline = typeof navigator !== "undefined" && !navigator.onLine;
  if (offline && record.hasLocalBytes) {
    const local = await localBlobUrl(store, record);
    if (local) return local;
  }
  if (record.backend === "external" && record.externalUrl) {
    return record.externalUrl;
  }
  if (record.backend === "s3" && record.objectKey) {
    const profile = profileById(settings, record.profileId);
    if (profile && profile.kind === "s3") {
      try {
        return await s3ReadUrl(profile, record.objectKey);
      } catch (e) {
        logDegraded("S3 预签名失败，退本地副本", e);
      }
    }
  }
  return localBlobUrl(store, record);
}

/** 本地副本 blob URL（外链/直链加载失败时编辑器兜底）。 */
export async function resolveLocalUrl(
  store: LocalStorageWithRecords,
  id: string,
): Promise<string | null> {
  const record = await store.getAttachmentRecord(id);
  if (!record) return null;
  return localBlobUrl(store, record);
}

/** 可展开的外链/公开直链（导出 MD 用）；私有 S3 不展开预签名。 */
export async function expandableUrl(
  store: LocalStorageWithRecords,
  id: string,
  settings: ImgHostSettings = loadImgHostSettings(),
): Promise<string | null> {
  const record = await store.getAttachmentRecord(id);
  if (!record) return null;
  if (record.backend === "external") return record.externalUrl;
  if (record.backend === "s3" && record.objectKey) {
    const profile = profileById(settings, record.profileId);
    if (profile?.kind === "s3" && profile.publicUrl.trim()) {
      return `${profile.publicUrl.trim().replace(/\/+$/, "")}/${record.objectKey}`;
    }
  }
  return null;
}

/**
 * 取附件字节（导出打包/迁移）：本地副本优先；无副本时回源图床下载
 * 并回填缓存。失败抛人话错误，调用方逐项报告。
 */
export async function getAttachmentBytes(
  store: LocalStorageWithRecords,
  id: string,
  settings: ImgHostSettings = loadImgHostSettings(),
): Promise<ArrayBuffer | null> {
  const local = await store.getAttachment(id);
  if (local && local.byteLength > 0) return local;
  const record = await store.getAttachmentRecord(id);
  if (!record || record.backend === "local") return local;
  const profile = profileById(settings, record.profileId);
  if (!profile && !record.externalUrl) {
    throw new Error("图床配置已被删除且本地无副本，取不到附件");
  }
  const bytes = profile
    ? await fetchFromProfile(profile, record)
    : await fetchFromProfile(
        // 配置已删但外链还在：直接下外链
        emptyProfile("custom"),
        record,
      );
  const buffer = bytes.buffer.slice(
    bytes.byteOffset,
    bytes.byteOffset + bytes.byteLength,
  ) as ArrayBuffer;
  // 回填缓存（离线可看）；回填失败不影响本次取数
  await store
    .putAttachmentBytes(id, buffer, record.mime)
    .then(() => store.putAttachmentRecord({ ...record, hasLocalBytes: true }))
    .catch((e) => logDegraded("附件缓存回填失败", e));
  return buffer;
}

/* ---------- 统计 / 缓存 ---------- */

export interface ImgHostStats {
  backends: Record<
    AttachmentRecord["backend"],
    { count: number; bytes: number }
  >;
  pending: { count: number; bytes: number };
  cache: { count: number; bytes: number };
}

export async function imgHostStats(
  store: LocalStorageWithRecords,
): Promise<ImgHostStats> {
  const records = await store.listAttachmentRecords();
  const stats: ImgHostStats = {
    backends: {
      local: { count: 0, bytes: 0 },
      s3: { count: 0, bytes: 0 },
      external: { count: 0, bytes: 0 },
    },
    pending: { count: 0, bytes: 0 },
    cache: { count: 0, bytes: 0 },
  };
  for (const r of records) {
    stats.backends[r.backend].count += 1;
    stats.backends[r.backend].bytes += r.size;
    if (r.syncState === "pending") {
      stats.pending.count += 1;
      stats.pending.bytes += r.size;
    }
    if (r.backend !== "local" && r.hasLocalBytes) {
      stats.cache.count += 1;
      stats.cache.bytes += r.size;
    }
  }
  return stats;
}

/** 清本地缓存副本（只删 s3/external 的本机字节，记录与图床原件不动）。 */
export async function clearAttachmentCache(
  store: LocalStorageWithRecords,
): Promise<{ count: number; bytes: number }> {
  const records = await store.listAttachmentRecords();
  let count = 0;
  let bytes = 0;
  for (const r of records) {
    if (r.backend === "local" || !r.hasLocalBytes) continue;
    await store.deleteAttachmentBytes(r.id);
    await store.putAttachmentRecord({ ...r, hasLocalBytes: false });
    const cached = blobUrlCache.get(r.id);
    if (cached) {
      URL.revokeObjectURL(cached);
      blobUrlCache.delete(r.id);
    }
    count += 1;
    bytes += r.size;
  }
  return { count, bytes };
}

/* ---------- 批量迁移 ---------- */

export interface MigrationReport {
  total: number;
  migrated: number;
  skipped: number;
  /** 旧正文 data: 内嵌图转换数（迁往图床时）。 */
  inlineConverted: number;
  failed: { id: string; error: string }[];
}

const DATA_IMAGE_RE = /^data:(image\/[a-z0-9.+-]+);base64,(.+)$/s;

function dataUrlToBytes(url: string): { mime: string; bytes: Uint8Array } | null {
  const m = url.match(DATA_IMAGE_RE);
  if (!m) return null;
  try {
    const binary = atob(m[2]);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return { mime: m[1], bytes };
  } catch {
    return null;
  }
}

/** 把正文/封面里的 data: 内嵌图转成附件记录（迁往图床前置步骤）。 */
async function convertInlineImages(
  store: LocalStorageWithRecords,
  workspaceId: string,
  pages: PageMeta[],
  settings: ImgHostSettings,
): Promise<number> {
  let converted = 0;
  const cache = new Map<string, string>();
  const convert = async (
    url: string,
    visibility: PageVisibility,
  ): Promise<string | null> => {
    const hit = cache.get(url);
    if (hit) return hit;
    const parsed = dataUrlToBytes(url);
    if (!parsed) return null;
    const result = await uploadLocalAttachment(
      store,
      workspaceId,
      new Blob([parsed.bytes as BlobPart], { type: parsed.mime }),
      visibility,
      settings,
    );
    cache.set(url, result.ref);
    converted += 1;
    return result.ref;
  };
  const walk = async (blocks: unknown, visibility: PageVisibility): Promise<boolean> => {
    if (!Array.isArray(blocks)) return false;
    let changed = false;
    for (const block of blocks as Record<string, unknown>[]) {
      if (!block || typeof block !== "object") continue;
      const props = block.props as Record<string, unknown> | undefined;
      if (props && typeof props.url === "string" && props.url.startsWith("data:image/")) {
        const ref = await convert(props.url, visibility);
        if (ref) {
          props.url = ref;
          changed = true;
        }
      }
      if (await walk(block.children, visibility)) changed = true;
    }
    return changed;
  };
  for (const page of pages) {
    if (page.deletedAt !== null) continue;
    const visibility = (page.visibility ?? "workspace") as PageVisibility;
    if (page.cover?.startsWith("data:image/")) {
      const ref = await convert(page.cover, visibility);
      if (ref) await store.updatePage(page.id, { cover: ref });
    }
    const doc = await store.getPageDoc(page.id);
    if (doc && (await walk(doc.content, visibility))) {
      await store.savePageDoc({
        pageId: page.id,
        content: doc.content,
        yjsState: doc.yjsState,
        updatedAt: Date.now(),
      });
    }
  }
  return converted;
}

/**
 * 批量迁移（单机侧）：本地↔S3/图床、图床↔图床。
 * 逐个哈希校验后才切换记录后端，失败逐项报告、可再次触发续跑；
 * 不先删源（迁往图床后本地副本按双写设置保留/回收，迁回本地不删
 * 图床原件）。target=null 表示迁回本地。
 */
export async function migrateAttachments(
  store: LocalStorageWithRecords,
  workspaceId: string,
  pages: PageMeta[],
  target: HostProfile | null,
  settings: ImgHostSettings = loadImgHostSettings(),
): Promise<MigrationReport> {
  const report: MigrationReport = {
    total: 0,
    migrated: 0,
    skipped: 0,
    inlineConverted: 0,
    failed: [],
  };
  if (target) {
    report.inlineConverted = await convertInlineImages(
      store,
      workspaceId,
      pages,
      settings,
    );
  }
  const records = await store.listAttachmentRecords();
  // 私有/受限页引用的附件不迁外链：按引用页可见范围过滤
  const restrictedIds = new Set<string>();
  if (target && target.kind !== "s3") {
    const re = /attachment:([0-9a-fA-F-]{36,64})/g;
    for (const page of pages) {
      if ((page.visibility ?? "workspace") === "workspace") continue;
      if (page.cover?.startsWith("attachment:")) {
        restrictedIds.add(page.cover.slice("attachment:".length));
      }
      const doc = await store.getPageDoc(page.id);
      const text = JSON.stringify(doc?.content ?? "");
      for (const m of text.matchAll(re)) restrictedIds.add(m[1]);
    }
  }
  const targetBackend = target
    ? target.kind === "s3"
      ? "s3"
      : "external"
    : "local";
  for (const record of records) {
    const already =
      record.backend === targetBackend &&
      record.syncState === "synced" &&
      (target ? record.profileId === target.id : true);
    if (already) {
      report.skipped += 1;
      continue;
    }
    if (target && target.kind !== "s3" && restrictedIds.has(record.id)) {
      report.skipped += 1;
      continue;
    }
    if (target && target.kind !== "s3" && !record.mime.startsWith("image/")) {
      report.skipped += 1;
      continue;
    }
    report.total += 1;
    try {
      const bytes = await getAttachmentBytes(store, record.id, settings);
      if (!bytes) throw new Error("附件字节取不到（本地与图床都没有）");
      // 哈希校验：字节必须与内容寻址 id 一致才切换后端。
      // 外链图床若压缩/转码过图片，哈希对不上——如实失败、不切记录。
      const hash = await sha256Hex(bytes);
      if (hash !== record.id) {
        throw new Error(
          "哈希校验不一致（图床可能压缩或转码过这张图），未切换、源保留",
        );
      }
      if (!target) {
        await store.putAttachmentBytes(record.id, bytes, record.mime);
        await store.putAttachmentRecord({
          ...record,
          backend: "local",
          syncState: "synced",
          pendingProfileId: null,
          lastError: null,
          hasLocalBytes: true,
        });
      } else {
        const outcome = await uploadToProfile(
          target,
          record.id,
          new Uint8Array(bytes),
          record.mime,
        );
        await store.putAttachmentRecord({
          ...record,
          backend: outcome.backend,
          objectKey: outcome.objectKey,
          externalUrl: outcome.externalUrl,
          profileId: target.id,
          syncState: "synced",
          pendingProfileId: null,
          lastError: null,
          hasLocalBytes: settings.keepLocalCopy,
        });
        if (!settings.keepLocalCopy) {
          await store.deleteAttachmentBytes(record.id).catch(() => {});
        }
      }
      report.migrated += 1;
    } catch (e) {
      report.failed.push({ id: record.id, error: errorSummary(e) });
    }
  }
  return report;
}
