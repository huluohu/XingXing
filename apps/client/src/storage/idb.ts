import { openDB, type IDBPDatabase } from "idb";
import {
  defaultDatabaseDef,
  newId,
  type Backlink,
  type CellValue,
  type Comment,
  type CommentThread,
  type CreateCommentInput,
  type ReplyCommentInput,
  type DatabaseData,
  type DatabaseDef,
  type CreatePageInput,
  type PageDoc,
  type PageMeta,
  type PagePatch,
  type PageTemplate,
  type PdfAnnotation,
  type CreateAnnotationInput,
  type BoardElement,
  type PageVersion,
  type PageVersionMeta,
  type SearchHit,
  type Storage,
  type Workspace,
} from "@xingxing/core";
import {
  INDEXER_VERSION,
  bonusScore,
  buildPageIndex,
  makeSnippet,
  parseQuery,
  termFrequencies,
  titleHighlights,
  type PageIndexRecord,
} from "../search/core";
import { LINK_PLACEHOLDER, extractLinks } from "../links";

/** 旧数据补默认值（cover/tags 为 M1a 新增字段，迁移不丢页）。 */
function normalizePage(page: PageMeta): PageMeta {
  return {
    ...page,
    cover: page.cover ?? null,
    tags: Array.isArray(page.tags) ? page.tags : [],
    sourceUrl: page.sourceUrl ?? null,
    snapshotAttachmentId: page.snapshotAttachmentId ?? null,
    pdfAttachmentId: page.pdfAttachmentId ?? null,
    pdfPageCount: page.pdfPageCount ?? null,
    kind: page.kind ?? "page",
    databaseId: page.databaseId ?? null,
  };
}

interface RowValuesRecord {
  rowPageId: string;
  databaseId: string;
  values: Record<string, CellValue>;
  sortOrder: number;
}

interface LinkRecord {
  id: string;
  sourceId: string;
  targetId: string;
  context: string;
}

/** 持久化形态：剥离 terms（靠标题+正文重算，省一半体积）。 */
function persisted(record: PageIndexRecord): PageIndexRecord {
  const { terms: _terms, ...rest } = record;
  return rest;
}

/** 旧记录的 term 分数表（增量 diff 用）：有 terms 直接用，否则重算。 */
function recordTerms(record: PageIndexRecord): Record<string, number> {
  if (record.terms) return record.terms;
  const terms: Record<string, number> = {};
  for (const [t, n] of termFrequencies(record.title)) {
    terms[t] = (terms[t] ?? 0) + n * 10;
  }
  for (const [t, n] of termFrequencies(record.bodyText)) {
    terms[t] = (terms[t] ?? 0) + Math.min(n, 8);
  }
  return terms;
}

/**
 * Web 预览存储实现：IndexedDB。
 * 注意（调研结论）：Tauri WebView 里 IndexedDB 有被 ITP 清的风险，
 * 桌面/移动端真源是 Rust 侧 SQLite（src-tauri/src/storage.rs），
 * 本实现只服务 Web 版与开发预览；接口语义两边一致。
 *
 * 搜索索引（v2 起）：
 * - search_terms：倒排索引 term → { pageId: 权重分 }（标题 tf×10 + 正文 tf 封顶）
 * - search_pages：单页索引记录（正文纯文本/拼音/term 表），供摘要、拼音扫描与增量删旧
 * - 首次建索引走 Web Worker 全量算，主线程只写库；之后保存/改名/删除增量更新单页。
 */
const DB_NAME = "xingxing";
const DB_VERSION = 8;

interface TermRecord {
  term: string;
  postings: Record<string, number>;
}

export class IdbStorage implements Storage {
  private db: IDBPDatabase | null = null;
  private pageCache = new Map<string, PageIndexRecord>();
  private cacheByIdx = new Map<number, PageIndexRecord>();
  private nextIdx = 0;
  private ready: Promise<void> = Promise.resolve();
  private linksReady: Promise<void> = Promise.resolve();
  private pendingTimers = new Map<string, number>();
  private pendingWork = new Set<Promise<void>>();

  async init(): Promise<void> {
    this.db = await openDB(DB_NAME, DB_VERSION, {
      upgrade(db, oldVersion) {
        if (oldVersion < 1) {
          db.createObjectStore("workspaces", { keyPath: "id" });
          const pages = db.createObjectStore("pages", { keyPath: "id" });
          pages.createIndex("by-workspace", "workspaceId");
          db.createObjectStore("docs", { keyPath: "pageId" });
        }
        if (oldVersion < 2) {
          db.createObjectStore("search_terms", { keyPath: "term" });
          db.createObjectStore("search_pages", { keyPath: "pageId" });
          db.createObjectStore("search_meta", { keyPath: "key" });
        }
        if (oldVersion < 4) {
          // 数据库（M1b）：定义（列/选项/视图状态）+ 行属性值
          db.createObjectStore("databases", { keyPath: "pageId" });
          const rowValues = db.createObjectStore("row_values", {
            keyPath: "rowPageId",
          });
          rowValues.createIndex("by-database", "databaseId");
        }
        if (oldVersion < 5) {
          // 版本历史（M1c）：快照含内容，按页索引；模板：用户存的模板
          const versions = db.createObjectStore("page_versions", {
            keyPath: "id",
          });
          versions.createIndex("by-page", "pageId");
          db.createObjectStore("templates", { keyPath: "id" });
        }
        if (oldVersion < 6) {
          // 评论协作（P2b）：线程 + 评论，按页索引；不进搜索索引
          const threads = db.createObjectStore("comment_threads", { keyPath: "id" });
          threads.createIndex("by-page", "pageId");
          const comments = db.createObjectStore("comments", { keyPath: "id" });
          comments.createIndex("by-page", "pageId");
          comments.createIndex("by-thread", "threadId");
        }
        if (oldVersion < 7) {
          // PDF（P3b）：原文件内容寻址附件（sha256 去重）+ 批注独立增量存储
          db.createObjectStore("attachments", { keyPath: "id" });
          const anns = db.createObjectStore("pdf_annotations", { keyPath: "id" });
          anns.createIndex("by-page", "pageId");
        }
        if (oldVersion < 8) {
          // 白板（P3c）：元素一行一条增量存储，按页索引
          const board = db.createObjectStore("board_elements", { keyPath: "id" });
          board.createIndex("by-page", "pageId");
        }
        if (oldVersion < 3) {
          // 双链关系表：source 页正文引用 target 页（保存时提取维护）
          const links = db.createObjectStore("page_links", { keyPath: "id" });
          links.createIndex("by-source", "sourceId");
          links.createIndex("by-target", "targetId");
        }
      },
    });
    const records = (await this.store.getAll(
      "search_pages",
    )) as PageIndexRecord[];
    for (const r of records) {
      this.pageCache.set(r.pageId, r);
      if (r.idx !== undefined) {
        this.cacheByIdx.set(r.idx, r);
        this.nextIdx = Math.max(this.nextIdx, r.idx + 1);
      }
    }
    const meta = (await this.store.get("search_meta", "indexer")) as
      | { key: string; version: number }
      | undefined;
    const pages = (await this.store.getAll("pages")) as PageMeta[];
    const alive = pages.filter((p) => p.deletedAt === null);
    if (meta?.version !== INDEXER_VERSION || records.length !== alive.length) {
      // 不阻塞首屏：后台建索引，searchPages 时等它完成
      this.ready = this.buildAll(alive);
    }
    const linksMeta = (await this.store.get("search_meta", "links")) as
      | { key: string; version: number }
      | undefined;
    if (linksMeta?.version !== 1) {
      // 旧库无关系表：从全部文档一次性提取（不阻塞首屏）
      this.linksReady = this.rebuildAllLinks(alive);
    }
  }

  private get store(): IDBPDatabase {
    if (!this.db) throw new Error("storage not initialized");
    return this.db;
  }

  /* ---------- 搜索索引维护 ---------- */

  private async buildAll(alive: PageMeta[]): Promise<void> {
    const started = performance.now();
    const docs: Record<string, unknown> = {};
    for (const doc of (await this.store.getAll("docs")) as PageDoc[]) {
      docs[doc.pageId] = doc.content;
    }
    const input = {
      pages: alive.map((p) => ({
        id: p.id,
        title: p.title,
        icon: p.icon,
        updatedAt: p.updatedAt,
      })),
      docs,
    };
    let records: PageIndexRecord[];
    let terms: [string, Record<string, number>][];
    try {
      const result = await new Promise<{
        records: PageIndexRecord[];
        terms: [string, Record<string, number>][];
      }>((resolve, reject) => {
        const worker = new Worker(
          new URL("../search/worker.ts", import.meta.url),
          { type: "module" },
        );
        worker.onmessage = (e) => {
          worker.terminate();
          resolve(e.data);
        };
        worker.onerror = (e) => {
          worker.terminate();
          reject(new Error(e.message));
        };
        worker.postMessage(input);
      });
      records = result.records;
      terms = result.terms;
    } catch {
      // Worker 不可用时主线程兜底（功能不降级，只慢一次）
      records = input.pages.map((p) => buildPageIndex(p, docs[p.id] ?? null));
      const map = new Map<string, Record<string, number>>();
      records.forEach((r, idx) => {
        r.idx = idx;
        for (const [term, score] of Object.entries(r.terms ?? {})) {
          const postings = map.get(term) ?? {};
          postings[String(idx)] = score;
          map.set(term, postings);
        }
      });
      terms = [...map.entries()];
    }
    const clearTx = this.store.transaction(
      ["search_terms", "search_pages"],
      "readwrite",
    );
    await clearTx.objectStore("search_terms").clear();
    await clearTx.objectStore("search_pages").clear();
    await clearTx.done;
    for (let i = 0; i < records.length; i += 200) {
      const tx = this.store.transaction("search_pages", "readwrite");
      for (const r of records.slice(i, i + 200)) {
        void tx.objectStore("search_pages").put(persisted(r));
      }
      await tx.done;
    }
    for (let i = 0; i < terms.length; i += 500) {
      const tx = this.store.transaction("search_terms", "readwrite");
      for (const [term, postings] of terms.slice(i, i + 500)) {
        void tx.objectStore("search_terms").put({ term, postings });
      }
      await tx.done;
    }
    await this.store.put("search_meta", {
      key: "indexer",
      version: INDEXER_VERSION,
    });
    this.pageCache = new Map(records.map((r) => [r.pageId, r]));
    this.cacheByIdx = new Map(
      records.map((r) => [r.idx ?? 0, r] as [number, PageIndexRecord]),
    );
    this.nextIdx = records.length;
    const stats = {
      buildMs: Math.round(performance.now() - started),
      indexedPages: records.length,
      termCount: terms.length,
    };
    (window as unknown as { __xxSearchStats?: unknown }).__xxSearchStats =
      stats;
  }

  private scheduleReindex(pageId: string): void {
    const existing = this.pendingTimers.get(pageId);
    if (existing) window.clearTimeout(existing);
    const timer = window.setTimeout(() => {
      this.pendingTimers.delete(pageId);
      const work = this.reindexPage(pageId).catch(() => undefined);
      this.pendingWork.add(work);
      void work.finally(() => this.pendingWork.delete(work));
    }, 250);
    this.pendingTimers.set(pageId, timer);
  }

  private async flushPending(): Promise<void> {
    for (const [pageId, timer] of [...this.pendingTimers]) {
      window.clearTimeout(timer);
      this.pendingTimers.delete(pageId);
      const work = this.reindexPage(pageId).catch(() => undefined);
      this.pendingWork.add(work);
      void work.finally(() => this.pendingWork.delete(work));
    }
    await Promise.all([...this.pendingWork]);
  }

  private async reindexPage(pageId: string): Promise<void> {
    const page = (await this.store.get("pages", pageId)) as
      | PageMeta
      | undefined;
    if (!page || page.deletedAt !== null) {
      await this.removeFromIndex(pageId);
      return;
    }
    const doc = (await this.store.get("docs", pageId)) as
      | PageDoc
      | undefined;
    const record = buildPageIndex(page, doc?.content ?? null);
    const old = this.pageCache.get(pageId);
    record.idx = old?.idx ?? this.nextIdx++;
    const oldTerms = old ? recordTerms(old) : {};
    const newTerms = record.terms ?? {};
    // 只写分数变化的 term：追加一段正文只动几十个 term，不重写全表
    const affected = Object.keys({ ...oldTerms, ...newTerms }).filter(
      (t) => oldTerms[t] !== newTerms[t],
    );
    const key = String(record.idx);
    const tx = this.store.transaction(
      ["search_terms", "search_pages"],
      "readwrite",
    );
    const termStore = tx.objectStore("search_terms");
    const existing = (await Promise.all(
      affected.map((t) => termStore.get(t)),
    )) as (TermRecord | undefined)[];
    affected.forEach((term, i) => {
      const postings = { ...(existing[i]?.postings ?? {}) };
      if (newTerms[term] !== undefined) postings[key] = newTerms[term];
      else delete postings[key];
      if (Object.keys(postings).length === 0) void termStore.delete(term);
      else void termStore.put({ term, postings });
    });
    void tx.objectStore("search_pages").put(persisted(record));
    await tx.done;
    this.pageCache.set(pageId, record);
    this.cacheByIdx.set(record.idx, record);
  }

  private async removeFromIndex(pageId: string): Promise<void> {
    const old = this.pageCache.get(pageId);
    if (!old) return;
    const key = String(old.idx ?? -1);
    const termKeys = Object.keys(recordTerms(old));
    const tx = this.store.transaction(
      ["search_terms", "search_pages"],
      "readwrite",
    );
    const termStore = tx.objectStore("search_terms");
    const existing = (await Promise.all(
      termKeys.map((t) => termStore.get(t)),
    )) as (TermRecord | undefined)[];
    termKeys.forEach((term, i) => {
      const postings = { ...(existing[i]?.postings ?? {}) };
      delete postings[key];
      if (Object.keys(postings).length === 0) void termStore.delete(term);
      else void termStore.put({ term, postings });
    });
    void tx.objectStore("search_pages").delete(pageId);
    await tx.done;
    this.pageCache.delete(pageId);
    if (old.idx !== undefined) this.cacheByIdx.delete(old.idx);
  }

  /* ---------- 双链关系维护 ---------- */

  private async rebuildAllLinks(alive: PageMeta[]): Promise<void> {
    const docs = (await this.store.getAll("docs")) as PageDoc[];
    const aliveIds = new Set(alive.map((p) => p.id));
    const tx = this.store.transaction("page_links", "readwrite");
    await tx.objectStore("page_links").clear();
    for (const doc of docs) {
      if (!aliveIds.has(doc.pageId)) continue;
      for (const link of extractLinks(doc.content)) {
        void tx.objectStore("page_links").put({
          id: `${doc.pageId}->${link.targetId}->${link.context}`,
          sourceId: doc.pageId,
          targetId: link.targetId,
          context: link.context,
        } satisfies LinkRecord);
      }
    }
    await tx.done;
    await this.store.put("search_meta", { key: "links", version: 1 });
  }

  /** 保存后增量刷新单页的出链（防抖与搜索索引同节奏由调用方触发）。 */
  private async refreshLinks(pageId: string, content: unknown): Promise<void> {
    await this.linksReady;
    const tx = this.store.transaction("page_links", "readwrite");
    const store = tx.objectStore("page_links");
    const old = (await store.index("by-source").getAllKeys(pageId)) as string[];
    for (const key of old) void store.delete(key);
    for (const link of extractLinks(content)) {
      void store.put({
        id: `${pageId}->${link.targetId}->${link.context}`,
        sourceId: pageId,
        targetId: link.targetId,
        context: link.context,
      } satisfies LinkRecord);
    }
    await tx.done;
  }

  async getBacklinks(pageId: string): Promise<Backlink[]> {
    await this.linksReady;
    await this.flushPending();
    const rows = (await this.store.getAllFromIndex(
      "page_links",
      "by-target",
      pageId,
    )) as LinkRecord[];
    const target = (await this.store.get("pages", pageId)) as
      | PageMeta
      | undefined;
    const targetTitle = target?.title || "无标题";
    const bySource = new Map<string, LinkRecord>();
    for (const row of rows) {
      if (row.sourceId === pageId) continue;
      if (!bySource.has(row.sourceId)) bySource.set(row.sourceId, row);
    }
    const out: Backlink[] = [];
    for (const row of bySource.values()) {
      const source = (await this.store.get("pages", row.sourceId)) as
        | PageMeta
        | undefined;
      if (!source || source.deletedAt !== null) continue;
      out.push({
        pageId: source.id,
        title: source.title,
        icon: source.icon,
        snippet: row.context.split(LINK_PLACEHOLDER).join(targetTitle),
        updatedAt: source.updatedAt,
      });
    }
    return out.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async searchPages(query: string, limit = 20): Promise<SearchHit[]> {
    await this.ready;
    await this.flushPending();
    const q = parseQuery(query);
    if (q.terms.length === 0 && !q.pinyin) return [];
    const scores = new Map<string, number>();
    const add = (pageId: string, score: number) =>
      scores.set(pageId, (scores.get(pageId) ?? 0) + score);

    if (q.terms.length > 0) {
      const tx = this.store.transaction("search_terms", "readonly");
      const termStore = tx.objectStore("search_terms");
      const exact = (await Promise.all(
        q.terms.map((t) => termStore.get(t)),
      )) as (TermRecord | undefined)[];
      const matchedTerms = new Map<string, number>();
      exact.forEach((rec) => {
        if (!rec) return;
        for (const [idx, score] of Object.entries(rec.postings)) {
          const record = this.cacheByIdx.get(Number(idx));
          if (!record) continue;
          add(record.pageId, score);
          matchedTerms.set(
            record.pageId,
            (matchedTerms.get(record.pageId) ?? 0) + 1,
          );
        }
      });
      // 全 term 命中加成（短语式查询排前）
      if (q.terms.length > 1) {
        for (const [pageId, n] of matchedTerms) {
          if (n === q.terms.length) {
            scores.set(pageId, (scores.get(pageId) ?? 0) * 1.5);
          }
        }
      }
      // 拉丁前缀（英文词未打完也能搜）
      for (const prefix of q.prefixTerms) {
        const range = IDBKeyRange.bound(prefix, prefix + "\uffff");
        const recs = (await termStore.getAll(range, 60)) as TermRecord[];
        for (const rec of recs) {
          if (rec.term === prefix) continue;
          for (const [idx, score] of Object.entries(rec.postings)) {
            const record = this.cacheByIdx.get(Number(idx));
            if (record) add(record.pageId, score * 0.6);
          }
        }
      }
      await tx.done;
    }

    // 短语/拼音加分：扫单页记录（标题权重在 bonusScore 内）
    for (const record of this.pageCache.values()) {
      const bonus = bonusScore(record, q);
      if (bonus > 0) add(record.pageId, bonus);
    }

    return [...scores.entries()]
      .filter(([pageId, score]) => score > 0 && this.pageCache.has(pageId))
      .sort((a, b) => b[1] - a[1])
      .slice(0, limit)
      .map(([pageId, score]) => {
        const record = this.pageCache.get(pageId)!;
        const { snippet, highlights } = makeSnippet(record.bodyText, q);
        return {
          pageId,
          title: record.title,
          icon: record.icon,
          score,
          snippet,
          highlights,
          titleHighlights: titleHighlights(record.title, q),
        };
      });
  }

  /* ---------- 工作区 / 页面 ---------- */

  async getWorkspace(): Promise<Workspace | null> {
    const all = (await this.store.getAll("workspaces")) as Workspace[];
    // 绑定镜像与原本地工作区并存时，以活跃标记为准（解绑后继续用镜像那份）
    const activeId = localStorage.getItem("xx-active-workspace");
    return all.find((w) => w.id === activeId) ?? all[0] ?? null;
  }

  /* ---------- M2b 本地镜像（联机数据落本地，解绑照常单机） ---------- */

  async mirrorWorkspace(ws: Workspace): Promise<void> {
    await this.store.put("workspaces", ws);
    localStorage.setItem("xx-active-workspace", ws.id);
  }
  async mirrorPages(pages: PageMeta[]): Promise<void> {
    const tx = this.store.transaction("pages", "readwrite");
    for (const p of pages) void tx.store.put(p);
    await tx.done;
    for (const p of pages) this.scheduleReindex(p.id);
  }
  async mirrorDoc(doc: PageDoc): Promise<void> {
    await this.store.put("docs", { ...doc, yjsState: null });
    this.scheduleReindex(doc.pageId);
    await this.refreshLinks(doc.pageId, doc.content);
  }
  async mirrorDatabase(data: DatabaseData): Promise<void> {
    await this.store.put("databases", data.def);
    const tx = this.store.transaction("row_values", "readwrite");
    for (const row of data.rows) {
      void tx.store.put({
        rowPageId: row.page.id,
        databaseId: data.def.pageId,
        values: row.values,
        sortOrder: row.sortOrder,
      });
    }
    await tx.done;
  }
  async mirrorTemplates(templates: PageTemplate[]): Promise<void> {
    const tx = this.store.transaction("templates", "readwrite");
    for (const t of templates) void tx.store.put(t);
    await tx.done;
  }
  async mirrorVersion(version: PageVersion): Promise<void> {
    await this.store.put("page_versions", version);
  }
  /** 联机评论整页镜像（解绑后本地照常看/评）：以服务端列表为准替换本页。 */
  async mirrorComments(pageId: string, threads: CommentThread[]): Promise<void> {
    const tx = this.store.transaction(["comment_threads", "comments"], "readwrite");
    const tStore = tx.objectStore("comment_threads");
    const cStore = tx.objectStore("comments");
    for (const key of await tStore.index("by-page").getAllKeys(pageId)) {
      void tStore.delete(key);
    }
    for (const key of await cStore.index("by-page").getAllKeys(pageId)) {
      void cStore.delete(key);
    }
    for (const t of threads) {
      const { comments, ...meta } = t;
      void tStore.put(meta);
      for (const c of comments) void cStore.put(c);
    }
    await tx.done;
  }

  async createWorkspace(name: string): Promise<Workspace> {
    const now = Date.now();
    const ws: Workspace = {
      id: newId(),
      name,
      createdAt: now,
      updatedAt: now,
      syncState: "local",
      serverUrl: null,
    };
    await this.store.put("workspaces", ws);
    return ws;
  }

  async updateWorkspace(
    patch: Partial<Pick<Workspace, "name" | "syncState" | "serverUrl">>,
  ): Promise<void> {
    const ws = await this.getWorkspace();
    if (!ws) return;
    await this.store.put("workspaces", { ...ws, ...patch, updatedAt: Date.now() });
  }

  async listPages(workspaceId: string): Promise<PageMeta[]> {
    const pages = (await this.store.getAllFromIndex(
      "pages",
      "by-workspace",
      workspaceId,
    )) as PageMeta[];
    return pages.map(normalizePage);
  }

  async createPage(input: CreatePageInput): Promise<PageMeta> {
    const siblings = (await this.listPages(input.workspaceId)).filter(
      (p) => p.parentId === input.parentId && p.deletedAt === null,
    );
    const now = Date.now();
    const page: PageMeta = {
      id: newId(),
      workspaceId: input.workspaceId,
      parentId: input.parentId,
      kind: input.kind ?? "page",
      databaseId: null,
      title: input.title ?? "",
      icon: null,
      cover: null,
      tags: [],
      sourceUrl: null,
      snapshotAttachmentId: null,
      sortOrder: siblings.length
        ? Math.max(...siblings.map((p) => p.sortOrder)) + 1
        : 0,
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
    };
    await this.store.put("pages", page);
    if (page.kind === "database") {
      await this.store.put("databases", defaultDatabaseDef(page.id));
    }
    this.scheduleReindex(page.id);
    return page;
  }

  async updatePage(id: string, patch: PagePatch): Promise<void> {
    const page = (await this.store.get("pages", id)) as PageMeta | undefined;
    if (!page) return;
    await this.store.put("pages", { ...page, ...patch, updatedAt: Date.now() });
    if (
      patch.title !== undefined ||
      patch.icon !== undefined ||
      patch.deletedAt !== undefined
    ) {
      this.scheduleReindex(id);
    }
  }

  async purgePage(id: string): Promise<void> {
    const tx = this.store.transaction(
      ["pages", "docs", "page_links", "databases", "row_values", "page_versions", "comment_threads", "comments"],
      "readwrite",
    );
    for (const storeName of ["comment_threads", "comments"] as const) {
      const store = tx.objectStore(storeName);
      const keys = (await store.index("by-page").getAllKeys(id)) as string[];
      for (const key of keys) void store.delete(key);
    }
    await tx.objectStore("pages").delete(id);
    await tx.objectStore("docs").delete(id);
    await tx.objectStore("databases").delete(id);
    await tx.objectStore("row_values").delete(id);
    const versionKeys = (await tx
      .objectStore("page_versions")
      .index("by-page")
      .getAllKeys(id)) as string[];
    for (const key of versionKeys) void tx.objectStore("page_versions").delete(key);
    const linkStore = tx.objectStore("page_links");
    for (const index of ["by-source", "by-target"] as const) {
      const keys = (await linkStore.index(index).getAllKeys(id)) as string[];
      for (const key of keys) void linkStore.delete(key);
    }
    await tx.done;
    await this.removeFromIndex(id);
  }

  async getPageDoc(pageId: string): Promise<PageDoc | null> {
    return ((await this.store.get("docs", pageId)) as PageDoc | undefined) ?? null;
  }

  async savePageDoc(doc: PageDoc): Promise<void> {
    await this.store.put("docs", doc);
    this.scheduleReindex(doc.pageId);
    await this.refreshLinks(doc.pageId, doc.content);
    await this.maybeSnapshot(doc.pageId, doc.content);
  }

  /* ---------- 版本历史 + 模板（M1c） ---------- */

  /** 正文字数（不含空白），快照节流与列表展示共用。 */
  private contentChars(content: unknown): number {
    let chars = 0;
    const walk = (node: unknown): void => {
      if (Array.isArray(node)) return node.forEach(walk);
      if (node && typeof node === "object") {
        const o = node as Record<string, unknown>;
        if (typeof o.text === "string") chars += o.text.replace(/\s/g, "").length;
        if (o.content) walk(o.content);
        if (o.rows) walk(o.rows);
        if (o.cells) walk(o.cells);
        if (o.children) walk(o.children);
      }
    };
    walk(content);
    return chars;
  }

  /**
   * 节流快照：距上一版 ≥5 分钟、或字数变化 ≥20% 且 ≥200 字才打一版，
   * 避免每次自动保存都堆版本；每页保留最近 50 版。
   */
  private async maybeSnapshot(pageId: string, content: unknown): Promise<void> {
    const versions = await this.listVersions(pageId);
    const latest = versions[0];
    const chars = this.contentChars(content);
    if (latest) {
      const aged = Date.now() - latest.createdAt >= 5 * 60 * 1000;
      const delta = Math.abs(chars - latest.chars);
      const bigChange = delta >= 200 && delta >= latest.chars * 0.2;
      if (!aged && !bigChange) return;
      if (chars === latest.chars && !aged) return;
    }
    await this.writeSnapshot(pageId, content, chars);
  }

  private async writeSnapshot(
    pageId: string,
    content: unknown,
    chars: number,
  ): Promise<PageVersionMeta> {
    const page = (await this.store.get("pages", pageId)) as
      | PageMeta
      | undefined;
    const version: PageVersion = {
      id: newId(),
      pageId,
      title: page?.title ?? "",
      chars,
      createdAt: Date.now(),
      content: structuredClone(content),
    };
    await this.store.put("page_versions", version);
    const all = await this.listVersions(pageId);
    for (const old of all.slice(50)) {
      await this.store.delete("page_versions", old.id);
    }
    const { content: _content, ...meta } = version;
    return meta;
  }

  async listVersions(pageId: string): Promise<PageVersionMeta[]> {
    const rows = (await this.store.getAllFromIndex(
      "page_versions",
      "by-page",
      pageId,
    )) as PageVersion[];
    return rows
      .sort((a, b) => b.createdAt - a.createdAt)
      .map(({ content: _content, ...meta }) => meta);
  }

  async getVersion(versionId: string): Promise<PageVersion | null> {
    return (
      ((await this.store.get("page_versions", versionId)) as
        | PageVersion
        | undefined) ?? null
    );
  }

  async createVersion(pageId: string): Promise<PageVersionMeta | null> {
    const doc = await this.getPageDoc(pageId);
    if (!doc) return null;
    return this.writeSnapshot(pageId, doc.content, this.contentChars(doc.content));
  }

  async listTemplates(): Promise<PageTemplate[]> {
    const rows = (await this.store.getAll("templates")) as PageTemplate[];
    return rows.sort((a, b) => b.createdAt - a.createdAt);
  }

  async saveTemplate(input: {
    name: string;
    icon: string | null;
    content: unknown;
  }): Promise<PageTemplate> {
    const template: PageTemplate = {
      id: newId(),
      name: input.name,
      icon: input.icon,
      content: structuredClone(input.content),
      createdAt: Date.now(),
    };
    await this.store.put("templates", template);
    return template;
  }

  async deleteTemplate(id: string): Promise<void> {
    await this.store.delete("templates", id);
  }

  /* ---------- 评论协作（P2b，单机本地） ---------- */

  async listComments(pageId: string): Promise<CommentThread[]> {
    const metas = (await this.store.getAllFromIndex(
      "comment_threads", "by-page", pageId,
    )) as Omit<CommentThread, "comments">[];
    const rows = (await this.store.getAllFromIndex(
      "comments", "by-page", pageId,
    )) as Comment[];
    const byThread = new Map<string, Comment[]>();
    for (const c of rows.filter((c) => c.deletedAt === null)
      .sort((a, b) => a.createdAt - b.createdAt)) {
      const arr = byThread.get(c.threadId) ?? [];
      arr.push({ ...c, mentions: c.mentions ?? [] });
      byThread.set(c.threadId, arr);
    }
    return metas
      .sort((a, b) => a.createdAt - b.createdAt)
      .map((m) => ({ ...m, comments: byThread.get(m.id) ?? [] }))
      .filter((t) => t.comments.length > 0);
  }

  async createComment(input: CreateCommentInput): Promise<CommentThread> {
    const now = Date.now();
    const thread: CommentThread = {
      id: newId(),
      pageId: input.pageId,
      blockId: input.blockId ?? null,
      blockQuote: input.blockQuote ?? null,
      resolved: false,
      resolvedBy: null,
      resolvedAt: null,
      createdAt: now,
      updatedAt: now,
      comments: [],
    };
    const comment: Comment = {
      id: newId(),
      threadId: thread.id,
      pageId: input.pageId,
      blockId: thread.blockId,
      authorId: input.authorId ?? null,
      authorName: input.authorName || "我",
      body: input.body,
      mentions: input.mentions ?? [],
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
    };
    const { comments: _c, ...meta } = thread;
    const tx = this.store.transaction(["comment_threads", "comments"], "readwrite");
    await tx.objectStore("comment_threads").put(meta);
    await tx.objectStore("comments").put(comment);
    await tx.done;
    return { ...thread, comments: [comment] };
  }

  async replyComment(_pageId: string, threadId: string, input: ReplyCommentInput): Promise<Comment> {
    const meta = (await this.store.get("comment_threads", threadId)) as
      | Omit<CommentThread, "comments"> | undefined;
    if (!meta) throw new Error("评论线程不存在");
    const now = Date.now();
    const comment: Comment = {
      id: newId(),
      threadId,
      pageId: meta.pageId,
      blockId: meta.blockId,
      authorId: input.authorId ?? null,
      authorName: input.authorName || "我",
      body: input.body,
      mentions: input.mentions ?? [],
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
    };
    const tx = this.store.transaction(["comment_threads", "comments"], "readwrite");
    await tx.objectStore("comments").put(comment);
    await tx.objectStore("comment_threads").put({
      ...meta, resolved: false, resolvedBy: null, resolvedAt: null, updatedAt: now,
    });
    await tx.done;
    return comment;
  }

  async resolveThread(_pageId: string, threadId: string, resolved: boolean): Promise<void> {
    const meta = (await this.store.get("comment_threads", threadId)) as
      | Omit<CommentThread, "comments"> | undefined;
    if (!meta) return;
    await this.store.put("comment_threads", {
      ...meta,
      resolved,
      resolvedBy: null,
      resolvedAt: resolved ? Date.now() : null,
      updatedAt: Date.now(),
    });
  }

  async deleteComment(_pageId: string, commentId: string): Promise<void> {
    const c = (await this.store.get("comments", commentId)) as Comment | undefined;
    if (!c) return;
    await this.store.put("comments", { ...c, deletedAt: Date.now(), updatedAt: Date.now() });
  }


  /* ---------- PDF 阅读批注（P3b） ---------- */

  async putAttachment(bytes: ArrayBuffer, mime: string): Promise<string> {
    const digest = await crypto.subtle.digest("SHA-256", bytes);
    const id = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
    const existing = await this.store.get("attachments", id);
    if (!existing) {
      await this.store.put("attachments", { id, mime, size: bytes.byteLength, bytes, createdAt: Date.now() });
    }
    return id;
  }

  async getAttachment(id: string): Promise<ArrayBuffer | null> {
    const rec = (await this.store.get("attachments", id)) as
      | { bytes: ArrayBuffer } | undefined;
    return rec?.bytes ?? null;
  }

  /** 联机镜像附件字节（解绑后 PDF 原文件不丢）；同 id 跳过。 */
  async mirrorAttachment(id: string, bytes: ArrayBuffer, mime: string): Promise<void> {
    const existing = await this.store.get("attachments", id);
    if (!existing) {
      await this.store.put("attachments", { id, mime, size: bytes.byteLength, bytes, createdAt: Date.now() });
    }
  }

  async listAnnotations(pageId: string): Promise<PdfAnnotation[]> {
    const rows = (await this.store.getAllFromIndex("pdf_annotations", "by-page", pageId)) as PdfAnnotation[];
    return rows.sort((a, b) => a.pdfPage - b.pdfPage || a.createdAt - b.createdAt);
  }

  async createAnnotation(input: CreateAnnotationInput): Promise<PdfAnnotation> {
    const now = Date.now();
    const ann: PdfAnnotation = {
      id: newId(), pageId: input.pageId, pdfPage: input.pdfPage,
      color: input.color, quote: input.quote, note: input.note ?? "",
      rects: input.rects, createdAt: now, updatedAt: now,
    };
    await this.store.put("pdf_annotations", ann);
    return ann;
  }

  async updateAnnotation(_pageId: string, id: string, patch: { color?: string; note?: string }): Promise<void> {
    const ann = (await this.store.get("pdf_annotations", id)) as PdfAnnotation | undefined;
    if (!ann) return;
    await this.store.put("pdf_annotations", {
      ...ann,
      ...(patch.color ? { color: patch.color as PdfAnnotation["color"] } : {}),
      ...(patch.note !== undefined ? { note: patch.note } : {}),
      updatedAt: Date.now(),
    });
  }

  async deleteAnnotation(_pageId: string, id: string): Promise<void> {
    await this.store.delete("pdf_annotations", id);
  }

  /** 联机镜像批注（整页覆盖，解绑不丢）。 */
  async mirrorAnnotations(pageId: string, anns: PdfAnnotation[]): Promise<void> {
    const tx = this.store.transaction("pdf_annotations", "readwrite");
    const store = tx.objectStore("pdf_annotations");
    const keys = await store.index("by-page").getAllKeys(pageId);
    for (const k of keys) void store.delete(k);
    for (const a of anns) void store.put(a);
    await tx.done;
  }

  /* ---------- 白板（P3c）：元素增量存储 ---------- */
  async listBoardElements(pageId: string, opts?: { offset?: number; limit?: number }): Promise<BoardElement[]> {
    const rows = (await this.store.getAllFromIndex("board_elements", "by-page", pageId)) as BoardElement[];
    rows.sort((a, b) => a.z - b.z || a.createdAt - b.createdAt);
    const off = opts?.offset ?? 0;
    return opts?.limit ? rows.slice(off, off + opts.limit) : rows.slice(off);
  }
  async upsertBoardElements(_pageId: string, elements: BoardElement[]): Promise<void> {
    const tx = this.store.transaction("board_elements", "readwrite");
    for (const el of elements) void tx.store.put(el);
    await tx.done;
  }
  async deleteBoardElements(_pageId: string, ids: string[]): Promise<void> {
    const tx = this.store.transaction("board_elements", "readwrite");
    for (const id of ids) void tx.store.delete(id);
    await tx.done;
  }
  /** 联机镜像白板元素（整页覆盖，解绑不丢）。 */
  async mirrorBoardElements(pageId: string, els: BoardElement[]): Promise<void> {
    const tx = this.store.transaction("board_elements", "readwrite");
    const store = tx.objectStore("board_elements");
    const keys = await store.index("by-page").getAllKeys(pageId);
    for (const k of keys) void store.delete(k);
    for (const el of els) void store.put(el);
    await tx.done;
  }

  /* ---------- 数据库（M1b） ---------- */

  async getDatabase(pageId: string): Promise<DatabaseData | null> {
    const def = (await this.store.get("databases", pageId)) as
      | DatabaseDef
      | undefined;
    if (!def) return null;
    const records = (await this.store.getAllFromIndex(
      "row_values",
      "by-database",
      pageId,
    )) as RowValuesRecord[];
    const rows: DatabaseData["rows"] = [];
    for (const rec of records) {
      const page = (await this.store.get("pages", rec.rowPageId)) as
        | PageMeta
        | undefined;
      if (!page || page.deletedAt !== null) continue;
      rows.push({
        page: normalizePage(page),
        values: rec.values ?? {},
        sortOrder: rec.sortOrder,
      });
    }
    rows.sort(
      (a, b) => a.sortOrder - b.sortOrder || a.page.createdAt - b.page.createdAt,
    );
    return { def, rows };
  }

  async saveDatabaseDef(def: DatabaseDef): Promise<void> {
    await this.store.put("databases", def);
  }

  async createRow(databaseId: string, title = ""): Promise<PageMeta> {
    const dbPage = (await this.store.get("pages", databaseId)) as
      | PageMeta
      | undefined;
    if (!dbPage) throw new Error("database page not found");
    const records = (await this.store.getAllFromIndex(
      "row_values",
      "by-database",
      databaseId,
    )) as RowValuesRecord[];
    const now = Date.now();
    const page: PageMeta = {
      id: newId(),
      workspaceId: dbPage.workspaceId,
      parentId: null,
      kind: "row",
      databaseId,
      title,
      icon: null,
      cover: null,
      tags: [],
      sourceUrl: null,
      snapshotAttachmentId: null,
      sortOrder: 0,
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
    };
    const tx = this.store.transaction(["pages", "row_values"], "readwrite");
    await tx.objectStore("pages").put(page);
    await tx.objectStore("row_values").put({
      rowPageId: page.id,
      databaseId,
      values: {},
      sortOrder: records.length
        ? Math.max(...records.map((r) => r.sortOrder)) + 1
        : 0,
    } satisfies RowValuesRecord);
    await tx.done;
    this.scheduleReindex(page.id);
    return page;
  }

  async updateRowValues(
    rowPageId: string,
    values: Record<string, CellValue>,
  ): Promise<void> {
    const rec = (await this.store.get("row_values", rowPageId)) as
      | RowValuesRecord
      | undefined;
    if (!rec) return;
    await this.store.put("row_values", { ...rec, values });
  }

  async reorderRows(
    databaseId: string,
    orderedRowIds: string[],
  ): Promise<void> {
    const tx = this.store.transaction("row_values", "readwrite");
    const store = tx.objectStore("row_values");
    for (let i = 0; i < orderedRowIds.length; i++) {
      const rec = (await store.get(orderedRowIds[i])) as
        | RowValuesRecord
        | undefined;
      if (rec && rec.databaseId === databaseId) {
        void store.put({ ...rec, sortOrder: i });
      }
    }
    await tx.done;
  }
}
