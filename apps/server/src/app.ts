// 狌狌服务端 API（M2a）：账号 + 工作区/成员权限 + 页面/文档/数据库/
// 搜索/反链/版本/模板 REST + Web 客户端静态托管。
// 形态铁律：单机不依赖本服务；联机是同一工作区的另一种状态（M2b 绑定合并）。
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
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
import type { Db } from "./db.js";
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
    sortOrder: Number(r.sort_order),
    createdAt: Number(r.created_at),
    updatedAt: Number(r.updated_at),
    deletedAt: r.deleted_at === null ? null : Number(r.deleted_at),
  };
}

function defaultDatabaseDef(pageId: string): DatabaseDef {
  return {
    pageId,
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
    allowedHeaders: ["authorization", "content-type"],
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
  app.addHook("preHandler", async (req) => {
    const url = req.url.split("?")[0];
    if (!url.startsWith("/api/") || publicPaths.has(url)) return;
    const auth = req.headers.authorization ?? "";
    const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
    if (!token) throw new ApiError(401, "unauthorized", "请先登录");
    const rows = await db.query<Row>(
      `SELECT u.id, u.email, u.name, u.is_admin, s.id AS session_id,
              s.access_expires_at
       FROM sessions s JOIN users u ON u.id = s.user_id
       WHERE s.access_token_hash = $1`,
      [hashToken(token)],
    );
    const r = rows[0];
    if (!r || Number(r.access_expires_at) < now()) {
      throw new ApiError(401, "unauthorized", "登录已过期");
    }
    req.user = {
      id: r.id as string,
      email: r.email as string,
      name: r.name as string,
      isAdmin: Boolean(r.is_admin),
      sessionId: r.session_id as string,
    };
  });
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
    const role = await roleOf(me(req).id, workspaceId);
    if (!role || ROLE_RANK[role] < ROLE_RANK[min]) throw forbidden();
    return role;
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
    await requireRole(req, page.workspace_id as string, min);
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
  app.post("/api/auth/register", authLimit, async (req, reply) => {
    if (process.env.ALLOW_REGISTRATION === "false") {
      const cnt = await db.query<Row>("SELECT COUNT(*)::int AS n FROM users");
      if (Number(cnt[0].n) > 0) {
        throw new ApiError(403, "registration_closed", "本站已关闭开放注册");
      }
    }
    const b = body(req);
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
      "SELECT * FROM sessions WHERE refresh_token_hash=$1",
      [hashToken(refreshToken)],
    );
    const s = rows[0];
    if (!s || Number(s.refresh_expires_at) < now()) {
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
    return { workspaces: rows.map(mapWorkspace) };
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
    return { pages: rows.map(mapPage) };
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
         sort_order,created_at,updated_at)
       VALUES($1,$2,$3,$4,$5,$6,'[]'::jsonb,$7,$8,$8) RETURNING *`,
      [
        id,
        input.workspaceId,
        input.parentId,
        input.kind,
        input.databaseId,
        input.title,
        sortOrder,
        t,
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
    if (kind !== "page" && kind !== "database") throw bad("页面种类不合法");
    if (parentId) {
      const parent = await getPageRow(parentId);
      if (parent.workspace_id !== id) throw bad("父页面不在本工作区");
    }
    const page = await db.tx((tx) =>
      createPageRow(tx, { workspaceId: id, parentId, title, kind, databaseId: null }),
    );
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
    const cover = optStr(b, "cover", 8 * 1024 * 1024);
    if (cover !== undefined) push("cover", cover);
    if (b.tags !== undefined) {
      if (!Array.isArray(b.tags) || b.tags.some((t) => typeof t !== "string")) {
        throw bad("tags 不合法");
      }
      params.push(JSON.stringify(b.tags));
      sets.push(`tags=$${params.length}::jsonb`);
    }
    const parentId = optStr(b, "parentId", 100);
    if (parentId !== undefined) {
      if (parentId) {
        const parent = await getPageRow(parentId);
        if (parent.workspace_id !== page.workspace_id) throw bad("父页面不在本工作区");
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
    return { ok: true };
  });

  app.delete("/api/pages/:id", async (req) => {
    const { id } = req.params as { id: string };
    await requirePageRole(req, id, "member");
    await db.query("DELETE FROM pages WHERE id=$1", [id]);
    return { ok: true };
  });

  app.get("/api/pages/:id/doc", async (req) => {
    const { id } = req.params as { id: string };
    await requirePageRole(req, id, "viewer");
    const rows = await db.query<Row>(
      "SELECT content, updated_at FROM page_docs WHERE page_id=$1",
      [id],
    );
    const doc: PageDoc | null = rows[0]
      ? {
          pageId: id,
          content: asJson(rows[0].content, []),
          yjsState: null,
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
    const content = b.content;
    const t = now();
    await db.tx(async (tx) => {
      await tx.query(
        `INSERT INTO page_docs(page_id,content,updated_at) VALUES($1,$2::jsonb,$3)
         ON CONFLICT(page_id) DO UPDATE SET content=EXCLUDED.content,
           updated_at=EXCLUDED.updated_at`,
        [id, JSON.stringify(content ?? []), t],
      );
      await tx.query("UPDATE pages SET updated_at=$1 WHERE id=$2", [t, id]);
      await refreshLinks(tx, id, content);
      await reindexPage(tx, { ...page, updated_at: t }, content);
      await maybeSnapshot(tx, page, content);
    });
    return { ok: true, updatedAt: t };
  });

  app.get("/api/pages/:id/backlinks", async (req) => {
    const { id } = req.params as { id: string };
    const target = await requirePageRole(req, id, "viewer");
    const rows = await db.query<Row>(
      `SELECT p.id, p.title, p.icon, p.updated_at, l.context
       FROM page_links l JOIN pages p ON p.id = l.source_page_id
       WHERE l.target_page_id=$1 AND p.deleted_at IS NULL
         AND p.workspace_id=$2
       ORDER BY p.updated_at DESC`,
      [id, target.workspace_id],
    );
    const seen = new Set<string>();
    const backlinks: Backlink[] = [];
    for (const r of rows) {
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
    return { backlinks };
  });

  /* ---------- 搜索 ---------- */
  app.get("/api/workspaces/:id/search", async (req) => {
    const { id } = req.params as { id: string };
    await requireRole(req, id, "viewer");
    const q = ((req.query as Row)?.q as string) ?? "";
    const limit = Math.min(
      50,
      Math.max(1, Number((req.query as Row)?.limit ?? 20) || 20),
    );
    const parsed = parseQuery(q.trim());
    if (!q.trim() || (parsed.terms.length === 0 && !parsed.pinyin)) {
      return { hits: [] as SearchHit[] };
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
    const hits: SearchHit[] = [];
    for (const r of records) {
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
    return { hits: hits.slice(0, limit) };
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
    const database: DatabaseData = {
      def: asJson<DatabaseDef>(defs[0].def, defaultDatabaseDef(id)),
      rows: rows.map((r) => ({
        page: mapPage(r),
        values: asJson<Record<string, CellValue>>(r.row_values, {}),
        sortOrder: Number(r.row_sort),
      })),
    };
    return { database };
  });
  app.put("/api/pages/:id/database", async (req) => {
    const { id } = req.params as { id: string };
    await requirePageRole(req, id, "member");
    const def = body(req).def as DatabaseDef | undefined;
    if (!def || !Array.isArray(def.properties)) throw bad("数据库定义不合法");
    await db.query(
      `INSERT INTO databases(page_id,def,updated_at) VALUES($1,$2::jsonb,$3)
       ON CONFLICT(page_id) DO UPDATE SET def=EXCLUDED.def, updated_at=EXCLUDED.updated_at`,
      [id, JSON.stringify({ ...def, pageId: id }), now()],
    );
    return { ok: true };
  });
  app.post("/api/pages/:id/rows", async (req, reply) => {
    const { id } = req.params as { id: string };
    const dbPage = await requirePageRole(req, id, "member");
    if (dbPage.kind !== "database") throw bad("不是数据库页");
    const title = (optStr(body(req), "title", 1000) ?? "") as string;
    const page = await db.tx((tx) =>
      createPageRow(tx, {
        workspaceId: dbPage.workspace_id as string,
        parentId: null,
        title,
        kind: "row",
        databaseId: id,
      }),
    );
    return reply.code(201).send({ page });
  });
  app.put("/api/rows/:id/values", async (req) => {
    const { id } = req.params as { id: string };
    await requirePageRole(req, id, "member");
    const values = body(req).values;
    if (!values || typeof values !== "object" || Array.isArray(values)) {
      throw bad("values 不合法");
    }
    const rows = await db.query<Row>(
      "UPDATE row_values SET values=$1::jsonb, updated_at=$2 WHERE row_page_id=$3 RETURNING row_page_id",
      [JSON.stringify(values), now(), id],
    );
    if (!rows[0]) throw notFound("行");
    return { ok: true };
  });
  app.post("/api/pages/:id/rows/reorder", async (req) => {
    const { id } = req.params as { id: string };
    await requirePageRole(req, id, "member");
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
