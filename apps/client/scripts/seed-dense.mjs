// 真实密度验证：往 IndexedDB 灌 27 个页面（三层嵌套/长标题/收藏区），
// 主页含表格/代码块/引用/待办/图片/长正文，截 11 长页面树 + 12 满屏页，
// 并断言：树可滚动、长标题截断、收藏区渲染、大纲当前标题随滚动切换、
// 中间带 600px 编辑列居中。只服务截图验收，不进生产代码路径。
// 用法：先 npm run build，再 node apps/client/scripts/seed-dense.mjs
import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import path from "node:path";

const require = createRequire(process.env.PLAYWRIGHT_ANCHOR || "/home/hatch/workspace/verify-lab/anchor.js");
const { chromium } = require("playwright");
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const shots = path.join(root, "docs/m0-screenshots");
const BASE = "http://127.0.0.1:4173";

const t = (text, styles = {}) => [{ type: "text", text, styles }];
const blk = (type, content, props = {}, children = []) => ({
  id: randomUUID(),
  type,
  props,
  content,
  children,
});
const cell = (text, styles = {}) => t(text, styles);

const denseDoc = [
  blk("paragraph", t("这一页用来验证真实密度下的块质感：表格、代码、待办、引用、图片与长正文同屏时，排版不能崩、层次不能糊。")),
  blk("heading", t("功能矩阵"), { level: 2 }),
  blk("table", {
    type: "tableContent",
    columnWidths: [168, 168, 168, 168],
    headerRows: 1,
    rows: [
      { cells: [cell("能力", { bold: true }), cell("一期", { bold: true }), cell("二期", { bold: true }), cell("说明", { bold: true })] },
      { cells: [cell("块编辑"), cell("完整"), cell("多列布局"), cell("斜杠菜单中文")] },
      { cells: [cell("中文搜索"), cell("预分词+拼音"), cell("语义搜索"), cell("本地 FTS5")] },
      { cells: [cell("多端同步"), cell("绑服务端开启"), cell("实时协作"), cell("Yjs CRDT")] },
      { cells: [cell("AI 与 MCP"), cell("写作辅助+MCP 服务端"), cell("知识库问答"), cell("BYOK，不锁档位")] },
    ],
  }),
  blk("heading", t("存储接口示例"), { level: 2 }),
  blk("codeBlock", t("interface Storage {\n  listPages(workspaceId: string): Promise<PageMeta[]>;\n  savePageDoc(doc: PageDoc): Promise<void>;\n  // 单机与联机同一接口，绑服务端不迁移数据\n}"), { language: "typescript" }),
  blk("heading", t("一期验收清单"), { level: 2 }),
  blk("checkListItem", t("中文全文搜索，拼音首字母也要能搜"), { checked: true }),
  blk("checkListItem", t("双链与反向链接"), { checked: true }),
  blk("checkListItem", t("数据库表格视图（属性/筛选/排序）"), { checked: false }),
  blk("checkListItem", t("导入导出对账报告"), { checked: false }),
  blk("quote", t("佩之不迷，存得下，找得回。数据在自己手里，是这类产品唯一的信任货币。")),
  blk("heading", t("设计原则"), { level: 2 }),
  blk("bulletListItem", t("客户端独立完整：不注册、不联网，功能不阉割")),
  blk("bulletListItem", t("服务端同样完整：多用户、页面级权限、分享链接、Web 客户端")),
  blk("bulletListItem", t("同一工作区两种状态：绑服务端开同步不迁移，解绑本地照常")),
  blk("numberedListItem", t("先把单机体验做到 Notion 级精细")),
  blk("numberedListItem", t("再把同步做到无感")),
  blk("numberedListItem", t("最后把 AI 与 MCP 做成开放能力，不锁档位")),
  blk("image", undefined, { url: "/mascot-main.png", caption: "吉祥物：提灯叶精灵（定妆）", previewWidth: 300 }),
  blk("heading", t("风险与对策"), { level: 2 }),
  blk("paragraph", t("最大的风险不是功能不够，而是数据可靠性出问题：离线编辑冲突、附件丢失、导出不完整，任何一次都会摧毁本地优先产品的立身之本。所以一期的工程优先级是存储层与同步层的正确性，其次才是功能广度。中文输入法在移动端的兼容、长文档性能、依赖版本漂移，是另外三个需要在骨架期就盯住的坑。")),
  blk("paragraph", t("第二段长正文用来撑满页面，验证滚动与大纲高亮：当阅读位置滚过「风险与对策」时，右侧大纲的当前标题应随之切换，而不是停留在第一个标题。面板底部同时显示字数、块数与创建/更新时间，让面板有真实信息密度，而不是一块半成品空白。")),
  blk("divider", undefined),
  blk("paragraph", t("密度验证页到此结束。")),
];

const simpleDoc = (title) => [
  blk("paragraph", t(`「${title}」的正文占位。真实使用中这里会有持续积累的内容，页面树与搜索都要在这种密度下保持顺手。`)),
  blk("heading", t("要点"), { level: 2 }),
  blk("bulletListItem", t("第一条")),
  blk("bulletListItem", t("第二条")),
];

/* 页面树定义：[标题, 图标, 子页面[]]，三层嵌套 */
const TREE = [
  ["迷谷一期产品规格", "🦉", []],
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
  ["个人主页", "🏠", []],
  ["周报模板", "📅", []],
  ["旅行计划", "🧭", [["京都五日行程", null, []], ["行李清单", null, []]]],
  ["菜谱收藏", "🍵", []],
  ["一个非常非常长的页面标题用来验证侧栏截断省略号是否正常工作不会撑破布局", "✏️", []],
  ["会议纪要", null, []],
  ["灵感收集箱", "🌱", []],
  ["财务记录", null, []],
  ["健康档案", null, []],
];
const FAVORITES = ["迷谷一期产品规格", "产品思考", "读书笔记", "个人主页"];

function buildSeed(workspaceId) {
  const pages = [];
  const docs = [];
  const now = Date.now();
  let tick = 0;
  const add = (title, icon, children, parentId, sortOrder) => {
    const id = randomUUID();
    tick += 1;
    pages.push({
      id,
      workspaceId,
      parentId,
      title,
      icon,
      sortOrder,
      createdAt: now - (100 - tick) * 86400000,
      updatedAt: now - tick * 3600000,
      deletedAt: null,
    });
    docs.push({
      pageId: id,
      content: title === "迷谷一期产品规格" ? denseDoc : simpleDoc(title),
      yjsState: null,
      updatedAt: now - tick * 3600000,
    });
    children.forEach(([ct, ci, cc], i) => add(ct, ci, cc, id, i));
    return id;
  };
  TREE.forEach(([title, icon, children], i) => add(title, icon, children, null, i));
  const favIds = pages.filter((p) => FAVORITES.includes(p.title)).map((p) => p.id);
  return { pages, docs, favIds };
}

const server = spawn("npm", ["run", "preview"], { cwd: root, stdio: "ignore", detached: true });
async function waitServer() {
  for (let i = 0; i < 60; i++) {
    try { const r = await fetch(BASE); if (r.ok) return; } catch {}
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error("preview server not up");
}

let browser;
let failed = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failed += 1;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? " — " + detail : ""}`);
};

try {
  await waitServer();
  browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => console.log("PAGEERROR", e.message));
  await page.goto(BASE, { waitUntil: "networkidle" });
  await page.waitForSelector(".empty-state img");

  const seed = buildSeed("__WS__");
  const counts = await page.evaluate(async (seed) => {
    const db = await new Promise((resolve, reject) => {
      const req = indexedDB.open("migu");
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    const ws = await new Promise((resolve, reject) => {
      const req = db.transaction("workspaces").objectStore("workspaces").getAll();
      req.onsuccess = () => resolve(req.result[0]);
      req.onerror = () => reject(req.error);
    });
    const pages = seed.pages.map((p) => ({ ...p, workspaceId: ws.id }));
    const { docs, favIds } = seed;
    await new Promise((resolve, reject) => {
      const tx = db.transaction(["pages", "docs"], "readwrite");
      for (const p of pages) tx.objectStore("pages").put(p);
      for (const d of docs) tx.objectStore("docs").put(d);
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
    });
    localStorage.setItem("migu-favorites", JSON.stringify(favIds));
    return { pages: pages.length, favs: favIds.length };
  }, seed);
  console.log("seeded:", JSON.stringify(counts));

  await page.reload({ waitUntil: "networkidle" });
  await page.waitForSelector(".page-title");
  await page.waitForTimeout(900);
  const title = await page.inputValue(".page-title");
  check("密度页为默认打开页", title === "迷谷一期产品规格", title);

  // 展开全部三层
  for (let i = 0; i < 6; i++) {
    const clicked = await page.evaluate(() => {
      const btns = [...document.querySelectorAll(".tree-chevron:not(.open)")];
      btns.forEach((b) => b.click());
      return btns.length;
    });
    if (!clicked) break;
    await page.waitForTimeout(250);
  }

  const density = await page.evaluate(() => {
    const tree = document.querySelector(".page-tree");
    const rows = document.querySelectorAll(".page-tree .tree-row").length;
    const favRows = document.querySelectorAll(".fav-row").length;
    const titles = [...document.querySelectorAll(".tree-title")];
    const truncated = titles.filter((el) => el.scrollWidth > el.clientWidth + 1).length;
    const de = document.documentElement;
    return {
      rows,
      favRows,
      truncated,
      treeScrollable: tree.scrollHeight > tree.clientHeight + 1,
      treeScrollH: tree.scrollHeight,
      treeClientH: tree.clientHeight,
      overflow: de.scrollWidth > de.clientWidth,
      hasTable: !!document.querySelector('[data-content-type="table"] table'),
      hasCode: !!document.querySelector('[data-content-type="codeBlock"]'),
      hasQuote: !!document.querySelector('[data-content-type="quote"]'),
      checkboxes: document.querySelectorAll('[data-content-type="checkListItem"] input').length,
    };
  });
  console.log("density:", JSON.stringify(density));
  check("页面树 27 行全展开", density.rows === 27, `rows=${density.rows}`);
  check("收藏区 4 行", density.favRows === 4, `fav=${density.favRows}`);
  check("长标题截断省略", density.truncated >= 2, `truncated=${density.truncated}`);
  check("长列表可滚动", density.treeScrollable, `${density.treeScrollH}>${density.treeClientH}`);
  check("无横向溢出", !density.overflow);
  check("表格/代码/引用/待办块渲染", density.hasTable && density.hasCode && density.hasQuote && density.checkboxes === 4);

  // 11 长页面树：树滚动到中段，露出长标题截断行与底部根页面
  await page.evaluate(() => { document.querySelector(".page-tree").scrollTop = 292; });
  await page.mouse.move(900, 24);
  await page.waitForTimeout(400);
  await page.screenshot({ path: path.join(shots, "11-dense-sidebar-1440.png") });
  await page.evaluate(() => { document.querySelector(".page-tree").scrollTop = 0; });

  // 大纲面板：打开 → 滚动 → 当前标题切换 → 截 10（密度版）
  await page.click(".rail button[aria-label='大纲']");
  await page.waitForSelector(".side-panel .outline-item");
  await page.waitForTimeout(400);
  const activeBefore = await page.textContent(".outline-item.active");
  await page.evaluate(() => {
    const sc = document.querySelector(".editor-scroll");
    sc.scrollTop = sc.scrollHeight * 0.62;
  });
  await page.waitForTimeout(700);
  const activeAfter = await page.textContent(".outline-item.active");
  const panelInfo = await page.evaluate(() => ({
    sub: document.querySelector(".panel-sub")?.textContent,
    foot: document.querySelector(".panel-foot")?.innerText.replace(/\n/g, " | "),
    outlineCount: document.querySelectorAll(".outline-item").length,
  }));
  console.log("outline:", JSON.stringify({ activeBefore, activeAfter, ...panelInfo }));
  check("大纲当前标题随滚动切换", !!activeBefore && !!activeAfter && activeBefore !== activeAfter, `${activeBefore} -> ${activeAfter}`);
  check("面板底部页面信息", /字数/.test(panelInfo.foot ?? "") && /创建时间/.test(panelInfo.foot ?? ""), panelInfo.foot ?? "");
  await page.mouse.move(900, 24);
  await page.waitForTimeout(350);
  await page.screenshot({ path: path.join(shots, "10-outline-panel-1440.png") });
  await page.click(".rail button[aria-label='大纲']");
  await page.waitForTimeout(300);

  // 12 满屏页（回顶部，表格+代码同屏）
  await page.evaluate(() => { document.querySelector(".editor-scroll").scrollTop = 0; });
  await page.waitForTimeout(500);
  await page.mouse.move(900, 24);
  await page.waitForTimeout(300);
  await page.screenshot({ path: path.join(shots, "12-dense-page-1440.png") });

  // 中间带 600 居中量测
  await page.setViewportSize({ width: 600, height: 800 });
  await page.waitForTimeout(600);
  const mid = await page.evaluate(() => {
    const titleEl = document.querySelector(".page-title").getBoundingClientRect();
    const wrap = document.querySelector(".editor-wrap").getBoundingClientRect();
    return {
      titleX: Math.round(titleEl.left),
      wrapLeft: Math.round(wrap.left),
      wrapRightGap: Math.round(600 - wrap.right),
      overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
    };
  });
  console.log("mid-band:", JSON.stringify(mid));
  check("中间带编辑列居中", Math.abs(mid.wrapLeft - mid.wrapRightGap) <= 2 && mid.titleX >= 64, `titleX=${mid.titleX} left=${mid.wrapLeft} rightGap=${mid.wrapRightGap}`);
  check("中间带无横向溢出", !mid.overflow);
} catch (e) {
  console.error("ERROR", e);
  failed += 1;
} finally {
  await browser?.close();
  try { process.kill(-server.pid, "SIGTERM"); } catch {}
}
console.log(failed ? `\n${failed} FAILED` : "\nall dense checks passed");
process.exit(failed ? 1 : 0);
