// 多主题截图：造一页丰富内容，逐套主题截编辑页（13-theme-*.png），
// 并实测主题浮层点击切换 + localStorage 持久。
import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";

const require = createRequire(process.env.PLAYWRIGHT_ANCHOR || "/home/hatch/workspace/verify-lab/anchor.js");
const { chromium } = require("playwright");
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const shots = path.join(root, "docs/m0-screenshots");
const BASE = "http://127.0.0.1:4173";

const server = spawn("npm", ["run", "preview"], { cwd: root, stdio: "ignore", detached: true });
async function waitServer() {
  for (let i = 0; i < 60; i++) {
    try { const r = await fetch(BASE); if (r.ok) return; } catch {}
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error("preview server not up");
}

let failed = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failed += 1;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? " — " + detail : ""}`);
};

let browser;
try {
  await waitServer();
  browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => console.log("PAGEERROR", e.message));
  await page.goto(BASE, { waitUntil: "networkidle" });
  await page.waitForSelector(".empty-state img");

  const type = async (t) => { await page.keyboard.type(t, { delay: 8 }); };
  const enter = async () => { await page.keyboard.press("Enter"); await page.waitForTimeout(120); };

  await page.click("text=新建第一页");
  await page.waitForSelector(".page-title");
  await page.fill(".page-title", "产品思考");
  await enter();
  await type("迷谷的定位一句话：思源的数据主权，加上 Notion 的功能完整，再加自托管直连。");
  await enter();
  await type("# 为什么本地优先");
  await enter();
  await type("数据在自己手里，是这类产品唯一的信任货币。离线能写、导出不设卡、同步不绑架。");
  await enter();
  await type("[] 中文全文搜索，拼音首字母也要能搜");
  await enter();
  await type("[] 双链与反向链接");
  await enter(); await enter();
  await type("> 佩之不迷，存得下，找得回。");
  await page.waitForTimeout(1400);

  // 实测浮层切换：「更多」菜单 → 主题 → 选暖纸 → dataset 生效 + localStorage 持久
  await page.click("[data-testid='nav-foot-more']");
  await page.click(".foot-more-menu button[aria-label='切换主题']");
  await page.waitForSelector(".theme-pop");
  await page.click(".theme-option:has-text('暖纸')");
  await page.waitForTimeout(400);
  const afterPick = await page.evaluate(() => ({
    theme: document.documentElement.dataset.theme ?? null,
    saved: localStorage.getItem("migu-theme"),
  }));
  check("浮层选暖纸即时生效", afterPick.theme === "warm", JSON.stringify(afterPick));
  check("主题选择持久化", afterPick.saved === "warm", afterPick.saved ?? "");

  for (const theme of ["light", "dark", "warm", "eye"]) {
    await page.evaluate((t) => localStorage.setItem("migu-theme", t), theme);
    await page.reload({ waitUntil: "networkidle" });
    await page.waitForSelector(".page-title");
    await page.waitForTimeout(700);
    const applied = await page.evaluate(() => ({
      theme: document.documentElement.dataset.theme ?? "light",
      editorBg: getComputedStyle(document.querySelector(".main")).backgroundColor,
      sidebarBg: getComputedStyle(document.querySelector(".sidebar")).backgroundColor,
    }));
    check(`主题 ${theme} 应用`, applied.theme === theme, JSON.stringify(applied));
    await page.mouse.move(900, 24);
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(shots, `13-theme-${theme}.png`) });
  }
} catch (e) {
  console.error("ERROR", e);
  failed += 1;
} finally {
  await browser?.close();
  try { process.kill(-server.pid, "SIGTERM"); } catch {}
}
console.log(failed ? `\n${failed} FAILED` : "\nall theme checks passed");
process.exit(failed ? 1 : 0);
