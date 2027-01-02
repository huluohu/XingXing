// 导入导出编排：工作区 ZIP 导出、Markdown/Notion 包导入 + 对账报告。
import { humanizeError } from "../errors";
import type {
  CellValue,
  DatabaseDef,
  PageMeta,
  PropertyDef,
  PropertyType,
  Storage,
} from "@migu/core";
import {
  pageToHtml,
  pageToMarkdown,
  parseCsv,
  parseMarkdown,
  toCsv,
} from "./markdown";
import { createZip, readZip, type ZipEntry } from "./zip";
import { prepareSave, safeName, type PreparedSave, type SaveResult } from "./save";

export { downloadBlob, safeName } from "./save";
export type { SaveResult } from "./save";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/* ---------- 单页导出 ---------- */

export interface ExportPageOptions {
  /** attachment:<id> → 可展开的外链/公开直链（图床二期）；无则取字节内嵌。 */
  expandExternalUrl?: (id: string) => Promise<string | null>;
  /** 附件取字节覆盖（单机图床回源下载）；缺省 storage.getAttachment。 */
  attachmentBytes?: (id: string) => Promise<ArrayBuffer | null>;
  /** 调用方在用户手势内预取的保存位置；缺省本函数开头预取。 */
  prepared?: Promise<PreparedSave>;
}

const EXT_MIME: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
  pdf: "application/pdf",
  bin: "application/octet-stream",
};

function bytesToDataUrl(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return `data:${EXT_MIME[sniffExt(bytes)] ?? "application/octet-stream"};base64,${btoa(binary)}`;
}

/**
 * 正文里 attachment:<id> 的导出解析：有公开外链用外链，否则取字节
 * 内嵌 data URL——单页 HTML/PDF/MD 是独立文件，留 attachment: 引用
 * 打开必然断链。取不到的 id 进 failures，调用方在文末明示，不静默。
 */
export async function resolveAttachmentUrls(
  storage: Storage,
  content: unknown,
  opts: ExportPageOptions = {},
): Promise<{ urls: Map<string, string>; failures: string[] }> {
  const text = JSON.stringify(content ?? "");
  const ids = new Set(
    [...text.matchAll(/attachment:([0-9a-fA-F-]{36,64})/g)].map((m) => m[1]),
  );
  const urls = new Map<string, string>();
  const failures: string[] = [];
  for (const id of ids) {
    const external = opts.expandExternalUrl
      ? await opts.expandExternalUrl(id).catch(() => null)
      : null;
    if (external) {
      urls.set(id, external);
      continue;
    }
    try {
      const buf = opts.attachmentBytes
        ? await opts.attachmentBytes(id)
        : await storage.getAttachment(id);
      if (buf && buf.byteLength > 0) {
        urls.set(id, bytesToDataUrl(new Uint8Array(buf)));
        continue;
      }
    } catch {
      /* 落到 failures 明示 */
    }
    failures.push(id);
  }
  return { urls, failures };
}

export async function exportPage(
  storage: Storage,
  page: PageMeta,
  pages: PageMeta[],
  format: "md" | "html",
  exportOpts: ExportPageOptions = {},
): Promise<SaveResult> {
  const filename = `${safeName(page.title)}.${format}`;
  // 先选保存位置再生成内容：附件取字节耗时不会让 picker 手势过期，
  // 用户取消也不白生成。
  const prepared = await (exportOpts.prepared ?? prepareSave(filename));
  if (prepared.cancelled) return { status: "cancelled" };
  const doc = await storage.getPageDoc(page.id);
  const byId = new Map(pages.map((p) => [p.id, p]));
  const { urls: expanded, failures } = await resolveAttachmentUrls(
    storage,
    doc?.content,
    exportOpts,
  );
  const opts = {
    pageTitle: (id: string) => {
      const target = byId.get(id);
      return target && target.deletedAt === null ? target.title || "无标题" : null;
    },
    imageUrl: (url: string): string => {
      const id = url.match(/^attachment:([0-9a-fA-F-]{36,64})$/)?.[1];
      return (id && expanded.get(id)) || url;
    },
  };
  let text =
    format === "md"
      ? pageToMarkdown(page.title, doc?.content, opts)
      : pageToHtml(page.title, doc?.content, opts);
  if (failures.length) {
    const note = `以下附件未能内嵌（已删除或取不到），导出文件中仍是 attachment: 引用：${failures
      .map((id) => `attachment:${id}`)
      .join("、")}`;
    text +=
      format === "md"
        ? `\n\n> ⚠️ ${note}\n`
        : `\n<p>⚠️ ${note}</p>\n`;
  }
  return prepared.save(
    new Blob([text], { type: format === "md" ? "text/plain;charset=utf-8" : "text/html;charset=utf-8" }),
  );
}

/* ---------- 工作区 ZIP 导出 ---------- */

const MIME_EXT: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/svg+xml": "svg",
};

export interface ExportAttachmentFailure {
  /** 附件 id（attachment:<id> / 签名 URL 里的 id）。 */
  id: string;
  reason: string;
}

/** 附件字节魔数嗅探扩展名（导出打包用，判定不了给 bin）。 */
function sniffExt(bytes: Uint8Array): string {
  const head = [...bytes.slice(0, 12)];
  const ascii = (from: number, to: number) =>
    String.fromCharCode(...head.slice(from, to));
  if (head[0] === 0x89 && ascii(1, 4) === "PNG") return "png";
  if (head[0] === 0xff && head[1] === 0xd8) return "jpg";
  if (ascii(0, 4) === "GIF8") return "gif";
  if (ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP") return "webp";
  if (ascii(0, 4) === "%PDF") return "pdf";
  if (ascii(0, 5) === "<?xml" || ascii(0, 4) === "<svg") return "svg";
  return "bin";
}

/**
 * 全工作区导出：每页一个 MD、按页面树目录（有子页的页放进同名文件夹），
 * 数据库导出 CSV（行页 MD 在库文件夹内）。图片默认打包进 assets/：
 * data: 直接抽字节；附件引用（attachment:<id> / 本站签名 URL，含
 * S3 后端附件）经 storage.getAttachment 取字节打包，MD 改相对引用。
 * 取不到的逐项记入 attachmentFailures 并在 ZIP 内附「导出失败报告.txt」，
 * MD 里保留原引用，不静默缺图。外链图片保持原链接。
 */
export interface ExportWorkspaceOptions {
  /** 保留外链不打包（默认 false：外置附件下载打包进 assets/）。 */
  keepExternal?: boolean;
  /** 附件取字节覆盖（单机图床回源下载）；缺省 storage.getAttachment。 */
  attachmentBytes?: (id: string) => Promise<ArrayBuffer | null>;
  /** attachment:<id> → 外链/公开直链（keepExternal 时展开）。 */
  expandExternalUrl?: (id: string) => Promise<string | null>;
}

export async function exportWorkspace(
  storage: Storage,
  workspaceName: string,
  pages: PageMeta[],
  exportOpts: ExportWorkspaceOptions = {},
): Promise<{
  blob: Blob;
  filename: string;
  pageCount: number;
  attachmentsPackaged: number;
  attachmentFailures: ExportAttachmentFailure[];
}> {
  const alive = pages.filter((p) => p.deletedAt === null);
  const byId = new Map(alive.map((p) => [p.id, p]));
  const childrenOf = new Map<string, PageMeta[]>();
  for (const p of alive) {
    if (p.kind === "row") continue;
    const key = p.parentId ?? "";
    childrenOf.set(key, [...(childrenOf.get(key) ?? []), p]);
  }
  for (const list of childrenOf.values()) {
    list.sort((a, b) => a.sortOrder - b.sortOrder || a.createdAt - b.createdAt);
  }

  const entries: ZipEntry[] = [];
  const usedPaths = new Set<string>();
  const uniquePath = (path: string): string => {
    if (!usedPaths.has(path)) {
      usedPaths.add(path);
      return path;
    }
    const dot = path.lastIndexOf(".");
    for (let i = 2; ; i++) {
      const candidate =
        dot > 0 ? `${path.slice(0, dot)} (${i})${path.slice(dot)}` : `${path} (${i})`;
      if (!usedPaths.has(candidate)) {
        usedPaths.add(candidate);
        return candidate;
      }
    }
  };

  let assetSeq = 0;
  const assetEntries: ZipEntry[] = [];
  // 附件引用先占位、MD 生成完再统一取字节打包（imageUrl 回调是同步的）：
  // 占位符带附件 id 与页面目录深度，成功换相对 assets/ 引用，
  // 失败换回原引用并逐项报告。同一附件多处引用只打包一份。
  const pendingAttachments = new Map<
    string,
    { original: string; placeholders: { token: string; depth: number }[] }
  >();
  let placeholderSeq = 0;
  const extractImage = (pageDir: string) => (url: string): string => {
    const depth = pageDir ? pageDir.split("/").length : 0;
    const match = url.match(/^data:([^;,]+);base64,(.*)$/s);
    if (match) {
      assetSeq += 1;
      const ext = MIME_EXT[match[1]] ?? "bin";
      const name = `assets/image-${assetSeq}.${ext}`;
      const binary = atob(match[2]);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      assetEntries.push({ name, data: bytes });
      return `${"../".repeat(depth)}${name}`;
    }
    const attId =
      url.match(/^attachment:([0-9a-fA-F-]{36,64})$/)?.[1] ??
      url.match(/\/api\/attachments\/([0-9a-fA-F-]{36})/)?.[1];
    if (!attId) return url; // 外链图片保持原链接
    placeholderSeq += 1;
    const token = `migu-export-attachment-${placeholderSeq}`;
    const entry = pendingAttachments.get(attId) ?? {
      original: url,
      placeholders: [],
    };
    entry.placeholders.push({ token, depth });
    pendingAttachments.set(attId, entry);
    return token;
  };

  const pageTitle = (id: string) => {
    const target = byId.get(id);
    return target ? target.title || "无标题" : null;
  };

  const writePage = async (page: PageMeta, dir: string, depth = 0): Promise<void> => {
    if (depth > 64) return; // 页面树异常深嵌套时截断，防栈溢出
    const name = safeName(page.title);
    const kids = childrenOf.get(page.id) ?? [];
    const isDb = page.kind === "database";
    // 有子页或数据库：本页进同名文件夹，子页/行页/CSV 与之同目录
    const pageDir = kids.length > 0 || isDb ? (dir ? `${dir}/${name}` : name) : dir;
    const doc = await storage.getPageDoc(page.id);
    const md = pageToMarkdown(page.title, doc?.content, {
      pageTitle,
      imageUrl: extractImage(pageDir),
    });
    entries.push({
      name: uniquePath(pageDir ? `${pageDir}/${name}.md` : `${name}.md`),
      data: encoder.encode(md),
    });
    if (isDb) {
      const data = await storage.getDatabase(page.id);
      if (data) {
        const header = ["名称", ...data.def.properties.map((p) => p.name)];
        const rows = data.rows.map((row) => [
          row.page.title,
          ...data.def.properties.map((prop) =>
            cellToText(row.values[prop.id], prop, pageTitle),
          ),
        ]);
        entries.push({
          name: uniquePath(`${pageDir}/${name}.csv`),
          data: encoder.encode("\uFEFF" + toCsv([header, ...rows])),
        });
        for (const row of data.rows) {
          const rowDoc = await storage.getPageDoc(row.page.id);
          const rowMd = pageToMarkdown(row.page.title, rowDoc?.content, {
            pageTitle,
            imageUrl: extractImage(pageDir),
          });
          entries.push({
            name: uniquePath(`${pageDir}/${safeName(row.page.title)}.md`),
            data: encoder.encode(rowMd),
          });
        }
      }
    }
    for (const kid of kids) await writePage(kid, pageDir, depth + 1);
  };

  for (const root of childrenOf.get("") ?? []) await writePage(root, "");

  // 附件打包：逐个取字节（S3 后端经服务端代理读回），失败逐项报告
  const attachmentFailures: ExportAttachmentFailure[] = [];
  let attachmentsPackaged = 0;
  const replacements = new Map<string, string>();
  for (const [attId, pending] of pendingAttachments) {
    // 保留外链选项：有外链/公开直链就展开进 MD，不打包
    if (exportOpts.keepExternal && exportOpts.expandExternalUrl) {
      const url = await exportOpts.expandExternalUrl(attId).catch(() => null);
      if (url) {
        for (const p of pending.placeholders) replacements.set(p.token, url);
        continue;
      }
    }
    let bytes: Uint8Array | null = null;
    let reason = "";
    try {
      const buf = exportOpts.attachmentBytes
        ? await exportOpts.attachmentBytes(attId)
        : await storage.getAttachment(attId);
      if (buf && buf.byteLength > 0) bytes = new Uint8Array(buf);
      else reason = "附件字节取不到（已删除、后端不可达或无权限）";
    } catch (e) {
      reason = humanizeError(e, "附件读取失败");
    }
    if (bytes) {
      assetSeq += 1;
      const name = `assets/image-${assetSeq}.${sniffExt(bytes)}`;
      assetEntries.push({ name, data: bytes });
      attachmentsPackaged += 1;
      for (const p of pending.placeholders) {
        replacements.set(p.token, `${"../".repeat(p.depth)}${name}`);
      }
    } else {
      attachmentFailures.push({ id: attId, reason });
      for (const p of pending.placeholders) {
        replacements.set(p.token, pending.original);
      }
    }
  }
  if (replacements.size) {
    for (const entry of entries) {
      if (!entry.name.endsWith(".md")) continue;
      let text = decoder.decode(entry.data);
      let changed = false;
      for (const [token, replacement] of replacements) {
        if (text.includes(token)) {
          text = text.split(token).join(replacement);
          changed = true;
        }
      }
      if (changed) entry.data = encoder.encode(text);
    }
  }
  entries.push(...assetEntries);
  if (attachmentFailures.length) {
    const report = [
      `导出附件失败报告（${attachmentFailures.length} 项）`,
      "以下附件未能打包进 assets/，Markdown 里保留了原引用；",
      "修复后（恢复附件/后端配置）重新导出即可。",
      "",
      ...attachmentFailures.map((f) => `- attachment:${f.id}：${f.reason}`),
      "",
    ].join("\n");
    entries.push({ name: "导出失败报告.txt", data: encoder.encode(report) });
  }
  return {
    blob: createZip(entries),
    filename: `${safeName(workspaceName)}-导出.zip`,
    pageCount: alive.length,
    attachmentsPackaged,
    attachmentFailures,
  };
}

function cellToText(
  value: CellValue,
  prop: PropertyDef,
  pageTitle?: (id: string) => string | null | undefined,
): string {
  if (value === null || value === undefined) return "";
  if (prop.type === "select") {
    return prop.options?.find((o) => o.id === value)?.name ?? "";
  }
  if (prop.type === "multiSelect" && Array.isArray(value)) {
    return value
      .map((id) => prop.options?.find((o) => o.id === id)?.name ?? "")
      .filter(Boolean)
      .join(", ");
  }
  if (prop.type === "relation" && Array.isArray(value)) {
    return value.map((id) => pageTitle?.(id) ?? id).join(", ");
  }
  if (prop.type === "rollup") return ""; // 汇总为实时计算，不落库
  if (prop.type === "checkbox") return value ? "Yes" : "No";
  return String(value);
}

/* ---------- 导入 ---------- */

export interface ImportReport {
  /** 识别出的来源（语雀/思源），普通 MD/Notion 包为 null。 */
  source: string | null;
  /** 实际嵌入正文的图片附件数（对账用）。 */
  attachments: number;
  createdPages: number;
  createdDatabases: number;
  createdRows: number;
  failed: { name: string; reason: string }[];
  skipped: { name: string; reason: string }[];
  details: string[];
}

const IMAGE_MIME: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
  bmp: "image/bmp",
};

/** Notion 导出文件名带 32 位 hex id 后缀，剥掉。 */
function stripNotionId(name: string): string {
  return name.replace(/\s+[0-9a-f]{32}$/i, "").trim();
}

function baseName(path: string): string {
  return path.split("/").pop() ?? path;
}
function dirName(path: string): string {
  const idx = path.lastIndexOf("/");
  return idx >= 0 ? path.slice(0, idx) : "";
}
function extOf(path: string): string {
  const idx = path.lastIndexOf(".");
  return idx >= 0 ? path.slice(idx + 1).toLowerCase() : "";
}

const OPTION_COLORS = [
  "gray", "brown", "orange", "yellow", "green",
  "blue", "purple", "pink", "red",
];

function inferProperty(
  name: string,
  values: string[],
): { type: PropertyType } {
  const filled = values.filter((v) => v.trim() !== "");
  if (filled.length === 0) return { type: "text" };
  if (filled.every((v) => /^(yes|no|true|false)$/i.test(v.trim()))) {
    return { type: "checkbox" };
  }
  if (filled.every((v) => /^-?\d+(\.\d+)?$/.test(v.trim()))) {
    return { type: "number" };
  }
  if (filled.every((v) => /^\d{4}-\d{2}-\d{2}/.test(v.trim()))) {
    return { type: "date" };
  }
  if (filled.every((v) => /^https?:\/\//.test(v.trim()))) {
    return { type: "url" };
  }
  const distinct = new Set(filled.map((v) => v.trim()));
  if (
    distinct.size <= 12 &&
    distinct.size < filled.length &&
    filled.every((v) => v.trim().length <= 24 && !v.includes(","))
  ) {
    return { type: "select" };
  }
  if (filled.some((v) => v.includes(","))) return { type: "multiSelect" };
  return { type: "text" };
}

/* ---------- 语雀 / 思源导入预处理 ----------
 * 语雀导出包：Markdown + 附件目录（图片多为 CDN 外链或相对附件），
 * 正文带 HTML 残留（<br>、锚点、<img>、::: 提示容器、frontmatter）。
 * 思源导出：.sy.zip（笔记本目录 + .sy JSON 文档 + assets/）或
 * Markdown 包（MD + assets/，带块引用 ((id "标题")) 与 IAL 属性行）。
 * 预处理把两者都归一成「MD + 图片附件」再走既有导入管线，页面树
 * 按目录/文档父子关系建，报告里对账来源与附件数。 */

type SyNode = Record<string, unknown> & {
  Type?: string;
  Data?: string;
  Children?: SyNode[];
  Properties?: Record<string, string>;
};

function syInline(node: SyNode | undefined): string {
  if (!node) return "";
  const kids = (node.Children ?? []).map(syInline).join("");
  switch (node.Type) {
    case "NodeText":
      return node.Data ?? "";
    case "NodeTextMark": {
      const text = String(node.TextMarkTextContent ?? kids);
      const types = String(node.TextMarkType ?? "");
      if (types.includes("block-ref")) return `[[${text}]]`;
      if (types.includes("a") && node.TextMarkAHref) {
        return `[${text}](${String(node.TextMarkAHref)})`;
      }
      if (types.includes("code")) return `\`${text}\``;
      if (types.includes("strong")) return `**${text}**`;
      if (types.includes("em")) return `*${text}*`;
      if (types.includes("s")) return `~~${text}~~`;
      return text;
    }
    case "NodeLink": {
      const dest = String(node.LinkDest ?? "");
      return dest ? `[${kids || dest}](${dest})` : kids;
    }
    case "NodeImage": {
      // 思源图片：子树里找 LinkDest（assets/xxx.png 或外链）
      const findDest = (n: SyNode): string => {
        if (n.LinkDest) return String(n.LinkDest);
        for (const c of n.Children ?? []) {
          const d = findDest(c);
          if (d) return d;
        }
        return "";
      };
      const dest = findDest(node);
      return dest ? `![](${dest})` : "";
    }
    case "NodeInlineMath":
      return `$${String(node.MathContent ?? kids)}$`;
    case "NodeBlockRef":
      return `[[${kids}]]`;
    case "NodeKramdownSpanIAL":
    case "NodeKramdownBlockIAL":
      return "";
    default:
      return kids || (node.Data ?? "");
  }
}

function syBlocks(nodes: SyNode[] | undefined, depth = 0): string[] {
  const lines: string[] = [];
  for (const node of nodes ?? []) {
    const kids = node.Children ?? [];
    switch (node.Type) {
      case "NodeHeading": {
        const level = Math.min(6, Math.max(1, Number(node.HeadingLevel ?? 1)));
        lines.push(`${"#".repeat(level)} ${kids.map(syInline).join("")}`, "");
        break;
      }
      case "NodeParagraph": {
        const text = kids.map(syInline).join("").trim();
        if (text) lines.push(text, "");
        break;
      }
      case "NodeList": {
        const listData = (node.ListData ?? {}) as Record<string, unknown>;
        const ordered = Number(listData.Typ ?? 0) === 1;
        let n = Number(listData.Start ?? 1);
        for (const item of kids) {
          const itemKids = item.Children ?? [];
          const first = itemKids[0];
          const checked =
            (item.ListData as Record<string, unknown> | undefined)?.Checked ??
            listData.Checked;
          const marker =
            Number(listData.Typ ?? 0) === 3 || checked !== undefined
              ? `- [${checked ? "x" : " "}]`
              : ordered
                ? `${n++}.`
                : "-";
          const head =
            first?.Type === "NodeParagraph"
              ? (first.Children ?? []).map(syInline).join("")
              : "";
          lines.push(`${"  ".repeat(depth)}${marker} ${head}`);
          const rest = head ? itemKids.slice(1) : itemKids;
          for (const sub of rest) {
            if (sub.Type === "NodeList") {
              lines.push(...syBlocks([sub], depth + 1));
            } else {
              lines.push(...syBlocks([sub], depth).map((l) => (l ? `  ${l}` : l)));
            }
          }
        }
        lines.push("");
        break;
      }
      case "NodeBlockquote": {
        for (const l of syBlocks(kids, depth)) {
          lines.push(l ? `> ${l}` : ">");
        }
        lines.push("");
        break;
      }
      case "NodeCodeBlock": {
        const code = kids.map((k) => k.Data ?? syInline(k)).join("");
        lines.push("```" + String(node.CodeBlockInfo ?? ""), code.replace(/\n$/, ""), "```", "");
        break;
      }
      case "NodeMathBlock": {
        const tex = String(
          node.MathBlockContent ?? kids.map((k) => k.Data ?? "").join(""),
        );
        lines.push("$$", tex.trim(), "$$", "");
        break;
      }
      case "NodeTable": {
        const rows: string[][] = [];
        const collectRows = (n: SyNode) => {
          if (n.Type === "NodeTableRow") {
            rows.push(
              (n.Children ?? []).map((cell) =>
                (cell.Children ?? []).map(syInline).join("").replace(/\|/g, "\\|"),
              ),
            );
            return;
          }
          for (const c of n.Children ?? []) collectRows(c);
        };
        collectRows(node);
        if (rows.length) {
          const width = Math.max(...rows.map((r) => r.length));
          const pad = (r: string[]) =>
            `| ${Array.from({ length: width }, (_, i) => r[i] ?? "").join(" | ")} |`;
          lines.push(pad(rows[0]));
          lines.push(`| ${Array.from({ length: width }, () => "---").join(" | ")} |`);
          for (const r of rows.slice(1)) lines.push(pad(r));
          lines.push("");
        }
        break;
      }
      case "NodeThematicBreak":
        lines.push("---", "");
        break;
      case "NodeHTMLBlock": {
        const html = String(node.HTMLBlockContent ?? kids.map((k) => k.Data ?? "").join(""));
        const text = html.replace(/<[^>]+>/g, "").trim();
        if (text) lines.push(text, "");
        break;
      }
      case "NodeSuperBlock":
      case "NodeBlockquote2":
        lines.push(...syBlocks(kids, depth));
        break;
      case "NodeKramdownBlockIAL":
      case "NodeBlockQueryEmbed":
        break;
      default: {
        const text = kids.map(syInline).join("").trim();
        if (text) lines.push(text, "");
        else if (kids.length) lines.push(...syBlocks(kids, depth));
      }
    }
  }
  return lines;
}

/** .sy 文档 JSON → Markdown（H1 标题 + 正文）。 */
function syToMarkdown(entry: ZipEntry): { title: string; markdown: string } {
  const doc = JSON.parse(decoder.decode(entry.data)) as SyNode;
  const title =
    doc.Properties?.title?.trim() ||
    baseName(entry.name).replace(/\.sy$/i, "");
  const body = syBlocks(doc.Children).join("\n").replace(/\n{3,}/g, "\n\n").trim();
  return { title, markdown: `# ${title}\n\n${body}\n` };
}

/** 语雀/思源 Markdown 清洗：frontmatter、HTML 残留、块引用、IAL。 */
export function cleanImportedMarkdown(md: string): string {
  let text = md.replace(/\r\n?/g, "\n");
  // frontmatter：取 title 补 H1，其余丢弃
  const fm = text.match(/^---\n([\s\S]*?)\n---\n?/);
  if (fm) {
    const titleMatch = fm[1].match(/^title:\s*["']?(.+?)["']?\s*$/m);
    text = text.slice(fm[0].length);
    if (titleMatch && !/^#\s/m.test(text.slice(0, 200))) {
      text = `# ${titleMatch[1].trim()}\n\n${text}`;
    }
  }
  text = text
    // 思源块引用 ((id "标题")) / ((id '标题')) → 双链
    .replace(/\(\([0-9a-zA-Z-]+ ["']([^"']+)["']\)\)/g, "[[$1]]")
    // 思源 IAL 属性行 {: id="..." ...}
    .replace(/^\{:[^}]*\}\s*$/gm, "")
    // 语雀锚点与注释
    .replace(/<a\s+name="[^"]*"\s*><\/a>/g, "")
    .replace(/<!--[\s\S]*?-->/g, "")
    // HTML 图片 → Markdown 图片
    .replace(
      /<img[^>]*\ssrc="([^"]+)"[^>]*>/gi,
      (_m, src: string) => `![](${src})`,
    )
    .replace(/<br\s*\/?>/gi, "\n")
    // 语雀提示容器 :::info ... ::: → 引用
    .replace(/^:::\s*\w*\s*$/gm, "");
  return text;
}

interface PreprocessResult {
  entries: ZipEntry[];
  source: string | null;
  notes: string[];
}

/**
 * 导入预处理：识别思源 .sy 包 / 语雀包并归一为 MD+附件。
 * 普通 MD/Notion 包只做 Markdown 清洗（frontmatter/HTML 残留），不改结构。
 */
function preprocessEntries(entries: ZipEntry[]): PreprocessResult {
  const notes: string[] = [];
  const syFiles = entries.filter((e) => extOf(e.name) === "sy");
  if (syFiles.length > 0) {
    // 文档父子关系：子文档在父文档同名目录下（notebook/<父id>/<子id>.sy）
    const byDocDir = new Map<string, ZipEntry>();
    for (const f of syFiles) byDocDir.set(f.name.replace(/\.sy$/i, ""), f);
    const titles = new Map<string, string>();
    const parsed = new Map<string, { title: string; markdown: string }>();
    for (const f of syFiles) {
      try {
        const doc = syToMarkdown(f);
        parsed.set(f.name, doc);
        titles.set(f.name.replace(/\.sy$/i, ""), doc.title);
      } catch {
        notes.push(`思源文档「${f.name}」解析失败，已跳过`);
      }
    }
    const hasChildren = (docDir: string) =>
      syFiles.some((f) => f.name.startsWith(`${docDir}/`));
    const out: ZipEntry[] = [];
    for (const f of syFiles) {
      const doc = parsed.get(f.name);
      if (!doc) continue;
      const docDir = f.name.replace(/\.sy$/i, "");
      const segments = docDir.split("/");
      // 祖先文档标题链（笔记本目录段不是文档，不建页）
      const ancestors: string[] = [];
      for (let i = 1; i < segments.length; i++) {
        const prefix = segments.slice(0, i).join("/");
        const t = titles.get(prefix);
        if (t) ancestors.push(safeName(t));
      }
      const name = safeName(doc.title);
      const dir = ancestors.join("/");
      // 有子文档：放进同名目录作目录页正文（既有管线 dirContentFile 规则）
      const path = hasChildren(docDir)
        ? `${dir ? `${dir}/` : ""}${name}/${name}.md`
        : `${dir ? `${dir}/` : ""}${name}.md`;
      out.push({ name: path, data: encoder.encode(doc.markdown) });
    }
    let assets = 0;
    for (const e of entries) {
      if (extOf(e.name) === "sy") continue;
      if (IMAGE_MIME[extOf(e.name)]) {
        out.push(e);
        assets += 1;
      } else if (!/(^|\/)(conf|temp|history|repo)(\/|$)/.test(e.name)) {
        notes.push(`思源包内文件「${e.name}」未导入（非文档/图片附件）`);
      }
    }
    notes.unshift(
      `识别为思源导出包：${parsed.size} 篇文档、${assets} 个图片附件`,
    );
    return { entries: out, source: "思源", notes };
  }

  const mdFiles = entries.filter((e) => extOf(e.name) === "md");
  const isYuque = mdFiles.some((f) => {
    const text = decoder.decode(f.data.slice(0, 8192));
    return (
      /yuque\.com|cdn\.nlark\.com/.test(text) ||
      /^:::\s*(info|tips|warning|danger)/m.test(text) ||
      /<a\s+name="[a-zA-Z0-9]+"><\/a>/.test(text)
    );
  });
  const cleaned = entries.map((e) =>
    extOf(e.name) === "md"
      ? { name: e.name, data: encoder.encode(cleanImportedMarkdown(decoder.decode(e.data))) }
      : e,
  );
  if (isYuque) {
    const attachments = entries.filter((e) => IMAGE_MIME[extOf(e.name)]).length;
    notes.unshift(
      `识别为语雀导出包：${mdFiles.length} 篇文档、${attachments} 个图片附件（外链图片保留原链接）`,
    );
    return { entries: cleaned, source: "语雀", notes };
  }
  // 思源 Markdown 包（块引用/IAL 特征）同样标注来源
  const isSiyuanMd = mdFiles.some((f) =>
    /\(\([0-9a-zA-Z-]+ ["']/.test(decoder.decode(f.data.slice(0, 8192))),
  );
  if (isSiyuanMd) {
    notes.unshift(`识别为思源 Markdown 包：${mdFiles.length} 篇文档`);
    return { entries: cleaned, source: "思源", notes };
  }
  return { entries: cleaned, source: null, notes };
}

/**
 * 导入一批文件（MD 文件/文件夹/Notion ZIP 解包后统一走这里）。
 * 两遍：先建页面壳（双链可互引），再填内容；CSV 建数据库，
 * 同名 MD 作为行页正文并入，不重复建页。
 */
export async function importEntries(
  storage: Storage,
  workspaceId: string,
  rawEntries: ZipEntry[],
  existingPages: PageMeta[],
): Promise<ImportReport> {
  const preprocessed = preprocessEntries(rawEntries);
  const entries = preprocessed.entries;
  const report: ImportReport = {
    source: null,
    attachments: 0,
    createdPages: 0,
    createdDatabases: 0,
    createdRows: 0,
    failed: [],
    skipped: [],
    details: [],
  };
  report.source = preprocessed.source;
  report.details.push(...preprocessed.notes);
  const mdFiles = entries.filter((e) => extOf(e.name) === "md");
  const csvFiles = entries.filter((e) => extOf(e.name) === "csv");
  const imageMap = new Map<string, ZipEntry>();
  for (const e of entries) {
    const ext = extOf(e.name);
    if (IMAGE_MIME[ext]) imageMap.set(e.name, e);
    else if (ext !== "md" && ext !== "csv") {
      report.skipped.push({ name: e.name, reason: `不支持的文件类型 .${ext || "?"}` });
    }
  }

  const imageDataUrl = (fromDir: string) => (url: string): string => {
    if (/^(https?:|data:)/.test(url)) return url;
    const clean = url.replace(/^\.\//, "");
    const candidates = [
      fromDir ? `${fromDir}/${clean}` : clean,
      clean,
      ...[...imageMap.keys()].filter((k) => baseName(k) === baseName(clean)),
    ];
    for (const key of candidates) {
      const entry = imageMap.get(key);
      if (!entry) continue;
      if (entry.data.length > 8 * 1024 * 1024) {
        report.skipped.push({ name: key, reason: "图片超过 8MB，未嵌入" });
        return url;
      }
      let binary = "";
      entry.data.forEach((byte) => (binary += String.fromCharCode(byte)));
      report.attachments += 1;
      return `data:${IMAGE_MIME[extOf(key)]};base64,${btoa(binary)}`;
    }
    return url;
  };

  // 标题 → pageId（已有页 + 本批新建），双链解析用
  const titleToId = new Map<string, string>();
  for (const p of existingPages) {
    if (p.deletedAt === null && p.title) titleToId.set(p.title, p.id);
  }

  // 目录页：路径目录段建父页；同名 MD（dir/title.md 且 title==dir 末段）作目录页正文
  const dirPageId = new Map<string, string>();
  const dirContentFile = new Map<string, ZipEntry>();
  for (const f of mdFiles) {
    const dir = dirName(f.name);
    const base = stripNotionId(baseName(f.name).replace(/\.md$/i, ""));
    if (dir && stripNotionId(baseName(dir)) === base) {
      dirContentFile.set(dir, f);
    }
  }
  const ensureDirPage = async (dir: string): Promise<string | null> => {
    if (!dir) return null;
    if (dirPageId.has(dir)) return dirPageId.get(dir)!;
    const parentId = await ensureDirPage(dirName(dir));
    const title = stripNotionId(baseName(dir));
    const page = await storage.createPage({ workspaceId, parentId, title });
    dirPageId.set(dir, page.id);
    titleToId.set(title, page.id);
    report.createdPages += 1;
    report.details.push(`页面「${title}」（目录）`);
    return page.id;
  };

  // CSV 先建数据库（行页 MD 匹配需要知道哪些 MD 被行页吸收）
  const rowContentByTitle = new Map<string, ZipEntry>();
  for (const f of mdFiles) {
    const title = stripNotionId(baseName(f.name).replace(/\.md$/i, ""));
    if (!rowContentByTitle.has(title)) rowContentByTitle.set(title, f);
  }
  const absorbedMd = new Set<string>();

  for (const csv of csvFiles) {
    try {
      const rows = parseCsv(decoder.decode(csv.data));
      if (rows.length < 1 || rows[0].length < 1) {
        report.failed.push({ name: csv.name, reason: "CSV 为空或无表头" });
        continue;
      }
      const header = rows[0].map((h) => h.trim() || "未命名列");
      const body = rows.slice(1);
      const dbTitle = stripNotionId(baseName(csv.name).replace(/\.csv$/i, ""));
      const parentId = await ensureDirPage(dirName(csv.name));
      const dbPage = await storage.createPage({
        workspaceId,
        parentId,
        kind: "database",
        title: dbTitle,
      });
      titleToId.set(dbTitle, dbPage.id);
      report.createdDatabases += 1;
      report.details.push(`数据库「${dbTitle}」（${body.length} 行）`);

      const properties: PropertyDef[] = header.slice(1).map((name, i) => {
        const values = body.map((r) => r[i + 1] ?? "");
        const { type } = inferProperty(name, values);
        const prop: PropertyDef = {
          id: crypto.randomUUID(),
          name,
          type,
          width: 160,
          hidden: false,
        };
        if (type === "select" || type === "multiSelect") {
          const names = new Set<string>();
          for (const v of values) {
            for (const part of v.split(",")) {
              const trimmed = part.trim();
              if (trimmed) names.add(trimmed);
            }
          }
          prop.options = [...names].map((optionName, oi) => ({
            id: crypto.randomUUID(),
            name: optionName,
            color: OPTION_COLORS[oi % OPTION_COLORS.length],
          }));
        }
        return prop;
      });
      const viewId = crypto.randomUUID();
      const def: DatabaseDef = {
        pageId: dbPage.id,
        properties,
        titleWidth: 280,
        filters: [],
        sorts: [],
        groupBy: null,
        views: [
          {
            id: viewId,
            name: "表格",
            type: "table",
            filters: [],
            sorts: [],
            groupBy: null,
            datePropertyId: null,
            hidden: [],
          },
        ],
        activeViewId: viewId,
      };
      await storage.saveDatabaseDef(def);

      for (const row of body) {
        const rowTitle = (row[0] ?? "").trim() || "无标题";
        const rowPage = await storage.createRow(dbPage.id, rowTitle);
        titleToId.set(rowTitle, rowPage.id);
        const values: Record<string, CellValue> = {};
        properties.forEach((prop, i) => {
          const raw = (row[i + 1] ?? "").trim();
          if (!raw) {
            values[prop.id] = null;
            return;
          }
          switch (prop.type) {
            case "number":
              values[prop.id] = Number(raw);
              break;
            case "checkbox":
              values[prop.id] = /^(yes|true)$/i.test(raw);
              break;
            case "date":
              values[prop.id] = raw.slice(0, 10);
              break;
            case "select":
              values[prop.id] =
                prop.options?.find((o) => o.name === raw)?.id ?? null;
              break;
            case "multiSelect":
              values[prop.id] = raw
                .split(",")
                .map((part) => prop.options?.find((o) => o.name === part.trim())?.id)
                .filter((id): id is string => Boolean(id));
              break;
            default:
              values[prop.id] = raw;
          }
        });
        await storage.updateRowValues(rowPage.id, values);
        report.createdRows += 1;
        const contentFile = rowContentByTitle.get(rowTitle);
        if (contentFile && !absorbedMd.has(contentFile.name)) {
          absorbedMd.add(contentFile.name);
          const parsed = parseMarkdown(
            decoder.decode(contentFile.data),
            (t) => titleToId.get(t) ?? null,
            imageDataUrl(dirName(contentFile.name)),
          );
          await storage.savePageDoc({
            pageId: rowPage.id,
            content: parsed.blocks,
            yjsState: null,
            updatedAt: Date.now(),
          });
        }
      }
    } catch (err) {
      report.failed.push({
        name: csv.name,
        reason: humanizeError(err, "导入失败"),
      });
    }
  }

  // MD 建页：先建壳登记标题，再填内容（双链互引）
  const shells: { file: ZipEntry; pageId: string; fallbackTitle: string; detailIdx: number }[] = [];
  for (const f of mdFiles) {
    if (absorbedMd.has(f.name)) continue;
    const dir = dirName(f.name);
    if (dirContentFile.get(dir) === f) {
      const pageId = await ensureDirPage(dir);
      if (pageId) {
        shells.push({
          file: f,
          pageId,
          fallbackTitle: stripNotionId(baseName(dir)),
          detailIdx: -1,
        });
      }
      continue;
    }
    try {
      const parentId = await ensureDirPage(dir);
      const fallbackTitle = stripNotionId(baseName(f.name).replace(/\.md$/i, ""));
      const page = await storage.createPage({
        workspaceId,
        parentId,
        title: fallbackTitle,
      });
      titleToId.set(fallbackTitle, page.id);
      report.createdPages += 1;
      report.details.push(`页面「${fallbackTitle}」`);
      shells.push({
        file: f,
        pageId: page.id,
        fallbackTitle,
        detailIdx: report.details.length - 1,
      });
    } catch (err) {
      report.failed.push({
        name: f.name,
        reason: humanizeError(err, "导入失败"),
      });
    }
  }
  for (const shell of shells) {
    try {
      const parsed = parseMarkdown(
        decoder.decode(shell.file.data),
        (t) => titleToId.get(t) ?? null,
        imageDataUrl(dirName(shell.file.name)),
      );
      if (parsed.title && parsed.title !== shell.fallbackTitle) {
        await storage.updatePage(shell.pageId, { title: parsed.title });
        titleToId.set(parsed.title, shell.pageId);
        if (shell.detailIdx >= 0) {
          report.details[shell.detailIdx] = `页面「${parsed.title}」`;
        }
      }
      await storage.savePageDoc({
        pageId: shell.pageId,
        content: parsed.blocks,
        yjsState: null,
        updatedAt: Date.now(),
      });
    } catch (err) {
      report.failed.push({
        name: shell.file.name,
        reason: humanizeError(err, "导入失败"),
      });
    }
  }
  report.details.push(
    `对账：建页 ${report.createdPages}、数据库 ${report.createdDatabases}（${report.createdRows} 行）、` +
      `嵌入附件 ${report.attachments}、失败 ${report.failed.length}、跳过 ${report.skipped.length}`,
  );
  return report;
}

/** 浏览器 File 列表 → ZipEntry（文件夹导入带 webkitRelativePath）。 */
export async function filesToEntries(files: File[]): Promise<ZipEntry[]> {
  const entries: ZipEntry[] = [];
  for (const file of files) {
    const rel =
      (file as File & { webkitRelativePath?: string }).webkitRelativePath ||
      file.name;
    // 文件夹导入时剥掉最外层文件夹名，内容直接进工作区根
    const path = rel.includes("/") ? rel.split("/").slice(1).join("/") : rel;
    entries.push({
      name: path || file.name,
      data: new Uint8Array(await file.arrayBuffer()),
    });
  }
  return entries;
}

export async function importZipFile(
  storage: Storage,
  workspaceId: string,
  file: File,
  existingPages: PageMeta[],
): Promise<ImportReport> {
  const entries = await readZip(file);
  return importEntries(storage, workspaceId, entries, existingPages);
}
