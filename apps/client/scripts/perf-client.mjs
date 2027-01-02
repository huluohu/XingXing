// 单机客户端性能基线量测：种子直灌 IndexedDB（perf-seed.mjs 确定性语料），
// 量冷/热启动、搜索索引构建与三类查询、5000 块大页、数据库表格/筛选/排序/
// 看板、导出 ZIP、IndexedDB 占用、页面树展开与滚动帧率。
// 用法：先 npm run build，再 node apps/client/scripts/perf-client.mjs
//   PERF_SCALE=ci        缩小到 1000 页 / 500 行 / 1000 块（CI 防回归）
//   PERF_PAGES/PERF_ROWS/PERF_BIG_BLOCKS  单项覆盖
//   PERF_OUT=path.json   结果 JSON 落盘（缺省只打印）
//   PERF_PORT=4173       vite preview 端口
// 说明：种子直灌绕过逐页保存路径（那条路的吞吐在 perf-server 的导入量测里
// 有对应数字）；索引构建走真实 reload 触发的 Worker 全量建索引。
import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import { writeFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import os from "node:os";
import path from "node:path";
import {
  scaleFromEnv, layout, pageAt, bigPage, databasePage, rowAt,
  SEARCH_QUERIES, PROP, OPT, stats, fmtMs, fmtBytes,
} from "./perf-seed.mjs";

const require = createRequire(process.env.PLAYWRIGHT_ANCHOR || "/home/hatch/workspace/verify-lab/anchor.js");
const { chromium } = require("playwright");
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const PORT = Number(process.env.PERF_PORT || 4173);
const BASE = `http://127.0.0.1:${PORT}`;
const { scale, pages: PAGES, rows: ROWS, bigBlocks: BIG } = scaleFromEnv();
const lay = layout(PAGES);

const R = {
  env: {
    cpu: os.cpus()[0]?.model, cores: os.cpus().length,
    memGB: +(os.totalmem() / 1073741824).toFixed(1),
    node: process.version, platform: `${os.platform()} ${os.arch()}`,
  },
  scale, pages: PAGES, rows: ROWS, bigBlocks: BIG,
  totalPagesInWorkspace: PAGES + 2 + ROWS,
};
const log = (s) => console.log(s);
log(`[perf-client] scale=${scale} pages=${PAGES} rows=${ROWS} bigBlocks=${BIG}`);
log(`[perf-client] env cpu=${R.env.cpu} cores=${R.env.cores} mem=${R.env.memGB}GB node=${R.env.node}`);

// 直调 vite bin：npm workspace 转发会吞掉 --port/--host 的 flag 名。
const server = spawn(path.join(root, "node_modules/.bin/vite"),
  ["preview", "--port", String(PORT), "--strictPort", "--host", "127.0.0.1", "--bypass-lock"], {
    cwd: path.join(root, "apps/client"), stdio: "ignore", detached: true,
  });
async function waitServer() {
  for (let i = 0; i < 80; i++) {
    try { const r = await fetch(BASE); if (r.ok) return; } catch {}
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error("preview server not up");
}

const stage = async (name, fn) => {
  const t0 = Date.now();
  try {
    const out = await fn();
    log(`[stage] ${name} ok (${fmtMs(Date.now() - t0)})`);
    return out;
  } catch (e) {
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
  // 导出优先 showSaveFilePicker 选位置；性能脚本量 ZIP 走下载降级路径
  await page.addInitScript(() => { delete window.showSaveFilePicker; });
  page.setDefaultTimeout(240000);
  page.on("pageerror", (e) => log(`PAGEERROR ${e.message.slice(0, 200)}`));

  const heapMB = () =>
    page.evaluate(() => (performance.memory ? performance.memory.usedJSHeapSize / 1048576 : null));
  const domNodes = () => page.evaluate(() => document.querySelectorAll("*").length);
  const treeRows = () => page.evaluate(() => document.querySelectorAll(".page-tree .tree-row").length);
  // 虚拟滚动：目标行可能不在 DOM，逐屏滚动页面树直到行渲染再点击
  const clickTreePage = (id) =>
    page.evaluate(async (pageId) => {
      const tree = document.querySelector(".page-tree");
      const find = () => document.querySelector(`[data-page-id="${pageId}"]`);
      tree.scrollTop = 0;
      for (let guard = 0; guard < 200 && !find(); guard++) {
        tree.scrollTop += tree.clientHeight;
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      }
      find()?.click();
    }, id);

  /* ---------- 空工作区首载（基线） ---------- */
  await stage("empty-first-load", async () => {
    const t0 = Date.now();
    await page.goto(BASE, { waitUntil: "commit" });
    await page.waitForSelector(".empty-state img");
    R.emptyFirstLoadMs = Date.now() - t0;
    log(`empty workspace first load: ${fmtMs(R.emptyFirstLoadMs)}`);
  });

  /* ---------- 种子直灌 IndexedDB ---------- */
  let rawTextBytes = 0;
  await stage("seed-idb", async () => {
    const t0 = Date.now();
    const putChunk = (chunk) =>
      page.evaluate(async (c) => {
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
        await new Promise((resolve, reject) => {
          const stores = ["pages", "docs", ...(c.rowValues?.length ? ["row_values"] : []), ...(c.def ? ["databases"] : [])];
          const tx = db.transaction(stores, "readwrite");
          for (const p of c.pages) tx.objectStore("pages").put({ ...p, workspaceId: ws.id });
          for (const d of c.docs) tx.objectStore("docs").put(d);
          for (const rv of c.rowValues ?? []) tx.objectStore("row_values").put(rv);
          if (c.def) tx.objectStore("databases").put(c.def);
          tx.oncomplete = resolve;
          tx.onerror = () => reject(tx.error);
        });
        db.close();
      }, chunk);
    const docOf = (p) => ({ pageId: p.meta.id, content: p.content, yjsState: null, updatedAt: p.meta.updatedAt });

    for (let start = 0; start < PAGES; start += 250) {
      const chunk = { pages: [], docs: [] };
      for (let i = start; i < Math.min(PAGES, start + 250); i++) {
        const p = pageAt(i, PAGES);
        rawTextBytes += p.rawTextBytes;
        chunk.pages.push(p.meta);
        chunk.docs.push(docOf(p));
      }
      await putChunk(chunk);
    }
    const big = bigPage(PAGES, BIG);
    const dbp = databasePage(PAGES);
    rawTextBytes += big.rawTextBytes;
    await putChunk({ pages: [big.meta, dbp.meta], docs: [docOf(big), docOf(dbp)], def: dbp.def });
    for (let start = 0; start < ROWS; start += 500) {
      const chunk = { pages: [], docs: [], rowValues: [] };
      for (let i = start; i < Math.min(ROWS, start + 500); i++) {
        const r = rowAt(i, PAGES);
        chunk.pages.push(r.meta);
        chunk.docs.push(docOf(r));
        chunk.rowValues.push({ rowPageId: r.meta.id, databaseId: lay.dbPageId, values: r.values, sortOrder: r.sortOrder });
      }
      await putChunk(chunk);
    }
    R.seedMs = Date.now() - t0;
    R.rawTextBytes = rawTextBytes;
    log(`seeded ${R.totalPagesInWorkspace} pages in ${fmtMs(R.seedMs)}, raw text ${fmtBytes(rawTextBytes)} (avg ${fmtBytes(rawTextBytes / PAGES)}/page)`);
  });

  /* ---------- 种子后首载：冷启动（索引未建，后台构建） ---------- */
  let reloadStart = 0;
  await stage("cold-start-seeded", async () => {
    reloadStart = Date.now();
    await page.reload({ waitUntil: "commit" });
    await page.waitForSelector(".page-title");
    await page.waitForFunction(() => document.querySelectorAll(".page-tree .tree-row").length > 0);
    R.coldStartMs = Date.now() - reloadStart;
    R.treeRowsCollapsed = await treeRows();
    R.domNodesStartup = await domNodes();
    R.heapStartupMB = await heapMB();
    log(`cold start (seeded, index not built) → title+tree: ${fmtMs(R.coldStartMs)}, tree rows=${R.treeRowsCollapsed}, DOM=${R.domNodesStartup}, heap=${R.heapStartupMB?.toFixed(0)}MB`);
  });

  /* ---------- 索引构建 + 首次搜索 ---------- */
  await stage("index-build", async () => {
    const first = await page.evaluate(async () => {
      const t0 = performance.now();
      const hits = await window.__mgStorage.searchPages("紫石英137号");
      return { ms: performance.now() - t0, hits: hits.length };
    });
    R.firstSearchMs = first.ms;
    R.firstSearchFromReloadMs = Date.now() - reloadStart;
    log(`first search (index may still be building): ${fmtMs(first.ms)} hits=${first.hits}, ${fmtMs(R.firstSearchFromReloadMs)} after reload start`);
    // 等全量构建完成再量搜索延迟（分片构建期间结果不完整）
    await page.waitForFunction(
      () => window.__mgSearchStats && !window.__mgSearchStats.building,
      null,
      { timeout: 600000 },
    );
    R.indexReadyFromReloadMs = Date.now() - reloadStart;
    R.searchStats = await page.evaluate(() => window.__mgSearchStats ?? null);
    log(`index fully ready ${fmtMs(R.indexReadyFromReloadMs)} after reload start; worker buildMs=${R.searchStats?.buildMs} indexedPages=${R.searchStats?.indexedPages} termCount=${R.searchStats?.termCount}`);
  });

  /* ---------- 搜索延迟：中文词 / 拼音全拼 / 首字母，各 20 ---------- */
  await stage("search-latency", async () => {
    R.search = {};
    for (const [cat, queries] of Object.entries(SEARCH_QUERIES)) {
      const timings = await page.evaluate(async (qs) => {
        // 预热 3 次
        for (const q of qs.slice(0, 3)) await window.__mgStorage.searchPages(q);
        const out = [];
        for (const q of qs) {
          const t0 = performance.now();
          const hits = await window.__mgStorage.searchPages(q);
          out.push({ q, ms: performance.now() - t0, hits: hits.length });
        }
        return out;
      }, queries);
      const s = stats(timings.map((t) => t.ms));
      R.search[cat] = { ...s, zeroHitQueries: timings.filter((t) => t.hits === 0).map((t) => t.q) };
      log(`search ${cat}: p50=${fmtMs(s.p50)} p95=${fmtMs(s.p95)} max=${fmtMs(s.max)} mean=${fmtMs(s.mean)} zeroHit=${R.search[cat].zeroHitQueries.length}`);
    }
  });

  /* ---------- rAF 基线校准（headless 帧率上限） ---------- */
  await stage("raf-baseline", async () => {
    R.rafBaseline = await page.evaluate(async () => {
      const deltas = [];
      let last = performance.now();
      const start = last;
      await new Promise((resolve) => {
        const step = (now) => {
          deltas.push(now - last);
          last = now;
          if (now - start < 2000) requestAnimationFrame(step);
          else resolve();
        };
        requestAnimationFrame(step);
      });
      const frames = deltas.slice(1);
      return { frames: frames.length, fps: frames.length / (frames.reduce((a, b) => a + b, 0) / 1000) };
    });
    log(`rAF idle baseline: fps=${R.rafBaseline.fps.toFixed(1)}`);
  });

  /* ---------- 热重载（索引已落盘）+ 可交互 ---------- */
  await stage("warm-reload", async () => {
    const samples = [];
    for (let i = 0; i < 3; i++) {
      const t0 = Date.now();
      await page.reload({ waitUntil: "commit" });
      await page.waitForSelector(".page-title");
      await page.waitForFunction(() => document.querySelectorAll(".page-tree .tree-row").length > 0);
      samples.push(Date.now() - t0);
    }
    R.warmReloadSamplesMs = samples;
    R.warmReloadMs = stats(samples).p50;
    // 可交互证据：点第二个根页，标题切换
    const t1 = Date.now();
    await clickTreePage(lay.pageId(1));
    await page.waitForFunction(
      (title) => document.querySelector(".page-title")?.value === title,
      pageAt(1, PAGES).meta.title,
    );
    R.clickToOpenPageMs = Date.now() - t1;
    log(`warm reload → title+tree: ${fmtMs(R.warmReloadMs)}; click root page → title switch: ${fmtMs(R.clickToOpenPageMs)}`);
  });

  /* ---------- 大页打开 ---------- */
  await stage("big-page-open", async () => {
    const t0 = Date.now();
    await clickTreePage(lay.bigPageId);
    // 打开口径：首屏可编辑即就绪——小页全块进 DOM，大页（>2000 块）
    // 分段挂载首段就绪（段外占位），不再等全量 DOM（那正是要治的崩点）
    await page.waitForFunction(
      (n) =>
        document.querySelectorAll(".bn-editor [data-content-type]").length >= n ||
        (document.querySelector("[data-testid='large-page-editor']") &&
          document.querySelectorAll(".bn-editor [data-content-type]").length > 0),
      BIG,
      { timeout: 240000 },
    );
    // 等两帧绘制落地
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    R.bigPageOpenMs = Date.now() - t0;
    R.bigPageDomNodes = await domNodes();
    R.bigPageDomBlocks = await page.evaluate(
      () => document.querySelectorAll(".bn-editor [data-content-type]").length,
    );
    R.heapBigPageMB = await heapMB();
    log(`big page (${BIG} blocks) open → first screen editable: ${fmtMs(R.bigPageOpenMs)}, DOM=${R.bigPageDomNodes}, domBlocks=${R.bigPageDomBlocks}, heap=${R.heapBigPageMB?.toFixed(0)}MB`);
    R.bigPageScroll = await page.evaluate(async () => {
      const el = document.querySelector(".editor-scroll");
      el.scrollTop = 0;
      await new Promise((r) => setTimeout(r, 300));
      const deltas = [];
      let last = performance.now();
      const start = last;
      await new Promise((resolve) => {
        const step = (now) => {
          deltas.push(now - last);
          last = now;
          el.scrollTop += 600;
          if (now - start < 3000 && el.scrollTop < el.scrollHeight - el.clientHeight - 10) {
            requestAnimationFrame(step);
          } else resolve();
        };
        requestAnimationFrame(step);
      });
      const frames = deltas.slice(1);
      const sorted = [...frames].sort((a, b) => a - b);
      return {
        frames: frames.length,
        fps: frames.length / (frames.reduce((a, b) => a + b, 0) / 1000),
        frameP50: sorted[Math.floor(sorted.length / 2)],
        longFrames32: frames.filter((d) => d > 32).length,
      };
    });
    log(`big page scroll: fps=${R.bigPageScroll.fps.toFixed(1)} frame p50=${fmtMs(R.bigPageScroll.frameP50)} long>32ms=${R.bigPageScroll.longFrames32}/${R.bigPageScroll.frames}`);
    await page.evaluate(() => { document.querySelector(".editor-scroll").scrollTop = 0; });
  });

  /* ---------- 数据库：首屏 / 排序 / 筛选 / 看板 ---------- */
  const armDomTimer = () =>
    page.evaluate(() => {
      window.__perfT0 = performance.now();
      window.__perfDone = new Promise((resolve) => {
        const obs = new MutationObserver(() => {
          obs.disconnect();
          requestAnimationFrame(() => requestAnimationFrame(() => resolve(performance.now() - window.__perfT0)));
        });
        obs.observe(document.body, { childList: true, subtree: true });
        setTimeout(() => { obs.disconnect(); resolve(-1); }, 120000);
      });
    });
  const readDomTimer = () => page.evaluate(() => window.__perfDone);
  const dbRowCount = () => page.evaluate(() => document.querySelectorAll(".db-table .db-row").length);

  await stage("database-open", async () => {
    const t0 = Date.now();
    await clickTreePage(lay.dbPageId);
    await page.waitForFunction(
      (n) =>
        Number(document.querySelector(".db-table-scroll")?.dataset.totalRows ?? 0) >= n &&
        document.querySelectorAll(".db-table .db-row").length > 0,
      ROWS,
      { timeout: 240000 },
    );
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    R.dbOpenMs = Date.now() - t0;
    R.dbDomNodes = await domNodes();
    R.heapDbMB = await heapMB();
    R.dbDomRows = await page.evaluate(() => document.querySelectorAll(".db-table .db-row").length);
    log(`database table (${ROWS} rows) open → first window rendered: ${fmtMs(R.dbOpenMs)}, DOM rows=${R.dbDomRows}, DOM=${R.dbDomNodes}, heap=${R.heapDbMB?.toFixed(0)}MB`);
  });

  await stage("database-sort", async () => {
    await page.click("button[aria-label='排序']");
    await page.click("text=添加排序");
    await page.waitForSelector("select[aria-label='排序列']");
    await armDomTimer();
    await page.selectOption("select[aria-label='排序列']", PROP.score);
    R.dbSortMs = await readDomTimer();
    await page.keyboard.press("Escape");
    await page.mouse.click(900, 60); // 关弹窗
    log(`database sort by score (${ROWS} rows): ${fmtMs(R.dbSortMs)} (mutation+2rAF)`);
  });

  await stage("database-filter", async () => {
    const expected = Math.floor((ROWS + 1) / 3); // status i%3==2 的行数（近似下取整校验用 waitForFunction 精确值）
    const exact = Array.from({ length: ROWS }, (_, i) => i % 3 === 2).filter(Boolean).length;
    await page.click("button[aria-label='筛选']");
    await page.click("text=添加筛选");
    await page.waitForSelector("select[aria-label='筛选列']");
    await page.selectOption("select[aria-label='筛选列']", PROP.status);
    await page.waitForSelector("select[aria-label='筛选值']");
    const t0 = Date.now();
    await page.selectOption("select[aria-label='筛选值']", OPT.done);
    await page.waitForFunction(
      (n) => Number(document.querySelector(".db-table-scroll")?.dataset.totalRows ?? -1) === n,
      exact,
      { timeout: 120000 },
    );
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    R.dbFilterMs = Date.now() - t0;
    R.dbFilterRows = exact;
    log(`database filter status=已完成: ${ROWS}→${exact} rows in ${fmtMs(R.dbFilterMs)} (expected≈${expected})`);
    // 清筛选+排序，恢复全量
    await page.mouse.click(900, 60);
    await page.click("button[aria-label='移除筛选']");
    await page.waitForFunction((n) => Number(document.querySelector(".db-table-scroll")?.dataset.totalRows ?? -1) === n, ROWS, { timeout: 120000 });
    const rmSort = await page.$("button[aria-label='移除排序']");
    if (rmSort) {
      await rmSort.click();
      await page.waitForTimeout(300);
    }
    log(`database restored to ${ROWS} logical rows, DOM rows=${await dbRowCount()}`);
  });

  await stage("database-kanban", async () => {
    const t0 = Date.now();
    await page.click(".db-view-tab[data-view-type='kanban']");
    await page.waitForFunction(
      (n) =>
        Number(document.querySelector(".db-kanban")?.dataset.totalCards ?? 0) >= n &&
        document.querySelectorAll(".db-kanban .db-card").length > 0,
      ROWS,
      { timeout: 240000 },
    );
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    R.dbKanbanMs = Date.now() - t0;
    R.dbKanbanDomNodes = await domNodes();
    R.dbKanbanDomCards = await page.evaluate(() => document.querySelectorAll(".db-kanban .db-card").length);
    log(`database kanban (${ROWS} cards): ${fmtMs(R.dbKanbanMs)}, DOM cards=${R.dbKanbanDomCards}, DOM=${R.dbKanbanDomNodes}`);
    await page.click(".db-view-tab[data-view-type='table']");
    await page.waitForFunction((n) => Number(document.querySelector(".db-table-scroll")?.dataset.totalRows ?? 0) >= n, ROWS, { timeout: 240000 });
  });

  await stage("database-gallery", async () => {
    const t0 = Date.now();
    await page.click(".db-view-tab[data-view-type='gallery']");
    await page.waitForFunction(
      (n) =>
        Number(document.querySelector("[data-testid='gallery-view']")?.dataset.totalCards ?? 0) >= n &&
        document.querySelectorAll(".db-gallery-card").length > 0,
      ROWS,
      { timeout: 240000 },
    );
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    R.dbGalleryMs = Date.now() - t0;
    R.dbGalleryDomNodes = await domNodes();
    R.dbGalleryDomCards = await page.evaluate(() => document.querySelectorAll(".db-gallery-card").length);
    log(`database gallery (${ROWS} cards): ${fmtMs(R.dbGalleryMs)}, DOM cards=${R.dbGalleryDomCards}, DOM=${R.dbGalleryDomNodes}`);
    await page.click(".db-view-tab[data-view-type='table']");
    await page.waitForFunction((n) => Number(document.querySelector(".db-table-scroll")?.dataset.totalRows ?? 0) >= n, ROWS, { timeout: 240000 });
  });

  /* ---------- IndexedDB 占用 ---------- */
  await stage("idb-usage", async () => {
    R.idb = await page.evaluate(async () => {
      const estimate = navigator.storage?.estimate ? await navigator.storage.estimate() : null;
      const db = await new Promise((resolve, reject) => {
        const req = indexedDB.open("migu");
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      const stores = {};
      for (const name of db.objectStoreNames) {
        const all = await new Promise((resolve, reject) => {
          const req = db.transaction(name).objectStore(name).getAll();
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => reject(req.error);
        });
        // 打包 postings/首字母是 Uint8Array：按 byteLength 计，
        // JSON.stringify 会把 typed array 展开成 {"0":..} 虚高数倍
        const sizeOf = (v) => {
          if (v instanceof Uint8Array) return v.byteLength;
          if (Array.isArray(v)) return v.reduce((a, x) => a + sizeOf(x) + 1, 2);
          if (v && typeof v === "object") {
            return Object.entries(v).reduce(
              (a, [k, x]) => a + k.length + 3 + sizeOf(x),
              2,
            );
          }
          if (typeof v === "string") return v.length * 2 + 2; // UTF-16 近似，避免逐串 Blob 构造
          return 8;
        };
        stores[name] = { records: all.length, jsonBytes: sizeOf(all) };
      }
      db.close();
      return { estimateUsage: estimate?.usage ?? null, estimateQuota: estimate?.quota ?? null, stores };
    });
    const jsonTotal = Object.values(R.idb.stores).reduce((a, s) => a + s.jsonBytes, 0);
    R.idb.jsonTotalBytes = jsonTotal;
    R.idb.ratioEstimateVsRaw = R.idb.estimateUsage / rawTextBytes;
    R.idb.ratioJsonVsRaw = jsonTotal / rawTextBytes;
    log(`IDB estimate usage=${fmtBytes(R.idb.estimateUsage)} ratio vs raw=${R.idb.ratioEstimateVsRaw.toFixed(2)}x; per-store JSON total=${fmtBytes(jsonTotal)} ratio=${R.idb.ratioJsonVsRaw.toFixed(2)}x`);
    for (const [name, s] of Object.entries(R.idb.stores).sort((a, b) => b[1].jsonBytes - a[1].jsonBytes)) {
      log(`  store ${name}: ${s.records} records, JSON ${fmtBytes(s.jsonBytes)}`);
    }
  });

  /* ---------- 导出 ZIP ---------- */
  await stage("export-zip", async () => {
    const t0 = Date.now();
    const [download] = await Promise.all([
      page.waitForEvent("download", { timeout: 600000 }),
      page.evaluate(async () => {
        document.querySelector("[data-testid='nav-foot-more']")?.click();
        await new Promise((r) => setTimeout(r, 300));
        const btn = [...document.querySelectorAll(".foot-more-menu button")].find((b) => b.textContent.includes("导出工作区"));
        btn?.click();
      }),
    ]);
    R.exportMs = Date.now() - t0;
    const p = await download.path();
    R.exportZipBytes = p ? statSync(p).size : null;
    log(`export workspace ZIP (${R.totalPagesInWorkspace} pages): ${fmtMs(R.exportMs)}, size=${fmtBytes(R.exportZipBytes)}`);
  });

  /* ---------- 页面树展开全部 + 滚动帧率 ---------- */
  await stage("tree-expand-scroll", async () => {
    const t0 = Date.now();
    const expectedRows = PAGES + 2; // 普通页 + 大页 + 数据库页（行页不进树）
    // 虚拟滚动下只有视口内行在 DOM：逐屏滚动并点开未展开三角，
    // 直到逻辑总行数（data-total-rows）达到全展开
    await page.evaluate(async (expected) => {
      const tree = document.querySelector(".page-tree");
      const total = () => Number(tree.dataset.totalRows ?? 0);
      tree.scrollTop = 0;
      for (let guard = 0; guard < 4000 && total() < expected; guard++) {
        document
          .querySelectorAll(".page-tree .tree-chevron:not(.open)")
          .forEach((b) => b.click());
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        if (total() >= expected) break;
        const before = tree.scrollTop;
        tree.scrollTop += tree.clientHeight + 600;
        await new Promise((r) => requestAnimationFrame(r));
        if (tree.scrollTop === before) {
          // 到底仍未全展开：回顶部再扫一轮（展开后总高变大）
          tree.scrollTop = 0;
          await new Promise((r) => setTimeout(r, 30));
        }
      }
      tree.scrollTop = 0;
    }, expectedRows);
    await page.waitForFunction(
      (n) => Number(document.querySelector(".page-tree")?.dataset.totalRows ?? 0) >= n,
      expectedRows,
      { timeout: 240000 },
    );
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    R.treeExpandAllMs = Date.now() - t0;
    R.treeRowsExpanded = await treeRows();
    R.domNodesTreeExpanded = await domNodes();
    R.heapTreeExpandedMB = await heapMB();
    R.treeLogicalRows = await page.evaluate(() => Number(document.querySelector(".page-tree").dataset.totalRows));
    log(`tree expand all: ${fmtMs(R.treeExpandAllMs)}, logical rows=${R.treeLogicalRows}, DOM rows=${R.treeRowsExpanded}, DOM=${R.domNodesTreeExpanded}, heap=${R.heapTreeExpandedMB?.toFixed(0)}MB`);

    R.treeScroll = await page.evaluate(async () => {
      const el = document.querySelector(".page-tree");
      el.scrollTop = 0;
      await new Promise((r) => setTimeout(r, 300));
      const deltas = [];
      let last = performance.now();
      const start = last;
      await new Promise((resolve) => {
        const step = (now) => {
          deltas.push(now - last);
          last = now;
          el.scrollTop += 240; // 约 8 行/帧的快速滚动
          if (now - start < 3000 && el.scrollTop < el.scrollHeight - el.clientHeight - 10) {
            requestAnimationFrame(step);
          } else resolve();
        };
        requestAnimationFrame(step);
      });
      const frames = deltas.slice(1);
      const sorted = [...frames].sort((a, b) => a - b);
      const at = (q) => sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)];
      return {
        frames: frames.length,
        fps: frames.length / ((frames.reduce((a, b) => a + b, 0)) / 1000),
        frameP50: at(0.5), frameP95: at(0.95), frameMax: sorted[sorted.length - 1],
        longFrames32: frames.filter((d) => d > 32).length,
        scrollHeight: el.scrollHeight,
      };
    });
    log(`tree scroll: fps=${R.treeScroll.fps.toFixed(1)} frame p50=${fmtMs(R.treeScroll.frameP50)} p95=${fmtMs(R.treeScroll.frameP95)} max=${fmtMs(R.treeScroll.frameMax)} long>32ms=${R.treeScroll.longFrames32}/${R.treeScroll.frames}`);
  });

  /* ---------- 存储盘点 + 清理实测（PERF_STORAGE=1，性能专项第2段C） ----------
   * 在万页语料上按真实比例造分类数据（回收站 500 页/版本 2000×5/
   * 评论 5000/快照 200×200KB/被引用附件 100×500KB/孤儿 50×500KB），
   * 调 storageStats 盘点、一键清理后复测。放最后，不影响前面量测。 */
  if (process.env.PERF_STORAGE) {
    await stage("storage-inventory-cleanup", async () => {
      const out = await page.evaluate(async () => {
        const s = window.__mgStorage;
        const ws = await s.getWorkspace();
        const pages = await s.listPages(ws.id);
        const alive = pages.filter((p) => p.deletedAt === null && p.kind === "page");
        const db = await new Promise((resolve, reject) => {
          const req = indexedDB.open("migu");
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => reject(req.error);
        });
        const putAll = (store, rows) => new Promise((resolve, reject) => {
          const tx = db.transaction(store, "readwrite");
          for (const r of rows) tx.objectStore(store).put(r);
          tx.oncomplete = resolve;
          tx.onerror = () => reject(tx.error);
        });
        const getOne = (store, key) => new Promise((resolve, reject) => {
          const req = db.transaction(store).objectStore(store).get(key);
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => reject(req.error);
        });
        const DAY = 24 * 3600 * 1000;
        const now = Date.now();
        const seedT0 = performance.now();
        // 回收站：最后 500 页经真实 updatePage 软删（索引同步摘除），
        // 再直改 deletedAt 到 40 天前（模拟存量回收站）
        const trashPages = alive.slice(-500);
        for (const p of trashPages) await s.updatePage(p.id, { deletedAt: now });
        await s.searchPages("紫石英"); // flushPending：等增量摘索引落地
        await putAll("pages", trashPages.map((p) => ({ ...p, deletedAt: now - 40 * DAY })));
        // 版本：前 2000 页 × 5 版（正文副本）
        for (let start = 0; start < Math.min(2000, alive.length); start += 200) {
          const rows = [];
          for (let i = start; i < Math.min(start + 200, alive.length); i++) {
            const doc = await getOne("docs", alive[i].id);
            for (let v = 0; v < 5; v++) {
              rows.push({
                id: `perf-ver-${i}-${v}`, pageId: alive[i].id,
                title: alive[i].title, chars: 800,
                content: doc?.content ?? [], createdAt: now - (5 - v) * DAY,
              });
            }
          }
          await putAll("page_versions", rows);
        }
        // 评论 5000
        const threads = [];
        const comments = [];
        for (let i = 0; i < 5000; i++) {
          const pageId = alive[i % Math.min(5000, alive.length)].id;
          threads.push({
            id: `perf-th-${i}`, pageId, blockId: null, blockQuote: null,
            resolved: false, resolvedBy: null, resolvedAt: null,
            createdAt: now - DAY, updatedAt: now - DAY,
          });
          comments.push({
            id: `perf-cm-${i}`, threadId: `perf-th-${i}`, pageId, blockId: null,
            authorId: null, authorName: "压测",
            body: "这条评论讨论同步引擎与搜索索引的取舍，结论是先量测再优化。".repeat(3),
            mentions: [], createdAt: now - DAY, updatedAt: now - DAY, deletedAt: null,
          });
        }
        await putAll("comment_threads", threads);
        await putAll("comments", comments);
        // 附件：快照 200×200KB（100 天前，挂页面引用）/被引用 100×500KB（封面引用）/孤儿 50×500KB
        const attRows = [];
        const pagePatches = [];
        const mkAtt = (id, size, createdAt) => ({
          id, mime: "application/octet-stream", size,
          bytes: new Uint8Array(size).fill(7).buffer, createdAt,
        });
        for (let i = 0; i < 200; i++) {
          attRows.push(mkAtt(`perf-snap-${i}`, 200 * 1024, now - 100 * DAY));
          pagePatches.push({ ...alive[i % alive.length], snapshotAttachmentId: `perf-snap-${i}` });
        }
        for (let i = 0; i < 100; i++) {
          attRows.push(mkAtt(`perf-ref-${i}`, 500 * 1024, now - 10 * DAY));
          pagePatches.push({ ...alive[(1000 + i) % alive.length], cover: `attachment:perf-ref-${i}` });
        }
        for (let i = 0; i < 50; i++) {
          attRows.push(mkAtt(`perf-orphan-${i}`, 500 * 1024, now - 2 * DAY));
        }
        await putAll("attachments", attRows);
        await putAll("attachment_meta", attRows.map(({ bytes: _b, ...meta }) => meta));
        await putAll("pages", pagePatches);
        db.close();

        const timings = { seedMs: Math.round(performance.now() - seedT0) };
        const statsT0 = performance.now();
        const before = await s.storageStats(ws.id);
        timings.statsMs = Math.round(performance.now() - statsT0);
        const t0 = performance.now();
        const cleaned = await s.storageCleanup(ws.id, {
          trash: true, orphanAttachments: true, orphanGraceHours: 0,
          expiredSnapshots: true, snapshotMaxAgeDays: 90,
        });
        timings.cleanupWithStatsMs = Math.round(performance.now() - t0);
        return {
          before, after: cleaned.storage, result: cleaned.result, timings,
          cleanupMs: Math.round(performance.now() - t0),
        };
      });
      R.storage = out;
      log(`storage inventory before: total=${fmtBytes(out.before.totalBytes)} estimate=${fmtBytes(out.before.estimateUsage)}`);
      for (const c of out.before.categories) log(`  ${c.label}: ${fmtBytes(c.bytes)} (count=${c.count})`);
      log(`storage cleanup ${fmtMs(out.cleanupMs)}: ${JSON.stringify(out.result)} timings=${JSON.stringify(out.timings)}`);
      log(`storage inventory after: total=${fmtBytes(out.after.totalBytes)} estimate=${fmtBytes(out.after.estimateUsage)}`);
      for (const c of out.after.categories) log(`  ${c.label}: ${fmtBytes(c.bytes)} (count=${c.count})`);
    });
  }
} catch (e) {
  console.error("ERROR", e);
  R.fatal = String(e.message ?? e).slice(0, 500);
  process.exitCode = 1;
} finally {
  await browser?.close().catch(() => {});
  try { process.kill(-server.pid, "SIGTERM"); } catch {}
}

log("\n=== perf-client summary ===");
log(JSON.stringify(R, null, 2));
if (process.env.PERF_OUT) {
  writeFileSync(process.env.PERF_OUT, JSON.stringify(R, null, 2));
  log(`wrote ${process.env.PERF_OUT}`);
}
if (R.errors?.length) process.exitCode = 1;
process.exit(process.exitCode ?? 0);
