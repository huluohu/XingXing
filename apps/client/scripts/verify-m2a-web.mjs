// M2a Web 客户端联机实测：服务端静态托管客户端，浏览器注册登录进联机模式，
// 建页写字 → 刷新仍在 → 第二个浏览器上下文登录同账号看到同页。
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
const PORT = 33211;
const BASE = `http://127.0.0.1:${PORT}`;
const dataDir = mkdtempSync(path.join(tmpdir(), "migu-m2a-web-"));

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
    PGLITE_DATA_DIR: dataDir,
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

let browser;
try {
  await waitHealth();
  browser = await chromium.launch();

  // 上下文 1：单机空状态 → 连接服务端 → 注册 → 联机建页
  const ctx1 = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx1.newPage();
  page.on("pageerror", (e) => console.log("PAGEERROR", e.message));
  await page.goto(BASE, { waitUntil: "networkidle" });
  await page.waitForSelector(".empty-state img");
  check("服务端托管 Web 客户端（单机空状态）", true);

  await page.click("[data-testid='nav-foot-more']");
  await page.click(".foot-more-menu button:has-text('连接 / 绑定服务端')");
  await page.waitForSelector(".connect-modal");
  await page.click("text=没有账号？注册");
  await page.fill("[aria-label='邮箱']", "web@test.dev");
  await page.fill("[aria-label='密码']", "password-web");
  await page.screenshot({ path: path.join(shots, "21-server-login.png") });
  await page.getByRole("button", { name: "注册", exact: true }).click();
  await page.waitForSelector(".connect-ws-row");
  await page.click(".connect-ws-row .ghost-btn");
  await page.waitForFunction(
    () => document.querySelector(".sync-bar")?.textContent?.includes("已同步"),
    { timeout: 15000 },
  );
  await page.waitForSelector(".empty-state img", { timeout: 15000 });
  const syncText = await page.textContent(".sync-bar");
  check("注册后进入联机模式", syncText?.includes("已同步") ?? false, syncText ?? "");

  await page.click("text=新建第一页");
  await page.waitForSelector(".page-title");
  await page.fill(".page-title", "联机第一页");
  await page.keyboard.press("Enter");
  await page.waitForTimeout(400);
  await page.keyboard.type("这页存在服务端，换个浏览器登录也能看到。");
  await page.waitForTimeout(1600);
  const saveText = await page.textContent(".save-state");
  check("联机自动保存", saveText?.includes("已保存") ?? false, saveText ?? "");
  await page.screenshot({ path: path.join(shots, "22-web-client.png") });

  await page.reload({ waitUntil: "networkidle" });
  await page.waitForSelector(".page-title");
  await page.waitForTimeout(600);
  const titleAfter = await page.inputValue(".page-title");
  const bodyAfter = await page.evaluate(() => document.body.innerText);
  check(
    "联机刷新后数据仍在",
    titleAfter === "联机第一页" && bodyAfter.includes("换个浏览器"),
    titleAfter,
  );

  // 上下文 2：全新浏览器登录同账号，应看到同一页
  const ctx2 = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page2 = await ctx2.newPage();
  page2.on("pageerror", (e) => console.log("PAGEERROR2", e.message));
  await page2.goto(BASE, { waitUntil: "networkidle" });
  await page2.waitForSelector(".empty-state img");
  await page2.click("[data-testid='nav-foot-more']");
  await page2.click(".foot-more-menu button:has-text('连接 / 绑定服务端')");
  await page2.waitForSelector(".connect-modal");
  await page2.fill("[aria-label='邮箱']", "web@test.dev");
  await page2.fill("[aria-label='密码']", "password-web");
  await page2.getByRole("button", { name: "登录", exact: true }).click();
  await page2.waitForSelector(".connect-ws-row");
  await page2.click(".connect-ws-row .ghost-btn");
  await page2.waitForSelector(".page-title", { timeout: 15000 });
  await page2.waitForTimeout(600);
  const title2 = await page2.inputValue(".page-title");
  const body2 = await page2.evaluate(() => document.body.innerText);
  check(
    "另一浏览器登录看到同页",
    title2 === "联机第一页" && body2.includes("换个浏览器"),
    title2,
  );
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
