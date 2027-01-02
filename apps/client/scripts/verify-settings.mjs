// 设置页重设计验收：左导航分组/项级搜索/关于净化/清单对账/移动胶囊。
// 用法：先 npm run build，再 node apps/client/scripts/verify-settings.mjs
import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { readFileSync, mkdirSync } from "node:fs";

const require = createRequire(process.env.PLAYWRIGHT_ANCHOR || "/home/hatch/workspace/verify-lab/anchor.js");
const { chromium } = require("playwright");
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const PORT = Number(process.env.PREVIEW_PORT || 4197);
const BASE = `http://127.0.0.1:${PORT}`;
const VERSION = readFileSync(path.join(root, "apps/client/src/version.ts"), "utf8").match(/APP_VERSION = "([^"]+)"/)[1];
const shots = path.join(root, "docs/m0-screenshots");
mkdirSync(shots, { recursive: true });
const results = [];
const check = (n, ok, d = "") => { results.push(ok); console.log(`${ok ? "PASS" : "FAIL"} ${n}${d ? " — " + d : ""}`); };

const server = spawn("npx", ["vite", "preview", "--port", String(PORT), "--strictPort", "--bypass-lock"], {
  cwd: path.join(root, "apps/client"), stdio: "ignore", detached: true,
});
const waitUp = async () => { for (let i = 0; i < 60; i++) { try { const r = await fetch(BASE); if (r.ok) return; } catch {} await new Promise((r) => setTimeout(r, 500)); } throw new Error("preview not up"); };

try {
  await waitUp();
  const browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => console.log("PAGEERROR", e.message));
  await page.route("**api.github.com**", (r) => r.fulfill({ status: 403, body: "{}" }));
  await page.goto(BASE, { waitUntil: "networkidle" });
  await page.waitForSelector("text=新建第一页");
  await page.click("text=新建第一页");
  await page.waitForSelector(".page-title");
  // 打开设置（侧栏底部）
  await page.click("button:has-text('设置')");
  await page.waitForSelector(".settings-nav");
  const navText = await page.$eval(".settings-nav", (e) => e.textContent);
  check("左导航分组齐全", ["个人", "功能", "数据", "通用", "AI", "剪藏", "集成", "自动化", "存储", "图床", "关于"].every((t) => navText.includes(t)), navText.replace(/\s+/g, " ").slice(0, 100));
  check("默认落通用", await page.$("[data-testid='general-pane']") !== null);
  // 通用：作者名+主题
  check("通用含作者名与主题", await page.$("[aria-label='评论作者名']") !== null && (await page.$eval(".settings-content", (e) => e.textContent)).includes("外观 · 主题"));
  // Logo 六配色 + 配色主题 + 主题跟随（默认开）
  check("Logo 配色六选齐全", await page.$$eval("[data-testid^='logo-color-']", (els) => els.length) === 6);
  check("配色主题六选齐全", await page.$$eval("[data-testid^='brand-theme-']", (els) => els.length) === 6);
  check("主题跟随默认开", await page.$eval("[data-testid='follow-logo-switch']", (e) => e.getAttribute("aria-checked")) === "true");
  check("新装默认朱砂配色主题", await page.evaluate(() => document.documentElement.dataset.theme) === "brand-zhusha");
  await page.click("[data-testid='logo-color-shenqing']");
  await page.waitForTimeout(300);
  const followed = await page.evaluate(() => ({
    logo: localStorage.getItem("migu-logo-color"),
    theme: localStorage.getItem("migu-theme"),
    applied: document.documentElement.dataset.theme,
    favicon: document.querySelector("link[rel='icon']")?.getAttribute("href") ?? "",
  }));
  check("选 Logo 配色持久化且主题跟随", followed.logo === "shenqing" && followed.theme === "brand-shenqing" && followed.applied === "brand-shenqing" && followed.favicon.includes("logo-shenqing"), JSON.stringify(followed));
  await page.click("[data-testid='follow-logo-switch']");
  await page.click("[data-testid='logo-color-mosong']");
  await page.waitForTimeout(300);
  const unfollowed = await page.evaluate(() => ({
    follow: localStorage.getItem("migu-theme-follow-logo"),
    theme: document.documentElement.dataset.theme,
  }));
  check("关跟随后换 Logo 不改主题", unfollowed.follow === "0" && unfollowed.theme === "brand-shenqing", JSON.stringify(unfollowed));
  await page.click("[data-testid='brand-theme-zitang']");
  await page.waitForTimeout(300);
  check("手动选配色主题生效", await page.evaluate(() => document.documentElement.dataset.theme) === "brand-zitang");
  /* 选配色主题同步 Logo/吉祥物并打开跟随（不再静默关跟随） */
  const synced = await page.evaluate(() => ({
    logo: localStorage.getItem("migu-logo-color"),
    follow: localStorage.getItem("migu-theme-follow-logo"),
  }));
  check("选配色主题同步 Logo 且跟随开", synced.logo === "zitang" && synced.follow === "1", JSON.stringify(synced));
  await page.reload({ waitUntil: "networkidle" });
  await page.waitForTimeout(800);
  const persisted = await page.evaluate(() => ({
    logo: localStorage.getItem("migu-logo-color"),
    theme: document.documentElement.dataset.theme,
  }));
  check("Logo 配色与主题重开持久化", persisted.logo === "zitang" && persisted.theme === "brand-zitang", JSON.stringify(persisted));
  await page.click("button:has-text('设置')");
  await page.waitForSelector(".settings-nav");
  await page.screenshot({ path: path.join(shots, "46-settings-general-1440.png") });
  // 项级搜索
  await page.fill("[aria-label='搜索设置']", "回收站");
  await page.waitForSelector("[data-testid='settings-search-hits']");
  await page.click("[data-testid='settings-search-hits'] button:has-text('回收站保留天数')");
  await page.waitForSelector("[data-testid='trash-retention']");
  check("搜索设置项直达存储页回收站", true);
  await page.screenshot({ path: path.join(shots, "47-settings-storage-1440.png") });
  // 逐页可达+截图
  for (const [id, name] of [["ai", "AI"], ["clip", "剪藏"], ["integration", "集成"], ["automation", "自动化"], ["imghost", "图床"]]) {
    await page.click(`[data-testid='settings-tab-${id}']`);
    await page.waitForTimeout(500);
    const hit = await page.evaluate(() => {
      const el = document.querySelector(".settings-content");
      if (!el) return false;
      const r = el.getBoundingClientRect();
      const top = document.elementFromPoint(r.left + r.width / 2, r.top + 40);
      return !!top && el.contains(top);
    });
    check(`${name}页可达且内容区命中`, hit);
    await page.screenshot({ path: path.join(shots, `48-settings-${id}-1440.png`) });
  }
  // 关于净化
  await page.click("[data-testid='settings-tab-about']");
  await page.waitForSelector(".about-pane");
  await page.waitForTimeout(600);
  const about = await page.$eval(".about-pane", (e) => e.textContent);
  check("关于无作者名/回收站保留设置", !about.includes("评论作者名") && !about.includes("保留天数"));
  check("版本只出现一遍", about.split(VERSION).length - 1 === 1, `count=${about.split(VERSION).length - 1}`);
  check("关于含更新检查与仓库链接", await page.$("[data-testid='update-pane']") !== null && about.includes("项目仓库") && about.includes("更新日志"));
  check("Web 未装显示 PWA 安装", await page.$("[data-testid='pwa-install']") !== null);
  await page.screenshot({ path: path.join(shots, "49-settings-about-1440.png") });
  // Tauri 模拟：隐藏 PWA
  const ctx2 = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const p2 = await ctx2.newPage();
  await p2.route("**api.github.com**", (r) => r.fulfill({ status: 403, body: "{}" }));
  await p2.goto(BASE, { waitUntil: "networkidle" });
  await p2.waitForSelector("text=新建第一页");
  await p2.click("text=新建第一页");
  await p2.waitForSelector(".page-title");
  await p2.evaluate(() => { window.__TAURI_INTERNALS__ = {}; });
  await p2.click("button:has-text('设置')");
  await p2.waitForSelector(".settings-nav");
  await p2.click("[data-testid='settings-tab-about']");
  await p2.waitForSelector(".about-pane");
  check("桌面客户端隐藏 PWA 安装按钮", await p2.$("[data-testid='pwa-install']") === null);
  // 移动 390
  const ctx3 = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  const p3 = await ctx3.newPage();
  await p3.route("**api.github.com**", (r) => r.fulfill({ status: 403, body: "{}" }));
  await p3.goto(BASE, { waitUntil: "networkidle" });
  await p3.waitForTimeout(800);
  await p3.evaluate(() => {
    const btns = [...document.querySelectorAll("button")];
    btns.find((b) => b.textContent.includes("设置"))?.click();
  });
  await p3.waitForSelector(".settings-nav", { timeout: 5000 }).catch(() => null);
  const mobileOk = await p3.evaluate(() => {
    const nav = document.querySelector(".settings-nav-list");
    const modal = document.querySelector(".settings-modal");
    if (!nav || !modal) return false;
    return modal.getBoundingClientRect().width <= 390 && getComputedStyle(nav).overflowX === "auto";
  });
  check("移动胶囊导航不溢出", mobileOk);
  await p3.waitForTimeout(600);
  await p3.screenshot({ path: path.join(shots, "50-settings-mobile-390.png") });
  await browser.close();
} finally {
  try { process.kill(-server.pid); } catch { server.kill(); }
}
const failed = results.filter((r) => !r).length;
console.log(`verify-settings: ${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
