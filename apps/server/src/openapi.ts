// OpenAPI 3.1 文档：GET /api/openapi.json 随服务端发布（公开可读，不含数据）。
// 覆盖主要 REST 面（账号/工作区/页面/文档/搜索/数据库/版本/分享/评论/
// API Key/Webhook/自动化/向量/剪藏/管理员）；实时同步走 WebSocket、
// 远程 MCP 走 POST /mcp（JSON-RPC），不在 REST 规格内，info.description 明示。
// 鉴权：Bearer 会话 token 或 API Key（xxk_ 前缀，scope read/write，
// 可限定工作区）；只读 Key 只能 GET，Key 不能调 auth/admin/api-keys。

type Json = Record<string, unknown>;

const ok = (description: string, schema?: Json): Json => ({
  description,
  content: {
    "application/json": { schema: schema ?? { type: "object" } },
  },
});
const err = (description: string): Json => ({
  description,
  content: {
    "application/json": {
      schema: {
        type: "object",
        properties: {
          error: {
            type: "object",
            properties: {
              code: { type: "string" },
              message: { type: "string" },
            },
          },
        },
      },
    },
  },
});
const body = (properties: Json, required: string[] = []): Json => ({
  required: true,
  content: {
    "application/json": {
      schema: { type: "object", properties, ...(required.length ? { required } : {}) },
    },
  },
});
const idParam = (name: string, description: string): Json => ({
  name,
  in: "path",
  required: true,
  description,
  schema: { type: "string" },
});
const queryParam = (name: string, description: string, type = "string"): Json => ({
  name,
  in: "query",
  required: false,
  description,
  schema: { type },
});
const std = {
  400: err("参数不合法"),
  401: err("未登录或登录过期"),
  403: err("无权限"),
  404: err("不存在（无权访问的私有页同样回 404，不泄露存在性）"),
};
const op = (
  summary: string,
  extra: Json = {},
  responses: Json = { 200: ok("成功"), ...std },
): Json => ({ summary, ...extra, responses });

const pageMeta: Json = {
  type: "object",
  properties: {
    id: { type: "string" },
    workspaceId: { type: "string" },
    parentId: { type: ["string", "null"] },
    kind: { type: "string", enum: ["page", "database", "row", "skill", "pdf", "whiteboard"] },
    databaseId: { type: ["string", "null"] },
    title: { type: "string" },
    icon: { type: ["string", "null"] },
    sortOrder: { type: "number" },
    createdAt: { type: "integer", description: "epoch 毫秒" },
    updatedAt: { type: "integer", description: "epoch 毫秒" },
    deletedAt: { type: ["integer", "null"] },
  },
};
const block: Json = {
  type: "object",
  description: "BlockNote 块：{id,type,props,content,children}",
  properties: {
    id: { type: "string" },
    type: { type: "string" },
    props: { type: "object" },
    content: {},
    children: { type: "array", items: { type: "object" } },
  },
};

export function buildOpenApiSpec(version: string): Json {
  return {
    openapi: "3.1.0",
    info: {
      title: "狌狌 Xingxing API",
      version,
      description:
        "自托管与官方云同一接口。鉴权：Authorization: Bearer <会话 token 或 xxk_ API Key>。" +
        "API Key scope 分 read（只读，仅 GET）/ write，可限定单个工作区；" +
        "Key 不能调用 /api/auth、/api/admin、/api/api-keys。" +
        "实时协作同步走 WebSocket（/sync），远程 MCP 走 POST /mcp（JSON-RPC 2.0，工具清单见设置页「集成/MCP」），均不在本规格内。" +
        "时间戳统一 epoch 毫秒。",
    },
    servers: [{ url: "/", description: "本服务端" }],
    tags: [
      { name: "账号" }, { name: "工作区" }, { name: "页面" }, { name: "数据库" },
      { name: "分享与评论" }, { name: "集成" }, { name: "管理员" },
    ],
    components: {
      securitySchemes: {
        bearerAuth: {
          type: "http",
          scheme: "bearer",
          description: "会话 access token 或 API Key（xxk_…）",
        },
      },
      schemas: { PageMeta: pageMeta, Block: block },
    },
    security: [{ bearerAuth: [] }],
    paths: {
      "/api/health": {
        get: op("健康检查（公开）", { tags: ["账号"], security: [] },
          { 200: ok("ok/db 类型/版本") }),
      },
      "/api/openapi.json": {
        get: op("本 OpenAPI 文档（公开）", { tags: ["集成"], security: [] },
          { 200: ok("OpenAPI 3.1 JSON") }),
      },
      "/api/auth/register": {
        post: op("注册（首个用户为实例管理员；之后受开放注册开关/邀请控制）",
          { tags: ["账号"], security: [], requestBody: body({
            email: { type: "string", format: "email" },
            password: { type: "string", minLength: 8 },
            name: { type: "string" },
            inviteToken: { type: "string", description: "邀请链接 token（可选）" },
          }, ["email", "password"]) },
          { 201: ok("用户与会话 token"), ...std }),
      },
      "/api/auth/login": {
        post: op("登录", { tags: ["账号"], security: [], requestBody: body({
          email: { type: "string" }, password: { type: "string" },
        }, ["email", "password"]) }),
      },
      "/api/auth/refresh": {
        post: op("用 refresh token 换新会话（轮换，旧 refresh 重用即吊销整族）",
          { tags: ["账号"], security: [], requestBody: body({
            refreshToken: { type: "string" },
          }, ["refreshToken"]) }),
      },
      "/api/auth/change-password": {
        post: op("修改密码（吊销其他会话）", { tags: ["账号"], requestBody: body({
          currentPassword: { type: "string" }, newPassword: { type: "string", minLength: 8 },
        }, ["currentPassword", "newPassword"]) }),
      },
      "/api/auth/logout": { post: op("登出（吊销当前会话）", { tags: ["账号"] }) },
      "/api/auth/me": { get: op("当前用户", { tags: ["账号"] }) },
      "/api/open/me": {
        get: op("当前身份与 Key scope（开放接口探活）", { tags: ["集成"] }),
      },
      "/api/workspaces": {
        get: op("我的工作区列表", { tags: ["工作区"] }),
        post: op("新建工作区", { tags: ["工作区"], requestBody: body({
          name: { type: "string" },
        }) }, { 201: ok("新建的工作区"), ...std }),
      },
      "/api/workspaces/{id}": {
        patch: op("改工作区（名称等）", { tags: ["工作区"],
          parameters: [idParam("id", "工作区 id")],
          requestBody: body({ name: { type: "string" } }) }),
        delete: op("删除工作区（owner）", { tags: ["工作区"],
          parameters: [idParam("id", "工作区 id")] }),
      },
      "/api/workspaces/{id}/members": {
        get: op("成员列表与角色（owner/admin/member/viewer）", { tags: ["工作区"],
          parameters: [idParam("id", "工作区 id")] }),
        post: op("添加成员", { tags: ["工作区"],
          parameters: [idParam("id", "工作区 id")],
          requestBody: body({
            email: { type: "string" },
            role: { type: "string", enum: ["admin", "member", "viewer"] },
          }, ["email"]) }, { 201: ok("成员"), ...std }),
      },
      "/api/workspaces/{id}/members/{userId}": {
        patch: op("改成员角色", { tags: ["工作区"],
          parameters: [idParam("id", "工作区 id"), idParam("userId", "用户 id")],
          requestBody: body({ role: { type: "string" } }, ["role"]) }),
        delete: op("移除成员", { tags: ["工作区"],
          parameters: [idParam("id", "工作区 id"), idParam("userId", "用户 id")] }),
      },
      "/api/workspaces/{id}/pages": {
        get: op("页面列表（按页面级权限过滤；含回收站标记）", { tags: ["页面"],
          parameters: [idParam("id", "工作区 id")] },
          { 200: ok("pages 数组", { type: "object", properties: {
            pages: { type: "array", items: pageMeta } } }), ...std }),
        post: op("新建页面", { tags: ["页面"],
          parameters: [idParam("id", "工作区 id")],
          requestBody: body({
            title: { type: "string" },
            parentId: { type: ["string", "null"] },
            kind: { type: "string", enum: ["page", "database", "skill", "pdf", "whiteboard"] },
            id: { type: "string", description: "客户端生成 id（绑定上行幂等）" },
          }) }, { 201: ok("新建页面", { type: "object", properties: { page: pageMeta } }), ...std }),
      },
      "/api/pages/{id}": {
        patch: op("改页面元数据（标题/父级/排序/图标/标签/回收站恢复等）", { tags: ["页面"],
          parameters: [idParam("id", "页面 id")],
          requestBody: body({
            title: { type: "string" },
            parentId: { type: ["string", "null"] },
            sortOrder: { type: "number" },
            icon: { type: ["string", "null"] },
            tags: { type: "array", items: { type: "string" } },
            deletedAt: { type: ["integer", "null"], description: "置空恢复" },
          }) }),
        delete: op("删除页面（进回收站）", { tags: ["页面"],
          parameters: [idParam("id", "页面 id")] }),
      },
      "/api/pages/{id}/doc": {
        get: op("读页面正文块", { tags: ["页面"],
          parameters: [idParam("id", "页面 id")] },
          { 200: ok("doc.content 为块数组", { type: "object", properties: {
            doc: { type: "object", properties: {
              pageId: { type: "string" },
              content: { type: "array", items: block },
              updatedAt: { type: "integer" },
            } } } }), ...std }),
        put: op("整页写入正文块（重建搜索索引与反链）", { tags: ["页面"],
          parameters: [idParam("id", "页面 id")],
          requestBody: body({
            content: { type: "array", items: block },
          }, ["content"]) }),
      },
      "/api/pages/{id}/backlinks": {
        get: op("反向链接（引用本页的来源页与片段）", { tags: ["页面"],
          parameters: [idParam("id", "页面 id")] }),
      },
      "/api/workspaces/{id}/search": {
        get: op("全文搜索（中文 bigram+拼音，标题加权）", { tags: ["页面"],
          parameters: [idParam("id", "工作区 id"),
            queryParam("q", "搜索词"), queryParam("limit", "条数上限", "integer")] }),
      },
      "/api/pages/{id}/database": {
        get: op("读数据库定义与行（database 为 null 表示未初始化）", { tags: ["数据库"],
          parameters: [idParam("id", "数据库页 id")] }),
        put: op("保存数据库定义（属性/视图整体覆盖）", { tags: ["数据库"],
          parameters: [idParam("id", "数据库页 id")],
          requestBody: body({ def: { type: "object" } }, ["def"]) }),
      },
      "/api/pages/{id}/rows": {
        post: op("新建数据库行", { tags: ["数据库"],
          parameters: [idParam("id", "数据库页 id")],
          requestBody: body({ title: { type: "string" }, id: { type: "string" } }) },
          { 201: ok("行页", { type: "object", properties: { page: pageMeta } }), ...std }),
      },
      "/api/rows/{id}/values": {
        put: op("覆盖一行属性值（键为属性 id；select 存选项 id）", { tags: ["数据库"],
          parameters: [idParam("id", "行页 id")],
          requestBody: body({ values: { type: "object" } }, ["values"]) }),
      },
      "/api/pages/{id}/rows/reorder": {
        post: op("行排序", { tags: ["数据库"],
          parameters: [idParam("id", "数据库页 id")],
          requestBody: body({
            orderedRowIds: { type: "array", items: { type: "string" } },
          }, ["orderedRowIds"]) }),
      },
      "/api/pages/{id}/versions": {
        get: op("版本历史列表", { tags: ["页面"],
          parameters: [idParam("id", "页面 id")] }),
        post: op("存一个版本快照", { tags: ["页面"],
          parameters: [idParam("id", "页面 id")] },
          { 201: ok("版本元数据"), ...std }),
      },
      "/api/versions/{id}": {
        get: op("读某版本正文", { tags: ["页面"],
          parameters: [idParam("id", "版本 id")] }),
      },
      "/api/pages/{id}/permissions": {
        get: op("页面级权限（private/restricted 与授权名单）", { tags: ["分享与评论"],
          parameters: [idParam("id", "页面 id")] }),
        put: op("设置页面级权限", { tags: ["分享与评论"],
          parameters: [idParam("id", "页面 id")],
          requestBody: body({
            visibility: { type: "string", enum: ["workspace", "private", "restricted"] },
            grants: { type: "array", items: { type: "object" } },
          }) }),
      },
      "/api/pages/{id}/share": {
        get: op("公开分享状态", { tags: ["分享与评论"],
          parameters: [idParam("id", "页面 id")] }),
        put: op("开启/更新公开分享（密码/过期/允许评论）", { tags: ["分享与评论"],
          parameters: [idParam("id", "页面 id")],
          requestBody: body({
            password: { type: ["string", "null"] },
            expiresAt: { type: ["integer", "null"] },
            allowComments: { type: "boolean" },
          }) }),
        delete: op("关闭公开分享", { tags: ["分享与评论"],
          parameters: [idParam("id", "页面 id")] }),
      },
      "/s/{token}": {
        get: op("公开分享页（服务端渲染 HTML，只读；访问触发 share.viewed Webhook）",
          { tags: ["分享与评论"], security: [],
            parameters: [idParam("token", "分享 token")] },
          { 200: { description: "HTML 页面", content: { "text/html": { schema: { type: "string" } } } },
            404: err("链接不存在或已失效") }),
      },
      "/api/pages/{id}/comments": {
        get: op("评论线程列表", { tags: ["分享与评论"],
          parameters: [idParam("id", "页面 id")] }),
        post: op("新建评论（可带 blockId/blockQuote 锚定块）", { tags: ["分享与评论"],
          parameters: [idParam("id", "页面 id")],
          requestBody: body({
            body: { type: "string" },
            blockId: { type: ["string", "null"] },
            mentions: { type: "array", items: { type: "string" } },
          }, ["body"]) }, { 201: ok("评论"), ...std }),
      },
      "/api/pages/{id}/comments/{threadId}/replies": {
        post: op("回复评论线程", { tags: ["分享与评论"],
          parameters: [idParam("id", "页面 id"), idParam("threadId", "线程 id")],
          requestBody: body({ body: { type: "string" } }, ["body"]) },
          { 201: ok("评论"), ...std }),
      },
      "/api/pages/{id}/comments/{threadId}": {
        patch: op("解决/重开评论线程", { tags: ["分享与评论"],
          parameters: [idParam("id", "页面 id"), idParam("threadId", "线程 id")],
          requestBody: body({ resolved: { type: "boolean" } }, ["resolved"]) }),
      },
      "/api/workspaces/{id}/invites": {
        get: op("邀请链接列表", { tags: ["工作区"],
          parameters: [idParam("id", "工作区 id")] }),
        post: op("生成邀请链接（一次性/限次/过期）", { tags: ["工作区"],
          parameters: [idParam("id", "工作区 id")],
          requestBody: body({
            role: { type: "string", enum: ["admin", "member", "viewer"] },
            maxUses: { type: "integer" },
            expiresAt: { type: ["integer", "null"] },
          }) }, { 201: ok("邀请（含 token，仅此一次）"), ...std }),
      },
      "/api/api-keys": {
        get: op("我的 API Key 列表（不含明文）", { tags: ["集成"] }),
        post: op("生成 API Key（明文只返回一次）", { tags: ["集成"],
          requestBody: body({
            name: { type: "string" },
            scope: { type: "string", enum: ["read", "write"] },
            workspaceId: { type: "string", description: "限定工作区（可选）" },
          }) }, { 201: ok("key 元数据 + secret 明文"), ...std }),
      },
      "/api/api-keys/{id}": {
        delete: op("吊销 API Key", { tags: ["集成"],
          parameters: [idParam("id", "Key id")] }),
      },
      "/api/workspaces/{id}/webhooks": {
        get: op("Webhook 列表（owner/admin）", { tags: ["集成"],
          parameters: [idParam("id", "工作区 id")] }),
        post: op("新建 Webhook（secret 只返回一次；事件含 share.viewed）", { tags: ["集成"],
          parameters: [idParam("id", "工作区 id")],
          requestBody: body({
            url: { type: "string", format: "uri" },
            events: { type: "array", items: { type: "string", enum: [
              "page.created", "page.updated", "page.deleted", "comment.created",
              "database.row_changed", "share.viewed", "automation.triggered",
            ] } },
          }, ["url"]) }, { 201: ok("webhook（含 secret）"), ...std }),
      },
      "/api/webhooks/{id}": {
        patch: op("改 Webhook（url/events/enabled/轮换 secret）", { tags: ["集成"],
          parameters: [idParam("id", "Webhook id")],
          requestBody: body({
            url: { type: "string" },
            events: { type: "array", items: { type: "string" } },
            enabled: { type: "boolean" },
          }) }),
        delete: op("删除 Webhook", { tags: ["集成"],
          parameters: [idParam("id", "Webhook id")] }),
      },
      "/api/webhooks/{id}/test": {
        post: op("发一条 ping 测试事件", { tags: ["集成"],
          parameters: [idParam("id", "Webhook id")] }),
      },
      "/api/workspaces/{id}/webhook-deliveries": {
        get: op("Webhook 投递记录", { tags: ["集成"],
          parameters: [idParam("id", "工作区 id")] }),
      },
      "/api/workspaces/{id}/automation-rules": {
        get: op("数据库自动化规则列表", { tags: ["集成"],
          parameters: [idParam("id", "工作区 id")] }),
        post: op("新建自动化规则（属性变为某值时评论/改属性/发 Webhook）", { tags: ["集成"],
          parameters: [idParam("id", "工作区 id")],
          requestBody: body({
            databaseId: { type: "string" },
            name: { type: "string" },
            trigger: { type: "object" },
            actions: { type: "array", items: { type: "object" } },
          }, ["databaseId", "trigger", "actions"]) },
          { 201: ok("规则"), ...std }),
      },
      "/api/workspaces/{id}/automation-logs": {
        get: op("自动化执行日志", { tags: ["集成"],
          parameters: [idParam("id", "工作区 id")] }),
      },
      "/api/clip": {
        post: op("剪藏网页/公众号文章为页面（服务端抓取）", { tags: ["集成"],
          requestBody: body({
            url: { type: "string", format: "uri" },
            workspaceId: { type: "string" },
            snapshot: { type: "boolean", description: "是否存原文快照附件" },
          }, ["url", "workspaceId"]) }, { 201: ok("剪藏建的页面"), ...std }),
      },
      "/api/workspaces/{id}/attachments": {
        post: op("上传附件（请求体为原始字节，Content-Type 即 MIME；内容寻址，S3 后端启用时进桶、失败回退本地待同步）", { tags: ["页面"],
          parameters: [idParam("id", "工作区 id")],
          requestBody: { required: true, content: {
            "application/octet-stream": { schema: { type: "string", format: "binary" } },
          } } }, { 201: ok("附件（含 backend/syncState）"), ...std }),
      },
      "/api/attachments/{id}/url": {
        get: op("现签附件读取 URL（S3 私有桶预签名短时链接/公开直链/本地签名 URL）", { tags: ["页面"],
          parameters: [idParam("id", "附件 id")] }),
      },
      "/api/workspaces/{id}/storage/migrate-attachments": {
        post: op("附件后端迁移（工作区管理员；后台批量、哈希校验后切换、失败可续跑）", { tags: ["管理员"],
          parameters: [idParam("id", "工作区 id")],
          requestBody: body({
            direction: { type: "string", enum: ["toS3", "toLocal"] },
            wait: { type: "boolean", description: "true 时等任务完成再返回" },
          }, ["direction"]) }, { 202: ok("迁移任务"), ...std }),
        get: op("最近一次附件迁移任务状态", { tags: ["管理员"],
          parameters: [idParam("id", "工作区 id")] }),
      },
      "/api/pages/{id}/embeddings": {
        post: op("写入页面向量块（整页替换，知识库问答索引）", { tags: ["集成"],
          parameters: [idParam("id", "页面 id")],
          requestBody: body({
            model: { type: "string" },
            chunks: { type: "array", items: { type: "object", properties: {
              text: { type: "string" },
              embedding: { type: "array", items: { type: "number" } },
            } } },
          }, ["model", "chunks"]) }),
        delete: op("删除页面向量块", { tags: ["集成"],
          parameters: [idParam("id", "页面 id")] }),
      },
      "/api/workspaces/{id}/embeddings/search": {
        post: op("向量检索（余弦排序，按页面级权限过滤）", { tags: ["集成"],
          parameters: [idParam("id", "工作区 id")],
          requestBody: body({
            embedding: { type: "array", items: { type: "number" } },
            limit: { type: "integer" },
          }, ["embedding"]) }),
      },
      "/api/workspaces/{id}/embeddings/status": {
        get: op("向量索引状态（页数/块数/模型）", { tags: ["集成"],
          parameters: [idParam("id", "工作区 id")] }),
      },
      "/api/admin/users": {
        get: op("用户列表（实例管理员）", { tags: ["管理员"] }),
      },
      "/api/admin/users/{id}": {
        patch: op("禁用/启用用户", { tags: ["管理员"],
          parameters: [idParam("id", "用户 id")],
          requestBody: body({ disabled: { type: "boolean" } }, ["disabled"]) }),
      },
      "/api/admin/settings": {
        get: op("实例设置（开放注册/回收站保留天数）", { tags: ["管理员"] }),
        put: op("改实例设置", { tags: ["管理员"],
          requestBody: body({
            registrationOpen: { type: "boolean" },
            trashRetentionDays: { type: "integer", minimum: 0, maximum: 3650 },
          }) }),
      },
      "/api/admin/mcp-audit": {
        get: op("MCP 审计日志（调用者/Key/工具/结果/时间，最近优先）", { tags: ["管理员"],
          parameters: [queryParam("limit", "条数上限（默认 100，最大 500）", "integer")] }),
      },
    },
  };
}
