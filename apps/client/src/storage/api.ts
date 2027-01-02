// 联机存储适配层：实现同一 Storage 接口，数据走服务端 REST API。
// 单机模式不变（IndexedDB / Tauri）；连接服务端后以服务端工作区为准。
// 本地工作区绑定上行合并在 M2b，本轮联机 = 打开服务端工作区。
import { logDegraded } from "../errors";
import { computeDelta } from "./delta";
import type {
  Backlink,
  CellValue,
  Comment,
  CommentThread,
  CreateCommentInput,
  ReplyCommentInput,
  CreatePageInput,
  DatabaseData,
  DatabaseDef,
  PageDoc,
  PageMeta,
  PagePatch,
  PageTemplate,
  PageVersion,
  PageVersionMeta,
  PdfAnnotation,
  CreateAnnotationInput,
  BoardElement,
  SearchHit,
  Storage,
  Workspace,
} from "@migu/core";

export interface ServerSession {
  baseUrl: string;
  email: string;
  accessToken: string;
  refreshToken: string;
  workspaceId: string;
  /** 本地工作区已绑定到此服务端工作区（解绑后回本地镜像继续单机）。 */
  bound?: boolean;
}

/** 本端标识：元数据事件回声过滤 + 离线队列归属。 */
export const CLIENT_ID =
  localStorage.getItem("migu-client-id") ??
  (() => {
    const id = crypto.randomUUID();
    localStorage.setItem("migu-client-id", id);
    return id;
  })();

const SESSION_KEY = "migu-server-session";

export function loadServerSession(): ServerSession | null {
  try {
    const raw = localStorage.getItem(SESSION_KEY);
    if (!raw) return null;
    const s = JSON.parse(raw) as ServerSession;
    return s.baseUrl && s.accessToken && s.workspaceId ? s : null;
  } catch {
    return null;
  }
}
export function saveServerSession(s: ServerSession): void {
  localStorage.setItem(SESSION_KEY, JSON.stringify(s));
}
export function clearServerSession(): void {
  localStorage.removeItem(SESSION_KEY);
}

export function normalizeBaseUrl(input: string): string {
  let v = input.trim().replace(/\/+$/, "");
  if (!v) return v;
  if (!/^https?:\/\//i.test(v)) {
    v = (/^(localhost|127\.|192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(v)
      ? "http://"
      : "https://") + v;
  }
  return v;
}

interface Tokens {
  accessToken: string;
  refreshToken: string;
}

async function rawRequest<T>(
  baseUrl: string,
  method: string,
  path: string,
  token: string | null,
  body?: unknown,
): Promise<T> {
  const r = await fetch(baseUrl + path, {
    method,
    headers: {
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      "x-migu-client": CLIENT_ID,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = (await r.json().catch(() => ({}))) as Record<string, unknown>;
  if (!r.ok) {
    const err = data.error as { message?: string } | undefined;
    const e = new Error(err?.message ?? `请求失败（${r.status}）`) as Error & {
      status?: number;
    };
    e.status = r.status;
    throw e;
  }
  return data as T;
}

export interface ServerWorkspace extends Workspace {
  role?: string;
}

/** 登录/注册并拉取工作区列表（连接对话框用）。 */
export async function authToServer(
  baseUrl: string,
  mode: "login" | "register",
  email: string,
  password: string,
): Promise<{ tokens: Tokens; workspaces: ServerWorkspace[] }> {
  const { tokens } = await rawRequest<{ tokens: Tokens }>(
    baseUrl,
    "POST",
    `/api/auth/${mode}`,
    null,
    { email, password },
  );
  const { workspaces } = await rawRequest<{ workspaces: ServerWorkspace[] }>(
    baseUrl,
    "GET",
    "/api/workspaces",
    tokens.accessToken,
  );
  return { tokens, workspaces };
}

interface QueuedWrite {
  method: string;
  path: string;
  body?: unknown;
  at: number;
}
const QUEUE_KEY = "migu-offline-queue";

export class ApiStorage implements Storage {
  private session: ServerSession;
  private refreshing: Promise<boolean> | null = null;
  /** 最近读/写的文档基线（块级增量保存 diff 用，上限 8 页）。 */
  private docCache = new Map<string, { content: unknown; updatedAt: number }>();
  private cacheDoc(pageId: string, content: unknown, updatedAt: number): void {
    this.docCache.delete(pageId);
    this.docCache.set(pageId, { content, updatedAt });
    while (this.docCache.size > 8) {
      this.docCache.delete(this.docCache.keys().next().value as string);
    }
  }
  /** 离线待同步条数变化回调（状态条用）。 */
  onQueueChange: ((pending: number) => void) | null = null;

  constructor(session: ServerSession) {
    this.session = { ...session };
  }

  get currentSession(): ServerSession {
    return this.session;
  }

  private queue(): QueuedWrite[] {
    try {
      return JSON.parse(localStorage.getItem(QUEUE_KEY) ?? "[]") as QueuedWrite[];
    } catch (e) {
      logDegraded("离线待同步队列损坏，已清空", e);
      return [];
    }
  }
  pendingCount(): number {
    return this.queue().length;
  }
  private enqueue(write: QueuedWrite) {
    // 同路径同方法只留最新一条（元数据 LWW）
    const q = this.queue().filter(
      (w) => !(w.method === write.method && w.path === write.path),
    );
    q.push(write);
    localStorage.setItem(QUEUE_KEY, JSON.stringify(q));
    this.onQueueChange?.(q.length);
  }
  /** 重连后重放离线队列；仍失败的保留。 */
  async flushQueue(): Promise<void> {
    const q = this.queue();
    if (!q.length) return;
    const remain: QueuedWrite[] = [];
    for (const w of q) {
      try {
        await this.request(w.method, w.path, w.body);
      } catch (e) {
        logDegraded("离线队列重放仍失败，保留待下次同步", e);
        remain.push(w);
      }
    }
    localStorage.setItem(QUEUE_KEY, JSON.stringify(remain));
    this.onQueueChange?.(remain.length);
  }
  /** 可排队的写：网络失败入队不抛（离线待同步），业务错误照抛。 */
  private async queuedWrite(method: string, path: string, body?: unknown) {
    try {
      await this.request(method, path, body);
    } catch (e) {
      if ((e as { status?: number }).status) throw e;
      this.enqueue({ method, path, body, at: Date.now() });
    }
  }

  private async request<T>(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<T> {
    try {
      return await rawRequest<T>(
        this.session.baseUrl,
        method,
        path,
        this.session.accessToken,
        body,
      );
    } catch (e) {
      if ((e as { status?: number }).status !== 401) throw e;
      if (!(await this.refresh())) throw e;
      return rawRequest<T>(
        this.session.baseUrl,
        method,
        path,
        this.session.accessToken,
        body,
      );
    }
  }

  private refresh(): Promise<boolean> {
    this.refreshing ??= (async () => {
      try {
        const { tokens } = await rawRequest<{ tokens: Tokens }>(
          this.session.baseUrl,
          "POST",
          "/api/auth/refresh",
          null,
          { refreshToken: this.session.refreshToken },
        );
        this.session.accessToken = tokens.accessToken;
        this.session.refreshToken = tokens.refreshToken;
        saveServerSession(this.session);
        return true;
      } catch (e) {
        logDegraded("登录态刷新失败，将按未登录处理", e);
        return false;
      } finally {
        this.refreshing = null;
      }
    })();
    return this.refreshing;
  }

  /** 通用已鉴权调用（分享/权限/邀请/API Key/管理员面板用）。 */
  async call<T>(method: string, path: string, body?: unknown): Promise<T> {
    return this.request<T>(method, path, body);
  }

  async init(): Promise<void> {}

  async getWorkspace(): Promise<Workspace | null> {
    const { workspaces } = await this.request<{ workspaces: ServerWorkspace[] }>(
      "GET",
      "/api/workspaces",
    );
    const ws =
      workspaces.find((w) => w.id === this.session.workspaceId) ??
      workspaces[0] ??
      null;
    if (!ws) return null;
    return { ...ws, syncState: "linked", serverUrl: this.session.baseUrl };
  }
  async createWorkspace(name: string): Promise<Workspace> {
    const { workspace } = await this.request<{ workspace: ServerWorkspace }>(
      "POST",
      "/api/workspaces",
      { name },
    );
    this.session.workspaceId = workspace.id;
    saveServerSession(this.session);
    return { ...workspace, syncState: "linked", serverUrl: this.session.baseUrl };
  }
  async updateWorkspace(
    patch: Partial<Pick<Workspace, "name" | "syncState" | "serverUrl">>,
  ): Promise<void> {
    if (patch.name !== undefined) {
      await this.request("PATCH", `/api/workspaces/${this.session.workspaceId}`, {
        name: patch.name,
      });
    }
  }

  async listPages(workspaceId: string): Promise<PageMeta[]> {
    // 分页拉取（单响应有界）；旧服务端无 nextOffset 字段时一页即全量。
    const all: PageMeta[] = [];
    let offset: number | null = 0;
    while (offset !== null) {
      const r: { pages: PageMeta[]; nextOffset?: number | null } =
        await this.request(
          "GET",
          `/api/workspaces/${workspaceId}/pages?limit=1000&offset=${offset}`,
        );
      all.push(...r.pages);
      offset = r.nextOffset ?? null;
    }
    return all;
  }
  async createPage(input: CreatePageInput): Promise<PageMeta> {
    const { page } = await this.request<{ page: PageMeta }>(
      "POST",
      `/api/workspaces/${input.workspaceId}/pages`,
      { parentId: input.parentId, title: input.title ?? "", kind: input.kind ?? "page" },
    );
    return page;
  }
  async updatePage(id: string, patch: PagePatch): Promise<void> {
    await this.queuedWrite("PATCH", `/api/pages/${id}`, patch);
  }
  async purgePage(id: string): Promise<void> {
    await this.request("DELETE", `/api/pages/${id}`);
  }
  async getPageDoc(pageId: string): Promise<PageDoc | null> {
    const { doc } = await this.request<{ doc: PageDoc | null }>(
      "GET",
      `/api/pages/${pageId}/doc`,
    );
    if (doc) this.cacheDoc(pageId, doc.content, doc.updatedAt);
    return doc;
  }
  async savePageDoc(doc: PageDoc): Promise<void> {
    const base = this.docCache.get(doc.pageId);
    const delta = base && !doc.yjsState
      ? computeDelta(base.content, base.updatedAt, doc.content)
      : null;
    if (delta) {
      try {
        // 增量不走离线队列：网络失败抛给上层保留 pending 定时重试
        // （App flushDoc），基线缓存不更新，重试仍按旧基线 diff。
        const r = await this.request<{ updatedAt: number }>(
          "PATCH",
          `/api/pages/${doc.pageId}/doc/blocks`,
          { delta },
        );
        this.cacheDoc(doc.pageId, doc.content, r.updatedAt);
        return;
      } catch (e) {
        const status = (e as { status?: number }).status;
        // 409 基线冲突（并发有 deletes）/404 旧服务端无此端点：
        // 退整页保存（与旧语义一致）；其余错误（离线/403）照抛。
        if (status !== 409 && status !== 404) throw e;
        logDegraded("增量保存退整页", e);
      }
    }
    const r = await this.request<{ updatedAt: number }>(
      "PUT",
      `/api/pages/${doc.pageId}/doc`,
      {
        content: doc.content,
        ...(doc.yjsState && doc.yjsState !== "present"
          ? { yjsState: doc.yjsState }
          : {}),
      },
    ).catch(async (e) => {
      // 整页保存保留旧离线队列语义：网络失败入队待重放
      if ((e as { status?: number }).status) throw e;
      this.enqueue({
        method: "PUT",
        path: `/api/pages/${doc.pageId}/doc`,
        body: {
          content: doc.content,
          ...(doc.yjsState && doc.yjsState !== "present"
            ? { yjsState: doc.yjsState }
            : {}),
        },
        at: Date.now(),
      });
      return { updatedAt: doc.updatedAt };
    });
    this.cacheDoc(doc.pageId, doc.content, r.updatedAt);
  }
  /** 存量文档种子化 claim（首开客户端从快照建 Y.Doc，防双端重复种子）。 */
  async claimSeed(pageId: string): Promise<boolean> {
    try {
      const r = await this.request<{ claimed: boolean }>(
        "POST",
        `/api/pages/${pageId}/doc/seed-claim`,
        {},
      );
      return r.claimed;
    } catch (e) {
      logDegraded("文档种子化 claim 失败", e);
      return false;
    }
  }
  /** 上传附件，返回可直接进文档/封面的签名 URL。 */
  async uploadAttachment(file: Blob): Promise<string> {
    const r = await fetch(
      `${this.session.baseUrl}/api/workspaces/${this.session.workspaceId}/attachments`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${this.session.accessToken}`,
          "content-type": file.type || "application/octet-stream",
          "x-migu-client": CLIENT_ID,
        },
        body: file,
      },
    );
    if (!r.ok) {
      const e = new Error("附件上传失败") as Error & { status?: number };
      e.status = r.status;
      throw e;
    }
    const data = (await r.json()) as { attachment: { url: string } };
    return this.absoluteUrl(data.attachment.url);
  }
  /** 服务端返回的附件 URL：local 为相对签名路径，s3 预签名/公开
   * 直链/external 为绝对 URL——绝对的原样用，相对的拼 baseUrl。 */
  private absoluteUrl(url: string): string {
    return /^https?:\/\//i.test(url) ? url : this.session.baseUrl + url;
  }
  /** attachment:<id> 封面换新鲜读取 URL（s3 现签预签名短时链接）。 */
  async resolveAttachment(id: string): Promise<string | null> {
    try {
      const r = await this.request<{ url: string }>(
        "GET",
        `/api/attachments/${id}/url`,
      );
      return this.absoluteUrl(r.url);
    } catch (e) {
      logDegraded("附件地址解析失败", e);
      return null;
    }
  }
  /**
   * 网页剪藏（P2b）：服务端抓取提取建页。失败抛人话 Error（服务端 message）。
   * 单机模式没有此入口（剪藏需服务端抓取，浏览器直抓受 CORS 限制）。
   */
  async clipUrl(
    url: string,
    snapshot: boolean,
  ): Promise<{
    page: PageMeta;
    meta: {
      title: string; author: string | null; siteName: string | null;
      publishedAt: string | null; sourceUrl: string; isWechat: boolean;
    };
    snapshotAttachmentId: string | null;
    images: { total: number; stored: number; keptOriginal: number };
  }> {
    return this.request("POST", "/api/clip", {
      url,
      workspaceId: this.session.workspaceId,
      snapshot,
    });
  }
  /** 拉剪藏快照 HTML（只读渲染用，调用方转 blob URL 打开）。 */
  async fetchSnapshotHtml(pageId: string): Promise<string> {
    const r = await fetch(`${this.session.baseUrl}/api/pages/${pageId}/snapshot`, {
      headers: { authorization: `Bearer ${this.session.accessToken}` },
    });
    if (!r.ok) {
      const data = (await r.json().catch(() => null)) as {
        error?: { message?: string };
      } | null;
      const e = new Error(data?.error?.message ?? "快照读取失败") as Error & {
        status?: number;
      };
      e.status = r.status;
      throw e;
    }
    return r.text();
  }
  /** 绑定上行：本地工作区全量导入目标工作区，返回合并报告。 */
  async importWorkspace(payload: unknown): Promise<{
    created: number;
    skipped: number;
    conflicts: { id: string; title: string; copyId: string }[];
    templatesCreated: number;
    templatesSkipped: number;
    commentsCreated: number;
  }> {
    const r = await this.request<{ report: never }>(
      "POST",
      `/api/workspaces/${this.session.workspaceId}/import`,
      payload,
    );
    return r.report;
  }
  async searchPages(query: string, limit = 20): Promise<SearchHit[]> {
    const { hits } = await this.request<{ hits: SearchHit[] }>(
      "GET",
      `/api/workspaces/${this.session.workspaceId}/search?q=${encodeURIComponent(query)}&limit=${limit}`,
    );
    return hits;
  }
  async getBacklinks(pageId: string): Promise<Backlink[]> {
    const { backlinks } = await this.request<{ backlinks: Backlink[] }>(
      "GET",
      `/api/pages/${pageId}/backlinks`,
    );
    return backlinks;
  }
  async getDatabase(pageId: string): Promise<DatabaseData | null> {
    return this.getDatabaseWindowed(pageId, () => {});
  }
  async getDatabaseWindowed(
    pageId: string,
    onWindow: (data: DatabaseData, loaded: number, total: number | null) => void,
  ): Promise<DatabaseData | null> {
    // 首窗 500 行先渲染、后台 1000/窗补齐（def 只在第一窗取）；
    // 旧服务端无 nextOffset 时一窗即全量。
    let database: DatabaseData | null = null;
    let offset: number | null = 0;
    let first = true;
    while (offset !== null) {
      const limit = first ? 500 : 1000;
      first = false;
      const r: {
        database: DatabaseData | null;
        nextOffset?: number | null;
        total?: number;
      } = await this.request(
        "GET",
        `/api/pages/${pageId}/database?limit=${limit}&offset=${offset}`,
      );
      if (!r.database) return null;
      if (!database) database = r.database;
      else database.rows.push(...r.database.rows);
      offset = r.nextOffset ?? null;
      onWindow(
        { def: database.def, rows: [...database.rows] },
        database.rows.length,
        r.total ?? null,
      );
    }
    return database;
  }
  async saveDatabaseDef(def: DatabaseDef): Promise<void> {
    await this.queuedWrite("PUT", `/api/pages/${def.pageId}/database`, { def });
  }
  async createRow(databaseId: string, title = ""): Promise<PageMeta> {
    const { page } = await this.request<{ page: PageMeta }>(
      "POST",
      `/api/pages/${databaseId}/rows`,
      { title },
    );
    return page;
  }
  async updateRowValues(
    rowPageId: string,
    values: Record<string, CellValue>,
  ): Promise<void> {
    await this.queuedWrite("PUT", `/api/rows/${rowPageId}/values`, { values });
  }
  async reorderRows(databaseId: string, orderedRowIds: string[]): Promise<void> {
    await this.request("POST", `/api/pages/${databaseId}/rows/reorder`, {
      orderedRowIds,
    });
  }
  async listVersions(pageId: string): Promise<PageVersionMeta[]> {
    const { versions } = await this.request<{ versions: PageVersionMeta[] }>(
      "GET",
      `/api/pages/${pageId}/versions`,
    );
    return versions;
  }
  async getVersion(versionId: string): Promise<PageVersion | null> {
    try {
      const { version } = await this.request<{ version: PageVersion }>(
        "GET",
        `/api/versions/${versionId}`,
      );
      return version;
    } catch (e) {
      if ((e as { status?: number }).status === 404) return null;
      throw e;
    }
  }
  async createVersion(pageId: string): Promise<PageVersionMeta | null> {
    const { version } = await this.request<{ version: PageVersionMeta | null }>(
      "POST",
      `/api/pages/${pageId}/versions`,
      {},
    );
    return version;
  }
  async listTemplates(): Promise<PageTemplate[]> {
    const { templates } = await this.request<{ templates: PageTemplate[] }>(
      "GET",
      `/api/workspaces/${this.session.workspaceId}/templates`,
    );
    return templates;
  }
  async saveTemplate(input: {
    name: string;
    icon: string | null;
    content: unknown;
  }): Promise<PageTemplate> {
    const { template } = await this.request<{ template: PageTemplate }>(
      "POST",
      `/api/workspaces/${this.session.workspaceId}/templates`,
      input,
    );
    return template;
  }
  async deleteTemplate(id: string): Promise<void> {
    await this.request("DELETE", `/api/templates/${id}`);
  }

  /* ---------- 评论协作（P2b） ---------- */

  async listComments(pageId: string): Promise<CommentThread[]> {
    const { threads } = await this.request<{ threads: CommentThread[] }>(
      "GET", `/api/pages/${pageId}/comments`,
    );
    return threads;
  }
  async createComment(input: CreateCommentInput): Promise<CommentThread> {
    const { thread } = await this.request<{ thread: CommentThread }>(
      "POST", `/api/pages/${input.pageId}/comments`,
      {
        body: input.body,
        blockId: input.blockId ?? null,
        blockQuote: input.blockQuote ?? null,
        mentions: input.mentions ?? [],
      },
    );
    return thread;
  }
  async replyComment(pageId: string, threadId: string, input: ReplyCommentInput): Promise<Comment> {
    const { comment } = await this.request<{ comment: Comment }>(
      "POST", `/api/pages/${pageId}/comments/${threadId}/replies`,
      { body: input.body, mentions: input.mentions ?? [] },
    );
    return comment;
  }
  async resolveThread(pageId: string, threadId: string, resolved: boolean): Promise<void> {
    await this.request("PATCH", `/api/pages/${pageId}/comments/${threadId}`, { resolved });
  }
  async deleteComment(pageId: string, commentId: string): Promise<void> {
    await this.request("DELETE", `/api/pages/${pageId}/comments/${commentId}`);
  }

  /* ---------- PDF 阅读批注（P3b） ---------- */

  async putAttachment(bytes: ArrayBuffer, mime: string): Promise<string> {
    const url = await this.uploadAttachment(new Blob([bytes], { type: mime }));
    const m = url.match(/\/api\/attachments\/([^?]+)/);
    if (!m) throw new Error("附件上传失败：未返回附件 id");
    return m[1];
  }
  async getAttachment(id: string): Promise<ArrayBuffer | null> {
    // Bearer 直读由服务端代理字节（s3 后端免桶 CORS）；失败再退
    // 现签 URL 直取（公开直链等场景）。
    try {
      const r = await fetch(`${this.session.baseUrl}/api/attachments/${id}`, {
        headers: { authorization: `Bearer ${this.session.accessToken}` },
      });
      if (r.ok) return r.arrayBuffer();
    } catch (e) {
      logDegraded("附件直读失败，退现签 URL", e);
    }
    const url = await this.resolveAttachment(id);
    if (!url) return null;
    const r = await fetch(url);
    if (!r.ok) return null;
    return r.arrayBuffer();
  }
  async listAnnotations(pageId: string): Promise<PdfAnnotation[]> {
    const { annotations } = await this.request<{ annotations: PdfAnnotation[] }>(
      "GET", `/api/pages/${pageId}/annotations`,
    );
    return annotations;
  }
  async createAnnotation(input: CreateAnnotationInput): Promise<PdfAnnotation> {
    const { annotation } = await this.request<{ annotation: PdfAnnotation }>(
      "POST", `/api/pages/${input.pageId}/annotations`,
      { pdfPage: input.pdfPage, color: input.color, quote: input.quote, note: input.note ?? "", rects: input.rects },
    );
    return annotation;
  }
  async updateAnnotation(pageId: string, id: string, patch: { color?: string; note?: string }): Promise<void> {
    await this.request("PATCH", `/api/pages/${pageId}/annotations/${id}`, patch);
  }
  async deleteAnnotation(pageId: string, id: string): Promise<void> {
    await this.request("DELETE", `/api/pages/${pageId}/annotations/${id}`);
  }

  /* ---------- 白板（P3c） ---------- */
  async listBoardElements(pageId: string, opts?: { offset?: number; limit?: number }): Promise<BoardElement[]> {
    const q = opts?.limit ? `?offset=${opts.offset ?? 0}&limit=${opts.limit}` : "";
    const { elements } = await this.request<{ elements: BoardElement[] }>("GET", `/api/pages/${pageId}/board${q}`);
    return elements;
  }
  async upsertBoardElements(pageId: string, elements: BoardElement[]): Promise<void> {
    await this.request("PUT", `/api/pages/${pageId}/board/elements`, { elements });
  }
  async deleteBoardElements(pageId: string, ids: string[]): Promise<void> {
    await this.request("DELETE", `/api/pages/${pageId}/board/elements`, { ids });
  }
}
