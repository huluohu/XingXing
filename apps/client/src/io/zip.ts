// 手写 ZIP（零依赖）：写用 store（不压缩）+ 需要时 ZIP64（条目数
// ≥65535、单文件/偏移 ≥4GB），读支持 store + deflate + ZIP64。
// 导出与导入共用 ZIP_LIMITS：导出超限直接报错说清，不产出自家
// 导入不回来的包。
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

const ZIP64_LIMIT = 0xffffffff;

/** 打包为 ZIP Blob（store 方式，UTF-8 文件名，超限走 ZIP64）。 */
export function createZip(entries: ZipEntry[]): Blob {
  // 与导入同一上限：超了明确报错，不产出导不回来的包
  const totalBytes = entries.reduce((n, e) => n + e.data.length, 0);
  const biggest = entries.reduce((n, e) => Math.max(n, e.data.length), 0);
  const mb = (n: number) => `${Math.round(n / 1024 / 1024)}MB`;
  if (entries.length > ZIP_LIMITS.maxEntries) {
    throw new Error(
      `工作区文件太多（${entries.length} 个，导入上限 ${ZIP_LIMITS.maxEntries}），已停止导出；请先清理回收站/拆分工作区再导出`,
    );
  }
  if (biggest > ZIP_LIMITS.maxEntryBytes) {
    throw new Error(
      `单个文件过大（${mb(biggest)}，导入上限 ${mb(ZIP_LIMITS.maxEntryBytes)}），已停止导出；请先移除过大的附件再导出`,
    );
  }
  if (totalBytes > ZIP_LIMITS.maxTotalBytes) {
    throw new Error(
      `导出总量过大（${mb(totalBytes)}，导入上限 ${mb(ZIP_LIMITS.maxTotalBytes)}），已停止导出；请先清理大附件/回收站再导出`,
    );
  }
  const encoder = new TextEncoder();
  const chunks: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;
  const { time, date } = dosDateTime(Date.now());

  // ZIP64 extra（0x0001）：只写溢出的字段，顺序 解压大小/压缩大小/本地偏移
  const zip64Extra = (values: number[]): Uint8Array => {
    if (!values.length) return new Uint8Array(0);
    const buf = new DataView(new ArrayBuffer(4 + values.length * 8));
    buf.setUint16(0, 0x0001, true);
    buf.setUint16(2, values.length * 8, true);
    values.forEach((v, i) => buf.setBigUint64(4 + i * 8, BigInt(v), true));
    return new Uint8Array(buf.buffer);
  };

  for (const entry of entries) {
    const nameBytes = encoder.encode(entry.name);
    const crc = crc32(entry.data);
    const size64 = entry.data.length >= ZIP64_LIMIT;
    const localExtra = zip64Extra(size64 ? [entry.data.length, entry.data.length] : []);
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true);
    local.setUint16(4, size64 ? 45 : 20, true); // version needed
    local.setUint16(6, 0x0800, true); // UTF-8 flag
    local.setUint16(8, 0, true); // store
    local.setUint16(10, time, true);
    local.setUint16(12, date, true);
    local.setUint32(14, crc, true);
    local.setUint32(18, size64 ? ZIP64_LIMIT : entry.data.length, true);
    local.setUint32(22, size64 ? ZIP64_LIMIT : entry.data.length, true);
    local.setUint16(26, nameBytes.length, true);
    local.setUint16(28, localExtra.length, true);
    chunks.push(new Uint8Array(local.buffer), nameBytes, localExtra, entry.data);

    const offset64 = offset >= ZIP64_LIMIT;
    const cenExtra = zip64Extra([
      ...(size64 ? [entry.data.length, entry.data.length] : []),
      ...(offset64 ? [offset] : []),
    ]);
    const cen = new DataView(new ArrayBuffer(46));
    cen.setUint32(0, 0x02014b50, true);
    cen.setUint16(4, 45, true);
    cen.setUint16(6, size64 || offset64 ? 45 : 20, true);
    cen.setUint16(8, 0x0800, true);
    cen.setUint16(10, 0, true);
    cen.setUint16(12, time, true);
    cen.setUint16(14, date, true);
    cen.setUint32(16, crc, true);
    cen.setUint32(20, size64 ? ZIP64_LIMIT : entry.data.length, true);
    cen.setUint32(24, size64 ? ZIP64_LIMIT : entry.data.length, true);
    cen.setUint16(28, nameBytes.length, true);
    cen.setUint16(30, cenExtra.length, true);
    cen.setUint32(42, offset64 ? ZIP64_LIMIT : offset, true);
    central.push(new Uint8Array(cen.buffer), nameBytes, cenExtra);

    offset += 30 + nameBytes.length + localExtra.length + entry.data.length;
  }

  const centralSize = central.reduce((n, c) => n + c.length, 0);
  const tail: Uint8Array[] = [];
  const need64 =
    entries.length >= 0xffff || centralSize >= ZIP64_LIMIT || offset >= ZIP64_LIMIT;
  if (need64) {
    // ZIP64 EOCD 记录 + 定位器，放在普通 EOCD 之前
    const rec = new DataView(new ArrayBuffer(56));
    rec.setUint32(0, 0x06064b50, true);
    rec.setBigUint64(4, BigInt(44), true); // 记录剩余大小
    rec.setUint16(12, 45, true);
    rec.setUint16(14, 45, true);
    rec.setBigUint64(24, BigInt(entries.length), true);
    rec.setBigUint64(32, BigInt(entries.length), true);
    rec.setBigUint64(40, BigInt(centralSize), true);
    rec.setBigUint64(48, BigInt(offset), true);
    const loc = new DataView(new ArrayBuffer(20));
    loc.setUint32(0, 0x07064b50, true);
    loc.setBigUint64(8, BigInt(offset + centralSize), true);
    loc.setUint32(16, 1, true); // 总盘数
    tail.push(new Uint8Array(rec.buffer), new Uint8Array(loc.buffer));
  }
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, Math.min(entries.length, 0xffff), true);
  end.setUint16(10, Math.min(entries.length, 0xffff), true);
  end.setUint32(12, Math.min(centralSize, ZIP64_LIMIT), true);
  end.setUint32(16, Math.min(offset, ZIP64_LIMIT), true);
  tail.push(new Uint8Array(end.buffer));

  return new Blob([...chunks, ...central, ...tail] as BlobPart[], {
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
  let count = view.getUint16(eocd + 10, true);
  let pos = view.getUint32(eocd + 16, true);
  // ZIP64：普通 EOCD 字段溢出（0xFFFF/0xFFFFFFFF）时经定位器读真值
  if (
    count === 0xffff ||
    pos === ZIP64_LIMIT ||
    view.getUint32(eocd + 12, true) === ZIP64_LIMIT
  ) {
    const loc = eocd - 20;
    if (loc < 0 || view.getUint32(loc, true) !== 0x07064b50) {
      throw new Error("ZIP64 目录定位失败，文件可能已损坏");
    }
    const rec = Number(view.getBigUint64(loc + 8, true));
    if (view.getUint32(rec, true) !== 0x06064b50) {
      throw new Error("ZIP64 目录记录损坏，文件可能已损坏");
    }
    count = Number(view.getBigUint64(rec + 32, true));
    pos = Number(view.getBigUint64(rec + 48, true));
  }
  if (count > ZIP_LIMITS.maxEntries) {
    throw new Error(`ZIP 内文件太多（${count} 个，上限 ${ZIP_LIMITS.maxEntries}），已拒绝导入`);
  }
  const decoder = new TextDecoder();
  const out: ZipEntry[] = [];
  let totalBytes = 0;

  for (let n = 0; n < count; n++) {
    if (view.getUint32(pos, true) !== 0x02014b50) break;
    const method = view.getUint16(pos + 10, true);
    let compSize = view.getUint32(pos + 20, true);
    let declaredSize = view.getUint32(pos + 24, true);
    let localOffset64 = view.getUint32(pos + 42, true);
    // ZIP64 extra（0x0001）：溢出字段按 解压/压缩/本地偏移 顺序给真值
    {
      const extraStart = pos + 46 + view.getUint16(pos + 28, true);
      const extraEnd = extraStart + view.getUint16(pos + 30, true);
      let p = extraStart;
      while (p + 4 <= extraEnd) {
        const tag = view.getUint16(p, true);
        const len = view.getUint16(p + 2, true);
        if (tag === 0x0001) {
          let q = p + 4;
          const take = () => {
            const v = Number(view.getBigUint64(q, true));
            q += 8;
            return v;
          };
          if (declaredSize === ZIP64_LIMIT) declaredSize = take();
          if (compSize === ZIP64_LIMIT) compSize = take();
          if (localOffset64 === ZIP64_LIMIT) localOffset64 = take();
        }
        p += 4 + len;
      }
    }
    // 中央目录声明的解压大小先预检（声明可伪造，解压后还要实测）
    if (declaredSize > ZIP_LIMITS.maxEntryBytes) {
      throw new Error("ZIP 内单个文件解压后过大，已拒绝导入");
    }
    const nameLen = view.getUint16(pos + 28, true);
    const extraLen = view.getUint16(pos + 30, true);
    const commentLen = view.getUint16(pos + 32, true);
    const localOffset = localOffset64;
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
