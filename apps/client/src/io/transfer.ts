// 导入导出编排：工作区 ZIP 导出、Markdown/Notion 包导入 + 对账报告。
import { humanizeError } from "../errors";
import type {
  CellValue,
  DatabaseDef,
  PageMeta,
  PropertyDef,
  PropertyType,
  Storage,
} from "@xingxing/core";
import {
  pageToHtml,
  pageToMarkdown,
  parseCsv,
  parseMarkdown,
  toCsv,
} from "./markdown";
import { createZip, readZip, type ZipEntry } from "./zip";

export function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 4000);
}

export function safeName(title: string): string {
  // 去路径分隔/非法字符、控制字符；纯点段（. / ..）与尾随点空格会
  // 变成目录穿越或 Windows 保留形态，一律中和；CON/PRN 等保留名加后缀
  let cleaned = title
    .replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^[.\s]+/, "")
    .replace(/[.\s]+$/, "");
  if (!cleaned || /^\.+$/.test(cleaned)) cleaned = "无标题";
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(cleaned)) cleaned += "_";
  return cleaned.slice(0, 120).replace(/[.\s]+$/, "") || "无标题";
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/* ---------- 单页导出 ---------- */

export async function exportPage(
  storage: Storage,
  page: PageMeta,
  pages: PageMeta[],
  format: "md" | "html",
): Promise<void> {
  const doc = await storage.getPageDoc(page.id);
  const byId = new Map(pages.map((p) => [p.id, p]));
  const opts = {
    pageTitle: (id: string) => {
      const target = byId.get(id);
      return target && target.deletedAt === null ? target.title || "无标题" : null;
    },
  };
  const text =
    format === "md"
      ? pageToMarkdown(page.title, doc?.content, opts)
      : pageToHtml(page.title, doc?.content, opts);
  downloadBlob(
    new Blob([text], { type: format === "md" ? "text/plain;charset=utf-8" : "text/html;charset=utf-8" }),
    `${safeName(page.title)}.${format}`,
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

/**
 * 全工作区导出：每页一个 MD、按页面树目录（有子页的页放进同名文件夹），
 * 数据库导出 CSV（行页 MD 在库文件夹内），data: 图片抽成 assets/ 附件。
 */
export async function exportWorkspace(
  storage: Storage,
  workspaceName: string,
  pages: PageMeta[],
): Promise<{ blob: Blob; filename: string; pageCount: number }> {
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
  /** data: 图片抽附件，返回相对引用；外链原样。 */
  const extractImage = (pageDir: string) => (url: string): string => {
    const match = url.match(/^data:([^;,]+);base64,(.*)$/s);
    if (!match) return url;
    assetSeq += 1;
    const ext = MIME_EXT[match[1]] ?? "bin";
    const name = `assets/image-${assetSeq}.${ext}`;
    const binary = atob(match[2]);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    assetEntries.push({ name, data: bytes });
    const depth = pageDir ? pageDir.split("/").length : 0;
    return `${"../".repeat(depth)}${name}`;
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
  entries.push(...assetEntries);
  return {
    blob: createZip(entries),
    filename: `${safeName(workspaceName)}-导出.zip`,
    pageCount: alive.length,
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

/**
 * 导入一批文件（MD 文件/文件夹/Notion ZIP 解包后统一走这里）。
 * 两遍：先建页面壳（双链可互引），再填内容；CSV 建数据库，
 * 同名 MD 作为行页正文并入，不重复建页。
 */
export async function importEntries(
  storage: Storage,
  workspaceId: string,
  entries: ZipEntry[],
  existingPages: PageMeta[],
): Promise<ImportReport> {
  const report: ImportReport = {
    createdPages: 0,
    createdDatabases: 0,
    createdRows: 0,
    failed: [],
    skipped: [],
    details: [],
  };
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
