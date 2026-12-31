// 本地搜索核心：应用层预分词（调研结论 docs/research-tech-stack.md §4）。
// 一期方案：汉字 unigram+bigram（零词典、二字词召回完整）+ 拉丁词整词/前缀
// + 拼音全拼/首字母。拼音字段计算在 ./pinyin.ts（pinyin-pro 约 450KB min，
// 只进索引 Worker 分包、主线程动态 import，不进首屏主包）；
// 与服务端 apps/server/src/search.ts 同源。jieba JS 实现 8.7–16MB
// 过重，不引入；分词/拼音规则变更靠 INDEXER_VERSION 全量重建。

// v2：拼音库 tiny-pinyin → pinyin-pro（多音字读音修正），触发全量重建。
// v3：postings 改 (term, shard) 打包 blob（varint delta + 分值字节，
// 与服务端 search_postings 同格式）+ 拼音 bigram 并入倒排作候选生成，
// 查询不再逐页全扫打分；触发全量重建。
// v4：search_terms 按哈希桶打包（逐 term put 是全量构建落库瓶颈），
// 触发全量重建；postings blob 格式不变。
export const INDEXER_VERSION = 4;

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
  // phrase 已 normalize；中文原文 includes 即命中，免整段 normalize 拷贝。
  // 仅原文未命中且含大写/全角字符时才 normalize 后再查（拉丁/全角场景）。
  let titleNorm: string | null = null;
  let bodyNorm: string | null = null;
  for (const phrase of q.phrases) {
    if (record.title.includes(phrase)) score += 30;
    else if (
      /[A-Z\uFF01-\uFF5E]/.test(record.title) &&
      (titleNorm ??= normalize(record.title)).includes(phrase)
    )
      score += 30;
    else if (record.bodyText.includes(phrase)) score += 10;
    else if (
      /[A-Z\uFF01-\uFF5E]/.test(record.bodyText) &&
      (bodyNorm ??= normalize(record.bodyText)).includes(phrase)
    )
      score += 10;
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

/* ---------- 索引词条（含拼音 bigram） ---------- */

/**
 * 拼音候选词条命名空间：\u0002 前缀与正常 term（汉字/拉丁/数字）不冲突。
 * 标题全拼/标题首字母/正文首字母三字段的 bigram 并入同一倒排，
 * 分值取字段权重（50/45/6，与 bonusScore 一致）供候选预排序；
 * 最终得分仍由 bonusScore 按记录字段精确计算。与服务端同规则。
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
  terms: Record<string, number>,
  field: string,
  weight: number,
): void {
  for (let i = 0; i + 1 < field.length; i++) {
    const t = PINYIN_TERM_PREFIX + field.slice(i, i + 2);
    if ((terms[t] ?? 0) < weight) terms[t] = weight;
  }
}

/**
 * 标题+正文纯文本+拼音字段 → 索引词条。增量重索引靠它从旧记录
 * （title/bodyText/拼音字段）重算旧词条做 diff，无需拼音库。
 */
export function indexTerms(
  title: string,
  bodyText: string,
  titlePinyin: string,
  titleInitials: string,
  bodyInitials: string,
): Record<string, number> {
  const terms: Record<string, number> = {};
  for (const [t, n] of termFrequencies(title)) {
    terms[t] = (terms[t] ?? 0) + n * 10;
  }
  for (const [t, n] of termFrequencies(bodyText)) {
    terms[t] = (terms[t] ?? 0) + Math.min(n, 8);
  }
  addPinyinTerms(terms, titlePinyin, 50);
  addPinyinTerms(terms, titleInitials, 45);
  addPinyinTerms(terms, bodyInitials, 6);
  return terms;
}

/* ---------- postings 打包（search_terms blob） ----------
 * 一行 = 一个 (term, shard)，shard = 页序号 idx >> 10（1024 页/片）。
 * blob 内按 idx 升序：varint(delta) + 1 字节分值（封顶 255）逐条排列，
 * 首条 delta 为 idx 在 shard 内的偏移。常见 term 约 2B/posting，
 * 旧格式 {idx: score} 对象 JSON 约 8B+/posting 且结构化克隆更贵。
 * 与服务端 search_postings 同格式（apps/server/src/search.ts）。 */
export const POSTING_SHARD_SHIFT = 10;
export const postingShard = (idx: number): number => idx >> POSTING_SHARD_SHIFT;

export function encodePostings(
  shard: number,
  entries: Iterable<readonly [number, number]>,
): Uint8Array {
  const sorted = [...entries].sort((a, b) => a[0] - b[0]);
  const bytes: number[] = [];
  let prev = shard << POSTING_SHARD_SHIFT;
  for (const [idx, score] of sorted) {
    let delta = idx - prev;
    prev = idx;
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
  return new Uint8Array(bytes);
}

/** 解包为 [idx, score] 列表（idx 升序）。blob 损坏时抛错，不静默吞。 */
export function decodePostings(
  shard: number,
  blob: Uint8Array,
): [number, number][] {
  const out: [number, number][] = [];
  let idx = shard << POSTING_SHARD_SHIFT;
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
    idx += delta;
    out.push([idx, blob[i++]]);
  }
  return out;
}

/* ---------- 正文首字母打包 ----------
 * bodyInitials 只含 a-z，5bit/字打包落 IDB（约原文 0.625 倍字节），
 * 内存中仍为字符串。格式：varint 长度 + 5bit 流（小端位序）。 */
export function packInitials(s: string): Uint8Array {
  const head: number[] = [];
  let n = s.length;
  for (;;) {
    const b = n & 0x7f;
    n >>= 7;
    if (n === 0) {
      head.push(b);
      break;
    }
    head.push(b | 0x80);
  }
  const out = new Uint8Array(head.length + Math.ceil((s.length * 5) / 8));
  out.set(head);
  let bitPos = head.length * 8;
  for (let i = 0; i < s.length; i++) {
    const v = s.charCodeAt(i) - 96; // a=1..z=26
    const bytePos = bitPos >> 3;
    const shift = bitPos & 7;
    out[bytePos] |= (v << shift) & 0xff;
    if (shift > 3) out[bytePos + 1] |= v >> (8 - shift);
    bitPos += 5;
  }
  return out;
}

export function unpackInitials(blob: Uint8Array): string {
  let len = 0;
  let shift = 0;
  let i = 0;
  for (;;) {
    const b = blob[i++];
    len |= (b & 0x7f) << shift;
    if ((b & 0x80) === 0) break;
    shift += 7;
  }
  let bitPos = i * 8;
  const chars: string[] = new Array(len);
  for (let k = 0; k < len; k++) {
    const bytePos = bitPos >> 3;
    const s = bitPos & 7;
    let v = blob[bytePos] >> s;
    if (s > 3) v |= blob[bytePos + 1] << (8 - s);
    chars[k] = String.fromCharCode(96 + (v & 31));
    bitPos += 5;
  }
  return chars.join("");
}

/* ---------- term 桶打包（v4） ----------
 * 全量构建落库瓶颈是 search_terms 逐 term put（15002 页实测
 * 112816 条记录、apply 占构建墙钟九成）。改按 term 哈希分
 * 64 桶/shard 打包成一条记录：put 降到 ~64×shard 数。
 * 记录键仍用 (term, shard)：桶记录 term="\u0001b<桶号>"，
 * 词表记录 term="\u0001terms"（JSON 数组，供拉丁前缀扫描枚举）。
 * 真实 term 不含 \u0001 前缀（分词只产汉字/拉丁/拼音 \u0002P），不撞键。
 * 桶 blob：varint 条数；每条 varint term 字节长 + term UTF-8 +
 * varint postings 长 + postings blob（同 encodePostings 格式）。 */
export const TERM_BUCKETS = 64;
export const bucketRecordTerm = (bucket: number): string => `\u0001b${bucket}`;
export const TERMS_LIST_TERM = "\u0001terms";

export function termBucket(term: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < term.length; i++) {
    h ^= term.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0) % TERM_BUCKETS;
}

function pushVarint(bytes: number[], n: number): void {
  let v = n;
  for (;;) {
    const b = v & 0x7f;
    v >>>= 7;
    if (v === 0) { bytes.push(b); return; }
    bytes.push(b | 0x80);
  }
}

export function encodeBucket(map: Map<string, Uint8Array>): Uint8Array {
  const enc = new TextEncoder();
  const parts: Uint8Array[] = [];
  const head: number[] = [];
  pushVarint(head, map.size);
  parts.push(new Uint8Array(head));
  let total = head.length;
  for (const [term, blob] of map) {
    const tb = enc.encode(term);
    const meta: number[] = [];
    pushVarint(meta, tb.length);
    parts.push(new Uint8Array(meta), tb);
    const meta2: number[] = [];
    pushVarint(meta2, blob.length);
    parts.push(new Uint8Array(meta2), blob);
    total += meta.length + tb.length + meta2.length + blob.length;
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) { out.set(p, off); off += p.length; }
  return out;
}

/** 解桶为 term → postings blob。blob 损坏抛错，不静默吞。 */
export function decodeBucket(blob: Uint8Array): Map<string, Uint8Array> {
  const dec = new TextDecoder();
  let i = 0;
  const readVarint = (): number => {
    let v = 0, shift = 0;
    for (;;) {
      if (i >= blob.length) throw new Error("bucket blob 截断");
      const b = blob[i++];
      v |= (b & 0x7f) << shift;
      if ((b & 0x80) === 0) return v >>> 0;
      shift += 7;
      if (shift > 28) throw new Error("bucket blob varint 过长");
    }
  };
  const count = readVarint();
  const out = new Map<string, Uint8Array>();
  for (let n = 0; n < count; n++) {
    const tl = readVarint();
    if (i + tl > blob.length) throw new Error("bucket blob 截断");
    const term = dec.decode(blob.subarray(i, i + tl));
    i += tl;
    const bl = readVarint();
    if (i + bl > blob.length) throw new Error("bucket blob 截断");
    out.set(term, blob.subarray(i, i + bl));
    i += bl;
  }
  return out;
}

export interface PackedChunk {
  /** [桶记录键, shard, 桶 blob]，可转移回主线程直接落库。 */
  buckets: [string, number, Uint8Array][];
  /** [shard, 词表 JSON blob]。 */
  termsLists: [number, Uint8Array][];
  termCount: number;
}

/** 一片页的 (term, idx, score) 流打包成桶记录+词表（Worker 内并行做，
 * 主线程只落库，不再逐 term 结构化克隆/编码）。 */
export function packPostings(
  entries: Iterable<readonly [string, number, number]>,
): PackedChunk {
  const byBucket = new Map<string, {
    shard: number; bucket: number;
    terms: Map<string, [number, number][]>;
  }>();
  const termsByShard = new Map<number, Set<string>>();
  let termCount = 0;
  for (const [term, idx, score] of entries) {
    const shard = postingShard(idx);
    const bucket = termBucket(term);
    const key = `${shard}:${bucket}`;
    let g = byBucket.get(key);
    if (!g) byBucket.set(key, (g = { shard, bucket, terms: new Map() }));
    let list = g.terms.get(term);
    if (!list) { g.terms.set(term, (list = [])); termCount++; }
    list.push([idx, score]);
    let ts = termsByShard.get(shard);
    if (!ts) termsByShard.set(shard, (ts = new Set()));
    ts.add(term);
  }
  const buckets: PackedChunk["buckets"] = [];
  for (const g of byBucket.values()) {
    const map = new Map<string, Uint8Array>();
    for (const [term, list] of g.terms) {
      map.set(term, encodePostings(g.shard, list));
    }
    buckets.push([bucketRecordTerm(g.bucket), g.shard, encodeBucket(map)]);
  }
  const enc = new TextEncoder();
  const termsLists: PackedChunk["termsLists"] = [...termsByShard.entries()]
    .map(([shard, ts]) => [shard, enc.encode(JSON.stringify([...ts]))]);
  return { buckets, termsLists, termCount };
}
