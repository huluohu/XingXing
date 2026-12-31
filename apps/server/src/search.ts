// 服务端搜索与双链提取：与客户端同一规则（apps/client/src/search/core.ts、
// links.ts）——汉字 unigram+bigram 预分词 + 拼音全拼/首字母，零词典。
// 规则变更时两边同步改，索引靠保存时增量重建收敛。
import TinyPinyin from "tiny-pinyin";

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

export function pinyinFields(text: string): { full: string; initials: string } {
  let full = "";
  let initials = "";
  for (const tok of TinyPinyin.parse(text)) {
    if (tok.type === 2) {
      const py = tok.target.toLowerCase();
      full += py;
      initials += py[0] ?? "";
    }
  }
  return { full, initials };
}

export const LINK_PLACEHOLDER = "\u0001";

function inlineText(content: unknown): string {
  if (!Array.isArray(content)) return "";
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
    else if (Array.isArray(o.content)) out += inlineText(o.content);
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
  const walk = (list: unknown): void => {
    if (!Array.isArray(list)) return;
    for (const b of list) {
      if (!b || typeof b !== "object") continue;
      const o = b as Record<string, unknown>;
      const text = blockText(o).trim();
      if (text) lines.push(text);
      if (o.children) walk(o.children);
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
): void {
  if (!Array.isArray(content)) return;
  for (const item of content) {
    if (!item || typeof item !== "object") continue;
    const o = item as Record<string, unknown>;
    if (o.type === "pageLink") {
      const pageId = (o.props as Record<string, unknown> | undefined)?.pageId;
      if (typeof pageId === "string" && pageId) {
        out.push({ targetId: pageId, context });
      }
    } else if (Array.isArray(o.content)) {
      collectFromInline(o.content, context, out);
    }
  }
}

export function extractLinks(content: unknown): ExtractedLink[] {
  const out: ExtractedLink[] = [];
  const seen = new Set<string>();
  const walk = (list: unknown): void => {
    if (!Array.isArray(list)) return;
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
      if (o.children) walk(o.children);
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

export function buildPageIndex(title: string, content: unknown): PageIndex {
  const bodyText = extractText(content).split(LINK_PLACEHOLDER).join("");
  const terms = new Map<string, number>();
  for (const [t, n] of termFrequencies(title)) {
    terms.set(t, (terms.get(t) ?? 0) + n * 10);
  }
  for (const [t, n] of termFrequencies(bodyText)) {
    terms.set(t, (terms.get(t) ?? 0) + Math.min(n, 8));
  }
  const tp = pinyinFields(title);
  const bp = pinyinFields(bodyText);
  return {
    bodyText,
    titlePinyin: tp.full,
    titleInitials: tp.initials,
    bodyInitials: bp.initials,
    terms,
  };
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
