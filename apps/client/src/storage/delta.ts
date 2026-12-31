// 块级增量保存（性能优化二期 §1.1 期 B）：
// 正文是顶层块数组，编辑通常只动少数顶层块。保存时与上次已保存内容
// 做顶层块 diff，只写变更块（upserts/deletes + 顺序变化时的 order），
// 与页大小解耦。diff 不成立（无基线/结构异常/变更面过大）一律返回
// null，调用方走整页保存——增量是优化，不是新语义，绝不因增量丢数据。
//
// 正确性约束：
// - 块必须带唯一字符串 id（BlockNote 顶层块恒有）；重复/缺失 id 放弃增量。
// - 引用相等快路径：大页分段挂载下未编辑段的块对象引用不变，
//   diff 是 O(n) 指针比较，不序列化整页；引用不同才 JSON 比对单块。
// - order 只在顺序真变化时带（20k 块的 id 数组本身不小）。

export interface BlockDelta {
  /** 基线文档 updatedAt（服务端/桌面校验基线未被他人改动）。 */
  baseUpdatedAt: number;
  /** 新增或内容变化的顶层块（完整块对象）。 */
  upserts: unknown[];
  /** 被删除的顶层块 id。 */
  deletes: string[];
  /** 新的顶层顺序；null = 顺序未变（新增块按 upserts 出现序追加到
   *  其在新文档中的相对位置由 order 表达——故有新增/删除/移动时
   *  order 必带，见 computeDelta）。 */
  order: string[] | null;
}

type Block = { id?: unknown } & Record<string, unknown>;

/** 块对象 JSON 缓存：编辑器每改一处可能重建全部块对象，
 *  WeakMap 让未变块的比对免重复序列化（对象被 GC 后自动失效）。 */
const blockJsonCache = new WeakMap<object, string>();
/** 键序无关的稳定序列化：版本链解析出的块与内存块键序可能不同，
 *  直接 JSON.stringify 会把每块都判成变更、增量永远退全量。 */
function stableJson(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v) ?? "";
  if (Array.isArray(v)) return `[${v.map(stableJson).join(",")}]`;
  const keys = Object.keys(v as Record<string, unknown>).sort();
  return `{${keys
    .map((k) => `${JSON.stringify(k)}:${stableJson((v as Record<string, unknown>)[k])}`)
    .join(",")}}`;
}
function blockJson(b: unknown): string {
  if (b && typeof b === "object") {
    let hit = blockJsonCache.get(b);
    if (hit === undefined) {
      hit = stableJson(b);
      blockJsonCache.set(b, hit);
    }
    return hit;
  }
  return stableJson(b);
}

function blockId(b: unknown): string | null {
  if (!b || typeof b !== "object") return null;
  const id = (b as Block).id;
  return typeof id === "string" && id ? id : null;
}

/** 变更面超过此比例/绝对数则整页保存更划算也更简单。 */
const MAX_DELTA_BLOCKS = 512;
const MAX_DELTA_RATIO = 0.25;

export function computeDelta(
  baseContent: unknown,
  baseUpdatedAt: number,
  newContent: unknown,
): BlockDelta | null {
  if (!Array.isArray(baseContent) || !Array.isArray(newContent)) return null;
  const baseById = new Map<string, unknown>();
  for (const b of baseContent) {
    const id = blockId(b);
    if (!id || baseById.has(id)) return null;
    baseById.set(id, b);
  }
  const seen = new Set<string>();
  const upserts: unknown[] = [];
  const newOrder: string[] = [];
  for (const b of newContent) {
    const id = blockId(b);
    if (!id || seen.has(id)) return null;
    seen.add(id);
    newOrder.push(id);
    const old = baseById.get(id);
    if (old === undefined) {
      upserts.push(b);
    } else if (old !== b && blockJson(old) !== blockJson(b)) {
      upserts.push(b);
    }
  }
  const deletes: string[] = [];
  for (const id of baseById.keys()) {
    if (!seen.has(id)) deletes.push(id);
  }
  const changed = upserts.length + deletes.length;
  if (
    changed > MAX_DELTA_BLOCKS &&
    changed > newContent.length * MAX_DELTA_RATIO
  ) {
    return null;
  }
  // 顺序：与基线逐位比对；有增删时顺序必然变化（长度不同或错位），
  // 统一带 order，应用方按 order 组装，不猜插入位置。
  let order: string[] | null = null;
  if (newOrder.length !== baseContent.length) {
    order = newOrder;
  } else {
    for (let i = 0; i < newOrder.length; i++) {
      if (newOrder[i] !== blockId(baseContent[i])) {
        order = newOrder;
        break;
      }
    }
  }
  return { baseUpdatedAt, upserts, deletes, order };
}

/** 把 delta 应用到基线内容（版本增量快照恢复/校验共用）。
 *  基线缺块或 order 引用未知块时抛错——调用方降级整页/报错，
 *  不静默拼出残缺文档。 */
export function applyDelta(baseContent: unknown, delta: BlockDelta): unknown[] {
  if (!Array.isArray(baseContent)) throw new Error("delta 基线不是块数组");
  const byId = new Map<string, unknown>();
  for (const b of baseContent) {
    const id = blockId(b);
    if (id) byId.set(id, b);
  }
  for (const id of delta.deletes) byId.delete(id);
  for (const b of delta.upserts) {
    const id = blockId(b);
    if (!id) throw new Error("delta upsert 块缺 id");
    byId.set(id, b);
  }
  if (delta.order) {
    return delta.order.map((id) => {
      const b = byId.get(id);
      if (b === undefined) throw new Error(`delta order 引用未知块 ${id}`);
      return b;
    });
  }
  // 顺序未变：按基线序输出（upserts 只可能是原位改内容）
  const out: unknown[] = [];
  for (const b of baseContent) {
    const id = blockId(b);
    if (id && byId.has(id)) out.push(byId.get(id));
  }
  if (out.length !== byId.size) throw new Error("delta 应用后块数不一致");
  return out;
}

/** 块子树纯文本字数（不含空白）：增量调整整页字数缓存用，
 *  口径与 idb.contentChars / 服务端 contentChars 一致（text 字段）。 */
export function blockChars(block: unknown): number {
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
  walk(block);
  return chars;
}

/** delta 是否可能影响双链关系：变更块新旧任一侧含 pageLink 才需刷新。 */
export function deltaTouchesLinks(
  baseContent: unknown,
  delta: BlockDelta,
): boolean {
  const has = (b: unknown) =>
    typeof b === "object" && b !== null && JSON.stringify(b).includes("pageLink");
  if (delta.upserts.some(has)) return true;
  if (!Array.isArray(baseContent)) return true;
  const changedIds = new Set<string>([
    ...delta.deletes,
    ...delta.upserts.map((b) => blockId(b)).filter((x): x is string => !!x),
  ]);
  if (!changedIds.size) return false;
  for (const b of baseContent) {
    const id = blockId(b);
    if (id && changedIds.has(id) && has(b)) return true;
  }
  return false;
}

/* ---------- gzip（版本/快照压缩，CompressionStream 官方 API） ---------- */

export async function gzipJson(value: unknown): Promise<Uint8Array> {
  const text = JSON.stringify(value ?? null);
  const stream = new Blob([text])
    .stream()
    .pipeThrough(new CompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

export async function gunzipJson<T>(bytes: Uint8Array): Promise<T> {
  const stream = new Blob([bytes as BlobPart])
    .stream()
    .pipeThrough(new DecompressionStream("gzip"));
  const text = await new Response(stream).text();
  return JSON.parse(text) as T;
}

export function gzipSupported(): boolean {
  return typeof CompressionStream !== "undefined"
    && typeof DecompressionStream !== "undefined";
}
