// 虚拟滚动基础件：只渲染视口内行，DOM 节点降到视口量级。
// - useFixedWindow：自有滚动容器 + 定高行（页面树 30px/行）
// - useAncestorScroll + measuredWindow：跟随页面滚动容器（.editor-scroll）
//   的变高列表（数据库表格行/看板卡片，实测高度缓存 + 前缀和二分定位）
import { useCallback, useEffect, useRef, useState } from "react";

/** 定高虚拟窗口：返回滚动容器 ref 与当前应渲染的 [start, end) 区间。 */
export function useFixedWindow(count: number, rowHeight: number, overscan = 12) {
  const ref = useRef<HTMLDivElement | null>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportH, setViewportH] = useState(800);
  const raf = useRef(0);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    setViewportH(el.clientHeight || 800);
    const ro = new ResizeObserver(() => setViewportH(el.clientHeight || 800));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const onScroll = () => {
    const el = ref.current;
    if (!el || raf.current) return;
    raf.current = requestAnimationFrame(() => {
      raf.current = 0;
      setScrollTop(el.scrollTop);
    });
  };

  const start = Math.max(0, Math.floor(scrollTop / rowHeight) - overscan);
  const end = Math.min(
    count,
    Math.ceil((scrollTop + viewportH) / rowHeight) + overscan,
  );
  return {
    ref,
    onScroll,
    start,
    end,
    offsetY: start * rowHeight,
    totalHeight: count * rowHeight,
    scrollToIndex: (index: number) => {
      const el = ref.current;
      if (!el) return;
      const top = index * rowHeight;
      if (top < el.scrollTop) el.scrollTop = top;
      else if (top + rowHeight > el.scrollTop + el.clientHeight) {
        el.scrollTop = top + rowHeight - el.clientHeight;
      }
    },
  };
}

export interface ScrollMetrics {
  scrollTop: number;
  viewportH: number;
  /** 锚点元素顶部在滚动内容坐标系中的位置（scrollTop 坐标）。 */
  anchorTop: number;
  /** 锚点元素宽度（画廊按行虚拟化算列数用；未测为 0）。 */
  anchorW: number;
}

/**
 * 跟随祖先滚动容器（.editor-scroll）的滚动度量。
 * anchorRef 指向列表容器，anchorTop 供把 scrollTop 换算成列表内偏移。
 */
export function useAncestorScroll<T extends HTMLElement>() {
  const [metrics, setMetrics] = useState<ScrollMetrics>({
    scrollTop: 0,
    viewportH: 900,
    anchorTop: 0,
    anchorW: 0,
  });
  const cleanup = useRef<(() => void) | null>(null);
  // callback ref：锚点在数据加载/视图切换后才挂载，挂载时再绑滚动监听
  const anchorRef = useCallback((anchor: T | null) => {
    cleanup.current?.();
    cleanup.current = null;
    if (!anchor) return;
    const scroller =
      anchor.closest<HTMLElement>(".editor-scroll") ??
      (document.scrollingElement as HTMLElement);
    let raf = 0;
    const update = () => {
      raf = 0;
      const a = anchor.getBoundingClientRect();
      const s = scroller.getBoundingClientRect();
      setMetrics((prev) => {
        const next = {
          scrollTop: scroller.scrollTop,
          viewportH: scroller.clientHeight || 900,
          anchorTop: a.top - s.top + scroller.scrollTop,
          anchorW: anchor.clientWidth,
        };
        // 度量未变不触发重渲染（ResizeObserver/滚动连发时省一轮）
        return prev.scrollTop === next.scrollTop &&
          prev.viewportH === next.viewportH &&
          prev.anchorTop === next.anchorTop &&
          prev.anchorW === next.anchorW
          ? prev
          : next;
      });
    };
    const onScroll = () => {
      if (!raf) raf = requestAnimationFrame(update);
    };
    update();
    scroller.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("resize", onScroll);
    const ro = new ResizeObserver(onScroll);
    ro.observe(scroller);
    ro.observe(anchor);
    cleanup.current = () => {
      scroller.removeEventListener("scroll", onScroll);
      window.removeEventListener("resize", onScroll);
      ro.disconnect();
      if (raf) cancelAnimationFrame(raf);
    };
  }, []);
  useEffect(() => () => cleanup.current?.(), []);
  return { anchorRef, metrics };
}

/** 实测高度缓存：key → px，未测用 estimate；新测量触发重渲染校正窗口。 */
export function useMeasuredHeights(estimate: number) {
  const heights = useRef(new Map<string, number>());
  const [, setVersion] = useState(0);
  const pending = useRef(false);
  const measure = (key: string) => (el: HTMLElement | null) => {
    if (!el) return;
    const h = el.getBoundingClientRect().height;
    if (h > 0 && Math.abs((heights.current.get(key) ?? estimate) - h) > 1) {
      heights.current.set(key, h);
      if (!pending.current) {
        pending.current = true;
        requestAnimationFrame(() => {
          pending.current = false;
          setVersion((v) => v + 1);
        });
      }
    }
  };
  const heightOf = (key: string) => heights.current.get(key) ?? estimate;
  return { measure, heightOf };
}

/**
 * 变高列表窗口：keys 顺序即渲染顺序，offset 为视口顶部在列表内的偏移
 * （scrollTop - anchorTop），返回 [start, end) 与顶部占位高度。
 */
export function measuredWindow(
  keys: string[],
  heightOf: (key: string) => number,
  offset: number,
  viewportH: number,
  overscanPx = 600,
): { start: number; end: number; topPad: number; bottomPad: number; total: number } {
  const prefix = new Float64Array(keys.length + 1);
  for (let i = 0; i < keys.length; i++) {
    prefix[i + 1] = prefix[i] + heightOf(keys[i]);
  }
  const total = prefix[keys.length];
  const lo = Math.max(0, offset - overscanPx);
  const hi = offset + viewportH + overscanPx;
  // 二分找首个 prefix[i+1] > lo 的 i
  let a = 0;
  let b = keys.length;
  while (a < b) {
    const mid = (a + b) >> 1;
    if (prefix[mid + 1] <= lo) a = mid + 1;
    else b = mid;
  }
  const start = a;
  a = start;
  b = keys.length;
  while (a < b) {
    const mid = (a + b) >> 1;
    if (prefix[mid] < hi) a = mid + 1;
    else b = mid;
  }
  const end = a;
  return {
    start,
    end,
    topPad: prefix[start],
    bottomPad: total - prefix[end],
    total,
  };
}
