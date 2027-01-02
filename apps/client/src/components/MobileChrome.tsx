/**
 * 移动端外壳（M3a，Notion/wolai 移动式）：
 * - 底部导航五槽对称：主页 / 搜索 / 新建（居中朱砂圆钮）/ 收藏 / 我的
 * - 编辑键盘工具栏：块类型、加粗/斜体、列表、待办、双链、图片（触控 ≥44px）
 * - 「我的」底部弹层：工作区/同步/主题/连接/设置/安装/关于
 * 仅 ≤720px 渲染（App 按 isMobile 挂载），桌面不受影响。
 */
import { useEffect, useRef, useState } from "react";
import {
  AtSign,
  Bold,
  Bookmark,
  Inbox,
  PenLine,
  CheckSquare,
  ChevronDown,
  Cloud,
  Download,
  FileText,
  Heading1,
  Heading2,
  Heading3,
  Home,
  Image as ImageIcon,
  Info,
  Italic,
  List,
  ListOrdered,
  Palette,
  Plus,
  Quote,
  Search,
  Settings,
  Star,
  SquareCode,
  Type,
  User,
  X,
} from "lucide-react";
import type { MobileEditorApi } from "./EditorPane";
import { APP_NAME, APP_VERSION } from "../version";
import {
  canInstall,
  isIosSafari,
  isStandalone,
  onInstallAvailabilityChange,
  promptInstall,
} from "../pwa";

export interface MobilePageLite {
  id: string;
  title: string;
  icon: string | null;
}

export function MobileBottomNav(props: {
  homeActive: boolean;
  favActive: boolean;
  onHome: () => void;
  onSearch: () => void;
  onCreate: () => void;
  /** 长按新建 = 快速记录（P2b）。 */
  onQuickNote: () => void;
  onFavorites: () => void;
  onMe: () => void;
}) {
  const pressTimer = useRef<number | null>(null);
  const longPressed = useRef(false);
  const startPress = () => {
    longPressed.current = false;
    pressTimer.current = window.setTimeout(() => {
      longPressed.current = true;
      props.onQuickNote();
    }, 500);
  };
  const endPress = () => {
    if (pressTimer.current) window.clearTimeout(pressTimer.current);
    pressTimer.current = null;
  };
  return (
    <nav className="mobile-nav" aria-label="移动导航">
      <button
        className={"mobile-nav-item" + (props.homeActive ? " active" : "")}
        aria-label="主页"
        onClick={props.onHome}
      >
        <Home size={22} strokeWidth={1.8} />
        <span>主页</span>
      </button>
      <button className="mobile-nav-item" aria-label="搜索" onClick={props.onSearch}>
        <Search size={22} strokeWidth={1.8} />
        <span>搜索</span>
      </button>
      <button
        className="mobile-nav-create"
        aria-label="新建页面（长按速记）"
        title="长按快速记录"
        onPointerDown={startPress}
        onPointerUp={endPress}
        onPointerLeave={endPress}
        onContextMenu={(e) => e.preventDefault()}
        onClick={() => {
          if (longPressed.current) {
            longPressed.current = false;
            return;
          }
          props.onCreate();
        }}
      >
        <span className="mobile-nav-create-btn">
          <Plus size={22} strokeWidth={2} />
        </span>
        <span>新建</span>
      </button>
      <button
        className={"mobile-nav-item" + (props.favActive ? " active" : "")}
        aria-label="收藏"
        onClick={props.onFavorites}
      >
        <Star size={22} strokeWidth={1.8} />
        <span>收藏</span>
      </button>
      <button className="mobile-nav-item" aria-label="我的" onClick={props.onMe}>
        <User size={22} strokeWidth={1.8} />
        <span>我的</span>
      </button>
    </nav>
  );
}

/** 收藏弹层：收藏页面列表，点击打开；无收藏给空状态说明。 */
export function MobileFavoritesSheet(props: {
  pages: MobilePageLite[];
  onClose: () => void;
  onOpen: (id: string) => void;
}) {
  return (
    <div className="mobile-me-backdrop" onClick={props.onClose}>
      <div
        className="mobile-me-sheet mobile-fav-sheet"
        role="dialog" aria-modal="true"
        aria-label="收藏"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="mobile-fav-head">
          <span>收藏</span>
          <button className="icon-btn" aria-label="关闭" onClick={props.onClose}>
            <X size={18} />
          </button>
        </div>
        {props.pages.length === 0 ? (
          <div className="mobile-fav-empty">
            还没有收藏的页面。在页面右上角点星标，就能在这里快速打开。
          </div>
        ) : (
          <div className="mobile-fav-list">
            {props.pages.map((p) => (
              <button
                key={p.id}
                className="mobile-fav-row"
                onClick={() => props.onOpen(p.id)}
              >
                <span className="mobile-sheet-row-icon">
                  {p.icon ?? <FileText size={17} strokeWidth={1.7} />}
                </span>
                <span className="mobile-sheet-row-title">{p.title || "无标题"}</span>
                <Star size={15} strokeWidth={1.8} className="mobile-fav-star" />
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

const BLOCK_TYPES: {
  id: Parameters<MobileEditorApi["setBlockType"]>[0];
  label: string;
  icon: React.ReactNode;
}[] = [
  { id: "paragraph", label: "正文", icon: <Type size={20} strokeWidth={1.8} /> },
  { id: "heading1", label: "一级标题", icon: <Heading1 size={20} strokeWidth={1.8} /> },
  { id: "heading2", label: "二级标题", icon: <Heading2 size={20} strokeWidth={1.8} /> },
  { id: "heading3", label: "三级标题", icon: <Heading3 size={20} strokeWidth={1.8} /> },
  { id: "bulletListItem", label: "无序列表", icon: <List size={20} strokeWidth={1.8} /> },
  { id: "numberedListItem", label: "有序列表", icon: <ListOrdered size={20} strokeWidth={1.8} /> },
  { id: "checkListItem", label: "待办", icon: <CheckSquare size={20} strokeWidth={1.8} /> },
  { id: "quote", label: "引用", icon: <Quote size={20} strokeWidth={1.8} /> },
  { id: "codeBlock", label: "代码块", icon: <SquareCode size={20} strokeWidth={1.8} /> },
];

/**
 * 键盘工具栏：贴在底部导航上方（真机键盘弹起时随 visualViewport 上移，
 * 由 App 用 --mg-kb-offset 变量驱动）。按钮 onMouseDown preventDefault
 * 保住编辑器选区与焦点，触控目标 44px。
 */
export function MobileEditorToolbar(props: {
  editor: MobileEditorApi | null;
  pages: MobilePageLite[];
  currentPageId: string | null;
  uploadImage: (file: File) => Promise<string>;
  toast: (msg: string) => void;
}) {
  const [sheet, setSheet] = useState<"blocks" | "link" | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const editor = props.editor;
  if (!editor) return null;

  const keepFocus = (e: React.MouseEvent) => e.preventDefault();
  const btn = (
    label: string,
    icon: React.ReactNode,
    action: () => void,
  ) => (
    <button
      className="mobile-tool-btn"
      aria-label={label}
      title={label}
      onMouseDown={keepFocus}
      onClick={action}
    >
      {icon}
    </button>
  );

  return (
    <>
      <div className="mobile-toolbar" role="toolbar" aria-label="编辑工具栏">
        {btn("块类型", <Type size={20} strokeWidth={1.8} />, () =>
          setSheet(sheet === "blocks" ? null : "blocks"),
        )}
        {btn("加粗", <Bold size={20} strokeWidth={2} />, () => editor.toggleBold())}
        {btn("斜体", <Italic size={20} strokeWidth={1.8} />, () => editor.toggleItalic())}
        {btn("无序列表", <List size={20} strokeWidth={1.8} />, () =>
          editor.setBlockType("bulletListItem"),
        )}
        {btn("待办", <CheckSquare size={20} strokeWidth={1.8} />, () =>
          editor.setBlockType("checkListItem"),
        )}
        {btn("双链", <AtSign size={20} strokeWidth={1.8} />, () =>
          setSheet(sheet === "link" ? null : "link"),
        )}
        {btn("图片", <ImageIcon size={20} strokeWidth={1.8} />, () =>
          fileRef.current?.click(),
        )}
        {btn("收起键盘", <ChevronDown size={20} strokeWidth={1.8} />, () => {
          (document.activeElement as HTMLElement | null)?.blur();
          setSheet(null);
        })}
        <input
          ref={fileRef}
          type="file"
          accept="image/*"
          hidden
          aria-label="插入图片"
          onChange={(e) => {
            const file = e.target.files?.[0];
            e.target.value = "";
            if (!file) return;
            void props
              .uploadImage(file)
              .then((url) => editor.insertImage(url))
              .catch(() => props.toast("图片插入失败，换一张试试"));
          }}
        />
      </div>
      {sheet === "blocks" && (
        <div className="mobile-sheet" role="menu" aria-label="块类型">
          {BLOCK_TYPES.map((b) => (
            <button
              key={b.id}
              className="mobile-sheet-item"
              onMouseDown={keepFocus}
              onClick={() => {
                editor.setBlockType(b.id);
                setSheet(null);
              }}
            >
              {b.icon}
              <span>{b.label}</span>
            </button>
          ))}
        </div>
      )}
      {sheet === "link" && (
        <div className="mobile-sheet mobile-link-sheet" role="menu" aria-label="链接到页面">
          <div className="mobile-sheet-title">链接到页面</div>
          {props.pages
            .filter((p) => p.id !== props.currentPageId)
            .slice(0, 30)
            .map((p) => (
              <button
                key={p.id}
                className="mobile-sheet-row"
                onMouseDown={keepFocus}
                onClick={() => {
                  editor.insertPageLink(p.id);
                  setSheet(null);
                }}
              >
                <span className="mobile-sheet-row-icon">
                  {p.icon ?? <FileText size={17} strokeWidth={1.7} />}
                </span>
                <span className="mobile-sheet-row-title">{p.title || "无标题"}</span>
              </button>
            ))}
          {props.pages.length <= 1 && (
            <div className="mobile-sheet-empty">还没有其他页面可链接</div>
          )}
        </div>
      )}
    </>
  );
}

export function MobileMeSheet(props: {
  logoSrc?: string;
  workspaceName: string;
  syncLabel: string;
  themeName: string;
  serverLabel: string;
  hasServer: boolean;
  onClose: () => void;
  onTheme: (anchor: HTMLElement) => void;
  onConnect: () => void;
  onSettings: () => void;
  onAbout: () => void;
  onClip: () => void;
  onQuickNote: () => void;
  onInbox: () => void;
  toast: (msg: string) => void;
}) {
  const [, force] = useState(0);
  useEffect(() => onInstallAvailabilityChange(() => force((v) => v + 1)), []);
  const standalone = isStandalone();
  const installable = canInstall();

  const row = (
    icon: React.ReactNode,
    label: string,
    value: string,
    action?: (el: HTMLElement) => void,
  ) => (
    <button
      className="mobile-me-row"
      disabled={!action}
      onClick={(e) => action?.(e.currentTarget)}
    >
      <span className="mobile-me-icon">{icon}</span>
      <span className="mobile-me-label">{label}</span>
      <span className="mobile-me-value">{value}</span>
    </button>
  );

  return (
    <div className="mobile-me-backdrop" onClick={props.onClose}>
      <div
        className="mobile-me-sheet"
        role="dialog" aria-modal="true"
        aria-label="我的"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="mobile-me-head">
          <img src={props.logoSrc ?? "/brand/logo-zhusha.png"} alt="" />
          <span className="mobile-me-head-text">
            <span className="mobile-me-ws">{props.workspaceName}</span>
            <span className="mobile-me-sync">{props.syncLabel}</span>
          </span>
          <button className="icon-btn" aria-label="关闭" onClick={props.onClose}>
            <X size={18} />
          </button>
        </div>
        {row(<Palette size={19} strokeWidth={1.8} />, "主题", props.themeName, (el) =>
          props.onTheme(el),
        )}
        {row(
          <Cloud size={19} strokeWidth={1.8} />,
          props.hasServer ? "服务端" : "连接 / 绑定服务端",
          props.serverLabel,
          () => {
            props.onClose();
            props.onConnect();
          },
        )}
        {row(<PenLine size={19} strokeWidth={1.8} />, "快速记录", "存入收件箱", () => {
          props.onClose();
          props.onQuickNote();
        })}
        {row(<Inbox size={19} strokeWidth={1.8} />, "收件箱", "整理速记", () => {
          props.onClose();
          props.onInbox();
        })}
        {row(
          <Bookmark size={19} strokeWidth={1.8} />,
          "剪藏网页",
          props.hasServer ? "粘贴链接" : "需连接服务端",
          () => {
            props.onClose();
            props.onClip();
          },
        )}
        {row(<Settings size={19} strokeWidth={1.8} />, "设置", "剪藏 / AI / API Key", () => {
          props.onClose();
          props.onSettings();
        })}
        {!standalone &&
          row(
            <Download size={19} strokeWidth={1.8} />,
            "安装到桌面",
            installable ? "可安装" : isIosSafari() ? "分享 → 添加到主屏幕" : "浏览器菜单安装",
            () => {
              if (installable) {
                void promptInstall().then((ok) =>
                  props.toast(ok ? "已安装到桌面" : "已取消安装"),
                );
              } else if (isIosSafari()) {
                props.toast("点浏览器分享按钮，选择「添加到主屏幕」");
              } else {
                props.toast("在浏览器菜单里选择「安装应用 / 添加到主屏幕」");
              }
            },
          )}
        {row(
          <Info size={19} strokeWidth={1.8} />,
          "关于",
          `${APP_NAME} ${APP_VERSION}`,
          () => {
            props.onClose();
            props.onAbout();
          },
        )}
        <div className="mobile-me-foot">
          检查更新在「关于」页里，有新版会在那里给出下载。
        </div>
      </div>
    </div>
  );
}
