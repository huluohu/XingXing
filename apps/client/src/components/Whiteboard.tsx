// 白板画布（P3c）：SVG 渲染 + 视口剔除（1000 元素只挂可见集 DOM）。
// 选型：SVG 对文本/命中/导出天然友好；Canvas 需自研命中与文本排版，
// 剔除后 SVG DOM 量与视口成正比，与总元素数无关。
// 存储：元素一行一条增量 upsert（拖拽结束只写动过的元素）。
// 联机：Yjs Y.Map 元素级合并 + awareness 光标；落盘走 REST 增量。
import { humanizeError } from "../errors";
import { describeSaveResult, safeName, saveBlob } from "../io/save";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  MousePointer2, Hand, Type, FileText, Square, Circle, Diamond,
  Spline, PenLine, ImagePlus, Undo2, Redo2, Magnet, Trash2,
  Copy, ClipboardPaste, Download, FileDown, ZoomIn, ZoomOut, Maximize,
  AlignStartVertical, AlignCenterVertical, AlignEndVertical,
  AlignStartHorizontal, AlignCenterHorizontal, AlignEndHorizontal,
  AlignHorizontalDistributeCenter, AlignVerticalDistributeCenter, X,
} from "lucide-react";
import { newId, type BoardElement, type PageMeta, type Storage } from "@migu/core";
import { openPageCollab, type PageCollab } from "../sync/collab";
import type { ServerSession } from "../storage/api";

type Tool = "select" | "hand" | "text" | "page" | "rect" | "ellipse" | "diamond" | "connector" | "freehand" | "image";
const COLORS = ["#37352f", "#d63a2a", "#2563eb", "#059669", "#d97706", "#7c3aed", "#db2777"];
const FILLS = ["#ffffff", "#fdecea", "#e8f0fe", "#e6f4ea", "#fef7e0", "#f3e8fd", "#fce8f3"];
const GRID = 20;

interface Props {
  page: PageMeta;
  pages: PageMeta[];
  storage: Storage;
  editable: boolean;
  session: ServerSession | null;
  onOpenPage: (id: string) => void;
  showToast: (msg: string) => void;
}

const clone = (els: BoardElement[]) => els.map((e) => ({ ...e, points: e.points?.map((p) => [...p] as [number, number]) }));

export default function Whiteboard({ page, pages, storage, editable, session, onOpenPage, showToast }: Props) {
  const [elements, setElements] = useState<BoardElement[]>([]);
  const [tool, setTool] = useState<Tool>("select");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [view, setView] = useState({ x: 0, y: 0, k: 1 });
  const [size, setSize] = useState({ w: 900, h: 600 });
  const [snap, setSnap] = useState(true);
  const [editing, setEditing] = useState<string | null>(null);
  const [editText, setEditText] = useState("");
  const [pagePicker, setPagePicker] = useState(false);
  const [pageQuery, setPageQuery] = useState("");
  const [cursors, setCursors] = useState<{ name: string; color: string; x: number; y: number }[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);
  /** 保存失败待重试队列（元素 id → 最新版本 / 待删 id），不静默丢。 */
  const [saveFailed, setSaveFailed] = useState(false);
  const pendingSave = useRef<{ changed: Map<string, BoardElement>; removed: Set<string> }>({
    changed: new Map(),
    removed: new Set(),
  });
  const loadedRef = useRef(false);
  // 深色主题：默认深描边/白卡在深底上不可读，渲染时映射（存量数据不动）
  const [dark, setDark] = useState(() => document.documentElement.dataset.theme === "dark");
  useEffect(() => {
    const mo = new MutationObserver(() =>
      setDark(document.documentElement.dataset.theme === "dark"));
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    return () => mo.disconnect();
  }, []);

  const wrapRef = useRef<HTMLDivElement>(null);
  const svgRef = useRef<SVGSVGElement>(null);
  const imgInputRef = useRef<HTMLInputElement>(null);
  const elementsRef = useRef<BoardElement[]>([]);
  elementsRef.current = elements;
  const undoStack = useRef<BoardElement[][]>([]);
  const redoStack = useRef<BoardElement[][]>([]);
  const clipboard = useRef<BoardElement[]>([]);
  const collabRef = useRef<PageCollab | null>(null);
  const ymapRef = useRef<import("yjs").Map<BoardElement> | null>(null);
  const applyingRemote = useRef(false);
  const dragRef = useRef<null | {
    mode: "move" | "pan" | "marquee" | "draw" | "resize" | "shape";
    startX: number; startY: number; orig: BoardElement[];
    cur?: BoardElement; additive?: boolean;
  }>(null);
  const [marquee, setMarquee] = useState<{ x: number; y: number; w: number; h: number } | null>(null);
  const connectorFrom = useRef<string | null>(null);
  const openStarted = useRef(performance.now());

  const byId = useMemo(() => new Map(elements.map((e) => [e.id, e])), [elements]);
  const pageTitle = useCallback(
    (id?: string) => pages.find((p) => p.id === id)?.title || "无标题页面",
    [pages],
  );

  /* ---------- 持久化：增量 upsert / 删除 ---------- */
  /** 落盘一批变更；失败进待重试队列并提示（界面有重试按钮），不静默丢。 */
  const persistLocal = useCallback(
    async (changed: BoardElement[], removed: string[]): Promise<boolean> => {
      try {
        if (changed.length) await storage.upsertBoardElements(page.id, changed);
        if (removed.length) await storage.deleteBoardElements(page.id, removed);
        return true;
      } catch (e) {
        for (const el of changed) {
          pendingSave.current.changed.set(el.id, el);
          pendingSave.current.removed.delete(el.id);
        }
        for (const id of removed) {
          pendingSave.current.removed.add(id);
          pendingSave.current.changed.delete(id);
        }
        setSaveFailed(true);
        showToast(humanizeError(e, "白板保存失败，已保留待重试"));
        return false;
      }
    },
    [page.id, storage, showToast],
  );

  const retrySave = useCallback(async () => {
    const { changed, removed } = pendingSave.current;
    if (!changed.size && !removed.size) {
      setSaveFailed(false);
      return;
    }
    const batch = { changed: [...changed.values()], removed: [...removed] };
    pendingSave.current = { changed: new Map(), removed: new Set() };
    if (await persistLocal(batch.changed, batch.removed)) {
      setSaveFailed(false);
      showToast("白板已保存");
    }
  }, [persistLocal, showToast]);

  const persist = useCallback(
    (changed: BoardElement[], removed: string[] = []) => {
      if (!editable || !loadedRef.current) return;
      void persistLocal(changed, removed);
      const ymap = ymapRef.current;
      if (ymap && !applyingRemote.current) {
        const doc = collabRef.current?.doc;
        doc?.transact(() => {
          for (const el of changed) ymap.set(el.id, el);
          for (const id of removed) ymap.delete(id);
        });
      }
    },
    [editable, persistLocal],
  );

  /** 应用一组变更（历史/本地操作统一入口）：diff 出增量落盘。
   * 载入完成前一律拒绝——载入是分页的，半截状态上编辑会被后续
   * 批次整表覆盖，编辑凭空消失。 */
  const applyElements = useCallback(
    (next: BoardElement[], recordHistory = true) => {
      if (!loadedRef.current) return;
      const prev = elementsRef.current;
      if (recordHistory) {
        undoStack.current.push(clone(prev));
        if (undoStack.current.length > 80) undoStack.current.shift();
        redoStack.current = [];
      }
      const prevMap = new Map(prev.map((e) => [e.id, e]));
      const nextIds = new Set(next.map((e) => e.id));
      const changed = next.filter((e) => JSON.stringify(prevMap.get(e.id)) !== JSON.stringify(e));
      const removed = prev.filter((e) => !nextIds.has(e.id)).map((e) => e.id);
      setElements(next);
      persist(changed, removed);
    },
    [persist],
  );

  /* ---------- 载入：分页懒加载（500/批） ---------- */
  useEffect(() => {
    let cancelled = false;
    loadedRef.current = false;
    setLoaded(false);
    setLoadError(false);
    (async () => {
      const all: BoardElement[] = [];
      for (let offset = 0; ; offset += 500) {
        const batch = await storage.listBoardElements(page.id, { offset, limit: 500 });
        all.push(...batch);
        if (!cancelled && offset === 0) setElements([...all]);
        if (batch.length < 500) break;
      }
      if (cancelled) return;
      setElements(all);
      loadedRef.current = true;
      setLoaded(true);
      const w = window as unknown as Record<string, unknown>;
      w.__mgBoardPerf = {
        total: all.length,
        openMs: Math.round(performance.now() - openStarted.current),
        bytesPerElement: all.length ? Math.round(JSON.stringify(all).length / all.length) : 0,
      };
    })().catch((e) => {
      if (cancelled) return;
      // 载入失败保持禁编辑（半截数据上编辑会被覆盖），给重试入口
      setLoadError(true);
      showToast(humanizeError(e, "白板载入失败"));
    });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [page.id, reloadKey]);

  /* ---------- 联机 Yjs：元素级合并 + 光标 ---------- */
  useEffect(() => {
    if (!session) return;
    const collab = openPageCollab(session, page.id);
    collabRef.current = collab;
    const ymap = collab.doc.getMap<BoardElement>("board-elements");
    ymapRef.current = ymap;
    let seeded = false;
    const onChange = () => {
      if (!seeded) return;
      applyingRemote.current = true;
      const remote = [...ymap.values()];
      setElements(remote.sort((a, b) => a.z - b.z));
      applyingRemote.current = false;
    };
    ymap.observe(onChange);
    void collab.synced.then(() => {
      if (ymap.size === 0 && elementsRef.current.length) {
        collab.doc.transact(() => {
          for (const el of elementsRef.current) ymap.set(el.id, el);
        });
      } else if (ymap.size > 0) {
        onChangeSeed();
      }
      seeded = true;
    });
    const onChangeSeed = () => {
      applyingRemote.current = true;
      setElements([...ymap.values()].sort((a, b) => a.z - b.z));
      applyingRemote.current = false;
    };
    const awareness = collab.provider.awareness;
    const onAwareness = () => {
      const list: typeof cursors = [];
      awareness?.getStates().forEach((state, clientId) => {
        if (clientId === collab.doc.clientID) return;
        const s = state as { user?: { name: string; color: string }; cursor?: { x: number; y: number } };
        if (s.user && s.cursor) list.push({ name: s.user.name, color: s.user.color, ...s.cursor });
      });
      setCursors(list);
    };
    awareness?.on("change", onAwareness);
    return () => {
      awareness?.off("change", onAwareness);
      ymap.unobserve(onChange);
      ymapRef.current = null;
      collabRef.current = null;
      collab.destroy();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session, page.id]);

  /* ---------- 尺寸 ---------- */
  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setSize({ w: el.clientWidth, h: el.clientHeight }));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const toWorld = useCallback(
    (clientX: number, clientY: number) => {
      const rect = svgRef.current?.getBoundingClientRect();
      const sx = clientX - (rect?.left ?? 0);
      const sy = clientY - (rect?.top ?? 0);
      return { x: (sx - view.x) / view.k, y: (sy - view.y) / view.k, sx, sy };
    },
    [view],
  );
  const snapV = useCallback((v: number) => (snap ? Math.round(v / GRID) * GRID : v), [snap]);

  /* ---------- 视口剔除 ---------- */
  const visible = useMemo(() => {
    const pad = 200;
    const x0 = -view.x / view.k - pad, y0 = -view.y / view.k - pad;
    const x1 = (size.w - view.x) / view.k + pad, y1 = (size.h - view.y) / view.k + pad;
    return elements.filter((e) => {
      if (e.type === "connector") {
        const a = byId.get(e.fromId ?? ""), b = byId.get(e.toId ?? "");
        if (!a || !b) return false;
        const cx = (a.x + b.x) / 2, cy = (a.y + b.y) / 2;
        return cx > x0 - 2000 && cx < x1 + 2000 && cy > y0 - 2000 && cy < y1 + 2000;
      }
      return e.x + e.w > x0 && e.x < x1 && e.y + e.h > y0 && e.y < y1;
    });
  }, [elements, view, size, byId]);

  useEffect(() => {
    const w = window as unknown as Record<string, unknown>;
    const perf = (w.__mgBoardPerf as Record<string, unknown>) ?? {};
    perf.rendered = visible.length;
    perf.total = elements.length;
    w.__mgBoardPerf = perf;
  }, [visible.length, elements.length]);

  const bounds = useMemo(() => {
    if (!elements.length) return { x: 0, y: 0, w: 800, h: 600 };
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const e of elements) {
      if (e.type === "connector") continue;
      x0 = Math.min(x0, e.x); y0 = Math.min(y0, e.y);
      x1 = Math.max(x1, e.x + e.w); y1 = Math.max(y1, e.y + e.h);
    }
    if (!Number.isFinite(x0)) return { x: 0, y: 0, w: 800, h: 600 };
    return { x: x0 - 40, y: y0 - 40, w: Math.max(x1 - x0 + 80, 200), h: Math.max(y1 - y0 + 80, 200) };
  }, [elements]);

  const fitView = useCallback(() => {
    const k = Math.min(size.w / bounds.w, size.h / bounds.h, 1.5);
    setView({ k, x: (size.w - bounds.w * k) / 2 - bounds.x * k, y: (size.h - bounds.h * k) / 2 - bounds.y * k });
  }, [bounds, size]);

  const nextZ = () => (elementsRef.current.reduce((m, e) => Math.max(m, e.z), 0) || 0) + 1;
  const mk = (partial: Partial<BoardElement>): BoardElement => {
    const t = Date.now();
    return {
      id: newId(), pageId: page.id, type: "text", x: 0, y: 0, w: 200, h: 80,
      z: nextZ(), createdAt: t, updatedAt: t, ...partial,
    } as BoardElement;
  };

  const addElement = (el: BoardElement, edit = false) => {
    applyElements([...elementsRef.current, el]);
    setSelected(new Set([el.id]));
    if (edit) { setEditing(el.id); setEditText(el.text ?? ""); }
  };

  /* ---------- 指针交互 ---------- */
  const hitElement = (wx: number, wy: number): BoardElement | null => {
    const sorted = [...elementsRef.current].sort((a, b) => b.z - a.z);
    for (const e of sorted) {
      if (e.type === "connector") continue;
      if (wx >= e.x && wx <= e.x + e.w && wy >= e.y && wy <= e.y + e.h) return e;
    }
    return null;
  };

  const onPointerDown = (ev: React.PointerEvent) => {
    if (!editable && tool !== "hand") return;
    // 载入期只许平移画布，编辑会被后续载入批次覆盖
    if (!loadedRef.current && tool !== "hand" && ev.button !== 1) return;
    (ev.target as Element).setPointerCapture?.(ev.pointerId);
    const { x: wx, y: wy } = toWorld(ev.clientX, ev.clientY);
    if (tool === "hand" || ev.button === 1) {
      dragRef.current = { mode: "pan", startX: ev.clientX - view.x, startY: ev.clientY - view.y, orig: [] };
      return;
    }
    if (tool === "text" || tool === "rect" || tool === "ellipse" || tool === "diamond") {
      const el = mk({
        type: tool, x: snapV(wx), y: snapV(wy),
        w: tool === "text" ? 220 : 160, h: tool === "text" ? 90 : 110,
        text: tool === "text" ? "" : undefined,
        fill: tool === "text" ? "#fff8e1" : "#ffffff", color: "#37352f",
      });
      dragRef.current = { mode: "shape", startX: wx, startY: wy, orig: clone(elementsRef.current), cur: el };
      setElements([...elementsRef.current, el]);
      return;
    }
    if (tool === "freehand") {
      const el = mk({ type: "freehand", x: wx, y: wy, w: 1, h: 1, points: [[0, 0]], color: "#37352f", fill: "none" });
      dragRef.current = { mode: "draw", startX: wx, startY: wy, orig: clone(elementsRef.current), cur: el };
      setElements([...elementsRef.current, el]);
      return;
    }
    const hit = hitElement(wx, wy);
    if (tool === "connector") {
      if (!hit) return;
      if (!connectorFrom.current) {
        connectorFrom.current = hit.id;
        setSelected(new Set([hit.id]));
        showToast("再点目标元素完成连线");
      } else if (connectorFrom.current !== hit.id) {
        addElement(mk({ type: "connector", fromId: connectorFrom.current, toId: hit.id, x: 0, y: 0, w: 0, h: 0, color: "#37352f" }));
        connectorFrom.current = null;
        setTool("select");
      }
      return;
    }
    // select
    if (hit) {
      const next = new Set(ev.shiftKey ? selected : []);
      if (ev.shiftKey && selected.has(hit.id)) next.delete(hit.id); else next.add(hit.id);
      setSelected(next);
      dragRef.current = { mode: "move", startX: wx, startY: wy, orig: clone(elementsRef.current) };
    } else {
      if (!ev.shiftKey) setSelected(new Set());
      dragRef.current = { mode: "marquee", startX: wx, startY: wy, orig: clone(elementsRef.current), additive: ev.shiftKey };
    }
  };

  const onPointerMove = (ev: React.PointerEvent) => {
    const { x: wx, y: wy } = toWorld(ev.clientX, ev.clientY);
    collabRef.current?.provider.awareness?.setLocalStateField("cursor", { x: wx, y: wy });
    const drag = dragRef.current;
    if (!drag) return;
    if (drag.mode === "pan") {
      setView((v) => ({ ...v, x: ev.clientX - drag.startX, y: ev.clientY - drag.startY }));
      return;
    }
    if (drag.mode === "marquee") {
      const x = Math.min(drag.startX, wx), y = Math.min(drag.startY, wy);
      const w = Math.abs(wx - drag.startX), h = Math.abs(wy - drag.startY);
      setMarquee({ x, y, w, h });
      const inside = elementsRef.current.filter(
        (e) => e.type !== "connector" && e.x >= x && e.y >= y && e.x + e.w <= x + w && e.y + e.h <= y + h,
      );
      setSelected(new Set(inside.map((e) => e.id)));
      return;
    }
    if (drag.mode === "move") {
      let dx = wx - drag.startX, dy = wy - drag.startY;
      if (snap) { dx = Math.round(dx / GRID) * GRID; dy = Math.round(dy / GRID) * GRID; }
      const origMap = new Map(drag.orig.map((e) => [e.id, e]));
      setElements(elementsRef.current.map((e) => {
        if (!selected.has(e.id) || e.type === "connector") return e;
        const o = origMap.get(e.id);
        return o ? { ...e, x: o.x + dx, y: o.y + dy } : e;
      }));
      return;
    }
    if (drag.mode === "resize" && drag.cur) {
      const o = drag.orig.find((e) => e.id === drag.cur!.id);
      if (!o) return;
      const w = Math.max(40, snapV(o.w + (wx - drag.startX)));
      const h = Math.max(30, snapV(o.h + (wy - drag.startY)));
      setElements(elementsRef.current.map((e) => (e.id === o.id ? { ...e, w, h } : e)));
      return;
    }
    if (drag.mode === "shape" && drag.cur) {
      const x = Math.min(drag.startX, wx), y = Math.min(drag.startY, wy);
      const w = Math.max(20, Math.abs(wx - drag.startX)), h = Math.max(20, Math.abs(wy - drag.startY));
      const id = drag.cur.id;
      setElements(elementsRef.current.map((e) => (e.id === id ? { ...e, x: snapV(x), y: snapV(y), w: snapV(w), h: snapV(h) } : e)));
      return;
    }
    if (drag.mode === "draw" && drag.cur) {
      const id = drag.cur.id;
      setElements(elementsRef.current.map((e) => {
        if (e.id !== id) return e;
        const pts = [...(e.points ?? []), [wx - e.x, wy - e.y] as [number, number]];
        const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
        return { ...e, points: pts, w: Math.max(...xs) - Math.min(...xs) || 1, h: Math.max(...ys) - Math.min(...ys) || 1 };
      }));
    }
  };

  const onPointerUp = () => {
    const drag = dragRef.current;
    dragRef.current = null;
    setMarquee(null);
    if (!drag || drag.mode === "pan" || drag.mode === "marquee") return;
    // 拖拽结束：以 orig 为历史，只增量落盘动过的元素
    const next = elementsRef.current.map((e) => ({ ...e, updatedAt: Date.now() }));
    undoStack.current.push(drag.orig);
    redoStack.current = [];
    const origMap = new Map(drag.orig.map((e) => [e.id, e]));
    const changed = next.filter((e) => JSON.stringify(origMap.get(e.id)) !== JSON.stringify({ ...e, updatedAt: origMap.get(e.id)?.updatedAt }));
    setElements(next);
    persist(changed);
    if (drag.mode === "shape" && drag.cur?.type === "text") {
      setSelected(new Set([drag.cur.id]));
      setEditing(drag.cur.id);
      setEditText("");
      setTool("select");
    } else if (drag.mode === "shape" || drag.mode === "draw") {
      if (drag.cur) setSelected(new Set([drag.cur.id]));
      setTool("select");
    }
  };

  const onWheel = (ev: React.WheelEvent) => {
    if (ev.ctrlKey || ev.metaKey) {
      const { sx, sy } = toWorld(ev.clientX, ev.clientY);
      setView((v) => {
        const k = Math.min(3, Math.max(0.1, v.k * (ev.deltaY < 0 ? 1.1 : 0.9)));
        return { k, x: sx - ((sx - v.x) / v.k) * k, y: sy - ((sy - v.y) / v.k) * k };
      });
    } else {
      setView((v) => ({ ...v, x: v.x - ev.deltaX, y: v.y - ev.deltaY }));
    }
  };

  const onDoubleClick = (ev: React.MouseEvent) => {
    const { x: wx, y: wy } = toWorld(ev.clientX, ev.clientY);
    const hit = hitElement(wx, wy);
    if (!hit) return;
    if (hit.type === "page" && hit.pageRefId) { onOpenPage(hit.pageRefId); return; }
    if (editable && loadedRef.current && (hit.type === "text" || hit.type === "rect" || hit.type === "ellipse" || hit.type === "diamond")) {
      setEditing(hit.id);
      setEditText(hit.text ?? "");
    }
  };

  const commitEdit = () => {
    if (!editing) return;
    applyElements(elementsRef.current.map((e) => (e.id === editing ? { ...e, text: editText, updatedAt: Date.now() } : e)));
    setEditing(null);
  };

  /* ---------- 操作：删除/复制/粘贴/撤销/对齐 ---------- */
  const deleteSelected = useCallback(() => {
    if (!selected.size) return;
    const next = elementsRef.current.filter(
      (e) => !selected.has(e.id) && !(e.type === "connector" && (selected.has(e.fromId ?? "") || selected.has(e.toId ?? ""))),
    );
    applyElements(next);
    setSelected(new Set());
  }, [selected, applyElements]);

  const copySelected = useCallback(() => {
    clipboard.current = clone(elementsRef.current.filter((e) => selected.has(e.id)));
  }, [selected]);

  const paste = useCallback(() => {
    if (!clipboard.current.length) return;
    const idMap = new Map<string, string>();
    const pasted = clipboard.current.map((e) => {
      const id = newId();
      idMap.set(e.id, id);
      return { ...e, id, x: e.x + 30, y: e.y + 30, z: nextZ() + Math.random(), createdAt: Date.now(), updatedAt: Date.now() };
    }).map((e) => ({
      ...e,
      fromId: e.fromId ? idMap.get(e.fromId) ?? e.fromId : undefined,
      toId: e.toId ? idMap.get(e.toId) ?? e.toId : undefined,
    }));
    applyElements([...elementsRef.current, ...pasted]);
    setSelected(new Set(pasted.map((e) => e.id)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [applyElements]);

  const undo = useCallback(() => {
    const prev = undoStack.current.pop();
    if (!prev) return;
    redoStack.current.push(clone(elementsRef.current));
    const cur = elementsRef.current;
    const prevIds = new Set(prev.map((e) => e.id));
    setElements(prev);
    persist(prev, cur.filter((e) => !prevIds.has(e.id)).map((e) => e.id));
  }, [persist]);

  const redo = useCallback(() => {
    const next = redoStack.current.pop();
    if (!next) return;
    undoStack.current.push(clone(elementsRef.current));
    const cur = elementsRef.current;
    const nextIds = new Set(next.map((e) => e.id));
    setElements(next);
    persist(next, cur.filter((e) => !nextIds.has(e.id)).map((e) => e.id));
  }, [persist]);

  const align = (mode: string) => {
    const sel = elementsRef.current.filter((e) => selected.has(e.id) && e.type !== "connector");
    if (sel.length < 2) return;
    const x0 = Math.min(...sel.map((e) => e.x)), x1 = Math.max(...sel.map((e) => e.x + e.w));
    const y0 = Math.min(...sel.map((e) => e.y)), y1 = Math.max(...sel.map((e) => e.y + e.h));
    let next = elementsRef.current;
    const move = (id: string, patch: Partial<BoardElement>) => {
      next = next.map((e) => (e.id === id ? { ...e, ...patch, updatedAt: Date.now() } : e));
    };
    if (mode === "dist-h" || mode === "dist-v") {
      if (sel.length < 3) return;
      const sorted = [...sel].sort((a, b) => (mode === "dist-h" ? a.x - b.x : a.y - b.y));
      const first = sorted[0], last = sorted[sorted.length - 1];
      const span = mode === "dist-h" ? last.x - first.x : last.y - first.y;
      sorted.forEach((e, i) => {
        const pos = (mode === "dist-h" ? first.x : first.y) + (span * i) / (sorted.length - 1);
        move(e.id, mode === "dist-h" ? { x: pos } : { y: pos });
      });
    } else {
      for (const e of sel) {
        if (mode === "left") move(e.id, { x: x0 });
        if (mode === "center") move(e.id, { x: (x0 + x1) / 2 - e.w / 2 });
        if (mode === "right") move(e.id, { x: x1 - e.w });
        if (mode === "top") move(e.id, { y: y0 });
        if (mode === "middle") move(e.id, { y: (y0 + y1) / 2 - e.h / 2 });
        if (mode === "bottom") move(e.id, { y: y1 - e.h });
      }
    }
    applyElements(next);
  };

  useEffect(() => {
    const onKey = (ev: KeyboardEvent) => {
      const tag = (ev.target as HTMLElement)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || editing) return;
      if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === "z") { ev.preventDefault(); ev.shiftKey ? redo() : undo(); }
      else if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === "c") copySelected();
      else if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === "v") paste();
      else if ((ev.key === "Delete" || ev.key === "Backspace") && editable) deleteSelected();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [undo, redo, copySelected, paste, deleteSelected, editable, editing]);

  /* ---------- 图片 ---------- */
  const addImageFile = async (file: File, at?: { x: number; y: number }) => {
    if (!loadedRef.current) {
      showToast("白板还在载入，载入完成后再添加");
      return;
    }
    const bmp = await createImageBitmap(file).catch(() => null);
    const scale = bmp ? Math.min(1, 480 / bmp.width) : 1;
    const w = bmp ? Math.round(bmp.width * scale) : 320;
    const h = bmp ? Math.round(bmp.height * scale) : 240;
    let src: string;
    if (session) {
      const id = await storage.putAttachment(await file.arrayBuffer(), file.type || "image/png");
      src = `attachment:${id}`;
    } else {
      // 单机压缩后 data URL 存元素（限宽 960，控存储体积）
      const canvas = document.createElement("canvas");
      const s2 = bmp ? Math.min(1, 960 / bmp.width) : 1;
      canvas.width = bmp ? bmp.width * s2 : w;
      canvas.height = bmp ? bmp.height * s2 : h;
      canvas.getContext("2d")?.drawImage(bmp as ImageBitmap, 0, 0, canvas.width, canvas.height);
      src = canvas.toDataURL("image/jpeg", 0.85);
    }
    const center = at ?? { x: (size.w / 2 - view.x) / view.k, y: (size.h / 2 - view.y) / view.k };
    addElement(mk({ type: "image", x: center.x - w / 2, y: center.y - h / 2, w, h, src }));
  };

  const [imgUrls, setImgUrls] = useState<Record<string, string>>({});
  useEffect(() => {
    for (const e of visible) {
      if (e.type === "image" && e.src?.startsWith("attachment:") && !imgUrls[e.id]) {
        const attId = e.src.slice("attachment:".length);
        void storage.getAttachment(attId).then((bytes) => {
          if (!bytes) return;
          const url = URL.createObjectURL(new Blob([bytes]));
          setImgUrls((prev) => ({ ...prev, [e.id]: url }));
        });
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible]);

  /* ---------- 导出 ---------- */
  const exportPng = async () => {
    const svg = svgRef.current;
    if (!svg) return;
    const cloneSvg = svg.cloneNode(true) as SVGSVGElement;
    cloneSvg.setAttribute("viewBox", `${bounds.x} ${bounds.y} ${bounds.w} ${bounds.h}`);
    cloneSvg.setAttribute("width", String(Math.round(bounds.w * 2)));
    cloneSvg.setAttribute("height", String(Math.round(bounds.h * 2)));
    const g = cloneSvg.querySelector("g");
    g?.removeAttribute("transform");
    cloneSvg.querySelectorAll(".wb-ui").forEach((n) => n.remove());
    const xml = new XMLSerializer().serializeToString(cloneSvg);
    const img = new Image();
    img.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(xml);
    await img.decode();
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(bounds.w * 2);
    canvas.height = Math.round(bounds.h * 2);
    const ctx = canvas.getContext("2d")!;
    ctx.fillStyle = dark ? "#191919" : "#ffffff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    canvas.toBlob((blob) => {
      if (!blob) return;
      const filename = `${safeName(page.title || "白板")}.png`;
      void saveBlob(blob, filename)
        .then((result) => showToast(describeSaveResult(result, filename)))
        .catch((e) => showToast(humanizeError(e, "PNG 导出失败")));
    }, "image/png");
  };

  const exportMd = () => {
    const lines = [`# ${page.title || "白板"}`, ""];
    for (const e of [...elements].sort((a, b) => a.z - b.z)) {
      if (e.type === "text" && e.text?.trim()) lines.push(`- ${e.text.trim().replace(/\n/g, " ")}`);
      else if (e.type === "page") lines.push(`- [[${pageTitle(e.pageRefId)}]]`);
      else if ((e.type === "rect" || e.type === "ellipse" || e.type === "diamond") && e.text?.trim()) {
        lines.push(`- ${e.text.trim().replace(/\n/g, " ")}`);
      }
    }
    const blob = new Blob([lines.join("\n") + "\n"], { type: "text/markdown" });
    const filename = `${safeName(page.title || "白板")}.md`;
    void saveBlob(blob, filename)
      .then((result) => showToast(describeSaveResult(result, filename)))
      .catch((e) => showToast(humanizeError(e, "Markdown 导出失败")));
  };

  /* ---------- 渲染元素 ---------- */
  const center = (e: BoardElement) => ({ x: e.x + e.w / 2, y: e.y + e.h / 2 });
  const renderElement = (e: BoardElement) => {
    const sel = selected.has(e.id);
    const rawStroke = e.color ?? "#37352f";
    const stroke = sel ? "#d63a2a" : dark && rawStroke === "#37352f" ? "#d8d5cf" : rawStroke;
    const rawFill = e.fill ?? "#ffffff";
    const fill = dark && (rawFill === "#ffffff" || rawFill === "#fff") ? "#2b2b2b" : rawFill;
    const textColor = dark && fill === "#2b2b2b" ? "#e8e6e1" : "#37352f";
    const common = { "data-testid": `wb-el-${e.id}`, "data-type": e.type } as Record<string, string>;
    if (e.type === "connector") {
      const a = byId.get(e.fromId ?? ""), b = byId.get(e.toId ?? "");
      if (!a || !b) return null;
      const p1 = center(a), p2 = center(b);
      const ang = Math.atan2(p2.y - p1.y, p2.x - p1.x);
      const ah = 10;
      const tip = { x: p2.x - Math.cos(ang) * Math.min(b.w, b.h) * 0.4, y: p2.y - Math.sin(ang) * Math.min(b.w, b.h) * 0.4 };
      return (
        <g key={e.id} {...common}>
          <line x1={p1.x} y1={p1.y} x2={tip.x} y2={tip.y} stroke={stroke} strokeWidth={2 / view.k + 0.5} />
          <polygon
            points={`${tip.x},${tip.y} ${tip.x - ah * Math.cos(ang - 0.42)},${tip.y - ah * Math.sin(ang - 0.42)} ${tip.x - ah * Math.cos(ang + 0.42)},${tip.y - ah * Math.sin(ang + 0.42)}`}
            fill={stroke}
          />
        </g>
      );
    }
    if (e.type === "freehand") {
      const d = (e.points ?? []).map((p, i) => `${i ? "L" : "M"}${e.x + p[0]},${e.y + p[1]}`).join(" ");
      return <path key={e.id} {...common} d={d} fill="none" stroke={stroke} strokeWidth={2.5} strokeLinecap="round" strokeLinejoin="round" />;
    }
    if (e.type === "image") {
      const href = e.src?.startsWith("attachment:") ? imgUrls[e.id] : e.src;
      return (
        <g key={e.id} {...common}>
          {href
            ? <image href={href} x={e.x} y={e.y} width={e.w} height={e.h} preserveAspectRatio="xMidYMid slice" />
            : <rect x={e.x} y={e.y} width={e.w} height={e.h} fill={dark ? "#2b2b2b" : "#f1f0ec"} />}
          {sel && <rect x={e.x} y={e.y} width={e.w} height={e.h} fill="none" stroke="#d63a2a" strokeWidth={1.5 / view.k} />}
        </g>
      );
    }
    const label = e.type === "page" ? pageTitle(e.pageRefId) : e.text ?? "";
    const shape =
      e.type === "ellipse" ? (
        <ellipse cx={e.x + e.w / 2} cy={e.y + e.h / 2} rx={e.w / 2} ry={e.h / 2} fill={fill} stroke={stroke} strokeWidth={sel ? 2 : 1.5} />
      ) : e.type === "diamond" ? (
        <polygon
          points={`${e.x + e.w / 2},${e.y} ${e.x + e.w},${e.y + e.h / 2} ${e.x + e.w / 2},${e.y + e.h} ${e.x},${e.y + e.h / 2}`}
          fill={fill} stroke={stroke} strokeWidth={sel ? 2 : 1.5}
        />
      ) : (
        <rect x={e.x} y={e.y} width={e.w} height={e.h} rx={e.type === "page" ? 10 : 8}
          fill={fill} stroke={stroke} strokeWidth={sel ? 2 : 1.5}
          style={{ filter: "drop-shadow(0 1px 3px rgba(0,0,0,.12))" }} />
      );
    return (
      <g key={e.id} {...common}>
        {shape}
        {e.type === "page" && (
          <text x={e.x + 14} y={e.y + 26} fontSize={11} fill="#d63a2a" fontWeight={600}>页面</text>
        )}
        <foreignObject x={e.x + 10} y={e.y + (e.type === "page" ? 32 : 8)} width={Math.max(e.w - 20, 10)} height={Math.max(e.h - (e.type === "page" ? 40 : 16), 10)}>
          <div
            // @ts-expect-error xmlns for export serialization
            xmlns="http://www.w3.org/1999/xhtml"
            style={{
              fontSize: e.type === "page" ? 15 : 14, lineHeight: 1.5, color: textColor,
              fontWeight: e.type === "page" ? 600 : 400, whiteSpace: "pre-wrap",
              wordBreak: "break-word", overflow: "hidden", height: "100%",
              fontFamily: "inherit",
            }}
          >
            {label || (e.type === "text" ? "双击编辑" : "")}
          </div>
        </foreignObject>
      </g>
    );
  };

  const selSingle = selected.size === 1 ? byId.get([...selected][0]) : null;
  const TOOL_HINT: Partial<Record<Tool, string>> = {
    select: "点选或框选元素",
    hand: "拖动画布平移",
    text: "在画布上点一下放文本卡",
    page: "把已有页面放成卡片",
    rect: "拖出矩形",
    ellipse: "拖出圆形",
    diamond: "拖出菱形",
    connector: "先点一个元素，再点另一个连线",
    freehand: "按住拖动画线",
    image: "选择图片插入画布",
  };
  const toolBtn = (t: Tool, icon: React.ReactNode, label: string) => (
    <button
      key={t}
      className={`wb-tool${tool === t ? " on" : ""}`}
      aria-label={label}
      aria-pressed={tool === t}
      title={`${label}：${TOOL_HINT[t] ?? ""}${tool === t ? "（当前工具）" : ""}`}
      data-testid={`wb-tool-${t}`}
      onClick={() => {
        if (t === "page") { setPagePicker(true); return; }
        if (t === "image") { imgInputRef.current?.click(); return; }
        setTool(t);
        connectorFrom.current = null;
      }}
    >
      {icon}
      <span className="wb-tool-label">{label}</span>
    </button>
  );
  const actionBtn = (
    label: string,
    icon: React.ReactNode,
    onClick: () => void,
    opts?: { on?: boolean; disabled?: boolean; hint?: string; aria?: string },
  ) => (
    <button
      className={`wb-tool${opts?.on ? " on" : ""}`}
      aria-label={opts?.aria ?? label}
      aria-pressed={opts?.on}
      title={`${label}${opts?.hint ? `：${opts.hint}` : ""}${opts?.on ? "（已开启）" : ""}`}
      onClick={onClick}
      disabled={opts?.disabled}
    >
      {icon}
      <span className="wb-tool-label">{label}</span>
    </button>
  );

  const miniScale = Math.min(160 / bounds.w, 110 / bounds.h);
  const viewRect = {
    x: -view.x / view.k, y: -view.y / view.k, w: size.w / view.k, h: size.h / view.k,
  };

  return (
    <div className="wb-root" ref={wrapRef} data-testid="whiteboard">
      <div className="wb-toolbar" role="toolbar" aria-label="白板工具">
        {toolBtn("select", <MousePointer2 size={17} />, "选择")}
        {toolBtn("hand", <Hand size={17} />, "平移")}
        <span className="wb-sep" />
        {toolBtn("text", <Type size={17} />, "文本卡")}
        {toolBtn("page", <FileText size={17} />, "页面卡")}
        {toolBtn("rect", <Square size={17} />, "矩形")}
        {toolBtn("ellipse", <Circle size={17} />, "圆形")}
        {toolBtn("diamond", <Diamond size={17} />, "菱形")}
        {toolBtn("connector", <Spline size={17} />, "连线")}
        {toolBtn("freehand", <PenLine size={17} />, "手绘")}
        {toolBtn("image", <ImagePlus size={17} />, "图片")}
        <input ref={imgInputRef} type="file" accept="image/*" hidden aria-label="选择图片"
          onChange={(e) => { const f = e.target.files?.[0]; if (f) void addImageFile(f); e.target.value = ""; }} />
        <span className="wb-sep" />
        {actionBtn("撤销", <Undo2 size={17} />, undo)}
        {actionBtn("重做", <Redo2 size={17} />, redo)}
        {actionBtn("吸附", <Magnet size={17} />, () => setSnap((v) => !v), {
          aria: "网格吸附",
          on: snap,
          hint: "移动元素时对齐网格",
        })}
        {actionBtn("复制", <Copy size={16} />, copySelected, { disabled: !selected.size })}
        {actionBtn("粘贴", <ClipboardPaste size={16} />, paste)}
        {actionBtn("删除", <Trash2 size={16} />, deleteSelected, {
          aria: "删除选中",
          disabled: !selected.size,
          hint: "删除选中的元素",
        })}
      </div>

      {selected.size >= 2 && (
        <div className="wb-alignbar" role="toolbar" aria-label="对齐分布">
          <button aria-label="左对齐" title="左对齐" onClick={() => align("left")}><AlignStartVertical size={15} /></button>
          <button aria-label="水平居中" title="水平居中" onClick={() => align("center")}><AlignCenterVertical size={15} /></button>
          <button aria-label="右对齐" title="右对齐" onClick={() => align("right")}><AlignEndVertical size={15} /></button>
          <button aria-label="顶对齐" title="顶对齐" onClick={() => align("top")}><AlignStartHorizontal size={15} /></button>
          <button aria-label="垂直居中" title="垂直居中" onClick={() => align("middle")}><AlignCenterHorizontal size={15} /></button>
          <button aria-label="底对齐" title="底对齐" onClick={() => align("bottom")}><AlignEndHorizontal size={15} /></button>
          <button aria-label="水平分布" title="水平分布" onClick={() => align("dist-h")} disabled={selected.size < 3}><AlignHorizontalDistributeCenter size={15} /></button>
          <button aria-label="垂直分布" title="垂直分布" onClick={() => align("dist-v")} disabled={selected.size < 3}><AlignVerticalDistributeCenter size={15} /></button>
          <span className="wb-sel-count">已选 {selected.size}</span>
        </div>
      )}

      {selected.size >= 1 && editable && (
        <div className="wb-colorbar" aria-label="颜色">
          {COLORS.map((c) => (
            <button key={c} className="wb-color" style={{ background: c }} aria-label={`描边 ${c}`}
              onClick={() => applyElements(elementsRef.current.map((e) => (selected.has(e.id) ? { ...e, color: c, updatedAt: Date.now() } : e)))} />
          ))}
          <span className="wb-sep" />
          {FILLS.map((c) => (
            <button key={c} className="wb-color fill" style={{ background: c }} aria-label={`填充 ${c}`}
              onClick={() => applyElements(elementsRef.current.map((e) => (selected.has(e.id) ? { ...e, fill: c, updatedAt: Date.now() } : e)))} />
          ))}
        </div>
      )}

      <svg
        ref={svgRef}
        className="wb-svg"
        data-testid="wb-canvas"
        width={size.w}
        height={size.h}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onWheel={onWheel}
        onDoubleClick={onDoubleClick}
        onDragOver={(e) => e.preventDefault()}
        onDrop={(e) => {
          e.preventDefault();
          const f = [...e.dataTransfer.files].find((x) => x.type.startsWith("image/"));
          if (f) void addImageFile(f, toWorld(e.clientX, e.clientY));
        }}
        style={{ cursor: tool === "hand" ? "grab" : tool === "select" ? "default" : "crosshair", touchAction: "none" }}
      >
        <defs>
          <pattern id="wb-grid" width={GRID} height={GRID} patternUnits="userSpaceOnUse">
            <circle cx={1} cy={1} r={1} fill={dark ? "rgba(255,255,255,.22)" : "rgba(55,53,47,.16)"} />
          </pattern>
        </defs>
        <g transform={`translate(${view.x},${view.y}) scale(${view.k})`}>
          <rect x={viewRect.x - 100} y={viewRect.y - 100} width={viewRect.w + 200} height={viewRect.h + 200} fill="url(#wb-grid)" className="wb-ui" />
          {visible.map(renderElement)}
          {marquee && (
            <rect className="wb-ui" x={marquee.x} y={marquee.y} width={marquee.w} height={marquee.h}
              fill="rgba(214,58,42,.08)" stroke="#d63a2a" strokeDasharray="4 3" strokeWidth={1 / view.k} />
          )}
          {selSingle && selSingle.type !== "connector" && editable && (
            <rect
              className="wb-ui"
              data-testid="wb-resize"
              x={selSingle.x + selSingle.w - 6 / view.k}
              y={selSingle.y + selSingle.h - 6 / view.k}
              width={12 / view.k}
              height={12 / view.k}
              fill="#fff" stroke="#d63a2a" strokeWidth={1.5 / view.k}
              style={{ cursor: "nwse-resize" }}
              onPointerDown={(ev) => {
                ev.stopPropagation();
                const { x: wx, y: wy } = toWorld(ev.clientX, ev.clientY);
                dragRef.current = { mode: "resize", startX: wx, startY: wy, orig: clone(elementsRef.current), cur: selSingle };
              }}
            />
          )}
          {cursors.map((c, i) => (
            <g key={i} className="wb-ui" transform={`translate(${c.x},${c.y})`}>
              <path d="M0,0 L12,12 L5,13 L3,19 Z" fill={c.color} />
              <text x={14} y={16} fontSize={11 / view.k + 3} fill={c.color} fontWeight={600}>{c.name}</text>
            </g>
          ))}
        </g>
      </svg>

      {editing && byId.get(editing) && (
        <textarea
          className="wb-editor"
          data-testid="wb-text-editor"
          autoFocus
          value={editText}
          onChange={(e) => setEditText(e.target.value)}
          onBlur={commitEdit}
          onKeyDown={(e) => {
            if (e.key === "Escape") setEditing(null);
            if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) commitEdit();
          }}
          style={{
            left: byId.get(editing)!.x * view.k + view.x,
            top: byId.get(editing)!.y * view.k + view.y,
            width: Math.max(byId.get(editing)!.w * view.k, 160),
            height: Math.max(byId.get(editing)!.h * view.k, 70),
          }}
        />
      )}

      {pagePicker && (
        <div className="wb-picker" role="dialog" aria-modal="true" aria-label="选择页面">
          <div className="wb-picker-head">
            <span>拖入页面成卡片</span>
            <button aria-label="关闭" onClick={() => setPagePicker(false)}><X size={15} /></button>
          </div>
          <input
            autoFocus placeholder="搜索页面…" value={pageQuery} aria-label="搜索页面"
            onChange={(e) => setPageQuery(e.target.value)}
          />
          <div className="wb-picker-list">
            {pages
              .filter((p) => !p.deletedAt && p.id !== page.id && p.kind !== "row" &&
                (p.title || "无标题").toLowerCase().includes(pageQuery.toLowerCase()))
              .slice(0, 30)
              .map((p) => (
                <button
                  key={p.id}
                  data-testid={`wb-pick-${p.id}`}
                  onClick={() => {
                    const center = { x: (size.w / 2 - view.x) / view.k, y: (size.h / 2 - view.y) / view.k };
                    addElement(mk({
                      type: "page", pageRefId: p.id,
                      x: snapV(center.x - 120), y: snapV(center.y - 50), w: 240, h: 100,
                      fill: "#ffffff", color: "#37352f",
                    }));
                    setPagePicker(false);
                  }}
                >
                  {p.icon ? `${p.icon} ` : ""}{p.title || "无标题"}
                </button>
              ))}
          </div>
        </div>
      )}

      <div className="wb-zoombar">
        <button aria-label="缩小" onClick={() => setView((v) => ({ ...v, k: Math.max(0.1, v.k * 0.85) }))}><ZoomOut size={15} /></button>
        <span data-testid="wb-zoom">{Math.round(view.k * 100)}%</span>
        <button aria-label="放大" onClick={() => setView((v) => ({ ...v, k: Math.min(3, v.k * 1.18) }))}><ZoomIn size={15} /></button>
        <button aria-label="适应画布" title="适应画布" onClick={fitView}><Maximize size={15} /></button>
        <span className="wb-sep" />
        <button aria-label="导出 PNG" title="导出 PNG" data-testid="wb-export-png" onClick={() => void exportPng()}><Download size={15} /></button>
        <button aria-label="导出 Markdown" title="导出 Markdown" data-testid="wb-export-md" onClick={exportMd}><FileDown size={15} /></button>
      </div>

      <svg className="wb-minimap" width={170} height={120} aria-label="小地图"
        onClick={(ev) => {
          const rect = (ev.currentTarget as SVGSVGElement).getBoundingClientRect();
          const wx = bounds.x + (ev.clientX - rect.left - 5) / miniScale;
          const wy = bounds.y + (ev.clientY - rect.top - 5) / miniScale;
          setView((v) => ({ ...v, x: size.w / 2 - wx * v.k, y: size.h / 2 - wy * v.k }));
        }}
      >
        <g transform={`translate(5,5) scale(${miniScale}) translate(${-bounds.x},${-bounds.y})`}>
          {elements.filter((e) => e.type !== "connector").map((e) => (
            <rect key={e.id} x={e.x} y={e.y} width={Math.max(e.w, 8)} height={Math.max(e.h, 8)}
              fill={selected.has(e.id) ? "#d63a2a" : dark ? "rgba(255,255,255,.45)" : "rgba(55,53,47,.35)"} />
          ))}
          <rect x={viewRect.x} y={viewRect.y} width={viewRect.w} height={viewRect.h}
            fill="none" stroke="#d63a2a" strokeWidth={1.5 / miniScale} />
        </g>
      </svg>

      {!loaded && !loadError && <div className="wb-loading">正在载入白板…</div>}
      {loadError && (
        <div className="wb-loading" role="alert">
          白板载入失败，载入完成前不能编辑。
          <button
            className="ghost-btn small" data-testid="wb-load-retry"
            onClick={() => setReloadKey((k) => k + 1)}
          >
            重新载入
          </button>
        </div>
      )}
      {saveFailed && (
        <div className="wb-loading" role="alert">
          白板保存失败，改动已保留在本机。
          <button
            className="ghost-btn small" data-testid="wb-save-retry"
            onClick={() => void retrySave()}
          >
            重试保存
          </button>
        </div>
      )}
      {loaded && elements.length === 0 && (
        <div className="wb-empty">用上方工具添加，或把图片拖进来</div>
      )}
      <div className="wb-status" data-testid="wb-status">
        共 {elements.length} 个元素
      </div>
    </div>
  );
}
