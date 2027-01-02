// 文档承诺销账批验收（客户端）：PDF 导出（打印 HTML → 真 PDF 文件）、
// 语雀/思源样本导入对账、AI 改语气/生成标题/摘要 + LM Studio 预设 +
// 每功能选模型（mock 记录实际请求模型）。
// 用法：先 npm run build，再 node apps/client/scripts/verify-docfix.mjs
import { createRequire } from "node:module";
import { spawn, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";

const require = createRequire(
  process.env.PLAYWRIGHT_ANCHOR || "/home/hatch/workspace/verify-lab/anchor.js",
);
const { chromium } = require("playwright");
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const BASE = "http://127.0.0.1:4173";
const MOCK = "http://127.0.0.1:8792";
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "migu-docfix-"));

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
const mock = spawn("node", [path.join(root, "apps/client/scripts/mock-openai.mjs")], {
  cwd: root,
  env: { ...process.env, MOCK_PORT: "8792" },
  stdio: "ignore",
  detached: true,
});
async function waitUrl(url) {
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(url);
      if (r.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`not up: ${url}`);
}

let browser;
try {
  await waitUrl(BASE);
  await waitUrl(`${MOCK}/health`);
  browser = await chromium.launch();
  const ctx = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    acceptDownloads: true,
  });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => console.log("PAGEERROR", e.message));
  page.on("console", (m) => { if (m.type() === "error") console.log("CONSOLE", m.text()); });
  await page.goto(BASE, { waitUntil: "networkidle" });
  await page.waitForSelector(".empty-state img");

  /* 种子页：段落（AI 选中用）+ 公式 + 表格 + 图片（PDF 用） */
  await page.evaluate(async () => {
    const storage = window.__mgStorage;
    const ws = await storage.getWorkspace();
    const rich = await storage.createPage({
      workspaceId: ws.id,
      parentId: null,
      title: "销账测试页",
    });
    const t = (text, styles = {}) => [{ type: "text", text, styles }];
    const png =
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42m8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==";
    await storage.savePageDoc({
      pageId: rich.id,
      content: [
        { id: "p1", type: "paragraph", props: {}, content: t("这是一段需要处理的文字，内容完整但表达平淡。"), children: [] },
        { id: "m1", type: "mathBlock", props: { tex: "E = mc^2" }, content: undefined, children: [] },
        {
          id: "p2", type: "paragraph", props: {}, children: [],
          content: [
            { type: "text", text: "行内公式 ", styles: {} },
            { type: "mathInline", props: { tex: "a^2+b^2=c^2" } },
          ],
        },
        {
          id: "tb", type: "table", props: {}, children: [],
          content: {
            type: "tableContent", columnWidths: [160, 160], headerRows: 1,
            rows: [
              { cells: [t("项目", { bold: true }), t("状态", { bold: true })] },
              { cells: [t("PDF 导出"), t("已完成")] },
            ],
          },
        },
        { id: "im", type: "image", props: { url: png, caption: "像素图" }, content: undefined, children: [] },
      ],
      yjsState: null,
      updatedAt: Date.now(),
    });
  });
  await page.reload({ waitUntil: "networkidle" });
  await page.click(".tree-row:has-text('销账测试页')");
  await page.waitForSelector("[data-testid='editor']");
  await page.waitForTimeout(600);

  /* ---------- PDF 导出：打印窗口内容 + 真 PDF 文件生成 ---------- */
  await page.evaluate(() => {
    // 验收环境拦截 window.print，避免打印对话框阻塞；窗口内容照常生成
    window.__origOpen = window.open.bind(window);
  });
  const [popup] = await Promise.all([
    ctx.waitForEvent("page", { timeout: 10000 }),
    (async () => {
      await page.click(".topbar-actions button[aria-label='更多操作']");
      await page.waitForSelector("[data-testid='export-pdf']");
      await page.click("[data-testid='export-pdf']");
    })(),
  ]);
  await popup.waitForLoadState("load").catch(() => {});
  await popup.waitForTimeout(800);
  const printHtml = await popup.content();
  check(
    "PDF 打印页含公式 MathML/表格/图片/打印样式",
    printHtml.includes("<math") &&
      printHtml.includes("<table") &&
      printHtml.includes("PDF 导出") &&
      printHtml.includes("<img") &&
      printHtml.includes("@page"),
  );
  const pdfPath = path.join(tmp, "export.pdf");
  await popup.pdf({ path: pdfPath, format: "A4", printBackground: true });
  const pdfBytes = fs.readFileSync(pdfPath);
  check(
    "PDF 文件真生成（%PDF 头 + 体积）",
    pdfBytes.subarray(0, 4).toString() === "%PDF" && pdfBytes.length > 3000,
    `${pdfBytes.length} bytes`,
  );
  await popup.close();

  /* ---------- 语雀样本导入 ---------- */
  const yuqueZip = path.join(tmp, "yuque.zip");
  execFileSync("python3", [
    "-c",
    `
import zipfile, sys
z = zipfile.ZipFile(sys.argv[1], "w", zipfile.ZIP_DEFLATED)
z.writestr("产品文档/入门指南.md", "---\\ntitle: 入门指南\\n---\\n<a name=\\"abc123\\"></a>\\n欢迎使用语雀文档。<br>第二行内容。\\n\\n:::info\\n这是一条提示。\\n:::\\n\\n![架构图](assets/arch.png)\\n\\n外链图 ![x](https://cdn.nlark.com/yuque/0/2024/png/1/2.png)\\n")
z.writestr("产品文档/进阶/高级用法.md", "# 高级用法\\n\\n进阶正文，链到 [[入门指南]]。\\n")
z.writestr("assets/arch.png", bytes.fromhex("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c6360000000020001e221bc330000000049454e44ae426082"))
z.close()
`,
    yuqueZip,
  ]);
  const importZip = async (testId, file, name) => {
    await page.click("[data-testid='nav-foot-more']");
    await page.click(".foot-more-menu button:text-is('导入')");
    await page.waitForSelector(".import-modal");
    const [chooser] = await Promise.all([
      page.waitForEvent("filechooser"),
      page.click(`[data-testid='${testId}']`),
    ]);
    await chooser.setFiles({
      name,
      mimeType: "application/zip",
      buffer: fs.readFileSync(file),
    });
    await page.waitForSelector(".report-modal", { timeout: 15000 });
    const report = await page.locator(".report-modal").innerText();
    await page.click(".report-modal .primary-btn");
    await page.waitForTimeout(400);
    return report;
  };
  const yuqueReport = await importZip("import-yuque", yuqueZip, "yuque.zip");
  check(
    "语雀包导入对账（来源/页数/附件）",
    yuqueReport.includes("语雀") &&
      yuqueReport.includes("入门指南") &&
      yuqueReport.includes("高级用法") &&
      yuqueReport.includes("1 附件"),
    yuqueReport.replace(/\n/g, " ").slice(0, 160),
  );
  await page.click(".tree-row:has-text('产品文档') .tree-chevron");
  await page.waitForTimeout(300);
  await page.click(".tree-row:has-text('入门指南')");
  await page.waitForTimeout(600);
  const yuqueText = await page.locator(".editor-wrap").innerText();
  check(
    "语雀正文清洗落页（frontmatter 标题/提示/无 HTML 残留）",
    yuqueText.includes("欢迎使用语雀文档") &&
      yuqueText.includes("这是一条提示") &&
      !yuqueText.includes(":::") &&
      !yuqueText.includes("<br"),
  );

  /* ---------- 思源 .sy 样本导入 ---------- */
  const siyuanZip = path.join(tmp, "siyuan.sy.zip");
  execFileSync("python3", [
    "-c",
    `
import zipfile, json, sys
def doc(title, children):
    return json.dumps({"ID": "x", "Spec": "2", "Type": "NodeDocument",
      "Properties": {"title": title, "id": "x"}, "Children": children}, ensure_ascii=False)
def para(text):
    return {"Type": "NodeParagraph", "Children": [{"Type": "NodeText", "Data": text}]}
parent = doc("思源父文档", [
  para("父文档正文。"),
  {"Type": "NodeList", "ListData": {"Typ": 0}, "Children": [
    {"Type": "NodeListItem", "Children": [para("列表项一")]},
    {"Type": "NodeListItem", "Children": [para("列表项二")]},
  ]},
  {"Type": "NodeParagraph", "Children": [
    {"Type": "NodeText", "Data": "引用子文档 "},
    {"Type": "NodeTextMark", "TextMarkType": "block-ref", "TextMarkTextContent": "思源子文档"},
  ]},
  {"Type": "NodeParagraph", "Children": [
    {"Type": "NodeImage", "Children": [{"Type": "NodeLink", "LinkDest": "assets/pic.png", "Children": [{"Type": "NodeText", "Data": ""}]}]},
  ]},
])
child = doc("思源子文档", [
  {"Type": "NodeHeading", "HeadingLevel": 2, "Children": [{"Type": "NodeText", "Data": "子文档小节"}]},
  para("子文档正文。"),
  {"Type": "NodeCodeBlock", "CodeBlockInfo": "ts", "Children": [{"Type": "NodeText", "Data": "const a = 1;"}]},
])
z = zipfile.ZipFile(sys.argv[1], "w", zipfile.ZIP_DEFLATED)
z.writestr("20240101000000-abcdefg/20240101000001-parent1.sy", parent)
z.writestr("20240101000000-abcdefg/20240101000001-parent1/20240101000002-child01.sy", child)
z.writestr("20240101000000-abcdefg/assets/pic.png", bytes.fromhex("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c6360000000020001e221bc330000000049454e44ae426082"))
z.close()
`,
    siyuanZip,
  ]);
  const siyuanReport = await importZip("import-siyuan", siyuanZip, "siyuan.sy.zip");
  check(
    "思源 .sy 包导入对账（来源/文档/附件）",
    siyuanReport.includes("思源") &&
      siyuanReport.includes("思源父文档") &&
      siyuanReport.includes("思源子文档") &&
      siyuanReport.includes("1 附件"),
    siyuanReport.replace(/\n/g, " ").slice(0, 160),
  );
  await page.click(".tree-row:has-text('思源父文档') .tree-chevron");
  await page.waitForTimeout(300);
  const treeText = await page.locator("body").innerText();
  check(
    "思源父子文档进页面树",
    treeText.includes("思源父文档") && treeText.includes("思源子文档"),
  );
  await page.click(".tree-row:has-text('思源子文档')");
  await page.waitForTimeout(600);
  const siyuanText = await page.locator(".editor-wrap").innerText();
  check(
    "思源正文落页（标题/代码块）",
    siyuanText.includes("子文档正文") && siyuanText.includes("const a = 1"),
  );

  /* ---------- AI：LM Studio 预设 + 分功能模型 + 新动作 ---------- */
  await page.click(".tree-row:has-text('销账测试页')");
  await page.waitForTimeout(500);
  await page.click(".foot-row:has-text('设置')");
  await page.waitForSelector(".settings-modal");
  await page.click("[data-testid='settings-tab-ai']");
  await page.waitForSelector("[data-testid='ai-settings']");
  await page.click("[data-testid='ai-preset-LM Studio 本地']");
  await page.waitForTimeout(200);
  check(
    "LM Studio 预设快填（地址+占位 Key）",
    (await page.inputValue("[data-testid='ai-base-url']")) ===
      "http://localhost:1234/v1" &&
      (await page.inputValue("[data-testid='ai-api-key']")) === "lm-studio",
  );
  // 改回 mock 并配分功能模型：主 mock-main / 写作 mock-writing / 问答 mock-qa
  await page.fill("[data-testid='ai-base-url']", `${MOCK}/v1`);
  await page.fill("[data-testid='ai-api-key']", "sk-mock-test");
  await page.fill("[data-testid='ai-model']", "mock-main");
  await page.fill("[data-testid='ai-writing-model']", "mock-writing");
  await page.fill("[data-testid='ai-qa-model']", "mock-qa");
  await page.waitForTimeout(200);
  await page.click(".settings-modal .share-head .icon-btn");
  await page.waitForTimeout(300);
  await fetch(`${MOCK}/__reset`, { method: "POST" });

  const selectParagraph = async () => {
    const para = page
      .locator(".bn-editor [data-content-type='paragraph']", {
        hasText: "需要处理的文字",
      })
      .first();
    await para.click({ clickCount: 3 });
    await page.waitForSelector("[data-testid='ai-toolbar-btn']", { timeout: 8000 });
    await page.waitForTimeout(250);
  };
  const pickAction = async (action) => {
    await selectParagraph();
    await page.click("[data-testid='ai-toolbar-btn']");
    await page.waitForSelector("[data-testid='ai-menu']", { timeout: 5000 });
    await page.click(`[data-testid='ai-action-${action}']`);
    await page.waitForSelector("[data-testid='ai-panel']", { timeout: 5000 });
  };

  // 改语气：先选语气再生成（首次隐私说明先过）
  await pickAction("tone");
  if (await page.locator("[data-testid='ai-consent-accept']").count()) {
    await page.click("[data-testid='ai-consent-accept']");
  }
  await page.waitForSelector("[data-testid='ai-tone-row']", { timeout: 5000 });
  await page.click("[data-testid='ai-tone-口语化']");
  await page.click("[data-testid='ai-tone-generate']");
  await page.waitForSelector("[data-testid='ai-replace']", { timeout: 8000 });
  check(
    "AI 改语气（选语气后生成）",
    ((await page.textContent("[data-testid='ai-result']")) ?? "").includes(
      "【改语气结果】",
    ),
  );
  await page.click("[data-testid='ai-discard']");
  await page.waitForTimeout(300);

  await pickAction("title");
  await page.waitForSelector("[data-testid='ai-insert']", { timeout: 8000 });
  check(
    "AI 生成标题",
    ((await page.textContent("[data-testid='ai-result']")) ?? "").includes(
      "【标题结果】",
    ),
  );
  await page.click("[data-testid='ai-discard']");
  await page.waitForTimeout(300);

  await pickAction("summary");
  await page.waitForSelector("[data-testid='ai-insert']", { timeout: 8000 });
  check(
    "AI 生成摘要",
    ((await page.textContent("[data-testid='ai-result']")) ?? "").includes(
      "【摘要结果】",
    ),
  );
  await page.click("[data-testid='ai-discard']");
  await page.waitForTimeout(300);

  const counts = await (await fetch(`${MOCK}/__counts`)).json();
  check(
    "每功能选模型（写作动作走 writing 模型）",
    counts.models.length >= 3 &&
      counts.models.every((m) => m === "mock-writing"),
    JSON.stringify(counts.models),
  );
} catch (e) {
  check("脚本异常", false, e.stack || String(e));
} finally {
  if (browser) await browser.close().catch(() => {});
  server.kill();
  mock.kill();
  fs.rmSync(tmp, { recursive: true, force: true });
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} PASS`);
  process.exit(failed.length ? 1 : 0);
}
