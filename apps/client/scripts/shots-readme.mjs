// README 界面一览重拍：当前 UI（迷谷新名/五叶树标/叶精灵）造真实内容截 6 张。
// 输出 docs/screenshots/{editor,kanban,search,mobile,ai-assist,comments}.png
import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";

const require = createRequire(process.env.PLAYWRIGHT_ANCHOR || "/home/hatch/workspace/verify-lab/anchor.js");
const { chromium } = require("playwright");
const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../../..");
const shots = path.join(root, "docs/screenshots");
const BASE = "http://127.0.0.1:4173";
const MOCK = "http://127.0.0.1:8791";

const server = spawn("npm", ["run", "preview"], { cwd: root, stdio: "ignore", detached: true });
const mock = spawn("node", [path.join(here, "mock-openai.mjs")], { stdio: "ignore", detached: true });
async function waitUrl(url) {
  for (let i = 0; i < 60; i++) {
    try { const r = await fetch(url); if (r.ok) return; } catch {}
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`server not up: ${url}`);
}
const iso = (offsetDays) => {
  const d = new Date();
  d.setDate(d.getDate() + offsetDays);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

let browser;
try {
  await waitUrl(BASE);
  await waitUrl(`${MOCK}/health`);
  browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => console.log("PAGEERROR", e.message));
  const type = async (t) => { await page.keyboard.type(t, { delay: 6 }); };
  const enter = async () => { await page.keyboard.press("Enter"); await page.waitForTimeout(120); };
  const newPage = async (title) => {
    await page.click(".new-page-btn");
    await page.waitForTimeout(500);
    await page.fill(".page-title", title);
    await page.keyboard.press("Enter");
    await page.waitForTimeout(400);
  };

  await page.goto(BASE, { waitUntil: "networkidle" });
  await page.waitForSelector(".empty-state img");

  /* ---- 编辑器页 ---- */
  await page.click("text=新建第一页");
  await page.waitForSelector(".page-title");
  await page.fill(".page-title", "产品思考");
  await enter();
  await type("迷谷的定位一句话：本地完整、服务端完整，同一工作区绑上就能同步。");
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
  await page.waitForTimeout(1200);
  // 页面图标
  await page.mouse.move(700, 150);
  await page.waitForTimeout(300);
  await page.click(".title-controls button >> nth=0").catch(() => {});
  await page.waitForSelector(".icon-picker", { timeout: 3000 }).then(async () => {
    await page.click(".icon-picker .grid button >> nth=2");
  }).catch(() => {});
  await page.waitForTimeout(400);

  /* ---- 搜索页 + 侧栏层次 ---- */
  await newPage("中文搜索方案");
  await type("预分词写入倒排索引，查询走命令面板，二字词组不能丢，拼音输入也要能找到。");
  await page.waitForTimeout(900);
  await newPage("读书笔记");
  await type("本周读完两章，摘录与想法都记在这里。");
  await page.waitForTimeout(700);
  await newPage("旅行计划");
  await type("行程、住宿与待办清单。");
  await page.waitForTimeout(900);

  await page.click(".tree-row:has-text('产品思考')");
  await page.waitForTimeout(800);
  await page.mouse.move(900, 24);
  await page.waitForTimeout(400);
  await page.screenshot({ path: path.join(shots, "editor.png") });
  console.log("editor.png");

  /* ---- 搜索面板 ---- */
  await page.keyboard.press("Control+k");
  await page.waitForTimeout(600);
  await page.keyboard.type("中文搜索", { delay: 40 });
  await page.waitForTimeout(900);
  await page.screenshot({ path: path.join(shots, "search.png") });
  console.log("search.png");
  await page.keyboard.press("Escape");
  await page.waitForTimeout(300);

  /* ---- 看板 ---- */
  const rowByTitle = (t) => page.locator(`.db-row:has-text("${t}")`);
  const addRowNamed = async (title) => {
    await page.click(".db-new-row button");
    await page.waitForSelector(".db-cell-input");
    await page.fill(".db-cell-input", title);
    await page.keyboard.press("Enter");
    await page.waitForTimeout(250);
  };
  const setSelect = async (title, option) => {
    await rowByTitle(title).locator(".db-cell").nth(1).locator(".db-cell-inner").click();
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
    await page.waitForTimeout(200);
  };
  await page.click("[data-testid='nav-new-menu']");
  await page.click(".new-menu button:has-text('新建数据库')");
  await page.waitForSelector("[data-testid='database-view']");
  await page.waitForFunction(
    () => document.querySelector(".page-title")?.value === "未命名数据库",
    null, { timeout: 10000 },
  );
  await page.fill(".page-title", "项目跟踪");
  await page.waitForTimeout(700);
  for (const t of ["官网改版", "移动端适配", "搜索优化", "用户访谈"]) await addRowNamed(t);
  await setSelect("官网改版", "进行中");
  await setSelect("移动端适配", "进行中");
  await setSelect("搜索优化", "已完成");
  await setSelect("用户访谈", "未开始");
  await setDate("官网改版", iso(0));
  await setDate("移动端适配", iso(1));
  await setDate("搜索优化", iso(2));
  await page.click(".db-view-tab[data-view-type='kanban']");
  await page.waitForSelector("[data-testid='kanban-view']");
  await page.mouse.move(900, 24);
  await page.waitForTimeout(500);
  await page.screenshot({ path: path.join(shots, "kanban.png") });
  console.log("kanban.png");

  /* ---- AI 写作（mock 接口） ---- */
  await newPage("AI 写作");
  await type("这是一段需要润色的文字，它写得有点啰嗦而且不够通顺。");
  await page.waitForTimeout(800);
  const para = page.locator(".bn-editor [data-content-type='paragraph']", { hasText: "需要润色的文字" }).first();
  await para.click({ clickCount: 3 });
  await page.waitForSelector("[data-testid='ai-toolbar-btn']", { timeout: 8000 });
  await page.click("[data-testid='ai-toolbar-btn']");
  await page.waitForTimeout(600);
  if (await page.$("[data-testid='ai-goto-settings']")) {
    await page.click("[data-testid='ai-goto-settings']");
    await page.waitForSelector("[data-testid='ai-settings']");
    await page.fill("[data-testid='ai-base-url']", `${MOCK}/v1`);
    await page.fill("[data-testid='ai-api-key']", "sk-mock-test");
    await page.fill("[data-testid='ai-model']", "mock-model");
    await page.waitForTimeout(300);
    await page.click(".settings-modal .share-head .icon-btn");
    await page.waitForTimeout(400);
    await para.click({ clickCount: 3 });
    await page.waitForSelector("[data-testid='ai-toolbar-btn']", { timeout: 8000 });
    await page.click("[data-testid='ai-toolbar-btn']");
    await page.waitForSelector("[data-testid='ai-menu']", { timeout: 5000 });
  }
  await page.click("[data-testid='ai-action-polish']");
  await page.waitForSelector("[data-testid='ai-panel']", { timeout: 5000 });
  // 首次隐私确认后才流式出结果
  if (await page.$("[data-testid='ai-consent-accept']")) {
    await page.click("[data-testid='ai-consent-accept']");
  }
  await page.waitForTimeout(2500);
  await page.screenshot({ path: path.join(shots, "ai-assist.png") });
  console.log("ai-assist.png");
  await page.keyboard.press("Escape");
  await page.waitForTimeout(300);

  /* ---- 评论 ---- */
  await newPage("方案讨论");
  await type("第一块：要讨论的方案细节。");
  await enter();
  await type("第二块：待定的发布时间。");
  await page.waitForTimeout(1000);
  await page.click("[aria-label='评论']");
  await page.waitForSelector(".comments-panel");
  await page.fill("[aria-label='评论作者名']", "诺多");
  await page.fill("[aria-label='新评论内容']", "页面评论：整体方向没问题。");
  await page.click(".comment-composer .primary-btn");
  await page.waitForFunction(() => document.body.innerText.includes("整体方向没问题"));
  await page.click(".comment-reply-btn");
  await page.fill("[aria-label='回复内容']", "补一句：下周再看数据。");
  await page.click(".comment-reply-box .primary-btn");
  await page.waitForFunction(() => document.body.innerText.includes("下周再看数据"));
  const block = page.locator(".bn-block-content", { hasText: "第二块" }).first();
  await block.hover();
  await page.waitForSelector(".block-comment-btn.show", { timeout: 5000 });
  await page.click(".block-comment-btn");
  await page.waitForSelector(".comment-pending");
  await page.fill("[aria-label='新评论内容']", "发布时间建议挪到周四。");
  await page.click(".comment-composer .primary-btn");
  await page.waitForFunction(() => document.body.innerText.includes("挪到周四"));
  await page.mouse.move(700, 24);
  await page.waitForTimeout(600);
  await page.screenshot({ path: path.join(shots, "comments.png") });
  console.log("comments.png");

  /* ---- 移动端主页（叶精灵空状态 + 最近编辑） ---- */
  const mctx = await browser.newContext({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true,
  });
  const mp = await mctx.newPage();
  mp.on("pageerror", (e) => console.log("MOBILE PAGEERROR", e.message));
  await mp.goto(BASE, { waitUntil: "networkidle" });
  await mp.waitForSelector(".empty-state img");
  await mp.click("text=新建第一页");
  await mp.waitForSelector(".page-title");
  await mp.fill(".page-title", "移动端手记");
  await mp.keyboard.press("Enter");
  await mp.waitForTimeout(400);
  await mp.keyboard.type("随手记，回来再整理。");
  await mp.waitForTimeout(900);
  await mp.click(".mobile-nav button:has-text('主页')");
  await mp.waitForSelector(".empty-state img");
  await mp.waitForTimeout(700);
  await mp.screenshot({ path: path.join(shots, "mobile.png") });
  console.log("mobile.png");
} catch (e) {
  console.error("ERROR", e);
  process.exitCode = 1;
} finally {
  await browser?.close();
  try { process.kill(-server.pid, "SIGTERM"); } catch {}
  try { process.kill(-mock.pid, "SIGTERM"); } catch {}
}
