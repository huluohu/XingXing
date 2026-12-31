// 大页分段挂载的纯逻辑（docs/performance-optimization-plan.md §1.1 期 A）。
// 与渲染解耦：计数、切段、段高估算、内容指纹、大纲提取都在这里，
// SegmentedEditor（EditorPane.tsx）只管挂载窗口与事件。
//
// 数据不变式：正文 canonical 形态始终是「段数组的顺序拼接」。
// 切段只发生在打开/版本恢复时；编辑只改段内块列表，段边界不随
// 编辑漂移（块数增减留在段内），所以合并永远是无损拼接，不存在
// 重切时丢块/重排的路径。

/** 超过此块数（递归计数）进入大页模式。 */
export const LARGE_PAGE_BLOCKS = 2000;
/** 每段约多少个顶层块（段内编辑器 DOM 量级）。 */
export const SEGMENT_BLOCKS = 200;

export type BlockLike = {
  id?: string;
  type?: string;
  props?: Record<string, unknown>;
  content?: unknown;
  children?: unknown;
};

const asBlocks = (v: unknown): BlockLike[] =>
  Array.isArray(v) ? (v as BlockLike[]) : [];

/** 递归块数（顶层 + 嵌套子块）。 */
export function countBlocks(content: unknown): number {
  let n = 0;
  const walk = (list: BlockLike[]) => {
    for (const b of list) {
      if (!b || typeof b !== "object") continue;
      n += 1;
      walk(asBlocks(b.children));
    }
  };
  walk(asBlocks(content));
  return n;
}

export function isLargePage(content: unknown): boolean {
  return Array.isArray(content) && countBlocks(content) > LARGE_PAGE_BLOCKS;
}

export interface Segment {
  key: string;
  blocks: BlockLike[];
}

/**
 * 按顶层块切段。段大小以「递归块数约 SEGMENT_BLOCKS」为准：
 * 嵌套很深的顶层块自带大量子块时段会提前收口，避免一段塞进
 * 数千嵌套块仍卡。单个顶层块本身超过段额时独占一段（不拆块，
 * 块是编辑器最小单元，拆它等于改内核）。
 */
export function splitSegments(content: unknown): Segment[] {
  const top = asBlocks(content);
  const segments: Segment[] = [];
  let current: BlockLike[] = [];
  let currentCount = 0;
  const flush = () => {
    if (current.length === 0) return;
    segments.push({ key: `seg-${segments.length}`, blocks: current });
    current = [];
    currentCount = 0;
  };
  for (const block of top) {
    const n = countBlocks([block]);
    if (current.length > 0 && currentCount + n > SEGMENT_BLOCKS) flush();
    current.push(block);
    currentCount += n;
    if (currentCount >= SEGMENT_BLOCKS) flush();
  }
  flush();
  return segments.length > 0 ? segments : [{ key: "seg-0", blocks: [] }];
}

/** 段拼接回整页正文（无损：顺序与块对象原样）。 */
export function mergeSegments(segments: Segment[]): BlockLike[] {
  const out: BlockLike[] = [];
  for (const s of segments) out.push(...s.blocks);
  return out;
}

/** 块 id 所在段下标（递归查找，含嵌套子块）；找不到返回 -1。 */
export function segmentIndexOfBlock(
  segments: Segment[],
  blockId: string,
): number {
  const has = (list: BlockLike[]): boolean =>
    list.some(
      (b) => b?.id === blockId || has(asBlocks(b?.children)),
    );
  return segments.findIndex((s) => has(s.blocks));
}

/* ---------- 段高估算 ----------
   占位高度先估算、挂载后实测回填（SegmentedEditor 的高度缓存）。
   估算口径与 styles.css 对齐：正文 16px/行高 1.72/块上下 padding 3px，
   阅读宽 760 - 左右 padding 88 = 672px。文本宽度按 CJK 全角 16px、
   其余约 8px 估行数。估错只影响滚动条比例与锚点，实测后自校正。 */
const LINE_H = 16 * 1.72 + 6; // ≈33.5
const TEXT_W = 672;

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  let out = "";
  for (const item of content as Record<string, unknown>[]) {
    if (!item || typeof item !== "object") continue;
    if (typeof item.text === "string") out += item.text;
    else if (item.content) out += textOf(item.content);
  }
  return out;
}

function textLines(text: string, width = TEXT_W): number {
  if (!text) return 1;
  let lines = 0;
  for (const part of text.split("\n")) {
    let w = 0;
    for (const ch of part) w += ch.charCodeAt(0) > 0xff ? 16 : 8;
    lines += Math.max(1, Math.ceil(w / width));
  }
  return lines;
}

function estimateBlock(block: BlockLike, depth: number): number {
  const type = block.type ?? "paragraph";
  const props = block.props ?? {};
  const width = Math.max(240, TEXT_W - depth * 24);
  let h: number;
  switch (type) {
    case "heading": {
      const level = Number(props.level ?? 1);
      const font = level <= 1 ? 30 : level === 2 ? 24 : 20;
      const padTop = level <= 1 ? 32 : level === 2 ? 28 : 20;
      h = padTop + textLines(textOf(block.content), width) * font * 1.3 + 6;
      break;
    }
    case "divider":
    case "pageBreak":
      h = 25;
      break;
    case "image":
    case "video": {
      const w = Number(props.previewWidth ?? 0);
      h = (w > 0 ? Math.min(w, width) * 0.62 : 320) + 34;
      break;
    }
    case "audio":
    case "file":
      h = 64;
      break;
    case "codeBlock": {
      const lines = textOf(block.content).split("\n").length;
      h = lines * 21 + 34;
      break;
    }
    case "table": {
      const rows =
        (block.content as { rows?: unknown[] } | undefined)?.rows?.length ?? 3;
      h = rows * 37 + 12;
      break;
    }
    case "mathBlock":
    case "mermaidBlock":
      h = 120;
      break;
    default:
      h = textLines(textOf(block.content), width) * LINE_H;
  }
  for (const child of asBlocks(block.children)) {
    h += estimateBlock(child, depth + 1);
  }
  return h;
}

export function estimateSegmentHeight(segment: Segment): number {
  let h = 0;
  for (const b of segment.blocks) h += estimateBlock(b, 0);
  return Math.max(h, LINE_H);
}

/* ---------- 内容指纹 ----------
   段编辑器挂载时会回声一次 onChange（BlockNote 规范化 props 默认值），
   若照单全收，每滚过一段就触发整页保存+统计。指纹把「规范化差异」
   （默认值 props、false 样式）抹掉，只认语义变化：指纹相同 = 回声，
   静默采纳规范化结果不外发；指纹不同 = 真编辑，必须外发保存。
   抹除规则只删「等于默认」的值：用户把某 prop 从非默认改回默认时，
   旧指纹含该值、新指纹不含，仍然不同 → 照常外发，不丢改动。 */
const DEFAULT_PROP_VALUES = new Set<unknown>([
  "default",
  "left", // textAlignment 默认
  false,
  "",
  null,
  undefined,
]);

function fingerprintValue(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(fingerprintValue);
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      if (DEFAULT_PROP_VALUES.has(val)) continue;
      out[k] = fingerprintValue(val);
    }
    return out;
  }
  return v;
}

/** 特定块类型的默认 prop（缺省与显式默认等价，抹掉防回声误判）。 */
function fingerprintBlock(block: BlockLike): unknown {
  const props = { ...(block.props ?? {}) };
  if (block.type === "heading" && Number(props.level ?? 1) === 1) {
    delete props.level;
  }
  if (block.type === "codeBlock" && (props.language ?? "text") === "text") {
    delete props.language;
  }
  return fingerprintValue({
    ...block,
    props,
    children: asBlocks(block.children).map(fingerprintBlock),
  });
}

export function fingerprintBlocks(blocks: BlockLike[]): string {
  return JSON.stringify(blocks.map(fingerprintBlock));
}

/* ---------- 大纲 ---------- */
export interface Heading {
  id: string;
  level: number;
  text: string;
}

/** 是否含标题块（含嵌套，早退）。 */
export function hasHeadingBlock(blocks: BlockLike[]): boolean {
  return blocks.some(
    (b) => b?.type === "heading" || hasHeadingBlock(asBlocks(b?.children)),
  );
}

export function headingsOf(blocks: BlockLike[]): Heading[] {
  const out: Heading[] = [];
  const walk = (list: BlockLike[]) => {
    for (const b of list) {
      if (b?.type === "heading" && b.id) {
        const text = textOf(b.content);
        if (text) {
          out.push({
            id: b.id,
            level: Number(b.props?.level ?? 1),
            text,
          });
        }
      }
      walk(asBlocks(b?.children));
    }
  };
  walk(blocks);
  return out;
}
