import { logDegraded } from "../errors";
import { getTrashRetentionDays } from "../trash";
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
} from "@migu/core";
import {
  INDEXER_VERSION,
  TERMS_LIST_TERM,
  bonusScore,
  bucketRecordTerm,
  decodeBucket,
  decodePostings,
  encodeBucket,
  encodePostings,
  indexTerms,
  makeSnippet,
  packInitials,
  packPostings,
  parseQuery,
  pinyinQueryTerms,
  postingShard,
  termBucket,
  titleHighlights,
  unpackInitials,
  type PageIndexRecord,
} from "../search/core";
import type { BuildChunkInput, BuildChunkOutput } from "../search/worker";
import { LINK_PLACEHOLDER, extractLinks } from "../links";
import {
  normalizeAttachmentRecord,
  type AttachmentRecord,
  type AttachmentRecordStore,
} from "../imghost/records";
import {
  applyDelta,
  blockChars,
  computeDelta,
  deltaTouchesLinks,
  gunzipJson,
  gzipJson,
  gzipSupported,
  type BlockDelta,
} from "./delta";
import {
  estimateRecordBytes,
  loadLocalStorageSettings,
  localVectorStats,
  withTimeout,
  type LocalStorageOps,
  type StorageCleanupOptions,
  type StorageCleanupResult,
  type StorageStats,
} from "./manage";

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

/** 内容里引用的附件 id（孤儿扫描免解压/免全扫用）。 */
export function attachmentRefsOf(content: unknown): string[] {
  const text = JSON.stringify(content ?? "");
  const ids = new Set<string>();
  for (const m of text.matchAll(/(?:\/api\/attachments\/|attachment:)([0-9a-fA-F-]{36,64})/g)) {
    ids.add(m[1]);
  }
  return [...ids];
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

/** 持久化形态：剥离 terms（靠标题+正文+拼音字段重算），
 * 正文首字母 5bit 打包（bodyInitialsPacked），省 IDB 体积。 */
interface PersistedIndexRecord extends Omit<PageIndexRecord, "terms" | "bodyInitials"> {
  bodyInitials?: string;
  bodyInitialsPacked?: Uint8Array;
}
function persisted(record: PageIndexRecord): PersistedIndexRecord {
  const { terms: _terms, bodyInitials, ...rest } = record;
  return { ...rest, bodyInitialsPacked: packInitials(bodyInitials) };
}
function revived(rec: PersistedIndexRecord): PageIndexRecord {
  const { bodyInitialsPacked, ...rest } = rec;
  return {
    ...rest,
    bodyInitials: bodyInitialsPacked
      ? unpackInitials(bodyInitialsPacked)
      : (rec.bodyInitials ?? ""),
  };
}

/** 旧记录的 term 分数表（增量 diff 用）：有 terms 直接用，否则按字段重算。 */
function recordTerms(record: PageIndexRecord): Record<string, number> {
  if (record.terms) return record.terms;
  return indexTerms(
    record.title,
    record.bodyText,
    record.titlePinyin,
    record.titleInitials,
    record.bodyInitials,
  );
}

/**
 * Web 预览存储实现：IndexedDB。
 * 注意（调研结论）：Tauri WebView 里 IndexedDB 有被 ITP 清的风险，
 * 桌面/移动端真源是 Rust 侧 SQLite（src-tauri/src/storage.rs），
 * 本实现只服务 Web 版与开发预览；接口语义两边一致。
 *
 * 搜索索引（v3 起）：
 * - search_terms：倒排索引 (term, shard) → 打包 postings blob
 *   （varint delta + 分值字节，shard = 页序号 >> 10，与服务端同格式；
 *   拼音 bigram 以 \u0002P 前缀并入同一倒排作候选生成）
 * - search_pages：单页索引记录（正文纯文本/拼音字段），供摘要、加分与增量删旧
 * - 全量建索引走 Web Worker 分片（1024 页/片）逐片落库，首片完成搜索
 *   即可用（结果随构建补全），进度经 xx-index-progress 事件上报；
 *   之后保存/改名/删除增量更新单页。
 */
const DB_NAME = "xingxing"; // 改名前库名，保留兼容旧数据
const DB_VERSION = 12;

interface TermRecord {
  term: string;
  shard: number;
  blob: Uint8Array;
}

/** docs 表记录：旧形态 content 内联；大页（≥200 顶层块）format=2 时
 *  正文拆到 doc_blocks 分段行（128 块一行，一块一行时 2 万块首次
 *  迁移 put 2 万行实测 22s，分段后 157 行），docs 只存顺序+元数据，
 *  增量保存只写含变更块的分段（性能优化二期 §1.1 期 B）。
 *  旧记录直读兼容；分段行 blockId="seg:<序号>"、blocks 为块数组。 */
interface DocRecord {
  pageId: string;
  content?: unknown;
  format?: 2;
  order?: string[];
  yjsState: string | null;
  updatedAt: number;
}
interface DocBlockRecord {
  pageId: string;
  blockId: string;
  block?: unknown;
  blocks?: unknown[];
}
const DOC_SEGMENT_BLOCKS = 128;
/** 分段签名（段内块 id 序列）：增量保存判哪些段要重写。 */
function segmentSigs(content: unknown): string[] {
  if (!Array.isArray(content)) return [];
  const sigs: string[] = [];
  for (let i = 0; i < content.length; i += DOC_SEGMENT_BLOCKS) {
    // FNV-1a 哈希段内 id 序列：拼大字符串在 2 万块时 GC 压力明显
    let h = 0x811c9dc5;
    const end = Math.min(i + DOC_SEGMENT_BLOCKS, content.length);
    for (let j = i; j < end; j++) {
      const id = (content[j] as { id?: string })?.id ?? "";
      for (let k = 0; k < id.length; k++) {
        h ^= id.charCodeAt(k);
        h = Math.imul(h, 0x01000193);
      }
      h ^= 0x2f;
      h = Math.imul(h, 0x01000193);
    }
    sigs.push(`${end - i}:${(h >>> 0).toString(36)}`);
  }
  return sigs;
}
/** doc_blocks 行组装正文（分段行与旧一块一行都认）。 */
function assembleDocBlocks(
  rows: DocBlockRecord[],
  order: string[],
): { content: unknown[]; missing: string[] } {
  const byId = new Map<string, unknown>();
  for (const r of rows) {
    if (Array.isArray(r.blocks)) {
      for (const b of r.blocks) {
        const id = (b as { id?: string })?.id;
        if (id) byId.set(id, b);
      }
    } else if (r.block !== undefined) {
      byId.set(r.blockId, r.block);
    }
  }
  const content: unknown[] = [];
  const missing: string[] = [];
  for (const id of order) {
    const b = byId.get(id);
    if (b === undefined) missing.push(id);
    else content.push(b);
  }
  return { content, missing };
}
/** page_versions 记录：旧形态 content 内联；新形态 gzip 全量或
 *  gzip 增量（baseVersionId 指向上一版，周期全量防链过长）。
 *  attachmentRefs 供孤儿扫描免解压判引用。 */
interface VersionRecord extends PageVersionMeta {
  content?: unknown;
  format?: "gzip-full" | "gzip-delta";
  baseVersionId?: string;
  gz?: Uint8Array;
  attachmentRefs?: string[];
}
const LARGE_DOC_BLOCKS = 200;
const VERSION_FULL_EVERY = 10;

export class IdbStorage implements Storage, LocalStorageOps, AttachmentRecordStore {
  private db: IDBPDatabase | null = null;
  private pageCache = new Map<string, PageIndexRecord>();
  private cacheByIdx = new Map<number, PageIndexRecord>();
  private nextIdx = 0;
  /** 首片索引就绪（搜索可达）；全量完成见 fullReady。 */
  private ready: Promise<void> = Promise.resolve();
  private fullReady: Promise<void> = Promise.resolve();
  private linksReady: Promise<void> = Promise.resolve();
  /** init 时读到的页面列表，供紧随其后的首次 listPages 复用（消费一次）。 */
  private initialPages: PageMeta[] | null = null;
  /** 热 term 的解包 postings 缓存；增量更新/构建时失效对应 term。 */
  private postingsCache = new Map<string, [number, number][]>();
  private termsListCache: string[] | null = null;
  private pendingIds = new Set<string>();
  /** 最近读/写的文档基线（增量 diff + 字数缓存）；上限 8 页防大页常驻多份。 */
  private docCache = new Map<string, {
    content: unknown; updatedAt: number; chars: number; format2: boolean;
    segSigs?: string[];
  }>();
  private statsCache: { workspaceId: string; stats: StorageStats; at: number } | null = null;
  /** 每页最新版元数据缓存（快照节流判定用，免保存时全量读版本行）。 */
  private latestVersionMeta = new Map<string, PageVersionMeta | null>();
  private statsInflight: Promise<StorageStats> | null = null;
  private flushTimer: number | null = null;
  private pendingWork = new Set<Promise<void>>();

  async init(): Promise<void> {
    this.db = await openDB(DB_NAME, DB_VERSION, {
      upgrade(db, oldVersion, _newVersion, transaction) {
        if (oldVersion < 1) {
          db.createObjectStore("workspaces", { keyPath: "id" });
          const pages = db.createObjectStore("pages", { keyPath: "id" });
          pages.createIndex("by-workspace", "workspaceId");
          db.createObjectStore("docs", { keyPath: "pageId" });
        }
        if (oldVersion < 2) {
          db.createObjectStore("search_pages", { keyPath: "pageId" });
          db.createObjectStore("search_meta", { keyPath: "key" });
        }
        if (oldVersion < 9) {
          // v3 索引：search_terms 改 (term, shard) 打包 blob，旧表整表丢弃
          // （INDEXER_VERSION 不符会触发全量重建，数据不丢在 docs/pages）。
          if (db.objectStoreNames.contains("search_terms")) {
            db.deleteObjectStore("search_terms");
          }
          db.createObjectStore("search_terms", { keyPath: ["term", "shard"] });
        }
        if (oldVersion < 4) {
          // 数据库（M1b）：定义（列/选项/视图状态）+ 行属性值
          db.createObjectStore("databases", { keyPath: "pageId" });
          const rowValues = db.createObjectStore("row_values", {
            keyPath: "rowPageId",
          });
          rowValues.createIndex("by-database", "databaseId");
          rowValues.createIndex("by-database-sort", ["databaseId", "sortOrder"]);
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
        if (oldVersion < 10) {
          // 存储管理（性能专项第2段C）：附件元数据独立成表，盘点/孤儿
          // 扫描只读 meta，不把附件字节整表克隆进内存；存量附件回填。
          db.createObjectStore("attachment_meta", { keyPath: "id" });
          if (db.objectStoreNames.contains("attachments")) {
            const metaStore = transaction.objectStore("attachment_meta");
            void (async () => {
              let cursor = await transaction.objectStore("attachments").openCursor();
              while (cursor) {
                const v = cursor.value as {
                  id: string; mime: string; size: number; createdAt: number;
                };
                await metaStore.put({
                  id: v.id, mime: v.mime, size: v.size, createdAt: v.createdAt ?? 0,
                });
                cursor = await cursor.continue();
              }
            })();
          }
        }
        if (oldVersion < 11) {
          // 大页分块存储（性能优化二期）：一块一行，增量保存只写变更块
          const docBlocks = db.createObjectStore("doc_blocks", {
            keyPath: ["pageId", "blockId"],
          });
          docBlocks.createIndex("by-page", "pageId");
        }
        if (oldVersion >= 4 && oldVersion < 12) {
          // 数据库窗口增量加载（性能三期 §1.3）：按 sortOrder 游标
          // 逐窗读行值，首窗不全量克隆 row_values
          transaction.objectStore("row_values")
            .createIndex("by-database-sort", ["databaseId", "sortOrder"]);
        }
        if (oldVersion < 3) {
          // 双链关系表：source 页正文引用 target 页（保存时提取维护）
          const links = db.createObjectStore("page_links", { keyPath: "id" });
          links.createIndex("by-source", "sourceId");
          links.createIndex("by-target", "targetId");
        }
      },
    });
    // 首屏关键路径只读 meta + 页面列表；search_pages 全量记录（正文纯文本）
    // 后台加载进缓存，不阻塞标题+页面树渲染。
    const [meta, linksMeta, pages, indexedCount] = await Promise.all([
      this.store.get("search_meta", "indexer") as Promise<
        { key: string; version: number } | undefined
      >,
      this.store.get("search_meta", "links") as Promise<
        { key: string; version: number } | undefined
      >,
      this.store.getAll("pages") as Promise<PageMeta[]>,
      this.store.count("search_pages") as Promise<number>,
    ]);
    this.initialPages = pages;
    const alive = pages.filter((p) => p.deletedAt === null);
    const needLinks = linksMeta?.version !== 1;
    // 记录数与存活页数差过大（整库导入/恢复/种子直灌）：逐页增量
    // reindex 是 N×词条数次 IDB 往返，必须走分片全量构建。
    const countDrift = Math.abs(indexedCount - alive.length);
    if (
      meta?.version !== INDEXER_VERSION ||
      countDrift > Math.max(64, alive.length * 0.1)
    ) {
      // 后台分片建索引：首片落库后搜索即可用，进度事件上报 UI。
      // 双链关系表缺失时同趟提取，不再单独全量读 docs。
      let firstChunk!: () => void;
      this.ready = new Promise<void>((r) => (firstChunk = r));
      this.fullReady = this.buildAll(alive, needLinks, firstChunk);
      if (needLinks) this.linksReady = this.fullReady;
    } else {
      this.ready = this.loadIndexCache(alive);
      this.fullReady = this.ready;
      if (needLinks) {
        // 旧库无关系表：索引就绪后分片提取（不与首屏抢 IO）
        this.linksReady = this.ready.then(() => this.rebuildAllLinks(alive));
      }
    }
  }

  /** 索引版本已是当前：后台把 search_pages 读进内存缓存，并对账增删
   * （崩溃/中断留下的少量不一致走增量，不再触发全量重建）。 */
  private async loadIndexCache(alive: PageMeta[]): Promise<void> {
    const records = (await this.store.getAll(
      "search_pages",
    )) as PersistedIndexRecord[];
    const aliveIds = new Set(alive.map((p) => p.id));
    for (const rec of records) {
      const r = revived(rec);
      if (!aliveIds.has(r.pageId)) {
        void this.removeFromIndex(r.pageId, r).catch(() => undefined);
        continue;
      }
      this.pageCache.set(r.pageId, r);
      if (r.idx !== undefined) {
        this.cacheByIdx.set(r.idx, r);
        this.nextIdx = Math.max(this.nextIdx, r.idx + 1);
      }
    }
    for (const p of alive) {
      if (!this.pageCache.has(p.id)) this.scheduleReindex(p.id);
    }
    await this.flushPending();
    this.reportIndexProgress(this.pageCache.size, alive.length, true);
  }

  private get store(): IDBPDatabase {
    if (!this.db) throw new Error("storage not initialized");
    return this.db;
  }

  /* ---------- 搜索索引维护 ---------- */

  private reportIndexProgress(indexed: number, total: number, done: boolean): void {
    const stats = {
      building: !done,
      indexedPages: indexed,
      totalPages: total,
      buildMs: done ? this.indexBuildMs : undefined,
      buildBreakdown: done ? this.indexBreakdown : undefined,
      termCount: done ? this.indexTermCount : undefined,
      workerCount: this.indexWorkerCount,
    };
    (window as unknown as { __xxSearchStats?: unknown }).__xxSearchStats = stats;
    window.dispatchEvent(
      new CustomEvent("xx-index-progress", { detail: stats }),
    );
  }
  private indexBuildMs = 0;
  private indexBreakdown: Record<string, number> | undefined;
  private indexTermCount = 0;

  /**
   * 全量建索引（性能优化二期 §2.1）：最近修改优先排序（首片=常用页，
   * 首搜先可用），按 shard 分片派给多 Worker 并行（N=min(核数-1,4)，
   * 低端/小库自适应降为 1），Worker 自读 docs、自写本 shard 的
   * search_pages/search_terms，主线程只更新缓存与进度。
   * 首片 128 页单独先行放行搜索；第二片补齐首个 shard（合并写）。
   * meta 版本最后写，中途关页下次启动整表重建，不留半成品冒充完成。
   * Worker 失败的分片降级主线程同分片重算落库。
   */
  private async buildAll(
    aliveInput: PageMeta[],
    includeLinks: boolean,
    onFirstChunk: () => void,
  ): Promise<void> {
    const started = performance.now();
    const CHUNK = 2048; // 两 shard 一片：事务数减半，桶编码在 Worker 内
    // 最近修改优先：idx 按此序分配，首 shard 即最近修改的 1024 页
    const alive = [...aliveInput].sort((a, b) => b.updatedAt - a.updatedAt);
    this.postingsCache.clear();
    this.termsListCache = null;
    this.pageCache.clear();
    this.cacheByIdx.clear();
    const clearStores = includeLinks
      ? ["search_terms", "search_pages", "page_links"]
      : ["search_terms", "search_pages"];
    // 索引可重建、meta 最后以默认耐久度写：构建事务用 relaxed
    // 免逐事务 fsync（崩溃至多整表重建，不丢正文数据）。
    const clearTx = this.store.transaction(clearStores, "readwrite", {
      durability: "relaxed",
    });
    for (const name of clearStores) {
      await clearTx.objectStore(name).clear();
    }
    await clearTx.done;
    this.reportIndexProgress(0, alive.length, false);
    if (alive.length === 0) onFirstChunk();

    // 首片 128 页先行放行搜索，次片补齐首 shard，其余按 shard 一片
    // （片再大则单次写事务太长，构建中搜索读 postings 被堵）
    const boundaries: [number, number][] = [];
    for (let start = 0; start < alive.length;) {
      const size = start === 0 ? 64 : start < CHUNK ? CHUNK - start : CHUNK;
      const end = Math.min(start + size, alive.length);
      boundaries.push([start, end]);
      start = end;
    }

    const cores = navigator.hardwareConcurrency || 2;
    // 空库不建 Worker：建了又立刻 terminate 会让 Worker 脚本
    // 请求悬挂（networkidle 永不达成，verify-m0 实锤）
    const workerCount = alive.length === 0
      ? 0
      : alive.length < 2048
        ? 1
        : Math.max(1, Math.min(cores - 1, 4));
    const workers: Worker[] = [];
    for (let i = 0; i < workerCount; i++) {
      try {
        workers.push(new Worker(new URL("../search/worker.ts", import.meta.url), {
          type: "module",
        }));
      } catch {
        break;
      }
    }
    this.indexWorkerCount = workers.length;

    let termCount = 0;
    let donePages = 0;
    const breakdown = { workerReadMs: 0, workerComputeMs: 0, applyMs: 0, firstChunkMs: 0 };
    const applyOutput = async (
      start: number,
      out: BuildChunkOutput,
    ): Promise<void> => {
      const tApply = performance.now();
      if (out.timing) {
        breakdown.workerReadMs += out.timing.readMs;
        breakdown.workerComputeMs += out.timing.computeMs;
      }
      if (!out.wroteDb) {
        // 主线程兜底产物：主线程落库（合并片 Map 去重，重复执行幂等）
        const tx = this.store.transaction(
          includeLinks
            ? ["search_pages", "search_terms", "page_links"]
            : ["search_pages", "search_terms"],
          "readwrite",
          { durability: "relaxed" },
        );
        const pageStore = tx.objectStore("search_pages");
        for (const r of out.records) void pageStore.put(persisted(r));
        const termStore = tx.objectStore("search_terms");
        await this.putPackedChunk(
          termStore as never, out, start % CHUNK !== 0,
        );
        if (includeLinks) {
          const linkStore = tx.objectStore("page_links");
          for (const l of out.links) void linkStore.put(l);
        }
        await tx.done;
      }
      for (const r of out.records) {
        this.pageCache.set(r.pageId, r);
        if (r.idx !== undefined) this.cacheByIdx.set(r.idx, r);
      }
      breakdown.applyMs += performance.now() - tApply;
      if (start === 0) breakdown.firstChunkMs = performance.now() - started;
      termCount += out.termCount;
      donePages += out.records.length;
      this.reportIndexProgress(donePages, alive.length, false);
      if (start === 0) onFirstChunk();
    };

    // 落库串行队列：Worker 算完即领下一片，计算与主线程落库重叠
    // （旧版 lane 等本片落库完才续派，Worker 空转）。在途落库
    // 上限 2 片控内存（单片 records+postings 数 MB）。
    let applyChain: Promise<void> = Promise.resolve();
    let applyError: unknown = null;
    const pendingApplies: Promise<void>[] = [];
    const enqueueApply = (start: number, out: BuildChunkOutput) => {
      const job = applyChain.then(() => applyOutput(start, out));
      applyChain = job.catch((e) => { applyError ??= e; });
      pendingApplies.push(job);
      void job.finally(() => {
        const at = pendingApplies.indexOf(job);
        if (at >= 0) pendingApplies.splice(at, 1);
      });
      return job;
    };

    const runChunk = async (
      worker: Worker | null,
      start: number,
      end: number,
    ): Promise<BuildChunkOutput> => {
      const slice = alive.slice(start, end);
      const input: BuildChunkInput = {
        pages: slice.map((p) => ({
          id: p.id, title: p.title, icon: p.icon, updatedAt: p.updatedAt,
        })),
        startIdx: start,
        includeLinks,
        mergeShard: start % CHUNK !== 0,
      };
      if (worker) {
        try {
          const out = await new Promise<BuildChunkOutput>((resolve, reject) => {
            worker.onmessage = (e) => {
              const data = e.data as BuildChunkOutput & { __error?: string };
              if (data.__error) reject(new Error(data.__error));
              else resolve(data);
            };
            worker.onerror = (e) => reject(new Error(e.message));
            worker.postMessage(input);
          });
          return out;
        } catch (e) {
          // Worker 中途失败：降级主线程同分片续建，不留半成品
          logDegraded("搜索索引 Worker 失败，降级主线程构建", e);
          const at = workers.indexOf(worker);
          if (at >= 0) workers.splice(at, 1);
          worker.terminate();
        }
      }
      const contents = await this.readContents(slice.map((p) => p.id));
      const docs: Record<string, unknown> = {};
      slice.forEach((p, i) => { docs[p.id] = contents[i] ?? null; });
      return this.buildChunkOnMainThread({ ...input, docs });
    };

    try {
      if (boundaries.length > 0) {
        // 首片单独先行：搜索尽快可用（最近修改的 64 页）
        const first = await runChunk(
          workers[0] ?? null, boundaries[0][0], boundaries[0][1],
        );
        await enqueueApply(boundaries[0][0], first);
        let next = 1;
        const lanes = Math.max(1, workers.length);
        await Promise.all(
          Array.from({ length: lanes }, async (_, lane) => {
            for (;;) {
              const i = next++;
              if (i >= boundaries.length) return;
              const out = await runChunk(
                workers[lane] ?? null, boundaries[i][0], boundaries[i][1],
              );
              enqueueApply(boundaries[i][0], out);
              if (pendingApplies.length >= 2) await pendingApplies[0];
              // 让出主线程一帧：缓存更新/进度不连占，首屏交互不被饿死
              await new Promise((r) => setTimeout(r, 0));
            }
          }),
        );
        await applyChain;
        if (applyError) throw applyError;
      }
    } finally {
      for (const w of workers) w.terminate();
    }
    await this.store.put("search_meta", {
      key: "indexer",
      version: INDEXER_VERSION,
    });
    if (includeLinks) {
      await this.store.put("search_meta", { key: "links", version: 1 });
    }
    this.nextIdx = alive.length;
    this.indexBuildMs = Math.round(performance.now() - started);
    this.indexBreakdown = Object.fromEntries(
      Object.entries(breakdown).map(([k, v]) => [k, Math.round(v)]),
    );
    this.indexTermCount = termCount;
    this.reportIndexProgress(alive.length, alive.length, true);
    onFirstChunk();
  }
  private indexWorkerCount = 0;

  /** Worker 不可用时主线程兜底（同分片协议，功能不降级，只慢）。 */
  private async buildChunkOnMainThread(
    input: BuildChunkInput,
  ): Promise<BuildChunkOutput> {
    const { buildPageIndex } = await import("../search/pinyin");
    const records: PageIndexRecord[] = [];
    const byTerm = new Map<string, [number, number][]>();
    const links: BuildChunkOutput["links"] = [];
    for (let i = 0; i < input.pages.length; i++) {
      const p = input.pages[i];
      // 主线程兜底必须让帧：整片同步算会冻住 UI 数十秒
      if (i > 0 && i % 32 === 0) {
        await new Promise((r) => setTimeout(r, 0));
      }
      const idx = input.startIdx + i;
      const record = buildPageIndex(p, input.docs?.[p.id] ?? null);
      record.idx = idx;
      for (const [term, score] of Object.entries(record.terms ?? {})) {
        const list = byTerm.get(term) ?? [];
        list.push([idx, score]);
        byTerm.set(term, list);
      }
      delete record.terms;
      records.push(record);
      if (input.includeLinks) {
        for (const link of extractLinks(input.docs?.[p.id] ?? null)) {
          links.push({
            id: `${p.id}->${link.targetId}->${link.context}`,
            sourceId: p.id,
            targetId: link.targetId,
            context: link.context,
          });
        }
      }
    }
    const entries: [string, number, number][] = [];
    for (const [term, list] of byTerm) {
      for (const [idx, score] of list) entries.push([term, idx, score]);
    }
    const packed = packPostings(entries);
    return {
      records,
      termCount: packed.termCount,
      wroteDb: false,
      buckets: packed.buckets,
      termsLists: packed.termsLists,
      links,
    };
  }

  /** 防抖收集待重索引页，250ms 后整批处理：批量删除/镜像时逐页
   * 摘 postings 是每页 ~700 次 IDB 操作，整批按 (shard, term)
   * 分组后每组 blob 只读改写一次。 */
  private pendingContents = new Map<string, unknown>();
  private scheduleReindex(pageId: string, content?: unknown): void {
    this.pendingIds.add(pageId);
    if (content !== undefined) this.pendingContents.set(pageId, content);
    if (this.flushTimer) window.clearTimeout(this.flushTimer);
    this.flushTimer = window.setTimeout(() => {
      this.flushTimer = null;
      void this.flushPending();
    }, 250);
  }

  private async flushPending(): Promise<void> {
    if (this.flushTimer) {
      window.clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    if (this.pendingIds.size) {
      const ids = [...this.pendingIds];
      this.pendingIds.clear();
      const work = this.batchReindex(ids).catch(
        (e) => logDegraded("搜索索引更新失败", e));
      this.pendingWork.add(work);
      void work.finally(() => this.pendingWork.delete(work));
    }
    await Promise.all([...this.pendingWork]);
  }

  private async batchReindex(ids: string[]): Promise<void> {
    const tx = this.store.transaction("pages", "readonly");
    const pages = (await Promise.all(
      ids.map((id) => tx.objectStore("pages").get(id)),
    )) as (PageMeta | undefined)[];
    await tx.done;
    const removed: string[] = [];
    const alive: string[] = [];
    ids.forEach((id, i) => {
      const page = pages[i];
      if (!page || page.deletedAt !== null) removed.push(id);
      else alive.push(id);
    });
    if (removed.length) await this.removeManyFromIndex(removed);
    for (const id of alive) {
      const content = this.pendingContents.get(id);
      this.pendingContents.delete(id);
      await this.reindexPage(id, content);
    }
    for (const id of removed) this.pendingContents.delete(id);
  }

  /** 批量摘除多页的 postings：按 (shard, term) 分组，每组 blob
   * 只读改写一次（单页 removeFromIndex 的批量版）。 */
  private async removeManyFromIndex(ids: string[]): Promise<void> {
    const byShard = new Map<number, Map<string, Set<number>>>();
    for (const id of ids) {
      const old = this.pageCache.get(id);
      if (old?.idx !== undefined) {
        const shard = postingShard(old.idx);
        let terms = byShard.get(shard);
        if (!terms) byShard.set(shard, (terms = new Map()));
        for (const term of Object.keys(recordTerms(old))) {
          let set = terms.get(term);
          if (!set) terms.set(term, (set = new Set()));
          set.add(old.idx);
        }
        this.cacheByIdx.delete(old.idx);
      }
      this.pageCache.delete(id);
    }
    const tx = this.store.transaction(
      ["search_terms", "search_pages"], "readwrite");
    const termStore = tx.objectStore("search_terms");
    for (const [shard, terms] of byShard) {
      // 先读相关桶算新 blob，再统一改桶（applyBucketChanges 内再读
      // 一次桶是同事务内重复读，量小换简单与一致）
      const buckets = [...new Set([...terms.keys()].map(termBucket))];
      const existing = (await Promise.all(
        buckets.map((b) => termStore.get([bucketRecordTerm(b), shard])),
      )) as (TermRecord | undefined)[];
      const bucketMaps = new Map<number, Map<string, Uint8Array>>();
      buckets.forEach((b, i) => bucketMaps.set(
        b, existing[i] ? decodeBucket(existing[i].blob) : new Map(),
      ));
      const changes = new Map<string, Uint8Array | null>();
      for (const [term, idxSet] of terms) {
        const blob = bucketMaps.get(termBucket(term))?.get(term);
        if (!blob) continue;
        const entries = new Map<number, number>(decodePostings(shard, blob));
        for (const idx of idxSet) entries.delete(idx);
        changes.set(term, entries.size === 0 ? null : encodePostings(shard, entries));
      }
      await this.applyBucketChanges(termStore as never, shard, changes);
    }
    for (const id of ids) void tx.objectStore("search_pages").delete(id);
    await tx.done;
  }

  /**
   * 把单页的 term 分数变化应用到打包 postings：只读改写本页 shard 的
   * blob（≤1024 条），不触碰其他 shard。changes: term → 新分数（null=移除）。
   */
  private async applyTermChanges(
    idx: number,
    changes: Map<string, number | null>,
    pageRecord: PageIndexRecord | null,
    pageId: string,
  ): Promise<void> {
    const shard = postingShard(idx);
    const tx = this.store.transaction(
      ["search_terms", "search_pages"],
      "readwrite",
    );
    const termStore = tx.objectStore("search_terms");
    const buckets = [...new Set([...changes.keys()].map(termBucket))];
    const existing = (await Promise.all(
      buckets.map((b) => termStore.get([bucketRecordTerm(b), shard])),
    )) as (TermRecord | undefined)[];
    const bucketMaps = new Map<number, Map<string, Uint8Array>>();
    buckets.forEach((b, i) => bucketMaps.set(
      b, existing[i] ? decodeBucket(existing[i].blob) : new Map(),
    ));
    const blobChanges = new Map<string, Uint8Array | null>();
    for (const [term, score] of changes) {
      const blob = bucketMaps.get(termBucket(term))?.get(term);
      const entries = new Map<number, number>(
        blob ? decodePostings(shard, blob) : [],
      );
      if (score === null || score === undefined) entries.delete(idx);
      else entries.set(idx, score);
      blobChanges.set(
        term, entries.size === 0 ? null : encodePostings(shard, entries),
      );
    }
    await this.applyBucketChanges(termStore as never, shard, blobChanges);
    if (pageRecord) {
      void tx.objectStore("search_pages").put(persisted(pageRecord));
    } else {
      void tx.objectStore("search_pages").delete(pageId);
    }
    await tx.done;
  }

  private async reindexPage(pageId: string, knownContent?: unknown): Promise<void> {
    const page = (await this.store.get("pages", pageId)) as
      | PageMeta
      | undefined;
    if (!page || page.deletedAt !== null) {
      await this.removeFromIndex(pageId);
      return;
    }
    const content = knownContent !== undefined
      ? knownContent
      : (await this.getPageDoc(pageId))?.content ?? null;
    // 拼音库懒加载：首屏主包不含 pinyin-pro，首次增量重索引时才载入
    const { buildPageIndex } = await import("../search/pinyin");
    const record = buildPageIndex(page, content);
    const old = this.pageCache.get(pageId);
    record.idx = old?.idx ?? this.nextIdx++;
    const oldTerms = old ? recordTerms(old) : {};
    const newTerms = record.terms ?? {};
    // 只写分数变化的 term：追加一段正文只动几十个 term，不重写全表
    const changes = new Map<string, number | null>();
    for (const t of Object.keys({ ...oldTerms, ...newTerms })) {
      if (oldTerms[t] !== newTerms[t]) {
        changes.set(t, newTerms[t] ?? null);
      }
    }
    await this.applyTermChanges(record.idx, changes, record, pageId);
    this.pageCache.set(pageId, record);
    this.cacheByIdx.set(record.idx, record);
  }

  private async removeFromIndex(
    pageId: string,
    known?: PageIndexRecord,
  ): Promise<void> {
    const old = known ?? this.pageCache.get(pageId);
    if (!old || old.idx === undefined) {
      // 无缓存记录（从未索引）：只清 search_pages 残留
      await this.store.delete("search_pages", pageId);
      this.pageCache.delete(pageId);
      return;
    }
    const changes = new Map<string, number | null>(
      Object.keys(recordTerms(old)).map((t) => [t, null] as [string, null]),
    );
    await this.applyTermChanges(old.idx, changes, null, pageId);
    this.pageCache.delete(pageId);
    this.cacheByIdx.delete(old.idx);
  }

  /* ---------- 双链关系维护 ---------- */

  private async rebuildAllLinks(alive: PageMeta[]): Promise<void> {
    const clearTx = this.store.transaction("page_links", "readwrite");
    await clearTx.objectStore("page_links").clear();
    await clearTx.done;
    // 分片读 docs（单事务批量 get），不全量克隆、不与首屏抢 IO
    for (let start = 0; start < alive.length; start += 512) {
      const slice = alive.slice(start, start + 512);
      const contents = await this.readContents(slice.map((p) => p.id));
      const tx = this.store.transaction("page_links", "readwrite");
      const store = tx.objectStore("page_links");
      slice.forEach((p, i) => {
        for (const link of extractLinks(contents[i] ?? null)) {
          void store.put({
            id: `${p.id}->${link.targetId}->${link.context}`,
            sourceId: p.id,
            targetId: link.targetId,
            context: link.context,
          } satisfies LinkRecord);
        }
      });
      await tx.done;
      await new Promise((r) => setTimeout(r, 0));
    }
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

  /** 取 term 的全部 postings（跨 shard 合并，热 term 走内存缓存）。 */

  /** 桶记录落库：Worker 已编码，主线程直接 put；merge 时（首片
   * 补齐 shard）与已有桶/词表合并。同一事务内 gets 后同步 puts。 */
  private async putPackedChunk(
    termStore: {
      get: (k: [string, number]) => Promise<unknown>;
      put: (v: TermRecord) => Promise<unknown>;
      delete: (k: [string, number]) => Promise<unknown>;
    },
    out: BuildChunkOutput,
    merge: boolean,
  ): Promise<void> {
    if (!merge) {
      for (const [term, shard, blob] of out.buckets) {
        void termStore.put({ term, shard, blob } satisfies TermRecord);
      }
      for (const [shard, blob] of out.termsLists) {
        void termStore.put({ term: TERMS_LIST_TERM, shard, blob } satisfies TermRecord);
      }
    } else {
      const existing = (await Promise.all([
        ...out.buckets.map(([term, shard]) => termStore.get([term, shard])),
        ...out.termsLists.map(([shard]) => termStore.get([TERMS_LIST_TERM, shard])),
      ])) as (TermRecord | undefined)[];
      out.buckets.forEach(([term, shard, blob], i) => {
        const prev = existing[i] ? decodeBucket(existing[i].blob) : new Map<string, Uint8Array>();
        for (const [t, b] of decodeBucket(blob)) {
          if (prev.has(t)) {
            const entries = new Map<number, number>(decodePostings(shard, prev.get(t)!));
            for (const [idx, score] of decodePostings(shard, b)) entries.set(idx, score);
            prev.set(t, encodePostings(shard, entries));
          } else prev.set(t, b);
        }
        void termStore.put({ term, shard, blob: encodeBucket(prev) } satisfies TermRecord);
      });
      out.termsLists.forEach(([shard, blob], j) => {
        const prevRec = existing[out.buckets.length + j];
        const prevTerms: string[] = prevRec
          ? (JSON.parse(new TextDecoder().decode(prevRec.blob)) as string[])
          : [];
        const all = new Set([
          ...prevTerms,
          ...(JSON.parse(new TextDecoder().decode(blob)) as string[]),
        ]);
        void termStore.put({
          term: TERMS_LIST_TERM, shard,
          blob: new TextEncoder().encode(JSON.stringify([...all])),
        } satisfies TermRecord);
      });
    }
    this.termsListCache = null;
  }

  /** 增量改桶：changes 按桶分组读改写；词表成员变化时同步更新。
   * changes: term → 新 postings blob（null=删 term）。 */
  private async applyBucketChanges(
    termStore: {
      get: (k: [string, number]) => Promise<unknown>;
      put: (v: TermRecord) => Promise<unknown>;
      delete: (k: [string, number]) => Promise<unknown>;
    },
    shard: number,
    changes: Map<string, Uint8Array | null>,
  ): Promise<void> {
    if (changes.size === 0) return;
    const byBucket = new Map<number, [string, Uint8Array | null][]>();
    for (const [term, blob] of changes) {
      const b = termBucket(term);
      let list = byBucket.get(b);
      if (!list) byBucket.set(b, (list = []));
      list.push([term, blob]);
      this.postingsCache.delete(term);
    }
    const buckets = [...byBucket.keys()];
    const existing = (await Promise.all([
      ...buckets.map((b) => termStore.get([bucketRecordTerm(b), shard])),
      termStore.get([TERMS_LIST_TERM, shard]),
    ])) as (TermRecord | undefined)[];
    const listRec = existing[buckets.length];
    const termSet = new Set<string>(
      listRec ? (JSON.parse(new TextDecoder().decode(listRec.blob)) as string[]) : [],
    );
    let listChanged = false;
    buckets.forEach((bucket, i) => {
      const map = existing[i] ? decodeBucket(existing[i].blob) : new Map<string, Uint8Array>();
      for (const [term, blob] of byBucket.get(bucket)!) {
        if (blob === null) {
          if (map.delete(term) && termSet.delete(term)) listChanged = true;
        } else {
          if (!map.has(term) && !termSet.has(term)) { termSet.add(term); listChanged = true; }
          map.set(term, blob);
        }
      }
      if (map.size === 0) void termStore.delete([bucketRecordTerm(bucket), shard]);
      else void termStore.put({
        term: bucketRecordTerm(bucket), shard, blob: encodeBucket(map),
      } satisfies TermRecord);
    });
    if (listChanged) {
      void termStore.put({
        term: TERMS_LIST_TERM, shard,
        blob: new TextEncoder().encode(JSON.stringify([...termSet])),
      } satisfies TermRecord);
      this.termsListCache = null;
    }
  }

  private async termPostings(term: string): Promise<[number, number][]> {
    const cached = this.postingsCache.get(term);
    if (cached) return cached;
    const key = bucketRecordTerm(termBucket(term));
    const range = IDBKeyRange.bound([key, 0], [key, Number.MAX_SAFE_INTEGER]);
    const recs = (await this.store.getAll(
      "search_terms",
      range,
    )) as TermRecord[];
    const out: [number, number][] = [];
    for (const rec of recs) {
      const blob = decodeBucket(rec.blob).get(term);
      if (blob) out.push(...decodePostings(rec.shard, blob));
    }
    if (this.postingsCache.size > 4000) this.postingsCache.clear();
    this.postingsCache.set(term, out);
    return out;
  }

  /** 全词表（拉丁前缀扫描枚举）：词表记录合并，内存缓存，
   * 词成员变化时失效（applyBucketChanges/全量构建）。 */
  private async allTerms(): Promise<string[]> {
    if (this.termsListCache) return this.termsListCache;
    const range = IDBKeyRange.bound(
      [TERMS_LIST_TERM, 0], [TERMS_LIST_TERM, Number.MAX_SAFE_INTEGER],
    );
    const recs = (await this.store.getAll(
      "search_terms", range,
    )) as TermRecord[];
    const set = new Set<string>();
    for (const rec of recs) {
      for (const t of JSON.parse(new TextDecoder().decode(rec.blob)) as string[]) {
        set.add(t);
      }
    }
    this.termsListCache = [...set];
    return this.termsListCache;
  }

  async searchPages(query: string, limit = 20): Promise<SearchHit[]> {
    // 只等首片索引/缓存加载，不等全量构建（构建中结果随片补全）
    await this.ready;
    await this.flushPending();
    const q = parseQuery(query);
    if (q.terms.length === 0 && !q.pinyin) return [];
    const scores = new Map<number, number>();
    const add = (idx: number, score: number) =>
      scores.set(idx, (scores.get(idx) ?? 0) + score);

    if (q.terms.length > 0) {
      const matchedTerms = new Map<number, number>();
      for (const term of q.terms) {
        for (const [idx, score] of await this.termPostings(term)) {
          add(idx, score);
          matchedTerms.set(idx, (matchedTerms.get(idx) ?? 0) + 1);
        }
      }
      // 全 term 命中加成（短语式查询排前）
      if (q.terms.length > 1) {
        for (const [idx, n] of matchedTerms) {
          if (n === q.terms.length) {
            scores.set(idx, (scores.get(idx) ?? 0) * 1.5);
          }
        }
      }
      // 拉丁前缀（英文词未打完也能搜）：词表枚举至多 60 个 term
      for (const prefix of q.prefixTerms) {
        const matched = (await this.allTerms())
          .filter((t) => t !== prefix && t.startsWith(prefix))
          .sort()
          .slice(0, 60);
        for (const term of matched) {
          for (const [idx, score] of await this.termPostings(term)) {
            add(idx, score * 0.6);
          }
        }
      }
    }

    // 拼音候选：查询 bigram 并入倒排生成候选，不再逐页扫拼音字段。
    // bigram 分值只作预排序权重（字段权重 50/45/6），不进最终分：
    // 最终分 = term 分 + bonusScore 精确子串加分，散列 bigram 命中
    // （子串不成立）bonus 为 0 会被过滤，不产生假阳性。
    const preScore = new Map<number, number>(scores);
    if (q.pinyin) {
      for (const term of pinyinQueryTerms(q.pinyin)) {
        for (const [idx, score] of await this.termPostings(term)) {
          if ((preScore.get(idx) ?? 0) < (scores.get(idx) ?? 0) + score) {
            preScore.set(idx, (scores.get(idx) ?? 0) + score);
          }
          if (!scores.has(idx)) scores.set(idx, 0);
        }
      }
    }

    // 候选集内打分：预分截断后只对前列候选算短语/拼音 bonus，
    // 禁止逐查询全扫全部记录（万页时旧路径 p50 约 92ms）。
    const cap = Math.max(limit * 20, 400);
    const candidates = [...preScore.entries()]
      .filter(([idx]) => this.cacheByIdx.has(idx))
      .sort((a, b) => b[1] - a[1])
      .slice(0, cap)
      .map(([idx]) => [idx, scores.get(idx) ?? 0] as [number, number]);
    const ranked = candidates
      .map(([idx, score]) => {
        const record = this.cacheByIdx.get(idx)!;
        return { record, score: score + bonusScore(record, q) };
      })
      .filter((r) => r.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);
    return ranked.map(({ record, score }) => {
      const { snippet, highlights } = makeSnippet(record.bodyText, q);
      return {
        pageId: record.pageId,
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
    await this.writeDoc({ ...doc, yjsState: null }, false);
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
    const { content, ...meta } = version;
    const record: VersionRecord = gzipSupported()
      ? { ...meta, format: "gzip-full", gz: await gzipJson(content ?? []),
          attachmentRefs: attachmentRefsOf(content) }
      : { ...meta, content };
    await this.store.put("page_versions", record);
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
    // init 已全量读过 pages：首次调用直接复用，省一趟 IDB 全表克隆
    if (this.initialPages) {
      const cached = this.initialPages;
      this.initialPages = null;
      return cached
        .filter((p) => p.workspaceId === workspaceId)
        .map(normalizePage);
    }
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
      ["pages", "docs", "doc_blocks", "page_links", "databases", "row_values", "page_versions", "comment_threads", "comments", "board_elements", "pdf_annotations"],
      "readwrite",
    );
    for (const storeName of ["comment_threads", "comments", "board_elements", "pdf_annotations"] as const) {
      const store = tx.objectStore(storeName);
      const keys = (await store.index("by-page").getAllKeys(id)) as string[];
      for (const key of keys) void store.delete(key);
    }
    const blockKeys = (await tx.objectStore("doc_blocks")
      .index("by-page").getAllKeys(id)) as [string, string][];
    for (const key of blockKeys) void tx.objectStore("doc_blocks").delete(key);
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
    this.docCache.delete(id);
    await this.removeFromIndex(id);
  }

  private cacheDoc(pageId: string, entry: {
    content: unknown; updatedAt: number; chars: number; format2: boolean;
    segSigs?: string[];
  }): void {
    this.docCache.delete(pageId);
    this.docCache.set(pageId, entry);
    while (this.docCache.size > 8) {
      const oldest = this.docCache.keys().next().value as string;
      this.docCache.delete(oldest);
    }
  }

  /** 批量读正文（旧内联直取，format=2 组装分块）；索引/双链重建共用。 */
  async readContents(pageIds: string[]): Promise<(unknown | null)[]> {
    const tx = this.store.transaction("docs", "readonly");
    const docStore = tx.objectStore("docs");
    const records = (await Promise.all(
      pageIds.map((id) => docStore.get(id)),
    )) as (DocRecord | undefined)[];
    await tx.done;
    const out: (unknown | null)[] = records.map((r) =>
      !r ? null : r.format === 2 ? undefined : (r.content ?? []));
    for (let i = 0; i < records.length; i++) {
      if (out[i] !== undefined) continue;
      const rec = records[i]!;
      const rows = (await this.store.getAllFromIndex(
        "doc_blocks", "by-page", rec.pageId,
      )) as DocBlockRecord[];
      out[i] = assembleDocBlocks(rows, rec.order ?? []).content;
    }
    return out;
  }

  async getPageDoc(pageId: string): Promise<PageDoc | null> {
    const rec = (await this.store.get("docs", pageId)) as DocRecord | undefined;
    if (!rec) return null;
    if (rec.format !== 2) {
      const doc: PageDoc = {
        pageId, content: rec.content ?? [], yjsState: rec.yjsState ?? null,
        updatedAt: rec.updatedAt,
      };
      this.cacheDoc(pageId, {
        content: doc.content, updatedAt: doc.updatedAt, chars: -1, format2: false,
      });
      return doc;
    }
    const rows = (await this.store.getAllFromIndex(
      "doc_blocks", "by-page", pageId,
    )) as DocBlockRecord[];
    const { content, missing } = assembleDocBlocks(rows, rec.order ?? []);
    if (missing.length) {
      // 同事务写入不应缺块；真缺了如实日志，不静默当无事
      logDegraded("大页分块缺失，组装时跳过",
        new Error(`${pageId} 缺 ${missing.length} 块`));
    }
    const doc: PageDoc = {
      pageId, content, yjsState: rec.yjsState ?? null, updatedAt: rec.updatedAt,
    };
    this.cacheDoc(pageId, {
      content, updatedAt: doc.updatedAt, chars: -1, format2: true,
      segSigs: segmentSigs(content),
    });
    return doc;
  }

  async savePageDoc(doc: PageDoc): Promise<void> {
    await this.writeDoc(doc, true);
  }

  /**
   * 写文档（保存/镜像共用）：大页增量只写变更块行 + 顺序元数据，
   * 单事务原子；失败不更新基线缓存，调用方重试仍按旧基线 diff，
   * 不丢数据。无基线/小页/结构异常走整页写（大页顺带迁移分块）。
   */
  private async writeDoc(doc: PageDoc, snapshot: boolean): Promise<void> {
    const base = this.docCache.get(doc.pageId);
    const delta: BlockDelta | null = base && base.format2 && base.segSigs
      && !doc.yjsState
      ? computeDelta(base.content, base.updatedAt, doc.content)
      : null;
    let chars = -1;
    if (delta && base) {
      const order = delta.order
        ?? (Array.isArray(base.content)
          ? (base.content as { id: string }[]).map((b) => b.id)
          : []);
      const tx = this.store.transaction(["docs", "doc_blocks"], "readwrite");
      const blockStore = tx.objectStore("doc_blocks");
      // 只重写签名变了或含变更块的分段；段数变少时删尾段
      const blocks = doc.content as unknown[];
      const sigs = segmentSigs(blocks);
      const changedIds = new Set(
        delta.upserts.map((b) => (b as { id: string }).id));
      for (let i = 0; i < sigs.length; i++) {
        const seg = blocks.slice(
          i * DOC_SEGMENT_BLOCKS, (i + 1) * DOC_SEGMENT_BLOCKS);
        const dirty = sigs[i] !== base.segSigs![i]
          || seg.some((b) => changedIds.has((b as { id: string }).id));
        if (dirty) {
          void blockStore.put({
            pageId: doc.pageId, blockId: `seg:${i}`, blocks: seg,
          } satisfies DocBlockRecord);
        }
      }
      for (let i = sigs.length; i < base.segSigs!.length; i++) {
        void blockStore.delete([doc.pageId, `seg:${i}`]);
      }
      void tx.objectStore("docs").put({
        pageId: doc.pageId, format: 2, order,
        yjsState: doc.yjsState ?? null, updatedAt: doc.updatedAt,
      } satisfies DocRecord);
      await tx.done;
      if (base.chars >= 0) {
        chars = base.chars;
        const baseById = new Map(
          (base.content as { id: string }[]).map((b) => [b.id, b]),
        );
        for (const b of delta.upserts) {
          const old = baseById.get((b as { id: string }).id);
          chars += blockChars(b) - (old ? blockChars(old) : 0);
        }
        for (const id of delta.deletes) {
          const old = baseById.get(id);
          if (old) chars -= blockChars(old);
        }
      }
      this.cacheDoc(doc.pageId, {
        content: doc.content, updatedAt: doc.updatedAt, chars, format2: true,
        segSigs: segmentSigs(doc.content),
      });
    } else {
      const blocks = Array.isArray(doc.content) ? doc.content : null;
      const ids = blocks?.map((b) => (b as { id?: unknown })?.id);
      const canSplit = !!blocks && blocks.length >= LARGE_DOC_BLOCKS
        && ids!.every((id) => typeof id === "string" && id)
        && new Set(ids).size === ids!.length;
      const tx = this.store.transaction(["docs", "doc_blocks"], "readwrite");
      const blockStore = tx.objectStore("doc_blocks");
      const staleKeys = (await blockStore.index("by-page")
        .getAllKeys(doc.pageId)) as [string, string][];
      if (canSplit) {
        const segCount = Math.ceil(blocks!.length / DOC_SEGMENT_BLOCKS);
        const keep = new Set(
          Array.from({ length: segCount }, (_, i) => `seg:${i}`));
        for (const key of staleKeys) {
          if (!keep.has(key[1])) void blockStore.delete(key);
        }
        for (let i = 0; i < segCount; i++) {
          void blockStore.put({
            pageId: doc.pageId, blockId: `seg:${i}`,
            blocks: blocks!.slice(
              i * DOC_SEGMENT_BLOCKS, (i + 1) * DOC_SEGMENT_BLOCKS),
          } satisfies DocBlockRecord);
        }
        void tx.objectStore("docs").put({
          pageId: doc.pageId, format: 2, order: ids as string[],
          yjsState: doc.yjsState ?? null, updatedAt: doc.updatedAt,
        } satisfies DocRecord);
      } else {
        for (const key of staleKeys) void blockStore.delete(key);
        void tx.objectStore("docs").put({
          pageId: doc.pageId, content: doc.content,
          yjsState: doc.yjsState ?? null, updatedAt: doc.updatedAt,
        } satisfies DocRecord);
      }
      await tx.done;
      this.cacheDoc(doc.pageId, {
        content: doc.content, updatedAt: doc.updatedAt, chars: -1,
        format2: canSplit,
        segSigs: canSplit ? segmentSigs(doc.content) : undefined,
      });
    }
    this.scheduleReindex(doc.pageId, doc.content);
    if (!delta || !base || deltaTouchesLinks(base.content, delta)) {
      await this.refreshLinks(doc.pageId, doc.content);
    }
    if (snapshot) {
      await this.maybeSnapshot(doc.pageId, doc.content, chars >= 0 ? chars : undefined);
    }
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
  private async maybeSnapshot(
    pageId: string, content: unknown, knownChars?: number,
  ): Promise<void> {
    let latest = this.latestVersionMeta.get(pageId);
    if (latest === undefined) {
      const versions = await this.listVersions(pageId);
      latest = versions[0] ?? null;
      this.latestVersionMeta.set(pageId, latest);
    }
    const chars = knownChars ?? this.contentChars(content);
    const cached = this.docCache.get(pageId);
    if (cached && cached.chars < 0) cached.chars = chars;
    if (latest) {
      const aged = Date.now() - latest.createdAt >= 5 * 60 * 1000;
      const delta = Math.abs(chars - latest.chars);
      const bigChange = delta >= 200 && delta >= latest.chars * 0.2;
      if (!aged && !bigChange) return;
      if (chars === latest.chars && !aged) return;
    }
    await this.writeSnapshot(pageId, content, chars);
  }

  private async versionRecords(pageId: string): Promise<VersionRecord[]> {
    const rows = (await this.store.getAllFromIndex(
      "page_versions", "by-page", pageId,
    )) as VersionRecord[];
    return rows.sort((a, b) => b.createdAt - a.createdAt);
  }

  /** 解析一版完整内容：旧内联直读；gzip 全量解压；gzip 增量沿
   *  baseVersionId 链回溯到全量再逐层 apply（链长有周期全量封顶，
   *  环/断链抛错，不拼残缺内容）。 */
  private async resolveVersionContent(
    record: VersionRecord,
    known?: Map<string, VersionRecord>,
  ): Promise<unknown> {
    if (!record.format) return record.content ?? [];
    if (!record.gz) throw new Error(`版本 ${record.id} 缺压缩数据`);
    if (record.format === "gzip-full") return gunzipJson(record.gz);
    const chain: BlockDelta[] = [await gunzipJson<BlockDelta>(record.gz)];
    let baseId = record.baseVersionId;
    const seen = new Set<string>([record.id]);
    for (let depth = 0; depth < 64; depth++) {
      if (!baseId) throw new Error(`版本 ${record.id} 增量链断裂`);
      if (seen.has(baseId)) throw new Error(`版本 ${record.id} 增量链成环`);
      seen.add(baseId);
      const base = known?.get(baseId)
        ?? ((await this.store.get("page_versions", baseId)) as VersionRecord | undefined);
      if (!base) throw new Error(`版本 ${record.id} 基线 ${baseId} 不存在`);
      if (!base.format) {
        let content: unknown = base.content ?? [];
        for (let i = chain.length - 1; i >= 0; i--) {
          content = applyDelta(content, chain[i]);
        }
        return content;
      }
      if (!base.gz) throw new Error(`版本 ${base.id} 缺压缩数据`);
      if (base.format === "gzip-full") {
        let content: unknown = await gunzipJson(base.gz);
        for (let i = chain.length - 1; i >= 0; i--) {
          content = applyDelta(content, chain[i]);
        }
        return content;
      }
      chain.push(await gunzipJson<BlockDelta>(base.gz));
      baseId = base.baseVersionId;
    }
    throw new Error(`版本 ${record.id} 增量链过长`);
  }

  private async writeSnapshot(
    pageId: string,
    content: unknown,
    chars: number,
  ): Promise<PageVersionMeta> {
    const page = (await this.store.get("pages", pageId)) as
      | PageMeta
      | undefined;
    const meta: PageVersionMeta = {
      id: newId(), pageId, title: page?.title ?? "", chars,
      createdAt: Date.now(),
    };
    const record: VersionRecord = { ...meta };
    if (gzipSupported()) {
      record.attachmentRefs = attachmentRefsOf(content);
      // 增量优先：与上一版 diff 小且链未满周期则只存 delta；
      // 解析上一版失败时退全量，不因压缩链问题丢快照。
      let storedDelta = false;
      try {
        const records = await this.versionRecords(pageId);
        const latest = records[0];
        if (latest) {
          let chainLen = 0;
          let cur: VersionRecord | undefined = latest;
          const byId = new Map(records.map((r) => [r.id, r]));
          while (cur?.format === "gzip-delta" && chainLen <= VERSION_FULL_EVERY) {
            chainLen += 1;
            cur = cur.baseVersionId ? byId.get(cur.baseVersionId) : undefined;
          }
          if (chainLen < VERSION_FULL_EVERY - 1) {
            const latestContent = await this.resolveVersionContent(latest, byId);
            const delta = computeDelta(latestContent, latest.createdAt, content);
            if (delta) {
              record.format = "gzip-delta";
              record.baseVersionId = latest.id;
              record.gz = await gzipJson(delta);
              storedDelta = true;
            }
          }
        }
      } catch (e) {
        logDegraded("版本增量快照失败，退 gzip 全量", e);
      }
      if (!storedDelta) {
        record.format = "gzip-full";
        record.gz = await gzipJson(content ?? []);
      }
    } else {
      record.content = structuredClone(content);
    }
    await this.store.put("page_versions", record);
    this.latestVersionMeta.set(pageId, meta);
    await this.pruneVersions(pageId);
    return meta;
  }

  /** 保留最近 50 版：删旧版前把依赖它的保留版物化为 gzip 全量，
   *  增量链不因修剪断裂。 */
  private async pruneVersions(pageId: string): Promise<void> {
    const records = await this.versionRecords(pageId);
    if (records.length <= 50) return;
    const keep = records.slice(0, 50);
    const drop = records.slice(50);
    const dropIds = new Set(drop.map((r) => r.id));
    const byId = new Map(records.map((r) => [r.id, r]));
    for (const r of keep) {
      if (r.format !== "gzip-delta") continue;
      // 链上任一环将被删 → 物化
      let cur: VersionRecord | undefined = r;
      let needs = false;
      const seen = new Set<string>();
      while (cur?.format === "gzip-delta" && cur.baseVersionId && !seen.has(cur.id)) {
        seen.add(cur.id);
        if (dropIds.has(cur.baseVersionId)) { needs = true; break; }
        cur = byId.get(cur.baseVersionId);
      }
      if (!needs) continue;
      const content = await this.resolveVersionContent(r, byId);
      const materialized: VersionRecord = {
        id: r.id, pageId: r.pageId, title: r.title, chars: r.chars,
        createdAt: r.createdAt, attachmentRefs: r.attachmentRefs,
        ...(gzipSupported()
          ? { format: "gzip-full" as const, gz: await gzipJson(content ?? []) }
          : { content }),
      };
      await this.store.put("page_versions", materialized);
    }
    for (const old of drop) {
      await this.store.delete("page_versions", old.id);
    }
  }

  async listVersions(pageId: string): Promise<PageVersionMeta[]> {
    const rows = await this.versionRecords(pageId);
    return rows.map((r) => ({
      id: r.id, pageId: r.pageId, title: r.title, chars: r.chars,
      createdAt: r.createdAt,
    }));
  }

  async getVersion(versionId: string): Promise<PageVersion | null> {
    const record = (await this.store.get(
      "page_versions", versionId,
    )) as VersionRecord | undefined;
    if (!record) return null;
    const content = await this.resolveVersionContent(record);
    return {
      id: record.id, pageId: record.pageId, title: record.title,
      chars: record.chars, createdAt: record.createdAt, content,
    };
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
    await this.putAttachmentBytes(id, bytes, mime);
    return id;
  }

  async getAttachment(id: string): Promise<ArrayBuffer | null> {
    const rec = (await this.store.get("attachments", id)) as
      | { bytes: ArrayBuffer } | undefined;
    return rec?.bytes ?? null;
  }

  /** 联机镜像附件字节（解绑后 PDF 原文件不丢）；同 id 跳过。 */
  async mirrorAttachment(id: string, bytes: ArrayBuffer, mime: string): Promise<void> {
    const existing = await this.getAttachmentRecord(id);
    if (!existing || !existing.hasLocalBytes) {
      await this.putAttachmentBytes(id, bytes, mime);
    }
  }

  /* ---------- 附件记录（图床二期）：attachment_meta 扩展后端字段，
     旧记录缺字段按 local 归一（normalizeAttachmentRecord）。 ---------- */

  async getAttachmentRecord(id: string): Promise<AttachmentRecord | null> {
    const raw = (await this.store.get("attachment_meta", id)) as
      | (Partial<AttachmentRecord> & { id: string })
      | undefined;
    return raw ? normalizeAttachmentRecord(raw) : null;
  }

  async listAttachmentRecords(): Promise<AttachmentRecord[]> {
    const rows = (await this.store.getAll("attachment_meta")) as
      (Partial<AttachmentRecord> & { id: string })[];
    return rows.map(normalizeAttachmentRecord);
  }

  async putAttachmentRecord(record: AttachmentRecord): Promise<void> {
    await this.store.put("attachment_meta", { ...record });
  }

  /** 写本机字节副本并标 hasLocalBytes；后端字段保留（双写/缓存回填）。 */
  async putAttachmentBytes(
    id: string,
    bytes: ArrayBuffer,
    mime: string,
  ): Promise<void> {
    const existing = await this.getAttachmentRecord(id);
    const createdAt = existing?.createdAt ?? Date.now();
    const tx = this.store.transaction(
      ["attachments", "attachment_meta"],
      "readwrite",
    );
    void tx.objectStore("attachments").put({
      id, mime, size: bytes.byteLength, bytes, createdAt,
    });
    void tx.objectStore("attachment_meta").put(
      normalizeAttachmentRecord({
        ...(existing ?? { id }),
        id,
        mime: existing?.mime ?? mime,
        size: existing?.size ?? bytes.byteLength,
        createdAt,
        hasLocalBytes: true,
      }),
    );
    await tx.done;
  }

  /** 删本机字节副本（清缓存）；记录保留，hasLocalBytes 置 false。 */
  async deleteAttachmentBytes(id: string): Promise<void> {
    const existing = await this.getAttachmentRecord(id);
    const tx = this.store.transaction(
      ["attachments", "attachment_meta"],
      "readwrite",
    );
    void tx.objectStore("attachments").delete(id);
    if (existing) {
      void tx.objectStore("attachment_meta").put({
        ...existing,
        hasLocalBytes: false,
      });
    }
    await tx.done;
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
    return this.getDatabaseWindowed(pageId, () => {});
  }

  async getDatabaseWindowed(
    pageId: string,
    onWindow: (data: DatabaseData, loaded: number, total: number | null) => void,
  ): Promise<DatabaseData | null> {
    const def = (await this.store.get("databases", pageId)) as
      | DatabaseDef
      | undefined;
    if (!def) return null;
    // 首窗 500 行先回调渲染，后台逐窗补齐：复合索引游标按
    // sortOrder 逐窗读（不全量克隆 row_values），行页同事务
    // 批量取。删除行在窗内过滤，最终序与全量版一致。
    const total = await this.store.countFromIndex(
      "row_values", "by-database", pageId,
    );
    const rows: DatabaseData["rows"] = [];
    const WINDOW = 500;
    const tx = this.store.transaction(["row_values", "pages"], "readonly");
    const range = IDBKeyRange.bound(
      [pageId, -Number.MAX_VALUE], [pageId, Number.MAX_VALUE],
    );
    let cursor = await tx.objectStore("row_values")
      .index("by-database-sort").openCursor(range);
    if (!cursor) {
      onWindow({ def, rows: [] }, 0, 0);
      return { def, rows };
    }
    while (cursor) {
      const slice: RowValuesRecord[] = [];
      while (cursor && slice.length < WINDOW) {
        slice.push(cursor.value as RowValuesRecord);
        cursor = await cursor.continue();
      }
      const pageStore = tx.objectStore("pages");
      const pages = (await Promise.all(
        slice.map((rec) => pageStore.get(rec.rowPageId)),
      )) as (PageMeta | undefined)[];
      slice.forEach((rec, i) => {
        const page = pages[i];
        if (!page || page.deletedAt !== null) return;
        rows.push({
          page: normalizePage(page),
          values: rec.values ?? {},
          sortOrder: rec.sortOrder,
        });
      });
      rows.sort(
        (a, b) => a.sortOrder - b.sortOrder || a.page.createdAt - b.page.createdAt,
      );
      onWindow({ def, rows: [...rows] }, rows.length, total);
    }
    await tx.done;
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
  /* ---------- 存储管理（性能专项第2段C，单机 IDB 估算口径） ---------- */

  /** 被引用的附件 id：页面字段直引 + 正文/版本/模板/白板/行值 JSON 里
   * 出现的 attachment:<id>、/api/attachments/<id> 与裸 sha256 id。
   * 回收站页面同样算引用，彻底删除后才变孤儿。 */
  private referencedAttachmentIds(
    pages: PageMeta[],
    texts: string[],
  ): Set<string> {
    const ids = new Set<string>();
    for (const p of pages) {
      if (p.cover?.startsWith("attachment:")) ids.add(p.cover.slice("attachment:".length));
      if (p.snapshotAttachmentId) ids.add(p.snapshotAttachmentId);
      if (p.pdfAttachmentId) ids.add(p.pdfAttachmentId);
    }
    const re = /(?:\/api\/attachments\/|attachment:)([0-9a-fA-F-]{36,64})/g;
    for (const t of texts) {
      for (const m of t.matchAll(re)) ids.add(m[1]);
    }
    return ids;
  }

  private async attachmentInventoryLocal(preloaded?: {
    pages: PageMeta[];
    docs: DocRecord[];
    docBlocks?: DocBlockRecord[];
    versions: VersionRecord[];
    templates: PageTemplate[];
    board: BoardElement[];
    rowValues: RowValuesRecord[];
  }) {
    const [pages, docs, docBlocks, versions, templates, board, rowValues, attachments] =
      await Promise.all([
        preloaded?.pages ?? (this.store.getAll("pages") as Promise<PageMeta[]>),
        preloaded?.docs ?? (this.store.getAll("docs") as Promise<DocRecord[]>),
        preloaded?.docBlocks ??
          (this.store.getAll("doc_blocks") as Promise<DocBlockRecord[]>),
        preloaded?.versions ??
          (this.store.getAll("page_versions") as Promise<VersionRecord[]>),
        preloaded?.templates ??
          (this.store.getAll("templates") as Promise<PageTemplate[]>),
        preloaded?.board ??
          (this.store.getAll("board_elements") as Promise<BoardElement[]>),
        preloaded?.rowValues ??
          (this.store.getAll("row_values") as Promise<RowValuesRecord[]>),
        this.store.getAll("attachment_meta") as Promise<
          (Partial<AttachmentRecord> & { id: string })[]
        >,
      ]);
    const texts = [
      // format=2 大页正文在 doc_blocks，docs 记录无 content——两处都扫，
      // 漏扫会把被引用附件误判孤儿（清理即丢数据）
      ...docs.map((d) => JSON.stringify(d.content ?? "")),
      ...docBlocks.map((b) => JSON.stringify(b.blocks ?? b.block ?? "")),
      // 压缩版本用落库时提取的 attachmentRefs，免解压全扫；
      // 旧内联版本照旧扫 content
      ...versions.map((v) => v.attachmentRefs
        ? v.attachmentRefs.map((id) => `attachment:${id}`).join(" ")
        : JSON.stringify(v.content ?? "")),
      ...templates.map((t) => JSON.stringify(t.content ?? "")),
      ...board.map((b) => JSON.stringify(b)),
      ...rowValues.map((r) => JSON.stringify(r.values ?? {})),
    ];
    const referenced = this.referencedAttachmentIds(pages, texts);
    const snapshotIds = new Set(
      pages.map((p) => p.snapshotAttachmentId).filter(Boolean) as string[],
    );
    const inv = {
      snapshots: { count: 0, bytes: 0 },
      referenced: { count: 0, bytes: 0 },
      orphans: { count: 0, bytes: 0, oldestAt: null as number | null },
      orphanRows: [] as { id: string; size: number; createdAt: number }[],
    };
    for (const raw of attachments) {
      const a = normalizeAttachmentRecord(raw);
      // 纯外置附件本机无字节，不占本机空间；双写/缓存副本才计数
      const size = a.hasLocalBytes ? a.size : 0;
      if (snapshotIds.has(a.id)) {
        inv.snapshots.count += 1;
        inv.snapshots.bytes += size;
      } else if (referenced.has(a.id)) {
        inv.referenced.count += 1;
        inv.referenced.bytes += size;
      } else {
        inv.orphans.count += 1;
        inv.orphans.bytes += size;
        inv.orphans.oldestAt = inv.orphans.oldestAt === null
          ? a.createdAt
          : Math.min(inv.orphans.oldestAt, a.createdAt);
        inv.orphanRows.push({ id: a.id, size, createdAt: a.createdAt ?? 0 });
      }
    }
    return inv;
  }


  /** 批量彻底删除页面（存储清理用）：逐页 purgePage 会对每页的
   * ~700 个 term 逐条读改写 postings，500 页即 35 万次 IDB 操作；
   * 这里按 (shard, term) 分组，每组 blob 只读改写一次，主表删除
   * 合并进单个事务。 */
  private async purgePagesBulk(ids: string[]): Promise<void> {
    if (!ids.length) return;
    await this.removeManyFromIndex(ids);

    const tx = this.store.transaction(
      ["pages", "docs", "doc_blocks", "page_links", "databases", "row_values",
        "page_versions", "comment_threads", "comments",
        "board_elements", "pdf_annotations"],
      "readwrite",
    );
    for (const id of ids) {
      void tx.objectStore("pages").delete(id);
      void tx.objectStore("docs").delete(id);
      void tx.objectStore("databases").delete(id);
      void tx.objectStore("row_values").delete(id);
    }
    for (const storeName of
      ["comment_threads", "comments", "board_elements", "pdf_annotations",
        "page_versions", "doc_blocks"] as const) {
      const store = tx.objectStore(storeName);
      const keyLists = await Promise.all(
        ids.map((id) => store.index("by-page").getAllKeys(id)),
      );
      for (const keys of keyLists) {
        for (const key of keys) void store.delete(key as never);
      }
    }
    const linkStore = tx.objectStore("page_links");
    for (const index of ["by-source", "by-target"] as const) {
      const keyLists = await Promise.all(
        ids.map((id) => linkStore.index(index).getAllKeys(id)),
      );
      for (const keys of keyLists) {
        for (const key of keys) void linkStore.delete(key as string);
      }
    }
    await tx.done;
    for (const id of ids) this.docCache.delete(id);
  }

  /**
   * 存储盘点（孤儿扫描后台化，性能优化二期 §3.3）：全量扫描与附件量/
   * 正文量成正比，面板不该等它。有缓存先回缓存（标 statsAt/statsStale），
   * 后台刷新；force（清理后/手动刷新）才同步等真值。缓存持久化到
   * localStorage，冷开面板也即时出数（时间戳明示，不冒充实时）。
   */
  async storageStats(
    workspaceId: string,
    opts?: { force?: boolean },
  ): Promise<StorageStats> {
    if (!opts?.force) {
      const cached = this.readStatsCache(workspaceId);
      if (cached) {
        if (Date.now() - cached.at > 60_000) {
          void this.refreshStats(workspaceId).catch(
            (e) => logDegraded("存储盘点后台刷新失败", e));
        }
        return { ...cached.stats, statsAt: cached.at, statsStale: Date.now() - cached.at > 60_000 };
      }
    }
    return this.refreshStats(workspaceId);
  }

  private readStatsCache(workspaceId: string) {
    if (this.statsCache?.workspaceId === workspaceId) return this.statsCache;
    try {
      const raw = localStorage.getItem("xx-storage-stats-cache");
      if (!raw) return null;
      const parsed = JSON.parse(raw) as {
        workspaceId: string; stats: StorageStats; at: number;
      };
      if (parsed.workspaceId !== workspaceId || !parsed.stats) return null;
      this.statsCache = parsed;
      return parsed;
    } catch {
      return null;
    }
  }

  private refreshStats(workspaceId: string): Promise<StorageStats> {
    if (this.statsInflight) return this.statsInflight;
    const work = this.computeStorageStats(workspaceId).then((stats) => {
      const at = Date.now();
      this.statsCache = { workspaceId, stats, at };
      try {
        localStorage.setItem("xx-storage-stats-cache",
          JSON.stringify(this.statsCache));
      } catch { /* 配额满则只留内存缓存 */ }
      return { ...stats, statsAt: at, statsStale: false };
    });
    this.statsInflight = work;
    void work.catch(() => undefined).finally(() => {
      if (this.statsInflight === work) this.statsInflight = null;
    });
    return work;
  }

  private async computeStorageStats(workspaceId: string): Promise<StorageStats> {
    const getAll = <T,>(name: string) => this.store.getAll(name) as Promise<T[]>;
    const [pages, docs, docBlocks, versions, searchTerms, searchPages, comments, threads,
      rowValues, databases, templates, board, annotations, links, vectors,
      estimate] = await Promise.all([
      getAll<PageMeta>("pages"),
      getAll<DocRecord>("docs"),
      getAll<DocBlockRecord>("doc_blocks"),
      getAll<VersionRecord>("page_versions"),
      getAll<TermRecord>("search_terms"),
      getAll<PersistedIndexRecord>("search_pages"),
      getAll<Comment>("comments"),
      getAll<unknown>("comment_threads"),
      getAll<RowValuesRecord>("row_values"),
      getAll<DatabaseDef>("databases"),
      getAll<PageTemplate>("templates"),
      getAll<BoardElement>("board_elements"),
      getAll<PdfAnnotation>("pdf_annotations"),
      getAll<LinkRecord>("page_links"),
      localVectorStats(),
      withTimeout(
        navigator.storage?.estimate?.().catch(() => null) ?? Promise.resolve(null),
        2000,
        "读取浏览器存储估算",
      ).catch(() => null),
    ]);
    const inv = await this.attachmentInventoryLocal({
      pages, docs, docBlocks, versions, templates, board, rowValues,
    });
    const wsPages = pages.filter((p) => p.workspaceId === workspaceId);
    const aliveIds = new Set(wsPages.filter((p) => p.deletedAt === null).map((p) => p.id));
    const trashPages = wsPages.filter((p) => p.deletedAt !== null);
    const trashIds = new Set(trashPages.map((p) => p.id));
    let docsBytes = 0;
    let trashBytes = 0;
    let yjsBytes = 0;
    let yjsCount = 0;
    for (const d of docs) {
      const yjs = d.yjsState ? estimateRecordBytes(d.yjsState) : 0;
      if (yjs) { yjsBytes += yjs; yjsCount += 1; }
      const bytes = Math.max(0, estimateRecordBytes(d) - yjs);
      if (aliveIds.has(d.pageId)) docsBytes += bytes;
      else if (trashIds.has(d.pageId)) trashBytes += bytes;
    }
    for (const b of docBlocks) {
      const bytes = estimateRecordBytes(b);
      if (aliveIds.has(b.pageId)) docsBytes += bytes;
      else if (trashIds.has(b.pageId)) trashBytes += bytes;
    }
    const sum = (rows: unknown[]) =>
      rows.reduce((a: number, r: unknown) => a + estimateRecordBytes(r), 0);
    const categories = [
      { key: "docs", label: "页面正文", count: aliveIds.size, bytes: docsBytes },
      { key: "trash", label: "回收站", count: trashPages.length, bytes: trashBytes },
      { key: "versions", label: "版本历史", count: versions.length, bytes: sum(versions) },
      { key: "snapshots", label: "剪藏快照", count: inv.snapshots.count, bytes: inv.snapshots.bytes },
      { key: "attachments", label: "附件（被引用）", count: inv.referenced.count, bytes: inv.referenced.bytes },
      { key: "orphans", label: "孤儿附件", count: inv.orphans.count, bytes: inv.orphans.bytes },
      {
        key: "searchIndex", label: "搜索索引",
        count: searchPages.length, bytes: sum(searchTerms) + sum(searchPages),
      },
      { key: "embeddings", label: "向量索引", count: vectors.count, bytes: vectors.bytes },
      { key: "comments", label: "评论", count: comments.length, bytes: sum(comments) + sum(threads) },
      { key: "yjs", label: "Yjs 同步状态", count: yjsCount, bytes: yjsBytes },
      {
        key: "databases", label: "数据库行",
        count: rowValues.length, bytes: sum(rowValues) + sum(databases),
      },
      {
        key: "other", label: "模板/白板/批注/双链", count: 0,
        bytes: sum(templates) + sum(board) + sum(annotations) + sum(links),
      },
    ];
    return {
      mode: "local",
      totalBytes: categories.reduce((s, c) => s + c.bytes, 0),
      categories,
      trashOldestAt: trashPages.length
        ? Math.min(...trashPages.map((p) => p.deletedAt ?? Infinity))
        : null,
      orphans: inv.orphans,
      settings: loadLocalStorageSettings(),
      trashRetentionDays: getTrashRetentionDays(),
      estimateUsage: estimate?.usage ?? null,
      estimateQuota: estimate?.quota ?? null,
      persisted: await navigator.storage?.persisted?.().catch(() => null) ?? null,
    };
  }

  async storageCleanup(
    workspaceId: string,
    opts: StorageCleanupOptions,
  ): Promise<{ result: StorageCleanupResult; storage: StorageStats }> {
    const result: StorageCleanupResult = {};
    const dayMs = 24 * 3600 * 1000;
    // 顺序同服务端：过期快照 → 回收站 → 孤儿，同轮回收新产生的无引用附件
    if (opts.expiredSnapshots) {
      const cutoff = Date.now() - Math.max(0, opts.snapshotMaxAgeDays ?? 90) * dayMs;
      const pages = await this.listPages(workspaceId);
      let count = 0;
      let bytes = 0;
      for (const p of pages) {
        if (!p.snapshotAttachmentId) continue;
        const att = (await this.store.get("attachment_meta", p.snapshotAttachmentId)) as
          | { size: number; createdAt: number }
          | undefined;
        // 单机快照附件可能不在本地库（联机镜像未拉）：无记录按页面创建时间判
        const createdAt = att?.createdAt ?? p.createdAt;
        if (createdAt <= cutoff) {
          await this.updatePage(p.id, { snapshotAttachmentId: null });
          count += 1;
          bytes += att?.size ?? 0;
        }
      }
      result.snapshots = { pages: count, bytes };
    }
    if (opts.trash) {
      const cutoff = opts.trashMaxAgeDays == null
        ? null
        : Date.now() - opts.trashMaxAgeDays * dayMs;
      let purged = 0;
      let bytes = 0;
      let skipped = 0;
      for (let pass = 0; pass < 20; pass++) {
        const pages = await this.listPages(workspaceId);
        const alive = new Set(pages.filter((p) => p.deletedAt === null).map((p) => p.id));
        const hasAliveChild = (id: string) =>
          pages.some((p) => (p.parentId === id || p.databaseId === id) && alive.has(p.id));
        const targets = pages.filter(
          (p) => p.deletedAt !== null && (cutoff === null || p.deletedAt <= cutoff),
        );
        const purgeable = targets.filter((p) => !hasAliveChild(p.id));
        skipped = targets.length - purgeable.length;
        if (!purgeable.length) break;
        const docTx = this.store.transaction("docs", "readonly");
        const docs = (await Promise.all(
          purgeable.map((p) => docTx.objectStore("docs").get(p.id)),
        )) as (PageDoc | undefined)[];
        await docTx.done;
        for (const doc of docs) if (doc) bytes += estimateRecordBytes(doc);
        await this.purgePagesBulk(purgeable.map((p) => p.id));
        purged += purgeable.length;
        if (!skipped) break;
      }
      result.trash = { pages: purged, bytes, skipped };
    }
    if (opts.orphanAttachments) {
      const graceMs = Math.max(0, opts.orphanGraceHours ?? 24) * 3600 * 1000;
      const inv = await this.attachmentInventoryLocal();
      const cutoff = Date.now() - graceMs;
      const targets = inv.orphanRows.filter((r) => r.createdAt <= cutoff);
      const delTx = this.store.transaction(
        ["attachments", "attachment_meta"], "readwrite");
      for (const t of targets) {
        void delTx.objectStore("attachments").delete(t.id);
        void delTx.objectStore("attachment_meta").delete(t.id);
      }
      await delTx.done;
      result.orphans = {
        count: targets.length,
        bytes: targets.reduce((s, t) => s + t.size, 0),
        keptInGrace: inv.orphanRows.length - targets.length,
      };
    }
    return { result, storage: await this.storageStats(workspaceId, { force: true }) };
  }

  /** 全量重建本地搜索索引（分片 Worker，同启动冷构建路径）。 */
  async rebuildSearchIndex(workspaceId: string): Promise<{ pages: number; ms: number }> {
    const pages = await this.listPages(workspaceId);
    const alive = pages.filter((p) => p.deletedAt === null);
    let firstChunk!: () => void;
    this.ready = new Promise<void>((r) => (firstChunk = r));
    this.fullReady = this.buildAll(alive, false, firstChunk);
    await this.fullReady;
    return { pages: alive.length, ms: this.indexBuildMs };
  }

}
