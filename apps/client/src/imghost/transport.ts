// 图床请求传输层：桌面/移动走 Tauri HTTP（绕 CORS），浏览器走 fetch
// （S3 桶/图床需配 CORS，设置页明示）。统一超时，错误摘要不带凭据。
import { isTauri } from "../storage/tauri";
import { tauriProxyOption, proxyHint } from "../net/proxy";

export async function hostFetch(
  url: string,
  init: RequestInit = {},
  timeoutMs = 30_000,
): Promise<Response> {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);
  try {
    if (isTauri()) {
      const { fetch: tauriFetch } = await import("@tauri-apps/plugin-http");
      return await tauriFetch(url, { ...init, signal: controller.signal, proxy: await tauriProxyOption() });
    }
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    window.clearTimeout(timer);
  }
}

/** 把任意错误压成可落库/可展示的摘要：不含请求头、签名与凭据。 */
export function errorSummary(e: unknown): string {
  const err = e as { name?: string; message?: string; summary?: () => string };
  if (typeof err?.summary === "function") return err.summary().slice(0, 300);
  if (err?.name === "AbortError") return "请求超时";
  const msg = (err?.message ?? String(e)).slice(0, 300);
  // fetch 网络失败在浏览器里只有 TypeError: Failed to fetch（多为 CORS/断网）
  if (/failed to fetch|networkerror|load failed/i.test(msg)) {
    return "网络不可达或被跨域（CORS）拦截" + (isTauri() ? "。" + proxyHint() : "");
  }
  return msg;
}

export async function sha256Hex(bytes: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export interface PicgoAvailability {
  available: boolean;
  /** 不可用原因（人话，设置页明示）；可用时为空。 */
  reason: string;
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

/**
 * PicGo/PicList 是用户本机常驻程序，只在桌面/本机形态可用（三期）：
 * - 桌面 Tauri：直连 127.0.0.1，不受浏览器限制；
 * - 本机浏览器打开的单机版（页面源本身是 loopback）：同机可达；
 * - Web 联机形态（远程 https 页面）：浏览器禁止 https 页面访问
 *   http://localhost（混合内容 + 私有网络访问限制），且 PicGo 在
 *   用户电脑上、不在服务器上，明示不可用；
 * - 移动端：手机上没有 PicGo 本地服务。
 */
export function picgoAvailability(env: {
  tauri: boolean;
  hostname: string;
  userAgent: string;
}): PicgoAvailability {
  if (/Android|iPhone|iPad|iPod/i.test(env.userAgent)) {
    return {
      available: false,
      reason:
        "PicGo/PicList 是电脑上的本地服务，移动端连不上；请在桌面端使用，或改用 S3/兰空/自定义图床。",
    };
  }
  if (env.tauri || LOOPBACK_HOSTS.has(env.hostname.toLowerCase())) {
    return { available: true, reason: "" };
  }
  return {
    available: false,
    reason:
      "Web 联机形态用不了 PicGo：PicGo 跑在你自己的电脑上（127.0.0.1），远程网页受浏览器混合内容与私有网络访问限制，访问不了你电脑的 localhost。请用桌面端，或改用 S3/兰空/自定义图床。",
  };
}

/** 当前运行形态下 PicGo 是否可用（设置页与上传分流共用）。 */
export function currentPicgoAvailability(): PicgoAvailability {
  return picgoAvailability({
    tauri: isTauri(),
    hostname: typeof window !== "undefined" ? window.location.hostname : "",
    userAgent: typeof navigator !== "undefined" ? navigator.userAgent : "",
  });
}
