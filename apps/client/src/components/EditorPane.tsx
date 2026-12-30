import { useEffect, useRef } from "react";
import {
  SuggestionMenuController,
  getDefaultReactSlashMenuItems,
  useCreateBlockNote,
} from "@blocknote/react";
import { BlockNoteView } from "@blocknote/mantine";
import { filterSuggestionItems } from "@blocknote/core";
import { zh } from "@blocknote/core/locales";
import type { PartialBlock } from "@blocknote/core";
import "@blocknote/mantine/style.css";

interface Props {
  pageId: string;
  /** 深色主题时 BlockNote 切 dark（菜单/工具栏/块底色随之）；暖纸/护眼走 light + CSS 变量。 */
  dark?: boolean;
  /** BlockNote 文档 JSON；null 表示新页面。 */
  initialContent: unknown;
  onChange: (content: unknown) => void;
  /** 供大纲面板读取标题块。 */
  onHeadings: (headings: { id: string; level: number; text: string }[]) => void;
}

/* 斜杠菜单分组（Notion 式）：BlockNote zh 字典的「标题/副标题/基本块/基础/
   基础区块/高级功能/其他」语义重叠，按块的用途重新归类并定序。 */
const SLASH_GROUPS: { group: string; titles: string[] }[] = [
  {
    group: "基本块",
    titles: [
      "段落",
      "一级标题",
      "二级标题",
      "三级标题",
      "无序列表",
      "有序列表",
      "检查清单",
      "可折叠列表",
      "引用",
      "分隔线",
      "四级标题",
      "五级标题",
      "六级标题",
      "可折叠一级标题",
      "可折叠二级标题",
      "可折叠三级标题",
    ],
  },
  { group: "媒体", titles: ["图片", "视频", "音频", "文件"] },
  { group: "数据库", titles: ["表格"] },
  { group: "高级块", titles: ["代码块", "分页符", "表情符号"] },
];
const SLASH_GROUP_OF = new Map<string, { group: string; order: number }>();
SLASH_GROUPS.forEach(({ group, titles }, gi) =>
  titles.forEach((title, ti) =>
    SLASH_GROUP_OF.set(title, { group, order: gi * 100 + ti }),
  ),
);

/**
 * BlockNote 编辑器。key=pageId 由父组件保证切页重建实例，
 * initialContent 只在挂载时读一次。
 */
export default function EditorPane({ initialContent, onChange, onHeadings, dark }: Props) {
  const editor = useCreateBlockNote({
    dictionary: zh,
    initialContent:
      Array.isArray(initialContent) && initialContent.length > 0
        ? (initialContent as PartialBlock[])
        : undefined,
  });
  const first = useRef(true);
  const wrapRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    // 挂载后先报一次大纲（不触发保存）
    emitHeadings();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /* 斜杠菜单高亮统一：BlockNote 默认只有键盘选中态，鼠标 hover 只是 CSS
     底色，会出现双高亮/双快捷键胶囊。hover 时把键盘选中同步到该行，
     全菜单永远只有一个高亮源。 */
  useEffect(() => {
    const wrap = wrapRef.current;
    if (!wrap) return;
    let syncing = false;
    const onMouseOver = (e: MouseEvent) => {
      if (syncing) return;
      const item = (e.target as HTMLElement).closest?.(
        ".bn-suggestion-menu-item",
      ) as HTMLElement | null;
      if (!item || !wrap.contains(item)) return;
      const menu = item.closest(".bn-suggestion-menu");
      if (!menu) return;
      const items = [...menu.querySelectorAll(".bn-suggestion-menu-item")];
      const hovered = items.indexOf(item);
      const selected = items.findIndex(
        (el) => el.getAttribute("aria-selected") === "true",
      );
      if (hovered < 0 || selected < 0 || hovered === selected) return;
      const editable = wrap.querySelector<HTMLElement>(
        "[contenteditable='true']",
      );
      if (!editable) return;
      syncing = true;
      /* 逐格移动并复查：连发方向键会被 React 批处理吞掉一部分 */
      let tries = 0;
      const step = () => {
        const now = [...menu.querySelectorAll(".bn-suggestion-menu-item")];
        const cur = now.findIndex(
          (el) => el.getAttribute("aria-selected") === "true",
        );
        if (cur === hovered || cur < 0 || ++tries > 24) {
          syncing = false;
          return;
        }
        editable.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: hovered > cur ? "ArrowDown" : "ArrowUp",
            bubbles: true,
            cancelable: true,
          }),
        );
        window.setTimeout(step, 30);
      };
      step();
    };
    wrap.addEventListener("mouseover", onMouseOver);
    return () => wrap.removeEventListener("mouseover", onMouseOver);
  }, []);

  /* 代码块右上语言标 + 复制按钮（Notion 式）：BlockNote 原生不带。
     浮层挂在编辑器外层容器（不进 ProseMirror 管理的 DOM，避免被清理互搏），
     按块坐标定位，文档变更/窗口缩放时重排。 */
  useEffect(() => {
    const wrap = wrapRef.current;
    if (!wrap) return;
    const layer = document.createElement("div");
    layer.className = "code-overlays";
    wrap.appendChild(layer);
    let raf = 0;
    const layout = () => {
      raf = 0;
      const infos = new Map<string, { language: string; text: string }>();
      const walk = (blocks: typeof editor.document) => {
        for (const b of blocks) {
          if (b.type === "codeBlock") {
            infos.set(b.id, {
              language: (b.props as { language?: string })?.language ?? "text",
              text:
                (b.content as { text?: string }[] | undefined)
                  ?.map((c) => c.text ?? "")
                  .join("") ?? "",
            });
          }
          if (b.children?.length) walk(b.children as typeof editor.document);
        }
      };
      walk(editor.document);
      const wrapRect = wrap.getBoundingClientRect();
      const seen = new Set<string>();
      wrap
        .querySelectorAll<HTMLElement>(
          '.bn-block-content[data-content-type="codeBlock"]',
        )
        .forEach((content) => {
          const outer = content.closest<HTMLElement>("[data-id]");
          const id = outer?.dataset.id;
          if (!id) return;
          seen.add(id);
          let overlay = layer.querySelector<HTMLElement>(
            `[data-for="${id}"]`,
          );
          if (!overlay) {
            overlay = document.createElement("div");
            overlay.className = "code-overlay";
            overlay.dataset.for = id;
            const lang = document.createElement("span");
            lang.className = "code-lang";
            const btn = document.createElement("button");
            btn.className = "code-copy";
            btn.type = "button";
            btn.textContent = "复制";
            btn.addEventListener("click", () => {
              void navigator.clipboard
                ?.writeText(infos.get(id)?.text ?? "")
                .then(() => {
                  btn.textContent = "已复制";
                  window.setTimeout(() => (btn.textContent = "复制"), 1200);
                });
            });
            overlay.append(lang, btn);
            layer.appendChild(overlay);
          }
          const info = infos.get(id);
          const label =
            info && info.language !== "text" ? info.language : "";
          const langEl = overlay.querySelector(".code-lang");
          if (langEl && langEl.textContent !== label) {
            langEl.textContent = label;
          }
          const r = content.getBoundingClientRect();
          overlay.style.top = `${r.top - wrapRect.top + 8}px`;
          overlay.style.right = `${wrapRect.right - r.right + 10}px`;
        });
      layer
        .querySelectorAll<HTMLElement>(".code-overlay")
        .forEach((o) => {
          if (!seen.has(o.dataset.for ?? "")) o.remove();
        });
    };
    const schedule = () => {
      if (!raf) raf = window.requestAnimationFrame(layout);
    };
    layout();
    const editorEl = wrap.querySelector(".bn-editor");
    const mo = new MutationObserver(schedule);
    if (editorEl) mo.observe(editorEl, { childList: true, subtree: true, characterData: true });
    window.addEventListener("resize", schedule);
    const onOver = (e: MouseEvent) => {
      const content = (e.target as HTMLElement).closest?.(
        '.bn-block-content[data-content-type="codeBlock"]',
      ) as HTMLElement | null;
      const id = content?.closest<HTMLElement>("[data-id]")?.dataset.id;
      layer.querySelectorAll(".code-overlay").forEach((o) => {
        o.classList.toggle(
          "show",
          (o as HTMLElement).dataset.for === id,
        );
      });
    };
    wrap.addEventListener("mouseover", onOver);
    return () => {
      mo.disconnect();
      window.removeEventListener("resize", schedule);
      wrap.removeEventListener("mouseover", onOver);
      if (raf) window.cancelAnimationFrame(raf);
      layer.remove();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const emitHeadings = () => {
    const headings: { id: string; level: number; text: string }[] = [];
    const walk = (blocks: typeof editor.document) => {
      for (const b of blocks) {
        if (b.type === "heading") {
          const text = (b.content as { text?: string }[] | undefined)
            ?.map((c) => c.text ?? "")
            .join("");
          if (text) {
            headings.push({
              id: b.id,
              level: (b.props as { level?: number })?.level ?? 1,
              text,
            });
          }
        }
        if (b.children?.length) walk(b.children as typeof editor.document);
      }
    };
    walk(editor.document);
    onHeadings(headings);
  };

  return (
    <div data-testid="editor" ref={wrapRef}>
      <BlockNoteView
        editor={editor}
        theme={dark ? "dark" : "light"}
        slashMenu={false}
        onChange={() => {
          if (first.current) {
            first.current = false;
          }
          onChange(editor.document);
          emitHeadings();
        }}
      >
        <SuggestionMenuController
          triggerCharacter="/"
          getItems={async (query) =>
            filterSuggestionItems(
              getDefaultReactSlashMenuItems(editor)
                .map((item) => {
                  const mapped = SLASH_GROUP_OF.get(item.title);
                  return mapped ? { ...item, group: mapped.group } : item;
                })
                .sort(
                  (a, b) =>
                    (SLASH_GROUP_OF.get(a.title)?.order ?? 999) -
                    (SLASH_GROUP_OF.get(b.title)?.order ?? 999),
                ),
              query,
            )
          }
        />
      </BlockNoteView>
    </div>
  );
}
