// 侧栏布局验收（2026-12-31 侧栏改造）：真渲染量分区高度/页面树占比，
// 逐个核对原入口可达（顶部图标行/新建菜单/更多菜单/底部工具行），命中检测，
// 桌面 1440x900 + 移动 390x844 抽屉截图。种子：27 页三层树 + 4 收藏（同 seed-dense 密度）。
// 用法：先 npm run build，再 node apps/client/scripts/verify-sidebar.mjs
// 环境：LABEL=before|after（截图名，默认 after）；MEASURE_ONLY=1 只量+截图不断言新结构；
//       SHOTS_DIR 覆盖截图目录（改造前基线在 HEAD 副本里跑时指回本仓 docs）。
import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import path from "node:path";

const require = createRequire(process.env.PLAYWRIGHT_ANCHOR || "/home/hatch/workspace/verify-lab/anchor.js");
const { chromium } = require("playwright");
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const shots = process.env.SHOTS_DIR || path.join(root, "docs/m0-screenshots");
const LABEL = process.env.LABEL || "after";
const MEASURE_ONLY = process.env.MEASURE_ONLY === "1";
const PORT = process.env.PORT || "4173";
const BASE = `http://127.0.0.1:${PORT}`;

const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? " — " + detail : ""}`);
};

const blk = (type, text) => ({
  id: randomUUID(), type, props: {},
  content: [{ type: "text", text, styles: {} }], children: [],
});
const TREE = [
  ["狌狌一期产品规格", "🦉", []],
  ["产品思考", "💡", [
    ["竞品观察", null, [["Notion 拆解", null, []], ["思源笔记拆解", null, []]]],
    ["定价策略", null, []],
    ["用户访谈记录（第十二位受访者的完整记录与逐字稿整理）", null, []],
  ]],
  ["读书笔记", "📚", [["《山海经》摘录", null, []], ["《设计心理学》", null, []]]],
  ["项目管理", "🎯", [
    ["M0 骨架", null, []],
    ["M1 规划", null, [["搜索方案", null, []], ["双链方案", null, []]]],
    ["发布检查清单", null, []],
  ]],
  ["个人主页", "🏠", []], ["周报模板", "📅", []],
  ["旅行计划", "🧭", [["京都五日行程", null, []], ["行李清单", null, []]]],
  ["菜谱收藏", "🍵", []],
  ["一个非常非常长的页面标题用来验证侧栏截断省略号是否正常工作不会撑破布局", "✏️", []],
  ["会议纪要", null, []], ["灵感收集箱", "🌱", []], ["财务记录", null, []], ["健康档案", null, []],
];
const FAVORITES = ["狌狌一期产品规格", "产品思考", "读书笔记", "个人主页"];
function buildSeed() {
  const pages = [], docs = [], now = Date.now();
  let tick = 0;
  const add = (title, icon, children, parentId, sortOrder) => {
    const id = randomUUID(); tick += 1;
    pages.push({ id, workspaceId: "__WS__", parentId, title, icon, sortOrder,
      createdAt: now - (100 - tick) * 86400000, updatedAt: now - tick * 3600000, deletedAt: null });
    docs.push({ pageId: id, content: [blk("paragraph", `「${title}」的正文占位。`)],
      yjsState: null, updatedAt: now - tick * 3600000 });
    children.forEach(([ct, ci, cc], i) => add(ct, ci, cc, id, i));
  };
  TREE.forEach(([t, i, c], idx) => add(t, i, c, null, idx));
  return { pages, docs, favIds: pages.filter((p) => FAVORITES.includes(p.title)).map((p) => p.id) };
}

const server = spawn("npx", ["vite", "preview", "--port", PORT, "--strictPort"],
  { cwd: path.join(root, "apps/client"), stdio: "ignore", detached: true });
async function waitServer() {
  for (let i = 0; i < 60; i++) {
    try { const r = await fetch(BASE); if (r.ok) return; } catch {}
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error("preview server not up");
}

/* 量侧栏各区：rect 高 + 页面树占比；section 取收藏区外的「页面」分组标 */
async function measure(page, tag) {
  const m = await page.evaluate(() => {
    const h = (sel) => {
      const el = document.querySelector(sel);
      return el ? Math.round(el.getBoundingClientRect().height) : 0;
    };
    const sidebar = document.querySelector(".sidebar");
    const section = [...document.querySelectorAll(".sidebar > .sidebar-section")]
      .map((el) => Math.round(el.getBoundingClientRect().height));
    const tree = document.querySelector(".page-tree");
    return {
      sidebarH: Math.round(sidebar.getBoundingClientRect().height),
      sidebarW: Math.round(sidebar.getBoundingClientRect().width),
      head: h(".workspace-head"), nav: h(".sidebar-nav"),
      fav: h(".fav-section"), section: section[0] ?? 0,
      tree: h(".page-tree"), foot: h(".sidebar-foot"),
      treeRowsVisible: tree
        ? Math.floor(tree.clientHeight / (document.querySelector(".page-tree .tree-row")?.getBoundingClientRect().height || 30))
        : 0,
      overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
    };
  });
  m.treeShare = +(m.tree / m.sidebarH * 100).toFixed(1);
  console.log(`MEASURE ${tag}:`, JSON.stringify(m));
  return m;
}

/* 命中检测：元素中心点 elementFromPoint 必须是它自己或其后代 */
async function hitTest(page, selector, name) {
  const ok = await page.evaluate((sel) => {
    const el = document.querySelector(sel);
    if (!el) return false;
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) return false;
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return !!hit && (hit === el || el.contains(hit));
  }, selector);
  check(`命中检测 ${name}`, ok, selector);
  return ok;
}

let browser;
try {
  await waitServer();
  browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => console.log("PAGEERROR", e.message));
  await page.goto(BASE, { waitUntil: "load" });
  await page.waitForSelector(".empty-state img");
  const seed = buildSeed();
  await page.evaluate(async (seed) => {
    const db = await new Promise((res, rej) => {
      const req = indexedDB.open("xingxing");
      req.onsuccess = () => res(req.result); req.onerror = () => rej(req.error);
    });
    const ws = await new Promise((res, rej) => {
      const req = db.transaction("workspaces").objectStore("workspaces").getAll();
      req.onsuccess = () => res(req.result[0]); req.onerror = () => rej(req.error);
    });
    await new Promise((res, rej) => {
      const tx = db.transaction(["pages", "docs"], "readwrite");
      for (const p of seed.pages) tx.objectStore("pages").put({ ...p, workspaceId: ws.id });
      for (const d of seed.docs) tx.objectStore("docs").put(d);
      tx.oncomplete = res; tx.onerror = () => rej(tx.error);
    });
    localStorage.setItem("xx-favorites", JSON.stringify(seed.favIds));
  }, seed);
  await page.reload({ waitUntil: "load" });
  await page.waitForSelector(".page-title");
  await page.waitForTimeout(800);
  // 展开全部三层，树进入真实密度
  for (let i = 0; i < 6; i++) {
    const n = await page.evaluate(() => {
      const btns = [...document.querySelectorAll(".tree-chevron:not(.open)")];
      btns.forEach((b) => b.click()); return btns.length;
    });
    if (!n) break;
    await page.waitForTimeout(250);
  }
  await page.mouse.move(900, 24);
  await page.waitForTimeout(300);

  const desk = await measure(page, `desktop-1440x900-${LABEL}`);
  await page.screenshot({ path: path.join(shots, `42-sidebar-${LABEL}-1440.png`) });
  check("桌面无横向溢出", !desk.overflow);

  if (!MEASURE_ONLY) {
    check("桌面页面树占比 ≥55%（含4收藏）", desk.treeShare >= 55, `${desk.tree}/${desk.sidebarH}=${desk.treeShare}%`);

    /* 顶部：搜索/主页两行 + 图标行（速记/剪藏/收件箱/日记/AI问答） */
    for (const [sel, name] of [
      [".sidebar-nav button[aria-label='搜索']", "搜索"],
      [".sidebar-nav button[aria-label='主页']", "主页"],
      ["button[aria-label='快速记录']", "速记"],
      ["button[aria-label='剪藏网页']", "剪藏"],
      ["button[aria-label='收件箱']", "收件箱"],
      ["button[aria-label='日记']", "日记"],
      ["button[aria-label='AI 问答']", "AI问答"],
      [".new-page-btn", "新建页面（分体主钮）"],
      ["[data-testid='nav-new-menu']", "新建菜单钮"],
      [".sidebar-foot button[aria-label='回收站']", "回收站"],
      [".sidebar-foot button[aria-label='设置']", "设置"],
      ["[data-testid='nav-foot-more']", "更多"],
      [".workspace-main", "工作区头（连接/状态）"],
    ]) await hitTest(page, sel, name);

    /* 功能可达逐个点：搜索面板 */
    await page.click(".sidebar-nav button[aria-label='搜索']");
    await page.waitForSelector(".palette");
    await page.keyboard.press("Escape");
    await page.waitForTimeout(200);
    /* 快捷键不变：⌘K / ⌘⌥N */
    await page.keyboard.press("Control+k");
    await page.waitForSelector(".palette");
    check("快捷键 Ctrl+K 搜索", true);
    await page.keyboard.press("Escape"); await page.waitForTimeout(200);
    await page.keyboard.press("Control+Alt+n");
    await page.waitForSelector(".quick-modal");
    check("快捷键 Ctrl+Alt+N 速记", true);
    await page.keyboard.press("Escape"); await page.waitForTimeout(200);

    /* 图标行逐个打开 */
    await page.click("button[aria-label='快速记录']");
    await page.waitForSelector(".quick-modal");
    await page.keyboard.press("Escape"); await page.waitForTimeout(200);
    await page.click("button[aria-label='剪藏网页']");
    await page.waitForSelector(".clip-modal");
    await page.keyboard.press("Escape"); await page.waitForTimeout(200);
    await page.click("button[aria-label='日记']");
    await page.waitForSelector(".diary-modal");
    await page.keyboard.press("Escape"); await page.waitForTimeout(200);
    await page.click("button[aria-label='AI 问答']");
    await page.waitForFunction(() => document.body.innerText.includes("AI 问答") &&
      !!document.querySelector("[aria-label='关闭 AI 问答']"));
    await page.click("[aria-label='关闭 AI 问答']"); await page.waitForTimeout(200);
    check("图标行 速记/剪藏/日记/AI问答 逐个可达", true);
    await page.click("button[aria-label='收件箱']");
    await page.waitForTimeout(600);
    const inboxTitle = await page.inputValue(".page-title").catch(() => "");
    check("收件箱可达", inboxTitle === "收件箱", inboxTitle);

    /* 新建菜单：页面/数据库/白板/技能页/模板 */
    await page.click("[data-testid='nav-new-menu']");
    await page.waitForSelector(".new-menu");
    const newItems = await page.$$eval(".new-menu button", (els) => els.map((e) => e.textContent.trim()));
    check("新建菜单含 页面/数据库/白板/技能页/模板",
      ["新建页面", "新建数据库", "新建白板", "新建技能页", "从模板新建"]
        .every((t) => newItems.some((m) => m.includes(t))), newItems.join("/"));
    await page.screenshot({ path: path.join(shots, "43-sidebar-new-menu-1440.png") });
    await page.click(".new-menu button:has-text('从模板新建')");
    await page.waitForSelector(".templates-modal");
    await page.keyboard.press("Escape"); await page.waitForTimeout(200);
    await page.click("[data-testid='nav-new-menu']");
    await page.click(".new-menu button:has-text('新建数据库')");
    await page.waitForSelector("[data-testid='database-view']");
    check("新建菜单→数据库可达", true);
    await page.click("[data-testid='nav-new-menu']");
    await page.click("[data-testid='nav-new-whiteboard']");
    await page.waitForTimeout(700);
    check("新建菜单→白板可达", (await page.inputValue(".page-title").catch(() => "")) === "未命名白板");
    await page.click("[data-testid='nav-new-menu']");
    await page.click(".new-menu button:has-text('新建技能页')");
    await page.waitForTimeout(700);
    check("新建菜单→技能页可达", (await page.inputValue(".page-title").catch(() => "")) === "未命名技能");

    /* 更多菜单：连接/导入/导入PDF/导出/主题 */
    await page.click("[data-testid='nav-foot-more']");
    await page.waitForSelector(".foot-more-menu");
    const moreItems = await page.$$eval(".foot-more-menu button", (els) => els.map((e) => e.textContent.trim()));
    check("更多菜单含 连接/导入/导入PDF/导出/主题",
      ["连接 / 绑定服务端", "导入", "导入 PDF", "导出工作区", "主题"]
        .every((t) => moreItems.some((m) => m.includes(t))), moreItems.join("/"));
    await page.screenshot({ path: path.join(shots, "44-sidebar-more-menu-1440.png") });
    await page.click(".foot-more-menu button:text-is('导入')");
    await page.waitForSelector(".import-modal");
    await page.keyboard.press("Escape"); await page.waitForTimeout(200);
    await page.click("[data-testid='nav-foot-more']");
    await page.click(".foot-more-menu button[aria-label='切换主题']");
    await page.waitForSelector(".theme-pop");
    await page.keyboard.press("Escape"); await page.waitForTimeout(200);
    await page.click("[data-testid='nav-foot-more']");
    await page.click(".foot-more-menu button:has-text('连接 / 绑定服务端')");
    await page.waitForTimeout(600);
    check("更多→连接可达", await page.evaluate(() =>
      /绑定|连接服务端|服务器/.test(document.body.innerText) &&
      !!document.querySelector(".modal, .connect-modal, .sheet, .panel")));
    await page.keyboard.press("Escape"); await page.waitForTimeout(300);

    /* 底部工具行：回收站/设置；工作区头状态行 */
    await page.click(".sidebar-foot button[aria-label='回收站']");
    await page.waitForFunction(() => document.body.innerText.includes("回收站是空的") ||
      document.querySelector(".modal h3")?.textContent === "回收站");
    await page.keyboard.press("Escape"); await page.waitForTimeout(200);
    await page.click(".sidebar-foot .foot-row:has-text('设置')");
    await page.waitForTimeout(600);
    check("设置可达", await page.evaluate(() => !!document.querySelector(".settings-modal, .settings-panel, .modal")));
    await page.keyboard.press("Escape"); await page.waitForTimeout(300);
    const syncText = await page.textContent(".sync-bar").catch(() => "");
    check("状态行在工作区头（本地工作区）", (syncText ?? "").includes("本地工作区"), syncText ?? "");

    /* 收藏折叠：折起后页面树变高，展开恢复 */
    const treeBefore = (await measure(page, "fav-expanded")).tree;
    await page.click("[data-testid='fav-toggle']");
    await page.waitForTimeout(300);
    const treeCollapsed = (await measure(page, "fav-collapsed")).tree;
    check("收藏可折叠且页面树增高", treeCollapsed > treeBefore + 60, `${treeBefore}->${treeCollapsed}`);
    await page.click("[data-testid='fav-toggle']");
    await page.waitForTimeout(300);

    /* 主页 + 新建主钮 */
    await page.click(".sidebar-nav .nav-row:has-text('主页')");
    await page.waitForTimeout(500);
    check("主页可达", await page.evaluate(() => !document.querySelector(".page-title") ||
      document.body.innerText.includes("最近")));
    await page.click(".new-page-btn");
    await page.waitForSelector(".page-title");
    check("新建主钮一键建页", true);
  }

  /* 移动 390x844：抽屉 */
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload({ waitUntil: "load" });
  await page.waitForTimeout(900);
  await page.click(".topbar button[aria-label='切换侧栏']");
  await page.waitForTimeout(500);
  const mob = await measure(page, `mobile-390x844-${LABEL}`);
  await page.screenshot({ path: path.join(shots, `42-sidebar-${LABEL}-390.png`) });
  check("移动无横向溢出", !mob.overflow);
  if (!MEASURE_ONLY) {
    check("移动抽屉页面树占比 ≥55%", mob.treeShare >= 55, `${mob.tree}/${mob.sidebarH}=${mob.treeShare}%`);
    for (const [sel, name] of [
      ["button[aria-label='快速记录']", "移动速记"],
      ["button[aria-label='收件箱']", "移动收件箱"],
      ["[data-testid='nav-new-menu']", "移动新建菜单钮"],
      ["[data-testid='nav-foot-more']", "移动更多"],
      [".sidebar-foot button[aria-label='回收站']", "移动回收站"],
    ]) await hitTest(page, sel, name);
    await page.click("[data-testid='nav-new-menu']");
    await page.waitForSelector(".new-menu");
    const menuBox = await page.$eval(".new-menu", (e) => {
      const r = e.getBoundingClientRect();
      return { left: r.left, right: r.right, top: r.top, bottom: r.bottom };
    });
    check("移动新建菜单在视口内", menuBox.left >= 0 && menuBox.right <= 390 &&
      menuBox.top >= 0 && menuBox.bottom <= 844, JSON.stringify(menuBox));
    await page.screenshot({ path: path.join(shots, "43-sidebar-new-menu-390.png") });
    await page.keyboard.press("Escape"); await page.waitForTimeout(200);
    await page.click("[data-testid='nav-foot-more']");
    await page.waitForSelector(".foot-more-menu");
    const moreBox = await page.$eval(".foot-more-menu", (e) => {
      const r = e.getBoundingClientRect();
      return { left: r.left, right: r.right, top: r.top, bottom: r.bottom };
    });
    check("移动更多菜单在视口内", moreBox.left >= 0 && moreBox.right <= 390 &&
      moreBox.top >= 0 && moreBox.bottom <= 844, JSON.stringify(moreBox));
    await page.keyboard.press("Escape");
  }
} finally {
  if (browser) await browser.close();
  try { process.kill(-server.pid); } catch {}
}
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} PASS (${LABEL}${MEASURE_ONLY ? ", measure-only" : ""})`);
process.exit(failed.length ? 1 : 0);
