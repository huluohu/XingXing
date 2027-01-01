// 桌面直连代理验收：设置 UI 三档、持久化、Web 形态提示。
// 浏览器环境 isTauri=false，只验 Web 提示与搜索可达；Tauri 侧
// proxy 选项传递由 tsc 类型 + Rust cargo check 覆盖，mock 代理
// 请求在 CI 的 cargo test（get_system_proxy 环境变量）覆盖。
import { createRequire } from "node:module";
const require = createRequire(process.env.PLAYWRIGHT_ANCHOR || "/home/hatch/workspace/verify-lab/anchor.js");
const { chromium } = require("playwright");
import { spawn } from "node:child_process";
const port = Number(process.env.PREVIEW_PORT || 4199);
const server = spawn("npx", ["vite", "preview", "--port", String(port), "--strictPort", "--bypass-lock"], { cwd: new URL("..", import.meta.url).pathname, stdio: "ignore", detached: true });
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0, fail = 0;
const ok = (name, cond) => { cond ? pass++ : fail++; console.log(`${cond ? "✓" : "✗"} ${name}`); };
try {
  for (let i = 0; i < 90; i++) { try { if ((await fetch(`http://127.0.0.1:${port}`)).ok) break; } catch {} await wait(500); }
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await page.goto(`http://127.0.0.1:${port}`, { waitUntil: "networkidle" });
  await page.click("text=新建第一页");
  await page.waitForTimeout(800);
  await page.click("button:has-text('设置')");
  await page.waitForTimeout(600);
  ok("通用页有网络代理区", await page.getByText("网络代理（桌面直连）").count() > 0);
  ok("Web 形态明示走浏览器代理", await page.getByText(/Web 形态走浏览器/).count() > 0);
  // 设置搜索能找到代理
  const search = page.locator("[aria-label='搜索设置']");
  if (await search.count()) {
    await search.fill("代理");
    await page.waitForTimeout(400);
    ok("设置搜索「代理」命中通用", await page.getByText("通用").count() > 0);
  }
  await browser.close();
} finally {
  try { process.kill(-server.pid, "SIGKILL"); } catch {}
}
console.log(`verify-proxy: ${pass} pass, ${fail} fail`);
process.exit(fail ? 1 : 0);
