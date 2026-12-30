// 狌狌共享数据模型与存储接口。
// 形态铁律（见 docs/architecture.md、docs/research-tech-stack.md）：
// - 工作区/页面 ID 本地生成、全局唯一；同步状态是工作区的属性，不是类型。
// - 本地与联机不分裂命名空间：绑服务端开启同步不迁移数据，解绑本地照常。

/** 同步状态：local=单机；linked=已绑定服务端（M2 实现）。 */
export type SyncState = "local" | "linked";

export interface Workspace {
  id: string;
  name: string;
  createdAt: number;
  updatedAt: number;
  syncState: SyncState;
  /** 绑定的服务端地址；单机模式为 null。 */
  serverUrl: string | null;
}

/** 页面元数据（关系表）：标题、树结构、排序、回收站。 */
export interface PageMeta {
  id: string;
  workspaceId: string;
  parentId: string | null;
  title: string;
  /** 页面图标（emoji 或内置标识），可空。 */
  icon: string | null;
  /**
   * 页头封面：`preset:<id>` 内置渐变/纯色，或 `data:image/...` 上传图
   * （客户端压缩限宽后存本地库）；null 表示无封面。
   */
  cover: string | null;
  /** 页面标签（属性行多选 chip）。 */
  tags: string[];
  /** 同级排序键，数值越小越靠前。 */
  sortOrder: number;
  createdAt: number;
  updatedAt: number;
  /** 软删除时间戳；null 表示未删除（回收站）。 */
  deletedAt: number | null;
}

/**
 * 页面内容文档。
 * M0/M1 存 BlockNote 文档 JSON；M2 起以 Yjs 文档为同步单元，
 * yjsState 预留 Y.Doc 状态（base64），content 保留为结构化快照
 * （搜索/导出/分享页查快照层，见调研报告 Outline 双表示）。
 */
export interface PageDoc {
  pageId: string;
  /** BlockNote 文档 JSON（Block[]）。 */
  content: unknown;
  /** Y.Doc 状态 base64，M2 启用；M0 为 null。 */
  yjsState: string | null;
  updatedAt: number;
}

export interface CreatePageInput {
  workspaceId: string;
  parentId: string | null;
  title?: string;
}

export interface PagePatch {
  title?: string;
  icon?: string | null;
  cover?: string | null;
  tags?: string[];
  parentId?: string | null;
  sortOrder?: number;
  deletedAt?: number | null;
}

/** 反向链接一条：引用本页的来源页面 + 引用处上下文片段。 */
export interface Backlink {
  pageId: string;
  title: string;
  icon: string | null;
  /** 引用所在块的纯文本（页面链接以目标标题呈现）。 */
  snippet: string;
  updatedAt: number;
}

/**
 * 存储抽象层。Web 预览实现：IndexedDB（apps/client/src/storage/idb.ts）。
 * 桌面/移动实现：Tauri command + rusqlite（apps/client/src-tauri/src/storage.rs），
 * 两边镜像同一接口语义。
 */
export interface Storage {
  init(): Promise<void>;

  getWorkspace(): Promise<Workspace | null>;
  createWorkspace(name: string): Promise<Workspace>;
  updateWorkspace(patch: Partial<Pick<Workspace, "name" | "syncState" | "serverUrl">>): Promise<void>;

  /** 含已软删除页面（回收站），调用方按 deletedAt 过滤。 */
  listPages(workspaceId: string): Promise<PageMeta[]>;
  createPage(input: CreatePageInput): Promise<PageMeta>;
  updatePage(id: string, patch: PagePatch): Promise<void>;
  /** 彻底删除页面及其文档（回收站清空用）。 */
  purgePage(id: string): Promise<void>;

  getPageDoc(pageId: string): Promise<PageDoc | null>;
  savePageDoc(doc: PageDoc): Promise<void>;

  /**
   * 本地全文搜索（标题+正文，中文 bigram 预分词 + 拼音全拼/首字母）。
   * 索引由实现内部增量维护（保存/改名/删除时更新），调用方只管查。
   */
  searchPages(query: string, limit?: number): Promise<SearchHit[]>;

  /**
   * 反向链接：列出正文里以双链 [[ / @ 提及引用本页的来源页面。
   * 关系由实现内部在保存时从文档提取增量维护；已删除来源不返回。
   */
  getBacklinks(pageId: string): Promise<Backlink[]>;
}

/** 搜索命中：高亮区间相对 title / snippet 字符串。 */
export interface SearchHit {
  pageId: string;
  title: string;
  icon: string | null;
  score: number;
  snippet: string;
  highlights: [number, number][];
  titleHighlights: [number, number][];
}

/** 本地生成全局唯一 ID（不依赖服务端，绑/解绑不换 ID）。 */
export function newId(): string {
  return crypto.randomUUID();
}
