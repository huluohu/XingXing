import { openDB, type IDBPDatabase } from "idb";
import {
  newId,
  type CreatePageInput,
  type PageDoc,
  type PageMeta,
  type PagePatch,
  type Storage,
  type Workspace,
} from "@xingxing/core";

/**
 * Web 预览存储实现：IndexedDB。
 * 注意（调研结论）：Tauri WebView 里 IndexedDB 有被 ITP 清的风险，
 * 桌面/移动端真源是 Rust 侧 SQLite（src-tauri/src/storage.rs），
 * 本实现只服务 Web 版与开发预览；接口语义两边一致。
 */
const DB_NAME = "xingxing";
const DB_VERSION = 1;

export class IdbStorage implements Storage {
  private db: IDBPDatabase | null = null;

  async init(): Promise<void> {
    this.db = await openDB(DB_NAME, DB_VERSION, {
      upgrade(db) {
        db.createObjectStore("workspaces", { keyPath: "id" });
        const pages = db.createObjectStore("pages", { keyPath: "id" });
        pages.createIndex("by-workspace", "workspaceId");
        db.createObjectStore("docs", { keyPath: "pageId" });
      },
    });
  }

  private get store(): IDBPDatabase {
    if (!this.db) throw new Error("storage not initialized");
    return this.db;
  }

  async getWorkspace(): Promise<Workspace | null> {
    const all = (await this.store.getAll("workspaces")) as Workspace[];
    return all[0] ?? null;
  }

  async createWorkspace(name: string): Promise<Workspace> {
    const now = Date.now();
    const ws: Workspace = {
      id: newId(),
      name,
      createdAt: now,
      updatedAt: now,
      syncState: "local",
      serverUrl: null,
    };
    await this.store.put("workspaces", ws);
    return ws;
  }

  async updateWorkspace(
    patch: Partial<Pick<Workspace, "name" | "syncState" | "serverUrl">>,
  ): Promise<void> {
    const ws = await this.getWorkspace();
    if (!ws) return;
    await this.store.put("workspaces", { ...ws, ...patch, updatedAt: Date.now() });
  }

  async listPages(workspaceId: string): Promise<PageMeta[]> {
    return (await this.store.getAllFromIndex(
      "pages",
      "by-workspace",
      workspaceId,
    )) as PageMeta[];
  }

  async createPage(input: CreatePageInput): Promise<PageMeta> {
    const siblings = (await this.listPages(input.workspaceId)).filter(
      (p) => p.parentId === input.parentId && p.deletedAt === null,
    );
    const now = Date.now();
    const page: PageMeta = {
      id: newId(),
      workspaceId: input.workspaceId,
      parentId: input.parentId,
      title: input.title ?? "",
      icon: null,
      sortOrder: siblings.length
        ? Math.max(...siblings.map((p) => p.sortOrder)) + 1
        : 0,
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
    };
    await this.store.put("pages", page);
    return page;
  }

  async updatePage(id: string, patch: PagePatch): Promise<void> {
    const page = (await this.store.get("pages", id)) as PageMeta | undefined;
    if (!page) return;
    await this.store.put("pages", { ...page, ...patch, updatedAt: Date.now() });
  }

  async purgePage(id: string): Promise<void> {
    const tx = this.store.transaction(["pages", "docs"], "readwrite");
    await tx.objectStore("pages").delete(id);
    await tx.objectStore("docs").delete(id);
    await tx.done;
  }

  async getPageDoc(pageId: string): Promise<PageDoc | null> {
    return ((await this.store.get("docs", pageId)) as PageDoc | undefined) ?? null;
  }

  async savePageDoc(doc: PageDoc): Promise<void> {
    await this.store.put("docs", doc);
  }
}
