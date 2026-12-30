// 首次建索引 Worker：全量分词+拼音在后台线程算，不阻塞 UI。
// 输入全部页面元数据与文档，输出单页索引记录 + 聚合倒排 postings。
import { buildPageIndex, type PageIndexRecord } from "./core";
import type { PageMeta } from "@xingxing/core";

interface BuildInput {
  pages: Pick<PageMeta, "id" | "title" | "icon" | "updatedAt">[];
  docs: Record<string, unknown>;
}

self.onmessage = (e: MessageEvent<BuildInput>) => {
  const { pages, docs } = e.data;
  const records: PageIndexRecord[] = pages.map((p) =>
    buildPageIndex(p, docs[p.id] ?? null),
  );
  const terms = new Map<string, Record<string, number>>();
  records.forEach((record, idx) => {
    record.idx = idx;
    for (const [term, score] of Object.entries(record.terms ?? {})) {
      let postings = terms.get(term);
      if (!postings) {
        postings = {};
        terms.set(term, postings);
      }
      postings[String(idx)] = score;
    }
  });
  (self as unknown as Worker).postMessage({
    records,
    terms: [...terms.entries()],
  });
};
