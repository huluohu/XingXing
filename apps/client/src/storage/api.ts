// 联机存储适配层：实现同一 Storage 接口，数据走服务端 REST API。
// 单机模式不变（IndexedDB / Tauri）；连接服务端后以服务端工作区为准。
// 本地工作区绑定上行合并在 M2b，本轮联机 = 打开服务端工作区。
import type {
  Backlink,
  CellValue,
  CreatePageInput,
  DatabaseData,
  DatabaseDef,
  PageDoc,
  PageMeta,
  PagePatch,
  PageTemplate,
  PageVersion,
  PageVersionMeta,
  SearchHit,
  Storage,
  Workspace,
} from "@xingxing/core";

export interface ServerSession {
  baseUrl: string;
  email: string;
  accessToken: string;
  refreshToken: string;
  workspaceId: string;
}

const SESSION_KEY = "xx-server-session";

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

export class ApiStorage implements Storage {
  private session: ServerSession;
  private refreshing: Promise<boolean> | null = null;

  constructor(session: ServerSession) {
    this.session = { ...session };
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
      } catch {
        return false;
      } finally {
        this.refreshing = null;
      }
    })();
    return this.refreshing;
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
    const { pages } = await this.request<{ pages: PageMeta[] }>(
      "GET",
      `/api/workspaces/${workspaceId}/pages`,
    );
    return pages;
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
    await this.request("PATCH", `/api/pages/${id}`, patch);
  }
  async purgePage(id: string): Promise<void> {
    await this.request("DELETE", `/api/pages/${id}`);
  }
  async getPageDoc(pageId: string): Promise<PageDoc | null> {
    const { doc } = await this.request<{ doc: PageDoc | null }>(
      "GET",
      `/api/pages/${pageId}/doc`,
    );
    return doc;
  }
  async savePageDoc(doc: PageDoc): Promise<void> {
    await this.request("PUT", `/api/pages/${doc.pageId}/doc`, {
      content: doc.content,
    });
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
    const { database } = await this.request<{ database: DatabaseData | null }>(
      "GET",
      `/api/pages/${pageId}/database`,
    );
    return database;
  }
  async saveDatabaseDef(def: DatabaseDef): Promise<void> {
    await this.request("PUT", `/api/pages/${def.pageId}/database`, { def });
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
    await this.request("PUT", `/api/rows/${rowPageId}/values`, { values });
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
}
