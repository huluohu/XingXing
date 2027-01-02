// PDF 阅读批注（P3b）：pdf.js 懒加载分包（不进首屏），虚拟滚动只渲染
// 可见页±1（canvas+文本层），大 PDF 不全量渲染；批注归一化坐标独立增量存储。
import { humanizeError, logDegraded } from "../errors";
import { describeSaveResult, safeName, saveBlob } from "../io/save";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ChevronDown, ChevronLeft, ChevronRight, ChevronUp, Download, FileText,
  Highlighter, List, Minus, NotebookPen, Plus, Search, Trash2, X,
} from "lucide-react";
import type {
  AnnotationColor, PageMeta, PdfAnnotation, Storage,
} from "@migu/core";

export const ANN_COLORS: { id: AnnotationColor; name: string; bg: string; dot: string }[] = [
  { id: "yellow", name: "黄色", bg: "rgba(255, 213, 79, 0.45)", dot: "#f2c94c" },
  { id: "green", name: "绿色", bg: "rgba(129, 199, 132, 0.45)", dot: "#66bb6a" },
  { id: "blue", name: "蓝色", bg: "rgba(100, 181, 246, 0.45)", dot: "#42a5f5" },
  { id: "pink", name: "粉色", bg: "rgba(240, 98, 146, 0.40)", dot: "#ec407a" },
];
const colorBg = (c: AnnotationColor) => ANN_COLORS.find((x) => x.id === c)?.bg ?? ANN_COLORS[0].bg;

/** 批注导出 Markdown：原文引用 + 笔记 + 页码。 */
export function annotationsToMarkdown(title: string, anns: PdfAnnotation[]): string {
  const lines = [`# 《${title}》批注`, ""];
  for (const a of anns) {
    lines.push(`## 第 ${a.pdfPage} 页`, "");
    for (const q of a.quote.split("\n")) lines.push(`> ${q}`);
    lines.push("");
    if (a.note.trim()) lines.push(a.note.trim(), "");
  }
  return lines.join("\n");
}

interface OutlineItem { title: string; page: number; depth: number }
interface PendingSel {
  pdfPage: number; quote: string;
  rects: { x: number; y: number; w: number; h: number }[];
  x: number; y: number;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type PdfDoc = any;

export default function PdfViewer({
  page, storage, editable, onCreateNote, showToast,
}: {
  page: PageMeta;
  storage: Storage;
  editable: boolean;
  onCreateNote: (ann: PdfAnnotation) => Promise<void>;
  showToast: (msg: string) => void;
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const docRef = useRef<PdfDoc>(null);
  const ratiosRef = useRef(new Map<number, number>());
  const textCacheRef = useRef(new Map<number, string>());
  const thumbCacheRef = useRef(new Map<number, string>());
  const renderedRef = useRef(new Set<number>());
  const [numPages, setNumPages] = useState(page.pdfPageCount ?? 0);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [scale, setScale] = useState<number | null>(null); // null=适配宽度
  const [fitWidth, setFitWidth] = useState(820);
  const [current, setCurrent] = useState(1);
  const [visible, setVisible] = useState<Set<number>>(new Set([1]));
  const [annotations, setAnnotations] = useState<PdfAnnotation[]>([]);
  const [outline, setOutline] = useState<OutlineItem[]>([]);
  const [sideTab, setSideTab] = useState<"annotations" | "outline" | null>("annotations");
  const [pending, setPending] = useState<PendingSel | null>(null);
  const [activeAnn, setActiveAnn] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [matches, setMatches] = useState<{ page: number; count: number }[]>([]);
  const [matchIdx, setMatchIdx] = useState(0);
  const [searching, setSearching] = useState(false);
  const [annLimit, setAnnLimit] = useState(100);
  const [thumbMode, setThumbMode] = useState(false);
  const [thumbs, setThumbs] = useState<Map<number, string>>(new Map());
  const [thumbLimit, setThumbLimit] = useState(30);
  const [, setTick] = useState(0);

  const pageWidth = scale === null ? fitWidth : Math.round(612 * scale);
  const ratioOf = (n: number) => ratiosRef.current.get(n) ?? ratiosRef.current.get(1) ?? 1.414;
  const pageHeight = (n: number) => Math.round(pageWidth * ratioOf(n));

  /* 载入文档（懒加载 pdf.js） */
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        if (!page.pdfAttachmentId) throw new Error("PDF 原文件缺失");
        const bytes = await storage.getAttachment(page.pdfAttachmentId);
        if (!bytes) throw new Error("PDF 原文件读取失败");
        const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
        const workerUrl = (await import("pdfjs-dist/legacy/build/pdf.worker.min.mjs?url")).default;
        pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;
        const doc = (await pdfjs.getDocument({ data: new Uint8Array(bytes) }).promise) as PdfDoc;
        if (cancelled) { void doc.destroy(); return; }
        docRef.current = doc;
        setNumPages(doc.numPages);
        const first = await doc.getPage(1);
        const vp = first.getViewport({ scale: 1 });
        ratiosRef.current.set(1, vp.height / vp.width);
        // 目录大纲
        try {
          const raw = await doc.getOutline();
          const items: OutlineItem[] = [];
          const walk = async (list: PdfDoc[], depth: number) => {
            for (const it of list ?? []) {
              let pg = 1;
              try {
                const dest = typeof it.dest === "string" ? await doc.getDestination(it.dest) : it.dest;
                if (dest?.[0]) pg = (await doc.getPageIndex(dest[0])) + 1;
              } catch (e) { console.debug("[migu] PDF 大纲目标解析失败，跳过页码", e); }
              items.push({ title: it.title ?? "", page: pg, depth });
              if (it.items?.length) await walk(it.items, depth + 1);
            }
          };
          await walk(raw ?? [], 0);
          if (!cancelled) setOutline(items);
        } catch (e) { console.debug("[migu] PDF 无大纲或大纲读取失败", e); }
        if (!cancelled) setLoading(false);
      } catch (e) {
        if (!cancelled) {
          setError(humanizeError(e, "PDF 打开失败"));
          setLoading(false);
        }
      }
    })();
    return () => {
      cancelled = true;
      void docRef.current?.destroy?.();
      docRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [page.id, page.pdfAttachmentId]);

  useEffect(() => {
    void storage.listAnnotations(page.id).then(setAnnotations).catch((e) => showToast(humanizeError(e, "批注载入失败")));
  }, [page.id, storage, showToast]);

  /* 适配宽度：跟随容器 */
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => {
      setFitWidth(Math.max(320, Math.min(900, el.clientWidth - 48)));
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  /* 虚拟滚动：IntersectionObserver 只渲染可见页±1 */
  useEffect(() => {
    const root = scrollRef.current;
    if (!root || !numPages) return;
    const io = new IntersectionObserver(
      (entries) => {
        setVisible((prev) => {
          const next = new Set(prev);
          for (const e of entries) {
            const n = Number((e.target as HTMLElement).dataset.page);
            if (e.isIntersecting) {
              next.add(n - 1); next.add(n); next.add(n + 1);
              setCurrent(n);
            }
          }
          // 收缩：只保留当前附近 ±3，避免长滚后全量驻留
          const cur = [...next].sort((a, b) => a - b);
          const center = cur[Math.floor(cur.length / 2)] ?? 1;
          return new Set([...next].filter((n) => n >= 1 && n <= numPages && Math.abs(n - center) <= 4));
        });
      },
      { root, rootMargin: "600px 0px" },
    );
    root.querySelectorAll(".pdf-page-slot").forEach((el) => io.observe(el));
    return () => io.disconnect();
  }, [numPages, pageWidth]);

  const jumpTo = useCallback((n: number) => {
    const target = Math.max(1, Math.min(numPages || 1, n));
    setCurrent(target);
    setVisible((prev) => new Set([...prev, target - 1, target, target + 1].filter((x) => x >= 1)));
    scrollRef.current
      ?.querySelector(`[data-page="${target}"]`)
      ?.scrollIntoView({ block: "start" });
  }, [numPages]);

  /* 选区 → 待批注 */
  const onMouseUp = () => {
    if (!editable) return;
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || !sel.rangeCount) return;
    const range = sel.getRangeAt(0);
    const text = sel.toString().trim();
    if (!text) return;
    const slot = (range.startContainer.parentElement as HTMLElement | null)?.closest(".pdf-page-slot") as HTMLElement | null;
    if (!slot) return;
    const slotRect = slot.getBoundingClientRect();
    const rects = [...range.getClientRects()]
      .filter((r) => r.width > 2 && r.height > 2)
      .map((r) => ({
        x: (r.left - slotRect.left) / slotRect.width,
        y: (r.top - slotRect.top) / slotRect.height,
        w: r.width / slotRect.width,
        h: r.height / slotRect.height,
      }));
    if (!rects.length) return;
    setPending({
      pdfPage: Number(slot.dataset.page),
      quote: text,
      rects,
      x: Math.min(window.innerWidth - 240, Math.max(8, slotRect.left + rects[0].x * slotRect.width)),
      y: Math.max(8, slotRect.top + rects[0].y * slotRect.height - 52),
    });
  };

  const createAnn = async (color: AnnotationColor) => {
    if (!pending) return;
    const ann = await storage.createAnnotation({
      pageId: page.id, pdfPage: pending.pdfPage, color,
      quote: pending.quote, rects: pending.rects,
    });
    setAnnotations((prev) => [...prev, ann].sort((a, b) => a.pdfPage - b.pdfPage || a.createdAt - b.createdAt));
    setPending(null);
    window.getSelection()?.removeAllRanges();
    setSideTab("annotations");
    setActiveAnn(ann.id);
    showToast("批注已添加");
  };

  /* 全文搜索（文本层，逐页缓存上限 200 页） */
  const runSearch = async () => {
    const q = query.trim().toLowerCase();
    if (!q || !docRef.current) return;
    setSearching(true);
    const found: { page: number; count: number }[] = [];
    for (let n = 1; n <= numPages; n++) {
      let text: string = textCacheRef.current.get(n) ?? "";
      if (!textCacheRef.current.has(n)) {
        const pg = await docRef.current.getPage(n);
        const tc = await pg.getTextContent();
        text = tc.items.map((it: PdfDoc) => it.str ?? "").join(" ");
        if (textCacheRef.current.size >= 200) {
          const firstKey = textCacheRef.current.keys().next().value;
          if (firstKey !== undefined) textCacheRef.current.delete(firstKey);
        }
        textCacheRef.current.set(n, text);
      }
      const count = text.toLowerCase().split(q).length - 1;
      if (count > 0) found.push({ page: n, count });
    }
    setMatches(found);
    setMatchIdx(0);
    setSearching(false);
    if (found.length) jumpTo(found[0].page);
    else showToast("未找到匹配文本");
  };
  const stepMatch = (dir: 1 | -1) => {
    if (!matches.length) return;
    const next = (matchIdx + dir + matches.length) % matches.length;
    setMatchIdx(next);
    jumpTo(matches[next].page);
  };

  /* 缩略图按需生成，缓存上限 60 */
  useEffect(() => {
    if (!thumbMode || !docRef.current) return;
    let cancelled = false;
    (async () => {
      for (let n = 1; n <= Math.min(thumbLimit, numPages); n++) {
        if (cancelled) return;
        if (thumbCacheRef.current.has(n)) continue;
        const pg = await docRef.current.getPage(n);
        const vp = pg.getViewport({ scale: 0.18 });
        const canvas = document.createElement("canvas");
        canvas.width = vp.width; canvas.height = vp.height;
        await pg.render({ canvas, viewport: vp }).promise;
        if (thumbCacheRef.current.size >= 60) {
          const firstKey = thumbCacheRef.current.keys().next().value;
          if (firstKey !== undefined) thumbCacheRef.current.delete(firstKey);
        }
        thumbCacheRef.current.set(n, canvas.toDataURL("image/jpeg", 0.7));
        if (!cancelled) setThumbs(new Map(thumbCacheRef.current));
      }
    })();
    return () => { cancelled = true; };
  }, [thumbMode, thumbLimit, numPages, loading]);

  const exportMd = async () => {
    const md = annotationsToMarkdown(page.title || "未命名 PDF", annotations);
    const filename = `${safeName(page.title || "pdf")}-批注.md`;
    try {
      const result = await saveBlob(
        new Blob([md], { type: "text/markdown" }),
        filename,
      );
      showToast(describeSaveResult(result, filename));
    } catch (e) {
      showToast(humanizeError(e, "批注导出失败"));
    }
  };

  const annsByPage = useMemo(() => {
    const map = new Map<number, PdfAnnotation[]>();
    for (const a of annotations) {
      const list = map.get(a.pdfPage) ?? [];
      list.push(a);
      map.set(a.pdfPage, list);
    }
    return map;
  }, [annotations]);

  if (error) {
    return <div className="pdf-error" data-testid="pdf-viewer">PDF 打开失败：{error}</div>;
  }

  return (
    <div className="pdf-viewer" data-testid="pdf-viewer">
      <div className="pdf-toolbar">
        <span className="pdf-page-nav">
          <button className="icon-btn" aria-label="上一页" onClick={() => jumpTo(current - 1)}><ChevronLeft size={16} /></button>
          <input
            className="pdf-page-input" aria-label="页码" data-testid="pdf-page-input"
            value={current}
            onChange={(e) => setCurrent(Number(e.target.value) || 1)}
            onKeyDown={(e) => { if (e.key === "Enter") jumpTo(current); }}
          />
          <span className="pdf-page-total">/ {numPages || "…"}</span>
          <button className="icon-btn" aria-label="下一页" onClick={() => jumpTo(current + 1)}><ChevronRight size={16} /></button>
        </span>
        <span className="pdf-zoom">
          <button className="icon-btn" aria-label="缩小" onClick={() => setScale((s) => Math.max(0.4, (s ?? pageWidth / 612) - 0.15))}><Minus size={15} /></button>
          <button className="ghost-btn small" onClick={() => setScale(null)}>{scale === null ? "适配宽度" : `${Math.round(scale * 100)}%`}</button>
          <button className="icon-btn" aria-label="放大" onClick={() => setScale((s) => Math.min(3, (s ?? pageWidth / 612) + 0.15))}><Plus size={15} /></button>
        </span>
        <span className="pdf-search">
          <Search size={14} />
          <input
            aria-label="全文搜索" data-testid="pdf-search-input" placeholder="全文搜索"
            value={query} onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter") void runSearch(); }}
          />
          {matches.length > 0 && (
            <span className="pdf-match-count" data-testid="pdf-match-count">
              {matchIdx + 1}/{matches.length} 页 · 共 {matches.reduce((s, m) => s + m.count, 0)} 处
            </span>
          )}
          <button className="icon-btn" aria-label="上一个匹配" onClick={() => stepMatch(-1)}><ChevronUp size={15} /></button>
          <button className="icon-btn" aria-label="下一个匹配" onClick={() => stepMatch(1)}><ChevronDown size={15} /></button>
          {searching && <span className="pdf-searching">搜索中…</span>}
        </span>
        <span className="pdf-toolbar-spacer" />
        <button className="ghost-btn small" onClick={exportMd} disabled={!annotations.length}>
          <Download size={14} /> 导出批注
        </button>
        <button
          className={"ghost-btn small" + (sideTab === "outline" ? " on" : "")}
          onClick={() => setSideTab(sideTab === "outline" ? null : "outline")}
        >
          <List size={14} /> 目录
        </button>
        <button
          className={"ghost-btn small" + (sideTab === "annotations" ? " on" : "")}
          data-testid="pdf-ann-toggle"
          onClick={() => setSideTab(sideTab === "annotations" ? null : "annotations")}
        >
          <Highlighter size={14} /> 批注 {annotations.length || ""}
        </button>
      </div>

      <div className="pdf-body">
        <div
          className="pdf-scroll" ref={scrollRef} data-testid="pdf-scroll"
          data-rendered={renderedRef.current.size}
          onMouseUp={onMouseUp}
        >
          {loading && <div className="pdf-loading">正在打开 PDF…</div>}
          {Array.from({ length: numPages }, (_, i) => i + 1).map((n) => (
            <div
              key={n}
              className="pdf-page-slot"
              data-page={n}
              style={{ width: pageWidth, height: pageHeight(n) }}
            >
              {visible.has(n) && !loading ? (
                <PdfPage
                  doc={docRef.current}
                  pageNum={n}
                  width={pageWidth}
                  annotations={annsByPage.get(n) ?? []}
                  activeAnn={activeAnn}
                  onRatio={(r) => {
                    if (ratiosRef.current.get(n) !== r) {
                      ratiosRef.current.set(n, r);
                      setTick((t) => t + 1);
                    }
                  }}
                  onRendered={() => {
                    renderedRef.current.add(n);
                    const el = scrollRef.current;
                    if (el) el.dataset.rendered = String(renderedRef.current.size);
                  }}
                  onAnnClick={(id) => { setActiveAnn(id); setSideTab("annotations"); }}
                />
              ) : (
                <div className="pdf-page-placeholder">{n}</div>
              )}
              <span className="pdf-page-num">{n}</span>
            </div>
          ))}
        </div>

        {sideTab && (
          <aside className="pdf-side" data-testid="pdf-side">
            {sideTab === "outline" ? (
              <>
                <div className="pdf-side-head">
                  <span>目录</span>
                  <button className="ghost-btn small" onClick={() => setThumbMode((v) => !v)}>
                    {thumbMode ? "大纲" : "缩略图"}
                  </button>
                </div>
                {thumbMode ? (
                  <div className="pdf-thumbs">
                    {Array.from({ length: Math.min(thumbLimit, numPages) }, (_, i) => i + 1).map((n) => (
                      <button key={n} className="pdf-thumb" onClick={() => jumpTo(n)}>
                        {thumbs.get(n)
                          ? <img src={thumbs.get(n)} alt={`第 ${n} 页`} />
                          : <span className="pdf-thumb-empty"><FileText size={18} /></span>}
                        <span>{n}</span>
                      </button>
                    ))}
                    {thumbLimit < numPages && (
                      <button className="ghost-btn small" onClick={() => setThumbLimit((v) => v + 30)}>
                        加载更多
                      </button>
                    )}
                  </div>
                ) : outline.length ? (
                  outline.map((it, i) => (
                    <button
                      key={i} className="pdf-outline-row"
                      style={{ paddingLeft: 10 + it.depth * 14 }}
                      onClick={() => jumpTo(it.page)}
                    >
                      <span>{it.title}</span>
                      <span className="pdf-outline-page">{it.page}</span>
                    </button>
                  ))
                ) : (
                  <p className="pdf-side-empty">这份 PDF 没有目录。</p>
                )}
              </>
            ) : (
              <>
                <div className="pdf-side-head">
                  <span>批注（{annotations.length}）</span>
                  <button className="icon-btn" aria-label="关闭批注栏" onClick={() => setSideTab(null)}><X size={15} /></button>
                </div>
                {annotations.length === 0 && (
                  <p className="pdf-side-empty">选中正文文字即可高亮批注。</p>
                )}
                {annotations.slice(0, annLimit).map((a) => (
                  <AnnotationCard
                    key={a.id}
                    ann={a}
                    active={activeAnn === a.id}
                    editable={editable}
                    onJump={() => { setActiveAnn(a.id); jumpTo(a.pdfPage); }}
                    onColor={async (color) => {
                      await storage.updateAnnotation(page.id, a.id, { color });
                      setAnnotations((prev) => prev.map((x) => (x.id === a.id ? { ...x, color } : x)));
                    }}
                    onNote={async (note) => {
                      await storage.updateAnnotation(page.id, a.id, { note });
                      setAnnotations((prev) => prev.map((x) => (x.id === a.id ? { ...x, note } : x)));
                    }}
                    onDelete={async () => {
                      await storage.deleteAnnotation(page.id, a.id);
                      setAnnotations((prev) => prev.filter((x) => x.id !== a.id));
                    }}
                    onCreateNote={() => void onCreateNote(a)}
                  />
                ))}
                {annLimit < annotations.length && (
                  <button className="ghost-btn small" onClick={() => setAnnLimit((v) => v + 100)}>
                    显示更多（{annotations.length - annLimit} 条）
                  </button>
                )}
              </>
            )}
          </aside>
        )}
      </div>

      {pending && (
        <div className="pdf-sel-pop" style={{ left: pending.x, top: pending.y }} data-testid="pdf-sel-pop">
          {ANN_COLORS.map((c) => (
            <button
              key={c.id} className="pdf-color-dot" aria-label={`${c.name}高亮`}
              style={{ background: c.dot }}
              onClick={() => void createAnn(c.id)}
            />
          ))}
          <button className="icon-btn" aria-label="取消" onClick={() => setPending(null)}><X size={14} /></button>
        </div>
      )}
    </div>
  );
}

function AnnotationCard({
  ann, active, editable, onJump, onColor, onNote, onDelete, onCreateNote,
}: {
  ann: PdfAnnotation;
  active: boolean;
  editable: boolean;
  onJump: () => void;
  onColor: (c: AnnotationColor) => Promise<void>;
  onNote: (note: string) => Promise<void>;
  onDelete: () => Promise<void>;
  onCreateNote: () => void;
}) {
  const [draft, setDraft] = useState(ann.note);
  useEffect(() => setDraft(ann.note), [ann.note]);
  return (
    <div className={"pdf-ann-card" + (active ? " active" : "")} data-testid="pdf-ann-card">
      <button className="pdf-ann-quote" onClick={onJump} title="跳转到原文">
        <span className="pdf-ann-bar" style={{ background: colorBg(ann.color) }} />
        <span className="pdf-ann-quote-text">{ann.quote}</span>
        <span className="pdf-ann-page">第 {ann.pdfPage} 页</span>
      </button>
      {editable ? (
        <textarea
          className="pdf-ann-note" aria-label="批注笔记" placeholder="写批注笔记…"
          value={draft} rows={draft ? 2 : 1}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={() => { if (draft !== ann.note) void onNote(draft); }}
        />
      ) : ann.note ? (
        <p className="pdf-ann-note-read">{ann.note}</p>
      ) : null}
      <div className="pdf-ann-actions">
        {ANN_COLORS.map((c) => (
          <button
            key={c.id} className={"pdf-color-dot small" + (ann.color === c.id ? " on" : "")}
            aria-label={`改${c.name}`} style={{ background: c.dot }}
            disabled={!editable}
            onClick={() => void onColor(c.id)}
          />
        ))}
        <span className="pdf-toolbar-spacer" />
        <button className="ghost-btn small" onClick={onCreateNote}>
          <NotebookPen size={13} /> 转笔记
        </button>
        {editable && (
          <button className="icon-btn" aria-label="删除批注" onClick={() => void onDelete()}>
            <Trash2 size={14} />
          </button>
        )}
      </div>
    </div>
  );
}

function PdfPage({
  doc, pageNum, width, annotations, activeAnn, onRatio, onRendered, onAnnClick,
}: {
  doc: PdfDoc;
  pageNum: number;
  width: number;
  annotations: PdfAnnotation[];
  activeAnn: string | null;
  onRatio: (r: number) => void;
  onRendered: () => void;
  onAnnClick: (id: string) => void;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const textRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!doc) return;
    let cancelled = false;
    let task: PdfDoc = null;
    (async () => {
      const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
      const pg = await doc.getPage(pageNum);
      const base = pg.getViewport({ scale: 1 });
      onRatio(base.height / base.width);
      const scale = width / base.width;
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      const viewport = pg.getViewport({ scale: scale * dpr });
      const canvas = canvasRef.current;
      if (!canvas || cancelled) return;
      canvas.width = viewport.width;
      canvas.height = viewport.height;
      canvas.style.width = `${width}px`;
      canvas.style.height = `${viewport.height / dpr}px`;
      task = pg.render({ canvas, viewport });
      await task.promise;
      if (cancelled) return;
      onRendered();
      const textDiv = textRef.current;
      if (textDiv) {
        textDiv.innerHTML = "";
        textDiv.style.width = `${width}px`;
        textDiv.style.height = `${viewport.height / dpr}px`;
        textDiv.style.setProperty("--scale-factor", String(scale));
        const layer = new pdfjs.TextLayer({
          textContentSource: pg.streamTextContent(),
          container: textDiv,
          viewport: pg.getViewport({ scale }),
        });
        await layer.render();
      }
    })().catch((e) => { if (!cancelled) console.error("pdf render", pageNum, e); });
    return () => {
      cancelled = true;
      try { task?.cancel(); } catch { /* noop */ }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [doc, pageNum, width]);

  return (
    <div className="pdf-page" data-testid={`pdf-page-${pageNum}`}>
      <canvas ref={canvasRef} className="pdf-canvas" />
      <div className="pdf-highlights">
        {annotations.map((a) =>
          a.rects.map((r, i) => (
            <div
              key={`${a.id}-${i}`}
              className={"pdf-highlight" + (activeAnn === a.id ? " active" : "")}
              data-ann={a.id}
              style={{
                left: `${r.x * 100}%`, top: `${r.y * 100}%`,
                width: `${r.w * 100}%`, height: `${r.h * 100}%`,
                background: colorBg(a.color),
              }}
              onClick={() => onAnnClick(a.id)}
            />
          )),
        )}
      </div>
      <div ref={textRef} className="textLayer pdf-text-layer" />
    </div>
  );
}
