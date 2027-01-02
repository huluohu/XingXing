// M0 验收脚本：起 vite preview，Playwright 真渲染 + 功能实测。
// 用法：先 npm run build，再 node apps/client/scripts/verify-m0.mjs
// Playwright 复用 ~/workspace/verify-lab 的安装（chromium-1200）。
import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";

const require = createRequire(process.env.PLAYWRIGHT_ANCHOR || "/home/hatch/workspace/verify-lab/anchor.js");
const { chromium } = require("playwright");

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const shots = path.join(root, "docs/m0-screenshots");
const PORT = Number(process.env.PREVIEW_PORT || 4173);
const BASE = `http://127.0.0.1:${PORT}`;

const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? " — " + detail : ""}`);
};

const server = spawn(
  "npx",
  ["vite", "preview", "--port", String(PORT), "--strictPort"],
  { cwd: path.join(root, "apps/client"), stdio: "ignore", detached: true },
);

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

async function overflow(page) {
  return page.evaluate(() => {
    const de = document.documentElement;
    return { sw: de.scrollWidth, cw: de.clientWidth };
  });
}

let browser;
try {
  await waitServer();
  browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => console.log("PAGEERROR", e.message));

  await page.goto(BASE, { waitUntil: "networkidle" });
  await page.waitForSelector(".empty-state img");
  await page.screenshot({ path: path.join(shots, "01-empty-desktop-1440.png") });
  let ov = await overflow(page);
  check("桌面空状态无横向溢出", ov.sw <= ov.cw, `sw=${ov.sw} cw=${ov.cw}`);

  // 新建第一页 + 标题 + 正文
  await page.click("text=新建第一页");
  await page.waitForSelector(".page-title");
  await page.fill(".page-title", "迷谷第一页");
  await page.keyboard.press("Enter");
  await page.waitForTimeout(400);
  await page.keyboard.type("白耳猿，能言，知往事。这是 M0 骨架的第一段正文。");
  await page.keyboard.press("Enter");
  await page.keyboard.type("/");
  await page.waitForTimeout(900);
  const slashVisible = await page.evaluate(() =>
    document.body.innerText.includes("标题"),
  );
  await page.screenshot({ path: path.join(shots, "02-slash-menu-1440.png") });
  check("斜杠菜单呼出（中文）", slashVisible);
  await page.keyboard.press("Escape");
  await page.keyboard.press("Backspace");
  await page.keyboard.type("第二段：数据存在本地，刷新不丢。");
  await page.waitForTimeout(1500);
  const saveText = await page.textContent(".save-state");
  check("自动保存状态", saveText?.includes("已保存") ?? false, saveText ?? "");
  await page.screenshot({ path: path.join(shots, "03-editor-desktop-1440.png") });

  // 刷新后数据仍在
  await page.reload({ waitUntil: "networkidle" });
  await page.waitForSelector(".page-title");
  await page.waitForTimeout(600);
  const titleAfter = await page.inputValue(".page-title");
  const bodyAfter = await page.evaluate(() => document.body.innerText);
  check("刷新后标题仍在", titleAfter === "迷谷第一页", titleAfter);
  check(
    "刷新后正文仍在",
    bodyAfter.includes("白耳猿") && bodyAfter.includes("刷新不丢"),
  );

  // 新建子页并切换
  await page.hover(".tree-row");
  await page.click(".tree-row .tree-actions button[aria-label='新建子页面']");
  await page.waitForTimeout(600);
  await page.fill(".page-title", "子页面");
  await page.keyboard.press("Enter");
  await page.waitForTimeout(400);
  await page.keyboard.type("这是子页面的内容。");
  await page.waitForTimeout(1200);
  const rows = await page.$$(".tree-row");
  check("页面树出现子页", rows.length >= 2, `rows=${rows.length}`);
  await rows[0].click();
  await page.waitForTimeout(700);
  const parentTitle = await page.inputValue(".page-title");
  const parentBody = await page.evaluate(() => document.body.innerText);
  check(
    "切回父页内容正确",
    parentTitle === "迷谷第一页" && parentBody.includes("白耳猿"),
    parentTitle,
  );
  const rows2 = await page.$$(".tree-row");
  await rows2[1].click();
  await page.waitForTimeout(700);
  const childTitle = await page.inputValue(".page-title");
  const childBody = await page.evaluate(() => document.body.innerText);
  check(
    "切到子页内容正确",
    childTitle === "子页面" && childBody.includes("子页面的内容"),
    childTitle,
  );

  // 中间带 600x800：切回父页用长段落证明编辑列居中（非短文本贴左）
  await rows2[0].click();
  await page.waitForTimeout(700);
  await page.setViewportSize({ width: 600, height: 800 });
  await page.waitForTimeout(500);
  ov = await overflow(page);
  check("中间带 600x800 无横向溢出", ov.sw <= ov.cw, `sw=${ov.sw} cw=${ov.cw}`);
  await page.screenshot({ path: path.join(shots, "04-mid-600x800.png") });

  // 手机 390x844 + 抽屉
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(500);
  ov = await overflow(page);
  check("手机 390x844 无横向溢出", ov.sw <= ov.cw, `sw=${ov.sw} cw=${ov.cw}`);
  await page.screenshot({ path: path.join(shots, "05-mobile-390x844.png") });
  await page.click("button[aria-label='切换侧栏']");
  await page.waitForTimeout(500);
  const drawerOpen = await page.evaluate(() =>
    document.querySelector(".app")?.classList.contains("drawer-open"),
  );
  check("手机抽屉打开", drawerOpen === true);
  await page.screenshot({ path: path.join(shots, "06-mobile-drawer-390x844.png") });
  ov = await overflow(page);
  check("手机抽屉打开时无横向溢出", ov.sw <= ov.cw, `sw=${ov.sw} cw=${ov.cw}`);
} catch (e) {
  console.error("ERROR", e);
  check("脚本执行", false, String(e?.message ?? e));
} finally {
  await browser?.close();
  try {
    process.kill(-server.pid, "SIGTERM");
  } catch {}
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
