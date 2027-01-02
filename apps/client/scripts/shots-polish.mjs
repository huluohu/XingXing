// UI 打磨特写：造丰富内容，截侧栏 hover / 斜杠菜单 / 选中工具栏，并覆盖 03 编辑器图。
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

  // 第一页：丰富内容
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
  await type("## 一期必须做好的三件事");
  await enter();
  await type("[] 中文全文搜索，拼音首字母也要能搜");
  await enter();
  await type("[] 双链与反向链接");
  await enter();
  await type("[] 数据库表格视图");
  await enter(); await enter();
  await type("> 佩之不迷，存得下，找得回。");
  await enter();
  await type("这一段用来演示选中后的浮动工具栏，选中任意文字即可。");
  await page.waitForTimeout(1400);

  // 给页面加图标
  await page.mouse.move(700, 150);
  await page.waitForTimeout(300);
  await page.click(".title-controls button >> nth=0");
  await page.waitForSelector(".icon-picker");
  await page.click(".icon-picker .grid button >> nth=2");
  await page.waitForTimeout(400);

  // 另建两个同级页 + 一个子页，侧栏有层次
  for (const name of ["读书笔记", "周报模板"]) {
    await page.click(".new-page-btn");
    await page.waitForTimeout(500);
    await page.fill(".page-title", name);
    await page.waitForTimeout(700);
  }
  // 回到产品思考并建子页
  await page.click(".tree-row:has-text('产品思考')");
  await page.waitForTimeout(700);
  await page.hover(".tree-row:has-text('产品思考')");
  await page.click(".tree-row:has-text('产品思考') .tree-actions button[aria-label='新建子页面']");
  await page.waitForTimeout(500);
  await page.fill(".page-title", "竞品观察");
  await page.waitForTimeout(800);
  await page.click(".tree-row:has-text('产品思考')");
  await page.waitForTimeout(800);
  // 确保子页展开可见
  if (!(await page.$(".tree-row:has-text('竞品观察')"))) {
    await page.hover(".tree-row.has-children");
    await page.click(".tree-row.has-children .tree-chevron");
    await page.waitForTimeout(350);
  }

  // 03 编辑器全图（鼠标移开，控件行隐藏）
  await page.mouse.move(900, 24);
  await page.waitForTimeout(400);
  await page.screenshot({ path: path.join(shots, "03-editor-desktop-1440.png") });

  // 10 大纲面板打开态（轨激活指示 + 真实标题列表）
  await page.click(".rail button[aria-label='大纲']");
  await page.waitForSelector(".side-panel .outline-item");
  await page.mouse.move(900, 24);
  await page.waitForTimeout(450);
  await page.screenshot({ path: path.join(shots, "10-outline-panel-1440.png") });
  await page.click(".rail button[aria-label='大纲']");
  await page.waitForTimeout(350);

  // 07 侧栏 hover 特写
  await page.hover(".tree-row:has-text('读书笔记')");
  await page.waitForTimeout(450);
  await page.screenshot({ path: path.join(shots, "07-sidebar-hover-1440.png"), clip: { x: 0, y: 0, width: 520, height: 560 } });

  // 08 斜杠菜单特写：到文末新块输入 /
  const lastPara = page.locator("text=这一段用来演示选中后的浮动工具栏").first();
  await lastPara.scrollIntoViewIfNeeded();
  await lastPara.click();
  await page.keyboard.press("Control+End");
  await enter();
  await type("/");
  await page.waitForTimeout(1000);
  // hover 到无序列表：键盘选中应同步过来，全菜单只有一个高亮/胶囊
  await page.hover(".bn-suggestion-menu-item:has-text('无序列表')");
  await page.waitForTimeout(500);
  const menuState = await page.evaluate(() => {
    const items = [...document.querySelectorAll(".bn-suggestion-menu-item")];
    const badges = items.filter((el) => {
      const b = el.querySelector(".mantine-Badge-root");
      return b && getComputedStyle(b).opacity !== "0";
    }).length;
    const selected = items
      .filter((el) => el.getAttribute("aria-selected") === "true")
      .map((el) => el.textContent?.slice(0, 8));
    return { badges, selected, labels: [...document.querySelectorAll(".bn-suggestion-menu-label")].map((e) => e.textContent) };
  });
  console.log("slash menu state:", JSON.stringify(menuState));
  await page.screenshot({ path: path.join(shots, "08-slash-menu-closeup-1440.png"), clip: { x: 380, y: 60, width: 760, height: 780 } });
  await page.keyboard.press("Escape");
  await page.keyboard.press("Backspace");

  // 09 选中工具栏特写：选中演示段落
  const para = page.locator("text=这一段用来演示选中后的浮动工具栏").first();
  await para.scrollIntoViewIfNeeded();
  await page.waitForTimeout(400);
  const box = await para.boundingBox();
  if (box) {
    await page.mouse.move(box.x + 4, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * 0.72, box.y + box.height / 2, { steps: 12 });
    await page.mouse.up();
  }
  await page.waitForTimeout(900);
  const toolbar = await page.evaluate(() => !!document.querySelector(".bn-formatting-toolbar"));
  console.log("formatting toolbar visible:", toolbar);
  await page.screenshot({ path: path.join(shots, "09-selection-toolbar-1440.png"), clip: { x: 380, y: 40, width: 800, height: 760 } });
} catch (e) {
  console.error("ERROR", e);
  process.exitCode = 1;
} finally {
  await browser?.close();
  try { process.kill(-server.pid, "SIGTERM"); } catch {}
}
