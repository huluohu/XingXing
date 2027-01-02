/* 迷谷 PWA Service Worker（M3a）：只缓存应用壳，数据仍在 IndexedDB。
   策略：
   - 导航请求 network-first，离线回退缓存的 index.html（SPA 壳）；
   - 同源静态资源（带 hash 的 JS/CSS、图标、图片）cache-first + 后台更新；
   - /api/、/s/（分享）、/invite/（邀请）与跨源请求一律直通网络，
     绝不缓存接口数据与含 token 的页面（同步/权限实时性）。 */
// 缓存名随版本号：构建时注入 package.json 版本（vite mg-sw-version 插件）
const CACHE = "migu-shell-v__MIGU_VERSION__";
const SHELL = [
  "/",
  "/index.html",
  "/manifest.webmanifest",
  "/icons/icon-192.png",
  "/icons/icon-512.png",
  "/icons/icon-maskable-512.png",
  "/icons/apple-touch-icon.png",
  "/icon-512.png",
  "/mascot-main.png",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE)
      .then((cache) => cache.addAll(SHELL))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))),
      )
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith("/api/")) return;
  // 分享/邀请页含 token 且内容按权限/密码下发：绝不缓存、不走离线壳回退
  if (url.pathname.startsWith("/s/") || url.pathname.startsWith("/invite/")) return;

  if (request.mode === "navigate") {
    event.respondWith(
      fetch(request)
        .then((res) => {
          const copy = res.clone();
          void caches.open(CACHE).then((c) => c.put("/index.html", copy));
          return res;
        })
        .catch(() => caches.match("/index.html")),
    );
    return;
  }

  event.respondWith(
    caches.match(request).then((hit) => {
      const network = fetch(request)
        .then((res) => {
          if (res.ok) {
            const copy = res.clone();
            void caches.open(CACHE).then((c) => c.put(request, copy));
          }
          return res;
        })
        .catch(() => hit);
      return hit || network;
    }),
  );
});
