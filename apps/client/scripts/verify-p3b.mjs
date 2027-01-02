// P3b 验收：PDF 导入/渲染/搜索/高亮批注/转笔记回链/导出 MD
// + 性能量测（分包、500 页虚拟滚动、500 条批注增量渲染、附件去重）。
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

/** 手工生成带文本层与大纲的多页 PDF（无第三方依赖）。 */
function makePdf(pageCount, marker) {
  const objects = [];
  const add = (body) => { objects.push(body); return objects.length; };
  const fontId = add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
  const pageIds = [];
  const contentIds = [];
  for (let i = 1; i <= pageCount; i++) {
    const lines = [
      `Migu PDF sample page ${i}`,
      `The quick brown fox jumps over the lazy dog ${i}`,
      i === 3 ? `Unique keyword ${marker} appears here` : `Ordinary body text for annotation testing ${i}`,
      "Knowledge management with highlights and notes",
    ];
    const stream = lines
      .map((l, j) => `BT /F1 ${j === 0 ? 20 : 13} Tf 56 ${740 - j * 34} Td (${l.replace(/[()\\]/g, "")}) Tj ET`)
      .join("\n");
    contentIds.push(add(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`));
    pageIds.push(null);
  }
  const pagesId = objects.length + pageCount + 1;
  for (let i = 0; i < pageCount; i++) {
    pageIds[i] = add(
      `<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 612 792] ` +
      `/Contents ${contentIds[i]} 0 R /Resources << /Font << /F1 ${fontId} 0 R >> >> >>`,
    );
  }
  add(`<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${pageCount} >>`);
  const outlineItemId = objects.length + 2;
  const outlinesId = add(`<< /Type /Outlines /First ${outlineItemId} 0 R /Last ${outlineItemId} 0 R /Count 1 >>`);
  add(`<< /Title (Chapter One) /Parent ${outlinesId} 0 R /Dest [${pageIds[0]} 0 R /XYZ 0 792 0] >>`);
  const catalogId = add(`<< /Type /Catalog /Pages ${pagesId} 0 R /Outlines ${outlinesId} 0 R /PageMode /UseOutlines >>`);

  let pdf = "%PDF-1.4\n";
  const offsets = [0];
  objects.forEach((body, i) => {
    offsets.push(pdf.length);
    pdf += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xrefAt = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root ${catalogId} 0 R >>\nstartxref\n${xrefAt}\n%%EOF`;
  return Buffer.from(pdf, "latin1");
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
let page;
try {
  await waitServer();
  browser = await chromium.launch();
  const ctx = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    acceptDownloads: true,
  });
  page = await ctx.newPage();
  // 导出优先 showSaveFilePicker 选位置；本脚本核对内容走下载降级路径，
  // 关掉 picker（picker 路径由 verify-save-location.mjs mock 覆盖）
  await page.addInitScript(() => { delete window.showSaveFilePicker; });
  page.on("pageerror", (e) => console.log("PAGEERROR", e.message));
  page.on("console", (m) => { if (m.type() === "error") console.log("CONSOLE", m.text().slice(0, 300)); });
  await page.goto(BASE, { waitUntil: "networkidle" });
  await page.waitForSelector(".empty-state img, .page-title");

  /* 导入样本 PDF（12 页） */
  const sample = makePdf(12, "ZEBRAWORD");
  await page.setInputFiles("input[type='file'][accept*='pdf']", {
    name: "样本论文.pdf", mimeType: "application/pdf", buffer: sample,
  });
  await page.waitForSelector("[data-testid='pdf-viewer']", { timeout: 20000 });
  await page.waitForSelector("[data-testid='pdf-page-1'] .pdf-text-layer span", { timeout: 20000 });
  const firstText = await page.locator("[data-testid='pdf-page-1'] .pdf-text-layer").innerText();
  check("PDF 导入并渲染文本层", firstText.includes("Migu PDF sample page 1"), firstText.slice(0, 60));
  const total = await page.locator(".pdf-page-total").innerText();
  check("页数识别", total.includes("12"), total);
  const canvasBox = await page.locator("[data-testid='pdf-page-1'] canvas").boundingBox();
  check("Canvas 渲染尺寸", Boolean(canvasBox && canvasBox.width > 300), JSON.stringify(canvasBox));

  /* 大纲 */
  await page.click("button:has-text('目录')");
  await page.waitForSelector(".pdf-outline-row", { timeout: 10000 });
  check("目录大纲", (await page.locator(".pdf-outline-row").first().innerText()).includes("Chapter One"));
  await page.click("[data-testid='pdf-ann-toggle']");

  /* 全文搜索 */
  await page.fill("[data-testid='pdf-search-input']", "ZEBRAWORD");
  await page.keyboard.press("Enter");
  await page.waitForSelector("[data-testid='pdf-match-count']", { timeout: 20000 });
  const matchText = await page.locator("[data-testid='pdf-match-count']").innerText();
  check("全文搜索命中", matchText.includes("1 处"), matchText);
  await page.waitForSelector("[data-testid='pdf-page-3'] .pdf-text-layer span", { timeout: 15000 });

  /* 选区高亮批注 */
  await page.evaluate(() => {
    const span = [...document.querySelectorAll("[data-testid='pdf-page-3'] .pdf-text-layer span")]
      .find((el) => el.textContent?.includes("ZEBRAWORD"));
    if (!span) throw new Error("span not found");
    const range = document.createRange();
    range.selectNodeContents(span);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
    document.querySelector("[data-testid='pdf-scroll']")
      ?.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
  });
  await page.waitForSelector("[data-testid='pdf-sel-pop']", { timeout: 10000 });
  await page.click("[data-testid='pdf-sel-pop'] .pdf-color-dot[aria-label='绿色高亮']");
  await page.waitForSelector("[data-testid='pdf-ann-card']", { timeout: 10000 });
  const cardText = await page.locator("[data-testid='pdf-ann-card']").first().innerText();
  check("高亮批注创建", cardText.includes("ZEBRAWORD") && cardText.includes("第 3 页"), cardText.slice(0, 80));
  check("高亮层渲染", (await page.locator(".pdf-highlight").count()) >= 1);

  /* 批注笔记 + 改色 + 持久化 */
  await page.fill("[data-testid='pdf-ann-card'] .pdf-ann-note", "这一句是关键结论");
  await page.locator("[data-testid='pdf-ann-card'] .pdf-ann-note").blur();
  await page.waitForTimeout(600);
  await page.click("[data-testid='pdf-ann-card'] .pdf-color-dot[aria-label='改粉色']");
  await page.waitForTimeout(400);
  await page.reload({ waitUntil: "networkidle" });
  await page.click(".tree-row:has-text('样本论文')");
  await page.waitForSelector("[data-testid='pdf-ann-card']", { timeout: 20000 });
  const noteVal = await page.locator("[data-testid='pdf-ann-card'] .pdf-ann-note").inputValue();
  check("批注笔记持久化", noteVal === "这一句是关键结论", noteVal);

  await page.screenshot({ path: path.join(shots, "40-pdf-annotate.png") });

  /* 导出批注 Markdown */
  const [download] = await Promise.all([
    page.waitForEvent("download", { timeout: 10000 }),
    page.click("button:has-text('导出批注')"),
  ]);
  const dlPath = await download.path();
  const md = fs.readFileSync(dlPath, "utf8");
  check("批注导出 Markdown", md.includes("ZEBRAWORD") && md.includes("这一句是关键结论") && md.includes("第 3 页"), md.slice(0, 100));

  /* 转笔记 + 回链 */
  await page.click("[data-testid='pdf-ann-card'] button:has-text('转笔记')");
  await page.waitForFunction(
    () => (document.querySelector(".page-title")?.value ?? "").includes("批注"),
    null, { timeout: 10000 },
  );
  const backlink = await page.evaluate(async () => {
    const storage = window.__mgStorage;
    const ws = await storage.getWorkspace();
    const pages = await storage.listPages(ws.id);
    const pdf = pages.find((p) => p.kind === "pdf");
    const links = await storage.getBacklinks(pdf.id);
    return { pdfId: pdf.id, links: links.map((l) => l.title) };
  });
  check("转笔记回链 PDF", backlink.links.some((t) => t.includes("批注")), JSON.stringify(backlink.links));

  /* 附件去重：同字节两次 put 同 id */
  const dedup = await page.evaluate(async () => {
    const storage = window.__mgStorage;
    const bytes = new TextEncoder().encode("same-pdf-bytes").buffer;
    const a = await storage.putAttachment(bytes, "application/pdf");
    const b = await storage.putAttachment(bytes.slice(0), "application/pdf");
    return { a, b };
  });
  check("附件内容寻址去重", dedup.a === dedup.b && dedup.a.length === 64, dedup.a.slice(0, 16));

  /* 500 条批注：增量渲染量测 */
  await page.evaluate(async (pdfId) => {
    const storage = window.__mgStorage;
    for (let i = 0; i < 500; i++) {
      await storage.createAnnotation({
        pageId: pdfId, pdfPage: (i % 12) + 1, color: "yellow",
        quote: `批量批注 ${i}`, note: "", rects: [{ x: 0.1, y: 0.1, w: 0.3, h: 0.02 }],
      });
    }
  }, backlink.pdfId);
  await page.click(".tree-row:has-text('样本论文')");
  const annT0 = Date.now();
  await page.waitForSelector("[data-testid='pdf-ann-card']", { timeout: 20000 });
  await page.waitForTimeout(800);
  const renderedCards = await page.locator("[data-testid='pdf-ann-card']").count();
  check("500 条批注增量渲染", renderedCards <= 100, `${renderedCards} 卡，打开 ${Date.now() - annT0}ms`);

  /* 500 页大 PDF：虚拟滚动量测 */
  const big = makePdf(500, "BIGDOC");
  await page.setInputFiles("input[type='file'][accept*='pdf']", {
    name: "大部头.pdf", mimeType: "application/pdf", buffer: big,
  });
  await page.waitForFunction(
    () => document.querySelector(".pdf-page-total")?.textContent?.includes("500"),
    null, { timeout: 30000 },
  );
  await page.waitForSelector("[data-testid='pdf-page-1'] canvas", { timeout: 20000 });
  await page.fill("[data-testid='pdf-page-input']", "500");
  await page.keyboard.press("Enter");
  await page.waitForSelector("[data-testid='pdf-page-500'] .pdf-text-layer span", { timeout: 20000 });
  const renderedPages = await page.evaluate(() =>
    Number(document.querySelector("[data-testid='pdf-scroll']")?.dataset.rendered ?? 0));
  check("500 页只渲染可见页±邻居", renderedPages > 0 && renderedPages <= 12, `已渲染 ${renderedPages} 页`);
  const fps = await page.evaluate(async () => {
    const el = document.querySelector("[data-testid='pdf-scroll']");
    const frames = [];
    let last = performance.now();
    await new Promise((resolve) => {
      let steps = 0;
      const tick = (now) => {
        frames.push(now - last);
        last = now;
        el.scrollTop -= 900;
        if (++steps < 40) requestAnimationFrame(tick);
        else resolve();
      };
      requestAnimationFrame(tick);
    });
    const avg = frames.slice(2).reduce((a, b) => a + b, 0) / Math.max(1, frames.length - 2);
    return Math.round(1000 / avg);
  });
  console.log(`PERF bigPdfRenderedPages=${renderedPages} scrollFps~${fps} annCards=${renderedCards}`);
  check("大 PDF 滚动帧率", fps >= 20, `~${fps}fps`);

  /* 分包量测 */
  const assets = fs.readdirSync(path.join(root, "apps/client/dist/assets"));
  const sizeOf = (re) => assets.filter((f) => re.test(f))
    .reduce((s, f) => s + fs.statSync(path.join(root, "apps/client/dist/assets", f)).size, 0);
  const indexSize = sizeOf(/^index-.*\.js$/);
  const pdfSize = sizeOf(/^pdf-.*\.js$/);
  const viewerSize = sizeOf(/^PdfViewer-.*\.js$/);
  console.log(`PERF index=${indexSize} pdfChunk=${pdfSize} viewerChunk=${viewerSize}`);
  check("pdf.js 独立懒加载分包", pdfSize > 200000 && viewerSize > 0,
    `pdf ${Math.round(pdfSize / 1024)}KB viewer ${Math.round(viewerSize / 1024)}KB index ${Math.round(indexSize / 1024)}KB`);
} catch (e) {
  console.error("ERROR", e);
  try {
    console.log("BODY:", (await page.evaluate(() => document.body.innerText)).slice(0, 1200));
    await page.screenshot({ path: "/tmp/p3b-debug.png" });
  } catch {}
  check("脚本执行", false, String(e?.message ?? e));
} finally {
  await browser?.close();
  try { process.kill(-server.pid, "SIGTERM"); } catch {}
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
