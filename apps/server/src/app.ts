// 迷谷服务端 API（M2a）：账号 + 工作区/成员权限 + 页面/文档/数据库/
// 搜索/反链/版本/模板 REST + Web 客户端静态托管。
// 形态铁律：单机不依赖本服务；联机是同一工作区的另一种状态（M2b 绑定合并）。
import {
  createHash,
  createHmac,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { gzipSync, gunzipSync } from "node:zlib";
import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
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
  PdfAnnotation,
  BoardElement,
  SearchHit,
  Workspace,
} from "@migu/core";
import { WebSocketServer } from "ws";
import type { Db } from "./db.js";
import { registerMcp } from "./mcp.js";
import { buildOpenApiSpec } from "./openapi.js";
import {
  ClipError,
  assertClipUrlAllowed,
  assertPublicUrlAllowed,
  extractClip,
  fetchClipImage,
  fetchClipPage,
} from "./clip.js";
import { EventsHub, createCollab } from "./collab.js";
import {
  S3Client,
  S3Error,
  attachmentObjectKey,
  s3ConfigFromEnv,
  s3PublicUrlFromEnv,
} from "./s3.js";
import {
  LINK_PLACEHOLDER,
  POSTING_SHARD_SHIFT,
  SEARCH_INDEX_VERSION,
  bonusScore,
  buildPageIndex,
  contentChars,
  decodePostings,
  encodePostings,
  extractLinks,
  indexTermsFor,
  makeSnippet,
  parseQuery,
  pinyinQueryTerms,
  postingShard,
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

/** 服务端版本读 package.json（health 用，不再写死）。 */
const SERVER_VERSION: string = (() => {
  try {
    const pkg = JSON.parse(
      readFileSync(new URL("../package.json", import.meta.url), "utf8"),
    ) as { version?: string };
    return pkg.version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
})();

/**
 * 链接协议白名单（防 javascript:/data:/vbscript: 存储型 XSS）：
 * 仅 http/https/mailto、相对路径与 # 锚点放行，其余返回 null（渲染为纯文本）。
 * 与客户端 io/markdown.ts 的 safeHref 同规则，两边同步改。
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

/** MIME 规范化：小写、去参数、校验形态，非法一律 octet-stream。 */
export function normalizeMime(raw: unknown): string {
  const mime = String(raw ?? "").split(";")[0].trim().toLowerCase();
  return /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/.test(mime)
    ? mime
    : "application/octet-stream";
}
/** 允许内联输出的附件类型（图片/音视频/PDF）；svg/html 等一律下载处置防存储型 XSS。 */
const INLINE_MIMES = new Set([
  "image/png", "image/jpeg", "image/gif", "image/webp", "image/avif", "image/bmp", "image/x-icon",
  "audio/mpeg", "audio/ogg", "audio/wav", "audio/x-wav", "audio/mp4", "audio/webm",
  "video/mp4", "video/webm", "video/ogg", "video/quicktime",
  "application/pdf",
]);

/**
 * TRUST_PROXY opt-in（安全加固批，行为变化）：默认不信任任何
 * X-Forwarded-* 头（直连暴露时伪造头可污染分享/邀请链接、绕限速 IP、
 * 误判 HTTPS）。部署在可信反向代理之后时显式开：
 * TRUST_PROXY=1/true（信任全部）、数字（信任跳数）、逗号分隔 IP/CIDR
 * 列表（只信任这些代理）——原样传给 Fastify trustProxy，同时决定
 * 本文件手读 x-forwarded-proto/host 是否生效。README/compose 同步。
 */
export function trustProxySetting(): boolean | number | string[] {
  const raw = (process.env.TRUST_PROXY ?? "").trim();
  if (!raw || raw === "0" || raw.toLowerCase() === "false") return false;
  if (raw === "1" || raw.toLowerCase() === "true") return true;
  if (/^\d+$/.test(raw)) return Number(raw);
  return raw.split(",").map((v) => v.trim()).filter(Boolean);
}
const trustForwarded = () => trustProxySetting() !== false;
function forwarded(req: FastifyRequest, name: string): string | undefined {
  if (!trustForwarded()) return undefined;
  return (req.headers[name] as string | undefined)?.split(",")[0]?.trim() || undefined;
}
/** 请求是否经 HTTPS 到达（PUBLIC_URL https，或可信反代的 x-forwarded-proto）。 */
function isHttps(req: FastifyRequest): boolean {
  if ((process.env.PUBLIC_URL ?? "").trim().toLowerCase().startsWith("https://")) return true;
  return forwarded(req, "x-forwarded-proto") === "https" || req.protocol === "https";
}
/**
 * 对外基址：PUBLIC_URL 配置优先（分享/邀请链接用），否则只按 Host 推。
 * 不信任 Origin（任意站点可伪造，污染邀请/分享链接域名）；x-forwarded-*
 * 仅 TRUST_PROXY 开启时采信。Host 做字符白名单，防注入路径/空白。
 */
function publicBase(req: FastifyRequest): string {
  const configured = (process.env.PUBLIC_URL ?? "").trim().replace(/\/+$/, "");
  if (configured) return configured;
  const proto = forwarded(req, "x-forwarded-proto") || req.protocol;
  const host = forwarded(req, "x-forwarded-host") || req.headers.host || "";
  if (!/^[A-Za-z0-9.\-\[\]:]+$/.test(host)) return "";
  return `${proto === "https" ? "https" : "http"}://${host}`;
}
/** sourceUrl 协议校验：只收 http/https（防 javascript: 等进属性行链接）。 */
export function validSourceUrl(raw: unknown): string | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    const u = new URL(raw.trim());
    return u.protocol === "http:" || u.protocol === "https:" ? u.toString() : null;
  } catch {
    return null;
  }
}
/** bcrypt 只取前 72 字节：超限密码明确拒绝并提示，避免「改了尾巴也登得进」。 */
function assertPasswordBytes(password: string): void {
  if (Buffer.byteLength(password, "utf8") > 72) {
    throw bad("密码太长：bcrypt 只认前 72 字节，请缩短（中文每字约 3 字节）");
  }
}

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
    pdfAttachmentId: (r.pdf_attachment_id as string | null) ?? null,
    pdfPageCount: r.pdf_page_count == null ? null : Number(r.pdf_page_count),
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
  // 与 core defaultDatabaseDef 同口径：四视图默认可见（P2）
  const statusId = randomUUID();
  const dateId = randomUUID();
  const properties: DatabaseDef["properties"] = [
    {
      id: statusId,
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
    { id: dateId, name: "日期", type: "date", width: 150, hidden: false },
  ];
  const seed = (type: "table" | "kanban" | "calendar" | "gallery", name: string) => ({
    id: randomUUID(),
    name,
    type,
    filters: [],
    sorts: [],
    groupBy: type === "kanban" ? statusId : null,
    datePropertyId: type === "calendar" ? dateId : null,
    hidden: [] as string[],
  });
  const views = [
    seed("table", "表格"),
    seed("kanban", "看板"),
    seed("calendar", "日历"),
    seed("gallery", "画廊"),
  ];
  return {
    pageId,
    views,
    viewsSeeded: true,
    activeViewId: views[0].id,
    titleWidth: 280,
    properties,
    filters: [],
    sorts: [],
    groupBy: null,
  };
}

export async function buildApp(db: Db): Promise<FastifyInstance> {
  const app = Fastify({
    trustProxy: trustProxySetting() as boolean, // 运行时可为跳数/IP 列表，断言防泛型误推
    logger:
      process.env.LOG_LEVEL === "silent"
        ? false
        : {
            // token 不进日志：路径里的邀请/分享 token 与 query 里的签名/密钥打码
            redact: {
              paths: ["req.headers.authorization", "req.headers.cookie"],
              censor: "[redacted]",
            },
            serializers: {
              // eslint-disable-next-line @typescript-eslint/no-explicit-any
              req(req: any) {
                const url = req.url
                  .replace(/^\/(s|invite)\/[^/?]+/, "/$1/[redacted]")
                  .replace(/^\/api\/invites\/[^/?]+/, "/api/invites/[redacted]")
                  .replace(/([?&](?:t|token|access_token|apiKey|password)=)[^&]*/gi, "$1[redacted]");
                return { method: req.method, url, host: req.headers.host };
              },
            },
          } as never,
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
      "x-migu-client",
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

  /* ---------- CSP ----------
   * 应用壳（Web 客户端 + API）：脚本只许同源（Vite 产物无内联脚本）；
   * 样式放行内联（React/Mantine/BlockNote 运行时样式）；图片/媒体放行
   * data/blob 与外链 http(s)（文档外链图、剪藏保留原图）；connect 放行
   * http(s)/ws(s)——BYOK AI 直连供应商/Ollama、联机 WS 同步是核心功能，
   * 目标由用户自己配置；worker 同源+blob（搜索/PDF worker）。
   * 分享 SSR 页（/s/）单独严格策略：无脚本、仅内联样式与图片、表单回本源。
   * 附件/快照路由自带更严的 sandbox CSP，onSend 不覆盖已有头。 */
  const APP_CSP = [
    "default-src 'self'",
    "script-src 'self' 'sha256-x1B8xQ0bON4/wioBvqM9UkidbqW/D/ByrWdCj4V0ags='",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob: https: http:",
    "media-src 'self' data: blob: https: http:",
    "font-src 'self' data:",
    "connect-src 'self' https: http: ws: wss:",
    "worker-src 'self' blob:",
    "frame-src 'self' blob:",
    "manifest-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'self'",
  ].join("; ");
  const SHARE_CSP = [
    "default-src 'none'",
    "style-src 'unsafe-inline'",
    "img-src https: http: data: blob:",
    "media-src https: http: data: blob:",
    "font-src https: http: data:",
    "form-action 'self'",
    "base-uri 'none'",
    "frame-ancestors 'self'",
  ].join("; ");
  app.addHook("onSend", async (req, reply, payload) => {
    // 通用安全头（附件/快照路由自带更严 CSP 时不覆盖 CSP，其余头照补）
    if (!reply.getHeader("x-content-type-options")) {
      reply.header("x-content-type-options", "nosniff");
    }
    if (!reply.getHeader("referrer-policy")) {
      // 分享/邀请 token 在 URL 里：不向外链图片/站点泄露 Referer
      reply.header("referrer-policy", "no-referrer");
    }
    if (!reply.getHeader("x-frame-options")) {
      reply.header("x-frame-options", "SAMEORIGIN");
    }
    if (!reply.getHeader("permissions-policy")) {
      reply.header(
        "permissions-policy",
        "camera=(), microphone=(), geolocation=(), payment=(), usb=(), " +
          "clipboard-write=(self), fullscreen=(self)",
      );
    }
    if (isHttps(req) && !reply.getHeader("strict-transport-security")) {
      reply.header(
        "strict-transport-security",
        "max-age=31536000; includeSubDomains",
      );
    }
    if (!reply.getHeader("content-security-policy")) {
      const urlPath = req.url.split("?")[0];
      reply.header(
        "content-security-policy",
        urlPath.startsWith("/s/") ? SHARE_CSP : APP_CSP,
      );
    }
    return payload;
  });

  /* ---------- 鉴权 ---------- */
  const publicPaths = new Set([
    "/api/health",
    "/api/openapi.json",
    "/api/update/latest",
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
  /** API Key（mgk_ 前缀）→ 用户 + scope；吊销/禁用即失效，更新最后使用时间。 */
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
    const user = token.startsWith("mgk_")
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
  const events = new EventsHub((msg, err) =>
    app.log.warn(`${msg}：${err instanceof Error ? err.message : String(err)}`),
  );
  /** REST 变更后广播元数据事件；origin 为发起端 clientId，客户端忽略回声。 */
  const emit = (req: FastifyRequest, workspaceId: string, kind: string, id?: string) => {
    const filter =
      id && (kind === "page" || kind === "database" || kind === "comment")
        ? async (userId: string) => (await pageAccessById(userId, id)) !== null
        : undefined;
    events.broadcast(
      workspaceId,
      { kind, id, origin: (req.headers["x-migu-client"] as string) || undefined },
      filter,
    );
  };

  /* ---------- P2c Webhook 派发 ----------
   * 事件：page.created / page.updated / page.deleted / comment.created /
   * database.row_changed / share.viewed（公开分享页被打开）/
   * automation.triggered，另有测试用 ping。
   * 信封 {event, workspaceId, timestamp, data}，头 X-Migu-Event 与
   * X-Migu-Signature: sha256=<HMAC-SHA256(secret, 原始 body) 十六进制>。
   * 失败（非 2xx / 网络错误 / 5s 超时）重试 3 次，间隔 1s/5s/25s
   * （共至多 4 次尝试；WEBHOOK_RETRY_DELAYS_MS 可覆盖间隔，逗号分隔毫秒，
   * 验收脚本用它加速）。重试原样重发同一 body，投递记录累计 attempts。
   * 派发全程异步且自吞异常，绝不影响主请求成败。
   * SSRF 防护：目标 URL 创建/修改时与每次派发前都过剪藏同套校验
   * （内网/回环/链路本地/云元数据/DNS 解析到内网一律拒绝），且不跟随
   * 重定向（3xx 记失败，防公网 URL 跳内网）。自托管同局域网自动化
   * （n8n 等）需显式开 ALLOW_PRIVATE_WEBHOOKS=1 才允许内网目标，
   * 开启后仍只许 http/https 且 URL 不得带账号密码。 */
  const WEBHOOK_EVENT_TYPES = [
    "page.created",
    "page.updated",
    "page.deleted",
    "comment.created",
    "database.row_changed",
    "share.viewed",
    "automation.triggered",
    "ping",
  ] as const;
  type WebhookEventType = (typeof WEBHOOK_EVENT_TYPES)[number];

  /** 显式开关：ALLOW_PRIVATE_WEBHOOKS=1 才允许 webhook 指向内网（自托管 n8n 等）。 */
  function allowPrivateWebhooks(): boolean {
    const v = (process.env.ALLOW_PRIVATE_WEBHOOKS ?? "").trim().toLowerCase();
    return v === "1" || v === "true";
  }

  function webhookRetryDelays(): number[] {
    const raw = process.env.WEBHOOK_RETRY_DELAYS_MS;
    if (raw) {
      const ds = raw
        .split(",")
        .map((s) => Number(s.trim()))
        .filter((n) => Number.isFinite(n) && n >= 0);
      if (ds.length) return ds;
    }
    return [1000, 5000, 25000];
  }

  /** 对单个 hook 投递一次事件（建投递记录后异步发送+重试），返回 deliveryId。 */
  async function deliverWebhook(
    hook: Row,
    eventType: WebhookEventType,
    data: unknown,
  ): Promise<string> {
    const deliveryId = randomUUID();
    const workspaceId = hook.workspace_id as string;
    const envelope = { event: eventType, workspaceId, timestamp: now(), data };
    const bodyStr = JSON.stringify(envelope);
    const t = now();
    await db.query(
      `INSERT INTO webhook_deliveries(id,webhook_id,workspace_id,event_type,
         payload,status,attempts,created_at,updated_at)
       VALUES($1,$2,$3,$4,$5::jsonb,'pending',0,$6,$6)`,
      [deliveryId, hook.id, workspaceId, eventType, bodyStr, t],
    );
    const signature =
      "sha256=" +
      createHmac("sha256", hook.secret as string).update(bodyStr).digest("hex");
    const delays = webhookRetryDelays();
    // 派发前复检（防 DNS 重绑定、旧 hook 在开关关闭后继续打内网）：
    // 不通过直接记 failed，不发请求、不重试。
    if (!allowPrivateWebhooks()) {
      try {
        await assertPublicUrlAllowed(hook.url as string, {
          purpose: "Webhook 派发",
        });
      } catch (e) {
        await db
          .query(
            `UPDATE webhook_deliveries SET attempts=0,status='failed',
               last_error=$1,updated_at=$2 WHERE id=$3`,
            [
              (e instanceof Error ? e.message : String(e)).slice(0, 500),
              now(),
              deliveryId,
            ],
          )
          .catch((err) =>
            app.log.warn(`Webhook 投递记录更新失败（${deliveryId}）：${(err as Error).message}`),
          );
        return deliveryId;
      }
    }
    void (async () => {
      for (let attempt = 1; attempt <= delays.length + 1; attempt++) {
        let statusCode: number | null = null;
        let error: string | null = null;
        let ok = false;
        try {
          const res = await fetch(hook.url as string, {
            method: "POST",
            redirect: "manual",
            signal: AbortSignal.timeout(5000),
            headers: {
              "content-type": "application/json",
              "x-migu-event": eventType,
              "x-migu-signature": signature,
              "x-migu-delivery": deliveryId,
            },
            body: bodyStr,
          });
          statusCode = res.status;
          ok = res.status >= 200 && res.status < 300;
          // 响应体限读弃：只消费前 64KB 就取消，防对端回超大体耗内存
          try {
            const reader = res.body?.getReader();
            if (reader) {
              let seen = 0;
              for (;;) {
                const { done, value } = await reader.read();
                if (done) break;
                seen += value.length;
                if (seen > 64 * 1024) { await reader.cancel().catch(() => {}); break; }
              }
            }
          } catch { /* 读弃失败不影响投递判定 */ }
          if (!ok) {
            error =
              res.status >= 300 && res.status < 400
                ? `HTTP ${res.status}（Webhook 不跟随重定向，请直接填最终地址）`
                : `HTTP ${res.status}`;
          }
        } catch (e) {
          error = (e instanceof Error ? e.message : String(e)).slice(0, 500);
        }
        const exhausted = attempt > delays.length;
        await db
          .query(
            `UPDATE webhook_deliveries SET attempts=$1,status=$2,
               last_status_code=$3,last_error=$4,updated_at=$5 WHERE id=$6`,
            [
              attempt,
              ok ? "success" : exhausted ? "failed" : "pending",
              statusCode,
              ok ? null : error,
              now(),
              deliveryId,
            ],
          )
          .catch((err) =>
            app.log.warn(`Webhook 投递记录更新失败（${deliveryId}）：${(err as Error).message}`),
          );
        if (ok || exhausted) break;
        await new Promise((r) => setTimeout(r, delays[attempt - 1]));
      }
    })().catch((err) =>
      app.log.warn(`Webhook 投递失败（${deliveryId}）：${(err as Error).message}`),
    );
    return deliveryId;
  }

  /** 向工作区内 enabled 且订阅该事件的全部 hook 派发；永不抛错。 */
  async function emitWebhook(
    workspaceId: string,
    eventType: WebhookEventType,
    data: unknown,
  ): Promise<void> {
    try {
      const hooks = await db.query<Row>(
        "SELECT * FROM webhooks WHERE workspace_id=$1 AND enabled=TRUE ORDER BY created_at",
        [workspaceId],
      );
      for (const hook of hooks) {
        const subscribed = asJson<string[]>(hook.events, []);
        if (!subscribed.includes(eventType)) continue;
        await deliverWebhook(hook, eventType, data).catch((err) =>
          app.log.warn(`Webhook 投递失败（${eventType}）：${(err as Error).message}`),
        );
      }
    } catch (err) {
      app.log.warn(`Webhook 派发失败（${eventType}）：${(err as Error).message}`);
    }
  }
  /** 路由成功后调用：fire-and-forget。 */
  const fireWebhook = (
    workspaceId: string,
    eventType: WebhookEventType,
    data: unknown,
  ) => {
    void emitWebhook(workspaceId, eventType, data);
  };

  /* ---------- P2c 数据库自动化 ----------
   * 规则 trigger={propertyId, toValue}：行属性由「不等于 toValue」变为
   * 「等于 toValue」时触发（新建行旧值为空，建行时若已等于也触发——但
   * 建行接口不带 values，实际经随后 PUT values 触发）。
   * 值比较语义（row_values.values 为 Record<propertyId, CellValue>，
   * select 存选项 id、multiSelect/relation 存 id 数组，见 core CellValue）：
   * 字符串化比较；select 额外允许 toValue 写选项名（按数据库定义把存的
   * 选项 id 映射回名字再比）；数组值任一元素命中即算等于。
   * actions：
   *   {type:"comment", text}        在行页面建评论，作者=规则创建者
   *   {type:"set_property", propertyId, value}
   *                                 改行属性（value 同样可写选项名，落库
   *                                 时换回选项 id）；直接写库、不再触发
   *                                 规则（深度限制 1，防递归）
   *   {type:"webhook"}              经工作区 webhook 派发
   *                                 automation.triggered（不直发任意 URL：
   *                                 签名/重试/日志统一走 webhook 通道，
   *                                 订阅该事件的 hook 才会收到）
   * 执行结果写 automation_logs；全程异步自吞异常，不阻塞主请求。 */
  interface AutomationCtx {
    workspaceId: string;
    databaseId: string;
    rowPageId: string;
    rowTitle: string;
    oldValues: Record<string, unknown>;
    newValues: Record<string, unknown>;
  }

  function cellEquals(
    actual: unknown,
    expected: unknown,
    optionNameById: Map<string, string>,
  ): boolean {
    if (Array.isArray(actual)) {
      return actual.some((v) => cellEquals(v, expected, optionNameById));
    }
    if (actual === null || actual === undefined) {
      return expected === null || expected === undefined || expected === "";
    }
    const a = String(actual);
    const e = String(expected ?? "");
    if (a === e) return true;
    const name = optionNameById.get(a);
    return name !== undefined && name === e;
  }

  async function executeAutomationRule(
    rule: Row,
    ctx: AutomationCtx,
    optionIdByPropAndName: Map<string, Map<string, string>>,
  ): Promise<void> {
    const actions = asJson<Record<string, unknown>[]>(rule.actions, []);
    const notes: string[] = [];
    let failed = false;
    for (const action of actions) {
      const type = typeof action?.type === "string" ? action.type : "?";
      try {
        if (type === "comment") {
          const text =
            typeof action.text === "string" ? action.text.trim().slice(0, 2000) : "";
          if (!text) throw new Error("comment 动作缺少 text");
          const authorId = (rule.created_by as string | null) ?? null;
          let authorName = "自动化规则";
          if (authorId) {
            const u = await db.query<Row>(
              "SELECT name, email FROM users WHERE id=$1",
              [authorId],
            );
            if (u[0]) {
              authorName =
                (u[0].name as string) || (u[0].email as string).split("@")[0];
            }
          }
          const threadId = randomUUID();
          const t = now();
          await db.tx(async (tx) => {
            await tx.query(
              `INSERT INTO comment_threads(id,page_id,block_id,block_quote,created_at,updated_at)
               VALUES($1,$2,NULL,NULL,$3,$3)`,
              [threadId, ctx.rowPageId, t],
            );
            await insertCommentRow(tx, {
              threadId,
              pageId: ctx.rowPageId,
              blockId: null,
              authorId,
              authorName,
              body: text,
              mentions: [],
            });
          });
          events.broadcast(
            ctx.workspaceId,
            { kind: "comment", id: ctx.rowPageId },
            async (userId) => (await pageAccessById(userId, ctx.rowPageId)) !== null,
          );
          notes.push("comment:ok");
        } else if (type === "set_property") {
          const propertyId =
            typeof action.propertyId === "string" ? action.propertyId : "";
          if (!propertyId) throw new Error("set_property 动作缺少 propertyId");
          let value: unknown = action.value ?? null;
          // select 选项名 → 选项 id（value 本身已是 id 时不命中名字表，原样落库）
          if (typeof value === "string") {
            const byName = optionIdByPropAndName.get(propertyId);
            if (byName?.has(value)) value = byName.get(value);
          }
          const rows = await db.query<Row>(
            "SELECT values FROM row_values WHERE row_page_id=$1",
            [ctx.rowPageId],
          );
          if (!rows[0]) throw new Error("行不存在");
          const values = {
            ...asJson<Record<string, unknown>>(rows[0].values, {}),
            [propertyId]: value,
          };
          await db.query(
            "UPDATE row_values SET values=$1::jsonb, updated_at=$2 WHERE row_page_id=$3",
            [JSON.stringify(values), now(), ctx.rowPageId],
          );
          events.broadcast(
            ctx.workspaceId,
            { kind: "database", id: ctx.databaseId },
            async (userId) => (await pageAccessById(userId, ctx.databaseId)) !== null,
          );
          notes.push("set_property:ok");
        } else if (type === "webhook") {
          await emitWebhook(ctx.workspaceId, "automation.triggered", {
            ruleId: rule.id,
            ruleName: rule.name,
            databaseId: ctx.databaseId,
            rowPageId: ctx.rowPageId,
            rowTitle: ctx.rowTitle,
            trigger: asJson(rule.trigger, {}),
          });
          notes.push("webhook:ok");
        } else {
          throw new Error(`未知动作类型 ${type}`);
        }
      } catch (e) {
        failed = true;
        notes.push(
          `${type}: ${e instanceof Error ? e.message : String(e)}`.slice(0, 300),
        );
      }
    }
    await db
      .query(
        `INSERT INTO automation_logs(id,rule_id,workspace_id,row_page_id,status,detail,created_at)
         VALUES($1,$2,$3,$4,$5,$6,$7)`,
        [
          randomUUID(),
          rule.id,
          ctx.workspaceId,
          ctx.rowPageId,
          failed ? "failed" : "success",
          notes.join("; ").slice(0, 2000),
          now(),
        ],
      )
      .catch((err) =>
        app.log.warn(`自动化日志写入失败（规则 ${rule.id}）：${(err as Error).message}`),
      );
  }

  /** 行值变更后评估全部 enabled 规则；永不抛错（调用方 fire-and-forget）。 */
  async function runAutomationRules(ctx: AutomationCtx): Promise<void> {
    try {
      const rules = await db.query<Row>(
        `SELECT * FROM automation_rules
         WHERE database_id=$1 AND workspace_id=$2 AND enabled=TRUE
         ORDER BY created_at`,
        [ctx.databaseId, ctx.workspaceId],
      );
      if (!rules.length) return;
      // 选项 id↔名映射（select 值存 id，规则可写名字）
      const optionNameById = new Map<string, string>();
      const optionIdByPropAndName = new Map<string, Map<string, string>>();
      const defRows = await db.query<Row>(
        "SELECT def FROM databases WHERE page_id=$1",
        [ctx.databaseId],
      );
      const def = defRows[0]
        ? asJson<DatabaseDef>(defRows[0].def, defaultDatabaseDef(ctx.databaseId))
        : null;
      for (const prop of def?.properties ?? []) {
        const byName = new Map<string, string>();
        for (const opt of prop.options ?? []) {
          optionNameById.set(opt.id, opt.name);
          byName.set(opt.name, opt.id);
        }
        if (byName.size) optionIdByPropAndName.set(prop.id, byName);
      }
      for (const rule of rules) {
        const trigger = asJson<Record<string, unknown>>(rule.trigger, {});
        const propertyId =
          typeof trigger.propertyId === "string" ? trigger.propertyId : "";
        if (!propertyId) continue;
        const toValue = trigger.toValue;
        const hit = cellEquals(ctx.newValues[propertyId], toValue, optionNameById);
        const wasHit = cellEquals(ctx.oldValues[propertyId], toValue, optionNameById);
        if (!hit || wasHit) continue;
        await executeAutomationRule(rule, ctx, optionIdByPropAndName).catch(
          (err) =>
            app.log.warn(`自动化规则执行失败（规则 ${rule.id}）：${(err as Error).message}`),
        );
      }
    } catch (err) {
      app.log.warn(`自动化规则评估失败：${(err as Error).message}`);
    }
  }

  const attachmentDir = process.env.ATTACHMENT_DIR ?? "./data/attachments";
  // 存储盘点缓存（定义见 storageStats）：附件增删/迁移/待同步
  // 状态变化必须失效，否则面板 pending 数最长滞后 60s（CI 实锤）
  const statsCache = new Map<string, { stats: unknown; at: number }>();
  const invalidateStatsCache = (workspaceId: string) => {
    statsCache.delete(workspaceId);
  };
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
  /* ---------- 附件后端（图床一期：local / s3 / external） ----------
   * 正文引用不变（attachment:<id> 与 /api/attachments/<id> 签名 URL），
   * 字节放哪由附件记录的 backend/object_key/external_url 映射。
   * S3 未配置（默认）时与纯本地行为完全一致；配置后新附件进桶，
   * PUT 失败回退本地并标 sync_state=pending 待迁移/重试补传，
   * 绝不因图床故障丢图或卡编辑。凭据只走 env（见 s3.ts）。 */
  const s3Cfg = s3ConfigFromEnv((m) => app.log.warn(m));
  const s3 = s3Cfg ? new S3Client(s3Cfg) : null;
  const s3PublicUrl = s3Cfg?.publicUrl ?? s3PublicUrlFromEnv();
  /** 预签名读取有效期：短时 1 小时（与 Notion 同档），每次读取现签。 */
  const S3_PRESIGN_SECONDS = 3600;

  type AttachmentBackend = "local" | "s3" | "external";
  const backendOf = (att: Row): AttachmentBackend =>
    att.backend === "s3" || att.backend === "external"
      ? att.backend
      : "local";

  async function writeLocalAttachment(sha: string, bytes: Buffer): Promise<void> {
    await mkdir(attachmentDir, { recursive: true });
    const file = path.join(attachmentDir, sha);
    if (!existsSync(file)) await writeFile(file, bytes);
  }
  async function readLocalAttachment(sha: string): Promise<Buffer | null> {
    try {
      return await readFile(path.join(attachmentDir, sha));
    } catch {
      return null;
    }
  }

  /**
   * 按后端读附件字节（快照渲染、迁移校验、Bearer 直读、导出代理共用）。
   * s3 后端但本机已撤 S3 配置时回退本地副本（迁移不先删源，副本可能
   * 还在）；external 走 SSRF 防护后抓取。读不到返回 null。
   */
  async function readAttachmentBytes(att: Row): Promise<Buffer | null> {
    const backend = backendOf(att);
    if (backend === "s3" && att.object_key && s3) {
      try {
        return await s3.getObject(att.object_key as string);
      } catch (e) {
        app.log.warn(
          `附件 ${att.id} S3 读取失败：${e instanceof S3Error ? e.summary() : (e as Error).message}`,
        );
        return readLocalAttachment(att.sha256 as string);
      }
    }
    if (backend === "external" && att.external_url) {
      try {
        const url = await assertPublicUrlAllowed(att.external_url as string, {
          purpose: "读取外链附件",
        });
        const res = await fetch(url, {
          redirect: "manual",
          signal: AbortSignal.timeout(30_000),
        });
        if (!res.ok) return null;
        return Buffer.from(await res.arrayBuffer());
      } catch {
        return null;
      }
    }
    return readLocalAttachment(att.sha256 as string);
  }

  /**
   * 现签读取 URL：s3 私有桶给预签名短时 URL、公开桶给直链、external
   * 原样、local 给既有 HMAC 签名 URL。s3 后端但配置已撤且无公开直链
   * 时返回 null（调用方回退本地副本或报错，不伪造链接）。
   */
  async function attachmentReadUrl(att: Row): Promise<string | null> {
    const backend = backendOf(att);
    if (backend === "external") return (att.external_url as string) ?? null;
    if (backend === "s3" && att.object_key) {
      const key = att.object_key as string;
      if (s3PublicUrl) return `${s3PublicUrl}/${key.split("/").map(encodeURIComponent).join("/")}`;
      if (s3) return s3.presignedGetUrl(key, S3_PRESIGN_SECONDS);
      return null;
    }
    return signedAttachmentUrl(att.id as string);
  }

  /**
   * 内容寻址存附件：同工作区同 sha 直接复用（去重，不重复上传）。
   * 返回的 url 恒为本站签名 URL（会进正文长期引用，不能放短时
   * 预签名）；读取时由 GET /api/attachments/:id 按后端现签跳转。
   */
  async function storeAttachment(
    workspaceId: string,
    userId: string,
    bytes: Buffer,
    mime: string,
  ): Promise<{
    id: string; url: string; size: number; mime: string;
    backend: AttachmentBackend; syncState: "synced" | "pending";
  }> {
    mime = normalizeMime(mime);
    const sha = createHash("sha256").update(bytes).digest("hex");
    const existing = await db.query<Row>(
      "SELECT id, backend, sync_state FROM attachments WHERE workspace_id=$1 AND sha256=$2",
      [workspaceId, sha],
    );
    if (existing[0]) {
      return {
        id: existing[0].id as string,
        url: await signedAttachmentUrl(existing[0].id as string),
        size: bytes.length,
        mime,
        backend: backendOf(existing[0]),
        syncState: existing[0].sync_state === "pending" ? "pending" : "synced",
      };
    }
    let backend: AttachmentBackend = "local";
    let objectKey: string | null = null;
    let syncState: "synced" | "pending" = "synced";
    let syncError: string | null = null;
    if (s3) {
      objectKey = attachmentObjectKey(sha, mime);
      try {
        // 跨工作区同内容同 key：桶里已有且大小一致就不重复 PUT
        const head = await s3.headObject(objectKey);
        if (!head || head.size !== bytes.length) {
          await s3.putObject(objectKey, bytes, mime);
        }
        backend = "s3";
      } catch (e) {
        // 失败回退本地 + 标记待同步（存储面板可见、迁移任务可重试）
        backend = "local";
        syncState = "pending";
        syncError = e instanceof S3Error ? e.summary() : (e as Error).message;
        app.log.warn(`附件 S3 上传失败回退本地待同步：${syncError}`);
        await writeLocalAttachment(sha, bytes);
      }
    } else {
      await writeLocalAttachment(sha, bytes);
    }
    const id = randomUUID();
    await db.query(
      `INSERT INTO attachments(id,workspace_id,sha256,mime,size,created_by,created_at,
         backend,object_key,sync_state,sync_error,sync_attempts)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
       ON CONFLICT(workspace_id,sha256) DO NOTHING`,
      [
        id, workspaceId, sha, mime, bytes.length, userId, now(),
        backend, objectKey, syncState, syncError,
        syncState === "pending" ? 1 : 0,
      ],
    );
    invalidateStatsCache(workspaceId);
    const rows = await db.query<Row>(
      "SELECT id, backend, sync_state FROM attachments WHERE workspace_id=$1 AND sha256=$2",
      [workspaceId, sha],
    );
    const row = rows[0];
    return {
      id: row.id as string,
      url: await signedAttachmentUrl(row.id as string),
      size: bytes.length,
      mime,
      backend: backendOf(row),
      syncState: row.sync_state === "pending" ? "pending" : "synced",
    };
  }
  /**
   * 把内容 JSON 里的 data: 图片抽成附件并改写为签名 URL（绑定上行/粘贴图片）。
   * 返回改写后的深拷贝；封面 data: 单独处理为 attachment:<id>。
   */
  async function extractDataUrls(
    workspaceId: string,
    userId: string,
    value: unknown,
    depth = 0,
  ): Promise<unknown> {
    // 深层嵌套上限：超深子树原样保留不递归（防栈溢出打崩进程）
    if (depth > 64) return value;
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
      for (const v of value) out.push(await extractDataUrls(workspaceId, userId, v, depth + 1));
      return out;
    }
    if (value && typeof value === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        out[k] = await extractDataUrls(workspaceId, userId, v, depth + 1);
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
         access_expires_at,refresh_expires_at,created_at,last_used_at,family_id)
       VALUES($1,$2,$3,$4,$5,$6,$7,$7,$8)`,
      [
        randomUUID(),
        userId,
        hashToken(accessToken),
        hashToken(refreshToken),
        t + ACCESS_TTL,
        t + REFRESH_TTL,
        t,
        randomUUID(), // 会话族：refresh 重用检测时整族吊销（迁移 011）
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
  const ownAccess = (
    p: Row,
    userId: string,
    role: Role | null,
    grantLevel: string | undefined,
  ): Access => {
    // 先要求工作区成员身份：被移除成员对 private/restricted 亦无任何权限
    // （此前 private/restricted 不查成员，删成员后仍可读写）。
    if (!role) return null;
    const vis = (p.visibility as string) ?? "workspace";
    if (vis === "private") return p.created_by === userId ? "edit" : null;
    if (vis === "restricted") {
      if (p.created_by === userId) return "edit";
      return grantLevel === "edit" ? "edit" : grantLevel === "view" ? "view" : null;
    }
    return role === "viewer" ? "view" : "edit";
  };
  /**
   * 权限映射缓存：按 (工作区, 用户) 缓存整图，workspaces.access_version
   * 做失效校验（页面/成员/授权变更时 bumpAccessVersion 同事务 +1）。
   * 每请求只多一条 PK 查询读 version，跨实例也一致；
   * 返回的 Map 为共享只读，调用方不得修改。
   */
  const accessCache = new Map<
    string,
    { version: number; map: Map<string, Access> }
  >();
  async function bumpAccessVersion(tx: Db, workspaceId: string): Promise<void> {
    await tx.query(
      "UPDATE workspaces SET access_version=access_version+1 WHERE id=$1",
      [workspaceId],
    );
  }
  async function accessMap(
    userId: string,
    workspaceId: string,
  ): Promise<Map<string, Access>> {
    const head = await db.query<Row>(
      `SELECT w.access_version AS v,
         (SELECT role FROM workspace_members
          WHERE workspace_id=w.id AND user_id=$2) AS role
       FROM workspaces w WHERE w.id=$1`,
      [workspaceId, userId],
    );
    if (!head[0]) return new Map();
    const version = Number(head[0].v);
    const cacheKey = workspaceId + "\u0000" + userId;
    const hit = accessCache.get(cacheKey);
    if (hit && hit.version === version) return hit.map;
    const role = (head[0].role as Role | null) ?? null;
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
    const resolve = (id: string, seen: Set<string>): Access => {
      if (memo.has(id)) return memo.get(id)!;
      const p = byId.get(id);
      if (!p || seen.has(id)) return null;
      seen.add(id);
      let acc = ownAccess(p, userId, role, grantOf.get(id));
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
    if (accessCache.size > 256) accessCache.clear();
    accessCache.set(cacheKey, { version, map: memo });
    return memo;
  }
  /**
   * 单页权限：只走祖先链（递归 CTE 一条查询），不扫全工作区。
   * 与 accessMap 同语义：链上更严者胜，任一环无权即无权，环路判无权。
   */
  async function pageAccessById(userId: string, pageId: string): Promise<Access> {
    const chain = await db.query<Row>(
      `WITH RECURSIVE chain AS (
         SELECT id, workspace_id, parent_id, database_id, visibility,
                created_by, 0 AS depth
         FROM pages WHERE id=$1
         UNION ALL
         SELECT p.id, p.workspace_id, p.parent_id, p.database_id,
                p.visibility, p.created_by, c.depth + 1
         FROM pages p
         JOIN chain c ON p.id = COALESCE(c.parent_id, c.database_id)
           AND p.workspace_id = c.workspace_id
         WHERE c.depth < 100
       )
       SELECT * FROM chain ORDER BY depth`,
      [pageId],
    );
    if (!chain[0]) return null;
    if (new Set(chain.map((r) => r.id)).size !== chain.length) return null;
    const workspaceId = chain[0].workspace_id as string;
    const role = await roleOf(userId, workspaceId);
    const grants = await db.query<Row>(
      `SELECT page_id, level FROM page_permissions
       WHERE user_id=$1 AND page_id = ANY($2)`,
      [userId, chain.map((r) => r.id as string)],
    );
    const grantOf = new Map(grants.map((g) => [g.page_id as string, g.level as string]));
    let acc: Access = "edit";
    for (const p of chain) {
      const own = ownAccess(p, userId, role, grantOf.get(p.id as string));
      if (!own) return null;
      if (ACCESS_RANK[own] < ACCESS_RANK[acc]) acc = own;
    }
    return acc;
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

  /* ---------- 索引 / 反链 / 快照维护 ----------
   * 搜索索引 v2：search_postings 打包 postings（search.ts 编解码）。
   * 写路径一律批量：旧词条从旧 search_pages 记录重算做 diff，
   * 只触碰变化的 (term, shard) 行，一次 unnest 取回、一次 unnest 写回。 */
  const wsSeqCache = new Map<string, number>();
  /** 热 term postings 解包缓存（拼音 p95 §2.2）：postings 任何增量写
   *  都 bump 代际，旧代际条目自然失效，不逐 term 追踪。 */
  let postingsGeneration = 0;
  const postingsCache = new Map<string, {
    gen: number; entries: [number, number][];
  }>();
  async function fetchPostings(
    wsSeq: number,
    terms: string[],
  ): Promise<Map<string, [number, number][]>> {
    const out = new Map<string, [number, number][]>();
    const misses: string[] = [];
    for (const term of terms) {
      const hit = postingsCache.get(wsSeq + "\u0000" + term);
      if (hit && hit.gen === postingsGeneration) out.set(term, hit.entries);
      else misses.push(term);
    }
    if (misses.length) {
      const rows = await db.query<Row>(
        `SELECT term, shard, postings FROM search_postings
         WHERE ws_seq=$1 AND term = ANY($2)`,
        [wsSeq, misses],
      );
      const byTerm = new Map<string, [number, number][]>();
      for (const r of rows) {
        const term = r.term as string;
        const list = byTerm.get(term) ?? [];
        list.push(...decodePostings(Number(r.shard), r.postings as Uint8Array));
        byTerm.set(term, list);
      }
      if (postingsCache.size > 4000) postingsCache.clear();
      for (const term of misses) {
        const entries = byTerm.get(term) ?? [];
        postingsCache.set(wsSeq + "\u0000" + term, {
          gen: postingsGeneration, entries,
        });
        out.set(term, entries);
      }
    }
    return out;
  }
  async function workspaceSeq(tx: Db, workspaceId: string): Promise<number> {
    const hit = wsSeqCache.get(workspaceId);
    if (hit !== undefined) return hit;
    const rows = await tx.query<Row>(
      "SELECT seq FROM workspaces WHERE id=$1",
      [workspaceId],
    );
    if (!rows[0]) throw notFound("工作区");
    const seq = Number(rows[0].seq);
    wsSeqCache.set(workspaceId, seq);
    return seq;
  }

  interface PostingChange {
    term: string;
    shard: number;
    seq: number;
    /** null = 删除该 posting */
    score: number | null;
  }
  async function applyPostingChanges(
    tx: Db,
    wsSeq: number,
    changes: PostingChange[],
  ): Promise<void> {
    if (!changes.length) return;
    postingsGeneration += 1;
    const groups = new Map<
      string,
      { term: string; shard: number; edits: Map<number, number | null> }
    >();
    for (const c of changes) {
      const key = c.shard + "\u0000" + c.term;
      let g = groups.get(key);
      if (!g) {
        g = { term: c.term, shard: c.shard, edits: new Map() };
        groups.set(key, g);
      }
      g.edits.set(c.seq, c.score);
    }
    const keys = [...groups.values()];
    for (let s = 0; s < keys.length; s += 1000) {
      const part = keys.slice(s, s + 1000);
      const existing = await tx.query<Row>(
        `SELECT term, shard, postings FROM search_postings
         WHERE ws_seq=$1
           AND (term, shard) IN (SELECT * FROM unnest($2::text[], $3::int[]))`,
        [wsSeq, part.map((g) => g.term), part.map((g) => g.shard)],
      );
      const blobOf = new Map(
        existing.map((r) => [
          Number(r.shard) + "\u0000" + (r.term as string),
          r.postings as Uint8Array,
        ]),
      );
      const upTerm: string[] = [];
      const upShard: number[] = [];
      const upHex: string[] = [];
      const delTerm: string[] = [];
      const delShard: number[] = [];
      for (const g of part) {
        const blob = blobOf.get(g.shard + "\u0000" + g.term);
        const entries = new Map<number, number>(
          blob ? decodePostings(g.shard, blob) : [],
        );
        for (const [seq, score] of g.edits) {
          if (score === null) entries.delete(seq);
          else entries.set(seq, score);
        }
        if (entries.size === 0) {
          if (blob) {
            delTerm.push(g.term);
            delShard.push(g.shard);
          }
        } else {
          upTerm.push(g.term);
          upShard.push(g.shard);
          upHex.push(encodePostings(g.shard, entries).toString("hex"));
        }
      }
      if (upTerm.length) {
        await tx.query(
          `INSERT INTO search_postings(ws_seq, term, shard, postings)
           SELECT $1, t, s, decode(h, 'hex')
           FROM unnest($2::text[], $3::int[], $4::text[]) AS u(t, s, h)
           ON CONFLICT (ws_seq, term, shard)
           DO UPDATE SET postings = EXCLUDED.postings`,
          [wsSeq, upTerm, upShard, upHex],
        );
      }
      if (delTerm.length) {
        await tx.query(
          `DELETE FROM search_postings
           WHERE ws_seq=$1
             AND (term, shard) IN (SELECT * FROM unnest($2::text[], $3::int[]))`,
          [wsSeq, delTerm, delShard],
        );
      }
    }
  }

  /** 批量重索引（同工作区）：import/单页保存共用，单页即批量大小 1。 */
  async function reindexPagesBatch(
    tx: Db,
    items: { page: Row; content: unknown }[],
  ): Promise<void> {
    if (!items.length) return;
    const workspaceId = items[0].page.workspace_id as string;
    if (items.some((it) => it.page.workspace_id !== workspaceId)) {
      throw new Error("reindexPagesBatch 只接受同一工作区的页面");
    }
    const wsSeq = await workspaceSeq(tx, workspaceId);
    const ids = items.map((it) => it.page.id as string);
    const oldRows = await tx.query<Row>(
      `SELECT page_id, seq, title, body_text FROM search_pages
       WHERE page_id = ANY($1)`,
      [ids],
    );
    const oldById = new Map(oldRows.map((r) => [r.page_id as string, r]));

    interface Prepared {
      pageId: string;
      title: string;
      icon: string | null;
      deleted: boolean;
      oldTerms: Map<string, number> | null;
      idx: ReturnType<typeof buildPageIndex> | null;
    }
    const prepared: Prepared[] = items.map(({ page, content }) => {
      const pageId = page.id as string;
      const old = oldById.get(pageId);
      const oldTerms = old
        ? indexTermsFor(old.title as string, old.body_text as string).terms
        : null;
      const deleted =
        page.deleted_at !== null && page.deleted_at !== undefined;
      return {
        pageId,
        title: page.title as string,
        icon: (page.icon as string | null) ?? null,
        deleted,
        oldTerms,
        idx: deleted ? null : buildPageIndex(page.title as string, content),
      };
    });

    // 先落 search_pages 拿到 seq（新页由序列分配，旧页冲突保留原 seq）
    const seqById = new Map<string, number>();
    const alive = prepared.filter((p) => !p.deleted);
    for (let s = 0; s < alive.length; s += 500) {
      const part = alive.slice(s, s + 500);
      const rows = await tx.query<Row>(
        `INSERT INTO search_pages(page_id, workspace_id, title, icon,
           body_text, title_pinyin, title_initials, body_initials, updated_at)
         SELECT * FROM unnest($1::text[], $2::text[], $3::text[], $4::text[],
           $5::text[], $6::text[], $7::text[], $8::text[], $9::bigint[])
         ON CONFLICT(page_id) DO UPDATE SET
           workspace_id=EXCLUDED.workspace_id, title=EXCLUDED.title,
           icon=EXCLUDED.icon, body_text=EXCLUDED.body_text,
           title_pinyin=EXCLUDED.title_pinyin,
           title_initials=EXCLUDED.title_initials,
           body_initials=EXCLUDED.body_initials,
           updated_at=EXCLUDED.updated_at
         RETURNING page_id, seq`,
        [
          part.map((p) => p.pageId),
          part.map(() => workspaceId),
          part.map((p) => p.title),
          part.map((p) => p.icon),
          part.map((p) => p.idx!.bodyText),
          part.map((p) => p.idx!.titlePinyin),
          part.map((p) => p.idx!.titleInitials),
          part.map((p) => p.idx!.bodyInitials),
          part.map(() => now()),
        ],
      );
      for (const r of rows) seqById.set(r.page_id as string, Number(r.seq));
    }
    const deletedIds = prepared
      .filter((p) => p.deleted && oldById.has(p.pageId))
      .map((p) => p.pageId);
    if (deletedIds.length) {
      await tx.query("DELETE FROM search_pages WHERE page_id = ANY($1)", [
        deletedIds,
      ]);
    }

    const changes: PostingChange[] = [];
    for (const p of prepared) {
      const old = oldById.get(p.pageId);
      const seq = p.deleted
        ? old
          ? Number(old.seq)
          : null
        : seqById.get(p.pageId)!;
      if (seq === null) continue;
      const shard = postingShard(seq);
      const newTerms = p.idx?.terms ?? null;
      if (p.oldTerms) {
        for (const [term, score] of p.oldTerms) {
          const next = newTerms?.get(term);
          if (next === undefined) {
            changes.push({ term, shard, seq, score: null });
          } else if (next !== score) {
            changes.push({ term, shard, seq, score: next });
          }
        }
      }
      if (newTerms) {
        for (const [term, score] of newTerms) {
          if (!p.oldTerms?.has(term)) {
            changes.push({ term, shard, seq, score });
          }
        }
      }
    }
    await applyPostingChanges(tx, wsSeq, changes);
  }

  async function reindexPage(
    tx: Db,
    page: Row,
    content: unknown,
  ): Promise<void> {
    await reindexPagesBatch(tx, [{ page, content }]);
  }

  /**
   * 启动时索引版本检查：版本不符（旧库升级/分词拼音规则变更）则从
   * search_pages 全量重建 postings 并刷新拼音字段，完成后写 kv 标记。
   * 重建在单事务内：中途崩溃回滚，下次启动重试，不留半成品。
   */
  /** 从 search_pages（title/body_text）整片重建一个工作区的 postings 并刷新拼音字段。 */
  async function rebuildPostingsFromSearchPages(
    tx: Db, workspaceId: string, wsSeq: number,
  ): Promise<number> {
    let count = 0;
      // 按 shard 整片处理：该片 postings 一次算完直插，不做读-改-写合并
      const shardRows = await tx.query<Row>(
        `SELECT DISTINCT (seq >> ${POSTING_SHARD_SHIFT}) AS shard FROM search_pages
         WHERE workspace_id=$1 ORDER BY shard`,
        [workspaceId],
      );
      for (const sr of shardRows) {
        const shard = Number(sr.shard);
        const lo = shard << POSTING_SHARD_SHIFT;
        const pages = await tx.query<Row>(
          `SELECT page_id, seq, title, body_text FROM search_pages
           WHERE workspace_id=$1 AND seq >= $2 AND seq < $3 ORDER BY seq`,
          [workspaceId, lo, lo + (1 << POSTING_SHARD_SHIFT)],
        );
        count += pages.length;
        const byTerm = new Map<string, [number, number][]>();
        const pyIds: string[] = [];
        const pyFull: string[] = [];
        const pyInit: string[] = [];
        const pyBody: string[] = [];
        for (const pg of pages) {
          const seq = Number(pg.seq);
          const idx = indexTermsFor(
            pg.title as string,
            pg.body_text as string,
          );
          for (const [term, score] of idx.terms) {
            let arr = byTerm.get(term);
            if (!arr) byTerm.set(term, (arr = []));
            arr.push([seq, score]);
          }
          pyIds.push(pg.page_id as string);
          pyFull.push(idx.titlePinyin);
          pyInit.push(idx.titleInitials);
          pyBody.push(idx.bodyInitials);
        }
        const terms = [...byTerm.entries()];
        for (let i = 0; i < terms.length; i += 1000) {
          const part = terms.slice(i, i + 1000);
          await tx.query(
            `INSERT INTO search_postings(ws_seq, term, shard, postings)
             SELECT $1, t, $2, decode(h, 'hex')
             FROM unnest($3::text[], $4::text[]) AS u(t, h)`,
            [
              wsSeq,
              shard,
              part.map(([term]) => term),
              part.map(([, entries]) =>
                encodePostings(shard, entries).toString("hex"),
              ),
            ],
          );
        }
        for (let i = 0; i < pyIds.length; i += 500) {
          await tx.query(
            `UPDATE search_pages sp SET title_pinyin=u.f,
               title_initials=u.i, body_initials=u.b
             FROM unnest($1::text[], $2::text[], $3::text[], $4::text[])
               AS u(id, f, i, b)
             WHERE sp.page_id = u.id`,
            [
              pyIds.slice(i, i + 500),
              pyFull.slice(i, i + 500),
              pyInit.slice(i, i + 500),
              pyBody.slice(i, i + 500),
            ],
          );
        }
      }
    return count;
  }

  async function ensureSearchIndex(): Promise<void> {
    const rows = await db.query<Row>(
      "SELECT value FROM kv WHERE key='search_index_version'",
    );
    if (rows[0]?.value === String(SEARCH_INDEX_VERSION)) return;
    const t0 = Date.now();
    let pageCount = 0;
    let didRebuild = false;
    await db.tx(async (tx) => {
      // 多实例同时启动时串行化重建，拿到锁后复查标记（可能已被别的实例建好）
      await tx.query(
        "SELECT pg_advisory_xact_lock(hashtext('migu_search_index'))",
      );
      const again = await tx.query<Row>(
        "SELECT value FROM kv WHERE key='search_index_version'",
      );
      if (again[0]?.value === String(SEARCH_INDEX_VERSION)) return;
      didRebuild = true;
      postingsGeneration += 1;
      await tx.query("DELETE FROM search_postings");
      const wss = await tx.query<Row>("SELECT id, seq FROM workspaces");
      for (const ws of wss) {
        pageCount += await rebuildPostingsFromSearchPages(
          tx, ws.id as string, Number(ws.seq),
        );
      }
      await tx.query(
        `INSERT INTO kv(key, value) VALUES('search_index_version', $1)
         ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value`,
        [String(SEARCH_INDEX_VERSION)],
      );
    });
    if (didRebuild) {
      // 重建批量 UPDATE 拼音字段留下的死元组立即回收（事务外执行；
      // FULL 会短暂锁表重写，仅索引版本升级时发生一次）
      await db.exec("VACUUM FULL search_pages");
      app.log.info(
        `搜索索引已重建至 v${SEARCH_INDEX_VERSION}：${pageCount} 页，${Date.now() - t0}ms`,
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
  /* ---------- 块级增量 + 版本压缩（性能优化二期 §1.1 期 B / §3.2） ----------
   * delta 协议与客户端 storage/delta.ts 同形：顶层块 upserts/deletes/order。
   * 服务端应用时基线校验：baseUpdatedAt 与当前一致按 order 组装；
   * 不一致（并发/离线重放）且无 deletes 时合并应用（upserts 生效、
   * 服务端独有块保留追加），有 deletes 则 409 让客户端退整页保存——
   * 增量不丢并发内容，退化路径与旧整页语义一致。 */
  interface BlockDelta {
    baseUpdatedAt: number;
    upserts: unknown[];
    deletes: string[];
    order: string[] | null;
  }
  const blockIdOf = (b: unknown): string | null => {
    if (!b || typeof b !== "object") return null;
    const id = (b as Record<string, unknown>).id;
    return typeof id === "string" && id ? id : null;
  };
  function parseDelta(raw: unknown): BlockDelta | null {
    if (!raw || typeof raw !== "object") return null;
    const d = raw as Record<string, unknown>;
    if (typeof d.baseUpdatedAt !== "number") return null;
    if (!Array.isArray(d.upserts) || !Array.isArray(d.deletes)) return null;
    if (d.upserts.length > 5000 || d.deletes.length > 5000) return null;
    if (!d.upserts.every((b) => blockIdOf(b))) return null;
    if (!d.deletes.every((x) => typeof x === "string")) return null;
    const order = d.order === null || d.order === undefined
      ? null
      : Array.isArray(d.order) && d.order.every((x) => typeof x === "string")
        ? (d.order as string[])
        : undefined;
    if (order === undefined) return null;
    return {
      baseUpdatedAt: d.baseUpdatedAt,
      upserts: d.upserts,
      deletes: d.deletes as string[],
      order,
    };
  }
  /** 应用 delta；返回 null 表示基线冲突需退整页（有 deletes 且基线已变）。 */
  function applyBlockDelta(
    content: unknown,
    delta: BlockDelta,
    baseMatches: boolean,
  ): unknown[] | null {
    if (!Array.isArray(content)) return null;
    if (!baseMatches && delta.deletes.length > 0) return null;
    const byId = new Map<string, unknown>();
    const serverOrder: string[] = [];
    for (const b of content) {
      const id = blockIdOf(b);
      if (!id) return null;
      byId.set(id, b);
      serverOrder.push(id);
    }
    for (const id of delta.deletes) byId.delete(id);
    for (const b of delta.upserts) byId.set(blockIdOf(b)!, b);
    if (delta.order) {
      const out: unknown[] = [];
      const placed = new Set<string>();
      for (const id of delta.order) {
        const b = byId.get(id);
        if (b === undefined) {
          if (baseMatches) return null; // order 引用未知块：协议异常退整页
          continue;
        }
        out.push(b);
        placed.add(id);
      }
      if (!baseMatches) {
        // 并发新增的服务端独有块保留（按服务端序追加），不因增量丢失；
        // upserts 里 order 未覆盖的新块同样追加保底
        for (const id of serverOrder) {
          if (!placed.has(id) && byId.has(id)) {
            out.push(byId.get(id));
            placed.add(id);
          }
        }
        for (const [id, b] of byId) {
          if (!placed.has(id)) out.push(b);
        }
      } else if (out.length !== byId.size) {
        return null;
      }
      return out;
    }
    const out: unknown[] = [];
    for (const id of serverOrder) {
      if (byId.has(id)) out.push(byId.get(id));
    }
    // order 为空时 upserts 只应是原位修改；新增块追加保底不丢
    const serverIds = new Set(serverOrder);
    for (const b of delta.upserts) {
      if (!serverIds.has(blockIdOf(b)!)) out.push(b);
    }
    return out;
  }
  /** 两版内容 diff（版本增量快照用，口径同客户端 computeDelta）。 */
  function diffBlocks(base: unknown, next: unknown): BlockDelta | null {
    if (!Array.isArray(base) || !Array.isArray(next)) return null;
    const baseById = new Map<string, unknown>();
    for (const b of base) {
      const id = blockIdOf(b);
      if (!id || baseById.has(id)) return null;
      baseById.set(id, b);
    }
    const seen = new Set<string>();
    const upserts: unknown[] = [];
    const order: string[] = [];
    for (const b of next) {
      const id = blockIdOf(b);
      if (!id || seen.has(id)) return null;
      seen.add(id);
      order.push(id);
      const old = baseById.get(id);
      if (old === undefined || JSON.stringify(old) !== JSON.stringify(b)) {
        upserts.push(b);
      }
    }
    const deletes = [...baseById.keys()].filter((id) => !seen.has(id));
    if (upserts.length + deletes.length > 512
      && upserts.length + deletes.length > next.length * 0.25) return null;
    let orderChanged = order.length !== base.length;
    if (!orderChanged) {
      for (let i = 0; i < order.length; i++) {
        if (order[i] !== blockIdOf(base[i])) { orderChanged = true; break; }
      }
    }
    return {
      baseUpdatedAt: 0, upserts, deletes,
      order: orderChanged ? order : null,
    };
  }
  const attachmentRefsOf = (content: unknown): string[] => {
    const ids = new Set<string>();
    for (const m of JSON.stringify(content ?? "").matchAll(
      /(?:\/api\/attachments\/|attachment:)([0-9a-fA-F-]{36,64})/g,
    )) ids.add(m[1]);
    return [...ids];
  };
  const VERSION_FULL_EVERY = 10;

  /** 解析一版完整内容：旧内联直读；gzip 全量解压；增量沿链回溯。 */
  async function resolveVersionContent(
    tx: Db,
    row: Row,
  ): Promise<unknown> {
    if (!row.format) return asJson(row.content, []);
    const gz = row.content_gz as Uint8Array | null;
    if (!gz) throw new Error(`版本 ${row.id} 缺压缩数据`);
    if (row.format === "gzip-full") {
      return JSON.parse(gunzipSync(Buffer.from(gz)).toString("utf8"));
    }
    const chain: BlockDelta[] = [
      JSON.parse(gunzipSync(Buffer.from(gz)).toString("utf8")) as BlockDelta,
    ];
    let baseId = row.base_version_id as string | null;
    const seen = new Set<string>([row.id as string]);
    for (let depth = 0; depth < 64; depth++) {
      if (!baseId || seen.has(baseId)) {
        throw new Error(`版本 ${row.id} 增量链断裂`);
      }
      seen.add(baseId);
      const rows = await tx.query<Row>(
        "SELECT * FROM page_versions WHERE id=$1", [baseId],
      );
      if (!rows[0]) throw new Error(`版本 ${row.id} 基线不存在`);
      const base = rows[0];
      if (!base.format || base.format === "gzip-full") {
        let content: unknown = !base.format
          ? asJson(base.content, [])
          : JSON.parse(
              gunzipSync(Buffer.from(base.content_gz as Uint8Array)).toString("utf8"),
            );
        for (let i = chain.length - 1; i >= 0; i--) {
          const applied = applyBlockDelta(content, chain[i], true);
          if (!applied) throw new Error(`版本 ${row.id} 增量应用失败`);
          content = applied;
        }
        return content;
      }
      chain.push(JSON.parse(
        gunzipSync(Buffer.from(base.content_gz as Uint8Array)).toString("utf8"),
      ) as BlockDelta);
      baseId = base.base_version_id as string | null;
    }
    throw new Error(`版本 ${row.id} 增量链过长`);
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
    // 增量优先：与上一版 diff 小且链未满周期只存 gzip delta；
    // 解析上一版失败退 gzip 全量，不因压缩链问题丢快照。
    let format = "gzip-full";
    let baseVersionId: string | null = null;
    let gz = gzipSync(Buffer.from(JSON.stringify(content ?? []), "utf8"));
    try {
      const records = await tx.query<Row>(
        `SELECT id, format, base_version_id, created_at FROM page_versions
         WHERE page_id=$1 ORDER BY created_at DESC LIMIT 60`,
        [meta.pageId],
      );
      const latest = records[0];
      if (latest) {
        let chainLen = 0;
        let cur: Row | undefined = latest;
        const byId = new Map(records.map((r) => [r.id as string, r]));
        while (cur?.format === "gzip-delta" && chainLen <= VERSION_FULL_EVERY) {
          chainLen += 1;
          cur = cur.base_version_id
            ? byId.get(cur.base_version_id as string)
            : undefined;
        }
        if (chainLen < VERSION_FULL_EVERY - 1) {
          const full = await tx.query<Row>(
            "SELECT * FROM page_versions WHERE id=$1", [latest.id],
          );
          const latestContent = await resolveVersionContent(tx, full[0]);
          const delta = diffBlocks(latestContent, content);
          if (delta) {
            format = "gzip-delta";
            baseVersionId = latest.id as string;
            gz = gzipSync(Buffer.from(JSON.stringify(delta), "utf8"));
          }
        }
      }
    } catch (e) {
      app.log.warn(`版本增量快照失败，退 gzip 全量：${(e as Error).message}`);
      format = "gzip-full";
      baseVersionId = null;
      gz = gzipSync(Buffer.from(JSON.stringify(content ?? []), "utf8"));
    }
    await tx.query(
      `INSERT INTO page_versions(id,page_id,title,chars,content,created_at,
         format,base_version_id,content_gz,attachment_refs)
       VALUES($1,$2,$3,$4,NULL,$5,$6,$7,$8,$9)`,
      [meta.id, meta.pageId, meta.title, chars, meta.createdAt,
        format, baseVersionId, gz, attachmentRefsOf(content)],
    );
    await pruneVersions(tx, meta.pageId);
    return meta;
  }

  /** 保留最近 50 版：删旧版前把依赖它的保留版物化为 gzip 全量。 */
  async function pruneVersions(tx: Db, pageId: string): Promise<void> {
    const records = await tx.query<Row>(
      `SELECT id, format, base_version_id FROM page_versions
       WHERE page_id=$1 ORDER BY created_at DESC`,
      [pageId],
    );
    if (records.length <= 50) return;
    const keep = records.slice(0, 50);
    const drop = records.slice(50);
    const dropIds = new Set(drop.map((r) => r.id as string));
    const byId = new Map(records.map((r) => [r.id as string, r]));
    for (const r of keep) {
      if (r.format !== "gzip-delta") continue;
      let cur: Row | undefined = r;
      let needs = false;
      const seen = new Set<string>();
      while (cur?.format === "gzip-delta" && cur.base_version_id
        && !seen.has(cur.id as string)) {
        seen.add(cur.id as string);
        if (dropIds.has(cur.base_version_id as string)) { needs = true; break; }
        cur = byId.get(cur.base_version_id as string);
      }
      if (!needs) continue;
      const full = await tx.query<Row>(
        "SELECT * FROM page_versions WHERE id=$1", [r.id],
      );
      const content = await resolveVersionContent(tx, full[0]);
      await tx.query(
        `UPDATE page_versions SET format='gzip-full', base_version_id=NULL,
           content_gz=$2 WHERE id=$1`,
        [r.id, gzipSync(Buffer.from(JSON.stringify(content ?? []), "utf8"))],
      );
    }
    await tx.query(
      "DELETE FROM page_versions WHERE id = ANY($1)",
      [drop.map((r) => r.id)],
    );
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
  app.get("/api/health", async () => ({ ok: true, db: db.kind, version: SERVER_VERSION }));
  // 更新检查清单代拉（Web 客户端用）：浏览器直连 github.com 被 CORS 拦，
  // 服务端拉 Release 静态资产 latest.json（照 Ottr，不走 GitHub API 无限流），
  // 内存缓存 10 分钟。UPDATE_MANIFEST_URL 可覆盖（自建镜像/测试）。
  let updateCache: { at: number; body: unknown } | null = null;
  app.get("/api/update/latest", async (_req, reply) => {
    if (updateCache && Date.now() - updateCache.at < 10 * 60_000) {
      return updateCache.body;
    }
    const url =
      process.env.UPDATE_MANIFEST_URL ||
      "https://github.com/huluohu/Migu/releases/latest/download/latest.json";
    try {
      const r = await fetch(url, {
        headers: { "User-Agent": `Migu-Server/${SERVER_VERSION}` },
        signal: AbortSignal.timeout(10_000),
        redirect: "follow",
      });
      if (!r.ok) throw new Error(`upstream ${r.status}`);
      const body: unknown = await r.json();
      updateCache = { at: Date.now(), body };
      return body;
    } catch {
      // 有旧缓存先给旧的（版本号旧一点也比检查全挂好），没有才报错
      if (updateCache) return updateCache.body;
      return reply.code(502).send({ error: "连不上 GitHub，稍后再试" });
    }
  });
  // OpenAPI 文档随服务端发布（公开只读，不含任何用户数据）
  app.get("/api/openapi.json", async () => buildOpenApiSpec(SERVER_VERSION));

  const authLimit = { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } };
  /**
   * 开放注册是否开启（安全默认）：
   * 1) 管理员后台开关（kv registration_open）最优先，改了即生效；
   * 2) 环境变量显式 ALLOW_REGISTRATION=1（或 true）才持续开放，
   *    =0/false 显式关闭；
   * 3) 未显式设置时：仅首个用户可注册（建管理员），之后默认关闭，
   *    后续用户走邀请链接或管理员在后台打开。
   * 首用户引导不受关闭影响（见 register 路由：0 用户时始终放行）。
   */
  async function registrationOpen(dbLike: Db = db): Promise<boolean> {
    const rows = await dbLike.query<Row>(
      "SELECT value FROM kv WHERE key='registration_open'",
    );
    if (rows[0]) return rows[0].value === "true";
    const env = (process.env.ALLOW_REGISTRATION ?? "").trim().toLowerCase();
    if (env === "1" || env === "true") return true;
    if (env === "0" || env === "false") return false;
    const cnt = await dbLike.query<Row>("SELECT COUNT(*)::int AS n FROM users");
    return Number(cnt[0].n) === 0;
  }

  /* ---------- 回收站自动清理 ----------
   * 保留天数：管理员后台设置（kv trash_retention_days）优先，
   * 其次环境变量 TRASH_RETENTION_DAYS，默认 30 天；0 = 关闭自动清理。
   * 清理 = 彻底删除 deleted_at 超期的页面，关联数据（文档/版本/评论/
   * 分享/权限/向量/白板/搜索索引等）由外键 ON DELETE CASCADE 一并清；
   * 内容寻址附件可能被其他页面共用，不随页删除（孤儿附件另行治理）。
   * 启动时清一轮 + 定时清（默认每 6 小时，MIGU_TRASH_CLEANUP_INTERVAL_MS
   * 可覆盖）；管理员改保留天数后立即清一轮。 */
  async function trashRetentionDays(): Promise<number> {
    const rows = await db.query<Row>(
      "SELECT value FROM kv WHERE key='trash_retention_days'",
    );
    const raw = rows[0]
      ? String(rows[0].value)
      : (process.env.TRASH_RETENTION_DAYS ?? "");
    const n = Number(raw);
    if (raw.trim() === "" || !Number.isFinite(n) || n < 0) return 30;
    return Math.floor(n);
  }
  async function purgeExpiredTrash(): Promise<number> {
    const days = await trashRetentionDays();
    if (days <= 0) return 0;
    const cutoff = now() - days * 24 * 3600 * 1000;
    const rows = await db.query<Row>(
      "DELETE FROM pages WHERE deleted_at IS NOT NULL AND deleted_at < $1 RETURNING id, workspace_id",
      [cutoff],
    );
    if (rows.length) {
      app.log.info(
        { purged: rows.length, retentionDays: days },
        "回收站超期页面已自动清理",
      );
      for (const wsId of new Set(rows.map((r) => r.workspace_id as string))) {
        events.broadcast(wsId, { kind: "page" });
      }
    }
    return rows.length;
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
    assertPasswordBytes(password);
    const existing = await db.query<Row>("SELECT id FROM users WHERE email=$1", [email]);
    if (existing[0]) throw new ApiError(409, "email_taken", "该邮箱已注册");
    const passwordHash = await bcrypt.hash(password, 12);
    const user = await db.tx(async (tx) => {
      // 首用户竞态：advisory lock 串行化「数用户→定管理员」，
      // 防并发双注册同成管理员；锁内复检注册开关（第二人不再放行）。
      await tx.query("SELECT pg_advisory_xact_lock(727272001)");
      if (!invite && !(await registrationOpen(tx))) {
        throw new ApiError(403, "registration_closed", "本站已关闭开放注册");
      }
      // 邀请名额原子占用（与建号同事务，占用失败整单回滚不建号）
      if (invite) await claimInviteUse(tx, invite.id as string);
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
      if (invite) {
        if (
          invite.email &&
          (invite.email as string).toLowerCase() !== email.toLowerCase()
        ) {
          throw new ApiError(403, "invite_email_mismatch", "该邀请指定了其他邮箱");
        }
        await tx.query(
          `INSERT INTO workspace_members(workspace_id,user_id,role,created_at)
           VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING`,
          [invite.workspace_id, id, invite.role, t],
        );
      }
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
    const presented = hashToken(refreshToken);
    const rows = await db.query<Row>(
      `SELECT s.*, u.disabled_at FROM sessions s JOIN users u ON u.id=s.user_id
       WHERE s.refresh_token_hash=$1`,
      [presented],
    );
    const s = rows[0];
    if (!s) {
      // 重用检测：出示已轮换掉的旧 refresh = 疑似窃取，整族吊销
      // （含当前有效会话），逼所有设备重新登录。历史表见迁移 011。
      const hist = await db.query<Row>(
        "SELECT family_id FROM refresh_token_history WHERE token_hash=$1",
        [presented],
      );
      if (hist[0]) {
        await db.query("DELETE FROM sessions WHERE family_id=$1", [
          hist[0].family_id,
        ]);
        throw new ApiError(
          401,
          "refresh_reuse",
          "检测到旧登录凭证被重复使用，该登录链已全部吊销，请重新登录",
        );
      }
      throw new ApiError(401, "unauthorized", "登录已过期，请重新登录");
    }
    if (s.disabled_at || Number(s.refresh_expires_at) < now()) {
      throw new ApiError(401, "unauthorized", "登录已过期，请重新登录");
    }
    // 轮换：旧 refresh 立即失效并留档（重用检测），同事务完成
    const accessToken = newToken();
    const nextRefresh = newToken();
    const t = now();
    await db.tx(async (tx) => {
      await tx.query(
        `INSERT INTO refresh_token_history(token_hash,family_id,user_id,rotated_at)
         VALUES($1,$2,$3,$4) ON CONFLICT(token_hash) DO NOTHING`,
        [presented, (s.family_id as string) ?? s.id, s.user_id, t],
      );
      // 条件更新防并发双刷：旧哈希已被换掉则本次失败（另一请求已轮换）
      const upd = await tx.query<Row>(
        `UPDATE sessions SET access_token_hash=$1, refresh_token_hash=$2,
           access_expires_at=$3, refresh_expires_at=$4, last_used_at=$5
         WHERE id=$6 AND refresh_token_hash=$7 RETURNING id`,
        [
          hashToken(accessToken),
          hashToken(nextRefresh),
          t + ACCESS_TTL,
          t + REFRESH_TTL,
          t,
          s.id,
          presented,
        ],
      );
      if (!upd[0]) {
        throw new ApiError(401, "unauthorized", "登录已过期，请重新登录");
      }
    });
    return {
      tokens: { accessToken, refreshToken: nextRefresh, accessExpiresAt: t + ACCESS_TTL },
    };
  });

  /**
   * 改密（安全加固批新增）：校验旧密码 → 更新哈希 → 吊销其他全部会话
   * （含其 refresh 历史对应的族），当前会话保留。API Key 不受影响
   * （Key 单独吊销）；行为变化见 docs/security-review.md。
   */
  app.post("/api/auth/change-password", authLimit, async (req) => {
    const u = me(req);
    const b = body(req);
    const currentPassword = reqStr(b, "currentPassword", 200);
    const newPassword = reqStr(b, "newPassword", 200);
    if (newPassword.length < 8) throw bad("新密码至少 8 位");
    assertPasswordBytes(newPassword);
    const rows = await db.query<Row>(
      "SELECT password_hash FROM users WHERE id=$1",
      [u.id],
    );
    const ok = rows[0]
      ? await bcrypt.compare(currentPassword, rows[0].password_hash as string)
      : false;
    if (!ok) throw new ApiError(401, "bad_credentials", "当前密码不正确");
    const passwordHash = await bcrypt.hash(newPassword, 12);
    const revoked = await db.tx(async (tx) => {
      await tx.query(
        "UPDATE users SET password_hash=$1, updated_at=$2 WHERE id=$3",
        [passwordHash, now(), u.id],
      );
      const gone = await tx.query<Row>(
        "DELETE FROM sessions WHERE user_id=$1 AND id<>$2 RETURNING id",
        [u.id, u.sessionId],
      );
      return gone.length;
    });
    return { ok: true, revokedSessions: revoked };
  });

  app.post("/api/auth/logout", async (req) => {
    await db.query("DELETE FROM sessions WHERE id=$1", [me(req).sessionId]);
    return { ok: true };
  });
  app.get("/api/auth/me", async (req) => {
    // 只回公开字段：sessionId 等内部标识不下发
    const u = me(req);
    return { user: { id: u.id, email: u.email, name: u.name, isAdmin: u.isAdmin } };
  });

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
    await db.tx(async (tx) => {
      const seq = await workspaceSeq(tx, id).catch(() => null);
      if (seq !== null) {
        await tx.query("DELETE FROM search_postings WHERE ws_seq=$1", [seq]);
      }
      await tx.query("DELETE FROM workspaces WHERE id=$1", [id]);
    });
    for (const k of accessCache.keys()) {
      if (k.startsWith(id + "\u0000")) accessCache.delete(k);
    }
    wsSeqCache.delete(id);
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
    // admin 不得降级/改动 owner（POST 带 role 会覆盖现有成员角色）
    const existingRole = await roleOf(users[0].id as string, id);
    if (existingRole === "owner" && myRole !== "owner") throw forbidden();
    await db.query(
      `INSERT INTO workspace_members(workspace_id,user_id,role,created_at)
       VALUES($1,$2,$3,$4)
       ON CONFLICT(workspace_id,user_id) DO UPDATE SET role=EXCLUDED.role`,
      [id, users[0].id, role, now()],
    );
    await bumpAccessVersion(db, id);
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
    // admin 不得降级 owner
    if ((await roleOf(userId, id)) === "owner" && myRole !== "owner") throw forbidden();
    if (role !== "owner") await guardLastOwner(id, userId);
    const rows = await db.query<Row>(
      "UPDATE workspace_members SET role=$1 WHERE workspace_id=$2 AND user_id=$3 RETURNING user_id",
      [role, id, userId],
    );
    if (!rows[0]) throw notFound("成员");
    await bumpAccessVersion(db, id);
    return { ok: true };
  });
  app.delete("/api/workspaces/:id/members/:userId", async (req) => {
    const { id, userId } = req.params as { id: string; userId: string };
    const myRole =
      userId !== me(req).id
        ? await requireRole(req, id, "admin")
        : await requireRole(req, id, "viewer");
    // admin 不得移除 owner（本人退出走 viewer 路径，不受此限）
    if (userId !== me(req).id && (await roleOf(userId, id)) === "owner" && myRole !== "owner") {
      throw forbidden();
    }
    await guardLastOwner(id, userId);
    await db.tx(async (tx) => {
      await tx.query(
        "DELETE FROM workspace_members WHERE workspace_id=$1 AND user_id=$2",
        [id, userId],
      );
      // 清掉其在本工作区的页面显式授权，防日后重新入组时旧授权复活
      await tx.query(
        `DELETE FROM page_permissions WHERE user_id=$1
         AND page_id IN (SELECT id FROM pages WHERE workspace_id=$2)`,
        [userId, id],
      );
      // 其 private 页无人能再看：转 restricted（无授权）保留数据，
      // owner 可经权限接口认领管理（created_by 置空走 owner 认领路径）
      await tx.query(
        `UPDATE pages SET visibility='restricted', created_by=NULL, updated_at=$1
         WHERE workspace_id=$2 AND created_by=$3 AND visibility='private'`,
        [now(), id, userId],
      );
      await bumpAccessVersion(tx, id);
    });
    return { ok: true };
  });

  /* ---------- 页面 ---------- */
  /**
   * 分页参数解析（性能三期 §4.2 全量接口退场）：默认分页
   * limit=1000，响应有界；全量须显式 ?full=1。limit/offset 是
   * SQL 扫描窗口（权限过滤在窗口内做，受限页会让本页返回数
   * 少于 limit），nextOffset 按窗口推进，客户端循环到
   * nextOffset 为 null 即拿全。total 为窗口口径总数（含无权
   * 页，仅作分页终止判断，不泄露具体页面）。
   */
  const parsePageWindow = (
    req: FastifyRequest,
  ): { limit: number | null; offset: number } => {
    const q = (req.query ?? {}) as Row;
    if (q.full === "1" || q.full === "true") return { limit: null, offset: 0 };
    if (q.limit === undefined) {
      const offset = Math.max(0, Math.floor(Number(q.offset ?? 0)) || 0);
      return { limit: 1000, offset };
    }
    const limit = Math.min(5000, Math.max(1, Math.floor(Number(q.limit)) || 0));
    if (!limit) throw bad("limit 不合法");
    const offset = Math.max(0, Math.floor(Number(q.offset ?? 0)) || 0);
    return { limit, offset };
  };
  app.get("/api/workspaces/:id/pages", async (req) => {
    const { id } = req.params as { id: string };
    await requireRole(req, id, "viewer");
    const { limit, offset } = parsePageWindow(req);
    const totalRows = await db.query<Row>(
      "SELECT COUNT(*)::int AS n FROM pages WHERE workspace_id=$1",
      [id],
    );
    const total = Number(totalRows[0].n);
    const rows =
      limit === null
        ? await db.query<Row>(
            "SELECT * FROM pages WHERE workspace_id=$1 ORDER BY sort_order, created_at, id",
            [id],
          )
        : await db.query<Row>(
            `SELECT * FROM pages WHERE workspace_id=$1
             ORDER BY sort_order, created_at, id LIMIT $2 OFFSET $3`,
            [id, limit, offset],
          );
    const acc = await accessMap(me(req).id, id);
    const nextOffset =
      limit !== null && offset + rows.length < total
        ? offset + rows.length
        : null;
    return {
      pages: rows
        .filter((r) => acc.get(r.id as string))
        .map((r) => mapPage({ ...r, access: acc.get(r.id as string) })),
      total,
      limit,
      offset,
      nextOffset,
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
    await bumpAccessVersion(tx, input.workspaceId);
    return mapPage(page);
  }

  app.post("/api/workspaces/:id/pages", async (req, reply) => {
    const { id } = req.params as { id: string };
    await requireRole(req, id, "member");
    const b = body(req);
    const parentId = optStr(b, "parentId", 100) ?? null;
    const title = (optStr(b, "title", 1000) ?? "") as string;
    const kind = (b.kind as string) ?? "page";
    if (kind !== "page" && kind !== "database" && kind !== "skill" && kind !== "pdf" && kind !== "whiteboard") {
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
        // 幂等回已有页仅限本工作区且本人有权看；否则一律 404，
        // 不泄露他人/他工作区页面是否存在及其标题。
        if (
          existing[0].workspace_id !== id ||
          !(await pageAccessById(me(req).id, clientId))
        ) {
          throw notFound("页面");
        }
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
    fireWebhook(id, "page.created", {
      pageId: page.id, title: page.title, kind: page.kind,
      parentId: page.parentId, actorId: me(req).id,
    });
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
    if (sourceUrl !== undefined) {
      if (sourceUrl && !validSourceUrl(sourceUrl)) {
        throw bad("来源链接只支持 http/https");
      }
      push("source_url", sourceUrl ? validSourceUrl(sourceUrl) : null);
    }
    const snapshotAttachmentId = optStr(b, "snapshotAttachmentId", 100);
    if (snapshotAttachmentId !== undefined) {
      // 附件必须属本工作区，防把他工作区附件挂到自己页面上再经快照接口读出
      if (snapshotAttachmentId) {
        const att = await db.query<Row>(
          "SELECT id FROM attachments WHERE id=$1 AND workspace_id=$2",
          [snapshotAttachmentId, page.workspace_id],
        );
        if (!att[0]) throw notFound("附件");
      }
      push("snapshot_attachment_id", snapshotAttachmentId);
    }
    const pdfAttachmentId = optStr(b, "pdfAttachmentId", 200);
    if (pdfAttachmentId !== undefined) {
      if (pdfAttachmentId) {
        const att = await db.query<Row>(
          "SELECT id FROM attachments WHERE id=$1 AND workspace_id=$2",
          [pdfAttachmentId, page.workspace_id],
        );
        if (!att[0]) throw notFound("附件");
      }
      push("pdf_attachment_id", pdfAttachmentId);
    }
    if (b.pdfPageCount !== undefined) {
      if (b.pdfPageCount !== null && (typeof b.pdfPageCount !== "number" || b.pdfPageCount < 0)) {
        throw bad("pdfPageCount 不合法");
      }
      push("pdf_page_count", b.pdfPageCount);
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
    let updated: Row = page;
    await db.tx(async (tx) => {
      const rows = await tx.query<Row>(
        `UPDATE pages SET ${sets.join(",")}, updated_at=$${params.length - 1}
         WHERE id=$${params.length} RETURNING *`,
        params,
      );
      updated = rows[0];
      // 标题/图标/删除状态变化同步搜索索引
      await reindexPage(tx, rows[0], await docContent(tx, id));
      await bumpAccessVersion(tx, page.workspace_id as string);
    });
    emit(req, page.workspace_id as string, "page", id);
    // 软删（deletedAt 由空变时间戳）算 page.deleted；恢复/其余修改算 page.updated
    const softDeleted =
      typeof b.deletedAt === "number" &&
      (page.deleted_at === null || page.deleted_at === undefined);
    fireWebhook(
      page.workspace_id as string,
      softDeleted ? "page.deleted" : "page.updated",
      {
        pageId: id, title: updated.title, kind: updated.kind,
        actorId: me(req).id,
        ...(b.deletedAt === null && page.deleted_at ? { restored: true } : {}),
      },
    );
    return { ok: true };
  });

  app.delete("/api/pages/:id", async (req) => {
    const { id } = req.params as { id: string };
    const page = await requirePageRole(req, id, "member");
    await db.tx(async (tx) => {
      // postings 无 FK 级联：硬删前按旧记录词条逐条摘除
      await reindexPage(
        tx,
        { ...page, deleted_at: now() },
        [],
      );
      await tx.query("DELETE FROM pages WHERE id=$1", [id]);
      await bumpAccessVersion(tx, page.workspace_id as string);
    });
    emit(req, page.workspace_id as string, "page", id);
    fireWebhook(page.workspace_id as string, "page.deleted", {
      pageId: id, title: page.title, kind: page.kind, actorId: me(req).id,
    });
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
    // PUT doc 高频（自动保存）照发 page.updated，订阅方自行节流
    fireWebhook(page.workspace_id as string, "page.updated", {
      pageId: id, title: page.title, kind: page.kind,
      actorId: me(req).id, doc: true,
    });
    return { ok: true, updatedAt: t };
  });

  /**
   * 块级增量保存（性能优化二期 §1.1 期 B）：只传变更块。
   * 基线一致按 order 组装；基线已变（并发/离线）无 deletes 时合并
   * 应用不丢并发块，有 deletes 回 409 由客户端退整页保存。
   * 索引/双链/快照仍按合并后全文维护（语义与整页保存一致）。
   */
  app.patch("/api/pages/:id/doc/blocks", async (req) => {
    const { id } = req.params as { id: string };
    const page = await requirePageRole(req, id, "member");
    const delta = parseDelta(body(req).delta);
    if (!delta) throw bad("delta 格式不正确");
    const upserts = await extractDataUrls(
      page.workspace_id as string, me(req).id, delta.upserts,
    ) as unknown[];
    const t = now();
    const applied = await db.tx(async (tx) => {
      const rows = await tx.query<Row>(
        "SELECT content, updated_at FROM page_docs WHERE page_id=$1 FOR UPDATE",
        [id],
      );
      if (!rows[0]) return null;
      const baseMatches = Number(rows[0].updated_at) === delta.baseUpdatedAt;
      const content = applyBlockDelta(
        asJson(rows[0].content, []),
        { ...delta, upserts },
        baseMatches,
      );
      if (!content) return null;
      await tx.query(
        `UPDATE page_docs SET content=$2::jsonb, updated_at=$3 WHERE page_id=$1`,
        [id, JSON.stringify(content), t],
      );
      await tx.query("UPDATE pages SET updated_at=$1 WHERE id=$2", [t, id]);
      await refreshLinks(tx, id, content);
      await reindexPage(tx, { ...page, updated_at: t }, content);
      await maybeSnapshot(tx, page, content);
      return content;
    });
    if (!applied) {
      throw new ApiError(409, "delta_conflict", "文档已被其他端修改，请整页保存");
    }
    fireWebhook(page.workspace_id as string, "page.updated", {
      pageId: id, title: page.title, kind: page.kind,
      actorId: me(req).id, doc: true,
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
  /**
   * 工作区搜索（REST 与 MCP 共用）：命中按页面级权限过滤。
   * v2 路径：只取查询词条的打包 postings 解包聚合（拼音走 bigram
   * 候选词条，不再全工作区扫描 search_pages）；候选按预分截断后
   * 分两段取记录——先轻字段（标题/拼音）做权限过滤与标题加分，
   * 再只给前列候选取 body_text 算正文加分与摘要。
   * 候选截断上限见 CANDIDATE_CAP：短语命中页的 bigram 分本就靠前，
   * 截断不影响正常 top-limit 结果；极端同分并列时与全量排序可能差序。
   */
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
    const wsSeq = await workspaceSeq(db, id);
    const termScores = new Map<number, number>(); // seq → term 分（计入最终分）
    const preScores = new Map<number, number>(); // seq → 预排序分（含拼音近似分）
    const addPostings = (
      rows: Row[],
      into: Map<number, number>,
      alsoPre: boolean,
    ) => {
      for (const r of rows) {
        const shard = Number(r.shard);
        for (const [seq, score] of decodePostings(shard, r.postings as Uint8Array)) {
          into.set(seq, (into.get(seq) ?? 0) + score);
          if (alsoPre) preScores.set(seq, (preScores.get(seq) ?? 0) + score);
        }
      }
    };
    if (parsed.terms.length) {
      const byTerm = await fetchPostings(wsSeq, parsed.terms);
      for (const entries of byTerm.values()) {
        for (const [seq, score] of entries) {
          termScores.set(seq, (termScores.get(seq) ?? 0) + score);
          preScores.set(seq, (preScores.get(seq) ?? 0) + score);
        }
      }
    }
    for (const prefix of parsed.prefixTerms) {
      // LIKE 前缀走 text_pattern_ops 索引（与 collation 无关）；
      // JS 侧再验 startsWith 保精确
      const like = prefix.replace(/[%_\\]/g, "\\$&") + "%";
      const rows = await db.query<Row>(
        `SELECT term, shard, postings FROM search_postings
         WHERE ws_seq=$1 AND term LIKE $2 ESCAPE '\\' AND term <> $3`,
        [wsSeq, like, prefix],
      );
      addPostings(
        rows.filter((r) => (r.term as string).startsWith(prefix)),
        termScores,
        true,
      );
    }
    if (parsed.pinyin) {
      const pyTerms = pinyinQueryTerms(parsed.pinyin);
      if (pyTerms.length) {
        const byTerm = await fetchPostings(wsSeq, pyTerms);
        // 子串命中要求查询全部 bigram 都在（字段并集索引，靠记录字段复核）
        const matched = new Map<number, number>();
        const approx = new Map<number, number>();
        for (const entries of byTerm.values()) {
          for (const [seq, score] of entries) {
            matched.set(seq, (matched.get(seq) ?? 0) + 1);
            approx.set(seq, Math.max(approx.get(seq) ?? 0, score));
          }
        }
        for (const [seq, n] of matched) {
          if (n >= pyTerms.length) {
            preScores.set(seq, (preScores.get(seq) ?? 0) + (approx.get(seq) ?? 0));
          }
        }
      }
    }
    if (!preScores.size) return [];

    const CANDIDATE_CAP = Math.max(limit * 20, 400);
    const candidateSeqs = [...preScores.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, CANDIDATE_CAP)
      .map(([seq]) => seq);
    const light = await db.query<Row>(
      `SELECT seq, page_id, title, icon, title_pinyin, title_initials,
              body_initials
       FROM search_pages WHERE workspace_id=$1 AND seq = ANY($2)`,
      [id, candidateSeqs],
    );
    const acc = await accessMap(userId, id);
    interface Cand {
      seq: number;
      rec: SearchRecord;
      score: number; // term 分 + 标题/拼音加分（正文短语加分待第二段）
    }
    const cands: Cand[] = [];
    for (const r of light) {
      if (!acc.get(r.page_id as string)) continue;
      const seq = Number(r.seq);
      const rec: SearchRecord = {
        pageId: r.page_id as string,
        title: r.title as string,
        icon: (r.icon as string | null) ?? null,
        bodyText: "",
        titlePinyin: r.title_pinyin as string,
        titleInitials: r.title_initials as string,
        bodyInitials: r.body_initials as string,
      };
      // bonusScore 在 bodyText 为空时只算标题短语 + 拼音部分
      const score = (termScores.get(seq) ?? 0) + bonusScore(rec, parsed);
      if (score <= 0) continue;
      cands.push({ seq, rec, score });
    }
    cands.sort((a, b) => b.score - a.score);
    const finalists = cands.slice(0, Math.max(limit * 4, 100));
    if (!finalists.length) return [];
    const bodies = await db.query<Row>(
      `SELECT seq, body_text FROM search_pages
       WHERE workspace_id=$1 AND seq = ANY($2)`,
      [id, finalists.map((c) => c.seq)],
    );
    const bodyOf = new Map(
      bodies.map((r) => [Number(r.seq), r.body_text as string]),
    );
    const hits: SearchHit[] = [];
    for (const c of finalists) {
      c.rec.bodyText = bodyOf.get(c.seq) ?? "";
      // 正文短语加分（bonusScore 全量重算，避免与第一段重复计标题/拼音）
      const score = (termScores.get(c.seq) ?? 0) + bonusScore(c.rec, parsed);
      if (score <= 0) continue;
      const { snippet, highlights } = makeSnippet(c.rec.bodyText, parsed);
      hits.push({
        pageId: c.rec.pageId,
        title: c.rec.title,
        icon: c.rec.icon,
        score,
        snippet,
        highlights,
        titleHighlights: titleHighlights(c.rec.title, parsed),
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
    const dbPage = await requirePageRole(req, id, "viewer");
    const defs = await db.query<Row>("SELECT def FROM databases WHERE page_id=$1", [id]);
    if (!defs[0]) return { database: null as DatabaseData | null };
    const { limit, offset } = parsePageWindow(req);
    const totalRows = await db.query<Row>(
      `SELECT COUNT(*)::int AS n FROM row_values rv
       JOIN pages p ON p.id = rv.row_page_id
       WHERE rv.database_id=$1 AND p.deleted_at IS NULL`,
      [id],
    );
    const total = Number(totalRows[0].n);
    const baseSql = `SELECT p.*, rv.values AS row_values, rv.sort_order AS row_sort
       FROM row_values rv JOIN pages p ON p.id = rv.row_page_id
       WHERE rv.database_id=$1 AND p.deleted_at IS NULL
       ORDER BY rv.sort_order, p.created_at, p.id`;
    const rows =
      limit === null
        ? await db.query<Row>(baseSql, [id])
        : await db.query<Row>(baseSql + " LIMIT $2 OFFSET $3", [
            id,
            limit,
            offset,
          ]);
    const acc = await accessMap(me(req).id, dbPage.workspace_id as string);
    const database: DatabaseData = {
      def: asJson<DatabaseDef>(defs[0].def, defaultDatabaseDef(id)),
      rows: rows.filter((r) => acc.get(r.id as string)).map((r) => ({
        page: mapPage(r),
        values: asJson<Record<string, CellValue>>(r.row_values, {}),
        sortOrder: Number(r.row_sort),
      })),
    };
    const nextOffset =
      limit !== null && offset + rows.length < total
        ? offset + rows.length
        : null;
    return { database, total, limit, offset, nextOffset };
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
      if (existing[0]) {
        // 同上：仅本数据库的行且本人有权看才幂等回页，否则 404 不漏标题
        if (
          existing[0].database_id !== id ||
          !(await pageAccessById(me(req).id, clientId))
        ) {
          throw notFound("页面");
        }
        return reply.code(200).send({ page: mapPage(existing[0]) });
      }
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
    fireWebhook(dbPage.workspace_id as string, "database.row_changed", {
      databaseId: id, rowPageId: page.id, title: page.title,
      values: {}, created: true, actorId: me(req).id,
    });
    void runAutomationRules({
      workspaceId: dbPage.workspace_id as string,
      databaseId: id,
      rowPageId: page.id,
      rowTitle: page.title,
      oldValues: {},
      newValues: {},
    });
    return reply.code(201).send({ page });
  });
  app.put("/api/rows/:id/values", async (req) => {
    const { id } = req.params as { id: string };
    const rowPage = await requirePageRole(req, id, "member");
    const values = body(req).values;
    if (!values || typeof values !== "object" || Array.isArray(values)) {
      throw bad("values 不合法");
    }
    // 自动化触发需变更前旧值（判定「由非 toValue 变为 toValue」）
    const before = await db.query<Row>(
      "SELECT values FROM row_values WHERE row_page_id=$1",
      [id],
    );
    const oldValues = before[0]
      ? asJson<Record<string, unknown>>(before[0].values, {})
      : {};
    const rows = await db.query<Row>(
      "UPDATE row_values SET values=$1::jsonb, updated_at=$2 WHERE row_page_id=$3 RETURNING row_page_id",
      [JSON.stringify(values), now(), id],
    );
    if (!rows[0]) throw notFound("行");
    emit(req, rowPage.workspace_id as string, "database", rowPage.database_id as string);
    fireWebhook(rowPage.workspace_id as string, "database.row_changed", {
      databaseId: rowPage.database_id, rowPageId: id, title: rowPage.title,
      values, oldValues, actorId: me(req).id,
    });
    void runAutomationRules({
      workspaceId: rowPage.workspace_id as string,
      databaseId: rowPage.database_id as string,
      rowPageId: id,
      rowTitle: rowPage.title as string,
      oldValues,
      newValues: values as Record<string, unknown>,
    });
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
      content: await resolveVersionContent(db, r),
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

  // 附件上传：原始二进制体（图片/PDF/快照 HTML/任意文件），内容寻址去重。
  // 用 "*" 兜底：此前白名单漏了 application/pdf 与 text/html，
  // 联机导入 PDF、上传快照文件会 415。JSON/表单等精确 parser 仍优先。
  app.addContentTypeParser(
    "*",
    { parseAs: "buffer", bodyLimit: 20 * 1024 * 1024 },
    (_req, payload, done) => done(null, payload),
  );
  /* ---------- PDF 批注（P3b）：权限与页面一致，能看可读、能编辑可写 ---------- */
  const ANN_COLORS = new Set(["yellow", "green", "blue", "pink"]);
  function mapAnnotation(r: Row): PdfAnnotation {
    return {
      id: r.id as string,
      pageId: r.page_id as string,
      pdfPage: Number(r.pdf_page),
      color: r.color as PdfAnnotation["color"],
      quote: r.quote as string,
      note: r.note as string,
      rects: asJson(r.rects, []),
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
    };
  }
  app.get("/api/pages/:id/annotations", async (req) => {
    const { id } = req.params as { id: string };
    await requirePageRole(req, id, "viewer");
    const rows = await db.query<Row>(
      "SELECT * FROM pdf_annotations WHERE page_id=$1 ORDER BY pdf_page, created_at",
      [id],
    );
    return { annotations: rows.map(mapAnnotation) };
  });
  app.post("/api/pages/:id/annotations", async (req, reply) => {
    const { id } = req.params as { id: string };
    const page = await requirePageRole(req, id, "member");
    const b = body(req);
    const pdfPage = Number(b.pdfPage);
    if (!Number.isInteger(pdfPage) || pdfPage < 1 || pdfPage > 100000) throw bad("pdfPage 不合法");
    const color = typeof b.color === "string" && ANN_COLORS.has(b.color) ? b.color : "yellow";
    const quote = (optStr(b, "quote", 20000) ?? "") as string;
    const note = (optStr(b, "note", 20000) ?? "") as string;
    const rects = Array.isArray(b.rects) ? b.rects.slice(0, 200) : [];
    for (const r of rects) {
      const o = r as Record<string, unknown>;
      if (!o || ["x", "y", "w", "h"].some((k) => typeof o[k] !== "number" || !Number.isFinite(o[k] as number))) {
        throw bad("rects 不合法");
      }
    }
    const annId = optStr(b, "id", 100) ?? randomUUID();
    const t = now();
    const rows = await db.query<Row>(
      `INSERT INTO pdf_annotations(id,page_id,pdf_page,color,quote,note,rects,created_by,created_at,updated_at)
       VALUES($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9,$9)
       ON CONFLICT(id) DO UPDATE SET color=EXCLUDED.color, note=EXCLUDED.note, updated_at=EXCLUDED.updated_at
       WHERE pdf_annotations.page_id=EXCLUDED.page_id
       RETURNING *`,
      [annId, id, pdfPage, color, quote, note, JSON.stringify(rects), me(req).id, t],
    );
    // id 已属其他页面（守卫拦截、无行返回）：不串页改他人批注
    if (!rows[0]) throw new ApiError(409, "conflict", "批注 id 已被其他页面占用");
    emit(req, page.workspace_id as string, "page", id);
    return reply.code(201).send({ annotation: mapAnnotation(rows[0]) });
  });
  app.patch("/api/pages/:id/annotations/:annId", async (req) => {
    const { id, annId } = req.params as { id: string; annId: string };
    const page = await requirePageRole(req, id, "member");
    const b = body(req);
    const sets: string[] = [];
    const params: unknown[] = [];
    if (typeof b.color === "string" && ANN_COLORS.has(b.color)) {
      params.push(b.color); sets.push(`color=$${params.length}`);
    }
    const note = optStr(b, "note", 20000);
    if (note !== undefined && note !== null) {
      params.push(note); sets.push(`note=$${params.length}`);
    }
    if (!sets.length) return { ok: true };
    params.push(now(), annId, id);
    await db.query(
      `UPDATE pdf_annotations SET ${sets.join(",")}, updated_at=$${params.length - 2}
       WHERE id=$${params.length - 1} AND page_id=$${params.length}`,
      params,
    );
    emit(req, page.workspace_id as string, "page", id);
    return { ok: true };
  });
  app.delete("/api/pages/:id/annotations/:annId", async (req) => {
    const { id, annId } = req.params as { id: string; annId: string };
    const page = await requirePageRole(req, id, "member");
    await db.query("DELETE FROM pdf_annotations WHERE id=$1 AND page_id=$2", [annId, id]);
    emit(req, page.workspace_id as string, "page", id);
    return { ok: true };
  });

  /* ---------- 白板画布（P3c）：元素增量 upsert，权限与页面一致 ---------- */
  const BOARD_TYPES = new Set(["text","page","rect","ellipse","diamond","connector","freehand","image"]);
  function mapBoardElement(r: Row): BoardElement {
    const props = asJson(r.props, {}) as Record<string, unknown>;
    return {
      id: r.id as string, pageId: r.page_id as string,
      type: r.type as BoardElement["type"],
      x: Number(r.x), y: Number(r.y), w: Number(r.w), h: Number(r.h), z: Number(r.z),
      ...(props as Partial<BoardElement>),
      createdAt: Number(r.created_at), updatedAt: Number(r.updated_at),
    };
  }
  app.get("/api/pages/:id/board", async (req) => {
    const { id } = req.params as { id: string };
    await requirePageRole(req, id, "viewer");
    const q = req.query as Record<string, string>;
    const limit = Math.min(Math.max(parseInt(q.limit ?? "0", 10) || 0, 0), 5000);
    const offset = Math.max(parseInt(q.offset ?? "0", 10) || 0, 0);
    const rows = limit
      ? await db.query<Row>("SELECT * FROM board_elements WHERE page_id=$1 ORDER BY z, created_at LIMIT $2 OFFSET $3", [id, limit, offset])
      : await db.query<Row>("SELECT * FROM board_elements WHERE page_id=$1 ORDER BY z, created_at", [id]);
    return { elements: rows.map(mapBoardElement) };
  });
  app.put("/api/pages/:id/board/elements", async (req) => {
    const { id } = req.params as { id: string };
    const page = await requirePageRole(req, id, "member");
    const b = body(req);
    const els = Array.isArray(b.elements) ? b.elements.slice(0, 2000) : [];
    const t = now();
    await db.tx(async (tx) => {
      for (const raw of els) {
        const e = raw as Record<string, unknown>;
        const elId = typeof e.id === "string" && e.id.length <= 100 ? e.id : null;
        const type = typeof e.type === "string" && BOARD_TYPES.has(e.type) ? e.type : null;
        if (!elId || !type) throw bad("白板元素不合法");
        const num = (k: string) => {
          const v = Number(e[k]);
          if (!Number.isFinite(v) || Math.abs(v) > 1e7) throw bad("白板元素坐标不合法");
          return v;
        };
        const props: Record<string, unknown> = {};
        for (const k of ["text","pageRefId","fromId","toId","color","fill","src"]) {
          if (typeof e[k] === "string") props[k] = (e[k] as string).slice(0, k === "src" ? 2_000_000 : 20000);
        }
        if (Array.isArray(e.points)) {
          props.points = e.points.slice(0, 5000).filter(
            (pt) => Array.isArray(pt) && pt.length === 2 && pt.every((n) => typeof n === "number" && Number.isFinite(n)),
          );
        }
        await tx.query(
          `INSERT INTO board_elements(id,page_id,type,x,y,w,h,z,props,created_at,updated_at)
           VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,$11)
           ON CONFLICT(id) DO UPDATE SET type=EXCLUDED.type,x=EXCLUDED.x,y=EXCLUDED.y,
             w=EXCLUDED.w,h=EXCLUDED.h,z=EXCLUDED.z,props=EXCLUDED.props,updated_at=EXCLUDED.updated_at
           WHERE board_elements.page_id=EXCLUDED.page_id`,
          [elId, id, type, num("x"), num("y"), num("w"), num("h"), num("z"),
           JSON.stringify(props), Number(e.createdAt) || t, t],
        );
      }
    });
    emit(req, page.workspace_id as string, "board", id);
    return { ok: true, count: els.length };
  });
  app.delete("/api/pages/:id/board/elements", async (req) => {
    const { id } = req.params as { id: string };
    const page = await requirePageRole(req, id, "member");
    const b = body(req);
    const ids = (Array.isArray(b.ids) ? b.ids : []).filter((v) => typeof v === "string").slice(0, 2000);
    if (ids.length) {
      await db.query("DELETE FROM board_elements WHERE page_id=$1 AND id = ANY($2)", [id, ids]);
    }
    emit(req, page.workspace_id as string, "board", id);
    return { ok: true };
  });

  /**
   * 附件页面引用权限门（安全加固批）：附件被页面引用时（快照/PDF/封面/
   * 正文内嵌 URL/白板元素），Bearer 直读与铸造签名 URL 都要求对至少
   * 一个引用页有查看权——private/restricted 页的附件不再是「同工作区
   * 成员凭 id 就能读」。未被引用的附件（刚上传未挂页）仅上传者与
   * 工作区 admin/owner 可读。已铸造的签名 URL 仍是能力凭证（文档
   * <img> 靠它加载、公开分享页图片亦然），泄露即能读，见残余风险。
   */
  async function canReadAttachment(userId: string, att: Row): Promise<boolean> {
    const workspaceId = att.workspace_id as string;
    const role = await roleOf(userId, workspaceId);
    if (!role) return false;
    const attId = att.id as string;
    const like = `%${attId.replace(/[%_\\]/g, "\\$&")}%`;
    const refs = await db.query<Row>(
      `SELECT id FROM pages WHERE workspace_id=$1
         AND (snapshot_attachment_id=$2 OR pdf_attachment_id=$2 OR cover=$3)
       UNION
       SELECT p.id FROM pages p JOIN page_docs d ON d.page_id=p.id
        WHERE p.workspace_id=$1 AND d.content::text LIKE $4
       UNION
       SELECT b.page_id AS id FROM board_elements b
         JOIN pages p ON p.id=b.page_id
        WHERE p.workspace_id=$1 AND b.props::text LIKE $4`,
      [workspaceId, attId, `attachment:${attId}`, like],
    );
    if (!refs.length) {
      return att.created_by === userId || role === "admin" || role === "owner";
    }
    const acc = await accessMap(userId, workspaceId);
    return refs.some((r) => acc.get(r.id as string));
  }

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
    const rows = await db.query<Row>("SELECT * FROM attachments WHERE id=$1", [id]);
    if (!rows[0]) throw notFound("附件");
    await requireRole(req, rows[0].workspace_id as string, "viewer");
    if (!(await canReadAttachment(me(req).id, rows[0]))) throw forbidden();
    // 现签：s3 私有桶预签名短时 URL / 公开直链 / external 原样 /
    // local 既有签名 URL。权限判定在签发前，模型不变。
    const url = await attachmentReadUrl(rows[0]);
    if (!url) {
      throw new ApiError(
        503, "attachment_backend_unavailable",
        "附件在 S3 后端但服务端未配置 S3，无法签发读取链接",
      );
    }
    return { url, backend: backendOf(rows[0]) };
  });
  app.get("/api/attachments/:id", async (req, reply) => {
    const { id } = req.params as { id: string };
    const rows = await db.query<Row>("SELECT * FROM attachments WHERE id=$1", [id]);
    if (!rows[0]) throw notFound("附件");
    const att = rows[0];
    // 鉴权：签名 URL（<img> 用）或 Bearer + 页面引用权限门
    const t = ((req.query as Row)?.t as string) ?? "";
    const signed = t ? await verifyAttachmentSig(id, t) : false;
    let bearer = false;
    if (!signed) {
      const auth = req.headers.authorization ?? "";
      const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
      const user = token.startsWith("mgk_")
        ? await verifyApiKey(token)
        : await verifyAccessToken(token);
      if (!user) throw new ApiError(401, "unauthorized", "请先登录");
      // API Key 限定工作区时不越界（与 requireRole 同口径）
      if (user.apiKey?.workspaceId && user.apiKey.workspaceId !== att.workspace_id) {
        throw forbidden();
      }
      if (!(await canReadAttachment(user.id, att))) throw forbidden();
      bearer = true;
    }
    // s3/external 且非 Bearer 直读：302 到现签的预签名/直链/外链，
    // 字节不经服务端（CDN/桶直出）；Bearer 直读（PDF/导出取字节）
    // 由服务端代理读回，免桶 CORS 配置且行为与本地一致。
    if (!bearer && backendOf(att) !== "local") {
      const url = await attachmentReadUrl(att);
      if (url) {
        return reply
          .code(302)
          .header("location", url)
          .header("cache-control", "private, max-age=300")
          .send();
      }
      // 配置已撤：落到下方读本地副本，没有副本再报后端不可用
    }
    const bytes = await readAttachmentBytes(att);
    if (!bytes) {
      if (backendOf(att) === "s3" && !s3) {
        throw new ApiError(
          503, "attachment_backend_unavailable",
          "附件在 S3 后端但服务端未配置 S3，且无本地副本",
        );
      }
      throw notFound("附件文件");
    }
    // MIME 由上传请求头决定、不可信：规范化后仅白名单（图片/音视频/PDF）内联，
    // 其余（含 svg/html/大小写变体）一律下载处置 + 沙箱 CSP，防存储型 XSS。
    const mime = normalizeMime(att.mime);
    const inline = INLINE_MIMES.has(mime);
    const out = reply
      .header("content-type", inline ? mime : "application/octet-stream")
      .header("cache-control", "private, max-age=86400")
      .header("x-content-type-options", "nosniff");
    if (!inline) {
      out
        .header("content-security-policy", "sandbox")
        .header("content-disposition", "attachment");
    } else if (mime === "application/pdf") {
      out.header("content-security-policy", "sandbox");
    }
    return out.send(bytes);
  });

  /* ---------- 存储管理（性能专项第2段C） ----------
   * 分类占用为逻辑字节（内容 JSON/文本的 octet_length、附件 size），
   * 与 pg_total_relation_size 的物理占用（含索引/TOAST/死元组）分开报：
   * 前者回答「哪类数据占了多少」，后者回答「库文件多大」。
   * 清理与设置限工作区 admin/owner，API Key 不可调用（破坏性操作）。
   * 回收站保留沿用既有机制（实例级 trashRetentionDays，默认 30 天、
   * 管理员后台可调，见上文 purgeExpiredTrash），存储面板只展示当前值，
   * 不再设第二套开关；本节设置只有剪藏快照保留（默认关，开启当下
   * 立即清一轮并回报，之后启动 + 每日一轮）。
   * 孤儿附件默认 24 小时宽限：上传与引用落库之间有窗口，刚上传
   * 未引用的附件不能当孤儿删；面板一键清理经用户确认可传 0。 */
  interface StorageSettings {
    snapshotRetentionDays: number | null;
  }
  async function storageSettings(workspaceId: string): Promise<StorageSettings> {
    const rows = await db.query<Row>(
      "SELECT value FROM kv WHERE key=$1",
      [`storage_settings:${workspaceId}`],
    );
    const raw = rows[0] ? asJson<Partial<StorageSettings>>(rows[0].value, {}) : {};
    const days = (v: unknown) =>
      typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.floor(v) : null;
    return { snapshotRetentionDays: days(raw.snapshotRetentionDays) };
  }
  async function saveStorageSettings(
    workspaceId: string,
    settings: StorageSettings,
  ): Promise<void> {
    await db.query(
      `INSERT INTO kv(key, value) VALUES($1, $2)
       ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value`,
      [`storage_settings:${workspaceId}`, JSON.stringify(settings)],
    );
  }
  function requireStorageAdmin(req: FastifyRequest, workspaceId: string) {
    if (me(req).apiKey) throw forbidden();
    return requireRole(req, workspaceId, "admin");
  }

  /** 本工作区被引用的附件 id 全集：页面字段直引 + 正文/版本/模板/白板/
   * 行值/评论/数据库定义里出现的 attachment:<id> 与 /api/attachments/<id>。
   * 回收站页面同样算引用（恢复后还要用），彻底删除后才变孤儿。 */
  async function referencedAttachmentIds(workspaceId: string): Promise<Set<string>> {
    const ids = new Set<string>();
    const direct = await db.query<Row>(
      `SELECT cover, snapshot_attachment_id, pdf_attachment_id
       FROM pages WHERE workspace_id=$1`,
      [workspaceId],
    );
    for (const r of direct) {
      const cover = r.cover as string | null;
      if (cover?.startsWith("attachment:")) ids.add(cover.slice("attachment:".length));
      if (r.snapshot_attachment_id) ids.add(r.snapshot_attachment_id as string);
      if (r.pdf_attachment_id) ids.add(r.pdf_attachment_id as string);
    }
    // 压缩版本的附件引用落库时已提取，免解压扫描
    const versionRefs = await db.query<Row>(
      `SELECT DISTINCT unnest(v.attachment_refs) AS id FROM page_versions v
       JOIN pages p ON p.id=v.page_id
       WHERE p.workspace_id=$1 AND v.attachment_refs IS NOT NULL`,
      [workspaceId],
    );
    for (const r of versionRefs) ids.add(r.id as string);
    const pattern = "(?:/api/attachments/|attachment:)([0-9a-fA-F-]{36})";
    const sources = [
      `SELECT d.content::text AS t FROM page_docs d
       JOIN pages p ON p.id=d.page_id WHERE p.workspace_id=$1`,
      `SELECT v.content::text AS t FROM page_versions v
       JOIN pages p ON p.id=v.page_id WHERE p.workspace_id=$1`,
      `SELECT content::text AS t FROM templates WHERE workspace_id=$1`,
      `SELECT be.props::text AS t FROM board_elements be
       JOIN pages p ON p.id=be.page_id WHERE p.workspace_id=$1`,
      `SELECT rv.values::text AS t FROM row_values rv
       JOIN pages p ON p.id=rv.row_page_id WHERE p.workspace_id=$1`,
      `SELECT c.body AS t FROM comments c
       JOIN pages p ON p.id=c.page_id WHERE p.workspace_id=$1`,
      `SELECT db.def::text AS t FROM databases db
       JOIN pages p ON p.id=db.page_id WHERE p.workspace_id=$1`,
    ];
    for (const src of sources) {
      const rows = await db.query<Row>(
        `SELECT DISTINCT (regexp_matches(t, $2, 'g'))[1] AS id FROM (${src}) s`,
        [workspaceId, pattern],
      );
      for (const r of rows) ids.add(r.id as string);
    }
    return ids;
  }

  interface AttachmentInventory {
    total: { count: number; bytes: number };
    snapshots: { count: number; bytes: number };
    referenced: { count: number; bytes: number };
    orphans: { count: number; bytes: number; oldestAt: number | null };
    orphanRows: {
      id: string; sha256: string; size: number; createdAt: number;
      backend: AttachmentBackend; objectKey: string | null;
    }[];
    /** 按后端分布（图床一期存储面板）：local/s3/external + 待同步。 */
    backends: Record<AttachmentBackend, { count: number; bytes: number }>;
    pending: { count: number; bytes: number };
  }
  async function attachmentInventory(workspaceId: string): Promise<AttachmentInventory> {
    const [rows, referenced, snapRows] = await Promise.all([
      db.query<Row>(
        `SELECT id, sha256, size, created_at, backend, object_key, sync_state
         FROM attachments WHERE workspace_id=$1`,
        [workspaceId],
      ),
      referencedAttachmentIds(workspaceId),
      db.query<Row>(
        `SELECT DISTINCT snapshot_attachment_id AS id FROM pages
         WHERE workspace_id=$1 AND snapshot_attachment_id IS NOT NULL`,
        [workspaceId],
      ),
    ]);
    const snapshotIds = new Set(snapRows.map((r) => r.id as string));
    const inv: AttachmentInventory = {
      total: { count: 0, bytes: 0 },
      snapshots: { count: 0, bytes: 0 },
      referenced: { count: 0, bytes: 0 },
      orphans: { count: 0, bytes: 0, oldestAt: null },
      orphanRows: [],
      backends: {
        local: { count: 0, bytes: 0 },
        s3: { count: 0, bytes: 0 },
        external: { count: 0, bytes: 0 },
      },
      pending: { count: 0, bytes: 0 },
    };
    for (const r of rows) {
      const size = Number(r.size);
      inv.total.count += 1;
      inv.total.bytes += size;
      const backend = backendOf(r);
      inv.backends[backend].count += 1;
      inv.backends[backend].bytes += size;
      if (r.sync_state === "pending") {
        inv.pending.count += 1;
        inv.pending.bytes += size;
      }
      if (snapshotIds.has(r.id as string)) {
        inv.snapshots.count += 1;
        inv.snapshots.bytes += size;
      } else if (referenced.has(r.id as string)) {
        inv.referenced.count += 1;
        inv.referenced.bytes += size;
      } else {
        inv.orphans.count += 1;
        inv.orphans.bytes += size;
        const createdAt = Number(r.created_at);
        inv.orphans.oldestAt =
          inv.orphans.oldestAt === null
            ? createdAt
            : Math.min(inv.orphans.oldestAt, createdAt);
        inv.orphanRows.push({
          id: r.id as string,
          sha256: r.sha256 as string,
          size,
          createdAt,
          backend,
          objectKey: (r.object_key as string | null) ?? null,
        });
      }
    }
    return inv;
  }

  /**
   * 存储盘点缓存（孤儿扫描后台化 §3.3）：全量扫描含 7 路正则扫正文，
   * 面板打开不该等它。有缓存先回缓存（statsAt/statsStale 明示），
   * 过期后台刷新；清理/设置变更后 force 取真值。孤儿删除路径
   * （cleanupOrphanAttachments）始终现扫，不吃缓存，防误删。
   */
  const statsInflight = new Map<string, Promise<unknown>>();
  async function storageStats(
    workspaceId: string,
    force = false,
  ): Promise<Record<string, unknown>> {
    const refresh = (): Promise<Record<string, unknown>> => {
      const existing = statsInflight.get(workspaceId);
      if (existing) return existing as Promise<Record<string, unknown>>;
      const work = computeStorageStats(workspaceId).then((stats) => {
        const at = now();
        statsCache.set(workspaceId, { stats, at });
        return { ...stats, statsAt: at, statsStale: false };
      });
      statsInflight.set(workspaceId, work);
      void work.catch(() => undefined).finally(() => {
        if (statsInflight.get(workspaceId) === work) {
          statsInflight.delete(workspaceId);
        }
      });
      return work;
    };
    if (!force) {
      const cached = statsCache.get(workspaceId);
      if (cached) {
        const stale = now() - cached.at > 60_000;
        if (stale) {
          void refresh().catch((e) =>
            app.log.warn(`存储盘点后台刷新失败：${(e as Error).message}`));
        }
        return {
          ...(cached.stats as Record<string, unknown>),
          statsAt: cached.at, statsStale: stale,
        };
      }
    }
    return refresh();
  }

  async function computeStorageStats(workspaceId: string) {
    const wsSeq = await workspaceSeq(db, workspaceId);
    const agg = (
      await db.query<Row>(
        `SELECT
          (SELECT count(*) FROM pages WHERE workspace_id=$1 AND deleted_at IS NULL) AS alive_pages,
          (SELECT coalesce(sum(octet_length(d.content::text)),0) FROM page_docs d
             JOIN pages p ON p.id=d.page_id
             WHERE p.workspace_id=$1 AND p.deleted_at IS NULL) AS docs_bytes,
          (SELECT count(*) FROM pages WHERE workspace_id=$1 AND deleted_at IS NOT NULL) AS trash_pages,
          (SELECT coalesce(sum(octet_length(d.content::text)),0) FROM page_docs d
             JOIN pages p ON p.id=d.page_id
             WHERE p.workspace_id=$1 AND p.deleted_at IS NOT NULL) AS trash_bytes,
          (SELECT min(deleted_at) FROM pages
             WHERE workspace_id=$1 AND deleted_at IS NOT NULL) AS trash_oldest,
          (SELECT count(*) FROM page_versions v JOIN pages p ON p.id=v.page_id
             WHERE p.workspace_id=$1) AS version_count,
          (SELECT coalesce(sum(coalesce(octet_length(v.content::text),0)
             + coalesce(octet_length(v.content_gz),0)),0) FROM page_versions v
             JOIN pages p ON p.id=v.page_id WHERE p.workspace_id=$1) AS version_bytes,
          (SELECT count(*) FROM search_pages WHERE workspace_id=$1) AS search_pages,
          (SELECT coalesce(sum(octet_length(body_text)+octet_length(title)
             +octet_length(title_pinyin)+octet_length(title_initials)
             +octet_length(body_initials)),0)
             FROM search_pages WHERE workspace_id=$1) AS search_pages_bytes,
          (SELECT count(*) FROM search_postings WHERE ws_seq=$2) AS postings_count,
          (SELECT coalesce(sum(octet_length(postings)),0)
             FROM search_postings WHERE ws_seq=$2) AS postings_bytes,
          (SELECT count(*) FROM page_embeddings WHERE workspace_id=$1) AS embedding_chunks,
          (SELECT count(DISTINCT page_id) FROM page_embeddings
             WHERE workspace_id=$1) AS embedding_pages,
          (SELECT coalesce(sum(octet_length(embedding::text)+octet_length(chunk_text)),0)
             FROM page_embeddings WHERE workspace_id=$1) AS embedding_bytes,
          (SELECT count(*) FROM comments c JOIN pages p ON p.id=c.page_id
             WHERE p.workspace_id=$1) AS comment_count,
          (SELECT coalesce(sum(octet_length(c.body)),0) FROM comments c
             JOIN pages p ON p.id=c.page_id WHERE p.workspace_id=$1) AS comment_bytes,
          (SELECT count(*) FROM page_docs d JOIN pages p ON p.id=d.page_id
             WHERE p.workspace_id=$1 AND d.yjs_state IS NOT NULL) AS yjs_count,
          (SELECT coalesce(sum(octet_length(d.yjs_state)),0) FROM page_docs d
             JOIN pages p ON p.id=d.page_id WHERE p.workspace_id=$1) AS yjs_bytes,
          (SELECT count(*) FROM row_values rv JOIN pages p ON p.id=rv.row_page_id
             WHERE p.workspace_id=$1) AS row_count,
          (SELECT coalesce(sum(octet_length(rv.values::text)),0) FROM row_values rv
             JOIN pages p ON p.id=rv.row_page_id WHERE p.workspace_id=$1)
           + (SELECT coalesce(sum(octet_length(db.def::text)),0) FROM databases db
             JOIN pages p ON p.id=db.page_id WHERE p.workspace_id=$1) AS database_bytes,
          (SELECT coalesce(sum(octet_length(content::text)),0)
             FROM templates WHERE workspace_id=$1)
           + (SELECT coalesce(sum(octet_length(be.props::text)),0) FROM board_elements be
             JOIN pages p ON p.id=be.page_id WHERE p.workspace_id=$1)
           + (SELECT coalesce(sum(octet_length(a.quote)+octet_length(a.note)
             +octet_length(a.rects::text)),0) FROM pdf_annotations a
             JOIN pages p ON p.id=a.page_id WHERE p.workspace_id=$1)
           + (SELECT coalesce(sum(octet_length(l.context)),0) FROM page_links l
             JOIN pages p ON p.id=l.source_page_id WHERE p.workspace_id=$1) AS other_bytes`,
        [workspaceId, wsSeq],
      )
    )[0];
    const num = (k: string) => Number(agg[k] ?? 0);
    const inv = await attachmentInventory(workspaceId);
    const categories = [
      { key: "docs", label: "页面正文", count: num("alive_pages"), bytes: num("docs_bytes") },
      { key: "trash", label: "回收站", count: num("trash_pages"), bytes: num("trash_bytes") },
      { key: "versions", label: "版本历史", count: num("version_count"), bytes: num("version_bytes") },
      { key: "snapshots", label: "剪藏快照", count: inv.snapshots.count, bytes: inv.snapshots.bytes },
      { key: "attachments", label: "附件（被引用）", count: inv.referenced.count, bytes: inv.referenced.bytes },
      { key: "orphans", label: "孤儿附件", count: inv.orphans.count, bytes: inv.orphans.bytes },
      {
        key: "searchIndex", label: "搜索索引",
        count: num("search_pages"),
        bytes: num("search_pages_bytes") + num("postings_bytes"),
      },
      { key: "embeddings", label: "向量索引", count: num("embedding_chunks"), bytes: num("embedding_bytes") },
      { key: "comments", label: "评论", count: num("comment_count"), bytes: num("comment_bytes") },
      { key: "yjs", label: "Yjs 同步状态", count: num("yjs_count"), bytes: num("yjs_bytes") },
      { key: "databases", label: "数据库行", count: num("row_count"), bytes: num("database_bytes") },
      { key: "other", label: "模板/白板/批注/双链", count: 0, bytes: num("other_bytes") },
    ];
    const tableRows = await db.query<Row>(
      `SELECT relname AS name,
              pg_total_relation_size(c.oid)::bigint AS total_bytes
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' AND c.relkind = 'r'
       ORDER BY total_bytes DESC`,
    );
    return {
      workspaceId,
      mode: "linked" as const,
      totalBytes: categories.reduce((s, c) => s + c.bytes, 0),
      categories,
      trashOldestAt: agg.trash_oldest === null ? null : Number(agg.trash_oldest),
      orphans: inv.orphans,
      // 附件后端分布（图床一期）：只报配置状态与占用，
      // 不回 endpoint/桶名/任何凭据信息。
      attachmentBackends: {
        s3Configured: Boolean(s3),
        s3PublicUrl: Boolean(s3PublicUrl),
        backends: inv.backends,
        pending: inv.pending,
      },
      embeddingPages: num("embedding_pages"),
      postingsCount: num("postings_count"),
      settings: await storageSettings(workspaceId),
      trashRetentionDays: await trashRetentionDays(),
      // 全库物理大小（所有工作区合计，含索引与死元组），与上方逻辑字节分开看
      tables: tableRows.map((r) => ({
        name: r.name as string,
        totalBytes: Number(r.total_bytes),
      })),
      dbTotalBytes: tableRows.reduce((s, r) => s + Number(r.total_bytes), 0),
    };
  }

  /** 彻底删除回收站页面（cutoff 为空 = 全部）。有存活子页/行页的父页
   * 本轮跳过（先清子页，下一轮再清父页），避免连带删掉存活内容。 */
  async function purgeTrashPages(
    workspaceId: string,
    cutoff: number | null,
  ): Promise<{ pages: number; bytes: number; skipped: number }> {
    let pages = 0;
    let bytes = 0;
    let skipped = 0;
    for (let pass = 0; pass < 20; pass++) {
      const rows = await db.query<Row>(
        `SELECT p.*, coalesce(octet_length(d.content::text),0) AS doc_bytes,
                EXISTS (SELECT 1 FROM pages c
                        WHERE (c.parent_id=p.id OR c.database_id=p.id)
                          AND c.deleted_at IS NULL) AS has_alive_child
         FROM pages p LEFT JOIN page_docs d ON d.page_id=p.id
         WHERE p.workspace_id=$1 AND p.deleted_at IS NOT NULL
           AND ($2::bigint IS NULL OR p.deleted_at <= $2)
         ORDER BY p.deleted_at ASC LIMIT 500`,
        [workspaceId, cutoff],
      );
      if (!rows.length) break;
      const purgeable = rows.filter((r) => !r.has_alive_child);
      skipped = rows.length - purgeable.length;
      if (!purgeable.length) break;
      await db.tx(async (tx) => {
        for (const page of purgeable) {
          // postings 无 FK 级联：硬删前摘除（回收站页本不在索引里，兜底）
          await reindexPage(tx, { ...page, deleted_at: now() }, []);
          await tx.query("DELETE FROM pages WHERE id=$1", [page.id]);
        }
        await bumpAccessVersion(tx, workspaceId);
      });
      pages += purgeable.length;
      bytes += purgeable.reduce((s, r) => s + Number(r.doc_bytes), 0);
      if (rows.length < 500 && skipped === 0) break;
    }
    return { pages, bytes, skipped };
  }

  /** 删除无引用附件行；文件/对象按内容寻址跨工作区共享，
   * 仅当再无附件行引用时才删。external 外链不归我们管，永不删。 */
  async function cleanupOrphanAttachments(
    workspaceId: string,
    graceMs: number,
  ): Promise<{
    count: number; bytes: number; filesRemoved: number;
    objectsRemoved: number; keptInGrace: number;
  }> {
    const inv = await attachmentInventory(workspaceId);
    const cutoff = now() - graceMs;
    const targets = inv.orphanRows.filter((r) => r.createdAt <= cutoff);
    let filesRemoved = 0;
    let objectsRemoved = 0;
    for (const t of targets) {
      await db.query("DELETE FROM attachments WHERE id=$1", [t.id]);
      const remain = await db.query<Row>(
        "SELECT count(*)::int AS n FROM attachments WHERE sha256=$1",
        [t.sha256],
      );
      if (Number(remain[0].n) === 0) {
        const existed = existsSync(path.join(attachmentDir, t.sha256));
        await unlink(path.join(attachmentDir, t.sha256)).catch(() => {});
        if (existed) filesRemoved += 1;
      }
      if (t.backend === "s3" && t.objectKey && s3) {
        const remainObj = await db.query<Row>(
          `SELECT count(*)::int AS n FROM attachments
           WHERE object_key=$1 AND backend='s3'`,
          [t.objectKey],
        );
        if (Number(remainObj[0].n) === 0) {
          try {
            await s3.deleteObject(t.objectKey);
            objectsRemoved += 1;
          } catch (e) {
            app.log.warn(
              `孤儿附件 S3 对象删除失败（${t.objectKey}）：${
                e instanceof S3Error ? e.summary() : (e as Error).message
              }`,
            );
          }
        }
      }
    }
    return {
      count: targets.length,
      bytes: targets.reduce((s, t) => s + t.size, 0),
      filesRemoved,
      objectsRemoved,
      keptInGrace: inv.orphanRows.length - targets.length,
    };
  }

  /**
   * 回收已迁移附件的源副本（迁移不先删源，确认后由存储清理回收）：
   * backend=s3 的行删本地文件（无 local 行引用同 sha 时）；
   * backend=local 且已同步的行删 S3 对象（无 s3 行引用同 key 时，
   * pending 行不算——它的对象可能还没传上去）。external 不动。
   */
  async function reclaimMigratedSources(
    workspaceId: string,
  ): Promise<{ localFilesRemoved: number; objectsRemoved: number; bytes: number }> {
    const rows = await db.query<Row>(
      `SELECT id, sha256, size, backend, object_key, sync_state
       FROM attachments WHERE workspace_id=$1 AND backend IN ('local','s3')`,
      [workspaceId],
    );
    let localFilesRemoved = 0;
    let objectsRemoved = 0;
    let bytes = 0;
    const seenSha = new Set<string>();
    const seenKey = new Set<string>();
    for (const r of rows) {
      const sha = r.sha256 as string;
      const key = (r.object_key as string | null) ?? null;
      if (backendOf(r) === "s3" && !seenSha.has(sha)) {
        seenSha.add(sha);
        const remainLocal = await db.query<Row>(
          `SELECT count(*)::int AS n FROM attachments
           WHERE sha256=$1 AND backend='local'`,
          [sha],
        );
        const file = path.join(attachmentDir, sha);
        if (Number(remainLocal[0].n) === 0 && existsSync(file)) {
          await unlink(file).catch(() => {});
          localFilesRemoved += 1;
          bytes += Number(r.size);
        }
      }
      if (
        backendOf(r) === "local" && r.sync_state !== "pending" &&
        key && s3 && !seenKey.has(key)
      ) {
        seenKey.add(key);
        const remainS3 = await db.query<Row>(
          `SELECT count(*)::int AS n FROM attachments
           WHERE object_key=$1 AND backend='s3'`,
          [key],
        );
        if (Number(remainS3[0].n) === 0) {
          const head = await s3.headObject(key).catch(() => null);
          if (head) {
            try {
              await s3.deleteObject(key);
              objectsRemoved += 1;
              bytes += head.size;
            } catch (e) {
              app.log.warn(
                `回收 S3 源对象失败（${key}）：${
                  e instanceof S3Error ? e.summary() : (e as Error).message
                }`,
              );
            }
          }
        }
      }
    }
    return { localFilesRemoved, objectsRemoved, bytes };
  }

  /** 过期剪藏快照：解除页面引用（正文保留），附件随后由孤儿回收删除。 */
  async function expireSnapshots(
    workspaceId: string,
    cutoff: number,
  ): Promise<{ pages: number; bytes: number }> {
    const rows = await db.query<Row>(
      `UPDATE pages p SET snapshot_attachment_id=NULL
       FROM attachments a
       WHERE a.id=p.snapshot_attachment_id AND p.workspace_id=$1
         AND a.created_at <= $2
       RETURNING p.id, a.size`,
      [workspaceId, cutoff],
    );
    return {
      pages: rows.length,
      bytes: rows.reduce((s, r) => s + Number(r.size), 0),
    };
  }

  async function runStorageCleanup(
    workspaceId: string,
    opts: {
      trash?: boolean;
      orphanAttachments?: boolean;
      expiredSnapshots?: boolean;
      snapshotMaxAgeDays?: number;
      orphanGraceHours?: number;
      reclaimMigratedSources?: boolean;
    },
  ) {
    const result: Record<string, unknown> = {};
    // 顺序：先解除过期快照、再清回收站，最后扫孤儿——
    // 前两步新产生的无引用附件在同一轮被回收。
    if (opts.expiredSnapshots) {
      const days = Math.max(0, opts.snapshotMaxAgeDays ?? 90);
      result.snapshots = await expireSnapshots(
        workspaceId,
        now() - days * 24 * 3600 * 1000,
      );
    }
    if (opts.trash) {
      result.trash = await purgeTrashPages(workspaceId, null);
    }
    if (opts.orphanAttachments) {
      const graceHours = Math.max(0, opts.orphanGraceHours ?? 24);
      result.orphans = await cleanupOrphanAttachments(
        workspaceId,
        graceHours * 3600 * 1000,
      );
    }
    if (opts.reclaimMigratedSources) {
      result.reclaimed = await reclaimMigratedSources(workspaceId);
    }
    // 大批量删除后回收死元组：外部 PG 有 autovacuum，PGlite 嵌入式
    // 没有后台进程，不主动 VACUUM 物理文件只涨不缩。普通 VACUUM
    // 不锁表（FULL 才重写），空间标为可复用、尾部空页截断还给 OS。
    await db.exec(
      "VACUUM pages, page_docs, page_versions, attachments, search_pages, search_postings",
    ).catch(() => {});
    return result;
  }

  /** 自动清理一轮：所有开启保留天数的工作区（启动 + 每日）。 */
  async function autoStorageCleanupAll(): Promise<void> {
    const rows = await db.query<Row>(
      "SELECT key, value FROM kv WHERE key LIKE 'storage_settings:%'",
    );
    for (const r of rows) {
      const workspaceId = (r.key as string).slice("storage_settings:".length);
      const settings = await storageSettings(workspaceId);
      const dayMs = 24 * 3600 * 1000;
      if (settings.snapshotRetentionDays) {
        await expireSnapshots(
          workspaceId,
          now() - settings.snapshotRetentionDays * dayMs,
        );
        await cleanupOrphanAttachments(workspaceId, dayMs);
      }
    }
  }

  app.get("/api/workspaces/:id/storage", async (req) => {
    const { id } = req.params as { id: string };
    await requireStorageAdmin(req, id);
    const force = (req.query as Row)?.force === "1";
    return { storage: await storageStats(id, force) };
  });

  app.put("/api/workspaces/:id/storage/settings", async (req) => {
    const { id } = req.params as { id: string };
    await requireStorageAdmin(req, id);
    const b = body(req);
    const parseDays = (v: unknown, field: string): number | null => {
      if (v === null || v === undefined) return null;
      if (typeof v !== "number" || !Number.isInteger(v) || v < 1 || v > 3650) {
        throw bad(`${field} 须为 1–3650 的整数天数或 null（关）`);
      }
      return v;
    };
    const settings: StorageSettings = {
      snapshotRetentionDays: parseDays(b.snapshotRetentionDays, "snapshotRetentionDays"),
    };
    await saveStorageSettings(id, settings);
    // 开启即清一轮并回报，避免「开了但没动静」的误解
    const dayMs = 24 * 3600 * 1000;
    const expired = settings.snapshotRetentionDays
      ? await expireSnapshots(id, now() - settings.snapshotRetentionDays * dayMs)
      : null;
    if (expired?.pages) await cleanupOrphanAttachments(id, dayMs);
    return { settings, expired, storage: await storageStats(id, true) };
  });

  app.post("/api/workspaces/:id/storage/cleanup", async (req) => {
    const { id } = req.params as { id: string };
    await requireStorageAdmin(req, id);
    const b = body(req);
    const result = await runStorageCleanup(id, {
      trash: b.trash === true,
      orphanAttachments: b.orphanAttachments === true,
      expiredSnapshots: b.expiredSnapshots === true,
      snapshotMaxAgeDays:
        typeof b.snapshotMaxAgeDays === "number" ? b.snapshotMaxAgeDays : undefined,
      orphanGraceHours:
        typeof b.orphanGraceHours === "number" ? b.orphanGraceHours : undefined,
      reclaimMigratedSources: b.reclaimMigratedSources === true,
    });
    emit(req, id, "page", undefined);
    return { result, storage: await storageStats(id, true) };
  });

  app.post("/api/workspaces/:id/storage/rebuild-index", async (req) => {
    const { id } = req.params as { id: string };
    await requireStorageAdmin(req, id);
    const kind = body(req).kind;
    if (kind === "embeddings") {
      // 向量重建需要客户端的嵌入模型配置（BYOK），服务端只能清空旧向量，
      // 由客户端在 AI 问答面板重新嵌入；清空前 UI 必须明示。
      const rows = await db.query<Row>(
        "DELETE FROM page_embeddings WHERE workspace_id=$1 RETURNING page_id",
        [id],
      );
      return {
        ok: true,
        kind,
        clearedChunks: rows.length,
        note: "服务端向量已清空，请在 AI 问答面板用嵌入模型重新建索引",
        storage: await storageStats(id, true),
      };
    }
    if (kind !== "search") throw bad("kind 须为 search 或 embeddings");
    const t0 = Date.now();
    let pages = 0;
    await db.tx(async (tx) => {
      const wsSeq = await workspaceSeq(tx, id);
      postingsGeneration += 1;
      await tx.query("DELETE FROM search_postings WHERE ws_seq=$1", [wsSeq]);
      await tx.query("DELETE FROM search_pages WHERE workspace_id=$1", [id]);
      for (let offset = 0; ; offset += 200) {
        const rows = await tx.query<Row>(
          `SELECT p.id, p.workspace_id, p.title, p.icon, p.deleted_at, d.content
           FROM pages p LEFT JOIN page_docs d ON d.page_id=p.id
           WHERE p.workspace_id=$1 AND p.deleted_at IS NULL
           ORDER BY p.id LIMIT 200 OFFSET $2`,
          [id, offset],
        );
        if (!rows.length) break;
        await reindexPagesBatch(
          tx,
          rows.map((page) => ({ page, content: asJson(page.content, []) })),
        );
        pages += rows.length;
      }
    });
    return {
      ok: true,
      kind,
      pages,
      ms: Date.now() - t0,
      storage: await storageStats(id, true),
    };
  });

  /* ---------- 附件后端迁移（图床一期 §4.5） ----------
   * 管理员触发的后台批量任务：local↔s3 双向，逐个校验 SHA-256 后
   * 才切换 backend 字段，切换前不删源（源副本由存储清理回收）。
   * 失败逐项记录、任务可续跑（已迁移的按 backend 过滤自动跳过，
   * pending 待同步行在 toS3 方向一并补传）。external 行不参与。
   * 任务状态在内存（单实例口径；多实例部署时在触发实例上查询）。 */
  interface AttachmentMigrationJob {
    id: string;
    workspaceId: string;
    direction: "toS3" | "toLocal";
    status: "running" | "done" | "failed";
    total: number;
    processed: number;
    migrated: number;
    skipped: number;
    failed: { id: string; error: string }[];
    startedAt: number;
    finishedAt: number | null;
  }
  const migrationJobs = new Map<string, AttachmentMigrationJob>();

  async function migrateOneAttachment(
    att: Row,
    direction: "toS3" | "toLocal",
  ): Promise<"migrated" | "skipped"> {
    const backend = backendOf(att);
    if (backend === "external") return "skipped";
    const sha = att.sha256 as string;
    const mime = normalizeMime(att.mime);
    if (direction === "toS3") {
      if (backend === "s3") return "skipped";
      if (!s3) throw new Error("服务端未配置 S3");
      const bytes = await readLocalAttachment(sha);
      if (!bytes) throw new Error("本地文件缺失，无法迁移");
      if (createHash("sha256").update(bytes).digest("hex") !== sha) {
        throw new Error("本地文件校验不一致，已跳过");
      }
      const key =
        (att.object_key as string | null) ?? attachmentObjectKey(sha, mime);
      const head = await s3.headObject(key);
      if (!head || head.size !== bytes.length) {
        await s3.putObject(key, bytes, mime);
      }
      // 切字段前回读校验：桶里字节哈希对上才算迁移成功
      const back = await s3.getObject(key);
      if (createHash("sha256").update(back).digest("hex") !== sha) {
        throw new Error("S3 文件校验不一致，已跳过");
      }
      await db.query(
        `UPDATE attachments SET backend='s3', object_key=$1,
           sync_state='synced', sync_error=NULL,
           sync_attempts=sync_attempts+1 WHERE id=$2`,
        [key, att.id],
      );
      invalidateStatsCache(att.workspace_id as string);
      return "migrated";
    }
    // toLocal
    if (backend === "local") return "skipped";
    if (!s3 || !att.object_key) throw new Error("服务端未配置 S3，无法读回");
    const bytes = await s3.getObject(att.object_key as string);
    if (createHash("sha256").update(bytes).digest("hex") !== sha) {
      throw new Error("S3 文件校验不一致，已跳过");
    }
    await writeLocalAttachment(sha, bytes);
    const back = await readLocalAttachment(sha);
    if (!back || createHash("sha256").update(back).digest("hex") !== sha) {
      throw new Error("本地文件校验不一致，已跳过");
    }
    // object_key 保留：源对象不删，存储清理回收时凭它定位
    await db.query(
      `UPDATE attachments SET backend='local', sync_state='synced',
         sync_error=NULL WHERE id=$1`,
      [att.id],
    );
    invalidateStatsCache(att.workspace_id as string);
    return "migrated";
  }

  async function runAttachmentMigration(
    job: AttachmentMigrationJob,
  ): Promise<void> {
    try {
      const rows = await db.query<Row>(
        `SELECT * FROM attachments WHERE workspace_id=$1
           AND backend IN ('local','s3') ORDER BY created_at`,
        [job.workspaceId],
      );
      job.total = rows.length;
      for (const att of rows) {
        try {
          const out = await migrateOneAttachment(att, job.direction);
          if (out === "migrated") job.migrated += 1;
          else job.skipped += 1;
        } catch (e) {
          const error =
            e instanceof S3Error ? e.summary() : (e as Error).message;
          if (job.failed.length < 100) {
            job.failed.push({ id: att.id as string, error });
          }
          if (job.direction === "toS3" && backendOf(att) === "local") {
            await db.query(
              `UPDATE attachments SET sync_state='pending', sync_error=$1,
                 sync_attempts=sync_attempts+1 WHERE id=$2`,
              [error.slice(0, 300), att.id],
            ).catch(() => {});
          }
        }
        job.processed += 1;
      }
      job.status = "done";
    } catch (e) {
      job.status = "failed";
      job.failed.push({
        id: "",
        error: e instanceof S3Error ? e.summary() : (e as Error).message,
      });
    } finally {
      job.finishedAt = now();
    }
  }

  app.post("/api/workspaces/:id/storage/migrate-attachments", async (req, reply) => {
    const { id } = req.params as { id: string };
    await requireStorageAdmin(req, id);
    const b = body(req);
    const direction = b.direction;
    if (direction !== "toS3" && direction !== "toLocal") {
      throw bad("direction 须为 toS3 或 toLocal");
    }
    if (!s3) {
      throw bad("服务端未配置 S3（S3_BUCKET/S3_ACCESS_KEY/S3_SECRET_KEY），无法迁移");
    }
    const running = [...migrationJobs.values()].find(
      (j) => j.workspaceId === id && j.status === "running",
    );
    if (running) {
      return reply.code(409).send({
        error: { code: "migration_running", message: "已有迁移任务在运行" },
        job: running,
      });
    }
    const job: AttachmentMigrationJob = {
      id: randomUUID(),
      workspaceId: id,
      direction,
      status: "running",
      total: 0,
      processed: 0,
      migrated: 0,
      skipped: 0,
      failed: [],
      startedAt: now(),
      finishedAt: null,
    };
    migrationJobs.set(job.id, job);
    // 任务表只留最近 50 个已完成任务，防长期运行无限增长
    const finished = [...migrationJobs.values()]
      .filter((j) => j.status !== "running")
      .sort((a, b2) => a.startedAt - b2.startedAt);
    for (const old of finished.slice(0, Math.max(0, finished.length - 50))) {
      migrationJobs.delete(old.id);
    }
    const run = runAttachmentMigration(job);
    if (b.wait === true) {
      await run;
      return { job, storage: await storageStats(id) };
    }
    void run;
    return reply.code(202).send({ job });
  });

  app.get("/api/workspaces/:id/storage/migrate-attachments", async (req) => {
    const { id } = req.params as { id: string };
    await requireStorageAdmin(req, id);
    const jobs = [...migrationJobs.values()]
      .filter((j) => j.workspaceId === id)
      .sort((a, b2) => b2.startedAt - a.startedAt);
    return { job: jobs[0] ?? null };
  });

  /* ---------- P2b 网页剪藏 + 微信适配 + 快照 ---------- */

  /* ---------- AI 代理（用户实测修复：供应商接口普遍未开 CORS，浏览器直连被拦） ----------
   * 联机模式下 AI 请求经本服务端转发：Key 只在请求体经手、不落库、不记日志
   * （Fastify 日志不打印 body）；目标 URL 过剪藏同套 SSRF 校验（内网/元数据拒绝），
   * 且路径只允许 OpenAI 兼容的 /chat/completions 与 /embeddings。
   * 响应流式透传（SSE 不缓冲），上游状态码原样返回并打 x-migu-ai-upstream 头，
   * 客户端据此区分「代理/登录错误」与「供应商错误」。 */
  const aiProxyLimit = { config: { rateLimit: { max: 120, timeWindow: "1 minute" } } };
  app.post("/api/ai/proxy", aiProxyLimit, async (req, reply) => {
    if (me(req).apiKey) throw forbidden();
    const b = body(req);
    const url = reqStr(b, "url", 4000).trim();
    const apiKey = typeof b.apiKey === "string" ? b.apiKey.slice(0, 500) : "";
    const payload = b.payload;
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      throw bad("请求内容有误");
    }
    let target: URL;
    try {
      target = await assertClipUrlAllowed(
        url,
        process.env.MIGU_AI_PROXY_TEST_ORIGIN || null,
      );
    } catch (e) {
      if (e instanceof ClipError) throw new ApiError(e.status, e.code, e.message);
      throw e;
    }
    if (!/\/(chat\/completions|embeddings)$/.test(target.pathname)) {
      throw bad("只允许转发 OpenAI 兼容的 chat/completions 与 embeddings 接口");
    }
    /* 超时三档（不再干等 10 分钟）：
     * - 首包（连接+响应头）：流式/embeddings 默认 15s；非流式 chat 上游
     *   常生成完才回头，默认 120s。MIGU_AI_PROXY_FIRST_BYTE_MS 覆盖两者。
     * - 流式空闲：相邻数据块间隔默认 60s（MIGU_AI_PROXY_IDLE_MS 覆盖），
     *   超时断上游并收尾响应，客户端见截断流而非无限挂起。
     * - 总时长上限 10 分钟兜底。 */
    const envMs = (name: string) => {
      const n = Number(process.env[name]);
      return Number.isFinite(n) && n > 0 ? n : null;
    };
    const isStream = (payload as Row).stream === true;
    const firstByteMs =
      envMs("MIGU_AI_PROXY_FIRST_BYTE_MS") ?? (isStream ? 15_000 : 120_000);
    const idleMs = envMs("MIGU_AI_PROXY_IDLE_MS") ?? 60_000;
    const ctrl = new AbortController();
    let timeoutKind: "first-byte" | "idle" | "total" | null = null;
    const totalTimer = setTimeout(() => {
      timeoutKind = "total";
      ctrl.abort();
    }, 10 * 60 * 1000);
    let idleTimer: ReturnType<typeof setTimeout> | null = null;
    const armIdle = () => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        timeoutKind = "idle";
        ctrl.abort();
      }, idleMs);
    };
    const clearTimers = () => {
      clearTimeout(totalTimer);
      if (idleTimer) clearTimeout(idleTimer);
    };
    req.raw.on("close", () => ctrl.abort());
    const firstByteTimer = setTimeout(() => {
      timeoutKind = "first-byte";
      ctrl.abort();
    }, firstByteMs);
    let upstream: Response;
    try {
      upstream = await fetch(target, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
        },
        body: JSON.stringify(payload),
        signal: ctrl.signal,
        redirect: "error",
      });
    } catch (e) {
      clearTimeout(firstByteTimer);
      clearTimers();
      if ((e as Error)?.name === "AbortError") {
        throw new ApiError(
          504,
          "ai_proxy_timeout",
          timeoutKind === "first-byte"
            ? `AI 接口 ${Math.round(firstByteMs / 1000)} 秒内没响应，检查接口地址或稍后再试`
            : "AI 接口超时，稍后再试",
        );
      }
      throw new ApiError(
        502,
        "ai_proxy_unreachable",
        `连不上 AI 接口 ${target.host}，检查接口地址`,
      );
    }
    clearTimeout(firstByteTimer);
    reply.hijack();
    const headers: Record<string, string> = {
      "x-migu-ai-upstream": String(upstream.status),
      "cache-control": "no-store",
      "content-security-policy": APP_CSP,
    };
    const contentType = upstream.headers.get("content-type");
    if (contentType) headers["content-type"] = contentType;
    reply.raw.writeHead(upstream.status, headers);
    try {
      if (upstream.body) {
        const reader = upstream.body.getReader();
        armIdle();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          armIdle();
          if (!reply.raw.write(Buffer.from(value))) {
            await new Promise((resolve) => reply.raw.once("drain", resolve));
          }
        }
      }
    } catch {
      /* 上游中断/空闲超时/客户端断开：直接收尾，错误已在流内或连接已断 */
    } finally {
      clearTimers();
      reply.raw.end();
    }
  });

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
    const allowOrigin = process.env.MIGU_CLIP_TEST_ORIGIN || null;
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
    const origin = publicBase(req);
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
    const rewriteImages = (value: unknown, depth = 0): unknown => {
      if (depth > 64) return value;
      if (Array.isArray(value)) return value.map((v) => rewriteImages(v, depth + 1));
      if (value && typeof value === "object") {
        const out: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
          out[k] =
            k === "url" && typeof v === "string" && urlMap.has(v)
              ? urlMap.get(v)
              : rewriteImages(v, depth + 1);
        }
        return out;
      }
      return value;
    };
    const content = rewriteImages(blocks);

    let snapshotAttachmentId: string | null = null;
    if (snapshot) {
      // 快照 HTML gzip 压缩存储（§3.2，占用降 60–75%）；mime 标记
      // +gzip，读取端 /snapshot 解压，旧快照无标记直读兼容。
      const att = await storeAttachment(
        workspaceId,
        me(req).id,
        gzipSync(Buffer.from(snapshotHtml, "utf-8")),
        "text/html+gzip; charset=utf-8",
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
    // 快照附件必须与页面同工作区（防历史脏数据/跨工作区挂载读出）
    if (!rows[0] || rows[0].workspace_id !== page.workspace_id) {
      throw notFound("快照");
    }
    const rawBytes = await readAttachmentBytes(rows[0]);
    if (!rawBytes) throw notFound("快照文件");
    const isGzip = String(rows[0].mime ?? "").includes("+gzip")
      || (rawBytes[0] === 0x1f && rawBytes[1] === 0x8b);
    const bytes = isGzip ? gunzipSync(rawBytes) : rawBytes;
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
        commentsSkipped: 0,
      };
      const idMap = new Map<string, string>(); // 原 id → 落库 id（冲突副本重映射）
      const remap = (v: unknown): string | null =>
        typeof v === "string" && v ? (idMap.get(v) ?? v) : null;

      /* 批量导入（性能专项第2段A）：既有页/文档一次性预取，落库按
       * 100 页一块单事务 + unnest 批量插入 + 批量重索引；
       * 冲突/跳过语义与旧逐页版一致（同 id 相同跳过、不同生成冲突副本）。 */
      const srcIds = [
        ...new Set(
          pagesIn
            .map((e) => ((e.meta ?? {}) as Row).id as string)
            .filter(Boolean),
        ),
      ];
      const existingById = new Map<string, Row>();
      for (let i = 0; i < srcIds.length; i += 1000) {
        const rows = await db.query<Row>(
          "SELECT id, workspace_id, title FROM pages WHERE id = ANY($1)",
          [srcIds.slice(i, i + 1000)],
        );
        for (const r of rows) existingById.set(r.id as string, r);
      }
      // 内容相同判定用规范化 JSON（jsonb 往返会重排键序，
      // 直接 JSON.stringify 比较会把相同内容误判为冲突）
      const canonJson = (v: unknown): string => {
        const canon = (x: unknown): unknown =>
          Array.isArray(x)
            ? x.map(canon)
            : x && typeof x === "object"
              ? Object.fromEntries(
                  Object.keys(x as Row)
                    .sort()
                    .map((k) => [k, canon((x as Row)[k])]),
                )
              : x;
        return JSON.stringify(canon(v));
      };
      const existingContentJson = new Map<string, string>();
      const sameWsIds = srcIds.filter(
        (id) => existingById.get(id)?.workspace_id === wsId,
      );
      for (let i = 0; i < sameWsIds.length; i += 500) {
        const rows = await db.query<Row>(
          "SELECT page_id, content FROM page_docs WHERE page_id = ANY($1)",
          [sameWsIds.slice(i, i + 500)],
        );
        for (const r of rows) {
          existingContentJson.set(
            r.page_id as string,
            canonJson(asJson(r.content, [])),
          );
        }
      }
      // 本次导入已落库的页 id（父页/数据库页存在性判断用；
      // 存量页存在性按块查引用集，不全量加载工作区 id）
      const importedIds = new Set<string>();
      // 同一 payload 内重复 srcId：按旧逐页语义视为与先落库者冲突/相同
      const seenInImport = new Map<
        string,
        { title: string; contentJson: string }
      >();

      interface PreparedImport {
        entry: Row;
        meta: Row;
        targetId: string;
        title: string;
        content: unknown;
        cover: string | null;
        parentId: string | null;
        databaseId: string | null;
      }
      let chunk: PreparedImport[] = [];
      const flushChunk = async (): Promise<void> => {
        if (!chunk.length) return;
        const items = chunk;
        chunk = [];
        const t = now();
        await db.tx(async (tx) => {
          // 父页/数据库页必须已存在（客户端按父先子后排序发送），否则落根级
          const refs = [
            ...new Set(
              items.flatMap((it) =>
                [it.parentId, it.databaseId].filter(
                  (v): v is string => !!v && !importedIds.has(v),
                ),
              ),
            ),
          ];
          const existingRefs = new Set<string>(importedIds);
          if (refs.length) {
            const rows = await tx.query<Row>(
              "SELECT id FROM pages WHERE workspace_id=$1 AND id = ANY($2)",
              [wsId, refs],
            );
            for (const r of rows) existingRefs.add(r.id as string);
          }
          // 同块内父页在子页之前出现即视为存在（整块同一 INSERT 落库）
          const parentOf: (string | null)[] = [];
          const databaseOf: (string | null)[] = [];
          const earlierInChunk = new Set<string>();
          for (const it of items) {
            parentOf.push(
              it.parentId &&
                (existingRefs.has(it.parentId) ||
                  earlierInChunk.has(it.parentId))
                ? it.parentId
                : null,
            );
            databaseOf.push(
              it.databaseId &&
                (existingRefs.has(it.databaseId) ||
                  earlierInChunk.has(it.databaseId))
                ? it.databaseId
                : null,
            );
            earlierInChunk.add(it.targetId);
          }
          // 快照附件仅保留本工作区已有的，防导入包挂他工作区附件
          const snapIds = [
            ...new Set(
              items
                .map((it) => it.meta.snapshotAttachmentId)
                .filter((v): v is string => typeof v === "string" && !!v),
            ),
          ];
          const snapOkIds = new Set<string>();
          if (snapIds.length) {
            const rows = await tx.query<Row>(
              "SELECT id FROM attachments WHERE workspace_id=$1 AND id = ANY($2)",
              [wsId, snapIds],
            );
            for (const r of rows) snapOkIds.add(r.id as string);
          }
          const pageRows = await tx.query<Row>(
            `INSERT INTO pages(id,workspace_id,parent_id,kind,database_id,
               title,icon,cover,tags,sort_order,created_at,updated_at,
               deleted_at,created_by,source_url,snapshot_attachment_id,visibility)
             SELECT id,$1,parent_id,kind,database_id,title,icon,cover,
               tags::jsonb,sort_order,created_at,updated_at,deleted_at,
               $2,source_url,snapshot_attachment_id,visibility
             FROM unnest($3::text[],$4::text[],$5::text[],$6::text[],
               $7::text[],$8::text[],$9::text[],$10::text[],
               $11::double precision[],$12::bigint[],$13::bigint[],
               $14::bigint[],$15::text[],$16::text[],$17::text[])
               AS u(id,parent_id,kind,database_id,title,icon,cover,tags,
                 sort_order,created_at,updated_at,deleted_at,source_url,
                 snapshot_attachment_id,visibility)
             RETURNING *`,
            [
              wsId,
              me(req).id,
              items.map((it) => it.targetId),
              parentOf,
              items.map((it) => (it.meta.kind as string) ?? "page"),
              databaseOf,
              items.map((it) => it.title),
              items.map((it) => (it.meta.icon as string | null) ?? null),
              items.map((it) => it.cover),
              items.map((it) =>
                JSON.stringify(
                  Array.isArray(it.meta.tags) ? it.meta.tags : [],
                ),
              ),
              items.map((it) => Number(it.meta.sortOrder ?? 0)),
              items.map((it) => Number(it.meta.createdAt ?? t)),
              items.map((it) => Number(it.meta.updatedAt ?? t)),
              items.map((it) =>
                it.meta.deletedAt ? Number(it.meta.deletedAt) : null,
              ),
              items.map((it) => validSourceUrl(it.meta.sourceUrl)),
              items.map((it) =>
                typeof it.meta.snapshotAttachmentId === "string" &&
                snapOkIds.has(it.meta.snapshotAttachmentId)
                  ? it.meta.snapshotAttachmentId
                  : null,
              ),
              // 可见范围随导入保留（此前丢弃 → private 页导入后变全工作区可见）
              items.map((it) =>
                it.meta.visibility === "private" ||
                it.meta.visibility === "restricted"
                  ? (it.meta.visibility as string)
                  : "workspace",
              ),
            ],
          );
          // restricted 显式授权随导入保留（仅限本工作区现成员，导入者本人除外）
          const grantRows: [string, string, string][] = [];
          for (const it of items) {
            if (it.meta.visibility !== "restricted") continue;
            if (!Array.isArray(it.entry.permissions)) continue;
            for (const g of it.entry.permissions as Row[]) {
              const uid = typeof g.userId === "string" ? g.userId : "";
              const level =
                g.level === "edit" ? "edit" : g.level === "view" ? "view" : null;
              if (!uid || !level || uid === me(req).id) continue;
              grantRows.push([it.targetId, uid, level]);
            }
          }
          if (grantRows.length) {
            const memberRows = await tx.query<Row>(
              "SELECT user_id FROM workspace_members WHERE workspace_id=$1 AND user_id = ANY($2)",
              [wsId, [...new Set(grantRows.map((r) => r[1]))]],
            );
            const memberIds = new Set(memberRows.map((r) => r.user_id as string));
            const kept = grantRows.filter((r) => memberIds.has(r[1]));
            if (kept.length) {
              await tx.query(
                `INSERT INTO page_permissions(page_id,user_id,level,created_at)
                 SELECT p,u,l,$4 FROM unnest($1::text[],$2::text[],$3::text[])
                   AS g(p,u,l)
                 ON CONFLICT(page_id,user_id) DO UPDATE SET level=EXCLUDED.level`,
                [
                  kept.map((r) => r[0]),
                  kept.map((r) => r[1]),
                  kept.map((r) => r[2]),
                  t,
                ],
              );
            }
          }
          const pageRowById = new Map(
            pageRows.map((r) => [r.id as string, r]),
          );
          for (const it of items) importedIds.add(it.targetId);
          await tx.query(
            `INSERT INTO page_docs(page_id,content,yjs_state,updated_at)
             SELECT p, c::jsonb, decode(h, 'hex'), $4
             FROM unnest($1::text[],$2::text[],$3::text[]) AS u(p,c,h)
             ON CONFLICT(page_id) DO UPDATE SET content=EXCLUDED.content,
               yjs_state=COALESCE(EXCLUDED.yjs_state, page_docs.yjs_state),
               updated_at=EXCLUDED.updated_at`,
            [
              items.map((it) => it.targetId),
              items.map((it) => JSON.stringify(it.content ?? [])),
              items.map((it) =>
                typeof it.entry.yjsState === "string" && it.entry.yjsState
                  ? Buffer.from(it.entry.yjsState, "base64").toString("hex")
                  : null,
              ),
              t,
            ],
          );
          const dbDefs = items.filter(
            (it) => (it.entry.database as Row | null)?.def,
          );
          if (dbDefs.length) {
            await tx.query(
              `INSERT INTO databases(page_id,def,updated_at)
               SELECT p, d::jsonb, $3
               FROM unnest($1::text[],$2::text[]) AS u(p,d)
               ON CONFLICT(page_id) DO UPDATE SET def=EXCLUDED.def,
                 updated_at=EXCLUDED.updated_at`,
              [
                dbDefs.map((it) => it.targetId),
                dbDefs.map((it) =>
                  JSON.stringify({
                    ...((it.entry.database as Row).def as Row),
                    pageId: it.targetId,
                  }),
                ),
                t,
              ],
            );
          }
          const rowItems = items
            .map((it, i) => ({ it, databaseId: databaseOf[i] }))
            .filter(({ it, databaseId }) => it.meta.kind === "row" && databaseId);
          if (rowItems.length) {
            await tx.query(
              `INSERT INTO row_values(row_page_id,database_id,values,
                 sort_order,updated_at)
               SELECT p, d, v::jsonb, s, $5
               FROM unnest($1::text[],$2::text[],$3::text[],
                 $4::double precision[]) AS u(p,d,v,s)
               ON CONFLICT(row_page_id) DO UPDATE SET
                 values=EXCLUDED.values, sort_order=EXCLUDED.sort_order,
                 updated_at=EXCLUDED.updated_at`,
              [
                rowItems.map(({ it }) => it.targetId),
                rowItems.map(({ databaseId }) => databaseId),
                rowItems.map(({ it }) =>
                  JSON.stringify(it.entry.rowValues ?? {}),
                ),
                rowItems.map(({ it }) =>
                  Number(it.entry.rowSortOrder ?? it.meta.sortOrder ?? 0),
                ),
                t,
              ],
            );
          }
          const versionRows: [string, string, string, number, string, number][] = [];
          const boardRows: [string, string, string, number, number, number, number, number, string, number, number][] = [];
          const linkRows: [string, string, string][] = [];
          for (const it of items) {
            const versions = Array.isArray(it.entry.versions)
              ? (it.entry.versions as Row[])
              : [];
            for (const v of versions) {
              versionRows.push([
                (v.id as string) ?? randomUUID(),
                it.targetId,
                (v.title as string) ?? it.title,
                Number(v.chars ?? 0),
                JSON.stringify(v.content ?? []),
                Number(v.createdAt ?? t),
              ]);
            }
            const boardEls = Array.isArray(it.entry.boardElements)
              ? (it.entry.boardElements as Row[])
              : [];
            for (const e of boardEls.slice(0, 5000)) {
              if (typeof e.id !== "string" || typeof e.type !== "string") continue;
              const props: Record<string, unknown> = {};
              for (const k of ["text","pageRefId","fromId","toId","color","fill","src"]) {
                if (typeof e[k] === "string") props[k] = e[k];
              }
              if (Array.isArray(e.points)) props.points = e.points;
              boardRows.push([
                e.id, it.targetId, e.type, Number(e.x)||0, Number(e.y)||0,
                Number(e.w)||0, Number(e.h)||0, Number(e.z)||0,
                JSON.stringify(props), Number(e.createdAt)||t,
                Number(e.updatedAt)||t,
              ]);
            }
            for (const link of extractLinks(it.content)) {
              linkRows.push([it.targetId, link.targetId, link.context]);
            }
          }
          if (versionRows.length) {
            await tx.query(
              `INSERT INTO page_versions(id,page_id,title,chars,content,created_at)
               SELECT i,p,ti,ch,c::jsonb,ca
               FROM unnest($1::text[],$2::text[],$3::text[],$4::int[],
                 $5::text[],$6::bigint[]) AS u(i,p,ti,ch,c,ca)
               ON CONFLICT(id) DO NOTHING`,
              [
                versionRows.map((r) => r[0]),
                versionRows.map((r) => r[1]),
                versionRows.map((r) => r[2]),
                versionRows.map((r) => r[3]),
                versionRows.map((r) => r[4]),
                versionRows.map((r) => r[5]),
              ],
            );
          }
          if (boardRows.length) {
            await tx.query(
              `INSERT INTO board_elements(id,page_id,type,x,y,w,h,z,props,
                 created_at,updated_at)
               SELECT i,p,ty,x,y,w,h,z,pr::jsonb,ca,ua
               FROM unnest($1::text[],$2::text[],$3::text[],
                 $4::double precision[],$5::double precision[],
                 $6::double precision[],$7::double precision[],
                 $8::double precision[],$9::text[],$10::bigint[],
                 $11::bigint[]) AS u(i,p,ty,x,y,w,h,z,pr,ca,ua)
               ON CONFLICT(id) DO NOTHING`,
              [
                boardRows.map((r) => r[0]),
                boardRows.map((r) => r[1]),
                boardRows.map((r) => r[2]),
                boardRows.map((r) => r[3]),
                boardRows.map((r) => r[4]),
                boardRows.map((r) => r[5]),
                boardRows.map((r) => r[6]),
                boardRows.map((r) => r[7]),
                boardRows.map((r) => r[8]),
                boardRows.map((r) => r[9]),
                boardRows.map((r) => r[10]),
              ],
            );
          }
          await tx.query(
            "DELETE FROM page_links WHERE source_page_id = ANY($1)",
            [items.map((it) => it.targetId)],
          );
          if (linkRows.length) {
            await tx.query(
              `INSERT INTO page_links(source_page_id,target_page_id,context)
               SELECT * FROM unnest($1::text[],$2::text[],$3::text[])
               ON CONFLICT DO NOTHING`,
              [
                linkRows.map((r) => r[0]),
                linkRows.map((r) => r[1]),
                linkRows.map((r) => r[2]),
              ],
            );
          }
          await reindexPagesBatch(
            tx,
            items.map((it) => ({
              page: pageRowById.get(it.targetId)!,
              content: it.content,
            })),
          );
          await bumpAccessVersion(tx, wsId);
        });
        report.created += items.length;
        for (const it of items) {
          report.commentsCreated += await importPageComments(
            wsId, it.targetId, it.entry.comments, me(req).id,
          );
        }
      };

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
        const contentJson = canonJson(content);
        const existing = existingById.get(srcId);
        const seen = seenInImport.get(srcId);
        let targetId = srcId;
        let title = (meta.title as string) ?? "";
        if (existing || seen) {
          // 与旧逐页语义一致：DB 有既有页时只与它比；
          // 无既有页时与本 payload 先落库的同 id 条目比。
          const identical = existing
            ? existing.workspace_id === wsId &&
              (existing.title as string) === title &&
              (existingContentJson.get(srcId) ?? "[]") === contentJson
            : seen!.title === title && seen!.contentJson === contentJson;
          if (identical) {
            idMap.set(srcId, srcId);
            report.skipped++;
            // identical 页可能是他人的 private 页：无 edit 权限不往里塞评论
            if ((await pageAccessById(me(req).id, srcId)) === "edit") {
              report.commentsCreated += await importPageComments(
                wsId, srcId, entry.comments, me(req).id,
              );
            } else if (Array.isArray(entry.comments)) {
              report.commentsSkipped += entry.comments.length;
            }
            continue;
          }
          targetId = randomUUID();
          title = `${title || "无标题"}（冲突副本）`;
          report.conflicts.push({ id: srcId, title: (meta.title as string) ?? "", copyId: targetId });
        }
        idMap.set(srcId, targetId);
        seenInImport.set(srcId, { title, contentJson });
        chunk.push({
          entry,
          meta,
          targetId,
          title,
          content,
          cover,
          parentId: remap(meta.parentId),
          databaseId: remap(meta.databaseId),
        });
        if (chunk.length >= 100) await flushChunk();
      }
      await flushChunk();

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
  // maxPayload：单帧上限 8MB（Yjs 文档更新足够），防超大帧耗内存
  const wss = new WebSocketServer({ noServer: true, maxPayload: 8 * 1024 * 1024 });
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
  /**
   * 邀请名额原子占用：条件 UPDATE 一步完成校验+计数（未撤销/未过期/
   * uses<max_uses），并发接受不会超发。占用失败抛错，调用方事务回滚。
   */
  async function claimInviteUse(tx: Db, inviteId: string): Promise<void> {
    const rows = await tx.query<Row>(
      `UPDATE workspace_invites SET uses=uses+1
       WHERE id=$1 AND revoked_at IS NULL
         AND (expires_at IS NULL OR expires_at >= $2)
         AND (max_uses IS NULL OR uses < max_uses)
       RETURNING id`,
      [inviteId, now()],
    );
    if (!rows[0]) {
      throw new ApiError(403, "invite_exhausted", "邀请链接已达使用上限或已失效");
    }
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
        await claimInviteUse(tx, inv.id as string);
        const ins = await tx.query<Row>(
          `INSERT INTO workspace_members(workspace_id,user_id,role,created_at)
           VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING user_id`,
          [wsId, userId, inv.role, now()],
        );
        // 并发下已被加为成员：退还刚占的名额
        if (!ins[0]) {
          await tx.query(
            "UPDATE workspace_invites SET uses=GREATEST(uses-1,0) WHERE id=$1",
            [inv.id],
          );
        }
        await bumpAccessVersion(tx, wsId);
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
        from: process.env.SMTP_FROM ?? process.env.SMTP_USER ?? "migu@localhost",
        to,
        subject: `邀请你加入「${workspaceName}」· 迷谷 MIGU`,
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
      await bumpAccessVersion(tx, page.workspace_id as string);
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
      if (b.password.length < 6) throw bad("分享密码至少 6 位");
      assertPasswordBytes(b.password);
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
    const base = publicBase(req);
    return {
      share: { enabled, hasPassword: Boolean(passwordHash), expiresAt, allowComments },
      ...(token
        ? { token, path: `/s/${token}`, ...(base ? { url: `${base}/s/${token}` } : {}) }
        : {}),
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
  function renderInline(content: unknown, depth = 0): string {
    if (!Array.isArray(content) || depth > 32) return "";
    return content
      .map((item) => {
        const it = item as Row;
        if (it.type === "pageLink") return `<span class="plink">📄 页面链接</span>`;
        if (it.type === "link") {
          const href = safeHref(it.href);
          // javascript: 等危险协议只渲染文本，不出链接
          return href
            ? `<a href="${esc(href)}" rel="noopener noreferrer">${renderInline(it.content, depth + 1)}</a>`
            : renderInline(it.content, depth + 1);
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
  function renderBlocks(
    blocks: unknown,
    depth = 0,
    attachmentUrls?: Map<string, string>,
  ): string {
    if (!Array.isArray(blocks) || depth > 64) return "";
    return blocks
      .map((raw) => {
        const b = raw as Row;
        const props = (b.props ?? {}) as Row;
        const inner = renderInline(b.content);
        const children = b.children
          ? renderBlocks(b.children, depth + 1, attachmentUrls)
          : "";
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
          case "image": {
            // 附件引用（attachment:<id> 或本站签名 URL）在分享 SSR
            // 时现签：s3 给预签名短时 URL，权限随分享页本身判定，
            // 正文里不落长效外链。解析不到（跨工作区/已删）不渲染。
            const rawUrl = typeof props.url === "string" ? props.url : "";
            const attId =
              rawUrl.match(/^attachment:([0-9a-fA-F-]{36})$/)?.[1] ??
              rawUrl.match(/\/api\/attachments\/([0-9a-fA-F-]{36})/)?.[1];
            const src = attId
              ? (attachmentUrls?.get(attId) ?? null)
              : safeHref(props.url);
            return src ? `<img src="${esc(src)}" alt="${esc(props.caption ?? "")}">` : "";
          }
          case "table": {
            const content = b.content as Row | undefined;
            const rows = Array.isArray(content?.rows) ? (content.rows as Row[]) : [];
            const trs = rows
              .map((r) => {
                const cells = Array.isArray(r.cells) ? (r.cells as unknown[]) : [];
                return `<tr>${cells
                  .map((c) => {
                    const cell = c as Row;
                    return `<td>${renderInline(Array.isArray(c) ? c : cell.content, depth + 1)}</td>`;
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
<title>${esc(title || "无标题")} · 迷谷 MIGU</title>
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
footer{margin-top:64px;color:rgba(55,53,47,.62);font-size:13px}
.gate{max-width:360px;margin:18vh auto;text-align:center}
.gate input{width:100%;padding:10px 12px;border:1px solid rgba(55,53,47,.2);border-radius:8px;font-size:15px;box-sizing:border-box}
.gate button{margin-top:12px;width:100%;padding:10px;border:none;border-radius:8px;background:#d63a2a;color:#fff;font-size:15px;cursor:pointer}
.err{color:#d63a2a;font-size:14px}
.comments{margin-top:56px;border-top:1px solid rgba(55,53,47,.12);padding-top:24px}
.comments h2{font-size:18px;margin:0 0 16px}
.comment{margin:0 0 18px}
.comment .meta{font-size:13px;color:rgba(55,53,47,.68);margin-bottom:2px}
.comment .who{font-weight:600;color:#37352f}
.comment .quote{border-left:3px solid rgba(55,53,47,.2);padding:2px 10px;color:rgba(55,53,47,.6);font-size:14px;margin:4px 0}
.comment .reply{margin-left:28px}
.comment p{margin:2px 0;white-space:pre-wrap;word-break:break-word}
.resolved-tag{font-size:12px;background:rgba(5,150,105,.12);color:#047857;border-radius:4px;padding:1px 6px}
.comment-form{display:grid;gap:8px;margin-top:20px}
.comment-form input,.comment-form textarea{padding:10px 12px;border:1px solid rgba(55,53,47,.2);border-radius:8px;font-size:15px;font-family:inherit;box-sizing:border-box;width:100%}
.comment-form button{padding:10px;border:none;border-radius:8px;background:#d63a2a;color:#fff;font-size:15px;cursor:pointer;justify-self:start;padding-left:22px;padding-right:22px}
@media (prefers-color-scheme:dark){
body{background:#191919;color:rgba(255,255,255,.85);color-scheme:dark}
blockquote{border-left-color:rgba(255,255,255,.3);color:rgba(255,255,255,.72)}
pre{background:#252525}code{background:rgba(255,255,255,.09)}pre code{background:none}
td{border-color:rgba(255,255,255,.16)}hr{border-top-color:rgba(255,255,255,.16)}
.plink{background:rgba(255,255,255,.09)}footer{color:rgba(255,255,255,.55)}
.gate input{background:#252525;border-color:rgba(255,255,255,.25);color:rgba(255,255,255,.9)}
.err{color:#f08a76}.comments{border-top-color:rgba(255,255,255,.16)}
.comment .meta{color:rgba(255,255,255,.6)}.comment .who{color:rgba(255,255,255,.9)}
.comment .quote{border-left-color:rgba(255,255,255,.3);color:rgba(255,255,255,.68)}
.resolved-tag{background:rgba(127,214,164,.16);color:#7fd6a4}
.comment-form input,.comment-form textarea{background:#252525;border-color:rgba(255,255,255,.25);color:rgba(255,255,255,.9)}
}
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
  // cookie 名按分享 token 分开：多条密码分享互不覆盖
  const shareCookieName = (sh: Row) =>
    `mg_share_${(sh.token_hash as string).slice(0, 12)}`;
  function shareUnlocked(req: FastifyRequest, sh: Row): boolean {
    if (!sh.password_hash) return true;
    const cookie = req.headers.cookie ?? "";
    const m = cookie.match(new RegExp(`(?:^|;\\s*)${shareCookieName(sh)}=([^;]+)`));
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
    // 分享 SSR 现签附件：只签本工作区附件（防正文里塞别的工作区
    // 附件 id 借分享页读出），s3 预签名/local 签名/external 原样。
    const attachmentUrls = new Map<string, string>();
    {
      const ids = [
        ...new Set(
          [...JSON.stringify(content ?? []).matchAll(
            /(?:attachment:|\/api\/attachments\/)([0-9a-fA-F-]{36})/g,
          )].map((m) => m[1]),
        ),
      ].slice(0, 200);
      if (ids.length) {
        const rows = await db.query<Row>(
          "SELECT * FROM attachments WHERE id = ANY($1) AND workspace_id=$2",
          [ids, sh.workspace_id],
        );
        for (const att of rows) {
          const url =
            (await attachmentReadUrl(att)) ??
            (await signedAttachmentUrl(att.id as string));
          attachmentUrls.set(att.id as string, url);
        }
      }
    }
    const title = (sh.title as string) || "无标题";
    const descRows = await db.query<Row>(
      "SELECT body_text FROM search_pages WHERE page_id=$1",
      [sh.page_id],
    );
    const desc = (descRows[0]?.body_text as string) ?? "";
    const commentsHtml = sh.allow_comments
      ? renderPublicComments(await listCommentThreads(sh.page_id as string), token)
      : "";
    // 分享访问事件：只在真正渲染出正文时派发（密码门/失效链接不算访问）；
    // 数据只带页面标识，不带访问者 IP/UA。
    fireWebhook(sh.workspace_id as string, "share.viewed", {
      pageId: sh.page_id, title,
    });
    return reply.type("text/html").send(
      publicHtml(
        title,
        `<main>${sh.icon ? `<div style="font-size:56px">${esc(sh.icon)}</div>` : ""}
<h1 class="page-title">${esc(title)}</h1>${renderBlocks(content, 0, attachmentUrls)}${commentsHtml}
<footer>由 迷谷 MIGU 分享${sh.allow_comments ? "" : " · 只读"}</footer></main>`,
        desc,
      ),
    );
  });
  // 密码尝试限速：每 IP 每分钟 10 次（全局限速太宽，挡不住在线猜密码）
  const sharePasswordLimit = {
    config: { rateLimit: { max: 10, timeWindow: "1 minute" } },
  };
  app.post("/s/:token", sharePasswordLimit, async (req, reply) => {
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
      .header(
        "set-cookie",
        `${shareCookieName(sh)}=${shareCookie(sh)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=86400${isHttps(req) ? "; Secure" : ""}`,
      )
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
  /**
   * 绑定上行导入评论：同 id 跳过（幂等）；作者一律强制为导入者
   * （id 与显示名都取导入者账号，不采信导入包里的 authorId/authorName，
   * 防冒充他人发言）；提及过滤成员；线程 id 已属其他页面则整条跳过。
   */
  async function importPageComments(
    workspaceId: string,
    pageId: string,
    raw: unknown,
    importerId: string,
  ): Promise<number> {
    if (!Array.isArray(raw)) return 0;
    const importer = await db.query<Row>(
      "SELECT name, email FROM users WHERE id=$1",
      [importerId],
    );
    const importerName =
      (importer[0]?.name as string) ||
      ((importer[0]?.email as string) ?? "").split("@")[0] ||
      "我";
    let created = 0;
    for (const entry of raw as Row[]) {
      const threadId = entry.id as string;
      if (!threadId) continue;
      const t = now();
      const existingThread = await db.query<Row>(
        "SELECT page_id FROM comment_threads WHERE id=$1",
        [threadId],
      );
      if (existingThread[0] && existingThread[0].page_id !== pageId) continue;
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
        const rows = await db.query<Row>(
          `INSERT INTO comments(id,thread_id,page_id,block_id,author_id,author_name,
             body,mentions,created_at,updated_at)
           VALUES($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$9)
           ON CONFLICT(id) DO NOTHING RETURNING id`,
          [
            c.id, threadId, pageId,
            (c.blockId as string | null) ?? (entry.blockId as string | null) ?? null,
            importerId,
            importerName.slice(0, 80),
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
    let createdComment: Comment | null = null;
    await db.tx(async (tx) => {
      await tx.query(
        `INSERT INTO comment_threads(id,page_id,block_id,block_quote,created_at,updated_at)
         VALUES($1,$2,$3,$4,$5,$5)`,
        [threadId, id, blockId, blockQuote, t],
      );
      createdComment = await insertCommentRow(tx, {
        threadId, pageId: id, blockId,
        authorId: me(req).id, authorName: authorNameOf(req),
        body: text, mentions,
      });
    });
    emit(req, page.workspace_id as string, "comment", id);
    fireWebhook(page.workspace_id as string, "comment.created", {
      pageId: id, pageTitle: page.title, threadId,
      commentId: (createdComment as Comment | null)?.id, body: text, blockId,
      authorId: me(req).id, authorName: authorNameOf(req), mentions,
    });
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
    fireWebhook(page.workspace_id as string, "comment.created", {
      pageId: id, pageTitle: page.title, threadId,
      commentId: comment.id, body: text, blockId: comment.blockId,
      authorId: me(req).id, authorName: authorNameOf(req), mentions,
      reply: true,
    });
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
    const link = `${publicBase(req) || "http://localhost"}/invite/${token}`;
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
    // 耗尽/撤销/过期与不存在同回 404，不确认邀请曾经存在；
    // 并发竞态下原子占用失败回 403 invite_exhausted（见 claimInviteUse）。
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
    const secret = `mgk_${randomBytes(24).toString("base64url")}`;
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
    return {
      registrationOpen: await registrationOpen(),
      trashRetentionDays: await trashRetentionDays(),
    };
  });
  app.put("/api/admin/settings", async (req) => {
    requireInstanceAdmin(req);
    const b = body(req);
    if (b.registrationOpen !== undefined) {
      await db.query(
        `INSERT INTO kv(key,value) VALUES('registration_open',$1)
         ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value`,
        [String(b.registrationOpen === true)],
      );
    }
    let purged = 0;
    if (b.trashRetentionDays !== undefined) {
      const days = b.trashRetentionDays;
      if (
        typeof days !== "number" ||
        !Number.isInteger(days) ||
        days < 0 ||
        days > 3650
      ) {
        throw bad("trashRetentionDays 须为 0–3650 的整数（0=关闭自动清理）");
      }
      await db.query(
        `INSERT INTO kv(key,value) VALUES('trash_retention_days',$1)
         ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value`,
        [String(days)],
      );
      purged = await purgeExpiredTrash().catch(() => 0);
    }
    return {
      ok: true,
      registrationOpen: await registrationOpen(),
      trashRetentionDays: await trashRetentionDays(),
      purged,
    };
  });
  /* MCP 审计日志（实例管理员可见）：远程 MCP 每次 tools/call 一行 */
  app.get("/api/admin/mcp-audit", async (req) => {
    requireInstanceAdmin(req);
    const rawLimit = Number((req.query as Row)?.limit);
    const limit =
      Number.isFinite(rawLimit) && rawLimit > 0
        ? Math.min(500, Math.floor(rawLimit))
        : 100;
    const rows = await db.query<Row>(
      `SELECT a.*, k.prefix AS key_prefix, k.name AS key_name
       FROM mcp_audit_log a LEFT JOIN api_keys k ON k.id = a.api_key_id
       ORDER BY a.created_at DESC LIMIT $1`,
      [limit],
    );
    return {
      entries: rows.map((r) => ({
        id: r.id,
        userId: r.user_id,
        userEmail: r.user_email,
        apiKeyId: r.api_key_id,
        keyPrefix: r.key_prefix ?? null,
        keyName: r.key_name ?? null,
        tool: r.tool,
        status: r.status,
        detail: r.detail,
        createdAt: Number(r.created_at),
      })),
    };
  });

  /* ---------- P2c Webhook 管理（owner/admin） ----------
   * secret 仅创建（或 PATCH regenerateSecret 轮换）时返回一次，列表不回显；
   * 创建时可自带 secret（≥8 字符），不带则服务端生成 whsec_ 前缀密钥。 */
  function mapWebhook(r: Row, includeSecret = false) {
    return {
      id: r.id as string,
      workspaceId: r.workspace_id as string,
      url: r.url as string,
      events: asJson<string[]>(r.events, []),
      enabled: Boolean(r.enabled),
      createdBy: (r.created_by as string | null) ?? null,
      createdAt: Number(r.created_at),
      ...(includeSecret ? { secret: r.secret as string } : {}),
    };
  }
  async function validWebhookUrl(raw: unknown): Promise<string> {
    if (typeof raw !== "string" || raw.length > 2000) throw bad("url 不合法");
    let u: URL;
    try {
      u = new URL(raw);
    } catch {
      throw bad("url 不合法");
    }
    if (u.protocol !== "http:" && u.protocol !== "https:") {
      throw bad("url 只支持 http/https");
    }
    if (u.username || u.password) throw bad("url 里不能带账号密码");
    if (!allowPrivateWebhooks()) {
      // SSRF：内网/元数据/DNS 解析到内网拒绝（剪藏同套校验）；
      // 自托管内网自动化须服务端显式 ALLOW_PRIVATE_WEBHOOKS=1。
      try {
        await assertPublicUrlAllowed(raw, { purpose: "Webhook 派发" });
      } catch (e) {
        if (e instanceof ClipError) {
          throw new ApiError(
            e.status,
            "webhook_url_blocked",
            `${e.message}。若这是你自托管的内网服务，请在服务端设置 ALLOW_PRIVATE_WEBHOOKS=1 后重试`,
          );
        }
        throw e;
      }
    }
    return raw;
  }
  function validWebhookEvents(raw: unknown): string[] {
    if (!Array.isArray(raw) || raw.some((e) => typeof e !== "string")) {
      throw bad("events 不合法");
    }
    const events = [...new Set(raw as string[])];
    for (const e of events) {
      if (!(WEBHOOK_EVENT_TYPES as readonly string[]).includes(e)) {
        throw bad(`未知事件 ${e}`);
      }
    }
    return events;
  }
  async function getWebhookRow(id: string): Promise<Row> {
    const rows = await db.query<Row>("SELECT * FROM webhooks WHERE id=$1", [id]);
    if (!rows[0]) throw notFound("Webhook");
    return rows[0];
  }

  app.get("/api/workspaces/:id/webhooks", async (req) => {
    const { id } = req.params as { id: string };
    await requireRole(req, id, "admin");
    const rows = await db.query<Row>(
      "SELECT * FROM webhooks WHERE workspace_id=$1 ORDER BY created_at",
      [id],
    );
    return { webhooks: rows.map((r) => mapWebhook(r)) };
  });
  app.post("/api/workspaces/:id/webhooks", async (req, reply) => {
    const { id } = req.params as { id: string };
    await requireRole(req, id, "admin");
    const b = body(req);
    const url = await validWebhookUrl(b.url);
    const events =
      b.events === undefined
        ? WEBHOOK_EVENT_TYPES.filter((e) => e !== "ping")
        : validWebhookEvents(b.events);
    let secret: string;
    if (b.secret === undefined || b.secret === null || b.secret === "") {
      secret = "whsec_" + randomBytes(24).toString("base64url");
    } else if (typeof b.secret === "string" && b.secret.length >= 8 && b.secret.length <= 200) {
      secret = b.secret;
    } else {
      throw bad("secret 须为 8–200 字符");
    }
    const rows = await db.query<Row>(
      `INSERT INTO webhooks(id,workspace_id,url,events,secret,enabled,created_by,created_at)
       VALUES($1,$2,$3,$4::jsonb,$5,$6,$7,$8) RETURNING *`,
      [
        randomUUID(), id, url, JSON.stringify(events), secret,
        b.enabled !== false, me(req).id, now(),
      ],
    );
    return reply.code(201).send({ webhook: mapWebhook(rows[0], true) });
  });
  app.patch("/api/webhooks/:id", async (req) => {
    const { id } = req.params as { id: string };
    const hook = await getWebhookRow(id);
    await requireRole(req, hook.workspace_id as string, "admin");
    const b = body(req);
    const sets: string[] = [];
    const params: unknown[] = [];
    const push = (col: string, val: unknown, jsonb = false) => {
      params.push(val);
      sets.push(`${col}=$${params.length}${jsonb ? "::jsonb" : ""}`);
    };
    if (b.url !== undefined) push("url", await validWebhookUrl(b.url));
    if (b.events !== undefined) {
      push("events", JSON.stringify(validWebhookEvents(b.events)), true);
    }
    if (b.enabled !== undefined) {
      if (typeof b.enabled !== "boolean") throw bad("enabled 不合法");
      push("enabled", b.enabled);
    }
    let newSecret: string | null = null;
    if (b.regenerateSecret === true) {
      newSecret = "whsec_" + randomBytes(24).toString("base64url");
      push("secret", newSecret);
    } else if (b.secret !== undefined) {
      if (typeof b.secret !== "string" || b.secret.length < 8 || b.secret.length > 200) {
        throw bad("secret 须为 8–200 字符");
      }
      push("secret", b.secret);
    }
    if (!sets.length) return { webhook: mapWebhook(hook) };
    params.push(id);
    const rows = await db.query<Row>(
      `UPDATE webhooks SET ${sets.join(",")} WHERE id=$${params.length} RETURNING *`,
      params,
    );
    return { webhook: mapWebhook(rows[0], newSecret !== null) };
  });
  app.delete("/api/webhooks/:id", async (req) => {
    const { id } = req.params as { id: string };
    const hook = await getWebhookRow(id);
    await requireRole(req, hook.workspace_id as string, "admin");
    await db.query("DELETE FROM webhooks WHERE id=$1", [id]);
    return { ok: true };
  });
  app.post("/api/webhooks/:id/test", async (req) => {
    const { id } = req.params as { id: string };
    const hook = await getWebhookRow(id);
    await requireRole(req, hook.workspace_id as string, "admin");
    // 测试投递不受 enabled/订阅限制，方便先验连通与签名再启用
    const deliveryId = await deliverWebhook(hook, "ping", {
      webhookId: id, actorId: me(req).id, message: "迷谷 Webhook 测试",
    });
    return { ok: true, deliveryId };
  });
  app.get("/api/workspaces/:id/webhook-deliveries", async (req) => {
    const { id } = req.params as { id: string };
    await requireRole(req, id, "admin");
    const q = req.query as Row;
    const limit = Math.min(200, Math.max(1, Number(q?.limit ?? 50) || 50));
    const webhookId = typeof q?.webhookId === "string" ? q.webhookId : null;
    const rows = webhookId
      ? await db.query<Row>(
          `SELECT * FROM webhook_deliveries
           WHERE workspace_id=$1 AND webhook_id=$2
           ORDER BY created_at DESC LIMIT $3`,
          [id, webhookId, limit],
        )
      : await db.query<Row>(
          `SELECT * FROM webhook_deliveries WHERE workspace_id=$1
           ORDER BY created_at DESC LIMIT $2`,
          [id, limit],
        );
    return {
      deliveries: rows.map((r) => ({
        id: r.id, webhookId: r.webhook_id, workspaceId: r.workspace_id,
        eventType: r.event_type, payload: asJson(r.payload, {}),
        status: r.status, attempts: Number(r.attempts),
        lastStatusCode: r.last_status_code === null ? null : Number(r.last_status_code),
        lastError: (r.last_error as string | null) ?? null,
        createdAt: Number(r.created_at), updatedAt: Number(r.updated_at),
      })),
    };
  });

  /* ---------- P2c 自动化规则管理（member 可读、admin/owner 可写） ---------- */
  function mapAutomationRule(r: Row) {
    return {
      id: r.id as string,
      workspaceId: r.workspace_id as string,
      databaseId: r.database_id as string,
      name: r.name as string,
      trigger: asJson(r.trigger, {}),
      actions: asJson(r.actions, []),
      enabled: Boolean(r.enabled),
      createdBy: (r.created_by as string | null) ?? null,
      createdAt: Number(r.created_at),
    };
  }
  function validTrigger(raw: unknown): { propertyId: string; toValue: unknown } {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw bad("trigger 不合法");
    }
    const t = raw as Record<string, unknown>;
    if (typeof t.propertyId !== "string" || !t.propertyId || t.propertyId.length > 100) {
      throw bad("trigger.propertyId 不合法");
    }
    const v = t.toValue;
    if (v !== null && !["string", "number", "boolean"].includes(typeof v)) {
      throw bad("trigger.toValue 只支持字符串/数字/布尔/null");
    }
    if (typeof v === "string" && v.length > 1000) throw bad("trigger.toValue 过长");
    return { propertyId: t.propertyId, toValue: v ?? null };
  }
  function validActions(raw: unknown): Record<string, unknown>[] {
    if (!Array.isArray(raw) || raw.length === 0 || raw.length > 20) {
      throw bad("actions 须为 1–20 个动作的数组");
    }
    return raw.map((a) => {
      if (!a || typeof a !== "object" || Array.isArray(a)) throw bad("action 不合法");
      const act = a as Record<string, unknown>;
      if (act.type === "comment") {
        if (typeof act.text !== "string" || !act.text.trim() || act.text.length > 2000) {
          throw bad("comment 动作须带 1–2000 字 text");
        }
        return { type: "comment", text: act.text };
      }
      if (act.type === "set_property") {
        if (typeof act.propertyId !== "string" || !act.propertyId) {
          throw bad("set_property 动作须带 propertyId");
        }
        const v = act.value ?? null;
        const scalar = (x: unknown) =>
          x === null || ["string", "number", "boolean"].includes(typeof x);
        if (!scalar(v) && !(Array.isArray(v) && v.every(scalar))) {
          throw bad("set_property.value 不合法");
        }
        return { type: "set_property", propertyId: act.propertyId, value: v };
      }
      if (act.type === "webhook") {
        if (act.url !== undefined) {
          throw bad("webhook 动作不直发 URL，请在工作区 Webhook 里订阅 automation.triggered");
        }
        return { type: "webhook" };
      }
      throw bad(`未知动作类型 ${String(act.type)}`);
    });
  }
  async function validRuleDatabase(workspaceId: string, databaseId: unknown) {
    if (typeof databaseId !== "string" || !databaseId) throw bad("databaseId 不合法");
    const page = await getPageRow(databaseId);
    if (page.workspace_id !== workspaceId) throw bad("数据库不在本工作区");
    if (page.kind !== "database") throw bad("databaseId 不是数据库页");
    return databaseId;
  }

  app.get("/api/workspaces/:id/automation-rules", async (req) => {
    const { id } = req.params as { id: string };
    await requireRole(req, id, "member");
    const rows = await db.query<Row>(
      "SELECT * FROM automation_rules WHERE workspace_id=$1 ORDER BY created_at",
      [id],
    );
    return { rules: rows.map(mapAutomationRule) };
  });
  app.post("/api/workspaces/:id/automation-rules", async (req, reply) => {
    const { id } = req.params as { id: string };
    await requireRole(req, id, "admin");
    const b = body(req);
    const databaseId = await validRuleDatabase(id, b.databaseId);
    const name = (optStr(b, "name", 200) ?? "") as string;
    const trigger = validTrigger(b.trigger);
    const actions = validActions(b.actions);
    const rows = await db.query<Row>(
      `INSERT INTO automation_rules(id,workspace_id,database_id,name,trigger,actions,enabled,created_by,created_at)
       VALUES($1,$2,$3,$4,$5::jsonb,$6::jsonb,$7,$8,$9) RETURNING *`,
      [
        randomUUID(), id, databaseId, name, JSON.stringify(trigger),
        JSON.stringify(actions), b.enabled !== false, me(req).id, now(),
      ],
    );
    return reply.code(201).send({ rule: mapAutomationRule(rows[0]) });
  });
  app.patch("/api/automation-rules/:id", async (req) => {
    const { id } = req.params as { id: string };
    const rows0 = await db.query<Row>(
      "SELECT * FROM automation_rules WHERE id=$1",
      [id],
    );
    if (!rows0[0]) throw notFound("自动化规则");
    const rule = rows0[0];
    await requireRole(req, rule.workspace_id as string, "admin");
    const b = body(req);
    const sets: string[] = [];
    const params: unknown[] = [];
    const push = (col: string, val: unknown, jsonb = false) => {
      params.push(val);
      sets.push(`${col}=$${params.length}${jsonb ? "::jsonb" : ""}`);
    };
    if (b.name !== undefined) {
      const name = optStr(b, "name", 200);
      if (name === null) throw bad("name 不合法");
      push("name", name);
    }
    if (b.databaseId !== undefined) {
      push("database_id", await validRuleDatabase(rule.workspace_id as string, b.databaseId));
    }
    if (b.trigger !== undefined) {
      push("trigger", JSON.stringify(validTrigger(b.trigger)), true);
    }
    if (b.actions !== undefined) {
      push("actions", JSON.stringify(validActions(b.actions)), true);
    }
    if (b.enabled !== undefined) {
      if (typeof b.enabled !== "boolean") throw bad("enabled 不合法");
      push("enabled", b.enabled);
    }
    if (!sets.length) return { rule: mapAutomationRule(rule) };
    params.push(id);
    const rows = await db.query<Row>(
      `UPDATE automation_rules SET ${sets.join(",")} WHERE id=$${params.length} RETURNING *`,
      params,
    );
    return { rule: mapAutomationRule(rows[0]) };
  });
  app.delete("/api/automation-rules/:id", async (req) => {
    const { id } = req.params as { id: string };
    const rows = await db.query<Row>(
      "SELECT workspace_id FROM automation_rules WHERE id=$1",
      [id],
    );
    if (!rows[0]) throw notFound("自动化规则");
    await requireRole(req, rows[0].workspace_id as string, "admin");
    await db.query("DELETE FROM automation_rules WHERE id=$1", [id]);
    return { ok: true };
  });
  app.get("/api/workspaces/:id/automation-logs", async (req) => {
    const { id } = req.params as { id: string };
    await requireRole(req, id, "member");
    const limit = Math.min(
      200,
      Math.max(1, Number((req.query as Row)?.limit ?? 50) || 50),
    );
    const rows = await db.query<Row>(
      `SELECT * FROM automation_logs WHERE workspace_id=$1
       ORDER BY created_at DESC LIMIT $2`,
      [id, limit],
    );
    return {
      logs: rows.map((r) => ({
        id: r.id, ruleId: r.rule_id, workspaceId: r.workspace_id,
        rowPageId: (r.row_page_id as string | null) ?? null,
        status: r.status, detail: r.detail,
        createdAt: Number(r.created_at),
      })),
    };
  });

  /* ---------- P2c 联机向量索引 ----------
   * 向量以 JSON 数组落 page_embeddings（pgvector 需扩展、PGlite 不支持），
   * 搜索时服务端拉取工作区全部块做余弦排序并按页面级权限过滤；
   * 工作区量级（万块内）足够，量大后可换 pgvector 而接口不变。
   * 写入整页全量替换（member+ 页面权限）；搜索/状态 viewer 可用。 */
  function validEmbedding(raw: unknown): number[] {
    if (
      !Array.isArray(raw) ||
      raw.length === 0 ||
      raw.length > 8192 ||
      raw.some((n) => typeof n !== "number" || !Number.isFinite(n))
    ) {
      throw bad("embedding 须为 1–8192 个有限数字的数组");
    }
    return raw as number[];
  }

  app.post("/api/pages/:id/embeddings", async (req) => {
    const { id } = req.params as { id: string };
    const page = await requirePageRole(req, id, "member");
    const b = body(req);
    const model = reqStr(b, "model", 200).trim();
    if (!model) throw bad("model 不能为空");
    if (!Array.isArray(b.chunks) || b.chunks.length > 1000) {
      throw bad("chunks 须为至多 1000 块的数组");
    }
    const chunks = (b.chunks as unknown[]).map((c) => {
      if (!c || typeof c !== "object" || Array.isArray(c)) throw bad("chunk 不合法");
      const chunk = c as Record<string, unknown>;
      if (typeof chunk.text !== "string" || chunk.text.length > 20000) {
        throw bad("chunk.text 不合法");
      }
      return { text: chunk.text, embedding: validEmbedding(chunk.embedding) };
    });
    const dim = chunks[0]?.embedding.length;
    if (chunks.some((c) => c.embedding.length !== dim)) {
      throw bad("同一页各块向量维度须一致");
    }
    const t = now();
    await db.tx(async (tx) => {
      await tx.query("DELETE FROM page_embeddings WHERE page_id=$1", [id]);
      for (let i = 0; i < chunks.length; i++) {
        await tx.query(
          `INSERT INTO page_embeddings(page_id,workspace_id,chunk_index,chunk_text,embedding,model,updated_at)
           VALUES($1,$2,$3,$4,$5::jsonb,$6,$7)`,
          [
            id, page.workspace_id, i, chunks[i].text,
            JSON.stringify(chunks[i].embedding), model, t,
          ],
        );
      }
    });
    return { ok: true, pageId: id, chunks: chunks.length, model };
  });
  app.delete("/api/pages/:id/embeddings", async (req) => {
    const { id } = req.params as { id: string };
    await requirePageRole(req, id, "member");
    const rows = await db.query<Row>(
      "DELETE FROM page_embeddings WHERE page_id=$1 RETURNING page_id",
      [id],
    );
    return { ok: true, deleted: rows.length };
  });
  app.post("/api/workspaces/:id/embeddings/search", async (req) => {
    const { id } = req.params as { id: string };
    await requireRole(req, id, "viewer");
    const b = body(req);
    const query = validEmbedding(b.embedding);
    const limit = Math.min(50, Math.max(1, Number(b.limit ?? 10) || 10));
    const model =
      typeof b.model === "string" && b.model ? b.model.slice(0, 200) : null;
    const rows = model
      ? await db.query<Row>(
          `SELECT e.page_id, e.chunk_index, e.chunk_text, e.embedding, e.model, p.title
           FROM page_embeddings e JOIN pages p ON p.id = e.page_id
           WHERE e.workspace_id=$1 AND e.model=$2 AND p.deleted_at IS NULL`,
          [id, model],
        )
      : await db.query<Row>(
          `SELECT e.page_id, e.chunk_index, e.chunk_text, e.embedding, e.model, p.title
           FROM page_embeddings e JOIN pages p ON p.id = e.page_id
           WHERE e.workspace_id=$1 AND p.deleted_at IS NULL`,
          [id],
        );
    const acc = await accessMap(me(req).id, id);
    const queryNorm = Math.sqrt(query.reduce((s, n) => s + n * n, 0));
    const hits: {
      pageId: string; title: string; chunkText: string;
      chunkIndex: number; model: string; score: number;
    }[] = [];
    if (queryNorm > 0) {
      for (const r of rows) {
        if (!acc.get(r.page_id as string)) continue;
        const vec = asJson<number[]>(r.embedding, []);
        if (vec.length !== query.length) continue;
        let dot = 0;
        let norm = 0;
        for (let i = 0; i < vec.length; i++) {
          dot += vec[i] * query[i];
          norm += vec[i] * vec[i];
        }
        if (norm === 0) continue;
        hits.push({
          pageId: r.page_id as string,
          title: r.title as string,
          chunkText: r.chunk_text as string,
          chunkIndex: Number(r.chunk_index),
          model: r.model as string,
          score: dot / (Math.sqrt(norm) * queryNorm),
        });
      }
    }
    hits.sort((a, b2) => b2.score - a.score);
    return { hits: hits.slice(0, limit) };
  });
  app.get("/api/workspaces/:id/embeddings/status", async (req) => {
    const { id } = req.params as { id: string };
    await requireRole(req, id, "viewer");
    // 按页面级权限过滤计数，不泄露无权页的存在
    const rows = await db.query<Row>(
      `SELECT page_id, model, COUNT(*)::int AS chunks
       FROM page_embeddings WHERE workspace_id=$1
       GROUP BY page_id, model`,
      [id],
    );
    const acc = await accessMap(me(req).id, id);
    const visible = rows.filter((r) => acc.get(r.page_id as string));
    const models = [...new Set(visible.map((r) => r.model as string))].sort();
    return {
      pages: new Set(visible.map((r) => r.page_id as string)).size,
      chunks: visible.reduce((s, r) => s + Number(r.chunks), 0),
      models,
      model: models[0] ?? null,
    };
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

  // 搜索索引版本检查/全量重建（旧库升级在此完成，监听前同步做完）
  await ensureSearchIndex();

  /* 回收站自动清理：启动时清一轮 + 定时清（失败只记日志，不影响服务） */
  void purgeExpiredTrash().catch((e) =>
    app.log.warn({ err: e }, "回收站启动清理失败"),
  );
  const trashIntervalMs = Math.max(
    60_000,
    Number(process.env.MIGU_TRASH_CLEANUP_INTERVAL_MS) || 6 * 3600 * 1000,
  );
  const trashTimer = setInterval(() => {
    void purgeExpiredTrash().catch((e) =>
      app.log.warn({ err: e }, "回收站定时清理失败"),
    );
  }, trashIntervalMs);
  trashTimer.unref?.();
  app.addHook("onClose", async () => clearInterval(trashTimer));
  // 快照自动清理（保留天数默认关）：启动一轮 + 每日一轮，
  // 失败只记日志不阻塞服务。
  void autoStorageCleanupAll().catch((e) =>
    app.log.warn(`存储自动清理失败：${(e as Error).message}`),
  );
  const storageTimer = setInterval(() => {
    void autoStorageCleanupAll().catch((e) =>
      app.log.warn(`存储自动清理失败：${(e as Error).message}`),
    );
  }, 24 * 3600 * 1000);
  storageTimer.unref();
  // S3 待同步附件后台重试：上传失败回退本地的 pending 行定期补传
  // （管理员也可经存储面板迁移任务立即重试）。未配置 S3 不启动。
  if (s3) {
    const retryPending = async (): Promise<void> => {
      const rows = await db.query<Row>(
        `SELECT * FROM attachments
         WHERE backend='local' AND sync_state='pending'
         ORDER BY created_at LIMIT 100`,
      );
      for (const att of rows) {
        try {
          await migrateOneAttachment(att, "toS3");
        } catch (e) {
          const error =
            e instanceof S3Error ? e.summary() : (e as Error).message;
          app.log.warn(`附件补传 S3 失败（${att.id}）：${error}`);
          await db.query(
            `UPDATE attachments SET sync_error=$1,
               sync_attempts=sync_attempts+1 WHERE id=$2`,
            [error.slice(0, 300), att.id],
          ).catch((err) =>
            app.log.warn(`附件补传状态回写失败（${att.id}）：${(err as Error).message}`),
          );
        }
      }
    };
    const retryMs = Math.max(
      1000,
      Number(process.env.MIGU_ATTACHMENT_RETRY_INTERVAL_MS) || 10 * 60 * 1000,
    );
    const retryTimer = setInterval(() => {
      void retryPending().catch((e) =>
        app.log.warn(`附件待同步重试失败：${(e as Error).message}`),
      );
    }, retryMs);
    retryTimer.unref();
    app.addHook("onClose", async () => clearInterval(retryTimer));
  }

  return app;
}
