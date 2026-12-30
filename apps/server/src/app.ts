// 狌狌服务端 API（M2a）：账号 + 工作区/成员权限 + 页面/文档/数据库/
// 搜索/反链/版本/模板 REST + Web 客户端静态托管。
// 形态铁律：单机不依赖本服务；联机是同一工作区的另一种状态（M2b 绑定合并）。
import {
  createHash,
  createHmac,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Fastify, { type FastifyInstance, type FastifyRequest } from "fastify";
import cors from "@fastify/cors";
import rateLimit from "@fastify/rate-limit";
import fastifyStatic from "@fastify/static";
import bcrypt from "bcryptjs";
import type {
  Backlink,
  CellValue,
  Comment,
  CommentThread,
  DatabaseData,
  DatabaseDef,
  PageDoc,
  PageMeta,
  PageTemplate,
  PageVersion,
  PageVersionMeta,
  SearchHit,
  Workspace,
} from "@xingxing/core";
import { WebSocketServer } from "ws";
import type { Db } from "./db.js";
import { registerMcp } from "./mcp.js";
import {
  ClipError,
  extractClip,
  fetchClipImage,
  fetchClipPage,
} from "./clip.js";
import { EventsHub, createCollab } from "./collab.js";
import {
  LINK_PLACEHOLDER,
  bonusScore,
  buildPageIndex,
  contentChars,
  extractLinks,
  makeSnippet,
  parseQuery,
  titleHighlights,
  type SearchRecord,
} from "./search.js";

export type Role = "owner" | "admin" | "member" | "viewer";
const ROLE_RANK: Record<Role, number> = { viewer: 1, member: 2, admin: 3, owner: 4 };

interface AuthUser {
  id: string;
  email: string;
  name: string;
  isAdmin: boolean;
  sessionId: string;
  /** 经 API Key 鉴权时存在（M2c 开放接口）。 */
  apiKey?: { id: string; scope: "read" | "write"; workspaceId: string | null };
}

declare module "fastify" {
  interface FastifyRequest {
    user?: AuthUser;
  }
}

class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
  ) {
    super(message);
  }
}
const bad = (msg: string) => new ApiError(400, "bad_request", msg);
const forbidden = () => new ApiError(403, "forbidden", "没有权限");
const notFound = (what = "资源") => new ApiError(404, "not_found", `${what}不存在`);

const now = () => Date.now();
const hashToken = (t: string) => createHash("sha256").update(t).digest("hex");
const newToken = () => randomBytes(32).toString("base64url");
const ACCESS_TTL = 1000 * 60 * 60 * 24 * 7; // 7 天
const REFRESH_TTL = 1000 * 60 * 60 * 24 * 90; // 90 天，轮换

function body(req: FastifyRequest): Record<string, unknown> {
  const b = req.body;
  if (!b || typeof b !== "object" || Array.isArray(b)) throw bad("请求体须为 JSON 对象");
  return b as Record<string, unknown>;
}
function reqStr(b: Record<string, unknown>, key: string, max = 10000): string {
  const v = b[key];
  if (typeof v !== "string" || v.length > max) throw bad(`字段 ${key} 不合法`);
  return v;
}
function optStr(
  b: Record<string, unknown>,
  key: string,
  max = 10000,
): string | null | undefined {
  const v = b[key];
  if (v === undefined) return undefined;
  if (v === null) return null;
  if (typeof v !== "string" || v.length > max) throw bad(`字段 ${key} 不合法`);
  return v;
}

/* ---------- 行映射 ---------- */
type Row = Record<string, unknown>;
const asJson = <T>(v: unknown, fallback: T): T =>
  v === null || v === undefined
    ? fallback
    : typeof v === "string"
      ? (JSON.parse(v) as T)
      : (v as T);

function mapWorkspace(r: Row): Workspace & { role?: Role } {
  return {
    id: r.id as string,
    name: r.name as string,
    createdAt: Number(r.created_at),
    updatedAt: Number(r.updated_at),
    syncState: "linked",
    serverUrl: null,
    ...(r.role ? { role: r.role as Role } : {}),
  };
}
function mapPage(r: Row): PageMeta {
  return {
    id: r.id as string,
    workspaceId: r.workspace_id as string,
    parentId: (r.parent_id as string | null) ?? null,
    kind: r.kind as PageMeta["kind"],
    databaseId: (r.database_id as string | null) ?? null,
    title: r.title as string,
    icon: (r.icon as string | null) ?? null,
    cover: (r.cover as string | null) ?? null,
    tags: asJson<string[]>(r.tags, []),
    sourceUrl: (r.source_url as string | null) ?? null,
    snapshotAttachmentId: (r.snapshot_attachment_id as string | null) ?? null,
    sortOrder: Number(r.sort_order),
    createdAt: Number(r.created_at),
    updatedAt: Number(r.updated_at),
    deletedAt: r.deleted_at === null ? null : Number(r.deleted_at),
    visibility: (r.visibility as PageMeta["visibility"]) ?? "workspace",
    createdBy: (r.created_by as string | null) ?? null,
    ...(r.access ? { access: r.access as "view" | "edit" } : {}),
  };
}

function defaultDatabaseDef(pageId: string): DatabaseDef {
  const viewId = randomUUID();
  return {
    pageId,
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
    titleWidth: 280,
    properties: [
      {
        id: randomUUID(),
        name: "状态",
        type: "select",
        width: 150,
        hidden: false,
        options: [
          { id: randomUUID(), name: "未开始", color: "gray" },
          { id: randomUUID(), name: "进行中", color: "blue" },
          { id: randomUUID(), name: "已完成", color: "green" },
        ],
      },
      { id: randomUUID(), name: "日期", type: "date", width: 150, hidden: false },
    ],
    filters: [],
    sorts: [],
    groupBy: null,
  };
}

export async function buildApp(db: Db): Promise<FastifyInstance> {
  const app = Fastify({
    logger: process.env.LOG_LEVEL !== "silent",
    bodyLimit: 12 * 1024 * 1024,
  });
  // Bearer token 鉴权（非 Cookie）：允许跨源客户端直连，关闭 credentials。
  await app.register(cors, {
    origin: true,
    credentials: false,
    methods: ["GET", "POST", "PATCH", "PUT", "DELETE"],
    allowedHeaders: [
      "authorization",
      "content-type",
      "x-xx-client",
      // MCP Streamable HTTP 客户端请求头
      "mcp-protocol-version",
      "mcp-session-id",
      "mcp-method",
      "mcp-name",
    ],
  });
  await app.register(rateLimit, { max: 1200, timeWindow: "1 minute" });
  // 空 JSON 体（如 DELETE 带 content-type 无 body）按 {} 处理
  app.addContentTypeParser(
    "application/json",
    { parseAs: "string" },
    (_req, payload, done) => {
      const text = payload as unknown as string;
      if (!text) return done(null, {});
      try {
        done(null, JSON.parse(text));
      } catch {
        done(new ApiError(400, "bad_request", "JSON 格式不正确"), undefined);
      }
    },
  );

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof ApiError) {
      return reply
        .code(err.status)
        .send({ error: { code: err.code, message: err.message } });
    }
    const e = err as { statusCode?: number; code?: string };
    if (e.statusCode === 429) {
      return reply
        .code(429)
        .send({ error: { code: "rate_limited", message: "请求太频繁，稍后再试" } });
    }
    if (e.statusCode && e.statusCode < 500) {
      return reply
        .code(e.statusCode)
        .send({ error: { code: "bad_request", message: "请求不合法" } });
    }
    req.log.error(err);
    return reply
      .code(500)
      .send({ error: { code: "internal", message: "服务器内部错误" } });
  });

  /* ---------- 鉴权 ---------- */
  const publicPaths = new Set([
    "/api/health",
    "/api/auth/register",
    "/api/auth/login",
    "/api/auth/refresh",
  ]);
  /** access token → 用户（REST 与 WS 共用同一校验）。 */
  async function verifyAccessToken(token: string): Promise<AuthUser | null> {
    if (!token) return null;
    const rows = await db.query<Row>(
      `SELECT u.id, u.email, u.name, u.is_admin, u.disabled_at, s.id AS session_id,
              s.access_expires_at
       FROM sessions s JOIN users u ON u.id = s.user_id
       WHERE s.access_token_hash = $1`,
      [hashToken(token)],
    );
    const r = rows[0];
    if (!r || r.disabled_at || Number(r.access_expires_at) < now()) return null;
    return {
      id: r.id as string,
      email: r.email as string,
      name: r.name as string,
      isAdmin: Boolean(r.is_admin),
      sessionId: r.session_id as string,
    };
  }
  /** API Key（xxk_ 前缀）→ 用户 + scope；吊销/禁用即失效，更新最后使用时间。 */
  async function verifyApiKey(token: string): Promise<AuthUser | null> {
    const rows = await db.query<Row>(
      `SELECT k.id AS key_id, k.scope, k.workspace_id, u.id, u.email, u.name,
              u.is_admin, u.disabled_at
       FROM api_keys k JOIN users u ON u.id = k.user_id
       WHERE k.key_hash=$1 AND k.revoked_at IS NULL`,
      [hashToken(token)],
    );
    const r = rows[0];
    if (!r || r.disabled_at) return null;
    void db.query("UPDATE api_keys SET last_used_at=$1 WHERE id=$2", [now(), r.key_id]).catch(() => {});
    return {
      id: r.id as string, email: r.email as string, name: r.name as string,
      isAdmin: Boolean(r.is_admin), sessionId: "",
      apiKey: {
        id: r.key_id as string,
        scope: r.scope as "read" | "write",
        workspaceId: (r.workspace_id as string | null) ?? null,
      },
    };
  }
  app.addHook("preHandler", async (req) => {
    const url = req.url.split("?")[0];
    if (!url.startsWith("/api/") || publicPaths.has(url)) return;
    if (url.startsWith("/api/public/")) return;
    if (req.method === "GET" && /^\/api\/invites\/[^/]+$/.test(url)) return;
    // 附件下载可用签名 URL（<img> 无法带 Bearer），路由内自验签名
    if (req.method === "GET" && /^\/api\/attachments\/[^/]+$/.test(url)) return;
    const auth = req.headers.authorization ?? "";
    const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
    if (!token) throw new ApiError(401, "unauthorized", "请先登录");
    const user = token.startsWith("xxk_")
      ? await verifyApiKey(token)
      : await verifyAccessToken(token);
    if (!user) throw new ApiError(401, "unauthorized", "登录已过期");
    if (user.apiKey) {
      if (user.apiKey.scope === "read" && req.method !== "GET") throw forbidden();
      if (/^\/api\/(auth|admin|api-keys)(\/|$)/.test(url)) throw forbidden();
      if (req.method === "POST" && url === "/api/workspaces") throw forbidden();
    }
    req.user = user;
  });

  /* ---------- M2b 同步基础设施：事件广播 + 附件存储 ---------- */
  const events = new EventsHub();
  /** REST 变更后广播元数据事件；origin 为发起端 clientId，客户端忽略回声。 */
  const emit = (req: FastifyRequest, workspaceId: string, kind: string, id?: string) => {
    const filter =
      id && (kind === "page" || kind === "database" || kind === "comment")
        ? async (userId: string) => (await pageAccessById(userId, id)) !== null
        : undefined;
    events.broadcast(
      workspaceId,
      { kind, id, origin: (req.headers["x-xx-client"] as string) || undefined },
      filter,
    );
  };

  const attachmentDir = process.env.ATTACHMENT_DIR ?? "./data/attachments";
  let attachmentSecret: string | null = null;
  async function getAttachmentSecret(): Promise<string> {
    if (attachmentSecret) return attachmentSecret;
    const rows = await db.query<Row>("SELECT value FROM kv WHERE key='attachment_secret'");
    if (rows[0]) {
      attachmentSecret = rows[0].value as string;
    } else {
      attachmentSecret = randomBytes(32).toString("hex");
      await db.query(
        "INSERT INTO kv(key,value) VALUES('attachment_secret',$1) ON CONFLICT DO NOTHING",
        [attachmentSecret],
      );
      const again = await db.query<Row>(
        "SELECT value FROM kv WHERE key='attachment_secret'",
      );
      attachmentSecret = (again[0]?.value as string) ?? attachmentSecret;
    }
    return attachmentSecret;
  }
  /** 附件签名 URL：HMAC(id.exp)，有效期 365 天（图片 URL 会进 Yjs 文档，短效会烂图）。 */
  async function signedAttachmentUrl(id: string): Promise<string> {
    const exp = now() + 365 * 24 * 3600 * 1000;
    const secret = await getAttachmentSecret();
    const sig = createHmac("sha256", secret).update(`${id}.${exp}`).digest("base64url");
    return `/api/attachments/${id}?t=${exp}.${sig}`;
  }
  async function verifyAttachmentSig(id: string, t: string): Promise<boolean> {
    const [expStr, sig] = t.split(".");
    const exp = Number(expStr);
    if (!exp || exp < now() || !sig) return false;
    const secret = await getAttachmentSecret();
    const expect = createHmac("sha256", secret).update(`${id}.${exp}`).digest("base64url");
    const a = Buffer.from(sig);
    const b = Buffer.from(expect);
    return a.length === b.length && timingSafeEqual(a, b);
  }
  /** 内容寻址存附件（本地文件系统起步；S3 兼容接口预留，见 compose 的 S3_*）。 */
  async function storeAttachment(
    workspaceId: string,
    userId: string,
    bytes: Buffer,
    mime: string,
  ): Promise<{ id: string; url: string; size: number; mime: string }> {
    const sha = createHash("sha256").update(bytes).digest("hex");
    const existing = await db.query<Row>(
      "SELECT id FROM attachments WHERE workspace_id=$1 AND sha256=$2",
      [workspaceId, sha],
    );
    let id = existing[0]?.id as string | undefined;
    if (!id) {
      id = randomUUID();
      await mkdir(attachmentDir, { recursive: true });
      const file = path.join(attachmentDir, sha);
      if (!existsSync(file)) await writeFile(file, bytes);
      await db.query(
        `INSERT INTO attachments(id,workspace_id,sha256,mime,size,created_by,created_at)
         VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(workspace_id,sha256) DO NOTHING`,
        [id, workspaceId, sha, mime, bytes.length, userId, now()],
      );
      const rows = await db.query<Row>(
        "SELECT id FROM attachments WHERE workspace_id=$1 AND sha256=$2",
        [workspaceId, sha],
      );
      id = rows[0].id as string;
    }
    return { id, url: await signedAttachmentUrl(id), size: bytes.length, mime };
  }
  /**
   * 把内容 JSON 里的 data: 图片抽成附件并改写为签名 URL（绑定上行/粘贴图片）。
   * 返回改写后的深拷贝；封面 data: 单独处理为 attachment:<id>。
   */
  async function extractDataUrls(
    workspaceId: string,
    userId: string,
    value: unknown,
  ): Promise<unknown> {
    if (typeof value === "string") {
      const m = value.match(/^data:([^;,]+);base64,([A-Za-z0-9+/=]+)$/);
      if (m && value.length > 4096) {
        const bytes = Buffer.from(m[2], "base64");
        if (bytes.length <= 20 * 1024 * 1024) {
          const att = await storeAttachment(workspaceId, userId, bytes, m[1]);
          return att.url;
        }
      }
      return value;
    }
    if (Array.isArray(value)) {
      const out: unknown[] = [];
      for (const v of value) out.push(await extractDataUrls(workspaceId, userId, v));
      return out;
    }
    if (value && typeof value === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        out[k] = await extractDataUrls(workspaceId, userId, v);
      }
      return out;
    }
    return value;
  }
  async function extractCover(
    workspaceId: string,
    userId: string,
    cover: string | null,
  ): Promise<string | null> {
    if (!cover?.startsWith("data:")) return cover;
    const url = (await extractDataUrls(workspaceId, userId, cover)) as string;
    const m = url.match(/^\/api\/attachments\/([^?]+)/);
    return m ? `attachment:${m[1]}` : cover;
  }
  const me = (req: FastifyRequest): AuthUser => {
    if (!req.user) throw new ApiError(401, "unauthorized", "请先登录");
    return req.user;
  };

  async function issueTokens(userId: string) {
    const accessToken = newToken();
    const refreshToken = newToken();
    const t = now();
    await db.query(
      `INSERT INTO sessions(id,user_id,access_token_hash,refresh_token_hash,
         access_expires_at,refresh_expires_at,created_at,last_used_at)
       VALUES($1,$2,$3,$4,$5,$6,$7,$7)`,
      [
        randomUUID(),
        userId,
        hashToken(accessToken),
        hashToken(refreshToken),
        t + ACCESS_TTL,
        t + REFRESH_TTL,
        t,
      ],
    );
    return { accessToken, refreshToken, accessExpiresAt: t + ACCESS_TTL };
  }

  async function roleOf(userId: string, workspaceId: string): Promise<Role | null> {
    const rows = await db.query<Row>(
      "SELECT role FROM workspace_members WHERE workspace_id=$1 AND user_id=$2",
      [workspaceId, userId],
    );
    return (rows[0]?.role as Role) ?? null;
  }
  async function requireRole(
    req: FastifyRequest,
    workspaceId: string,
    min: Role,
  ): Promise<Role> {
    const keyWs = me(req).apiKey?.workspaceId;
    if (keyWs && keyWs !== workspaceId) throw forbidden();
    const role = await roleOf(me(req).id, workspaceId);
    if (!role || ROLE_RANK[role] < ROLE_RANK[min]) throw forbidden();
    return role;
  }

  /* ---------- M2c 页面级权限 ----------
   * 语义：visibility=workspace 按工作区角色（viewer 看、member+ 改）；
   * restricted 仅创建者与显式授权；private 仅创建者。
   * 有效权限 = 祖先链（parent_id，行页走 database_id）更严者：
   * 子页收紧生效，放宽不越父级。owner/admin 不绕过 private/restricted。 */
  type Access = "view" | "edit" | null;
  const ACCESS_RANK = { view: 1, edit: 2 } as const;
  async function accessMap(
    userId: string,
    workspaceId: string,
  ): Promise<Map<string, Access>> {
    const role = await roleOf(userId, workspaceId);
    const pages = await db.query<Row>(
      `SELECT id, parent_id, database_id, visibility, created_by
       FROM pages WHERE workspace_id=$1`,
      [workspaceId],
    );
    const grants = await db.query<Row>(
      `SELECT pp.page_id, pp.level FROM page_permissions pp
       JOIN pages p ON p.id = pp.page_id
       WHERE pp.user_id=$1 AND p.workspace_id=$2`,
      [userId, workspaceId],
    );
    const grantOf = new Map(grants.map((g) => [g.page_id as string, g.level as string]));
    const byId = new Map(pages.map((p) => [p.id as string, p]));
    const memo = new Map<string, Access>();
    const own = (p: Row): Access => {
      const vis = (p.visibility as string) ?? "workspace";
      if (vis === "private") return p.created_by === userId ? "edit" : null;
      if (vis === "restricted") {
        if (p.created_by === userId) return "edit";
        const g = grantOf.get(p.id as string);
        return g === "edit" ? "edit" : g === "view" ? "view" : null;
      }
      if (!role) return null;
      return role === "viewer" ? "view" : "edit";
    };
    const resolve = (id: string, seen: Set<string>): Access => {
      if (memo.has(id)) return memo.get(id)!;
      const p = byId.get(id);
      if (!p || seen.has(id)) return null;
      seen.add(id);
      let acc = own(p);
      const parentId = (p.parent_id as string | null) ?? (p.database_id as string | null);
      if (acc && parentId && byId.has(parentId)) {
        const parentAcc = resolve(parentId, seen);
        if (!parentAcc) acc = null;
        else if (ACCESS_RANK[parentAcc] < ACCESS_RANK[acc]) acc = parentAcc;
      }
      memo.set(id, acc);
      return acc;
    };
    for (const p of pages) resolve(p.id as string, new Set());
    return memo;
  }
  async function pageAccessById(userId: string, pageId: string): Promise<Access> {
    const rows = await db.query<Row>(
      "SELECT workspace_id FROM pages WHERE id=$1",
      [pageId],
    );
    if (!rows[0]) return null;
    const map = await accessMap(userId, rows[0].workspace_id as string);
    return map.get(pageId) ?? null;
  }
  async function getPageRow(pageId: string): Promise<Row> {
    const rows = await db.query<Row>("SELECT * FROM pages WHERE id=$1", [pageId]);
    if (!rows[0]) throw notFound("页面");
    return rows[0];
  }
  async function requirePageRole(
    req: FastifyRequest,
    pageId: string,
    min: Role,
  ): Promise<Row> {
    const page = await getPageRow(pageId);
    const keyWs = me(req).apiKey?.workspaceId;
    if (keyWs && keyWs !== page.workspace_id) throw forbidden();
    const need = min === "viewer" ? 1 : 2;
    const acc = await pageAccessById(me(req).id, pageId);
    if (!acc || ACCESS_RANK[acc] < need) throw forbidden();
    return page;
  }

  /* ---------- 索引 / 反链 / 快照维护 ---------- */
  async function reindexPage(
    tx: Db,
    page: Row,
    content: unknown,
  ): Promise<void> {
    const pageId = page.id as string;
    const workspaceId = page.workspace_id as string;
    await tx.query("DELETE FROM search_terms WHERE page_id=$1", [pageId]);
    if (page.deleted_at !== null && page.deleted_at !== undefined) {
      await tx.query("DELETE FROM search_pages WHERE page_id=$1", [pageId]);
      return;
    }
    const idx = buildPageIndex(page.title as string, content);
    await tx.query(
      `INSERT INTO search_pages(page_id,workspace_id,title,icon,body_text,
         title_pinyin,title_initials,body_initials,updated_at)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)
       ON CONFLICT(page_id) DO UPDATE SET title=EXCLUDED.title,
         icon=EXCLUDED.icon, body_text=EXCLUDED.body_text,
         title_pinyin=EXCLUDED.title_pinyin,
         title_initials=EXCLUDED.title_initials,
         body_initials=EXCLUDED.body_initials, updated_at=EXCLUDED.updated_at`,
      [
        pageId,
        workspaceId,
        page.title,
        page.icon ?? null,
        idx.bodyText,
        idx.titlePinyin,
        idx.titleInitials,
        idx.bodyInitials,
        now(),
      ],
    );
    for (const [term, score] of idx.terms) {
      await tx.query(
        "INSERT INTO search_terms(workspace_id,term,page_id,score) VALUES($1,$2,$3,$4)",
        [workspaceId, term, pageId, score],
      );
    }
  }
  async function refreshLinks(tx: Db, pageId: string, content: unknown) {
    await tx.query("DELETE FROM page_links WHERE source_page_id=$1", [pageId]);
    for (const link of extractLinks(content)) {
      await tx.query(
        `INSERT INTO page_links(source_page_id,target_page_id,context)
         VALUES($1,$2,$3) ON CONFLICT DO NOTHING`,
        [pageId, link.targetId, link.context],
      );
    }
  }
  async function writeSnapshot(
    tx: Db,
    page: Row,
    content: unknown,
    chars: number,
  ): Promise<PageVersionMeta> {
    const meta: PageVersionMeta = {
      id: randomUUID(),
      pageId: page.id as string,
      title: page.title as string,
      chars,
      createdAt: now(),
    };
    await tx.query(
      `INSERT INTO page_versions(id,page_id,title,chars,content,created_at)
       VALUES($1,$2,$3,$4,$5::jsonb,$6)`,
      [meta.id, meta.pageId, meta.title, chars, JSON.stringify(content ?? []), meta.createdAt],
    );
    await tx.query(
      `DELETE FROM page_versions WHERE page_id=$1 AND id NOT IN
         (SELECT id FROM page_versions WHERE page_id=$1
          ORDER BY created_at DESC LIMIT 50)`,
      [meta.pageId],
    );
    return meta;
  }
  async function maybeSnapshot(tx: Db, page: Row, content: unknown) {
    const chars = contentChars(content);
    const rows = await tx.query<Row>(
      `SELECT chars, created_at FROM page_versions WHERE page_id=$1
       ORDER BY created_at DESC LIMIT 1`,
      [page.id],
    );
    const latest = rows[0];
    if (latest) {
      const aged = now() - Number(latest.created_at) >= 5 * 60 * 1000;
      const delta = Math.abs(chars - Number(latest.chars));
      const big = delta >= 200 && delta >= Number(latest.chars) * 0.2;
      if (!aged && !big) return;
      if (chars === Number(latest.chars) && !aged) return;
    }
    await writeSnapshot(tx, page, content, chars);
  }
  async function docContent(tx: Db, pageId: string): Promise<unknown> {
    const rows = await tx.query<Row>(
      "SELECT content FROM page_docs WHERE page_id=$1",
      [pageId],
    );
    return rows[0] ? asJson(rows[0].content, []) : [];
  }

  /* ---------- 健康 / 账号 ---------- */
  app.get("/api/health", async () => ({ ok: true, db: db.kind, version: "0.0.1" }));

  const authLimit = { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } };
  async function registrationOpen(): Promise<boolean> {
    const rows = await db.query<Row>(
      "SELECT value FROM kv WHERE key='registration_open'",
    );
    if (rows[0]) return rows[0].value === "true";
    return process.env.ALLOW_REGISTRATION !== "false";
  }
  app.post("/api/auth/register", authLimit, async (req, reply) => {
    const b = body(req);
    const inviteToken = optStr(b, "inviteToken", 500) ?? null;
    const invite = inviteToken ? await validInvite(inviteToken) : null;
    if (inviteToken && !invite) throw bad("邀请链接无效或已过期");
    if (!(await registrationOpen()) && !invite) {
      const cnt = await db.query<Row>("SELECT COUNT(*)::int AS n FROM users");
      if (Number(cnt[0].n) > 0) {
        throw new ApiError(403, "registration_closed", "本站已关闭开放注册");
      }
    }
    const email = reqStr(b, "email", 254).trim().toLowerCase();
    const password = reqStr(b, "password", 200);
    const name = (optStr(b, "name", 100) ?? "").trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw bad("邮箱格式不正确");
    if (password.length < 8) throw bad("密码至少 8 位");
    const existing = await db.query<Row>("SELECT id FROM users WHERE email=$1", [email]);
    if (existing[0]) throw new ApiError(409, "email_taken", "该邮箱已注册");
    const passwordHash = await bcrypt.hash(password, 12);
    const user = await db.tx(async (tx) => {
      const cnt = await tx.query<Row>("SELECT COUNT(*)::int AS n FROM users");
      const isAdmin = Number(cnt[0].n) === 0; // 首个注册用户为实例管理员
      const id = randomUUID();
      const t = now();
      await tx.query(
        `INSERT INTO users(id,email,name,password_hash,is_admin,created_at,updated_at)
         VALUES($1,$2,$3,$4,$5,$6,$6)`,
        [id, email, name, passwordHash, isAdmin, t],
      );
      const wsId = randomUUID();
      await tx.query(
        "INSERT INTO workspaces(id,name,created_by,created_at,updated_at) VALUES($1,$2,$3,$4,$4)",
        [wsId, "我的知识库", id, t],
      );
      await tx.query(
        "INSERT INTO workspace_members(workspace_id,user_id,role,created_at) VALUES($1,$2,'owner',$3)",
        [wsId, id, t],
      );
      return { id, email, name, isAdmin, workspaceId: wsId };
    });
    if (invite) {
      await acceptInviteRow(invite, user.id, user.email).catch(() => {});
    }
    const tokens = await issueTokens(user.id);
    return reply.code(201).send({ user, tokens });
  });

  const DUMMY_HASH = "$2b$12$abcdefghijklmnopqrstuuVzvJqJqJqJqJqJqJqJqJqJqJqJqJq";
  app.post("/api/auth/login", authLimit, async (req) => {
    const b = body(req);
    const email = reqStr(b, "email", 254).trim().toLowerCase();
    const password = reqStr(b, "password", 200);
    const rows = await db.query<Row>("SELECT * FROM users WHERE email=$1", [email]);
    const r = rows[0];
    const ok = await bcrypt.compare(password, (r?.password_hash as string) ?? DUMMY_HASH);
    if (!r || !ok) throw new ApiError(401, "bad_credentials", "邮箱或密码不正确");
    if (r.disabled_at) throw new ApiError(403, "account_disabled", "账号已被管理员禁用");
    const tokens = await issueTokens(r.id as string);
    return {
      user: {
        id: r.id,
        email: r.email,
        name: r.name,
        isAdmin: Boolean(r.is_admin),
      },
      tokens,
    };
  });

  app.post("/api/auth/refresh", authLimit, async (req) => {
    const refreshToken = reqStr(body(req), "refreshToken", 500);
    const rows = await db.query<Row>(
      `SELECT s.*, u.disabled_at FROM sessions s JOIN users u ON u.id=s.user_id
       WHERE s.refresh_token_hash=$1`,
      [hashToken(refreshToken)],
    );
    const s = rows[0];
    if (!s || s.disabled_at || Number(s.refresh_expires_at) < now()) {
      throw new ApiError(401, "unauthorized", "登录已过期，请重新登录");
    }
    // 轮换：旧 refresh 立即失效
    const accessToken = newToken();
    const nextRefresh = newToken();
    const t = now();
    await db.query(
      `UPDATE sessions SET access_token_hash=$1, refresh_token_hash=$2,
         access_expires_at=$3, refresh_expires_at=$4, last_used_at=$5 WHERE id=$6`,
      [
        hashToken(accessToken),
        hashToken(nextRefresh),
        t + ACCESS_TTL,
        t + REFRESH_TTL,
        t,
        s.id,
      ],
    );
    return {
      tokens: { accessToken, refreshToken: nextRefresh, accessExpiresAt: t + ACCESS_TTL },
    };
  });

  app.post("/api/auth/logout", async (req) => {
    await db.query("DELETE FROM sessions WHERE id=$1", [me(req).sessionId]);
    return { ok: true };
  });
  app.get("/api/auth/me", async (req) => ({ user: me(req) }));

  /* ---------- 工作区 / 成员 ---------- */
  app.get("/api/workspaces", async (req) => {
    const rows = await db.query<Row>(
      `SELECT w.*, m.role FROM workspaces w
       JOIN workspace_members m ON m.workspace_id = w.id
       WHERE m.user_id = $1 ORDER BY w.created_at`,
      [me(req).id],
    );
    const keyWs = me(req).apiKey?.workspaceId;
    return {
      workspaces: rows.filter((r) => !keyWs || r.id === keyWs).map(mapWorkspace),
    };
  });
  app.post("/api/workspaces", async (req, reply) => {
    const name = reqStr(body(req), "name", 200).trim() || "我的知识库";
    const id = randomUUID();
    const t = now();
    await db.tx(async (tx) => {
      await tx.query(
        "INSERT INTO workspaces(id,name,created_by,created_at,updated_at) VALUES($1,$2,$3,$4,$4)",
        [id, name, me(req).id, t],
      );
      await tx.query(
        "INSERT INTO workspace_members(workspace_id,user_id,role,created_at) VALUES($1,$2,'owner',$3)",
        [id, me(req).id, t],
      );
    });
    return reply.code(201).send({
      workspace: { id, name, createdAt: t, updatedAt: t, syncState: "linked", serverUrl: null, role: "owner" },
    });
  });
  app.patch("/api/workspaces/:id", async (req) => {
    const { id } = req.params as { id: string };
    await requireRole(req, id, "admin");
    const name = reqStr(body(req), "name", 200).trim();
    if (!name) throw bad("工作区名称不能为空");
    await db.query("UPDATE workspaces SET name=$1, updated_at=$2 WHERE id=$3", [
      name,
      now(),
      id,
    ]);
    emit(req, id, "workspace", id);
    return { ok: true };
  });
  app.delete("/api/workspaces/:id", async (req) => {
    const { id } = req.params as { id: string };
    await requireRole(req, id, "owner");
    await db.query("DELETE FROM workspaces WHERE id=$1", [id]);
    return { ok: true };
  });

  app.get("/api/workspaces/:id/members", async (req) => {
    const { id } = req.params as { id: string };
    await requireRole(req, id, "viewer");
    const rows = await db.query<Row>(
      `SELECT u.id, u.email, u.name, m.role, m.created_at
       FROM workspace_members m JOIN users u ON u.id = m.user_id
       WHERE m.workspace_id=$1 ORDER BY m.created_at`,
      [id],
    );
    return {
      members: rows.map((r) => ({
        userId: r.id,
        email: r.email,
        name: r.name,
        role: r.role,
        createdAt: Number(r.created_at),
      })),
    };
  });
  const parseRole = (v: unknown): Role => {
    if (v === "owner" || v === "admin" || v === "member" || v === "viewer") return v;
    throw bad("角色不合法");
  };
  app.post("/api/workspaces/:id/members", async (req, reply) => {
    const { id } = req.params as { id: string };
    const myRole = await requireRole(req, id, "admin");
    const b = body(req);
    const email = reqStr(b, "email", 254).trim().toLowerCase();
    const role = parseRole(b.role ?? "member");
    if (role === "owner" && myRole !== "owner") throw forbidden();
    const users = await db.query<Row>("SELECT id FROM users WHERE email=$1", [email]);
    if (!users[0]) {
      throw new ApiError(404, "user_not_found", "该邮箱尚未注册，请先让对方注册");
    }
    await db.query(
      `INSERT INTO workspace_members(workspace_id,user_id,role,created_at)
       VALUES($1,$2,$3,$4)
       ON CONFLICT(workspace_id,user_id) DO UPDATE SET role=EXCLUDED.role`,
      [id, users[0].id, role, now()],
    );
    return reply.code(201).send({ ok: true, userId: users[0].id, role });
  });
  async function guardLastOwner(workspaceId: string, userId: string) {
    const rows = await db.query<Row>(
      "SELECT user_id, role FROM workspace_members WHERE workspace_id=$1",
      [workspaceId],
    );
    const owners = rows.filter((r) => r.role === "owner");
    if (owners.length <= 1 && owners[0]?.user_id === userId) {
      throw bad("工作区至少保留一位所有者");
    }
  }
  app.patch("/api/workspaces/:id/members/:userId", async (req) => {
    const { id, userId } = req.params as { id: string; userId: string };
    const myRole = await requireRole(req, id, "admin");
    const role = parseRole(body(req).role);
    if (role === "owner" && myRole !== "owner") throw forbidden();
    if (role !== "owner") await guardLastOwner(id, userId);
    const rows = await db.query<Row>(
      "UPDATE workspace_members SET role=$1 WHERE workspace_id=$2 AND user_id=$3 RETURNING user_id",
      [role, id, userId],
    );
    if (!rows[0]) throw notFound("成员");
    return { ok: true };
  });
  app.delete("/api/workspaces/:id/members/:userId", async (req) => {
    const { id, userId } = req.params as { id: string; userId: string };
    if (userId !== me(req).id) await requireRole(req, id, "admin");
    else await requireRole(req, id, "viewer");
    await guardLastOwner(id, userId);
    await db.query(
      "DELETE FROM workspace_members WHERE workspace_id=$1 AND user_id=$2",
      [id, userId],
    );
    return { ok: true };
  });

  /* ---------- 页面 ---------- */
  app.get("/api/workspaces/:id/pages", async (req) => {
    const { id } = req.params as { id: string };
    await requireRole(req, id, "viewer");
    const rows = await db.query<Row>(
      "SELECT * FROM pages WHERE workspace_id=$1 ORDER BY sort_order, created_at",
      [id],
    );
    const acc = await accessMap(me(req).id, id);
    return {
      pages: rows
        .filter((r) => acc.get(r.id as string))
        .map((r) => mapPage({ ...r, access: acc.get(r.id as string) })),
    };
  });

  async function createPageRow(
    tx: Db,
    input: {
      workspaceId: string;
      parentId: string | null;
      title: string;
      kind: PageMeta["kind"];
      databaseId: string | null;
      id?: string;
      createdBy?: string;
      icon?: string | null;
      tags?: string[];
      sourceUrl?: string | null;
      snapshotAttachmentId?: string | null;
    },
  ): Promise<PageMeta> {
    const t = now();
    const id = input.id ?? randomUUID();
    let sortOrder = 0;
    if (input.kind === "row" && input.databaseId) {
      const r = await tx.query<Row>(
        "SELECT COALESCE(MAX(sort_order),-1)+1 AS n FROM row_values WHERE database_id=$1",
        [input.databaseId],
      );
      sortOrder = Number(r[0].n);
    } else {
      const r = await tx.query<Row>(
        `SELECT COALESCE(MAX(sort_order),-1)+1 AS n FROM pages
         WHERE workspace_id=$1 AND parent_id IS NOT DISTINCT FROM $2
           AND kind <> 'row' AND deleted_at IS NULL`,
        [input.workspaceId, input.parentId],
      );
      sortOrder = Number(r[0].n);
    }
    const rows = await tx.query<Row>(
      `INSERT INTO pages(id,workspace_id,parent_id,kind,database_id,title,tags,
         sort_order,created_at,updated_at,created_by,icon,source_url,
         snapshot_attachment_id)
       VALUES($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9,$9,$10,$11,$12,$13) RETURNING *`,
      [
        id,
        input.workspaceId,
        input.parentId,
        input.kind,
        input.databaseId,
        input.title,
        JSON.stringify(input.tags ?? []),
        sortOrder,
        t,
        input.createdBy ?? null,
        input.icon ?? null,
        input.sourceUrl ?? null,
        input.snapshotAttachmentId ?? null,
      ],
    );
    const page = rows[0];
    if (input.kind === "database") {
      await tx.query(
        "INSERT INTO databases(page_id,def,updated_at) VALUES($1,$2::jsonb,$3)",
        [id, JSON.stringify(defaultDatabaseDef(id)), t],
      );
    }
    if (input.kind === "row" && input.databaseId) {
      await tx.query(
        `INSERT INTO row_values(row_page_id,database_id,values,sort_order,updated_at)
         VALUES($1,$2,'{}'::jsonb,$3,$4)`,
        [id, input.databaseId, sortOrder, t],
      );
    }
    await reindexPage(tx, page, []);
    return mapPage(page);
  }

  app.post("/api/workspaces/:id/pages", async (req, reply) => {
    const { id } = req.params as { id: string };
    await requireRole(req, id, "member");
    const b = body(req);
    const parentId = optStr(b, "parentId", 100) ?? null;
    const title = (optStr(b, "title", 1000) ?? "") as string;
    const kind = (b.kind as string) ?? "page";
    if (kind !== "page" && kind !== "database" && kind !== "skill") {
      throw bad("页面种类不合法");
    }
    if (parentId) {
      const parent = await getPageRow(parentId);
      if (parent.workspace_id !== id) throw bad("父页面不在本工作区");
      if ((await pageAccessById(me(req).id, parentId)) !== "edit") throw forbidden();
    }
    const clientId = optStr(b, "id", 100) ?? undefined;
    if (clientId) {
      const existing = await db.query<Row>("SELECT * FROM pages WHERE id=$1", [clientId]);
      if (existing[0]) {
        if (existing[0].workspace_id !== id) throw bad("页面 id 已被占用");
        return reply.code(200).send({ page: mapPage(existing[0]) });
      }
    }
    const page = await db.tx((tx) =>
      createPageRow(tx, {
        workspaceId: id, parentId, title, kind, databaseId: null, id: clientId,
        createdBy: me(req).id,
      }),
    );
    emit(req, id, "page", page.id);
    return reply.code(201).send({ page });
  });

  app.patch("/api/pages/:id", async (req) => {
    const { id } = req.params as { id: string };
    const page = await requirePageRole(req, id, "member");
    const b = body(req);
    const sets: string[] = [];
    const params: unknown[] = [];
    const push = (col: string, val: unknown) => {
      params.push(val);
      sets.push(`${col}=$${params.length}`);
    };
    const title = optStr(b, "title", 1000);
    if (title !== undefined && title !== null) push("title", title);
    const icon = optStr(b, "icon", 100);
    if (icon !== undefined) push("icon", icon);
    const coverRaw = optStr(b, "cover", 8 * 1024 * 1024);
    if (coverRaw !== undefined) {
      push(
        "cover",
        await extractCover(page.workspace_id as string, me(req).id, coverRaw),
      );
    }
    if (b.tags !== undefined) {
      if (!Array.isArray(b.tags) || b.tags.some((t) => typeof t !== "string")) {
        throw bad("tags 不合法");
      }
      params.push(JSON.stringify(b.tags));
      sets.push(`tags=$${params.length}::jsonb`);
    }
    const sourceUrl = optStr(b, "sourceUrl", 4000);
    if (sourceUrl !== undefined) push("source_url", sourceUrl);
    const snapshotAttachmentId = optStr(b, "snapshotAttachmentId", 100);
    if (snapshotAttachmentId !== undefined) {
      push("snapshot_attachment_id", snapshotAttachmentId);
    }
    const parentId = optStr(b, "parentId", 100);
    if (parentId !== undefined) {
      if (parentId) {
        const parent = await getPageRow(parentId);
        if (parent.workspace_id !== page.workspace_id) throw bad("父页面不在本工作区");
        if ((await pageAccessById(me(req).id, parentId)) !== "edit") throw forbidden();
      }
      push("parent_id", parentId);
    }
    if (b.sortOrder !== undefined) {
      if (typeof b.sortOrder !== "number" || !Number.isFinite(b.sortOrder)) {
        throw bad("sortOrder 不合法");
      }
      push("sort_order", b.sortOrder);
    }
    if (b.deletedAt !== undefined) {
      if (b.deletedAt !== null && typeof b.deletedAt !== "number") {
        throw bad("deletedAt 不合法");
      }
      push("deleted_at", b.deletedAt);
    }
    if (sets.length === 0) return { ok: true };
    params.push(now(), id);
    await db.tx(async (tx) => {
      const rows = await tx.query<Row>(
        `UPDATE pages SET ${sets.join(",")}, updated_at=$${params.length - 1}
         WHERE id=$${params.length} RETURNING *`,
        params,
      );
      // 标题/图标/删除状态变化同步搜索索引
      await reindexPage(tx, rows[0], await docContent(tx, id));
    });
    emit(req, page.workspace_id as string, "page", id);
    return { ok: true };
  });

  app.delete("/api/pages/:id", async (req) => {
    const { id } = req.params as { id: string };
    const page = await requirePageRole(req, id, "member");
    await db.query("DELETE FROM pages WHERE id=$1", [id]);
    emit(req, page.workspace_id as string, "page", id);
    return { ok: true };
  });

  app.get("/api/pages/:id/doc", async (req) => {
    const { id } = req.params as { id: string };
    await requirePageRole(req, id, "viewer");
    const rows = await db.query<Row>(
      "SELECT content, yjs_state IS NOT NULL AS has_yjs, updated_at FROM page_docs WHERE page_id=$1",
      [id],
    );
    const doc: PageDoc | null = rows[0]
      ? {
          pageId: id,
          content: asJson(rows[0].content, []),
          // 只标记有无 Yjs 状态（真状态走 WS 同步，不经 REST 下发）
          yjsState: rows[0].has_yjs ? "present" : null,
          updatedAt: Number(rows[0].updated_at),
        }
      : null;
    return { doc };
  });
  app.put("/api/pages/:id/doc", async (req) => {
    const { id } = req.params as { id: string };
    const page = await requirePageRole(req, id, "member");
    const b = body(req);
    if (!("content" in b)) throw bad("缺少 content");
    const content = await extractDataUrls(
      page.workspace_id as string,
      me(req).id,
      b.content,
    );
    const yjsState =
      typeof b.yjsState === "string" && b.yjsState
        ? Buffer.from(b.yjsState, "base64")
        : null;
    const t = now();
    await db.tx(async (tx) => {
      await tx.query(
        `INSERT INTO page_docs(page_id,content,yjs_state,updated_at)
         VALUES($1,$2::jsonb,$3,$4)
         ON CONFLICT(page_id) DO UPDATE SET content=EXCLUDED.content,
           yjs_state=COALESCE(EXCLUDED.yjs_state, page_docs.yjs_state),
           updated_at=EXCLUDED.updated_at`,
        [id, JSON.stringify(content ?? []), yjsState, t],
      );
      await tx.query("UPDATE pages SET updated_at=$1 WHERE id=$2", [t, id]);
      await refreshLinks(tx, id, content);
      await reindexPage(tx, { ...page, updated_at: t }, content);
      await maybeSnapshot(tx, page, content);
    });
    return { ok: true, updatedAt: t };
  });

  /** 反链（REST 与 MCP 共用）：来源页按页面级权限过滤，无权来源不可见。 */
  async function backlinksFor(userId: string, target: Row): Promise<Backlink[]> {
    const rows = await db.query<Row>(
      `SELECT p.id, p.title, p.icon, p.updated_at, l.context
       FROM page_links l JOIN pages p ON p.id = l.source_page_id
       WHERE l.target_page_id=$1 AND p.deleted_at IS NULL
         AND p.workspace_id=$2
       ORDER BY p.updated_at DESC`,
      [target.id, target.workspace_id],
    );
    const acc = await accessMap(userId, target.workspace_id as string);
    const seen = new Set<string>();
    const backlinks: Backlink[] = [];
    for (const r of rows) {
      if (!acc.get(r.id as string)) continue;
      if (seen.has(r.id as string)) continue;
      seen.add(r.id as string);
      backlinks.push({
        pageId: r.id as string,
        title: r.title as string,
        icon: (r.icon as string | null) ?? null,
        snippet: (r.context as string)
          .split(LINK_PLACEHOLDER)
          .join((target.title as string) || "无标题"),
        updatedAt: Number(r.updated_at),
      });
    }
    return backlinks;
  }

  app.get("/api/pages/:id/backlinks", async (req) => {
    const { id } = req.params as { id: string };
    const target = await requirePageRole(req, id, "viewer");
    return { backlinks: await backlinksFor(me(req).id, target) };
  });

  /* ---------- 搜索 ---------- */
  /** 工作区搜索（REST 与 MCP 共用）：命中按页面级权限过滤。 */
  async function searchWorkspace(
    userId: string,
    id: string,
    q: string,
    limit: number,
  ): Promise<SearchHit[]> {
    const parsed = parseQuery(q.trim());
    if (!q.trim() || (parsed.terms.length === 0 && !parsed.pinyin)) {
      return [];
    }
    const scores = new Map<string, number>();
    if (parsed.terms.length) {
      const rows = await db.query<Row>(
        `SELECT page_id, SUM(score)::int AS s FROM search_terms
         WHERE workspace_id=$1 AND term = ANY($2) GROUP BY page_id`,
        [id, parsed.terms],
      );
      for (const r of rows) scores.set(r.page_id as string, Number(r.s));
    }
    for (const prefix of parsed.prefixTerms) {
      const like = prefix.replace(/[%_\\]/g, "\\$&") + "%";
      const rows = await db.query<Row>(
        `SELECT page_id, SUM(score)::int AS s FROM search_terms
         WHERE workspace_id=$1 AND term LIKE $2 ESCAPE '\\' AND term <> $3
         GROUP BY page_id`,
        [id, like, prefix],
      );
      for (const r of rows) {
        scores.set(r.page_id as string, (scores.get(r.page_id as string) ?? 0) + Number(r.s));
      }
    }
    // 候选记录：term 命中 + 拼音扫描（标题全拼/首字母、正文首字母）
    const candidateIds = new Set(scores.keys());
    let records: Row[] = [];
    if (parsed.pinyin) {
      records = await db.query<Row>(
        "SELECT * FROM search_pages WHERE workspace_id=$1",
        [id],
      );
    } else if (candidateIds.size) {
      records = await db.query<Row>(
        "SELECT * FROM search_pages WHERE workspace_id=$1 AND page_id = ANY($2)",
        [id, [...candidateIds]],
      );
    }
    const acc = await accessMap(userId, id);
    const hits: SearchHit[] = [];
    for (const r of records) {
      if (!acc.get(r.page_id as string)) continue;
      const rec: SearchRecord = {
        pageId: r.page_id as string,
        title: r.title as string,
        icon: (r.icon as string | null) ?? null,
        bodyText: r.body_text as string,
        titlePinyin: r.title_pinyin as string,
        titleInitials: r.title_initials as string,
        bodyInitials: r.body_initials as string,
      };
      const score = (scores.get(rec.pageId) ?? 0) + bonusScore(rec, parsed);
      if (score <= 0) continue;
      const { snippet, highlights } = makeSnippet(rec.bodyText, parsed);
      hits.push({
        pageId: rec.pageId,
        title: rec.title,
        icon: rec.icon,
        score,
        snippet,
        highlights,
        titleHighlights: titleHighlights(rec.title, parsed),
      });
    }
    hits.sort((a, b) => b.score - a.score);
    return hits.slice(0, limit);
  }

  app.get("/api/workspaces/:id/search", async (req) => {
    const { id } = req.params as { id: string };
    await requireRole(req, id, "viewer");
    const q = ((req.query as Row)?.q as string) ?? "";
    const limit = Math.min(
      50,
      Math.max(1, Number((req.query as Row)?.limit ?? 20) || 20),
    );
    return { hits: await searchWorkspace(me(req).id, id, q, limit) };
  });

  /* ---------- 数据库 ---------- */
  app.get("/api/pages/:id/database", async (req) => {
    const { id } = req.params as { id: string };
    await requirePageRole(req, id, "viewer");
    const defs = await db.query<Row>("SELECT def FROM databases WHERE page_id=$1", [id]);
    if (!defs[0]) return { database: null as DatabaseData | null };
    const rows = await db.query<Row>(
      `SELECT p.*, rv.values AS row_values, rv.sort_order AS row_sort
       FROM row_values rv JOIN pages p ON p.id = rv.row_page_id
       WHERE rv.database_id=$1 AND p.deleted_at IS NULL
       ORDER BY rv.sort_order, p.created_at`,
      [id],
    );
    const acc = await accessMap(
      me(req).id,
      (await getPageRow(id)).workspace_id as string,
    );
    const database: DatabaseData = {
      def: asJson<DatabaseDef>(defs[0].def, defaultDatabaseDef(id)),
      rows: rows.filter((r) => acc.get(r.id as string)).map((r) => ({
        page: mapPage(r),
        values: asJson<Record<string, CellValue>>(r.row_values, {}),
        sortOrder: Number(r.row_sort),
      })),
    };
    return { database };
  });
  app.put("/api/pages/:id/database", async (req) => {
    const { id } = req.params as { id: string };
    const dbPage = await requirePageRole(req, id, "member");
    const def = body(req).def as DatabaseDef | undefined;
    if (!def || !Array.isArray(def.properties)) throw bad("数据库定义不合法");
    await db.query(
      `INSERT INTO databases(page_id,def,updated_at) VALUES($1,$2::jsonb,$3)
       ON CONFLICT(page_id) DO UPDATE SET def=EXCLUDED.def, updated_at=EXCLUDED.updated_at`,
      [id, JSON.stringify({ ...def, pageId: id }), now()],
    );
    emit(req, dbPage.workspace_id as string, "database", id);
    return { ok: true };
  });
  app.post("/api/pages/:id/rows", async (req, reply) => {
    const { id } = req.params as { id: string };
    const dbPage = await requirePageRole(req, id, "member");
    if (dbPage.kind !== "database") throw bad("不是数据库页");
    const b = body(req);
    const title = (optStr(b, "title", 1000) ?? "") as string;
    const clientId = optStr(b, "id", 100) ?? undefined;
    if (clientId) {
      const existing = await db.query<Row>("SELECT * FROM pages WHERE id=$1", [clientId]);
      if (existing[0]) return reply.code(200).send({ page: mapPage(existing[0]) });
    }
    const page = await db.tx((tx) =>
      createPageRow(tx, {
        workspaceId: dbPage.workspace_id as string,
        parentId: null,
        title,
        kind: "row",
        databaseId: id,
        id: clientId,
        createdBy: me(req).id,
      }),
    );
    emit(req, dbPage.workspace_id as string, "database", id);
    return reply.code(201).send({ page });
  });
  app.put("/api/rows/:id/values", async (req) => {
    const { id } = req.params as { id: string };
    const rowPage = await requirePageRole(req, id, "member");
    const values = body(req).values;
    if (!values || typeof values !== "object" || Array.isArray(values)) {
      throw bad("values 不合法");
    }
    const rows = await db.query<Row>(
      "UPDATE row_values SET values=$1::jsonb, updated_at=$2 WHERE row_page_id=$3 RETURNING row_page_id",
      [JSON.stringify(values), now(), id],
    );
    if (!rows[0]) throw notFound("行");
    emit(req, rowPage.workspace_id as string, "database", rowPage.database_id as string);
    return { ok: true };
  });
  app.post("/api/pages/:id/rows/reorder", async (req) => {
    const { id } = req.params as { id: string };
    const dbPage = await requirePageRole(req, id, "member");
    const ordered = body(req).orderedRowIds;
    if (!Array.isArray(ordered) || ordered.some((x) => typeof x !== "string")) {
      throw bad("orderedRowIds 不合法");
    }
    await db.tx(async (tx) => {
      for (let i = 0; i < ordered.length; i++) {
        await tx.query(
          "UPDATE row_values SET sort_order=$1 WHERE row_page_id=$2 AND database_id=$3",
          [i, ordered[i], id],
        );
      }
    });
    emit(req, dbPage.workspace_id as string, "database", id);
    return { ok: true };
  });

  /* ---------- 版本 / 模板 ---------- */
  app.get("/api/pages/:id/versions", async (req) => {
    const { id } = req.params as { id: string };
    await requirePageRole(req, id, "viewer");
    const rows = await db.query<Row>(
      `SELECT id, page_id, title, chars, created_at FROM page_versions
       WHERE page_id=$1 ORDER BY created_at DESC`,
      [id],
    );
    const versions: PageVersionMeta[] = rows.map((r) => ({
      id: r.id as string,
      pageId: r.page_id as string,
      title: r.title as string,
      chars: Number(r.chars),
      createdAt: Number(r.created_at),
    }));
    return { versions };
  });
  app.get("/api/versions/:id", async (req) => {
    const { id } = req.params as { id: string };
    const rows = await db.query<Row>("SELECT * FROM page_versions WHERE id=$1", [id]);
    if (!rows[0]) throw notFound("版本");
    await requirePageRole(req, rows[0].page_id as string, "viewer");
    const r = rows[0];
    const version: PageVersion = {
      id: r.id as string,
      pageId: r.page_id as string,
      title: r.title as string,
      chars: Number(r.chars),
      createdAt: Number(r.created_at),
      content: asJson(r.content, []),
    };
    return { version };
  });
  app.post("/api/pages/:id/versions", async (req, reply) => {
    const { id } = req.params as { id: string };
    const page = await requirePageRole(req, id, "member");
    const version = await db.tx(async (tx) => {
      const docs = await tx.query<Row>(
        "SELECT content FROM page_docs WHERE page_id=$1",
        [id],
      );
      if (!docs[0]) return null;
      const content = asJson(docs[0].content, []);
      return writeSnapshot(tx, page, content, contentChars(content));
    });
    return reply.code(201).send({ version });
  });

  app.get("/api/workspaces/:id/templates", async (req) => {
    const { id } = req.params as { id: string };
    await requireRole(req, id, "viewer");
    const rows = await db.query<Row>(
      "SELECT * FROM templates WHERE workspace_id=$1 ORDER BY created_at",
      [id],
    );
    const templates: PageTemplate[] = rows.map((r) => ({
      id: r.id as string,
      name: r.name as string,
      icon: (r.icon as string | null) ?? null,
      content: asJson(r.content, []),
      createdAt: Number(r.created_at),
    }));
    return { templates };
  });
  app.post("/api/workspaces/:id/templates", async (req, reply) => {
    const { id } = req.params as { id: string };
    await requireRole(req, id, "member");
    const b = body(req);
    const template: PageTemplate = {
      id: randomUUID(),
      name: reqStr(b, "name", 200),
      icon: optStr(b, "icon", 100) ?? null,
      content: b.content ?? [],
      createdAt: now(),
    };
    await db.query(
      `INSERT INTO templates(id,workspace_id,name,icon,content,created_by,created_at)
       VALUES($1,$2,$3,$4,$5::jsonb,$6,$7)`,
      [
        template.id,
        id,
        template.name,
        template.icon,
        JSON.stringify(template.content),
        me(req).id,
        template.createdAt,
      ],
    );
    return reply.code(201).send({ template });
  });
  app.delete("/api/templates/:id", async (req) => {
    const { id } = req.params as { id: string };
    const rows = await db.query<Row>(
      "SELECT workspace_id FROM templates WHERE id=$1",
      [id],
    );
    if (!rows[0]) throw notFound("模板");
    await requireRole(req, rows[0].workspace_id as string, "member");
    await db.query("DELETE FROM templates WHERE id=$1", [id]);
    return { ok: true };
  });

  /* ---------- M2b：文档种子化 claim / 附件 / 绑定导入 ---------- */

  /**
   * 存量文档（只有 content 快照、无 yjs_state）首次联机打开时，
   * 由首个客户端 claim 后从快照种子化 Y.Doc，避免双端同时种子化内容翻倍。
   */
  app.post("/api/pages/:id/doc/seed-claim", async (req) => {
    const { id } = req.params as { id: string };
    await requirePageRole(req, id, "member");
    const rows = await db.query<Row>(
      "SELECT yjs_state IS NOT NULL AS has_yjs, seed_claimed_at FROM page_docs WHERE page_id=$1",
      [id],
    );
    if (rows[0]?.has_yjs) return { claimed: false, reason: "exists" };
    const claimedAt = rows[0]?.seed_claimed_at
      ? Number(rows[0].seed_claimed_at)
      : 0;
    if (claimedAt && now() - claimedAt < 30_000) {
      return { claimed: false, reason: "in-progress" };
    }
    await db.query(
      `INSERT INTO page_docs(page_id,content,seed_claimed_at,updated_at)
       VALUES($1,'[]'::jsonb,$2,$2)
       ON CONFLICT(page_id) DO UPDATE SET seed_claimed_at=$2
       WHERE page_docs.yjs_state IS NULL`,
      [id, now()],
    );
    return { claimed: true };
  });

  // 附件上传：原始二进制体（图片/文件），内容寻址去重
  app.addContentTypeParser(
    ["image/png", "image/jpeg", "image/gif", "image/webp", "image/svg+xml", "application/octet-stream"],
    { parseAs: "buffer", bodyLimit: 20 * 1024 * 1024 },
    (_req, payload, done) => done(null, payload),
  );
  app.post("/api/workspaces/:id/attachments", async (req, reply) => {
    const { id } = req.params as { id: string };
    await requireRole(req, id, "member");
    const bytes = req.body as Buffer;
    if (!Buffer.isBuffer(bytes) || bytes.length === 0) throw bad("附件内容为空");
    const mime = (req.headers["content-type"] ?? "application/octet-stream").split(";")[0];
    const att = await storeAttachment(id, me(req).id, bytes, mime);
    return reply.code(201).send({ attachment: att });
  });
  app.get("/api/attachments/:id/url", async (req) => {
    const { id } = req.params as { id: string };
    const rows = await db.query<Row>(
      "SELECT workspace_id FROM attachments WHERE id=$1",
      [id],
    );
    if (!rows[0]) throw notFound("附件");
    await requireRole(req, rows[0].workspace_id as string, "viewer");
    return { url: await signedAttachmentUrl(id) };
  });
  app.get("/api/attachments/:id", async (req, reply) => {
    const { id } = req.params as { id: string };
    const rows = await db.query<Row>("SELECT * FROM attachments WHERE id=$1", [id]);
    if (!rows[0]) throw notFound("附件");
    const att = rows[0];
    // 鉴权：签名 URL（<img> 用）或 Bearer + 工作区成员
    const t = ((req.query as Row)?.t as string) ?? "";
    const signed = t ? await verifyAttachmentSig(id, t) : false;
    if (!signed) {
      const auth = req.headers.authorization ?? "";
      const user = await verifyAccessToken(
        auth.startsWith("Bearer ") ? auth.slice(7) : "",
      );
      if (!user) throw new ApiError(401, "unauthorized", "请先登录");
      const role = await roleOf(user.id, att.workspace_id as string);
      if (!role) throw forbidden();
    }
    let bytes: Buffer;
    try {
      bytes = await readFile(path.join(attachmentDir, att.sha256 as string));
    } catch {
      throw notFound("附件文件");
    }
    const mime = att.mime as string;
    const out = reply
      .header("content-type", mime)
      .header("cache-control", "private, max-age=86400")
      .header("x-content-type-options", "nosniff");
    // 剪藏快照是 HTML 附件：沙箱 CSP + 下载处置，防清洗漏网脚本在本站源执行
    if (mime.startsWith("text/html")) {
      out
        .header("content-security-policy", "sandbox")
        .header("content-disposition", "attachment; filename=clip-snapshot.html");
    }
    return out.send(bytes);
  });

  /* ---------- P2b 网页剪藏 + 微信适配 + 快照 ---------- */

  const clipLimit = { config: { rateLimit: { max: 20, timeWindow: "1 minute" } } };
  /**
   * POST /api/clip { url, workspaceId, snapshot?, parentId? }
   * 服务端抓取（SSRF 防护见 clip.ts）→ 正文提取 → 建页；图片转附件
   * （失败保留原 URL）；snapshot 默认开，原文清洗后存附件防链接失效。
   * 单机无服务端时客户端不调此接口（入口如实引导连接服务端）。
   */
  app.post("/api/clip", clipLimit, async (req, reply) => {
    const b = body(req);
    const url = reqStr(b, "url", 4000).trim();
    const workspaceId = reqStr(b, "workspaceId", 100);
    const snapshot = b.snapshot !== false;
    const parentId = optStr(b, "parentId", 100) ?? null;
    await requireRole(req, workspaceId, "member");
    if (parentId) {
      const parent = await getPageRow(parentId);
      if (parent.workspace_id !== workspaceId) throw bad("父页面不在本工作区");
      if ((await pageAccessById(me(req).id, parentId)) !== "edit") throw forbidden();
    }
    // 验收脚本专用：精确放行本地测试文章源（生产禁止设置，见 clip.ts 头注）
    const allowOrigin = process.env.XX_CLIP_TEST_ORIGIN || null;
    let extracted;
    try {
      const { finalUrl, html } = await fetchClipPage(url, allowOrigin);
      extracted = extractClip(html, finalUrl);
    } catch (e) {
      if (e instanceof ClipError) throw new ApiError(e.status, e.code, e.message);
      throw e;
    }
    const { meta, blocks, imageUrls, snapshotHtml } = extracted;

    // 图片转附件（内容寻址去重）；并发 4、上限 30 张，失败保留原 URL
    const proto =
      (req.headers["x-forwarded-proto"] as string)?.split(",")[0] || req.protocol;
    const host =
      (req.headers["x-forwarded-host"] as string)?.split(",")[0] || req.headers.host;
    const origin = host ? `${proto}://${host}` : "";
    const urlMap = new Map<string, string>();
    const queue = [...new Set(imageUrls)].slice(0, 30);
    let stored = 0;
    await Promise.all(
      Array.from({ length: Math.min(4, queue.length) }, async () => {
        for (;;) {
          const imgUrl = queue.shift();
          if (!imgUrl) return;
          const got = await fetchClipImage(imgUrl, allowOrigin, meta.sourceUrl);
          if (!got) continue;
          try {
            const att = await storeAttachment(workspaceId, me(req).id, got.bytes, got.mime);
            urlMap.set(imgUrl, origin + att.url);
            stored += 1;
          } catch { /* 存附件失败保留原 URL */ }
        }
      }),
    );
    const rewriteImages = (value: unknown): unknown => {
      if (Array.isArray(value)) return value.map(rewriteImages);
      if (value && typeof value === "object") {
        const out: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
          out[k] =
            k === "url" && typeof v === "string" && urlMap.has(v)
              ? urlMap.get(v)
              : rewriteImages(v);
        }
        return out;
      }
      return value;
    };
    const content = rewriteImages(blocks);

    let snapshotAttachmentId: string | null = null;
    if (snapshot) {
      const att = await storeAttachment(
        workspaceId,
        me(req).id,
        Buffer.from(snapshotHtml, "utf-8"),
        "text/html; charset=utf-8",
      );
      snapshotAttachmentId = att.id;
    }

    const page = await db.tx(async (tx) => {
      const created = await createPageRow(tx, {
        workspaceId,
        parentId,
        title: meta.title,
        kind: "page",
        databaseId: null,
        createdBy: me(req).id,
        icon: "🔖",
        tags: ["剪藏"],
        sourceUrl: meta.sourceUrl,
        snapshotAttachmentId,
      });
      const t = now();
      await tx.query(
        `INSERT INTO page_docs(page_id,content,updated_at) VALUES($1,$2::jsonb,$3)
         ON CONFLICT(page_id) DO UPDATE SET content=EXCLUDED.content,
           updated_at=EXCLUDED.updated_at`,
        [created.id, JSON.stringify(content), t],
      );
      await refreshLinks(tx, created.id, content);
      const rows = await tx.query<Row>("SELECT * FROM pages WHERE id=$1", [created.id]);
      await reindexPage(tx, rows[0], content);
      return created;
    });
    emit(req, workspaceId, "page", page.id);
    return reply.code(201).send({
      page,
      meta,
      snapshotAttachmentId,
      images: {
        total: new Set(imageUrls).size,
        stored,
        keptOriginal: new Set(imageUrls).size - stored,
      },
    });
  });

  /** 查看剪藏快照：只读渲染清洗后原文（CSP 沙箱禁脚本），需页面查看权限。 */
  app.get("/api/pages/:id/snapshot", async (req, reply) => {
    const { id } = req.params as { id: string };
    const page = await requirePageRole(req, id, "viewer");
    const attId = page.snapshot_attachment_id as string | null;
    if (!attId) throw notFound("快照");
    const rows = await db.query<Row>("SELECT * FROM attachments WHERE id=$1", [attId]);
    if (!rows[0]) throw notFound("快照");
    let bytes: Buffer;
    try {
      bytes = await readFile(path.join(attachmentDir, rows[0].sha256 as string));
    } catch {
      throw notFound("快照文件");
    }
    return reply
      .header("content-type", "text/html; charset=utf-8")
      .header(
        "content-security-policy",
        "default-src 'none'; img-src https: http: data:; " +
          "style-src 'unsafe-inline' https: http:; font-src https: http: data:; sandbox",
      )
      .header("x-content-type-options", "nosniff")
      .header("cache-control", "private, max-age=3600")
      .send(bytes);
  });

  /**
   * 绑定上行合并：本地工作区全部页面/数据库/版本/模板一次性导入目标工作区。
   * 同 id 保留；同 id 内容相同跳过；同 id 内容不同（或 id 属其他工作区）
   * 生成「（冲突副本）」新页并在报告里列明，绝不覆盖服务端已有数据。
   */
  app.post(
    "/api/workspaces/:id/import",
    { bodyLimit: 64 * 1024 * 1024 },
    async (req) => {
      const { id: wsId } = req.params as { id: string };
      await requireRole(req, wsId, "member");
      const b = body(req);
      const pagesIn = Array.isArray(b.pages) ? (b.pages as Row[]) : [];
      const templatesIn = Array.isArray(b.templates) ? (b.templates as Row[]) : [];
      const report = {
        created: 0,
        skipped: 0,
        conflicts: [] as { id: string; title: string; copyId: string }[],
        templatesCreated: 0,
        templatesSkipped: 0,
        commentsCreated: 0,
      };
      const idMap = new Map<string, string>(); // 原 id → 落库 id（冲突副本重映射）
      const remap = (v: unknown): string | null =>
        typeof v === "string" && v ? (idMap.get(v) ?? v) : null;

      for (const entry of pagesIn) {
        const meta = (entry.meta ?? {}) as Row;
        const srcId = meta.id as string;
        if (!srcId) continue;
        const content = await extractDataUrls(wsId, me(req).id, entry.content ?? []);
        const cover = await extractCover(
          wsId,
          me(req).id,
          (meta.cover as string | null) ?? null,
        );
        const existing = await db.query<Row>(
          "SELECT * FROM pages WHERE id=$1",
          [srcId],
        );
        let targetId = srcId;
        let title = (meta.title as string) ?? "";
        if (existing[0]) {
          const sameWs = existing[0].workspace_id === wsId;
          let identical = false;
          if (sameWs) {
            const docRows = await db.query<Row>(
              "SELECT content FROM page_docs WHERE page_id=$1",
              [srcId],
            );
            const existingContent = docRows[0]
              ? asJson(docRows[0].content, [])
              : [];
            identical =
              (existing[0].title as string) === title &&
              JSON.stringify(existingContent) === JSON.stringify(content);
          }
          if (identical) {
            idMap.set(srcId, srcId);
            report.skipped++;
            report.commentsCreated += await importPageComments(
              wsId, srcId, entry.comments, me(req).id,
            );
            continue;
          }
          targetId = randomUUID();
          title = `${title || "无标题"}（冲突副本）`;
          report.conflicts.push({ id: srcId, title: (meta.title as string) ?? "", copyId: targetId });
        }
        idMap.set(srcId, targetId);
        const parentId = remap(meta.parentId);
        const databaseId = remap(meta.databaseId);
        const t = now();
        await db.tx(async (tx) => {
          // 父页/数据库页必须已存在（客户端按父先子后排序发送），否则落根级
          const parentOk =
            parentId &&
            (await tx.query<Row>("SELECT id FROM pages WHERE id=$1 AND workspace_id=$2", [parentId, wsId]))[0];
          const dbOk =
            databaseId &&
            (await tx.query<Row>("SELECT id FROM pages WHERE id=$1 AND workspace_id=$2", [databaseId, wsId]))[0];
          const pageRows = await tx.query<Row>(
            `INSERT INTO pages(id,workspace_id,parent_id,kind,database_id,title,
               icon,cover,tags,sort_order,created_at,updated_at,deleted_at,created_by,
               source_url,snapshot_attachment_id)
             VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,$11,$12,$13,$14,$15,$16) RETURNING *`,
            [
              targetId,
              wsId,
              parentOk ? parentId : null,
              (meta.kind as string) ?? "page",
              dbOk ? databaseId : null,
              title,
              (meta.icon as string | null) ?? null,
              cover,
              JSON.stringify(Array.isArray(meta.tags) ? meta.tags : []),
              Number(meta.sortOrder ?? 0),
              Number(meta.createdAt ?? t),
              Number(meta.updatedAt ?? t),
              meta.deletedAt ? Number(meta.deletedAt) : null,
              me(req).id,
              (meta.sourceUrl as string | null) ?? null,
              (meta.snapshotAttachmentId as string | null) ?? null,
            ],
          );
          const yjsState =
            typeof entry.yjsState === "string" && entry.yjsState
              ? Buffer.from(entry.yjsState, "base64")
              : null;
          await tx.query(
            `INSERT INTO page_docs(page_id,content,yjs_state,updated_at)
             VALUES($1,$2::jsonb,$3,$4)
             ON CONFLICT(page_id) DO UPDATE SET content=EXCLUDED.content,
               yjs_state=COALESCE(EXCLUDED.yjs_state, page_docs.yjs_state),
               updated_at=EXCLUDED.updated_at`,
            [targetId, JSON.stringify(content ?? []), yjsState, t],
          );
          const database = entry.database as Row | null;
          if (database?.def) {
            await tx.query(
              `INSERT INTO databases(page_id,def,updated_at) VALUES($1,$2::jsonb,$3)
               ON CONFLICT(page_id) DO UPDATE SET def=EXCLUDED.def, updated_at=EXCLUDED.updated_at`,
              [targetId, JSON.stringify({ ...(database.def as Row), pageId: targetId }), t],
            );
          }
          if (meta.kind === "row" && dbOk) {
            await tx.query(
              `INSERT INTO row_values(row_page_id,database_id,values,sort_order,updated_at)
               VALUES($1,$2,$3::jsonb,$4,$5)
               ON CONFLICT(row_page_id) DO UPDATE SET values=EXCLUDED.values,
                 sort_order=EXCLUDED.sort_order, updated_at=EXCLUDED.updated_at`,
              [
                targetId,
                databaseId,
                JSON.stringify(entry.rowValues ?? {}),
                Number(entry.rowSortOrder ?? meta.sortOrder ?? 0),
                t,
              ],
            );
          }
          const versions = Array.isArray(entry.versions) ? (entry.versions as Row[]) : [];
          for (const v of versions) {
            await tx.query(
              `INSERT INTO page_versions(id,page_id,title,chars,content,created_at)
               VALUES($1,$2,$3,$4,$5::jsonb,$6) ON CONFLICT(id) DO NOTHING`,
              [
                (v.id as string) ?? randomUUID(),
                targetId,
                (v.title as string) ?? title,
                Number(v.chars ?? 0),
                JSON.stringify(v.content ?? []),
                Number(v.createdAt ?? t),
              ],
            );
          }
          await refreshLinks(tx, targetId, content);
          await reindexPage(tx, pageRows[0], content);
        });
        report.created++;
        report.commentsCreated += await importPageComments(
          wsId, targetId, entry.comments, me(req).id,
        );
      }

      for (const tpl of templatesIn) {
        const tplId = (tpl.id as string) ?? randomUUID();
        const rows = await db.query<Row>(
          `INSERT INTO templates(id,workspace_id,name,icon,content,created_by,created_at)
           VALUES($1,$2,$3,$4,$5::jsonb,$6,$7) ON CONFLICT(id) DO NOTHING RETURNING id`,
          [
            tplId,
            wsId,
            (tpl.name as string) ?? "未命名模板",
            (tpl.icon as string | null) ?? null,
            JSON.stringify(tpl.content ?? []),
            me(req).id,
            Number(tpl.createdAt ?? now()),
          ],
        );
        if (rows[0]) report.templatesCreated++;
        else report.templatesSkipped++;
      }

      emit(req, wsId, "import");
      return { report };
    },
  );

  /* ---------- M2b：WebSocket 同步（/collab 文档 + /events 元数据） ---------- */
  const collab = createCollab({
    verifyToken: async (token) => {
      const user = await verifyAccessToken(token);
      return user ? { id: user.id, email: user.email, name: user.name } : null;
    },
    roleForPage: async (userId, pageId) => {
      const rows = await db.query<Row>(
        "SELECT workspace_id FROM pages WHERE id=$1",
        [pageId],
      );
      if (!rows[0]) return null;
      const workspaceId = rows[0].workspace_id as string;
      const acc = await pageAccessById(userId, pageId);
      if (!acc) return null;
      return { role: acc === "edit" ? "member" : "viewer", workspaceId };
    },
    fetchState: async (pageId) => {
      const rows = await db.query<Row>(
        "SELECT yjs_state FROM page_docs WHERE page_id=$1",
        [pageId],
      );
      const state = rows[0]?.yjs_state;
      if (!state) return null;
      return state instanceof Uint8Array ? state : new Uint8Array(state as ArrayBuffer);
    },
    storeState: async (pageId, state) => {
      await db.query(
        `INSERT INTO page_docs(page_id,content,yjs_state,updated_at)
         VALUES($1,'[]'::jsonb,$2,$3)
         ON CONFLICT(page_id) DO UPDATE SET yjs_state=EXCLUDED.yjs_state,
           updated_at=EXCLUDED.updated_at`,
        [pageId, Buffer.from(state), now()],
      );
    },
    log: (msg, err) => app.log.warn({ err }, msg),
  });
  const wss = new WebSocketServer({ noServer: true });
  app.server.on("upgrade", (request, socket, head) => {
    const url = new URL(request.url ?? "/", "http://localhost");
    if (url.pathname === "/collab") {
      wss.handleUpgrade(request, socket, head, (ws) => {
        // Hocuspocus 4.11 handleConnection 收 WebSocketLike + Web Request
        const headers = new Headers();
        for (const [k, v] of Object.entries(request.headers)) {
          if (typeof v === "string") headers.set(k, v);
        }
        const webRequest = new Request(
          `http://${request.headers.host ?? "localhost"}${request.url}`,
          { headers },
        );
        // Hocuspocus 4.11 handleConnection 不自挂监听，集成方转发帧
        const clientConnection = collab.handleConnection(ws as never, webRequest);
        ws.on("message", (data: Buffer) =>
          clientConnection.handleMessage(new Uint8Array(data)),
        );
        ws.on("close", (code: number, reason: Buffer) =>
          clientConnection.handleClose({ code, reason: reason.toString() }),
        );
        ws.on("pong", () => clientConnection.touch());
      });
      return;
    }
    if (url.pathname === "/events") {
      void (async () => {
        const token = url.searchParams.get("token") ?? "";
        const workspaceId = url.searchParams.get("workspaceId") ?? "";
        const clientId = url.searchParams.get("clientId") ?? "";
        const user = await verifyAccessToken(token);
        const role =
          user && workspaceId ? await roleOf(user.id, workspaceId) : null;
        if (!user || !role) {
          socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
          socket.destroy();
          return;
        }
        wss.handleUpgrade(request, socket, head, (ws) => {
          events.add(
            ws,
            workspaceId,
            { id: user.id, email: user.email, name: user.name },
            clientId,
          );
        });
      })();
      return;
    }
    socket.destroy();
  });
  app.addHook("onClose", async () => {
    for (const client of wss.clients) client.terminate();
    wss.close();
  });

  /* ---------- M2c：页面权限 / 公开分享 / 邀请 / API Key / 管理员 ---------- */

  async function validInvite(token: string): Promise<Row | null> {
    const rows = await db.query<Row>(
      "SELECT * FROM workspace_invites WHERE token_hash=$1",
      [hashToken(token)],
    );
    const inv = rows[0];
    if (!inv || inv.revoked_at) return null;
    if (inv.expires_at && Number(inv.expires_at) < now()) return null;
    if (inv.max_uses !== null && inv.max_uses !== undefined &&
        Number(inv.uses) >= Number(inv.max_uses)) return null;
    return inv;
  }
  async function acceptInviteRow(
    inv: Row,
    userId: string,
    email: string,
  ): Promise<string> {
    if (inv.email && (inv.email as string).toLowerCase() !== email.toLowerCase()) {
      throw new ApiError(403, "invite_email_mismatch", "该邀请指定了其他邮箱");
    }
    const wsId = inv.workspace_id as string;
    const existing = await roleOf(userId, wsId);
    if (!existing) {
      await db.tx(async (tx) => {
        await tx.query(
          `INSERT INTO workspace_members(workspace_id,user_id,role,created_at)
           VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING`,
          [wsId, userId, inv.role, now()],
        );
        await tx.query(
          "UPDATE workspace_invites SET uses=uses+1 WHERE id=$1",
          [inv.id],
        );
      });
    }
    return wsId;
  }
  /** 邮件邀请：SMTP_HOST 配置且 nodemailer 可用时真发；否则返回链接手动发。 */
  async function sendInviteMail(
    to: string,
    link: string,
    workspaceName: string,
  ): Promise<{ sent: boolean; reason?: string }> {
    if (!process.env.SMTP_HOST) return { sent: false, reason: "未配置 SMTP" };
    try {
      // @ts-ignore 可选依赖：自托管按需安装 nodemailer 后自动启用
      const nodemailer = await import("nodemailer").catch(() => null);
      if (!nodemailer) return { sent: false, reason: "未安装 nodemailer" };
      const transport = nodemailer.createTransport({
        host: process.env.SMTP_HOST,
        port: Number(process.env.SMTP_PORT ?? 587),
        secure: process.env.SMTP_SECURE === "true",
        auth: process.env.SMTP_USER
          ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS ?? "" }
          : undefined,
      });
      await transport.sendMail({
        from: process.env.SMTP_FROM ?? process.env.SMTP_USER ?? "xingxing@localhost",
        to,
        subject: `邀请你加入「${workspaceName}」· 狌狌 Xingxing`,
        text: `点击链接接受邀请：\n${link}\n`,
      });
      return { sent: true };
    } catch (e) {
      return { sent: false, reason: `发送失败：${(e as Error).message}` };
    }
  }

  /* 页面权限管理（仅创建者可改；created_by 为空时工作区 owner 可认领管理） */
  async function requirePageManager(req: FastifyRequest, pageId: string): Promise<Row> {
    const page = await getPageRow(pageId);
    const uid = me(req).id;
    if (page.created_by === uid) return page;
    if (!page.created_by && (await roleOf(uid, page.workspace_id as string)) === "owner") {
      return page;
    }
    throw forbidden();
  }
  app.get("/api/pages/:id/permissions", async (req) => {
    const { id } = req.params as { id: string };
    const page = await requirePageRole(req, id, "viewer");
    const grants = await db.query<Row>(
      `SELECT pp.user_id, pp.level, u.email, u.name FROM page_permissions pp
       JOIN users u ON u.id=pp.user_id WHERE pp.page_id=$1`,
      [id],
    );
    const members = await db.query<Row>(
      `SELECT u.id, u.email, u.name, m.role FROM workspace_members m
       JOIN users u ON u.id=m.user_id WHERE m.workspace_id=$1 ORDER BY m.created_at`,
      [page.workspace_id],
    );
    return {
      visibility: (page.visibility as string) ?? "workspace",
      createdBy: (page.created_by as string | null) ?? null,
      canManage:
        page.created_by === me(req).id ||
        (!page.created_by &&
          (await roleOf(me(req).id, page.workspace_id as string)) === "owner"),
      grants: grants.map((g) => ({
        userId: g.user_id, level: g.level, email: g.email, name: g.name,
      })),
      members: members.map((m) => ({
        userId: m.id, email: m.email, name: m.name, role: m.role,
      })),
    };
  });
  app.put("/api/pages/:id/permissions", async (req) => {
    const { id } = req.params as { id: string };
    const page = await requirePageManager(req, id);
    const b = body(req);
    const visibility = b.visibility;
    if (visibility !== "workspace" && visibility !== "restricted" && visibility !== "private") {
      throw bad("visibility 不合法");
    }
    const grantsIn = Array.isArray(b.grants) ? (b.grants as Row[]) : [];
    await db.tx(async (tx) => {
      await tx.query(
        "UPDATE pages SET visibility=$1, created_by=COALESCE(created_by,$2), updated_at=$3 WHERE id=$4",
        [visibility, me(req).id, now(), id],
      );
      await tx.query("DELETE FROM page_permissions WHERE page_id=$1", [id]);
      for (const g of grantsIn) {
        const userId = g.userId as string;
        const level = g.level === "edit" ? "edit" : "view";
        if (!userId || userId === page.created_by) continue;
        const member = await tx.query<Row>(
          "SELECT user_id FROM workspace_members WHERE workspace_id=$1 AND user_id=$2",
          [page.workspace_id, userId],
        );
        if (!member[0]) continue;
        await tx.query(
          `INSERT INTO page_permissions(page_id,user_id,level,created_at)
           VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING`,
          [id, userId, level, now()],
        );
      }
    });
    emit(req, page.workspace_id as string, "page", id);
    return { ok: true, visibility };
  });

  /* 公开分享链接（只读；token 只存哈希，链接仅生成时返回一次） */
  app.get("/api/pages/:id/share", async (req) => {
    const { id } = req.params as { id: string };
    await requirePageRole(req, id, "viewer");
    const rows = await db.query<Row>("SELECT * FROM page_shares WHERE page_id=$1", [id]);
    const sh = rows[0];
    return {
      share: sh
        ? {
            enabled: Boolean(sh.enabled),
            hasPassword: Boolean(sh.password_hash),
            expiresAt: sh.expires_at ? Number(sh.expires_at) : null,
            allowComments: Boolean(sh.allow_comments),
          }
        : null,
    };
  });
  app.put("/api/pages/:id/share", async (req) => {
    const { id } = req.params as { id: string };
    const page = await requirePageRole(req, id, "member");
    const b = body(req);
    const enabled = b.enabled !== false;
    const existing = (
      await db.query<Row>("SELECT * FROM page_shares WHERE page_id=$1", [id])
    )[0];
    let token: string | null = null;
    let tokenHash = existing?.token_hash as string | undefined;
    if (enabled && (!existing || b.regenerate === true)) {
      token = newToken();
      tokenHash = hashToken(token);
    }
    if (!tokenHash) {
      token = newToken();
      tokenHash = hashToken(token);
    }
    let passwordHash: string | null =
      (existing?.password_hash as string | null) ?? null;
    if (typeof b.password === "string" && b.password) {
      passwordHash = await bcrypt.hash(b.password, 10);
    } else if (b.password === null) {
      passwordHash = null;
    }
    const expiresAt =
      b.expiresAt === undefined
        ? existing?.expires_at
          ? Number(existing.expires_at)
          : null
        : b.expiresAt === null
          ? null
          : Number(b.expiresAt);
    if (expiresAt !== null && !Number.isFinite(expiresAt)) throw bad("expiresAt 不合法");
    const allowComments =
      b.allowComments === undefined
        ? Boolean(existing?.allow_comments)
        : b.allowComments === true;
    await db.query(
      `INSERT INTO page_shares(page_id,token_hash,enabled,password_hash,expires_at,
         created_by,created_at,updated_at,allow_comments)
       VALUES($1,$2,$3,$4,$5,$6,$7,$7,$8)
       ON CONFLICT(page_id) DO UPDATE SET token_hash=EXCLUDED.token_hash,
         enabled=EXCLUDED.enabled, password_hash=EXCLUDED.password_hash,
         expires_at=EXCLUDED.expires_at, updated_at=EXCLUDED.updated_at,
         allow_comments=EXCLUDED.allow_comments`,
      [id, tokenHash, enabled, passwordHash, expiresAt, me(req).id, now(), allowComments],
    );
    void page;
    return {
      share: { enabled, hasPassword: Boolean(passwordHash), expiresAt, allowComments },
      ...(token ? { token, path: `/s/${token}` } : {}),
    };
  });
  app.delete("/api/pages/:id/share", async (req) => {
    const { id } = req.params as { id: string };
    await requirePageRole(req, id, "member");
    await db.query(
      "UPDATE page_shares SET enabled=FALSE, updated_at=$1 WHERE page_id=$2",
      [now(), id],
    );
    return { ok: true };
  });

  /* 公开页服务端渲染（未登录只读 + SEO meta + 密码门） */
  const esc = (v: unknown) =>
    String(v ?? "")
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  function renderInline(content: unknown): string {
    if (!Array.isArray(content)) return "";
    return content
      .map((item) => {
        const it = item as Row;
        if (it.type === "pageLink") return `<span class="plink">📄 页面链接</span>`;
        if (it.type === "link") {
          return `<a href="${esc(it.href)}" rel="noopener noreferrer">${renderInline(it.content)}</a>`;
        }
        let text = esc(it.text ?? "");
        const styles = (it.styles ?? {}) as Row;
        if (styles.code) text = `<code>${text}</code>`;
        if (styles.bold) text = `<strong>${text}</strong>`;
        if (styles.italic) text = `<em>${text}</em>`;
        if (styles.strike) text = `<s>${text}</s>`;
        if (styles.underline) text = `<u>${text}</u>`;
        return text;
      })
      .join("");
  }
  function renderBlocks(blocks: unknown): string {
    if (!Array.isArray(blocks)) return "";
    return blocks
      .map((raw) => {
        const b = raw as Row;
        const props = (b.props ?? {}) as Row;
        const inner = renderInline(b.content);
        const children = b.children ? renderBlocks(b.children) : "";
        switch (b.type) {
          case "heading": {
            const level = Math.min(3, Math.max(1, Number(props.level ?? 1)));
            return `<h${level}>${inner}</h${level}>${children}`;
          }
          case "bulletListItem":
            return `<ul><li>${inner}${children}</li></ul>`;
          case "numberedListItem":
            return `<ol><li>${inner}${children}</li></ol>`;
          case "checkListItem":
            return `<p class="todo"><input type="checkbox" disabled${props.checked ? " checked" : ""}> ${inner}</p>${children}`;
          case "quote":
            return `<blockquote>${inner}</blockquote>${children}`;
          case "codeBlock":
            return `<pre><code>${esc(Array.isArray(b.content) ? (b.content as Row[]).map((c) => c.text ?? "").join("") : "")}</code></pre>`;
          case "divider":
            return "<hr>";
          case "image":
            return props.url ? `<img src="${esc(props.url)}" alt="${esc(props.caption ?? "")}">` : "";
          case "table": {
            const content = b.content as Row | undefined;
            const rows = Array.isArray(content?.rows) ? (content.rows as Row[]) : [];
            const trs = rows
              .map((r) => {
                const cells = Array.isArray(r.cells) ? (r.cells as unknown[]) : [];
                return `<tr>${cells
                  .map((c) => {
                    const cell = c as Row;
                    return `<td>${renderInline(Array.isArray(c) ? c : cell.content)}</td>`;
                  })
                  .join("")}</tr>`;
              })
              .join("");
            return `<table>${trs}</table>`;
          }
          default:
            return inner ? `<p>${inner}</p>${children}` : children;
        }
      })
      .join("\n");
  }
  function publicHtml(title: string, bodyHtml: string, desc: string): string {
    return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title || "无标题")} · 狌狌 Xingxing</title>
<meta name="description" content="${esc(desc.slice(0, 160))}">
<meta property="og:title" content="${esc(title || "无标题")}">
<meta property="og:description" content="${esc(desc.slice(0, 160))}">
<meta property="og:type" content="article">
<style>
body{margin:0;background:#fff;color:#37352f;font:16px/1.72 -apple-system,"PingFang SC","Microsoft YaHei",sans-serif}
main{max-width:760px;margin:0 auto;padding:48px 24px 96px}
h1.page-title{font-size:40px;line-height:1.2;margin:0 0 24px}
h1{font-size:30px}h2{font-size:24px}h3{font-size:20px}
blockquote{border-left:3px solid rgba(55,53,47,.25);margin:12px 0;padding:2px 16px;color:rgba(55,53,47,.75)}
pre{background:#f7f7f5;border-radius:8px;padding:16px;overflow:auto}
code{background:rgba(55,53,47,.07);border-radius:4px;padding:1px 5px}pre code{background:none;padding:0}
table{border-collapse:collapse;width:100%}td{border:1px solid rgba(55,53,47,.12);padding:6px 10px}
img{max-width:100%;border-radius:8px}hr{border:none;border-top:1px solid rgba(55,53,47,.12)}
.plink{background:rgba(55,53,47,.06);border-radius:4px;padding:1px 6px}
footer{margin-top:64px;color:rgba(55,53,47,.45);font-size:13px}
.gate{max-width:360px;margin:18vh auto;text-align:center}
.gate input{width:100%;padding:10px 12px;border:1px solid rgba(55,53,47,.2);border-radius:8px;font-size:15px;box-sizing:border-box}
.gate button{margin-top:12px;width:100%;padding:10px;border:none;border-radius:8px;background:#d63a2a;color:#fff;font-size:15px;cursor:pointer}
.err{color:#d63a2a;font-size:14px}
.comments{margin-top:56px;border-top:1px solid rgba(55,53,47,.12);padding-top:24px}
.comments h2{font-size:18px;margin:0 0 16px}
.comment{margin:0 0 18px}
.comment .meta{font-size:13px;color:rgba(55,53,47,.55);margin-bottom:2px}
.comment .who{font-weight:600;color:#37352f}
.comment .quote{border-left:3px solid rgba(55,53,47,.2);padding:2px 10px;color:rgba(55,53,47,.6);font-size:14px;margin:4px 0}
.comment .reply{margin-left:28px}
.comment p{margin:2px 0;white-space:pre-wrap;word-break:break-word}
.resolved-tag{font-size:12px;background:rgba(5,150,105,.12);color:#047857;border-radius:4px;padding:1px 6px}
.comment-form{display:grid;gap:8px;margin-top:20px}
.comment-form input,.comment-form textarea{padding:10px 12px;border:1px solid rgba(55,53,47,.2);border-radius:8px;font-size:15px;font-family:inherit;box-sizing:border-box;width:100%}
.comment-form button{padding:10px;border:none;border-radius:8px;background:#d63a2a;color:#fff;font-size:15px;cursor:pointer;justify-self:start;padding-left:22px;padding-right:22px}
</style></head><body>${bodyHtml}</body></html>`;
  }
  async function shareByToken(token: string): Promise<Row | null> {
    const rows = await db.query<Row>(
      `SELECT sh.*, p.title, p.icon, p.deleted_at, p.workspace_id FROM page_shares sh
       JOIN pages p ON p.id = sh.page_id WHERE sh.token_hash=$1`,
      [hashToken(token)],
    );
    const sh = rows[0];
    if (!sh || !sh.enabled || sh.deleted_at) return null;
    if (sh.expires_at && Number(sh.expires_at) < now()) return null;
    return sh;
  }
  const shareCookie = (sh: Row) =>
    createHmac("sha256", sh.token_hash as string).update("share-ok").digest("base64url");
  function shareUnlocked(req: FastifyRequest, sh: Row): boolean {
    if (!sh.password_hash) return true;
    const cookie = req.headers.cookie ?? "";
    const m = cookie.match(/xx_share=([^;]+)/);
    return Boolean(m && m[1] === shareCookie(sh));
  }
  app.addContentTypeParser(
    "application/x-www-form-urlencoded",
    { parseAs: "string" },
    (_req, payload, done) => {
      const out: Record<string, string> = {};
      for (const [k, v] of new URLSearchParams(payload as unknown as string)) out[k] = v;
      done(null, out);
    },
  );
  app.get("/s/:token", async (req, reply) => {
    const { token } = req.params as { token: string };
    const sh = await shareByToken(token);
    if (!sh) {
      return reply.code(404).type("text/html").send(
        publicHtml("链接不存在", `<main class="gate"><h1>链接不存在或已失效</h1><p>分享可能已被关闭或过期。</p></main>`, ""),
      );
    }
    if (!shareUnlocked(req, sh)) {
      return reply.type("text/html").send(
        publicHtml("需要密码", `<main class="gate"><h1>🔒 需要密码</h1>
<form method="post" action="/s/${esc(token)}">
<input type="password" name="password" placeholder="输入分享密码" autofocus>
<button type="submit">查看</button></form></main>`, ""),
      );
    }
    const content = await docContent(db, sh.page_id as string);
    const title = (sh.title as string) || "无标题";
    const descRows = await db.query<Row>(
      "SELECT body_text FROM search_pages WHERE page_id=$1",
      [sh.page_id],
    );
    const desc = (descRows[0]?.body_text as string) ?? "";
    const commentsHtml = sh.allow_comments
      ? renderPublicComments(await listCommentThreads(sh.page_id as string), token)
      : "";
    return reply.type("text/html").send(
      publicHtml(
        title,
        `<main>${sh.icon ? `<div style="font-size:56px">${esc(sh.icon)}</div>` : ""}
<h1 class="page-title">${esc(title)}</h1>${renderBlocks(content)}${commentsHtml}
<footer>由 狌狌 Xingxing 分享${sh.allow_comments ? "" : " · 只读"}</footer></main>`,
        desc,
      ),
    );
  });
  app.post("/s/:token", async (req, reply) => {
    const { token } = req.params as { token: string };
    const sh = await shareByToken(token);
    if (!sh) return reply.code(404).type("text/html").send(publicHtml("链接不存在", `<main class="gate"><h1>链接不存在或已失效</h1></main>`, ""));
    const password = ((req.body as Row)?.password as string) ?? "";
    const ok = sh.password_hash
      ? await bcrypt.compare(password, sh.password_hash as string)
      : true;
    if (!ok) {
      return reply.code(401).type("text/html").send(
        publicHtml("需要密码", `<main class="gate"><h1>🔒 需要密码</h1>
<p class="err">密码不正确</p>
<form method="post" action="/s/${esc(token)}">
<input type="password" name="password" placeholder="输入分享密码" autofocus>
<button type="submit">查看</button></form></main>`, ""),
      );
    }
    return reply
      .header("set-cookie", `xx_share=${shareCookie(sh)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=86400`)
      .redirect(`/s/${token}`);
  });


  /* ---------- P2b 评论协作 ----------
   * 权限定版：能看页面即可评论（view 可评论）；解决/重开同理；
   * 删评论仅作者本人（owner/admin 不代删他人评论）；
   * 公开页匿名评论（author_id 为空）由页面可编辑者删除（治垃圾评论）。
   * 评论不进搜索索引。 */
  function mapComment(r: Row): Comment {
    return {
      id: r.id as string,
      threadId: r.thread_id as string,
      pageId: r.page_id as string,
      blockId: (r.block_id as string | null) ?? null,
      authorId: (r.author_id as string | null) ?? null,
      authorName: (r.author_name as string) ?? "",
      body: r.body as string,
      mentions: asJson<string[]>(r.mentions, []),
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
      deletedAt: r.deleted_at ? Number(r.deleted_at) : null,
    };
  }
  async function listCommentThreads(pageId: string): Promise<CommentThread[]> {
    const threads = await db.query<Row>(
      "SELECT * FROM comment_threads WHERE page_id=$1 ORDER BY created_at",
      [pageId],
    );
    if (!threads.length) return [];
    const rows = await db.query<Row>(
      `SELECT * FROM comments WHERE page_id=$1 AND deleted_at IS NULL
       ORDER BY created_at`,
      [pageId],
    );
    const byThread = new Map<string, Comment[]>();
    for (const r of rows) {
      const c = mapComment(r);
      const arr = byThread.get(c.threadId) ?? [];
      arr.push(c);
      byThread.set(c.threadId, arr);
    }
    return threads
      .map((t) => ({
        id: t.id as string,
        pageId: t.page_id as string,
        blockId: (t.block_id as string | null) ?? null,
        blockQuote: (t.block_quote as string | null) ?? null,
        resolved: Boolean(t.resolved),
        resolvedBy: (t.resolved_by as string | null) ?? null,
        resolvedAt: t.resolved_at ? Number(t.resolved_at) : null,
        createdAt: Number(t.created_at),
        updatedAt: Number(t.updated_at),
        comments: byThread.get(t.id as string) ?? [],
      }))
      .filter((t) => t.comments.length > 0);
  }
  /** @提及只保留本工作区成员（去重、封顶 20）。 */
  async function validMentions(
    workspaceId: string,
    raw: unknown,
  ): Promise<string[]> {
    if (!Array.isArray(raw)) return [];
    const ids = [...new Set(raw.filter((v): v is string => typeof v === "string"))].slice(0, 20);
    if (!ids.length) return [];
    const rows = await db.query<Row>(
      "SELECT user_id FROM workspace_members WHERE workspace_id=$1 AND user_id = ANY($2)",
      [workspaceId, ids],
    );
    const ok = new Set(rows.map((r) => r.user_id as string));
    return ids.filter((id) => ok.has(id));
  }
  function commentBody(b: Record<string, unknown>, max = 2000): string {
    const text = reqStr(b, "body", max).trim();
    if (!text) throw bad("评论内容不能为空");
    return text;
  }
  async function insertCommentRow(
    tx: Db,
    input: {
      threadId: string; pageId: string; blockId: string | null;
      authorId: string | null; authorName: string; body: string;
      mentions: string[]; id?: string; createdAt?: number;
    },
  ): Promise<Comment> {
    const t = input.createdAt ?? now();
    const rows = await tx.query<Row>(
      `INSERT INTO comments(id,thread_id,page_id,block_id,author_id,author_name,
         body,mentions,created_at,updated_at)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$9) RETURNING *`,
      [
        input.id ?? randomUUID(), input.threadId, input.pageId, input.blockId,
        input.authorId, input.authorName.slice(0, 80), input.body,
        JSON.stringify(input.mentions), t,
      ],
    );
    await tx.query("UPDATE comment_threads SET updated_at=$1 WHERE id=$2", [now(), input.threadId]);
    return mapComment(rows[0]);
  }
  /** 绑定上行导入评论：同 id 跳过（幂等）；本地作者认领为导入者，提及过滤成员。 */
  async function importPageComments(
    workspaceId: string,
    pageId: string,
    raw: unknown,
    importerId: string,
  ): Promise<number> {
    if (!Array.isArray(raw)) return 0;
    let created = 0;
    for (const entry of raw as Row[]) {
      const threadId = entry.id as string;
      if (!threadId) continue;
      const t = now();
      const ins = await db.query<Row>(
        `INSERT INTO comment_threads(id,page_id,block_id,block_quote,resolved,
           resolved_at,created_at,updated_at)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT(id) DO NOTHING RETURNING id`,
        [
          threadId, pageId,
          (entry.blockId as string | null) ?? null,
          (entry.blockQuote as string | null) ?? null,
          entry.resolved === true,
          entry.resolvedAt ? Number(entry.resolvedAt) : null,
          Number(entry.createdAt ?? t), Number(entry.updatedAt ?? t),
        ],
      );
      const comments = Array.isArray(entry.comments) ? (entry.comments as Row[]) : [];
      for (const c of comments) {
        if (!c.id || typeof c.body !== "string" || !c.body.trim()) continue;
        const authorId =
          typeof c.authorId === "string" && c.authorId
            ? (await roleOf(c.authorId, workspaceId)) ? c.authorId : null
            : importerId;
        const rows = await db.query<Row>(
          `INSERT INTO comments(id,thread_id,page_id,block_id,author_id,author_name,
             body,mentions,created_at,updated_at)
           VALUES($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$9)
           ON CONFLICT(id) DO NOTHING RETURNING id`,
          [
            c.id, threadId, pageId,
            (c.blockId as string | null) ?? (entry.blockId as string | null) ?? null,
            authorId,
            String(c.authorName ?? "我").slice(0, 80),
            String(c.body).slice(0, 2000),
            JSON.stringify(await validMentions(workspaceId, c.mentions)),
            Number(c.createdAt ?? t),
          ],
        );
        if (rows[0]) created++;
      }
      void ins;
    }
    return created;
  }
  const authorNameOf = (req: FastifyRequest) =>
    me(req).name || me(req).email.split("@")[0];

  app.get("/api/pages/:id/comments", async (req) => {
    const { id } = req.params as { id: string };
    await requirePageRole(req, id, "viewer");
    return { threads: await listCommentThreads(id) };
  });
  app.post("/api/pages/:id/comments", async (req, reply) => {
    const { id } = req.params as { id: string };
    const page = await requirePageRole(req, id, "viewer");
    const b = body(req);
    const text = commentBody(b);
    const blockId = optStr(b, "blockId", 100) ?? null;
    const blockQuote = (optStr(b, "blockQuote", 300) ?? null)?.slice(0, 300) ?? null;
    const mentions = await validMentions(page.workspace_id as string, b.mentions);
    const threadId = randomUUID();
    const t = now();
    await db.tx(async (tx) => {
      await tx.query(
        `INSERT INTO comment_threads(id,page_id,block_id,block_quote,created_at,updated_at)
         VALUES($1,$2,$3,$4,$5,$5)`,
        [threadId, id, blockId, blockQuote, t],
      );
      await insertCommentRow(tx, {
        threadId, pageId: id, blockId,
        authorId: me(req).id, authorName: authorNameOf(req),
        body: text, mentions,
      });
    });
    emit(req, page.workspace_id as string, "comment", id);
    const threads = await listCommentThreads(id);
    return reply.code(201).send({ thread: threads.find((x) => x.id === threadId) });
  });
  app.post("/api/pages/:id/comments/:threadId/replies", async (req, reply) => {
    const { id, threadId } = req.params as { id: string; threadId: string };
    const page = await requirePageRole(req, id, "viewer");
    const b = body(req);
    const text = commentBody(b);
    const th = (
      await db.query<Row>(
        "SELECT * FROM comment_threads WHERE id=$1 AND page_id=$2",
        [threadId, id],
      )
    )[0];
    if (!th) throw notFound("评论线程");
    const mentions = await validMentions(page.workspace_id as string, b.mentions);
    const comment = await db.tx(async (tx) => {
      // 回复已解决线程自动重开（Notion 同款）
      if (th.resolved) {
        await tx.query(
          "UPDATE comment_threads SET resolved=FALSE, resolved_by=NULL, resolved_at=NULL WHERE id=$1",
          [threadId],
        );
      }
      return insertCommentRow(tx, {
        threadId, pageId: id,
        blockId: (th.block_id as string | null) ?? null,
        authorId: me(req).id, authorName: authorNameOf(req),
        body: text, mentions,
      });
    });
    emit(req, page.workspace_id as string, "comment", id);
    return reply.code(201).send({ comment });
  });
  app.patch("/api/pages/:id/comments/:threadId", async (req) => {
    const { id, threadId } = req.params as { id: string; threadId: string };
    const page = await requirePageRole(req, id, "viewer");
    const resolved = body(req).resolved === true;
    const rows = await db.query<Row>(
      `UPDATE comment_threads SET resolved=$1, resolved_by=$2, resolved_at=$3,
         updated_at=$4 WHERE id=$5 AND page_id=$6 RETURNING id`,
      [resolved, resolved ? me(req).id : null, resolved ? now() : null, now(), threadId, id],
    );
    if (!rows[0]) throw notFound("评论线程");
    emit(req, page.workspace_id as string, "comment", id);
    return { ok: true, resolved };
  });
  app.delete("/api/pages/:id/comments/:commentId", async (req) => {
    const { id, commentId } = req.params as { id: string; commentId: string };
    const page = await requirePageRole(req, id, "viewer");
    const c = (
      await db.query<Row>(
        "SELECT * FROM comments WHERE id=$1 AND page_id=$2 AND deleted_at IS NULL",
        [commentId, id],
      )
    )[0];
    if (!c) throw notFound("评论");
    const mine = c.author_id === me(req).id;
    // 匿名公开评论无作者账号：页面可编辑者可删；他人实名评论谁都不能代删
    const anonModerate =
      !c.author_id &&
      (await pageAccessById(me(req).id, id)) === "edit";
    if (!mine && !anonModerate) throw forbidden();
    await db.query(
      "UPDATE comments SET deleted_at=$1, updated_at=$1 WHERE id=$2",
      [now(), commentId],
    );
    emit(req, page.workspace_id as string, "comment", id);
    return { ok: true };
  });

  /* 公开页评论：share token 鉴权；开关关/密码门未过一律不可见不可评。 */
  function renderPublicComments(threads: CommentThread[], token: string): string {
    const fmt = (ts: number) =>
      new Date(ts).toLocaleString("zh-CN", { hour12: false });
    const items = threads
      .map((t) => {
        const quote = t.blockQuote
          ? `<div class="quote">${esc(t.blockQuote)}</div>`
          : "";
        const cs = t.comments
          .map(
            (c, i) =>
              `<div class="comment${i > 0 ? " reply" : ""}">
<div class="meta"><span class="who">${esc(c.authorName || "访客")}</span> · ${esc(fmt(c.createdAt))}${i === 0 && t.resolved ? ' <span class="resolved-tag">已解决</span>' : ""}</div>
${i === 0 ? quote : ""}<p>${esc(c.body)}</p></div>`,
          )
          .join("");
        return cs;
      })
      .join("");
    return `<section class="comments"><h2>评论</h2>${items || "<p>还没有评论。</p>"}
<form class="comment-form" method="post" action="/s/${esc(token)}/comments">
<input name="nickname" maxlength="40" placeholder="昵称（可选）">
<textarea name="body" maxlength="1000" rows="3" required placeholder="写下你的评论…"></textarea>
<button type="submit">发表评论</button></form></section>`;
  }
  async function publicShareGate(
    req: FastifyRequest,
    token: string,
    password?: string,
  ): Promise<Row> {
    const sh = await shareByToken(token);
    if (!sh) throw notFound("分享链接");
    if (!sh.allow_comments) throw new ApiError(403, "comments_disabled", "该分享未开启评论");
    if (sh.password_hash && !shareUnlocked(req, sh)) {
      const ok = password
        ? await bcrypt.compare(password, sh.password_hash as string)
        : false;
      if (!ok) throw new ApiError(403, "share_locked", "需要先输入分享密码");
    }
    return sh;
  }
  async function addPublicComment(
    req: FastifyRequest,
    sh: Row,
    nickname: string,
    text: string,
    threadId?: string,
  ): Promise<Comment> {
    const pageId = sh.page_id as string;
    const name = nickname.trim().slice(0, 40) || "访客";
    let comment: Comment;
    if (threadId) {
      const th = (
        await db.query<Row>(
          "SELECT * FROM comment_threads WHERE id=$1 AND page_id=$2",
          [threadId, pageId],
        )
      )[0];
      if (!th) throw notFound("评论线程");
      comment = await db.tx(async (tx) => {
        if (th.resolved) {
          await tx.query(
            "UPDATE comment_threads SET resolved=FALSE, resolved_by=NULL, resolved_at=NULL WHERE id=$1",
            [threadId],
          );
        }
        return insertCommentRow(tx, {
          threadId, pageId,
          blockId: (th.block_id as string | null) ?? null,
          authorId: null, authorName: name, body: text, mentions: [],
        });
      });
    } else {
      const tid = randomUUID();
      comment = await db.tx(async (tx) => {
        await tx.query(
          `INSERT INTO comment_threads(id,page_id,created_at,updated_at)
           VALUES($1,$2,$3,$3)`,
          [tid, pageId, now()],
        );
        return insertCommentRow(tx, {
          threadId: tid, pageId, blockId: null,
          authorId: null, authorName: name, body: text, mentions: [],
        });
      });
    }
    emit(req, sh.workspace_id as string, "comment", pageId);
    return comment;
  }
  const publicCommentLimit = {
    config: { rateLimit: { max: 10, timeWindow: "1 minute" } },
  };
  app.get("/api/public/share/:token/comments", async (req) => {
    const { token } = req.params as { token: string };
    const sh = await publicShareGate(
      req, token,
      (req.headers["x-share-password"] as string) || undefined,
    );
    return { threads: await listCommentThreads(sh.page_id as string) };
  });
  app.post("/api/public/share/:token/comments", publicCommentLimit, async (req, reply) => {
    const { token } = req.params as { token: string };
    const b = body(req);
    const sh = await publicShareGate(
      req, token,
      typeof b.password === "string" ? b.password : undefined,
    );
    const text = commentBody(b, 1000);
    const comment = await addPublicComment(
      req, sh,
      typeof b.nickname === "string" ? b.nickname : "",
      text,
      typeof b.threadId === "string" ? b.threadId : undefined,
    );
    return reply.code(201).send({ comment });
  });
  app.post("/s/:token/comments", publicCommentLimit, async (req, reply) => {
    const { token } = req.params as { token: string };
    const form = (req.body ?? {}) as Row;
    try {
      const sh = await publicShareGate(req, token);
      const text = String(form.body ?? "").trim().slice(0, 1000);
      if (!text) throw bad("评论内容不能为空");
      await addPublicComment(req, sh, String(form.nickname ?? ""), text);
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) {
        return reply.code(404).type("text/html").send(
          publicHtml("链接不存在", `<main class="gate"><h1>链接不存在或已失效</h1></main>`, ""),
        );
      }
      if (e instanceof ApiError) {
        return reply.code(e.status).type("text/html").send(
          publicHtml("无法评论", `<main class="gate"><h1>无法评论</h1><p class="err">${esc(e.message)}</p><p><a href="/s/${esc(token)}">返回页面</a></p></main>`, ""),
        );
      }
      throw e;
    }
    return reply.redirect(`/s/${token}`);
  });

  /* 工作区邀请 */
  app.get("/api/workspaces/:id/invites", async (req) => {
    const { id } = req.params as { id: string };
    await requireRole(req, id, "admin");
    const rows = await db.query<Row>(
      `SELECT id, email, role, expires_at, max_uses, uses, revoked_at, created_at
       FROM workspace_invites WHERE workspace_id=$1 ORDER BY created_at DESC`,
      [id],
    );
    return {
      invites: rows.map((r) => ({
        id: r.id, email: r.email, role: r.role,
        expiresAt: r.expires_at ? Number(r.expires_at) : null,
        maxUses: r.max_uses, uses: Number(r.uses),
        revoked: Boolean(r.revoked_at), createdAt: Number(r.created_at),
      })),
    };
  });
  app.post("/api/workspaces/:id/invites", async (req, reply) => {
    const { id } = req.params as { id: string };
    await requireRole(req, id, "admin");
    const b = body(req);
    const role = parseRole(b.role ?? "member");
    if (role === "owner") throw bad("邀请角色不能是所有者");
    const email = (optStr(b, "email", 254) ?? null)?.trim().toLowerCase() || null;
    const expiresAt = b.expiresAt === undefined || b.expiresAt === null
      ? null : Number(b.expiresAt);
    const maxUses = b.maxUses === undefined || b.maxUses === null
      ? null : Math.max(1, Math.floor(Number(b.maxUses)));
    const token = newToken();
    const inviteId = randomUUID();
    await db.query(
      `INSERT INTO workspace_invites(id,workspace_id,token_hash,email,role,
         expires_at,max_uses,created_by,created_at)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [inviteId, id, hashToken(token), email, role, expiresAt, maxUses, me(req).id, now()],
    );
    const origin =
      (req.headers.origin as string) ||
      `${req.protocol}://${req.headers.host ?? "localhost"}`;
    const link = `${origin}/invite/${token}`;
    let mail: { sent: boolean; reason?: string } | null = null;
    if (email) {
      const ws = await db.query<Row>("SELECT name FROM workspaces WHERE id=$1", [id]);
      mail = await sendInviteMail(email, link, (ws[0]?.name as string) ?? "工作区");
    }
    return reply.code(201).send({ invite: { id: inviteId, role, email, expiresAt, maxUses }, token, link, mail });
  });
  app.delete("/api/workspaces/:id/invites/:inviteId", async (req) => {
    const { id, inviteId } = req.params as { id: string; inviteId: string };
    await requireRole(req, id, "admin");
    await db.query(
      "UPDATE workspace_invites SET revoked_at=$1 WHERE id=$2 AND workspace_id=$3",
      [now(), inviteId, id],
    );
    return { ok: true };
  });
  app.get("/api/invites/:token", async (req) => {
    const { token } = req.params as { token: string };
    const inv = await validInvite(token);
    if (!inv) throw notFound("邀请");
    const ws = await db.query<Row>("SELECT name FROM workspaces WHERE id=$1", [inv.workspace_id]);
    return {
      invite: {
        workspaceId: inv.workspace_id,
        workspaceName: ws[0]?.name ?? "",
        role: inv.role,
        email: inv.email,
        expiresAt: inv.expires_at ? Number(inv.expires_at) : null,
      },
    };
  });
  app.post("/api/invites/:token/accept", async (req) => {
    const { token } = req.params as { token: string };
    const inv = await validInvite(token);
    if (!inv) throw notFound("邀请");
    const workspaceId = await acceptInviteRow(inv, me(req).id, me(req).email);
    return { ok: true, workspaceId, role: inv.role };
  });

  /* API Key（开放接口鉴权；明文只在生成时返回一次） */
  app.get("/api/api-keys", async (req) => {
    const rows = await db.query<Row>(
      `SELECT id, name, prefix, scope, workspace_id, last_used_at, revoked_at, created_at
       FROM api_keys WHERE user_id=$1 ORDER BY created_at DESC`,
      [me(req).id],
    );
    return {
      keys: rows.map((r) => ({
        id: r.id, name: r.name, prefix: r.prefix, scope: r.scope,
        workspaceId: r.workspace_id,
        lastUsedAt: r.last_used_at ? Number(r.last_used_at) : null,
        revoked: Boolean(r.revoked_at), createdAt: Number(r.created_at),
      })),
    };
  });
  app.post("/api/api-keys", async (req, reply) => {
    const b = body(req);
    const scope = b.scope === "write" ? "write" : "read";
    const workspaceId = optStr(b, "workspaceId", 100) ?? null;
    if (workspaceId) await requireRole(req, workspaceId, "viewer");
    const secret = `xxk_${randomBytes(24).toString("base64url")}`;
    const id = randomUUID();
    await db.query(
      `INSERT INTO api_keys(id,user_id,name,key_hash,prefix,scope,workspace_id,created_at)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
      [id, me(req).id, (optStr(b, "name", 100) ?? "") as string,
       hashToken(secret), secret.slice(0, 12), scope, workspaceId, now()],
    );
    return reply.code(201).send({
      key: { id, name: b.name ?? "", prefix: secret.slice(0, 12), scope, workspaceId },
      secret,
    });
  });
  app.delete("/api/api-keys/:id", async (req) => {
    const { id } = req.params as { id: string };
    await db.query(
      "UPDATE api_keys SET revoked_at=$1 WHERE id=$2 AND user_id=$3",
      [now(), id, me(req).id],
    );
    return { ok: true };
  });
  app.get("/api/open/me", async (req) => ({
    user: { id: me(req).id, email: me(req).email, name: me(req).name },
    scope: me(req).apiKey?.scope ?? "session",
    workspaceId: me(req).apiKey?.workspaceId ?? null,
  }));

  /* 实例管理员后台 */
  function requireInstanceAdmin(req: FastifyRequest) {
    if (!me(req).isAdmin) throw forbidden();
  }
  app.get("/api/admin/users", async (req) => {
    requireInstanceAdmin(req);
    const rows = await db.query<Row>(
      `SELECT u.id, u.email, u.name, u.is_admin, u.disabled_at, u.created_at,
         (SELECT COUNT(*)::int FROM workspace_members m WHERE m.user_id=u.id) AS workspaces
       FROM users u ORDER BY u.created_at`,
    );
    return {
      users: rows.map((r) => ({
        id: r.id, email: r.email, name: r.name, isAdmin: Boolean(r.is_admin),
        disabled: Boolean(r.disabled_at), createdAt: Number(r.created_at),
        workspaces: Number(r.workspaces),
      })),
    };
  });
  app.patch("/api/admin/users/:id", async (req) => {
    requireInstanceAdmin(req);
    const { id } = req.params as { id: string };
    if (id === me(req).id) throw bad("不能禁用自己");
    const disabled = body(req).disabled === true;
    const rows = await db.query<Row>(
      "UPDATE users SET disabled_at=$1, updated_at=$2 WHERE id=$3 RETURNING id",
      [disabled ? now() : null, now(), id],
    );
    if (!rows[0]) throw notFound("用户");
    if (disabled) await db.query("DELETE FROM sessions WHERE user_id=$1", [id]);
    return { ok: true, disabled };
  });
  app.get("/api/admin/settings", async (req) => {
    requireInstanceAdmin(req);
    return { registrationOpen: await registrationOpen() };
  });
  app.put("/api/admin/settings", async (req) => {
    requireInstanceAdmin(req);
    const open = body(req).registrationOpen === true;
    await db.query(
      `INSERT INTO kv(key,value) VALUES('registration_open',$1)
       ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value`,
      [String(open)],
    );
    return { ok: true, registrationOpen: open };
  });

  /* ---------- 远程 MCP（Streamable HTTP，/mcp；API Key 鉴权） ---------- */
  registerMcp(app, {
    db,
    verifyApiKey,
    roleOf,
    accessMap,
    pageAccessById,
    createPageRow,
    reindexPage,
    refreshLinks,
    writeSnapshot,
    docContent,
    searchWorkspace,
    backlinksFor,
    emit,
  });

  /* ---------- Web 客户端静态托管 ---------- */
  const here = path.dirname(fileURLToPath(import.meta.url));
  const clientDist =
    process.env.CLIENT_DIST ?? path.resolve(here, "../../client/dist");
  if (existsSync(path.join(clientDist, "index.html"))) {
    await app.register(fastifyStatic, {
      root: clientDist,
      prefix: "/",
      wildcard: false,
    });
    app.setNotFoundHandler((req, reply) => {
      if (req.method === "GET" && !req.url.startsWith("/api/")) {
        return reply.sendFile("index.html");
      }
      return reply
        .code(404)
        .send({ error: { code: "not_found", message: "资源不存在" } });
    });
  } else {
    app.setNotFoundHandler((req, reply) =>
      reply.code(404).send({ error: { code: "not_found", message: "资源不存在" } }),
    );
  }

  return app;
}
