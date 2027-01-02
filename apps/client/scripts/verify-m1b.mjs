// M1b 验收：数据库表格视图——建库/加行/各属性类型编辑/筛选/排序/分组/
// 打开行页/删列/搜索行标题。用法：先 npm run build，再 node 本脚本。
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

  /* 建库 */
  await page.click("[data-testid='nav-new-menu']");
  await page.click(".new-menu button:has-text('新建数据库')");
  await page.waitForSelector("[data-testid='database-view']");
  await page.fill(".page-title", "项目跟踪");
  await page.waitForTimeout(700);
  check("建数据库页", (await page.locator(".db-view-tab").first().innerText()).includes("表格"));

  /* 加行并命名 */
  const titles = ["官网改版", "移动端适配", "搜索优化", "数据导出", "用户访谈"];
  for (const title of titles) {
    await page.click(".db-new-row button");
    await page.waitForSelector(".db-cell-input");
    await page.fill(".db-cell-input", title);
    await page.keyboard.press("Enter");
    await page.waitForTimeout(250);
  }
  check("加行 5", (await page.locator(".db-row").count()) === 5);
  check(
    "行页不进侧栏树",
    (await page.locator(".tree-row:has-text('官网改版')").count()) === 0,
  );

  const rowByTitle = (t) => page.locator(`.db-row:has-text("${t}")`);
  /* 单选：状态 */
  const setSelect = async (title, option) => {
    await rowByTitle(title).locator(".db-cell").nth(1).locator(".db-cell-inner").click();
    await page.waitForSelector(".db-option-editor");
    await page.click(`.db-option-main[aria-label="选项 ${option}"]`);
    await page.waitForTimeout(250);
  };
  await setSelect("官网改版", "进行中");
  await setSelect("移动端适配", "进行中");
  await setSelect("搜索优化", "已完成");
  await setSelect("数据导出", "未开始");
  await setSelect("用户访谈", "已完成");
  check(
    "单选 chip 落格",
    (await rowByTitle("官网改版").locator(".db-chip").innerText()) === "进行中",
  );

  /* 日期 */
  await rowByTitle("官网改版").locator(".db-cell").nth(2).locator(".db-cell-inner").click();
  await page.waitForSelector(".db-date-editor input");
  await page.fill(".db-date-editor input", "2027-01-15");
  await page.waitForTimeout(300);
  check(
    "日期落格",
    (await rowByTitle("官网改版").innerText()).includes("2027年1月15日"),
  );

  /* 加列：数字/多选/复选框/链接/文本 */
  const addColumn = async (typeName, rename) => {
    await page.click("button[aria-label='添加列']");
    await page.waitForSelector(".db-menu");
    await page.click(`.db-menu button:has-text("${typeName}")`);
    await page.waitForSelector(".db-th .db-cell-input");
    await page.fill(".db-th .db-cell-input", rename);
    await page.keyboard.press("Enter");
    await page.waitForTimeout(300);
  };
  await addColumn("数字", "工时");
  await addColumn("多选", "标签");
  await addColumn("复选框", "重要");
  await addColumn("链接", "地址");
  await addColumn("文本", "备注");
  check("加列 5 种类型", (await page.locator('.db-th').count()) === 9); // 名称+状态+日期+5+加列钮

  /* 数字编辑（.db-cell 列序：名称0 状态1 日期2 工时3 标签4 重要5 地址6 备注7） */
  const setNumber = async (title, value) => {
    await rowByTitle(title).locator(".db-cell").nth(3).locator(".db-cell-inner").click();
    await page.waitForSelector(".db-cell-input");
    await page.fill(".db-cell-input", String(value));
    await page.keyboard.press("Enter");
    await page.waitForTimeout(200);
  };
  await setNumber("官网改版", 8);
  await setNumber("移动端适配", 12);
  await setNumber("搜索优化", 3);

  /* 多选：创建选项并勾选 */
  await rowByTitle("官网改版").locator(".db-cell").nth(4).locator(".db-cell-inner").click();
  await page.waitForSelector(".db-option-editor");
  await page.fill(".db-option-create input", "紧急");
  await page.keyboard.press("Enter");
  await page.waitForTimeout(300);
  await page.click(".db-toolbar"); // 关浮层
  check(
    "多选创建并落格",
    (await rowByTitle("官网改版").locator(".db-chips .db-chip").innerText()) === "紧急",
  );

  /* 复选框 + 链接 + 文本 */
  await rowByTitle("移动端适配").locator(".db-cell").nth(5).locator(".db-checkbox").click();
  await page.waitForTimeout(200);
  check(
    "复选框勾选",
    (await rowByTitle("移动端适配").locator(".db-cell").nth(5).locator(".db-checkbox.checked").count()) === 1,
  );
  await rowByTitle("搜索优化").locator(".db-cell").nth(6).locator(".db-cell-inner").click();
  await page.waitForSelector(".db-cell-input");
  await page.fill(".db-cell-input", "https://example.com/search");
  await page.keyboard.press("Enter");
  await page.waitForTimeout(200);
  check(
    "链接落格",
    (await rowByTitle("搜索优化").innerText()).includes("example.com/search"),
  );
  await rowByTitle("数据导出").locator(".db-cell").nth(7).locator(".db-cell-inner").click();
  await page.waitForSelector(".db-cell-input");
  await page.fill(".db-cell-input", "等服务端接口");
  await page.keyboard.press("Enter");
  await page.waitForTimeout(300);

  await page.mouse.move(700, 300);
  await page.evaluate(() => {
    document.querySelector(".db-table-scroll").scrollLeft = 0;
    document.querySelector(".editor-scroll").scrollTop = 0;
  });
  await page.waitForTimeout(400);
  await page.screenshot({ path: path.join(shots, "17-database-1440.png") });

  /* 筛选：状态 = 进行中 */
  await page.click(".db-tool-btn[aria-label='筛选']");
  await page.waitForSelector(".db-panel");
  await page.click(".db-panel-add");
  await page.waitForSelector(".db-filter-row");
  const filterRow = page.locator(".db-filter-row").first();
  await filterRow.locator("select[aria-label='筛选列']").selectOption({ label: "状态" });
  await page.waitForTimeout(200);
  const optionValue = await filterRow
    .locator("select[aria-label='筛选值'] option", { hasText: "进行中" })
    .getAttribute("value");
  await filterRow.locator("select[aria-label='筛选值']").selectOption(optionValue);
  await page.waitForTimeout(400);
  check("筛选状态=进行中剩 2 行", (await page.locator(".db-row").count()) === 2);
  await page.click(".db-toolbar");
  await page.click(".db-active-chip button[aria-label='移除筛选']");
  await page.waitForTimeout(300);
  check("移除筛选恢复 5 行", (await page.locator(".db-row").count()) === 5);

  /* 排序：工时降序（列头菜单） */
  await page.click("button[aria-label='工时列菜单']");
  await page.waitForSelector(".db-menu");
  await page.click(".db-menu button:has-text('降序排序')");
  await page.waitForTimeout(400);
  const firstTitle = await page.locator(".db-row").first().locator(".db-title-text").innerText();
  check("工时降序首行 12h", firstTitle === "移动端适配", firstTitle);
  await page.click(".db-active-chip button[aria-label='移除排序']");
  await page.waitForTimeout(300);

  /* 分组：按状态 */
  await page.click(".db-tool-btn[aria-label='分组']");
  await page.waitForSelector(".db-menu");
  await page.click(".db-menu button:has-text('状态')");
  await page.waitForTimeout(400);
  check("分组组头 3 组", (await page.locator(".db-group-row").count()) === 3);
  await page.mouse.move(700, 300);
  await page.evaluate(() => {
    document.querySelector(".db-table-scroll").scrollLeft = 0;
    document.querySelector(".editor-scroll").scrollTop = 0;
  });
  await page.waitForTimeout(300);
  await page.screenshot({ path: path.join(shots, "18-database-group-1440.png") });
  await page.click(".db-active-chip button[aria-label='取消分组']");
  await page.waitForTimeout(300);

  /* 打开行页 → 面包屑回库 */
  await rowByTitle("官网改版").hover();
  await rowByTitle("官网改版").locator(".db-open-btn").click();
  await page.waitForFunction(
    () => document.querySelector(".page-title")?.value === "官网改版",
    null,
    { timeout: 8000 },
  );
  const crumbs = await page.locator(".crumbs").innerText();
  check("打开行页+面包屑含数据库", crumbs.includes("项目跟踪"), crumbs.replace(/\n/g, " / "));
  await page.click(".crumbs button.crumb:has-text('项目跟踪')");
  await page.waitForSelector("[data-testid='database-view']");
  await page.waitForTimeout(400);

  /* 删列：备注 */
  await page.click("button[aria-label='备注列菜单']");
  await page.waitForSelector(".db-menu");
  await page.click(".db-menu button:has-text('删除列')");
  await page.waitForTimeout(400);
  check("删列后列数", (await page.locator('.db-th').count()) === 8);

  /* 搜索行标题 */
  await page.keyboard.press("Control+k");
  await page.waitForSelector(".palette input, .search-palette input", { timeout: 5000 }).catch(() => null);
  const paletteInput = page.locator("input[placeholder*='搜索']").first();
  await paletteInput.fill("官网改版");
  await page.waitForTimeout(800);
  const paletteText = await page.evaluate(() => document.body.innerText);
  check("命令面板搜到行标题", paletteText.includes("官网改版"));
  await page.keyboard.press("Escape");

  /* 落库核对 */
  const stored = await page.evaluate(async () => {
    const storage = window.__mgStorage;
    const ws = await storage.getWorkspace();
    const pages = await storage.listPages(ws.id);
    const db = pages.find((p) => p.kind === "database");
    const data = db ? await storage.getDatabase(db.id) : null;
    return {
      dbTitle: db?.title,
      rows: data?.rows.length,
      props: data?.def.properties.map((p) => `${p.name}:${p.type}`),
      rowKinds: pages.filter((p) => p.kind === "row").length,
    };
  });
  check(
    "定义+行落库",
    stored.dbTitle === "项目跟踪" && stored.rows === 5 && stored.rowKinds === 5,
    JSON.stringify(stored),
  );
} catch (e) {
  console.error("ERROR", e);
  try {
    console.log("BODY:", (await page.evaluate(() => document.body.innerText)).slice(0, 1500));
    await page.screenshot({ path: "/tmp/m1b-debug.png" });
  } catch {}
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
