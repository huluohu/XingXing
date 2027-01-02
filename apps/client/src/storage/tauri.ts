import { logDegraded } from "../errors";
import { computeDelta } from "./delta";
import { getTrashRetentionDays } from "../trash";
import { invoke } from "@tauri-apps/api/core";
import type {
  Backlink,
  CellValue,
  Comment,
  CommentThread,
  CreateCommentInput,
  ReplyCommentInput,
  CreatePageInput,
  DatabaseData,
  DatabaseDef,
  PageDoc,
  PageMeta,
  PagePatch,
  PageTemplate,
  PageVersion,
  PageVersionMeta,
  PdfAnnotation,
  CreateAnnotationInput,
  BoardElement,
  SearchHit,
  Storage,
  Workspace,
} from "@migu/core";
import {
  normalizeAttachmentRecord,
  type AttachmentRecord,
  type AttachmentRecordStore,
} from "../imghost/records";
import {
  loadLocalStorageSettings,
  localVectorStats,
  withTimeout,
  type LocalStorageOps,
  type StorageCleanupOptions,
  type StorageCleanupResult,
  type StorageStats,
} from "./manage";
import {
  makeSnippet,
  parseQuery,
  segmentText,
  titleHighlights,
} from "../search/core";

/**
 * 桌面/移动存储实现：Tauri command → Rust rusqlite（src-tauri/src/storage.rs）。
 * 与 IndexedDB 实现镜像同一 Storage 接口。
 *
 * 搜索：分词/拼音在 TS 侧算（与 Web 端同一套 search/core，双端规则一致），
 * Rust 侧存 search_meta + 预分词文本进 FTS5 unicode61 表，查询走
 * MATCH + bm25（标题列权重 10）+ 拼音子串扫描，摘要/高亮回 TS 拼。
 */
interface SearchRow {
  pageId: string;
  title: string;
  icon: string | null;
  score: number;
  bodyText: string;
}

export class TauriStorage implements Storage, LocalStorageOps, AttachmentRecordStore {
  private metaCache = new Map<string, PageMeta>();
  /** 最近读/写的文档基线（块级增量保存 diff 用，上限 8 页）。 */
  private docCache = new Map<string, { content: unknown; updatedAt: number }>();
  private cacheDoc(pageId: string, content: unknown, updatedAt: number): void {
    this.docCache.delete(pageId);
    this.docCache.set(pageId, { content, updatedAt });
    while (this.docCache.size > 8) {
      this.docCache.delete(this.docCache.keys().next().value as string);
    }
  }
  private pendingTimers = new Map<string, number>();
  private pendingWork = new Set<Promise<void>>();

  async init(): Promise<void> {
    // Rust 侧 setup 已打开数据库并跑迁移；索引缺失时补建（一次性）
    const ws = await this.getWorkspace();
    if (!ws) return;
    const pages = await this.listPages(ws.id);
    const alive = pages.filter((p) => p.deletedAt === null);
    const indexed = await invoke<number>("search_index_count");
    if (indexed !== alive.length) {
      try {
        for (const page of alive) {
          const doc = await this.getPageDoc(page.id);
          await this.indexPage(page, doc?.content ?? null);
        }
      } catch (e) {
        // 只读回退/冻结期索引写不进去不阻塞启动，恢复可写后下次补建
        logDegraded("桌面端搜索索引补建失败", e);
      }
    }
  }
  getWorkspace(): Promise<Workspace | null> {
    return invoke("get_workspace");
  }
  createWorkspace(name: string): Promise<Workspace> {
    return invoke("create_workspace", { name });
  }
  async updateWorkspace(
    patch: Partial<Pick<Workspace, "name" | "syncState" | "serverUrl">>,
  ): Promise<void> {
    await invoke("update_workspace", { patch });
  }
  async listPages(workspaceId: string): Promise<PageMeta[]> {
    const raw = await invoke<PageMeta[]>("list_pages", { workspaceId });
    const pages = raw.map((p) => ({
      ...p,
      cover: p.cover ?? null,
      tags: Array.isArray(p.tags) ? p.tags : [],
      sourceUrl: p.sourceUrl ?? null,
      snapshotAttachmentId: p.snapshotAttachmentId ?? null,
      pdfAttachmentId: p.pdfAttachmentId ?? null,
      pdfPageCount: p.pdfPageCount ?? null,
      kind: p.kind ?? "page",
      databaseId: p.databaseId ?? null,
    }));
    for (const p of pages) this.metaCache.set(p.id, p);
    return pages;
  }
  async createPage(input: CreatePageInput): Promise<PageMeta> {
    const raw = await invoke<PageMeta>("create_page", { input });
    const page = { ...raw, kind: raw.kind ?? "page", databaseId: raw.databaseId ?? null };
    this.metaCache.set(page.id, page);
    this.scheduleIndex(page.id, null);
    return page;
  }
  async updatePage(id: string, patch: PagePatch): Promise<void> {
    await invoke("update_page", { id, patch });
    const cached = this.metaCache.get(id);
    if (cached) {
      this.metaCache.set(id, { ...cached, ...patch, updatedAt: Date.now() });
    }
    if (
      patch.title !== undefined ||
      patch.icon !== undefined ||
      patch.deletedAt !== undefined
    ) {
      this.scheduleIndex(id, undefined);
    }
  }
  async purgePage(id: string): Promise<void> {
    await invoke("purge_page", { id });
    this.metaCache.delete(id);
  }
  async getPageDoc(pageId: string): Promise<PageDoc | null> {
    const doc = await invoke<PageDoc | null>("get_page_doc", { pageId });
    if (doc) this.cacheDoc(pageId, doc.content, doc.updatedAt);
    return doc;
  }
  async savePageDoc(doc: PageDoc): Promise<void> {
    const base = this.docCache.get(doc.pageId);
    const delta = base && !doc.yjsState
      ? computeDelta(base.content, base.updatedAt, doc.content)
      : null;
    let applied = false;
    if (delta) {
      // 基线冲突返回 false 退整页；真错误照抛（上层保留 pending 重试）
      applied = await invoke<boolean>("save_page_doc_delta", {
        pageId: doc.pageId, delta, updatedAt: doc.updatedAt,
      });
    }
    if (!applied) await invoke("save_page_doc", { doc });
    this.cacheDoc(doc.pageId, doc.content, doc.updatedAt);
    this.scheduleIndex(doc.pageId, doc.content);
  }

  /* ---------- 搜索索引维护 ---------- */

  private scheduleIndex(pageId: string, content: unknown): void {
    const existing = this.pendingTimers.get(pageId);
    if (existing) window.clearTimeout(existing);
    const timer = window.setTimeout(() => {
      this.pendingTimers.delete(pageId);
      const work = (async () => {
        const page = this.metaCache.get(pageId);
        if (!page) return;
        if (page.deletedAt !== null) {
          await invoke("remove_page_index", { pageId });
          return;
        }
        const body =
          content !== undefined
            ? content
            : (await this.getPageDoc(pageId))?.content ?? null;
        await this.indexPage(page, body);
      })().catch((e) => logDegraded("桌面端搜索索引更新失败", e));
      this.pendingWork.add(work);
      void work.finally(() => this.pendingWork.delete(work));
    }, 250);
    this.pendingTimers.set(pageId, timer);
  }

  private async indexPage(page: PageMeta, content: unknown): Promise<void> {
    // 拼音库懒加载，不进首屏主包
    const { buildPageIndex } = await import("../search/pinyin");
    const record = buildPageIndex(page, content);
    await invoke("index_page", {
      record: {
        pageId: record.pageId,
        title: record.title,
        icon: record.icon,
        bodyText: record.bodyText,
        titlePinyin: record.titlePinyin,
        titleInitials: record.titleInitials,
        bodyInitials: record.bodyInitials,
        segmentedTitle: segmentText(record.title),
        segmentedBody: segmentText(record.bodyText),
        updatedAt: record.updatedAt,
      },
    });
  }

  /* ---------- 数据库（M1b） ---------- */

  getDatabase(pageId: string): Promise<DatabaseData | null> {
    return invoke("get_database", { pageId });
  }
  async saveDatabaseDef(def: DatabaseDef): Promise<void> {
    await invoke("save_database_def", { def });
  }
  async createRow(databaseId: string, title = ""): Promise<PageMeta> {
    const page = await invoke<PageMeta>("create_row", { databaseId, title });
    this.metaCache.set(page.id, page);
    this.scheduleIndex(page.id, null);
    return page;
  }
  async updateRowValues(
    rowPageId: string,
    values: Record<string, CellValue>,
  ): Promise<void> {
    await invoke("update_row_values", { rowPageId, values });
  }
  async reorderRows(
    databaseId: string,
    orderedRowIds: string[],
  ): Promise<void> {
    await invoke("reorder_rows", { databaseId, orderedRowIds });
  }

  /* ---------- 版本历史 + 模板（M1c，Rust 侧节流快照） ---------- */

  listVersions(pageId: string): Promise<PageVersionMeta[]> {
    return invoke("list_versions", { pageId });
  }
  getVersion(versionId: string): Promise<PageVersion | null> {
    return invoke("get_version", { versionId });
  }
  createVersion(pageId: string): Promise<PageVersionMeta | null> {
    return invoke("create_version", { pageId });
  }
  listTemplates(): Promise<PageTemplate[]> {
    return invoke("list_templates");
  }
  saveTemplate(input: {
    name: string;
    icon: string | null;
    content: unknown;
  }): Promise<PageTemplate> {
    return invoke("save_template", { input });
  }
  async deleteTemplate(id: string): Promise<void> {
    await invoke("delete_template", { id });
  }

  /* ---------- 评论协作（P2b，Rust SQLite 镜像） ---------- */

  listComments(pageId: string): Promise<CommentThread[]> {
    return invoke("list_comments", { pageId });
  }
  createComment(input: CreateCommentInput): Promise<CommentThread> {
    return invoke("create_comment", { input });
  }
  replyComment(pageId: string, threadId: string, input: ReplyCommentInput): Promise<Comment> {
    return invoke("reply_comment", { pageId, threadId, input });
  }
  async resolveThread(pageId: string, threadId: string, resolved: boolean): Promise<void> {
    await invoke("resolve_thread", { pageId, threadId, resolved });
  }
  async deleteComment(pageId: string, commentId: string): Promise<void> {
    await invoke("delete_comment", { pageId, commentId });
  }

  async getBacklinks(pageId: string): Promise<Backlink[]> {
    // 等增量索引/关系刷新落盘再查（save_page_doc 在 Rust 侧同步提取出链）
    await Promise.all([...this.pendingWork]);
    return invoke("get_backlinks", { pageId });
  }


  /* ---------- PDF 阅读批注（P3b） ---------- */
  async putAttachment(bytes: ArrayBuffer, mime: string): Promise<string> {
    const digest = await crypto.subtle.digest("SHA-256", bytes);
    const id = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
    let binary = "";
    const view = new Uint8Array(bytes);
    for (let i = 0; i < view.length; i += 0x8000) {
      binary += String.fromCharCode(...view.subarray(i, i + 0x8000));
    }
    return invoke<string>("put_attachment", { id, mime, base64: btoa(binary) });
  }
  async getAttachment(id: string): Promise<ArrayBuffer | null> {
    const base64 = await invoke<string | null>("get_attachment", { id });
    if (!base64) return null;
    const binary = atob(base64);
    const view = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) view[i] = binary.charCodeAt(i);
    return view.buffer;
  }
  /* ---------- 附件记录（图床二期，Rust SQLite 镜像） ---------- */
  async getAttachmentRecord(id: string): Promise<AttachmentRecord | null> {
    const raw = await invoke<AttachmentRecord | null>("get_attachment_record", { id });
    return raw ? normalizeAttachmentRecord(raw) : null;
  }
  async listAttachmentRecords(): Promise<AttachmentRecord[]> {
    const rows = await invoke<AttachmentRecord[]>("list_attachment_records");
    return rows.map(normalizeAttachmentRecord);
  }
  async putAttachmentRecord(record: AttachmentRecord): Promise<void> {
    await invoke("put_attachment_record", { record });
  }
  async putAttachmentBytes(
    id: string,
    bytes: ArrayBuffer,
    mime: string,
  ): Promise<void> {
    let binary = "";
    const view = new Uint8Array(bytes);
    for (let i = 0; i < view.length; i += 0x8000) {
      binary += String.fromCharCode(...view.subarray(i, i + 0x8000));
    }
    await invoke<string>("put_attachment", { id, mime, base64: btoa(binary) });
  }
  async deleteAttachmentBytes(id: string): Promise<void> {
    await invoke("delete_attachment_bytes", { id });
  }
  async listAnnotations(pageId: string): Promise<PdfAnnotation[]> {
    return invoke("list_annotations", { pageId });
  }
  async createAnnotation(input: CreateAnnotationInput): Promise<PdfAnnotation> {
    return invoke("create_annotation", { input });
  }
  async updateAnnotation(pageId: string, id: string, patch: { color?: string; note?: string }): Promise<void> {
    await invoke("update_annotation", { pageId, id, patch });
  }
  async deleteAnnotation(pageId: string, id: string): Promise<void> {
    await invoke("delete_annotation", { pageId, id });
  }
  async listBoardElements(pageId: string, opts?: { offset?: number; limit?: number }): Promise<BoardElement[]> {
    return invoke("list_board_elements", { pageId, offset: opts?.offset ?? null, limit: opts?.limit ?? null });
  }
  async upsertBoardElements(pageId: string, elements: BoardElement[]): Promise<void> {
    await invoke("upsert_board_elements", { pageId, elements });
  }
  async deleteBoardElements(pageId: string, ids: string[]): Promise<void> {
    await invoke("delete_board_elements", { pageId, ids });
  }

  async searchPages(query: string, limit = 20): Promise<SearchHit[]> {
    await Promise.all([...this.pendingWork]);
    const q = parseQuery(query);
    if (q.terms.length === 0 && !q.pinyin) return [];
    const rows = await invoke<SearchRow[]>("search_pages", {
      input: {
        terms: q.terms,
        prefixTerms: q.prefixTerms,
        phrases: q.phrases,
        pinyin: q.pinyin,
        limit,
      },
    });
    return rows.map((row) => {
      const { snippet, highlights } = makeSnippet(row.bodyText, q);
      return {
        pageId: row.pageId,
        title: row.title,
        icon: row.icon,
        score: row.score,
        snippet,
        highlights,
        titleHighlights: titleHighlights(row.title, q),
      };
    });
  }
  /* ---------- 存储管理（性能专项第2段C，桌面 SQLite + 本机向量 IDB） ---------- */
  private statsCache: { workspaceId: string; stats: StorageStats; at: number } | null = null;
  private statsInflight: Promise<StorageStats> | null = null;
  /** 盘点缓存（孤儿扫描后台化）：有缓存先回、后台刷新，force 取真值。 */
  async storageStats(
    workspaceId: string,
    opts?: { force?: boolean },
  ): Promise<StorageStats> {
    if (!opts?.force) {
      let cached = this.statsCache?.workspaceId === workspaceId
        ? this.statsCache : null;
      if (!cached) {
        try {
          const raw = localStorage.getItem("migu-storage-stats-cache");
          const parsed = raw ? JSON.parse(raw) : null;
          if (parsed?.workspaceId === workspaceId && parsed.stats) {
            cached = parsed;
            this.statsCache = parsed;
          }
        } catch { /* 缓存损坏忽略 */ }
      }
      if (cached) {
        const stale = Date.now() - cached.at > 60_000;
        if (stale) {
          void this.refreshStats(workspaceId).catch(
            (e) => logDegraded("存储盘点后台刷新失败", e));
        }
        return { ...cached.stats, statsAt: cached.at, statsStale: stale };
      }
    }
    return this.refreshStats(workspaceId);
  }
  private refreshStats(workspaceId: string): Promise<StorageStats> {
    if (this.statsInflight) return this.statsInflight;
    const work = this.computeStorageStats(workspaceId).then((stats) => {
      const at = Date.now();
      this.statsCache = { workspaceId, stats, at };
      try {
        localStorage.setItem("migu-storage-stats-cache",
          JSON.stringify(this.statsCache));
      } catch { /* 配额满只留内存 */ }
      return { ...stats, statsAt: at, statsStale: false };
    });
    this.statsInflight = work;
    void work.catch(() => undefined).finally(() => {
      if (this.statsInflight === work) this.statsInflight = null;
    });
    return work;
  }
  private async computeStorageStats(workspaceId: string): Promise<StorageStats> {
    const [stats, vectors, estimate] = await Promise.all([
      withTimeout(
        invoke<Omit<StorageStats, "settings" | "estimateUsage" | "estimateQuota">>(
          "storage_stats",
          { workspaceId },
        ),
        30000,
        "盘点本地数据库",
      ),
      localVectorStats(),
      withTimeout(
        navigator.storage?.estimate?.().catch(() => null) ?? Promise.resolve(null),
        2000,
        "读取浏览器存储估算",
      ).catch(() => null),
    ]);
    const categories = stats.categories.map((c) =>
      c.key === "embeddings"
        ? { ...c, count: vectors.count, bytes: vectors.bytes }
        : c,
    );
    return {
      ...stats,
      categories,
      totalBytes: categories.reduce((sum, c) => sum + c.bytes, 0),
      settings: loadLocalStorageSettings(),
      trashRetentionDays: getTrashRetentionDays(),
      estimateUsage: estimate?.usage ?? null,
      estimateQuota: estimate?.quota ?? null,
    };
  }
  async storageCleanup(
    workspaceId: string,
    opts: StorageCleanupOptions,
  ): Promise<{ result: StorageCleanupResult; storage: StorageStats }> {
    const result = await invoke<StorageCleanupResult>("storage_cleanup", {
      workspaceId,
      opts,
    });
    return { result, storage: await this.storageStats(workspaceId, { force: true }) };
  }
  async rebuildSearchIndex(workspaceId: string): Promise<{ pages: number; ms: number }> {
    const t0 = performance.now();
    const pages = await this.listPages(workspaceId);
    let count = 0;
    for (const page of pages) {
      if (page.deletedAt !== null) {
        await invoke("remove_page_index", { pageId: page.id });
        continue;
      }
      const doc = await this.getPageDoc(page.id);
      await this.indexPage(page, doc?.content ?? null);
      count += 1;
    }
    return { pages: count, ms: Math.round(performance.now() - t0) };
  }
}

/** 在 Tauri WebView 里用 SQLite 真源；普通浏览器用 IndexedDB。 */
export function isTauri(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}
