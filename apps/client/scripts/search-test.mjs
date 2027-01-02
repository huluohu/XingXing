// 本地搜索功能实测：中文词 / 拼音全拼 / 首字母 / 正文命中高亮 / 英文前缀 /
// 增量更新后可搜新词 / 删除后搜不到 / 命令面板键盘跳转。截 14 面板搜索态。
// 用法：先 npm run build，再 node apps/client/scripts/search-test.mjs
import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import path from "node:path";

const require = createRequire(process.env.PLAYWRIGHT_ANCHOR || "/home/hatch/workspace/verify-lab/anchor.js");
const { chromium } = require("playwright");
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const shots = path.join(root, "docs/m0-screenshots");
const PORT = Number(process.env.PREVIEW_PORT || 4173);
const BASE = `http://127.0.0.1:${PORT}`;

const server = spawn("npx", ["vite", "preview", "--port", String(PORT), "--strictPort"],
  { cwd: path.join(root, "apps/client"), stdio: "ignore", detached: true });
async function waitServer() {
  for (let i = 0; i < 60; i++) {
    try { const r = await fetch(BASE); if (r.ok) return; } catch {}
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error("preview server not up");
}

const t = (text) => [{ type: "text", text, styles: {} }];
const blk = (type, content, props = {}) => ({
  id: randomUUID(), type, props, content, children: [],
});

const SEED = [
  {
    title: "产品思考",
    icon: "💡",
    doc: [
      blk("paragraph", t("迷谷的定位一句话：思源的数据主权，加上 Notion 的功能完整，再加自托管直连。")),
      blk("heading", t("为什么本地优先"), { level: 1 }),
      blk("paragraph", t("数据在自己手里，是这类产品唯一的信任货币。离线能写、导出不设卡、同步不绑架。")),
    ],
  },
  {
    title: "中文搜索方案",
    icon: "🔍",
    doc: [
      blk("paragraph", t("应用层预分词：汉字 bigram 叠加拼音全拼与首字母，倒排索引存 IndexedDB，查询走命令面板。")),
      blk("paragraph", t("中文搜索要快，二字词召回不能丢，拼音输入也要能找到。")),
    ],
  },
  {
    title: "读书笔记",
    icon: "📚",
    doc: [blk("paragraph", t("山海经里招摇之山有白耳猿，能言，知往事。"))],
  },
  {
    title: "数据备份与迁移",
    icon: "💾",
    doc: [blk("paragraph", t("银行账户也要定期备份，迁移前先验证恢复。"))],
  },
  {
    title: "旅行计划",
    icon: "🧭",
    doc: [blk("paragraph", t("京都五日行程：清水寺、岚山、伏见稻荷，行李清单另附。"))],
  },
];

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

  await page.evaluate(async (seed) => {
    const db = await new Promise((resolve, reject) => {
      const req = indexedDB.open("xingxing");
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    const ws = await new Promise((resolve, reject) => {
      const req = db.transaction("workspaces").objectStore("workspaces").getAll();
      req.onsuccess = () => resolve(req.result[0]);
      req.onerror = () => reject(req.error);
    });
    const now = Date.now();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(["pages", "docs"], "readwrite");
      seed.forEach((s, i) => {
        const id = crypto.randomUUID();
        tx.objectStore("pages").put({
          id, workspaceId: ws.id, parentId: null, title: s.title, icon: s.icon,
          sortOrder: i, createdAt: now - i * 1000, updatedAt: now - i * 1000,
          deletedAt: null,
        });
        tx.objectStore("docs").put({
          pageId: id, content: s.doc, yjsState: null, updatedAt: now,
        });
      });
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
    });
  }, SEED);

  await page.reload({ waitUntil: "networkidle" });
  await page.waitForSelector(".page-title");
  await page.waitForTimeout(800);

  const search = (q) =>
    page.evaluate((query) => window.__xxStorage.searchPages(query), q);

  await page
    .waitForFunction(() => window.__xxSearchStats?.indexedPages === 5, null, {
      timeout: 20000,
    })
    .catch(() => {});
  const stats = await page.evaluate(() => window.__xxSearchStats ?? null);
  console.log("index stats:", JSON.stringify(stats));
  check("首次建索引（Worker）完成", !!stats && stats.indexedPages === 5, JSON.stringify(stats));

  const zh = await search("本地优先");
  check("中文词命中", zh.length > 0 && zh[0].title === "产品思考", zh.map((h) => h.title).join(","));

  const body = await search("信任货币");
  check(
    "正文命中带摘要高亮",
    body.length > 0 && body[0].snippet.includes("信任货币") && body[0].highlights.length > 0,
    body[0] ? `${body[0].title} | ${body[0].snippet} | ${JSON.stringify(body[0].highlights)}` : "no hit",
  );

  const full = await search("chanpinsikao");
  check("拼音全拼命中", full.length > 0 && full[0].title === "产品思考", full.map((h) => h.title).join(","));

  const initials = await search("cpsk");
  check("拼音首字母命中", initials.length > 0 && initials[0].title === "产品思考", initials.map((h) => h.title).join(","));

  // 拼音多音字正确读音（pinyin-pro）：备份 beifen / 迁移 qianyi 命中，
  // 旧 tiny-pinyin 错音 baofen 不命中
  for (const q of ["beifen", "qianyi", "yh"]) {
    const r = await search(q);
    check(`正确拼音 ${q} 命中`, r.some((h) => h.title === "数据备份与迁移"),
      r.map((h) => h.title).join(","));
  }
  const wrongPy = await search("baofen");
  check("错音 baofen 不命中", !wrongPy.some((h) => h.title === "数据备份与迁移"));

  const prefix = await search("notio");
  check("英文前缀命中", prefix.length > 0 && prefix[0].title === "产品思考", prefix.map((h) => h.title).join(","));

  const twoChar = await search("搜索");
  check("二字词命中且标题优先", twoChar.length > 0 && twoChar[0].title === "中文搜索方案", twoChar.map((h) => h.title).join(","));

  // 命令面板 UI：Cmd+K 打开，输入中文，截图，回车跳转
  await page.keyboard.press("Control+k");
  await page.waitForSelector(".palette");
  await page.keyboard.type("中文搜索", { delay: 30 });
  await page.waitForSelector(".palette-item");
  await page.waitForTimeout(500);
  const markCount = await page.evaluate(
    () => document.querySelectorAll(".palette-item mark").length,
  );
  check("面板高亮片段渲染", markCount > 0, `marks=${markCount}`);
  await page.screenshot({ path: path.join(shots, "14-search-palette-1440.png") });
  await page.keyboard.press("Enter");
  await page.waitForTimeout(700);
  const openedTitle = await page.inputValue(".page-title");
  const paletteClosed = await page.evaluate(() => !document.querySelector(".palette"));
  check("回车跳转到命中页", openedTitle === "中文搜索方案" && paletteClosed, openedTitle);

  // 增量更新：正文末尾加新词，保存+防抖后可搜
  const para = page.locator("text=拼音输入也要能找到").first();
  await para.click();
  await page.keyboard.press("Control+End");
  await page.keyboard.press("Enter");
  await page.keyboard.type("紫石英矿脉在招摇之山深处。", { delay: 15 });
  await page.waitForTimeout(2000);
  const inc = await search("紫石英");
  check("增量更新后可搜新词", inc.length > 0 && inc[0].title === "中文搜索方案", inc.map((h) => h.title).join(","));

  // 删除后搜不到
  await page.click(".topbar button[aria-label='更多操作']");
  await page.waitForTimeout(400);
  await page.click(".context-menu button:has-text('删除页面')");
  await page.waitForTimeout(400);
  await page.click(".danger-btn");
  await page.waitForTimeout(900);
  const afterDelete = await search("紫石英");
  check("删除后搜不到", afterDelete.length === 0, `hits=${afterDelete.length}`);
  const afterDelete2 = await search("中文搜索方案");
  check("删除页标题也搜不到", !afterDelete2.some((h) => h.title === "中文搜索方案"), afterDelete2.map((h) => h.title).join(","));
} catch (e) {
  console.error("ERROR", e);
  failed += 1;
} finally {
  await browser?.close();
  try { process.kill(-server.pid, "SIGTERM"); } catch {}
}
console.log(failed ? `\n${failed} FAILED` : "\nall search checks passed");
process.exit(failed ? 1 : 0);
