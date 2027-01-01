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

/* ---------- 纯逻辑验收：绕过列表 + 失败换路（mock 系统代理/插件） ----------
 * v0.1.4 真机：跟随系统丢绕过列表，智谱域名被强制塞代理失败。
 * esbuild 打包 proxy.ts，stub 掉 Tauri 插件与 invoke。 */
{
  const esbuild = await import("esbuild").catch(() => null);
  if (!esbuild) { ok("esbuild 可用（纯逻辑验收）", false); }
  else {
    const stub = {
      name: "stub",
      setup(b) {
        b.onResolve({ filter: /storage\/tauri$/ }, () => ({ path: "tauri-stub", namespace: "stub" }));
        b.onResolve({ filter: /^@tauri-apps\// }, (a) => ({ path: a.path, namespace: "stub" }));
        b.onLoad({ filter: /.*/, namespace: "stub" }, (a) => ({
          contents: a.path === "tauri-stub"
            ? "export const isTauri = () => true;"
            : a.path.includes("plugin-http")
              ? "export const fetch = (...args) => globalThis.__mockTauriFetch(...args);"
              : "export const invoke = async () => globalThis.__mockSystemProxy;",
        }));
      },
    };
    const out = await esbuild.build({
      entryPoints: [new URL("../src/net/proxy.ts", import.meta.url).pathname],
      bundle: true, format: "esm", write: false, plugins: [stub],
    });
    globalThis.localStorage = { _: {}, getItem(k) { return this._[k] ?? null; }, setItem(k, v) { this._[k] = v; } };
    const mod = await import("data:text/javascript;base64," + Buffer.from(out.outputFiles[0].text).toString("base64"));
    // 绕过匹配
    ok("绕过 *.bigmodel.cn 命中智谱域名", mod.matchNoProxy("open.bigmodel.cn", "*.bigmodel.cn"));
    ok("绕过 169.254/16 两段 CIDR", mod.matchNoProxy("169.254.1.2", "169.254/16"));
    ok("非绕过域名不误命中", !mod.matchNoProxy("open.bigmodel.cn", "*.local,169.254/16"));
    // 系统代理 + 绕过命中 → 直连首选
    globalThis.__mockSystemProxy = { url: "http://127.0.0.1:7890", noProxy: "*.bigmodel.cn,*.local" };
    const calls = [];
    globalThis.__mockTauriFetch = async (url, init) => { calls.push(init.proxy?.all?.noProxy); return { ok: true }; };
    await mod.tauriFetchSmart("https://open.bigmodel.cn/api/paas/v4/chat/completions", { method: "POST" });
    ok("绕过命中首选直连（noProxy=* 强制）", calls[0] === "*" && mod.lastTauriFetchPath().path === "direct");
    // 非绕过域名经代理失败 → 自动直连重试成功
    calls.length = 0;
    globalThis.__mockTauriFetch = async (url, init) => {
      calls.push(init.proxy?.all?.noProxy);
      if (init.proxy?.all?.noProxy !== "*") throw new Error("proxy connect error");
      return { ok: true };
    };
    await mod.tauriFetchSmart("https://api.openai.com/v1/chat/completions", { method: "POST" });
    ok("代理失败自动直连重试", calls.length === 2 && mod.lastTauriFetchPath().path === "direct" && mod.lastTauriFetchPath().fellBack);
    // 两路都失败 → 错误带两路原始原因
    globalThis.__mockTauriFetch = async (url, init) => {
      throw new Error(init.proxy?.all?.noProxy === "*" ? "dns fail" : "proxy connect error");
    };
    let errMsg = "";
    try { await mod.tauriFetchSmart("https://api.openai.com/v1/x", {}); } catch (e) { errMsg = e.message; }
    ok("两路失败错误带原始原因", /proxy connect error/.test(errMsg) && /dns fail/.test(errMsg));
  }
}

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
