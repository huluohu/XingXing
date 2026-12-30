// 知识库问答（RAG，P2c）：页面分块 → 嵌入 → 向量检索 → 带引用回答。
// 红线：
// - 嵌入请求由浏览器直连用户配置的接口（BYOK/Ollama），页面文本只发往该接口；
// - 单机：向量与块文本存本机独立 IndexedDB（xingxing-rag），不出设备；
// - 联机：向量与块文本同步到用户自己的服务端（embeddings API），检索走服务端；
// - 未配置嵌入模型时降级关键词检索（storage.searchPages），面板明示模式；
// - AI 关闭或未配置嵌入时，保存钩子直接跳过，不打扰编辑。
import { openDB, type IDBPDatabase } from "idb";
import type { PageMeta, Storage } from "@xingxing/core";
import { extractText } from "../search/core";
import {
  isEmbeddingConfigured,
  loadAiConfig,
  resolveEmbeddingEndpoint,
  type AiConfig,
} from "./config";
import type { ApiStorage } from "../storage/api";

export interface RagHit {
  pageId: string;
  title: string;
  icon: string | null;
  chunkText: string;
  score: number;
}

export interface RagIndexStatus {
  pages: number;
  chunks: number;
  model: string | null;
  /** linked=服务端向量库，local=本机向量库。 */
  where: "local" | "linked";
}

const CHUNK_SIZE = 600;
const CHUNK_OVERLAP = 80;
const EMBED_BATCH = 32;

/** cyrb53：增量索引的内容指纹（标题+正文+模型），变化才重嵌。 */
export function hashText(s: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < s.length; i++) {
    const ch = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 =
    Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^
    Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 =
    Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^
    Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (
    (h2 >>> 0).toString(16).padStart(8, "0") +
    (h1 >>> 0).toString(16).padStart(8, "0")
  );
}

/**
 * 页面文本分块：按段落累积到约 600 字、块间重叠 80 字，
 * 每块带《标题》前缀（嵌入与引用都带上下文）。空页返回 []。
 */
export function chunkPageText(title: string, body: string): string[] {
  const clean = body.replace(/\r\n/g, "\n").trim();
  const prefix = title.trim() ? `《${title.trim()}》\n` : "";
  if (!clean) return prefix ? [prefix.trim()] : [];
  const paras = clean.split(/\n+/).map((p) => p.trim()).filter(Boolean);
  const chunks: string[] = [];
  let cur = "";
  const push = () => {
    if (cur.trim()) chunks.push(prefix + cur.trim());
    cur = "";
  };
  for (const para of paras) {
    if (para.length > CHUNK_SIZE) {
      push();
      for (let i = 0; i < para.length; i += CHUNK_SIZE - CHUNK_OVERLAP) {
        chunks.push(prefix + para.slice(i, i + CHUNK_SIZE));
      }
      continue;
    }
    if (cur && cur.length + para.length + 1 > CHUNK_SIZE) {
      const tail = cur.slice(-CHUNK_OVERLAP);
      push();
      cur = tail;
    }
    cur = cur ? `${cur}\n${para}` : para;
  }
  push();
  return chunks;
}

/** 余弦 TopK（纯函数，验收脚本量测 1000 块查询耗时用）。 */
export function cosineTopK<T extends { vector: number[] }>(
  chunks: T[],
  query: number[],
  k: number,
): { chunk: T; score: number }[] {
  let qNorm = 0;
  for (const n of query) qNorm += n * n;
  qNorm = Math.sqrt(qNorm);
  if (qNorm === 0) return [];
  const scored: { chunk: T; score: number }[] = [];
  for (const chunk of chunks) {
    const vec = chunk.vector;
    if (vec.length !== query.length) continue;
    let dot = 0;
    let norm = 0;
    for (let i = 0; i < vec.length; i++) {
      dot += vec[i] * query[i];
      norm += vec[i] * vec[i];
    }
    if (norm === 0) continue;
    scored.push({ chunk, score: dot / (Math.sqrt(norm) * qNorm) });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, k);
}

/* ---------- 嵌入请求（OpenAI 兼容 /embeddings，含 Ollama /v1） ---------- */

export class RagError extends Error {}

export async function embedTexts(
  cfg: AiConfig,
  texts: string[],
  signal?: AbortSignal,
): Promise<number[][]> {
  const ep = resolveEmbeddingEndpoint(cfg);
  if (!ep) throw new RagError("还没有配置嵌入模型。");
  const out: number[][] = [];
  for (let i = 0; i < texts.length; i += EMBED_BATCH) {
    const batch = texts.slice(i, i + EMBED_BATCH);
    let resp: Response;
    try {
      resp = await fetch(ep.url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${ep.apiKey}`,
        },
        body: JSON.stringify({ model: ep.model, input: batch }),
        signal,
      });
    } catch (e) {
      if ((e as Error)?.name === "AbortError") throw e;
      throw new RagError(
        `嵌入请求连接失败：无法访问 ${ep.host}。请检查接口地址与网络，` +
          `或该接口未开放浏览器跨域（CORS）访问。`,
      );
    }
    if (!resp.ok) {
      const detail = await resp.text().catch(() => "");
      let msg = detail.slice(0, 200);
      try {
        const j = JSON.parse(detail) as {
          error?: { message?: string } | string;
        };
        msg =
          typeof j.error === "string"
            ? j.error
            : (j.error?.message ?? msg);
      } catch {
        /* 非 JSON 错误体用原文截断 */
      }
      throw new RagError(
        `嵌入请求失败（HTTP ${resp.status}）${msg ? `：${msg}` : ""}，` +
          `请检查嵌入模型名与接口是否支持 /embeddings。`,
      );
    }
    const json = (await resp.json().catch(() => null)) as {
      data?: { index?: number; embedding?: number[] }[];
    } | null;
    const rows = [...(json?.data ?? [])].sort(
      (a, b) => (a.index ?? 0) - (b.index ?? 0),
    );
    if (rows.length !== batch.length || rows.some((r) => !r.embedding?.length)) {
      throw new RagError(
        `${ep.host} 的嵌入响应格式不对（期望 ${batch.length} 条向量），请检查嵌入模型。`,
      );
    }
    for (const r of rows) out.push(r.embedding as number[]);
  }
  return out;
}

/* ---------- 本机向量库（独立 IndexedDB，不动主库版本） ---------- */

interface ChunkRecord {
  id: string;
  pageId: string;
  chunkIndex: number;
  chunkText: string;
  vector: number[];
  model: string;
  updatedAt: number;
}
interface PageIndexMeta {
  pageId: string;
  hash: string;
  model: string;
  chunkCount: number;
  title: string;
  icon: string | null;
  updatedAt: number;
}

let dbPromise: Promise<IDBPDatabase> | null = null;
function ragDb(): Promise<IDBPDatabase> {
  dbPromise ??= openDB("xingxing-rag", 1, {
    upgrade(db) {
      const chunks = db.createObjectStore("chunks", { keyPath: "id" });
      chunks.createIndex("by-page", "pageId");
      db.createObjectStore("page_meta", { keyPath: "pageId" });
    },
  });
  return dbPromise;
}

async function localMeta(pageId: string): Promise<PageIndexMeta | undefined> {
  const db = await ragDb();
  return (await db.get("page_meta", pageId)) as PageIndexMeta | undefined;
}

async function localReplacePage(
  meta: PageIndexMeta,
  chunks: { text: string; vector: number[] }[],
): Promise<void> {
  const db = await ragDb();
  const tx = db.transaction(["chunks", "page_meta"], "readwrite");
  const oldKeys = await tx
    .objectStore("chunks")
    .index("by-page")
    .getAllKeys(meta.pageId);
  for (const k of oldKeys) await tx.objectStore("chunks").delete(k);
  for (let i = 0; i < chunks.length; i++) {
    await tx.objectStore("chunks").put({
      id: `${meta.pageId}#${i}`,
      pageId: meta.pageId,
      chunkIndex: i,
      chunkText: chunks[i].text,
      vector: chunks[i].vector,
      model: meta.model,
      updatedAt: meta.updatedAt,
    } satisfies ChunkRecord);
  }
  await tx.objectStore("page_meta").put(meta);
  await tx.done;
}

async function localRemovePage(pageId: string): Promise<void> {
  const db = await ragDb();
  const tx = db.transaction(["chunks", "page_meta"], "readwrite");
  const keys = await tx
    .objectStore("chunks")
    .index("by-page")
    .getAllKeys(pageId);
  for (const k of keys) await tx.objectStore("chunks").delete(k);
  await tx.objectStore("page_meta").delete(pageId);
  await tx.done;
}

/* ---------- 索引（单页增量 / 全量重建） ---------- */

export interface RagTarget {
  /** 联机时传 ApiStorage：向量同步服务端；单机为 null 走本机库。 */
  api: ApiStorage | null;
  workspaceId: string;
}

/**
 * 索引一页：hash 未变且模型未变则跳过（不发嵌入请求）。
 * 联机整页替换到服务端，本机同时留 meta（hash 指纹）+ 块副本，
 * 这样解绑回单机后问答索引仍在（同一工作区两种状态）。
 * 返回 true=实际重嵌了，false=跳过。
 */
export async function indexPage(
  cfg: AiConfig,
  page: Pick<PageMeta, "id" | "title" | "icon" | "kind">,
  content: unknown,
  target: RagTarget,
  opts?: { force?: boolean; signal?: AbortSignal },
): Promise<boolean> {
  const ep = resolveEmbeddingEndpoint(cfg);
  if (!ep || page.kind === "database") return false;
  const body = extractText(content);
  const hash = hashText(`${ep.model}\n${page.title}\n${body}`);
  const prev = await localMeta(page.id).catch(() => undefined);
  if (!opts?.force && prev?.hash === hash && prev.model === ep.model) {
    return false;
  }
  const texts = chunkPageText(page.title, body);
  const vectors = texts.length
    ? await embedTexts(cfg, texts, opts?.signal)
    : [];
  const chunks = texts.map((text, i) => ({ text, vector: vectors[i] }));
  if (target.api) {
    await target.api.call("POST", `/api/pages/${page.id}/embeddings`, {
      model: ep.model,
      chunks: chunks.map((c) => ({ text: c.text, embedding: c.vector })),
    });
  }
  await localReplacePage(
    {
      pageId: page.id,
      hash,
      model: ep.model,
      chunkCount: chunks.length,
      title: page.title,
      icon: page.icon,
      updatedAt: Date.now(),
    },
    chunks,
  );
  return true;
}

/** 全量重建（增量语义：hash 未变的页跳过，force 时全重嵌）；清理已删页残留。 */
export async function rebuildIndex(
  cfg: AiConfig,
  storage: Storage,
  pages: PageMeta[],
  target: RagTarget,
  onProgress?: (done: number, total: number, title: string) => void,
  opts?: { force?: boolean },
): Promise<{ indexed: number; skipped: number; total: number }> {
  const alive = pages.filter(
    (p) => p.deletedAt === null && p.kind !== "database",
  );
  let indexed = 0;
  let skipped = 0;
  for (let i = 0; i < alive.length; i++) {
    const page = alive[i];
    onProgress?.(i, alive.length, page.title || "无标题");
    const doc = await storage.getPageDoc(page.id).catch(() => null);
    const did = await indexPage(cfg, page, doc?.content ?? null, target, opts);
    if (did) indexed++;
    else skipped++;
  }
  onProgress?.(alive.length, alive.length, "");
  // 清理本机残留（已删除/已不存在的页）；联机服务端搜索本就过滤已删页
  try {
    const db = await ragDb();
    const metas = (await db.getAll("page_meta")) as PageIndexMeta[];
    const aliveIds = new Set(alive.map((p) => p.id));
    for (const m of metas) {
      if (!aliveIds.has(m.pageId)) await localRemovePage(m.pageId);
    }
  } catch {
    /* 清理失败不影响索引结果 */
  }
  return { indexed, skipped, total: alive.length };
}

/* ---------- 保存钩子：防抖重嵌该页，失败静默 ---------- */

const pendingTimers = new Map<string, number>();

export function schedulePageReindex(
  page: Pick<PageMeta, "id" | "title" | "icon" | "kind">,
  content: unknown,
  target: RagTarget,
): void {
  const cfg = loadAiConfig();
  if (!cfg.enabled || !isEmbeddingConfigured(cfg)) return;
  const prev = pendingTimers.get(page.id);
  if (prev) window.clearTimeout(prev);
  pendingTimers.set(
    page.id,
    window.setTimeout(() => {
      pendingTimers.delete(page.id);
      void indexPage(loadAiConfig(), page, content, target).catch(() => {
        /* 索引失败静默：不打扰编辑，问答面板状态可见、可手动重建 */
      });
    }, 2500),
  );
}

/* ---------- 状态与检索 ---------- */

export async function indexStatus(
  target: RagTarget,
): Promise<RagIndexStatus> {
  if (target.api) {
    const s = await target.api.call<{
      pages: number;
      chunks: number;
      model: string | null;
    }>("GET", `/api/workspaces/${target.workspaceId}/embeddings/status`);
    return { pages: s.pages, chunks: s.chunks, model: s.model, where: "linked" };
  }
  const db = await ragDb();
  const metas = (await db.getAll("page_meta")) as PageIndexMeta[];
  return {
    pages: metas.filter((m) => m.chunkCount > 0).length,
    chunks: metas.reduce((sum, m) => sum + m.chunkCount, 0),
    model: metas[0]?.model ?? null,
    where: "local",
  };
}

/** 向量检索：联机走服务端 search，单机本机余弦。 */
export async function vectorSearch(
  cfg: AiConfig,
  question: string,
  target: RagTarget,
  pagesById: Map<string, PageMeta>,
  limit = 6,
): Promise<RagHit[]> {
  const ep = resolveEmbeddingEndpoint(cfg);
  if (!ep) return [];
  const [queryVec] = await embedTexts(cfg, [question]);
  if (target.api) {
    const r = await target.api.call<{
      hits: {
        pageId: string;
        title: string;
        chunkText: string;
        score: number;
      }[];
    }>("POST", `/api/workspaces/${target.workspaceId}/embeddings/search`, {
      embedding: queryVec,
      limit,
      model: ep.model,
    });
    return r.hits.map((h) => ({
      pageId: h.pageId,
      title: h.title || pagesById.get(h.pageId)?.title || "无标题",
      icon: pagesById.get(h.pageId)?.icon ?? null,
      chunkText: h.chunkText,
      score: h.score,
    }));
  }
  const db = await ragDb();
  const all = (await db.getAll("chunks")) as ChunkRecord[];
  const mine = all.filter(
    (c) => c.model === ep.model && pagesById.has(c.pageId),
  );
  const metas = new Map(
    ((await db.getAll("page_meta")) as PageIndexMeta[]).map((m) => [
      m.pageId,
      m,
    ]),
  );
  return cosineTopK(mine, queryVec, limit).map(({ chunk, score }) => ({
    pageId: chunk.pageId,
    title:
      pagesById.get(chunk.pageId)?.title ||
      metas.get(chunk.pageId)?.title ||
      "无标题",
    icon: pagesById.get(chunk.pageId)?.icon ?? metas.get(chunk.pageId)?.icon ?? null,
    chunkText: chunk.chunkText,
    score,
  }));
}

/** 关键词降级检索：复用全文搜索，引用片段取正文节选（无则摘要）。 */
export async function keywordSearch(
  storage: Storage,
  question: string,
  pagesById: Map<string, PageMeta>,
  limit = 6,
): Promise<RagHit[]> {
  const hits = await storage.searchPages(question, limit).catch(() => []);
  const out: RagHit[] = [];
  for (const hit of hits) {
    if (!pagesById.has(hit.pageId)) continue;
    let chunkText = hit.snippet;
    const doc = await storage.getPageDoc(hit.pageId).catch(() => null);
    const body = extractText(doc?.content ?? null);
    if (body) chunkText = body.slice(0, 900);
    out.push({
      pageId: hit.pageId,
      title: hit.title || "无标题",
      icon: hit.icon,
      chunkText,
      score: hit.score,
    });
  }
  return out;
}
