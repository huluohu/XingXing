// P3c 验收：白板建板/文本卡/页面卡/形状/连线跟随/手绘/框选多选/撤销/
// 导出 PNG+MD + 1000 元素性能（打开耗时/视口剔除/平移帧率/存储体积）。
// 用法：先 npm run build，再 node 本脚本。
import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";
import fs from "node:fs";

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

const server = spawn("npm", ["run", "preview"], { cwd: root, stdio: "ignore", detached: true });
async function waitServer() {
  for (let i = 0; i < 60; i++) {
    try { const r = await fetch(BASE); if (r.ok) return; } catch {}
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error("preview server not up");
}

let browser, page;
try {
  await waitServer();
  browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, acceptDownloads: true });
  page = await ctx.newPage();
  // 导出优先 showSaveFilePicker 选位置；本脚本核对内容走下载降级路径，
  // 关掉 picker（picker 路径由 verify-save-location.mjs mock 覆盖）
  await page.addInitScript(() => { delete window.showSaveFilePicker; });
  page.on("pageerror", (e) => console.log("PAGEERROR", e.message));
  await page.goto(BASE, { waitUntil: "networkidle" });
  await page.waitForSelector(".empty-state img, .page-title");

  /* 先建一个普通页供页面卡引用 */
  await page.click(".new-page-btn");
  await page.waitForSelector(".page-title");
  await page.fill(".page-title", "产品需求文档");
  await page.waitForTimeout(800);

  /* 建白板 */
  await page.click("[data-testid='nav-new-menu']");
  await page.click("[data-testid='nav-new-whiteboard']");
  await page.waitForSelector("[data-testid='whiteboard']", { timeout: 15000 });
  await page.fill(".page-title", "架构白板");
  await page.waitForTimeout(600);
  check("建白板页面", await page.locator("[data-testid='wb-canvas']").isVisible());

  const box = await page.locator("[data-testid='wb-canvas']").boundingBox();
  const cx = box.x + box.width / 2, cy = box.y + box.height / 2;

  /* 文本卡：拖拽创建 + 编辑 */
  await page.click("[data-testid='wb-tool-text']");
  await page.mouse.move(cx - 320, cy - 140);
  await page.mouse.down();
  await page.mouse.move(cx - 100, cy - 50, { steps: 8 });
  await page.mouse.up();
  await page.waitForSelector("[data-testid='wb-text-editor']", { timeout: 5000 });
  await page.fill("[data-testid='wb-text-editor']", "核心想法：单机完整");
  await page.keyboard.press("Control+Enter");
  await page.waitForTimeout(400);
  check("文本卡创建+编辑", (await page.locator("[data-type='text']").count()) === 1 &&
    (await page.locator("[data-testid='whiteboard']").innerText()).includes("核心想法"));

  /* 形状：矩形 */
  await page.click("[data-testid='wb-tool-rect']");
  await page.mouse.move(cx + 60, cy - 140);
  await page.mouse.down();
  await page.mouse.move(cx + 240, cy - 40, { steps: 8 });
  await page.mouse.up();
  await page.waitForTimeout(300);
  check("矩形形状", (await page.locator("[data-type='rect']").count()) === 1);

  /* 页面卡 */
  await page.click("[data-testid='wb-tool-page']");
  await page.waitForSelector(".wb-picker", { timeout: 5000 });
  await page.click(".wb-picker-list button:has-text('产品需求文档')");
  await page.waitForTimeout(400);
  check("页面卡拖入", (await page.locator("[data-type='page']").count()) === 1);

  /* 连线：文本卡 → 页面卡 */
  await page.click("[data-testid='wb-tool-connector']");
  await page.mouse.click(cx - 210, cy - 95); // 文本卡中心附近
  await page.mouse.click(cx, cy); // 页面卡在画布中心
  await page.waitForTimeout(400);
  const connCount = await page.locator("[data-type='connector']").count();
  check("连线创建", connCount === 1, `count=${connCount}`);
  const lineBefore = await page.locator("[data-type='connector'] line").getAttribute("x2");

  /* 移动页面卡，连线端点跟随 */
  await page.click("[data-testid='wb-tool-select']");
  await page.mouse.move(cx, cy);
  await page.mouse.down();
  await page.mouse.move(cx + 120, cy + 100, { steps: 10 });
  await page.mouse.up();
  await page.waitForTimeout(400);
  const lineAfter = await page.locator("[data-type='connector'] line").getAttribute("x2");
  check("连线锚点跟随移动", lineBefore !== lineAfter, `${lineBefore} -> ${lineAfter}`);

  /* 手绘 */
  await page.click("[data-testid='wb-tool-freehand']");
  await page.mouse.move(cx - 300, cy + 160);
  await page.mouse.down();
  for (let i = 0; i <= 10; i++) await page.mouse.move(cx - 300 + i * 18, cy + 160 + Math.sin(i) * 22);
  await page.mouse.up();
  await page.waitForTimeout(300);
  check("自由手绘", (await page.locator("[data-type='freehand']").count()) === 1);

  await page.mouse.click(box.x + 40, box.y + box.height - 40);
  await page.waitForTimeout(300);
  await page.screenshot({ path: path.join(shots, "41-whiteboard.png") });

  /* 框选多选 */
  await page.click("[data-testid='wb-tool-select']");
  await page.mouse.move(box.x + 30, box.y + 60);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width - 30, box.y + box.height - 30, { steps: 10 });
  await page.mouse.up();
  await page.waitForTimeout(300);
  const status = await page.locator("[data-testid='wb-status']").innerText();
  const alignVisible = await page.locator(".wb-alignbar").isVisible().catch(() => false);
  check("框选多选+对齐栏", alignVisible, status);
  await page.click(".wb-alignbar button[aria-label='顶对齐']");
  await page.waitForTimeout(300);

  /* 复制粘贴 + 撤销 */
  const before = await page.locator("[data-testid^='wb-el-']").count();
  await page.keyboard.press("Control+c");
  await page.keyboard.press("Control+v");
  await page.waitForTimeout(400);
  const afterPaste = await page.locator("[data-testid^='wb-el-']").count();
  check("复制粘贴", afterPaste > before, `${before} -> ${afterPaste}`);
  await page.keyboard.press("Control+z");
  await page.waitForTimeout(400);
  const afterUndo = await page.locator("[data-testid^='wb-el-']").count();
  check("撤销", afterUndo === before, `${afterPaste} -> ${afterUndo}`);

  /* 导出 MD + PNG */
  const [mdDl] = await Promise.all([
    page.waitForEvent("download", { timeout: 10000 }),
    page.click("[data-testid='wb-export-md']"),
  ]);
  const md = fs.readFileSync(await mdDl.path(), "utf8");
  check("导出 Markdown", md.includes("核心想法") && md.includes("[[产品需求文档]]"), md.slice(0, 120));
  const [pngDl] = await Promise.all([
    page.waitForEvent("download", { timeout: 10000 }),
    page.click("[data-testid='wb-export-png']"),
  ]);
  const pngBuf = fs.readFileSync(await pngDl.path());
  check("导出 PNG", pngBuf.length > 5000 && pngBuf.subarray(1, 4).toString() === "PNG", `${pngBuf.length} bytes`);

  /* 持久化：刷新后元素还在 */
  await page.reload({ waitUntil: "networkidle" });
  await page.click(".tree-row:has-text('架构白板')");
  await page.waitForSelector("[data-testid='whiteboard']", { timeout: 15000 });
  await page.waitForTimeout(800);
  check("刷新持久化", (await page.locator("[data-type='text']").count()) >= 1);

  /* ---- 1000 元素性能 ---- */
  await page.evaluate(async () => {
    const db = await new Promise((res, rej) => {
      const r = indexedDB.open("migu");
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    });
    const pages = await new Promise((res) => {
      const rq = db.transaction("pages").objectStore("pages").getAll();
      rq.onsuccess = () => res(rq.result);
    });
    const board = pages.find((p) => p.kind === "whiteboard");
    const tx = db.transaction("board_elements", "readwrite");
    const store = tx.objectStore("board_elements");
    const t = Date.now();
    for (let i = 0; i < 1000; i++) {
      store.put({
        id: `perf-${i}`, pageId: board.id, type: i % 5 === 0 ? "ellipse" : "rect",
        x: (i % 40) * 260, y: Math.floor(i / 40) * 200, w: 200, h: 110, z: 1000 + i,
        text: `元素 ${i}`, fill: "#ffffff", color: "#37352f",
        createdAt: t, updatedAt: t,
      });
    }
    await new Promise((res) => { tx.oncomplete = res; });
  });
  const t0 = Date.now();
  await page.reload({ waitUntil: "networkidle" });
  await page.click(".tree-row:has-text('架构白板')");
  await page.waitForFunction(
    () => (window.__mgBoardPerf?.total ?? 0) >= 1000 && window.__mgBoardPerf?.rendered !== undefined,
    null, { timeout: 20000 },
  );
  const openMs = Date.now() - t0;
  const perf = await page.evaluate(() => window.__mgBoardPerf);
  check("1000 元素打开", perf.total >= 1000, `total=${perf.total} openMs=${openMs} bytes/el=${perf.bytesPerElement}`);
  check("视口剔除渲染", perf.rendered < perf.total / 3, `rendered=${perf.rendered}/${perf.total}`);

  /* 平移帧率：手型工具拖拽中采样 rAF */
  await page.click("[data-testid='wb-tool-hand']");
  const fpsPromise = page.evaluate(() => new Promise((res) => {
    let frames = 0;
    const start = performance.now();
    const tick = () => {
      frames++;
      if (performance.now() - start < 1200) requestAnimationFrame(tick);
      else res(Math.round(frames / ((performance.now() - start) / 1000)));
    };
    requestAnimationFrame(tick);
  }));
  const box2 = await page.locator("[data-testid='wb-canvas']").boundingBox();
  await page.mouse.move(box2.x + 400, box2.y + 300);
  await page.mouse.down();
  for (let i = 0; i < 30; i++) {
    await page.mouse.move(box2.x + 400 - i * 14, box2.y + 300 - i * 7);
    await page.waitForTimeout(35);
  }
  await page.mouse.up();
  const fps = await fpsPromise;
  check("1000 元素平移帧率", fps >= 30, `fps=${fps}`);
  console.log(`PERF total=${perf.total} openMs=${openMs} rendered=${perf.rendered} fps=${fps} bytesPerElement=${perf.bytesPerElement}`);
} catch (e) {
  console.error("ERROR", e);
  if (page) await page.screenshot({ path: "/tmp/p3c-debug.png" }).catch(() => {});
  check("脚本完成", false, String(e).slice(0, 200));
} finally {
  await browser?.close().catch(() => {});
  try { process.kill(-server.pid); } catch {}
}
const failed = results.filter((r) => !r.ok);
console.log(`\nverify-p3c: ${results.length - failed.length}/${results.length} PASS`);
process.exit(failed.length ? 1 : 0);
