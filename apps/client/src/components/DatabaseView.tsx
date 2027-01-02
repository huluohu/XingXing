import { humanizeError, logDegraded } from "../errors";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowDownWideNarrow,
  ArrowLeftRight,
  CalendarDays,
  ChevronLeft,
  Copy,
  LayoutGrid,
  Sigma,
  SquareKanban,
  ArrowUpDown,
  ArrowUpWideNarrow,
  Calendar,
  Check,
  ChevronDown,
  ChevronRight,
  Columns3,
  Eye,
  EyeOff,
  FileText,
  Filter,
  GripVertical,
  Hash,
  Layers,
  Link2,
  List,
  MoreHorizontal,
  Plus,
  SquareCheckBig,
  SquareArrowOutUpRight,
  Table2,
  Tags,
  Trash2,
  Type,
  X,
} from "lucide-react";
import {
  newId,
  normalizeDatabaseDef,
  type CellValue,
  type DatabaseDef,
  type DatabaseData,
  type DatabaseRow,
  type DbView,
  type DbViewType,
  type PageMeta,
  type RollupAggregation,
  type DbFilter,
  type FilterOp,
  type PropertyDef,
  type PropertyType,
  type SelectOption,
  type Storage,
} from "@migu/core";
import {
  measuredWindow,
  useAncestorScroll,
  useMeasuredHeights,
} from "./virtual";

/** 选项调色板（Notion chip 低饱和浅底深字，键存库、色走 CSS 类随主题变）。 */
export const OPTION_COLORS = [
  "gray",
  "brown",
  "orange",
  "yellow",
  "green",
  "blue",
  "purple",
  "pink",
  "red",
] as const;

const TYPE_META: Record<
  PropertyType,
  { name: string; icon: React.ReactNode }
> = {
  text: { name: "文本", icon: <Type size={15} strokeWidth={1.8} /> },
  number: { name: "数字", icon: <Hash size={15} strokeWidth={1.8} /> },
  select: { name: "单选", icon: <List size={15} strokeWidth={1.8} /> },
  multiSelect: { name: "多选", icon: <Tags size={15} strokeWidth={1.8} /> },
  date: { name: "日期", icon: <Calendar size={15} strokeWidth={1.8} /> },
  checkbox: {
    name: "复选框",
    icon: <SquareCheckBig size={15} strokeWidth={1.8} />,
  },
  url: { name: "链接", icon: <Link2 size={15} strokeWidth={1.8} /> },
  relation: { name: "关联", icon: <ArrowLeftRight size={15} strokeWidth={1.8} /> },
  rollup: { name: "汇总", icon: <Sigma size={15} strokeWidth={1.8} /> },
};

const VIEW_META: Record<DbViewType, { name: string; icon: React.ReactNode }> = {
  table: { name: "表格", icon: <Table2 size={16} strokeWidth={1.8} /> },
  kanban: { name: "看板", icon: <SquareKanban size={16} strokeWidth={1.8} /> },
  calendar: { name: "日历", icon: <CalendarDays size={16} strokeWidth={1.8} /> },
  gallery: { name: "画廊", icon: <LayoutGrid size={16} strokeWidth={1.8} /> },
};

const AGG_META: Record<RollupAggregation, string> = {
  sum: "求和",
  count: "计数",
  average: "平均",
  max: "最大",
  min: "最小",
};

/** 画廊封面渐变（与 App 封面库同 id 对齐的子集）。 */
const COVER_CSS: Record<string, string> = {
  cinnabar: "linear-gradient(120deg,#e8b4a0,#d63a2a 55%,#8f2318)",
  dawn: "linear-gradient(120deg,#f6d365,#fda085)",
  peach: "linear-gradient(120deg,#ffecd2,#fcb69f)",
  rose: "linear-gradient(120deg,#ee9ca7,#ffdde1)",
  lavender: "linear-gradient(120deg,#a18cd1,#fbc2eb)",
  iris: "linear-gradient(120deg,#667eea,#764ba2)",
  ocean: "linear-gradient(120deg,#1e3c72,#2a5298 60%,#7fb2d9)",
  lake: "linear-gradient(120deg,#89f7fe,#66a6ff)",
  mint: "linear-gradient(120deg,#a8edea,#fed6e3)",
  forest: "linear-gradient(120deg,#134e5e,#71b280)",
  bamboo: "linear-gradient(120deg,#d4fc79,#96e6a1)",
  sand: "linear-gradient(120deg,#e6d3a3,#c9a86a)",
  ink: "linear-gradient(120deg,#232526,#414345)",
  paper: "linear-gradient(120deg,#fdfbf7,#e8e0d0)",
};

const OPS_BY_TYPE: Record<PropertyType | "title", { op: FilterOp; name: string }[]> = {
  title: [
    { op: "contains", name: "包含" },
    { op: "notContains", name: "不包含" },
    { op: "equals", name: "等于" },
    { op: "isEmpty", name: "为空" },
    { op: "isNotEmpty", name: "不为空" },
  ],
  text: [
    { op: "contains", name: "包含" },
    { op: "notContains", name: "不包含" },
    { op: "equals", name: "等于" },
    { op: "isEmpty", name: "为空" },
    { op: "isNotEmpty", name: "不为空" },
  ],
  url: [
    { op: "contains", name: "包含" },
    { op: "notContains", name: "不包含" },
    { op: "isEmpty", name: "为空" },
    { op: "isNotEmpty", name: "不为空" },
  ],
  number: [
    { op: "equals", name: "等于" },
    { op: "gt", name: "大于" },
    { op: "lt", name: "小于" },
    { op: "isEmpty", name: "为空" },
    { op: "isNotEmpty", name: "不为空" },
  ],
  date: [
    { op: "equals", name: "等于" },
    { op: "before", name: "早于" },
    { op: "after", name: "晚于" },
    { op: "isEmpty", name: "为空" },
    { op: "isNotEmpty", name: "不为空" },
  ],
  select: [
    { op: "equals", name: "是" },
    { op: "notEquals", name: "不是" },
    { op: "isEmpty", name: "为空" },
    { op: "isNotEmpty", name: "不为空" },
  ],
  multiSelect: [
    { op: "contains", name: "包含" },
    { op: "notContains", name: "不包含" },
    { op: "isEmpty", name: "为空" },
    { op: "isNotEmpty", name: "不为空" },
  ],
  checkbox: [
    { op: "checked", name: "已勾选" },
    { op: "unchecked", name: "未勾选" },
  ],
  relation: [
    { op: "contains", name: "包含" },
    { op: "notContains", name: "不包含" },
    { op: "isEmpty", name: "为空" },
    { op: "isNotEmpty", name: "不为空" },
  ],
  rollup: [
    { op: "equals", name: "等于" },
    { op: "gt", name: "大于" },
    { op: "lt", name: "小于" },
    { op: "isEmpty", name: "为空" },
    { op: "isNotEmpty", name: "不为空" },
  ],
};

const NO_VALUE_OPS: FilterOp[] = ["isEmpty", "isNotEmpty", "checked", "unchecked"];

interface Props {
  pageId: string;
  workspaceId: string;
  storage: Storage;
  onOpenRow: (pageId: string) => void;
  /** 行增删/改名后通知 App 刷新页面列表（搜索/双链/面包屑靠它）。 */
  onMutate: () => void;
  showToast: (msg: string) => void;
  /** 元数据事件到达时递增，触发重拉（他人改了数据库/行值）。 */
  refreshKey?: number;
  /** attachment:<id> 封面解析（单机图床/本地缓存）；联机不传走原逻辑。 */
  resolveCover?: (id: string) => Promise<string | null>;
}

type Pop =
  | { kind: "cell"; rowId: string; propId: string; x: number; y: number; w: number }
  | { kind: "column"; propId: string; x: number; y: number }
  | { kind: "addColumn"; x: number; y: number }
  | { kind: "filter" | "sort" | "group" | "props"; x: number; y: number }
  | { kind: "addView" | "viewMenu"; viewId?: string; x: number; y: number }
  | { kind: "relationTarget" | "rollupConfig"; x: number; y: number }
  | { kind: "dateProp"; x: number; y: number }
  | null;

export default function DatabaseView({
  pageId,
  workspaceId,
  storage,
  onOpenRow,
  onMutate,
  showToast,
  refreshKey = 0,
  resolveCover,
}: Props) {
  const [def, setDef] = useState<DatabaseDef | null>(null);
  const [rows, setRows] = useState<DatabaseRow[]>([]);
  /** 窗口增量加载进度（性能三期 §1.3）：null=已全量。 */
  const [loadProgress, setLoadProgress] = useState<{
    loaded: number; total: number | null;
  } | null>(null);
  const loadSeq = useRef(0);
  /** 定义保存失败：保留待重试的 def + 提示条，不静默失败也不假装已存。 */
  const [defSaveFailed, setDefSaveFailed] = useState(false);
  const pendingDef = useRef<DatabaseDef | null>(null);
  const lastSavedDef = useRef<DatabaseDef | null>(null);
  const [pop, setPop] = useState<Pop>(null);
  const [editing, setEditing] = useState<{ rowId: string; propId: string } | null>(null);
  const [checked, setChecked] = useState<Set<string>>(new Set());
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [dragRowId, setDragRowId] = useState<string | null>(null);
  const [dropHint, setDropHint] = useState<{ id: string; pos: "before" | "after" } | null>(null);
  const [renamingCol, setRenamingCol] = useState<string | null>(null);
  /** 全工作区数据库（关联目标/汇总/反向关联计算用）。 */
  const [allDbs, setAllDbs] = useState<Map<string, DatabaseData>>(new Map());
  const [dbPages, setDbPages] = useState<PageMeta[]>([]);
  const [calMonth, setCalMonth] = useState(() => {
    const d = new Date();
    return { y: d.getFullYear(), m: d.getMonth() };
  });
  const [dragCardId, setDragCardId] = useState<string | null>(null);
  const [dropCol, setDropCol] = useState<string | null>(null);
  const [renamingView, setRenamingView] = useState<string | null>(null);
  const [resolvedCovers, setResolvedCovers] = useState<Map<string, string>>(
    new Map(),
  );
  useEffect(() => {
    if (!resolveCover) return;
    let cancelled = false;
    const ids = rows
      .map((r) => r.page.cover)
      .filter((c): c is string => Boolean(c?.startsWith("attachment:")))
      .map((c) => c.slice("attachment:".length));
    void Promise.all(
      [...new Set(ids)].map(async (id) => [id, await resolveCover(id)] as const),
    ).then((entries) => {
      if (cancelled) return;
      setResolvedCovers(
        new Map(
          entries.filter((e): e is [string, string] => Boolean(e[1])),
        ),
      );
    });
    return () => {
      cancelled = true;
    };
  }, [rows, resolveCover]);
  const saveDefTimer = useRef<number | null>(null);

  const loadAllDbs = useCallback(async () => {
    try {
      const pages = await storage.listPages(workspaceId);
      const dbs = pages.filter((p) => p.kind === "database" && !p.deletedAt);
      setDbPages(dbs);
      const map = new Map<string, DatabaseData>();
      for (const db of dbs) {
        const data = await storage.getDatabase(db.id);
        if (data) map.set(db.id, { def: normalizeDatabaseDef(data.def), rows: data.rows });
      }
      setAllDbs(map);
    } catch (e) {
      /* 关联数据加载失败不阻塞表格本体，但要让用户知道关联列可能不全 */
      logDegraded("关联数据库载入失败", e);
      showToast(humanizeError(e, "关联数据载入失败，关联列可能显示不全"));
    }
  }, [storage, workspaceId, showToast]);

  const load = useCallback(async () => {
    const seq = ++loadSeq.current;
    const apply = (data: DatabaseData) => {
      if (seq !== loadSeq.current) return; // 过期载入不覆盖新页/刷新
      lastSavedDef.current = normalizeDatabaseDef(data.def);
      setDef(normalizeDatabaseDef(data.def));
      setRows(data.rows);
    };
    if (storage.getDatabaseWindowed) {
      const data = await storage.getDatabaseWindowed(pageId, (win, loaded, total) => {
        apply(win);
        if (seq === loadSeq.current) {
          setLoadProgress(
            total !== null && loaded >= total ? null : { loaded, total },
          );
        }
      });
      if (data) apply(data);
      if (seq === loadSeq.current) setLoadProgress(null);
    } else {
      const data = await storage.getDatabase(pageId);
      if (data) apply(data);
    }
    // 关联库数据不阻塞表格首屏：延后一拍再拉（大库打开时先出表）
    window.setTimeout(() => void loadAllDbs(), 60);
  }, [pageId, storage, loadAllDbs]);

  useEffect(() => {
    void load();
  }, [load, refreshKey]);

  /* 点击空白关闭浮层（浮层内部 stopPropagation） */
  useEffect(() => {
    if (!pop) return;
    const close = () => setPop(null);
    window.addEventListener("click", close);
    return () => window.removeEventListener("click", close);
  }, [pop]);

  const persistDef = useCallback(
    (rawNext: DatabaseDef, immediate = false) => {
      /* 旧字段 filters/sorts/groupBy 的改动同步进活动视图，再镜像回来 */
      const base = normalizeDatabaseDef(rawNext);
      const views = (base.views ?? []).map((v) =>
        v.id === base.activeViewId
          ? { ...v, filters: rawNext.filters, sorts: rawNext.sorts, groupBy: rawNext.groupBy }
          : v,
      );
      const next = normalizeDatabaseDef({ ...base, views });
      setDef(next);
      pendingDef.current = next;
      if (saveDefTimer.current) window.clearTimeout(saveDefTimer.current);
      const save = () => {
        const target = pendingDef.current;
        if (!target) return;
        void storage
          .saveDatabaseDef(target)
          .then(() => {
            if (pendingDef.current === target) {
              pendingDef.current = null;
              setDefSaveFailed(false);
            }
            lastSavedDef.current = target;
          })
          .catch((e) => {
            // 保存失败明示 + 保留待重试 def（工具栏重试/回滚），不静默
            setDefSaveFailed(true);
            showToast(humanizeError(e, "数据库定义保存失败，改动未落盘"));
          });
      };
      if (immediate) save();
      else saveDefTimer.current = window.setTimeout(save, 300);
    },
    [storage, showToast],
  );

  /** 定义保存失败后的重试（用最新待存 def）与回滚（回到上次落盘 def）。 */
  const retrySaveDef = useCallback(() => {
    const target = pendingDef.current;
    if (!target) {
      setDefSaveFailed(false);
      return;
    }
    void storage
      .saveDatabaseDef(target)
      .then(() => {
        if (pendingDef.current === target) pendingDef.current = null;
        lastSavedDef.current = target;
        setDefSaveFailed(false);
        showToast("数据库定义已保存");
      })
      .catch((e) => showToast(humanizeError(e, "重试保存仍失败，改动未落盘")));
  }, [storage, showToast]);

  const rollbackDef = useCallback(() => {
    if (saveDefTimer.current) window.clearTimeout(saveDefTimer.current);
    pendingDef.current = null;
    setDefSaveFailed(false);
    if (lastSavedDef.current) setDef(lastSavedDef.current);
    showToast("已回滚到上次保存的数据库定义");
  }, [showToast]);

  const view: DbView | null = useMemo(
    () => def?.views?.find((v) => v.id === def.activeViewId) ?? def?.views?.[0] ?? null,
    [def],
  );
  const visibleProps = useMemo(
    () =>
      def
        ? def.properties.filter((p) => !(view?.hidden ?? []).includes(p.id))
        : [],
    [def, view],
  );
  const propById = useMemo(
    () => new Map((def?.properties ?? []).map((p) => [p.id, p])),
    [def],
  );

  /** 关联目标行（目标库全部行，含本库自关联时用最新 rows）。 */
  const targetRowsOf = useCallback(
    (prop: PropertyDef): DatabaseRow[] => {
      if (!prop.relationDatabaseId) return [];
      if (prop.relationDatabaseId === pageId) return rows;
      return allDbs.get(prop.relationDatabaseId)?.rows ?? [];
    },
    [allDbs, pageId, rows],
  );

  const relationTitles = useCallback(
    (prop: PropertyDef, value: CellValue): { id: string; title: string; icon: string | null }[] => {
      if (!Array.isArray(value)) return [];
      const byId = new Map(targetRowsOf(prop).map((r) => [r.page.id, r.page]));
      return value
        .map((id) => byId.get(id))
        .filter((pg): pg is PageMeta => !!pg && !pg.deletedAt)
        .map((pg) => ({ id: pg.id, title: pg.title || "无标题", icon: pg.icon }));
    },
    [targetRowsOf],
  );

  /** 汇总实时计算：经关联列取目标行数值聚合；无关联行返回 null（计数为 0）。 */
  const rollupValue = useCallback(
    (row: DatabaseRow, prop: PropertyDef): number | null => {
      const cfg = prop.rollup;
      if (!cfg || !def) return null;
      const relProp = def.properties.find((x) => x.id === cfg.relationPropertyId);
      if (!relProp) return null;
      const ids = Array.isArray(row.values[relProp.id])
        ? (row.values[relProp.id] as string[])
        : [];
      const targets = targetRowsOf(relProp).filter((r) => ids.includes(r.page.id));
      if (cfg.aggregation === "count") return targets.length;
      const nums = targets
        .map((r) => r.values[cfg.targetPropertyId])
        .filter((v): v is number => typeof v === "number" && Number.isFinite(v));
      if (!nums.length) return null;
      switch (cfg.aggregation) {
        case "sum": return nums.reduce((a, b) => a + b, 0);
        case "average": return nums.reduce((a, b) => a + b, 0) / nums.length;
        case "max": return Math.max(...nums);
        case "min": return Math.min(...nums);
        default: return null;
      }
    },
    [def, targetRowsOf],
  );

  const cellText = useCallback(
    (row: DatabaseRow, propertyId: string): string => {
      if (propertyId === "title") return row.page.title;
      const prop = propById.get(propertyId);
      const v = row.values[propertyId];
      if (v === null || v === undefined || v === "") return "";
      if (prop?.type === "select") {
        return prop.options?.find((o) => o.id === v)?.name ?? "";
      }
      if (prop?.type === "multiSelect" && Array.isArray(v)) {
        return v
          .map((id) => prop.options?.find((o) => o.id === id)?.name ?? "")
          .filter(Boolean)
          .join(" ");
      }
      if (prop?.type === "relation") {
        return relationTitles(prop, v).map((t) => t.title).join(" ");
      }
      if (prop?.type === "rollup") {
        const n = rollupValue(row, prop);
        return n === null ? "" : String(Math.round(n * 100) / 100);
      }
      return String(v);
    },
    [propById, relationTitles, rollupValue],
  );

  const matchFilter = useCallback(
    (row: DatabaseRow, f: DbFilter): boolean => {
      const prop = f.propertyId === "title" ? null : propById.get(f.propertyId);
      const v = f.propertyId === "title" ? row.page.title : row.values[f.propertyId];
      const empty =
        prop?.type === "rollup"
          ? rollupValue(row, prop) === null
          : v === null || v === undefined || v === "" ||
            (Array.isArray(v) && v.length === 0);
      switch (f.op) {
        case "isEmpty": return empty;
        case "isNotEmpty": return !empty;
        case "checked": return v === true;
        case "unchecked": return v !== true;
        case "contains":
          if (prop?.type === "multiSelect" || prop?.type === "relation")
            return cellText(row, f.propertyId)
              .toLowerCase()
              .includes((f.value ?? "").toLowerCase());
          return cellText(row, f.propertyId)
            .toLowerCase()
            .includes((f.value ?? "").toLowerCase());
        case "notContains":
          if (prop?.type === "multiSelect" || prop?.type === "relation")
            return !cellText(row, f.propertyId)
              .toLowerCase()
              .includes((f.value ?? "").toLowerCase());
          return !cellText(row, f.propertyId)
            .toLowerCase()
            .includes((f.value ?? "").toLowerCase());
        case "equals":
          if (prop?.type === "select") return v === f.value;
          if (prop?.type === "number") return Number(v) === Number(f.value);
          return cellText(row, f.propertyId) === (f.value ?? "");
        case "notEquals":
          if (prop?.type === "select") return v !== f.value;
          return cellText(row, f.propertyId) !== (f.value ?? "");
        case "gt": {
          const n = prop?.type === "rollup" ? rollupValue(row, prop) : v;
          return typeof n === "number" && n > Number(f.value);
        }
        case "lt": {
          const n = prop?.type === "rollup" ? rollupValue(row, prop) : v;
          return typeof n === "number" && n < Number(f.value);
        }
        case "before": return typeof v === "string" && v !== "" && v < (f.value ?? "");
        case "after": return typeof v === "string" && v !== "" && v > (f.value ?? "");
        default: return true;
      }
    },
    [propById, cellText, rollupValue],
  );

  const compareRows = useCallback(
    (a: DatabaseRow, b: DatabaseRow): number => {
      if (!def) return 0;
      for (const sort of def.sorts) {
        const sortProp = propById.get(sort.propertyId);
        const va =
          sort.propertyId === "title"
            ? a.page.title
            : sortProp?.type === "rollup"
              ? rollupValue(a, sortProp)
              : a.values[sort.propertyId];
        const vb =
          sort.propertyId === "title"
            ? b.page.title
            : sortProp?.type === "rollup"
              ? rollupValue(b, sortProp)
              : b.values[sort.propertyId];
        const ea = va === null || va === undefined || va === "" || (Array.isArray(va) && !va.length);
        const eb = vb === null || vb === undefined || vb === "" || (Array.isArray(vb) && !vb.length);
        if (ea && eb) continue;
        if (ea) return 1; // 空值恒排后（升降都一样，Notion 同款）
        if (eb) return -1;
        let cmp: number;
        if (typeof va === "number" && typeof vb === "number") cmp = va - vb;
        else if (typeof va === "boolean" && typeof vb === "boolean")
          cmp = Number(va) - Number(vb);
        else
          cmp = cellText(a, sort.propertyId).localeCompare(
            cellText(b, sort.propertyId),
            "zh-CN",
          );
        if (cmp !== 0) return sort.direction === "asc" ? cmp : -cmp;
      }
      return a.sortOrder - b.sortOrder || a.page.createdAt - b.page.createdAt;
    },
    [def, cellText, propById, rollupValue],
  );

  const displayRows = useMemo(() => {
    if (!def) return [];
    return rows
      .filter((r) => def.filters.every((f) => matchFilter(r, f)))
      .sort(compareRows);
  }, [def, rows, matchFilter, compareRows]);

  const groups = useMemo(() => {
    if (!def?.groupBy) return null;
    const prop = propById.get(def.groupBy);
    if (!prop || prop.type !== "select") return null;
    const buckets = new Map<string, DatabaseRow[]>();
    for (const opt of prop.options ?? []) buckets.set(opt.id, []);
    buckets.set("__none__", []);
    for (const row of displayRows) {
      const v = row.values[prop.id];
      const key = typeof v === "string" && buckets.has(v) ? v : "__none__";
      buckets.get(key)!.push(row);
    }
    return [...buckets.entries()]
      .filter(([key, list]) => key !== "__none__" || list.length > 0)
      .map(([key, list]) => ({
        key,
        option: prop.options?.find((o) => o.id === key) ?? null,
        rows: list,
      }));
  }, [def, propById, displayRows]);

  /* ---------- 虚拟滚动（表格行/看板卡片只渲染视口内） ---------- */
  const tableScroll = useAncestorScroll<HTMLDivElement>();
  const kanbanScroll = useAncestorScroll<HTMLDivElement>();
  const galleryScroll = useAncestorScroll<HTMLDivElement>();
  const rowHeights = useMeasuredHeights(37);
  const cardHeights = useMeasuredHeights(92);
  /* 画廊行高估算：封面 120 + 正文约 72 + 行距 16（实测回填校正） */
  const galleryRowHeights = useMeasuredHeights(208);

  /* ---------- 行操作 ---------- */

  const addRow = async (preset?: { propId: string; value: CellValue }) => {
    const page = await storage.createRow(pageId);
    let values: Record<string, CellValue> = {};
    if (preset) {
      values = { [preset.propId]: preset.value };
      await storage.updateRowValues(page.id, values);
    }
    setRows((prev) => [
      ...prev,
      {
        page,
        values,
        sortOrder: prev.length ? Math.max(...prev.map((r) => r.sortOrder)) + 1 : 0,
      },
    ]);
    onMutate();
    if (view && view.type !== "table") {
      /* 看板/日历/画廊新建直接打开行页命名（Notion peek 同款心智） */
      onOpenRow(page.id);
    } else {
      setEditing({ rowId: page.id, propId: "title" });
    }
  };

  const setCell = async (rowId: string, propId: string, value: CellValue) => {
    const row = rows.find((r) => r.page.id === rowId);
    if (!row) return;
    const values = { ...row.values, [propId]: value };
    setRows((prev) =>
      prev.map((r) => (r.page.id === rowId ? { ...r, values } : r)),
    );
    await storage.updateRowValues(rowId, values);
    /* 关联双向：同步目标行上的反向关联值 */
    const prop = propById.get(propId);
    if (prop?.type === "relation" && prop.relationDatabaseId && prop.reversePropertyId) {
      const before = Array.isArray(row.values[propId]) ? (row.values[propId] as string[]) : [];
      const after = Array.isArray(value) ? value : [];
      const added = after.filter((id) => !before.includes(id));
      const removed = before.filter((id) => !after.includes(id));
      if (added.length || removed.length) {
        const targetId = prop.relationDatabaseId;
        const fresh =
          targetId === pageId ? null : await storage.getDatabase(targetId);
        const targetRows = targetId === pageId ? rows : (fresh?.rows ?? []);
        const revId = prop.reversePropertyId;
        const updates = new Map<string, Record<string, CellValue>>();
        for (const tid of [...added, ...removed]) {
          const tRow =
            tid === rowId
              ? { ...row, values }
              : targetRows.find((r) => r.page.id === tid);
          if (!tRow) continue;
          const cur = Array.isArray(tRow.values[revId])
            ? [...(tRow.values[revId] as string[])]
            : [];
          const next = added.includes(tid)
            ? [...new Set([...cur, rowId])]
            : cur.filter((id) => id !== rowId);
          updates.set(tid, { ...tRow.values, [revId]: next });
        }
        for (const [tid, vals] of updates) {
          if (tid === rowId) {
            const merged = { ...values, [revId]: vals[revId] };
            setRows((prev) =>
              prev.map((r) => (r.page.id === rowId ? { ...r, values: merged } : r)),
            );
            await storage.updateRowValues(rowId, merged);
          } else {
            await storage.updateRowValues(tid, vals);
            if (targetId === pageId) {
              setRows((prev) =>
                prev.map((r) => (r.page.id === tid ? { ...r, values: vals } : r)),
              );
            }
          }
        }
        void loadAllDbs();
      }
    }
  };

  const renameRow = async (rowId: string, title: string) => {
    setRows((prev) =>
      prev.map((r) =>
        r.page.id === rowId ? { ...r, page: { ...r.page, title } } : r,
      ),
    );
    await storage.updatePage(rowId, { title });
    onMutate();
  };

  const deleteRows = async (ids: string[]) => {
    const now = Date.now();
    for (const id of ids) await storage.updatePage(id, { deletedAt: now });
    setRows((prev) => prev.filter((r) => !ids.includes(r.page.id)));
    setChecked(new Set());
    onMutate();
    showToast(ids.length > 1 ? `已删除 ${ids.length} 行（回收站可恢复）` : "已删除该行（回收站可恢复）");
  };

  const dropRow = async (targetId: string, pos: "before" | "after") => {
    if (!dragRowId || dragRowId === targetId) return;
    const ordered = [...rows].sort(
      (a, b) => a.sortOrder - b.sortOrder || a.page.createdAt - b.page.createdAt,
    );
    const from = ordered.findIndex((r) => r.page.id === dragRowId);
    const [moved] = ordered.splice(from, 1);
    let to = ordered.findIndex((r) => r.page.id === targetId);
    if (pos === "after") to += 1;
    ordered.splice(to, 0, moved);
    const next = ordered.map((r, i) => ({ ...r, sortOrder: i }));
    setRows(next);
    await storage.reorderRows(pageId, next.map((r) => r.page.id));
  };

  /* ---------- 列操作 ---------- */

  const addColumn = (type: PropertyType, at?: { x: number; y: number }) => {
    if (!def) return;
    if (type === "relation") {
      void loadAllDbs();
      setPop({ kind: "relationTarget", x: at?.x ?? window.innerWidth - 320, y: at?.y ?? 140 });
      return;
    }
    if (type === "rollup") {
      if (!def.properties.some((p) => p.type === "relation")) {
        showToast("先添加一个关联列，汇总才能计算");
        setPop(null);
        return;
      }
      setPop({ kind: "rollupConfig", x: at?.x ?? window.innerWidth - 360, y: at?.y ?? 140 });
      return;
    }
    const base = TYPE_META[type].name;
    let name = base;
    let n = 2;
    while (def.properties.some((p) => p.name === name)) name = `${base} ${n++}`;
    const prop: PropertyDef = {
      id: newId(),
      name,
      type,
      width: type === "checkbox" ? 100 : 160,
      hidden: false,
      options:
        type === "select" || type === "multiSelect"
          ? [{ id: newId(), name: "选项 1", color: "gray" }]
          : undefined,
    };
    persistDef({ ...def, properties: [...def.properties, prop] }, true);
    setPop(null);
    setRenamingCol(prop.id);
  };

  /** 建关联列：目标库自动生成反向关联列，双向落库。 */
  const createRelationColumn = async (targetDbId: string) => {
    if (!def) return;
    const targetPage = dbPages.find((d) => d.id === targetDbId);
    const myTitle = dbPages.find((d) => d.id === pageId)?.title || "关联";
    const relId = newId();
    const revId = newId();
    const prop: PropertyDef = {
      id: relId,
      name: targetPage?.title || "关联",
      type: "relation",
      width: 200,
      hidden: false,
      relationDatabaseId: targetDbId,
      reversePropertyId: revId,
    };
    const reverse: PropertyDef = {
      id: revId,
      name: myTitle,
      type: "relation",
      width: 200,
      hidden: false,
      relationDatabaseId: pageId,
      reversePropertyId: relId,
    };
    if (targetDbId === pageId) {
      persistDef({ ...def, properties: [...def.properties, prop, reverse] }, true);
    } else {
      const target = await storage.getDatabase(targetDbId);
      if (target) {
        try {
          await storage.saveDatabaseDef(
            normalizeDatabaseDef({
              ...target.def,
              properties: [...target.def.properties, reverse],
            }),
          );
        } catch (e) {
          showToast(humanizeError(e, "关联列创建失败（目标库定义未保存）"));
          return;
        }
      }
      persistDef({ ...def, properties: [...def.properties, prop] }, true);
    }
    setPop(null);
    setRenamingCol(relId);
    void loadAllDbs();
    onMutate();
  };

  const createRollupColumn = (cfg: NonNullable<PropertyDef["rollup"]>) => {
    if (!def) return;
    const rel = def.properties.find((p) => p.id === cfg.relationPropertyId);
    const targetDef = rel?.relationDatabaseId
      ? allDbs.get(rel.relationDatabaseId)?.def
      : undefined;
    const targetName =
      cfg.targetPropertyId === "title"
        ? "名称"
        : (targetDef?.properties.find((p) => p.id === cfg.targetPropertyId)?.name ?? "");
    const prop: PropertyDef = {
      id: newId(),
      name: `${targetName}${AGG_META[cfg.aggregation]}`,
      type: "rollup",
      width: 140,
      hidden: false,
      rollup: cfg,
    };
    persistDef({ ...def, properties: [...def.properties, prop] }, true);
    setPop(null);
    setRenamingCol(prop.id);
  };

  const updateProp = (propId: string, patch: Partial<PropertyDef>, immediate = true) => {
    if (!def) return;
    persistDef(
      {
        ...def,
        properties: def.properties.map((p) =>
          p.id === propId ? { ...p, ...patch } : p,
        ),
      },
      immediate,
    );
  };

  const changePropType = async (prop: PropertyDef, type: PropertyType) => {
    if (!def || prop.type === type) return;
    if (prop.type === "relation" || prop.type === "rollup" || type === "relation" || type === "rollup") {
      showToast("关联/汇总列不能转换类型，请删除后重建");
      setPop(null);
      return;
    }
    /* 值转换：尽量保留可读文本；转单选/多选时按文本建选项 */
    const options: SelectOption[] =
      type === "select" || type === "multiSelect" ? [...(prop.options ?? [])] : [];
    const optionFor = (name: string): string => {
      let opt = options.find((o) => o.name === name);
      if (!opt) {
        opt = {
          id: newId(),
          name,
          color: OPTION_COLORS[options.length % OPTION_COLORS.length],
        };
        options.push(opt);
      }
      return opt.id;
    };
    const nextRows = rows.map((row) => {
      const text = cellText(row, prop.id);
      let value: CellValue = null;
      if (text) {
        if (type === "number") {
          const num = Number(text.replace(/[^\d.-]/g, ""));
          value = Number.isFinite(num) && text.trim() !== "" ? num : null;
        } else if (type === "select") value = optionFor(text);
        else if (type === "multiSelect")
          value = text.split(/[\s,，、]+/).filter(Boolean).map(optionFor);
        else if (type === "date")
          value = /^\d{4}-\d{2}-\d{2}/.test(text) ? text.slice(0, 10) : null;
        else if (type === "checkbox")
          value = /^(true|是|✓|1)$/i.test(text.trim());
        else value = text;
      }
      return { ...row, values: { ...row.values, [prop.id]: value } };
    });
    setRows(nextRows);
    for (const r of nextRows) await storage.updateRowValues(r.page.id, r.values);
    persistDef(
      {
        ...def,
        properties: def.properties.map((p) =>
          p.id === prop.id
            ? { ...p, type, options: options.length ? options : undefined }
            : p,
        ),
        groupBy: def.groupBy === prop.id && type !== "select" ? null : def.groupBy,
        filters: def.filters.filter((f) => f.propertyId !== prop.id),
        views: (def.views ?? []).map((v) => ({
          ...v,
          groupBy: v.groupBy === prop.id && type !== "select" ? null : v.groupBy,
          filters: v.filters.filter((f) => f.propertyId !== prop.id),
        })),
      },
      true,
    );
    setPop(null);
  };

  const deleteColumn = async (propId: string) => {
    if (!def) return;
    const prop = propById.get(propId);
    /* 删关联列时同步删目标库反向列；删汇总依赖的关联列时汇总列一并删 */
    const extraDelete = new Set<string>();
    if (prop?.type === "relation") {
      for (const p of def.properties) {
        if (p.type === "rollup" && p.rollup?.relationPropertyId === propId)
          extraDelete.add(p.id);
      }
      if (prop.relationDatabaseId && prop.reversePropertyId) {
        if (prop.relationDatabaseId === pageId) {
          extraDelete.add(prop.reversePropertyId);
        } else {
          const target = await storage.getDatabase(prop.relationDatabaseId);
          if (target) {
            try {
              await storage.saveDatabaseDef(
                normalizeDatabaseDef({
                  ...target.def,
                  properties: target.def.properties.filter(
                    (p) => p.id !== prop.reversePropertyId,
                  ),
                }),
              );
            } catch (e) {
              showToast(humanizeError(e, "关联列删除失败（目标库定义未保存）"));
              return;
            }
            for (const r of target.rows) {
              if (prop.reversePropertyId in r.values) {
                const vals = { ...r.values };
                delete vals[prop.reversePropertyId];
                await storage.updateRowValues(r.page.id, vals);
              }
            }
          }
        }
      }
    }
    const gone = new Set([propId, ...extraDelete]);
    persistDef(
      {
        ...def,
        properties: def.properties.filter((p) => !gone.has(p.id)),
        filters: def.filters.filter((f) => !gone.has(f.propertyId)),
        sorts: def.sorts.filter((s) => !gone.has(s.propertyId)),
        groupBy: def.groupBy && gone.has(def.groupBy) ? null : def.groupBy,
        views: (def.views ?? []).map((v) => ({
          ...v,
          filters: v.filters.filter((f) => !gone.has(f.propertyId)),
          sorts: v.sorts.filter((s) => !gone.has(s.propertyId)),
          groupBy: v.groupBy && gone.has(v.groupBy) ? null : v.groupBy,
          datePropertyId:
            v.datePropertyId && gone.has(v.datePropertyId) ? null : v.datePropertyId,
          hidden: v.hidden.filter((id) => !gone.has(id)),
        })),
      },
      true,
    );
    const nextRows = rows.map((r) => {
      const values = { ...r.values };
      for (const id of gone) delete values[id];
      return { ...r, values };
    });
    setRows(nextRows);
    for (const r of nextRows) await storage.updateRowValues(r.page.id, r.values);
    setPop(null);
    void loadAllDbs();
  };

  const startResize = (e: React.MouseEvent, propId: string, startWidth: number) => {
    e.preventDefault();
    e.stopPropagation();
    const startX = e.clientX;
    const onMove = (ev: MouseEvent) => {
      const width = Math.max(80, Math.min(560, startWidth + ev.clientX - startX));
      if (!def) return;
      if (propId === "title") setDef({ ...def, titleWidth: width });
      else
        setDef({
          ...def,
          properties: def.properties.map((p) =>
            p.id === propId ? { ...p, width } : p,
          ),
        });
    };
    const onUp = (ev: MouseEvent) => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      if (!def) return;
      const width = Math.max(80, Math.min(560, startWidth + ev.clientX - startX));
      if (propId === "title") persistDef({ ...def, titleWidth: width }, true);
      else updateProp(propId, { width });
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  if (!def) return <div className="db-loading">加载数据库…</div>;

  const totalWidth =
    52 + def.titleWidth + visibleProps.reduce((sum, p) => sum + p.width, 0) + 44;
  const allChecked =
    displayRows.length > 0 && displayRows.every((r) => checked.has(r.page.id));

  const openPop = (e: React.MouseEvent, next: Pop) => {
    e.stopPropagation();
    setPop((cur) =>
      cur && next && cur.kind === next.kind && JSON.stringify(cur) === JSON.stringify(next)
        ? null
        : next,
    );
  };

  const toolbarBtn = (
    kind: "filter" | "sort" | "group" | "props",
    icon: React.ReactNode,
    label: string,
    active: boolean,
  ) => (
    <button
      className={"db-tool-btn" + (active ? " active" : "")}
      aria-label={label}
      onClick={(e) => {
        const rect = (e.currentTarget as HTMLButtonElement).getBoundingClientRect();
        openPop(e, { kind, x: rect.right, y: rect.bottom + 6 });
      }}
    >
      {icon}
      <span>{label}</span>
    </button>
  );

  const renderCell = (row: DatabaseRow, prop: PropertyDef) => {
    const v = row.values[prop.id];
    const isEditing = editing?.rowId === row.page.id && editing.propId === prop.id;
    if (prop.type === "checkbox") {
      return (
        <button
          className={"db-checkbox" + (v === true ? " checked" : "")}
          aria-label={`${prop.name} ${v === true ? "已勾选" : "未勾选"}`}
          onClick={() => void setCell(row.page.id, prop.id, v !== true)}
        >
          {v === true && <Check size={13} strokeWidth={3} />}
        </button>
      );
    }
    if (isEditing && (prop.type === "text" || prop.type === "number" || prop.type === "url")) {
      return (
        <CellInput
          initial={v === null || v === undefined ? "" : String(v)}
          type={prop.type === "number" ? "number" : "text"}
          onDone={(text) => {
            setEditing(null);
            if (prop.type === "number") {
              const num = text.trim() === "" ? null : Number(text);
              void setCell(row.page.id, prop.id, num !== null && Number.isFinite(num) ? num : null);
            } else {
              void setCell(row.page.id, prop.id, text.trim() === "" ? null : text);
            }
          }}
        />
      );
    }
    let content: React.ReactNode = null;
    if (prop.type === "relation") {
      const titles = relationTitles(prop, v);
      content = titles.length ? (
        <span className="db-chips">
          {titles.map((t) => (
            <span key={t.id} className="db-relation-chip">
              <span className="db-relation-icon">
                {t.icon ?? <FileText size={13} strokeWidth={1.7} />}
              </span>
              {t.title}
            </span>
          ))}
        </span>
      ) : null;
    } else if (prop.type === "rollup") {
      const n = rollupValue(row, prop);
      content =
        n === null ? null : (
          <span className="db-number db-rollup">
            {Number.isInteger(n) ? n : Math.round(n * 100) / 100}
          </span>
        );
    } else if (prop.type === "select" && typeof v === "string") {
      const opt = prop.options?.find((o) => o.id === v);
      if (opt) content = <span className={`db-chip chip-${opt.color}`}>{opt.name}</span>;
    } else if (prop.type === "multiSelect" && Array.isArray(v)) {
      content = (
        <span className="db-chips">
          {v.map((id) => {
            const opt = prop.options?.find((o) => o.id === id);
            return opt ? (
              <span key={id} className={`db-chip chip-${opt.color}`}>
                {opt.name}
              </span>
            ) : null;
          })}
        </span>
      );
    } else if (prop.type === "date" && typeof v === "string" && v) {
      const d = new Date(`${v}T00:00:00`);
      content = (
        <span className="db-date">
          {d.getFullYear()}年{d.getMonth() + 1}月{d.getDate()}日
        </span>
      );
    } else if (prop.type === "url" && typeof v === "string" && v) {
      content = (
        <span className="db-url">
          <span className="db-url-text">{v.replace(/^https?:\/\//, "")}</span>
          <a
            href={/^https?:\/\//.test(v) ? v : `https://${v}`}
            target="_blank"
            rel="noreferrer"
            aria-label="打开链接"
            title="打开链接"
            onClick={(e) => e.stopPropagation()}
          >
            <SquareArrowOutUpRight size={13} strokeWidth={1.8} />
          </a>
        </span>
      );
    } else if (v !== null && v !== undefined && v !== "") {
      content = <span className={prop.type === "number" ? "db-number" : undefined}>{String(v)}</span>;
    }
    return (
      <div
        className="db-cell-inner"
        role="button"
        tabIndex={0}
        aria-label={`编辑${prop.name}`}
        onClick={(e) => {
          if (prop.type === "rollup") {
            showToast("汇总列为实时计算，只读");
            return;
          }
          if (
            prop.type === "select" ||
            prop.type === "multiSelect" ||
            prop.type === "date" ||
            prop.type === "relation"
          ) {
            const rect = (e.currentTarget as HTMLDivElement).getBoundingClientRect();
            openPop(e, {
              kind: "cell",
              rowId: row.page.id,
              propId: prop.id,
              x: rect.left,
              y: rect.bottom + 2,
              w: Math.max(rect.width, 240),
            });
          } else {
            setEditing({ rowId: row.page.id, propId: prop.id });
          }
        }}
      >
        {content}
      </div>
    );
  };

  const renderRow = (row: DatabaseRow) => {
    const isChecked = checked.has(row.page.id);
    const hint = dropHint?.id === row.page.id ? dropHint.pos : null;
    return (
      <tr
        key={row.page.id}
        ref={rowHeights.measure(row.page.id)}
        className={
          "db-row" + (isChecked ? " checked" : "") + (hint ? ` drop-${hint}` : "")
        }
        data-row-id={row.page.id}
        onDragOver={(e) => {
          if (!dragRowId || dragRowId === row.page.id) return;
          e.preventDefault();
          const rect = (e.currentTarget as HTMLTableRowElement).getBoundingClientRect();
          setDropHint({
            id: row.page.id,
            pos: e.clientY - rect.top < rect.height / 2 ? "before" : "after",
          });
        }}
        onDrop={(e) => {
          e.preventDefault();
          if (dropHint?.id === row.page.id) void dropRow(row.page.id, dropHint.pos);
          setDragRowId(null);
          setDropHint(null);
        }}
      >
        <td className="db-gutter">
          <span className="db-gutter-inner">
            <span
              className={"db-grip" + (def.sorts.length ? " disabled" : "")}
              title={def.sorts.length ? "排序生效时不能拖拽" : "拖拽排序"}
              draggable={def.sorts.length === 0}
              onDragStart={(e) => {
                setDragRowId(row.page.id);
                e.dataTransfer.effectAllowed = "move";
                e.dataTransfer.setData("text/plain", row.page.id);
              }}
              onDragEnd={() => {
                setDragRowId(null);
                setDropHint(null);
              }}
            >
              <GripVertical size={15} strokeWidth={1.8} />
            </span>
            <button
              className={"db-checkbox row-check" + (isChecked ? " checked" : "")}
              aria-label={isChecked ? "取消选择该行" : "选择该行"}
              onClick={() =>
                setChecked((prev) => {
                  const next = new Set(prev);
                  if (next.has(row.page.id)) next.delete(row.page.id);
                  else next.add(row.page.id);
                  return next;
                })
              }
            >
              {isChecked && <Check size={13} strokeWidth={3} />}
            </button>
          </span>
        </td>
        <td className="db-cell db-title-cell">
          {editing?.rowId === row.page.id && editing.propId === "title" ? (
            <CellInput
              initial={row.page.title}
              onDone={(text) => {
                setEditing(null);
                if (text !== row.page.title) void renameRow(row.page.id, text);
              }}
            />
          ) : (
            <div
              className="db-cell-inner db-title-inner"
              role="button"
              tabIndex={0}
              aria-label="编辑标题"
              onClick={() => setEditing({ rowId: row.page.id, propId: "title" })}
            >
              <span className="db-title-icon">
                {row.page.icon ?? <FileText size={16} strokeWidth={1.7} />}
              </span>
              <span className={"db-title-text" + (row.page.title ? "" : " untitled")}>
                {row.page.title || "无标题"}
              </span>
              <button
                className="db-open-btn"
                aria-label="打开页面"
                onClick={(e) => {
                  e.stopPropagation();
                  onOpenRow(row.page.id);
                }}
              >
                打开
              </button>
            </div>
          )}
        </td>
        {visibleProps.map((prop) => (
          <td key={prop.id} className="db-cell">
            {renderCell(row, prop)}
          </td>
        ))}
        <td className="db-cell db-tail" />
      </tr>
    );
  };

  const colSpan = 2 + visibleProps.length + 1;
  const groupProp = def.groupBy ? propById.get(def.groupBy) : undefined;

  /* ---------- 多视图（P2a） ---------- */
  const switchView = (viewId: string) => {
    const target = (def.views ?? []).find((v) => v.id === viewId);
    persistDef(
      {
        ...def,
        activeViewId: viewId,
        filters: target?.filters ?? [],
        sorts: target?.sorts ?? [],
        groupBy: target?.groupBy ?? null,
      },
      true,
    );
  };
  const addView = (type: DbViewType) => {
    const firstSelect = def.properties.find((p) => p.type === "select");
    const firstDate = def.properties.find((p) => p.type === "date");
    const nv: DbView = {
      id: newId(),
      name: VIEW_META[type].name,
      type,
      filters: [],
      sorts: [],
      groupBy: type === "kanban" ? (firstSelect?.id ?? null) : null,
      datePropertyId: type === "calendar" ? (firstDate?.id ?? null) : null,
      hidden: [],
    };
    persistDef(
      {
        ...def,
        views: [...(def.views ?? []), nv],
        activeViewId: nv.id,
        filters: nv.filters,
        sorts: nv.sorts,
        groupBy: nv.groupBy,
      },
      true,
    );
    setPop(null);
  };
  const patchView = (viewId: string, patch: Partial<DbView>) => {
    const target = (def.views ?? []).find((v) => v.id === viewId);
    const merged = target ? { ...target, ...patch } : null;
    persistDef(
      {
        ...def,
        views: (def.views ?? []).map((v) =>
          v.id === viewId ? { ...v, ...patch } : v,
        ),
        ...(viewId === def.activeViewId && merged
          ? { filters: merged.filters, sorts: merged.sorts, groupBy: merged.groupBy }
          : {}),
      },
      true,
    );
  };
  const deleteView = (viewId: string) => {
    const views = (def.views ?? []).filter((v) => v.id !== viewId);
    if (!views.length) return;
    const deletedIdx = (def.views ?? []).findIndex((v) => v.id === viewId);
    const nextActive =
      def.activeViewId === viewId
        ? views[Math.max(0, deletedIdx - 1)]
        : views.find((v) => v.id === def.activeViewId) ?? views[0];
    persistDef(
      {
        ...def,
        views,
        activeViewId: nextActive.id,
        filters: nextActive.filters,
        sorts: nextActive.sorts,
        groupBy: nextActive.groupBy,
      },
      true,
    );
    setPop(null);
  };

  const renderCardProps = (row: DatabaseRow, excludeId?: string | null) => {
    const props = visibleProps.filter((p) => p.id !== excludeId);
    const items = props
      .map((prop) => {
        if (prop.type === "select") {
          const opt = prop.options?.find((o) => o.id === row.values[prop.id]);
          return opt ? (
            <span key={prop.id} className={`db-chip chip-${opt.color}`}>
              {opt.name}
            </span>
          ) : null;
        }
        if (prop.type === "multiSelect" && Array.isArray(row.values[prop.id])) {
          return (row.values[prop.id] as string[]).map((id) => {
            const opt = prop.options?.find((o) => o.id === id);
            return opt ? (
              <span key={prop.id + id} className={`db-chip chip-${opt.color}`}>
                {opt.name}
              </span>
            ) : null;
          });
        }
        if (prop.type === "relation") {
          const titles = relationTitles(prop, row.values[prop.id]);
          return titles.length ? (
            <span key={prop.id} className="db-card-prop">
              <ArrowLeftRight size={12} strokeWidth={1.8} />
              {titles.map((t) => t.title).join("、")}
            </span>
          ) : null;
        }
        if (prop.type === "checkbox") {
          return row.values[prop.id] === true ? (
            <span key={prop.id} className="db-card-prop">
              <Check size={12} strokeWidth={2.4} /> {prop.name}
            </span>
          ) : null;
        }
        const text = cellText(row, prop.id);
        return text ? (
          <span key={prop.id} className="db-card-prop">
            {prop.type === "date"
              ? text.replace(/^(\d{4})-(\d{2})-(\d{2})$/, "$2月$3日")
              : text}
          </span>
        ) : null;
      })
      .filter(Boolean);
    return items.length ? <div className="db-card-props">{items}</div> : null;
  };

  const renderKanban = () => {
    const prop = view?.groupBy ? propById.get(view.groupBy) : undefined;
    if (!prop || prop.type !== "select") {
      return (
        <div className="db-view-empty">
          看板需要一个单选列分列。
          {def.properties.some((p) => p.type === "select") ? (
            <span>点上方「分组」选择单选列。</span>
          ) : (
            <span>先在表格视图添加一列单选。</span>
          )}
        </div>
      );
    }
    const cols = [
      ...(prop.options ?? []).map((o) => ({ key: o.id, option: o })),
      { key: "__none__", option: null as SelectOption | null },
    ];
    return (
      <div
        className="db-kanban"
        data-testid="kanban-view"
        data-total-cards={displayRows.length}
        ref={kanbanScroll.anchorRef}
      >
        {cols.map(({ key, option }) => {
          const list = displayRows.filter((r) => {
            const v = r.values[prop.id];
            return option ? v === option.id : typeof v !== "string" || !prop.options?.some((o) => o.id === v);
          });
          if (!option && list.length === 0 && dragCardId === null) {
            /* 无状态列常驻（拖放目标），空时也显示 */
          }
          return (
            <section
              key={key}
              className={"db-kanban-col" + (dropCol === key ? " drop" : "")}
              data-col={option?.name ?? "无状态"}
              onDragOver={(e) => {
                if (!dragCardId) return;
                e.preventDefault();
                setDropCol(key);
              }}
              onDragLeave={() => setDropCol((c) => (c === key ? null : c))}
              onDrop={(e) => {
                e.preventDefault();
                if (dragCardId) void setCell(dragCardId, prop.id, option?.id ?? null);
                setDragCardId(null);
                setDropCol(null);
              }}
            >
              <header className="db-kanban-head">
                {option ? (
                  <span className={`db-chip chip-${option.color}`}>{option.name}</span>
                ) : (
                  <span className="db-group-none">无状态</span>
                )}
                <span className="db-group-count">{list.length}</span>
                <button
                  className="db-kanban-add"
                  aria-label={`在${option?.name ?? "无状态"}新建`}
                  onClick={() =>
                    void addRow(
                      option ? { propId: prop.id, value: option.id } : undefined,
                    )
                  }
                >
                  <Plus size={15} strokeWidth={1.8} />
                </button>
              </header>
              <div className="db-kanban-cards" data-total-cards={list.length}>
                {(() => {
                  // 列内卡片虚拟化：5000 卡只渲染视口内，上下占位撑总高
                  const m = kanbanScroll.metrics;
                  const win = measuredWindow(
                    list.map((r) => r.page.id),
                    (id) => cardHeights.heightOf(id) + 8,
                    m.scrollTop - m.anchorTop - 48,
                    m.viewportH,
                  );
                  return (
                    <>
                      {win.topPad > 0 && (
                        <div style={{ height: win.topPad, flex: "none" }} />
                      )}
                      {list.slice(win.start, win.end).map((row) => (
                        <article
                          key={row.page.id}
                          ref={cardHeights.measure(row.page.id)}
                          className="db-card"
                          data-card-id={row.page.id}
                          draggable
                          onDragStart={(e) => {
                            setDragCardId(row.page.id);
                            e.dataTransfer.effectAllowed = "move";
                            e.dataTransfer.setData("text/plain", row.page.id);
                          }}
                          onDragEnd={() => {
                            setDragCardId(null);
                            setDropCol(null);
                          }}
                          onClick={() => onOpenRow(row.page.id)}
                        >
                          <div className="db-card-title">
                            <span className="db-title-icon">
                              {row.page.icon ?? <FileText size={15} strokeWidth={1.7} />}
                            </span>
                            <span>{row.page.title || "无标题"}</span>
                          </div>
                          {renderCardProps(row, prop.id)}
                        </article>
                      ))}
                      {win.bottomPad > 0 && (
                        <div style={{ height: win.bottomPad, flex: "none" }} />
                      )}
                    </>
                  );
                })()}
                {list.length === 0 && <div className="db-kanban-empty">暂无卡片</div>}
              </div>
              <button
                className="db-kanban-new"
                onClick={() =>
                  void addRow(option ? { propId: prop.id, value: option.id } : undefined)
                }
              >
                <Plus size={14} strokeWidth={1.8} /> 新建
              </button>
            </section>
          );
        })}
      </div>
    );
  };

  const renderCalendar = () => {
    const prop = view?.datePropertyId
      ? propById.get(view.datePropertyId)
      : def.properties.find((p) => p.type === "date");
    if (!prop || prop.type !== "date") {
      return (
        <div className="db-view-empty">
          日历需要一个日期列。先在表格视图添加一列日期。
        </div>
      );
    }
    const { y, m } = calMonth;
    const first = new Date(y, m, 1);
    const startOffset = (first.getDay() + 6) % 7; // 周一为首列
    const daysInMonth = new Date(y, m + 1, 0).getDate();
    const cells: { date: string; day: number; inMonth: boolean }[] = [];
    for (let i = 0; i < 42; i++) {
      const d = new Date(y, m, 1 - startOffset + i);
      const iso = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
      cells.push({ date: iso, day: d.getDate(), inMonth: d.getMonth() === m });
      if (i >= startOffset + daysInMonth - 1 && cells.length % 7 === 0) break;
    }
    const todayIso = (() => {
      const t = new Date();
      return `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, "0")}-${String(t.getDate()).padStart(2, "0")}`;
    })();
    const byDate = new Map<string, DatabaseRow[]>();
    let noDate = 0;
    for (const row of displayRows) {
      const v = row.values[prop.id];
      if (typeof v === "string" && v) {
        byDate.set(v, [...(byDate.get(v) ?? []), row]);
      } else noDate++;
    }
    const statusProp = def.properties.find((p) => p.type === "select");
    const move = (delta: number) => {
      const d = new Date(y, m + delta, 1);
      setCalMonth({ y: d.getFullYear(), m: d.getMonth() });
    };
    return (
      <div className="db-calendar" data-testid="calendar-view">
        <div className="db-cal-head">
          <span className="db-cal-title">
            {y}年{m + 1}月
          </span>
          <span className="db-toolbar-spacer" />
          <button className="db-cal-nav" aria-label="上个月" onClick={() => move(-1)}>
            <ChevronLeft size={16} strokeWidth={1.8} />
          </button>
          <button
            className="db-cal-today"
            onClick={() => {
              const t = new Date();
              setCalMonth({ y: t.getFullYear(), m: t.getMonth() });
            }}
          >
            今天
          </button>
          <button className="db-cal-nav" aria-label="下个月" onClick={() => move(1)}>
            <ChevronRight size={16} strokeWidth={1.8} />
          </button>
        </div>
        <div className="db-cal-weekdays">
          {["一", "二", "三", "四", "五", "六", "日"].map((d) => (
            <span key={d}>周{d}</span>
          ))}
        </div>
        <div className="db-cal-grid">
          {cells.map((cell) => {
            const events = byDate.get(cell.date) ?? [];
            return (
              <div
                key={cell.date}
                className={
                  "db-cal-cell" +
                  (cell.inMonth ? "" : " out") +
                  (cell.date === todayIso ? " today" : "")
                }
                data-date={cell.date}
                onClick={() => void addRow({ propId: prop.id, value: cell.date })}
                title="点击新建带日期的行"
              >
                <span className="db-cal-day">{cell.day}</span>
                {events.slice(0, 3).map((row) => {
                  const opt = statusProp?.options?.find(
                    (o) => o.id === row.values[statusProp.id],
                  );
                  return (
                    <button
                      key={row.page.id}
                      className={`db-cal-event chip-${opt?.color ?? "gray"}`}
                      data-event-id={row.page.id}
                      onClick={(e) => {
                        e.stopPropagation();
                        onOpenRow(row.page.id);
                      }}
                    >
                      {row.page.title || "无标题"}
                    </button>
                  );
                })}
                {events.length > 3 && (
                  <span className="db-cal-more">+{events.length - 3} 更多</span>
                )}
              </div>
            );
          })}
        </div>
        {noDate > 0 && (
          <div className="db-cal-nodate">{noDate} 行未设置{prop.name}</div>
        )}
      </div>
    );
  };

  const renderGalleryCard = (row: DatabaseRow) => {
    const cover = row.page.cover;
    const coverCss = cover?.startsWith("preset:")
      ? COVER_CSS[cover.slice(7)]
      : undefined;
    /* 图床封面：attachment:<id> 经 resolveCover 解析为可显示 URL；
       与 data: 封面同走懒加载 img（虚拟化只挂视口行） */
    const coverImg = cover?.startsWith("data:")
      ? cover
      : cover?.startsWith("attachment:")
        ? resolvedCovers.get(cover.slice("attachment:".length))
        : undefined;
    return (
      <article
        key={row.page.id}
        className="db-gallery-card"
        data-card-id={row.page.id}
        onClick={() => onOpenRow(row.page.id)}
      >
        <div
          className="db-gallery-cover"
          style={coverCss ? { background: coverCss } : undefined}
        >
          {coverImg ? (
            /* 封面懒加载：虚拟化只挂视口行，img 再加 loading=lazy 双保险 */
            <img
              className="db-gallery-cover-img"
              src={coverImg}
              alt=""
              loading="lazy"
              decoding="async"
              draggable={false}
            />
          ) : (
            !cover && (
              <span className="db-gallery-cover-icon">
                {row.page.icon ?? <FileText size={26} strokeWidth={1.4} />}
              </span>
            )
          )}
        </div>
        <div className="db-gallery-body">
          <div className="db-card-title">
            <span className="db-title-icon">
              {row.page.icon ?? <FileText size={15} strokeWidth={1.7} />}
            </span>
            <span>{row.page.title || "无标题"}</span>
          </div>
          {renderCardProps(row)}
        </div>
      </article>
    );
  };

  /* 画廊按行虚拟化（与表格/看板同一套 virtual.ts）：每行 N 卡，
     N 由容器宽与最小卡宽算（与原 CSS auto-fill minmax 同口径），
     行高实测回填，上下占位撑总高。5000 卡 DOM 降到视口量级。
     「新建」是最后一格，参与分行（滚到底可见）。 */
  const renderGallery = () => {
    const m = galleryScroll.metrics;
    const mobile = window.innerWidth <= 720;
    const gap = mobile ? 10 : 16;
    const minCard = mobile ? 150 : 220;
    const width = m.anchorW > 0 ? m.anchorW : minCard * 3 + gap * 2;
    const cols = Math.max(1, Math.floor((width + gap) / (minCard + gap)));
    const cells: (DatabaseRow | null)[] = [...displayRows, null];
    const rowCount = Math.ceil(cells.length / cols);
    const rowKeys = Array.from({ length: rowCount }, (_, i) => `g${cols}-${i}`);
    const win = measuredWindow(
      rowKeys,
      (key) => galleryRowHeights.heightOf(key),
      m.scrollTop - m.anchorTop,
      m.viewportH,
    );
    return (
      <div
        className="db-gallery"
        data-testid="gallery-view"
        data-total-cards={displayRows.length}
        ref={galleryScroll.anchorRef}
      >
        {win.topPad > 0 && <div style={{ height: win.topPad }} aria-hidden="true" />}
        {rowKeys.slice(win.start, win.end).map((key, ri) => {
          const rowIndex = win.start + ri;
          const rowCells = cells.slice(rowIndex * cols, rowIndex * cols + cols);
          return (
            <div
              key={key}
              ref={galleryRowHeights.measure(key)}
              className="db-gallery-row"
              style={{
                gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))`,
                gap,
                paddingBottom: gap,
              }}
            >
              {rowCells.map((row) =>
                row ? (
                  renderGalleryCard(row)
                ) : (
                  <button
                    key="__new__"
                    className="db-gallery-new"
                    onClick={() => void addRow()}
                  >
                    <Plus size={18} strokeWidth={1.8} /> 新建
                  </button>
                ),
              )}
            </div>
          );
        })}
        {win.bottomPad > 0 && (
          <div style={{ height: win.bottomPad }} aria-hidden="true" />
        )}
      </div>
    );
  };

  return (
    <div className="db-view" data-testid="database-view">
      {/* 工具栏：视图签 + 筛选/排序/分组/属性 + 新建（Notion 式） */}
      <div className="db-toolbar">
        <div className="db-view-tabs" role="tablist" aria-label="数据库视图">
          {(def.views ?? []).map((v) =>
            renamingView === v.id ? (
              <span key={v.id} className="db-view-tab active renaming">
                {VIEW_META[v.type].icon}
                <input
                  className="db-view-rename"
                  defaultValue={v.name}
                  aria-label="视图名称"
                  autoFocus
                  onBlur={(e) => {
                    setRenamingView(null);
                    const name = e.target.value.trim();
                    if (name && name !== v.name) patchView(v.id, { name });
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !e.nativeEvent.isComposing)
                      (e.target as HTMLInputElement).blur();
                    if (e.key === "Escape") setRenamingView(null);
                  }}
                />
              </span>
            ) : (
              <span
                key={v.id}
                className={"db-view-tab" + (v.id === view?.id ? " active" : "")}
                role="tab"
                aria-selected={v.id === view?.id}
                data-view-type={v.type}
                onClick={() => switchView(v.id)}
                onDoubleClick={() => setRenamingView(v.id)}
              >
                {VIEW_META[v.type].icon} {v.name}
                {v.id === view?.id && (
                  <button
                    className="db-view-menu-btn"
                    aria-label="视图菜单"
                    onClick={(e) => {
                      const rect = (e.currentTarget as HTMLButtonElement).getBoundingClientRect();
                      openPop(e, { kind: "viewMenu", viewId: v.id, x: rect.left, y: rect.bottom + 6 });
                    }}
                  >
                    <ChevronDown size={13} strokeWidth={2} />
                  </button>
                )}
              </span>
            ),
          )}
          <button
            className="db-view-add"
            aria-label="添加视图"
            title="添加视图"
            onClick={(e) => {
              const rect = (e.currentTarget as HTMLButtonElement).getBoundingClientRect();
              openPop(e, { kind: "addView", x: rect.left, y: rect.bottom + 6 });
            }}
          >
            <Plus size={15} strokeWidth={1.8} />
          </button>
        </div>
        <span className="db-toolbar-spacer" />
        {defSaveFailed && (
          <span className="db-load-progress" role="alert" data-testid="db-def-save-failed">
            定义保存失败，改动未落盘
            <button className="ghost-btn small" data-testid="db-def-retry" onClick={retrySaveDef}>
              重试保存
            </button>
            <button className="ghost-btn small" data-testid="db-def-rollback" onClick={rollbackDef}>
              回滚
            </button>
          </span>
        )}
        {loadProgress && (
          <span className="db-load-progress" data-testid="db-load-progress">
            载入中 {loadProgress.loaded}
            {loadProgress.total !== null ? ` / ${loadProgress.total}` : ""} 行
            （筛选/汇总随补齐更新）
          </span>
        )}
        {toolbarBtn("filter", <Filter size={16} strokeWidth={1.8} />, "筛选", def.filters.length > 0)}
        {toolbarBtn("sort", <ArrowUpDown size={16} strokeWidth={1.8} />, "排序", def.sorts.length > 0)}
        {(view?.type === "table" || view?.type === "kanban") &&
          toolbarBtn("group", <Layers size={16} strokeWidth={1.8} />, view?.type === "kanban" ? "分列" : "分组", !!def.groupBy)}
        {view?.type === "calendar" && (
          <button
            className="db-tool-btn"
            aria-label="日期列"
            onClick={(e) => {
              const rect = (e.currentTarget as HTMLButtonElement).getBoundingClientRect();
              openPop(e, { kind: "dateProp", x: rect.right, y: rect.bottom + 6 });
            }}
          >
            <CalendarDays size={16} strokeWidth={1.8} />
            <span>
              {propById.get(view.datePropertyId ?? "")?.name ?? "日期列"}
            </span>
          </button>
        )}
        {toolbarBtn("props", <Columns3 size={16} strokeWidth={1.8} />, "属性", (view?.hidden.length ?? 0) > 0)}
        <button className="db-new-btn" onClick={() => void addRow()}>
          新建
        </button>
      </div>

      {(def.filters.length > 0 || def.sorts.length > 0 || def.groupBy) && (
        <div className="db-chips-bar">
          {def.filters.map((f) => (
            <span key={f.id} className="db-active-chip">
              <Filter size={13} strokeWidth={1.8} />
              {f.propertyId === "title" ? "名称" : propById.get(f.propertyId)?.name}{" "}
              {OPS_BY_TYPE[
                f.propertyId === "title"
                  ? "title"
                  : (propById.get(f.propertyId)?.type ?? "text")
              ].find((o) => o.op === f.op)?.name}
              {!NO_VALUE_OPS.includes(f.op) &&
                ` ${propById.get(f.propertyId)?.options?.find((o) => o.id === f.value)?.name ?? f.value ?? ""}`}
              <button
                aria-label="移除筛选"
                onClick={() =>
                  persistDef(
                    { ...def, filters: def.filters.filter((x) => x.id !== f.id) },
                    true,
                  )
                }
              >
                <X size={13} strokeWidth={2} />
              </button>
            </span>
          ))}
          {def.sorts.map((s) => (
            <span key={s.propertyId} className="db-active-chip">
              {s.direction === "asc" ? (
                <ArrowUpWideNarrow size={13} strokeWidth={1.8} />
              ) : (
                <ArrowDownWideNarrow size={13} strokeWidth={1.8} />
              )}
              {s.propertyId === "title" ? "名称" : propById.get(s.propertyId)?.name}
              {s.direction === "asc" ? " 升序" : " 降序"}
              <button
                aria-label="移除排序"
                onClick={() =>
                  persistDef(
                    { ...def, sorts: def.sorts.filter((x) => x.propertyId !== s.propertyId) },
                    true,
                  )
                }
              >
                <X size={13} strokeWidth={2} />
              </button>
            </span>
          ))}
          {view?.type === "table" && def.groupBy && groupProp && (
            <span className="db-active-chip">
              <Layers size={13} strokeWidth={1.8} />
              按{groupProp.name}分组
              <button
                aria-label="取消分组"
                onClick={() => persistDef({ ...def, groupBy: null }, true)}
              >
                <X size={13} strokeWidth={2} />
              </button>
            </span>
          )}
        </div>
      )}

      {view?.type === "kanban" ? (
        renderKanban()
      ) : view?.type === "calendar" ? (
        renderCalendar()
      ) : view?.type === "gallery" ? (
        renderGallery()
      ) : (
      <>
      <div
        className="db-table-scroll"
        data-total-rows={displayRows.length}
        ref={tableScroll.anchorRef}
      >
        {/* 满幅：表宽至少铺满容器，列多时按列宽总和横滑 */}
        <table className="db-table" style={{ width: `max(100%, ${totalWidth}px)` }}>
          <colgroup>
            <col style={{ width: 52 }} />
            <col style={{ width: def.titleWidth }} />
            {visibleProps.map((p) => (
              <col key={p.id} style={{ width: p.width }} />
            ))}
            <col style={{ width: 44 }} />
          </colgroup>
          <thead>
            <tr>
              <th className="db-gutter">
                <span className="db-gutter-inner">
                  <span className="db-grip-spacer" />
                  <button
                    className={"db-checkbox row-check head-check" + (allChecked ? " checked" : "")}
                    aria-label="全选"
                    onClick={() =>
                      setChecked(
                        allChecked
                          ? new Set()
                          : new Set(displayRows.map((r) => r.page.id)),
                      )
                    }
                  >
                    {allChecked && <Check size={13} strokeWidth={3} />}
                  </button>
                </span>
              </th>
              <th className="db-th">
                <ColumnHead
                  name="名称"
                  icon={<Type size={15} strokeWidth={1.8} />}
                  sorted={def.sorts.find((s) => s.propertyId === "title")?.direction}
                  onMenu={(e) => {
                    const rect = (e.currentTarget as HTMLButtonElement).getBoundingClientRect();
                    openPop(e, { kind: "column", propId: "title", x: rect.left, y: rect.bottom + 4 });
                  }}
                  onResize={(e) => startResize(e, "title", def.titleWidth)}
                />
              </th>
              {visibleProps.map((prop) => (
                <th key={prop.id} className="db-th">
                  {renamingCol === prop.id ? (
                    <CellInput
                      initial={prop.name}
                      onDone={(text) => {
                        setRenamingCol(null);
                        if (text.trim() && text.trim() !== prop.name)
                          updateProp(prop.id, { name: text.trim() });
                      }}
                    />
                  ) : (
                    <ColumnHead
                      name={prop.name}
                      icon={TYPE_META[prop.type].icon}
                      sorted={def.sorts.find((s) => s.propertyId === prop.id)?.direction}
                      onMenu={(e) => {
                        const rect = (e.currentTarget as HTMLButtonElement).getBoundingClientRect();
                        openPop(e, { kind: "column", propId: prop.id, x: rect.left, y: rect.bottom + 4 });
                      }}
                      onResize={(e) => startResize(e, prop.id, prop.width)}
                    />
                  )}
                </th>
              ))}
              <th className="db-th db-add-col">
                <button
                  aria-label="添加列"
                  title="添加列"
                  onClick={(e) => {
                    const rect = (e.currentTarget as HTMLButtonElement).getBoundingClientRect();
                    openPop(e, { kind: "addColumn", x: rect.left - 180, y: rect.bottom + 4 });
                  }}
                >
                  <Plus size={16} strokeWidth={1.8} />
                </button>
              </th>
            </tr>
          </thead>
          <tbody>
            {(() => {
              // 表格行虚拟化：分组头/数据行/新建行扁平化后只渲染视口内，
              // 上下占位行撑总高（5000 行 DOM 从 21 万降到视口量级）
              type Item =
                | { key: string; kind: "group"; group: NonNullable<typeof groups>[number]; collapsed: boolean }
                | { key: string; kind: "row"; row: DatabaseRow }
                | { key: string; kind: "new"; groupKey?: string };
              const items: Item[] = [];
              if (groups) {
                for (const group of groups) {
                  const isCollapsed = collapsed.has(group.key);
                  items.push({ key: `g-${group.key}`, kind: "group", group, collapsed: isCollapsed });
                  if (!isCollapsed) {
                    for (const row of group.rows) items.push({ key: row.page.id, kind: "row", row });
                    items.push({ key: `new-${group.key}`, kind: "new", groupKey: group.key });
                  }
                }
              } else {
                for (const row of displayRows) items.push({ key: row.page.id, kind: "row", row });
                items.push({ key: "new", kind: "new" });
              }
              const m = tableScroll.metrics;
              const win = measuredWindow(
                items.map((i) => i.key),
                (key) => rowHeights.heightOf(key),
                m.scrollTop - m.anchorTop - 37,
                m.viewportH,
              );
              const padRow = (h: number, key: string) =>
                h > 0 ? (
                  <tr key={key} className="db-virtual-pad" aria-hidden="true">
                    <td colSpan={colSpan} style={{ height: h, padding: 0, borderBottom: "none" }} />
                  </tr>
                ) : null;
              return (
                <>
                  {padRow(win.topPad, "pad-top")}
                  {items.slice(win.start, win.end).map((item) => {
                    if (item.kind === "row") return renderRow(item.row);
                    if (item.kind === "group") {
                      const { group, collapsed: isCollapsed } = item;
                      return (
                        <tr key={item.key} ref={rowHeights.measure(item.key)} className="db-group-row">
                          <td colSpan={colSpan}>
                            <button
                              className="db-group-head"
                              aria-expanded={!isCollapsed}
                              onClick={() =>
                                setCollapsed((prev) => {
                                  const next = new Set(prev);
                                  if (next.has(group.key)) next.delete(group.key);
                                  else next.add(group.key);
                                  return next;
                                })
                              }
                            >
                              {isCollapsed ? (
                                <ChevronRight size={15} strokeWidth={1.8} />
                              ) : (
                                <ChevronDown size={15} strokeWidth={1.8} />
                              )}
                              {group.option ? (
                                <span className={`db-chip chip-${group.option.color}`}>
                                  {group.option.name}
                                </span>
                              ) : (
                                <span className="db-group-none">未分组</span>
                              )}
                              <span className="db-group-count">{group.rows.length}</span>
                            </button>
                          </td>
                        </tr>
                      );
                    }
                    const group = item.groupKey
                      ? groups?.find((g) => g.key === item.groupKey)
                      : undefined;
                    return (
                      <tr key={item.key} ref={rowHeights.measure(item.key)} className="db-new-row">
                        <td colSpan={colSpan}>
                          <button
                            onClick={() =>
                              void addRow(
                                group?.option && def.groupBy
                                  ? { propId: def.groupBy, value: group.option.id }
                                  : undefined,
                              )
                            }
                          >
                            <Plus size={15} strokeWidth={1.8} /> 新建
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                  {padRow(win.bottomPad, "pad-bottom")}
                </>
              );
            })()}
          </tbody>
        </table>
        {rows.length > 0 && displayRows.length === 0 && (
          <div className="db-empty-filter">没有符合筛选条件的行</div>
        )}
      </div>
      </>
      )}

      {checked.size > 0 && (
        <div className="db-selection-bar">
          <span>{checked.size} 已选</span>
          <button onClick={() => void deleteRows([...checked])}>
            <Trash2 size={15} strokeWidth={1.8} /> 删除
          </button>
          <button onClick={() => setChecked(new Set())}>取消</button>
        </div>
      )}

      {/* ---------- 浮层 ---------- */}
      {pop?.kind === "cell" && (() => {
        const prop = propById.get(pop.propId);
        const row = rows.find((r) => r.page.id === pop.rowId);
        if (!prop || !row) return null;
        return (
          <div
            className="db-pop"
            style={{
              left: Math.max(8, Math.min(pop.x, window.innerWidth - pop.w - 8)),
              top: Math.min(pop.y, window.innerHeight - 320),
              width: pop.w,
            }}
            onClick={(e) => e.stopPropagation()}
          >
            {prop.type === "relation" ? (
              <RelationEditor
                rows={targetRowsOf(prop)}
                value={row.values[prop.id]}
                dbTitle={
                  dbPages.find((d) => d.id === prop.relationDatabaseId)?.title ??
                  "关联"
                }
                onChange={(v) => void setCell(row.page.id, prop.id, v)}
                onOpen={(id) => {
                  setPop(null);
                  onOpenRow(id);
                }}
              />
            ) : prop.type === "date" ? (
              <DateEditor
                value={typeof row.values[prop.id] === "string" ? (row.values[prop.id] as string) : ""}
                onPick={(v) => {
                  void setCell(row.page.id, prop.id, v);
                  setPop(null);
                }}
              />
            ) : (
              <OptionEditor
                prop={prop}
                value={row.values[prop.id]}
                onChange={(v) => {
                  void setCell(row.page.id, prop.id, v);
                  if (prop.type === "select") setPop(null);
                }}
                onPropChange={(patch) => updateProp(prop.id, patch)}
              />
            )}
          </div>
        );
      })()}

      {pop?.kind === "column" && (
        <ColumnMenu
          x={pop.x}
          y={pop.y}
          isTitle={pop.propId === "title"}
          prop={pop.propId === "title" ? null : (propById.get(pop.propId) ?? null)}
          onRename={() => {
            setRenamingCol(pop.propId);
            setPop(null);
          }}
          onChangeType={(type) => {
            const prop = propById.get(pop.propId);
            if (prop) void changePropType(prop, type);
          }}
          onSort={(direction) => {
            persistDef(
              {
                ...def,
                sorts: [
                  { propertyId: pop.propId, direction },
                  ...def.sorts.filter((s) => s.propertyId !== pop.propId),
                ],
              },
              true,
            );
            setPop(null);
          }}
          onFilter={() => {
            const type =
              pop.propId === "title"
                ? "title"
                : (propById.get(pop.propId)?.type ?? "text");
            persistDef(
              {
                ...def,
                filters: [
                  ...def.filters,
                  { id: newId(), propertyId: pop.propId, op: OPS_BY_TYPE[type][0].op, value: "" },
                ],
              },
              true,
            );
            setPop({ kind: "filter", x: window.innerWidth - 120, y: 120 });
          }}
          onHide={() => {
            updateProp(pop.propId, { hidden: true });
            setPop(null);
          }}
          onDelete={() => void deleteColumn(pop.propId)}
        />
      )}

      {pop?.kind === "addColumn" && (
        <div
          className="db-pop db-menu"
          style={{ left: Math.max(8, pop.x), top: pop.y }}
          onClick={(e) => e.stopPropagation()}
        >
          <div className="db-menu-title">添加属性</div>
          {(Object.keys(TYPE_META) as PropertyType[]).map((type) => (
            <button
              key={type}
              onClick={(e) => {
                const rect = (e.currentTarget as HTMLButtonElement).getBoundingClientRect();
                addColumn(type, { x: rect.left - 40, y: rect.top });
              }}
            >
              {TYPE_META[type].icon} {TYPE_META[type].name}
            </button>
          ))}
        </div>
      )}

      {pop?.kind === "filter" && (
        <FilterPanel
          x={pop.x}
          y={pop.y}
          def={def}
          onChange={(filters) => persistDef({ ...def, filters }, true)}
        />
      )}
      {pop?.kind === "sort" && (
        <SortPanel
          x={pop.x}
          y={pop.y}
          def={def}
          onChange={(sorts) => persistDef({ ...def, sorts }, true)}
        />
      )}
      {pop?.kind === "group" && (
        <div
          className="db-pop db-menu"
          style={{ left: Math.max(8, pop.x - 220), top: pop.y }}
          onClick={(e) => e.stopPropagation()}
        >
          <div className="db-menu-title">按单选列分组</div>
          <button
            onClick={() => {
              persistDef({ ...def, groupBy: null }, true);
              setPop(null);
            }}
          >
            <span className="db-menu-check">{!def.groupBy && <Check size={15} strokeWidth={2} />}</span>
            不分组
          </button>
          {def.properties
            .filter((p) => p.type === "select")
            .map((p) => (
              <button
                key={p.id}
                onClick={() => {
                  persistDef({ ...def, groupBy: p.id }, true);
                  setPop(null);
                }}
              >
                <span className="db-menu-check">
                  {def.groupBy === p.id && <Check size={15} strokeWidth={2} />}
                </span>
                {TYPE_META.select.icon} {p.name}
              </button>
            ))}
          {def.properties.every((p) => p.type !== "select") && (
            <div className="db-menu-empty">还没有单选列，先添加一列单选</div>
          )}
        </div>
      )}
      {pop?.kind === "props" && (
        <div
          className="db-pop db-menu"
          style={{ left: Math.max(8, pop.x - 240), top: pop.y }}
          onClick={(e) => e.stopPropagation()}
        >
          <div className="db-menu-title">显示属性</div>
          <div className="db-prop-toggle-row">
            <span className="db-prop-toggle-name">
              <Type size={15} strokeWidth={1.8} /> 名称
            </span>
            <span className="db-prop-locked">首列</span>
          </div>
          {def.properties.map((p) => (
            <div key={p.id} className="db-prop-toggle-row">
              <span className="db-prop-toggle-name">
                {TYPE_META[p.type].icon} {p.name}
              </span>
              <button
                aria-label={(view?.hidden ?? []).includes(p.id) ? `显示${p.name}` : `隐藏${p.name}`}
                title={(view?.hidden ?? []).includes(p.id) ? "显示" : "隐藏"}
                onClick={() => {
                  if (!view) return;
                  const hidden = view.hidden.includes(p.id)
                    ? view.hidden.filter((id) => id !== p.id)
                    : [...view.hidden, p.id];
                  persistDef(
                    {
                      ...def,
                      views: (def.views ?? []).map((v) =>
                        v.id === view.id ? { ...v, hidden } : v,
                      ),
                    },
                    true,
                  );
                }}
              >
                {(view?.hidden ?? []).includes(p.id) ? (
                  <EyeOff size={16} strokeWidth={1.8} />
                ) : (
                  <Eye size={16} strokeWidth={1.8} />
                )}
              </button>
            </div>
          ))}
        </div>
      )}

      {pop?.kind === "addView" && (
        <div
          className="db-pop db-menu"
          style={{ left: Math.max(8, pop.x), top: pop.y }}
          onClick={(e) => e.stopPropagation()}
        >
          <div className="db-menu-title">添加视图</div>
          {(Object.keys(VIEW_META) as DbViewType[]).map((type) => (
            <button key={type} onClick={() => addView(type)}>
              {VIEW_META[type].icon} {VIEW_META[type].name}视图
            </button>
          ))}
        </div>
      )}
      {pop?.kind === "viewMenu" && pop.viewId && (
        <div
          className="db-pop db-menu"
          style={{ left: Math.max(8, pop.x), top: pop.y }}
          onClick={(e) => e.stopPropagation()}
        >
          <button
            onClick={() => {
              setRenamingView(pop.viewId!);
              setPop(null);
            }}
          >
            <Type size={15} strokeWidth={1.8} /> 重命名视图
          </button>
          <button
            onClick={() => {
              const src = (def.views ?? []).find((v) => v.id === pop.viewId);
              if (src) {
                const copy: DbView = {
                  ...src,
                  id: newId(),
                  name: `${src.name} 副本`,
                  filters: src.filters.map((f) => ({ ...f, id: newId() })),
                  sorts: [...src.sorts],
                  hidden: [...src.hidden],
                };
                persistDef(
                  {
                    ...def,
                    views: [...(def.views ?? []), copy],
                    activeViewId: copy.id,
                    filters: copy.filters,
                    sorts: copy.sorts,
                    groupBy: copy.groupBy,
                  },
                  true,
                );
              }
              setPop(null);
            }}
          >
            <Copy size={15} strokeWidth={1.8} /> 复制视图
          </button>
          {(def.views ?? []).length > 1 && (
            <button className="danger" onClick={() => deleteView(pop.viewId!)}>
              <Trash2 size={15} strokeWidth={1.8} /> 删除视图
            </button>
          )}
        </div>
      )}
      {pop?.kind === "relationTarget" && (
        <div
          className="db-pop db-menu"
          style={{ left: Math.max(8, Math.min(pop.x, window.innerWidth - 260)), top: Math.min(pop.y, window.innerHeight - 360) }}
          onClick={(e) => e.stopPropagation()}
        >
          <div className="db-menu-title">关联到哪个数据库</div>
          {dbPages.map((db) => (
            <button key={db.id} onClick={() => void createRelationColumn(db.id)}>
              <Table2 size={15} strokeWidth={1.8} /> {db.title || "无标题"}
              {db.id === pageId && <span className="db-menu-note">本库</span>}
            </button>
          ))}
          {dbPages.length === 0 && <div className="db-menu-empty">还没有其他数据库</div>}
        </div>
      )}
      {pop?.kind === "rollupConfig" && (
        <RollupConfig
          x={pop.x}
          y={pop.y}
          def={def}
          allDbs={allDbs}
          onCreate={createRollupColumn}
        />
      )}
      {pop?.kind === "dateProp" && view && (
        <div
          className="db-pop db-menu"
          style={{ left: Math.max(8, pop.x - 220), top: pop.y }}
          onClick={(e) => e.stopPropagation()}
        >
          <div className="db-menu-title">日历日期列</div>
          {def.properties
            .filter((p) => p.type === "date")
            .map((p) => (
              <button
                key={p.id}
                onClick={() => {
                  patchView(view.id, { datePropertyId: p.id });
                  setPop(null);
                }}
              >
                <span className="db-menu-check">
                  {view.datePropertyId === p.id && <Check size={15} strokeWidth={2} />}
                </span>
                <Calendar size={15} strokeWidth={1.8} /> {p.name}
              </button>
            ))}
          {def.properties.every((p) => p.type !== "date") && (
            <div className="db-menu-empty">还没有日期列</div>
          )}
        </div>
      )}
    </div>
  );
}

/* ---------- 子组件 ---------- */

function ColumnHead({
  name,
  icon,
  sorted,
  onMenu,
  onResize,
}: {
  name: string;
  icon: React.ReactNode;
  sorted?: "asc" | "desc";
  onMenu: (e: React.MouseEvent) => void;
  onResize: (e: React.MouseEvent) => void;
}) {
  return (
    <span className="db-th-inner">
      <button className="db-th-btn" aria-label={`${name}列菜单`} onClick={onMenu}>
        <span className="db-th-icon">{icon}</span>
        <span className="db-th-name">{name}</span>
        {sorted &&
          (sorted === "asc" ? (
            <ArrowUpWideNarrow size={13} strokeWidth={1.8} />
          ) : (
            <ArrowDownWideNarrow size={13} strokeWidth={1.8} />
          ))}
      </button>
      <span
        className="db-col-resize"
        role="separator"
        aria-label={`调整${name}列宽`}
        onMouseDown={onResize}
      />
    </span>
  );
}

function CellInput({
  initial,
  type = "text",
  onDone,
}: {
  initial: string;
  type?: string;
  onDone: (text: string) => void;
}) {
  const [value, setValue] = useState(initial);
  const ref = useRef<HTMLInputElement>(null);
  const done = useRef(false);
  useEffect(() => {
    ref.current?.focus();
    ref.current?.select();
  }, []);
  const finish = (text: string) => {
    if (done.current) return;
    done.current = true;
    onDone(text);
  };
  return (
    <input
      ref={ref}
      className="db-cell-input"
      type={type}
      value={value}
      aria-label="编辑单元格"
      onChange={(e) => setValue(e.target.value)}
      onBlur={() => finish(value)}
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing) return;
        if (e.key === "Enter") finish(value);
        if (e.key === "Escape") finish(initial);
      }}
    />
  );
}

function DateEditor({
  value,
  onPick,
}: {
  value: string;
  onPick: (v: string | null) => void;
}) {
  return (
    <div className="db-date-editor">
      <input
        type="date"
        value={value}
        aria-label="选择日期"
        autoFocus
        onChange={(e) => onPick(e.target.value || null)}
      />
      {value && (
        <button className="db-clear-btn" onClick={() => onPick(null)}>
          清除日期
        </button>
      )}
    </div>
  );
}

function OptionEditor({
  prop,
  value,
  onChange,
  onPropChange,
}: {
  prop: PropertyDef;
  value: CellValue;
  onChange: (v: CellValue) => void;
  onPropChange: (patch: Partial<PropertyDef>) => void;
}) {
  const [draft, setDraft] = useState("");
  const [editingOpt, setEditingOpt] = useState<string | null>(null);
  const options = prop.options ?? [];
  const selectedIds =
    prop.type === "select"
      ? typeof value === "string"
        ? [value]
        : []
      : Array.isArray(value)
        ? value
        : [];

  const toggle = (opt: SelectOption) => {
    if (prop.type === "select") {
      onChange(selectedIds.includes(opt.id) ? null : opt.id);
    } else {
      onChange(
        selectedIds.includes(opt.id)
          ? selectedIds.filter((id) => id !== opt.id)
          : [...selectedIds, opt.id],
      );
    }
  };

  const createOption = () => {
    const name = draft.trim();
    if (!name) return;
    const existing = options.find((o) => o.name === name);
    if (existing) {
      toggle(existing);
      setDraft("");
      return;
    }
    const opt: SelectOption = {
      id: newId(),
      name,
      color: OPTION_COLORS[options.length % OPTION_COLORS.length],
    };
    onPropChange({ options: [...options, opt] });
    if (prop.type === "select") onChange(opt.id);
    else onChange([...selectedIds, opt.id]);
    setDraft("");
  };

  return (
    <div className="db-option-editor">
      <div className="db-option-list">
        {options.map((opt) => (
          <div key={opt.id} className="db-option-row">
            <button
              className="db-option-main"
              aria-label={`选项 ${opt.name}`}
              onClick={() => toggle(opt)}
            >
              <span className={`db-chip chip-${opt.color}`}>{opt.name}</span>
              <span className="db-option-check">
                {selectedIds.includes(opt.id) && <Check size={15} strokeWidth={2} />}
              </span>
            </button>
            <button
              className="db-option-edit"
              aria-label={`编辑选项 ${opt.name}`}
              title="编辑选项"
              onClick={() => setEditingOpt(editingOpt === opt.id ? null : opt.id)}
            >
              <MoreHorizontal size={15} strokeWidth={1.8} />
            </button>
            {editingOpt === opt.id && (
              <div className="db-option-edit-panel">
                <input
                  defaultValue={opt.name}
                  aria-label="选项名称"
                  onBlur={(e) => {
                    const name = e.target.value.trim();
                    if (name && name !== opt.name)
                      onPropChange({
                        options: options.map((o) =>
                          o.id === opt.id ? { ...o, name } : o,
                        ),
                      });
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !e.nativeEvent.isComposing)
                      (e.target as HTMLInputElement).blur();
                  }}
                />
                <div className="db-color-row">
                  {OPTION_COLORS.map((color) => (
                    <button
                      key={color}
                      className={`db-color-dot chip-${color}` + (opt.color === color ? " active" : "")}
                      aria-label={`颜色 ${color}`}
                      title={color}
                      onClick={() =>
                        onPropChange({
                          options: options.map((o) =>
                            o.id === opt.id ? { ...o, color } : o,
                          ),
                        })
                      }
                    />
                  ))}
                </div>
                <button
                  className="db-option-delete"
                  onClick={() => {
                    onPropChange({
                      options: options.filter((o) => o.id !== opt.id),
                    });
                    if (selectedIds.includes(opt.id)) {
                      onChange(
                        prop.type === "select"
                          ? null
                          : selectedIds.filter((id) => id !== opt.id),
                      );
                    }
                    setEditingOpt(null);
                  }}
                >
                  <Trash2 size={14} strokeWidth={1.8} /> 删除选项
                </button>
              </div>
            )}
          </div>
        ))}
        {options.length === 0 && <div className="db-menu-empty">还没有选项，在下方创建</div>}
      </div>
      <div className="db-option-create">
        <input
          value={draft}
          placeholder="创建选项，回车确认"
          aria-label="创建选项"
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.nativeEvent.isComposing) createOption();
          }}
        />
      </div>
      {selectedIds.length > 0 && (
        <button
          className="db-clear-btn"
          onClick={() => onChange(prop.type === "select" ? null : [])}
        >
          清除
        </button>
      )}
    </div>
  );
}

function ColumnMenu({
  x,
  y,
  isTitle,
  prop,
  onRename,
  onChangeType,
  onSort,
  onFilter,
  onHide,
  onDelete,
}: {
  x: number;
  y: number;
  isTitle: boolean;
  prop: PropertyDef | null;
  onRename: () => void;
  onChangeType: (type: PropertyType) => void;
  onSort: (direction: "asc" | "desc") => void;
  onFilter: () => void;
  onHide: () => void;
  onDelete: () => void;
}) {
  const [typeOpen, setTypeOpen] = useState(false);
  return (
    <div
      className="db-pop db-menu"
      style={{
        left: Math.max(8, Math.min(x, window.innerWidth - 248)),
        top: Math.min(y, window.innerHeight - 380),
      }}
      onClick={(e) => e.stopPropagation()}
    >
      {!isTitle && (
        <button onClick={onRename}>
          <Type size={15} strokeWidth={1.8} /> 重命名
        </button>
      )}
      {!isTitle && prop && prop.type !== "relation" && prop.type !== "rollup" && (
        <>
          <button onClick={() => setTypeOpen((v) => !v)} aria-expanded={typeOpen}>
            {TYPE_META[prop.type].icon} 类型：{TYPE_META[prop.type].name}
            <ChevronRight
              size={14}
              strokeWidth={1.8}
              style={{ marginLeft: "auto", transform: typeOpen ? "rotate(90deg)" : undefined }}
            />
          </button>
          {typeOpen &&
            (Object.keys(TYPE_META) as PropertyType[])
              .filter((t) => t !== prop.type && t !== "relation" && t !== "rollup")
              .map((type) => (
                <button key={type} className="db-menu-indent" onClick={() => onChangeType(type)}>
                  {TYPE_META[type].icon} 改为{TYPE_META[type].name}
                </button>
              ))}
        </>
      )}
      <div className="menu-sep" />
      <button onClick={() => onSort("asc")}>
        <ArrowUpWideNarrow size={15} strokeWidth={1.8} /> 升序排序
      </button>
      <button onClick={() => onSort("desc")}>
        <ArrowDownWideNarrow size={15} strokeWidth={1.8} /> 降序排序
      </button>
      <button onClick={onFilter}>
        <Filter size={15} strokeWidth={1.8} /> 按此列筛选
      </button>
      {!isTitle && (
        <>
          <div className="menu-sep" />
          <button onClick={onHide}>
            <EyeOff size={15} strokeWidth={1.8} /> 隐藏列
          </button>
          <button className="danger" onClick={onDelete}>
            <Trash2 size={15} strokeWidth={1.8} /> 删除列
          </button>
        </>
      )}
    </div>
  );
}

function FilterPanel({
  x,
  y,
  def,
  onChange,
}: {
  x: number;
  y: number;
  def: DatabaseDef;
  onChange: (filters: DbFilter[]) => void;
}) {
  const columns = [
    { id: "title", name: "名称", type: "title" as const, options: undefined },
    ...def.properties.map((p) => ({ id: p.id, name: p.name, type: p.type, options: p.options })),
  ];
  const update = (id: string, patch: Partial<DbFilter>) =>
    onChange(def.filters.map((f) => (f.id === id ? { ...f, ...patch } : f)));
  return (
    <div
      className="db-pop db-panel"
      style={{ left: Math.max(8, x - 460), top: y }}
      onClick={(e) => e.stopPropagation()}
    >
      <div className="db-menu-title">筛选</div>
      {def.filters.length === 0 && (
        <div className="db-menu-empty">还没有筛选条件</div>
      )}
      {def.filters.map((f) => {
        const col = columns.find((c) => c.id === f.propertyId) ?? columns[0];
        const ops = OPS_BY_TYPE[col.type as PropertyType | "title"];
        return (
          <div key={f.id} className="db-filter-row">
            <select
              aria-label="筛选列"
              value={f.propertyId}
              onChange={(e) => {
                const next = columns.find((c) => c.id === e.target.value)!;
                update(f.id, {
                  propertyId: next.id,
                  op: OPS_BY_TYPE[next.type as PropertyType | "title"][0].op,
                  value: "",
                });
              }}
            >
              {columns.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
            <select
              aria-label="筛选条件"
              value={f.op}
              onChange={(e) => update(f.id, { op: e.target.value as FilterOp })}
            >
              {ops.map((o) => (
                <option key={o.op} value={o.op}>
                  {o.name}
                </option>
              ))}
            </select>
            {!NO_VALUE_OPS.includes(f.op) &&
              ((col.type === "select" || col.type === "multiSelect") && col.options ? (
                <select
                  aria-label="筛选值"
                  value={f.value ?? ""}
                  onChange={(e) => update(f.id, { value: e.target.value })}
                >
                  <option value="">请选择</option>
                  {col.options.map((o) => (
                    <option key={o.id} value={o.id}>
                      {o.name}
                    </option>
                  ))}
                </select>
              ) : (
                <input
                  aria-label="筛选值"
                  type={col.type === "date" ? "date" : col.type === "number" ? "number" : "text"}
                  value={f.value ?? ""}
                  placeholder="值"
                  onChange={(e) => update(f.id, { value: e.target.value })}
                />
              ))}
            <button
              aria-label="删除筛选"
              title="删除筛选"
              onClick={() => onChange(def.filters.filter((x) => x.id !== f.id))}
            >
              <Trash2 size={15} strokeWidth={1.8} />
            </button>
          </div>
        );
      })}
      <button
        className="db-panel-add"
        onClick={() =>
          onChange([
            ...def.filters,
            { id: newId(), propertyId: "title", op: "contains", value: "" },
          ])
        }
      >
        <Plus size={15} strokeWidth={1.8} /> 添加筛选
      </button>
    </div>
  );
}

function SortPanel({
  x,
  y,
  def,
  onChange,
}: {
  x: number;
  y: number;
  def: DatabaseDef;
  onChange: (sorts: DatabaseDef["sorts"]) => void;
}) {
  const columns = [
    { id: "title", name: "名称" },
    ...def.properties.map((p) => ({ id: p.id, name: p.name })),
  ];
  return (
    <div
      className="db-pop db-panel"
      style={{ left: Math.max(8, x - 380), top: y }}
      onClick={(e) => e.stopPropagation()}
    >
      <div className="db-menu-title">排序</div>
      {def.sorts.length === 0 && <div className="db-menu-empty">还没有排序规则</div>}
      {def.sorts.map((s, i) => (
        <div key={s.propertyId} className="db-filter-row">
          <select
            aria-label="排序列"
            value={s.propertyId}
            onChange={(e) =>
              onChange(
                def.sorts.map((x, xi) =>
                  xi === i ? { ...x, propertyId: e.target.value } : x,
                ),
              )
            }
          >
            {columns.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
          <select
            aria-label="排序方向"
            value={s.direction}
            onChange={(e) =>
              onChange(
                def.sorts.map((x, xi) =>
                  xi === i
                    ? { ...x, direction: e.target.value as "asc" | "desc" }
                    : x,
                ),
              )
            }
          >
            <option value="asc">升序</option>
            <option value="desc">降序</option>
          </select>
          <button
            aria-label="删除排序"
            title="删除排序"
            onClick={() => onChange(def.sorts.filter((_, xi) => xi !== i))}
          >
            <Trash2 size={15} strokeWidth={1.8} />
          </button>
        </div>
      ))}
      <button
        className="db-panel-add"
        onClick={() => {
          const used = new Set(def.sorts.map((s) => s.propertyId));
          const next = columns.find((c) => !used.has(c.id));
          if (next) onChange([...def.sorts, { propertyId: next.id, direction: "asc" }]);
        }}
      >
        <Plus size={15} strokeWidth={1.8} /> 添加排序
      </button>
    </div>
  );
}

function RelationEditor({
  rows,
  value,
  dbTitle,
  onChange,
  onOpen,
}: {
  rows: DatabaseRow[];
  value: CellValue;
  dbTitle: string;
  onChange: (v: CellValue) => void;
  onOpen: (id: string) => void;
}) {
  const [query, setQuery] = useState("");
  const selected = Array.isArray(value) ? value : [];
  const list = rows.filter(
    (r) =>
      !r.page.deletedAt &&
      (r.page.title || "无标题").toLowerCase().includes(query.trim().toLowerCase()),
  );
  const toggle = (id: string) =>
    onChange(
      selected.includes(id)
        ? selected.filter((x) => x !== id)
        : [...selected, id],
    );
  return (
    <div className="db-relation-editor">
      <div className="db-menu-title">关联「{dbTitle}」的行</div>
      <input
        className="db-relation-search"
        placeholder="搜索行…"
        aria-label="搜索关联行"
        value={query}
        autoFocus
        onChange={(e) => setQuery(e.target.value)}
      />
      <div className="db-relation-list">
        {list.map((r) => (
          <div key={r.page.id} className="db-relation-row">
            <button
              className="db-relation-main"
              aria-label={`关联 ${r.page.title || "无标题"}`}
              aria-pressed={selected.includes(r.page.id)}
              onClick={() => toggle(r.page.id)}
            >
              <span
                className={
                  "db-checkbox" + (selected.includes(r.page.id) ? " checked" : "")
                }
              >
                {selected.includes(r.page.id) && <Check size={13} strokeWidth={3} />}
              </span>
              <span className="db-title-icon">
                {r.page.icon ?? <FileText size={15} strokeWidth={1.7} />}
              </span>
              <span className="db-relation-title">{r.page.title || "无标题"}</span>
            </button>
            <button
              className="db-relation-open"
              aria-label={`打开 ${r.page.title || "无标题"}`}
              title="打开页面"
              onClick={() => onOpen(r.page.id)}
            >
              <SquareArrowOutUpRight size={14} strokeWidth={1.8} />
            </button>
          </div>
        ))}
        {list.length === 0 && <div className="db-menu-empty">没有匹配的行</div>}
      </div>
      {selected.length > 0 && (
        <button className="db-clear-btn" onClick={() => onChange([])}>
          清除关联
        </button>
      )}
    </div>
  );
}

function RollupConfig({
  x,
  y,
  def,
  allDbs,
  onCreate,
}: {
  x: number;
  y: number;
  def: DatabaseDef;
  allDbs: Map<string, DatabaseData>;
  onCreate: (cfg: NonNullable<PropertyDef["rollup"]>) => void;
}) {
  const relations = def.properties.filter((p) => p.type === "relation");
  const [relId, setRelId] = useState(relations[0]?.id ?? "");
  const rel = relations.find((p) => p.id === relId) ?? relations[0];
  const targetDef = rel?.relationDatabaseId
    ? allDbs.get(rel.relationDatabaseId)?.def
    : undefined;
  const numericProps = (targetDef?.properties ?? []).filter(
    (p) => p.type === "number" || p.type === "rollup",
  );
  const [targetId, setTargetId] = useState("");
  const [agg, setAgg] = useState<RollupAggregation>("sum");
  const effectiveTarget =
    agg === "count"
      ? "title"
      : numericProps.some((p) => p.id === targetId)
        ? targetId
        : (numericProps[0]?.id ?? "");
  return (
    <div
      className="db-pop db-panel db-rollup-config"
      style={{ left: Math.max(8, Math.min(x, window.innerWidth - 340)), top: Math.min(y, window.innerHeight - 340) }}
      onClick={(e) => e.stopPropagation()}
    >
      <div className="db-menu-title">新建汇总列</div>
      <label className="db-rollup-field">
        <span>关联列</span>
        <select
          aria-label="汇总关联列"
          value={rel?.id ?? ""}
          onChange={(e) => setRelId(e.target.value)}
        >
          {relations.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </select>
      </label>
      <label className="db-rollup-field">
        <span>计算方式</span>
        <select
          aria-label="汇总计算方式"
          value={agg}
          onChange={(e) => setAgg(e.target.value as RollupAggregation)}
        >
          {(Object.keys(AGG_META) as RollupAggregation[]).map((a) => (
            <option key={a} value={a}>
              {AGG_META[a]}
            </option>
          ))}
        </select>
      </label>
      {agg !== "count" && (
        <label className="db-rollup-field">
          <span>目标列</span>
          <select
            aria-label="汇总目标列"
            value={effectiveTarget}
            onChange={(e) => setTargetId(e.target.value)}
          >
            {numericProps.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </label>
      )}
      {agg !== "count" && numericProps.length === 0 && (
        <div className="db-menu-empty">目标库还没有数字列，先给它加一列数字</div>
      )}
      <button
        className="db-rollup-create"
        disabled={!rel || (agg !== "count" && !effectiveTarget)}
        onClick={() =>
          rel &&
          onCreate({
            relationPropertyId: rel.id,
            targetPropertyId: effectiveTarget,
            aggregation: agg,
          })
        }
      >
        创建汇总列
      </button>
    </div>
  );
}
