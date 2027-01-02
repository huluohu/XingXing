import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useFixedWindow } from "./virtual";
import { ChevronRight, Database, FileText, Lock, MoreHorizontal, PenLine, Plus, Sparkles, Trash2 } from "lucide-react";
import type { PageMeta } from "@migu/core";

export interface TreeNode {
  page: PageMeta;
  children: TreeNode[];
}

export function buildTree(pages: PageMeta[]): TreeNode[] {
  const alive = pages.filter((p) => p.deletedAt === null && p.kind !== "row");
  const aliveIds = new Set(alive.map((p) => p.id));
  const byParent = new Map<string | null, PageMeta[]>();
  for (const p of alive) {
    const key = p.parentId && aliveIds.has(p.parentId) ? p.parentId : null;
    const list = byParent.get(key) ?? [];
    list.push(p);
    byParent.set(key, list);
  }
  const build = (parentId: string | null): TreeNode[] =>
    (byParent.get(parentId) ?? [])
      .sort((a, b) => a.sortOrder - b.sortOrder || a.createdAt - b.createdAt)
      .map((page) => ({ page, children: build(page.id) }));
  return build(null);
}

type DropPos = "before" | "inside" | "after";

interface Props {
  nodes: TreeNode[];
  selectedId: string | null;
  filter: string;
  onSelect: (id: string) => void;
  onCreateChild: (parentId: string) => void;
  onRename: (id: string, title: string) => void;
  onDeleteRequest: (page: PageMeta) => void;
  onMove: (dragId: string, targetId: string, pos: DropPos) => void;
}

export default function PageTree(props: Props) {
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [menu, setMenu] = useState<{
    page: PageMeta;
    x: number;
    y: number;
    trigger: HTMLElement | null;
  } | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const closeMenu = (restoreFocus = false) => {
    setMenu((m) => {
      if (restoreFocus) m?.trigger?.focus();
      return null;
    });
  };
  const [dropHint, setDropHint] = useState<{ id: string; pos: DropPos } | null>(null);
  const dragId = useRef<string | null>(null);

  useEffect(() => {
    const close = () => setMenu(null);
    window.addEventListener("click", close);
    return () => window.removeEventListener("click", close);
  }, []);

  /* 菜单键盘：打开移焦首项，↑↓/Home/End 移焦，Esc 关并回焦触发钮，
     Tab 穿出即关（不拦截焦点去向）。菜单经 Portal 挂 body，
     不再被 .page-tree 的 mask/overflow 裁掉。 */
  useEffect(() => {
    if (!menu) return;
    menuRef.current
      ?.querySelector<HTMLElement>("[role='menuitem']")
      ?.focus();
    const items = () =>
      [...(menuRef.current?.querySelectorAll<HTMLElement>("[role='menuitem']") ?? [])];
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        closeMenu(true);
      } else if (e.key === "Tab") {
        closeMenu();
      } else if (["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) {
        e.preventDefault();
        const list = items();
        if (!list.length) return;
        const i = list.indexOf(document.activeElement as HTMLElement);
        const next =
          e.key === "Home" ? 0
          : e.key === "End" ? list.length - 1
          : e.key === "ArrowDown" ? (i + 1) % list.length
          : (i - 1 + list.length) % list.length;
        list[next].focus();
      }
    };
    const onScroll = () => closeMenu();
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("resize", onScroll);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("resize", onScroll);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [menu]);

  const toggle = (id: string) =>
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  // 扁平化可见行 + 虚拟窗口：万页展开也只渲染视口内约 40 行，
  // DOM 从 42.9 万节点降到视口量级，滚动不再被整树重排拖垮。
  const ROW_H = 30;
  const flat = useMemo(() => {
    const out: { node: TreeNode; depth: number }[] = [];
    const walk = (nodes: TreeNode[], depth: number) => {
      for (const node of nodes) {
        out.push({ node, depth });
        if (expanded.has(node.page.id) || props.filter !== "") {
          walk(node.children, depth + 1);
        }
      }
    };
    walk(props.nodes, 0);
    return out;
  }, [props.nodes, props.filter, expanded]);
  const win = useFixedWindow(flat.length, ROW_H);

  // 选中页变化时滚入视口（搜索/双链跳转落点可见）
  const selectedIndex = props.selectedId
    ? flat.findIndex((r) => r.node.page.id === props.selectedId)
    : -1;
  const lastSelected = useRef<string | null>(null);
  useEffect(() => {
    if (props.selectedId && props.selectedId !== lastSelected.current) {
      lastSelected.current = props.selectedId;
      if (selectedIndex >= 0) win.scrollToIndex(selectedIndex);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.selectedId, selectedIndex]);

  const renderRow = (node: TreeNode, depth: number): React.ReactNode => {
    const { page, children } = node;
    const isOpen = expanded.has(page.id) || props.filter !== "";
    const hint = dropHint?.id === page.id ? dropHint.pos : null;
    return (
        <div
          key={page.id}
          className={
            "tree-row" +
            (children.length > 0 ? " has-children" : "") +
            (props.selectedId === page.id ? " selected" : "") +
            (hint ? ` drop-${hint}` : "")
          }
          style={{ paddingLeft: 4 + depth * 14 }}
          data-page-id={page.id}
          tabIndex={0}
          onKeyDown={(e) => {
            if (e.key === "Enter" && renamingId !== page.id) props.onSelect(page.id);
          }}
          draggable={renamingId !== page.id}
          onDragStart={(e) => {
            dragId.current = page.id;
            e.dataTransfer.effectAllowed = "move";
            e.dataTransfer.setData("text/plain", page.id);
          }}
          onDragEnd={() => {
            dragId.current = null;
            setDropHint(null);
          }}
          onDragOver={(e) => {
            if (!dragId.current || dragId.current === page.id) return;
            e.preventDefault();
            const rect = (e.currentTarget as HTMLDivElement).getBoundingClientRect();
            const ratio = (e.clientY - rect.top) / rect.height;
            const pos: DropPos = ratio < 0.3 ? "before" : ratio > 0.7 ? "after" : "inside";
            setDropHint({ id: page.id, pos });
          }}
          onDragLeave={() => setDropHint((h) => (h?.id === page.id ? null : h))}
          onDrop={(e) => {
            e.preventDefault();
            const id = dragId.current;
            if (id && id !== page.id && dropHint?.id === page.id) {
              props.onMove(id, page.id, dropHint.pos);
              if (dropHint.pos === "inside") {
                setExpanded((prev) => new Set(prev).add(page.id));
              }
            }
            dragId.current = null;
            setDropHint(null);
          }}
          onClick={() => props.onSelect(page.id)}
          onDoubleClick={() => setRenamingId(page.id)}
          onContextMenu={(e) => {
            e.preventDefault();
            setMenu({ page, x: e.clientX, y: e.clientY, trigger: e.currentTarget as HTMLElement });
          }}
        >
          {/* 展开三角常驻独立槽（Notion/wolai 实物）：叶节点留空槽，图标列恒对齐 */}
          <span className="tree-chevron-slot">
            {children.length > 0 && (
              <button
                className={"tree-chevron" + (isOpen ? " open" : "")}
                aria-label={isOpen ? "折叠" : "展开"}
                tabIndex={-1}
                onClick={(e) => {
                  e.stopPropagation();
                  toggle(page.id);
                }}
              >
                <ChevronRight size={13} strokeWidth={2} />
              </button>
            )}
          </span>
          <span className="tree-icon-slot">
            <span className="tree-page-icon">
              {page.icon ?? (page.kind === "database" ? <Database size={16} strokeWidth={1.7} /> : page.kind === "skill" ? <Sparkles size={16} strokeWidth={1.7} /> : <FileText size={16} strokeWidth={1.7} />)}
            </span>
          </span>
          {renamingId === page.id ? (
            <RenameInput
              initial={page.title}
              onDone={(title) => {
                setRenamingId(null);
                if (title !== page.title) props.onRename(page.id, title);
              }}
            />
          ) : (
            <>
              <span className={"tree-title" + (page.title ? "" : " untitled")}>
                {page.title || "无标题"}
              </span>
              {page.visibility && page.visibility !== "workspace" && (
                <Lock size={12} className="tree-lock" />
              )}
            </>
          )}
          <span className="tree-actions">
            <button
              aria-label="新建子页面"
              title="新建子页面"
              onClick={(e) => {
                e.stopPropagation();
                setExpanded((prev) => new Set(prev).add(page.id));
                props.onCreateChild(page.id);
              }}
            >
              <Plus size={15} strokeWidth={1.8} />
            </button>
            <button
              aria-label="更多操作"
              title="更多操作"
              onClick={(e) => {
                e.stopPropagation();
                const rect = (e.currentTarget as HTMLButtonElement).getBoundingClientRect();
                setMenu({ page, x: rect.left, y: rect.bottom + 4, trigger: e.currentTarget as HTMLElement });
              }}
            >
              <MoreHorizontal size={15} strokeWidth={1.8} />
            </button>
          </span>
        </div>
    );
  };

  return (
    <div
      className="page-tree"
      data-testid="page-tree"
      data-total-rows={flat.length}
      ref={win.ref}
      onScroll={(e) => {
        e.currentTarget.classList.toggle(
          "scrolled",
          e.currentTarget.scrollTop > 2,
        );
        if (menu) closeMenu();
        win.onScroll();
      }}
    >
      {props.nodes.length === 0 ? (
        <div className="tree-empty">
          {props.filter ? "没有匹配的页面" : "还没有页面，点下方新建页面"}
        </div>
      ) : (
        <div
          className="tree-virtual"
          style={{ height: win.totalHeight, position: "relative" }}
        >
          <div
            style={{
              transform: `translateY(${win.offsetY}px)`,
              position: "absolute",
              top: 0,
              left: 0,
              right: 0,
            }}
          >
            {flat
              .slice(win.start, win.end)
              .map(({ node, depth }) => renderRow(node, depth))}
          </div>
        </div>
      )}
      {menu &&
        createPortal(
          <div
            ref={menuRef}
            className="context-menu"
            role="menu"
            aria-label="页面操作"
            style={{
              left: Math.max(8, Math.min(menu.x, window.innerWidth - 208)),
              top: Math.max(8, Math.min(menu.y, window.innerHeight - 148)),
            }}
            onClick={(e) => e.stopPropagation()}
          >
            <button
              role="menuitem"
              onClick={() => {
                closeMenu();
                props.onCreateChild(menu.page.id);
              }}
            >
              <Plus size={16} strokeWidth={1.8} /> 新建子页面
            </button>
            <button
              role="menuitem"
              onClick={() => {
                closeMenu();
                setRenamingId(menu.page.id);
              }}
            >
              <PenLine size={16} strokeWidth={1.8} /> 重命名
            </button>
            <div className="menu-sep" />
            <button
              role="menuitem"
              className="danger"
              onClick={() => {
                closeMenu();
                props.onDeleteRequest(menu.page);
              }}
            >
              <Trash2 size={16} strokeWidth={1.8} /> 删除
            </button>
          </div>,
          document.body,
        )}
    </div>
  );
}

function RenameInput({
  initial,
  onDone,
}: {
  initial: string;
  onDone: (title: string) => void;
}) {
  const [value, setValue] = useState(initial);
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    ref.current?.focus();
    ref.current?.select();
  }, []);
  return (
    <input
      ref={ref}
      className="tree-rename"
      aria-label="页面名称"
      value={value}
      onChange={(e) => setValue(e.target.value)}
      onClick={(e) => e.stopPropagation()}
      onBlur={() => onDone(value.trim())}
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing) return;
        if (e.key === "Enter") (e.target as HTMLInputElement).blur();
        if (e.key === "Escape") onDone(initial);
      }}
    />
  );
}
