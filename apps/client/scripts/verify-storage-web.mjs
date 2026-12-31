// 存储面板验收（性能专项第2段C）：单机 IDB 盘点+一键清理、联机服务端
// 盘点，两张截图落 docs/m0-screenshots/storage-{local,linked}.png。
// 用法：先 npm run build && npm run build:server，再 node 本脚本。
import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(process.env.PLAYWRIGHT_ANCHOR || "/home/hatch/workspace/verify-lab/anchor.js");
const { chromium } = require("playwright");
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const shots = path.join(root, "docs/m0-screenshots");
const PORT = 33234;
const BASE = `http://127.0.0.1:${PORT}`;
const dataDir = mkdtempSync(path.join(tmpdir(), "xx-storage-web-"));

const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? " — " + detail : ""}`);
};

const server = spawn("node", ["apps/server/dist/index.js"], {
  cwd: root,
  env: {
    ...process.env,
    PORT: String(PORT),
    HOST: "127.0.0.1",
    PGLITE_DATA_DIR: path.join(dataDir, "pglite"),
    ATTACHMENT_DIR: path.join(dataDir, "attachments"),
    ALLOW_REGISTRATION: "true",
    LOG_LEVEL: "silent",
  },
  stdio: ["ignore", "pipe", "pipe"],
});
let serverLog = "";
server.stdout.on("data", (d) => (serverLog += d));
server.stderr.on("data", (d) => (serverLog += d));
async function waitHealth() {
  for (let i = 0; i < 80; i++) {
    try {
      const r = await fetch(`${BASE}/api/health`);
      if (r.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error("server not up\n" + serverLog);
}

const para = (text) => ({
  id: Math.random().toString(36).slice(2),
  type: "paragraph",
  props: {},
  content: [{ type: "text", text, styles: {} }],
  children: [],
});

let browser;
try {
  await waitHealth();
  browser = await chromium.launch();

  /* ---------- 单机模式 ---------- */
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => console.log("PAGEERROR", e.message));
  await page.goto(BASE, { waitUntil: "networkidle" });
  await page.waitForSelector(".empty-state img");
  // 经真实存储接口造数据：正文页 + 回收站页 + 孤儿附件 + 被引用附件
  const seeded = await page.evaluate(async () => {
    const s = window.__xxStorage;
    const ws = await s.getWorkspace();
    const mk = async (title, text) => {
      const p = await s.createPage({ workspaceId: ws.id, parentId: null, title });
      await s.savePageDoc({
        pageId: p.id,
        content: [{
          id: "b1", type: "paragraph", props: {},
          content: [{ type: "text", text, styles: {} }], children: [],
        }],
        yjsState: null, updatedAt: Date.now(),
      });
      return p;
    };
    const alive = await mk("存储验收正文页", "正文内容".repeat(200));
    await s.createVersion(alive.id);
    const trash = await mk("回收站里的页", "待清理".repeat(100));
    await s.updatePage(trash.id, { deletedAt: Date.now() });
    const orphanId = await s.putAttachment(new Uint8Array(6000).fill(3).buffer, "application/octet-stream");
    const refId = await s.putAttachment(new Uint8Array(4000).fill(5).buffer, "application/pdf");
    const pdf = await mk("PDF 页", "批注页");
    await s.updatePage(pdf.id, { pdfAttachmentId: refId });
    const stats = await s.storageStats(ws.id);
    return { wsId: ws.id, orphanId, refId, stats };
  });
  const cat = (stats, key) => stats.categories.find((c) => c.key === key);
  check("单机盘点：回收站/孤儿/被引用分类",
    cat(seeded.stats, "trash").count === 1
      && cat(seeded.stats, "orphans").count === 1
      && cat(seeded.stats, "orphans").bytes === 6000
      && cat(seeded.stats, "attachments").bytes === 4000
      && cat(seeded.stats, "versions").count >= 1,
    JSON.stringify(seeded.stats.categories.filter((c) => c.bytes > 0)));

  await page.reload({ waitUntil: "networkidle" });
  await page.waitForSelector(".page-title");
  await page.click(".foot-row:has-text('设置')");
  await page.click("[data-testid='settings-tab-storage']");
  await page.waitForSelector("[data-testid='storage-cat-orphans']");
  await page.waitForTimeout(400);
  const paneText = await page.textContent("[data-testid='storage-pane']");
  check("单机存储面板渲染", paneText.includes("总占用") && paneText.includes("孤儿附件")
    && paneText.includes("单机估算"), paneText.slice(0, 80));
  await page.screenshot({ path: path.join(shots, "storage-local.png") });

  // 一键清理（二次确认）：回收站 + 孤儿
  await page.click("[data-testid='storage-cleanup-btn']");
  await page.click("[data-testid='storage-cleanup-btn']");
  await page.waitForFunction(
    () => document.querySelector("[data-testid='storage-cat-orphans']")
      ?.textContent?.includes("0 B"),
    { timeout: 15000 },
  );
  const after = await page.evaluate(async (wsId) => {
    const s = window.__xxStorage;
    return s.storageStats(wsId);
  }, seeded.wsId);
  check("单机一键清理后回收站与孤儿归零",
    cat(after, "trash").count === 0 && cat(after, "orphans").count === 0
      && cat(after, "attachments").bytes === 4000,
    JSON.stringify(after.categories.filter((c) => c.bytes > 0)));

  // 搜索索引重建入口
  await page.click("[data-testid='storage-rebuild-search']");
  await page.waitForFunction(
    () => document.body.innerText.includes("搜索索引已重建"),
    { timeout: 30000 },
  );
  check("单机搜索索引重建入口", true);
  await ctx.close();

  /* ---------- 联机模式 ---------- */
  const ctx2 = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page2 = await ctx2.newPage();
  page2.on("pageerror", (e) => console.log("PAGEERROR2", e.message));
  await page2.goto(BASE, { waitUntil: "networkidle" });
  await page2.waitForSelector(".empty-state img");
  await page2.click("[data-testid='nav-foot-more']");
  await page2.click(".foot-more-menu button:has-text('连接 / 绑定服务端')");
  await page2.waitForSelector(".connect-modal");
  await page2.click("text=没有账号？注册");
  await page2.fill("[aria-label='邮箱']", "storage@test.dev");
  await page2.fill("[aria-label='密码']", "password-storage");
  await page2.getByRole("button", { name: "注册", exact: true }).click();
  await page2.waitForSelector(".connect-ws-row");
  await page2.click(".connect-ws-row .ghost-btn");
  await page2.waitForFunction(
    () => document.querySelector(".sync-bar")?.textContent?.includes("已同步"),
    { timeout: 15000 },
  );
  await page2.click("text=新建第一页");
  await page2.waitForSelector(".page-title");
  await page2.fill(".page-title", "联机存储页");
  await page2.keyboard.press("Enter");
  await page2.keyboard.type("联机正文，存储面板应显示服务端盘点。");
  await page2.waitForTimeout(1600);
  await page2.click(".foot-row:has-text('设置')");
  await page2.click("[data-testid='settings-tab-storage']");
  await page2.waitForSelector("[data-testid='storage-cat-docs']");
  await page2.waitForTimeout(400);
  const linkedText = await page2.textContent("[data-testid='storage-pane']");
  check("联机存储面板渲染（服务端盘点）",
    linkedText.includes("总占用") && linkedText.includes("服务端逻辑字节")
      && linkedText.includes("全库物理大小"),
    linkedText.slice(0, 100));
  await page2.screenshot({ path: path.join(shots, "storage-linked.png") });
  await ctx2.close();
} catch (e) {
  check("测试流程异常", false, String(e?.message ?? e));
} finally {
  await browser?.close().catch(() => {});
  server.kill("SIGTERM");
  await new Promise((r) => setTimeout(r, 800));
  rmSync(dataDir, { recursive: true, force: true });
}
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} PASS`);
process.exit(failed.length ? 1 : 0);
