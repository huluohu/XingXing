// P2b 剪藏+微信适配+快速记录验收：
// API：本地测试文章源剪藏成页（标题/作者/站点/时间/正文块/图片转附件/
// 来源属性/快照附件与只读渲染）、公众号 fixture 专用提取、SSRF 内网拒绝
// （直连/重定向/元数据/协议）、viewer 不可剪、未登录拒绝。
// 浏览器：单机速记入收件箱+转独立页+删除、单机剪藏引导、设置页
// bookmarklet 代码含服务端地址、快捷键速记、联机 UI 剪藏跳转新页、
// 移动端长按新建出速记。截图 34-clipper。
// 用法：先 npm run build && npm run build:server，再 node 本脚本。
import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import http from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(
  process.env.PLAYWRIGHT_ANCHOR || "/home/hatch/workspace/verify-lab/anchor.js",
);
const { chromium } = require("playwright");
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const shots = path.join(root, "docs/m0-screenshots");
const PORT = 33215;
const ARTICLE_PORT = 34568;
const BASE = `http://127.0.0.1:${PORT}`;
const ARTICLE = `http://127.0.0.1:${ARTICLE_PORT}`;
const dataDir = mkdtempSync(path.join(tmpdir(), "migu-p2bclip-"));
const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? " — " + detail : ""}`);
};

/* ---------- 本地测试文章源 ---------- */
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=",
  "base64",
);
const articleServer = http.createServer((req, res) => {
  const url = req.url ?? "/";
  if (url.startsWith("/img/")) {
    res.writeHead(200, { "content-type": "image/png" });
    res.end(PNG);
    return;
  }
  if (url === "/redirect-private") {
    res.writeHead(302, { location: "http://127.0.0.1:9/secret" });
    res.end();
    return;
  }
  if (url === "/nothtml") {
    res.writeHead(200, { "content-type": "application/pdf" });
    res.end(Buffer.from("%PDF-1.4 fake"));
    return;
  }
  if (url.startsWith("/wechat")) {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(`<!DOCTYPE html><html><head><title>公众号验收文</title>
      <meta property="og:description" content="公众号摘要">
      <script>var ct = "1735689600";</script></head><body>
      <h1 id="activity-name">公众号验收标题</h1>
      <span id="js_author_name">作者甲</span>
      <span id="js_name">验收公众号</span>
      <em id="publish_time"></em>
      <div id="js_content">
        <section><p>${"微信正文第一段，验证公众号专用提取规则命中正文区域。".repeat(4)}</p></section>
        <section><p><img data-src="${ARTICLE}/img/wx.png" src="data:image/gif;base64,R0lGODlhAQABAAAAACw="></p></section>
        <section><p>微信正文第二段，样式清洗后保留。</p></section>
      </div>
      <script>alert("xss")</script></body></html>`);
    return;
  }
  res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  res.end(`<!DOCTYPE html><html><head><title>验收文章 - 验收博客</title>
    <meta name="author" content="李四">
    <meta property="og:site_name" content="验收博客">
    <meta property="article:published_time" content="2026-12-01T08:00:00+08:00">
    </head><body><nav>导航链接一 导航链接二</nav>
    <article><h1>验收文章</h1>
    <p>${"这是验收文章的正文第一段，内容足够长以便提取算法识别文章主体区域。".repeat(5)}</p>
    <h2>小节标题</h2>
    <p>第二段带<strong>加粗</strong>和<a href="/other">站内链接</a>。</p>
    <ul><li>条目一</li><li>条目二</li></ul>
    <blockquote><p>引用一句验收话</p></blockquote>
    <pre><code class="language-ts">const clip = true;</code></pre>
    <p><img src="/img/photo.png" alt="配图说明"></p>
    </article><footer>页脚版权</footer><script>alert("xss")</script>
    </body></html>`);
});
await new Promise((r) => articleServer.listen(ARTICLE_PORT, "127.0.0.1", r));

const server = spawn("node", ["apps/server/dist/index.js"], {
  cwd: root,
  env: {
    ...process.env, PORT: String(PORT), HOST: "127.0.0.1",
    PGLITE_DATA_DIR: path.join(dataDir, "pglite"),
    ATTACHMENT_DIR: path.join(dataDir, "attachments"),
    ALLOW_REGISTRATION: "true", LOG_LEVEL: "silent",
    // 精确放行本地测试文章源；其余内网地址仍须被 SSRF 拒绝
    MIGU_CLIP_TEST_ORIGIN: ARTICLE,
  },
  stdio: ["ignore", "pipe", "pipe"],
});
let serverLog = "";
server.stdout.on("data", (d) => (serverLog += d));
server.stderr.on("data", (d) => (serverLog += d));
async function waitHealth() {
  for (let i = 0; i < 80; i++) {
    try {
      const r = await fetch(`${BASE}/api/health`);
      if (r.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error("server not up\n" + serverLog);
}
async function api(method, p, token, body) {
  const r = await fetch(BASE + p, {
    method,
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: r.status, data: await r.json().catch(() => ({})) };
}
const blockText = (blocks) =>
  JSON.stringify(blocks ?? []).replace(/\\u[0-9a-f]{4}/g, "");

let browser;
try {
  await waitHealth();
  const reg = async (email, name) => {
    const r = await api("POST", "/api/auth/register", null, {
      email, password: "password123", name,
    });
    return { token: r.data.tokens.accessToken, id: r.data.user.id, ws: r.data.user.workspaceId, email };
  };
  const A = await reg("a@clip.dev", "阿青");
  const B = await reg("b@clip.dev", "小贝");

  /* ---------- API：剪藏成页 ---------- */
  const unauth = await api("POST", "/api/clip", null, { url: `${ARTICLE}/post`, workspaceId: A.ws });
  check("未登录剪藏拒绝", unauth.status === 401, `status=${unauth.status}`);

  const clip = await api("POST", "/api/clip", A.token, {
    url: `${ARTICLE}/post`, workspaceId: A.ws, snapshot: true,
  });
  check("剪藏接口 201", clip.status === 201, `status=${clip.status} ${JSON.stringify(clip.data).slice(0, 200)}`);
  const meta = clip.data.meta ?? {};
  check("提取标题", (meta.title ?? "").includes("验收文章"), meta.title);
  check("提取作者/站点/发布时间",
    meta.author === "李四" && meta.siteName === "验收博客" &&
    (meta.publishedAt ?? "").startsWith("2026-12-01"),
    JSON.stringify(meta));
  check("剪藏页来源属性+标签+图标",
    clip.data.page?.sourceUrl === `${ARTICLE}/post` &&
    clip.data.page?.tags?.includes("剪藏") && clip.data.page?.icon === "🔖",
    JSON.stringify(clip.data.page?.sourceUrl));
  check("图片转附件计数", clip.data.images?.stored === 1 && clip.data.images?.total === 1,
    JSON.stringify(clip.data.images));
  check("快照附件存在", Boolean(clip.data.snapshotAttachmentId));

  const doc = await api("GET", `/api/pages/${clip.data.page.id}/doc`, A.token);
  const blocks = doc.data.doc?.content ?? [];
  const types = blocks.map((b) => b.type);
  check("正文块类型齐全（标题/段落/列表/引用/代码/图片）",
    ["heading", "paragraph", "bulletListItem", "quote", "codeBlock", "image"]
      .every((t) => types.includes(t)), types.join(","));
  check("正文文本提取", blockText(blocks).includes("正文第一段") &&
    blockText(blocks).includes("引用一句验收话"));
  const imgBlock = blocks.find((b) => b.type === "image");
  check("图片块改写为附件签名 URL",
    (imgBlock?.props?.url ?? "").includes("/api/attachments/"),
    imgBlock?.props?.url);
  const imgRes = await fetch(imgBlock.props.url);
  check("附件图片可下载", imgRes.status === 200, `status=${imgRes.status}`);

  const pages = await api("GET", `/api/workspaces/${A.ws}/pages`, A.token);
  const listed = pages.data.pages.find((p) => p.id === clip.data.page.id);
  check("页面列表带 sourceUrl/snapshotAttachmentId",
    listed?.sourceUrl === `${ARTICLE}/post` && Boolean(listed?.snapshotAttachmentId));

  /* 快照只读渲染：CSP 沙箱 + 脚本已清洗 */
  const snap = await fetch(`${BASE}/api/pages/${clip.data.page.id}/snapshot`, {
    headers: { authorization: `Bearer ${A.token}` },
  });
  const snapHtml = await snap.text();
  check("快照只读渲染 200 + CSP sandbox",
    snap.status === 200 &&
    (snap.headers.get("content-security-policy") ?? "").includes("sandbox"));
  check("快照脚本已清洗且正文在",
    !snapHtml.includes('alert("xss")') && snapHtml.includes("正文第一段"));
  const snapUnauth = await fetch(`${BASE}/api/pages/${clip.data.page.id}/snapshot`);
  check("快照未登录拒绝", snapUnauth.status === 401, `status=${snapUnauth.status}`);

  /* 快照关 */
  const noSnap = await api("POST", "/api/clip", A.token, {
    url: `${ARTICLE}/post-nosnap`, workspaceId: A.ws, snapshot: false,
  });
  check("snapshot=false 不存快照",
    noSnap.status === 201 && noSnap.data.snapshotAttachmentId === null);

  /* ---------- 公众号 fixture ---------- */
  const wx = await api("POST", "/api/clip", A.token, {
    url: `${ARTICLE}/wechat`, workspaceId: A.ws,
  });
  check("公众号剪藏 201", wx.status === 201, `status=${wx.status}`);
  check("公众号标题/作者/公众号名/发布时间",
    wx.data.meta?.title === "公众号验收标题" &&
    wx.data.meta?.author === "作者甲" &&
    wx.data.meta?.siteName === "验收公众号" &&
    wx.data.meta?.publishedAt === "2025-01-01",
    JSON.stringify(wx.data.meta));
  const wxDoc = await api("GET", `/api/pages/${wx.data.page.id}/doc`, A.token);
  check("公众号正文+data-src 图片转附件",
    blockText(wxDoc.data.doc?.content).includes("微信正文第一段") &&
    wx.data.images?.stored === 1,
    JSON.stringify(wx.data.images));
  // 官方域名判定（提取层直测，不发外网请求）
  const { extractClip } = await import("../../server/dist/clip.js");
  const mp = extractClip(
    `<html><body><h1 id="activity-name">官方域名标题</h1>
     <span id="js_name">某公众号</span>
     <div id="js_content"><p>${"官方域名公众号正文段落。".repeat(6)}</p></div></body></html>`,
    "https://mp.weixin.qq.com/s/abc123",
  );
  check("mp.weixin.qq.com 专用规则判定",
    mp.meta.isWechat && mp.meta.title === "官方域名标题" && mp.meta.siteName === "某公众号");

  /* ---------- SSRF ---------- */
  for (const [label, url] of [
    ["回环 IP", "http://127.0.0.1:9/secret"],
    ["localhost", `http://localhost:${PORT}/api/health`],
    ["云元数据", "http://169.254.169.254/latest/meta-data/"],
    ["IPv6 回环", "http://[::1]/"],
    ["私有网段", "http://10.0.0.1/admin"],
    ["192.168 网段", "http://192.168.1.1/"],
    ["非 http 协议", "file:///etc/passwd"],
    ["重定向到内网", `${ARTICLE}/redirect-private`],
  ]) {
    const r = await api("POST", "/api/clip", A.token, { url, workspaceId: A.ws });
    check(`SSRF 拒绝：${label}`, r.status === 400,
      `status=${r.status} ${r.data.error?.message ?? ""}`);
  }
  const notHtml = await api("POST", "/api/clip", A.token, {
    url: `${ARTICLE}/nothtml`, workspaceId: A.ws,
  });
  check("非网页 content-type 拒绝", notHtml.status === 422, `status=${notHtml.status}`);

  /* viewer 不可剪藏 */
  await api("POST", `/api/workspaces/${A.ws}/members`, A.token, {
    email: B.email, role: "viewer",
  });
  const viewerClip = await api("POST", "/api/clip", B.token, {
    url: `${ARTICLE}/post`, workspaceId: A.ws,
  });
  check("viewer 剪藏拒绝", viewerClip.status === 403, `status=${viewerClip.status}`);

  /* ---------- 浏览器：单机速记/收件箱/剪藏引导/bookmarklet ---------- */
  browser = await chromium.launch();
  const ctxLocal = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const p0 = await ctxLocal.newPage();
  p0.on("pageerror", (e) => console.log("PAGEERROR0", e.message));
  await p0.goto(BASE, { waitUntil: "networkidle" });
  await p0.waitForSelector(".empty-state img");

  await p0.click("[aria-label='快速记录']");
  await p0.waitForSelector(".quick-modal");
  await p0.fill("[aria-label='速记内容']", "速记条目甲：明天买咖啡豆");
  await p0.keyboard.press("Enter");
  await p0.waitForFunction(() => document.body.innerText.includes("已存 1 条到收件箱"));
  check("单机速记回车存入收件箱", true);
  await p0.fill("[aria-label='速记内容']", "速记条目乙：待删除");
  await p0.keyboard.press("Enter");
  await p0.waitForFunction(() => document.body.innerText.includes("已存 2 条到收件箱"));
  await p0.click("text=打开收件箱");
  await p0.waitForSelector("[data-testid='inbox-panel']");
  check("收件箱自动建+条目列表",
    (await p0.locator(".inbox-entry").count()) === 2 &&
    (await p0.inputValue(".page-title")) === "收件箱");
  // 条目带时间戳块
  await p0.locator(".inbox-entry-main", { hasText: "速记条目甲" }).click();
  await p0.waitForFunction(
    () => document.querySelector(".page-title")?.value?.includes("速记条目甲"),
  );
  await p0.waitForFunction(() => document.body.innerText.includes("速记"), { timeout: 10000 });
  const entryText = await p0.evaluate(() => document.body.innerText);
  check("速记条目带时间戳块", /🕐.*速记/.test(entryText));
  // 回收件箱转独立页 + 删除
  await p0.click("[aria-label='收件箱']");
  await p0.waitForSelector("[data-testid='inbox-panel']");
  await p0.click("[aria-label='转独立页 速记条目甲：明天买咖啡豆']");
  await p0.waitForFunction(() => document.querySelectorAll(".inbox-entry").length === 1);
  check("收件箱条目一键转独立页", true);
  await p0.click("[aria-label='删除速记 速记条目乙：待删除']");
  await p0.waitForFunction(() => document.querySelectorAll(".inbox-entry").length === 0);
  check("收件箱条目删除", true);

  // 快捷键速记
  await p0.keyboard.press("Control+Alt+n");
  await p0.waitForSelector(".quick-modal");
  check("快捷键 Ctrl+Alt+N 开速记", true);
  await p0.keyboard.press("Escape");

  // 单机剪藏引导（不做假功能）
  await p0.click("[aria-label='剪藏网页']");
  await p0.waitForSelector(".clip-modal");
  const clipGuide = await p0.textContent(".clip-modal");
  check("单机剪藏如实引导连接服务端",
    (clipGuide ?? "").includes("连接") && (clipGuide ?? "").includes("剪藏需连接服务端"),
    (clipGuide ?? "").slice(0, 80));
  await p0.keyboard.press("Escape");
  await p0.waitForSelector(".clip-modal", { state: "detached" });

  // 设置页 bookmarklet
  await p0.click("text=设置");
  await p0.waitForSelector("[data-testid='settings-tab-clip']");
  await p0.click("[data-testid='settings-tab-clip']");
  await p0.waitForSelector("[data-testid='clip-pane']");
  await p0.fill("[aria-label='服务端地址']", "https://clip.example.com");
  await p0.waitForFunction(() =>
    document.querySelector(".clip-bookmarklet-code")?.textContent?.includes("clip.example.com"),
  );
  const bmCode = await p0.textContent(".clip-bookmarklet-code");
  const bmHref = await p0.getAttribute(".clip-bookmarklet", "href");
  check("bookmarklet 代码含服务端地址",
    (bmCode ?? "").startsWith("javascript:") &&
    (bmCode ?? "").includes("https://clip.example.com/?clip=") &&
    (bmCode ?? "").includes("encodeURIComponent(location.href)"),
    (bmCode ?? "").slice(0, 90));
  check("bookmarklet 拖拽链接 href 已赋值",
    (bmHref ?? "").startsWith("javascript:") && (bmHref ?? "").includes("clip.example.com"));
  const clipPaneText = await p0.textContent("[data-testid='clip-pane']");
  check("设置页微信使用说明",
    (clipPaneText ?? "").includes("微信") && (clipPaneText ?? "").includes("公众号"));
  await p0.click(".settings-modal [aria-label='关闭']");
  await ctxLocal.close();

  /* ---------- 浏览器：联机 UI 剪藏 ---------- */
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const p = await ctx.newPage();
  p.on("pageerror", (e) => console.log("PAGEERROR", e.stack || e.message));
  await p.goto(BASE, { waitUntil: "networkidle" });
  await p.waitForSelector(".empty-state img");
  await p.click("[data-testid='nav-foot-more']");
  await p.click(".foot-more-menu button:has-text('连接 / 绑定服务端')");
  await p.waitForSelector(".connect-modal");
  await p.fill("[aria-label='邮箱']", A.email);
  await p.fill("[aria-label='密码']", "password123");
  await p.click(".connect-actions .primary-btn");
  await p.waitForSelector(".connect-ws-row");
  await p.click(".connect-ws-row .ghost-btn");
  await p.waitForSelector(".page-title", { timeout: 20000 });

  await p.click("[aria-label='剪藏网页']");
  await p.waitForSelector(".clip-modal");
  await p.fill("[aria-label='剪藏链接']", `${ARTICLE}/post-ui`);
  await p.click(".clip-modal .primary-btn");
  await p.waitForFunction(
    () => document.querySelector(".page-title")?.value?.includes("验收文章"),
    { timeout: 20000 },
  );
  check("联机 UI 剪藏成功跳转新页", true);
  await p.waitForFunction(
    () => document.body.innerText.includes("正文第一段"),
    { timeout: 15000 },
  );
  check("剪藏页正文渲染", true);
  const propsText = await p.evaluate(
    () => document.querySelector(".page-props")?.textContent ?? "",
  );
  check("属性行显示来源链接+快照入口",
    propsText.includes("来源") && propsText.includes("127.0.0.1") &&
    propsText.includes("查看原文快照"),
    propsText.replace(/\s+/g, " ").slice(0, 160));
  // 快照沙箱 iframe 查看（安全加固批：不再 blob 同源新窗口）
  await p.click("text=查看原文快照");
  await p.waitForSelector(".snapshot-frame", { timeout: 15000 });
  const sandboxAttr = await p.getAttribute(".snapshot-frame", "sandbox");
  const srcdoc = await p.getAttribute(".snapshot-frame", "srcdoc");
  check("快照以沙箱 iframe srcdoc 打开",
    sandboxAttr === "" && (srcdoc ?? "").length > 0,
    `sandbox=${JSON.stringify(sandboxAttr)} srcdocLen=${(srcdoc ?? "").length}`);
  await p.click("[aria-label='关闭快照']");

  // ?clip= 只预填不自动剪（安全加固批行为变化）
  const pagesBefore = (await api("GET", `/api/workspaces/${A.ws}/pages`, A.token))
    .data.pages.length;
  await p.goto(`${BASE}/?clip=${encodeURIComponent(ARTICLE + "/post-ui")}`,
    { waitUntil: "networkidle" });
  await p.waitForSelector(".clip-modal", { timeout: 15000 });
  const prefilled = await p.inputValue("[aria-label='剪藏链接']");
  await p.waitForTimeout(1500);
  const pagesAfter = (await api("GET", `/api/workspaces/${A.ws}/pages`, A.token))
    .data.pages.length;
  check("?clip= 预填且不自动剪藏",
    prefilled === `${ARTICLE}/post-ui` && pagesAfter === pagesBefore,
    `prefilled=${prefilled} pages ${pagesBefore}->${pagesAfter}`);
  await p.click(".clip-modal .ghost-btn");

  // 联机速记
  await p.keyboard.press("Control+Alt+n");
  await p.waitForSelector(".quick-modal");
  await p.fill("[aria-label='速记内容']", "联机速记一条");
  await p.keyboard.press("Enter");
  await p.waitForFunction(() => document.body.innerText.includes("已存 1 条到收件箱"));
  check("联机速记入收件箱", true);
  await p.click("text=打开收件箱");
  await p.waitForSelector("[data-testid='inbox-panel']");
  check("联机收件箱条目可见",
    (await p.locator(".inbox-entry", { hasText: "联机速记一条" }).count()) === 1);
  const allPages = await api("GET", `/api/workspaces/${A.ws}/pages`, A.token);
  const inboxes = allPages.data.pages.filter(
    (pg) => pg.title === "收件箱" && pg.deletedAt === null,
  );
  check("收件箱只建一个", inboxes.length === 1,
    JSON.stringify(inboxes.map((i) => ({ icon: i.icon, tags: i.tags }))));
  // 回剪藏页截图
  await p.locator(".tree-title", { hasText: "验收文章" }).first().click();
  await p.waitForFunction(
    () => document.querySelector(".page-title")?.value?.includes("验收文章"),
  );
  await p.waitForTimeout(600);
  await p.screenshot({ path: path.join(shots, "34-clipper.png") });
  await ctx.close();

  /* ---------- 移动端长按新建出速记 ---------- */
  const ctxMobile = await browser.newContext({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
  });
  const pm = await ctxMobile.newPage();
  pm.on("pageerror", (e) => console.log("PAGEERROR-M", e.message));
  await pm.goto(BASE, { waitUntil: "networkidle" });
  await pm.waitForSelector(".mobile-nav-create");
  await pm.evaluate(() => {
    const el = document.querySelector(".mobile-nav-create");
    el?.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
  });
  await pm.waitForSelector(".quick-modal", { timeout: 5000 });
  check("移动端长按新建出速记", true);
  await pm.fill("[aria-label='速记内容']", "移动速记");
  await pm.keyboard.press("Enter");
  await pm.waitForFunction(() => document.body.innerText.includes("已存 1 条到收件箱"));
  check("移动端速记存入", true);
  await ctxMobile.close();
} catch (e) {
  check("测试流程异常", false, String(e?.stack ?? e).slice(0, 600));
  console.log(serverLog.slice(-2000));
} finally {
  await browser?.close().catch(() => {});
  server.kill("SIGTERM");
  articleServer.close();
  await new Promise((r) => setTimeout(r, 800));
  rmSync(dataDir, { recursive: true, force: true });
}
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} PASS`);
process.exit(failed.length ? 1 : 0);
