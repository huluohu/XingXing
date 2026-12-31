// 图床请求传输层：桌面/移动走 Tauri HTTP（绕 CORS），浏览器走 fetch
// （S3 桶/图床需配 CORS，设置页明示）。统一超时，错误摘要不带凭据。
import { isTauri } from "../storage/tauri";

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
      return await tauriFetch(url, { ...init, signal: controller.signal });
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
    return "网络不可达或被跨域（CORS）拦截";
  }
  return msg;
}

export async function sha256Hex(bytes: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}
