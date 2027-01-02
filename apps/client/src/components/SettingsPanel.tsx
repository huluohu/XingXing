// 设置面板（M2c API Key/管理员 + M3a 关于/安装 + AI 集成 B 集成/MCP）。
import { humanizeError } from "../errors";
import { useCallback, useEffect, useState } from "react";
import { Bookmark, Cloud, Copy, Download, ExternalLink, HardDrive, Info, Palette, Plug, Search, Settings2, ShieldCheck, Sparkles, Trash2, UserRound, X, Zap } from "lucide-react";
import { isTauri } from "../storage/tauri";
import { useRef } from "react";
import { bookmarkletCode, clipSnapshotDefault } from "./Clipper";
import AiSettingsPane from "./AiSettingsPane";
import McpSettings from "./McpSettings";
import AutomationPane from "./AutomationPane";
import { UpdateSettingsPane } from "./UpdateCheck";
import { loadProxySettings, saveProxySettings, type ProxyMode } from "../net/proxy";
import { getTrashRetentionDays, setTrashRetentionDays } from "../trash";
import StoragePane from "./StoragePane";
import ImgHostPane from "./ImgHostPane";
import type { ApiStorage } from "../storage/api";
import { APP_NAME, APP_VERSION } from "../version";
import { LOGO_COLORS, logoColorOf, type LogoColorId } from "../brand";
import {
  canInstall,
  isIosSafari,
  isStandalone,
  onInstallAvailabilityChange,
  promptInstall,
} from "../pwa";

interface ApiKeyRow {
  id: string; name: string; prefix: string; scope: string;
  workspaceId: string | null; lastUsedAt: number | null; revoked: boolean; createdAt: number;
}
interface McpAuditEntry {
  id: string; userEmail: string; keyName: string | null; keyPrefix: string | null;
  tool: string; status: string; detail: string; createdAt: number;
}
interface AdminUser {
  id: string; email: string; name: string; isAdmin: boolean;
  disabled: boolean; createdAt: number; workspaces: number;
}

export type SettingsTab = "general" | "appearance" | "about" | "ai" | "clip" | "integration" | "automation" | "storage" | "imghost" | "account" | "admin" | "mcp" | "keys";
type PaneTab = Exclude<SettingsTab, "mcp" | "keys">;
const normalizeTab = (t?: SettingsTab): PaneTab | undefined =>
  t === "mcp" || t === "keys" ? "integration" : t;

export default function SettingsPanel(props: {
  /** 单机模式为 null：显示「关于」与「AI」页签（AI 纯客户端，单机可用）。 */
  api: ApiStorage | null;
  /** 单机存储实现（存储面板盘点用）；联机时可不传。 */
  storage?: unknown;
  /** 存储清理后刷新页面列表（回收站变化）。 */
  onStorageChanged?: () => void;
  workspaceId: string;
  onClose: () => void;
  toast: (msg: string) => void;
  /** 打开时落在哪个页签（编辑器未配置引导直达 AI 页）。 */
  initialTab?: SettingsTab;
  /** 关于页展示：页面/回收站计数。 */
  pageCount?: number;
  trashCount?: number;
  themeChoice?: string;
  onThemeChoice?: (id: string) => void;
  logoColor?: LogoColorId;
  onLogoColor?: (id: LogoColorId) => void;
  followLogo?: boolean;
  onFollowLogo?: (on: boolean) => void;
  /** 自动化等需联机页的空状态「连接服务端」入口。 */
  onConnect?: () => void;
}) {
  const { api } = props;
  const [proxy, setProxy] = useState(loadProxySettings);
  const [tab, setTab] = useState<PaneTab>(
    normalizeTab(props.initialTab) ?? "general",
  );
  const [navQuery, setNavQuery] = useState("");
  const [, forceInstall] = useState(0);
  useEffect(
    () => onInstallAvailabilityChange(() => forceInstall((v) => v + 1)),
    [],
  );
  const [keys, setKeys] = useState<ApiKeyRow[]>([]);
  const [keyName, setKeyName] = useState("");
  const [keyScope, setKeyScope] = useState("read");
  const [keyWsOnly, setKeyWsOnly] = useState(true);
  const [newSecret, setNewSecret] = useState("");
  const [curPassword, setCurPassword] = useState("");
  const [nextPassword, setNextPassword] = useState("");
  const [users, setUsers] = useState<AdminUser[] | null>(null);
  const [mcpAudit, setMcpAudit] = useState<McpAuditEntry[]>([]);
  const [regOpen, setRegOpen] = useState<boolean | null>(null);
  const [trashDays, setTrashDays] = useState(() => getTrashRetentionDays());
  const [storageInfo, setStorageInfo] = useState<string>("读取中…");
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const est = await navigator.storage?.estimate?.();
        if (cancelled) return;
        if (!est || est.usage === undefined) {
          setStorageInfo("此设备不支持读取存储用量");
          return;
        }
        const fmt = (n: number) =>
          n >= 1024 ** 3
            ? `${(n / 1024 ** 3).toFixed(2)} GB`
            : n >= 1024 ** 2
              ? `${(n / 1024 ** 2).toFixed(1)} MB`
              : `${Math.max(1, Math.round(n / 1024))} KB`;
        setStorageInfo(
          est.quota
            ? `本机已用 ${fmt(est.usage)} / 可用 ${fmt(est.quota)}`
            : `本机已用 ${fmt(est.usage)}`,
        );
      } catch (e) {
        if (!cancelled) setStorageInfo("存储用量读取失败");
        console.warn("[migu] 存储用量读取失败", e);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);
  const [serverTrashDays, setServerTrashDays] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [clipServer, setClipServer] = useState(
    () =>
      api?.currentSession.baseUrl ??
      localStorage.getItem("migu-clip-server") ??
      "https://your-server.example.com",
  );
  const [clipSnapshot, setClipSnapshot] = useState(clipSnapshotDefault);
  const bookmarkletRef = useRef<HTMLAnchorElement>(null);
  const bookmarklet = bookmarkletCode(clipServer);
  useEffect(() => {
    // React 会拦截 javascript: href，拖拽小书签需命令式赋值
    bookmarkletRef.current?.setAttribute("href", bookmarklet);
  }, [bookmarklet, tab]);

  const loadKeys = useCallback(async () => {
    if (!api) return;
    try {
      const r = await api.call<{ keys: ApiKeyRow[] }>("GET", "/api/api-keys");
      setKeys(r.keys);
    } catch (e) { props.toast(humanizeError(e)); }
  }, [api]); // eslint-disable-line react-hooks/exhaustive-deps
  const loadAdmin = useCallback(async () => {
    if (!api) return;
    try {
      const r = await api.call<{ users: AdminUser[] }>("GET", "/api/admin/users");
      setUsers(r.users);
      const s = await api.call<{ registrationOpen: boolean; trashRetentionDays: number }>(
        "GET", "/api/admin/settings",
      );
      setRegOpen(s.registrationOpen);
      setServerTrashDays(s.trashRetentionDays);
      const audit = await api.call<{ entries: McpAuditEntry[] }>(
        "GET", "/api/admin/mcp-audit?limit=50",
      ).catch(() => ({ entries: [] as McpAuditEntry[] }));
      setMcpAudit(audit.entries);
    } catch (e) {
      // 403 = 非管理员，隐藏管理员页签是预期；其余错误要出声
      if ((e as { status?: number }).status !== 403)
        props.toast(humanizeError(e, "管理员信息载入失败"));
      setUsers(null);
    }
  }, [api]);
  useEffect(() => { void loadKeys(); void loadAdmin(); }, [loadKeys, loadAdmin]);

  const createKey = async () => {
    if (!api) return;
    setBusy(true);
    try {
      const r = await api.call<{ secret: string }>("POST", "/api/api-keys", {
        name: keyName.trim() || "未命名 Key",
        scope: keyScope,
        ...(keyWsOnly ? { workspaceId: props.workspaceId } : {}),
      });
      setNewSecret(r.secret);
      setKeyName("");
      await loadKeys();
    } catch (e) { props.toast(humanizeError(e)); } finally { setBusy(false); }
  };

  const changePassword = async () => {
    if (!api) return;
    if (nextPassword.length < 8) return props.toast("新密码至少 8 位");
    setBusy(true);
    try {
      const r = await api.call<{ revokedSessions: number }>(
        "POST",
        "/api/auth/change-password",
        { currentPassword: curPassword, newPassword: nextPassword },
      );
      setCurPassword("");
      setNextPassword("");
      props.toast(
        r.revokedSessions > 0
          ? `密码已修改，其他 ${r.revokedSessions} 个登录会话已吊销`
          : "密码已修改",
      );
    } catch (e) { props.toast(humanizeError(e, "改密失败")); } finally { setBusy(false); }
  };

  const remoteMcpUrl = api
    ? `${api.currentSession.baseUrl.replace(/\/+$/, "")}/mcp`
    : null;
  const remoteSnippet = remoteMcpUrl
    ? JSON.stringify(
        {
          mcpServers: {
            migu: {
              type: "http",
              url: remoteMcpUrl,
              headers: { Authorization: "Bearer <你的 API Key>" },
            },
          },
        },
        null,
        2,
      )
    : "";
  const localSnippet = JSON.stringify(
    { mcpServers: { migu: { command: "migu", args: ["mcp"] } } },
    null,
    2,
  );
  const copyText = (text: string) =>
    void navigator.clipboard.writeText(text).then(() => props.toast("已复制"));

  const navItems: { id: PaneTab; label: string; icon: React.ReactNode; group: string; keywords: string; show: boolean }[] = [
    { id: "general", label: "通用", icon: <Settings2 size={15} />, group: "个人", keywords: "作者名 评论 速记 快速记录 主题 深色 浅色 暖纸 护眼 外观 代理 网络 proxy", show: true },
    { id: "ai", label: "AI", icon: <Sparkles size={15} />, group: "功能", keywords: "模型 key 写作 问答 ollama", show: true },
    { id: "clip", label: "剪藏", icon: <Bookmark size={15} />, group: "功能", keywords: "网页 公众号 书签 快照", show: true },
    { id: "integration", label: "集成", icon: <Plug size={15} />, group: "功能", keywords: "mcp api key 接口 外部工具", show: true },
    { id: "automation", label: "自动化", icon: <Zap size={15} />, group: "功能", keywords: "webhook 规则 触发", show: true },
    { id: "storage", label: "存储", icon: <HardDrive size={15} />, group: "数据", keywords: "占用 清理 回收站 索引 数据位置 备份", show: true },
    { id: "imghost", label: "图床", icon: <Cloud size={15} />, group: "数据", keywords: "图片 s3 兰空 picgo 附件", show: true },
    { id: "account", label: "账号", icon: <UserRound size={15} />, group: "服务端", keywords: "密码 登录", show: !!api },
    { id: "admin", label: "管理员", icon: <ShieldCheck size={15} />, group: "服务端", keywords: "注册 用户 禁用 审计", show: !!users },
    { id: "about", label: "关于", icon: <Info size={15} />, group: "其他", keywords: "版本 更新 下载 仓库", show: true },
  ];
  const visibleNav = navItems.filter((n) => n.show);
  const searchIndex: { label: string; tab: PaneTab; keywords: string }[] = [
    { label: "评论作者名", tab: "general", keywords: "作者 显示名" },
    { label: "主题", tab: "general", keywords: "外观 深色 浅色 暖纸 护眼" },
    { label: "AI 模型与 Key", tab: "ai", keywords: "模型 写作 ollama" },
    { label: "剪藏小书签", tab: "clip", keywords: "网页 公众号 快照" },
    { label: "MCP 集成", tab: "integration", keywords: "外部工具 claude cursor" },
    { label: "API Key", tab: "integration", keywords: "接口 token" },
    { label: "Webhook 与自动化规则", tab: "automation", keywords: "触发 通知" },
    { label: "存储占用与清理", tab: "storage", keywords: "空间 孤儿附件 索引" },
    { label: "回收站保留天数", tab: "storage", keywords: "自动清理 删除" },
    { label: "数据存储位置", tab: "storage", keywords: "目录 迁移 文件夹" },
    { label: "图床", tab: "imghost", keywords: "图片 s3 兰空 picgo" },
    { label: "修改密码", tab: "account", keywords: "账号 登录" },
    { label: "开放注册", tab: "admin", keywords: "管理员 用户 禁用" },
    { label: "检查更新", tab: "about", keywords: "版本 下载 升级" },
  ];
  const searchHits = navQuery.trim()
    ? searchIndex.filter((e) => (e.label + e.keywords).toLowerCase().includes(navQuery.trim().toLowerCase()))
    : [];

  return (
    <div className="modal-backdrop" onClick={props.onClose}>
      <div className={"modal settings-modal" + (tab === "imghost" ? " settings-modal-wide" : "")} role="dialog" aria-modal="true" aria-label="设置" onClick={(e) => e.stopPropagation()}>
        <div className="share-head">
          <span>设置</span>
          <button className="icon-btn" aria-label="关闭" onClick={props.onClose}><X size={16} /></button>
        </div>
        <div className="settings-layout">
          <nav className="settings-nav" aria-label="设置导航">
            <label className="settings-search">
              <Search size={14} />
              <input aria-label="搜索设置" placeholder="搜索设置" value={navQuery} onChange={(e) => setNavQuery(e.target.value)} />
            </label>
            {navQuery.trim() && (
              <div className="settings-search-hits" data-testid="settings-search-hits">
                {searchHits.map((h) => (
                  <button key={h.label} className="settings-nav-item" onClick={() => { setTab(h.tab); setNavQuery(""); }}>
                    {h.label}
                  </button>
                ))}
                {searchHits.length === 0 && <p className="share-hint">没有匹配的设置项</p>}
              </div>
            )}
            <div className="settings-nav-list">
              {visibleNav.map((n, i) => (
                <span key={n.id} className="settings-nav-item-wrap">
                  {(i === 0 || visibleNav[i - 1].group !== n.group) && (
                    <span className="settings-nav-group">{n.group}</span>
                  )}
                  <button
                    className={"settings-nav-item" + (tab === n.id ? " active" : "")}
                    data-testid={`settings-tab-${n.id}`}
                    aria-current={tab === n.id ? "page" : undefined}
                    onClick={() => setTab(n.id)}
                  >
                    {n.icon} {n.label}
                  </button>
                </span>
              ))}
              {visibleNav.length === 0 && <p className="share-hint">没有匹配的设置</p>}
            </div>
          </nav>
          <div className="settings-content">
        {tab === "general" && (
          <div data-testid="general-pane">
            <h4 className="settings-section-title">通用</h4>
            <label className="settings-author">
              评论作者名（单机评论显示名）
              <input
                aria-label="评论作者名"
                defaultValue={localStorage.getItem("migu-author-name") || "我"}
                maxLength={40}
                onChange={(e) => localStorage.setItem("migu-author-name", e.target.value)}
              />
            </label>
            <div className="share-label-row"><span className="share-label">快速记录</span></div>
            <p className="share-hint">Ctrl/Cmd + Alt + N 打开，回车存入收件箱。</p>
            <div className="share-label-row"><span className="share-label">网络代理（桌面直连）</span></div>
            {isTauri() ? (
              <>
                <div className="theme-option-row" role="radiogroup" aria-label="代理模式">
                  {([["system", "跟随系统"], ["manual", "手动填写"], ["direct", "直连"]] as [ProxyMode, string][]).map(([id, name]) => (
                    <button key={id} role="radio" aria-checked={proxy.mode === id}
                      className={"ghost-btn small" + (proxy.mode === id ? " theme-active" : "")}
                      onClick={() => { const v = { ...proxy, mode: id }; setProxy(v); saveProxySettings(v); }}>
                      {name}
                    </button>
                  ))}
                </div>
                {proxy.mode === "manual" && (
                  <label className="settings-author">
                    代理地址
                    <input aria-label="代理地址" placeholder="http://127.0.0.1:7890"
                      value={proxy.url}
                      onChange={(e) => { const v = { ...proxy, url: e.target.value }; setProxy(v); saveProxySettings(v); }} />
                  </label>
                )}
                <p className="share-hint">AI、图床等直连请求走此代理；本机地址始终直连。</p>
              </>
            ) : (
              <p className="share-hint">Web 版走浏览器代理。</p>
            )}

          </div>
        )}

        {tab === "general" && (
          <div data-testid="appearance-pane">
            <div className="share-label-row"><span className="share-label">外观 · Logo 配色</span></div>
            <div className="logo-color-row" role="radiogroup" aria-label="Logo 配色">
              {LOGO_COLORS.map((c) => (
                <button
                  key={c.id}
                  role="radio"
                  aria-checked={props.logoColor === c.id}
                  data-testid={`logo-color-${c.id}`}
                  className={"logo-color-option" + (props.logoColor === c.id ? " active" : "")}
                  onClick={() => props.onLogoColor?.(c.id)}
                >
                  <img src={c.logo} alt="" />
                  {c.name}
                </button>
              ))}
            </div>
            <p className="share-hint">
              应用内的 Logo 和吉祥物围巾随配色切换；桌面图标（Dock / 任务栏 / 安装包）固定为朱砂版。
            </p>
            <div className="follow-logo-row">
              <span className="follow-logo-text">主题跟随 Logo 配色</span>
              <button
                className={"switch" + (props.followLogo ? " on" : "")}
                role="switch"
                aria-checked={!!props.followLogo}
                aria-label="主题跟随 Logo 配色"
                data-testid="follow-logo-switch"
                onClick={() => props.onFollowLogo?.(!props.followLogo)}
              >
                <span />
              </button>
            </div>
            <div className="share-label-row"><span className="share-label">外观 · 主题</span></div>
            <div className="theme-option-row">
              {[
                ["system", "跟随系统"], ["light", "浅色"], ["dark", "深色"], ["warm", "暖纸"], ["eye", "护眼"],
              ].map(([id, name]) => (
                <button
                  key={id}
                  className={"ghost-btn small" + (props.themeChoice === id ? " theme-active" : "")}
                  aria-pressed={props.themeChoice === id}
                  onClick={() => props.onThemeChoice?.(id)}
                >
                  {name}
                </button>
              ))}
            </div>
            <div className="share-label-row"><span className="share-label">配色主题</span></div>
            <div className="theme-option-row">
              {LOGO_COLORS.map((c) => {
                const id = `brand-${c.id}`;
                return (
                  <button
                    key={id}
                    data-testid={`brand-theme-${c.id}`}
                    className={"ghost-btn small" + (props.themeChoice === id ? " theme-active" : "")}
                    aria-pressed={props.themeChoice === id}
                    onClick={() => props.onThemeChoice?.(id)}
                  >
                    {c.name}
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {tab === "about" && (
          <div className="about-pane">
            <h4 className="settings-section-title">关于</h4>
            <img src={logoColorOf(props.logoColor ?? "zhusha").logo} alt="" className="about-icon" />
            <div className="about-name">{APP_NAME}</div>
            <div className="about-version">版本 {APP_VERSION} · {api ? "联机（已连接服务端）" : "单机（数据只在这台设备）"}</div>
            <p className="share-hint about-tagline">
本地优先知识库。
            </p>
            <UpdateSettingsPane toast={props.toast} serverConnected={!!api} />
            <dl className="about-facts" data-testid="about-facts">
              <div><dt>存储</dt><dd>{storageInfo}</dd></div>
              {props.pageCount !== undefined && (
                <div><dt>页面</dt><dd>{props.pageCount} 页</dd></div>
              )}
              {props.trashCount !== undefined && (
                <div><dt>回收站</dt><dd>{props.trashCount} 页</dd></div>
              )}
            </dl>
            {!isTauri() && !isStandalone() && (
              <button
                className="primary-btn"
                data-testid="pwa-install"
                onClick={() => {
                  if (canInstall()) {
                    void promptInstall().then((ok) => props.toast(ok ? "已安装到桌面" : "已取消安装"));
                  } else if (isIosSafari()) {
                    props.toast("点浏览器分享按钮，选择「添加到主屏幕」");
                  } else {
                    props.toast("在浏览器菜单里选择「安装应用 / 添加到主屏幕」");
                  }
                }}
              >
                <Download size={15} /> 安装到桌面
              </button>
            )}
            <div className="about-links">
              <a href="https://github.com/huluohu/Migu" target="_blank" rel="noreferrer">
                <ExternalLink size={13} /> 项目仓库
              </a>
              <a href="https://github.com/huluohu/Migu/releases" target="_blank" rel="noreferrer">
                <ExternalLink size={13} /> 更新日志
              </a>
            </div>
          </div>
        )}

        {tab === "ai" && (
          <>
            <h4 className="settings-section-title">AI</h4>
            <AiSettingsPane toast={props.toast} />
          </>
        )}

        {tab === "clip" && (
          <div data-testid="clip-pane">
            <h4 className="settings-section-title">剪藏</h4>
            <p className="share-hint">
              把网页和公众号文章剪进知识库。抓取在服务端完成，单机模式需先连接服务端。
            </p>
            <div className="share-label-row">
              <span className="share-label">书签栏小书签</span>
            </div>
            <p className="share-hint">
              拖到浏览器书签栏，在文章页点它即可剪藏。
            </p>
            <div className="link-row">
              <input
                aria-label="服务端地址"
                value={clipServer}
                onChange={(e) => {
                  setClipServer(e.target.value);
                  localStorage.setItem("migu-clip-server", e.target.value);
                }}
              />
            </div>
            <div className="clip-bookmarklet-row">
              <a
                ref={bookmarkletRef}
                className="clip-bookmarklet"
                href="#clip"
                onClick={(e) => e.preventDefault()}
                title="拖到书签栏"
              >
                <Bookmark size={14} /> 剪藏到迷谷
              </a>
              <button
                className="ghost-btn small"
                onClick={() => copyText(bookmarklet)}
              >
                <Copy size={14} /> 复制小书签代码
              </button>
            </div>
            <code className="clip-bookmarklet-code">{bookmarklet}</code>
            <div className="share-label-row">
              <span className="share-label">保存原文快照</span>
              <button
                className={"switch" + (clipSnapshot ? " on" : "")}
                role="switch"
                aria-checked={clipSnapshot}
                aria-label="剪藏默认保存原文快照"
                onClick={() => {
                  const next = !clipSnapshot;
                  setClipSnapshot(next);
                  localStorage.setItem("migu-clip-snapshot", next ? "1" : "0");
                }}
              >
                <span />
              </button>
            </div>
            <p className="share-hint">
              原文存为附件，链接失效也能回看。
            </p>
            <div className="share-label-row">
              <span className="share-label">微信公众号文章</span>
            </div>
            <p className="share-hint">
              微信里复制文章链接，回到迷谷点「剪藏」粘贴。
            </p>
            <div className="share-label-row">
              <span className="share-label">快速记录</span>
            </div>
            <p className="share-hint">
              Ctrl/Cmd + Alt + N 打开，回车存入收件箱。
            </p>
          </div>
        )}

        {tab === "integration" && (
          <div data-testid="mcp-pane">
            <h4 className="settings-section-title">集成</h4>
            <p className="share-hint">
              让外部 AI（Claude Code、Cursor 等）通过 MCP 读写知识库。写入进版本历史，权限与页面权限一致。
            </p>
            <div className="share-label-row">
              <span className="share-label">远程 MCP（服务端）</span>
            </div>
            {remoteMcpUrl ? (
              <>
                <div className="link-row">
                  <input readOnly value={remoteMcpUrl} aria-label="远程 MCP 地址" />
                  <button className="ghost-btn small" onClick={() => copyText(remoteMcpUrl)}>
                    <Copy size={14} /> 复制
                  </button>
                </div>
                <p className="share-hint">
                  鉴权用 API Key（Bearer）。
                  <button className="text-btn" onClick={() => document.getElementById("settings-api-keys")?.scrollIntoView({ behavior: "smooth" })}>
                    在下方「API Key」生成
                  </button>
                  ，把配置粘到客户端并换上 Key：
                </p>
                <div className="mcp-snippet-wrap">
                  <pre className="mcp-snippet">{remoteSnippet}</pre>
                  <button className="ghost-btn small" onClick={() => copyText(remoteSnippet)}>
                    <Copy size={14} /> 复制配置
                  </button>
                </div>
              </>
            ) : (
              <p className="share-hint">
                绑定服务端后显示远程 MCP 地址。
              </p>
            )}
            <div className="share-label-row">
              <span className="share-label">本地 MCP（桌面端，单机可用）</span>
            </div>
            <p className="share-hint">
              命令 <code>migu mcp</code> 直连本地工作区。客户端配置：
            </p>
            <div className="mcp-snippet-wrap">
              <pre className="mcp-snippet">{localSnippet}</pre>
              <button className="ghost-btn small" onClick={() => copyText(localSnippet)}>
                <Copy size={14} /> 复制配置
              </button>
            </div>
            <p className="share-hint">
              Skill 包在仓库 skills/migu/。
            </p>
            <McpSettings toast={props.toast} />
          </div>
        )}

        {tab === "automation" && (
          <>
            <h4 className="settings-section-title">自动化</h4>
          <AutomationPane
            api={api}
            workspaceId={props.workspaceId}
            toast={props.toast}
            onConnect={props.onConnect}
          />
          </>
        )}

        {tab === "account" && api && (
          <div data-testid="account-pane">
            <h4 className="settings-section-title">账号</h4>
            <p className="share-hint">
              改后其他设备需重新登录。
            </p>
            <label className="settings-author">
              当前密码
              <input
                aria-label="当前密码"
                type="password"
                autoComplete="current-password"
                value={curPassword}
                onChange={(e) => setCurPassword(e.target.value)}
              />
            </label>
            <label className="settings-author">
              新密码（至少 8 位）
              <input
                aria-label="新密码"
                type="password"
                autoComplete="new-password"
                value={nextPassword}
                onChange={(e) => setNextPassword(e.target.value)}
              />
            </label>
            <button
              className="primary-btn"
              disabled={busy || !curPassword || nextPassword.length < 8}
              onClick={() => void changePassword()}
            >
              修改密码
            </button>
          </div>
        )}
        {tab === "imghost" && (
          <>
          <h4 className="settings-section-title">图床</h4>
          <ImgHostPane
            linked={Boolean(api)}
            storage={props.storage}
            workspaceId={props.workspaceId}
            toast={props.toast}
          />
          </>
        )}
        {tab === "storage" && (
          <>
          <h4 className="settings-section-title">存储</h4>
          {!api && (
            <div data-testid="trash-retention">
              <label className="settings-author">
                回收站保留天数（单机）
                <input
                  aria-label="回收站保留天数"
                  type="number" min={0} max={3650} value={trashDays}
                  onChange={(e) => {
                    const n = Math.max(0, Math.floor(Number(e.target.value) || 0));
                    setTrashDays(n);
                    setTrashRetentionDays(n);
                  }}
                />
              </label>
              <p className="share-hint">超期的回收站页面打开应用时彻底删除。0 = 不清理。</p>
            </div>
          )}
          <StoragePane
            api={api}
            storage={props.storage}
            workspaceId={props.workspaceId}
            toast={props.toast}
            onChanged={props.onStorageChanged}
          />
          </>
        )}

        {tab === "integration" && api && (
          <div id="settings-api-keys">
            <div className="share-label-row"><span className="share-label">API Key</span></div>
            <p className="share-hint">
              调用开放接口用。明文只显示一次。
              {api && (
                <>
                  {" "}接口文档（OpenAPI）：
                  <a
                    href={`${api.currentSession.baseUrl.replace(/\/+$/, "")}/api/openapi.json`}
                    target="_blank"
                    rel="noreferrer"
                    data-testid="openapi-link"
                  >
                    /api/openapi.json
                  </a>

                </>
              )}
            </p>
            <div className="invite-row">
              <input aria-label="Key 名称" placeholder="Key 名称，如：脚本备份" value={keyName}
                onChange={(e) => setKeyName(e.target.value)} />
              <select aria-label="Key 权限" value={keyScope} onChange={(e) => setKeyScope(e.target.value)}>
                <option value="read">只读</option>
                <option value="write">读写</option>
              </select>
              <label className="check-label">
                <input type="checkbox" aria-label="限本工作区" checked={keyWsOnly}
                  onChange={(e) => setKeyWsOnly(e.target.checked)} /> 限本工作区
              </label>
              <button className="primary-btn small" disabled={busy} onClick={() => void createKey()}>生成</button>
            </div>
            {newSecret && (
              <div className="link-row secret-row">
                <input readOnly aria-label="新生成的 API Key（只显示一次）" value={newSecret} />
                <button className="ghost-btn small"
                  onClick={() => void navigator.clipboard.writeText(newSecret).then(() => props.toast("已复制"))}>
                  <Copy size={14} /> 复制
                </button>
              </div>
            )}
            <div className="member-list">
              {keys.map((k) => (
                <div className="member-row" key={k.id}>
                  <span className="member-meta">
                    <span className="member-name">{k.name} <code>{k.prefix}…</code></span>
                    <span className="member-email">
                      {k.scope === "write" ? "读写" : "只读"}
                      {k.workspaceId ? " · 限工作区" : " · 全部工作区"}
                      {k.lastUsedAt ? ` · 最后使用 ${new Date(k.lastUsedAt).toLocaleString("zh-CN")}` : " · 未使用"}
                      {k.revoked ? " · 已吊销" : ""}
                    </span>
                  </span>
                  {!k.revoked && (
                    <button className="icon-btn" aria-label="吊销" title="吊销"
                      onClick={() => { if (window.confirm(`吊销 Key「${k.name}」？用它的脚本和 AI 客户端会立即失效。`)) void api?.call("DELETE", `/api/api-keys/${k.id}`).then(loadKeys); }}>
                      <Trash2 size={15} />
                    </button>
                  )}
                </div>
              ))}
              {keys.length === 0 && <p className="share-hint">还没有 API Key。</p>}
            </div>
          </div>
        )}

        {tab === "admin" && users && (
          <div>
            <h4 className="settings-section-title">管理员</h4>
            <div className="share-label-row">
              <span className="share-label">开放注册</span>
              <button
                className={"switch" + (regOpen ? " on" : "")}
                role="switch" aria-checked={Boolean(regOpen)} aria-label="开放注册开关"
                onClick={() => void api?.call("PUT", "/api/admin/settings", { registrationOpen: !regOpen })
                  .then(() => { setRegOpen(!regOpen); props.toast(!regOpen ? "已开放注册" : "已关闭注册（邀请仍可注册）"); })}
              ><span /></button>
            </div>
            <p className="share-hint">
              打开后任何人可注册；关闭时邀请链接仍可注册。
            </p>
            <div className="share-label-row">
              <span className="share-label">回收站保留天数（服务端）</span>
              <span className="link-row" style={{ flex: "0 0 auto" }}>
                <input
                  aria-label="服务端回收站保留天数"
                  type="number"
                  min={0}
                  max={3650}
                  style={{ width: 90 }}
                  value={serverTrashDays ?? 30}
                  onChange={(e) =>
                    setServerTrashDays(Math.max(0, Math.floor(Number(e.target.value) || 0)))
                  }
                />
                <button
                  className="ghost-btn small"
                  onClick={() => void api?.call<{ purged: number }>(
                    "PUT", "/api/admin/settings",
                    { trashRetentionDays: serverTrashDays ?? 30 },
                  ).then((r) => props.toast(
                    r.purged ? `已保存，并清理了 ${r.purged} 页超期回收站` : "已保存",
                  )).catch((e) => props.toast(humanizeError(e)))}
                >
                  保存
                </button>
              </span>
            </div>
            <p className="share-hint">
              超期页面自动彻底删除，保存时立即清一轮。0 = 不清理。
            </p>
            <div className="member-list">
              {users.map((u) => (
                <div className="member-row" key={u.id}>
                  <span className="member-avatar">{(u.name || u.email).slice(0, 1).toUpperCase()}</span>
                  <span className="member-meta">
                    <span className="member-name">{u.name || u.email}{u.isAdmin ? " · 实例管理员" : ""}</span>
                    <span className="member-email">
                      {u.email} · {u.workspaces} 个工作区{u.disabled ? " · 已禁用" : ""}
                    </span>
                  </span>
                  {!u.isAdmin && (
                    <button className="ghost-btn small"
                      onClick={() => { if (u.disabled || window.confirm(`禁用 ${u.email}？对方将无法登录。`)) void api?.call("PATCH", `/api/admin/users/${u.id}`, { disabled: !u.disabled })
                        .then(() => { props.toast(u.disabled ? "已启用" : "已禁用"); return loadAdmin(); })
                        .catch((e) => props.toast(humanizeError(e))); }}>
                      {u.disabled ? "启用" : "禁用"}
                    </button>
                  )}
                </div>
              ))}
            </div>
            <div className="share-label-row">
              <span className="share-label">MCP 审计日志</span>
            </div>
            <p className="share-hint">
              最近 50 条：
            </p>
            <div className="member-list" data-testid="mcp-audit-list">
              {mcpAudit.map((e) => (
                <div className="member-row" key={e.id}>
                  <span className="member-meta">
                    <span className="member-name">
                      {e.tool} · {e.status === "ok" ? "成功" : "失败"}
                    </span>
                    <span className="member-email">
                      {e.userEmail}
                      {e.keyName ? ` · Key「${e.keyName}」` : ""}
                      {e.keyPrefix ? ` ${e.keyPrefix}…` : ""}
                      {" · "}{new Date(e.createdAt).toLocaleString("zh-CN")}
                      {e.detail ? ` · ${e.detail}` : ""}
                    </span>
                  </span>
                </div>
              ))}
              {mcpAudit.length === 0 && (
                <p className="share-hint">还没有 MCP 调用记录。</p>
              )}
            </div>
          </div>
        )}
          </div>
        </div>
      </div>
    </div>
  );
}
