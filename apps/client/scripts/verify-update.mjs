// 版本更新检查验收：mock latest.json 清单（Web 走同源 /api/update/latest）
// + UA/UA-CH 平台模拟。照 Ottr 路数：静态清单，不走 GitHub API 无限流。
// 用法：先 npm run build，再 node apps/client/scripts/verify-update.mjs
// 覆盖：有新版提示/说明纯文本/跳过持久化、已最新、旧版不提示、
// 关闭自动检查不发请求、失败静默+手动人话报错、各平台资产选择、
// 下载打开直链、自动开关持久化；最后真实清单可达则验一次（不可达明示不判失败）。
import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { readFileSync } from "node:fs";

const require = createRequire(
  process.env.PLAYWRIGHT_ANCHOR || "/home/hatch/workspace/verify-lab/anchor.js",
);
const { chromium } = require("playwright");
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const PORT = Number(process.env.PREVIEW_PORT || 4173);
const BASE = `http://127.0.0.1:${PORT}`;
const CURRENT = readFileSync(
  path.join(root, "apps/client/src/version.ts"),
  "utf8",
).match(/APP_VERSION = "([^"]+)"/)[1];
const [maj, min, pat] = CURRENT.split(".").map(Number);
const NEXT = `${maj}.${min}.${pat + 1}`;

const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? " — " + detail : ""}`);
};

function mockRelease(version) {
  const asset = (name, size = 10_000_000) => ({
    name,
    url: `https://github.com/huluohu/XingXing/releases/download/v${version}/${name}`,
    size,
  });
  return {
    version,
    tag: `v${version}`,
    notes: [
      `## 更新内容`,
      ``,
      `- **公式**编辑更快，见 [说明](https://example.com/doc)`,
      `- 修复 \`同步\` 偶发失败`,
      ``,
      `![截图](https://example.com/a.png)`,
    ].join("\n"),
    pub_date: "2027-01-01T00:00:00Z",
    assets: [
      asset(`xingxing_${version}_x64-setup.exe`, 5_000_000),
      asset(`xingxing_${version}_x64_zh-CN.msi`, 6_000_000),
      asset(`xingxing_${version}_universal.dmg`, 14_000_000),
      asset(`xingxing_${version}_aarch64.dmg`, 9_000_000),
      asset(`xingxing_${version}_x64.dmg`, 9_500_000),
      asset(`xingxing_${version}_amd64.AppImage`, 85_000_000),
      asset(`xingxing_${version}_amd64.deb`, 7_000_000),
      asset(`xingxing_${version}_arm64-v8a.apk`, 60_000_000),
      asset(`xingxing_${version}_x86_64.apk`, 62_000_000),
      asset(`xingxing-web-v${version}.tar.gz`, 2_500_000),
    ],
  };
}

const UA = {
  linux:
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36",
  windows:
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36",
  mac: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36",
  androidArm:
    "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Mobile Safari/537.36",
  androidX86:
    "Mozilla/5.0 (Linux; Android 15; x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Mobile Safari/537.36",
};

const server = spawn(
  "npx",
  ["vite", "preview", "--port", String(PORT), "--strictPort"],
  { cwd: path.join(root, "apps/client"), stdio: "ignore", detached: true },
);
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

/** 开一页：mock 清单响应（manifest 对象 / {status} / "abort"），可预置 localStorage 与 UA-CH 架构。 */
async function openPage(browser, { ua = UA.linux, mock, preset = {}, arch = null }) {
  const ctx = await browser.newContext({ userAgent: ua, viewport: { width: 1280, height: 800 } });
  const page = await ctx.newPage();
  let apiHits = 0;
  await ctx.route("**/api/update/latest", async (route) => {
    apiHits++;
    if (mock === "abort") return route.abort();
    if (mock && mock.status)
      return route.fulfill({ status: mock.status, headers: mock.headers ?? {}, body: "upstream error" });
    return route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(mock),
    });
  });
  await ctx.route("https://github.com/**", (route) =>
    route.fulfill({ status: 200, body: "installer" }),
  );
  await page.addInitScript(
    ({ preset, arch }) => {
      for (const [k, v] of Object.entries(preset)) localStorage.setItem(k, v);
      if (arch === "none") {
        Object.defineProperty(navigator, "userAgentData", { value: undefined });
      } else if (arch) {
        Object.defineProperty(navigator, "userAgentData", {
          value: {
            getHighEntropyValues: async () => ({
              architecture: arch,
              bitness: "64",
            }),
          },
        });
      }
    },
    { preset, arch },
  );
  await page.goto(BASE, { waitUntil: "domcontentloaded" });
  return { ctx, page, hits: () => apiHits };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// 自动检查在启动后延迟 2.5s，无提示类断言等过这个窗口
const AUTO_WAIT = 3800;


async function openSettings(page) {
  const byLabel = page.locator("button[aria-label='设置']").first();
  if ((await byLabel.count()) > 0) await byLabel.click();
  else
    await page.evaluate(() => {
      [...document.querySelectorAll("button")]
        .find((b) => b.textContent.trim().startsWith("设置"))
        ?.click();
    });
  try {
    await page.waitForSelector("[data-testid='update-pane']", { timeout: 4000 });
  } catch {
    // 设置打开落在别的页签时切到「关于」
    await page.evaluate(() => {
      [...document.querySelectorAll(".settings-nav-item")]
        .find((b) => b.textContent.includes("关于"))
        ?.click();
    });
    await page.waitForSelector("[data-testid='update-pane']", { timeout: 9000 });
  }
}

let browser;
try {
  await waitServer();
  browser = await chromium.launch();

  // 1) 有新版：侧栏提示 → 关于页说明/资产/下载/跳过持久化（Linux）
  {
    const { ctx, page } = await openPage(browser, { mock: mockRelease(NEXT) });
    await page.waitForSelector("[data-testid='update-hint']", { timeout: 9000 });
    const hintText = await page.$eval("[data-testid='update-hint']", (e) => e.textContent);
    check("有新版侧栏小提示", hintText.includes(`v${NEXT}`), hintText.trim());
    await page.click("[data-testid='update-hint']");
    await page.waitForSelector("[data-testid='update-pane']");
    const notes = await page.$eval("[data-testid='update-notes']", (e) => e.textContent);
    check(
      "更新说明纯文本化",
      notes.includes("公式编辑更快") && !notes.includes("**") && !notes.includes("##") && !notes.includes("example.com"),
      notes.replace(/\s+/g, " ").slice(0, 80),
    );
    const asset = await page.$eval("[data-testid='update-download']", (e) => e.dataset.asset);
    check("Linux 主资产 AppImage", asset === `xingxing_${NEXT}_amd64.AppImage`, asset);
    const alts = await page.$$eval("[data-testid='update-alt']", (es) => es.map((e) => e.dataset.asset));
    check("Linux 备选 deb", alts.includes(`xingxing_${NEXT}_amd64.deb`), alts.join(","));
    const docker = await page.$eval("[data-testid='update-docker-cmd']", (e) => e.textContent).catch(() => "");
    check("Web 版给 docker compose pull 命令", docker.includes("docker compose pull"), docker);
    const popupP = page.waitForEvent("popup", { timeout: 5000 }).catch(() => null);
    await page.click("[data-testid='update-download']");
    const popup = await popupP;
    check(
      "下载打开资产直链",
      !!popup && popup.url().includes(`xingxing_${NEXT}_amd64.AppImage`),
      popup ? popup.url() : "no popup",
    );
    if (popup) await popup.close();
    // 跳过此版本 → 提示消失且刷新后仍消失
    await page.click("[data-testid='update-skip']");
    await page.keyboard.press("Escape").catch(() => {});
    await page.mouse.click(20, 20); // 点遮罩关设置
    await sleep(400);
    check("跳过后侧栏提示消失", (await page.$("[data-testid='update-hint']")) === null);
    await page.reload({ waitUntil: "domcontentloaded" });
    await sleep(AUTO_WAIT);
    check("跳过版本持久化（刷新仍不提示）", (await page.$("[data-testid='update-hint']")) === null);
    const skipped = await page.evaluate(() => localStorage.getItem("xx-update-skip"));
    check("跳过版本号已持久化", skipped === NEXT, String(skipped));
    await ctx.close();
  }

  // 2) 已是最新版：无提示，手动检查明说
  {
    const { ctx, page } = await openPage(browser, { mock: mockRelease(CURRENT) });
    await sleep(AUTO_WAIT);
    check("已最新无侧栏提示", (await page.$("[data-testid='update-hint']")) === null);
    await openSettings(page);
    const text = await page.$eval("[data-testid='update-pane']", (e) => e.textContent);
    check("关于页显示已是最新版", text.includes("已是最新版"), text.replace(/\s+/g, " ").slice(0, 60));
    await ctx.close();
  }

  // 3) 线上版本比当前旧（semver）：不提示
  {
    const older = `${maj}.${min}.${Math.max(0, pat - 1)}`;
    const { ctx, page } = await openPage(browser, {
      mock: mockRelease(pat > 0 ? older : "0.0.1"),
    });
    await sleep(AUTO_WAIT);
    check("旧版不提示（semver 比较）", (await page.$("[data-testid='update-hint']")) === null);
    await ctx.close();
  }

  // 4) 关闭自动检查：启动不发请求，手动检查照常
  {
    const { ctx, page, hits } = await openPage(browser, {
      mock: mockRelease(NEXT),
      preset: { "xx-update-auto": "0" },
    });
    await sleep(AUTO_WAIT);
    check("关闭自动检查启动不发请求", hits() === 0, `hits=${hits()}`);
    check("关闭自动检查无提示", (await page.$("[data-testid='update-hint']")) === null);
    await openSettings(page);
    await page.click("[data-testid='update-check']");
    await page.waitForSelector("[data-testid='update-download']", { timeout: 6000 });
    check("手动检查发现新版", hits() === 1, `hits=${hits()}`);
    const sw = await page.$eval("[data-testid='update-auto']", (e) => e.getAttribute("aria-checked"));
    check("自动开关反映关闭状态", sw === "false", String(sw));
    await page.click("[data-testid='update-auto']");
    const stored = await page.evaluate(() => localStorage.getItem("xx-update-auto"));
    check("自动开关持久化", stored === "1", String(stored));
    await ctx.close();
  }

  // 5) 失败：自动静默，手动才人话提示（静态清单无限流，不再有 403 限流分支）
  {
    const { ctx, page } = await openPage(browser, { mock: { status: 404 } });
    await sleep(AUTO_WAIT);
    check("清单404自动检查静默无提示", (await page.$("[data-testid='update-hint']")) === null);
    await openSettings(page);
    check("清单404静默时关于页无报错", (await page.$("[data-testid='update-error']")) === null);
    await page.click("[data-testid='update-check']");
    await page.waitForSelector("[data-testid='update-error']", { timeout: 6000 });
    const err = await page.$eval("[data-testid='update-error']", (e) => e.textContent);
    check("手动检查404人话提示", err.includes("还没找到正式发布版"), err.trim());
    await ctx.close();
  }
  {
    const { ctx, page } = await openPage(browser, { mock: "abort" });
    await sleep(AUTO_WAIT);
    check("网络失败自动静默", (await page.$("[data-testid='update-hint']")) === null);
    await openSettings(page);
    await page.click("[data-testid='update-check']");
    await page.waitForSelector("[data-testid='update-error']", { timeout: 6000 });
    const err = await page.$eval("[data-testid='update-error']", (e) => e.textContent);
    check("手动检查网络失败带原因", err.includes("连不上 GitHub") && err.includes("代理"), err.trim());
    await ctx.close();
  }
  {
    const { ctx, page } = await openPage(browser, { mock: { status: 502 } });
    await sleep(AUTO_WAIT);
    await openSettings(page);
    await page.click("[data-testid='update-check']");
    await page.waitForSelector("[data-testid='update-error']", { timeout: 6000 });
    const err = await page.$eval("[data-testid='update-error']", (e) => e.textContent);
    check("502报真实状态码不误报限流", err.includes("502") && !err.includes("限流"), err.trim());
    await ctx.close();
  }
  {
    // 清单缺资产 → 按命名规则拼链接照常给下载
    const bare = mockRelease(NEXT);
    delete bare.assets;
    const { ctx, page } = await openPage(browser, { mock: bare });
    await page.waitForSelector("[data-testid='update-hint']", { timeout: 9000 });
    await page.click("[data-testid='update-hint']");
    await page.waitForSelector("[data-testid='update-download']", { timeout: 6000 });
    const asset = await page.$eval("[data-testid='update-download']", (e) => e.dataset.asset);
    check("清单缺资产按命名规则拼", asset === `xingxing_${NEXT}_amd64.AppImage`, asset);
    await ctx.close();
  }

  // 6) 各平台资产选择
  const platformCases = [
    ["Windows nsis exe", UA.windows, "x86", `xingxing_${NEXT}_x64-setup.exe`, `xingxing_${NEXT}_x64_zh-CN.msi`],
    ["Mac arm64 dmg", UA.mac, "arm", `xingxing_${NEXT}_aarch64.dmg`, null],
    ["Mac x64 dmg", UA.mac, "x86", `xingxing_${NEXT}_x64.dmg`, null],
    ["Mac 架构未知 universal dmg", UA.mac, "none", `xingxing_${NEXT}_universal.dmg`, null],
    ["Android arm64 apk", UA.androidArm, "arm", `xingxing_${NEXT}_arm64-v8a.apk`, null],
    ["Android x86_64 apk", UA.androidX86, "x86", `xingxing_${NEXT}_x86_64.apk`, null],
  ];
  for (const [name, ua, arch, want, wantAlt] of platformCases) {
    const { ctx, page } = await openPage(browser, { ua, arch, mock: mockRelease(NEXT) });
    await page.waitForSelector("[data-testid='update-hint']", { timeout: 15000 }).catch(() => {});
    // 移动 UA 下侧栏可能收起，直接点设置/关于兜底
    const hint = await page.$("[data-testid='update-hint']");
    if (hint) await hint.click();
    else {
      await openSettings(page);
    }
    await page.waitForSelector("[data-testid='update-download']", { timeout: 9000 });
    const asset = await page.$eval("[data-testid='update-download']", (e) => e.dataset.asset);
    check(`资产选择 ${name}`, asset === want, asset);
    if (wantAlt) {
      const alts = await page.$$eval("[data-testid='update-alt']", (es) => es.map((e) => e.dataset.asset));
      check(`资产备选 ${name}`, alts.includes(wantAlt), alts.join(","));
    }
    await ctx.close();
  }

  // 7) 真实 latest.json 清单（可达才验，不可达明示）
  try {
    const r = await fetch(
      "https://github.com/huluohu/XingXing/releases/latest/download/latest.json",
      { headers: { "User-Agent": "Xingxing-verify" }, redirect: "follow" },
    );
    if (r.ok) {
      const d = await r.json();
      check(
        "真实清单最新版可解析",
        /^\d+\.\d+\.\d+$/.test(d.version) && Array.isArray(d.assets) && d.assets.length >= 10,
        `${d.tag} assets=${d.assets.map((a) => a.name).join(",")}`,
      );
      const head = await fetch(d.assets[0].url, { method: "HEAD", redirect: "follow" });
      check("真实清单资产链接可达", head.ok, `${d.assets[0].name} -> ${head.status}`);
    } else {
      console.log(`NOTE 真实清单返回 ${r.status}，未验真实响应`);
    }
  } catch (e) {
    console.log(`NOTE 真实清单不可达（${e.message}），未验真实响应`);
  }
} finally {
  if (browser) await browser.close();
  try {
    process.kill(-server.pid);
  } catch {}
}

const failed = results.filter((r) => !r.ok);
console.log(`\nverify-update: ${results.length - failed.length}/${results.length} PASS`);
process.exit(failed.length ? 1 : 0);
