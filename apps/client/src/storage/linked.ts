// 联机存储 = ApiStorage + 本地镜像（M2b 绑定/解绑）。
// 联机读写走服务端；每次读/写顺手把数据镜像进本地 IndexedDB，
// 解绑后本地就是完整副本，照常单机使用（同一工作区两种状态）。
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
} from "@xingxing/core";
import { ApiStorage, type ServerSession } from "./api";
import { IdbStorage } from "./idb";

export class LinkedStorage implements Storage {
  readonly api: ApiStorage;
  private local = new IdbStorage();
  private mirrorTimer: number | null = null;

  constructor(session: ServerSession) {
    this.api = new ApiStorage(session);
  }

  async init(): Promise<void> {
    await this.local.init();
  }

  /** 全量镜像一轮（工作区+页面树+模板）；文档/数据库随打开逐页镜像。 */
  async mirrorAll(): Promise<void> {
    try {
      const ws = await this.api.getWorkspace();
      if (!ws) return;
      await this.local.mirrorWorkspace({ ...ws, syncState: "linked" });
      const pages = await this.api.listPages(ws.id);
      await this.local.mirrorPages(pages);
      await this.local.mirrorTemplates(await this.api.listTemplates());
      // 评论整页镜像：解绑后联机评论不丢（逐页拉，失败不阻塞）
      for (const page of pages) {
        try {
          await this.local.mirrorComments(page.id, await this.api.listComments(page.id));
        } catch { /* 无权/离线跳过 */ }
        if (page.kind === "whiteboard") {
          try { await this.local.mirrorBoardElements(page.id, await this.api.listBoardElements(page.id)); } catch {}
        }
        if (page.kind === "pdf") {
          try {
            await this.local.mirrorAnnotations(page.id, await this.api.listAnnotations(page.id));
            if (page.pdfAttachmentId && !(await this.local.getAttachment(page.pdfAttachmentId))) {
              const bytes = await this.api.getAttachment(page.pdfAttachmentId);
              if (bytes) await this.local.mirrorAttachment(page.pdfAttachmentId, bytes, "application/pdf");
            }
          } catch { /* 无权/离线跳过 */ }
        }
      }
    } catch {
      /* 离线时镜像失败不阻塞联机使用 */
    }
  }
  private scheduleMirror() {
    if (this.mirrorTimer) window.clearTimeout(this.mirrorTimer);
    this.mirrorTimer = window.setTimeout(() => void this.mirrorAll(), 1500);
  }

  async getWorkspace(): Promise<Workspace | null> {
    const ws = await this.api.getWorkspace();
    if (ws) void this.local.mirrorWorkspace({ ...ws, syncState: "linked" });
    return ws;
  }
  async createWorkspace(name: string): Promise<Workspace> {
    const ws = await this.api.createWorkspace(name);
    this.scheduleMirror();
    return ws;
  }
  async updateWorkspace(
    patch: Partial<Pick<Workspace, "name" | "syncState" | "serverUrl">>,
  ): Promise<void> {
    await this.api.updateWorkspace(patch);
    this.scheduleMirror();
  }

  async listPages(workspaceId: string): Promise<PageMeta[]> {
    const pages = await this.api.listPages(workspaceId);
    void this.local.mirrorPages(pages);
    return pages;
  }
  async createPage(input: CreatePageInput): Promise<PageMeta> {
    const page = await this.api.createPage(input);
    void this.local.mirrorPages([page]);
    return page;
  }
  async updatePage(id: string, patch: PagePatch): Promise<void> {
    await this.api.updatePage(id, patch);
    this.scheduleMirror();
  }
  async purgePage(id: string): Promise<void> {
    await this.api.purgePage(id);
    await this.local.purgePage(id).catch(() => {});
  }
  async getPageDoc(pageId: string): Promise<PageDoc | null> {
    const doc = await this.api.getPageDoc(pageId);
    if (doc) void this.local.mirrorDoc(doc);
    return doc;
  }
  async savePageDoc(doc: PageDoc): Promise<void> {
    await this.api.savePageDoc(doc);
    void this.local.mirrorDoc(doc);
  }
  searchPages(query: string, limit?: number): Promise<SearchHit[]> {
    return this.api.searchPages(query, limit);
  }
  getBacklinks(pageId: string): Promise<Backlink[]> {
    return this.api.getBacklinks(pageId);
  }
  async getDatabase(pageId: string): Promise<DatabaseData | null> {
    const data = await this.api.getDatabase(pageId);
    if (data) {
      void this.local.mirrorDatabase(data);
      void this.local.mirrorPages(data.rows.map((r) => r.page));
    }
    return data;
  }
  async saveDatabaseDef(def: DatabaseDef): Promise<void> {
    await this.api.saveDatabaseDef(def);
    void this.local.saveDatabaseDef(def);
  }
  async createRow(databaseId: string, title?: string): Promise<PageMeta> {
    const page = await this.api.createRow(databaseId, title);
    void this.local.mirrorPages([page]);
    return page;
  }
  async updateRowValues(
    rowPageId: string,
    values: Record<string, CellValue>,
  ): Promise<void> {
    await this.api.updateRowValues(rowPageId, values);
    void this.local.updateRowValues(rowPageId, values);
  }
  async reorderRows(databaseId: string, orderedRowIds: string[]): Promise<void> {
    await this.api.reorderRows(databaseId, orderedRowIds);
    void this.local.reorderRows(databaseId, orderedRowIds);
  }
  listVersions(pageId: string): Promise<PageVersionMeta[]> {
    return this.api.listVersions(pageId);
  }
  async getVersion(versionId: string): Promise<PageVersion | null> {
    const version = await this.api.getVersion(versionId);
    if (version) void this.local.mirrorVersion(version);
    return version;
  }
  createVersion(pageId: string): Promise<PageVersionMeta | null> {
    return this.api.createVersion(pageId);
  }
  async listTemplates(): Promise<PageTemplate[]> {
    const templates = await this.api.listTemplates();
    void this.local.mirrorTemplates(templates);
    return templates;
  }
  async saveTemplate(input: {
    name: string;
    icon: string | null;
    content: unknown;
  }): Promise<PageTemplate> {
    const template = await this.api.saveTemplate(input);
    void this.local.mirrorTemplates([template]);
    return template;
  }
  async deleteTemplate(id: string): Promise<void> {
    await this.api.deleteTemplate(id);
    await this.local.deleteTemplate(id).catch(() => {});
  }

  /* ---------- 评论协作（P2b）：联机走服务端，顺手镜像本地供解绑 ---------- */

  private async mirrorComments(pageId: string): Promise<void> {
    try {
      await this.local.mirrorComments(pageId, await this.api.listComments(pageId));
    } catch { /* 镜像失败不阻塞 */ }
  }
  async listComments(pageId: string): Promise<CommentThread[]> {
    const threads = await this.api.listComments(pageId);
    void this.local.mirrorComments(pageId, threads);
    return threads;
  }
  async createComment(input: CreateCommentInput): Promise<CommentThread> {
    const thread = await this.api.createComment(input);
    void this.mirrorComments(input.pageId);
    return thread;
  }
  async replyComment(pageId: string, threadId: string, input: ReplyCommentInput): Promise<Comment> {
    const comment = await this.api.replyComment(pageId, threadId, input);
    void this.mirrorComments(pageId);
    return comment;
  }
  async resolveThread(pageId: string, threadId: string, resolved: boolean): Promise<void> {
    await this.api.resolveThread(pageId, threadId, resolved);
    void this.mirrorComments(pageId);
  }
  async deleteComment(pageId: string, commentId: string): Promise<void> {
    await this.api.deleteComment(pageId, commentId);
    void this.mirrorComments(pageId);
  }

  /* ---------- PDF 阅读批注（P3b）：联机走服务端 + 本地镜像 ---------- */
  async putAttachment(bytes: ArrayBuffer, mime: string): Promise<string> {
    const id = await this.api.putAttachment(bytes, mime);
    await this.local.mirrorAttachment(id, bytes, mime);
    return id;
  }
  async getAttachment(id: string): Promise<ArrayBuffer | null> {
    const localBytes = await this.local.getAttachment(id);
    if (localBytes) return localBytes;
    const bytes = await this.api.getAttachment(id);
    if (bytes) await this.local.mirrorAttachment(id, bytes, "application/pdf");
    return bytes;
  }
  async listAnnotations(pageId: string): Promise<PdfAnnotation[]> {
    const anns = await this.api.listAnnotations(pageId);
    void this.local.mirrorAnnotations(pageId, anns);
    return anns;
  }
  async createAnnotation(input: CreateAnnotationInput): Promise<PdfAnnotation> {
    const ann = await this.api.createAnnotation(input);
    void this.listAnnotations(input.pageId).catch(() => {});
    return ann;
  }
  async updateAnnotation(pageId: string, id: string, patch: { color?: string; note?: string }): Promise<void> {
    await this.api.updateAnnotation(pageId, id, patch);
    void this.listAnnotations(pageId).catch(() => {});
  }
  async deleteAnnotation(pageId: string, id: string): Promise<void> {
    await this.api.deleteAnnotation(pageId, id);
    void this.listAnnotations(pageId).catch(() => {});
  }
  async listBoardElements(pageId: string, opts?: { offset?: number; limit?: number }): Promise<BoardElement[]> {
    const els = await this.api.listBoardElements(pageId, opts);
    if (!opts?.limit) void this.local.mirrorBoardElements(pageId, els);
    return els;
  }
  async upsertBoardElements(pageId: string, elements: BoardElement[]): Promise<void> {
    await this.api.upsertBoardElements(pageId, elements);
    void this.local.upsertBoardElements(pageId, elements);
  }
  async deleteBoardElements(pageId: string, ids: string[]): Promise<void> {
    await this.api.deleteBoardElements(pageId, ids);
    void this.local.deleteBoardElements(pageId, ids);
  }
}
