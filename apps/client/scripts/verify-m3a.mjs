// M3a 验收：移动端底部导航/键盘工具栏/我的弹层/手势/数据库冻结首列 + PWA。
// 用法：先 npm run build，再 node apps/client/scripts/verify-m3a.mjs
import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { readFileSync } from "node:fs";

const require = createRequire(process.env.PLAYWRIGHT_ANCHOR || "/home/hatch/workspace/verify-lab/anchor.js");
const { chromium } = require("playwright");
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const shots = path.join(root, "docs/m0-screenshots");
const BASE = "http://127.0.0.1:4173";
const APP_VERSION = readFileSync(path.join(root, "apps/client/src/version.ts"), "utf8").match(/APP_VERSION = "([^"]+)"/)[1];

const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? " — " + detail : ""}`);
};

const server = spawn("npm", ["run", "preview"], {
  cwd: root,
  stdio: "ignore",
  detached: true,
});
async function waitServer() {
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(BASE);
      if (r.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error("preview server not up");
}

let browser;
try {
  await waitServer();
  browser = await chromium.launch();
  const ctx = await browser.newContext({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
    deviceScaleFactor: 2,
  });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => console.log("PAGEERROR", e.message));
  await page.goto(BASE, { waitUntil: "networkidle" });
  await page.waitForSelector(".mobile-nav");

  const navItems = await page.$$eval(".mobile-nav button", (els) =>
    els.map((e) => e.getAttribute("aria-label")),
  );
  check(
    "底部导航五槽对称",
    JSON.stringify(navItems) ===
      JSON.stringify(["主页", "搜索", "新建页面（长按速记）", "收藏", "我的"]),
    navItems.join("/"),
  );
  const createCx = await page.$eval(".mobile-nav-create", (e) => {
    const r = e.getBoundingClientRect();
    return r.left + r.width / 2;
  });
  check("新建居中", Math.abs(createCx - 195) < 2, `cx=${createCx}`);
  const navBox = await page.$eval(".mobile-nav", (e) => {
    const r = e.getBoundingClientRect();
    return { bottom: r.bottom, h: r.height };
  });
  check("底栏贴底", Math.abs(navBox.bottom - 844) < 2, `bottom=${navBox.bottom}`);

  // 中央新建 → 写标题正文 → 工具栏出现
  await page.tap(".mobile-nav-create");
  await page.waitForSelector(".page-title");
  await page.fill(".page-title", "移动端手记");
  const editor = page.locator("[data-testid='editor'] [contenteditable='true']");
  await editor.tap();
  await page.keyboard.type("在手机上写一段，工具栏应该在键盘上方。");
  await page.waitForSelector(".mobile-toolbar");
  const toolBtns = await page.$$eval(".mobile-tool-btn", (els) =>
    els.map((e) => ({
      label: e.getAttribute("aria-label"),
      w: e.getBoundingClientRect().width,
      h: e.getBoundingClientRect().height,
    })),
  );
  check(
    "键盘工具栏按钮齐全且触控≥44",
    toolBtns.length >= 7 && toolBtns.every((b) => b.w >= 44 && b.h >= 44),
    toolBtns.map((b) => b.label).join("/"),
  );
  await page.screenshot({ path: path.join(shots, "28-mobile-editor-toolbar.png") });

  // 块类型弹层 → 转待办
  await page.tap(".mobile-tool-btn[aria-label='块类型']");
  await page.waitForSelector(".mobile-sheet");
  await page.tap(".mobile-sheet-item:has-text('待办')");
  await page.waitForTimeout(400);
  const todoCount = await page.$$eval(
    ".bn-block-content[data-content-type='checkListItem']",
    (els) => els.length,
  );
  check("工具栏块类型转待办", todoCount >= 1, `checkListItem=${todoCount}`);

  // 主页：最近编辑列表
  await page.tap(".mobile-nav-item[aria-label='主页']");
  await page.waitForSelector(".home-recent-item");
  const recentText = await page.$eval(".home-recent-item", (e) => e.textContent);
  check("主页最近编辑", recentText.includes("移动端手记"), recentText.trim());
  await page.screenshot({ path: path.join(shots, "27-mobile-home.png") });

  // 收藏弹层：空状态说明
  await page.tap(".mobile-nav-item[aria-label='收藏']");
  await page.waitForSelector(".mobile-fav-sheet");
  const favText = await page.$eval(".mobile-fav-sheet", (e) => e.textContent);
  check("收藏弹层", favText.includes("收藏"), favText.trim().slice(0, 40));
  await page.tap(".mobile-fav-sheet .icon-btn[aria-label='关闭']");

  // 我的弹层：主题/连接/安装/关于
  await page.tap(".mobile-nav-item[aria-label='我的']");
  await page.waitForSelector(".mobile-me-sheet");
  const meText = await page.$eval(".mobile-me-sheet", (e) => e.textContent);
  check(
    "我的弹层含主题/安装/关于版本",
    meText.includes("主题") && meText.includes("安装到桌面") && meText.includes(APP_VERSION),
  );
  // 关于真页面（P2）：点「关于」进设置关于页，含版本/存储/回收站保留
  await page.tap(".mobile-me-row:has-text('关于')");
  await page.waitForSelector("[data-testid='about-facts']");
  const aboutText = await page.$eval(".about-pane", (e) => e.textContent);
  check(
    "移动关于真页面（版本/存储/更新）",
    aboutText.includes(APP_VERSION) &&
      aboutText.includes("存储") &&
      aboutText.includes("版本更新") &&
      !aboutText.includes("评论作者名"),
    aboutText.replace(/\s+/g, " ").slice(0, 120),
  );
  await page.waitForTimeout(450);
  await page.screenshot({ path: path.join(shots, "28-mobile-about.png") });
  await page.tap(".settings-modal .icon-btn[aria-label='关闭']");
  await page.waitForTimeout(300);

  // 手势：左缘右滑开抽屉
  await page.evaluate(() => {
    const app = document.querySelector(".app");
    const mk = (type, x, y) =>
      new TouchEvent(type, {
        bubbles: true,
        cancelable: true,
        touches:
          type === "touchend"
            ? []
            : [new Touch({ identifier: 1, target: app, clientX: x, clientY: y })],
        changedTouches: [
          new Touch({ identifier: 1, target: app, clientX: x, clientY: y }),
        ],
      });
    app.dispatchEvent(mk("touchstart", 10, 400));
    app.dispatchEvent(mk("touchend", 140, 410));
  });
  await page.waitForTimeout(350);
  const drawerOpen = await page.$eval(".app", (e) =>
    e.classList.contains("drawer-open"),
  );
  check("左缘右滑开抽屉", drawerOpen);

  // 数据库：移动横滑 + 冻结首列
  await page.tap("[data-testid='nav-new-menu']");
  await page.tap(".new-menu button:has-text('新建数据库')");
  await page.waitForSelector("[data-testid='database-view']");
  await page.tap(".db-new-btn");
  await page.waitForSelector("td.db-title-cell");
  await page.waitForTimeout(400);
  const freeze = await page.evaluate(() => {
    const scroller = document.querySelector(".db-table-scroll");
    const titleCell = document.querySelector("td.db-title-cell");
    const headCell = document.querySelector(".db-table thead th:nth-child(2)");
    const cs = titleCell ? getComputedStyle(titleCell) : null;
    const before = titleCell?.getBoundingClientRect().left;
    if (scroller) scroller.scrollLeft = 220;
    const after = titleCell?.getBoundingClientRect().left;
    return {
      position: cs?.position,
      headPosition: headCell ? getComputedStyle(headCell).position : null,
      before,
      after,
      scrollLeft: scroller?.scrollLeft,
    };
  });
  check(
    "数据库首列冻结（横滑后标题列不动）",
    freeze.position === "sticky" &&
      freeze.scrollLeft > 0 &&
      Math.abs((freeze.after ?? 0) - (freeze.before ?? 0)) < 2,
    JSON.stringify(freeze),
  );

  // 360×800 无横向溢出
  await page.setViewportSize({ width: 360, height: 800 });
  await page.waitForTimeout(300);
  const ov = await page.evaluate(() => ({
    sw: document.documentElement.scrollWidth,
    cw: document.documentElement.clientWidth,
  }));
  check("360 宽无横向溢出", ov.sw <= ov.cw, `sw=${ov.sw} cw=${ov.cw}`);

  // PWA：manifest / SW 注册 / 离线壳缓存
  const manifest = await page.evaluate(async () => {
    const r = await fetch("/manifest.webmanifest");
    return { status: r.status, body: await r.json() };
  });
  check(
    "PWA manifest 完整",
    manifest.status === 200 &&
      manifest.body.display === "standalone" &&
      manifest.body.icons.length >= 3 &&
      Boolean(manifest.body.theme_color),
    `${manifest.body.name} icons=${manifest.body.icons.length}`,
  );
  const pwa = await page.evaluate(async () => {
    const reg = await navigator.serviceWorker.getRegistration("/");
    const keys = await caches.keys();
    const meta = document.querySelector("meta[name='apple-mobile-web-app-capable']");
    const touchIcon = document.querySelector("link[rel='apple-touch-icon']");
    return {
      sw: Boolean(reg),
      caches: keys,
      appleCapable: meta?.getAttribute("content"),
      touchIcon: touchIcon?.getAttribute("href"),
    };
  });
  check(
    "Service Worker 注册 + 离线壳缓存 + iOS meta",
    pwa.sw &&
      pwa.caches.some((k) => k.startsWith("migu-shell")) &&
      pwa.appleCapable === "yes" &&
      Boolean(pwa.touchIcon),
    JSON.stringify(pwa),
  );

  await ctx.close();
} finally {
  await browser?.close();
  try {
    process.kill(-server.pid);
  } catch {}
}
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} PASS`);
process.exit(failed.length ? 1 : 0);
