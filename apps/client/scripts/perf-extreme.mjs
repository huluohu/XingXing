// 极端形态量测（性能专项收官补测）：不报平均、报 p95 与最差值。
// 1. 大页 5000/20000 块：打开、滚动帧（p95/最差）、编辑输入延迟
//    （含 IME 组合态模拟）、保存、搜索命中延迟。
// 2. 多级嵌套：10 层深页面树展开/折叠/滚动；单节点 1000 子页展开
//    渲染与滚动、改父级耗时；服务端 10 层深私有页权限判定
//    doc-get/search p95/最差。
// 3. 数据库 5000 行 × 20 属性：表格/看板/筛选/排序/汇总 p95/最差。
// 4. 附件 1000 个（混合大小、含重复）：上传去重命中率与落盘占用、
//    存储盘点（列表）耗时、孤儿回收扫描耗时。
// 用法：先 npm run build && npm run build:server，再
//   node apps/client/scripts/perf-extreme.mjs
//   PERF_SCALE=ci  缩小档（1000/4000 块、200 子页、500 行、200 附件）
//   PERF_PORT=4179 客户端 preview 端口；PERF_OUT=path.json 结果落盘
import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import { writeFileSync, mkdtempSync, mkdirSync, rmSync, readdirSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import os from "node:os";
import path from "node:path";
import { stats, fmtMs, fmtBytes } from "./perf-seed.mjs";

const require = createRequire(process.env.PLAYWRIGHT_ANCHOR || "/home/hatch/workspace/verify-lab/anchor.js");
const { chromium } = require("playwright");
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const PORT = Number(process.env.PERF_PORT || 4173);
const BASE = `http://127.0.0.1:${PORT}`;
const CI = process.env.PERF_SCALE === "ci";
const S = CI
  ? { big1: 1000, big2: 4000, children: 200, rows: 500, attachments: 200 }
  : { big1: 5000, big2: 20000, children: 1000, rows: 5000, attachments: 1000 };
const R = { scale: CI ? "ci" : "full", ...S, env: { cpu: os.cpus()[0]?.model, cores: os.cpus().length } };
const log = (s) => console.log(s);
const show = (label, samples) => {
  const st = stats(samples);
  log(`${label}: n=${st.n} p50=${fmtMs(st.p50)} p95=${fmtMs(st.p95)} max=${fmtMs(st.max)}`);
  return st;
};
log(`[perf-extreme] scale=${R.scale} big=${S.big1}/${S.big2} children=${S.children} rows=${S.rows} attachments=${S.attachments}`);

const server = spawn(path.join(root, "node_modules/.bin/vite"),
  ["preview", "--port", String(PORT), "--strictPort", "--host", "127.0.0.1", "--bypass-lock"],
  { cwd: path.join(root, "apps/client"), stdio: "ignore", detached: true });
async function waitServer() {
  for (let i = 0; i < 80; i++) {
    try { const r = await fetch(BASE); if (r.ok) return; } catch {}
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error("preview server not up");
}
const stage = async (name, fn) => {
  const t0 = Date.now();
  try { const out = await fn(); log(`[stage] ${name} ok (${fmtMs(Date.now() - t0)})`); return out; }
  catch (e) {
    log(`[stage] ${name} FAILED (${fmtMs(Date.now() - t0)}): ${e.message?.slice(0, 300)}`);
    R.errors = [...(R.errors ?? []), { stage: name, error: String(e.message ?? e).slice(0, 500) }];
    return null;
  }
};

let browser;
try {
  await waitServer();
  browser = await chromium.launch({ args: ["--enable-precise-memory-info"] });
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  page.setDefaultTimeout(300000);
  page.on("pageerror", (e) => log(`PAGEERROR ${e.message.slice(0, 200)}`));
  await page.goto(BASE, { waitUntil: "commit" });
  await page.waitForFunction(() => window.__xxStorage, null, { timeout: 60000 });

  /* ---------- 种子：大页×2 / 10 层深树 / 1000 子页 / 5000×20 数据库 ---------- */
  const ids = await stage("seed", () => page.evaluate(async (S) => {
    const s = window.__xxStorage;
    let ws = null;
    for (let i = 0; i < 100 && !ws; i++) {
      try { ws = await s.getWorkspace(); } catch { /* 未初始化完 */ }
      if (!ws) await new Promise((r) => setTimeout(r, 300));
    }
    if (!ws) ws = await s.createWorkspace("极端量测");
    const db = await new Promise((resolve, reject) => {
      const req = indexedDB.open("xingxing");
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    const putAll = (store, rows) => new Promise((resolve, reject) => {
      const tx = db.transaction(store, "readwrite");
      const os_ = tx.objectStore(store);
      for (const r of rows) os_.put(r);
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
    });
    const uid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
    const now = Date.now();
    const meta = (id, parentId, kind, databaseId, title, sortOrder) => ({
      id, workspaceId: ws.id, parentId, kind, databaseId, title,
      icon: null, cover: null, tags: [], sourceUrl: null,
      snapshotAttachmentId: null, pdfAttachmentId: null, visibility: "workspace",
      sortOrder, createdAt: now, updatedAt: now, deletedAt: null,
    });
    const block = (id, text) => ({
      id, type: "paragraph", props: {},
      content: [{ type: "text", text, styles: {} }], children: [],
    });
    const pages = [], docs = [];
    const bigIds = {};
    for (const [key, n, base] of [["big1", S.big1, 100000], ["big2", S.big2, 200000]]) {
      const id = uid(base);
      bigIds[key] = id;
      pages.push(meta(id, null, "page", null, `极端大页${n}块`, base));
      const content = [];
      for (let i = 0; i < n; i++) {
        content.push(block(uid(base + 1 + i),
          `第${i + 1}块：极端形态量测段落，含专属标记词玄武岩${n}号与中文正文若干字。`));
      }
      docs.push({ pageId: id, content, updatedAt: now });
    }
    // 10 层深：主链每层 1 节点 + 2 个兄弟页
    let parent = null, deepLeaf = null;
    const deepIds = [];
    for (let level = 0; level < 10; level++) {
      const id = uid(300000 + level * 10);
      deepIds.push(id);
      pages.push(meta(id, parent, "page", null, `深层L${level + 1}`, level));
      docs.push({ pageId: id, content: [block(uid(300500 + level), `第${level + 1}层正文`)], updatedAt: now });
      for (let k = 1; k <= 2; k++) {
        const sid = uid(300000 + level * 10 + k);
        pages.push(meta(sid, parent, "page", null, `深层L${level + 1}兄弟${k}`, 100 + k));
        docs.push({ pageId: sid, content: [block(uid(300600 + level * 10 + k), "兄弟页正文")], updatedAt: now });
      }
      parent = id; deepLeaf = id;
    }
    // 单节点多子页
    const wideId = uid(400000);
    pages.push(meta(wideId, null, "page", null, `宽节点${S.children}子页`, 400000));
    docs.push({ pageId: wideId, content: [block(uid(400001), "宽节点正文")], updatedAt: now });
    for (let i = 0; i < S.children; i++) {
      const id = uid(410000 + i);
      pages.push(meta(id, wideId, "page", null, `子页${i + 1}`, i));
      docs.push({ pageId: id, content: [block(uid(420000 + i), `子页${i + 1}正文`)], updatedAt: now });
    }
    // 数据库 5000 行 × 20 属性（多类型轮换）
    const dbId = uid(500000);
    pages.push(meta(dbId, null, "database", null, "极端数据库", 500000));
    docs.push({ pageId: dbId, content: [block(uid(500001), "极端数据库说明")], updatedAt: now });
    const types = ["text", "number", "select", "date", "checkbox", "multiSelect", "url"];
    const properties = [];
    for (let i = 0; i < 20; i++) {
      const type = types[i % types.length];
      const p = { id: `xp-${i}`, name: `属性${i + 1}${type}`, type, width: 120, hidden: false };
      if (type === "select" || type === "multiSelect") {
        p.options = [0, 1, 2].map((k) => ({ id: `xo-${i}-${k}`, name: `选项${k}`, color: "gray" }));
      }
      properties.push(p);
    }
    const def = {
      pageId: dbId, titleWidth: 260, filters: [], sorts: [], groupBy: null,
      views: [
        { id: "xv-table", name: "表格", type: "table", filters: [], sorts: [], groupBy: null, datePropertyId: null, hidden: [] },
        { id: "xv-kanban", name: "看板", type: "kanban", filters: [], sorts: [], groupBy: "xp-2", datePropertyId: null, hidden: [] },
        { id: "xv-gallery", name: "画廊", type: "gallery", filters: [], sorts: [], groupBy: null, datePropertyId: null, hidden: [] },
      ],
      activeViewId: "xv-table", properties,
    };
    const rowValues = [];
    for (let i = 0; i < S.rows; i++) {
      const id = uid(510000 + i);
      pages.push(meta(id, null, "row", dbId, `极端行${i + 1}`, i));
      docs.push({ pageId: id, content: [block(uid(520000 + i), `行正文${i + 1}`)], updatedAt: now });
      const values = {};
      for (let j = 0; j < 20; j++) {
        const type = types[j % types.length];
        values[`xp-${j}`] =
          type === "number" ? (i * 37 + j) % 1000
          : type === "select" ? `xo-${j}-${i % 3}`
          : type === "multiSelect" ? [`xo-${j}-${i % 3}`, `xo-${j}-${(i + 1) % 3}`]
          : type === "date" ? `2026-${String((i % 12) + 1).padStart(2, "0")}-15`
          : type === "checkbox" ? i % 2 === 0
          : type === "url" ? `https://example.com/${i}`
          : `文本值${i}-${j}`;
      }
      rowValues.push({ rowPageId: id, databaseId: dbId, values, sortOrder: i });
    }
    for (let i = 0; i < pages.length; i += 1000) await putAll("pages", pages.slice(i, i + 1000));
    for (let i = 0; i < docs.length; i += 500) await putAll("docs", docs.slice(i, i + 500));
    await putAll("databases", [def]);
    for (let i = 0; i < rowValues.length; i += 1000) await putAll("row_values", rowValues.slice(i, i + 1000));
    return { wsId: ws.id, bigIds, deepIds, deepLeaf, wideId, dbId, totalPages: pages.length };
  }, S));
  log(`seeded pages=${ids.totalPages}`);
  await page.reload({ waitUntil: "commit" });
  await page.waitForFunction(() => window.__xxStorage, null, { timeout: 60000 });
  // 等索引构建完（搜索量测要在全量就绪后）
  await page.waitForFunction(
    () => window.__xxSearchStats && !window.__xxSearchStats.building,
    null, { timeout: 600000 },
  ).catch(() => log("index build wait timeout (continuing)"));

  const clickTreePage = (id) => page.evaluate(async (pageId) => {
    const tree = document.querySelector(".page-tree");
    const find = () => document.querySelector(`[data-page-id="${pageId}"]`);
    if (tree) tree.scrollTop = 0;
    for (let guard = 0; guard < 400 && !find(); guard++) {
      if (!tree) break;
      tree.scrollTop += tree.clientHeight;
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    }
    find()?.click();
    return Boolean(find());
  }, id);
  const scrollFrames = (selector, steps = 60) => page.evaluate(async ({ selector, steps }) => {
    const el = document.querySelector(selector);
    if (!el) return null;
    el.scrollTop = 0;
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const frames = [];
    let last = performance.now();
    for (let i = 0; i < steps; i++) {
      el.scrollTop += el.clientHeight * 0.9;
      const fired = await Promise.race([
        new Promise((r) => requestAnimationFrame(() => r(true))),
        new Promise((r) => setTimeout(() => r(false), 3000)),
      ]);
      const t = performance.now();
      frames.push(t - last);
      last = t;
      if (!fired) break; // rAF 3s 未触发：主线程卡死，帧时即下限
    }
    return frames;
  }, { selector, steps });

  /* ---------- 1. 大页 ---------- */
  for (const [key, n] of [["big1", S.big1], ["big2", S.big2]]) {
    await stage(`bigpage-${n}`, async () => {
      const out = {};
      const t0 = Date.now();
      await clickTreePage(ids.bigIds[key]);
      // 打开口径与 perf-client 一致：首屏可编辑即就绪。大页分段挂载
      // 后全量块永不进 DOM（段外占位），等全量等于量旧崩点本身；
      // domBlocks/mountedSegments 一并记录，DOM 有界可核对。
      await page.waitForFunction(
        (expected) =>
          document.querySelectorAll(".bn-block-outer, [data-node-type='blockOuter']").length >= expected * 0.95 ||
          (document.querySelector("[data-testid='large-page-editor']") &&
            document.querySelectorAll(".bn-editor [data-content-type]").length > 0),
        n, { timeout: 300000 },
      ).catch(() => {});
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
      out.openMs = Date.now() - t0;
      out.domNodes = await page.evaluate(() => document.querySelectorAll("*").length);
      out.domBlocks = await page.evaluate(
        () => document.querySelectorAll(".bn-editor [data-content-type]").length,
      );
      out.mountedSegments = await page.evaluate(() =>
        Number(document.querySelector("[data-testid='large-page-editor']")?.dataset.mountedSegments ?? 0),
      );
      out.heapMB = await page.evaluate(() => performance.memory?.usedJSHeapSize / 1048576);
      log(`big page ${n} blocks open: ${fmtMs(out.openMs)} DOM=${out.domNodes} domBlocks=${out.domBlocks} mountedSegments=${out.mountedSegments} heap=${out.heapMB?.toFixed(0)}MB`);
      const frames = await scrollFrames(".editor-scroll", 40);
      if (frames) {
        out.scroll = show(`big page ${n} scroll frame`, frames);
        out.scrollFps = frames.length / (frames.reduce((a, b) => a + b, 0) / 1000);
        log(`big page ${n} scroll fps=${out.scrollFps.toFixed(1)}`);
      }
      // 编辑输入延迟：聚焦首块，逐字输入量按键→上屏（mutation+2rAF）
      await page.evaluate(() => { document.querySelector(".editor-scroll").scrollTop = 0; });
      const editable = await page.$(".bn-editor [contenteditable='true'], .ProseMirror[contenteditable='true']");
      if (editable) {
        await editable.click();
        await page.keyboard.press("End");
        const lat = [];
        for (const ch of "极端形态输入延迟量测中文") {
          const t = Date.now();
          await page.keyboard.type(ch);
          await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
          lat.push(Date.now() - t);
        }
        out.inputLatency = show(`big page ${n} input latency`, lat);
        // IME 组合态模拟：CDP imeSetComposition + commit
        const cdp = await ctx.newCDPSession(page);
        const imeLat = [];
        for (const text of ["玄", "玄武", "玄武岩"]) {
          const t = Date.now();
          await cdp.send("Input.imeSetComposition", { text, selectionStart: text.length, selectionEnd: text.length });
          await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
          imeLat.push(Date.now() - t);
        }
        const tCommit = Date.now();
        await cdp.send("Input.insertText", { text: "玄武岩" });
        await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
        imeLat.push(Date.now() - tCommit);
        out.imeLatency = show(`big page ${n} IME composition latency`, imeLat);
      } else log(`big page ${n}: editable not found, input latency skipped`);
      // 保存耗时：整页 savePageDoc（含快照节流/链接提取/索引调度）
      out.save = await page.evaluate(async (pageId) => {
        const s = window.__xxStorage;
        const doc = await s.getPageDoc(pageId);
        const samples = [];
        for (let i = 0; i < 5; i++) {
          const t = performance.now();
          await s.savePageDoc({ ...doc, updatedAt: Date.now() });
          samples.push(performance.now() - t);
        }
        return samples;
      }, ids.bigIds[key]).then((samples) => show(`big page ${n} savePageDoc`, samples));
      // 搜索命中该页延迟（专属标记词）
      out.search = await page.evaluate(async (q) => {
        const s = window.__xxStorage;
        const samples = [];
        let hits = 0;
        for (let i = 0; i < 10; i++) {
          const t = performance.now();
          const r = await s.searchPages(q);
          samples.push(performance.now() - t);
          hits = r.length;
        }
        return { samples, hits };
      }, `玄武岩${n}号`).then(({ samples, hits }) => {
        log(`big page ${n} search hits=${hits}`);
        return show(`big page ${n} search hit latency`, samples);
      });
      R[key] = out;
    });
  }

  /* ---------- 2. 嵌套树 / 宽节点 ---------- */
  await stage("deep-tree", async () => {
    const out = {};
    // 展开 10 层：逐层点展开箭头（找行内 toggle）
    const expandSamples = [];
    for (const id of ids.deepIds) {
      const t = Date.now();
      await page.evaluate((pageId) => {
        const row = document.querySelector(`[data-page-id="${pageId}"]`);
        const toggle = row?.querySelector("button, .tree-toggle, [class*='toggle'], [class*='chevron']");
        toggle?.click();
      }, id);
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
      expandSamples.push(Date.now() - t);
    }
    out.expand = show("deep tree expand per level", expandSamples);
    out.domRows = await page.evaluate(() => document.querySelectorAll(".page-tree .tree-row").length);
    const frames = await scrollFrames(".page-tree", 40);
    if (frames) out.scroll = show("deep tree scroll frame", frames);
    // 折叠根层
    const t = Date.now();
    await page.evaluate((pageId) => {
      const row = document.querySelector(`[data-page-id="${pageId}"]`);
      row?.querySelector("button, .tree-toggle, [class*='toggle'], [class*='chevron']")?.click();
    }, ids.deepIds[0]);
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    out.collapseMs = Date.now() - t;
    log(`deep tree collapse root: ${fmtMs(out.collapseMs)} domRows=${out.domRows}`);
    R.deepTree = out;
  });

  await stage("wide-node", async () => {
    const out = {};
    const t0 = Date.now();
    await page.evaluate((pageId) => {
      const row = document.querySelector(`[data-page-id="${pageId}"]`);
      row?.querySelector("button, .tree-toggle, [class*='toggle'], [class*='chevron']")?.click();
    }, ids.wideId);
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    out.expandMs = Date.now() - t0;
    out.domRows = await page.evaluate(() => document.querySelectorAll(".page-tree .tree-row").length);
    out.domNodes = await page.evaluate(() => document.querySelectorAll("*").length);
    log(`wide node ${S.children} children expand: ${fmtMs(out.expandMs)} domRows=${out.domRows} DOM=${out.domNodes}`);
    const frames = await scrollFrames(".page-tree", 80);
    if (frames) {
      out.scroll = show(`wide node ${S.children} children tree scroll frame`, frames);
      out.scrollFps = frames.length / (frames.reduce((a, b) => a + b, 0) / 1000);
      log(`wide node scroll fps=${out.scrollFps.toFixed(1)}`);
    }
    // 改父级耗时（拖拽落点等价操作：updatePage parentId + 树重渲染）
    out.reparent = await page.evaluate(async ({ wideId }) => {
      const s = window.__xxStorage;
      const pages = await s.listPages((await s.getWorkspace()).id);
      const child = pages.find((p) => p.parentId === wideId);
      const samples = [];
      for (let i = 0; i < 10; i++) {
        const t = performance.now();
        await s.updatePage(child.id, { parentId: i % 2 ? wideId : null });
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        samples.push(performance.now() - t);
      }
      return samples;
    }, { wideId: ids.wideId }).then((samples) => show("reparent one child (updatePage+2rAF)", samples));
    R.wideNode = out;
  });

  /* ---------- 3. 数据库 5000×20 ---------- */
  await stage("database-wide", async () => {
    const out = {};
    const opens = [];
    const firstWindows = [];
    for (let i = 0; i < 3; i++) {
      await clickTreePage(ids.bigIds.big1);
      await page.waitForTimeout(300);
      const t0 = Date.now();
      await clickTreePage(ids.dbId);
      // 首窗渲染（窗口增量加载 §1.3）：第一批行进 DOM 即算打开
      await page.waitForFunction(
        () => Number(document.querySelector(".db-table-scroll")?.dataset.totalRows ?? 0) > 0,
        null, { timeout: 60000 },
      );
      firstWindows.push(Date.now() - t0);
      await page.waitForFunction(
        (n) => Number(document.querySelector(".db-table-scroll")?.dataset.totalRows ?? 0) >= n,
        S.rows, { timeout: 60000 },
      );
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
      opens.push(Date.now() - t0);
    }
    out.tableFirstWindow = show(`database ${S.rows}x20 table first window`, firstWindows);
    out.tableOpen = show(`database ${S.rows}x20 table open (full)`, opens);
    out.domRows = await page.evaluate(() => document.querySelectorAll(".db-table .db-row").length);
    out.domNodes = await page.evaluate(() => document.querySelectorAll("*").length);
    log(`database domRows=${out.domRows} DOM=${out.domNodes}`);
    // 筛选/排序/汇总在数据层量（与 UI 同路径的内存计算口径注明）+ UI 排序一次
    out.dataOps = await page.evaluate(async (dbId) => {
      const s = window.__xxStorage;
      const tLoad = performance.now();
      const data = await s.getDatabase(dbId);
      const loadMs = performance.now() - tLoad;
      const rows = data.rows;
      const run = (fn) => {
        const samples = [];
        for (let i = 0; i < 10; i++) {
          const t = performance.now();
          fn();
          samples.push(performance.now() - t);
        }
        return samples;
      };
      return {
        loadMs, rowCount: rows.length,
        filter: run(() => rows.filter((r) => r.values["xp-2"] === "xo-2-1")),
        sortNum: run(() => [...rows].sort((a, b) => (a.values["xp-1"] ?? 0) - (b.values["xp-1"] ?? 0))),
        sortText: run(() => [...rows].sort((a, b) => String(a.values["xp-0"]).localeCompare(String(b.values["xp-0"]), "zh"))),
        aggregate: run(() => {
          let sum = 0, cnt = 0;
          const groups = new Map();
          for (const r of rows) {
            sum += r.values["xp-1"] ?? 0; cnt += 1;
            const g = r.values["xp-2"];
            groups.set(g, (groups.get(g) ?? 0) + 1);
          }
          return { avg: sum / cnt, groups: groups.size };
        }),
      };
    }, ids.dbId);
    log(`database getDatabase load: ${fmtMs(out.dataOps.loadMs)} rows=${out.dataOps.rowCount}`);
    for (const k of ["filter", "sortNum", "sortText", "aggregate"]) {
      out.dataOps[k] = show(`database ${k} (data layer)`, out.dataOps[k]);
    }
    // 看板 + 画廊打开（等首窗卡片就绪，不再固定 sleep——固定等待
    // 会把已虚拟化的打开时间垫高到等待时长，量不到真实就绪点）
    for (const view of ["kanban", "gallery"]) {
      const t0 = Date.now();
      const clicked = await page.evaluate((v) => {
        const tab = document.querySelector(`.db-view-tab[data-view-type='${v}']`);
        tab?.click();
        return Boolean(tab);
      }, view);
      if (!clicked) { log(`database ${view}: tab not found`); continue; }
      await page.waitForFunction(
        (v) =>
          v === "gallery"
            ? document.querySelectorAll(".db-gallery-card").length > 0
            : document.querySelectorAll(".db-kanban .db-card").length > 0,
        view,
        { timeout: 120000 },
      ).catch(() => {});
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
      out[`${view}OpenMs`] = Date.now() - t0;
      out[`${view}DomNodes`] = await page.evaluate(() => document.querySelectorAll("*").length);
      out[`${view}DomCards`] = await page.evaluate(
        (v) =>
          document.querySelectorAll(
            v === "gallery" ? ".db-gallery-card" : ".db-kanban .db-card",
          ).length,
        view,
      );
      log(`database ${view} open: ${fmtMs(out[`${view}OpenMs`])} DOM=${out[`${view}DomNodes`]} domCards=${out[`${view}DomCards`]}`);
      await page.evaluate(() => document.querySelector(".db-view-tab[data-view-type='table']")?.click());
      await page.waitForTimeout(300);
    }
    R.database = out;
  });
  await browser.close();
  browser = null;
} finally {
  if (browser) await browser.close().catch(() => {});
  try { process.kill(-server.pid, "SIGTERM"); } catch {}
}

/* ---------- 服务端：10 层权限判定 + 1000 附件 ---------- */
await stage("server-extreme", async () => {
  const SPORT = Number(process.env.PERF_SERVER_PORT || 33297);
  const SBASE = `http://127.0.0.1:${SPORT}`;
  const tmpBase = process.env.PERF_TMP || path.join(root, ".perf-tmp");
  mkdirSync(tmpBase, { recursive: true });
  const dataDir = mkdtempSync(path.join(tmpBase, "xx-perf-extreme-"));
  const attachDir = path.join(dataDir, "attachments");
  mkdirSync(attachDir, { recursive: true });
  const srv = spawn("node", ["apps/server/dist/index.js"], {
    cwd: root,
    env: {
      ...process.env, PORT: String(SPORT), HOST: "127.0.0.1",
      PGLITE_DATA_DIR: path.join(dataDir, "pglite"), ATTACHMENT_DIR: attachDir,
      ALLOW_REGISTRATION: "true", LOG_LEVEL: "silent",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let srvLog = "";
  srv.stdout.on("data", (d) => (srvLog += d));
  srv.stderr.on("data", (d) => (srvLog += d));
  const api = async (method, p, token, body, raw) => {
    const r = await fetch(SBASE + p, {
      method,
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(raw ? { "content-type": "application/octet-stream" }
          : body !== undefined ? { "content-type": "application/json" } : {}),
      },
      body: raw ?? (body !== undefined ? JSON.stringify(body) : undefined),
    });
    const data = await r.json().catch(() => ({}));
    return { status: r.status, data };
  };
  try {
    for (let i = 0; i < 240; i++) {
      try { const r = await fetch(`${SBASE}/api/health`); if (r.ok) break; } catch {}
      await new Promise((r) => setTimeout(r, 500));
      if (i === 239) throw new Error("server not up\n" + srvLog.slice(-1000));
    }
    const regOwner = (await api("POST", "/api/auth/register", null,
      { email: "owner@extreme.dev", password: "password-1" })).data;
    const regMember = (await api("POST", "/api/auth/register", null,
      { email: "member@extreme.dev", password: "password-1" })).data;
    const owner = { token: regOwner.tokens.accessToken };
    const member = { token: regMember.tokens.accessToken };
    const wsId = regOwner.user.workspaceId;
    await api("POST", `/api/workspaces/${wsId}/members`, owner.token,
      { email: "member@extreme.dev", role: "member" });
    // 10 层深链，根设 private（仅创建者），叶页含专属词
    let parentId = null, leafId = null, rootId = null;
    for (let level = 0; level < 10; level++) {
      const created = (await api("POST", `/api/workspaces/${wsId}/pages`, owner.token,
        { title: `深层权限L${level + 1}`, parentId })).data.page;
      if (level === 0) rootId = created.id;
      parentId = created.id; leafId = created.id;
      await api("PUT", `/api/pages/${created.id}/doc`, owner.token, {
        content: [{ id: `b${level}`, type: "paragraph", props: {},
          content: [{ type: "text", text: `深层正文${level} 橄榄石标记`, styles: {} }], children: [] }],
      });
    }
    const vis = await api("PUT", `/api/pages/${rootId}/permissions`, owner.token, { visibility: "private", grants: [] });
    log(`set root private: status=${vis.status}`);
    const timed = async (label, fn, n = 20) => {
      const samples = [];
      let last;
      for (let i = 0; i < n; i++) {
        const t = Date.now();
        last = await fn();
        samples.push(Date.now() - t);
      }
      log(`${label} lastStatus=${last?.status}`);
      return show(label, samples);
    };
    R.serverPermission = {
      ownerDocGet: await timed("server 10-deep owner doc-get",
        () => api("GET", `/api/pages/${leafId}/doc`, owner.token)),
      memberDocGet: await timed("server 10-deep private member doc-get (denied)",
        () => api("GET", `/api/pages/${leafId}/doc`, member.token)),
      memberSearch: await timed("server search filter private deep page (member)",
        () => api("GET", `/api/workspaces/${wsId}/search?q=${encodeURIComponent("橄榄石")}`, member.token)),
      ownerSearch: await timed("server search hit private deep page (owner)",
        () => api("GET", `/api/workspaces/${wsId}/search?q=${encodeURIComponent("橄榄石")}`, owner.token)),
    };
    const memberHits = (await api("GET",
      `/api/workspaces/${wsId}/search?q=${encodeURIComponent("橄榄石")}`, member.token)).data;
    log(`member search hits=${JSON.stringify(memberHits).slice(0, 200)}`);

    // 附件 1000：混合大小（10KB–500KB），50% 重复内容
    const sizes = [10, 50, 100, 250, 500].map((k) => k * 1024);
    const uniqueCount = Math.floor(S.attachments / 2);
    const payloads = [];
    let logicalBytes = 0;
    for (let i = 0; i < S.attachments; i++) {
      const u = i % uniqueCount;
      const size = sizes[u % sizes.length];
      const buf = Buffer.alloc(size, u % 251);
      buf.writeUInt32LE(u, 0);
      payloads.push(buf);
      logicalBytes += size;
    }
    const uploadSamples = [];
    const tUpload = Date.now();
    for (const buf of payloads) {
      const t = Date.now();
      const r = await api("POST", `/api/workspaces/${wsId}/attachments`, owner.token, undefined, buf);
      if (r.status >= 300) throw new Error(`upload ${r.status} ${JSON.stringify(r.data).slice(0, 200)}`);
      uploadSamples.push(Date.now() - t);
    }
    const uploadTotalMs = Date.now() - tUpload;
    let diskBytes = 0, fileCount = 0;
    const walk = (dir) => {
      for (const name of readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, name.name);
        if (name.isDirectory()) walk(p);
        else { diskBytes += statSync(p).size; fileCount += 1; }
      }
    };
    walk(attachDir);
    const statsSamples = [];
    let storage = null;
    for (let i = 0; i < 5; i++) {
      const t = Date.now();
      storage = (await api("GET", `/api/workspaces/${wsId}/storage`, owner.token)).data.storage;
      statsSamples.push(Date.now() - t);
    }
    const orphanCat = storage.categories.find((c) => c.key === "orphans");
    const tClean = Date.now();
    const cleaned = (await api("POST", `/api/workspaces/${wsId}/storage/cleanup`, owner.token,
      { orphanAttachments: true, orphanGraceHours: 0 })).data;
    const cleanupMs = Date.now() - tClean;
    R.serverAttachments = {
      count: S.attachments, uniqueCount, logicalBytes, diskBytes, fileCount,
      dedupHitRate: 1 - fileCount / S.attachments,
      uploadTotalMs, upload: show("attachment upload per file", uploadSamples),
      storageStats: show("storage inventory (attachment list)", statsSamples),
      orphanCategory: orphanCat, cleanupMs, cleanupResult: cleaned.result,
    };
    log(`attachments logical=${fmtBytes(logicalBytes)} disk=${fmtBytes(diskBytes)} files=${fileCount}/${S.attachments} dedupHit=${(R.serverAttachments.dedupHitRate * 100).toFixed(1)}% uploadTotal=${fmtMs(uploadTotalMs)} orphanCleanup=${fmtMs(cleanupMs)} result=${JSON.stringify(cleaned.result)}`);
  } finally {
    srv.kill("SIGTERM");
    await new Promise((r) => setTimeout(r, 1000));
    if (!process.env.PERF_KEEP) rmSync(dataDir, { recursive: true, force: true });
  }
});

log("\n=== perf-extreme summary ===");
log(JSON.stringify(R, null, 2));
if (process.env.PERF_OUT) writeFileSync(process.env.PERF_OUT, JSON.stringify(R, null, 2));
if (R.errors?.length) process.exitCode = 1;
