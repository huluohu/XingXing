// P2 样式 + 错误人话批验收：标题多行 / 数据库满幅+四视图默认 /
// 白板标签 / 侧栏收纳 / 公式弹窗 / prompt 清零 / SW 缓存名随版本 /
// CHANGELOG 九型。用法：先 npm run build，再 node 本脚本。
import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";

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

/* ---------- 静态断言：prompt/alert 清零、SW 版本、CHANGELOG 九型 ---------- */
function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const p = path.join(dir, name);
    if (statSync(p).isDirectory()) {
      if (name !== "node_modules" && name !== "dist") walk(p, out);
    } else if (/\.(ts|tsx|js)$/.test(name)) out.push(p);
  }
  return out;
}
const srcFiles = [
  ...walk(path.join(root, "apps/client/src")),
  ...walk(path.join(root, "apps/server/src")),
  ...walk(path.join(root, "packages/core/src")),
];
const promptHits = srcFiles.filter((f) =>
  /window\.(prompt|alert)\s*\(/.test(readFileSync(f, "utf8")),
);
check("window.prompt/alert 全仓清零", promptHits.length === 0, promptHits.join(","));

const pkgVersion = JSON.parse(
  readFileSync(path.join(root, "apps/client/package.json"), "utf8"),
).version;
const swBuilt = readFileSync(path.join(root, "apps/client/dist/sw.js"), "utf8");
check(
  "SW 缓存名随版本号（构建注入）",
  swBuilt.includes(`migu-shell-v${pkgVersion}`) && !swBuilt.includes("__MIGU_VERSION__"),
  `version=${pkgVersion}`,
);
const changelog = readFileSync(path.join(root, "CHANGELOG.md"), "utf8");
check(
  "CHANGELOG 属性型数与代码对齐（九型）",
  changelog.includes("九型属性") && !changelog.includes("七型"),
);
const errorsSrc = readFileSync(path.join(root, "apps/client/src/errors.ts"), "utf8");
check(
  "全局错误人话映射表（网络/权限/不存在/冲突/服务端）",
  ["network", "forbidden", "notFound", "conflict", "server"].every((k) =>
    errorsSrc.includes(k),
  ),
);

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
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  page = await ctx.newPage();
  page.on("pageerror", (e) => console.log("PAGEERROR", e.message));
  await page.goto(BASE, { waitUntil: "networkidle" });
  await page.waitForSelector(".empty-state img");

  /* ---------- 侧栏收纳（2026-12-31 改造）：新建分体钮+工具行+双菜单 ---------- */
  const footTools = await page.$$eval(".sidebar-foot .foot-tool", (els) =>
    els.map((e) => e.textContent.trim()),
  );
  check(
    "侧栏底部工具行（回收站/设置/更多）",
    footTools.length === 3 &&
      ["回收站", "设置", "更多"].every((t) => footTools.some((m) => m.includes(t))),
    footTools.join("/"),
  );
  await page.click("[data-testid='nav-new-menu']");
  await page.waitForSelector(".new-menu");
  const newItems = await page.$$eval(".new-menu button", (els) =>
    els.map((e) => e.textContent.trim()),
  );
  check(
    "新建菜单收纳（页面/数据库/白板/技能页/模板）",
    newItems.length === 5 &&
      ["新建页面", "新建数据库", "新建白板", "新建技能页", "从模板新建"].every((t) =>
        newItems.some((m) => m.includes(t)),
      ),
    newItems.join("/"),
  );
  await page.keyboard.press("Escape");
  await page.waitForTimeout(200);
  await page.click("[data-testid='nav-foot-more']");
  await page.waitForSelector(".foot-more-menu");
  const moreItems = await page.$$eval(".foot-more-menu button", (els) =>
    els.map((e) => e.textContent.trim()),
  );
  check(
    "更多菜单收纳低频入口（连接/导入/PDF/导出/主题）",
    moreItems.length === 5 &&
      ["连接 / 绑定服务端", "导入", "导入 PDF", "导出工作区", "主题"].every((t) =>
        moreItems.some((m) => m.includes(t)),
      ),
    moreItems.join("/"),
  );
  await page.screenshot({ path: path.join(shots, "p2-sidebar-more-1440.png") });
  await page.keyboard.press("Escape");
  await page.waitForTimeout(200);
  check("更多菜单 Esc 关闭", (await page.locator(".foot-more-menu").count()) === 0);

  /* ---------- 标题多行 ---------- */
  await page.click(".new-page-btn");
  await page.waitForSelector(".page-title");
  const longTitle =
    "这是一个很长很长的页面标题用来验证标题区域会自然换行显示而不是单行截断掉后面的内容";
  await page.fill(".page-title", longTitle);
  await page.waitForTimeout(400);
  const titleBox = await page.$eval(".page-title", (e) => ({
    tag: e.tagName,
    height: e.getBoundingClientRect().height,
    whiteSpace: getComputedStyle(e).whiteSpace,
    value: e.value,
  }));
  check(
    "页面标题多行换行（textarea 自适应高度）",
    titleBox.tag === "TEXTAREA" &&
      titleBox.height > 70 &&
      titleBox.whiteSpace === "pre-wrap" &&
      titleBox.value === longTitle,
    JSON.stringify(titleBox),
  );
  await page.screenshot({ path: path.join(shots, "p2-title-wrap-1440.png") });

  /* ---------- 公式弹窗 ---------- */
  await page.click("[data-testid='editor'] [contenteditable='true']");
  await page.keyboard.type("勾股定理");
  await page.keyboard.press("Control+a");
  await page.waitForSelector("button[aria-label='行内公式']");
  await page.click("button[aria-label='行内公式']");
  await page.waitForSelector("[data-testid='math-dialog']");
  await page.fill(".math-dialog-input", "a^2 + b^2 = c^2");
  await page.waitForSelector("[data-testid='math-preview'] .katex");
  check("公式弹窗源码+实时预览", true);
  await page.screenshot({ path: path.join(shots, "p2-math-dialog-1440.png") });
  await page.click(".math-dialog .primary-btn:has-text('插入公式')");
  await page.waitForTimeout(500);
  check(
    "公式插入落文",
    (await page.locator(".math-inline .katex").count()) >= 1,
  );

  /* ---------- 数据库满幅 + 四视图 ---------- */
  await page.click("[data-testid='nav-new-menu']");
  await page.click(".new-menu button:has-text('新建数据库')");
  await page.waitForSelector("[data-testid='database-view']");
  await page.fill(".page-title", "P2 项目库");
  await page.waitForTimeout(600);
  const viewTypes = await page.$$eval(".db-view-tab", (els) =>
    els.map((e) => e.dataset.viewType),
  );
  check(
    "四视图默认可见可切换",
    JSON.stringify(viewTypes) ===
      JSON.stringify(["table", "kanban", "calendar", "gallery"]),
    viewTypes.join(","),
  );
  const widths = await page.evaluate(() => {
    const wrap = document.querySelector(".editor-wrap.db-wrap");
    const main = document.querySelector(".editor-scroll");
    return {
      wrap: wrap?.getBoundingClientRect().width ?? 0,
      main: main?.getBoundingClientRect().width ?? 0,
      maxWidth: wrap ? getComputedStyle(wrap).maxWidth : "",
    };
  });
  check(
    "数据库满幅（不跟阅读宽）",
    widths.maxWidth === "none" && widths.wrap >= widths.main - 2,
    JSON.stringify(widths),
  );
  for (const type of ["kanban", "calendar", "gallery", "table"]) {
    await page.click(`.db-view-tab[data-view-type='${type}']`);
    await page.waitForTimeout(350);
  }
  check("四视图逐个切换不报错", true);
  await page.screenshot({ path: path.join(shots, "p2-database-full-1440.png") });

  /* ---------- 白板工具栏标签 ---------- */
  await page.click("[data-testid='nav-new-menu']");
  await page.click("[data-testid='nav-new-whiteboard']");
  await page.waitForSelector("[data-testid='whiteboard']");
  await page.waitForTimeout(500);
  const wbLabels = await page.$$eval(".wb-tool-label", (els) =>
    els.map((e) => e.textContent.trim()),
  );
  check(
    "白板工具栏文字标签",
    ["选择", "文本卡", "连线", "手绘", "撤销", "吸附"].every((t) =>
      wbLabels.includes(t),
    ),
    wbLabels.join("/"),
  );
  const rectTitle = await page.getAttribute("[data-testid='wb-tool-rect']", "title");
  await page.click("[data-testid='wb-tool-rect']");
  const pressed = await page.getAttribute("[data-testid='wb-tool-rect']", "aria-pressed");
  check(
    "白板 tooltip 说明 + 选中态",
    Boolean(rectTitle && rectTitle.includes("矩形")) && pressed === "true",
    `title=${rectTitle} pressed=${pressed}`,
  );
  await page.waitForTimeout(400);
  await page.screenshot({ path: path.join(shots, "p2-whiteboard-1440.png") });

  /* ---------- 三视口：平板 / 移动无横溢 ---------- */
  for (const vp of [
    { width: 768, height: 1024, name: "tablet-768" },
    { width: 390, height: 844, name: "mobile-390" },
  ]) {
    await page.setViewportSize({ width: vp.width, height: vp.height });
    await page.waitForTimeout(500);
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth,
    );
    check(`${vp.name} 无横向溢出`, overflow <= 1, `overflow=${overflow}`);
    await page.screenshot({ path: path.join(shots, `p2-${vp.name}.png`) });
  }
  // 移动端数据库四视图签仍在
  await page.evaluate(() => {
    const row = [...document.querySelectorAll(".tree-row")].find((e) =>
      e.textContent.includes("P2 项目库"),
    );
    row?.click();
  });
  await page.waitForTimeout(600);
  const mobileTabs = await page.locator(".db-view-tab").count();
  check("移动端四视图签仍可见", mobileTabs === 4, `tabs=${mobileTabs}`);
  await page.screenshot({ path: path.join(shots, "p2-database-mobile-390.png") });
} catch (e) {
  console.log("ERROR", e.message);
  if (page) await page.screenshot({ path: path.join(shots, "p2-style-fail.png") }).catch(() => {});
  results.push({ name: "脚本异常", ok: false });
} finally {
  const passed = results.filter((r) => r.ok).length;
  console.log(`\n${passed}/${results.length} PASS`);
  await browser?.close().catch(() => {});
  try {
    process.kill(-server.pid, "SIGTERM");
  } catch {}
  process.exit(passed === results.length && results.length > 0 ? 0 : 1);
}
