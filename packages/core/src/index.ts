// 迷谷共享数据模型与存储接口。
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
export type PageKind = "page" | "database" | "row" | "skill" | "pdf" | "whiteboard";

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
  /**
   * 剪藏来源链接（P2b 剪藏页属性行显示）；非剪藏页为 null。
   * 选独立字段而非塞 tags：URL 需可点击/可校验，tags 是自由文本 chip。
   */
  sourceUrl?: string | null;
  /** 剪藏原文快照附件 id（服务端附件，防链接失效）；无快照为 null。 */
  snapshotAttachmentId?: string | null;
  /** PDF 页原文件附件 id（内容寻址 sha256/服务端附件 id，P3b）；非 PDF 页为 null。 */
  pdfAttachmentId?: string | null;
  /** PDF 页数（导入时写入，列表/占位高度估算用）。 */
  pdfPageCount?: number | null;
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
  | "url"
  | "relation"
  | "rollup";

export type RollupAggregation = "sum" | "count" | "average" | "max" | "min";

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
  /** relation 专用：目标数据库页 id。 */
  relationDatabaseId?: string;
  /** relation 专用：目标库中反向关联属性 id（双向落库）。 */
  reversePropertyId?: string;
  /** rollup 专用：经本库某关联列，对目标行某列聚合（只读实时计算）。 */
  rollup?: {
    relationPropertyId: string;
    /** 目标库属性 id；"title" 仅 count 有意义。 */
    targetPropertyId: string;
    aggregation: RollupAggregation;
  };
}

/** 单元格值：select 存选项 id，multiSelect/relation 存 id 数组（relation 为行页 id），date 存 YYYY-MM-DD；rollup 不落库、实时计算。 */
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

export type DbViewType = "table" | "kanban" | "calendar" | "gallery";

/** 单个视图：筛选/排序/分组/隐藏列各自独立（P2a 多视图）。 */
export interface DbView {
  id: string;
  name: string;
  type: DbViewType;
  filters: DbFilter[];
  sorts: DbSort[];
  /** 表格分组 / 看板分列的单选列 id。 */
  groupBy: string | null;
  /** 日历视图的日期列 id。 */
  datePropertyId: string | null;
  /** 本视图隐藏的属性 id。 */
  hidden: string[];
}

/**
 * 数据库定义。views 为 P2a 多视图；filters/sorts/groupBy 为旧版字段，
 * 保留作活动视图镜像（旧客户端/导出兼容），读取时无 views 则迁移生成。
 */
export interface DatabaseDef {
  pageId: string;
  /** 不含标题列（标题列隐式绑定行页标题，恒为首列）。 */
  properties: PropertyDef[];
  titleWidth: number;
  filters: DbFilter[];
  sorts: DbSort[];
  groupBy: string | null;
  views?: DbView[];
  activeViewId?: string;
  /** 四视图默认补齐已做过（P2）：之后用户删视图不再自动复活。 */
  viewsSeeded?: boolean;
}

const VIEW_SEED_META: { type: DbViewType; name: string }[] = [
  { type: "table", name: "表格" },
  { type: "kanban", name: "看板" },
  { type: "calendar", name: "日历" },
  { type: "gallery", name: "画廊" },
];

/** 为缺失的视图类型造默认视图（看板按首个单选分列、日历按首个日期列）。 */
function seedView(
  type: DbViewType,
  name: string,
  properties: PropertyDef[],
): DbView {
  return {
    id: newId(),
    name,
    type,
    filters: [],
    sorts: [],
    groupBy:
      type === "kanban"
        ? (properties.find((p) => p.type === "select")?.id ?? null)
        : null,
    datePropertyId:
      type === "calendar"
        ? (properties.find((p) => p.type === "date")?.id ?? null)
        : null,
    hidden: properties.filter((p) => p.hidden).map((p) => p.id),
  };
}

/** 归一化定义：旧定义补 views/activeViewId（迁移），并把活动视图镜像回旧字段。 */
export function normalizeDatabaseDef(def: DatabaseDef): DatabaseDef {
  const views: DbView[] =
    def.views && def.views.length
      ? def.views.map((v) => ({
          ...v,
          filters: v.filters ?? [],
          sorts: v.sorts ?? [],
          groupBy: v.groupBy ?? null,
          datePropertyId: v.datePropertyId ?? null,
          hidden: v.hidden ?? def.properties.filter((p) => p.hidden).map((p) => p.id),
        }))
      : [
          {
            id: newId(),
            name: "表格",
            type: "table" as const,
            filters: def.filters ?? [],
            sorts: def.sorts ?? [],
            groupBy: def.groupBy ?? null,
            datePropertyId: null,
            hidden: def.properties.filter((p) => p.hidden).map((p) => p.id),
          },
        ];
  // 四视图默认可见（P2）：存量库首次归一化补齐缺失类型，之后以
  // viewsSeeded 为准，用户删掉的视图不再复活。
  if (!def.viewsSeeded) {
    for (const meta of VIEW_SEED_META) {
      if (!views.some((v) => v.type === meta.type)) {
        views.push(seedView(meta.type, meta.name, def.properties));
      }
    }
  }
  const active = views.find((v) => v.id === def.activeViewId) ?? views[0];
  return {
    ...def,
    viewsSeeded: true,
    views,
    activeViewId: active.id,
    filters: active.filters,
    sorts: active.sorts,
    groupBy: active.groupBy,
  };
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
  const statusId = newId();
  const dateId = newId();
  const properties: PropertyDef[] = [
    {
      id: statusId,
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
    { id: dateId, name: "日期", type: "date", width: 150, hidden: false },
  ];
  const views = VIEW_SEED_META.map((m) => seedView(m.type, m.name, properties));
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

export interface PagePatch {
  title?: string;
  icon?: string | null;
  cover?: string | null;
  tags?: string[];
  sourceUrl?: string | null;
  snapshotAttachmentId?: string | null;
  /** PDF 页原文件附件 id（内容寻址 sha256/服务端附件 id，P3b）；非 PDF 页为 null。 */
  pdfAttachmentId?: string | null;
  /** PDF 页数（导入时写入，列表/占位高度估算用）。 */
  pdfPageCount?: number | null;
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
  /**
   * 窗口增量加载（性能三期 §1.3）：首窗 500 行先回调渲染、后台
   * 逐窗补齐，每窗回调累计数据与已载/总数；最终返回全量。
   * 筛选/排序/汇总在补齐前只覆盖已载行，调用方须明示载入中。
   * 未实现的实现（桌面 SQLite 本地直读）调用方退 getDatabase。
   */
  getDatabaseWindowed?(
    pageId: string,
    onWindow: (data: DatabaseData, loaded: number, total: number | null) => void,
  ): Promise<DatabaseData | null>;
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

  /* ---------- 评论协作（P2b） ---------- */

  /** 本页全部评论线程（含已解决，软删评论不返回；空线程不返回）。 */
  listComments(pageId: string): Promise<CommentThread[]>;
  /** 新建线程：blockId 为空=页面评论，非空=块评论（blockQuote 为引用片段快照）。 */
  createComment(input: CreateCommentInput): Promise<CommentThread>;
  /** 线程内回复（已解决线程回复自动重开）。 */
  replyComment(pageId: string, threadId: string, input: ReplyCommentInput): Promise<Comment>;
  /** 解决/重开线程。 */
  resolveThread(pageId: string, threadId: string, resolved: boolean): Promise<void>;
  /** 软删一条评论（联机仅作者本人；公开匿名评论页面可编辑者可删）。 */
  deleteComment(pageId: string, commentId: string): Promise<void>;

  /* ---------- PDF 阅读批注（P3b） ---------- */

  /**
   * 存附件字节，内容寻址去重（同 sha256 只存一份），返回附件 id。
   * 单机 id=sha256 hex；联机为服务端附件 id。增量存储：批注与原文件分离。
   */
  putAttachment(bytes: ArrayBuffer, mime: string): Promise<string>;
  /** 读附件字节；不存在返回 null。 */
  getAttachment(id: string): Promise<ArrayBuffer | null>;

  /** 本页全部 PDF 批注（按页码、创建时间排序）。 */
  listAnnotations(pageId: string): Promise<PdfAnnotation[]>;
  createAnnotation(input: CreateAnnotationInput): Promise<PdfAnnotation>;
  /** 改色/改笔记（只更新单条，不重写全文）。 */
  updateAnnotation(pageId: string, id: string, patch: { color?: string; note?: string }): Promise<void>;
  deleteAnnotation(pageId: string, id: string): Promise<void>;

  /* ---------- 白板画布（P3c）：元素一行一条增量存储 ---------- */
  /** 分页读元素（按 z 序）；不传 opts 读全部。懒加载用 offset/limit。 */
  listBoardElements(pageId: string, opts?: { offset?: number; limit?: number }): Promise<BoardElement[]>;
  /** 增量 upsert：只写传入的元素行，不整板重写。 */
  upsertBoardElements(pageId: string, elements: BoardElement[]): Promise<void>;
  deleteBoardElements(pageId: string, ids: string[]): Promise<void>;

  /** 用户模板列表（内置模板在前端，不落库）。 */
  listTemplates(): Promise<PageTemplate[]>;
  saveTemplate(input: { name: string; icon: string | null; content: unknown }): Promise<PageTemplate>;
  deleteTemplate(id: string): Promise<void>;
}

/* ---------- 评论协作（P2b 二期） ---------- */

/** 一条评论。authorId 为空=单机本地作者或公开页匿名访客（authorName 为昵称）。 */
export interface Comment {
  id: string;
  threadId: string;
  pageId: string;
  /** 锚定块 id；null=页面评论。 */
  blockId: string | null;
  authorId: string | null;
  authorName: string;
  body: string;
  /** @提及的工作区成员 userId（服务端校验成员身份后落库）。 */
  mentions: string[];
  createdAt: number;
  updatedAt: number;
  /** 软删除时间戳；列表不返回已删评论。 */
  deletedAt: number | null;
}

/** 评论线程：页面评论或块评论，含回复串。评论不进搜索索引。 */
export interface CommentThread {
  id: string;
  pageId: string;
  blockId: string | null;
  /** 块引用片段快照（块被删后仍可读，面板标「原块已删除」）。 */
  blockQuote: string | null;
  resolved: boolean;
  resolvedBy: string | null;
  resolvedAt: number | null;
  createdAt: number;
  updatedAt: number;
  comments: Comment[];
}

export interface CreateCommentInput {
  pageId: string;
  blockId?: string | null;
  blockQuote?: string | null;
  body: string;
  /** 单机作者名（默认「我」）；联机服务端以登录用户为准，忽略此字段。 */
  authorName: string;
  authorId?: string | null;
  mentions?: string[];
}

export interface ReplyCommentInput {
  body: string;
  authorName: string;
  authorId?: string | null;
  mentions?: string[];
}

/* ---------- PDF 批注（P3b） ---------- */

export type AnnotationColor = "yellow" | "green" | "blue" | "pink";

/** 高亮矩形：相对页面宽高的 0-1 归一化坐标（缩放无关）。 */
export interface AnnotationRect { x: number; y: number; w: number; h: number }

/** 一条 PDF 批注：页码+归一化矩形+选中原文锚点，增量独立存储。 */
export interface PdfAnnotation {
  id: string;
  pageId: string;
  /** 1 起页码。 */
  pdfPage: number;
  color: AnnotationColor;
  /** 选中原文（锚点与转笔记引用）。 */
  quote: string;
  note: string;
  rects: AnnotationRect[];
  createdAt: number;
  updatedAt: number;
}

export interface CreateAnnotationInput {
  pageId: string;
  pdfPage: number;
  color: AnnotationColor;
  quote: string;
  note?: string;
  rects: AnnotationRect[];
}

/* ---------- 白板元素（P3c） ---------- */

export type BoardElementType =
  | "text" | "page" | "rect" | "ellipse" | "diamond"
  | "connector" | "freehand" | "image";

/**
 * 白板元素：坐标为画布世界坐标。connector 以 fromId/toId 锚定元素，
 * 端点随目标移动实时计算（不落端点坐标）；freehand points 为相对 x/y 的折线。
 * image 的 src 为 data URL（单机压缩后）或附件引用 attachment:<id>。
 */
export interface BoardElement {
  id: string;
  pageId: string;
  type: BoardElementType;
  x: number; y: number; w: number; h: number;
  z: number;
  text?: string;
  /** page 卡片引用的页面 id。 */
  pageRefId?: string;
  fromId?: string;
  toId?: string;
  points?: [number, number][];
  color?: string;
  fill?: string;
  src?: string;
  createdAt: number;
  updatedAt: number;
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
