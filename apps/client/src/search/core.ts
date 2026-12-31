// 本地搜索核心：应用层预分词（调研结论 docs/research-tech-stack.md §4）。
// 一期方案：汉字 unigram+bigram（零词典、二字词召回完整）+ 拉丁词整词/前缀
// + 拼音全拼/首字母。拼音用 pinyin-pro（词组级多音字消歧：备份 beifen、
// 迁移 qianyi、银行 yinhang；旧 tiny-pinyin 默认读音错误已弃用），
// 与服务端 apps/server/src/search.ts 同源。jieba JS 实现 8.7–16MB
// 过重，不引入；分词/拼音规则变更靠 INDEXER_VERSION 全量重建。
import { pinyin } from "pinyin-pro";
import type { PageMeta } from "@xingxing/core";

// v2：拼音库 tiny-pinyin → pinyin-pro（多音字读音修正），触发全量重建。
export const INDEXER_VERSION = 2;

/** 单页索引记录：倒排 postings 之外，摘要与拼音扫描靠它。 */
export interface PageIndexRecord {
  pageId: string;
  /** 倒排 postings 的短键（数字序号，省体积；UUID 做键索引膨胀 5 倍） */
  idx?: number;
  title: string;
  icon: string | null;
  bodyText: string;
  titlePinyin: string;
  titleInitials: string;
  /** 正文只存首字母（全拼体积 3 倍于原文，标题全拼已覆盖主要场景） */
  bodyInitials: string;
  /** term → 权重分（标题 tf×10 + 正文 tf 封顶）；持久化时剥离，靠标题+正文重算 */
  terms?: Record<string, number>;
  updatedAt: number;
}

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

/** 文本 → term 词频。汉字 unigram+bigram，拉丁整词。 */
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

/** 预分词文本（空格分隔，保留词频）：Tauri FTS5 unicode61 表写入用。 */
export function segmentText(text: string): string {
  const parts: string[] = [];
  for (const seg of segments(text)) {
    if (!seg.han) {
      parts.push(seg.text);
      continue;
    }
    const chars = [...seg.text];
    for (const c of chars) parts.push(c);
    for (let i = 0; i + 1 < chars.length; i++) parts.push(chars[i] + chars[i + 1]);
  }
  return parts.join(" ");
}

/** 汉字串 → 全拼连写 + 首字母连写（pinyin-pro 词组消歧，ü 写 v）。
 * 与服务端 search.ts pinyinFields 同实现（含片段缓存）。 */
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

/** BlockNote 文档 JSON → 纯文本（块间换行，表格单元格空格）。 */
export function extractText(content: unknown): string {
  const lines: string[] = [];
  const inlineText = (node: unknown): string => {
    if (Array.isArray(node)) return node.map(inlineText).join("");
    if (node && typeof node === "object") {
      const o = node as Record<string, unknown>;
      if (typeof o.text === "string") return o.text;
      // 行内公式源码进索引（P3a）
      if (o.type === "mathInline") {
        const tex = (o.props as Record<string, unknown> | undefined)?.tex;
        return typeof tex === "string" ? tex : "";
      }
      if (o.content) return inlineText(o.content);
      if (o.rows) return inlineText(o.rows);
      if (o.cells) {
        return (o.cells as unknown[])
          .map((c) => inlineText(c))
          .join(" ");
      }
    }
    return "";
  };
  const walk = (list: unknown): void => {
    if (!Array.isArray(list)) return;
    for (const b of list) {
      if (!b || typeof b !== "object") continue;
      const o = b as Record<string, unknown>;
      let text = inlineText(o.content).trim();
      // 公式/Mermaid 块源码进索引（P3a）
      const props = (o.props ?? {}) as Record<string, unknown>;
      if (o.type === "mathBlock" && typeof props.tex === "string") text = props.tex;
      if (o.type === "mermaidBlock" && typeof props.code === "string") text = props.code;
      if (text) lines.push(text);
      if (o.children) walk(o.children);
    }
  };
  walk(content);
  return lines.join("\n");
}

export function buildPageIndex(
  page: Pick<PageMeta, "id" | "title" | "icon" | "updatedAt">,
  content: unknown,
): PageIndexRecord {
  const bodyText = extractText(content);
  const titleTf = termFrequencies(page.title);
  const bodyTf = termFrequencies(bodyText);
  const terms: Record<string, number> = {};
  for (const [t, n] of titleTf) terms[t] = (terms[t] ?? 0) + n * 10;
  for (const [t, n] of bodyTf) terms[t] = (terms[t] ?? 0) + Math.min(n, 8);
  const tp = pinyinFields(page.title);
  const bp = pinyinFields(bodyText);
  return {
    pageId: page.id,
    title: page.title,
    icon: page.icon,
    bodyText,
    titlePinyin: tp.full,
    titleInitials: tp.initials,
    bodyInitials: bp.initials,
    terms,
    updatedAt: page.updatedAt,
  };
}

export interface ParsedQuery {
  /** 精确 term（汉字 bigram/unigram + 拉丁整词） */
  terms: string[];
  /** 拉丁前缀 term（长度 ≥2） */
  prefixTerms: string[];
  /** 原样短语（汉字串 ≥2 / 拉丁词），命中加分 + 摘要定位 */
  phrases: string[];
  /** 纯拉丁字母查询的拼音候选（全拼/首字母子串匹配） */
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
    !hasHan && latinOnly.length >= 2 && latinOnly.length === normalize(query).replace(/\s/g, "").length
      ? latinOnly
      : null;
  return { terms: [...new Set(terms)], prefixTerms, phrases, pinyin };
}

/** 拼音/短语加分（标题权重远高于正文）。 */
export function bonusScore(record: PageIndexRecord, q: ParsedQuery): number {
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

function findRanges(
  text: string,
  needles: string[],
): [number, number][] {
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

/** 正文摘录：首个命中处上下文 ±，带高亮区间（相对摘录）。 */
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
