import { invoke } from "@tauri-apps/api/core";
import type {
  CreatePageInput,
  PageDoc,
  PageMeta,
  PagePatch,
  Storage,
  Workspace,
} from "@xingxing/core";

/**
 * 桌面/移动存储实现：Tauri command → Rust rusqlite（src-tauri/src/storage.rs）。
 * 与 IndexedDB 实现镜像同一 Storage 接口。
 */
export class TauriStorage implements Storage {
  async init(): Promise<void> {
    // Rust 侧 setup 已打开数据库并跑迁移
  }
  getWorkspace(): Promise<Workspace | null> {
    return invoke("get_workspace");
  }
  createWorkspace(name: string): Promise<Workspace> {
    return invoke("create_workspace", { name });
  }
  async updateWorkspace(
    patch: Partial<Pick<Workspace, "name" | "syncState" | "serverUrl">>,
  ): Promise<void> {
    await invoke("update_workspace", { patch });
  }
  listPages(workspaceId: string): Promise<PageMeta[]> {
    return invoke("list_pages", { workspaceId });
  }
  createPage(input: CreatePageInput): Promise<PageMeta> {
    return invoke("create_page", { input });
  }
  async updatePage(id: string, patch: PagePatch): Promise<void> {
    await invoke("update_page", { id, patch });
  }
  async purgePage(id: string): Promise<void> {
    await invoke("purge_page", { id });
  }
  getPageDoc(pageId: string): Promise<PageDoc | null> {
    return invoke("get_page_doc", { pageId });
  }
  async savePageDoc(doc: PageDoc): Promise<void> {
    await invoke("save_page_doc", { doc });
  }
}

/** 在 Tauri WebView 里用 SQLite 真源；普通浏览器用 IndexedDB。 */
export function isTauri(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}
