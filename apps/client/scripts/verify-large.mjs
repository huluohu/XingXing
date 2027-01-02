// 大页分段挂载 + 画廊虚拟化验收（性能优化一期 §1.1 期 A + §1.2）。
// 覆盖：DOM 有界、段首/段尾编辑不丢段外内容、快速滚动/跳转、
// 块定位（大纲/评论同路）、跨段复制/剪切拦截、保存失败重试、
// 离线编辑、版本恢复重切段、嵌套大页、画廊虚拟化边界、
// 联机大页降级横幅 + 双端并发/离线合并（Yjs 不分段、不丢数据）。
// 用法：先 npm run build && npm run build:server，再 node 本脚本。
import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

let chromium;
try {
  ({ chromium } = createRequire(import.meta.url)("playwright"));
} catch {
  const anchor =
    process.env.PLAYWRIGHT_ANCHOR || "/home/hatch/workspace/verify-lab/anchor.js";
  ({ chromium } = createRequire(anchor)("playwright"));
}
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const PORT = 4181;
const BASE = `http://127.0.0.1:${PORT}`;

const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? " — " + detail : ""}`);
};

let server = null;
let serverLog = "";
function startServer() {
  serverLog = "";
  server = spawn(
    path.join(root, "node_modules/.bin/vite"),
    ["preview", "--port", String(PORT), "--strictPort", "--host", "127.0.0.1", "--bypass-lock"],
    { cwd: path.join(root, "apps/client"), detached: true },
  );
  server.stdout?.on("data", (d) => { serverLog += d; });
  server.stderr?.on("data", (d) => { serverLog += d; });
  server.on("error", (e) => { serverLog += String(e); });
}
async function waitServer() {
  // CI 曾出现 preview 40s 未起（无日志无从定位）：捕获输出、失败重试一次
  for (let attempt = 0; attempt < 2; attempt++) {
    startServer();
    for (let i = 0; i < 120; i++) {
      try {
        const r = await fetch(BASE, { signal: AbortSignal.timeout(2000) });
        if (r.ok) return;
      } catch {}
      if (server.exitCode !== null) break;
      await new Promise((r) => setTimeout(r, 500));
    }
    try { process.kill(-server.pid, "SIGTERM"); } catch {}
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error(`preview server not up: ${serverLog.slice(-500)}`);
}

const uid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const BIG_ID = uid(700000);
const NESTED_ID = uid(710000);
const SMALL_ID = uid(720000);
const DB_ID = uid(730000);
const BIG_N = 2600;
const GALLERY_ROWS = 1500;

let browser;
let page;
const pageErrors = [];
try {
  await waitServer();
  browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  page = await ctx.newPage();
  page.on("pageerror", (e) => {
    pageErrors.push(e.message);
    console.log("PAGEERROR", e.message.slice(0, 300));
  });
  await page.goto(BASE, { waitUntil: "commit" });
  await page.waitForFunction(() => window.__mgStorage, null, { timeout: 60000 });

  /* ---------- 种子 ---------- */
  await page.evaluate(
    async ({ BIG_ID, NESTED_ID, SMALL_ID, DB_ID, BIG_N, GALLERY_ROWS }) => {
      const s = window.__mgStorage;
      let ws = null;
      for (let i = 0; i < 100 && !ws; i++) {
        try { ws = await s.getWorkspace(); } catch {}
        if (!ws) await new Promise((r) => setTimeout(r, 300));
      }
      if (!ws) ws = await s.createWorkspace("大页验收");
      const db = await new Promise((resolve, reject) => {
        const req = indexedDB.open("migu");
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      const putAll = (store, rows) =>
        new Promise((resolve, reject) => {
          const tx = db.transaction(store, "readwrite");
          const os = tx.objectStore(store);
          for (const r of rows) os.put(r);
          tx.oncomplete = resolve;
          tx.onerror = () => reject(tx.error);
        });
      const uid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
      const now = Date.now();
      const meta = (id, parentId, kind, databaseId, title, sortOrder, cover = null) => ({
        id, workspaceId: ws.id, parentId, kind, databaseId, title,
        icon: null, cover, tags: [], sourceUrl: null,
        snapshotAttachmentId: null, pdfAttachmentId: null, visibility: "workspace",
        sortOrder, createdAt: now, updatedAt: now, deletedAt: null,
      });
      const block = (id, text, type = "paragraph", props = {}, children = []) => ({
        id, type, props,
        content: [{ type: "text", text, styles: {} }], children,
      });
      const pages = [], docs = [];
      // 大页 2600 块，每 500 块一个标题
      const bigContent = [];
      for (let i = 0; i < BIG_N; i++) {
        bigContent.push(
          i % 500 === 0
            ? block(uid(701000 + i), `章节标题${i}`, "heading", { level: 1 })
            : block(uid(701000 + i), `第${i + 1}块正文标记M${i}，大页分段验收段落。`),
        );
      }
      pages.push(meta(BIG_ID, null, "page", null, "验收大页", 1));
      docs.push({ pageId: BIG_ID, content: bigContent, updatedAt: now });
      // 嵌套大页：10 父块 × 250 子块 = 2510 块
      const nested = [];
      for (let p = 0; p < 10; p++) {
        const children = [];
        for (let c = 0; c < 250; c++) {
          children.push(block(uid(711000 + p * 1000 + c), `嵌套子块P${p}C${c}`));
        }
        nested.push(block(uid(711500 + p), `嵌套父块${p}`, "paragraph", {}, children));
      }
      pages.push(meta(NESTED_ID, null, "page", null, "验收嵌套大页", 2));
      docs.push({ pageId: NESTED_ID, content: nested, updatedAt: now });
      // 小页 50 块（不进大页模式）
      pages.push(meta(SMALL_ID, null, "page", null, "验收小页", 3));
      docs.push({
        pageId: SMALL_ID,
        content: Array.from({ length: 50 }, (_, i) => block(uid(721000 + i), `小页块${i}`)),
        updatedAt: now,
      });
      // 画廊数据库 1500 行
      pages.push(meta(DB_ID, null, "database", null, "验收画廊库", 4));
      docs.push({ pageId: DB_ID, content: [block(uid(731000), "画廊库说明")], updatedAt: now });
      const tinyPng =
        "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=";
      const rowValues = [];
      for (let i = 0; i < GALLERY_ROWS; i++) {
        const id = uid(740000 + i);
        const cover = i % 3 === 0 ? tinyPng : i % 3 === 1 ? "preset:ocean" : null;
        pages.push(meta(id, null, "row", DB_ID, `画廊行${i + 1}`, i, cover));
        docs.push({ pageId: id, content: [block(uid(750000 + i), `行正文${i + 1}`)], updatedAt: now });
        rowValues.push({ rowPageId: id, databaseId: DB_ID, values: {}, sortOrder: i });
      }
      const def = {
        pageId: DB_ID, titleWidth: 260, filters: [], sorts: [], groupBy: null,
        views: [
          { id: "lv-table", name: "表格", type: "table", filters: [], sorts: [], groupBy: null, datePropertyId: null, hidden: [] },
          { id: "lv-gallery", name: "画廊", type: "gallery", filters: [], sorts: [], groupBy: null, datePropertyId: null, hidden: [] },
        ],
        activeViewId: "lv-gallery",
        properties: [{ id: "lp-0", name: "状态", type: "text", width: 140, hidden: false }],
      };
      for (let i = 0; i < pages.length; i += 1000) await putAll("pages", pages.slice(i, i + 1000));
      for (let i = 0; i < docs.length; i += 500) await putAll("docs", docs.slice(i, i + 500));
      await putAll("databases", [def]);
      for (let i = 0; i < rowValues.length; i += 1000) await putAll("row_values", rowValues.slice(i, i + 1000));
    },
    { BIG_ID, NESTED_ID, SMALL_ID, DB_ID, BIG_N, GALLERY_ROWS },
  );
  await page.reload({ waitUntil: "commit" });
  await page.waitForFunction(() => window.__mgStorage, null, { timeout: 60000 });

  const openPage = async (id, title) => {
    await page.locator(`[data-page-id="${id}"]`).first().click();
    await page.waitForFunction(
      (t) => document.querySelector(".page-title")?.value === t,
      title,
      { timeout: 30000 },
    );
  };
  const docState = (id) =>
    page.evaluate(async (pageId) => {
      const doc = await window.__mgStorage.getPageDoc(pageId);
      const texts = [];
      let count = 0;
      const walk = (list) => {
        for (const b of list ?? []) {
          count += 1;
          for (const c of b.content ?? []) if (c.text) texts.push(c.text);
          walk(b.children);
        }
      };
      walk(doc?.content);
      return { count, joined: texts.join("\n") };
    }, id);
  const waitDoc = async (id, predicate, timeout = 20000) => {
    const t0 = Date.now();
    for (;;) {
      const st = await docState(id);
      if (predicate(st)) return st;
      if (Date.now() - t0 > timeout) return st;
      await page.waitForTimeout(300);
    }
  };
  const mountedInfo = () =>
    page.evaluate(() => ({
      mounted: Number(
        document.querySelector("[data-testid='large-page-editor']")?.dataset.mountedSegments ?? -1,
      ),
      segments: Number(
        document.querySelector("[data-testid='large-page-editor']")?.dataset.segmentCount ?? -1,
      ),
      domBlocks: document.querySelectorAll(".bn-editor [data-content-type]").length,
      placeholders: document.querySelectorAll(".mg-segment-placeholder").length,
      domNodes: document.querySelectorAll("*").length,
    }));

  console.log("[stage] small page");
  await openPage(SMALL_ID, "验收小页");
  await page.waitForFunction(
    () => document.querySelectorAll(".bn-editor [data-content-type]").length >= 50,
    null,
    { timeout: 30000 },
  );
  check(
    "小页不进大页模式",
    (await page.locator("[data-testid='large-page-editor']").count()) === 0,
  );

  console.log("[stage] big open");
  const tOpen = Date.now();
  await openPage(BIG_ID, "验收大页");
  await page.waitForSelector("[data-testid='large-page-editor']", { timeout: 30000 });
  await page.waitForFunction(
    () => document.body.innerText.includes("章节标题0"),
    null,
    { timeout: 30000 },
  );
  const openMs = Date.now() - tOpen;
  let info = await mountedInfo();
  check("大页模式横幅明示降级", (await page.locator("[data-testid='large-page-banner']").count()) === 1);
  check("大页段数=13", info.segments === 13, `segments=${info.segments}`);
  check("打开只挂载视口±2段", info.mounted > 0 && info.mounted <= 6, `mounted=${info.mounted}`);
  check("打开 DOM 块有界", info.domBlocks <= 1200 && info.domBlocks < BIG_N, `domBlocks=${info.domBlocks}`);
  check("段外占位存在", info.placeholders >= 7, `placeholders=${info.placeholders}`);
  console.log(`  big page open ${openMs}ms DOM=${info.domNodes}`);

  /* ---------- 段首编辑 + 段尾编辑（防抖合并保存不丢段外） ---------- */
  const firstEditable = page.locator(".mg-segment .bn-block-content").first();
  await firstEditable.click();
  await page.keyboard.press("End");
  await page.keyboard.type("段首编辑HEAD");
  // 立刻滚到底编辑段尾（两次编辑在同一保存防抖窗口内合并）
  await page.evaluate(() => {
    const el = document.querySelector(".editor-scroll");
    el.scrollTop = el.scrollHeight;
  });
  await page.waitForFunction(
    () => document.body.innerText.includes(`标记M${2599}`),
    null,
    { timeout: 30000 },
  );
  info = await mountedInfo();
  check("滚到底挂载有界", info.mounted <= 7, `mounted=${info.mounted} domBlocks=${info.domBlocks}`);
  const lastEditable = page.locator(".mg-segment .bn-block-content").last();
  await lastEditable.click();
  await page.keyboard.press("End");
  await page.keyboard.type("段尾编辑TAIL");
  let st = await waitDoc(
    BIG_ID,
    (s) => s.joined.includes("段首编辑HEAD") && s.joined.includes("段尾编辑TAIL"),
  );
  check("段首+段尾编辑都落盘", st.joined.includes("段首编辑HEAD") && st.joined.includes("段尾编辑TAIL"));
  check("编辑后总块数不变", st.count === BIG_N, `count=${st.count}`);
  check("段外中间块未丢", st.joined.includes("标记M1300") && st.joined.includes("章节标题2000"));

  /* ---------- 跳转中间 + 快速滚动 + 锚点稳定 ---------- */
  await page.evaluate(() => {
    const el = document.querySelector(".editor-scroll");
    el.scrollTop = el.scrollHeight * 0.5;
  });
  await page.waitForFunction(
    () => /标记M1[23]\d\d/.test(document.body.innerText),
    null,
    { timeout: 30000 },
  );
  info = await mountedInfo();
  check("跳转中间挂载有界", info.mounted <= 7, `mounted=${info.mounted}`);
  const anchor1 = await page.evaluate(() => document.querySelector(".editor-scroll").scrollTop);
  await page.waitForTimeout(600);
  const anchor2 = await page.evaluate(() => document.querySelector(".editor-scroll").scrollTop);
  check("高度修正不顶动阅读位置", Math.abs(anchor2 - anchor1) < 80, `drift=${Math.abs(anchor2 - anchor1)}px`);
  for (const frac of [0, 1, 0.25, 0.9, 0, 0.6]) {
    await page.evaluate((f) => {
      const el = document.querySelector(".editor-scroll");
      el.scrollTop = el.scrollHeight * f;
    }, frac);
    await page.waitForTimeout(180);
  }
  info = await mountedInfo();
  check("快速滚动后挂载仍有界", info.mounted <= 7 && info.domBlocks <= 1400,
    `mounted=${info.mounted} domBlocks=${info.domBlocks}`);

  /* ---------- 块定位（大纲/评论同路事件） ---------- */
  await page.evaluate(() => {
    const el = document.querySelector(".editor-scroll");
    el.scrollTop = 0;
  });
  await page.waitForTimeout(300);
  const locateHandled = await page.evaluate((blockId) => {
    const detail = { blockId };
    window.dispatchEvent(new CustomEvent("migu-locate-block", { detail }));
    return detail.handled === true;
  }, uid(701000 + 2000));
  check("定位未挂载段被接管", locateHandled);
  await page.waitForFunction(
    (id) => Boolean(document.querySelector(`[data-id="${id}"]`)),
    uid(701000 + 2000),
    { timeout: 15000 },
  );
  const locateVisible = await page
    .waitForFunction(
      (id) => {
        const el = document.querySelector(`[data-id="${id}"]`);
        if (!el) return false;
        const r = el.getBoundingClientRect();
        return r.bottom > 0 && r.top < window.innerHeight;
      },
      uid(701000 + 2000),
      { timeout: 15000 },
    )
    .then(() => true)
    .catch(() => false);
  check("定位块滚入视口", locateVisible);
  // 切到该段后斜杠菜单可用（只有光标段挂菜单控制器，切换须跟上）
  await page.locator(`[data-id="${uid(701000 + 2000)}"] .bn-block-content`).first().click();
  await page.keyboard.press("End");
  await page.keyboard.type("/");
  await page.waitForSelector(".bn-suggestion-menu", { timeout: 10000 });
  check("切段后斜杠菜单可用", true);
  await page.keyboard.press("Escape");
  await page.keyboard.press("Backspace");

  /* ---------- 跨段复制/剪切拦截 ---------- */
  await page.evaluate(() => {
    const el = document.querySelector(".editor-scroll");
    el.scrollTop = 0;
  });
  await page.waitForTimeout(400);
  const copyPrevented = await page.evaluate(() => {
    const segments = document.querySelectorAll(".mg-segment .bn-editor");
    if (segments.length < 2) return "no-segments";
    const textNode = (root) => {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      return walker.nextNode();
    };
    const a = textNode(segments[0]);
    const b = textNode(segments[segments.length - 1]);
    if (!a || !b) return "no-text";
    const range = document.createRange();
    range.setStart(a, 0);
    range.setEnd(b, Math.min(2, b.length));
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
    const container = document.querySelector("[data-testid='large-page-editor']");
    const copyOk = container.dispatchEvent(
      new ClipboardEvent("copy", { bubbles: true, cancelable: true }),
    );
    const cutOk = container.dispatchEvent(
      new ClipboardEvent("cut", { bubbles: true, cancelable: true }),
    );
    return { copyOk, cutOk };
  });
  check("跨段复制被拦", copyPrevented.copyOk === false, JSON.stringify(copyPrevented));
  check("跨段剪切被拦", copyPrevented.cutOk === false);
  await page.waitForSelector("[data-testid='large-page-notice']", { timeout: 5000 });
  check("跨段降级有明确提示", true);
  st = await docState(BIG_ID);
  check("跨段剪切未删内容", st.count === BIG_N && st.joined.includes("段首编辑HEAD"));

  /* ---------- 保存失败重试 ---------- */
  await page.evaluate(() => {
    const s = window.__mgStorage;
    window.__origSave = s.savePageDoc.bind(s);
    let failures = 1;
    s.savePageDoc = async (...args) => {
      if (failures-- > 0) throw new Error("注入保存失败");
      return window.__origSave(...args);
    };
  });
  const seg0Editable = page.locator(".mg-segment .bn-block-content").first();
  await seg0Editable.click();
  await page.keyboard.press("End");
  await page.keyboard.type("失败重试RETRY");
  await page.waitForFunction(
    () => document.body.innerText.includes("保存失败"),
    null,
    { timeout: 15000 },
  );
  check("保存失败如实提示", true);
  st = await waitDoc(BIG_ID, (s) => s.joined.includes("失败重试RETRY"), 20000);
  check("保存失败自动重试落盘", st.joined.includes("失败重试RETRY") && st.count === BIG_N);
  await page.evaluate(() => {
    window.__mgStorage.savePageDoc = window.__origSave;
  });

  /* ---------- 离线编辑（单机 IDB） ---------- */
  await ctx.setOffline(true);
  await seg0Editable.click();
  await page.keyboard.press("End");
  await page.keyboard.type("离线编辑OFFLINE");
  st = await waitDoc(BIG_ID, (s) => s.joined.includes("离线编辑OFFLINE"), 15000);
  check("离线编辑落盘", st.joined.includes("离线编辑OFFLINE"));
  await ctx.setOffline(false);

  /* ---------- 版本恢复重切段 ---------- */
  await page.evaluate((pageId) => {
    const uid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
    const content = Array.from({ length: 2100 }, (_, i) => ({
      id: uid(760000 + i), type: "paragraph", props: {},
      content: [{ type: "text", text: `恢复版块${i}RESTORED`, styles: {} }],
      children: [],
    }));
    window.dispatchEvent(
      new CustomEvent("migu-restore-doc", { detail: { pageId, content } }),
    );
  }, BIG_ID);
  await page.waitForFunction(
    () => document.body.innerText.includes("恢复版块0RESTORED"),
    null,
    { timeout: 30000 },
  );
  st = await waitDoc(BIG_ID, (s) => s.count === 2100 && s.joined.includes("恢复版块2099RESTORED"));
  check("恢复后重切段且整页落盘", st.count === 2100 && st.joined.includes("恢复版块2099RESTORED"),
    `count=${st.count}`);
  info = await mountedInfo();
  check("恢复后挂载有界", info.mounted <= 7, `mounted=${info.mounted} segments=${info.segments}`);

  /* ---------- 嵌套大页 ---------- */
  await openPage(NESTED_ID, "验收嵌套大页");
  await page.waitForSelector("[data-testid='large-page-editor']", { timeout: 30000 });
  info = await mountedInfo();
  check("嵌套大页进大页模式", info.segments >= 10, `segments=${info.segments}`);
  await page.evaluate(() => {
    const el = document.querySelector(".editor-scroll");
    el.scrollTop = el.scrollHeight;
  });
  await page.waitForFunction(
    () => document.body.innerText.includes("嵌套子块P9C249"),
    null,
    { timeout: 30000 },
  );
  const nestedLast = page.locator(".mg-segment .bn-block-content").last();
  await nestedLast.click();
  await page.keyboard.press("End");
  await page.keyboard.type("嵌套尾编辑");
  st = await waitDoc(NESTED_ID, (s) => s.joined.includes("嵌套尾编辑"));
  check("嵌套大页尾编辑落盘且块数不变", st.joined.includes("嵌套尾编辑") && st.count === 2510,
    `count=${st.count}`);

  console.log("[stage] gallery");
  await openPage(DB_ID, "验收画廊库");
  await page.waitForSelector("[data-testid='gallery-view']", { timeout: 30000 });
  await page.waitForFunction(
    () => document.querySelectorAll(".db-gallery-card").length > 0,
    null,
    { timeout: 30000 },
  );
  // 窗口加载：后台逐窗补齐，等逻辑总数到齐再断言
  await page.waitForFunction(
    (n) => Number(document.querySelector("[data-testid='gallery-view']")?.dataset.totalCards) === n,
    GALLERY_ROWS,
    { timeout: 90000 },
  );
  let gallery = await page.evaluate(() => ({
    total: Number(document.querySelector("[data-testid='gallery-view']").dataset.totalCards),
    domCards: document.querySelectorAll(".db-gallery-card").length,
    lazyImgs: document.querySelectorAll(".db-gallery-cover-img[loading='lazy']").length,
    domNodes: document.querySelectorAll("*").length,
  }));
  check("画廊逻辑总数", gallery.total === GALLERY_ROWS, `total=${gallery.total}`);
  check("画廊 DOM 卡有界", gallery.domCards > 0 && gallery.domCards <= 60, `domCards=${gallery.domCards}`);
  check("画廊封面懒加载", gallery.lazyImgs > 0, `lazyImgs=${gallery.lazyImgs}`);
  console.log(`  gallery DOM=${gallery.domNodes} cards=${gallery.domCards}`);
  await page.evaluate(() => {
    const el = document.querySelector(".editor-scroll");
    el.scrollTop = el.scrollHeight;
  });
  await page.waitForFunction(
    (n) => document.body.innerText.includes(`画廊行${n}`),
    GALLERY_ROWS,
    { timeout: 30000 },
  );
  gallery = await page.evaluate(() => ({
    domCards: document.querySelectorAll(".db-gallery-card").length,
    hasNew: Boolean(document.querySelector(".db-gallery-new")),
  }));
  check("画廊滚到底末卡+新建可见", gallery.hasNew && gallery.domCards <= 60,
    `domCards=${gallery.domCards}`);
  for (const frac of [0, 1, 0.5, 0]) {
    await page.evaluate((f) => {
      const el = document.querySelector(".editor-scroll");
      el.scrollTop = el.scrollHeight * f;
    }, frac);
    await page.waitForTimeout(200);
  }
  gallery = await page.evaluate(() => ({
    domCards: document.querySelectorAll(".db-gallery-card").length,
  }));
  check("画廊快速滚动 DOM 仍有界", gallery.domCards <= 60, `domCards=${gallery.domCards}`);
  // 窗口变窄列数重算
  await page.setViewportSize({ width: 800, height: 700 });
  await page.waitForTimeout(500);
  gallery = await page.evaluate(() => ({
    domCards: document.querySelectorAll(".db-gallery-card").length,
    firstVisible: Boolean(document.querySelector(".db-gallery-card")),
  }));
  check("画廊窄窗重排仍有界", gallery.firstVisible && gallery.domCards <= 60,
    `domCards=${gallery.domCards}`);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.waitForTimeout(400);
  await page.evaluate(() => {
    const el = document.querySelector(".editor-scroll");
    el.scrollTop = 0;
  });
  await page.waitForTimeout(400);
  await page.locator(".db-gallery-card").first().click();
  await page.waitForFunction(
    () => /^画廊行\d+$/.test(document.querySelector(".page-title")?.value ?? ""),
    null,
    { timeout: 15000 },
  );
  check("画廊点卡打开行页", true);

  check("单机段无页面错误", pageErrors.length === 0, pageErrors.join(" | ").slice(0, 300));
  await ctx.close();

  console.log("[stage] collab");
  const SPORT = 33299;
  const SBASE = `http://127.0.0.1:${SPORT}`;
  mkdirSync(path.join(root, ".perf-tmp"), { recursive: true });
  const dataDir = mkdtempSync(path.join(root, ".perf-tmp", "migu-large-collab-"));
  const srv = spawn("node", ["apps/server/dist/index.js"], {
    cwd: root,
    env: {
      ...process.env, PORT: String(SPORT), HOST: "127.0.0.1",
      PGLITE_DATA_DIR: path.join(dataDir, "pglite"),
      ATTACHMENT_DIR: path.join(dataDir, "attachments"),
      ALLOW_REGISTRATION: "true", LOG_LEVEL: "silent",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let srvLog = "";
  srv.stdout.on("data", (d) => (srvLog += d));
  srv.stderr.on("data", (d) => (srvLog += d));
  const api = async (method, p, token, body) => {
    const r = await fetch(SBASE + p, {
      method,
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: r.status, data: await r.json().catch(() => ({})) };
  };
  try {
    let up = false;
    for (let i = 0; i < 240 && !up; i++) {
      try {
        const r = await fetch(`${SBASE}/api/health`);
        up = r.ok;
      } catch {}
      if (!up) await new Promise((r) => setTimeout(r, 500));
    }
    if (!up) throw new Error("collab server not up\n" + srvLog.slice(-800));
    const reg = await api("POST", "/api/auth/register", null, {
      email: "large@verify.dev", password: "password-1",
    });
    const token = reg.data.tokens.accessToken;
    const wsId = reg.data.user.workspaceId;
    const created = await api("POST", `/api/workspaces/${wsId}/pages`, token, {
      title: "联机验收大页", parentId: null,
    });
    const collabPageId = created.data.page.id;
    const content = Array.from({ length: BIG_N }, (_, i) => ({
      id: uid(770000 + i), type: "paragraph", props: {},
      content: [{ type: "text", text: `联机大页块${i}COLLABM${i}`, styles: {} }],
      children: [],
    }));
    const put = await api("PUT", `/api/pages/${collabPageId}/doc`, token, { content });
    check("联机大页种子落服务端", put.status < 300, `status=${put.status}`);

    const session = {
      baseUrl: SBASE, email: "large@verify.dev",
      accessToken: token, refreshToken: reg.data.tokens.refreshToken,
      workspaceId: wsId, bound: true,
    };
    const openCollab = async () => {
      const c = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      await c.addInitScript((s) => {
        localStorage.setItem("migu-server-session", JSON.stringify(s));
      }, session);
      const p = await c.newPage();
      p.on("pageerror", (e) => console.log("PAGEERROR-collab", e.message.slice(0, 200)));
      await p.goto(SBASE, { waitUntil: "commit" });
      await p.waitForFunction(
        () => [...document.querySelectorAll("[data-page-id]")].some(
          (el) => el.textContent?.includes("联机验收大页"),
        ),
        null,
        { timeout: 60000 },
      );
      await p.evaluate(() => {
        [...document.querySelectorAll("[data-page-id]")]
          .find((el) => el.textContent?.includes("联机验收大页"))
          ?.click();
      });
      await p.waitForFunction(
        () => document.querySelector(".page-title")?.value === "联机验收大页",
        null,
        { timeout: 60000 },
      );
      return { c, p };
    };
    const a = await openCollab();
    await a.p.waitForSelector("[data-testid='large-page-collab-banner']", { timeout: 60000 });
    check("联机大页降级横幅", true);
    check(
      "联机大页不分段",
      (await a.p.locator("[data-testid='large-page-editor']").count()) === 0,
    );
    await a.p.waitForFunction(
      () => document.body.innerText.includes("COLLABM0"),
      null,
      { timeout: 120000 },
    );
    const b = await openCollab();
    await b.p.waitForFunction(
      () => document.body.innerText.includes("COLLABM0"),
      null,
      { timeout: 120000 },
    );
    // 双端同时在首块尾输入（并发合并）
    for (const [p, text] of [[a.p, "并发甲AAA"], [b.p, "并发乙BBB"]]) {
      const ed = p.locator(".bn-editor .bn-block-content").first();
      await ed.click();
      await p.keyboard.press("End");
      await p.keyboard.type(text);
    }
    for (const [label, p] of [["甲端", a.p], ["乙端", b.p]]) {
      await p.waitForFunction(
        () =>
          document.body.innerText.includes("并发甲AAA") &&
          document.body.innerText.includes("并发乙BBB"),
        null,
        { timeout: 60000 },
      );
      check(`联机并发合并 ${label} 双标记齐`, true);
    }
    // 乙端离线编辑 → 甲端在线编辑 → 乙端恢复合并
    await b.c.setOffline(true);
    const bEd = b.p.locator(".bn-editor .bn-block-content").first();
    await bEd.click();
    await b.p.keyboard.press("End");
    await b.p.keyboard.type("离线乙OFFB");
    const aEd = a.p.locator(".bn-editor .bn-block-content").first();
    await aEd.click();
    await a.p.keyboard.press("End");
    await a.p.keyboard.type("在线甲ONA");
    await b.c.setOffline(false);
    for (const [label, p] of [["甲端", a.p], ["乙端", b.p]]) {
      await p.waitForFunction(
        () =>
          document.body.innerText.includes("离线乙OFFB") &&
          document.body.innerText.includes("在线甲ONA"),
        null,
        { timeout: 90000 },
      );
      check(`联机离线恢复合并 ${label} 双标记齐`, true);
    }
    await a.c.close();
    await b.c.close();
  } finally {
    srv.kill("SIGTERM");
    await new Promise((r) => setTimeout(r, 800));
    rmSync(dataDir, { recursive: true, force: true });
  }
} catch (e) {
  check("verify-large 执行", false, String(e?.message ?? e).slice(0, 600));
  if (page) {
    await page.screenshot({ path: "/tmp/verify-large-fail.png" }).catch(() => {});
    console.log("screenshot: /tmp/verify-large-fail.png");
    const dump = await page
      .evaluate(() => ({
        title: document.querySelector(".page-title")?.value,
        treeRows: [...document.querySelectorAll("[data-page-id]")].map(
          (el) => el.textContent?.slice(0, 40),
        ),
        body: document.body.innerText.slice(0, 800),
      }))
      .catch(() => null);
    console.log("dump:", JSON.stringify(dump, null, 1));
  }
} finally {
  if (browser) await browser.close().catch(() => {});
  try { if (server) process.kill(-server.pid, "SIGTERM"); } catch {}
}
const failed = results.filter((r) => !r.ok);
console.log(`\nverify-large: ${results.length - failed.length}/${results.length} PASS`);
process.exit(failed.length ? 1 : 0);
