import { useEffect, useRef, useState } from "react";
import {
  FormattingToolbar,
  FormattingToolbarController,
  SuggestionMenuController,
  getDefaultReactSlashMenuItems,
  getFormattingToolbarItems,
  useCreateBlockNote,
} from "@blocknote/react";
import { BlockNoteView } from "@blocknote/mantine";
import { MantineProvider } from "@mantine/core";
import "@mantine/core/styles.css";
import { filterSuggestionItems } from "@blocknote/core";
import { FileText, Sigma, Sparkles } from "lucide-react";
import { MATH_SLASH, MERMAID_SLASH, renderMath } from "./MathMermaidBlocks";
import {
  PageLinkContext,
  editorSchema,
  type LinkablePage,
} from "./editorSchema";
import { zh } from "@blocknote/core/locales";
import type { PartialBlock } from "@blocknote/core";
import { blocksToYXmlFragment, withCollaboration } from "@blocknote/core/yjs";
import type { ServerSession } from "../storage/api";
import {
  openPageCollab,
  type PageCollab,
  type PresenceUser,
} from "../sync/collab";
import "@blocknote/mantine/style.css";
import { useAiConfig } from "../ai/config";
import type { AiActionId } from "../ai/client";
import {
  AiAssistPanel,
  AiToolbarButton,
  type AiAnchor,
  type AiSession,
} from "./AiAssist";

interface Props {
  pageId: string;
  /** 全部页面（含已删除，双链渲染查状态用）。 */
  pages: LinkablePage[];
  onNavigate: (pageId: string) => void;
  /** 深色主题时 BlockNote 切 dark（菜单/工具栏/块底色随之）；暖纸/护眼走 light + CSS 变量。 */
  dark?: boolean;
  /** BlockNote 文档 JSON；null 表示新页面。 */
  initialContent: unknown;
  onChange: (content: unknown) => void;
  /** 供大纲面板读取标题块。 */
  onHeadings: (headings: { id: string; level: number; text: string }[]) => void;
  /** 联机协作（M2b）：有值时文档走 Y.Doc + Hocuspocus，离线本地持久化。 */
  collab?: {
    session: ServerSession;
    claimSeed: (pageId: string) => Promise<boolean>;
    onPresence: (users: PresenceUser[]) => void;
    onStatus: (status: "connected" | "disconnected" | "connecting") => void;
  } | null;
  /** 图片/文件上传：联机走服务端附件接口；单机走本地附件记录/图床，
   * 返回 attachment:<id>（正文只认附件引用，方案 §4.1）。 */
  uploadFile?: (file: File) => Promise<string>;
  /** attachment:<id> → 可显示 URL（外链/预签名/本地缓存 blob）。 */
  resolveAttachment?: (id: string) => Promise<string | null>;
  /** 外链加载失败时退本地副本。 */
  resolveAttachmentLocal?: (id: string) => Promise<string | null>;
  /** 移动端键盘工具栏拿编辑器实例（切页重建时重新回调，卸载回调 null）。 */
  onEditorReady?: (editor: MobileEditorApi | null) => void;
  /** AI 未配置引导：打开设置页 AI 页签。 */
  onOpenAiSettings?: () => void;
  /** 只读（viewer 权限）：正文不可编辑，但块评论入口保留。 */
  editable?: boolean;
  /** 块评论入口（P2b）：hover 块右侧评论钮 / 已有评论标记点击。 */
  onBlockComment?: (blockId: string, quote: string) => void;
  /** 各块未解决评论线程数（块右侧常驻标记）。 */
  blockCommentCounts?: Record<string, number>;
}

/** 移动工具栏用到的编辑器子集（避免把 BlockNote 全类型泄到 App）。 */
export interface MobileEditorApi {
  focus: () => void;
  toggleBold: () => void;
  toggleItalic: () => void;
  setBlockType: (
    type:
      | "paragraph"
      | "heading1"
      | "heading2"
      | "heading3"
      | "bulletListItem"
      | "numberedListItem"
      | "checkListItem"
      | "quote"
      | "codeBlock",
  ) => void;
  insertPageLink: (pageId: string) => void;
  insertImage: (url: string) => void;
  insertText: (text: string) => void;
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
function EditorPaneInner({
  pageId,
  pages,
  onNavigate,
  initialContent,
  onChange,
  onHeadings,
  dark,
  collab,
  uploadFile,
  resolveAttachment,
  resolveAttachmentLocal,
  onEditorReady,
  onOpenAiSettings,
  onBlockComment,
  blockCommentCounts,
  editable = true,
}: Props) {
  /* 双链菜单读最新页面列表（SuggestionMenuController 可能缓存 getItems 闭包，
     pages prop 更新后菜单仍拿旧列表——CI 实测菜单缺目标页/含当前页） */
  const pagesRef = useRef(pages);
  pagesRef.current = pages;
  const pageIdRef = useRef(pageId);
  pageIdRef.current = pageId;
  /* 协作会话随页面创建/销毁（父组件 key=pageId 保证切页重建） */
  const [session] = useState<PageCollab | null>(() =>
    collab
      ? openPageCollab(collab.session, pageId, {
          onPresence: collab.onPresence,
          onStatus: collab.onStatus,
        })
      : null,
  );
  useEffect(() => () => session?.destroy(), [session]);

  const editor = useCreateBlockNote(
    session
      ? withCollaboration({
          schema: editorSchema,
          dictionary: zh,
          uploadFile,
          collaboration: {
            fragment: session.doc.getXmlFragment("prosemirror"),
            user: session.user,
            provider: { awareness: session.provider.awareness ?? undefined },
            showCursorLabels: "always",
          },
        })
      : {
          schema: editorSchema,
          dictionary: zh,
          uploadFile,
          initialContent:
            Array.isArray(initialContent) && initialContent.length > 0
              ? (initialContent as PartialBlock[])
              : undefined,
        },
  );

  /* 存量文档种子化：Y 状态为空且快照有内容时，claim 成功者把快照灌进 Y.Doc */
  useEffect(() => {
    if (!session || !collab) return;
    let cancelled = false;
    void session.synced.then(async () => {
      if (cancelled) return;
      const fragment = session.doc.getXmlFragment("prosemirror");
      const hasSnapshot =
        Array.isArray(initialContent) && initialContent.length > 0;
      if (fragment.length === 0 && hasSnapshot) {
        if (await collab.claimSeed(pageId)) {
          if (!cancelled && fragment.length === 0) {
            blocksToYXmlFragment(
              editor,
              initialContent as never,
              fragment,
            );
          }
        }
      }
      emitHeadings();
    });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session]);

  /* 版本恢复（联机）：replaceBlocks 是 CRDT 操作，会同步到其他端 */
  useEffect(() => {
    const onRestore = (e: Event) => {
      const detail = (e as CustomEvent).detail as {
        pageId: string;
        content: unknown;
      };
      if (detail.pageId !== pageId || !Array.isArray(detail.content)) return;
      editor.replaceBlocks(
        editor.document,
        detail.content as PartialBlock[],
      );
    };
    window.addEventListener("xx-restore-doc", onRestore);
    return () => window.removeEventListener("xx-restore-doc", onRestore);
  }, [editor, pageId]);
  const first = useRef(true);
  /* updateBlock 只改 props 时 BlockNoteView onChange 不触发（实测语言切换不落库），
     显式通知父级保存；公式/Mermaid 块经自定义事件走同一路。 */
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  useEffect(() => {
    const notify = () => window.setTimeout(() => onChangeRef.current(editor.document), 80);
    window.addEventListener("xx-doc-changed", notify);
    return () => window.removeEventListener("xx-doc-changed", notify);
  }, [editor]);
  const wrapRef = useRef<HTMLDivElement>(null);

  /* 移动工具栏 API：包一层 BlockNote 调用，组合输入中不执行（防 IME 误触） */
  useEffect(() => {
    if (!onEditorReady) return;
    const composing = () =>
      wrapRef.current?.querySelector("[contenteditable='true']")?.getAttribute(
        "data-xx-composing",
      ) === "1";
    const api: MobileEditorApi = {
      focus: () => editor.focus(),
      toggleBold: () => {
        if (!composing()) editor.toggleStyles({ bold: true });
      },
      toggleItalic: () => {
        if (!composing()) editor.toggleStyles({ italic: true });
      },
      setBlockType: (type) => {
        if (composing()) return;
        const block = editor.getTextCursorPosition().block;
        if (type.startsWith("heading")) {
          editor.updateBlock(block, {
            type: "heading",
            props: { level: Number(type.slice(-1)) as 1 | 2 | 3 },
          } as never);
        } else {
          editor.updateBlock(block, { type } as never);
        }
        editor.focus();
      },
      insertPageLink: (pageId) => {
        editor.insertInlineContent([
          { type: "pageLink", props: { pageId } },
          " ",
        ] as never);
        editor.focus();
      },
      insertImage: (url) => {
        const block = editor.getTextCursorPosition().block;
        editor.insertBlocks(
          [{ type: "image", props: { url } } as never],
          block,
          "after",
        );
        editor.focus();
      },
      insertText: (text) => {
        if (!composing()) editor.insertInlineContent(text);
      },
    };
    onEditorReady(api);
    return () => onEditorReady(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editor]);

  /* IME 组合状态标记：工具栏/快捷键据此避让，中文输入不误触 */
  useEffect(() => {
    const wrap = wrapRef.current;
    if (!wrap) return;
    const editable = () =>
      wrap.querySelector<HTMLElement>("[contenteditable='true']");
    const onStart = () => editable()?.setAttribute("data-xx-composing", "1");
    const onEnd = () => editable()?.removeAttribute("data-xx-composing");
    wrap.addEventListener("compositionstart", onStart);
    wrap.addEventListener("compositionend", onEnd);
    return () => {
      wrap.removeEventListener("compositionstart", onStart);
      wrap.removeEventListener("compositionend", onEnd);
    };
  }, []);

  /* 附件引用渲染（图床二期）：正文存 attachment:<id>，DOM 里换成
     外链/预签名/本地缓存 URL；文档模型不变，换图床不改文。
     BlockNote 重渲染会把 src 写回 attachment:，MutationObserver 持续纠正；
     图片加载失败（外链防盗链/失效）退本地副本。 */
  const resolveRef = useRef(resolveAttachment);
  resolveRef.current = resolveAttachment;
  const resolveLocalRef = useRef(resolveAttachmentLocal);
  resolveLocalRef.current = resolveAttachmentLocal;
  useEffect(() => {
    const wrap = wrapRef.current;
    if (!wrap || !resolveRef.current) return;
    let cancelled = false;
    const cache = new Map<string, Promise<string | null>>();
    const resolve = (id: string) => {
      let hit = cache.get(id);
      if (!hit) {
        hit = resolveRef.current!(id).catch(() => null);
        cache.set(id, hit);
      }
      return hit;
    };
    const apply = (el: HTMLElement, attr: "src" | "href") => {
      const raw = el.getAttribute(attr);
      if (!raw?.startsWith("attachment:")) return;
      const id = raw.slice("attachment:".length);
      if (!/^[0-9a-fA-F-]{36,64}$/.test(id)) return;
      if (el.dataset.xxAttPending === id) return;
      el.dataset.xxAttPending = id;
      el.dataset.xxAtt = id;
      void resolve(id).then((url) => {
        delete el.dataset.xxAttPending;
        if (cancelled || !url || !el.isConnected) return;
        if (el.getAttribute(attr)?.startsWith("attachment:")) {
          el.setAttribute(attr, url);
        }
      });
      if (el instanceof HTMLImageElement && !el.dataset.xxAttFallback) {
        el.dataset.xxAttFallback = "1";
        el.addEventListener("error", () => {
          const attId = el.dataset.xxAtt;
          // attachment: 占位 src 本身会触发 error，那不是外链失败
          if (!/^https?:\/\//.test(el.getAttribute("src") ?? "")) return;
          if (!attId || el.dataset.xxAttLocalTried) return;
          el.dataset.xxAttLocalTried = "1";
          void resolveLocalRef.current?.(attId).then((url) => {
            if (url && el.isConnected) el.setAttribute("src", url);
          });
        });
      }
    };
    const scan = () => {
      wrap
        .querySelectorAll<HTMLElement>(
          'img[src^="attachment:"], video[src^="attachment:"], audio[src^="attachment:"]',
        )
        .forEach((el) => apply(el, "src"));
      wrap
        .querySelectorAll<HTMLElement>('a[href^="attachment:"]')
        .forEach((el) => apply(el, "href"));
    };
    scan();
    const observer = new MutationObserver(scan);
    observer.observe(wrap, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["src", "href"],
    });
    return () => {
      cancelled = true;
      observer.disconnect();
    };
  }, [pageId]);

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

  /* 代码块增强（P3a）：语言选择 + 复制 + 行号开关 + 语法高亮。
     高亮层与控件层都挂编辑器外层容器（不进 ProseMirror DOM）：
     高亮 <pre> 垫在透明文字下（同字体度量），highlight.js 懒加载分包，
     页面无代码块时不加载。行号偏好存 localStorage 全局生效。 */
  useEffect(() => {
    const wrap = wrapRef.current;
    if (!wrap) return;
    const hlLayer = document.createElement("div");
    hlLayer.className = "code-hl-layer";
    const layer = document.createElement("div");
    layer.className = "code-overlays";
    wrap.append(hlLayer, layer);
    const LANGS = [
      "text", "javascript", "typescript", "python", "java", "c", "cpp",
      "csharp", "go", "rust", "sql", "bash", "json", "yaml", "html",
      "css", "markdown", "php", "ruby", "swift", "kotlin",
    ];
    let lineNumbers = localStorage.getItem("xx-code-line-numbers") === "1";
    type Hljs = {
      highlight: (code: string, opts: { language: string }) => { value: string };
      getLanguage: (name: string) => unknown;
    };
    let hljs: Hljs | null = null;
    let hlLoading = false;
    const hlCache = new Map<string, string>();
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
      if (infos.size > 0 && !hljs && !hlLoading) {
        hlLoading = true;
        void import("highlight.js/lib/common").then((mod) => {
          hljs = mod.default as unknown as Hljs;
          schedule();
        });
      }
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
          const info = infos.get(id);
          const language = info?.language ?? "text";
          const text = info?.text ?? "";
          /* ---- 高亮层 ---- */
          let hl = hlLayer.querySelector<HTMLElement>(`[data-hl="${id}"]`);
          if (!hl) {
            hl = document.createElement("div");
            hl.className = "code-hl";
            hl.dataset.hl = id;
            hl.innerHTML =
              '<pre class="code-gutter" aria-hidden="true"></pre>' +
              '<pre class="code-hl-pre" aria-hidden="true"><code></code></pre>';
            hlLayer.appendChild(hl);
          }
          const r = content.getBoundingClientRect();
          hl.style.top = `${r.top - wrapRect.top}px`;
          hl.style.left = `${r.left - wrapRect.left}px`;
          hl.style.width = `${r.width}px`;
          hl.style.height = `${r.height}px`;
          const canHl = Boolean(hljs && language !== "text" && hljs.getLanguage(language));
          hl.classList.toggle("ln-on", lineNumbers);
          const gutter = hl.querySelector(".code-gutter") as HTMLElement;
          const codeEl = hl.querySelector(".code-hl-pre code") as HTMLElement;
          const hlPre = hl.querySelector(".code-hl-pre") as HTMLElement;
          if (lineNumbers) {
            const n = text.split("\n").length;
            const nums = Array.from({ length: n }, (_, i) => i + 1).join("\n");
            if (gutter.textContent !== nums) gutter.textContent = nums;
          }
          if (canHl && hljs) {
            const cacheKey = `${language}\n${text}`;
            let html = hlCache.get(cacheKey);
            if (html === undefined) {
              try {
                html = hljs.highlight(text, { language }).value;
              } catch {
                html = text.replace(/&/g, "&amp;").replace(/</g, "&lt;");
              }
              if (hlCache.size > 200) hlCache.clear();
              hlCache.set(cacheKey, html);
            }
            if (codeEl.dataset.src !== cacheKey) {
              codeEl.dataset.src = cacheKey;
              codeEl.innerHTML = html + "\n";
            }
          } else {
            // 无高亮（纯文本/未加载）也垫一层原文：编辑器文字透明靠高亮层显形，
            // CSS 用 :has(.code-hl) 统一驱动，不往 ProseMirror 节点上加 class（会被抹）
            const plainKey = `plain\n${text}`;
            if (codeEl.dataset.src !== plainKey) {
              codeEl.dataset.src = plainKey;
              codeEl.textContent = text + "\n";
            }
          }
          hlPre.scrollLeft = content.scrollLeft;
          gutter.scrollTop = content.scrollTop;
          if (!content.dataset.xxScrollBound) {
            content.dataset.xxScrollBound = "1";
            content.addEventListener("scroll", schedule, { passive: true });
          }
          /* ---- 控件层：语言选择 / 行号 / 复制 ---- */
          let overlay = layer.querySelector<HTMLElement>(`[data-for="${id}"]`);
          if (!overlay) {
            overlay = document.createElement("div");
            overlay.className = "code-overlay";
            overlay.dataset.for = id;
            const select = document.createElement("select");
            select.className = "code-lang-select";
            select.setAttribute("aria-label", "代码语言");
            for (const lang of LANGS) {
              const opt = document.createElement("option");
              opt.value = lang;
              opt.textContent = lang === "text" ? "纯文本" : lang;
              select.appendChild(opt);
            }
            select.addEventListener("change", () => {
              const block = editor.getBlock(id);
              if (block) {
                editor.updateBlock(block, {
                  props: { language: select.value },
                } as never);
                editor.focus();
                window.setTimeout(() => onChangeRef.current(editor.document), 80);
              }
            });
            const lnBtn = document.createElement("button");
            lnBtn.className = "code-copy code-ln-btn";
            lnBtn.type = "button";
            lnBtn.textContent = "行号";
            lnBtn.title = "显示/隐藏行号";
            lnBtn.addEventListener("click", () => {
              lineNumbers = !lineNumbers;
              localStorage.setItem("xx-code-line-numbers", lineNumbers ? "1" : "0");
              schedule();
            });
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
            overlay.append(select, lnBtn, btn);
            layer.appendChild(overlay);
          }
          const select = overlay.querySelector(
            ".code-lang-select",
          ) as HTMLSelectElement;
          if (document.activeElement !== select && select.value !== language) {
            select.value = LANGS.includes(language) ? language : "text";
          }
          overlay.style.top = `${r.top - wrapRect.top + 8}px`;
          overlay.style.right = `${wrapRect.right - r.right + 10}px`;
        });
      layer
        .querySelectorAll<HTMLElement>(".code-overlay")
        .forEach((o) => {
          if (!seen.has(o.dataset.for ?? "")) o.remove();
        });
      hlLayer
        .querySelectorAll<HTMLElement>(".code-hl")
        .forEach((o) => {
          if (!seen.has(o.dataset.hl ?? "")) o.remove();
        });
    };
    const schedule = () => {
      if (!raf) raf = window.requestAnimationFrame(layout);
    };
    layout();
    const editorEl = wrap.querySelector(".bn-editor");
    const mo = new MutationObserver(schedule);
    if (editorEl) mo.observe(editorEl, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ["class"] });
    window.addEventListener("resize", schedule);
    const onOver = (e: MouseEvent) => {
      const content = (e.target as HTMLElement).closest?.(
        '.bn-block-content[data-content-type="codeBlock"]',
      ) as HTMLElement | null;
      const id = content?.closest<HTMLElement>("[data-id]")?.dataset.id;
      layer.querySelectorAll(".code-overlay").forEach((o) => {
        o.classList.toggle("show", (o as HTMLElement).dataset.for === id);
      });
    };
    wrap.addEventListener("mouseover", onOver);
    return () => {
      mo.disconnect();
      window.removeEventListener("resize", schedule);
      wrap.removeEventListener("mouseover", onOver);
      if (raf) window.cancelAnimationFrame(raf);
      hlLayer.remove();
      layer.remove();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /* 块评论（P2b）：hover 块右侧浮出评论钮；已有未解决评论的块常驻计数标记。
     自绘 overlay（同代码块浮层路线），不改 BlockNote side menu 结构，
     锚定 blockId；点击回调 App 打开评论面板并带引用片段。 */
  const blockCommentRef = useRef(onBlockComment);
  blockCommentRef.current = onBlockComment;
  const blockCountsRef = useRef(blockCommentCounts ?? {});
  blockCountsRef.current = blockCommentCounts ?? {};
  useEffect(() => {
    const wrap = wrapRef.current;
    if (!wrap || !blockCommentRef.current) return;
    const layer = document.createElement("div");
    layer.className = "block-comment-layer";
    wrap.appendChild(layer);
    const hoverBtn = document.createElement("button");
    hoverBtn.type = "button";
    hoverBtn.className = "block-comment-btn";
    hoverBtn.title = "评论这一块";
    hoverBtn.setAttribute("aria-label", "评论这一块");
    hoverBtn.innerHTML =
      '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>';
    layer.appendChild(hoverBtn);
    let hoverBlockId: string | null = null;
    const blockText = (id: string): string => {
      const find = (blocks: typeof editor.document): string | null => {
        for (const b of blocks) {
          if (b.id === id) {
            const text = (b.content as { text?: string }[] | undefined)
              ?.map((c) => c.text ?? "")
              .join("") ?? "";
            return text;
          }
          if (b.children?.length) {
            const hit = find(b.children as typeof editor.document);
            if (hit !== null) return hit;
          }
        }
        return null;
      };
      return (find(editor.document) ?? "").slice(0, 120);
    };
    hoverBtn.addEventListener("click", () => {
      if (hoverBlockId) {
        blockCommentRef.current?.(hoverBlockId, blockText(hoverBlockId));
      }
    });
    let raf = 0;
    const layout = () => {
      raf = 0;
      const wrapRect = wrap.getBoundingClientRect();
      const counts = blockCountsRef.current;
      const seen = new Set<string>();
      wrap.querySelectorAll<HTMLElement>("[data-id]").forEach((el) => {
        const id = el.dataset.id;
        if (!id || !counts[id]) return;
        // 只标最内层块（嵌套块父容器也带 data-id 时避免重复）
        if (el.querySelector(`[data-id="${id}"]`)) return;
        seen.add(id);
        let marker = layer.querySelector<HTMLElement>(`[data-marker="${id}"]`);
        if (!marker) {
          marker = document.createElement("button");
          (marker as HTMLButtonElement).type = "button";
          marker.className = "block-comment-marker";
          marker.dataset.marker = id;
          marker.title = "查看块评论";
          marker.setAttribute("aria-label", "查看块评论");
          marker.addEventListener("click", () => {
            blockCommentRef.current?.(id, blockText(id));
          });
          layer.appendChild(marker);
        }
        marker.textContent = String(counts[id]);
        const r = el.getBoundingClientRect();
        marker.style.top = `${r.top - wrapRect.top + 2}px`;
        marker.style.right = `${Math.max(0, wrapRect.right - r.right - 2)}px`;
      });
      layer.querySelectorAll<HTMLElement>(".block-comment-marker").forEach((m) => {
        if (!seen.has(m.dataset.marker ?? "")) m.remove();
      });
      if (hoverBlockId) {
        const el = wrap.querySelector<HTMLElement>(`[data-id="${hoverBlockId}"]`);
        if (el) {
          const r = el.getBoundingClientRect();
          hoverBtn.style.top = `${r.top - wrapRect.top + 1}px`;
          hoverBtn.style.right = `${Math.max(24, wrapRect.right - r.right + 24)}px`;
        }
      }
    };
    const schedule = () => {
      if (!raf) raf = window.requestAnimationFrame(layout);
    };
    const onOver = (e: MouseEvent) => {
      const target = e.target as HTMLElement;
      if (target.closest(".block-comment-layer")) return;
      const content = target.closest?.(".bn-block-content") as HTMLElement | null;
      const id = content?.closest<HTMLElement>("[data-id]")?.dataset.id ?? null;
      hoverBlockId = id;
      hoverBtn.classList.toggle("show", Boolean(id));
      if (id) schedule();
    };
    const onLeave = () => {
      hoverBlockId = null;
      hoverBtn.classList.remove("show");
    };
    layout();
    const editorEl = wrap.querySelector(".bn-editor");
    const mo = new MutationObserver(schedule);
    if (editorEl) mo.observe(editorEl, { childList: true, subtree: true });
    wrap.addEventListener("mouseover", onOver);
    wrap.addEventListener("mouseleave", onLeave);
    window.addEventListener("resize", schedule);
    const interval = window.setInterval(schedule, 1200);
    return () => {
      mo.disconnect();
      wrap.removeEventListener("mouseover", onOver);
      wrap.removeEventListener("mouseleave", onLeave);
      window.removeEventListener("resize", schedule);
      window.clearInterval(interval);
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


  /* ---------- AI 写作辅助（阶段 A） ----------
     配置只存本机（useAiConfig 读 localStorage），总开关关后入口全隐藏；
     生成走浏览器直连用户配置的端点，结果预览后才落文，放弃不落文。 */
  const aiCfg = useAiConfig();
  const [aiSession, setAiSession] = useState<AiSession | null>(null);

  const selectionAnchor = (from: number): AiAnchor => {
    const sel = window.getSelection();
    if (sel && sel.rangeCount > 0) {
      const r = sel.getRangeAt(0).getBoundingClientRect();
      if (r.width > 0 || r.height > 0) {
        return { left: r.left, top: r.top, bottom: r.bottom };
      }
    }
    const coords = editor.prosemirrorView.coordsAtPos(from);
    return { left: coords.left, top: coords.top, bottom: coords.bottom };
  };

  const startAiSelection = (action: AiActionId) => {
    const { from, to } = editor.prosemirrorView.state.selection;
    const text = editor.getSelectedText();
    if (!text.trim() || from === to) return;
    setAiSession({
      kind: "selection",
      action,
      text,
      from,
      to,
      anchor: selectionAnchor(from),
    });
  };

  /** 行内公式：自有编辑弹窗（源码 + 实时预览），选区文字作初始 TeX。 */
  const [mathDialog, setMathDialog] = useState<string | null>(null);
  const [mathPreview, setMathPreview] = useState<{
    html: string;
    error: string | null;
  }>({ html: "", error: null });
  useEffect(() => {
    if (mathDialog === null) return;
    let cancelled = false;
    const tex = mathDialog.trim();
    if (!tex) {
      setMathPreview({ html: "", error: null });
      return;
    }
    void renderMath(tex, false).then((r) => {
      if (!cancelled) setMathPreview(r);
    });
    return () => {
      cancelled = true;
    };
  }, [mathDialog]);
  const insertInlineMath = () => {
    const selected = editor.getSelectedText().trim();
    setMathDialog(selected || "x^2 + y^2 = r^2");
  };
  const confirmInlineMath = () => {
    const tex = (mathDialog ?? "").trim();
    setMathDialog(null);
    if (!tex) return;
    editor.insertInlineContent([
      { type: "mathInline", props: { tex } },
      " ",
    ] as never);
    editor.focus();
  };

  const startAiSetup = () => {
    const { from } = editor.prosemirrorView.state.selection;
    setAiSession({ kind: "setup", anchor: selectionAnchor(from) });
  };

  const startAiSlash = () => {
    const { from, to } = editor.prosemirrorView.state.selection;
    const block = editor.getTextCursorPosition().block;
    const contextText = (
      (block.content as { text?: string }[] | undefined) ?? []
    )
      .map((c) => c.text ?? "")
      .join("");
    setAiSession({
      kind: "slash",
      from,
      to,
      contextText,
      anchor: selectionAnchor(from),
    });
  };

  /** 位置所在块的 id（插入到下方/斜杠落文定位用）。 */
  const blockIdAtPos = (pos: number): string | null => {
    const doc = editor.prosemirrorView.state.doc;
    const $pos = doc.resolve(Math.max(0, Math.min(pos, doc.content.size)));
    for (let depth = $pos.depth; depth > 0; depth--) {
      const id = $pos.node(depth).attrs?.id as string | undefined;
      if (id) return id;
    }
    return null;
  };

  const applyAiResult = (result: string, mode: "replace" | "insert") => {
    if (!aiSession || aiSession.kind === "setup") return;
    const paragraphs = result
      .split(/\n{2,}/)
      .map((t) => t.trim())
      .filter(Boolean);
    if (paragraphs.length === 0) return;
    const view = editor.prosemirrorView;
    const docSize = view.state.doc.content.size;
    const from = Math.min(aiSession.from, docSize);
    const to = Math.min(aiSession.to, docSize);

    if (mode === "replace" && aiSession.kind === "selection") {
      if (paragraphs.length === 1) {
        /* 单段结果行内替换，保留选区前后的同段文字 */
        view.dispatch(
          view.state.tr.insertText(paragraphs[0].replace(/\n/g, " "), from, to),
        );
      } else {
        const tiptap = (
          editor as unknown as {
            _tiptapEditor: {
              commands: {
                insertContentAt: (
                  range: { from: number; to: number },
                  content: unknown,
                ) => boolean;
              };
            };
          }
        )._tiptapEditor;
        tiptap.commands.insertContentAt(
          { from, to },
          paragraphs.map((t) => ({
            type: "paragraph",
            content: [{ type: "text", text: t.replace(/\n/g, " ") }],
          })),
        );
      }
      editor.focus();
      return;
    }

    /* insert：斜杠在空块则填当前块，其余插到所在块下方 */
    const anchorPos = aiSession.kind === "slash" ? from : to;
    const blockId = blockIdAtPos(anchorPos);
    const block = blockId ? editor.getBlock(blockId) : undefined;
    const blockText = (
      (block?.content as { text?: string }[] | undefined) ?? []
    )
      .map((c) => c.text ?? "")
      .join("");
    const asBlocks = (texts: string[]) =>
      texts.map((t) => ({
        type: "paragraph" as const,
        content: t.replace(/\n/g, " "),
      }));
    if (aiSession.kind === "slash" && block && blockText.trim() === "") {
      editor.updateBlock(block, {
        type: "paragraph",
        content: paragraphs[0].replace(/\n/g, " "),
      } as never);
      if (paragraphs.length > 1) {
        editor.insertBlocks(asBlocks(paragraphs.slice(1)) as never, block, "after");
      }
    } else if (block) {
      editor.insertBlocks(asBlocks(paragraphs) as never, block, "after");
    } else {
      view.dispatch(
        view.state.tr.insertText(paragraphs.join(" "), anchorPos),
      );
    }
    editor.focus();
  };

  /* [[ 与 @ 页面选择：标题过滤、键盘导航由 SuggestionMenu 提供，
     回车/点击插入 pageLink + 空格（空格让光标能继续打字）。 */
  const getPageLinkItems = async (query: string) => {
    const q = query.trim().toLowerCase();
    return pagesRef.current
      .filter((p) => p.deletedAt === null && p.id !== pageIdRef.current)
      .filter((p) => !q || (p.title || "无标题").toLowerCase().includes(q))
      .sort((a, b) => (a.title || "").localeCompare(b.title || "", "zh-CN"))
      .slice(0, 12)
      .map((p) => ({
        title: p.title || "无标题",
        subtext: "页面",
        group: "链接到页面",
        icon: (
          <span className="link-menu-icon">
            {p.icon ?? <FileText size={16} strokeWidth={1.7} />}
          </span>
        ),
        onItemClick: () => {
          editor.insertInlineContent([
            { type: "pageLink", props: { pageId: p.id } },
            " ",
          ] as never);
        },
      }));
  };

  return (
    <div data-testid="editor" ref={wrapRef}>
      <PageLinkContext.Provider
        value={{ pages: new Map(pages.map((p) => [p.id, p])), onNavigate }}
      >
      <BlockNoteView
        editor={editor}
        editable={editable}
        theme={dark ? "dark" : "light"}
        slashMenu={false}
        formattingToolbar={false}
        onChange={() => {
          if (first.current) {
            first.current = false;
          }
          onChange(editor.document);
          emitHeadings();
        }}
      >
        <FormattingToolbarController
          formattingToolbar={() => (
            <FormattingToolbar>
              {aiCfg.enabled && (
                <AiToolbarButton
                  key="aiButton"
                  cfg={aiCfg}
                  onPick={startAiSelection}
                  onNeedSetup={startAiSetup}
                />
              )}
              <button
                key="mathInlineButton"
                type="button"
                className="bn-toolbar-btn"
                title="行内公式（选区文字作 TeX）"
                aria-label="行内公式"
                onMouseDown={(e) => e.preventDefault()}
                onClick={insertInlineMath}
              >
                <Sigma size={16} strokeWidth={1.8} />
              </button>
              {getFormattingToolbarItems()}
            </FormattingToolbar>
          )}
        />
        <SuggestionMenuController
          triggerCharacter="/"
          getItems={async (query) =>
            filterSuggestionItems(
              [
                ...(aiCfg.enabled
                  ? [
                      {
                        title: "AI 写作",
                        subtext: "输入指令，AI 生成并插入光标处",
                        group: "AI",
                        aliases: ["ai", "写作", "生成", "续写"],
                        icon: <Sparkles size={16} strokeWidth={1.8} />,
                        onItemClick: startAiSlash,
                      },
                    ]
                  : []),
                {
                  ...MATH_SLASH,
                  onItemClick: () => {
                    const block = editor.getTextCursorPosition().block;
                    editor.insertBlocks(
                      [{ type: "mathBlock", props: { tex: "" } } as never],
                      block,
                      "after",
                    );
                  },
                },
                {
                  ...MERMAID_SLASH,
                  onItemClick: () => {
                    const block = editor.getTextCursorPosition().block;
                    editor.insertBlocks(
                      [
                        {
                          type: "mermaidBlock",
                          props: { code: "" },
                        } as never,
                      ],
                      block,
                      "after",
                    );
                  },
                },
                {
                  title: "行内公式",
                  subtext: "在段落里插入 LaTeX 公式",
                  group: "高级块",
                  aliases: ["inline math", "行内公式"],
                  icon: <Sigma size={16} strokeWidth={1.8} />,
                  onItemClick: () => insertInlineMath(),
                },
                ...getDefaultReactSlashMenuItems(editor)
                .map((item) => {
                  const mapped = SLASH_GROUP_OF.get(item.title);
                  return mapped ? { ...item, group: mapped.group } : item;
                })
                  .sort(
                    (a, b) =>
                      (SLASH_GROUP_OF.get(a.title)?.order ?? 999) -
                      (SLASH_GROUP_OF.get(b.title)?.order ?? 999),
                  ),
              ],
              query,
            )
          }
        />
        <SuggestionMenuController
          triggerCharacter="[["
          getItems={getPageLinkItems}
        />
        <SuggestionMenuController
          triggerCharacter="@"
          getItems={getPageLinkItems}
        />
      </BlockNoteView>
      {aiSession && aiCfg.enabled && (
        <AiAssistPanel
          session={aiSession}
          cfg={aiCfg}
          onClose={() => setAiSession(null)}
          onOpenSettings={() => onOpenAiSettings?.()}
          onApply={applyAiResult}
        />
      )}
      {mathDialog !== null && (
        <div
          className="modal-backdrop"
          onClick={() => setMathDialog(null)}
          onKeyDown={(e) => {
            if (e.key === "Escape") setMathDialog(null);
          }}
        >
          <div
            className="modal math-dialog"
            role="dialog"
            aria-label="行内公式"
            data-testid="math-dialog"
            onClick={(e) => e.stopPropagation()}
          >
            <h3>行内公式</h3>
            <label className="math-dialog-label" htmlFor="math-tex-input">
              LaTeX 源码
            </label>
            <textarea
              id="math-tex-input"
              className="math-dialog-input"
              aria-label="LaTeX 公式源码"
              rows={3}
              autoFocus
              value={mathDialog}
              onChange={(e) => setMathDialog(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                  e.preventDefault();
                  confirmInlineMath();
                }
                if (e.key === "Escape") setMathDialog(null);
              }}
            />
            <div className="math-dialog-label">预览</div>
            <div className="math-dialog-preview" data-testid="math-preview">
              {mathPreview.error ? (
                <span className="src-block-error">{mathPreview.error}</span>
              ) : mathPreview.html ? (
                <span dangerouslySetInnerHTML={{ __html: mathPreview.html }} />
              ) : (
                <span className="math-dialog-empty">输入公式后这里实时预览</span>
              )}
            </div>
            <div className="modal-actions">
              <button className="ghost-btn" onClick={() => setMathDialog(null)}>
                取消
              </button>
              <button
                className="primary-btn"
                disabled={!mathDialog.trim() || Boolean(mathPreview.error)}
                onClick={confirmInlineMath}
              >
                插入公式
              </button>
            </div>
          </div>
        </div>
      )}
      </PageLinkContext.Provider>
    </div>
  );
}

/** Mantine 上下文随编辑器分包加载，首屏主包不含 @mantine/core。 */
export default function EditorPane(props: Props) {
  return (
    <MantineProvider defaultColorScheme="light">
      <EditorPaneInner {...props} />
    </MantineProvider>
  );
}
