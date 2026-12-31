// P2a 验收：数据库多视图（表格/看板/日历/画廊）+ 关联双向 + 汇总计算。
// 用法：先 npm run build，再 node 本脚本。
import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";

const require = createRequire(process.env.PLAYWRIGHT_ANCHOR || "/home/hatch/workspace/verify-lab/anchor.js");
const { chromium } = require("playwright");
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const shots = path.join(root, "docs/m0-screenshots");
const BASE = "http://127.0.0.1:4173";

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

const iso = (offsetDays) => {
  const d = new Date();
  d.setDate(d.getDate() + offsetDays);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

let browser;
let page;
try {
  await waitServer();
  browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  page = await ctx.newPage();
  page.on("pageerror", (e) => console.log("PAGEERROR", e.message));
  await page.goto(BASE, { waitUntil: "networkidle" });
  await page.waitForSelector(".empty-state img");

  const rowByTitle = (t) => page.locator(`.db-row:has-text("${t}")`);
  const addRowNamed = async (title) => {
    await page.click(".db-new-row button");
    await page.waitForSelector(".db-cell-input");
    await page.fill(".db-cell-input", title);
    await page.keyboard.press("Enter");
    await page.waitForTimeout(250);
  };
  const setSelect = async (title, option, cellIdx = 1) => {
    await rowByTitle(title).locator(".db-cell").nth(cellIdx).locator(".db-cell-inner").click();
    await page.waitForSelector(".db-option-editor");
    await page.click(`.db-option-main[aria-label="选项 ${option}"]`);
    await page.waitForTimeout(250);
  };
  const setDate = async (title, value) => {
    await rowByTitle(title).locator(".db-cell").nth(2).locator(".db-cell-inner").click();
    await page.waitForSelector(".db-date-editor input");
    await page.fill(".db-date-editor input", value);
    await page.waitForTimeout(300);
    await page.keyboard.press("Escape");
    await page.click(".db-toolbar", { position: { x: 600, y: 10 } }).catch(() => {});
    await page.waitForTimeout(200);
  };
  const addColumn = async (typeName, rename) => {
    await page.click("button[aria-label='添加列']");
    await page.waitForSelector(".db-menu");
    await page.click(`.db-menu button:has-text("${typeName}")`);
    await page.waitForSelector(".db-th .db-cell-input");
    await page.fill(".db-th .db-cell-input", rename);
    await page.keyboard.press("Enter");
    await page.waitForTimeout(300);
  };
  // 四视图默认可见（P2）：直接点签切换，不必先「+ 添加视图」
  const VIEW_TYPE = { "看板": "kanban", "日历": "calendar", "画廊": "gallery" };
  const addView = async (typeName) => {
    await page.click(`.db-view-tab[data-view-type='${VIEW_TYPE[typeName]}']`);
    await page.waitForTimeout(400);
  };
  const openDb = async (title) => {
    await page.click(`.tree-row:has-text("${title}")`);
    await page.waitForSelector("[data-testid='database-view']");
    await page.waitForTimeout(400);
  };

  /* ---- 建项目库 ---- */
  await page.click("[data-testid='nav-new-menu']");
  await page.click(".new-menu button:has-text('新建数据库')");
  await page.waitForSelector("[data-testid='database-view']");
  // 等新库页真正选中（默认标题）再命名，防 fill 改到上一个库的标题
  await page.waitForFunction(
    () => document.querySelector(".page-title")?.value === "未命名数据库",
    null,
    { timeout: 10000 },
  );
  await page.fill(".page-title", "项目跟踪");
  await page.waitForTimeout(700);
  for (const t of ["官网改版", "移动端适配", "搜索优化", "用户访谈"]) await addRowNamed(t);
  await setSelect("官网改版", "进行中");
  await setSelect("移动端适配", "进行中");
  await setSelect("搜索优化", "已完成");
  await setSelect("用户访谈", "未开始");
  await setDate("官网改版", iso(-2));
  await setDate("移动端适配", iso(1));
  await setDate("搜索优化", iso(-6));
  await addColumn("数字", "工时");
  check("建库加行", (await page.locator(".db-row").count()) === 4);
  const viewTypes = await page.$$eval(".db-view-tab", (els) =>
    els.map((e) => e.dataset.viewType),
  );
  check(
    "四视图默认可见（表格/看板/日历/画廊）",
    JSON.stringify(viewTypes) ===
      JSON.stringify(["table", "kanban", "calendar", "gallery"]),
    viewTypes.join(","),
  );

  /* ---- 看板视图 ---- */
  await addView("看板");
  await page.waitForSelector("[data-testid='kanban-view']");
  check(
    "看板分列",
    (await page.locator(".db-kanban-col").count()) >= 3 &&
      (await page.locator(".db-kanban-col[data-col='进行中'] .db-card").count()) === 2,
  );
  await page.screenshot({ path: path.join(shots, "31-kanban.png") });
  /* 拖拽卡片跨列改状态 */
  const card = page.locator(".db-card:has-text('官网改版')");
  const targetCol = page.locator(".db-kanban-col[data-col='已完成']");
  await card.dragTo(targetCol);
  await page.waitForTimeout(600);
  check(
    "看板拖拽改状态",
    (await page.locator(".db-kanban-col[data-col='已完成'] .db-card:has-text('官网改版')").count()) === 1,
  );

  /* ---- 日历视图 ---- */
  await addView("日历");
  await page.waitForSelector("[data-testid='calendar-view']");
  check(
    "日历事件条",
    (await page.locator(".db-cal-event").count()) >= 3,
    `events=${await page.locator(".db-cal-event").count()}`,
  );
  await page.screenshot({ path: path.join(shots, "32-calendar.png") });
  /* 点日期新建带日期行（打开行页命名） */
  const targetDate = iso(2);
  await page.click(`.db-cal-cell[data-date='${targetDate}']`, { position: { x: 30, y: 80 } });
  await page.waitForTimeout(600);
  const openedTitle = await page.locator(".page-title").inputValue().catch(() => "");
  check("日历点日期建行", openedTitle === "", `title=${openedTitle}`);
  await page.fill(".page-title", "发布评审");
  await page.waitForTimeout(800);
  await openDb("项目跟踪");
  /* 回到日历视图确认新事件（视图保存） */
  await page.click(".db-view-tab[data-view-type='calendar']");
  await page.waitForTimeout(400);
  check(
    "日历新行带日期",
    (await page.locator(`.db-cal-cell[data-date='${targetDate}'] .db-cal-event:has-text('发布评审')`).count()) === 1,
  );

  /* ---- 画廊视图 ---- */
  await addView("画廊");
  await page.waitForSelector("[data-testid='gallery-view']");
  check("画廊卡片", (await page.locator(".db-gallery-card").count()) === 5);

  /* ---- 视图改名/复制/删除/保存 ---- */
  await page.dblclick(".db-view-tab[data-view-type='gallery']");
  await page.waitForSelector(".db-view-rename");
  await page.fill(".db-view-rename", "项目画廊");
  await page.keyboard.press("Enter");
  await page.waitForTimeout(400);
  check("视图改名", (await page.locator(".db-view-tab:has-text('项目画廊')").count()) === 1);
  const tabCount = await page.locator(".db-view-tab").count();
  await page.click(".db-view-tab.active .db-view-menu-btn");
  await page.waitForSelector(".db-menu");
  await page.click(".db-menu button:has-text('复制视图')");
  await page.waitForTimeout(400);
  check("视图复制", (await page.locator(".db-view-tab").count()) === tabCount + 1);
  await page.click(".db-view-tab.active .db-view-menu-btn");
  await page.waitForSelector(".db-menu");
  await page.click(".db-menu button:has-text('删除视图')");
  await page.waitForTimeout(400);
  check("视图删除", (await page.locator(".db-view-tab").count()) === tabCount);
  await page.reload({ waitUntil: "networkidle" });
  await page.waitForSelector("[data-testid='database-view']");
  await page.waitForTimeout(500);
  check(
    "视图保存（刷新仍在画廊）",
    (await page.locator("[data-testid='gallery-view']").count()) === 1 &&
      (await page.locator(".db-view-tab").count()) === tabCount,
  );

  /* ---- 建客户库（关联目标） ---- */
  await page.click("[data-testid='nav-new-menu']");
  await page.click(".new-menu button:has-text('新建数据库')");
  await page.waitForSelector("[data-testid='database-view']");
  // 等新库页真正选中（默认标题）再命名，防 fill 改到上一个库的标题
  await page.waitForFunction(
    () => document.querySelector(".page-title")?.value === "未命名数据库",
    null,
    { timeout: 10000 },
  );
  await page.fill(".page-title", "客户");
  await page.waitForTimeout(1400);
  await addRowNamed("星辰科技");
  await addRowNamed("蓝山集团");
  await addColumn("数字", "金额");
  const setNumber = async (title, value, cellIdx) => {
    await rowByTitle(title).locator(".db-cell").nth(cellIdx).locator(".db-cell-inner").click();
    await page.waitForSelector(".db-cell-input");
    await page.fill(".db-cell-input", String(value));
    await page.keyboard.press("Enter");
    await page.waitForTimeout(250);
  };
  /* 客户列序：名称0 状态1 日期2 金额3 */
  await setNumber("星辰科技", 12000, 3);
  await setNumber("蓝山集团", 8000, 3);

  /* ---- 项目库加关联列 ---- */
  await openDb("项目跟踪");
  await page.click(".db-view-tab[data-view-type='table']");
  await page.waitForTimeout(400);
  await page.click("button[aria-label='添加列']");
  await page.waitForSelector(".db-menu");
  await page.click(".db-menu button:has-text('关联')");
  await page.waitForSelector(".db-menu:has-text('关联到哪个数据库')");
  await page.click(".db-menu button:has-text('客户')");
  await page.waitForSelector(".db-th .db-cell-input");
  await page.keyboard.press("Enter"); // 保留默认列名「客户」
  await page.waitForTimeout(400);
  check(
    "关联列创建",
    (await page.locator(".db-th:has-text('客户')").count()) >= 1,
  );
  /* 项目列序：名称0 状态1 日期2 工时3 客户4 */
  await rowByTitle("官网改版").locator(".db-cell").nth(4).locator(".db-cell-inner").click();
  await page.waitForSelector(".db-relation-editor");
  await page.click(".db-relation-main[aria-label='关联 星辰科技']");
  await page.waitForTimeout(300);
  await page.click(".db-relation-main[aria-label='关联 蓝山集团']");
  await page.waitForTimeout(400);
  await page.keyboard.press("Escape");
  await page.click(".db-toolbar", { position: { x: 600, y: 10 } }).catch(() => {});
  await page.waitForTimeout(300);
  const relText = await rowByTitle("官网改版").innerText();
  check("关联落格", relText.includes("星辰科技") && relText.includes("蓝山集团"));

  /* 反向关联：客户库应有反向列且星辰科技行显示官网改版 */
  await openDb("客户");
  const custText = await page.locator("[data-testid='database-view']").innerText();
  check(
    "反向关联显示",
    custText.includes("项目跟踪") && custText.includes("官网改版"),
  );

  /* ---- 汇总列：金额求和 ---- */
  await openDb("项目跟踪");
  await page.click(".db-view-tab[data-view-type='table']");
  await page.waitForTimeout(400);
  await page.click("button[aria-label='添加列']");
  await page.waitForSelector(".db-menu");
  await page.click(".db-menu button:has-text('汇总')");
  await page.waitForSelector(".db-rollup-config");
  await page.selectOption("select[aria-label='汇总目标列']", { label: "金额" });
  await page.click(".db-rollup-create");
  await page.waitForSelector(".db-th .db-cell-input");
  await page.keyboard.press("Enter");
  await page.waitForTimeout(500);
  const rowText1 = await rowByTitle("官网改版").innerText();
  check("汇总求和 20000", rowText1.includes("20000"), rowText1.replace(/\n/g, " | "));

  /* 改客户金额，汇总实时更新 */
  await openDb("客户");
  await setNumber("星辰科技", 15000, 3);
  await openDb("项目跟踪");
  await page.click(".db-view-tab[data-view-type='table']");
  await page.waitForTimeout(500);
  const rowText2 = await rowByTitle("官网改版").innerText();
  check("汇总实时更新 23000", rowText2.includes("23000"), rowText2.replace(/\n/g, " | "));

  /* 视图独立筛选：看板加筛选不影响表格行数 */
  await page.click(".db-view-tab[data-view-type='kanban']");
  await page.waitForTimeout(400);
  await page.click("button[aria-label='筛选']");
  await page.waitForSelector(".db-panel");
  await page.click(".db-panel-add");
  await page.waitForTimeout(300);
  await page.fill(".db-panel input[aria-label='筛选值']", "官网");
  await page.waitForTimeout(500);
  await page.keyboard.press("Escape");
  await page.click(".db-toolbar", { position: { x: 600, y: 10 } }).catch(() => {});
  const kanbanCards = await page.locator(".db-card").count();
  await page.click(".db-view-tab[data-view-type='table']");
  await page.waitForTimeout(400);
  const tableRows = await page.locator(".db-row").count();
  check(
    "视图筛选独立",
    kanbanCards === 1 && tableRows === 5,
    `kanban=${kanbanCards} table=${tableRows}`,
  );
} catch (e) {
  console.log("ERROR", e.message);
  if (page) await page.screenshot({ path: path.join(shots, "p2a-fail.png") }).catch(() => {});
  results.push({ name: "脚本异常", ok: false });
} finally {
  const passed = results.filter((r) => r.ok).length;
  console.log(`\n${passed}/${results.length} PASS`);
  await browser?.close().catch(() => {});
  try {
    process.kill(-server.pid, "SIGTERM");
  } catch {}
  process.exit(passed === results.length && results.length > 0 ? 0 : 1);
}
