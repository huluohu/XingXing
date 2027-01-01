// 桌面直连代理：Tauri http 插件（reqwest）不读系统代理，AI/图床/更新兜底
// 请求须显式带 proxy 选项。设置三档：跟随系统（Rust 读环境变量/macOS
// 系统代理）/手动填写/直连。Web 形态走浏览器自身代理，本模块不介入。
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

let cachedSystem: string | null | undefined;
async function systemProxy(): Promise<string | null> {
  if (cachedSystem !== undefined) return cachedSystem;
  try {
    const { invoke } = await import("@tauri-apps/api/core");
    cachedSystem = await invoke<string | null>("get_system_proxy");
  } catch { cachedSystem = null; }
  return cachedSystem;
}

/**
 * 返回给 tauriFetch 的 proxy 选项；直连/无代理返回 undefined。
 * loopback 永远绕过（Ollama/PicGo 本机服务不能走代理）。
 */
export async function tauriProxyOption(): Promise<
  { all: { url: string; noProxy: string } } | undefined
> {
  if (!isTauri()) return undefined;
  const s = loadProxySettings();
  if (s.mode === "direct") return undefined;
  const url = s.mode === "manual"
    ? normalizeProxyUrl(s.url)
    : normalizeProxyUrl((await systemProxy()) ?? "");
  if (!url) return undefined;
  return { all: { url, noProxy: "127.0.0.1,localhost,::1" } };
}

/** 网络失败文案后缀：桌面端提示查代理设置，与直连失败区分。 */
export function proxyHint(): string {
  if (!isTauri()) return "";
  const s = loadProxySettings();
  return s.mode === "direct"
    ? "当前为直连模式，如需经代理访问请在设置→通用里改代理选项。"
    : "如使用代理软件，请确认它已开启，或在设置→通用里检查代理选项。";
}
