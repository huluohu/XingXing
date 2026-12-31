// 手写 ZIP（零依赖）：写用 store（不压缩），读支持 store + deflate。
// 取舍：fflate 解包约 30KB+，且导入包（Notion 导出）是 deflate、导出包
// 以文本/图片为主 store 体积可接受；用浏览器原生 DecompressionStream 解压，
// 整包零新增依赖。导出 ZIP 比压缩版大（文本约 2–3 倍），换来的是无依赖、
// 可审计、双端（Web/Tauri WebView）行为一致。

export interface ZipEntry {
  name: string;
  data: Uint8Array;
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(data: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < data.length; i++) {
    c = CRC_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function dosDateTime(ts: number): { time: number; date: number } {
  const d = new Date(ts);
  const time =
    (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
  const date =
    ((Math.max(1980, d.getFullYear()) - 1980) << 9) |
    ((d.getMonth() + 1) << 5) |
    d.getDate();
  return { time, date };
}

/** 打包为 ZIP Blob（store 方式，UTF-8 文件名）。 */
export function createZip(entries: ZipEntry[]): Blob {
  const encoder = new TextEncoder();
  const chunks: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;
  const { time, date } = dosDateTime(Date.now());

  for (const entry of entries) {
    const nameBytes = encoder.encode(entry.name);
    const crc = crc32(entry.data);
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true);
    local.setUint16(4, 20, true); // version needed
    local.setUint16(6, 0x0800, true); // UTF-8 flag
    local.setUint16(8, 0, true); // store
    local.setUint16(10, time, true);
    local.setUint16(12, date, true);
    local.setUint32(14, crc, true);
    local.setUint32(18, entry.data.length, true);
    local.setUint32(22, entry.data.length, true);
    local.setUint16(26, nameBytes.length, true);
    local.setUint16(28, 0, true);
    chunks.push(new Uint8Array(local.buffer), nameBytes, entry.data);

    const cen = new DataView(new ArrayBuffer(46));
    cen.setUint32(0, 0x02014b50, true);
    cen.setUint16(4, 20, true);
    cen.setUint16(6, 20, true);
    cen.setUint16(8, 0x0800, true);
    cen.setUint16(10, 0, true);
    cen.setUint16(12, time, true);
    cen.setUint16(14, date, true);
    cen.setUint32(16, crc, true);
    cen.setUint32(20, entry.data.length, true);
    cen.setUint32(24, entry.data.length, true);
    cen.setUint16(28, nameBytes.length, true);
    cen.setUint32(42, offset, true);
    central.push(new Uint8Array(cen.buffer), nameBytes);

    offset += 30 + nameBytes.length + entry.data.length;
  }

  const centralSize = central.reduce((n, c) => n + c.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, entries.length, true);
  end.setUint16(10, entries.length, true);
  end.setUint32(12, centralSize, true);
  end.setUint32(16, offset, true);

  return new Blob([...chunks, ...central, new Uint8Array(end.buffer)] as BlobPart[], {
    type: "application/zip",
  });
}

/** ZIP 导入上限（防 zip 炸弹耗内存）：条目数 / 单条解压 / 解压总量。 */
export const ZIP_LIMITS = {
  maxEntries: 5000,
  maxEntryBytes: 100 * 1024 * 1024,
  maxTotalBytes: 512 * 1024 * 1024,
} as const;

async function inflateRaw(data: Uint8Array, cap: number): Promise<Uint8Array> {
  const stream = new DecompressionStream("deflate-raw");
  const reader = new Blob([data as BlobPart]).stream().pipeThrough(stream).getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > cap) {
      await reader.cancel().catch(() => {});
      throw new Error("ZIP 内单个文件解压后过大，已拒绝导入");
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) { out.set(c, off); off += c.length; }
  return out;
}

/**
 * 解包 ZIP（Notion 导出包等）：解析中央目录，逐条 store/deflate 还原。
 * 目录条目与 __MACOSX 垃圾跳过；单条失败抛错带文件名，调用方记对账。
 */
export async function readZip(file: Blob): Promise<ZipEntry[]> {
  const buf = new Uint8Array(await file.arrayBuffer());
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  // 从尾部找 EOCD（注释最长 64K）
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 65536); i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error("不是有效的 ZIP 文件");
  const count = view.getUint16(eocd + 10, true);
  if (count > ZIP_LIMITS.maxEntries) {
    throw new Error(`ZIP 内文件太多（${count} 个，上限 ${ZIP_LIMITS.maxEntries}），已拒绝导入`);
  }
  let pos = view.getUint32(eocd + 16, true);
  const decoder = new TextDecoder();
  const out: ZipEntry[] = [];
  let totalBytes = 0;

  for (let n = 0; n < count; n++) {
    if (view.getUint32(pos, true) !== 0x02014b50) break;
    const method = view.getUint16(pos + 10, true);
    const compSize = view.getUint32(pos + 20, true);
    const declaredSize = view.getUint32(pos + 24, true);
    // 中央目录声明的解压大小先预检（声明可伪造，解压后还要实测）
    if (declaredSize > ZIP_LIMITS.maxEntryBytes) {
      throw new Error("ZIP 内单个文件解压后过大，已拒绝导入");
    }
    const nameLen = view.getUint16(pos + 28, true);
    const extraLen = view.getUint16(pos + 30, true);
    const commentLen = view.getUint16(pos + 32, true);
    const localOffset = view.getUint32(pos + 42, true);
    const name = decoder.decode(buf.subarray(pos + 46, pos + 46 + nameLen));
    pos += 46 + nameLen + extraLen + commentLen;
    if (name.endsWith("/") || name.startsWith("__MACOSX/")) continue;

    const lNameLen = view.getUint16(localOffset + 26, true);
    const lExtraLen = view.getUint16(localOffset + 28, true);
    const dataStart = localOffset + 30 + lNameLen + lExtraLen;
    const comp = buf.subarray(dataStart, dataStart + compSize);
    let data: Uint8Array;
    if (method === 0) data = new Uint8Array(comp);
    else if (method === 8) data = await inflateRaw(comp, ZIP_LIMITS.maxEntryBytes);
    else throw new Error(`「${name}」压缩方式不支持（method ${method}）`);
    if (data.length > ZIP_LIMITS.maxEntryBytes) {
      throw new Error("ZIP 内单个文件解压后过大，已拒绝导入");
    }
    totalBytes += data.length;
    if (totalBytes > ZIP_LIMITS.maxTotalBytes) {
      throw new Error("ZIP 解压总量过大，已拒绝导入");
    }
    out.push({ name, data });
  }
  return out;
}
