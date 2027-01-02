// 版本更新检查与下载：启动后静默查最新版，有新版在侧栏底部克制提示 +
// 设置「关于」页展示说明与下载入口。
// 路线（照 Ottr）：拉 Release 静态资产 latest.json 清单
// （releases/latest/download/latest.json，发版流水线生成），不走
// GitHub API 未认证接口——那有 60 次/小时/IP 限流，代理共享出口必爆。
// 检查 + 浏览器下载安装包（Tauri 桌面经 opener 插件打开系统浏览器），
// 不做应用内静默安装；Tauri updater 插件路线评估见 docs/updater.md。
import { useEffect, useState, useSyncExternalStore } from "react";
import { Copy, Download, ExternalLink, RefreshCw } from "lucide-react";
import { APP_VERSION } from "../version";
import { isTauri } from "../storage/tauri";

export const RELEASES_MANIFEST =
  "https://github.com/huluohu/Migu/releases/latest/download/latest.json";
export const RELEASES_PAGE =
  "https://github.com/huluohu/Migu/releases/latest";

const AUTO_KEY = "migu-update-auto";
const SKIP_KEY = "migu-update-skip";

// ---------- 纯逻辑（verify-update 以 mock API + UA 模拟覆盖） ----------

export interface ReleaseAsset {
  name: string;
  url: string;
  size: number;
}

export interface ReleaseInfo {
  /** 去掉 v 前缀的版本号，如 0.1.2 */
  version: string;
  tag: string;
  name: string;
  /** release body 已纯文本化并截断的更新说明摘要 */
  notes: string;
  htmlUrl: string;
  publishedAt: string;
  assets: ReleaseAsset[];
}

export type UpdateOs =
  | "windows"
  | "macos"
  | "linux"
  | "android"
  | "ios"
  | "unknown";
export type UpdateArch = "arm64" | "x64" | "universal" | "unknown";

export interface UpdatePlatform {
  os: UpdateOs;
  arch: UpdateArch;
  tauri: boolean;
}

/** 解析 semver 核心段（忽略 v 前缀与 -prerelease/+build 后缀）；非法返回 null。 */
export function parseSemver(v: string): [number, number, number] | null {
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(v.trim());
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

/** a>b 返回 1，a<b 返回 -1，相等/无法解析返回 0。 */
export function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return 0;
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] > pb[i] ? 1 : -1;
  }
  return 0;
}

export function isNewerVersion(latest: string, current: string): boolean {
  return compareSemver(latest, current) > 0;
}

/** release body（markdown）→ 纯文本摘要，截断到 max 字。 */
export function markdownToPlainText(md: string, max = 600): string {
  const text = (md ?? "")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "") // 图片
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1") // 链接留文字
    .replace(/<[^>]+>/g, "") // HTML 标签
    .replace(/^#{1,6}\s+/gm, "") // 标题井号
    .replace(/^>\s?/gm, "") // 引用
    .replace(/^\s*[-*+]\s+/gm, "· ") // 无序列表
    .replace(/^\s*\d+[.)]\s+/gm, "· ") // 有序列表
    .replace(/^\s*(-{3,}|\*{3,}|_{3,})\s*$/gm, "") // 分隔线
    .replace(/(\*\*|__)(.+?)\1/g, "$2") // 粗体
    .replace(/(\*|_)(.+?)\1/g, "$2") // 斜体
    .replace(/`([^`]+)`/g, "$1") // 行内代码
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return text.length > max ? text.slice(0, max).trimEnd() + "…" : text;
}

/** 从 UA 判断操作系统；架构 UA 里不可靠（Mac 恒报 Intel），另走 UA-CH 探测。 */
export function detectOs(ua: string): UpdateOs {
  if (/android/i.test(ua)) return "android";
  if (/iphone|ipad|ipod/i.test(ua)) return "ios";
  if (/windows/i.test(ua)) return "windows";
  if (/macintosh|mac os x/i.test(ua)) return "macos";
  if (/linux|x11|cros/i.test(ua)) return "linux";
  return "unknown";
}

/**
 * 按平台挑资产。命名以 .github/workflows/release.yml 实际产物为准：
 * Win `migu_<ver>_x64-setup.exe`（nsis）/ `_x64_zh-CN.msi`；
 * Mac `migu_<ver>_universal|aarch64|x64.dmg`；
 * Linux `migu_<ver>_amd64.AppImage` / `_amd64.deb`；
 * Android `migu_<ver>_arm64-v8a.apk` / `_x86_64.apk`。
 */
export function pickAssets(
  assets: ReleaseAsset[],
  platform: UpdatePlatform,
): { primary: ReleaseAsset | null; alternatives: ReleaseAsset[] } {
  const find = (re: RegExp) => assets.find((a) => re.test(a.name)) ?? null;
  const rest = (primary: ReleaseAsset | null, pool: ReleaseAsset[]) =>
    pool.filter((a) => a !== primary);
  switch (platform.os) {
    case "windows": {
      const primary = find(/-setup\.exe$/i) ?? find(/\.exe$/i);
      return { primary, alternatives: rest(primary, assets.filter((a) => /\.msi$/i.test(a.name))) };
    }
    case "macos": {
      const dmgs = assets.filter((a) => /\.dmg$/i.test(a.name));
      const byArch =
        platform.arch === "arm64"
          ? find(/_aarch64\.dmg$/i)
          : platform.arch === "x64"
            ? find(/_x64\.dmg$/i)
            : null;
      // 架构未知（非 Tauri / 探测不到）给 universal，任何 Mac 都能装
      const primary = byArch ?? find(/_universal\.dmg$/i) ?? dmgs[0] ?? null;
      return { primary, alternatives: rest(primary, dmgs) };
    }
    case "linux": {
      const primary = find(/\.AppImage$/i);
      const deb = find(/\.deb$/i);
      return {
        primary: primary ?? deb,
        alternatives: primary && deb ? [deb] : [],
      };
    }
    case "android": {
      const apks = assets.filter((a) => /\.apk$/i.test(a.name));
      const primary =
        platform.arch === "x64"
          ? (find(/x86_64.*\.apk$/i) ?? find(/arm64-v8a.*\.apk$/i))
          : (find(/arm64-v8a.*\.apk$/i) ?? apks[0] ?? null);
      return { primary, alternatives: rest(primary, apks) };
    }
    default:
      return { primary: null, alternatives: [] };
  }
}

export class UpdateCheckError extends Error {
  constructor(
    public kind: "network" | "not-found" | "http" | "bad-data" | "timeout",
    message: string,
  ) {
    super(message);
  }
}

/** 更新检查超时：网络挂住时不能永久停在「检查中…」。 */
export const UPDATE_CHECK_TIMEOUT_MS = 15_000;

type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;

/** 清单缺资产时按发版命名规则拼下载链接（大小未知，界面不显示）。 */
export function synthesizeAssets(version: string, tag: string): ReleaseAsset[] {
  const names = [
    `migu_${version}_x64-setup.exe`,
    `migu_${version}_x64_zh-CN.msi`,
    `migu_${version}_universal.dmg`,
    `migu_${version}_aarch64.dmg`,
    `migu_${version}_x64.dmg`,
    `migu_${version}_amd64.AppImage`,
    `migu_${version}_amd64.deb`,
    `migu_${version}_arm64-v8a.apk`,
    `migu_${version}_x86_64.apk`,
    `migu-web-v${version}.tar.gz`,
  ];
  return names.map((name) => ({
    name,
    url: `https://github.com/huluohu/Migu/releases/download/${tag}/${name}`,
    size: 0,
  }));
}

/** 查最新版清单 latest.json；失败抛 UpdateCheckError（人话 message）。
 * 全程（连接+读 body）受 timeoutMs 约束：AbortController 通知底层
 * 取消，再加竞速兜底——个别通道忽略 signal 时界面也能按时退出检查中。 */
export async function fetchLatestRelease(
  fetchFn: FetchFn,
  url: string = RELEASES_MANIFEST,
  timeoutMs: number = UPDATE_CHECK_TIMEOUT_MS,
): Promise<ReleaseInfo> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(
        new UpdateCheckError(
          "timeout",
          `检查超时（${Math.round(timeoutMs / 1000)} 秒没响应），稍后再试。`,
        ),
      );
    }, timeoutMs);
  });
  try {
    return await Promise.race([
      fetchLatestReleaseInner(fetchFn, url, controller.signal),
      timeout,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function fetchLatestReleaseInner(
  fetchFn: FetchFn,
  url: string,
  signal: AbortSignal,
): Promise<ReleaseInfo> {
  let resp: Response;
  try {
    resp = await fetchFn(url, {
      headers: { Accept: "application/json" },
      signal,
    });
  } catch (e) {
    if (signal.aborted) {
      throw new UpdateCheckError("timeout", "检查超时，稍后再试。");
    }
    const detail = e instanceof Error ? e.message : String(e);
    throw new UpdateCheckError(
      "network",
      `连不上 GitHub：${detail.slice(0, 120)}`,
    );
  }
  if (resp.status === 404) {
    throw new UpdateCheckError("not-found", "还没找到正式发布版。");
  }
  if (!resp.ok) {
    throw new UpdateCheckError(
      "http",
      `检查失败（HTTP ${resp.status}）。`,
    );
  }
  const data = (await resp.json().catch(() => null)) as {
    version?: string;
    tag?: string;
    notes?: string;
    pub_date?: string;
    assets?: { name: string; url?: string; size?: number }[];
  } | null;
  const version = (data?.version ?? "").replace(/^v/i, "");
  if (!data || !parseSemver(version)) {
    throw new UpdateCheckError("bad-data", "发布信息读不懂，稍后再试。");
  }
  const tag = data.tag || `v${version}`;
  const assets = (data.assets ?? [])
    .filter((a) => a.name && a.name !== "latest.json")
    .map((a) => ({
      name: a.name,
      url:
        a.url ||
        `https://github.com/huluohu/Migu/releases/download/${tag}/${a.name}`,
      size: a.size ?? 0,
    }));
  return {
    version,
    tag,
    name: `迷谷 MIGU ${tag}`,
    notes: markdownToPlainText(data.notes ?? ""),
    htmlUrl: `https://github.com/huluohu/Migu/releases/tag/${tag}`,
    publishedAt: data.pub_date ?? "",
    assets: assets.length ? assets : synthesizeAssets(version, tag),
  };
}

// ---------- 偏好（持久化） ----------

export function autoCheckEnabled(): boolean {
  try {
    return localStorage.getItem(AUTO_KEY) !== "0";
  } catch {
    return true;
  }
}

export function setAutoCheckEnabled(on: boolean): void {
  try {
    localStorage.setItem(AUTO_KEY, on ? "1" : "0");
  } catch {
    /* 存储不可用时静默，开关本轮仍生效于内存状态 */
  }
  emit();
}

export function skippedVersion(): string | null {
  try {
    return localStorage.getItem(SKIP_KEY);
  } catch {
    return null;
  }
}

export function setSkippedVersion(version: string | null): void {
  try {
    if (version) localStorage.setItem(SKIP_KEY, version);
    else localStorage.removeItem(SKIP_KEY);
  } catch {
    /* 同上 */
  }
  emit();
}

// ---------- 共享状态（侧栏提示与关于页共用一次检查） ----------

export interface UpdateState {
  phase: "idle" | "checking" | "done" | "error";
  release: ReleaseInfo | null;
  hasUpdate: boolean;
  /** 手动检查失败的人话原因；自动检查失败恒为 null（静默） */
  manualError: string | null;
  lastCheckedAt: number | null;
}

let state: UpdateState = {
  phase: "idle",
  release: null,
  hasUpdate: false,
  manualError: null,
  lastCheckedAt: null,
};
const listeners = new Set<() => void>();
let autoCheckStarted = false;

function emit(): void {
  // 偏好变化也走这里：换新引用触发订阅者重渲染
  state = { ...state };
  listeners.forEach((fn) => fn());
}

function subscribe(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function getState(): UpdateState {
  return state;
}

export function useUpdateState(): UpdateState {
  return useSyncExternalStore(subscribe, getState, getState);
}

/**
 * 清单拉取通道：
 * - Tauri 桌面/移动：http 插件直连 github.com（无 CORS 问题；带 UA +
 *   代理设置，跟随系统/手动/直连）。WebView fetch 拉 github.com 会被
 *   CORS 拦（无 Access-Control-Allow-Origin），只作插件失败兜底。
 * - Web（Docker 服务端托管）：同源 /api/update/latest，由服务端代拉清单
 *   （浏览器直连 github.com 同样被 CORS 拦）。
 */
async function fetchManifest(): Promise<ReleaseInfo> {
  if (!isTauri()) {
    return fetchLatestRelease((url, init) => fetch(url, init), "/api/update/latest");
  }
  try {
    const { tauriFetchSmart } = await import("../net/proxy");
    return await fetchLatestRelease(async (url, init) =>
      tauriFetchSmart(url, {
        ...init,
        headers: {
          ...(init?.headers as Record<string, string> | undefined),
          "User-Agent": `Migu/${APP_VERSION}`,
        },
      }),
    );
  } catch (pluginErr) {
    // 超时不换路重试：两条路各等一轮只会把「检查中」拖得更久
    if (pluginErr instanceof UpdateCheckError && pluginErr.kind === "timeout") {
      throw pluginErr;
    }
    // 插件通道失败（代理配置错等）再试 WebView 通道，仍失败报插件的真实原因
    try {
      return await fetchLatestRelease((url, init) => fetch(url, init));
    } catch {
      throw pluginErr;
    }
  }
}

/** 执行一次检查。manual=false 时失败静默（不提示、不打扰）。 */
export async function runUpdateCheck(manual: boolean): Promise<void> {
  if (state.phase === "checking") return;
  state = { ...state, phase: "checking", manualError: null };
  emit();
  try {
    const release = await fetchManifest();
    state = {
      phase: "done",
      release,
      hasUpdate: isNewerVersion(release.version, APP_VERSION),
      manualError: null,
      lastCheckedAt: Date.now(),
    };
  } catch (e) {
    state = {
      ...state,
      phase: "error",
      manualError: manual
        ? e instanceof UpdateCheckError
          ? e.message
          : "检查失败。"
        : null,
      lastCheckedAt: Date.now(),
    };
  }
  emit();
}

/** 启动后静默检查一次（尊重自动检查开关；延迟几秒不抢启动资源）。 */
export function ensureAutoCheck(): void {
  if (autoCheckStarted) return;
  autoCheckStarted = true;
  if (!autoCheckEnabled()) return;
  window.setTimeout(() => void runUpdateCheck(false), 2500);
}

/** 探测当前平台：OS 看 UA，架构走 UA Client Hints（拿不到则 unknown）。 */
export async function detectPlatform(): Promise<UpdatePlatform> {
  const os = detectOs(navigator.userAgent);
  let arch: UpdateArch = "unknown";
  try {
    const uaData = (
      navigator as Navigator & {
        userAgentData?: {
          getHighEntropyValues: (
            hints: string[],
          ) => Promise<{ architecture?: string; bitness?: string }>;
        };
      }
    ).userAgentData;
    const hi = await uaData?.getHighEntropyValues(["architecture", "bitness"]);
    if (hi?.architecture === "arm") arch = "arm64";
    else if (hi?.architecture === "x86" && hi?.bitness === "64") arch = "x64";
  } catch {
    /* 探测失败走下面 UA 兜底 */
  }
  if (arch === "unknown") {
    // UA-CH 不可用时从 UA 兜底（Android UA 带 ABI；Mac UA 恒报 Intel 不可信，跳过）
    const ua = navigator.userAgent;
    if (os === "android" && /x86_64/i.test(ua)) arch = "x64";
    else if (os === "android" && /arm64|aarch64/i.test(ua)) arch = "arm64";
    else if (os === "windows" && /arm64/i.test(ua)) arch = "arm64";
    else if (os === "windows" || os === "linux") arch = "x64";
  }
  if (os === "macos" && arch === "unknown") arch = "universal";
  if (os === "android" && arch === "unknown") arch = "arm64";
  return { os, arch, tauri: isTauri() };
}

/**
 * 打开下载：Tauri 桌面/移动经 opener 插件用系统浏览器打开直链，
 * 安装包落在浏览器下载目录，由用户打开安装（应用内不静默安装）；
 * Web 版直接新开标签页下载。
 */
export async function openDownload(url: string): Promise<boolean> {
  if (isTauri()) {
    try {
      const { openUrl } = await import("@tauri-apps/plugin-opener");
      await openUrl(url);
      return true;
    } catch {
      /* opener 不可用时落到 window.open 兜底 */
    }
  }
  return window.open(url, "_blank", "noopener") !== null;
}

// ---------- UI ----------

/** 侧栏底部小提示：有新版且未跳过才出现，点开设置「关于」页。 */
export function UpdateSidebarHint(props: { onOpen: () => void }) {
  const s = useUpdateState();
  useEffect(() => {
    ensureAutoCheck();
  }, []);
  if (!s.hasUpdate || !s.release) return null;
  if (skippedVersion() === s.release.version) return null;
  return (
    <button
      className="foot-row"
      data-testid="update-hint"
      onClick={props.onOpen}
      title={`有新版 v${s.release.version}，点开查看更新说明与下载`}
    >
      <Download size={16} strokeWidth={1.8} /> 有新版 v{s.release.version}
      <span
        aria-hidden
        style={{
          width: 7,
          height: 7,
          borderRadius: "50%",
          background: "var(--mg-cinnabar)",
          marginLeft: 2,
          flexShrink: 0,
        }}
      />
    </button>
  );
}

const DOCKER_CMD = "docker compose pull && docker compose up -d";

function fmtSize(bytes: number): string {
  if (!bytes) return "";
  const mb = bytes / 1024 / 1024;
  return mb >= 1 ? `${mb.toFixed(1)} MB` : `${Math.round(bytes / 1024)} KB`;
}

/** 设置「关于」页的更新区：版本、说明摘要、下载、跳过、自动检查开关。 */
export function UpdateSettingsPane(props: {
  toast: (msg: string) => void;
  /** 已连接服务端时额外给 Docker 更新命令 */
  serverConnected?: boolean;
}) {
  const s = useUpdateState();
  const [platform, setPlatform] = useState<UpdatePlatform | null>(null);
  const [auto, setAuto] = useState(autoCheckEnabled());
  const [openFailed, setOpenFailed] = useState(false);
  useEffect(() => {
    ensureAutoCheck();
    void detectPlatform().then(setPlatform);
  }, []);

  const release = s.release;
  const skipped = skippedVersion();
  const isSkipped = !!release && skipped === release.version;
  const picked =
    release && platform
      ? pickAssets(release.assets, platform)
      : { primary: null, alternatives: [] };
  const showDocker = !!props.serverConnected || (platform !== null && !platform.tauri);

  const download = (url: string) => {
    setOpenFailed(false);
    void openDownload(url).then((ok) => {
      if (!ok) setOpenFailed(true);
    });
  };

  return (
    <div data-testid="update-pane" style={{ width: "100%", textAlign: "left" }}>
      <div
        style={{
          display: "flex",
          alignItems: "center",
          gap: 8,
          flexWrap: "wrap",
          margin: "4px 0 8px",
        }}
      >
        <strong style={{ fontSize: 14 }}>版本更新</strong>
        <span style={{ color: "var(--mg-ink-soft)", fontSize: 13 }}>
          {release && s.hasUpdate && `最新 v${release.version}`}
          {release && !s.hasUpdate && "已是最新版"}
          {!release && "启动时自动检查，也可手动查"}
        </span>
        <span style={{ flex: 1 }} />
        <button
          className="ghost-btn small"
          data-testid="update-check"
          disabled={s.phase === "checking"}
          onClick={() => void runUpdateCheck(true)}
        >
          <RefreshCw size={14} />{" "}
          {s.phase === "checking" ? "检查中…" : "检查更新"}
        </button>
      </div>

      {s.manualError && (
        <p className="share-hint" data-testid="update-error" role="alert">
          {s.manualError}
        </p>
      )}

      {release && s.hasUpdate && (
        <div
          style={{
            border: "1px solid var(--mg-border)",
            borderRadius: "var(--mg-radius)",
            padding: "10px 12px",
            marginBottom: 10,
            background: "var(--mg-bg-panel)",
          }}
        >
          <div style={{ fontWeight: 600, marginBottom: 6 }}>
            {release.name}
            {isSkipped && (
              <span style={{ color: "var(--mg-ink-soft)", fontWeight: 400 }}>
                （已跳过此版本）
              </span>
            )}
          </div>
          {release.notes && (
            <div
              data-testid="update-notes"
              style={{
                whiteSpace: "pre-wrap",
                fontSize: 13,
                lineHeight: 1.6,
                color: "var(--mg-ink-soft)",
                maxHeight: 180,
                overflowY: "auto",
                marginBottom: 10,
              }}
            >
              {release.notes}
            </div>
          )}
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
            {picked.primary ? (
              <button
                className="primary-btn"
                data-testid="update-download"
                data-asset={picked.primary.name}
                onClick={() => download(picked.primary!.url)}
              >
                <Download size={15} /> 下载 v{release.version}
                {fmtSize(picked.primary.size) &&
                  `（${fmtSize(picked.primary.size)}）`}
              </button>
            ) : (
              <button
                className="primary-btn"
                data-testid="update-download"
                data-asset=""
                onClick={() => download(release.htmlUrl)}
              >
                <ExternalLink size={15} /> 去发布页下载
              </button>
            )}
            {isSkipped ? (
              <button
                className="ghost-btn small"
                data-testid="update-unskip"
                onClick={() => setSkippedVersion(null)}
              >
                取消跳过
              </button>
            ) : (
              <button
                className="ghost-btn small"
                data-testid="update-skip"
                onClick={() => {
                  setSkippedVersion(release.version);
                  props.toast(`已跳过 v${release.version}，有更新的版本再提醒`);
                }}
              >
                跳过此版本
              </button>
            )}
            <button
              className="ghost-btn small"
              onClick={() => download(release.htmlUrl)}
            >
              <ExternalLink size={14} /> 发布页
            </button>
          </div>
          {picked.primary && (
            <p className="share-hint" style={{ marginTop: 8 }}>
              {picked.primary.name}
              {platform?.tauri
                ? "，点下载在浏览器打开安装包。"
                : "，下载后打开安装包升级。"}
            </p>
          )}
          {picked.alternatives.length > 0 && (
            <p className="share-hint">
              其他格式：
              {picked.alternatives.map((a) => (
                <button
                  key={a.name}
                  className="ghost-btn small"
                  data-testid="update-alt"
                  data-asset={a.name}
                  style={{ marginLeft: 6 }}
                  onClick={() => download(a.url)}
                >
                  {a.name}
                </button>
              ))}
            </p>
          )}
          {openFailed && (
            <p className="share-hint" role="alert">
              没能打开下载链接，复制地址到浏览器打开：
              <button
                className="ghost-btn small"
                style={{ marginLeft: 6 }}
                onClick={() =>
                  void navigator.clipboard
                    .writeText(picked.primary?.url ?? release.htmlUrl)
                    .then(() => props.toast("已复制下载地址"))
                }
              >
                <Copy size={14} /> 复制下载地址
              </button>
            </p>
          )}
        </div>
      )}

      {showDocker && (
        <div style={{ marginBottom: 10 }}>
          <p className="share-hint" style={{ marginBottom: 6 }}>
            Docker 部署在服务器执行：
          </p>
          <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
            <code
              data-testid="update-docker-cmd"
              style={{
                background: "var(--mg-bg-code)",
                border: "1px solid var(--mg-border)",
                borderRadius: "var(--mg-radius-sm)",
                padding: "6px 10px",
                fontSize: 13,
                overflowX: "auto",
                whiteSpace: "nowrap",
              }}
            >
              {DOCKER_CMD}
            </code>
            <button
              className="ghost-btn small"
              onClick={() =>
                void navigator.clipboard
                  .writeText(DOCKER_CMD)
                  .then(() => props.toast("已复制"))
              }
            >
              <Copy size={14} /> 复制
            </button>
          </div>
        </div>
      )}

      <label
        style={{
          display: "flex",
          alignItems: "center",
          gap: 8,
          fontSize: 13,
          cursor: "pointer",
        }}
      >
        <button
          className={"switch" + (auto ? " on" : "")}
          role="switch"
          aria-checked={auto}
          aria-label="启动时自动检查更新"
          data-testid="update-auto"
          onClick={() => {
            const next = !auto;
            setAuto(next);
            setAutoCheckEnabled(next);
          }}
        />
        启动时自动检查更新
      </label>
    </div>
  );
}
