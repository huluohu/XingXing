// 桌面直连代理：Tauri http 插件（reqwest）不读系统代理，AI/图床/更新
// 请求须显式带 proxy 选项。设置三档：跟随系统（Rust 读环境变量/macOS
// 系统代理+绕过列表）/手动填写/直连。Web 形态走浏览器自身代理，不介入。
//
// 真机教训（v0.1.4 智谱测试连接失败）：只读系统代理地址、丢掉系统
// 绕过列表（ExceptionsList），会把本应直连的国内域名强制塞进代理，
// 代理出口到不了就整条失败。故：①绕过列表随代理一起读、命中先直连；
// ②任一路径网络失败自动换另一条重试（代理↔直连）；③错误带原始原因
// 与实际走过的路径，不再一律吞成「无法访问」。
import { isTauri } from "../storage/tauri";

export type ProxyMode = "system" | "manual" | "direct";
export interface ProxySettings { mode: ProxyMode; url: string }

const KEY = "xx-proxy-settings";
export function loadProxySettings(): ProxySettings {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) || "{}") as Partial<ProxySettings>;
    return {
      mode: raw.mode === "manual" || raw.mode === "direct" ? raw.mode : "system",
      url: typeof raw.url === "string" ? raw.url : "",
    };
  } catch { return { mode: "system", url: "" }; }
}
export function saveProxySettings(s: ProxySettings) {
  localStorage.setItem(KEY, JSON.stringify(s));
  cachedSystem = undefined;
}

/** 规范化代理地址：无 scheme 补 http://；非法返回空串。 */
export function normalizeProxyUrl(raw: string): string {
  const t = raw.trim();
  if (!t) return "";
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(t) ? t : `http://${t}`;
  try {
    const u = new URL(withScheme);
    if (!u.hostname) return "";
    return withScheme;
  } catch { return ""; }
}

export interface SystemProxy { url: string; noProxy: string }

let cachedSystem: SystemProxy | null | undefined;
async function systemProxy(): Promise<SystemProxy | null> {
  if (cachedSystem !== undefined) return cachedSystem;
  try {
    const { invoke } = await import("@tauri-apps/api/core");
    const r = await invoke<SystemProxy | string | null>("get_system_proxy");
    // 兼容旧版只回字符串的形态
    cachedSystem = typeof r === "string" ? { url: r, noProxy: "" } : r;
  } catch { cachedSystem = null; }
  return cachedSystem;
}

const LOOPBACK_BYPASS = "127.0.0.1,localhost,::1";

/**
 * 主机是否命中绕过列表。支持 macOS ExceptionsList / NO_PROXY 常见形态：
 * `*`、`.example.com`、`*.example.com`、`example.com`（含子域）、
 * 精确 IP、`169.254/16` 类 CIDR（IPv4）、带端口 `example.com:443`。
 */
export function matchNoProxy(hostname: string, noProxy: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  for (const raw of noProxy.split(/[,\s]+/)) {
    const p = raw.trim().toLowerCase();
    if (!p) continue;
    if (p === "*") return true;
    const cidr = p.match(/^(\d+(?:\.\d+){0,3})\/(\d{1,2})$/); // macOS 形态 169.254/16 只有两段
    if (cidr && /^\d+\.\d+\.\d+\.\d+$/.test(host)) {
      const toInt = (ip: string) => ip.split(".").concat(["0","0","0"]).slice(0, 4).reduce((a, n) => a * 256 + Number(n), 0);
      const bits = Number(cidr[2]);
      const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
      if (((toInt(host) & mask) >>> 0) === ((toInt(cidr[1]) & mask) >>> 0)) return true;
      continue;
    }
    const pat = p.replace(/:\d+$/, "").replace(/^\*\./, ".");
    if (pat.startsWith(".")) {
      if (host === pat.slice(1) || host.endsWith(pat)) return true;
    } else if (host === pat || host.endsWith(`.${pat}`)) {
      return true;
    }
  }
  return false;
}

export type FetchPath = "proxy" | "direct";
export interface ResolvedProxy {
  /** 首选路径 */
  first: FetchPath;
  /** 代理地址（无可用代理时为空，此时只有直连一条路） */
  proxyUrl: string;
  /** 传给插件的 noProxy（loopback + 系统绕过列表） */
  noProxy: string;
  /** 首选直连的原因（绕过命中/直连模式/无系统代理），提示文案用 */
  directReason?: string;
}

/** 按设置与目标主机决定首选路径：绕过命中先直连，不强制塞代理。 */
export async function resolveProxyFor(targetUrl: string): Promise<ResolvedProxy> {
  const s = loadProxySettings();
  if (s.mode === "direct") {
    return { first: "direct", proxyUrl: "", noProxy: LOOPBACK_BYPASS, directReason: "直连模式" };
  }
  const sys = s.mode === "system" ? await systemProxy() : null;
  const proxyUrl = normalizeProxyUrl(s.mode === "manual" ? s.url : (sys?.url ?? ""));
  const noProxy = [LOOPBACK_BYPASS, sys?.noProxy ?? ""].filter(Boolean).join(",");
  if (!proxyUrl) {
    return { first: "direct", proxyUrl: "", noProxy, directReason: "未检测到系统代理" };
  }
  let host = "";
  try { host = new URL(targetUrl).hostname; } catch { /* 非法地址交给请求层报错 */ }
  if (host && matchNoProxy(host, noProxy)) {
    return { first: "direct", proxyUrl, noProxy, directReason: "命中系统绕过列表" };
  }
  return { first: "proxy", proxyUrl, noProxy };
}

/**
 * 返回给 tauriFetch 的 proxy 选项（兼容旧调用）；直连/无代理返回 undefined。
 * 新代码用 tauriFetchSmart（带绕过判定与失败换路重试）。
 */
export async function tauriProxyOption(targetUrl = ""): Promise<
  { all: { url: string; noProxy: string } } | undefined
> {
  if (!isTauri()) return undefined;
  const r = await resolveProxyFor(targetUrl || "https://example.invalid");
  if (r.first === "direct" || !r.proxyUrl) return undefined;
  return { all: { url: r.proxyUrl, noProxy: r.noProxy } };
}

let lastPath: { path: FetchPath; fellBack: boolean } | null = null;
/** 最近一次 tauriFetchSmart 实际走通的路径（测试连接提示用）。 */
export function lastTauriFetchPath(): { path: FetchPath; fellBack: boolean } | null {
  return lastPath;
}

/**
 * 桌面请求统一入口：按绕过列表选首选路径，网络失败自动换另一条重试。
 * 两条都失败时抛带两路原始原因的错误。强制直连用 noProxy="*"，
 * 防止 reqwest 自行读环境变量代理把「直连重试」又绕回代理。
 */
export async function tauriFetchSmart(
  url: string,
  init: RequestInit & { headers?: Record<string, string> } = {},
): Promise<Response> {
  const { fetch: tauriFetch } = await import("@tauri-apps/plugin-http");
  const r = await resolveProxyFor(url);
  const attempt = (path: FetchPath) =>
    tauriFetch(url, {
      ...init,
      proxy: r.proxyUrl
        ? { all: { url: r.proxyUrl, noProxy: path === "direct" ? "*" : r.noProxy } }
        : undefined,
    } as Parameters<typeof tauriFetch>[1]);
  const order: FetchPath[] =
    r.first === "proxy" ? ["proxy", "direct"] : r.proxyUrl ? ["direct", "proxy"] : ["direct"];
  let firstErr: unknown;
  for (let i = 0; i < order.length; i++) {
    try {
      const resp = await attempt(order[i]);
      lastPath = { path: order[i], fellBack: i > 0 };
      return resp;
    } catch (e) {
      if ((e as Error)?.name === "AbortError") throw e;
      if (i === 0) firstErr = e;
      else {
        const msg = (x: unknown) => ((x as Error)?.message ?? String(x)).slice(0, 200);
        throw new Error(
          `${order[0] === "proxy" ? "经代理" : "直连"}失败（${msg(firstErr)}），` +
          `${order[1] === "proxy" ? "经代理" : "直连"}重试也失败（${msg(e)}）`,
        );
      }
    }
  }
  throw firstErr;
}

/** 网络失败文案后缀：桌面端提示查代理设置，与直连失败区分。 */
export function proxyHint(): string {
  if (!isTauri()) return "";
  const s = loadProxySettings();
  return s.mode === "direct"
    ? "当前为直连模式，如需经代理访问请在设置→通用里改代理选项。"
    : "已自动在代理与直连之间重试仍失败，可在设置→通用里检查代理选项。";
}
