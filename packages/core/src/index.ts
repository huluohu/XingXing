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

/**
 * 页面种类：普通页 / 数据库页（表格视图）/ 数据库行页（不进侧栏树，学 Notion）/
 * 技能页（Agent Skills 格式预留，见 docs/ai-integration.md 三层 Skill）。
 */
export type PageKind = "page" | "database" | "row" | "skill";

/** 页面元数据（关系表）：标题、树结构、排序、回收站。 */
export interface PageMeta {
  id: string;
  workspaceId: string;
  parentId: string | null;
  kind: PageKind;
  /** 行页所属数据库页 id；非行页为 null。 */
  databaseId: string | null;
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
  /** 页面可见范围（M2c 服务端权限；单机恒 workspace）。 */
  visibility?: "workspace" | "restricted" | "private";
  /** 创建者 userId（服务端）；单机为 null/缺省。 */
  createdBy?: string | null;
  /** 当前用户对本页的有效权限（服务端下发）；单机恒 edit。 */
  access?: "view" | "edit";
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
  /** 默认 page；database=建数据库页（同时落默认数据库定义）。 */
  kind?: PageKind;
}

/* ---------- 数据库（M1b 表格视图，自研轻量，不用 BlockNote XL GPL 包） ---------- */

export type PropertyType =
  | "text"
  | "number"
  | "select"
  | "multiSelect"
  | "date"
  | "checkbox"
  | "url";

/** 单选/多选的选项：颜色为调色板键（前端映射浅底+深字，Notion chip 同款）。 */
export interface SelectOption {
  id: string;
  name: string;
  color: string;
}

export interface PropertyDef {
  id: string;
  name: string;
  type: PropertyType;
  /** select / multiSelect 专用。 */
  options?: SelectOption[];
  width: number;
  hidden: boolean;
}

/** 单元格值：select 存选项 id，multiSelect 存选项 id 数组，date 存 YYYY-MM-DD。 */
export type CellValue = string | number | boolean | string[] | null;

export type FilterOp =
  | "contains"
  | "notContains"
  | "equals"
  | "notEquals"
  | "isEmpty"
  | "isNotEmpty"
  | "gt"
  | "lt"
  | "checked"
  | "unchecked"
  | "before"
  | "after";

export interface DbFilter {
  id: string;
  /** 属性 id；"title" 为标题列。 */
  propertyId: string;
  op: FilterOp;
  value?: string;
}

export interface DbSort {
  propertyId: string;
  direction: "asc" | "desc";
}

/** 视图状态随数据库定义持久化（筛选/排序/分组/列宽隐藏都在定义里）。 */
export interface DatabaseDef {
  pageId: string;
  /** 不含标题列（标题列隐式绑定行页标题，恒为首列）。 */
  properties: PropertyDef[];
  titleWidth: number;
  filters: DbFilter[];
  sorts: DbSort[];
  groupBy: string | null;
}

export interface DatabaseRow {
  page: PageMeta;
  values: Record<string, CellValue>;
  sortOrder: number;
}

export interface DatabaseData {
  def: DatabaseDef;
  rows: DatabaseRow[];
}

/** 新建数据库的默认定义：状态单选 + 日期，Notion 新建数据库同款起步。 */
export function defaultDatabaseDef(pageId: string): DatabaseDef {
  return {
    pageId,
    titleWidth: 280,
    properties: [
      {
        id: newId(),
        name: "状态",
        type: "select",
        width: 150,
        hidden: false,
        options: [
          { id: newId(), name: "未开始", color: "gray" },
          { id: newId(), name: "进行中", color: "blue" },
          { id: newId(), name: "已完成", color: "green" },
        ],
      },
      { id: newId(), name: "日期", type: "date", width: 150, hidden: false },
    ],
    filters: [],
    sorts: [],
    groupBy: null,
  };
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

  /* ---------- 数据库（M1b） ---------- */

  /** 读数据库定义 + 全部未删除行（行页元数据+属性值，按 sortOrder）。非数据库页返回 null。 */
  getDatabase(pageId: string): Promise<DatabaseData | null>;
  /** 保存数据库定义（列/选项/视图状态整体覆盖）。 */
  saveDatabaseDef(def: DatabaseDef): Promise<void>;
  /** 在数据库里新建一行（行页 kind=row，parentId=null 不进侧栏树），标题进搜索索引。 */
  createRow(databaseId: string, title?: string): Promise<PageMeta>;
  /** 覆盖一行属性值。 */
  updateRowValues(
    rowPageId: string,
    values: Record<string, CellValue>,
  ): Promise<void>;
  /** 行手动排序：按给定顺序重写 sortOrder。 */
  reorderRows(databaseId: string, orderedRowIds: string[]): Promise<void>;

  /* ---------- 版本历史 + 模板（M1c） ---------- */

  /**
   * 版本列表（新→旧）。快照由实现内部在 savePageDoc 时节流生成：
   * 同页距上一版 ≥5 分钟、或字数变化 ≥20% 且 ≥200 字时打一版，
   * 每页保留最近 50 版。
   */
  listVersions(pageId: string): Promise<PageVersionMeta[]>;
  /** 读某一版的完整内容（预览/恢复用）。 */
  getVersion(versionId: string): Promise<PageVersion | null>;
  /** 强制以当前文档打一版快照（恢复前备份用）；无文档返回 null。 */
  createVersion(pageId: string): Promise<PageVersionMeta | null>;

  /** 用户模板列表（内置模板在前端，不落库）。 */
  listTemplates(): Promise<PageTemplate[]>;
  saveTemplate(input: { name: string; icon: string | null; content: unknown }): Promise<PageTemplate>;
  deleteTemplate(id: string): Promise<void>;
}

/** 版本快照元数据（列表用，不含内容）。 */
export interface PageVersionMeta {
  id: string;
  pageId: string;
  title: string;
  /** 快照正文字数（不含空白）。 */
  chars: number;
  createdAt: number;
}

export interface PageVersion extends PageVersionMeta {
  content: unknown;
}

/** 用户存的页面模板（内容为 BlockNote 文档 JSON）。 */
export interface PageTemplate {
  id: string;
  name: string;
  icon: string | null;
  content: unknown;
  createdAt: number;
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
