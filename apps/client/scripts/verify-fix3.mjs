// 真机三问题验收（2026-12-31）：
// 1 快速记录弹窗按钮不竖排溢出（1440/800/390）
// 2 存储盘点不无限转圈：注入永不返回的 indexedDB.databases，
//   面板仍须在超时后出结果
// 3 数据位置：Web 端只显示浏览器存储/导出保存说明，不显示桌面目录与迁移按钮
// 用法：先 npm run build，再 node apps/client/scripts/verify-fix3.mjs
import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";

const require = createRequire(process.env.PLAYWRIGHT_ANCHOR || "/home/hatch/workspace/verify-lab/anchor.js");
const { chromium } = require("playwright");
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const shots = path.join(root, "docs/m0-screenshots");
const PORT = process.env.PORT || "4183";
const BASE = `http://127.0.0.1:${PORT}`;

const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? " — " + detail : ""}`);
};

const server = spawn("npx", ["vite", "preview", "--port", PORT, "--strictPort", "--host", "127.0.0.1", "--bypass-lock"], {
  cwd: path.join(root, "apps/client"),
  stdio: ["ignore", "pipe", "pipe"],
});
async function waitUp() {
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
  await waitUp();
  browser = await chromium.launch();

  for (const [label, width, height] of [["1440", 1440, 900], ["800", 800, 700], ["390", 390, 844]]) {
    const ctx = await browser.newContext({ viewport: { width, height } });
    const page = await ctx.newPage();
    page.on("pageerror", (e) => console.log("PAGEERROR", e.message));
    await page.goto(BASE, { waitUntil: "networkidle" });
    await page.waitForSelector(".empty-state img, .page-title", { timeout: 20000 });
    await page.keyboard.press("Control+Alt+n");
    await page.waitForSelector(".quick-modal", { timeout: 10000 });
    await page.waitForTimeout(350);
    const metrics = await page.evaluate(() => {
      const modal = document.querySelector(".quick-modal");
      const btns = [...modal.querySelectorAll("button")]
        .filter((b) => b.textContent.trim().length >= 2)
        .map((b) => {
          const r = b.getBoundingClientRect();
          return { text: b.textContent.trim(), w: Math.round(r.width), h: Math.round(r.height) };
        });
      const mr = modal.getBoundingClientRect();
      return {
        btns,
        modalInViewport: mr.left >= 0 && mr.right <= innerWidth + 1,
        noHOverflow: modal.scrollWidth <= modal.clientWidth + 1,
      };
    });
    const vertical = metrics.btns.filter((b) => b.h > 44 || b.w < 34);
    check(`快速记录 ${label} 按钮不竖排`, vertical.length === 0,
      JSON.stringify(metrics.btns));
    check(`快速记录 ${label} 弹窗不溢出`,
      metrics.modalInViewport && metrics.noHOverflow, JSON.stringify(metrics));
    await page.screenshot({ path: path.join(shots, `45-quick-note-${label}.png`) });
    await ctx.close();
  }

  // 存储盘点：indexedDB.databases 永不返回（模拟 WKWebView 卡死）
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => console.log("PAGEERROR", e.message));
  await page.addInitScript(() => {
    indexedDB.databases = () => new Promise(() => {});
  });
  await page.goto(BASE, { waitUntil: "networkidle" });
  await page.waitForSelector(".empty-state img, .page-title", { timeout: 20000 });
  const t0 = Date.now();
  await page.click(".foot-row:has-text('设置')");
  await page.click("[data-testid='settings-tab-storage']");
  await page.waitForSelector("[data-testid='storage-cat-docs']", { timeout: 20000 });
  const elapsed = Date.now() - t0;
  check("存储盘点 databases 卡死时超时出结果", elapsed < 20000, `${elapsed}ms`);
  const dataLocText = await page.locator("[data-testid='data-location']").textContent().catch(() => "");
  const desktopBtns = await page.locator("[data-testid='data-location-migrate']").count();
  check("Web 端只显示导出保存说明、无桌面迁移按钮",
    dataLocText.includes("浏览器") && desktopBtns === 0, dataLocText.slice(0, 80));
  await page.screenshot({ path: path.join(shots, "46-storage-pane.png") });
  await ctx.close();
} finally {
  await browser?.close();
  server.kill();
}
const failed = results.filter((r) => !r.ok);
console.log(`verify-fix3: ${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
