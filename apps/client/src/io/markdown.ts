// 块 ↔ Markdown / HTML 转换（自研轻量，零依赖）。
// 取舍：marked/remark 体系解包 100KB+ 且要再写 BlockNote 适配层；
// 一期需要的 MD 子集（标题/段落/列表/待办/引用/代码/表格/图片/链接/
// 双链/强调）自研约 600 行可控、可测，导入导出共用同一套块模型。

export interface ExportOptions {
  /** 双链目标标题；返回 null 表示目标已删除/不存在。 */
  pageTitle: (pageId: string) => string | null;
  /** 图片 URL 改写（工作区 ZIP 导出时把 data: 图抽成附件文件）；不传则原样。 */
  imageUrl?: (url: string) => string;
  /** 公式渲染（PDF 打印导出传 KaTeX MathML 渲染器）；不传则保留 $$ 原文。 */
  renderMath?: (tex: string, display: boolean) => string | null;
  /** 打印/PDF 模式：加 @page 与分页控制样式。 */
  print?: boolean;
}

type Block = {
  id?: string;
  type: string;
  props?: Record<string, unknown>;
  content?: unknown;
  children?: Block[];
};

/**
 * 链接协议白名单（防 javascript:/data:/vbscript: 存储型 XSS）：
 * 仅 http/https/mailto、相对路径与 # 锚点放行，其余返回 null（渲染为纯文本）。
 * 版本预览/导出 HTML/Markdown 共用；与服务端 app.ts、markdown.ts 同规则，三处同步改。
 */
export function safeHref(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  // 去掉控制字符与首尾空白，防 " java\tscript:" 类绕过
  const href = raw.replace(/[\u0000-\u0020\u007f]/g, "");
  if (!href) return null;
  if (href.startsWith("#") || href.startsWith("/") || href.startsWith("./") || href.startsWith("../")) {
    return href.startsWith("//") ? null : href;
  }
  const m = href.match(/^([a-zA-Z][a-zA-Z0-9+.-]*):/);
  if (!m) return href; // 无协议的相对引用
  return ["http", "https", "mailto"].includes(m[1].toLowerCase()) ? href : null;
}
/** 图片 src：safeHref 之外允许 data:image/*（本地图片内嵌导出）
 * 与 attachment:<id> 附件引用（导出时打包进 assets/，见 transfer.ts）。 */
function safeImageSrc(raw: unknown): string | null {
  if (typeof raw === "string" && /^data:image\/(png|jpeg|gif|webp|avif|bmp|x-icon);/i.test(raw)) {
    return raw;
  }
  if (typeof raw === "string" && /^attachment:[0-9a-fA-F-]{36,64}$/.test(raw)) {
    return raw;
  }
  return safeHref(raw);
}

function asBlocks(content: unknown): Block[] {
  return Array.isArray(content) ? (content as Block[]) : [];
}

/* ---------- 内联 ---------- */

function inlineMd(content: unknown, opts: ExportOptions, depth = 0): string {
  if (!Array.isArray(content) || depth > 64) return "";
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
      const text = inlineMd(o.content, opts, depth + 1);
      const href = safeHref(o.href);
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

function escHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function inlineHtml(content: unknown, opts: ExportOptions, depth = 0): string {
  if (!Array.isArray(content) || depth > 64) return "";
  let out = "";
  for (const item of content) {
    if (!item || typeof item !== "object") continue;
    const o = item as Record<string, unknown>;
    if (o.type === "pageLink") {
      const pageId = (o.props as Record<string, unknown> | undefined)?.pageId;
      const title = typeof pageId === "string" ? opts.pageTitle(pageId) : null;
      out += title
        ? `<span class="page-link">📄 ${escHtml(title)}</span>`
        : `<span class="page-link dead">已删除页面</span>`;
    } else if (o.type === "mathInline") {
      const tex = String((o.props as Record<string, unknown> | undefined)?.tex ?? "");
      const rendered = opts.renderMath?.(tex, false);
      out += rendered
        ? `<span class="math-inline">${rendered}</span>`
        : `<span class="math-inline">$${escHtml(tex)}$</span>`;
    } else if (o.type === "link") {
      const href = safeHref(o.href);
      out += href
        ? `<a href="${escHtml(href)}">${inlineHtml(o.content, opts, depth + 1)}</a>`
        : inlineHtml(o.content, opts, depth + 1);
    } else if (typeof o.text === "string") {
      let text = escHtml(o.text);
      const styles = (o.styles ?? {}) as Record<string, unknown>;
      if (styles.code) text = `<code>${text}</code>`;
      else {
        if (styles.bold) text = `<strong>${text}</strong>`;
        if (styles.italic) text = `<em>${text}</em>`;
        if (styles.strike) text = `<s>${text}</s>`;
        if (styles.underline) text = `<u>${text}</u>`;
      }
      out += text;
    } else if (Array.isArray(o.content)) {
      out += inlineHtml(o.content, opts, depth + 1);
    }
  }
  return out;
}

/* ---------- 表格块 ---------- */

function tableRows(block: Block): unknown[][] {
  const content = block.content as Record<string, unknown> | undefined;
  const rows = content?.rows;
  if (!Array.isArray(rows)) return [];
  return rows.map((row) => {
    const cells = (row as Record<string, unknown>)?.cells;
    if (!Array.isArray(cells)) return [];
    return cells.map((cell) =>
      Array.isArray(cell)
        ? cell
        : ((cell as Record<string, unknown>)?.content ?? []),
    );
  });
}

/* ---------- 块 → Markdown ---------- */

const LIST_TYPES = new Set([
  "bulletListItem",
  "numberedListItem",
  "checkListItem",
  "toggleListItem",
]);

function blocksMd(
  blocks: Block[],
  opts: ExportOptions,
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
        const code = inlineMd(block.content, opts);
        lines.push("```" + lang, code, "```", "");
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
        const url = safeImageSrc(props.url);
        const caption = String(props.caption ?? "");
        if (url) lines.push(`![${caption}](${opts.imageUrl ? opts.imageUrl(url) : url})`, "");
        break;
      }
      case "video":
      case "audio":
      case "file": {
        const url = safeImageSrc(props.url);
        const name = String(props.name ?? props.caption ?? props.url ?? "");
        if (url) lines.push(`[${name}](${opts.imageUrl ? opts.imageUrl(url) : url})`, "");
        break;
      }
      case "table": {
        const rows = tableRows(block);
        if (rows.length > 0) {
          const cells = rows.map((r) =>
            r.map((c) => inlineMd(c, opts).replace(/\*\*/g, "").replace(/\|/g, "\\|").replace(/\n/g, " ")),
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

/** 单页导出 Markdown：H1 标题 + 正文。 */
export function pageToMarkdown(
  title: string,
  content: unknown,
  opts: ExportOptions,
): string {
  const body = blocksMd(asBlocks(content), opts, 0)
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return `# ${title || "无标题"}\n\n${body}\n`;
}

/* ---------- 块 → HTML（独立文件，内联样式） ---------- */

function blocksHtml(blocks: Block[], opts: ExportOptions, nest = 0): string {
  if (nest > 64) return "";
  let out = "";
  let listTag: "ul" | "ol" | null = null;
  const closeList = () => {
    if (listTag) out += `</${listTag}>\n`;
    listTag = null;
  };
  for (const block of blocks) {
    const props = block.props ?? {};
    const text = inlineHtml(block.content, opts);
    const wantList =
      block.type === "bulletListItem" ||
      block.type === "toggleListItem" ||
      block.type === "checkListItem"
        ? "ul"
        : block.type === "numberedListItem"
          ? "ol"
          : null;
    if (wantList !== listTag) {
      closeList();
      if (wantList) {
        out += `<${wantList}>\n`;
        listTag = wantList;
      }
    }
    switch (block.type) {
      case "heading": {
        const level = Math.min(6, Math.max(1, Number(props.level ?? 1)));
        out += `<h${level}>${text}</h${level}>\n`;
        break;
      }
      case "paragraph":
        if (text.trim()) out += `<p>${text}</p>\n`;
        break;
      case "bulletListItem":
      case "toggleListItem":
      case "numberedListItem":
        out += `<li>${text}${block.children?.length ? blocksHtml(block.children, opts, nest + 1) : ""}</li>\n`;
        break;
      case "checkListItem":
        out += `<li class="check"><input type="checkbox" disabled${props.checked ? " checked" : ""}> ${text}${block.children?.length ? blocksHtml(block.children, opts, nest + 1) : ""}</li>\n`;
        break;
      case "quote":
        out += `<blockquote>${text}</blockquote>\n`;
        break;
      case "codeBlock":
        out += `<pre><code>${escHtml(inlineMd(block.content, opts))}</code></pre>\n`;
        break;
      case "mathBlock": {
        const tex = String(props.tex ?? "");
        const rendered = opts.renderMath?.(tex, true);
        out += rendered
          ? `<div class="math-block">${rendered}</div>\n`
          : `<div class="math-block">$$${escHtml(tex)}$$</div>\n`;
        break;
      }
      case "mermaidBlock":
        out += `<pre><code class="language-mermaid">${escHtml(String(props.code ?? ""))}</code></pre>\n`;
        break;
      case "divider":
        out += "<hr>\n";
        break;
      case "image": {
        const url = safeImageSrc(props.url);
        const caption = String(props.caption ?? "");
        if (url) {
          out += `<figure><img src="${escHtml(opts.imageUrl ? opts.imageUrl(url) : url)}" alt="${escHtml(caption)}">${caption ? `<figcaption>${escHtml(caption)}</figcaption>` : ""}</figure>\n`;
        }
        break;
      }
      case "video":
      case "audio":
      case "file": {
        const url = safeImageSrc(props.url);
        if (url) out += `<p><a href="${escHtml(opts.imageUrl ? opts.imageUrl(url) : url)}">${escHtml(String(props.name ?? url))}</a></p>\n`;
        break;
      }
      case "table": {
        const rows = tableRows(block);
        if (rows.length > 0) {
          out += "<table>\n";
          rows.forEach((r, i) => {
            const tag = i === 0 ? "th" : "td";
            out += `<tr>${r.map((c) => `<${tag}>${inlineHtml(c, opts)}</${tag}>`).join("")}</tr>\n`;
          });
          out += "</table>\n";
        }
        break;
      }
      default:
        if (text.trim()) out += `<p>${text}</p>\n`;
    }
    if (block.children?.length && !LIST_TYPES.has(block.type)) {
      out += blocksHtml(block.children, opts, nest + 1);
    }
  }
  closeList();
  return out;
}

const HTML_STYLE = `
body{font-family:-apple-system,"PingFang SC","Microsoft YaHei",sans-serif;color:#37352f;
max-width:760px;margin:48px auto;padding:0 24px;line-height:1.72;font-size:16px}
h1{font-size:40px;line-height:1.2}h2{font-size:28px;margin-top:1.4em}h3{font-size:22px}
blockquote{border-left:3px solid rgba(55,53,47,.25);margin:1em 0;padding-left:16px;color:rgba(55,53,47,.75)}
pre{background:#f7f7f5;border-radius:8px;padding:16px;overflow:auto}
code{background:rgba(135,131,120,.15);border-radius:4px;padding:.1em .3em;font-size:.9em}
pre code{background:none;padding:0}
table{border-collapse:collapse;width:100%}th,td{border:1px solid rgba(55,53,47,.12);padding:6px 10px;text-align:left}
img{max-width:100%;border-radius:8px}figure{margin:1em 0}figcaption{color:rgba(55,53,47,.55);font-size:14px;text-align:center}
.page-link{color:#37352f;font-weight:500}.page-link.dead{color:rgba(55,53,47,.45)}
li.check{list-style:none;margin-left:-1.2em}hr{border:none;border-top:1px solid rgba(55,53,47,.12)}
`.trim();

const PRINT_STYLE = `
@page{size:A4;margin:18mm 16mm}
@media print{
  body{max-width:none;margin:0;padding:0;font-size:11pt}
  h1,h2,h3{break-after:avoid}
  table,pre,figure,blockquote,.math-block{break-inside:avoid}
  tr{break-inside:avoid}
  img{max-height:240mm}
  a{color:inherit;text-decoration:none}
  *{-webkit-print-color-adjust:exact;print-color-adjust:exact}
}
.math-block{text-align:center;margin:1em 0;overflow-x:auto}
.math-inline math{font-size:1em}
`.trim();

/** 单页导出独立 HTML（内联样式，离线可看）。 */
export function pageToHtml(
  title: string,
  content: unknown,
  opts: ExportOptions,
): string {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escHtml(title || "无标题")}</title><style>${HTML_STYLE}${opts.print ? "\n" + PRINT_STYLE : ""}</style></head>
<body>
<h1>${escHtml(title || "无标题")}</h1>
${blocksHtml(asBlocks(content), opts)}</body>
</html>
`;
}

/** 版本预览用：只要正文 HTML 片段。 */
export function contentToHtml(content: unknown, opts: ExportOptions): string {
  return blocksHtml(asBlocks(content), opts);
}

/* ---------- Markdown → 块（导入） ---------- */

export interface ParsedMarkdown {
  title: string | null;
  blocks: Block[];
}

let blockSeq = 0;
function mkBlock(type: string, content: unknown, props: Record<string, unknown> = {}, children: Block[] = []): Block {
  blockSeq += 1;
  return { id: `imported-${Date.now()}-${blockSeq}`, type, props, content, children };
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
    /\[\[([^\]]+)\]\]|\[([^\]]*)\]\(([^)\s]+)\)|\*\*([^*]+)\*\*|__([^_]+)__|\*([^*]+)\*|`([^`]+)`|~~([^~]+)~~|\$([^$\n]+)\$/g;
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
    } else if (m[9] !== undefined) {
      out.push({ type: "mathInline", props: { tex: m[9].trim() } });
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
 * imageUrl：图片相对路径改写（Notion 包内图片转 data: 用）。
 */
export function parseMarkdown(
  md: string,
  resolvePage: (title: string) => string | null = () => null,
  imageUrl: (url: string) => string = (u) => u,
): ParsedMarkdown {
  const lines = md.replace(/\r\n?/g, "\n").split("\n");
  const blocks: Block[] = [];
  let title: string | null = null;
  // 列表栈：{indent, block}，子项挂到上一项 children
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
      if (fence[1] === "mermaid") {
        addBlock(mkBlock("mermaidBlock", undefined, { code: code.join("\n") }), null);
      } else {
        addBlock(
          mkBlock("codeBlock", [{ type: "text", text: code.join("\n"), styles: {} }], {
            language: fence[1] || "text",
          }),
          null,
        );
      }
      continue;
    }

    if (trimmed === "$$" || /^\$\$.+\$\$$/.test(trimmed)) {
      const texLines: string[] = [];
      if (trimmed !== "$$") {
        texLines.push(trimmed.slice(2, -2).trim());
      } else {
        i += 1;
        while (i < lines.length && lines[i].trim() !== "$$") {
          texLines.push(lines[i]);
          i += 1;
        }
      }
      addBlock(mkBlock("mathBlock", undefined, { tex: texLines.join("\n") }), null);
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
      addBlock(
        mkBlock("heading", parseInline(text, resolvePage), { level }),
        null,
      );
      continue;
    }

    if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      addBlock(mkBlock("divider", undefined), null);
      continue;
    }

    // GFM 表格：当前行含 | 且下一行是分隔行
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
          url: imageUrl(decodeURIComponent(image[2])),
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
      addBlock(
        mkBlock("quote", parseInline(quoteLines.join(" "), resolvePage)),
        null,
      );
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

    // 段落：合并连续普通行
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

/* ---------- CSV ---------- */

export function toCsv(rows: string[][]): string {
  const esc = (v: string) => {
    // 公式注入中和：以 = + - @（或前导空白/tab 后接它们）开头的单元格
    // 加前导单引号，Excel/Sheets 按文本显示不执行公式
    const safe = /^\s*[=+\-@]/.test(v) || /^[\t\r]/.test(v) ? `'${v}` : v;
    return /[",\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
  };
  return rows.map((r) => r.map(esc).join(",")).join("\r\n") + "\r\n";
}

export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let inQuotes = false;
  const src = text.replace(/^\uFEFF/, "");
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (inQuotes) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          cell += '"';
          i += 1;
        } else inQuotes = false;
      } else cell += ch;
    } else if (ch === '"') inQuotes = true;
    else if (ch === ",") {
      row.push(cell);
      cell = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && src[i + 1] === "\n") i += 1;
      row.push(cell);
      cell = "";
      if (row.some((c) => c !== "")) rows.push(row);
      row = [];
    } else cell += ch;
  }
  row.push(cell);
  if (row.some((c) => c !== "")) rows.push(row);
  return rows;
}
