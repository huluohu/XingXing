import { openDB, type IDBPDatabase } from "idb";
import {
  newId,
  type CreatePageInput,
  type PageDoc,
  type PageMeta,
  type PagePatch,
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
const DB_VERSION = 2;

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
    return all[0] ?? null;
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
    return (await this.store.getAllFromIndex(
      "pages",
      "by-workspace",
      workspaceId,
    )) as PageMeta[];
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
      title: input.title ?? "",
      icon: null,
      sortOrder: siblings.length
        ? Math.max(...siblings.map((p) => p.sortOrder)) + 1
        : 0,
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
    };
    await this.store.put("pages", page);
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
    const tx = this.store.transaction(["pages", "docs"], "readwrite");
    await tx.objectStore("pages").delete(id);
    await tx.objectStore("docs").delete(id);
    await tx.done;
    await this.removeFromIndex(id);
  }

  async getPageDoc(pageId: string): Promise<PageDoc | null> {
    return ((await this.store.get("docs", pageId)) as PageDoc | undefined) ?? null;
  }

  async savePageDoc(doc: PageDoc): Promise<void> {
    await this.store.put("docs", doc);
    this.scheduleReindex(doc.pageId);
  }
}
