import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowDownWideNarrow,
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
  type CellValue,
  type DatabaseDef,
  type DatabaseRow,
  type DbFilter,
  type FilterOp,
  type PropertyDef,
  type PropertyType,
  type SelectOption,
  type Storage,
} from "@xingxing/core";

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
};

const NO_VALUE_OPS: FilterOp[] = ["isEmpty", "isNotEmpty", "checked", "unchecked"];

interface Props {
  pageId: string;
  storage: Storage;
  onOpenRow: (pageId: string) => void;
  /** 行增删/改名后通知 App 刷新页面列表（搜索/双链/面包屑靠它）。 */
  onMutate: () => void;
  showToast: (msg: string) => void;
  /** 元数据事件到达时递增，触发重拉（他人改了数据库/行值）。 */
  refreshKey?: number;
}

type Pop =
  | { kind: "cell"; rowId: string; propId: string; x: number; y: number; w: number }
  | { kind: "column"; propId: string; x: number; y: number }
  | { kind: "addColumn"; x: number; y: number }
  | { kind: "filter" | "sort" | "group" | "props"; x: number; y: number }
  | null;

export default function DatabaseView({
  pageId,
  storage,
  onOpenRow,
  onMutate,
  showToast,
  refreshKey = 0,
}: Props) {
  const [def, setDef] = useState<DatabaseDef | null>(null);
  const [rows, setRows] = useState<DatabaseRow[]>([]);
  const [pop, setPop] = useState<Pop>(null);
  const [editing, setEditing] = useState<{ rowId: string; propId: string } | null>(null);
  const [checked, setChecked] = useState<Set<string>>(new Set());
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [dragRowId, setDragRowId] = useState<string | null>(null);
  const [dropHint, setDropHint] = useState<{ id: string; pos: "before" | "after" } | null>(null);
  const [renamingCol, setRenamingCol] = useState<string | null>(null);
  const saveDefTimer = useRef<number | null>(null);

  const load = useCallback(async () => {
    const data = await storage.getDatabase(pageId);
    if (data) {
      setDef(data.def);
      setRows(data.rows);
    }
  }, [pageId, storage]);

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
    (next: DatabaseDef, immediate = false) => {
      setDef(next);
      if (saveDefTimer.current) window.clearTimeout(saveDefTimer.current);
      if (immediate) {
        void storage.saveDatabaseDef(next);
      } else {
        saveDefTimer.current = window.setTimeout(
          () => void storage.saveDatabaseDef(next),
          300,
        );
      }
    },
    [storage],
  );

  const visibleProps = useMemo(
    () => (def ? def.properties.filter((p) => !p.hidden) : []),
    [def],
  );
  const propById = useMemo(
    () => new Map((def?.properties ?? []).map((p) => [p.id, p])),
    [def],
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
      return String(v);
    },
    [propById],
  );

  const matchFilter = useCallback(
    (row: DatabaseRow, f: DbFilter): boolean => {
      const prop = f.propertyId === "title" ? null : propById.get(f.propertyId);
      const v = f.propertyId === "title" ? row.page.title : row.values[f.propertyId];
      const empty =
        v === null || v === undefined || v === "" ||
        (Array.isArray(v) && v.length === 0);
      switch (f.op) {
        case "isEmpty": return empty;
        case "isNotEmpty": return !empty;
        case "checked": return v === true;
        case "unchecked": return v !== true;
        case "contains":
          if (prop?.type === "multiSelect")
            return Array.isArray(v) && v.includes(f.value ?? "");
          return cellText(row, f.propertyId)
            .toLowerCase()
            .includes((f.value ?? "").toLowerCase());
        case "notContains":
          if (prop?.type === "multiSelect")
            return !(Array.isArray(v) && v.includes(f.value ?? ""));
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
        case "gt": return typeof v === "number" && v > Number(f.value);
        case "lt": return typeof v === "number" && v < Number(f.value);
        case "before": return typeof v === "string" && v !== "" && v < (f.value ?? "");
        case "after": return typeof v === "string" && v !== "" && v > (f.value ?? "");
        default: return true;
      }
    },
    [propById, cellText],
  );

  const compareRows = useCallback(
    (a: DatabaseRow, b: DatabaseRow): number => {
      if (!def) return 0;
      for (const sort of def.sorts) {
        const va = sort.propertyId === "title" ? a.page.title : a.values[sort.propertyId];
        const vb = sort.propertyId === "title" ? b.page.title : b.values[sort.propertyId];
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
    [def, cellText],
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
    setEditing({ rowId: page.id, propId: "title" });
  };

  const setCell = async (rowId: string, propId: string, value: CellValue) => {
    const row = rows.find((r) => r.page.id === rowId);
    if (!row) return;
    const values = { ...row.values, [propId]: value };
    setRows((prev) =>
      prev.map((r) => (r.page.id === rowId ? { ...r, values } : r)),
    );
    await storage.updateRowValues(rowId, values);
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

  const addColumn = (type: PropertyType) => {
    if (!def) return;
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
      },
      true,
    );
    setPop(null);
  };

  const deleteColumn = async (propId: string) => {
    if (!def) return;
    persistDef(
      {
        ...def,
        properties: def.properties.filter((p) => p.id !== propId),
        filters: def.filters.filter((f) => f.propertyId !== propId),
        sorts: def.sorts.filter((s) => s.propertyId !== propId),
        groupBy: def.groupBy === propId ? null : def.groupBy,
      },
      true,
    );
    const nextRows = rows.map((r) => {
      const values = { ...r.values };
      delete values[propId];
      return { ...r, values };
    });
    setRows(nextRows);
    for (const r of nextRows) await storage.updateRowValues(r.page.id, r.values);
    setPop(null);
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
    if (prop.type === "select" && typeof v === "string") {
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
          if (prop.type === "select" || prop.type === "multiSelect" || prop.type === "date") {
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

  return (
    <div className="db-view" data-testid="database-view">
      {/* 工具栏：视图签 + 筛选/排序/分组/属性 + 新建（Notion 式） */}
      <div className="db-toolbar">
        <span className="db-view-tab">
          <Table2 size={16} strokeWidth={1.8} /> 表格
        </span>
        <span className="db-toolbar-spacer" />
        {toolbarBtn("filter", <Filter size={16} strokeWidth={1.8} />, "筛选", def.filters.length > 0)}
        {toolbarBtn("sort", <ArrowUpDown size={16} strokeWidth={1.8} />, "排序", def.sorts.length > 0)}
        {toolbarBtn("group", <Layers size={16} strokeWidth={1.8} />, "分组", !!def.groupBy)}
        {toolbarBtn("props", <Columns3 size={16} strokeWidth={1.8} />, "属性", def.properties.some((p) => p.hidden))}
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
          {def.groupBy && groupProp && (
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

      <div className="db-table-scroll">
        <table className="db-table" style={{ width: totalWidth }}>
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
            {groups
              ? groups.map((group) => {
                  const isCollapsed = collapsed.has(group.key);
                  return [
                    <tr key={`g-${group.key}`} className="db-group-row">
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
                    </tr>,
                    ...(isCollapsed ? [] : group.rows.map(renderRow)),
                    ...(isCollapsed
                      ? []
                      : [
                          <tr key={`new-${group.key}`} className="db-new-row">
                            <td colSpan={colSpan}>
                              <button
                                onClick={() =>
                                  void addRow(
                                    group.option && def.groupBy
                                      ? { propId: def.groupBy, value: group.option.id }
                                      : undefined,
                                  )
                                }
                              >
                                <Plus size={15} strokeWidth={1.8} /> 新建
                              </button>
                            </td>
                          </tr>,
                        ]),
                  ];
                })
              : displayRows.map(renderRow)}
            {!groups && (
              <tr className="db-new-row">
                <td colSpan={colSpan}>
                  <button onClick={() => void addRow()}>
                    <Plus size={15} strokeWidth={1.8} /> 新建
                  </button>
                </td>
              </tr>
            )}
          </tbody>
        </table>
        {rows.length > 0 && displayRows.length === 0 && (
          <div className="db-empty-filter">没有符合筛选条件的行</div>
        )}
      </div>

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
            {prop.type === "date" ? (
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
            <button key={type} onClick={() => addColumn(type)}>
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
                aria-label={p.hidden ? `显示${p.name}` : `隐藏${p.name}`}
                title={p.hidden ? "显示" : "隐藏"}
                onClick={() => updateProp(p.id, { hidden: !p.hidden })}
              >
                {p.hidden ? (
                  <EyeOff size={16} strokeWidth={1.8} />
                ) : (
                  <Eye size={16} strokeWidth={1.8} />
                )}
              </button>
            </div>
          ))}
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
      {!isTitle && prop && (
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
              .filter((t) => t !== prop.type)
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
