// P3a 验收：公式（块/行内/错误态）+ Mermaid + 代码块（语言/行号/复制/高亮）
// + 日记（建页归档/打卡/年历/速记追加）+ 性能量测（50 公式渲染、365 天日历）。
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
    permissions: ["clipboard-read", "clipboard-write"],
  });
  page = await ctx.newPage();
  page.on("pageerror", (e) => console.log("PAGEERROR", e.message));
  await page.goto(BASE, { waitUntil: "networkidle" });
  await page.waitForSelector(".empty-state img, .page-title");

  /* 种子：公式页（50 块公式 + 行内 + 错误公式 + Mermaid + 代码块） */
  const seed = await page.evaluate(async () => {
    const storage = window.__xxStorage;
    const ws = await storage.getWorkspace();
    const text = (t) => [{ type: "text", text: t, styles: {} }];
    const blocks = [
      { id: "p3a-h", type: "heading", props: { level: 2 }, content: text("公式与图表"), children: [] },
      {
        id: "p3a-inline", type: "paragraph", props: {},
        content: [
          { type: "text", text: "质能方程 ", styles: {} },
          { type: "mathInline", props: { tex: "E = mc^2" } },
          { type: "text", text: " 与勾股定理", styles: {} },
        ],
        children: [],
      },
      { id: "p3a-math", type: "mathBlock", props: { tex: "\\int_0^1 x^2 \\, dx = \\frac{1}{3}" }, children: [] },
      { id: "p3a-math-err", type: "mathBlock", props: { tex: "\\frac{1}{" }, children: [] },
      {
        id: "p3a-mermaid", type: "mermaidBlock",
        props: { code: "graph TD\n  A[开始] --> B{判断}\n  B -->|是| C[完成]\n  B -->|否| A" },
        children: [],
      },
      {
        id: "p3a-code", type: "codeBlock", props: { language: "typescript" },
        content: text("const answer: number = 42;\nfunction greet(name: string) {\n  return `你好，${name}`;\n}"),
        children: [],
      },
    ];
    for (let i = 0; i < 50; i++) {
      blocks.push({
        id: `p3a-f${i}`, type: "mathBlock",
        props: { tex: `\\sum_{k=1}^{${i + 10}} k^2 = \\frac{n(n+1)(2n+1)}{6}` },
        children: [],
      });
    }
    const pageMeta = await storage.createPage({ workspaceId: ws.id, parentId: null, title: "公式图表页" });
    await storage.savePageDoc({ pageId: pageMeta.id, content: blocks, yjsState: null, updatedAt: Date.now() });
    return pageMeta.id;
  });
  check("种子公式页创建", Boolean(seed));

  const t0 = Date.now();
  await page.reload({ waitUntil: "networkidle" });
  await page.click(".tree-row:has-text('公式图表页')");
  await page.waitForSelector(".math-block .katex", { timeout: 15000 });
  await page.waitForFunction(
    () => document.querySelectorAll(".math-block .katex").length >= 51,
    null,
    { timeout: 15000 },
  );
  const renderMs = Date.now() - t0;
  const katexCount = await page.locator(".math-block .katex").count();
  check("51 个块公式渲染（含 50 量测块）", katexCount >= 51, `${katexCount} 个，打开到渲染完成 ${renderMs}ms`);
  check("行内公式渲染", (await page.locator(".math-inline .katex").count()) >= 1);
  const errText = await page.locator(".src-block-error").first().textContent().catch(() => null);
  check("错误公式红字提示不崩", Boolean(errText && errText.length > 0), (errText ?? "").slice(0, 60));

  await page.waitForSelector(".mermaid-svg svg", { timeout: 20000 });
  check("Mermaid 渲染为 SVG", true);

  /* 代码块：高亮层 + 语言选择 + 行号 + 复制 */
  await page.waitForSelector(".code-hl-pre code .hljs-keyword", { timeout: 15000 });
  check("代码语法高亮", true);
  await page.evaluate(() => {
    document
      .querySelector('.bn-block-content[data-content-type="codeBlock"]')
      ?.scrollIntoView({ block: "center" });
  });
  await page.waitForTimeout(600);
  await page.evaluate(() => {
    document
      .querySelector('.bn-block-content[data-content-type="codeBlock"]')
      ?.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
  });
  await page.waitForTimeout(300);
  await page.click(".code-ln-btn");
  await page.waitForTimeout(300);
  const gutter = await page.locator(".code-gutter").first().textContent();
  check("行号开关", (gutter ?? "").includes("1") && (gutter ?? "").includes("4"), JSON.stringify(gutter));
  await page.selectOption(".code-lang-select", "python");
  for (let i = 0; i < 6; i++) {
    const v = await page.evaluate(async (pageId) => {
      const doc = await window.__xxStorage.getPageDoc(pageId);
      return doc.content.find((b) => b.type === "codeBlock")?.props?.language;
    }, seed);
    if (v === "python") break;
    await page.waitForTimeout(500);
  }
  const langSaved = await page.evaluate(async (pageId) => {
    const doc = await window.__xxStorage.getPageDoc(pageId);
    const code = doc.content.find((b) => b.type === "codeBlock");
    return code?.props?.language;
  }, seed);
  const domLang = await page.evaluate(() =>
    document.querySelector('.bn-block-content[data-content-type="codeBlock"]')?.getAttribute("data-language"),
  );
  check("语言选择落库", langSaved === "python", `${langSaved} dom=${domLang}`);
  await page.evaluate(() => {
    document
      .querySelector('.bn-block-content[data-content-type="codeBlock"]')
      ?.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
  });
  await page.waitForTimeout(200);
  await page.click(".code-overlay .code-copy:not(.code-ln-btn)");
  await page.waitForTimeout(300);
  const clip = await page.evaluate(() => navigator.clipboard.readText()).catch(() => "");
  check("代码复制", clip.includes("const answer"), clip.slice(0, 30));

  await page.evaluate(() => window.scrollTo(0, 0));
  await page.waitForTimeout(400);
  await page.screenshot({ path: path.join(shots, "37-formula-mermaid.png") });

  /* 搜索索引含公式源码 */
  const searchHit = await page.evaluate(async () => {
    const hits = await window.__xxStorage.searchPages("mc^2");
    return hits.length;
  });
  check("搜索索引含公式源码", searchHit >= 1, `${searchHit} 条`);

  /* 日记：打开面板 → 写今日日记 → 归档结构 + 模板 */
  await page.click("[data-testid='nav-diary']");
  await page.waitForSelector("[data-testid='diary-calendar']");
  check("日记月历渲染", (await page.locator(".diary-cal-day").count()) === 42);
  await page.click("[data-testid='diary-today']");
  await page.waitForFunction(
    () => /\d{4}-\d{2}-\d{2} 周/.test(document.querySelector(".page-title")?.value ?? ""),
    null,
    { timeout: 10000 },
  );
  const diaryMeta = await page.evaluate(async () => {
    const storage = window.__xxStorage;
    const ws = await storage.getWorkspace();
    const pages = await storage.listPages(ws.id);
    const diary = pages.find((p) => (p.tags ?? []).includes("日记") && /\d{4}-\d{2}-\d{2}/.test((p.tags ?? []).join(" ")));
    const parent = pages.find((p) => p.id === diary?.parentId);
    const grand = pages.find((p) => p.id === parent?.parentId);
    const doc = diary ? await storage.getPageDoc(diary.id) : null;
    return {
      title: diary?.title, tags: diary?.tags,
      parent: parent?.title, grand: grand?.title,
      hasTemplate: JSON.stringify(doc?.content ?? []).includes("今日记事"),
    };
  });
  check("今日日记建页+年月归档", /年\d+月/.test(diaryMeta.parent ?? "") && diaryMeta.grand === "日记", JSON.stringify(diaryMeta));
  check("日记模板预填", diaryMeta.hasTemplate);

  /* 打卡：心情 + 习惯 */
  await page.click("[data-testid='nav-diary']");
  await page.waitForSelector("[data-testid='diary-checkin']");
  await page.click(".diary-mood[aria-label='心情 😄']");
  await page.click(".diary-habit:has-text('阅读')");
  await page.waitForTimeout(500);
  const checkin = await page.evaluate(async () => {
    const storage = window.__xxStorage;
    const ws = await storage.getWorkspace();
    const pages = await storage.listPages(ws.id);
    const diary = pages.find((p) => (p.tags ?? []).includes("日记") && /\d{4}-\d{2}-\d{2}/.test((p.tags ?? []).join(" ")));
    return diary?.tags ?? [];
  });
  check("心情/习惯打卡落库", checkin.includes("心情:😄") && checkin.includes("习惯:阅读"), JSON.stringify(checkin));

  /* 年历回顾 */
  const yearT0 = Date.now();
  await page.click(".diary-year-toggle");
  await page.waitForSelector("[data-testid='diary-year']");
  const yearCells = await page.locator(".diary-year-cell").count();
  check("年历热力图", yearCells >= 365, `${yearCells} 格，渲染 ${Date.now() - yearT0}ms`);
  await page.screenshot({ path: path.join(shots, "38-diary.png") });
  await page.keyboard.press("Escape").catch(() => {});
  await page.waitForTimeout(300);
  // Esc 已关一层弹窗；若仍开着再点关闭钮
  if (await page.locator(".diary-modal").count()) {
    await page.click(".diary-modal .icon-btn[aria-label='关闭']");
  }

  /* 365 天日记量测：批量种子后重开面板量日历渲染 */
  await page.evaluate(async () => {
    const storage = window.__xxStorage;
    const ws = await storage.getWorkspace();
    const pages = await storage.listPages(ws.id);
    const root = pages.find((p) => p.title === "日记" && p.parentId === null);
    const now = new Date();
    for (let i = 1; i <= 365; i++) {
      const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - i);
      const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
      const p = await storage.createPage({ workspaceId: ws.id, parentId: root.id, title: `${key} 日记` });
      await storage.updatePage(p.id, { icon: "📔", tags: ["日记", key] });
    }
  });
  await page.reload({ waitUntil: "networkidle" });
  const calT0 = Date.now();
  await page.click("[data-testid='nav-diary']");
  await page.waitForSelector("[data-testid='diary-calendar'] .diary-dot");
  const calMs = Date.now() - calT0;
  const recentRows = await page.locator(".diary-recent-row").count();
  check("365 天日记月历渲染", calMs < 3000, `${calMs}ms`);
  check("最近列表增量渲染不全量", recentRows <= 30, `${recentRows} 行`);
  await page.click(".diary-modal .icon-btn[aria-label='关闭']");

  /* 速记直达今日日记追加 */
  await page.click(".nav-row[aria-label='快速记录']");
  await page.waitForSelector(".quick-modal");
  await page.click(".quick-target-btn:has-text('今日日记')");
  await page.fill(".quick-modal input[aria-label='速记内容']", "速记追加验证一条");
  await page.keyboard.press("Enter");
  await page.waitForTimeout(1200);
  await page.keyboard.press("Escape");
  const appended = await page.evaluate(async () => {
    const storage = window.__xxStorage;
    const ws = await storage.getWorkspace();
    const pages = await storage.listPages(ws.id);
    const now = new Date();
    const key = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
    const diary = pages.find((p) => (p.tags ?? []).includes(key));
    const doc = diary ? await storage.getPageDoc(diary.id) : null;
    return JSON.stringify(doc?.content ?? []).includes("速记追加验证一条");
  });
  check("速记追加到今日日记", appended);

  /* AI 设置页：智谱 Coding 预设 + 代理路径明示 + 截图 */
  await page.evaluate(() => {
    [...document.querySelectorAll(".foot-row")]
      .find((el) => el.textContent?.includes("设置"))
      ?.click();
  });
  await page.waitForSelector("[data-testid='settings-tab-ai']");
  await page.click("[data-testid='settings-tab-ai']");
  await page.waitForSelector("[data-testid='ai-settings']");
  const presetText = await page.locator("[data-testid='ai-settings']").innerText();
  check("智谱 Coding 预设", presetText.includes("智谱 Coding"));
  check("数据去向明示代理路径", presetText.includes("代理转发") && presetText.includes("不落库"));
  await page.click("button:has-text('智谱 Coding')");
  await page.waitForTimeout(300);
  const baseUrlVal = await page.evaluate(() => {
    const inputs = [...document.querySelectorAll("[data-testid='ai-settings'] input")];
    return inputs.map((i) => i.value).find((v) => v.includes("bigmodel")) ?? "";
  });
  check("智谱 Coding 地址填入", baseUrlVal === "https://open.bigmodel.cn/api/coding/paas/v4", baseUrlVal);
  await page.screenshot({ path: path.join(shots, "39-ai-settings-proxy.png") });

  /* 分包量测：首屏 index 不含 katex/mermaid 实现 */
  const assets = fs.readdirSync(path.join(root, "apps/client/dist/assets"));
  const sizeOf = (re) =>
    assets.filter((f) => re.test(f)).reduce((sum, f) => sum + fs.statSync(path.join(root, "apps/client/dist/assets", f)).size, 0);
  const indexSize = sizeOf(/^index-.*\.js$/);
  const katexSize = sizeOf(/^katex-.*\.js$/);
  const hljsSize = sizeOf(/^common-.*\.js$/);
  console.log(`PERF index=${indexSize} katexChunk=${katexSize} hljsChunk=${hljsSize} formulaRenderMs=${renderMs} diaryCalMs=${calMs}`);
  check("KaTeX 独立分包", katexSize > 100000, `${Math.round(katexSize / 1024)}KB`);
} catch (e) {
  console.error("ERROR", e);
  try {
    console.log("BODY:", (await page.evaluate(() => document.body.innerText)).slice(0, 1200));
    await page.screenshot({ path: "/tmp/p3a-debug.png" });
  } catch {}
  check("脚本执行", false, String(e?.message ?? e));
} finally {
  await browser?.close();
  try {
    process.kill(-server.pid, "SIGTERM");
  } catch {}
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
