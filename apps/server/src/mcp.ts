// 远程 MCP Server（AI 集成阶段 B）：Streamable HTTP 端点 /mcp。
//
// 协议：JSON-RPC 2.0。握手协商支持 2024-11-05 / 2025-03-26 / 2025-06-18 /
// 2025-11-25（initialize 时按规范回客户端请求的受支持版本，不支持则回
// 本端最新握手版 2025-11-25，由客户端决定是否断开）；现行 2026-07-28 为
// 无状态无握手版，本端点鉴权逐请求进行、不发 session id，故无握手直调
// tools/list、tools/call 与 server/discover 探活同样可用。
// 响应一律 application/json（不提供 SSE 流；GET/DELETE 回 405，规范允许）。
//
// 鉴权：Bearer API Key（复用 M2c mgk_ Key，scope read/write + 工作区限定）。
// 权限与 REST 一致：工作区角色 + 页面级权限（private/restricted 不可见、
// 祖先链更严者）；只读 Key 写操作拒绝。写操作强制打版本快照
// （update 存改前版、create 存初始版），AI 改坏了能从版本历史回滚。
// 集成不锁付费墙：自托管与官方云同一端点、同一工具集。
import { randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Backlink, PageMeta, PageVersionMeta, SearchHit } from "@migu/core";
import type { Db } from "./db.js";
import { blocksToMarkdown, parseMarkdown } from "./markdown.js";
import { contentChars } from "./search.js";

type Row = Record<string, unknown>;
type Access = "view" | "edit" | null;

export interface McpUser {
  id: string;
  email: string;
  name: string;
  isAdmin: boolean;
  apiKey?: { id: string; scope: "read" | "write"; workspaceId: string | null };
}

export interface McpContext {
  db: Db;
  verifyApiKey: (token: string) => Promise<McpUser | null>;
  roleOf: (userId: string, workspaceId: string) => Promise<string | null>;
  accessMap: (userId: string, workspaceId: string) => Promise<Map<string, Access>>;
  pageAccessById: (userId: string, pageId: string) => Promise<Access>;
  createPageRow: (
    tx: Db,
    input: {
      workspaceId: string;
      parentId: string | null;
      title: string;
      kind: PageMeta["kind"];
      databaseId: string | null;
      id?: string;
      createdBy?: string;
    },
  ) => Promise<PageMeta>;
  reindexPage: (tx: Db, page: Row, content: unknown) => Promise<void>;
  refreshLinks: (tx: Db, pageId: string, content: unknown) => Promise<void>;
  writeSnapshot: (
    tx: Db,
    page: Row,
    content: unknown,
    chars: number,
  ) => Promise<PageVersionMeta>;
  docContent: (tx: Db, pageId: string) => Promise<unknown>;
  searchWorkspace: (
    userId: string,
    workspaceId: string,
    q: string,
    limit: number,
  ) => Promise<SearchHit[]>;
  backlinksFor: (userId: string, target: Row) => Promise<Backlink[]>;
  emit: (req: FastifyRequest, workspaceId: string, kind: string, id?: string) => void;
}

const SUPPORTED_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const LATEST_HANDSHAKE = SUPPORTED_VERSIONS[0];
const SERVER_INFO = { name: "migu", title: "迷谷 MIGU", version: "0.1.2" };
const INSTRUCTIONS =
  "迷谷 MIGU 知识库。先用 search_pages / list_pages 找到页面，再 get_page 读 Markdown；" +
  "写入用 create_page / update_page（append 追加、replace 替换）/ append_blocks（文末追加块）/ " +
  "update_block（按 blockId 改单块）/ create_database_row（给数据库加行），正文为 Markdown，" +
  "[[页面标题]] 双链命中已有页时自动成链。所有写入进版本历史可回滚。" +
  "不要臆造 pageId：id 一律来自搜索/列表结果。";

class ToolError extends Error {}

const TOOLS = [
  {
    name: "search_pages",
    description:
      "全文搜索知识库（中文分词+拼音）。返回命中页面 id、标题、摘要片段。找页面先用它，不要凭标题猜 id。",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "搜索词，支持中文、拼音全拼/首字母" },
        limit: { type: "integer", minimum: 1, maximum: 50, default: 20 },
        workspaceId: { type: "string", description: "工作区 id；缺省用 Key 限定工作区或默认工作区" },
      },
      required: ["query"],
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "list_pages",
    description:
      "列出工作区页面树（不含数据库行页与回收站）。返回 id/标题/kind/parentId，可据此拼树。parentId 传 null 只看根级。",
    inputSchema: {
      type: "object",
      properties: {
        workspaceId: { type: "string" },
        parentId: { type: ["string", "null"], description: "只列该父页下的子页；null=根级；缺省=全部" },
        limit: { type: "integer", minimum: 1, maximum: 500, default: 200 },
      },
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "get_page",
    description:
      "读一页的完整内容，Markdown 返回（首行 H1 为标题），结构化结果另带 blocks 块数组（含 blockId，供 update_block 定位）。双链以 [[标题]] 呈现。",
    inputSchema: {
      type: "object",
      properties: {
        pageId: { type: "string" },
      },
      required: ["pageId"],
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "create_page",
    description:
      "新建页面（kind: page 普通页 / skill 技能页 / database 数据库页）。markdown 为正文，" +
      "首个 H1 在未给 title 时作标题。写入进版本历史。需要读写 Key。",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string" },
        markdown: { type: "string", description: "正文 Markdown" },
        parentId: { type: "string", description: "父页面 id；缺省建在根级" },
        kind: { type: "string", enum: ["page", "skill", "database"], default: "page" },
        workspaceId: { type: "string" },
      },
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  {
    name: "update_page",
    description:
      "更新页面正文。mode=append 在文末追加，mode=replace 整页替换；markdown 为 Markdown 正文" +
      "（首个 H1 保留为正文标题，除非同时传 title 改名）。改前内容自动存版本快照可回滚。需要读写 Key。",
    inputSchema: {
      type: "object",
      properties: {
        pageId: { type: "string" },
        mode: { type: "string", enum: ["append", "replace"] },
        markdown: { type: "string" },
        title: { type: "string", description: "可选：同时改标题" },
      },
      required: ["pageId", "mode", "markdown"],
    },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  },
  {
    name: "get_backlinks",
    description: "列出引用本页（双链 [[ / @ 提及）的来源页面与引用处片段。",
    inputSchema: {
      type: "object",
      properties: { pageId: { type: "string" } },
      required: ["pageId"],
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "query_database",
    description:
      "查数据库页的行：按 databaseId 或数据库名称（标题）定位，返回列定义与各行属性值" +
      "（单选/多选已解析为选项名）。",
    inputSchema: {
      type: "object",
      properties: {
        databaseId: { type: "string" },
        name: { type: "string", description: "数据库标题（与 databaseId 二选一）" },
        workspaceId: { type: "string" },
        limit: { type: "integer", minimum: 1, maximum: 500, default: 100 },
      },
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "append_blocks",
    description:
      "在页面文末追加块：markdown 正文解析为块追加（等价 update_page append，" +
      "语义更明确）。改前内容自动存版本快照。需要读写 Key。",
    inputSchema: {
      type: "object",
      properties: {
        pageId: { type: "string" },
        markdown: { type: "string", description: "要追加的 Markdown 正文" },
      },
      required: ["pageId", "markdown"],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  {
    name: "update_block",
    description:
      "按 blockId 替换单个块（块 id 来自 get_page 的块结构或建页返回；含嵌套子块）。" +
      "markdown 解析为新块原地替换（多块则展开为多块）。改前内容自动存版本快照。需要读写 Key。",
    inputSchema: {
      type: "object",
      properties: {
        pageId: { type: "string" },
        blockId: { type: "string", description: "要替换的块 id" },
        markdown: { type: "string", description: "新块的 Markdown" },
      },
      required: ["pageId", "blockId", "markdown"],
    },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  },
  {
    name: "create_database_row",
    description:
      "给数据库新建一行：databaseId 或 name（数据库标题）定位，title 为行标题，" +
      "values 按属性名填值（单选/多选填选项名或选项 id，多选传数组；" +
      "数字/复选/日期按其类型传），markdown 为行页正文（可选）。需要读写 Key。",
    inputSchema: {
      type: "object",
      properties: {
        databaseId: { type: "string" },
        name: { type: "string", description: "数据库标题（与 databaseId 二选一）" },
        title: { type: "string", description: "行标题" },
        values: {
          type: "object",
          description: "属性名 → 值，如 {\"状态\": \"进行中\", \"优先级\": 3}",
          additionalProperties: true,
        },
        markdown: { type: "string", description: "行页正文 Markdown（可选）" },
        workspaceId: { type: "string" },
      },
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
] as const;

type Args = Record<string, unknown>;
const argStr = (a: Args, k: string): string | undefined =>
  typeof a[k] === "string" && a[k] ? (a[k] as string) : undefined;
const argLimit = (a: Args, dflt: number, max: number): number => {
  const n = Number(a.limit);
  return Number.isFinite(n) && n > 0 ? Math.min(max, Math.floor(n)) : dflt;
};

export function registerMcp(app: FastifyInstance, ctx: McpContext): void {
  const { db } = ctx;

  async function authenticate(req: FastifyRequest): Promise<McpUser> {
    const auth = req.headers.authorization ?? "";
    const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
    const user = token.startsWith("mgk_") ? await ctx.verifyApiKey(token) : null;
    if (!user?.apiKey) {
      throw Object.assign(new Error("需要有效的 API Key（Bearer mgk_…）"), {
        statusCode: 401,
      });
    }
    return user;
  }

  /** Key 工作区限定 + 成员校验；未指定工作区时取 Key 限定或用户首个工作区。 */
  async function resolveWorkspace(
    user: McpUser,
    wanted: string | undefined,
    minRole: "viewer" | "member",
  ): Promise<string> {
    const keyWs = user.apiKey?.workspaceId ?? null;
    if (keyWs && wanted && wanted !== keyWs) {
      throw new ToolError("该 API Key 已限定工作区，无权访问其他工作区");
    }
    let workspaceId = wanted ?? keyWs ?? undefined;
    if (!workspaceId) {
      const rows = await db.query<Row>(
        `SELECT w.id FROM workspaces w
         JOIN workspace_members m ON m.workspace_id = w.id
         WHERE m.user_id = $1 ORDER BY w.created_at LIMIT 1`,
        [user.id],
      );
      workspaceId = rows[0]?.id as string | undefined;
      if (!workspaceId) throw new ToolError("该账号还没有工作区");
    }
    const role = await ctx.roleOf(user.id, workspaceId);
    const rank: Record<string, number> = { viewer: 1, member: 2, admin: 3, owner: 4 };
    if (!role || rank[role] < rank[minRole]) {
      throw new ToolError("没有该工作区的访问权限");
    }
    return workspaceId;
  }

  function requireWrite(user: McpUser): void {
    if (user.apiKey?.scope !== "write") {
      throw new ToolError("只读 API Key 不能写入，请换用读写 Key");
    }
  }

  async function pageRow(pageId: string): Promise<Row> {
    const rows = await db.query<Row>("SELECT * FROM pages WHERE id=$1", [pageId]);
    if (!rows[0] || rows[0].deleted_at !== null) throw new ToolError("页面不存在");
    return rows[0];
  }

  /** 页面级权限 + Key 工作区限定；无权一律报「不存在」，不泄露私有页存在性。 */
  async function requirePage(
    user: McpUser,
    pageId: string,
    need: "view" | "edit",
  ): Promise<Row> {
    const page = await pageRow(pageId);
    const keyWs = user.apiKey?.workspaceId ?? null;
    if (keyWs && keyWs !== page.workspace_id) throw new ToolError("页面不存在");
    const acc = await ctx.pageAccessById(user.id, pageId);
    if (!acc || (need === "edit" && acc !== "edit")) throw new ToolError("页面不存在");
    return page;
  }

  /** 可见页标题映射：双链解析（标题→id）与渲染（id→标题）共用。 */
  async function visibleTitles(
    user: McpUser,
    workspaceId: string,
  ): Promise<{ byId: Map<string, string>; byTitle: Map<string, string> }> {
    const acc = await ctx.accessMap(user.id, workspaceId);
    const rows = await db.query<Row>(
      "SELECT id, title FROM pages WHERE workspace_id=$1 AND deleted_at IS NULL",
      [workspaceId],
    );
    const byId = new Map<string, string>();
    const byTitle = new Map<string, string>();
    for (const r of rows) {
      if (!acc.get(r.id as string)) continue;
      byId.set(r.id as string, r.title as string);
      if (r.title && !byTitle.has(r.title as string)) {
        byTitle.set(r.title as string, r.id as string);
      }
    }
    return { byId, byTitle };
  }

  /** 写文档全套：落库 + 反链 + 搜索索引 + 版本快照（快照内容由调用方定）。 */
  async function saveDoc(
    tx: Db,
    page: Row,
    content: unknown,
    snapshot: { content: unknown } | null,
  ): Promise<void> {
    const t = Date.now();
    await tx.query(
      `INSERT INTO page_docs(page_id,content,updated_at) VALUES($1,$2::jsonb,$3)
       ON CONFLICT(page_id) DO UPDATE SET content=EXCLUDED.content,
         updated_at=EXCLUDED.updated_at`,
      [page.id, JSON.stringify(content ?? []), t],
    );
    await tx.query("UPDATE pages SET updated_at=$1 WHERE id=$2", [t, page.id]);
    await ctx.refreshLinks(tx, page.id as string, content);
    await ctx.reindexPage(tx, { ...page, updated_at: t }, content);
    if (snapshot) {
      await ctx.writeSnapshot(tx, page, snapshot.content, contentChars(snapshot.content));
    }
  }

  const pageSummary = (r: Row) => ({
    id: r.id as string,
    title: (r.title as string) || "无标题",
    kind: r.kind as string,
    parentId: (r.parent_id as string | null) ?? null,
    updatedAt: Number(r.updated_at),
  });


  interface DbProp {
    id: string;
    name: string;
    type: string;
    options?: { id: string; name: string }[];
  }

  /** 按 databaseId / name 定位数据库页并读定义（query/create row 共用）。 */
  async function resolveDatabase(
    user: McpUser,
    args: Args,
    need: "view" | "edit",
  ): Promise<{ dbPage: Row; wsId: string; properties: DbProp[] }> {
    const wsId = await resolveWorkspace(user, argStr(args, "workspaceId"), "viewer");
    let dbPage: Row | undefined;
    const databaseId = argStr(args, "databaseId");
    const nameArg = argStr(args, "name");
    if (databaseId) {
      dbPage = await requirePage(user, databaseId, need);
      if (dbPage.workspace_id !== wsId) throw new ToolError("数据库不在本工作区");
    } else if (nameArg) {
      const rows = await db.query<Row>(
        `SELECT * FROM pages WHERE workspace_id=$1 AND kind='database'
           AND deleted_at IS NULL AND title=$2 ORDER BY created_at`,
        [wsId, nameArg],
      );
      const acc = await ctx.accessMap(user.id, wsId);
      dbPage = rows.find(
        (r) => acc.get(r.id as string) && (need === "view" || acc.get(r.id as string) === "edit"),
      );
      if (!dbPage) throw new ToolError(`找不到名为「${nameArg}」的数据库`);
    } else {
      throw new ToolError("需要 databaseId 或 name");
    }
    if (dbPage.kind !== "database") throw new ToolError("该页面不是数据库页");
    const defs = await db.query<Row>("SELECT def FROM databases WHERE page_id=$1", [
      dbPage.id,
    ]);
    if (!defs[0]) throw new ToolError("数据库定义不存在");
    const def = (typeof defs[0].def === "string"
      ? JSON.parse(defs[0].def)
      : defs[0].def) as { properties: DbProp[] };
    return { dbPage, wsId, properties: def.properties ?? [] };
  }

  /** values（属性名→值）→ 落库值（属性 id→CellValue）；未知属性名报错不静默吞。 */
  function convertRowValues(
    properties: DbProp[],
    raw: unknown,
  ): Record<string, unknown> {
    if (raw === undefined || raw === null) return {};
    if (typeof raw !== "object" || Array.isArray(raw)) {
      throw new ToolError("values 须为对象（属性名 → 值）");
    }
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
      const prop =
        properties.find((p) => p.name === key) ??
        properties.find((p) => p.id === key);
      if (!prop) {
        throw new ToolError(
          `数据库没有属性「${key}」（现有：${properties.map((p) => p.name).join("、") || "无"}）`,
        );
      }
      if (value === null || value === undefined) {
        out[prop.id] = null;
        continue;
      }
      const optId = (v: unknown): string => {
        const hit = prop.options?.find((o) => o.id === v || o.name === v);
        if (!hit) {
          throw new ToolError(
            `属性「${prop.name}」没有选项「${String(v)}」（现有：${(prop.options ?? []).map((o) => o.name).join("、") || "无"}）`,
          );
        }
        return hit.id;
      };
      switch (prop.type) {
        case "select":
          out[prop.id] = optId(value);
          break;
        case "multiSelect": {
          const arr = Array.isArray(value) ? value : [value];
          out[prop.id] = arr.map(optId);
          break;
        }
        case "number": {
          const n = Number(value);
          if (!Number.isFinite(n)) throw new ToolError(`属性「${prop.name}」须为数字`);
          out[prop.id] = n;
          break;
        }
        case "checkbox":
          out[prop.id] = value === true || value === "true" || value === "Yes";
          break;
        case "relation": {
          const arr = Array.isArray(value) ? value : [value];
          out[prop.id] = arr.map((v) => String(v));
          break;
        }
        default:
          out[prop.id] = String(value);
      }
    }
    return out;
  }

  /** 递归替换块：命中 blockId 的块换成 replacement 数组；返回是否命中。 */
  function replaceBlock(
    blocks: unknown[],
    blockId: string,
    replacement: unknown[],
  ): boolean {
    for (let i = 0; i < blocks.length; i++) {
      const b = blocks[i] as Record<string, unknown>;
      if (b && typeof b === "object" && b.id === blockId) {
        blocks.splice(i, 1, ...replacement);
        return true;
      }
      const children = b?.children;
      if (Array.isArray(children) && replaceBlock(children, blockId, replacement)) {
        return true;
      }
    }
    return false;
  }

  async function callTool(
    req: FastifyRequest,
    user: McpUser,
    name: string,
    args: Args,
  ): Promise<{ text: string; structured: unknown }> {
    switch (name) {
      case "search_pages": {
        const query = argStr(args, "query");
        if (!query) throw new ToolError("缺少 query");
        const wsId = await resolveWorkspace(user, argStr(args, "workspaceId"), "viewer");
        const hits = await ctx.searchWorkspace(user.id, wsId, query, argLimit(args, 20, 50));
        const results = hits.map((h) => ({
          pageId: h.pageId,
          title: h.title || "无标题",
          snippet: h.snippet,
        }));
        return {
          text: results.length
            ? results.map((r) => `- [${r.pageId}] ${r.title}\n  ${r.snippet}`).join("\n")
            : "没有命中页面。",
          structured: { workspaceId: wsId, results },
        };
      }

      case "list_pages": {
        const wsId = await resolveWorkspace(user, argStr(args, "workspaceId"), "viewer");
        const acc = await ctx.accessMap(user.id, wsId);
        const rows = await db.query<Row>(
          `SELECT * FROM pages WHERE workspace_id=$1 AND deleted_at IS NULL
             AND kind <> 'row' ORDER BY sort_order, created_at`,
          [wsId],
        );
        let pages = rows.filter((r) => acc.get(r.id as string));
        if ("parentId" in args) {
          const pid = (args.parentId as string | null) ?? null;
          pages = pages.filter((r) => ((r.parent_id as string | null) ?? null) === pid);
        }
        pages = pages.slice(0, argLimit(args, 200, 500));
        const list = pages.map(pageSummary);
        return {
          text: list.length
            ? list.map((p) => `- [${p.id}] ${p.title}（${p.kind}）`).join("\n")
            : "工作区还没有页面。",
          structured: { workspaceId: wsId, pages: list },
        };
      }

      case "get_page": {
        const pageId = argStr(args, "pageId");
        if (!pageId) throw new ToolError("缺少 pageId");
        const page = await requirePage(user, pageId, "view");
        const content = await ctx.docContent(db, pageId);
        const { byId } = await visibleTitles(user, page.workspace_id as string);
        const body = blocksToMarkdown(content, {
          pageTitle: (id) => byId.get(id) ?? null,
        });
        const title = (page.title as string) || "无标题";
        const markdown = `# ${title}\n\n${body}\n`;
        return {
          text: markdown,
          structured: { page: pageSummary(page), markdown, blocks: content },
        };
      }

      case "create_page": {
        requireWrite(user);
        const wsId = await resolveWorkspace(user, argStr(args, "workspaceId"), "member");
        const kind = (argStr(args, "kind") ?? "page") as PageMeta["kind"];
        if (kind !== "page" && kind !== "skill" && kind !== "database") {
          throw new ToolError("kind 只能是 page / skill / database");
        }
        const parentId = argStr(args, "parentId") ?? null;
        if (parentId) {
          const parent = await requirePage(user, parentId, "edit");
          if (parent.workspace_id !== wsId) throw new ToolError("父页面不在本工作区");
        }
        const markdown = typeof args.markdown === "string" ? args.markdown : "";
        const { byTitle } = await visibleTitles(user, wsId);
        const parsed = parseMarkdown(markdown, (t) => byTitle.get(t) ?? null);
        const title = argStr(args, "title") ?? parsed.title ?? "";
        const page = await db.tx(async (tx) => {
          const created = await ctx.createPageRow(tx, {
            workspaceId: wsId,
            parentId,
            title,
            kind,
            databaseId: null,
            createdBy: user.id,
          });
          if (parsed.blocks.length) {
            const row = (await tx.query<Row>("SELECT * FROM pages WHERE id=$1", [
              created.id,
            ]))[0];
            // 初始版快照：AI 建的页从第一版起可回滚/对照
            await saveDoc(tx, row, parsed.blocks, { content: parsed.blocks });
          }
          return created;
        });
        ctx.emit(req, wsId, "page", page.id);
        return {
          text: `已创建页面 [${page.id}] ${page.title || "无标题"}（${kind}）`,
          structured: { page: { id: page.id, title: page.title, kind, parentId } },
        };
      }

      case "update_page": {
        requireWrite(user);
        const pageId = argStr(args, "pageId");
        const mode = argStr(args, "mode");
        if (!pageId) throw new ToolError("缺少 pageId");
        if (mode !== "append" && mode !== "replace") {
          throw new ToolError("mode 只能是 append / replace");
        }
        if (typeof args.markdown !== "string") throw new ToolError("缺少 markdown");
        const page = await requirePage(user, pageId, "edit");
        const wsId = page.workspace_id as string;
        const { byTitle } = await visibleTitles(user, wsId);
        const parsed = parseMarkdown(args.markdown, (t) => byTitle.get(t) ?? null);
        const newTitle = argStr(args, "title");
        let blocks = parsed.blocks;
        if (parsed.title && !newTitle) {
          // 正文首个 H1 不丢：保留为正文标题块（改名须显式传 title）
          blocks = [
            {
              id: randomUUID(),
              type: "heading",
              props: { level: 1 },
              content: [{ type: "text", text: parsed.title, styles: {} }],
              children: [],
            },
            ...blocks,
          ];
        }
        await db.tx(async (tx) => {
          const before = await ctx.docContent(tx, pageId);
          const next =
            mode === "append"
              ? [...(Array.isArray(before) ? before : []), ...blocks]
              : blocks;
          const row = { ...page };
          if (newTitle !== undefined) {
            await tx.query("UPDATE pages SET title=$1 WHERE id=$2", [newTitle, pageId]);
            row.title = newTitle;
          }
          // 改前版快照：AI 改坏了从版本历史恢复到改前
          await saveDoc(tx, row, next, { content: before });
        });
        ctx.emit(req, wsId, "page", pageId);
        return {
          text: `已${mode === "append" ? "追加到" : "替换"}页面 [${pageId}]，改前内容已存版本快照。`,
          structured: { pageId, mode, title: newTitle ?? (page.title as string) },
        };
      }

      case "get_backlinks": {
        const pageId = argStr(args, "pageId");
        if (!pageId) throw new ToolError("缺少 pageId");
        const page = await requirePage(user, pageId, "view");
        const backlinks = await ctx.backlinksFor(user.id, page);
        return {
          text: backlinks.length
            ? backlinks
                .map((b) => `- [${b.pageId}] ${b.title || "无标题"}\n  ${b.snippet}`)
                .join("\n")
            : "没有页面引用本页。",
          structured: { pageId, backlinks },
        };
      }

      case "query_database": {
        const wsId = await resolveWorkspace(user, argStr(args, "workspaceId"), "viewer");
        let dbPage: Row | undefined;
        const databaseId = argStr(args, "databaseId");
        const nameArg = argStr(args, "name");
        if (databaseId) {
          dbPage = await requirePage(user, databaseId, "view");
          if (dbPage.workspace_id !== wsId) throw new ToolError("数据库不在本工作区");
        } else if (nameArg) {
          const rows = await db.query<Row>(
            `SELECT * FROM pages WHERE workspace_id=$1 AND kind='database'
               AND deleted_at IS NULL AND title=$2 ORDER BY created_at`,
            [wsId, nameArg],
          );
          const acc = await ctx.accessMap(user.id, wsId);
          dbPage = rows.find((r) => acc.get(r.id as string));
          if (!dbPage) throw new ToolError(`找不到名为「${nameArg}」的数据库`);
        } else {
          throw new ToolError("需要 databaseId 或 name");
        }
        if (dbPage.kind !== "database") throw new ToolError("该页面不是数据库页");
        const defs = await db.query<Row>("SELECT def FROM databases WHERE page_id=$1", [
          dbPage.id,
        ]);
        if (!defs[0]) throw new ToolError("数据库定义不存在");
        const def = (typeof defs[0].def === "string"
          ? JSON.parse(defs[0].def)
          : defs[0].def) as {
          properties: {
            id: string;
            name: string;
            type: string;
            options?: { id: string; name: string }[];
          }[];
        };
        const acc = await ctx.accessMap(user.id, wsId);
        const rowRows = await db.query<Row>(
          `SELECT p.id, p.title, p.updated_at, rv.values AS row_values
           FROM row_values rv JOIN pages p ON p.id = rv.row_page_id
           WHERE rv.database_id=$1 AND p.deleted_at IS NULL
           ORDER BY rv.sort_order, p.created_at`,
          [dbPage.id],
        );
        const resolveValue = (
          prop: (typeof def.properties)[number],
          v: unknown,
        ): unknown => {
          if (v === null || v === undefined) return null;
          const optName = (id: unknown) =>
            prop.options?.find((o) => o.id === id)?.name ?? String(id);
          if (prop.type === "select") return optName(v);
          if (prop.type === "multiSelect" && Array.isArray(v)) return v.map(optName);
          return v;
        };
        const rows = rowRows
          .filter((r) => acc.get(r.id as string))
          .slice(0, argLimit(args, 100, 500))
          .map((r) => {
            const values = (typeof r.row_values === "string"
              ? JSON.parse(r.row_values)
              : r.row_values) as Record<string, unknown>;
            const out: Record<string, unknown> = {};
            for (const prop of def.properties) {
              out[prop.name] = resolveValue(prop, values[prop.id]);
            }
            return { id: r.id as string, title: (r.title as string) || "无标题", values: out };
          });
        const columns = def.properties.map((p) => ({ name: p.name, type: p.type }));
        const header = ["标题", ...columns.map((c) => c.name)].join(" | ");
        const lines = rows.map((r) =>
          [r.title, ...columns.map((c) => {
            const v = r.values[c.name];
            return Array.isArray(v) ? v.join("、") : v === null ? "" : String(v);
          })].join(" | "),
        );
        return {
          text: `数据库「${(dbPage.title as string) || "无标题"}」共 ${rows.length} 行\n${header}\n${lines.join("\n")}`,
          structured: {
            database: { id: dbPage.id, title: dbPage.title },
            columns,
            rows,
          },
        };
      }


      case "append_blocks": {
        requireWrite(user);
        const pageId = argStr(args, "pageId");
        if (!pageId) throw new ToolError("缺少 pageId");
        if (typeof args.markdown !== "string" || !args.markdown.trim()) {
          throw new ToolError("缺少 markdown");
        }
        const page = await requirePage(user, pageId, "edit");
        const wsId = page.workspace_id as string;
        const { byTitle } = await visibleTitles(user, wsId);
        const parsed = parseMarkdown(args.markdown, (t) => byTitle.get(t) ?? null);
        const blocks: unknown[] = [...parsed.blocks];
        if (parsed.title) {
          blocks.unshift({
            id: randomUUID(),
            type: "heading",
            props: { level: 1 },
            content: [{ type: "text", text: parsed.title, styles: {} }],
            children: [],
          });
        }
        if (!blocks.length) throw new ToolError("markdown 没有可追加的内容");
        await db.tx(async (tx) => {
          const before = await ctx.docContent(tx, pageId);
          const next = [...(Array.isArray(before) ? before : []), ...blocks];
          await saveDoc(tx, page, next, { content: before });
        });
        ctx.emit(req, wsId, "page", pageId);
        return {
          text: `已向页面 [${pageId}] 追加 ${blocks.length} 个块，改前内容已存版本快照。`,
          structured: { pageId, appended: blocks.length },
        };
      }

      case "update_block": {
        requireWrite(user);
        const pageId = argStr(args, "pageId");
        const blockId = argStr(args, "blockId");
        if (!pageId) throw new ToolError("缺少 pageId");
        if (!blockId) throw new ToolError("缺少 blockId");
        if (typeof args.markdown !== "string" || !args.markdown.trim()) {
          throw new ToolError("缺少 markdown");
        }
        const page = await requirePage(user, pageId, "edit");
        const wsId = page.workspace_id as string;
        const { byTitle } = await visibleTitles(user, wsId);
        const parsed = parseMarkdown(args.markdown, (t) => byTitle.get(t) ?? null);
        const replacement: unknown[] = [...parsed.blocks];
        if (parsed.title) {
          replacement.unshift({
            id: randomUUID(),
            type: "heading",
            props: { level: 1 },
            content: [{ type: "text", text: parsed.title, styles: {} }],
            children: [],
          });
        }
        if (!replacement.length) throw new ToolError("markdown 没有可替换的内容");
        await db.tx(async (tx) => {
          const before = await ctx.docContent(tx, pageId);
          const next = JSON.parse(JSON.stringify(Array.isArray(before) ? before : [])) as unknown[];
          if (!replaceBlock(next, blockId, replacement)) {
            throw new ToolError(`页面里找不到块 ${blockId}（先 get_page 看 blocks 里的 id）`);
          }
          await saveDoc(tx, page, next, { content: before });
        });
        ctx.emit(req, wsId, "page", pageId);
        return {
          text: `已替换页面 [${pageId}] 的块 ${blockId}，改前内容已存版本快照。`,
          structured: { pageId, blockId, replacedWith: replacement.length },
        };
      }

      case "create_database_row": {
        requireWrite(user);
        const { dbPage, wsId, properties } = await resolveDatabase(user, args, "edit");
        const values = convertRowValues(properties, args.values);
        const title = argStr(args, "title") ?? "";
        const markdown = typeof args.markdown === "string" ? args.markdown : "";
        const { byTitle } = await visibleTitles(user, wsId);
        const parsed = markdown
          ? parseMarkdown(markdown, (t) => byTitle.get(t) ?? null)
          : { title: null, blocks: [] as unknown[] };
        const row = await db.tx(async (tx) => {
          const created = await ctx.createPageRow(tx, {
            workspaceId: wsId,
            parentId: null,
            title: title || parsed.title || "",
            kind: "row",
            databaseId: dbPage.id as string,
            createdBy: user.id,
          });
          if (Object.keys(values).length) {
            await tx.query(
              "UPDATE row_values SET values=$1::jsonb, updated_at=$2 WHERE row_page_id=$3",
              [JSON.stringify(values), Date.now(), created.id],
            );
          }
          if (parsed.blocks.length) {
            const rowPage = (await tx.query<Row>("SELECT * FROM pages WHERE id=$1", [
              created.id,
            ]))[0];
            await saveDoc(tx, rowPage, parsed.blocks, { content: parsed.blocks });
          }
          return created;
        });
        ctx.emit(req, wsId, "database", dbPage.id as string);
        return {
          text: `已在数据库「${(dbPage.title as string) || "无标题"}」新建行 [${row.id}] ${row.title || "无标题"}。`,
          structured: {
            database: { id: dbPage.id, title: dbPage.title },
            row: { id: row.id, title: row.title },
            values: args.values ?? {},
          },
        };
      }

      default:
        throw Object.assign(new Error(`未知工具 ${name}`), { rpcCode: -32602 });
    }
  }

  interface RpcMessage {
    jsonrpc?: string;
    id?: string | number | null;
    method?: string;
    params?: Record<string, unknown>;
  }

  async function handleRpc(
    req: FastifyRequest,
    user: McpUser,
    msg: RpcMessage,
  ): Promise<Record<string, unknown> | null> {
    const isNotification = msg.id === undefined || msg.id === null;
    const reply = (result: unknown) =>
      isNotification ? null : { jsonrpc: "2.0", id: msg.id, result };
    const replyError = (code: number, message: string) =>
      isNotification
        ? null
        : { jsonrpc: "2.0", id: msg.id, error: { code, message } };
    try {
      switch (msg.method) {
        case "initialize": {
          const wanted = msg.params?.protocolVersion;
          const version =
            typeof wanted === "string" && SUPPORTED_VERSIONS.includes(wanted)
              ? wanted
              : LATEST_HANDSHAKE;
          return reply({
            protocolVersion: version,
            capabilities: { tools: { listChanged: false } },
            serverInfo: SERVER_INFO,
            instructions: INSTRUCTIONS,
          });
        }
        case "notifications/initialized":
        case "notifications/cancelled":
          return null;
        case "ping":
          return reply({});
        case "server/discover":
          return reply({
            protocolVersions: ["2026-07-28", ...SUPPORTED_VERSIONS],
            capabilities: { tools: { listChanged: false } },
            serverInfo: SERVER_INFO,
            instructions: INSTRUCTIONS,
          });
        case "tools/list":
          return reply({ tools: TOOLS });
        case "tools/call": {
          const name = msg.params?.name;
          if (typeof name !== "string") return replyError(-32602, "缺少工具名");
          const args = (msg.params?.arguments ?? {}) as Args;
          // 审计：每次 tools/call 记一行（调用者/Key/工具/结果/时间），
          // 只记元数据不记参数正文；写失败不影响调用本身。
          const audit = (status: "ok" | "error", detail: string) =>
            void db
              .query(
                `INSERT INTO mcp_audit_log(id,user_id,user_email,api_key_id,tool,status,detail,created_at)
                 VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
                [
                  randomUUID(), user.id, user.email,
                  user.apiKey?.id ?? null, name, status,
                  detail.slice(0, 500), Date.now(),
                ],
              )
              .catch((err) =>
                app.log.warn(`MCP 审计日志写入失败（${name}）：${(err as Error).message}`),
              );
          try {
            const { text, structured } = await callTool(req, user, name, args);
            audit("ok", "");
            return reply({
              content: [{ type: "text", text }],
              structuredContent: structured,
              isError: false,
            });
          } catch (e) {
            audit("error", e instanceof Error ? e.message : String(e));
            if (e instanceof ToolError) {
              // 工具级错误按规范回 isError 结果，让模型能读懂并纠正
              return reply({
                content: [{ type: "text", text: e.message }],
                isError: true,
              });
            }
            throw e;
          }
        }
        default:
          return replyError(-32601, `方法不存在：${msg.method ?? ""}`);
      }
    } catch (e) {
      const rpcCode = (e as { rpcCode?: number }).rpcCode;
      if (rpcCode) return replyError(rpcCode, (e as Error).message);
      req.log.error(e);
      return replyError(-32603, "服务器内部错误");
    }
  }

  app.post("/mcp", async (req, reply) => {
    let user: McpUser;
    try {
      user = await authenticate(req);
    } catch {
      return reply
        .code(401)
        .header("WWW-Authenticate", "Bearer")
        .send({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32001, message: "需要有效的 API Key（Bearer mgk_…）" },
        });
    }
    const body = req.body as RpcMessage | RpcMessage[] | null;
    if (!body || typeof body !== "object") {
      return reply.code(400).send({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "请求体须为 JSON-RPC 对象" },
      });
    }
    if (Array.isArray(body)) {
      // 批处理上限：单请求至多 50 条 JSON-RPC，防批放大打满服务端
      if (body.length > 50) {
        return reply.code(400).send({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32600, message: "批处理至多 50 条，请拆分请求" },
        });
      }
      const out: Record<string, unknown>[] = [];
      for (const msg of body) {
        const r = await handleRpc(req, user, msg);
        if (r) out.push(r);
      }
      if (!out.length) return reply.code(202).send();
      return reply.send(out);
    }
    const result = await handleRpc(req, user, body);
    if (!result) return reply.code(202).send();
    return reply.send(result);
  });

  // 不提供服务端 SSE 流与 session 终止：规范允许回 405
  const methodNotAllowed = async (
    _req: FastifyRequest,
    reply: { code: (n: number) => { send: (b: unknown) => unknown } },
  ) =>
    reply.code(405).send({
      jsonrpc: "2.0",
      id: null,
      error: { code: -32000, message: "本端点只接受 POST（无 SSE 流、无 session）" },
    });
  app.get("/mcp", methodNotAllowed);
  app.delete("/mcp", methodNotAllowed);
}
