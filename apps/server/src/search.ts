// 服务端搜索与双链提取：与客户端同一规则（apps/client/src/search/core.ts、
// links.ts）——汉字 unigram+bigram 预分词 + 拼音全拼/首字母。
// 拼音用 pinyin-pro（词组级多音字消歧：备份 beifen、迁移 qianyi、
// 银行 yinhang；旧 tiny-pinyin 默认读音错误已弃用），两端同源。
// 规则变更时两边同步改，并 bump SEARCH_INDEX_VERSION 触发服务端全量重建
// （客户端 bump INDEXER_VERSION）。
import { pinyin } from "pinyin-pro";

/** 服务端搜索索引版本：变更分词/拼音规则时 +1，启动时自动全量重建。 */
export const SEARCH_INDEX_VERSION = 2;

const HAN_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;
const SEGMENT_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+|[a-z0-9]+/g;

export function normalize(s: string): string {
  return s
    .toLowerCase()
    .replace(/[！-～]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0));
}

function segments(text: string): { text: string; han: boolean }[] {
  const out: { text: string; han: boolean }[] = [];
  for (const m of normalize(text).matchAll(SEGMENT_RE)) {
    out.push({ text: m[0], han: HAN_RE.test(m[0][0]) });
  }
  return out;
}

export function termFrequencies(text: string): Map<string, number> {
  const tf = new Map<string, number>();
  const add = (t: string) => tf.set(t, (tf.get(t) ?? 0) + 1);
  for (const seg of segments(text)) {
    if (!seg.han) {
      add(seg.text);
      continue;
    }
    const chars = [...seg.text];
    for (const c of chars) add(c);
    for (let i = 0; i + 1 < chars.length; i++) add(chars[i] + chars[i + 1]);
  }
  return tf;
}

const HAN_RUN_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+/g;
// 汉字片段 → 拼音缓存：正文句式大量重复，索引构建/重建时命中率很高。
// 片段内词组消歧不受影响（词组不跨标点/拉丁边界）。
const pinyinCache = new Map<string, { full: string; initials: string }>();
function pinyinOfRun(run: string): { full: string; initials: string } {
  const hit = pinyinCache.get(run);
  if (hit) return hit;
  // pinyin-pro type:"array" 与 [...run] 逐字对齐；ü 写 v（与输入 lvse 一致）
  const arr = pinyin(run, { toneType: "none", type: "array" });
  const chars = [...run];
  let full = "";
  let initials = "";
  for (let i = 0; i < chars.length; i++) {
    const py = (arr[i] ?? "").toLowerCase().replace(/ü/g, "v");
    if (!/^[a-z]+$/.test(py)) continue;
    full += py;
    initials += py[0];
  }
  const out = { full, initials };
  if (pinyinCache.size > 20000) pinyinCache.clear();
  pinyinCache.set(run, out);
  return out;
}

export function pinyinFields(text: string): { full: string; initials: string } {
  let full = "";
  let initials = "";
  for (const m of text.matchAll(HAN_RUN_RE)) {
    const r = pinyinOfRun(m[0]);
    full += r.full;
    initials += r.initials;
  }
  return { full, initials };
}

export const LINK_PLACEHOLDER = "\u0001";

function inlineText(content: unknown, depth = 0): string {
  if (!Array.isArray(content) || depth > 64) return "";
  let out = "";
  for (const item of content) {
    if (!item || typeof item !== "object") continue;
    const o = item as Record<string, unknown>;
    if (o.type === "pageLink") out += LINK_PLACEHOLDER;
    else if (o.type === "mathInline") {
      const tex = (o.props as Record<string, unknown> | undefined)?.tex;
      if (typeof tex === "string") out += tex;
    }
    else if (typeof o.text === "string") out += o.text;
    else if (Array.isArray(o.content)) out += inlineText(o.content, depth + 1);
  }
  return out;
}

function blockText(block: Record<string, unknown>): string {
  // 公式/Mermaid 块源码进索引（P3a）
  const props = (block.props ?? {}) as Record<string, unknown>;
  if (block.type === "mathBlock" && typeof props.tex === "string") return props.tex;
  if (block.type === "mermaidBlock" && typeof props.code === "string") return props.code;
  const content = block.content;
  if (Array.isArray(content)) return inlineText(content);
  if (content && typeof content === "object") {
    const rows = (content as Record<string, unknown>).rows;
    if (Array.isArray(rows)) {
      const parts: string[] = [];
      for (const row of rows) {
        const cells = (row as Record<string, unknown>)?.cells;
        if (!Array.isArray(cells)) continue;
        for (const cell of cells) {
          if (Array.isArray(cell)) parts.push(inlineText(cell));
          else if (cell && typeof cell === "object") {
            parts.push(inlineText((cell as Record<string, unknown>).content));
          }
        }
      }
      return parts.filter(Boolean).join(" ");
    }
  }
  return "";
}

/** BlockNote 文档 JSON → 纯文本（pageLink 以占位符呈现）。 */
export function extractText(content: unknown): string {
  const lines: string[] = [];
  const walk = (list: unknown, depth = 0): void => {
    if (!Array.isArray(list) || depth > 64) return;
    for (const b of list) {
      if (!b || typeof b !== "object") continue;
      const o = b as Record<string, unknown>;
      const text = blockText(o).trim();
      if (text) lines.push(text);
      if (o.children) walk(o.children, depth + 1);
    }
  };
  walk(content);
  return lines.join("\n");
}

export interface ExtractedLink {
  targetId: string;
  context: string;
}

function collectFromInline(
  content: unknown,
  context: string,
  out: ExtractedLink[],
  depth = 0,
): void {
  if (!Array.isArray(content) || depth > 64) return;
  for (const item of content) {
    if (!item || typeof item !== "object") continue;
    const o = item as Record<string, unknown>;
    if (o.type === "pageLink") {
      const pageId = (o.props as Record<string, unknown> | undefined)?.pageId;
      if (typeof pageId === "string" && pageId) {
        out.push({ targetId: pageId, context });
      }
    } else if (Array.isArray(o.content)) {
      collectFromInline(o.content, context, out, depth + 1);
    }
  }
}

export function extractLinks(content: unknown): ExtractedLink[] {
  const out: ExtractedLink[] = [];
  const seen = new Set<string>();
  const walk = (list: unknown, depth = 0): void => {
    if (!Array.isArray(list) || depth > 64) return;
    for (const b of list) {
      if (!b || typeof b !== "object") continue;
      const o = b as Record<string, unknown>;
      const context = blockText(o).trim();
      const before = out.length;
      collectFromInline(o.content, context, out);
      // 表格单元格内的链接
      const c = o.content as Record<string, unknown> | undefined;
      if (c && Array.isArray(c.rows)) {
        for (const row of c.rows as Record<string, unknown>[]) {
          for (const cell of (row.cells as unknown[]) ?? []) {
            collectFromInline(
              Array.isArray(cell)
                ? cell
                : (cell as Record<string, unknown>)?.content,
              context,
              out,
            );
          }
        }
      }
      for (let i = out.length - 1; i >= before; i--) {
        const key = out[i].targetId + "\u0000" + out[i].context;
        if (seen.has(key)) out.splice(i, 1);
        else seen.add(key);
      }
      if (o.children) walk(o.children, depth + 1);
    }
  };
  walk(content);
  return out;
}

export interface PageIndex {
  bodyText: string;
  titlePinyin: string;
  titleInitials: string;
  bodyInitials: string;
  terms: Map<string, number>;
}

/**
 * 拼音候选词条命名空间：\u0002 前缀与正常 term（汉字/拉丁/数字）不冲突。
 * 标题全拼/标题首字母/正文首字母三字段的 bigram 并入同一命名空间，
 * 分值取字段权重（50/45/6，与 bonusScore 一致）供候选预排序；
 * 最终得分仍由 bonusScore 按记录字段精确计算。
 */
export const PINYIN_TERM_PREFIX = "\u0002P";
export function pinyinQueryTerms(q: string): string[] {
  const out = new Set<string>();
  for (let i = 0; i + 1 < q.length; i++) {
    out.add(PINYIN_TERM_PREFIX + q.slice(i, i + 2));
  }
  return [...out];
}

function addPinyinTerms(
  terms: Map<string, number>,
  field: string,
  weight: number,
): void {
  for (let i = 0; i + 1 < field.length; i++) {
    const t = PINYIN_TERM_PREFIX + field.slice(i, i + 2);
    if ((terms.get(t) ?? 0) < weight) terms.set(t, weight);
  }
}

/**
 * 标题+正文纯文本 → 索引词条（含拼音 bigram 词条）与拼音字段。
 * 增量重索引靠它从旧记录（title/body_text）重算旧词条做 diff，
 * 全量重建靠它从 search_pages 重算——同一入口保证三处一致。
 */
export function indexTermsFor(
  title: string,
  bodyText: string,
): Omit<PageIndex, "bodyText"> {
  const terms = new Map<string, number>();
  for (const [t, n] of termFrequencies(title)) {
    terms.set(t, (terms.get(t) ?? 0) + n * 10);
  }
  for (const [t, n] of termFrequencies(bodyText)) {
    terms.set(t, (terms.get(t) ?? 0) + Math.min(n, 8));
  }
  const tp = pinyinFields(title);
  const bp = pinyinFields(bodyText);
  addPinyinTerms(terms, tp.full, 50);
  addPinyinTerms(terms, tp.initials, 45);
  addPinyinTerms(terms, bp.initials, 6);
  return {
    titlePinyin: tp.full,
    titleInitials: tp.initials,
    bodyInitials: bp.initials,
    terms,
  };
}

export function buildPageIndex(title: string, content: unknown): PageIndex {
  const bodyText = extractText(content).split(LINK_PLACEHOLDER).join("");
  return { bodyText, ...indexTermsFor(title, bodyText) };
}

/* ---------- postings 打包（search_postings.postings BYTEA） ----------
 * 一行 = 一个 (工作区, term, shard)，shard = pageSeq >> 10（1024 页/片）。
 * blob 内按 seq 升序：varint(delta) + 1 字节分值（封顶 255）逐条排列，
 * 首条 delta 为 seq 在 shard 内的偏移。常见 term 约 2B/posting，
 * 旧 search_terms 一行一 posting 约 243B（含索引）——存储降两个量级。 */
export const POSTING_SHARD_SHIFT = 10;
export const postingShard = (seq: number): number => seq >> POSTING_SHARD_SHIFT;

export function encodePostings(
  shard: number,
  entries: Iterable<readonly [number, number]>,
): Buffer {
  const sorted = [...entries].sort((a, b) => a[0] - b[0]);
  const bytes: number[] = [];
  let prev = shard << POSTING_SHARD_SHIFT;
  for (const [seq, score] of sorted) {
    let delta = seq - prev;
    prev = seq;
    for (;;) {
      const b = delta & 0x7f;
      delta >>= 7;
      if (delta === 0) {
        bytes.push(b);
        break;
      }
      bytes.push(b | 0x80);
    }
    bytes.push(Math.min(255, Math.max(0, Math.round(score))));
  }
  return Buffer.from(bytes);
}

/** 解包为 [seq, score] 列表（seq 升序）。blob 损坏时抛错，不静默吞。 */
export function decodePostings(
  shard: number,
  blob: Uint8Array,
): [number, number][] {
  const out: [number, number][] = [];
  let seq = shard << POSTING_SHARD_SHIFT;
  let i = 0;
  while (i < blob.length) {
    let delta = 0;
    let shift = 0;
    for (;;) {
      if (i >= blob.length) throw new Error("postings blob 截断");
      const b = blob[i++];
      delta |= (b & 0x7f) << shift;
      if ((b & 0x80) === 0) break;
      shift += 7;
      if (shift > 28) throw new Error("postings blob varint 过长");
    }
    if (i >= blob.length) throw new Error("postings blob 截断");
    seq += delta;
    out.push([seq, blob[i++]]);
  }
  return out;
}

export interface ParsedQuery {
  terms: string[];
  prefixTerms: string[];
  phrases: string[];
  pinyin: string | null;
}

export function parseQuery(query: string): ParsedQuery {
  const terms: string[] = [];
  const prefixTerms: string[] = [];
  const phrases: string[] = [];
  for (const seg of segments(query)) {
    if (seg.han) {
      const chars = [...seg.text];
      if (chars.length === 1) terms.push(chars[0]);
      else {
        for (let i = 0; i + 1 < chars.length; i++) {
          terms.push(chars[i] + chars[i + 1]);
        }
        phrases.push(seg.text);
      }
    } else {
      terms.push(seg.text);
      phrases.push(seg.text);
      if (seg.text.length >= 2) prefixTerms.push(seg.text);
    }
  }
  const latinOnly = normalize(query).replace(/[^a-z]/g, "");
  const hasHan = HAN_RE.test(query);
  const pinyin =
    !hasHan &&
    latinOnly.length >= 2 &&
    latinOnly.length === normalize(query).replace(/\s/g, "").length
      ? latinOnly
      : null;
  return { terms: [...new Set(terms)], prefixTerms, phrases, pinyin };
}

export interface SearchRecord {
  pageId: string;
  title: string;
  icon: string | null;
  bodyText: string;
  titlePinyin: string;
  titleInitials: string;
  bodyInitials: string;
}

export function bonusScore(record: SearchRecord, q: ParsedQuery): number {
  let score = 0;
  const title = normalize(record.title);
  const body = normalize(record.bodyText);
  for (const phrase of q.phrases) {
    if (title.includes(phrase)) score += 30;
    else if (body.includes(phrase)) score += 10;
  }
  if (q.pinyin) {
    if (record.titlePinyin.includes(q.pinyin)) score += 50;
    else if (record.titleInitials.includes(q.pinyin)) score += 45;
    else if (record.bodyInitials.includes(q.pinyin)) score += 6;
  }
  return score;
}

function findRanges(text: string, needles: string[]): [number, number][] {
  const lower = normalize(text);
  const ranges: [number, number][] = [];
  for (const needle of needles) {
    if (!needle) continue;
    let from = 0;
    for (;;) {
      const idx = lower.indexOf(needle, from);
      if (idx < 0) break;
      ranges.push([idx, idx + needle.length]);
      from = idx + needle.length;
    }
  }
  ranges.sort((a, b) => a[0] - b[0]);
  const merged: [number, number][] = [];
  for (const r of ranges) {
    const last = merged[merged.length - 1];
    if (last && r[0] <= last[1]) last[1] = Math.max(last[1], r[1]);
    else merged.push([...r]);
  }
  return merged;
}

export function titleHighlights(
  title: string,
  q: ParsedQuery,
): [number, number][] {
  return findRanges(title, q.phrases);
}

export function makeSnippet(
  bodyText: string,
  q: ParsedQuery,
): { snippet: string; highlights: [number, number][] } {
  const flat = bodyText.replace(/\s+/g, " ").trim();
  if (!flat) return { snippet: "", highlights: [] };
  const lower = normalize(flat);
  let hit = -1;
  for (const phrase of q.phrases) {
    const idx = lower.indexOf(phrase);
    if (idx >= 0 && (hit < 0 || idx < hit)) hit = idx;
  }
  if (hit < 0) {
    const snippet = flat.slice(0, 72) + (flat.length > 72 ? "…" : "");
    return { snippet, highlights: [] };
  }
  const start = Math.max(0, hit - 24);
  const end = Math.min(flat.length, hit + 56);
  const prefix = start > 0 ? "…" : "";
  const suffix = end < flat.length ? "…" : "";
  const excerpt = flat.slice(start, end);
  const highlights = findRanges(excerpt, q.phrases).map(
    ([a, b]) => [a + prefix.length, b + prefix.length] as [number, number],
  );
  return { snippet: prefix + excerpt + suffix, highlights };
}

export function contentChars(content: unknown): number {
  return extractText(content).replace(/\s/g, "").length;
}
