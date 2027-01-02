// M1a 验收：双链 [[/@ 插入/跳转/改名同步/删除变灰、反链出现与消失、
// 封面（内置库）+ 属性行标签。用法：先 npm run build，再 node 本脚本。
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

  const newPage = async (title) => {
    await page.click(".new-page-btn");
    await page.waitForSelector(".page-title");
    await page.waitForTimeout(700); // 等新页挂载完再填标题，防填进旧页输入框
    for (let i = 0; i < 5; i++) {
      await page.fill(".page-title", title);
      await page.waitForTimeout(250);
      if ((await page.inputValue(".page-title")) === title) break;
    }
    await page.keyboard.press("Enter");
    // 等新页真正挂载（标题值+树行+编辑器空），避免打在旧页编辑器上（CI 慢机竞态）
    await page.waitForFunction(
      (t) => document.querySelector(".page-title")?.value === t,
      title,
      { timeout: 10000 },
    );
    await page.waitForTimeout(900);
  };
  // [[ 触发偶有竞态（BlockNote suggestion 检测），没弹出就删掉重打
  const openLinkMenu = async () => {
    // 先点进正文末尾确保焦点在编辑器（CI/慢机下 Enter 后焦点偶有未落正文）
    await page.locator(".bn-editor [data-content-type='paragraph']").last().click();
    await page.keyboard.press("End");
    await page.waitForTimeout(250);
    for (let i = 0; i < 8; i++) {
      await page.keyboard.type("[[", { delay: 140 });
      try {
        await page.waitForSelector(".bn-suggestion-menu-item", { timeout: 5000 });
        await page.waitForTimeout(300);
        return;
      } catch {
        await page.keyboard.press("Backspace");
        await page.keyboard.press("Backspace");
        await page.waitForTimeout(300);
      }
    }
    throw new Error("[[ 菜单始终未弹出");
  };
  const selectInTree = async (title) => {
    await page.click(`.tree-row:has-text("${title}")`);
    // 等文档真切换完成，避免后续删除/编辑打在旧页上
    await page.waitForFunction(
      (t) => document.querySelector(".page-title")?.value === t,
      title,
      { timeout: 8000 },
    );
    await page.waitForTimeout(300);
  };

  // 目标页 + 图标 + 封面 + 标签（16 截图素材）
  await page.click("text=新建第一页");
  await page.waitForSelector(".page-title");
  await page.fill(".page-title", "产品思考");
  await page.keyboard.press("Enter");
  await page.waitForTimeout(350);
  await page.keyboard.type("迷谷的定位：本地优先，数据在自己手里。");
  await page.mouse.move(700, 220);
  await page.waitForSelector(".title-controls button:has-text('添加图标')", { state: "visible", timeout: 8000 });
  await page.click(".title-controls button:has-text('添加图标')");
  await page.waitForSelector(".icon-picker");
  await page.click(".icon-picker button[aria-label='图标 💡']");
  await page.waitForTimeout(300);
  await page.mouse.move(700, 220);
  await page.waitForSelector(".title-controls button:has-text('添加封面')", { state: "visible", timeout: 8000 });
  await page.click(".title-controls button:has-text('添加封面')");
  await page.waitForSelector(".cover-pop");
  await page.click(".cover-swatch[aria-label='封面 朱砂']");
  await page.waitForTimeout(400);
  check("内置封面应用", (await page.locator(".page-cover").count()) === 1);
  for (const tag of ["产品", "长期主义"]) {
    await page.fill(".tag-input", tag);
    await page.keyboard.press("Enter");
    await page.waitForTimeout(200);
  }
  const chips = await page.locator(".tag-chip").allTextContents();
  check("标签添加", chips.length === 2, chips.join("/"));
  await page.mouse.move(1200, 700);
  await page.waitForTimeout(400);
  await page.screenshot({ path: path.join(shots, "16-cover-props-1440.png") });

  // 来源页：[[ 插入双链
  await newPage("竞品观察");
  await page.keyboard.type("定位依据见 ");
  await openLinkMenu();
  const menuText = await page.evaluate(() => document.body.innerText);
  check("[[ 弹出页面选择", menuText.includes("链接到页面") && menuText.includes("产品思考"));
  // 菜单排序不稳定（CI 上首项可能是当前页），点选目标项而非回车选首项
  await page.click(".bn-suggestion-menu-item:has-text('产品思考')");
  await page.waitForTimeout(500);
  const linkText = await page.locator(".page-link").first().textContent();
  check("双链插入显示图标+标题", (linkText ?? "").includes("产品思考"), linkText ?? "");
  await page.keyboard.type("，以及 ");
  for (let i = 0; i < 6; i++) {
    await page.keyboard.type("@", { delay: 140 });
    try {
      await page.waitForSelector(".bn-suggestion-menu-item", { timeout: 4000 });
      break;
    } catch {
      await page.keyboard.press("Backspace");
      await page.waitForTimeout(300);
      if (i === 5) throw new Error("@ 菜单始终未弹出");
    }
  }
  await page.waitForTimeout(300);
  const atMenu = await page.evaluate(() => document.body.innerText);
  check("@ 弹出页面选择", atMenu.includes("链接到页面"));
  await page.keyboard.press("Escape");
  await page.keyboard.press("Backspace");
  await page.keyboard.type("后续再展开。");
  await page.waitForTimeout(1600); // 自动保存落盘

  // 点击双链跳转
  await page.click(".page-link");
  await page.waitForTimeout(600);
  const titleNow = await page.inputValue(".page-title");
  check("点击双链跳转目标页", titleNow === "产品思考", titleNow);

  // 反链面板真数据 + 15 截图
  await page.click(".rail button[aria-label='反向链接']");
  await page.waitForSelector(".backlink-item", { timeout: 10000 }).catch(() => {});
  await page.waitForTimeout(500);
  const bl = await page.locator(".backlink-item").allTextContents();
  check("反链出现来源页+上下文", bl.length === 1 && bl[0].includes("竞品观察") && bl[0].includes("定位依据见"), bl.join(" | "));
  await page.screenshot({ path: path.join(shots, "15-backlinks-1440.png") });

  // 改名同步：目标改名后来源页链接显示新标题
  await page.fill(".page-title", "产品思考 v2");
  await page.waitForTimeout(1800);
  await selectInTree("竞品观察");
  const renamed = await page.locator(".page-link").first().textContent();
  check("改名后链接同步", (renamed ?? "").includes("产品思考 v2"), renamed ?? "");

  // 反链消失：删来源页后目标页反链为空
  await page.click(".topbar-actions button[aria-label='更多操作']");
  await page.waitForTimeout(300);
  await page.click(".context-menu button:has-text('删除页面')");
  await page.waitForSelector(".modal");
  await page.click(".danger-btn");
  await page.waitForTimeout(700);
  await selectInTree("产品思考 v2");
  await page.click(".rail button[aria-label='反向链接']");
  await page.waitForSelector(".backlink-item", { timeout: 10000 }).catch(() => {});
  await page.waitForTimeout(500);
  check("删来源后反链消失", (await page.locator(".backlink-item").count()) === 0);

  // 删除变灰：新来源链到目标，删目标后链接变灰
  await newPage("读书笔记");
  await page.keyboard.type("参考 ");
  await openLinkMenu();
  await page.waitForSelector(".bn-suggestion-menu-item:has-text('产品思考')", { timeout: 10000 });
  await page.waitForTimeout(400);
  await page.click(".bn-suggestion-menu-item:has-text('产品思考')");
  await page.waitForTimeout(500);
  await page.waitForTimeout(1300);
  await selectInTree("产品思考 v2");
  await page.click(".topbar-actions button[aria-label='更多操作']");
  await page.waitForTimeout(300);
  await page.click(".context-menu button:has-text('删除页面')");
  await page.waitForSelector(".modal");
  await page.click(".danger-btn");
  await page.waitForTimeout(700);
  await selectInTree("读书笔记");
  const dead = await page.locator(".page-link.dead").first().textContent().catch(() => null);
  check("删目标后链接变灰已删除", (dead ?? "").includes("已删除页面"), dead ?? "无 dead 链接");

  // 刷新持久化：封面/标签/双链都在（恢复目标页后查元数据）
  const meta = await page.evaluate(async () => {
    const storage = window.__xxStorage;
    const ws = await storage.getWorkspace();
    const pages = await storage.listPages(ws.id);
    const target = pages.find((p) => p.title === "产品思考 v2");
    return target
      ? { cover: target.cover, tags: target.tags, deleted: target.deletedAt !== null }
      : null;
  });
  check("封面/标签落库", meta?.cover === "preset:cinnabar" && meta?.tags?.length === 2, JSON.stringify(meta));
} catch (e) {
  console.error("ERROR", e);
  try {
    console.log("BODY:", (await page.evaluate(() => document.body.innerText)).slice(0, 1200));
    await page.screenshot({ path: "/tmp/m1a-debug.png" });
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
