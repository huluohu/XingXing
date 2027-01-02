import { useEffect, useRef, useState } from "react";
import { Bookmark, FileText, PenLine, Search } from "lucide-react";
import type { PageMeta, SearchHit } from "@migu/core";

interface Props {
  recent: PageMeta[];
  onSearch: (query: string) => Promise<SearchHit[]>;
  onSelect: (pageId: string) => void;
  onClose: () => void;
  /** P2b：命令面板内速记/剪藏入口（空查询时显示）。 */
  onQuickNote?: () => void;
  onClip?: () => void;
}

function Highlighted({
  text,
  ranges,
}: {
  text: string;
  ranges: [number, number][];
}) {
  if (ranges.length === 0) return <>{text}</>;
  const parts: React.ReactNode[] = [];
  let pos = 0;
  ranges.forEach(([a, b], i) => {
    if (a > pos) parts.push(text.slice(pos, a));
    parts.push(<mark key={i}>{text.slice(a, b)}</mark>);
    pos = b;
  });
  if (pos < text.length) parts.push(text.slice(pos));
  return <>{parts}</>;
}

/**
 * Cmd+K 命令面板（Notion 式居中浮层）：输入即搜（防抖 80ms）、
 * 标题/正文命中高亮片段、键盘上下+回车跳转、空查询显最近页面。
 */
export default function SearchPalette({
  recent,
  onSearch,
  onSelect,
  onClose,
  onQuickNote,
  onClip,
}: Props) {
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<SearchHit[]>([]);
  const [active, setActive] = useState(0);
  const [searching, setSearching] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const seq = useRef(0);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  useEffect(() => {
    const q = query.trim();
    if (!q) {
      setHits([]);
      setActive(0);
      setSearching(false);
      return;
    }
    setSearching(true);
    const mySeq = ++seq.current;
    const timer = window.setTimeout(() => {
      void onSearch(q).then((results) => {
        if (seq.current !== mySeq) return;
        setHits(results);
        setActive(0);
        setSearching(false);
      });
    }, 80);
    return () => window.clearTimeout(timer);
  }, [query, onSearch]);

  const showingRecent = query.trim() === "";
  const count = showingRecent ? recent.length : hits.length;

  const choose = (index: number) => {
    if (showingRecent) {
      const page = recent[index];
      if (page) onSelect(page.id);
    } else {
      const hit = hits[index];
      if (hit) onSelect(hit.pageId);
    }
  };

  useEffect(() => {
    listRef.current
      ?.querySelector(`[data-index="${active}"]`)
      ?.scrollIntoView({ block: "nearest" });
  }, [active]);

  return (
    <div className="palette-backdrop" onClick={onClose}>
      <div
        className="palette"
        role="dialog" aria-modal="true"
        aria-label="搜索"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="palette-input-row">
          <Search size={18} strokeWidth={1.8} />
          <input
            ref={inputRef}
            value={query}
            placeholder="搜索页面…（支持中文、拼音、首字母）"
            aria-label="搜索页面"
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return;
              if (e.key === "Escape") onClose();
              else if (e.key === "ArrowDown") {
                e.preventDefault();
                setActive((a) => Math.min(a + 1, Math.max(count - 1, 0)));
              } else if (e.key === "ArrowUp") {
                e.preventDefault();
                setActive((a) => Math.max(a - 1, 0));
              } else if (e.key === "Enter") {
                e.preventDefault();
                choose(active);
              }
            }}
          />
          <kbd className="palette-esc">esc</kbd>
        </div>
        <div className="palette-list" ref={listRef}>
          {showingRecent ? (
            <>
              {(onQuickNote || onClip) && (
                <>
                  <div className="palette-group">快速操作</div>
                  {onQuickNote && (
                    <button
                      className="palette-item"
                      data-testid="palette-quick-note"
                      onClick={onQuickNote}
                    >
                      <span className="p-icon">
                        <PenLine size={16} strokeWidth={1.8} />
                      </span>
                      <span className="p-main">
                        <span className="p-title">快速记录</span>
                        <span className="p-snippet">回车存入收件箱 · Ctrl/Cmd+Alt+N</span>
                      </span>
                    </button>
                  )}
                  {onClip && (
                    <button
                      className="palette-item"
                      data-testid="palette-clip"
                      onClick={onClip}
                    >
                      <span className="p-icon">
                        <Bookmark size={16} strokeWidth={1.8} />
                      </span>
                      <span className="p-main">
                        <span className="p-title">剪藏网页</span>
                        <span className="p-snippet">粘贴链接提取正文成页</span>
                      </span>
                    </button>
                  )}
                </>
              )}
              <div className="palette-group">最近页面</div>
              {recent.length === 0 && (
                <div className="palette-empty">还没有页面</div>
              )}
              {recent.map((p, i) => (
                <button
                  key={p.id}
                  data-index={i}
                  className={"palette-item" + (i === active ? " active" : "")}
                  onMouseEnter={() => setActive(i)}
                  onClick={() => choose(i)}
                >
                  <span className="p-icon">
                    {p.icon ?? <FileText size={16} strokeWidth={1.8} />}
                  </span>
                  <span className="p-main">
                    <span className="p-title">{p.title || "无标题"}</span>
                  </span>
                </button>
              ))}
            </>
          ) : hits.length === 0 ? (
            <div className="palette-empty">
              {searching ? "搜索中…" : `没有找到「${query.trim()}」`}
            </div>
          ) : (
            hits.map((hit, i) => (
              <button
                key={hit.pageId}
                data-index={i}
                className={"palette-item" + (i === active ? " active" : "")}
                onMouseEnter={() => setActive(i)}
                onClick={() => choose(i)}
              >
                <span className="p-icon">
                  {hit.icon ?? <FileText size={16} strokeWidth={1.8} />}
                </span>
                <span className="p-main">
                  <span className="p-title">
                    <Highlighted
                      text={hit.title || "无标题"}
                      ranges={hit.titleHighlights}
                    />
                  </span>
                  {hit.snippet && (
                    <span className="p-snippet">
                      <Highlighted text={hit.snippet} ranges={hit.highlights} />
                    </span>
                  )}
                </span>
              </button>
            ))
          )}
        </div>
        <div className="palette-foot">
          <span>↑↓ 选择</span>
          <span>↵ 打开</span>
          <span>esc 关闭</span>
        </div>
      </div>
    </div>
  );
}
