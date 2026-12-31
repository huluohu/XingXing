// 建索引 Worker：分片全量分词+拼音在后台线程算，不阻塞 UI。
// 主线程逐片（1024 页，与 postings shard 对齐）发 pages+docs，
// 本 Worker 回单页索引记录（剥离 terms）+ 打包 postings blob
// （[term, shard, Uint8Array]，transfer 零拷贝）+ 可选双链关系。
// 逐片落库后搜索即可用已索引部分，不必等全量完成。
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
  docs: Record<string, unknown>;
  startIdx: number;
  includeLinks: boolean;
}

export interface BuildChunkOutput {
  records: PageIndexRecord[];
  postings: [string, number, Uint8Array][];
  links: { id: string; sourceId: string; targetId: string; context: string }[];
}

self.onmessage = (e: MessageEvent<BuildChunkInput>) => {
  const { pages, docs, startIdx, includeLinks } = e.data;
  const records: PageIndexRecord[] = [];
  const byTermShard = new Map<string, Map<number, [number, number][]>>();
  const links: BuildChunkOutput["links"] = [];
  pages.forEach((p, i) => {
    const idx = startIdx + i;
    const record = buildPageIndex(p, docs[p.id] ?? null);
    record.idx = idx;
    for (const [term, score] of Object.entries(record.terms ?? {})) {
      let shards = byTermShard.get(term);
      if (!shards) {
        shards = new Map();
        byTermShard.set(term, shards);
      }
      const shard = postingShard(idx);
      let list = shards.get(shard);
      if (!list) {
        list = [];
        shards.set(shard, list);
      }
      list.push([idx, score]);
    }
    delete record.terms;
    records.push(record);
    if (includeLinks) {
      for (const link of extractLinks(docs[p.id] ?? null)) {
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
  const out: BuildChunkOutput = { records, postings, links };
  (self as unknown as Worker).postMessage(out, {
    transfer: postings.map(([, , blob]) => blob.buffer as ArrayBuffer),
  });
};
