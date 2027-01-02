import { humanizeError, logDegraded } from "./errors";
import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Archive,
  Bookmark,
  Calendar,
  ExternalLink,
  Inbox,
  PenLine,
  Check,
  Download,
  FileDown,
  History,
  LayoutTemplate,
  ChevronUp,
  Clock,
  Database,
  Hash,
  Type,
  Upload,
  ArrowLeft,
  ArrowRight,
  ChevronDown,
  ChevronRight,
  FileText,
  Home,
  Image as ImageIcon,
  Link2,
  ListTree,
  Menu,
  MessageSquare,
  MessagesSquare,
  MoreHorizontal,
  Palette,
  Presentation,
  Cloud,
  Settings,
  Lock,
  PanelLeft,
  PanelLeftClose,
  Plus,
  Search,
  Smile,
  Sparkles,
  Star,
  Trash2,
  X,
} from "lucide-react";
import type {
  Backlink,
  CommentThread,
  PageMeta,
  PageTemplate,
  PageVersion,
  PageVersionMeta,
  PdfAnnotation,
  Storage,
  Workspace,
} from "@migu/core";
import { IdbStorage } from "./storage/idb";
import { CLIENT_ID, loadServerSession } from "./storage/api";
import { LinkedStorage } from "./storage/linked";
import { hasLocalStorageOps, loadLocalStorageSettings } from "./storage/manage";
import {
  connectEvents,
  userColor,
  type PresenceUser,
} from "./sync/collab";
import ServerConnect from "./components/ServerConnect";
import SharePanel from "./components/SharePanel";
import CommentsPanel, {
  type CommentMember,
  type PendingBlockComment,
} from "./components/CommentsPanel";
import SettingsPanel, { type SettingsTab } from "./components/SettingsPanel";
import { UpdateSidebarHint } from "./components/UpdateCheck";
import { getTrashRetentionDays, purgeExpiredTrashLocal } from "./trash";
import RagPanel from "./components/RagPanel";
import { useAiConfig } from "./ai/config";
// ai/rag 懒加载（保存后增量重嵌时动态 import）；诊断钩子同理
const ragHooks = () => import("./ai/rag");
import InviteAccept from "./components/InviteAccept";
import {
  applyFavicon,
  brandThemeId,
  isBrandTheme,
  loadFollowLogo,
  loadLogoColor,
  logoColorOf,
  saveFollowLogo,
  saveLogoColor,
  type LogoColorId,
} from "./brand";
import { TauriStorage, isTauri } from "./storage/tauri";
import {
  confirmDefaultDataLocation,
  getDataLocation,
  type DataLocation,
} from "./storage/datalocation";
import {
  FirstRunDataLocationDialog,
  HomeMigrationDialog,
  ReadOnlyFallbackDialog,
} from "./components/DataLocation";
import PageTree, { buildTree } from "./components/PageTree";
import type { MobileEditorApi } from "./components/EditorPane";
const EditorPane = lazy(() => import("./components/EditorPane"));
import {
  MobileBottomNav,
  MobileEditorToolbar,
  MobileFavoritesSheet,
  MobileMeSheet,
} from "./components/MobileChrome";
const SearchPalette = lazy(() => import("./components/SearchPalette"));
const ClipDialog = lazy(() =>
  import("./components/Clipper").then((m) => ({ default: m.ClipDialog })),
);
const QuickNoteDialog = lazy(() =>
  import("./components/Clipper").then((m) => ({ default: m.QuickNoteDialog })),
);
import DiaryPanel, {
  DIARY_TAG,
  diaryDateKey,
  diaryDateOf,
  diaryTemplateBlocks,
  diaryTitle,
} from "./components/DiaryPanel";
const DatabaseView = lazy(() => import("./components/DatabaseView"));
// PDF 阅读器懒加载：pdf.js 分包不进首屏，打开 PDF 页才载
const PdfViewer = lazy(() => import("./components/PdfViewer"));
// 白板懒加载：打开白板页才载
const Whiteboard = lazy(() => import("./components/Whiteboard"));
import { contentToHtml } from "./io/markdown";
import { prepareSave, safeName } from "./io/save";
import { loadImgHostSettings, type HostProfile } from "./imghost/config";
import { testProfileConnection } from "./imghost/clients";
import { picgoAvailability } from "./imghost/transport";
import {
  asRecordStore,
  clearAttachmentCache,
  imgHostStats,
  migrateAttachments,
  expandableUrl,
  getAttachmentBytes,
  resolveDisplayUrl,
  resolveLocalUrl,
  retryPendingUploads,
  uploadLocalAttachment,
  type PageVisibility,
} from "./imghost/service";
import { BUILTIN_TEMPLATES, skillPageBlocks } from "./io/templates";
import type { ImportReport } from "./io/transfer";

const serverSession = loadServerSession();
const linkedStorage = serverSession ? new LinkedStorage(serverSession) : null;
const storage: Storage =
  linkedStorage ?? (isTauri() ? new TauriStorage() : new IdbStorage());
// 测试/诊断钩子：脚本量测搜索性能与索引状态用
(window as unknown as { __mgStorage?: Storage }).__mgStorage = storage;
// 图床二期：单机附件记录存储（联机为 null，附件走服务端后端）
const localRecordStore = linkedStorage ? null : asRecordStore(storage);
// 测试/诊断钩子：图床验收脚本驱动上传/迁移/导出与凭据不上传断言
(window as unknown as { __mgImgHost?: unknown }).__mgImgHost = {
  store: localRecordStore,
  loadSettings: loadImgHostSettings,
  testConnection: (profile: HostProfile) => testProfileConnection(profile),
  picgoAvailability,
  upload: (
    workspaceId: string,
    file: Blob,
    visibility?: PageVisibility,
  ) =>
    localRecordStore
      ? uploadLocalAttachment(localRecordStore, workspaceId, file, visibility)
      : Promise.reject(new Error("联机模式无本地图床")),
  retryPending: () =>
    localRecordStore ? retryPendingUploads(localRecordStore) : null,
  resolveDisplayUrl: (id: string) =>
    localRecordStore ? resolveDisplayUrl(localRecordStore, id) : null,
  getBytes: (id: string) =>
    localRecordStore ? getAttachmentBytes(localRecordStore, id) : null,
  migrate: async (targetId: string | null) => {
    if (!localRecordStore) return null;
    const ws = await localRecordStore.getWorkspace();
    const pages = await localRecordStore.listPages(ws!.id);
    const settings = loadImgHostSettings();
    const target = targetId
      ? (settings.profiles.find((p) => p.id === targetId) ?? null)
      : null;
    return migrateAttachments(localRecordStore, ws!.id, pages, target, settings);
  },
  clearCache: () =>
    localRecordStore ? clearAttachmentCache(localRecordStore) : null,
  stats: () => (localRecordStore ? imgHostStats(localRecordStore) : null),
  exportWorkspace: async (keepExternal: boolean) => {
    const { exportWorkspace } = await import("./io/transfer");
    const ws = await storage.getWorkspace();
    const pages = await storage.listPages(ws!.id);
    const out = await exportWorkspace(storage, ws!.name, pages, {
      keepExternal,
      attachmentBytes: localRecordStore
        ? (id) => getAttachmentBytes(localRecordStore, id)
        : undefined,
      expandExternalUrl: localRecordStore
        ? (id) => expandableUrl(localRecordStore, id)
        : undefined,
    });
    return {
      filename: out.filename,
      attachmentsPackaged: out.attachmentsPackaged,
      attachmentFailures: out.attachmentFailures,
      zipBase64: await out.blob
        .arrayBuffer()
        .then((buf) => {
          let bin = "";
          const view = new Uint8Array(buf);
          for (let i = 0; i < view.length; i += 0x8000) {
            bin += String.fromCharCode(...view.subarray(i, i + 0x8000));
          }
          return btoa(bin);
        }),
    };
  },
  collectBindPayload: async () => {
    const { collectLocalWorkspace } = await import("./sync/bind");
    return collectLocalWorkspace(storage as IdbStorage);
  },
};
// 测试/诊断钩子：验收脚本量测向量余弦查询耗时用
(window as unknown as { __mgRag?: unknown }).__mgRag = {
  cosineTopK: async (...args: Parameters<typeof import("./ai/rag").cosineTopK>) =>
    (await ragHooks()).cosineTopK(...args),
  chunkPageText: async (title: string, body: string) =>
    (await ragHooks()).chunkPageText(title, body),
};

type RailPanel = "outline" | "backlinks" | "history" | "comments" | null;

type BrandThemeChoice = `brand-${LogoColorId}`;
type ThemeChoice =
  | "system"
  | "light"
  | "dark"
  | "warm"
  | "eye"
  | BrandThemeChoice;
type ResolvedTheme = Exclude<ThemeChoice, "system">;

const THEME_OPTIONS: {
  id: ThemeChoice;
  name: string;
  side: string;
  main: string;
  line: string;
}[] = [
  { id: "system", name: "跟随系统", side: "#f7f7f5", main: "#ffffff", line: "#37352f" },
  { id: "light", name: "浅色", side: "#f7f7f5", main: "#ffffff", line: "#37352f" },
  { id: "dark", name: "深色", side: "#202020", main: "#191919", line: "rgba(255,255,255,.81)" },
  { id: "warm", name: "暖纸", side: "#f3ede1", main: "#fbf7ef", line: "#43372b" },
  { id: "eye", name: "护眼", side: "#e7f0e0", main: "#f2f7ee", line: "#2f3d2c" },
  // 配色主题：与 Logo 配色一一对应（styles.css [data-theme="brand-*"]）
  { id: "brand-zhusha", name: "朱砂", side: "#faeee9", main: "#fff9f6", line: "#c93321" },
  { id: "brand-shenqing", name: "深青", side: "#e3eef0", main: "#f7fafa", line: "#124d5c" },
  { id: "brand-mosong", name: "墨松", side: "#e5ede3", main: "#f8faf7", line: "#1f4d38" },
  { id: "brand-zanglan", name: "藏蓝", side: "#e5e9f2", main: "#f8f9fc", line: "#27396e" },
  { id: "brand-nuancheng", name: "暖橙", side: "#faeddc", main: "#fffaf4", line: "#a84e14" },
  { id: "brand-zitang", name: "紫棠", side: "#f1e5ee", main: "#fbf8fa", line: "#6b2d5b" },
];

const BASE_THEME_IDS = ["system", "light", "dark", "warm", "eye"] as const;

/** 读已存主题：旧四主题/配色主题都认；从未选过（新装）默认朱砂配色主题，
 *  老用户已存的主题不被联动覆盖，联动只在选 Logo / 打开开关时生效。 */
function loadThemeChoice(): ThemeChoice {
  let saved: string | null;
  try {
    saved = localStorage.getItem("migu-theme");
  } catch (e) {
    logDegraded("读取已存主题失败", e);
    return brandThemeId(loadLogoColor()) as ThemeChoice;
  }
  if (
    saved === "system" ||
    (BASE_THEME_IDS as readonly string[]).includes(saved ?? "") ||
    isBrandTheme(saved)
  ) {
    return saved as ThemeChoice;
  }
  return saved === null
    ? (brandThemeId(loadLogoColor()) as ThemeChoice)
    : "system";
}

/** 内置封面库：CSS 渐变/纯色，质感对齐 Notion 封面（柔和、低饱和）。 */
const COVER_PRESETS: { id: string; name: string; css: string }[] = [
  { id: "cinnabar", name: "朱砂", css: "linear-gradient(120deg,#e8b4a0,#d63a2a 55%,#8f2318)" },
  { id: "dawn", name: "晨曦", css: "linear-gradient(120deg,#f6d365,#fda085)" },
  { id: "peach", name: "桃粉", css: "linear-gradient(120deg,#ffecd2,#fcb69f)" },
  { id: "rose", name: "玫瑰", css: "linear-gradient(120deg,#ee9ca7,#ffdde1)" },
  { id: "lavender", name: "薰衣草", css: "linear-gradient(120deg,#a18cd1,#fbc2eb)" },
  { id: "iris", name: "鸢尾", css: "linear-gradient(120deg,#667eea,#764ba2)" },
  { id: "ocean", name: "深海", css: "linear-gradient(120deg,#1e3c72,#2a5298 60%,#7fb2d9)" },
  { id: "lake", name: "湖蓝", css: "linear-gradient(120deg,#89f7fe,#66a6ff)" },
  { id: "mint", name: "薄荷", css: "linear-gradient(120deg,#a8edea,#fed6e3)" },
  { id: "forest", name: "松林", css: "linear-gradient(120deg,#134e5e,#71b280)" },
  { id: "bamboo", name: "竹青", css: "linear-gradient(120deg,#d4fc79,#96e6a1)" },
  { id: "sand", name: "暖沙", css: "linear-gradient(120deg,#e6d3a3,#c9a86a)" },
  { id: "ink", name: "墨色", css: "linear-gradient(120deg,#232526,#414345)" },
  { id: "paper", name: "宣纸", css: "linear-gradient(120deg,#fdfbf7,#e8e0d0)" },
];

function coverStyle(
  cover: string | null,
  resolvedUrl?: string | null,
): React.CSSProperties | undefined {
  if (!cover) return undefined;
  if (cover.startsWith("attachment:")) {
    return resolvedUrl
      ? {
          backgroundImage: `url(${resolvedUrl})`,
          backgroundSize: "cover",
          backgroundPosition: "center",
        }
      : { background: "var(--mg-side)" };
  }
  if (cover.startsWith("preset:")) {
    const preset = COVER_PRESETS.find((c) => c.id === cover.slice(7));
    return preset ? { background: preset.css } : undefined;
  }
  return {
    backgroundImage: `url(${cover})`,
    backgroundSize: "cover",
    backgroundPosition: "center",
  };
}

/** 标签浅底色轮换（Notion 多选 chip 同款低饱和）。 */
const TAG_COLORS = [
  ["#fde8e0", "#9a3b26"],
  ["#fef3c7", "#92600a"],
  ["#dcfce7", "#166534"],
  ["#dbeafe", "#1e40af"],
  ["#ede9fe", "#5b21b6"],
  ["#fce7f3", "#9d174d"],
  ["#e0f2fe", "#075985"],
  ["#f3f4f6", "#374151"],
] as const;

function tagColor(tag: string): readonly [string, string] {
  let h = 0;
  for (const ch of tag) h = (h * 31 + ch.codePointAt(0)!) >>> 0;
  return TAG_COLORS[h % TAG_COLORS.length];
}

function resolveTheme(choice: ThemeChoice): ResolvedTheme {
  if (choice !== "system") return choice;
  return window.matchMedia("(prefers-color-scheme: dark)").matches
    ? "dark"
    : "light";
}

interface PageStats {
  chars: number;
  blocks: number;
  docUpdatedAt: number | null;
}

/** 从 BlockNote 文档 JSON 算字数/块数（面板底部页面信息用）。 */
function computeStats(content: unknown): { chars: number; blocks: number } {
  let chars = 0;
  let blocks = 0;
  const countText = (node: unknown): void => {
    if (Array.isArray(node)) {
      node.forEach(countText);
      return;
    }
    if (node && typeof node === "object") {
      const o = node as Record<string, unknown>;
      if (typeof o.text === "string") chars += o.text.replace(/\s/g, "").length;
      if (o.content) countText(o.content);
      if (o.rows) countText(o.rows);
      if (o.cells) countText(o.cells);
    }
  };
  const walk = (list: unknown): void => {
    if (!Array.isArray(list)) return;
    for (const b of list) {
      if (!b || typeof b !== "object") continue;
      blocks += 1;
      const o = b as Record<string, unknown>;
      countText(o.content);
      if (o.children) walk(o.children);
    }
  };
  walk(content);
  return { chars, blocks };
}

function formatTime(ts: number): string {
  const d = new Date(ts);
  const now = new Date();
  const hm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  const md = `${d.getMonth() + 1}月${d.getDate()}日`;
  return d.getFullYear() === now.getFullYear()
    ? `${md} ${hm}`
    : `${d.getFullYear()}年${md} ${hm}`;
}

export default function App() {
  const inviteMatch = window.location.pathname.match(/^\/invite\/([^/]+)$/);
  if (inviteMatch) return <InviteAccept token={inviteMatch[1]} />;
  return <MainApp />;
}

function MainApp() {
  const [workspace, setWorkspace] = useState<Workspace | null>(null);
  const [pages, setPages] = useState<PageMeta[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  useEffect(() => { selectedIdRef.current = selectedId; }, [selectedId]);
  /* 页面历史栈（顶栏 ←→，Notion/wolai 同款）：selectedId 变化入栈，前进后退不重复入栈 */
  const histRef = useRef<(string | null)[]>([]);
  const histIdxRef = useRef(-1);
  const histNavRef = useRef(false);
  const [histState, setHistState] = useState({ canBack: false, canFwd: false });
  useEffect(() => {
    if (histNavRef.current) {
      histNavRef.current = false;
    } else if (histRef.current[histIdxRef.current] !== selectedId) {
      histRef.current = histRef.current.slice(0, histIdxRef.current + 1);
      histRef.current.push(selectedId);
      histIdxRef.current = histRef.current.length - 1;
    }
    setHistState({
      canBack: histIdxRef.current > 0,
      canFwd: histIdxRef.current < histRef.current.length - 1,
    });
  }, [selectedId]);
  const goHistory = (dir: -1 | 1) => {
    const next = histIdxRef.current + dir;
    if (next < 0 || next >= histRef.current.length) return;
    histIdxRef.current = next;
    histNavRef.current = true;
    setSelectedId(histRef.current[next]);
    setDrawerOpen(false);
  };
  const [docContent, setDocContent] = useState<unknown>(null);
  const [docReadyFor, setDocReadyFor] = useState<string | null>(null);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [clipOpen, setClipOpen] = useState(false);
  const [clipInitialUrl, setClipInitialUrl] = useState("");
  const [snapshotView, setSnapshotView] = useState<{ title: string; html: string } | null>(null);
  const [quickOpen, setQuickOpen] = useState(false);
  const [firstRunLocation, setFirstRunLocation] = useState<DataLocation | null>(null);
  const [migrationLocation, setMigrationLocation] = useState<DataLocation | null>(null);
  /* 只读回退且无工作区：不建工作区，弹引导（修复重启/指向已有目录） */
  const [readOnlyLocation, setReadOnlyLocation] = useState<DataLocation | null>(null);
  const firstRunResolve = useRef<(() => void) | null>(null);
  const [diaryOpen, setDiaryOpen] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [railPanel, setRailPanel] = useState<RailPanel>(null);
  /* 评论是当前页的上下文：切页即关，不跨页残留（大纲/反链/历史同理只对本页，
     但只有评论带输入草稿与抽屉形态，按缺陷只关评论）。 */
  const railPageRef = useRef<string | null>(null);
  useEffect(() => {
    if (railPageRef.current !== selectedId) {
      railPageRef.current = selectedId;
      setRailPanel((v) => (v === "comments" ? null : v));
      setPendingBlock(null);
    }
  }, [selectedId]);
  const [headings, setHeadings] = useState<{ id: string; level: number; text: string }[]>([]);
  const [activeHeadingId, setActiveHeadingId] = useState<string | null>(null);
  const [pageStats, setPageStats] = useState<PageStats>({ chars: 0, blocks: 0, docUpdatedAt: null });
  const editorScrollRef = useRef<HTMLDivElement>(null);
  const scrollRaf = useRef<number | null>(null);

  /* 当前阅读标题：滚动位置上方最后一个标题为当前（大纲高亮） */
  const updateActiveHeading = useCallback(() => {
    const scroller = editorScrollRef.current;
    if (!scroller || headings.length === 0) {
      setActiveHeadingId(headings[0]?.id ?? null);
      return;
    }
    if (
      scroller.scrollTop + scroller.clientHeight >=
      scroller.scrollHeight - 4
    ) {
      setActiveHeadingId(headings[headings.length - 1].id);
      return;
    }
    const line =
      scroller.getBoundingClientRect().top + scroller.clientHeight * 0.35;
    let current = headings[0].id;
    for (const h of headings) {
      const el = scroller.querySelector(`[data-id="${h.id}"]`);
      if (el && el.getBoundingClientRect().top <= line) current = h.id;
    }
    setActiveHeadingId(current);
  }, [headings]);

  useEffect(() => {
    updateActiveHeading();
  }, [updateActiveHeading, railPanel, docReadyFor]);
  const [saveState, setSaveState] = useState<"saved" | "saving" | "error">("saved");
  const [deleteTarget, setDeleteTarget] = useState<PageMeta | null>(null);
  const [trashOpen, setTrashOpen] = useState(false);
  const [focusTitleFor, setFocusTitleFor] = useState<string | null>(null);
  const [isMobile, setIsMobile] = useState(() => window.innerWidth <= 720);
  const [toast, setToast] = useState<string | null>(null);
  const [iconPicker, setIconPicker] = useState<{ x: number; y: number } | null>(null);
  const [themeChoice, setThemeChoice] = useState<ThemeChoice>(loadThemeChoice);
  const [resolvedTheme, setResolvedTheme] = useState<ResolvedTheme>(() =>
    resolveTheme(loadThemeChoice()),
  );
  /* Logo 配色 + 主题联动：选 Logo 时若联动开，主题切到对应配色主题；
     选配色主题则同步 Logo/吉祥物并打开联动；手动选非配色主题则关联动。 */
  const [logoColor, setLogoColor] = useState<LogoColorId>(loadLogoColor);
  const [followLogo, setFollowLogo] = useState<boolean>(loadFollowLogo);
  const pickLogoColor = useCallback(
    (id: LogoColorId) => {
      setLogoColor(id);
      saveLogoColor(id);
      if (followLogo) setThemeChoice(brandThemeId(id) as ThemeChoice);
    },
    [followLogo],
  );
  const pickTheme = useCallback(
    (id: ThemeChoice) => {
      setThemeChoice(id);
      if (isBrandTheme(id)) {
        /* 选配色主题 = 选这套品牌色：Logo/吉祥物（同源 logoColor）同步，
           跟随打开，之后改 Logo 主题继续跟。 */
        const color = id.slice(6) as LogoColorId;
        setLogoColor(color);
        saveLogoColor(color);
        setFollowLogo(true);
        saveFollowLogo(true);
      } else if (followLogo && id !== brandThemeId(logoColor)) {
        setFollowLogo(false);
        saveFollowLogo(false);
      }
    },
    [followLogo, logoColor],
  );
  const toggleFollowLogo = useCallback(
    (on: boolean) => {
      setFollowLogo(on);
      saveFollowLogo(on);
      if (on) setThemeChoice(brandThemeId(logoColor) as ThemeChoice);
    },
    [logoColor],
  );
  useEffect(() => {
    applyFavicon(logoColor);
  }, [logoColor]);
  const [themePop, setThemePop] = useState<{ x: number; y: number } | null>(null);
  const [themePopScroll, setThemePopScroll] = useState<"more" | "end" | "none">("more");
  const [footMore, setFootMore] = useState<{ x: number; y: number } | null>(null);
  /* 侧栏改造：底部「新建」分体钮的菜单 + 收藏区折叠（持久化） */
  const [newMenu, setNewMenu] = useState<{ x: number; y: number } | null>(null);
  const [favOpen, setFavOpen] = useState(
    () => localStorage.getItem("migu-fav-open") !== "0",
  );
  const toggleFavOpen = () => {
    setFavOpen((v) => {
      localStorage.setItem("migu-fav-open", v ? "0" : "1");
      return !v;
    });
  };
  const [coverPop, setCoverPop] = useState<{ x: number; y: number } | null>(null);
  const [propsOpen, setPropsOpen] = useState(
    () => localStorage.getItem("migu-props-open") !== "0",
  );
  const [tagDraft, setTagDraft] = useState("");
  const [backlinks, setBacklinks] = useState<Backlink[]>([]);
  /* P2b 评论协作 */
  const [commentThreads, setCommentThreads] = useState<CommentThread[]>([]);
  const [commentMembers, setCommentMembers] = useState<CommentMember[]>([]);
  const [currentUserId, setCurrentUserId] = useState<string | null>(null);
  const [pendingBlock, setPendingBlock] = useState<PendingBlockComment | null>(null);
  const [commentFocusSignal, setCommentFocusSignal] = useState(0);
  const [focusThreadId, setFocusThreadId] = useState<string | null>(null);
  const [authorName, setAuthorNameState] = useState(
    () => localStorage.getItem("migu-author-name") || "我",
  );
  const setAuthorName = (name: string) => {
    setAuthorNameState(name);
    localStorage.setItem("migu-author-name", name);
  };
  const selectedIdRef = useRef<string | null>(null);
  const unresolvedComments = commentThreads.filter((t) => !t.resolved).length;
  /* M1c：版本历史 / 模板 / 导入导出 */
  const [versions, setVersions] = useState<PageVersionMeta[]>([]);
  const [versionPreview, setVersionPreview] = useState<PageVersion | null>(null);
  const [templatesOpen, setTemplatesOpen] = useState(false);
  const [connectOpen, setConnectOpen] = useState(false);
  const [shareOpen, setShareOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [ragOpen, setRagOpen] = useState(false);
  const aiCfg = useAiConfig();
  const pagesRef = useRef<PageMeta[]>([]);
  useEffect(() => {
    pagesRef.current = pages;
  }, [pages]);
  const [settingsInitialTab, setSettingsInitialTab] =
    useState<SettingsTab | undefined>(undefined);
  const openSettings = (tab?: SettingsTab) => {
    setSettingsInitialTab(tab);
    setSettingsOpen(true);
  };
  /* M3a 移动端：我的弹层 / 编辑器实例（键盘工具栏）/ 编辑聚焦态 */
  const [mobileMeOpen, setMobileMeOpen] = useState(false);
  const [mobileFavOpen, setMobileFavOpen] = useState(false);
  const [editorApi, setEditorApi] = useState<MobileEditorApi | null>(null);
  const [editorFocused, setEditorFocused] = useState(false);
  /* M2b 同步状态：事件连接/文档连接/离线队列/在线成员 */
  const [eventsOnline, setEventsOnline] = useState(false);
  const [collabOnline, setCollabOnline] = useState(false);
  const [pendingSync, setPendingSync] = useState(
    () => linkedStorage?.api.pendingCount() ?? 0,
  );
  const [presenceUsers, setPresenceUsers] = useState<PresenceUser[]>([]);
  const [dbRefreshKey, setDbRefreshKey] = useState(0);
  /* 全量索引构建进度（分片构建，首片完成搜索即可用） */
  const [indexProgress, setIndexProgress] = useState<{
    indexedPages: number;
    totalPages: number;
  } | null>(null);
  useEffect(() => {
    const onProgress = (e: Event) => {
      const d = (e as CustomEvent).detail as {
        building: boolean;
        indexedPages: number;
        totalPages: number;
      };
      setIndexProgress(
        d.building && d.totalPages > 0
          ? { indexedPages: d.indexedPages, totalPages: d.totalPages }
          : null,
      );
    };
    window.addEventListener("migu-index-progress", onProgress);
    return () => window.removeEventListener("migu-index-progress", onProgress);
  }, []);
  const [resolvedCover, setResolvedCover] = useState<string | null>(null);
  const [userTemplates, setUserTemplates] = useState<PageTemplate[]>([]);
  const [importOpen, setImportOpen] = useState(false);
  const [importReport, setImportReport] = useState<ImportReport | null>(null);
  const [saveTplName, setSaveTplName] = useState<string | null>(null);
  const [docEpoch, setDocEpoch] = useState(0);
  const importMdRef = useRef<HTMLInputElement>(null);
  const importDirRef = useRef<HTMLInputElement>(null);
  const importZipRef = useRef<HTMLInputElement>(null);
  const coverFileRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const apply = () => {
      const resolved = resolveTheme(themeChoice);
      setResolvedTheme(resolved);
      if (resolved === "light") delete document.documentElement.dataset.theme;
      else document.documentElement.dataset.theme = resolved;
    };
    apply();
    try {
      localStorage.setItem("migu-theme", themeChoice);
    } catch (e) {
      logDegraded("保存主题失败", e);
    }
    if (themeChoice !== "system") return;
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    mq.addEventListener("change", apply);
    return () => mq.removeEventListener("change", apply);
  }, [themeChoice]);
  const [topMenu, setTopMenu] = useState<{ x: number; y: number } | null>(null);
  const [favorites, setFavorites] = useState<Set<string>>(() => {
    try {
      return new Set(JSON.parse(localStorage.getItem("migu-favorites") ?? "[]") as string[]);
    } catch {
      return new Set();
    }
  });
  const toastTimer = useRef<number | null>(null);
  const showToast = useCallback((msg: string) => {
    setToast(msg);
    if (toastTimer.current) window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(null), 3200);
  }, []);

  /* Cmd/Ctrl+K 命令面板；快速记录 Ctrl/Cmd+Alt+N
     （Ctrl/Cmd+Shift+N 是浏览器无痕/新窗口保留键，页面收不到，故不用；
     若浏览器把 Shift+N 送达也一并接受） */
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPaletteOpen((v) => !v);
      }
      if (
        (e.metaKey || e.ctrlKey) &&
        (e.altKey || e.shiftKey) &&
        e.key.toLowerCase() === "n"
      ) {
        e.preventDefault();
        setQuickOpen(true);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  /* 全局 Esc 关闭最上层弹窗/浮层（设置/日记/导入/模板/版本预览等）；
     输入法组字中的 Esc 不拦截，一次只关一层 */
  useEffect(() => {
    const onEsc = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.isComposing) return;
      const closers: [boolean, () => void][] = [
        [Boolean(deleteTarget), () => setDeleteTarget(null)],
        [Boolean(versionPreview), () => setVersionPreview(null)],
        [saveTplName !== null, () => setSaveTplName(null)],
        [Boolean(importReport), () => setImportReport(null)],
        [importOpen, () => setImportOpen(false)],
        [templatesOpen, () => setTemplatesOpen(false)],
        [trashOpen, () => setTrashOpen(false)],
        [settingsOpen, () => setSettingsOpen(false)],
        [diaryOpen, () => setDiaryOpen(false)],
        [connectOpen, () => setConnectOpen(false)],
        [shareOpen, () => setShareOpen(false)],
        [ragOpen, () => setRagOpen(false)],
        [clipOpen, () => setClipOpen(false)],
        [quickOpen, () => setQuickOpen(false)],
        [paletteOpen, () => setPaletteOpen(false)],
        /* 浮层在弹层之上（如「我的」里开主题），Esc 先关浮层 */
        [Boolean(iconPicker), () => setIconPicker(null)],
        [Boolean(themePop), () => setThemePop(null)],
        [Boolean(footMore), () => setFootMore(null)],
        [Boolean(newMenu), () => setNewMenu(null)],
        [Boolean(coverPop), () => setCoverPop(null)],
        [Boolean(topMenu), () => setTopMenu(null)],
        [mobileMeOpen, () => setMobileMeOpen(false)],
        [mobileFavOpen, () => setMobileFavOpen(false)],
        [drawerOpen, () => setDrawerOpen(false)],
      ];
      const hit = closers.find(([open]) => open);
      if (hit) {
        e.preventDefault();
        hit[1]();
      }
    };
    window.addEventListener("keydown", onEsc);
    return () => window.removeEventListener("keydown", onEsc);
  }, [
    deleteTarget, versionPreview, saveTplName, importReport, importOpen,
    templatesOpen, trashOpen, settingsOpen, diaryOpen, connectOpen,
    shareOpen, ragOpen, clipOpen, quickOpen, paletteOpen, mobileMeOpen,
    mobileFavOpen, iconPicker, themePop, coverPop, topMenu, drawerOpen, footMore, newMenu,
  ]);

  /* 点击空白关闭浮层 */
  useEffect(() => {
    if (!iconPicker && !topMenu && !themePop && !coverPop && !footMore && !newMenu) return;
    const close = () => {
      setIconPicker(null);
      setTopMenu(null);
      setThemePop(null);
      setCoverPop(null);
      setFootMore(null);
      setNewMenu(null);
    };
    window.addEventListener("click", close);
    return () => window.removeEventListener("click", close);
  }, [iconPicker, topMenu, themePop, coverPop, footMore, newMenu]);

  /* 浮层菜单键盘（新建/更多/主题/顶栏/封面/图标）：打开移焦入菜单
     （主题落在当前项），↑↓/Home/End 移焦，Tab 穿出即关，
     Esc 关闭后焦点回触发元素（全局 Esc 处理器负责关，这里负责回焦）。 */
  const popKey = newMenu ? "new" : footMore ? "foot" : themePop ? "theme"
    : topMenu ? "top" : coverPop ? "cover" : iconPicker ? "icon" : null;
  const popTriggerRef = useRef<HTMLElement | null>(null);
  const popPrevKeyRef = useRef<string | null>(null);
  useEffect(() => {
    const prevKey = popPrevKeyRef.current;
    popPrevKeyRef.current = popKey;
    if (popKey && popKey !== prevKey) {
      const active = document.activeElement as HTMLElement | null;
      /* 从另一个菜单跳过来时（如更多→主题）触发元素已卸载，保留原触发 */
      if (active && active !== document.body && !active.closest("[data-pop]"))
        popTriggerRef.current = active;
      const pop = document.querySelector<HTMLElement>("[data-pop]");
      const target =
        pop?.querySelector<HTMLElement>("[data-pop-current='true']") ??
        pop?.querySelector<HTMLElement>("button:not(:disabled), input, [tabindex]");
      target?.focus();
      target?.scrollIntoView({ block: "nearest" });
    }
    if (!popKey && prevKey) {
      const active = document.activeElement;
      if (!active || active === document.body)
        popTriggerRef.current?.focus?.();
      popTriggerRef.current = null;
    }
  }, [popKey]);
  useEffect(() => {
    if (!popKey) return;
    const closeAllPops = () => {
      setIconPicker(null); setTopMenu(null); setThemePop(null);
      setCoverPop(null); setFootMore(null); setNewMenu(null);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Tab") { closeAllPops(); return; }
      if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) return;
      /* 焦点在输入框/文本域/可编辑区时不劫持：Home/End/方向键
         是移光标，不是菜单移焦 */
      const target = (e.target instanceof HTMLElement ? e.target : null) ??
        (document.activeElement instanceof HTMLElement ? document.activeElement : null);
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" || target.isContentEditable)) return;
      const pop = document.querySelector<HTMLElement>("[data-pop]");
      if (!pop) return;
      const items = [...pop.querySelectorAll<HTMLElement>(
        "button:not(:disabled), input:not([type='file'])",
      )].filter((el) => el.offsetParent !== null);
      if (!items.length) return;
      e.preventDefault();
      const i = items.indexOf(document.activeElement as HTMLElement);
      const next = e.key === "Home" ? 0
        : e.key === "End" ? items.length - 1
        : e.key === "ArrowDown" ? (i + 1) % items.length
        : (i - 1 + items.length) % items.length;
      items[next].focus();
      items[next].scrollIntoView({ block: "nearest" });
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [popKey]);

  /* 弹窗焦点管理（设置及其余 modal）：打开移焦首个可聚焦元素，
     Tab 在弹窗内循环（焦点陷阱），关闭回焦打开前的元素。
     以 DOM 中最后一个 .modal 为最上层，嵌套弹窗（设置里删确认等）自动接管。 */
  /* 状态不在 App 的弹窗（公式/AiAssist/白板选页等，aria-modal 标记）
     靠 DOM 探测纳入焦点陷阱；只在增删节点涉及弹窗时才重查，
     编辑打字的普通 DOM 变更不触发全页查询。 */
  const [domModalOpen, setDomModalOpen] = useState(false);
  useEffect(() => {
    const selector = "[aria-modal='true']";
    const has = () => Boolean(document.querySelector(selector));
    setDomModalOpen(has());
    const involvesModal = (n: Node) =>
      n instanceof Element && (n.matches(selector) || Boolean(n.querySelector(selector)));
    const obs = new MutationObserver((records) => {
      if (records.some((r) => r.type === "attributes" ||
          [...r.addedNodes, ...r.removedNodes].some(involvesModal)))
        setDomModalOpen(has());
    });
    obs.observe(document.body, {
      childList: true, subtree: true,
      attributes: true, attributeFilter: ["aria-modal"],
    });
    return () => obs.disconnect();
  }, []);
  const anyModalOpen = Boolean(
    settingsOpen || importOpen || importReport || templatesOpen ||
    saveTplName !== null || versionPreview || deleteTarget || trashOpen ||
    diaryOpen || connectOpen || clipOpen || quickOpen || snapshotView ||
    shareOpen || ragOpen || paletteOpen || mobileMeOpen || mobileFavOpen ||
    firstRunLocation || migrationLocation || readOnlyLocation || domModalOpen,
  );
  const modalTriggerRef = useRef<HTMLElement | null>(null);
  const modalElRef = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (!anyModalOpen) {
      modalElRef.current = null;
      const active = document.activeElement;
      if ((!active || active === document.body) && modalTriggerRef.current?.isConnected)
        modalTriggerRef.current.focus();
      modalTriggerRef.current = null;
      return;
    }
    /* 懒加载弹窗（设置/剪藏等 Suspense）可能晚一帧挂载，轮询等它出现 */
    let tries = 0;
    const timer = window.setInterval(() => {
      const modals = document.querySelectorAll<HTMLElement>(
        ".modal, .palette, .rag-panel, .share-pop, .mobile-me-sheet, [aria-modal='true']",
      );
      const top = modals[modals.length - 1];
      if (!top || top === modalElRef.current) {
        if (++tries > 40) window.clearInterval(timer);
        return;
      }
      window.clearInterval(timer);
      const active = document.activeElement as HTMLElement | null;
      if (active && active !== document.body && !top.contains(active) &&
          !modalElRef.current?.contains(active))
        modalTriggerRef.current = active;
      modalElRef.current = top;
      if (!top.contains(document.activeElement)) {
        const first = top.querySelector<HTMLElement>(
          "input:not([type='file']):not([hidden]), textarea, select, button:not(:disabled), a[href], [tabindex]:not([tabindex='-1'])",
        );
        (first ?? top).focus();
      }
    }, 50);
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Tab") return;
      const top = modalElRef.current;
      if (!top || !top.isConnected) return;
      const items = [...top.querySelectorAll<HTMLElement>(
        "button:not(:disabled), input:not([type='file']):not([hidden]), textarea, select, a[href], [tabindex]:not([tabindex='-1'])",
      )].filter((el) => el.offsetParent !== null || el === document.activeElement);
      if (!items.length) { e.preventDefault(); return; }
      const first = items[0], last = items[items.length - 1];
      const active = document.activeElement as HTMLElement;
      if (e.shiftKey && (active === first || !top.contains(active))) {
        e.preventDefault(); last.focus();
      } else if (!e.shiftKey && (active === last || !top.contains(active))) {
        e.preventDefault(); first.focus();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [anyModalOpen, settingsOpen, deleteTarget, importOpen, templatesOpen,
      trashOpen, versionPreview, saveTplName, importReport, diaryOpen,
      connectOpen, clipOpen, quickOpen, snapshotView, shareOpen, ragOpen,
      paletteOpen, mobileMeOpen, mobileFavOpen, firstRunLocation,
      migrationLocation, readOnlyLocation, domModalOpen]);

  /* 图床二期：页面有效可见范围（祖先链任一私有/受限即受限，
     外链分流判定用）；单机新附件统一落附件记录 attachment:<id>。 */
  const effectiveVisibility = useCallback(
    (pageId: string | null): PageVisibility => {
      const byId = new Map(pagesRef.current.map((p) => [p.id, p]));
      let cur = pageId ? byId.get(pageId) : undefined;
      const seen = new Set<string>();
      while (cur && !seen.has(cur.id)) {
        seen.add(cur.id);
        if (cur.visibility === "private") return "private";
        if (cur.visibility === "restricted") return "restricted";
        cur = cur.parentId ? byId.get(cur.parentId) : undefined;
      }
      return "workspace";
    },
    [],
  );
  const uploadLocalFile = useCallback(
    async (file: Blob, pageId: string | null): Promise<string> => {
      if (!localRecordStore || !workspace) {
        throw new Error("本地存储未就绪");
      }
      const result = await uploadLocalAttachment(
        localRecordStore,
        workspace.id,
        file,
        effectiveVisibility(pageId),
      );
      if (result.pending) {
        showToast("图床上传失败，图片已存本地");
      } else if (result.diverted) {
        showToast("私有/受限页（或非图片）不走外链，已分流本地/S3");
      }
      return result.ref;
    },
    [workspace, effectiveVisibility], // eslint-disable-line react-hooks/exhaustive-deps
  );

  const toggleFavorite = (id: string) => {
    setFavorites((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      localStorage.setItem("migu-favorites", JSON.stringify([...next]));
      return next;
    });
  };

  const setPageIcon = async (icon: string | null) => {
    if (!selectedId) return;
    setPages((prev) => prev.map((p) => (p.id === selectedId ? { ...p, icon } : p)));
    await storage.updatePage(selectedId, { icon });
    setIconPicker(null);
  };

  const setPageCover = async (cover: string | null) => {
    if (!selectedId) return;
    setPages((prev) =>
      prev.map((p) => (p.id === selectedId ? { ...p, cover } : p)),
    );
    await storage.updatePage(selectedId, { cover });
    setCoverPop(null);
  };

  /** 上传封面：canvas 压缩限宽 1600 后存本地库（data URL 随页面元数据）。 */
  const onCoverFile = (file: File) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      const scale = Math.min(1, 1600 / img.naturalWidth);
      const canvas = document.createElement("canvas");
      canvas.width = Math.round(img.naturalWidth * scale);
      canvas.height = Math.round(img.naturalHeight * scale);
      canvas.getContext("2d")?.drawImage(img, 0, 0, canvas.width, canvas.height);
      if (linkedStorage) {
        canvas.toBlob(
          (blob) => {
            if (!blob) return;
            void linkedStorage.api
              .uploadAttachment(blob)
              .then((url) => {
                const m = url.match(/\/api\/attachments\/([^?]+)/);
                return setPageCover(m ? `attachment:${m[1]}` : url);
              })
              .catch(() => showToast("封面上传失败，检查网络后重试"));
          },
          "image/jpeg",
          0.82,
        );
      } else {
        canvas.toBlob(
          (blob) => {
            if (!blob) return;
            void uploadLocalFile(blob, selectedId)
              .then((ref) => setPageCover(ref))
              .catch(() => showToast("封面保存失败，换一张试试"));
          },
          "image/jpeg",
          0.82,
        );
      }
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      showToast("这张图片读不出来，换一张试试");
    };
    img.src = url;
  };

  const setPageTags = async (tags: string[]) => {
    if (!selectedId) return;
    setPages((prev) =>
      prev.map((p) => (p.id === selectedId ? { ...p, tags } : p)),
    );
    await storage.updatePage(selectedId, { tags });
  };

  /* 反链真数据：打开面板/切页/保存落盘后刷新 */
  useEffect(() => {
    if (!selectedId || railPanel !== "backlinks" || saveState !== "saved") return;
    let cancelled = false;
    void storage
      .getBacklinks(selectedId)
      .then((rows) => {
        if (!cancelled) setBacklinks(rows);
      })
      .catch((e) => logDegraded("反向链接载入失败", e));
    return () => {
      cancelled = true;
    };
  }, [selectedId, railPanel, saveState]);

  /* P2b 评论：切页加载（徽标常驻需要）、联机成员与当前用户（@补全/删自己判定） */
  const loadComments = useCallback(async (pageId: string) => {
    try {
      const threads = await storage.listComments(pageId);
      if (selectedIdRef.current === pageId) setCommentThreads(threads);
    } catch (e) {
      logDegraded("评论载入失败", e);
      if (selectedIdRef.current === pageId) setCommentThreads([]);
    }
  }, []);
  useEffect(() => {
    setPendingBlock(null);
    setFocusThreadId(null);
    if (selectedId) void loadComments(selectedId);
    else setCommentThreads([]);
  }, [selectedId, loadComments]);
  useEffect(() => {
    if (!serverSession || !linkedStorage || !workspace) return;
    let cancelled = false;
    void (async () => {
      try {
        const me = await linkedStorage.api.call<{ user: { id: string } }>(
          "GET", "/api/auth/me",
        );
        if (!cancelled) setCurrentUserId(me.user.id);
        const r = await linkedStorage.api.call<{ members: CommentMember[] }>(
          "GET", `/api/workspaces/${workspace.id}/members`,
        );
        if (!cancelled) setCommentMembers(r.members);
      } catch (e) { logDegraded("成员拉取失败，评论 @ 补全暂不可用", e); }
    })();
    return () => { cancelled = true; };
  }, [workspace]);

  const openComments = (pending: PendingBlockComment | null, focus = true) => {
    setPendingBlock(pending);
    setRailPanel("comments");
    if (focus) setCommentFocusSignal((v) => v + 1);
    if (selectedId) void loadComments(selectedId);
  };
  const commentAction = async (fn: () => Promise<void>) => {
    try {
      await fn();
      if (selectedId) await loadComments(selectedId);
    } catch (e) {
      showToast(humanizeError(e, "评论操作失败"));
    }
  };
  /** 面板块引用点击：滚动定位 + 高亮闪烁原文块。
   *  大页分段模式下目标段可能未挂载，先派发定位事件让分段编辑器
   *  挂载目标段再滚动；无人接管才走 DOM 直查/报已删除。 */
  const locateBlock = (blockId: string) => {
    const detail: { blockId: string; handled?: boolean } = { blockId };
    window.dispatchEvent(new CustomEvent("migu-locate-block", { detail }));
    if (detail.handled) return;
    const el = document.querySelector<HTMLElement>(`[data-id="${blockId}"]`);
    if (!el) {
      showToast("原块已删除");
      return;
    }
    el.scrollIntoView({ behavior: "smooth", block: "center" });
    el.classList.add("mg-block-flash");
    window.setTimeout(() => el.classList.remove("mg-block-flash"), 1800);
  };
  /** 当前文档块 id 集合 + 各块未解决线程数（孤立判定/块标记）。 */
  const liveBlockIds = useMemo(() => {
    const ids = new Set<string>();
    const walk = (blocks: unknown) => {
      if (!Array.isArray(blocks)) return;
      for (const b of blocks as { id?: string; children?: unknown }[]) {
        if (b.id) ids.add(b.id);
        walk(b.children);
      }
    };
    walk(docContent);
    return ids;
  }, [docContent]);
  const blockCommentCounts = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const t of commentThreads) {
      if (t.blockId && !t.resolved) counts[t.blockId] = (counts[t.blockId] ?? 0) + 1;
    }
    return counts;
  }, [commentThreads]);

  useEffect(() => {
    const cover = pages.find((p) => p.id === selectedId)?.cover;
    if (!cover?.startsWith("attachment:")) {
      setResolvedCover(null);
      return;
    }
    let cancelled = false;
    const id = cover.slice("attachment:".length);
    const resolve = linkedStorage
      ? linkedStorage.api.resolveAttachment(id)
      : localRecordStore
        ? resolveDisplayUrl(localRecordStore, id)
        : Promise.resolve(null);
    void resolve.then((url) => {
      if (!cancelled) setResolvedCover(url);
    });
    return () => {
      cancelled = true;
    };
  }, [selectedId, pages]);

  useEffect(() => {
    const onResize = () => setIsMobile(window.innerWidth <= 720);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  /* M3a 移动键盘：visualViewport 算键盘高度，工具栏/底栏随之上移
     （--mg-kb-offset），真机软键盘不遮工具栏；桌面恒 0。 */
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv) return;
    const apply = () => {
      const kb = Math.max(0, window.innerHeight - vv.height - vv.offsetTop);
      document.documentElement.style.setProperty(
        "--mg-kb-offset",
        `${kb > 60 ? kb : 0}px`,
      );
    };
    apply();
    vv.addEventListener("resize", apply);
    vv.addEventListener("scroll", apply);
    return () => {
      vv.removeEventListener("resize", apply);
      vv.removeEventListener("scroll", apply);
      document.documentElement.style.removeProperty("--mg-kb-offset");
    };
  }, []);

  /* M3a 移动手势：左缘右滑开抽屉（页面树）、抽屉开时左滑关；
     横向位移占优且 >56px 才触发，不抢纵向滚动与块拖拽。 */
  const touchRef = useRef<{ x: number; y: number; edge: boolean } | null>(null);
  const onTouchStart = (e: React.TouchEvent) => {
    if (!isMobile) return;
    const t = e.touches[0];
    touchRef.current = { x: t.clientX, y: t.clientY, edge: t.clientX <= 28 };
  };
  const onTouchEnd = (e: React.TouchEvent) => {
    const start = touchRef.current;
    touchRef.current = null;
    if (!isMobile || !start) return;
    const t = e.changedTouches[0];
    const dx = t.clientX - start.x;
    const dy = t.clientY - start.y;
    if (Math.abs(dx) < 56 || Math.abs(dx) < Math.abs(dy) * 1.6) return;
    if (dx > 0 && start.edge && !drawerOpen) setDrawerOpen(true);
    else if (dx < 0 && drawerOpen) setDrawerOpen(false);
  };

  const saveTimer = useRef<number | null>(null);
  const pendingDoc = useRef<{ pageId: string; content: unknown } | null>(null);
  /* 大页输入时 docContent/字数统计的 trailing 同步计时器（见 handleDocChange） */
  const docSyncTimer = useRef<number | null>(null);
  const titleTimer = useRef<number | null>(null);
  const pendingTitle = useRef<{ pageId: string; title: string } | null>(null);
  const titleRef = useRef<HTMLTextAreaElement>(null);
  // 标题里按 Enter 时编辑器可能还没挂载（懒加载分包 + 文档加载），
  // 记下待聚焦页，编辑器出现后补聚焦；否则正文会打进标题里。
  const focusEditorFor = useRef<string | null>(null);
  const focusEditorTimer = useRef<number | null>(null);
  const tryFocusEditor = useCallback((): boolean => {
    const el = document.querySelector<HTMLElement>(
      "[data-testid='editor'] [contenteditable='true']",
    );
    if (!el) return false;
    el.focus();
    return document.activeElement === el;
  }, []);
  const requestEditorFocus = useCallback(
    (pageId: string) => {
      focusEditorFor.current = pageId;
      if (focusEditorTimer.current) window.clearInterval(focusEditorTimer.current);
      /* 焦点转移是异步的（编辑器懒加载/文档挂载）：等待期间快打的字
         若还落在标题里会串进标题。先把标题失焦并拦截可打印键缓冲，
         编辑器聚焦成功后把缓冲文字补插到正文；用户点去别处则放弃缓冲。 */
      let buffered = "";
      let done = false;
      const cleanup = () => {
        window.removeEventListener("keydown", onKey, true);
        if (focusEditorTimer.current) window.clearInterval(focusEditorTimer.current);
        focusEditorTimer.current = null;
        if (focusEditorFor.current === pageId) focusEditorFor.current = null;
      };
      const onKey = (e: KeyboardEvent) => {
        if (done || e.isComposing || e.metaKey || e.ctrlKey || e.altKey) return;
        if (e.key.length === 1) {
          e.preventDefault();
          e.stopPropagation();
          buffered += e.key;
        } else if (e.key === "Backspace") {
          e.preventDefault();
          e.stopPropagation();
          buffered = buffered.slice(0, -1);
        }
      };
      let tries = 0;
      const tick = () => {
        if (done) return;
        const active = document.activeElement;
        if (
          focusEditorFor.current !== pageId ||
          (active !== titleRef.current && active !== document.body &&
            !active?.closest?.("[data-testid='editor']"))
        ) {
          done = true;
          cleanup();
          return;
        }
        if (tryFocusEditor()) {
          done = true;
          cleanup();
          if (buffered) document.execCommand("insertText", false, buffered);
          return;
        }
        if (++tries > 200) { done = true; cleanup(); }
      };
      tick();
      if (!done) {
        titleRef.current?.blur();
        window.addEventListener("keydown", onKey, true);
        focusEditorTimer.current = window.setInterval(tick, 16);
      }
    },
    [tryFocusEditor],
  );

  /* ---------- 初始化 ---------- */
  const initOnce = useRef(false);
  useEffect(() => {
    if (initOnce.current) return;
    initOnce.current = true;
    (async () => {
      await storage.init();
      let ws = await storage.getWorkspace();
      // 首次使用（桌面、尚无工作区、未选过数据位置）：先让用户选
      // 数据存放目录再建工作区；检测到旧版数据时同一弹窗提供一键
      // 导入（选过位置但还没建工作区也弹，不静默丢旧数据）。
      if (isTauri() && !linkedStorage) {
        const loc = await getDataLocation().catch(() => null);
        if (loc && !loc.mobile && loc.readOnly && !ws) {
          // 只读回退且回退位置无工作区：跳过建工作区（写回退库会与
          // 自定义目录真数据分叉，后端也会拒、init 会中断），弹引导
          // 让用户修复目录重启或指向已有数据目录。
          setReadOnlyLocation(loc);
          return;
        }
        // 只读回退期不弹迁移/首启选择（迁移已被禁用，见 DataLocation）；
        // 有工作区时照常只读查看，warning 在下方提示。
        // 旧默认位置有数据、默认已改 ~/Migu 且未处理：先弹迁移提示
        // （不静默搬家；暂不迁移记住已拒绝，不再反复弹）
        if (loc && !loc.mobile && !loc.readOnly && loc.migrationPending) {
          await new Promise<void>((resolve) => {
            firstRunResolve.current = resolve;
            setMigrationLocation(loc);
          });
          setMigrationLocation(null);
        } else if (
          loc &&
          !loc.mobile &&
          !loc.readOnly &&
          (!loc.chosen || (loc.legacyImportAvailable && !ws))
        ) {
          if (ws) {
            void confirmDefaultDataLocation().catch((e) =>
              logDegraded("确认默认数据位置失败", e),
            );
          } else {
            await new Promise<void>((resolve) => {
              firstRunResolve.current = resolve;
              setFirstRunLocation(loc);
            });
            setFirstRunLocation(null);
          }
        }
        if (loc?.warning) showToast(loc.warning);
      }
      if (!ws) ws = await storage.createWorkspace("我的知识库");
      setWorkspace(ws);
      let list = await storage.listPages(ws.id);
      // 单机打开时清理超期回收站（默认 30 天，设置可调/关闭）；
      // 联机由服务端按管理员设置清理，客户端不抢先删。
      if (!linkedStorage) {
        const purged = await purgeExpiredTrashLocal(storage, list);
        if (purged.length) {
          const gone = new Set(purged);
          list = list.filter((p) => !gone.has(p.id));
        }
      }
      setPages(list);
      // 单机快照自动清理（保留天数默认关）：打开应用时一轮，不阻塞
      // 首屏。回收站保留走上方既有机制；联机由服务端每日执行。
      if (!serverSession && hasLocalStorageOps(storage)) {
        const retention = loadLocalStorageSettings();
        if (retention.snapshotRetentionDays) {
          void storage
            .storageCleanup(ws.id, {
              expiredSnapshots: true,
              snapshotMaxAgeDays: retention.snapshotRetentionDays,
              orphanAttachments: true,
              orphanGraceHours: 24,
            })
            .catch((e) => logDegraded("单机自动清理失败", e));
        }
      }
      const first = list
        .filter((p) => p.deletedAt === null && p.parentId === null && p.kind !== "row")
        .sort((a, b) => a.sortOrder - b.sortOrder)[0];
      if (first) setSelectedId(first.id);
      // 图床待同步补传（单机）：后台跑，不阻塞首屏
      if (localRecordStore) {
        void retryPendingUploads(localRecordStore)
          .then((r) => {
            if (r.done > 0) showToast(`图床待同步已补传 ${r.done} 张`);
          })
          .catch((e) => logDegraded("图床待同步补传失败", e));
      }
    })();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const reloadPagesRef = useRef<() => Promise<void>>(async () => {});
  /* M2b 元数据事件：他人改页面树/数据库 → 重拉；重连 → 重放离线队列+全量镜像 */
  useEffect(() => {
    if (!serverSession || !linkedStorage) return;
    linkedStorage.api.onQueueChange = setPendingSync;
    let disconnect: (() => void) | undefined;
    let cancelled = false;
    // collab（yjs/hocuspocus）只在联机时载入，不进单机首屏
    void import("./sync/collab").then(({ connectEvents, userColor }) => {
      if (cancelled) return;
      disconnect = connectEvents(serverSession, CLIENT_ID, {
      onStatus: (online) => {
        setEventsOnline(online);
        if (online) {
          void linkedStorage.api.flushQueue();
          void linkedStorage.mirrorAll();
        }
      },
      onEvent: (event) => {
        if (event.type === "presence" && event.users) {
          setPresenceUsers(
            event.users.map((u) => ({
              id: u.id,
              name: u.name || u.email.split("@")[0],
              color: userColor(u.email),
            })),
          );
        }
        if (event.type === "meta" && event.origin !== CLIENT_ID) {
          void reloadPagesRef.current();
          setDbRefreshKey((v) => v + 1);
        }
        // P2b 评论实时：他人新评论/解决/删除 → 面板与徽标即时更新
        if (
          event.type === "meta" &&
          event.kind === "comment" &&
          event.origin !== CLIENT_ID &&
          event.id &&
          event.id === selectedIdRef.current
        ) {
          void storage
            .listComments(event.id)
            .then((threads) => {
              if (selectedIdRef.current === event.id) setCommentThreads(threads);
            })
            .catch((e) => logDegraded("评论实时刷新失败", e));
        }
      },
      });
    });
    return () => {
      cancelled = true;
      disconnect?.();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /* ---------- 选中页面时加载文档 ---------- */
  useEffect(() => {
    if (!selectedId) {
      setDocReadyFor(null);
      return;
    }
    let cancelled = false;
    (async () => {
      await flushDoc();
      const doc = await storage.getPageDoc(selectedId);
      if (cancelled) return;
      setDocContent(doc?.content ?? null);
      setDocReadyFor(selectedId);
      setHeadings([]);
      setPageStats({ ...computeStats(doc?.content), docUpdatedAt: doc?.updatedAt ?? null });
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedId]);

  useEffect(() => {
    // 标题 input 随页面元数据即渲染，不等文档加载（此前等 docReady，
    // 加载期间敲的字全被吞）；input 挂载后立刻 focus
    if (focusTitleFor && focusTitleFor === selectedId && titleRef.current) {
      titleRef.current.focus();
      setFocusTitleFor(null);
    }
  }, [focusTitleFor, selectedId]);

  /* 标题多行自适应高度：长标题换行显示，不单行截断（P2） */
  const selectedTitle = pages.find((p) => p.id === selectedId)?.title ?? "";
  useEffect(() => {
    const el = titleRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight}px`;
  }, [selectedTitle, selectedId]);

  const flushDoc = useCallback(async () => {
    if (saveTimer.current) {
      window.clearTimeout(saveTimer.current);
      saveTimer.current = null;
    }
    const pending = pendingDoc.current;
    if (pending) {
      pendingDoc.current = null;
      try {
        await storage.savePageDoc({
          pageId: pending.pageId,
          content: pending.content,
          yjsState: null,
          updatedAt: Date.now(),
        });
        /* P2c 问答索引：保存成功后防抖增量重嵌该页
           （未配置嵌入/AI 关时 rag 内部跳过，失败静默不打扰编辑） */
        const meta = pagesRef.current.find((p) => p.id === pending.pageId);
        if (meta) {
          void import("./ai/rag").then(({ schedulePageReindex }) =>
            schedulePageReindex(meta, pending.content, {
              api: linkedStorage?.api ?? null,
              workspaceId: meta.workspaceId,
            }),
          );
        }
        if (!pendingDoc.current && !pendingTitle.current) setSaveState("saved");
      } catch (e) {
        // viewer 只读页的同步回声不该报错；其余保存失败如实提示，
        // 且保留 pending 定时重试——绝不假报「已保存」
        if ((e as { status?: number }).status === 403) {
          if (!pendingDoc.current && !pendingTitle.current) setSaveState("saved");
        } else {
          if (!pendingDoc.current) pendingDoc.current = pending;
          setSaveState("error");
          showToast("保存失败，内容已保留，将自动重试");
          if (saveTimer.current) window.clearTimeout(saveTimer.current);
          saveTimer.current = window.setTimeout(() => void flushDoc(), 5000);
        }
      }
    }
  }, [showToast]);

  const flushTitle = useCallback(async () => {
    if (titleTimer.current) {
      window.clearTimeout(titleTimer.current);
      titleTimer.current = null;
    }
    const pending = pendingTitle.current;
    if (!pending) return;
    pendingTitle.current = null;
    try {
      await storage.updatePage(pending.pageId, { title: pending.title });
      if (!pendingDoc.current && !pendingTitle.current) setSaveState("saved");
    } catch {
      if (!pendingTitle.current) pendingTitle.current = pending;
      setSaveState("error");
      showToast("标题保存失败，将自动重试");
      titleTimer.current = window.setTimeout(() => void flushTitle(), 5000);
    }
  }, [showToast]);

  /* 有未落盘内容（防抖中/保存失败待重试）时关页面先拦截提示 */
  useEffect(() => {
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      if (pendingDoc.current || pendingTitle.current) {
        e.preventDefault();
        e.returnValue = "";
      }
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, []);

  const handleDocChange = useCallback(
    (content: unknown) => {
      if (!selectedId) return;
      pendingDoc.current = { pageId: selectedId, content };
      /* 大页（>2000 顶层块）每键同步 docContent 会让整 App 重渲染 +
         全文统计/块 id 集合重算，输入延迟随页大小线性恶化。pendingDoc
         与保存防抖照常每键更新（数据链不变），docContent/统计改为
         停键后 trailing 同步；切页后旧计时器以 pageId 守卫
         作废，绝不把旧页内容写进新页状态。 */
      const isLargeDoc = Array.isArray(content) && content.length > 2000;
      if (isLargeDoc) {
        const pageId = selectedId;
        if (docSyncTimer.current) window.clearTimeout(docSyncTimer.current);
        docSyncTimer.current = window.setTimeout(() => {
          docSyncTimer.current = null;
          if (selectedIdRef.current !== pageId) return;
          const latest = pendingDoc.current?.pageId === pageId
            ? pendingDoc.current.content
            : content;
          setDocContent(latest);
          setPageStats({ ...computeStats(latest), docUpdatedAt: Date.now() });
        }, 1600);
      } else {
        setDocContent(content);
        setPageStats({ ...computeStats(content), docUpdatedAt: Date.now() });
      }
      setSaveState("saving");
      if (saveTimer.current) window.clearTimeout(saveTimer.current);
      /* 大页整页保存（结构化克隆+链接提取+字数）是主线程尖峰，
         期 B 增量保存根治前先把防抖拉到停键 1.5s，减少与续打
         碰撞；pendingDoc/切页 flush/关页拦截不变，不丢数据。 */
      saveTimer.current = window.setTimeout(
        () => void flushDoc(),
        isLargeDoc ? 1500 : 600,
      );
    },
    [selectedId, flushDoc],
  );

  /* ---------- 页面 CRUD ---------- */
  const alivePages = useMemo(() => pages.filter((p) => p.deletedAt === null), [pages]);
  const trashPages = useMemo(
    () =>
      pages
        .filter((p) => p.deletedAt !== null)
        .sort((a, b) => (b.deletedAt ?? 0) - (a.deletedAt ?? 0)),
    [pages],
  );
  const selected = alivePages.find((p) => p.id === selectedId) ?? null;

  const tree = useMemo(() => buildTree(pages), [pages]);

  const recentPages = useMemo(
    () =>
      alivePages
        .filter((p) => p.id !== selectedId && p.kind !== "row")
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .slice(0, 5),
    [alivePages, selectedId],
  );

  const favPages = useMemo(
    () =>
      alivePages
        .filter((p) => favorites.has(p.id) && p.kind !== "row")
        .sort((a, b) => a.createdAt - b.createdAt),
    [alivePages, favorites],
  );

  const createPage = async (parentId: string | null) => {
    if (!workspace) return;
    const page = await storage.createPage({ workspaceId: workspace.id, parentId });
    setPages((prev) => [...prev, page]);
    setSelectedId(page.id);
    setFocusTitleFor(page.id);
    setDrawerOpen(false);
  };

  const createDatabase = async () => {
    if (!workspace) return;
    const page = await storage.createPage({
      workspaceId: workspace.id,
      parentId: null,
      kind: "database",
      title: "未命名数据库",
    });
    setPages((prev) => [...prev, page]);
    setSelectedId(page.id);
    setDrawerOpen(false);
  };

  /** 技能页（kind=skill）：SKILL.md 骨架预填，编辑器照常编辑；执行宿主二期。 */
  const createWhiteboard = async () => {
    if (!workspace) return;
    const page = await storage.createPage({
      workspaceId: workspace.id, parentId: null, kind: "whiteboard", title: "未命名白板",
    });
    setPages((prev) => [...prev, page]);
    setSelectedId(page.id);
    setDrawerOpen(false);
  };

  const createSkillPage = async () => {
    if (!workspace) return;
    const page = await storage.createPage({
      workspaceId: workspace.id,
      parentId: null,
      kind: "skill",
      title: "未命名技能",
    });
    await storage.savePageDoc({
      pageId: page.id,
      content: skillPageBlocks(),
      yjsState: null,
      updatedAt: Date.now(),
    });
    setPages((prev) => [...prev, page]);
    setSelectedId(page.id);
    setDrawerOpen(false);
  };

  /* ---------- P3b PDF 导入 / 批注转笔记 ---------- */
  const pdfInputRef = useRef<HTMLInputElement>(null);
  const importPdf = async (file: File) => {
    if (!workspace) return;
    if (!/\.pdf$/i.test(file.name) && file.type !== "application/pdf") {
      showToast("只支持导入 PDF 文件");
      return;
    }
    try {
      const bytes = await file.arrayBuffer();
      const attachmentId = await storage.putAttachment(bytes, "application/pdf");
      const title = file.name.replace(/\.pdf$/i, "");
      const page = await storage.createPage({
        workspaceId: workspace.id, parentId: null, kind: "pdf", title,
      });
      await storage.updatePage(page.id, { pdfAttachmentId: attachmentId, icon: "📕" });
      setPages((prev) => [...prev, { ...page, pdfAttachmentId: attachmentId, icon: "📕" }]);
      setSelectedId(page.id);
      setDrawerOpen(false);
      showToast(`已导入 PDF《${title}》`);
    } catch (e) {
      showToast(humanizeError(e, "PDF 导入失败"));
    }
  };

  /** 批注一键转笔记页：引用原文 + 笔记 + 回链 PDF 页（双链）。 */
  const createNoteFromAnnotation = async (pdfPageMeta: PageMeta, ann: PdfAnnotation) => {
    if (!workspace) return;
    const note = await storage.createPage({
      workspaceId: workspace.id, parentId: null,
      title: `《${pdfPageMeta.title || "PDF"}》第 ${ann.pdfPage} 页批注`,
    });
    const text = (t: string) => [{ type: "text", text: t, styles: {} }];
    const blocks: unknown[] = [
      { id: crypto.randomUUID(), type: "quote", props: {}, content: text(ann.quote), children: [] },
    ];
    if (ann.note.trim()) {
      blocks.push({ id: crypto.randomUUID(), type: "paragraph", props: {}, content: text(ann.note.trim()), children: [] });
    }
    blocks.push({
      id: crypto.randomUUID(), type: "paragraph", props: {},
      content: [
        { type: "text", text: `出处：第 ${ann.pdfPage} 页 · `, styles: {} },
        { type: "pageLink", props: { pageId: pdfPageMeta.id } },
      ],
      children: [],
    });
    await storage.savePageDoc({ pageId: note.id, content: blocks, yjsState: null, updatedAt: Date.now() });
    setPages((prev) => [...prev, note]);
    setSelectedId(note.id);
    showToast("已转成笔记页");
  };

  /* ---------- P2b 剪藏 / 收件箱 / 快速记录 ---------- */

  const inboxPage = useMemo(
    () =>
      alivePages.find(
        (pg) =>
          pg.parentId === null &&
          pg.kind === "page" &&
          (pg.tags ?? []).includes("收件箱"),
      ) ?? null,
    [alivePages],
  );
  const inboxEntries = useMemo(
    () =>
      inboxPage
        ? alivePages
            .filter((pg) => pg.parentId === inboxPage.id && pg.kind === "page")
            .sort((a, b) => b.createdAt - a.createdAt)
        : [],
    [alivePages, inboxPage],
  );

  const openClip = (url = "") => {
    setClipInitialUrl(url);
    setClipOpen(true);
    setDrawerOpen(false);
  };

  /**
   * bookmarklet 入口：?clip=<url> 只预填、不自动剪（安全加固批行为变化）。
   * 任意站点都能拼 ?clip= 链接诱导已登录用户打开，自动开剪等于替攻击者
   * 发起服务端抓取；须用户在对话框里看清链接、亲手点「剪藏」才执行。
   */
  const clipParamHandled = useRef(false);
  useEffect(() => {
    if (clipParamHandled.current) return;
    clipParamHandled.current = true;
    const target = new URLSearchParams(window.location.search).get("clip");
    if (target) {
      window.history.replaceState(null, "", window.location.pathname);
      openClip(target);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const doClip = async (url: string, snapshot: boolean) => {
    if (!linkedStorage) throw new Error("剪藏需要连接服务端");
    const r = await linkedStorage.api.clipUrl(url, snapshot);
    await reloadPages();
    setSelectedId(r.page.id);
    setDrawerOpen(false);
    showToast(
      `已剪藏「${r.page.title || "无标题"}」` +
        (r.images.stored ? `，${r.images.stored} 张图片已存附件` : "") +
        (r.snapshotAttachmentId ? "，原文快照已保存" : ""),
    );
  };

  /**
   * 查看原文快照：沙箱 iframe srcdoc 打开（安全加固批）。
   * 此前 blob: URL 新窗口打开——blob 与应用同源，快照 HTML 一旦清洗
   * 漏网即可同源脚本读 token/调 API。现在 sandbox=""（无 allow-scripts、
   * 无 allow-same-origin）的不透明源 iframe 里渲染，脚本不执行、
   * 摸不到应用的存储与 DOM；清洗器 + 服务端 CSP 为另外两层。
   */
  const openSnapshot = async (page: PageMeta) => {
    if (!linkedStorage) {
      showToast("快照存在服务端，连接服务端后可查看");
      return;
    }
    try {
      const html = await linkedStorage.api.fetchSnapshotHtml(page.id);
      setSnapshotView({ title: page.title || "原文快照", html });
    } catch (e) {
      showToast(humanizeError(e, "快照打开失败"));
    }
  };

  /** 收件箱：自动建（📥 + 标签「收件箱」标记 + 置顶排序），速记条目为其子页。 */
  const ensureInbox = async (): Promise<PageMeta> => {
    if (inboxPage) return inboxPage;
    if (!workspace) throw new Error("工作区还没准备好");
    // 竞态兜底：收件箱已建但标签补丁还没进 state 时收养它，不重复建
    const adopted = alivePages.find(
      (pg) => pg.parentId === null && pg.kind === "page" && pg.title === "收件箱",
    );
    if (adopted) {
      const patch = { icon: "📥", tags: ["收件箱"] };
      await storage.updatePage(adopted.id, patch);
      const inbox = { ...adopted, ...patch };
      setPages((prev) => prev.map((pg) => (pg.id === inbox.id ? inbox : pg)));
      return inbox;
    }
    const page = await storage.createPage({
      workspaceId: workspace.id,
      parentId: null,
      title: "收件箱",
    });
    const rootOrders = alivePages
      .filter((pg) => pg.parentId === null && pg.kind !== "row")
      .map((pg) => pg.sortOrder);
    const patch = {
      icon: "📥",
      tags: ["收件箱"],
      sortOrder: (rootOrders.length ? Math.min(...rootOrders) : 0) - 1,
    };
    await storage.updatePage(page.id, patch);
    await storage.savePageDoc({
      pageId: page.id,
      content: [
        {
          id: `inbox-intro-${page.id}`,
          type: "quote",
          props: {},
          content: [
            {
              type: "text",
              text: "速记先落这里，不用想标题和分类。整理时把条目一键转独立页，或删掉。",
              styles: {},
            },
          ],
          children: [],
        },
      ],
      yjsState: null,
      updatedAt: Date.now(),
    });
    const inbox = { ...page, ...patch };
    // 去重入 state：期间 reloadPages 可能已把未打补丁版拉进来
    setPages((prev) =>
      prev.some((pg) => pg.id === inbox.id)
        ? prev.map((pg) => (pg.id === inbox.id ? inbox : pg))
        : [...prev, inbox],
    );
    return inbox;
  };

  const openInbox = async () => {
    try {
      const inbox = await ensureInbox();
      setSelectedId(inbox.id);
      setDrawerOpen(false);
    } catch (e) {
      showToast(humanizeError(e, "收件箱打开失败"));
    }
  };

  /** 速记存入收件箱：条目为子页，带时间戳块；转独立页=移出收件箱。 */
  const saveQuickNote = async (text: string) => {
    if (!workspace) throw new Error("工作区还没准备好");
    const inbox = await ensureInbox();
    const title = text.split("\n")[0].slice(0, 60);
    const entry = await storage.createPage({
      workspaceId: workspace.id,
      parentId: inbox.id,
      title,
    });
    const stamp = new Date().toLocaleString("zh-CN", {
      year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", hour12: false,
    });
    await storage.savePageDoc({
      pageId: entry.id,
      content: [
        {
          id: `quick-stamp-${entry.id}`,
          type: "quote",
          props: {},
          content: [{ type: "text", text: `🕐 ${stamp} 速记`, styles: {} }],
          children: [],
        },
        ...text.split("\n").map((line, i) => ({
          id: `quick-body-${entry.id}-${i}`,
          type: "paragraph",
          props: {},
          content: [{ type: "text", text: line, styles: {} }],
          children: [],
        })),
      ],
      yjsState: null,
      updatedAt: Date.now(),
    });
    setPages((prev) =>
      prev.some((pg) => pg.id === entry.id) ? prev : [...prev, entry],
    );
  };

  const convertInboxEntry = async (entry: PageMeta) => {
    await storage.updatePage(entry.id, { parentId: null });
    setPages((prev) =>
      prev.map((pg) => (pg.id === entry.id ? { ...pg, parentId: null } : pg)),
    );
    showToast(`「${entry.title || "无标题"}」已转独立页`);
  };
  const deleteInboxEntry = async (entry: PageMeta) => {
    const deletedAt = Date.now();
    await storage.updatePage(entry.id, { deletedAt });
    setPages((prev) =>
      prev.map((pg) => (pg.id === entry.id ? { ...pg, deletedAt } : pg)),
    );
    showToast("已移入回收站");
  };

  /* ---------- P3a 日记与每日笔记 ---------- */

  /** 日记归档父页（📔 + 标签「日记」标记，与收件箱同款收养逻辑）。 */
  const ensureDiaryRoot = async (): Promise<PageMeta> => {
    const existing = alivePages.find(
      (pg) =>
        pg.parentId === null &&
        pg.kind === "page" &&
        (pg.tags ?? []).includes(DIARY_TAG) &&
        diaryDateOf(pg) === null,
    );
    if (existing) return existing;
    if (!workspace) throw new Error("工作区还没准备好");
    const page = await storage.createPage({
      workspaceId: workspace.id,
      parentId: null,
      title: "日记",
    });
    const patch = { icon: "📔", tags: [DIARY_TAG] };
    await storage.updatePage(page.id, patch);
    const root = { ...page, ...patch };
    setPages((prev) =>
      prev.some((pg) => pg.id === root.id)
        ? prev.map((pg) => (pg.id === root.id ? root : pg))
        : [...prev, root],
    );
    return root;
  };

  /** 打开某日日记：不存在则按「日记 → 年月 → 日记页」归档创建并预填模板。 */
  const openDiaryDate = async (key: string): Promise<PageMeta> => {
    const existing = alivePages.find(
      (pg) =>
        pg.kind === "page" &&
        (pg.tags ?? []).includes(DIARY_TAG) &&
        diaryDateOf(pg) === key,
    );
    if (existing) {
      setSelectedId(existing.id);
      setDrawerOpen(false);
      return existing;
    }
    if (!workspace) throw new Error("工作区还没准备好");
    const root = await ensureDiaryRoot();
    const [year, month] = key.split("-");
    const monthTitle = `${year}年${Number(month)}月`;
    let monthPage = alivePages.find(
      (pg) => pg.parentId === root.id && pg.title === monthTitle,
    );
    const created: PageMeta[] = [];
    if (!monthPage) {
      monthPage = await storage.createPage({
        workspaceId: workspace.id,
        parentId: root.id,
        title: monthTitle,
      });
      created.push(monthPage);
    }
    const page = await storage.createPage({
      workspaceId: workspace.id,
      parentId: monthPage.id,
      title: diaryTitle(key),
    });
    const patch = { icon: "📔", tags: [DIARY_TAG, key] };
    await storage.updatePage(page.id, patch);
    await storage.savePageDoc({
      pageId: page.id,
      content: diaryTemplateBlocks(key),
      yjsState: null,
      updatedAt: Date.now(),
    });
    const diary = { ...page, ...patch };
    setPages((prev) => {
      const ids = new Set(prev.map((pg) => pg.id));
      return [
        ...prev,
        ...created.filter((pg) => !ids.has(pg.id)),
        ...(ids.has(diary.id) ? [] : [diary]),
      ];
    });
    setSelectedId(diary.id);
    setDrawerOpen(false);
    return diary;
  };

  /** 心情/习惯打卡：tags 前缀存储，心情单选互斥。 */
  const toggleDiaryTag = (
    page: PageMeta,
    tag: string,
    exclusivePrefix?: string,
  ) => {
    const current = page.tags ?? [];
    const next = current.includes(tag)
      ? current.filter((t) => t !== tag)
      : [
          ...current.filter(
            (t) => !exclusivePrefix || !t.startsWith(exclusivePrefix),
          ),
          tag,
        ];
    void storage.updatePage(page.id, { tags: next });
    setPages((prev) =>
      prev.map((pg) => (pg.id === page.id ? { ...pg, tags: next } : pg)),
    );
  };

  /** 快速记录直达今日日记：时间戳段落追加到日记末尾。 */
  const appendToTodayDiary = async (text: string) => {
    const key = diaryDateKey(new Date());
    await flushDoc();
    const diary = await openDiaryDate(key);
    const doc = await storage.getPageDoc(diary.id);
    const blocks = Array.isArray(doc?.content) ? [...doc.content] : [];
    const stamp = new Date().toLocaleTimeString("zh-CN", {
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    });
    const now = Date.now();
    blocks.push(
      {
        id: `diary-quick-stamp-${now}`,
        type: "quote",
        props: {},
        content: [{ type: "text", text: `🕐 ${stamp} 速记`, styles: {} }],
        children: [],
      },
      ...text.split("\n").map((line, i) => ({
        id: `diary-quick-${now}-${i}`,
        type: "paragraph",
        props: {},
        content: [{ type: "text", text: line, styles: {} }],
        children: [],
      })),
    );
    await storage.savePageDoc({
      pageId: diary.id,
      content: blocks,
      yjsState: doc?.yjsState ?? null,
      updatedAt: now,
    });
    // 日记页若已打开，通知编辑器整页替换（CRDT 操作，联机同步）
    window.dispatchEvent(
      new CustomEvent("migu-restore-doc", {
        detail: { pageId: diary.id, content: blocks },
      }),
    );
    setDocContent(blocks);
    showToast("已追加到今日日记");
  };

  /* ---------- M1c 导入导出 / 版本 / 模板 ---------- */

  const doExportPage = async (format: "md" | "html") => {
    if (!selected) return;
    // 手势内先选保存位置，再 flush/生成（附件内嵌耗时不让 picker 过期）
    const prepared = prepareSave(`${safeName(selected.title)}.${format}`);
    try {
      await flushDoc();
      const { exportPage } = await import("./io/transfer");
      const { describeSaveResult } = await import("./io/save");
      const result = await exportPage(storage, selected, pages, format, {
        prepared,
        expandExternalUrl: localRecordStore
          ? (id) => expandableUrl(localRecordStore, id)
          : undefined,
        attachmentBytes: localRecordStore
          ? (id) => getAttachmentBytes(localRecordStore, id)
          : undefined,
      });
      showToast(
        describeSaveResult(result, `${selected.title || "无标题"}.${format}`),
      );
    } catch (e) {
      showToast(humanizeError(e, "导出失败"));
    }
  };

  const doExportPdf = async () => {
    if (!selected) return;
    // 同步开窗保住用户手势，await 后再 open 会被弹窗拦截
    const win = window.open("", "_blank");
    await flushDoc();
    try {
      const { exportPagePdf } = await import("./io/pdf");
      const result = await exportPagePdf(storage, selected, pages, win, {
        expandExternalUrl: localRecordStore
          ? (id) => expandableUrl(localRecordStore, id)
          : undefined,
        attachmentBytes: localRecordStore
          ? (id) => getAttachmentBytes(localRecordStore, id)
          : undefined,
      });
      if (result === "print") {
        showToast("已打开打印窗口，在打印对话框选「另存为 PDF」");
      } else if (result.save.status === "cancelled") {
        showToast("已取消导出");
      } else {
        const { describeSaveResult } = await import("./io/save");
        showToast(
          `弹窗被拦截，${describeSaveResult(result.save, `${selected.title || "无标题"}-打印.html`)}，打开后打印另存为 PDF`,
        );
      }
    } catch (e) {
      showToast(humanizeError(e, "PDF 导出失败"));
    }
  };

  const doExportWorkspace = async () => {
    if (!workspace) return;
    // 手势内先选保存位置再打包：ZIP 打包耗时会让 picker 激活过期
    const prepared = prepareSave(`${safeName(workspace.name)}-导出.zip`);
    try {
      const ready = await prepared;
      if (ready.cancelled) {
        showToast("已取消导出");
        return;
      }
      await flushDoc();
      const { exportWorkspace } = await import("./io/transfer");
      const { blob, filename, pageCount, attachmentsPackaged, attachmentFailures } =
        await exportWorkspace(storage, workspace.name, pages, {
          keepExternal: loadImgHostSettings().exportKeepExternal,
          attachmentBytes: localRecordStore
            ? (id) => getAttachmentBytes(localRecordStore, id)
            : undefined,
          expandExternalUrl: localRecordStore
            ? (id) => expandableUrl(localRecordStore, id)
            : undefined,
        });
      const result = await ready.save(blob);
      if (result.status === "cancelled") {
        showToast("已取消导出");
        return;
      }
      const where =
        result.via === "dialog" && result.path
          ? `，已保存到 ${result.path}`
          : result.via === "download"
            ? isTauri()
              ? "（保存对话框不可用，已按下载方式保存）"
              : "（保存位置由浏览器决定，可在浏览器设置里开启下载前询问）"
            : "";
      showToast(
        (attachmentFailures.length
          ? `已导出工作区（${pageCount} 页，附件打包 ${attachmentsPackaged} 个，` +
              `${attachmentFailures.length} 个失败，见 ZIP 内「导出失败报告.txt」）`
          : `已导出工作区（${pageCount} 页` +
              `${attachmentsPackaged ? `，附件打包 ${attachmentsPackaged} 个` : ""}）`) +
          where,
      );
    } catch (e) {
      showToast(humanizeError(e, "导出工作区失败"));
    }
  };

  const finishImport = async (report: ImportReport) => {
    setImportOpen(false);
    setImportReport(report);
    await reloadPages();
  };

  const onImportFiles = async (files: File[], kind: "md" | "dir" | "zip") => {
    if (!workspace || files.length === 0) return;
    try {
      const { importZipFile, importEntries, filesToEntries } =
        await import("./io/transfer");
      const report =
        kind === "zip"
          ? await importZipFile(storage, workspace.id, files[0], pages)
          : await importEntries(
              storage,
              workspace.id,
              await filesToEntries(files),
              pages,
            );
      await finishImport(report);
    } catch (err) {
      setImportOpen(false);
      setImportReport({
        source: null,
        attachments: 0,
        createdPages: 0,
        createdDatabases: 0,
        createdRows: 0,
        failed: [
          {
            name: files[0]?.name ?? "导入文件",
            reason: humanizeError(err, "导入失败"),
          },
        ],
        skipped: [],
        details: [],
      });
    }
  };

  const openHistory = async () => {
    if (!selected) return;
    await flushDoc();
    setRailPanel("history");
    setVersions(await storage.listVersions(selected.id));
  };

  const restoreVersion = async (version: PageVersion) => {
    if (!selected) return;
    await flushDoc();
    await storage.createVersion(selected.id); // 恢复前自动备份当前
    if (linkedStorage) {
      window.dispatchEvent(
        new CustomEvent("migu-restore-doc", {
          detail: { pageId: selected.id, content: version.content },
        }),
      );
      setVersionPreview(null);
      setVersions(await storage.listVersions(selected.id));
      showToast("已恢复到该版本（恢复前内容已备份）");
      return;
    }
    await storage.savePageDoc({
      pageId: selected.id,
      content: version.content,
      yjsState: null,
      updatedAt: Date.now(),
    });
    setDocContent(version.content);
    setDocEpoch((v) => v + 1);
    setPageStats({ ...computeStats(version.content), docUpdatedAt: Date.now() });
    setVersionPreview(null);
    setVersions(await storage.listVersions(selected.id));
    showToast("已恢复到该版本（恢复前内容已备份）");
  };

  const openTemplates = async () => {
    setUserTemplates(await storage.listTemplates());
    setTemplatesOpen(true);
  };

  const createFromTemplate = async (
    title: string,
    icon: string | null,
    content: unknown,
  ) => {
    if (!workspace) return;
    const dateStr = new Date().toLocaleDateString("zh-CN", {
      year: "numeric",
      month: "long",
      day: "numeric",
    });
    const page = await storage.createPage({
      workspaceId: workspace.id,
      parentId: null,
      title: title.replace("{date}", dateStr),
    });
    if (icon) await storage.updatePage(page.id, { icon });
    await storage.savePageDoc({
      pageId: page.id,
      content: structuredClone(content),
      yjsState: null,
      updatedAt: Date.now(),
    });
    setPages((prev) => [...prev, { ...page, icon }]);
    setTemplatesOpen(false);
    setSelectedId(page.id);
    setDrawerOpen(false);
  };

  const saveAsTemplate = async () => {
    if (!selected || saveTplName === null) return;
    await flushDoc();
    const doc = await storage.getPageDoc(selected.id);
    await storage.saveTemplate({
      name: saveTplName.trim() || selected.title || "未命名模板",
      icon: selected.icon,
      content: doc?.content ?? [],
    });
    setSaveTplName(null);
    showToast("已存为模板");
  };

  const reloadPages = useCallback(async () => {
    if (!workspace) return;
    setPages(await storage.listPages(workspace.id));
  }, [workspace]);
  reloadPagesRef.current = reloadPages;

  const renamePage = async (id: string, title: string) => {
    setPages((prev) => prev.map((p) => (p.id === id ? { ...p, title } : p)));
    await storage.updatePage(id, { title });
  };

  const descendantsOf = (id: string): string[] => {
    const result: string[] = [];
    const walk = (parentId: string) => {
      for (const p of pages.filter((x) => x.parentId === parentId)) {
        result.push(p.id);
        walk(p.id);
      }
    };
    walk(id);
    return result;
  };

  const confirmDelete = async () => {
    if (!deleteTarget) return;
    const ids = [
      deleteTarget.id,
      ...descendantsOf(deleteTarget.id),
      // 删数据库页连带其行页（回收站可逐个恢复）
      ...pages.filter((p) => p.databaseId === deleteTarget.id).map((p) => p.id),
    ];
    const now = Date.now();
    for (const id of ids) await storage.updatePage(id, { deletedAt: now });
    const next = pages.map((p) => (ids.includes(p.id) ? { ...p, deletedAt: now } : p));
    setPages(next);
    if (selectedId && ids.includes(selectedId)) {
      const fallback = next
        .filter((p) => p.deletedAt === null && p.parentId === null && p.kind !== "row")
        .sort((a, b) => a.sortOrder - b.sortOrder)[0];
      setSelectedId(fallback?.id ?? null);
    }
    setDeleteTarget(null);
  };

  const restorePage = async (page: PageMeta) => {
    const parentAlive =
      page.parentId !== null &&
      pages.some((p) => p.id === page.parentId && p.deletedAt === null);
    const patch = { deletedAt: null, parentId: parentAlive ? page.parentId : null };
    await storage.updatePage(page.id, patch);
    setPages((prev) => prev.map((p) => (p.id === page.id ? { ...p, ...patch } : p)));
  };

  const purgePage = async (page: PageMeta) => {
    await storage.purgePage(page.id);
    setPages((prev) => prev.filter((p) => p.id !== page.id));
  };

  const movePage = async (dragId: string, targetId: string, pos: "before" | "inside" | "after") => {
    const drag = pages.find((p) => p.id === dragId);
    const target = pages.find((p) => p.id === targetId);
    if (!drag || !target) return;
    if (descendantsOf(dragId).includes(targetId)) return; // 不能拖进自己的子孙
    const newParentId = pos === "inside" ? target.id : target.parentId;
    const siblings = alivePages
      .filter((p) => p.parentId === newParentId && p.id !== dragId)
      .sort((a, b) => a.sortOrder - b.sortOrder || a.createdAt - b.createdAt);
    let insertAt = siblings.length;
    if (pos !== "inside") {
      const idx = siblings.findIndex((p) => p.id === targetId);
      insertAt = pos === "before" ? idx : idx + 1;
    }
    siblings.splice(insertAt, 0, { ...drag, parentId: newParentId });
    const updates = siblings.map((p, i) => ({ id: p.id, parentId: newParentId, sortOrder: i }));
    setPages((prev) =>
      prev.map((p) => {
        const u = updates.find((x) => x.id === p.id);
        return u ? { ...p, parentId: u.parentId, sortOrder: u.sortOrder } : p;
      }),
    );
    for (const u of updates) {
      await storage.updatePage(u.id, { parentId: u.parentId, sortOrder: u.sortOrder });
    }
  };

  const breadcrumb = useMemo(() => {
    if (!selected) return [] as PageMeta[];
    const byId = new Map(alivePages.map((p) => [p.id, p]));
    const parts: PageMeta[] = [];
    if (selected.kind === "row" && selected.databaseId) {
      const db = byId.get(selected.databaseId);
      if (db) parts.push(db);
      parts.push(selected);
      return parts;
    }
    let cur: PageMeta | undefined = selected;
    while (cur) {
      parts.unshift(cur);
      cur = cur.parentId ? byId.get(cur.parentId) : undefined;
    }
    return parts;
  }, [selected, alivePages]);

  const appClass =
    "app" +
    (selected && railPanel ? " rail-open" : "") +
    (railPanel === "comments" ? " comments-open" : "") +
    (selected ? "" : " no-rail") +
    (sidebarCollapsed ? " sidebar-collapsed" : "") +
    (drawerOpen ? " drawer-open" : "");

  return (
    <div
      className={appClass + (isMobile ? " is-mobile" : "")}
      onTouchStart={onTouchStart}
      onTouchEnd={onTouchEnd}
      onDragOver={(e) => {
        if ([...e.dataTransfer.types].includes("Files")) e.preventDefault();
      }}
      onDrop={(e) => {
        const pdf = [...e.dataTransfer.files].find(
          (f) => f.type === "application/pdf" || /\.pdf$/i.test(f.name),
        );
        if (pdf) {
          e.preventDefault();
          void importPdf(pdf);
        }
      }}
    >
      {drawerOpen && <div className="drawer-backdrop" onClick={() => setDrawerOpen(false)} />}

      {/* 左栏（2026-12-31 改造）：工作区头（含同步状态）+ 搜索/主页两行 +
          工具图标行 + 可折叠收藏 + 页面树主体 + 底部新建分体钮/工具行。
          设计依据与占比实测见 docs/sidebar-design.md */}
      <aside className="sidebar">
        <div className="workspace-head">
          <button
            className="workspace-main"
            title={
              serverSession
                ? `${serverSession.baseUrl} · ${serverSession.email}（点开连接/绑定）`
                : "本地工作区 · 数据只在这台设备（点开连接/绑定服务端）"
            }
            onClick={() => setConnectOpen(true)}
          >
            <img src={logoColorOf(logoColor).logo} alt="迷谷" />
            <span className="workspace-text">
              <span className="workspace-name">{workspace?.name ?? "迷谷"}</span>
              {/* 同步状态并入工作区头第二行（原侧栏底部状态行取消，信息不丢） */}
              <span
                className={
                  "workspace-sub sync-bar" +
                  (serverSession && !eventsOnline ? " offline" : "") +
                  (serverSession && eventsOnline && pendingSync > 0 ? " syncing" : "")
                }
              >
                <span className="sync-dot" />
                {!serverSession
                  ? "本地工作区 · 数据在本机"
                  : !eventsOnline
                    ? pendingSync > 0
                      ? `离线 · ${pendingSync} 项待同步`
                      : "离线 · 改动保存在本地"
                    : pendingSync > 0
                      ? `同步中 · 还剩 ${pendingSync} 项`
                      : collabOnline
                        ? "已同步 · 实时协作中"
                        : serverSession.bound
                          ? "已绑定 · 已同步"
                          : "服务器工作区 · 已同步"}
              </span>
            </span>
            <span className="ws-switch">
              <ChevronDown size={14} strokeWidth={1.8} />
            </span>
          </button>
          <span className="ws-actions">
            <button
              aria-label="收起侧栏"
              title="收起侧栏"
              onClick={() => {
                if (isMobile) setDrawerOpen(false);
                else setSidebarCollapsed(true);
              }}
            >
              <PanelLeftClose size={16} strokeWidth={1.8} />
            </button>
            <button
              aria-label="新建页面"
              title="新建页面"
              onClick={() => void createPage(null)}
            >
              <Plus size={16} strokeWidth={1.8} />
            </button>
          </span>
        </div>
        <div className="sidebar-nav">
          <button
            className="nav-row"
            aria-label="搜索"
            onClick={() => setPaletteOpen(true)}
          >
            <Search size={17} strokeWidth={1.8} />
            <span className="nav-label">搜索</span>
            <kbd className="kbd">⌘K</kbd>
          </button>
          <button
            className={"nav-row" + (!selectedId ? " active" : "")}
            aria-label="主页"
            onClick={() => {
              setSelectedId(null);
              setDrawerOpen(false);
            }}
          >
            <Home size={17} strokeWidth={1.8} />
            <span className="nav-label">主页</span>
          </button>
          {/* 工具图标行（wolai 式图标工具条 + 中文小标签保可发现性）：
              原速记/剪藏/收件箱/日记/AI问答五整行收成一行，功能与快捷键不变 */}
          <div className="nav-tools" role="group" aria-label="工具">
            <button
              className="nav-tool"
              aria-label="快速记录"
              title="快速记录（Ctrl/Cmd+Alt+N）"
              onClick={() => {
                setQuickOpen(true);
                setDrawerOpen(false);
              }}
            >
              <PenLine size={18} strokeWidth={1.8} />
              <span>速记</span>
            </button>
            <button
              className="nav-tool"
              aria-label="剪藏网页"
              title="剪藏网页 / 公众号文章"
              onClick={() => openClip()}
            >
              <Bookmark size={18} strokeWidth={1.8} />
              <span>剪藏</span>
            </button>
            <button
              className={
                "nav-tool" + (inboxPage && selectedId === inboxPage.id ? " active" : "")
              }
              aria-label="收件箱"
              title="收件箱（整理速记）"
              onClick={() => void openInbox()}
            >
              <span className="nav-tool-icon">
                <Inbox size={18} strokeWidth={1.8} />
                {inboxEntries.length > 0 && (
                  <span className="nav-badge">
                    {inboxEntries.length > 99 ? "99+" : inboxEntries.length}
                  </span>
                )}
              </span>
              <span>收件箱</span>
            </button>
            <button
              className="nav-tool"
              aria-label="日记"
              title="日记与每日笔记"
              data-testid="nav-diary"
              onClick={() => {
                setDiaryOpen(true);
                setDrawerOpen(false);
              }}
            >
              <Calendar size={18} strokeWidth={1.8} />
              <span>日记</span>
            </button>
            {aiCfg.enabled && (
              <button
                className={"nav-tool" + (ragOpen ? " active" : "")}
                aria-label="AI 问答"
                title="向知识库提问，回答带引用"
                data-testid="nav-rag"
                onClick={() => {
                  setRagOpen(true);
                  setDrawerOpen(false);
                }}
              >
                <MessagesSquare size={18} strokeWidth={1.8} />
                <span>AI 问答</span>
              </button>
            )}
          </div>
        </div>
        {favPages.length > 0 && (
          <div className={"fav-section" + (favOpen ? "" : " collapsed")}>
            {/* 收藏分组可折叠（Notion 分组标点按折叠），展开时列表限高内滚，
                不再把页面树挤出主体位置 */}
            <button
              className="sidebar-section section-toggle"
              data-testid="fav-toggle"
              aria-expanded={favOpen}
              title={favOpen ? "折叠收藏" : "展开收藏"}
              onClick={toggleFavOpen}
            >
              <span className="section-toggle-label">
                <ChevronRight
                  size={13}
                  strokeWidth={2}
                  className={"section-chevron" + (favOpen ? " open" : "")}
                />
                收藏
              </span>
              {!favOpen && <span className="section-count">{favPages.length}</span>}
            </button>
            {favOpen && (
              <div className="fav-list">
            {favPages.map((p) => (
              <div
                key={p.id}
                className={"tree-row fav-row" + (selectedId === p.id ? " selected" : "")}
                style={{ paddingLeft: 4 }}
                tabIndex={0}
                onKeyDown={(e) => {
                  if (e.key === "Enter") setSelectedId(p.id);
                }}
                onClick={() => {
                  setSelectedId(p.id);
                  setDrawerOpen(false);
                }}
              >
                <span className="tree-chevron-slot" />
                <span className="tree-icon-slot">
                  <span className="tree-page-icon">
                    {p.icon ?? <FileText size={16} strokeWidth={1.7} />}
                  </span>
                </span>
                <span className={"tree-title" + (p.title ? "" : " untitled")}>
                  {p.title || "无标题"}
                </span>
                {p.visibility && p.visibility !== "workspace" && (
                  <Lock size={12} className="tree-lock" />
                )}
              </div>
            ))}
              </div>
            )}
          </div>
        )}
        <div className="sidebar-section">
          <span>页面</span>
          <button
            className="section-add"
            aria-label="新建页面"
            title="新建页面"
            onClick={() => void createPage(null)}
          >
            <Plus size={15} strokeWidth={1.8} />
          </button>
        </div>
        <PageTree
          nodes={tree}
          selectedId={selectedId}
          filter=""
          onSelect={(id) => {
            setSelectedId(id);
            setDrawerOpen(false);
          }}
          onCreateChild={(parentId) => void createPage(parentId)}
          onRename={(id, title) => void renamePage(id, title)}
          onDeleteRequest={setDeleteTarget}
          onMove={(d, t, pos) => void movePage(d, t, pos)}
        />
        {indexProgress && (
          <div className="index-progress" role="status">
            <div className="index-progress-text">
              正在构建搜索索引 {indexProgress.indexedPages.toLocaleString("zh-CN")}/
              {indexProgress.totalPages.toLocaleString("zh-CN")} 页，搜索已可用
            </div>
            <div className="index-progress-bar">
              <div
                style={{
                  width: `${Math.round(
                    (indexProgress.indexedPages / indexProgress.totalPages) * 100,
                  )}%`,
                }}
              />
            </div>
          </div>
        )}
        <div className="sidebar-foot">
          {/* 新建分体钮：主钮一键建页（Notion 底部 New page），右侧箭头开
              「新建」菜单收纳 数据库/白板/技能页/模板（原底部四整行） */}
          <div className="new-split">
            <button className="new-page-btn" onClick={() => void createPage(null)}>
              <Plus size={16} strokeWidth={1.8} /> 新建页面
            </button>
            <button
              className="new-menu-btn"
              data-testid="nav-new-menu"
              aria-label="新建菜单"
              title="新建数据库 / 白板 / 技能页 / 从模板新建"
              aria-haspopup="menu"
              aria-expanded={Boolean(newMenu)}
              onClick={(e) => {
                e.stopPropagation();
                const rect = (e.currentTarget as HTMLButtonElement).getBoundingClientRect();
                setFootMore(null);
                setNewMenu(newMenu ? null : { x: rect.right, y: rect.top - 8 });
              }}
            >
              <ChevronUp size={15} strokeWidth={1.8} />
            </button>
          </div>
          {/* 有新版提示（版本更新检查路）：平时不渲染，有更新时占一行 */}
          <UpdateSidebarHint onOpen={() => openSettings("about")} />
          {/* 底部工具行：回收站/设置/更多 三等分（wolai 底部两栏式），
              连接/导入/导出/主题进「更多」菜单 */}
          <div className="foot-tools">
            <button
              className="foot-tool"
              aria-label="回收站"
              title="回收站"
              onClick={() => setTrashOpen(true)}
            >
              <Trash2 size={16} strokeWidth={1.8} />
              <span>回收站</span>
              {trashPages.length > 0 && (
                <span className="foot-tool-count">{trashPages.length}</span>
              )}
            </button>
            <button
              className="foot-row foot-tool"
              aria-label="设置"
              title="设置"
              onClick={() => openSettings()}
            >
              <Settings size={16} strokeWidth={1.8} />
              <span>设置</span>
            </button>
            <button
              className="foot-tool"
              data-testid="nav-foot-more"
              aria-label="更多"
              title="连接 / 导入 / 导出 / 主题"
              aria-haspopup="menu"
              aria-expanded={Boolean(footMore)}
              onClick={(e) => {
                e.stopPropagation();
                const rect = (e.currentTarget as HTMLButtonElement).getBoundingClientRect();
                setNewMenu(null);
                setFootMore(footMore ? null : { x: rect.right, y: rect.top - 8 });
              }}
            >
              <MoreHorizontal size={16} strokeWidth={1.8} />
              <span>更多</span>
            </button>
          </div>
          <input
            ref={pdfInputRef} type="file" accept="application/pdf,.pdf" hidden
            aria-label="选择 PDF 文件"
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) void importPdf(f);
              e.target.value = "";
            }}
          />
        </div>
      </aside>

      {/* 编辑区 */}
      <main className="main">
        <div className="topbar">
          <button
            className="icon-btn"
            aria-label="切换侧栏"
            onClick={() => {
              if (isMobile) setDrawerOpen((v) => !v);
              else setSidebarCollapsed((v) => !v);
            }}
          >
            {isMobile ? <Menu size={18} /> : <PanelLeft size={18} />}
          </button>
          <span className="history-btns">
            <button
              className="icon-btn"
              aria-label="后退"
              title="后退"
              disabled={!histState.canBack}
              onClick={() => goHistory(-1)}
            >
              <ArrowLeft size={17} strokeWidth={1.8} />
            </button>
            <button
              className="icon-btn"
              aria-label="前进"
              title="前进"
              disabled={!histState.canFwd}
              onClick={() => goHistory(1)}
            >
              <ArrowRight size={17} strokeWidth={1.8} />
            </button>
          </span>
          <nav className="crumbs" aria-label="面包屑">
            {breadcrumb.map((p, i) => {
              const isCurrent = i === breadcrumb.length - 1;
              const inner = (
                <>
                  <span className="crumb-icon">
                    {p.icon ?? <FileText size={15} />}
                  </span>
                  <span
                    style={{
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                    }}
                  >
                    {p.title || "无标题"}
                  </span>
                </>
              );
              return (
                <span key={p.id} style={{ display: "inline-flex", alignItems: "center", minWidth: 0 }}>
                  {i > 0 && (
                    <span className="crumb-sep">
                      <ChevronRight size={14} />
                    </span>
                  )}
                  {isCurrent ? (
                    <span className="crumb current">{inner}</span>
                  ) : (
                    <button className="crumb" onClick={() => setSelectedId(p.id)}>
                      {inner}
                    </button>
                  )}
                </span>
              );
            })}
          </nav>
          {selected && (
            <div className="topbar-actions">
              {serverSession && presenceUsers.length > 0 && (
                <span className="presence" title={presenceUsers.map((u) => u.name).join("、")}>
                  {presenceUsers.slice(0, 4).map((u, i) => (
                    <span
                      key={`${u.name}-${i}`}
                      className="presence-avatar"
                      style={{ background: u.color }}
                    >
                      {u.name.slice(0, 1).toUpperCase()}
                    </span>
                  ))}
                  {presenceUsers.length > 4 && (
                    <span className="presence-more">+{presenceUsers.length - 4}</span>
                  )}
                </span>
              )}
              <span
                className={"save-state" + (saveState === "error" ? " error" : "")}
                title={saveState === "error" ? "点击重试保存" : undefined}
                onClick={
                  saveState === "error"
                    ? () => { void flushDoc(); void flushTitle(); }
                    : undefined
                }
              >
                {saveState === "saving" ? "保存中…" : saveState === "error" ? "保存失败，点击重试" : "已保存"}
              </span>
              <button
                className={"icon-btn comment-top-btn" + (railPanel === "comments" ? " active" : "")}
                aria-label={unresolvedComments > 0 ? `评论（${unresolvedComments} 条未解决）` : "评论"}
                title="评论"
                onClick={() =>
                  railPanel === "comments"
                    ? setRailPanel(null)
                    : openComments(null, false)
                }
              >
                <MessageSquare size={17} strokeWidth={1.8} />
                {unresolvedComments > 0 && (
                  <span className="comment-badge">
                    {unresolvedComments > 99 ? "99+" : unresolvedComments}
                  </span>
                )}
              </button>
              <button
                className="text-btn"
                onClick={() =>
                  serverSession && linkedStorage
                    ? setShareOpen((v) => !v)
                    : showToast("连接服务端后可分享（单机页先绑定同步）")
                }
              >
                分享
              </button>
              <button
                className={"icon-btn" + (favorites.has(selected.id) ? " fav" : "")}
                aria-label={favorites.has(selected.id) ? "取消收藏" : "收藏"}
                title={favorites.has(selected.id) ? "取消收藏" : "收藏"}
                onClick={() => toggleFavorite(selected.id)}
              >
                <Star
                  size={17}
                  fill={favorites.has(selected.id) ? "currentColor" : "none"}
                />
              </button>
              <button
                className="icon-btn"
                aria-label="更多操作"
                title="更多操作"
                onClick={(e) => {
                  e.stopPropagation();
                  const rect = (e.currentTarget as HTMLButtonElement).getBoundingClientRect();
                  setTopMenu({ x: rect.right - 196, y: rect.bottom + 6 });
                }}
              >
                <MoreHorizontal size={18} />
              </button>
            </div>
          )}
        </div>

        {selected ? (
          <div
            className="editor-scroll"
            ref={editorScrollRef}
            onFocus={() => setEditorFocused(true)}
            onBlur={(e) => {
              if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                setEditorFocused(false);
              }
            }}
            onScroll={() => {
              if (scrollRaf.current) return;
              scrollRaf.current = window.requestAnimationFrame(() => {
                scrollRaf.current = null;
                updateActiveHeading();
              });
            }}
          >
            {selected.cover && (
              <div className="page-cover" style={coverStyle(selected.cover, resolvedCover)}>
                <div className="cover-actions">
                  <button
                    onClick={(e) => {
                      e.stopPropagation();
                      const rect = (e.currentTarget as HTMLButtonElement).getBoundingClientRect();
                      setCoverPop({ x: rect.right - 340, y: rect.bottom + 6 });
                    }}
                  >
                    更换封面
                  </button>
                  <button onClick={() => void setPageCover(null)}>移除</button>
                </div>
              </div>
            )}
            <div
              className={
                "editor-wrap" +
                (selected.cover ? " has-cover" : "") +
                (selected.icon ? " has-icon" : "") +
                (selected.kind === "database" || selected.kind === "pdf" || selected.kind === "whiteboard" ? " db-wrap" : "") +
                (Array.isArray(docContent) && docContent.length > 300 ? " many-blocks" : "")
              }
            >
              <div className="title-controls">
                <button
                  onClick={(e) => {
                    e.stopPropagation();
                    const rect = (e.currentTarget as HTMLButtonElement).getBoundingClientRect();
                    setIconPicker({ x: rect.left, y: rect.bottom + 6 });
                  }}
                >
                  <Smile size={16} strokeWidth={1.8} /> {selected.icon ? "更换图标" : "添加图标"}
                </button>
                <button
                  onClick={(e) => {
                    e.stopPropagation();
                    const rect = (e.currentTarget as HTMLButtonElement).getBoundingClientRect();
                    setCoverPop({ x: rect.left, y: rect.bottom + 6 });
                  }}
                >
                  <ImageIcon size={16} strokeWidth={1.8} />{" "}
                  {selected.cover ? "更换封面" : "添加封面"}
                </button>
                <button onClick={() => openComments(null)}>
                  <MessageSquare size={15} /> 添加评论
                  {unresolvedComments > 0 ? `（${unresolvedComments}）` : ""}
                </button>
              </div>
              {selected.icon && (
                <button
                  className="page-icon-big"
                  aria-label="更换页面图标"
                  title="更换图标"
                  onClick={(e) => {
                    e.stopPropagation();
                    const rect = (e.currentTarget as HTMLButtonElement).getBoundingClientRect();
                    setIconPicker({ x: rect.left, y: rect.bottom + 6 });
                  }}
                >
                  {selected.icon}
                </button>
              )}
              <textarea
                ref={titleRef}
                className="page-title"
                rows={1}
                placeholder="无标题"
                value={selected.title}
                readOnly={selected.access === "view"}
                aria-label="页面标题"
                onChange={(e) => {
                  const title = e.target.value;
                  setPages((prev) =>
                    prev.map((p) => (p.id === selected.id ? { ...p, title } : p)),
                  );
                  setSaveState("saving");
                  pendingTitle.current = { pageId: selected.id, title };
                  if (titleTimer.current) window.clearTimeout(titleTimer.current);
                  titleTimer.current = window.setTimeout(() => void flushTitle(), 500);
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    requestEditorFocus(selected.id);
                  }
                }}
              />
              {selected.kind === "whiteboard" ? (
                <Suspense fallback={<div className="pdf-loading">正在载入白板…</div>}>
                  <Whiteboard
                    key={selected.id}
                    page={selected}
                    pages={pages}
                    storage={storage}
                    editable={selected.access !== "view"}
                    session={serverSession && linkedStorage ? serverSession : null}
                    onOpenPage={(id) => { setSelectedId(id); setDrawerOpen(false); }}
                    showToast={showToast}
                  />
                </Suspense>
              ) : selected.kind === "pdf" ? (
                <Suspense fallback={<div className="pdf-loading">正在载入阅读器…</div>}>
                  <PdfViewer
                    key={selected.id}
                    page={selected}
                    storage={storage}
                    editable={selected.access !== "view"}
                    onCreateNote={(ann) => createNoteFromAnnotation(selected, ann)}
                    showToast={showToast}
                  />
                </Suspense>
              ) : selected.kind === "database" ? (
                <Suspense fallback={<div className="db-loading">加载数据库…</div>}>
                <DatabaseView
                  key={selected.id}
                  pageId={selected.id}
                  workspaceId={workspace?.id ?? ""}
                  storage={storage}
                  onOpenRow={(id) => {
                    setSelectedId(id);
                    setDrawerOpen(false);
                  }}
                  onMutate={() => void reloadPages()}
                  showToast={showToast}
                  refreshKey={dbRefreshKey}
                  resolveCover={
                    localRecordStore
                      ? (id) => resolveDisplayUrl(localRecordStore, id)
                      : linkedStorage
                        ? (id) => linkedStorage.api.resolveAttachment(id)
                        : undefined
                  }
                />
                </Suspense>
              ) : (
              <>
              <div className="page-props">
                <button
                  className="props-toggle"
                  aria-expanded={propsOpen}
                  onClick={() => {
                    setPropsOpen((v) => {
                      localStorage.setItem("migu-props-open", v ? "0" : "1");
                      return !v;
                    });
                  }}
                >
                  {propsOpen ? (
                    <ChevronUp size={14} strokeWidth={1.8} />
                  ) : (
                    <ChevronDown size={14} strokeWidth={1.8} />
                  )}
                  属性
                </button>
                {propsOpen && (
                  <div className="props-rows">
                    <div className="prop-row">
                      <span className="prop-name">
                        <Hash size={15} strokeWidth={1.8} /> 标签
                      </span>
                      <span className="prop-value tag-editor">
                        {(selected.tags ?? []).map((tag) => {
                          const [bg, fg] = tagColor(tag);
                          return (
                            <span
                              key={tag}
                              className="tag-chip"
                              style={{ background: bg, color: fg }}
                            >
                              {tag}
                              <button
                                aria-label={`删除标签 ${tag}`}
                                title="删除标签"
                                onClick={() =>
                                  void setPageTags(
                                    (selected.tags ?? []).filter((t) => t !== tag),
                                  )
                                }
                              >
                                <X size={12} strokeWidth={2} />
                              </button>
                            </span>
                          );
                        })}
                        <input
                          className="tag-input"
                          placeholder={(selected.tags ?? []).length ? "" : "添加标签，回车确认"}
                          value={tagDraft}
                          aria-label="添加标签"
                          onChange={(e) => setTagDraft(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.nativeEvent.isComposing) return;
                            if (e.key === "Enter" || e.key === ",") {
                              e.preventDefault();
                              const tag = tagDraft.trim().replace(/,$/, "");
                              if (tag && !(selected.tags ?? []).includes(tag)) {
                                void setPageTags([...(selected.tags ?? []), tag]);
                              }
                              setTagDraft("");
                            } else if (
                              e.key === "Backspace" &&
                              !tagDraft &&
                              (selected.tags ?? []).length
                            ) {
                              void setPageTags((selected.tags ?? []).slice(0, -1));
                            }
                          }}
                        />
                      </span>
                    </div>
                    <div className="prop-row">
                      <span className="prop-name">
                        <Calendar size={15} strokeWidth={1.8} /> 创建时间
                      </span>
                      <span className="prop-value">{formatTime(selected.createdAt)}</span>
                    </div>
                    <div className="prop-row">
                      <span className="prop-name">
                        <Clock size={15} strokeWidth={1.8} /> 更新时间
                      </span>
                      <span className="prop-value">
                        {formatTime(
                          Math.max(selected.updatedAt, pageStats.docUpdatedAt ?? 0),
                        )}
                      </span>
                    </div>
                    <div className="prop-row">
                      <span className="prop-name">
                        <Type size={15} strokeWidth={1.8} /> 字数
                      </span>
                      <span className="prop-value">
                        {pageStats.chars.toLocaleString("zh-CN")} 字 · {pageStats.blocks} 块
                      </span>
                    </div>
                    {selected.sourceUrl && /^https?:\/\//i.test(selected.sourceUrl) && (
                      <div className="prop-row">
                        <span className="prop-name">
                          <Bookmark size={15} strokeWidth={1.8} /> 来源
                        </span>
                        <span className="prop-value prop-source">
                          <a
                            href={selected.sourceUrl}
                            target="_blank"
                            rel="noreferrer"
                            title={selected.sourceUrl}
                          >
                            {(() => {
                              try {
                                const u = new URL(selected.sourceUrl);
                                return u.hostname + (u.pathname === "/" ? "" : u.pathname);
                              } catch {
                                return selected.sourceUrl;
                              }
                            })()}
                            <ExternalLink size={12} strokeWidth={1.8} />
                          </a>
                          {selected.snapshotAttachmentId && (
                            <button
                              className="prop-snapshot-btn"
                              onClick={() => void openSnapshot(selected)}
                            >
                              查看原文快照
                            </button>
                          )}
                        </span>
                      </div>
                    )}
                  </div>
                )}
              </div>
              {inboxPage && selected.id === inboxPage.id && (
                <div className="inbox-panel" data-testid="inbox-panel">
                  <div className="inbox-panel-head">
                    <span>
                      <Inbox size={15} strokeWidth={1.9} /> 待整理速记
                      {inboxEntries.length > 0 ? `（${inboxEntries.length}）` : ""}
                    </span>
                    <button
                      className="ghost-btn small"
                      onClick={() => setQuickOpen(true)}
                    >
                      <PenLine size={13} /> 记一条
                    </button>
                  </div>
                  {inboxEntries.length === 0 ? (
                    <p className="inbox-empty">
                      按 Ctrl/Cmd+Alt+N，或点侧栏「速记」，想到什么先记下来。
                    </p>
                  ) : (
                    inboxEntries.map((entry) => (
                      <div className="inbox-entry" key={entry.id}>
                        <button
                          className="inbox-entry-main"
                          onClick={() => setSelectedId(entry.id)}
                          title={entry.title || "无标题"}
                        >
                          <span className="inbox-entry-title">
                            {entry.title || "无标题"}
                          </span>
                          <span className="inbox-entry-time">
                            {formatTime(entry.createdAt)}
                          </span>
                        </button>
                        <button
                          className="ghost-btn small"
                          aria-label={`转独立页 ${entry.title}`}
                          onClick={() => void convertInboxEntry(entry)}
                        >
                          转独立页
                        </button>
                        <button
                          className="icon-btn"
                          aria-label={`删除速记 ${entry.title}`}
                          title="删除（移入回收站）"
                          onClick={() => void deleteInboxEntry(entry)}
                        >
                          <Trash2 size={15} strokeWidth={1.8} />
                        </button>
                      </div>
                    ))
                  )}
                </div>
              )}
              {docReadyFor === selected.id ? (
              <Suspense fallback={<div className="editor-loading">正在载入编辑器…</div>}>
              <EditorPane
                key={`${selected.id}-${docEpoch}`}
                dark={resolvedTheme === "dark"}
                pageId={selected.id}
                pages={pages}
                onNavigate={(id) => {
                  setSelectedId(id);
                  setDrawerOpen(false);
                }}
                initialContent={docContent}
                onChange={handleDocChange}
                onHeadings={setHeadings}
                collab={
                  serverSession && linkedStorage
                    ? {
                        session: serverSession,
                        claimSeed: (id) => linkedStorage.api.claimSeed(id),
                        onPresence: setPresenceUsers,
                        onStatus: (status) =>
                          setCollabOnline(status === "connected"),
                      }
                    : null
                }
                uploadFile={
                  linkedStorage
                    ? (file) => linkedStorage.api.uploadAttachment(file)
                    : (file) => uploadLocalFile(file, selected.id)
                }
                resolveAttachment={
                  localRecordStore
                    ? (id) => resolveDisplayUrl(localRecordStore, id)
                    : undefined
                }
                resolveAttachmentLocal={
                  localRecordStore
                    ? (id) => resolveLocalUrl(localRecordStore, id)
                    : undefined
                }
                onEditorReady={setEditorApi}
                onOpenAiSettings={() => openSettings("ai")}
                editable={selected.access !== "view"}
                blockCommentCounts={blockCommentCounts}
                onBlockComment={(blockId, quote) => {
                  const existing = commentThreads.find(
                    (t) => t.blockId === blockId && !t.resolved,
                  );
                  if (existing) {
                    setPendingBlock(null);
                    setFocusThreadId(existing.id);
                    setRailPanel("comments");
                    if (selectedId) void loadComments(selectedId);
                  } else {
                    openComments({ blockId, quote });
                  }
                }}
              />
              </Suspense>
              ) : (
                <div className="pdf-loading">正在载入文档…</div>
              )}
              </>
              )}
            </div>
          </div>
        ) : (
          <div className="empty-state">
            {/* 吉祥物围巾色随 Logo 配色切换 */}
            <img
              src={logoColorOf(logoColor).mascot}
              alt="迷谷吉祥物：提灯叶精灵"
            />
            <h2>佩之不迷</h2>
            <p>
              这是你的本地知识库：不注册、不联网，装上就能写。
              <br />
              之后绑定服务端即可多端同步，同一个工作区不用迁移。
            </p>
            <button className="primary-btn" onClick={() => void createPage(null)}>
              <Plus size={16} /> {alivePages.length > 0 ? "新建页面" : "新建第一页"}
            </button>
            {alivePages.length > 0 && (
              <div className="home-recent">
                <div className="home-recent-title">最近编辑</div>
                {[...alivePages]
                  .filter((p) => p.kind !== "row")
                  .sort((x, y) => y.updatedAt - x.updatedAt)
                  .slice(0, 8)
                  .map((p) => (
                    <button
                      key={p.id}
                      className="home-recent-item"
                      onClick={() => setSelectedId(p.id)}
                    >
                      <span className="home-recent-icon">
                        {p.icon ?? <FileText size={17} strokeWidth={1.7} />}
                      </span>
                      <span className="home-recent-name">{p.title || "无标题"}</span>
                      <span className="home-recent-time">
                        {formatTime(p.updatedAt)}
                      </span>
                    </button>
                  ))}
              </div>
            )}
          </div>
        )}
      </main>

      {/* 右侧面板：无页面（空状态）时整轨隐藏，不留半成品边 */}
      {selected && railPanel && (
        <aside className="side-panel">
          <div className="panel-head">
            <h3>
              {railPanel === "outline"
                ? "大纲"
                : railPanel === "history"
                  ? "版本历史"
                  : railPanel === "comments"
                    ? "评论"
                    : "反向链接"}
            </h3>
            <button
              className="panel-close"
              aria-label="关闭面板"
              onClick={() => setRailPanel(null)}
            >
              <X size={15} strokeWidth={1.8} />
            </button>
          </div>
          <div className="panel-sub">
            {railPanel === "outline"
              ? headings.length > 0
                ? `共 ${headings.length} 个标题`
                : "暂无标题"
              : railPanel === "history"
                ? `共 ${versions.length} 个版本 · 保存时自动打版`
                : railPanel === "comments"
                  ? unresolvedComments > 0
                    ? `${unresolvedComments} 条未解决 · 共 ${commentThreads.length} 个线程`
                    : `共 ${commentThreads.length} 个线程`
                  : `${backlinks.length} 个页面引用本页`}
          </div>
          <div className="panel-body">
            {railPanel === "comments" ? (
              <Suspense fallback={null}>
              <CommentsPanel
                threads={commentThreads}
                members={serverSession ? commentMembers : []}
                currentUserId={currentUserId}
                local={!serverSession}
                authorName={authorName}
                onAuthorNameChange={setAuthorName}
                canEditPage={!serverSession || selected.access === "edit"}
                liveBlockIds={liveBlockIds}
                pendingBlock={pendingBlock}
                onClearPendingBlock={() => setPendingBlock(null)}
                focusSignal={commentFocusSignal}
                focusThreadId={focusThreadId}
                onLocateBlock={locateBlock}
                onCreate={async (body, mentions) => {
                  await commentAction(async () => {
                    await storage.createComment({
                      pageId: selected.id,
                      blockId: pendingBlock?.blockId ?? null,
                      blockQuote: pendingBlock?.quote ?? null,
                      body,
                      authorName: authorName.trim() || "我",
                      mentions,
                    });
                    setPendingBlock(null);
                  });
                }}
                onReply={async (threadId, body, mentions) => {
                  await commentAction(async () => {
                    await storage.replyComment(selected.id, threadId, {
                      body,
                      authorName: authorName.trim() || "我",
                      mentions,
                    });
                  });
                }}
                onResolve={async (threadId, resolved) => {
                  await commentAction(() =>
                    storage.resolveThread(selected.id, threadId, resolved),
                  );
                }}
                onDelete={async (commentId) => {
                  await commentAction(() =>
                    storage.deleteComment(selected.id, commentId),
                  );
                }}
              />
              </Suspense>
            ) : railPanel === "history" ? (
              versions.length === 0 ? (
                <div className="panel-empty">
                  <div className="tile">
                    <History size={20} strokeWidth={1.7} />
                  </div>
                  <p>还没有版本。</p>
                </div>
              ) : (
                <div className="version-list">
                  {versions.map((v, i) => {
                    const older = versions[i + 1];
                    const diff = older ? v.chars - older.chars : null;
                    return (
                      <button
                        key={v.id}
                        className="version-item"
                        onClick={() =>
                          void storage
                            .getVersion(v.id)
                            .then((full) => full && setVersionPreview(full))
                        }
                      >
                        <span className="v-time">{formatTime(v.createdAt)}</span>
                        <span className="v-meta">
                          {v.chars.toLocaleString("zh-CN")} 字
                          {diff !== null && diff !== 0 && (
                            <span className={diff > 0 ? "v-diff up" : "v-diff down"}>
                              {diff > 0 ? ` +${diff}` : ` ${diff}`}
                            </span>
                          )}
                          {i === 0 && <span className="v-current">最新</span>}
                        </span>
                      </button>
                    );
                  })}
                </div>
              )
            ) : railPanel === "outline" ? (
              headings.length === 0 ? (
                <div className="panel-empty">
                  <div className="tile">
                    <ListTree size={20} strokeWidth={1.7} />
                  </div>
                  <p>还没有标题。</p>
                  <span className="hint">输入 / 插入标题</span>
                </div>
              ) : (
                headings.map((h) => (
                  <button
                    key={h.id}
                    className={
                      "outline-item level-" +
                      h.level +
                      (activeHeadingId === h.id ? " active" : "")
                    }
                    style={{ paddingLeft: 12 + (h.level - 1) * 14 }}
                    title={h.text}
                    onClick={() => {
                      setActiveHeadingId(h.id);
                      const detail: { blockId: string; handled?: boolean } = {
                        blockId: h.id,
                      };
                      window.dispatchEvent(
                        new CustomEvent("migu-locate-block", { detail }),
                      );
                      if (!detail.handled) {
                        document
                          .querySelector(`[data-id="${h.id}"]`)
                          ?.scrollIntoView({ behavior: "smooth", block: "start" });
                      }
                    }}
                  >
                    {h.text}
                  </button>
                ))
              )
            ) : backlinks.length === 0 ? (
              <div className="panel-empty">
                <div className="tile">
                  <Link2 size={20} strokeWidth={1.7} />
                </div>
                <p>还没有页面引用本页。</p>
                <div className="panel-steps">
                  <div className="steps-title">如何引用本页</div>
                  <ol>
                    <li>
                      在任意页面输入 <code>[[</code> 选择本页
                    </li>
                    <li>
                      或输入 <code>@</code> 提及本页
                    </li>
                    <li>引用后自动出现在这里</li>
                  </ol>
                </div>
              </div>
            ) : (
              <div className="backlink-list">
                {backlinks.map((b) => (
                  <button
                    key={b.pageId}
                    className="backlink-item"
                    title={b.title || "无标题"}
                    onClick={() => setSelectedId(b.pageId)}
                  >
                    <span className="b-head">
                      <span className="b-icon">
                        {b.icon ?? <FileText size={15} strokeWidth={1.8} />}
                      </span>
                      <span className="b-title">{b.title || "无标题"}</span>
                      <span className="b-time">{formatTime(b.updatedAt)}</span>
                    </span>
                    {b.snippet && <span className="b-snippet">{b.snippet}</span>}
                  </button>
                ))}
              </div>
            )}
            {railPanel !== "comments" && recentPages.length > 0 && (
              <div className="panel-recent">
                <div className="panel-recent-title">最近编辑</div>
                {recentPages.map((p) => (
                  <button
                    key={p.id}
                    className="recent-item"
                    title={p.title || "无标题"}
                    onClick={() => setSelectedId(p.id)}
                  >
                    <span className="r-icon">
                      {p.icon ?? <FileText size={15} strokeWidth={1.8} />}
                    </span>
                    <span className="r-title">{p.title || "无标题"}</span>
                    <span className="r-time">{formatTime(p.updatedAt)}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
          {railPanel !== "comments" && (
          <div className="panel-foot">
            <div className="panel-foot-title">页面信息</div>
            <div className="panel-info-row">
              <span className="k">字数</span>
              <span className="v">{pageStats.chars.toLocaleString("zh-CN")} 字</span>
            </div>
            <div className="panel-info-row">
              <span className="k">块数</span>
              <span className="v">{pageStats.blocks} 块</span>
            </div>
            <div className="panel-info-row">
              <span className="k">创建时间</span>
              <span className="v">{formatTime(selected.createdAt)}</span>
            </div>
            <div className="panel-info-row">
              <span className="k">更新时间</span>
              <span className="v">
                {formatTime(
                  Math.max(selected.updatedAt, pageStats.docUpdatedAt ?? 0),
                )}
              </span>
            </div>
          </div>
          )}
        </aside>
      )}
      {selected && (
      <nav className="rail" aria-label="上下文面板">
        <button
          className={railPanel === "comments" ? "active" : ""}
          aria-label="评论"
          data-tooltip="评论"
          onClick={() =>
            railPanel === "comments" ? setRailPanel(null) : openComments(null, false)
          }
        >
          <MessageSquare size={19} strokeWidth={1.9} />
          {unresolvedComments > 0 && (
            <span className="rail-badge">
              {unresolvedComments > 99 ? "99+" : unresolvedComments}
            </span>
          )}
        </button>
        <button
          className={railPanel === "outline" ? "active" : ""}
          aria-label="大纲"
          data-tooltip="大纲"
          onClick={() => setRailPanel(railPanel === "outline" ? null : "outline")}
        >
          <ListTree size={19} strokeWidth={1.9} />
        </button>
        <button
          className={railPanel === "backlinks" ? "active" : ""}
          aria-label="反向链接"
          data-tooltip="反向链接"
          onClick={() => setRailPanel(railPanel === "backlinks" ? null : "backlinks")}
        >
          <Link2 size={19} strokeWidth={1.9} />
        </button>
        <button
          className={railPanel === "history" ? "active" : ""}
          aria-label="版本历史"
          data-tooltip="版本历史"
          onClick={() =>
            railPanel === "history" ? setRailPanel(null) : void openHistory()
          }
        >
          <History size={19} strokeWidth={1.9} />
        </button>
      </nav>
      )}

      {/* M3a 移动端：底部导航 + 编辑键盘工具栏 + 我的弹层 */}
      {isMobile && (
        <MobileBottomNav
          homeActive={!selectedId && !mobileFavOpen}
          favActive={mobileFavOpen}
          onHome={() => {
            setSelectedId(null);
            setDrawerOpen(false);
            setMobileMeOpen(false);
            setMobileFavOpen(false);
          }}
          onSearch={() => setPaletteOpen(true)}
          onCreate={() => void createPage(null)}
          onQuickNote={() => setQuickOpen(true)}
          onFavorites={() => setMobileFavOpen(true)}
          onMe={() => setMobileMeOpen(true)}
        />
      )}
      {isMobile && selected && selected.kind !== "database" && editorFocused && (
        <MobileEditorToolbar
          editor={editorApi}
          pages={alivePages
            .filter((p) => p.kind !== "row")
            .map((p) => ({ id: p.id, title: p.title, icon: p.icon }))}
          currentPageId={selected.id}
          uploadImage={async (file) => {
            if (linkedStorage) return linkedStorage.api.uploadAttachment(file);
            return uploadLocalFile(file, selected.id);
          }}
          toast={showToast}
        />
      )}
      {isMobile && mobileFavOpen && (
        <MobileFavoritesSheet
          pages={favPages.map((p) => ({ id: p.id, title: p.title, icon: p.icon }))}
          onClose={() => setMobileFavOpen(false)}
          onOpen={(id) => {
            setSelectedId(id);
            setMobileFavOpen(false);
            setDrawerOpen(false);
          }}
        />
      )}
      {isMobile && mobileMeOpen && (
        <MobileMeSheet
          logoSrc={logoColorOf(logoColor).logo}
          workspaceName={workspace?.name ?? "迷谷"}
          syncLabel={
            !serverSession
              ? "本地工作区 · 数据只在这台设备"
              : !eventsOnline
                ? "离线 · 改动保存在本地"
                : pendingSync > 0
                  ? `同步中 · 还剩 ${pendingSync} 项`
                  : "已同步"
          }
          themeName={
            THEME_OPTIONS.find((t) => t.id === themeChoice)?.name ?? "跟随系统"
          }
          serverLabel={
            serverSession
              ? serverSession.bound
                ? "已绑定"
                : "已连接"
              : "未连接"
          }
          hasServer={Boolean(serverSession)}
          onClose={() => setMobileMeOpen(false)}
          onTheme={(el) => {
            const rect = el.getBoundingClientRect();
            setThemePop({ x: rect.left, y: rect.top - 8 });
          }}
          onConnect={() => setConnectOpen(true)}
          onSettings={() => openSettings()}
          onAbout={() => openSettings("about")}
          onClip={() => openClip()}
          onQuickNote={() => setQuickOpen(true)}
          onInbox={() => void openInbox()}
          toast={showToast}
        />
      )}

      {paletteOpen && (
        <Suspense fallback={null}>
        <SearchPalette
          recent={[...alivePages]
            .sort((x, y) => y.updatedAt - x.updatedAt)
            .slice(0, 8)}
          onSearch={(q) => storage.searchPages(q)}
          onSelect={(pageId) => {
            setSelectedId(pageId);
            setPaletteOpen(false);
            setDrawerOpen(false);
          }}
          onClose={() => setPaletteOpen(false)}
          onQuickNote={() => {
            setPaletteOpen(false);
            setQuickOpen(true);
          }}
          onClip={() => {
            setPaletteOpen(false);
            openClip();
          }}
        />
        </Suspense>
      )}

      {clipOpen && (
        <Suspense fallback={null}>
        <ClipDialog
          linked={Boolean(serverSession && linkedStorage)}
          initialUrl={clipInitialUrl}
          onClip={doClip}
          onConnect={() => setConnectOpen(true)}
          onClose={() => setClipOpen(false)}
        />
        </Suspense>
      )}
      {snapshotView && (
        <div className="modal-backdrop" onClick={() => setSnapshotView(null)}>
          <div
            className="modal snapshot-modal"
            role="dialog"
            aria-modal="true"
            aria-label="原文快照"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="share-head">
              <span>原文快照 · {snapshotView.title}</span>
              <button
                className="icon-btn"
                aria-label="关闭快照"
                onClick={() => setSnapshotView(null)}
              >
                <X size={16} />
              </button>
            </div>
            <iframe
              className="snapshot-frame"
              title="原文快照（沙箱隔离）"
              sandbox=""
              srcDoc={snapshotView.html}
            />
          </div>
        </div>
      )}
      {firstRunLocation && (
        <FirstRunDataLocationDialog
          location={firstRunLocation}
          onDone={() => firstRunResolve.current?.()}
        />
      )}
      {migrationLocation && (
        <HomeMigrationDialog
          location={migrationLocation}
          onDone={() => firstRunResolve.current?.()}
        />
      )}
      {readOnlyLocation && (
        <ReadOnlyFallbackDialog location={readOnlyLocation} />
      )}
      {quickOpen && (
        <Suspense fallback={null}>
        <QuickNoteDialog
          onSave={saveQuickNote}
          onSaveToDiary={appendToTodayDiary}
          onOpenInbox={() => void openInbox()}
          onClose={() => setQuickOpen(false)}
        />
        </Suspense>
      )}
      {diaryOpen && (
        <DiaryPanel
          pages={alivePages}
          onOpenDate={async (key) => {
            await openDiaryDate(key);
          }}
          onToggleTag={toggleDiaryTag}
          onClose={() => setDiaryOpen(false)}
        />
      )}

      {/* 侧栏底部「新建」菜单：页面/数据库/白板/技能页/模板（原底部整行收纳） */}
      {newMenu && (
        <div
          className="foot-more-menu new-menu"
          data-pop="new"
          role="menu"
          aria-label="新建"
          style={{
            left: Math.max(8, Math.min(newMenu.x - 248, window.innerWidth - 264)),
            bottom: window.innerHeight - newMenu.y,
          }}
          onClick={(e) => e.stopPropagation()}
        >
          <button role="menuitem" onClick={() => { setNewMenu(null); void createPage(null); }}>
            <FileText size={16} strokeWidth={1.8} /> 新建页面
          </button>
          <button role="menuitem" onClick={() => { setNewMenu(null); void createDatabase(); }}>
            <Database size={16} strokeWidth={1.8} /> 新建数据库
          </button>
          <button role="menuitem" data-testid="nav-new-whiteboard" onClick={() => { setNewMenu(null); void createWhiteboard(); }}>
            <Presentation size={16} strokeWidth={1.8} /> 新建白板
          </button>
          <button role="menuitem" onClick={() => { setNewMenu(null); void createSkillPage(); }}>
            <Sparkles size={16} strokeWidth={1.8} /> 新建技能页
          </button>
          <div className="menu-sep" />
          <button role="menuitem" onClick={() => { setNewMenu(null); void openTemplates(); }}>
            <LayoutTemplate size={16} strokeWidth={1.8} /> 从模板新建
          </button>
        </div>
      )}

      {/* 侧栏底部「更多」菜单：连接/导入/导出/主题（低频入口收纳） */}
      {footMore && (
        <div
          className="foot-more-menu"
          data-pop="foot"
          role="menu"
          aria-label="更多"
          style={{
            left: Math.max(8, Math.min(footMore.x - 248, window.innerWidth - 264)),
            bottom: window.innerHeight - footMore.y,
          }}
          onClick={(e) => e.stopPropagation()}
        >
          <button role="menuitem" onClick={() => { setFootMore(null); setConnectOpen(true); }}>
            <Cloud size={16} strokeWidth={1.8} />{" "}
            {serverSession
              ? serverSession.bound
                ? "已绑定服务端"
                : "服务器工作区"
              : "连接 / 绑定服务端"}
          </button>
          <div className="menu-sep" />
          <button role="menuitem" onClick={() => { setFootMore(null); setImportOpen(true); }}>
            <Download size={16} strokeWidth={1.8} /> 导入
          </button>
          <button role="menuitem" data-testid="nav-import-pdf" onClick={() => { setFootMore(null); pdfInputRef.current?.click(); }}>
            <FileText size={16} strokeWidth={1.8} /> 导入 PDF
          </button>
          <button role="menuitem" onClick={() => { setFootMore(null); void doExportWorkspace(); }}>
            <Archive size={16} strokeWidth={1.8} /> 导出工作区
          </button>
          <div className="menu-sep" />
          <button
            role="menuitem"
            aria-label="切换主题"
            onClick={(e) => {
              const rect = (e.currentTarget as HTMLButtonElement).getBoundingClientRect();
              setFootMore(null);
              setThemePop({ x: rect.left, y: rect.top - 8 });
            }}
          >
            <Palette size={16} strokeWidth={1.8} /> 主题
            <span className="count">
              {THEME_OPTIONS.find((t) => t.id === themeChoice)?.name}
            </span>
          </button>
        </div>
      )}

      {/* 主题选择浮层 */}
      {themePop && (
        <div
          className={
            "theme-pop" +
            (themePopScroll === "end" ? " at-end" : themePopScroll === "none" ? " no-scroll" : "")
          }
          data-pop="theme"
          role="menu"
          aria-label="选择主题"
          ref={(el) => {
            if (el) {
              const next = el.scrollHeight <= el.clientHeight + 1 ? "none"
                : el.scrollTop + el.clientHeight >= el.scrollHeight - 4 ? "end" : "more";
              if (next !== themePopScroll) setThemePopScroll(next);
            }
          }}
          onScroll={(e) => {
            const el = e.currentTarget;
            setThemePopScroll(
              el.scrollHeight <= el.clientHeight + 1 ? "none"
              : el.scrollTop + el.clientHeight >= el.scrollHeight - 4 ? "end" : "more",
            );
          }}
          style={{
            left: Math.max(8, Math.min(themePop.x, window.innerWidth - 268)),
            bottom: Math.max(8, window.innerHeight - themePop.y),
          }}
          onClick={(e) => e.stopPropagation()}
        >
          <div className="theme-pop-title">主题</div>
          {THEME_OPTIONS.map((t) => (
            <button
              key={t.id}
              role="menuitemradio"
              aria-checked={themeChoice === t.id}
              data-pop-current={themeChoice === t.id ? "true" : undefined}
              className="theme-option"
              onClick={() => {
                pickTheme(t.id);
                setThemePop(null);
              }}
            >
              <span className="theme-swatch" aria-hidden>
                <span className="sw-side" style={{ background: t.side }} />
                <span className="sw-main" style={{ background: t.main }}>
                  <span className="sw-line" style={{ background: t.line }} />
                  <span
                    className="sw-line short"
                    style={{ background: t.line, opacity: 0.45 }}
                  />
                </span>
              </span>
              <span className="t-name">{t.name}</span>
              {themeChoice === t.id && (
                <span className="t-check">
                  <Check size={16} strokeWidth={2.2} />
                </span>
              )}
            </button>
          ))}
        </div>
      )}

      {/* 封面选择：内置渐变库 + 上传本地图片 */}
      {coverPop && selected && (
        <div
          className="cover-pop"
          data-pop="cover"
          role="menu"
          aria-label="选择封面"
          style={{
            left: Math.max(
              12,
              Math.min(
                coverPop.x,
                window.innerWidth - Math.min(340, window.innerWidth - 24) - 12,
              ),
            ),
            top: Math.max(8, Math.min(coverPop.y, window.innerHeight - 340)),
          }}
          onClick={(e) => e.stopPropagation()}
        >
          <div className="cover-pop-head">
            <span>封面</span>
            <button
              className="cover-upload-btn"
              onClick={() => coverFileRef.current?.click()}
            >
              <Upload size={14} strokeWidth={1.8} /> 上传图片
            </button>
          </div>
          <div className="cover-grid">
            {COVER_PRESETS.map((c) => (
              <button
                key={c.id}
                className={
                  "cover-swatch" +
                  (selected.cover === `preset:${c.id}` ? " active" : "")
                }
                style={{ background: c.css }}
                title={c.name}
                aria-label={`封面 ${c.name}`}
                onClick={() => void setPageCover(`preset:${c.id}`)}
              />
            ))}
          </div>
          {selected.cover && (
            <button
              className="cover-remove"
              onClick={() => void setPageCover(null)}
            >
              移除封面
            </button>
          )}
          <input
            ref={coverFileRef}
            type="file"
            accept="image/*"
            hidden
            aria-label="上传封面图片"
            onChange={(e) => {
              const file = e.target.files?.[0];
              if (file) onCoverFile(file);
              e.target.value = "";
            }}
          />
        </div>
      )}

      {/* 图标选择 */}
      {iconPicker && selected && (
        <div
          className="icon-picker"
          data-pop="icon"
          role="menu"
          aria-label="选择页面图标"
          style={{
            left: Math.max(8, Math.min(iconPicker.x, window.innerWidth - 330)),
            top: Math.max(8, Math.min(iconPicker.y, window.innerHeight - 260)),
          }}
          onClick={(e) => e.stopPropagation()}
        >
          <div className="grid">
            {["📄","📚","💡","🎯","🌱","🔥","⭐","🧭","🗂️","✏️","🧠","📅","✅","🚀","🏠","💼","🎨","🔬","📖","🌙","☀️","🍵","🐒","🦉"].map(
              (emo) => (
                <button key={emo} aria-label={`图标 ${emo}`} onClick={() => void setPageIcon(emo)}>
                  {emo}
                </button>
              ),
            )}
          </div>
          {selected.icon && (
            <button className="remove" onClick={() => void setPageIcon(null)}>
              移除图标
            </button>
          )}
        </div>
      )}

      {/* 顶栏更多菜单 */}
      {topMenu && selected && (
        <div
          className="context-menu"
          data-pop="top"
          role="menu"
          aria-label="页面更多操作"
          style={{ left: Math.max(8, Math.min(topMenu.x, window.innerWidth - 208)), top: Math.max(8, Math.min(topMenu.y, window.innerHeight - 320)), transformOrigin: "top right" }}
          onClick={(e) => e.stopPropagation()}
        >
          <button
            onClick={() => {
              setTopMenu(null);
              void navigator.clipboard
                ?.writeText(selected.title || "无标题")
                .then(() => showToast("已复制页面标题"));
            }}
          >
            <FileText size={15} /> 复制页面标题
          </button>
          <button
            onClick={() => {
              setTopMenu(null);
              void openHistory();
            }}
          >
            <History size={15} /> 版本历史
          </button>
          <button
            onClick={() => {
              setTopMenu(null);
              void doExportPage("md");
            }}
          >
            <FileDown size={15} /> 导出 Markdown
          </button>
          <button
            onClick={() => {
              setTopMenu(null);
              void doExportPage("html");
            }}
          >
            <FileDown size={15} /> 导出 HTML
          </button>
          <button
            data-testid="export-pdf"
            onClick={() => {
              setTopMenu(null);
              void doExportPdf();
            }}
          >
            <FileDown size={15} /> 导出 PDF
          </button>
          <button
            onClick={() => {
              setTopMenu(null);
              setSaveTplName(selected.title || "");
            }}
          >
            <LayoutTemplate size={15} /> 存为模板
          </button>
          <div className="menu-sep" />
          <button
            className="danger"
            onClick={() => {
              setTopMenu(null);
              setDeleteTarget(selected);
            }}
          >
            <Trash2 size={15} /> 删除页面
          </button>
        </div>
      )}


      {connectOpen && (
        <Suspense fallback={null}>
        <ServerConnect session={serverSession} onClose={() => setConnectOpen(false)} />
        </Suspense>
      )}

      {shareOpen && selected && serverSession && linkedStorage && workspace && (
        <>
          <div className="pop-backdrop" onClick={() => setShareOpen(false)} />
          <Suspense fallback={null}>
          <SharePanel
            api={linkedStorage.api}
            page={selected}
            workspaceId={workspace.id}
            baseUrl={serverSession.baseUrl}
            onClose={() => setShareOpen(false)}
            onChanged={() => void reloadPages()}
            toast={showToast}
          />
          </Suspense>
        </>
      )}

      {ragOpen && workspace && aiCfg.enabled && (
        <Suspense fallback={null}>
        <RagPanel
          storage={storage}
          api={linkedStorage?.api ?? null}
          workspaceId={workspace.id}
          pages={pages}
          onOpenPage={(pageId) => {
            setSelectedId(pageId);
            setRagOpen(false);
            setDrawerOpen(false);
          }}
          onClose={() => setRagOpen(false)}
          onOpenSettings={(tab) => {
            setRagOpen(false);
            openSettings(tab);
          }}
          toast={showToast}
        />
        </Suspense>
      )}

      {settingsOpen && workspace && (
        <Suspense fallback={null}>
        <SettingsPanel
          api={linkedStorage?.api ?? null}
          storage={storage}
          onStorageChanged={() => void reloadPages()}
          workspaceId={workspace.id}
          initialTab={settingsInitialTab}
          themeChoice={themeChoice}
          onThemeChoice={(id) => pickTheme(id as ThemeChoice)}
          logoColor={logoColor}
          onLogoColor={pickLogoColor}
          followLogo={followLogo}
          onFollowLogo={toggleFollowLogo}
          pageCount={alivePages.length}
          trashCount={trashPages.length}
          onConnect={() => {
            setSettingsOpen(false);
            setConnectOpen(true);
          }}
          onClose={() => setSettingsOpen(false)}
          toast={showToast}
        />
        </Suspense>
      )}

      {/* 导入：MD 文件 / 文件夹 / Notion 导出包 */}
      {importOpen && (
        <div className="modal-backdrop" onClick={() => setImportOpen(false)}>
          <div className="modal import-modal" role="dialog" aria-modal="true" aria-label="导入" onClick={(e) => e.stopPropagation()}>
            <h3>导入</h3>
            <p>把已有笔记带进来。</p>
            <div className="import-options">
              <button onClick={() => importMdRef.current?.click()}>
                <FileText size={18} strokeWidth={1.8} />
                <span>
                  <strong>Markdown 文件</strong>
                  <small>可多选，首个一级标题作页名</small>
                </span>
              </button>
              <button onClick={() => importDirRef.current?.click()}>
                <Archive size={18} strokeWidth={1.8} />
                <span>
                  <strong>Markdown 文件夹</strong>
                  <small>按目录结构建页面树</small>
                </span>
              </button>
              <button onClick={() => importZipRef.current?.click()}>
                <Download size={18} strokeWidth={1.8} />
                <span>
                  <strong>Notion 导出包</strong>
                  <small>ZIP 内的 MD 建页、CSV 建数据库</small>
                </span>
              </button>
              <button
                data-testid="import-yuque"
                onClick={() => importZipRef.current?.click()}
              >
                <Download size={18} strokeWidth={1.8} />
                <span>
                  <strong>语雀导出包</strong>
                  <small>知识库导出 ZIP（Markdown + 附件），按目录建页面树</small>
                </span>
              </button>
              <button
                data-testid="import-siyuan"
                onClick={() => importZipRef.current?.click()}
              >
                <Download size={18} strokeWidth={1.8} />
                <span>
                  <strong>思源导出包</strong>
                  <small>.sy.zip 或 Markdown 包，文档父子关系与附件一并导入</small>
                </span>
              </button>
            </div>
            <div className="modal-actions">
              <button className="ghost-btn" onClick={() => setImportOpen(false)}>
                取消
              </button>
            </div>
            <input
              ref={importMdRef}
              type="file"
              accept=".md,text/markdown"
              multiple
              hidden
              aria-label="选择 Markdown 文件"
              onChange={(e) => {
                void onImportFiles([...(e.target.files ?? [])], "md");
                e.target.value = "";
              }}
            />
            <input
              ref={importDirRef}
              type="file"
              multiple
              hidden
              aria-label="选择 Markdown 文件夹"
              {...({ webkitdirectory: "" } as Record<string, string>)}
              onChange={(e) => {
                void onImportFiles([...(e.target.files ?? [])], "dir");
                e.target.value = "";
              }}
            />
            <input
              ref={importZipRef}
              type="file"
              accept=".zip,application/zip"
              hidden
              aria-label="选择导出包 ZIP（Notion / 语雀 / 思源）"
              onChange={(e) => {
                void onImportFiles([...(e.target.files ?? [])], "zip");
                e.target.value = "";
              }}
            />
          </div>
        </div>
      )}

      {/* 导入对账报告 */}
      {importReport && (
        <div className="modal-backdrop" onClick={() => setImportReport(null)}>
          <div className="modal report-modal" role="dialog" aria-modal="true" aria-label="导入完成" onClick={(e) => e.stopPropagation()}>
            <h3>导入完成{importReport.source ? `（${importReport.source}）` : ""}</h3>
            <div className="report-stats">
              <span>
                <strong>{importReport.createdPages}</strong> 页
              </span>
              <span>
                <strong>{importReport.createdDatabases}</strong> 个数据库
              </span>
              <span>
                <strong>{importReport.createdRows}</strong> 行
              </span>
              <span>
                <strong>{importReport.attachments}</strong> 附件
              </span>
              <span>
                <strong>{importReport.failed.length}</strong> 失败
              </span>
              <span>
                <strong>{importReport.skipped.length}</strong> 跳过
              </span>
            </div>
            <div className="report-list">
              {importReport.details.map((d, i) => (
                <div key={`d${i}`} className="report-row ok">
                  ✓ {d}
                </div>
              ))}
              {importReport.failed.map((f, i) => (
                <div key={`f${i}`} className="report-row fail">
                  ✗ {f.name} —— {f.reason}
                </div>
              ))}
              {importReport.skipped.map((f, i) => (
                <div key={`s${i}`} className="report-row skip">
                  – {f.name} —— {f.reason}
                </div>
              ))}
            </div>
            <div className="modal-actions">
              <button className="primary-btn" onClick={() => setImportReport(null)}>
                完成
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 模板库 */}
      {templatesOpen && (
        <div className="modal-backdrop" onClick={() => setTemplatesOpen(false)}>
          <div className="modal templates-modal" role="dialog" aria-modal="true" aria-label="模板" onClick={(e) => e.stopPropagation()}>
            <h3>模板</h3>
            <p>选模板新建页面。</p>
            <div className="template-grid">
              {BUILTIN_TEMPLATES.map((tpl) => (
                <button
                  key={tpl.id}
                  className="template-card"
                  onClick={() =>
                    void createFromTemplate(tpl.title, tpl.icon, tpl.blocks())
                  }
                >
                  <span className="tpl-icon">{tpl.icon}</span>
                  <strong>{tpl.name}</strong>
                  <small>{tpl.desc}</small>
                </button>
              ))}
              {userTemplates.map((tpl) => (
                <div key={tpl.id} className="template-card-wrap">
                  <button
                    className="template-card"
                    onClick={() =>
                      void createFromTemplate(tpl.name, tpl.icon, tpl.content)
                    }
                  >
                    <span className="tpl-icon">{tpl.icon ?? "📄"}</span>
                    <strong>{tpl.name}</strong>
                    <small>我的模板 · {formatTime(tpl.createdAt)}</small>
                  </button>
                  <button
                    className="tpl-delete"
                    aria-label={`删除模板 ${tpl.name}`}
                    title="删除模板"
                    onClick={() =>
                      void storage
                        .deleteTemplate(tpl.id)
                        .then(() => storage.listTemplates())
                        .then(setUserTemplates)
                    }
                  >
                    <Trash2 size={14} strokeWidth={1.8} />
                  </button>
                </div>
              ))}
            </div>
            <div className="modal-actions">
              <button className="ghost-btn" onClick={() => setTemplatesOpen(false)}>
                关闭
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 存为模板 */}
      {saveTplName !== null && (
        <div className="modal-backdrop" onClick={() => setSaveTplName(null)}>
          <div className="modal" role="dialog" aria-modal="true" aria-label="存为模板" onClick={(e) => e.stopPropagation()}>
            <h3>存为模板</h3>
            <p>当前页存入模板库。</p>
            <input
              className="tpl-name-input"
              aria-label="模板名称"
              value={saveTplName}
              autoFocus
              onChange={(e) => setSaveTplName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                  void saveAsTemplate();
                }
              }}
            />
            <div className="modal-actions">
              <button className="ghost-btn" onClick={() => setSaveTplName(null)}>
                取消
              </button>
              <button className="primary-btn" onClick={() => void saveAsTemplate()}>
                保存模板
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 版本预览（只读） */}
      {versionPreview && (
        <div className="modal-backdrop" onClick={() => setVersionPreview(null)}>
          <div className="modal version-modal" role="dialog" aria-modal="true" aria-label="版本预览" onClick={(e) => e.stopPropagation()}>
            <h3>
              {versionPreview.title || "无标题"}
              <span className="version-when">
                {formatTime(versionPreview.createdAt)} ·{" "}
                {versionPreview.chars.toLocaleString("zh-CN")} 字
              </span>
            </h3>
            <div
              className="version-preview"
              dangerouslySetInnerHTML={{
                __html:
                  contentToHtml(versionPreview.content, {
                    pageTitle: (id) =>
                      pages.find((p) => p.id === id && p.deletedAt === null)
                        ?.title ?? null,
                  }) || "<p>（空内容）</p>",
              }}
            />
            <div className="modal-actions">
              <button className="ghost-btn" onClick={() => setVersionPreview(null)}>
                关闭
              </button>
              <button
                className="primary-btn"
                onClick={() => void restoreVersion(versionPreview)}
              >
                恢复此版本
              </button>
            </div>
          </div>
        </div>
      )}

      {toast && (
        <div className="toast" role="status">
          {(() => {
            const m = toast.match(/^(.*?)(（错误码 [^）]+）)$/);
            return m ? (
              <>
                {m[1]}
                <small className="toast-code">{m[2]}</small>
              </>
            ) : (
              toast
            );
          })()}
        </div>
      )}

      {/* 删除确认 */}
      {deleteTarget && (
        <div className="modal-backdrop" onClick={() => setDeleteTarget(null)}>
          <div className="modal" role="alertdialog" aria-modal="true" aria-label="删除页面确认" onClick={(e) => e.stopPropagation()}>
            <h3>删除「{deleteTarget.title || "无标题"}」？</h3>
            <p>页面及其子页面会移入回收站，{getTrashRetentionDays() > 0 ? `${getTrashRetentionDays()} 天内可恢复，超期自动清理` : "可随时恢复（自动清理已关闭）"}。</p>
            <div className="modal-actions">
              <button className="ghost-btn" onClick={() => setDeleteTarget(null)}>
                取消
              </button>
              <button className="danger-btn" onClick={() => void confirmDelete()}>
                删除
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 回收站 */}
      {trashOpen && (
        <div className="modal-backdrop" onClick={() => setTrashOpen(false)}>
          <div className="modal" role="dialog" aria-modal="true" aria-label="回收站" onClick={(e) => e.stopPropagation()}>
            <h3>回收站</h3>
            {trashPages.length === 0 ? (
              <p>回收站是空的。</p>
            ) : (
              <div className="trash-list">
                {trashPages.map((p) => (
                  <div className="trash-item" key={p.id}>
                    <span className="t">{p.title || "无标题"}</span>
                    <button onClick={() => void restorePage(p)}>恢复</button>
                    <button onClick={() => void purgePage(p)}>彻底删除</button>
                  </div>
                ))}
              </div>
            )}
            <div className="modal-actions">
              <button className="ghost-btn" onClick={() => setTrashOpen(false)}>
                关闭
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
