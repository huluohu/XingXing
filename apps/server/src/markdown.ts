// 块 ↔ Markdown（服务端 MCP 用）。
// 与客户端 apps/client/src/io/markdown.ts 同一套块模型与子集规则；
// 服务端不引 @xingxing/core 运行时代码（core 以 TS 源码发布，dist 无法直引），
// 故此处保留一份服务端实现，规则变更时两边同步。
import { randomUUID } from "node:crypto";

export interface MdOptions {
  /** 双链目标标题；返回 null 表示目标已删除/不存在/无权。 */
  pageTitle: (pageId: string) => string | null;
}

type Block = {
  id?: string;
  type: string;
  props?: Record<string, unknown>;
  content?: unknown;
  children?: Block[];
};

/**
 * 链接协议白名单（防 javascript:/data: 等）：仅 http/https/mailto、
 * 相对路径与 # 锚点放行，其余返回 null。与客户端 io/markdown.ts
 * 及服务端 app.ts 的 safeHref 同规则，三处同步改。
 */
export function safeHref(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const href = raw.replace(/[\u0000-\u0020\u007f]/g, "");
  if (!href) return null;
  if (href.startsWith("#") || href.startsWith("/") || href.startsWith("./") || href.startsWith("../")) {
    return href.startsWith("//") ? null : href;
  }
  const m = href.match(/^([a-zA-Z][a-zA-Z0-9+.-]*):/);
  if (!m) return href;
  return ["http", "https", "mailto"].includes(m[1].toLowerCase()) ? href : null;
}

function asBlocks(content: unknown): Block[] {
  return Array.isArray(content) ? (content as Block[]) : [];
}

/* ---------- 块 → Markdown ---------- */

function inlineMd(content: unknown, opts: MdOptions, depth = 0): string {
  if (depth > 64) return "";
  if (!Array.isArray(content)) return "";
  let out = "";
  for (const item of content) {
    if (!item || typeof item !== "object") continue;
    const o = item as Record<string, unknown>;
    if (o.type === "pageLink") {
      const pageId = (o.props as Record<string, unknown> | undefined)?.pageId;
      const title = typeof pageId === "string" ? opts.pageTitle(pageId) : null;
      out += title ? `[[${title}]]` : "[[已删除页面]]";
    } else if (o.type === "mathInline") {
      const tex = (o.props as Record<string, unknown> | undefined)?.tex;
      out += `$${String(tex ?? "")}$`;
    } else if (o.type === "link") {
      const href = safeHref(o.href);
      const text = inlineMd(o.content, opts, depth + 1);
      out += href ? `[${text}](${href})` : text;
    } else if (typeof o.text === "string") {
      let text = o.text;
      const styles = (o.styles ?? {}) as Record<string, unknown>;
      if (styles.code) text = `\`${text}\``;
      else {
        if (styles.bold) text = `**${text}**`;
        if (styles.italic) text = `*${text}*`;
        if (styles.strike) text = `~~${text}~~`;
        if (styles.underline) text = `<u>${text}</u>`;
      }
      out += text;
    } else if (Array.isArray(o.content)) {
      out += inlineMd(o.content, opts, depth + 1);
    }
  }
  return out;
}

function tableRows(block: Block): unknown[][] {
  const content = block.content as Record<string, unknown> | undefined;
  const rows = content?.rows;
  if (!Array.isArray(rows)) return [];
  return rows.map((row) => {
    const cells = (row as Record<string, unknown>)?.cells;
    if (!Array.isArray(cells)) return [];
    return cells.map((cell) =>
      Array.isArray(cell) ? cell : ((cell as Record<string, unknown>)?.content ?? []),
    );
  });
}

const LIST_TYPES = new Set([
  "bulletListItem",
  "numberedListItem",
  "checkListItem",
  "toggleListItem",
]);

function blocksMd(
  blocks: Block[],
  opts: MdOptions,
  depth: number,
  nest = 0,
): string[] {
  if (nest > 64) return [];
  const lines: string[] = [];
  let numbered = 0;
  for (const block of blocks) {
    const props = block.props ?? {};
    const indent = "  ".repeat(depth);
    const text = inlineMd(block.content, opts);
    if (block.type !== "numberedListItem") numbered = 0;
    switch (block.type) {
      case "heading": {
        const level = Math.min(6, Math.max(1, Number(props.level ?? 1)));
        lines.push(`${"#".repeat(level)} ${text}`, "");
        break;
      }
      case "paragraph":
        if (text.trim()) lines.push(indent + text, "");
        break;
      case "bulletListItem":
      case "toggleListItem":
        lines.push(`${indent}- ${text}`);
        break;
      case "numberedListItem":
        numbered += 1;
        lines.push(`${indent}${numbered}. ${text}`);
        break;
      case "checkListItem":
        lines.push(`${indent}- [${props.checked ? "x" : " "}] ${text}`);
        break;
      case "quote":
        lines.push(`> ${text}`, "");
        break;
      case "codeBlock": {
        const lang = String(props.language ?? "");
        lines.push("```" + lang, inlineMd(block.content, opts), "```", "");
        break;
      }
      case "mathBlock":
        lines.push("$$", String(props.tex ?? ""), "$$", "");
        break;
      case "mermaidBlock":
        lines.push("```mermaid", String(props.code ?? ""), "```", "");
        break;
      case "divider":
        lines.push("---", "");
        break;
      case "image": {
        const url = safeHref(props.url);
        const caption = String(props.caption ?? "");
        if (url) lines.push(`![${caption}](${url})`, "");
        break;
      }
      case "video":
      case "audio":
      case "file": {
        const url = safeHref(props.url);
        const name = String(props.name ?? props.caption ?? props.url ?? "");
        if (url) lines.push(`[${name}](${url})`, "");
        break;
      }
      case "table": {
        const rows = tableRows(block);
        if (rows.length > 0) {
          const cells = rows.map((r) =>
            r.map((c) =>
              inlineMd(c, opts).replace(/\*\*/g, "").replace(/\|/g, "\\|").replace(/\n/g, " "),
            ),
          );
          const width = Math.max(...cells.map((r) => r.length));
          const pad = (r: string[]) =>
            `| ${Array.from({ length: width }, (_, i) => r[i] ?? "").join(" | ")} |`;
          lines.push(pad(cells[0]));
          lines.push(`| ${Array.from({ length: width }, () => "---").join(" | ")} |`);
          for (const r of cells.slice(1)) lines.push(pad(r));
          lines.push("");
        }
        break;
      }
      default:
        if (text.trim()) lines.push(indent + text, "");
    }
    if (block.children?.length) {
      const childDepth = LIST_TYPES.has(block.type) ? depth + 1 : depth;
      lines.push(...blocksMd(block.children, opts, childDepth, nest + 1));
      if (LIST_TYPES.has(block.type)) lines.push("");
    }
  }
  return lines;
}

/** 正文 Markdown（不含标题行；标题由调用方单独给出）。 */
export function blocksToMarkdown(content: unknown, opts: MdOptions): string {
  return blocksMd(asBlocks(content), opts, 0)
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/* ---------- Markdown → 块 ---------- */

export interface ParsedMarkdown {
  title: string | null;
  blocks: Block[];
}

function mkBlock(
  type: string,
  content: unknown,
  props: Record<string, unknown> = {},
  children: Block[] = [],
): Block {
  return { id: randomUUID(), type, props, content, children };
}

type Inline = Record<string, unknown>;

/** 行内解析：**粗** *斜* `码` ~~删~~ [链](url) [[双链]]，其余纯文本。 */
export function parseInline(
  text: string,
  resolvePage: (title: string) => string | null,
): Inline[] {
  const out: Inline[] = [];
  const push = (t: string, styles: Record<string, unknown> = {}) => {
    if (t) out.push({ type: "text", text: t, styles });
  };
  const re =
    /\[\[([^\]]+)\]\]|\[([^\]]*)\]\(([^)\s]+)\)|\*\*([^*]+)\*\*|__([^_]+)__|\*([^*]+)\*|`([^`]+)`|~~([^~]+)~~/g;
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    push(text.slice(last, m.index));
    if (m[1] !== undefined) {
      const pageId = resolvePage(m[1].trim());
      if (pageId) out.push({ type: "pageLink", props: { pageId } });
      else push(`[[${m[1]}]]`);
    } else if (m[2] !== undefined) {
      out.push({
        type: "link",
        href: m[3],
        content: [{ type: "text", text: m[2] || m[3], styles: {} }],
      });
    } else if (m[4] !== undefined || m[5] !== undefined) {
      push(m[4] ?? m[5], { bold: true });
    } else if (m[6] !== undefined) {
      push(m[6], { italic: true });
    } else if (m[7] !== undefined) {
      push(m[7], { code: true });
    } else if (m[8] !== undefined) {
      push(m[8], { strike: true });
    }
    last = m.index + m[0].length;
  }
  push(text.slice(last));
  return out.length ? out : [{ type: "text", text: "", styles: {} }];
}

function splitTableRow(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((c) => c.trim().replace(/\\\|/g, "|"));
}

/**
 * 解析 Markdown 为块。首个 H1 作标题并从正文移除（调用方决定是否采用）。
 * resolvePage：[[标题]] 命中已有页时转双链，否则保留原文。
 */
export function parseMarkdown(
  md: string,
  resolvePage: (title: string) => string | null = () => null,
): ParsedMarkdown {
  const lines = md.replace(/\r\n?/g, "\n").split("\n");
  const blocks: Block[] = [];
  let title: string | null = null;
  let listStack: { indent: number; block: Block }[] = [];
  const addBlock = (block: Block, indent: number | null) => {
    if (indent === null) {
      listStack = [];
      blocks.push(block);
      return;
    }
    while (listStack.length && listStack[listStack.length - 1].indent >= indent) {
      listStack.pop();
    }
    const parent = listStack[listStack.length - 1]?.block;
    if (parent) (parent.children ??= []).push(block);
    else blocks.push(block);
    listStack.push({ indent, block });
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed) continue;

    const fence = trimmed.match(/^```(\S*)/);
    if (fence) {
      const code: string[] = [];
      i += 1;
      while (i < lines.length && !lines[i].trim().startsWith("```")) {
        code.push(lines[i]);
        i += 1;
      }
      addBlock(
        mkBlock(
          "codeBlock",
          [{ type: "text", text: code.join("\n"), styles: {} }],
          { language: fence[1] || "text" },
        ),
        null,
      );
      continue;
    }

    const heading = trimmed.match(/^(#{1,6})\s+(.*)$/);
    if (heading) {
      const level = heading[1].length;
      const text = heading[2].replace(/\s+#+\s*$/, "");
      if (level === 1 && title === null && blocks.length === 0) {
        title = text.replace(/[*_`[\]]/g, "").trim();
        continue;
      }
      addBlock(mkBlock("heading", parseInline(text, resolvePage), { level }), null);
      continue;
    }

    if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      addBlock(mkBlock("divider", undefined), null);
      continue;
    }

    if (
      trimmed.includes("|") &&
      i + 1 < lines.length &&
      /^\|?[\s:|-]+\|?$/.test(lines[i + 1].trim()) &&
      lines[i + 1].includes("-")
    ) {
      const rows: string[][] = [splitTableRow(trimmed)];
      i += 2;
      while (i < lines.length && lines[i].trim().includes("|")) {
        rows.push(splitTableRow(lines[i]));
        i += 1;
      }
      i -= 1;
      addBlock(
        mkBlock("table", {
          type: "tableContent",
          columnWidths: rows[0].map(() => 180),
          headerRows: 1,
          rows: rows.map((r, ri) => ({
            cells: r.map((c) =>
              parseInline(c, resolvePage).map((inline) =>
                ri === 0 && inline.type === "text"
                  ? { ...inline, styles: { bold: true } }
                  : inline,
              ),
            ),
          })),
        }),
        null,
      );
      continue;
    }

    const image = trimmed.match(/^!\[([^\]]*)\]\(([^)\s]+)\)$/);
    if (image) {
      addBlock(
        mkBlock("image", undefined, {
          url: decodeURIComponent(image[2]),
          caption: image[1],
        }),
        null,
      );
      continue;
    }

    if (trimmed.startsWith(">")) {
      const quoteLines: string[] = [];
      while (i < lines.length && lines[i].trim().startsWith(">")) {
        quoteLines.push(lines[i].trim().replace(/^>\s?/, ""));
        i += 1;
      }
      i -= 1;
      addBlock(mkBlock("quote", parseInline(quoteLines.join(" "), resolvePage)), null);
      continue;
    }

    const indent = line.length - line.trimStart().length;
    const check = trimmed.match(/^[-*+]\s+\[( |x|X)\]\s+(.*)$/);
    if (check) {
      addBlock(
        mkBlock("checkListItem", parseInline(check[2], resolvePage), {
          checked: check[1].toLowerCase() === "x",
        }),
        indent,
      );
      continue;
    }
    const bullet = trimmed.match(/^[-*+]\s+(.*)$/);
    if (bullet) {
      addBlock(mkBlock("bulletListItem", parseInline(bullet[1], resolvePage)), indent);
      continue;
    }
    const numbered = trimmed.match(/^\d+[.)]\s+(.*)$/);
    if (numbered) {
      addBlock(mkBlock("numberedListItem", parseInline(numbered[1], resolvePage)), indent);
      continue;
    }

    const para: string[] = [trimmed];
    while (i + 1 < lines.length) {
      const next = lines[i + 1].trim();
      if (
        !next ||
        /^#{1,6}\s/.test(next) ||
        /^[-*+]\s/.test(next) ||
        /^\d+[.)]\s/.test(next) ||
        next.startsWith(">") ||
        next.startsWith("```") ||
        /^!\[/.test(next)
      ) {
        break;
      }
      para.push(next);
      i += 1;
    }
    addBlock(mkBlock("paragraph", parseInline(para.join(" "), resolvePage)), null);
  }
  return { title, blocks };
}
