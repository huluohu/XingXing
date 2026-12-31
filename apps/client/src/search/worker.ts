// 建索引 Worker（性能优化二期 §2.1 多 Worker 并行）：
// 主线程按 shard（1024 页）分片派给 N 个 Worker；每个 Worker 自己
// 从 IndexedDB 读本片 docs（省主线程读+结构化克隆整片正文）、
// 并行分词+拼音，回传索引记录与 postings（blob 转移）由主线程
// 顺序落库——多 Worker 并发写 IDB 会被事务串行化反拖慢（实测）。
// Worker 失败时主线程同分片兜底重算。
import {
  encodePostings,
  postingShard,
  type PageIndexRecord,
} from "./core";
import { buildPageIndex } from "./pinyin";
import { extractLinks } from "../links";
import type { PageMeta } from "@xingxing/core";

export interface BuildChunkInput {
  pages: Pick<PageMeta, "id" | "title" | "icon" | "updatedAt">[];
  /** 主线程兜底时传入的正文；Worker 路径不传，自己读 IDB。 */
  docs?: Record<string, unknown>;
  startIdx: number;
  includeLinks: boolean;
  /** 本片续写已有 shard（首片 128 页后的补齐片）：postings 需合并。 */
  mergeShard?: boolean;
}

export interface BuildChunkOutput {
  records: PageIndexRecord[];
  /** 主线程兜底路径才回 postings/links 由主线程落库；Worker 路径已落库。 */
  postings: [string, number, Uint8Array][];
  links: { id: string; sourceId: string; targetId: string; context: string }[];
  termCount: number;
  wroteDb: boolean;
}

interface DocRecordLike {
  pageId: string;
  content?: unknown;
  format?: number;
  order?: string[];
}

function idbRequest<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function openDb(): Promise<IDBDatabase> {
  return idbRequest(indexedDB.open("xingxing"));
}

/** Worker 自读本片正文：旧内联直取，format=2 大页组装分块。 */
async function readDocs(
  db: IDBDatabase,
  pageIds: string[],
): Promise<Map<string, unknown>> {
  const tx = db.transaction("docs", "readonly");
  const store = tx.objectStore("docs");
  const records = await Promise.all(
    pageIds.map((id) => idbRequest(store.get(id)) as Promise<DocRecordLike | undefined>),
  );
  const out = new Map<string, unknown>();
  for (let i = 0; i < pageIds.length; i++) {
    const rec = records[i];
    if (!rec) {
      out.set(pageIds[i], null);
    } else if (rec.format !== 2) {
      out.set(pageIds[i], rec.content ?? []);
    } else {
      const rows = await idbRequest(
        db.transaction("doc_blocks", "readonly")
          .objectStore("doc_blocks").index("by-page").getAll(rec.pageId),
      ) as { blockId: string; block?: unknown; blocks?: unknown[] }[];
      const byId = new Map<string, unknown>();
      for (const r of rows) {
        if (Array.isArray(r.blocks)) {
          for (const b of r.blocks) {
            const id = (b as { id?: string })?.id;
            if (id) byId.set(id, b);
          }
        } else if (r.block !== undefined) byId.set(r.blockId, r.block);
      }
      out.set(
        pageIds[i],
        (rec.order ?? []).map((id) => byId.get(id)).filter((b) => b !== undefined),
      );
    }
  }
  return out;
}

self.onmessage = async (e: MessageEvent<BuildChunkInput>) => {
  const input = e.data;
  try {
    const db = await openDb();
    try {
      const docs = await readDocs(db, input.pages.map((p) => p.id));
      const records: PageIndexRecord[] = [];
      const byTermShard = new Map<string, Map<number, [number, number][]>>();
      const links: BuildChunkOutput["links"] = [];
      input.pages.forEach((p, i) => {
        const idx = input.startIdx + i;
        const content = docs.get(p.id) ?? null;
        const record = buildPageIndex(p, content);
        record.idx = idx;
        for (const [term, score] of Object.entries(record.terms ?? {})) {
          let shards = byTermShard.get(term);
          if (!shards) byTermShard.set(term, (shards = new Map()));
          const shard = postingShard(idx);
          let list = shards.get(shard);
          if (!list) shards.set(shard, (list = []));
          list.push([idx, score]);
        }
        delete record.terms;
        records.push(record);
        if (input.includeLinks) {
          for (const link of extractLinks(content)) {
            links.push({
              id: `${p.id}->${link.targetId}->${link.context}`,
              sourceId: p.id,
              targetId: link.targetId,
              context: link.context,
            });
          }
        }
      });
      const postings: BuildChunkOutput["postings"] = [];
      for (const [term, shards] of byTermShard) {
        for (const [shard, entries] of shards) {
          postings.push([term, shard, encodePostings(shard, entries)]);
        }
      }
      // 不在 Worker 里写 IDB：多 Worker 并发写同一 store 的事务被
      // IndexedDB 串行化且互相堵（实测全量 108–166s 反慢于单 Worker），
      // 改为回传 postings（blob 可转移）由主线程顺序落库，Worker 只
      // 并行做分词/拼音计算，计算与主线程落库重叠。
      const out: BuildChunkOutput = {
        records, postings, links,
        termCount: byTermShard.size, wroteDb: false,
      };
      (self as unknown as Worker).postMessage(
        out, postings.map(([, , blob]) => blob.buffer as ArrayBuffer));
    } finally {
      db.close();
    }
  } catch (err) {
    // 报错回主线程：同分片主线程兜底重算（不留半成品冒充完成）
    (self as unknown as Worker).postMessage({
      __error: err instanceof Error ? err.message : String(err),
    });
  }
};
