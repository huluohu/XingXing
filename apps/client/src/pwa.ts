/**
 * PWA（M3a）：注册 Service Worker（仅生产 Web，Tauri WebView 内不注册）、
 * 捕获 beforeinstallprompt 供设置页「安装到桌面」入口触发。
 * 离线壳由 public/sw.js 缓存；数据仍在 IndexedDB，SW 不碰 /api/。
 */
import { logDegraded } from "./errors";

interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed" }>;
}

let deferredPrompt: BeforeInstallPromptEvent | null = null;
const listeners = new Set<() => void>();

function notify() {
  for (const fn of listeners) fn();
}

export function onInstallAvailabilityChange(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function canInstall(): boolean {
  return deferredPrompt !== null;
}

export function isStandalone(): boolean {
  return (
    window.matchMedia("(display-mode: standalone)").matches ||
    (navigator as { standalone?: boolean }).standalone === true
  );
}

export function isIosSafari(): boolean {
  const ua = navigator.userAgent;
  return /iphone|ipad|ipod/i.test(ua) && !/crios|fxios/i.test(ua);
}

/** 触发浏览器安装弹窗；无可用提示（已安装/不支持）返回 false。 */
export async function promptInstall(): Promise<boolean> {
  if (!deferredPrompt) return false;
  const evt = deferredPrompt;
  deferredPrompt = null;
  notify();
  await evt.prompt();
  const choice = await evt.userChoice;
  return choice.outcome === "accepted";
}

export function initPwa(): void {
  window.addEventListener("beforeinstallprompt", (e) => {
    e.preventDefault();
    deferredPrompt = e as BeforeInstallPromptEvent;
    notify();
  });
  window.addEventListener("appinstalled", () => {
    deferredPrompt = null;
    notify();
  });

  if (!import.meta.env.PROD) return;
  if (!("serviceWorker" in navigator)) return;
  // Tauri WebView 里资源是本地协议，SW 无意义且可能报错，跳过
  if ("__TAURI_INTERNALS__" in window) return;
  window.addEventListener("load", () => {
    void navigator.serviceWorker.register("/sw.js").catch((e) => logDegraded("Service Worker 注册失败，离线壳不可用", e));
  });
}
