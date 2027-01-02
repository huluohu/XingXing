// M1c 验收：导出 MD/HTML/工作区 ZIP、导入 MD/Notion 包对账、
// 版本快照/预览/恢复、模板建页/存模板/删模板。
// 用法：先 npm run build，再 node 本脚本。
import { createRequire } from "node:module";
import { spawn, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";

const require = createRequire(process.env.PLAYWRIGHT_ANCHOR || "/home/hatch/workspace/verify-lab/anchor.js");
const { chromium } = require("playwright");
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const shots = path.join(root, "docs/m0-screenshots");
const BASE = "http://127.0.0.1:4173";
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "migu-m1c-"));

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
  const ctx = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    acceptDownloads: true,
  });
  page = await ctx.newPage();
  // 导出优先 showSaveFilePicker 选位置；本脚本核对内容走下载降级路径，
  // 关掉 picker（picker 路径由 verify-save-location.mjs mock 覆盖）
  await page.addInitScript(() => { delete window.showSaveFilePicker; });
  page.on("pageerror", (e) => console.log("PAGEERROR", e.message));
  page.on("console", (m) => { if (m.type() === "error") console.log("CONSOLE", m.text()); });
  await page.goto(BASE, { waitUntil: "networkidle" });
  await page.waitForSelector(".empty-state img");

  /* 种子：目标页 + 富文本页（标题/待办/代码/表格/引用/双链/图片） */
  const seed = await page.evaluate(async () => {
    const storage = window.__mgStorage;
    const ws = await storage.getWorkspace();
    const target = await storage.createPage({
      workspaceId: ws.id,
      parentId: null,
      title: "目标页面",
    });
    await storage.savePageDoc({
      pageId: target.id,
      content: [
        { id: "t1", type: "paragraph", props: {}, content: [{ type: "text", text: "目标页正文", styles: {} }], children: [] },
      ],
      yjsState: null,
      updatedAt: Date.now(),
    });
    const rich = await storage.createPage({
      workspaceId: ws.id,
      parentId: null,
      title: "导出测试页",
    });
    const t = (text, styles = {}) => [{ type: "text", text, styles }];
    const png =
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==";
    await storage.savePageDoc({
      pageId: rich.id,
      content: [
        { id: "a", type: "heading", props: { level: 2 }, content: t("章节一"), children: [] },
        {
          id: "b", type: "paragraph", props: {}, children: [],
          content: [
            { type: "text", text: "粗体", styles: { bold: true } },
            { type: "text", text: "与链接到", styles: {} },
            { type: "pageLink", props: { pageId: target.id } },
          ],
        },
        { id: "c", type: "checkListItem", props: { checked: true }, content: t("已完成事项"), children: [] },
        { id: "d", type: "checkListItem", props: { checked: false }, content: t("未完成事项"), children: [] },
        { id: "e", type: "codeBlock", props: { language: "typescript" }, content: t("const x = 1;"), children: [] },
        { id: "f", type: "quote", props: {}, content: t("佩之不迷，存得下，找得回"), children: [] },
        {
          id: "g", type: "table", props: {}, children: [],
          content: {
            type: "tableContent", columnWidths: [160, 160], headerRows: 1,
            rows: [
              { cells: [t("列甲", { bold: true }), t("列乙", { bold: true })] },
              { cells: [t("值一"), t("值二")] },
            ],
          },
        },
        { id: "h", type: "image", props: { url: png, caption: "像素图" }, content: undefined, children: [] },
      ],
      yjsState: null,
      updatedAt: Date.now(),
    });
    return { richId: rich.id, targetId: target.id };
  });
  await page.reload({ waitUntil: "networkidle" });
  await page.click(".tree-row:has-text('导出测试页')");
  await page.waitForSelector("[data-testid='editor']");

  const openTopMenu = async () => {
    await page.click(".topbar-actions button[aria-label='更多操作']");
    await page.waitForSelector(".context-menu");
  };
  const downloadText = async (action) => {
    const [download] = await Promise.all([
      page.waitForEvent("download"),
      action(),
    ]);
    const file = path.join(tmp, download.suggestedFilename());
    await download.saveAs(file);
    return { file, name: download.suggestedFilename() };
  };

  /* 导出 Markdown 内容核对 */
  await openTopMenu();
  const mdDl = await downloadText(() =>
    page.click(".context-menu button:has-text('导出 Markdown')"),
  );
  const md = fs.readFileSync(mdDl.file, "utf8");
  check(
    "导出 MD 内容",
    (mdDl.name.endsWith(".md") || mdDl.name === "download") &&
      md.includes("# 导出测试页") &&
      md.includes("## 章节一") &&
      md.includes("**粗体**") &&
      md.includes("[[目标页面]]") &&
      md.includes("- [x] 已完成事项") &&
      md.includes("- [ ] 未完成事项") &&
      md.includes("```typescript") &&
      md.includes("> 佩之不迷，存得下，找得回") &&
      md.includes("| 列甲 | 列乙 |") &&
      md.includes("![像素图](data:image/png"),
    mdDl.name,
  );

  /* 导出 HTML */
  await openTopMenu();
  const htmlDl = await downloadText(() =>
    page.click(".context-menu button:has-text('导出 HTML')"),
  );
  const html = fs.readFileSync(htmlDl.file, "utf8");
  check(
    "导出 HTML 内容",
    html.includes("<h1>导出测试页</h1>") &&
      html.includes("<table>") &&
      html.includes("<strong>粗体</strong>") &&
      html.includes("目标页面"),
  );

  /* 数据库 + 工作区 ZIP 结构 */
  await page.evaluate(async () => {
    const storage = window.__mgStorage;
    const ws = await storage.getWorkspace();
    const db = await storage.createPage({
      workspaceId: ws.id, parentId: null, kind: "database", title: "任务库",
    });
    const data = await storage.getDatabase(db.id);
    const row = await storage.createRow(db.id, "第一行任务");
    const status = data.def.properties[0];
    const doing = status.options.find((o) => o.name === "进行中");
    await storage.updateRowValues(row.id, { [status.id]: doing.id });
  });
  await page.reload({ waitUntil: "networkidle" });
  await page.click(".tree-row:has-text('导出测试页')");
  await page.waitForSelector("[data-testid='editor']");
  const zipDl = await downloadText(async () => {
    await page.click("[data-testid='nav-foot-more']");
    await page.click(".foot-more-menu button:has-text('导出工作区')");
  });
  const zipList = execFileSync("python3", [
    "-c",
    `import zipfile,sys; z=zipfile.ZipFile(sys.argv[1]); print("\\n".join(z.namelist())); print("---CSV---"); print(z.read([n for n in z.namelist() if n.endswith(".csv")][0]).decode("utf-8-sig"))`,
    zipDl.file,
  ]).toString();
  check(
    "工作区 ZIP 结构+CSV+附件",
    zipList.includes("导出测试页.md") &&
      zipList.includes("任务库/任务库.csv") &&
      zipList.includes("任务库/第一行任务.md") &&
      zipList.includes("assets/image-1.png") &&
      zipList.includes("名称,状态,日期") &&
      zipList.includes("第一行任务,进行中"),
    zipList.split("\n").slice(0, 6).join(" / "),
  );

  /* 导入 Markdown 文件 */
  const importMd = path.join(tmp, "随手记.md");
  fs.writeFileSync(
    importMd,
    "# 导入的笔记\n\n这是**导入正文**，链到 [[目标页面]]。\n\n- [ ] 待办一\n- 普通列表\n\n## 小节\n\n> 引用一句\n",
  );
  await page.click("[data-testid='nav-foot-more']");
  await page.click(".foot-more-menu button:text-is('导入')");
  await page.waitForSelector(".import-modal");
  const [mdChooser] = await Promise.all([
    page.waitForEvent("filechooser"),
    page.click('.import-options button >> nth=0'),
  ]);
  await mdChooser.setFiles({
    name: "随手记.md",
    mimeType: "text/markdown",
    buffer: fs.readFileSync(importMd),
  });
  await page.waitForSelector(".report-modal");
  const report1 = await page.locator(".report-modal").innerText();
  check("导入 MD 对账", report1.includes("1 页") && report1.includes("导入的笔记"));
  await page.click(".report-modal .primary-btn");
  await page.click(".tree-row:has-text('导入的笔记')");
  await page.waitForSelector("[data-testid='editor']");
  await page.waitForTimeout(600);
  const importedText = await page.locator(".editor-wrap").innerText();
  check(
    "导入 MD 内容落页",
    importedText.includes("导入正文") && importedText.includes("目标页面"),
  );

  /* 导入 Notion 包：MD+CSV+行页 MD+图片+不支持文件 */
  const notionZip = path.join(tmp, "notion-export.zip");
  execFileSync("python3", [
    "-c",
    `
import zipfile, sys
z = zipfile.ZipFile(sys.argv[1], "w", zipfile.ZIP_DEFLATED)
z.writestr("项目总览 abcdef0123456789abcdef0123456789.md", "# 项目总览\\n\\n总览正文，含图：\\n\\n![示意](pic.png)\\n")
z.writestr("pic.png", bytes.fromhex("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c6360000000020001e221bc330000000049454e44ae426082"))
z.writestr("任务表.csv", "名称,状态,工时,截止,完成\\n写方案,进行中,8,2027-02-01,No\\n做评审,已完成,3,2027-02-03,Yes\\n")
z.writestr("任务表/写方案.md", "# 写方案\\n\\n行页正文内容。\\n")
z.writestr("说明.txt", "不支持的文件")
z.close()
`,
    notionZip,
  ]);
  await page.click("[data-testid='nav-foot-more']");
  await page.click(".foot-more-menu button:text-is('导入')");
  await page.waitForSelector(".import-modal");
  const [zipChooser] = await Promise.all([
    page.waitForEvent("filechooser"),
    page.click('.import-options button >> nth=2'),
  ]);
  await zipChooser.setFiles({
    name: "notion-export.zip",
    mimeType: "application/zip",
    buffer: fs.readFileSync(notionZip),
  });
  await page.waitForSelector(".report-modal");
  const report2 = await page.locator(".report-modal").innerText();
  check(
    "Notion 包对账",
    report2.includes("1 个数据库") &&
      report2.includes("2 行") &&
      report2.includes("1 跳过") &&
      report2.includes("说明.txt"),
    report2.replace(/\n/g, " ").slice(0, 120),
  );
  await page.waitForTimeout(450);
  await page.screenshot({ path: path.join(shots, "19-export-import.png") });
  await page.click(".report-modal .primary-btn");
  await page.click(".tree-row:has-text('任务表')");
  await page.waitForSelector("[data-testid='database-view']");
  await page.waitForTimeout(600);
  const dbText = await page.locator("[data-testid='database-view']").innerText();
  check(
    "CSV 建库行与属性",
    dbText.includes("写方案") && dbText.includes("进行中") && dbText.includes("做评审"),
  );

  /* 版本历史：快照已生成 → 改内容（节流不打新版）→ 预览恢复 → 备份 */
  await page.click(".tree-row:has-text('导出测试页')");
  await page.waitForSelector("[data-testid='editor']");
  const versionCount0 = await page.evaluate(async (id) => {
    return (await window.__mgStorage.listVersions(id)).length;
  }, seed.richId);
  await page.evaluate(async (id) => {
    const storage = window.__mgStorage;
    await storage.savePageDoc({
      pageId: id,
      content: [
        { id: "x", type: "paragraph", props: {}, content: [{ type: "text", text: "改坏的新内容", styles: {} }], children: [] },
      ],
      yjsState: null,
      updatedAt: Date.now(),
    });
  }, seed.richId);
  const versionCount1 = await page.evaluate(async (id) => {
    return (await window.__mgStorage.listVersions(id)).length;
  }, seed.richId);
  check(
    "快照生成+节流",
    versionCount0 >= 1 && versionCount1 === versionCount0,
    `v0=${versionCount0} v1=${versionCount1}`,
  );
  await page.reload({ waitUntil: "networkidle" });
  await page.click(".tree-row:has-text('导出测试页')");
  await page.waitForSelector("[data-testid='editor']");
  await openTopMenu();
  await page.click(".context-menu button:has-text('版本历史')");
  await page.waitForSelector(".version-item");
  await page.click(".version-item >> nth=0");
  await page.waitForSelector(".version-preview");
  const previewText = await page.locator(".version-preview").innerText();
  check("版本预览只读", previewText.includes("章节一") && previewText.includes("已完成事项"));
  await page.waitForTimeout(450);
  await page.screenshot({ path: path.join(shots, "20-version-history.png") });
  await page.click(".version-modal .primary-btn");
  await page.waitForTimeout(800);
  const restoredText = await page.locator(".editor-wrap").innerText();
  const versionCount2 = await page.evaluate(async (id) => {
    return (await window.__mgStorage.listVersions(id)).length;
  }, seed.richId);
  check(
    "恢复版本+自动备份",
    restoredText.includes("章节一") && versionCount2 > versionCount1,
    `v2=${versionCount2}`,
  );

  /* 模板：内置建页 / 存为模板 / 删除 */
  await page.click("[data-testid='nav-new-menu']");
  await page.click(".new-menu button:has-text('从模板新建')");
  await page.waitForSelector(".template-grid");
  await page.click(".template-card:has-text('会议纪要')");
  await page.waitForSelector("[data-testid='editor']");
  await page.waitForTimeout(700);
  const tplText = await page.locator(".editor-wrap").innerText();
  const tplTitle = await page.locator(".page-title").inputValue();
  check(
    "模板建页",
    tplTitle.includes("会议纪要") && tplText.includes("行动项") && tplText.includes("参会人"),
    tplTitle,
  );
  await openTopMenu();
  await page.click(".context-menu button:has-text('存为模板')");
  await page.waitForSelector(".tpl-name-input");
  await page.fill(".tpl-name-input", "我的会议模板");
  await page.click(".modal .primary-btn:has-text('保存模板')");
  await page.waitForTimeout(500);
  await page.click("[data-testid='nav-new-menu']");
  await page.click(".new-menu button:has-text('从模板新建')");
  await page.waitForSelector(".template-grid");
  const hasCustom =
    (await page.locator(".template-card:has-text('我的会议模板')").count()) === 1;
  check("存为模板进库", hasCustom);
  await page.hover(".template-card-wrap:has-text('我的会议模板')");
  await page.click("button[aria-label='删除模板 我的会议模板']");
  await page.waitForTimeout(500);
  check(
    "删除用户模板",
    (await page.locator(".template-card:has-text('我的会议模板')").count()) === 0,
  );
  await page.click(".templates-modal .ghost-btn");
} catch (err) {
  console.log("ERROR", err);
  if (page) {
    await page.screenshot({ path: path.join(shots, "m1c-fail.png") }).catch(() => {});
  }
  results.push({ name: "脚本异常", ok: false });
} finally {
  if (browser) await browser.close();
  try {
    process.kill(-server.pid);
  } catch {}
  const passed = results.filter((r) => r.ok).length;
  console.log(`\n${passed}/${results.length} PASS`);
  process.exit(passed === results.length ? 0 : 1);
}
