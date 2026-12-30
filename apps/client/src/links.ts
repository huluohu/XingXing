// 双链关系提取：保存时从 BlockNote 文档 JSON 里抽 pageLink 内联内容，
// 供反链面板查询。存 pageId 不存标题快照——改名自动同步、删除变灰
// 都靠渲染时按 pageId 查当前页面元数据。

export interface ExtractedLink {
  targetId: string;
  /** 引用所在块的纯文本，pageLink 以占位符呈现，查询时替换成目标标题。 */
  context: string;
}

/** context 里代表页面链接本身的占位符（查询时替换）。 */
export const LINK_PLACEHOLDER = "\u0001";

function inlineText(content: unknown): string {
  if (!Array.isArray(content)) return "";
  let out = "";
  for (const item of content) {
    if (!item || typeof item !== "object") continue;
    const o = item as Record<string, unknown>;
    if (o.type === "pageLink") out += LINK_PLACEHOLDER;
    else if (typeof o.text === "string") out += o.text;
    else if (Array.isArray(o.content)) out += inlineText(o.content);
  }
  return out;
}

function blockText(block: Record<string, unknown>): string {
  const content = block.content;
  if (Array.isArray(content)) return inlineText(content);
  // 表格块：content.rows[].cells[][]（单元格为 inline 数组或 {content}）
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
            parts.push(
              inlineText((cell as Record<string, unknown>).content),
            );
          }
        }
      }
      return parts.filter(Boolean).join(" ");
    }
  }
  return "";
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

/**
 * 提取文档全部双链。同一目标在同一块多次引用只记一条；
 * 不同块引用同一目标各记一条（反链面板按来源页聚合展示首条）。
 */
export function extractLinks(content: unknown): ExtractedLink[] {
  const out: ExtractedLink[] = [];
  const seen = new Set<string>();
  const walk = (list: unknown): void => {
    if (!Array.isArray(list)) return;
    for (const b of list) {
      if (!b || typeof b !== "object") continue;
      const block = b as Record<string, unknown>;
      const context = blockText(block).trim();
      const found: ExtractedLink[] = [];
      const c = block.content;
      if (Array.isArray(c)) collectFromInline(c, context, found);
      else if (c && typeof c === "object") {
        const rows = (c as Record<string, unknown>).rows;
        if (Array.isArray(rows)) {
          for (const row of rows) {
            const cells = (row as Record<string, unknown>)?.cells;
            if (!Array.isArray(cells)) continue;
            for (const cell of cells) {
              if (Array.isArray(cell)) collectFromInline(cell, context, found);
              else if (cell && typeof cell === "object") {
                collectFromInline(
                  (cell as Record<string, unknown>).content,
                  context,
                  found,
                );
              }
            }
          }
        }
      }
      for (const link of found) {
        const key = `${link.targetId}\u0000${link.context}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(link);
      }
      if (block.children) walk(block.children);
    }
  };
  walk(content);
  return out;
}
