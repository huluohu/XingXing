// 默认存储位置 ~/Migu + 导出选保存位置 + 吉祥物透明底验收。
// Tauri 侧用 __TAURI_INTERNALS__.invoke mock（保存对话框/数据位置），
// 真机系统对话框不在此列。用法：先 npm run build，再
// node apps/client/scripts/verify-save-location.mjs
import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { mkdirSync } from "node:fs";

const require = createRequire(process.env.PLAYWRIGHT_ANCHOR || "/home/hatch/workspace/verify-lab/anchor.js");
const { chromium } = require("playwright");
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const PORT = Number(process.env.PREVIEW_PORT || 4198);
const BASE = `http://127.0.0.1:${PORT}`;
const shots = path.join(root, "docs/m0-screenshots");
mkdirSync(shots, { recursive: true });
const results = [];
const check = (n, ok, d = "") => { results.push(ok); console.log(`${ok ? "PASS" : "FAIL"} ${n}${d ? " — " + d : ""}`); };

const server = spawn("npx", ["vite", "preview", "--port", String(PORT), "--strictPort", "--bypass-lock"], {
  cwd: path.join(root, "apps/client"), stdio: "ignore", detached: true,
});
const waitUp = async () => { for (let i = 0; i < 60; i++) { try { const r = await fetch(BASE); if (r.ok) return; } catch {} await new Promise((r) => setTimeout(r, 500)); } throw new Error("preview not up"); };

const LOC_DEFAULT = {
  currentDir: "/home/u/Migu", defaultDir: "/home/u/Migu",
  dbPath: "/home/u/Migu/migu.db", dbSizeBytes: 123456,
  isCustom: false, chosen: true, mobile: false, defaultDbExists: true,
  legacyDefaultDir: "/home/u/.local/share/app.migu",
  migrationPending: false, usingLegacyDefault: false,
  warning: null, legacyDbPath: null, legacyImportAvailable: false,
};
const LOC_LEGACY = {
  ...LOC_DEFAULT,
  currentDir: "/home/u/.local/share/app.migu",
  dbPath: "/home/u/.local/share/app.migu/migu.db",
  defaultDbExists: false, migrationPending: true, usingLegacyDefault: true,
};

try {
  await waitUp();
  const browser = await chromium.launch();

  /* ---- 空状态：深色 + 六配色主题，吉祥物透明融合 ---- */
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => console.log("PAGEERROR", e.message));
  await page.route("**api.github.com**", (r) => r.fulfill({ status: 403, body: "{}" }));
  await page.goto(BASE, { waitUntil: "networkidle" });
  await page.waitForSelector(".empty-state img");
  const themes = [
    ["dark", "dark", "zhusha"],
    ["brand-zhusha", "brand-zhusha", "zhusha"],
    ["brand-shenqing", "brand-shenqing", "shenqing"],
    ["brand-mosong", "brand-mosong", "mosong"],
    ["brand-zanglan", "brand-zanglan", "zanglan"],
    ["brand-nuancheng", "brand-nuancheng", "nuancheng"],
    ["brand-zitang", "brand-zitang", "zitang"],
  ];
  for (const [name, theme, logo] of themes) {
    await page.evaluate(([t, l]) => {
      localStorage.setItem("migu-theme", t);
      localStorage.setItem("migu-logo-color", l);
      localStorage.setItem("migu-theme-follow-logo", "0");
    }, [theme, logo]);
    await page.reload({ waitUntil: "networkidle" });
    await page.waitForSelector(".empty-state img");
    await page.waitForTimeout(350);
    const info = await page.evaluate(async () => {
      const img = document.querySelector(".empty-state img");
      const c = document.createElement("canvas");
      c.width = img.naturalWidth; c.height = img.naturalHeight;
      const g = c.getContext("2d");
      g.drawImage(img, 0, 0);
      const corner = g.getImageData(2, 2, 1, 1).data[3];
      const corner2 = g.getImageData(c.width - 3, c.height - 3, 1, 1).data[3];
      return {
        src: img.getAttribute("src"),
        theme: document.documentElement.dataset.theme,
        corner, corner2,
        bg: getComputedStyle(img).backgroundColor,
      };
    });
    check(`空状态 ${name} 吉祥物透明底`, info.corner === 0 && info.corner2 === 0 && info.src.includes(`mascot-${logo}`), JSON.stringify(info));
    await page.screenshot({ path: path.join(shots, `50-empty-${name}.png`) });
  }

  /* ---- Web 端设置→存储：导出保存位置说明 ---- */
  await page.click("text=新建第一页");
  await page.waitForSelector(".page-title");
  await page.fill(".page-title", "导出测试页");
  await page.waitForTimeout(600);
  await page.click("button:has-text('设置')");
  await page.waitForSelector(".settings-nav");
  await page.click("[data-testid='settings-tab-storage']");
  await page.waitForSelector("[data-testid='data-location']");
  const webHint = await page.$eval("[data-testid='data-location']", (e) => e.textContent);
  check("Web 存储页说明导出保存位置", webHint.includes("浏览器") && webHint.includes("下载前询问"), webHint.replace(/\s+/g, " ").slice(0, 120));
  await page.screenshot({ path: path.join(shots, "51-settings-storage-web.png") });
  await page.keyboard.press("Escape");
  await page.waitForTimeout(300);

  /* ---- Web showSaveFilePicker：先选位置再写 ---- */
  await page.evaluate(() => {
    window.__picker = null;
    window.showSaveFilePicker = async (opts) => {
      window.__picker = { opts, text: null };
      return {
        name: opts.suggestedName,
        createWritable: async () => ({
          write: async (blob) => { window.__picker.text = await blob.text(); },
          close: async () => {},
        }),
      };
    };
  });
  await page.click(".topbar-actions button[aria-label='更多操作']");
  await page.click(".context-menu button:has-text('导出 Markdown')");
  await page.waitForSelector(".toast:has-text('已保存「导出测试页.md」')");
  const picker = await page.evaluate(() => window.__picker);
  check("Web picker 选位置保存", picker?.opts?.suggestedName === "导出测试页.md" && picker?.text?.includes("导出测试页"), JSON.stringify(picker?.opts));
  await page.evaluate(() => { delete window.showSaveFilePicker; });

  /* ---- Tauri mock：设置页默认 ~/Migu + 导出保存对话框 ---- */
  await page.evaluate((loc) => {
    window.__mockCalls = [];
    window.__mockLoc = loc;
    window.__mockSavePath = "/home/u/桌面/导出测试页.md";
    window.__TAURI_INTERNALS__ = {
      invoke: async (cmd, args, opts) => {
        window.__mockCalls.push({
          cmd,
          args: args instanceof Uint8Array ? { bytes: args.length } : args,
          path: opts?.headers?.["x-migu-save-path"]
            ? decodeURIComponent(opts.headers["x-migu-save-path"]) : undefined,
        });
        if (cmd === "get_data_location") return window.__mockLoc;
        if (cmd === "plugin:dialog|save") return window.__mockSavePath;
        if (cmd === "save_export_file") return window.__mockSavePath;
        return null;
      },
    };
  }, LOC_DEFAULT);
  await page.click("button:has-text('设置')");
  await page.waitForSelector(".settings-nav");
  await page.click("[data-testid='settings-tab-storage']");
  await page.waitForSelector("[data-testid='data-location']");
  await page.waitForTimeout(400);
  const locText = await page.$eval("[data-testid='data-location']", (e) => e.textContent);
  check("设置→存储显示 ~/Migu 默认", locText.includes("/home/u/Migu") && locText.includes("（默认）"), locText.replace(/\s+/g, " ").slice(0, 140));
  await page.screenshot({ path: path.join(shots, "52-settings-storage-migu-default.png") });
  await page.keyboard.press("Escape");
  await page.waitForTimeout(300);

  // 单页 MD：保存对话框选路径 -> 写文件 -> toast 带路径
  await page.click(".topbar-actions button[aria-label='更多操作']");
  await page.click(".context-menu button:has-text('导出 Markdown')");
  await page.waitForSelector(".toast:has-text('已保存到 /home/u/桌面/导出测试页.md')");
  let calls = await page.evaluate(() => window.__mockCalls);
  const saveDlg = calls.find((c) => c.cmd === "plugin:dialog|save");
  const write = calls.find((c) => c.cmd === "save_export_file");
  check("导出 MD 弹保存对话框（默认名+扩展名过滤）",
    saveDlg?.args?.options?.defaultPath?.endsWith(".md") &&
    saveDlg?.args?.options?.filters?.[0]?.extensions?.includes("md"),
    JSON.stringify(saveDlg?.args));
  check("导出 MD 写到所选路径", write?.path === "/home/u/桌面/导出测试页.md" && write?.args?.bytes > 0, JSON.stringify(write));

  // 取消保存：不写文件、toast 已取消
  await page.evaluate(() => { window.__mockSavePath = null; window.__mockCalls = []; });
  await page.click(".topbar-actions button[aria-label='更多操作']");
  await page.click(".context-menu button:has-text('导出 HTML')");
  await page.waitForSelector(".toast:has-text('已取消导出')");
  calls = await page.evaluate(() => window.__mockCalls);
  check("取消保存不写文件", !calls.some((c) => c.cmd === "save_export_file"), JSON.stringify(calls.map((c) => c.cmd)));

  // 工作区 ZIP 同走保存对话框
  await page.evaluate(() => { window.__mockSavePath = "/home/u/下载/我的知识库.zip"; window.__mockCalls = []; });
  await page.click("[data-testid='nav-foot-more']");
  await page.click(".foot-more-menu button:has-text('导出工作区')");
  await page.waitForSelector(".toast:has-text('已保存到 /home/u/下载/我的知识库.zip')");
  calls = await page.evaluate(() => window.__mockCalls);
  const zipDlg = calls.find((c) => c.cmd === "plugin:dialog|save");
  check("工作区 ZIP 弹保存对话框", zipDlg?.args?.options?.defaultPath?.endsWith(".zip") &&
    calls.some((c) => c.cmd === "save_export_file" && c.path === "/home/u/下载/我的知识库.zip"),
    JSON.stringify(zipDlg?.args));

  /* ---- 设置页旧位置：迁移入口 ---- */
  await page.evaluate((loc) => { window.__mockLoc = loc; window.__mockCalls = []; }, LOC_LEGACY);
  await page.click("button:has-text('设置')");
  await page.waitForSelector(".settings-nav");
  await page.click("[data-testid='settings-tab-storage']");
  await page.waitForSelector("[data-testid='data-location-default']");
  await page.waitForTimeout(400);
  const legacyText = await page.$eval("[data-testid='data-location']", (e) => e.textContent);
  check("设置页旧位置标注+新默认路径", legacyText.includes("旧默认位置") && legacyText.includes("/home/u/Migu"), legacyText.replace(/\s+/g, " ").slice(0, 160));
  await page.screenshot({ path: path.join(shots, "53-settings-storage-legacy.png") });
  await page.click("[data-testid='data-location-default']");
  await page.waitForTimeout(400);
  calls = await page.evaluate(() => window.__mockCalls);
  check("设置页迁移到默认位置调用", calls.some((c) => c.cmd === "set_data_location" && c.args?.path === "/home/u/Migu" && c.args?.mode === "migrate"), JSON.stringify(calls));
  await ctx.close();

  /* ---- 启动迁移弹窗（Tauri mock 全程） ---- */
  const ctx2 = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const p2 = await ctx2.newPage();
  p2.on("pageerror", (e) => console.log("PAGEERROR", e.message));
  await p2.addInitScript((loc) => {
    window.__mockCalls = [];
    window.__TAURI_INTERNALS__ = {
      invoke: async (cmd, args) => {
        window.__mockCalls.push({ cmd, args });
        if (cmd === "get_workspace") return { id: "ws1", name: "我的知识库", createdAt: 1, updatedAt: 1, syncState: "local", serverUrl: null };
        if (cmd === "list_pages") return [];
        if (cmd === "search_index_count") return 0;
        if (cmd === "get_data_location") return loc;
        return null;
      },
    };
  }, LOC_LEGACY);
  await p2.goto(BASE, { waitUntil: "networkidle" });
  await p2.waitForSelector("[data-testid='home-migration-dialog']");
  const migText = await p2.$eval("[data-testid='home-migration-dialog']", (e) => e.textContent);
  check("迁移弹窗文案（新默认+旧位置+重启生效）",
    migText.includes("/home/u/Migu") && migText.includes("/home/u/.local/share/app.migu") && migText.includes("重启后生效"),
    migText.replace(/\s+/g, " ").slice(0, 160));
  await p2.screenshot({ path: path.join(shots, "54-home-migration-dialog.png") });
  await p2.click("[data-testid='home-migration-decline']");
  await p2.waitForSelector(".empty-state img");
  calls = await p2.evaluate(() => window.__mockCalls);
  check("暂不迁移记住已拒绝", calls.some((c) => c.cmd === "decline_home_migration"), JSON.stringify(calls.map((c) => c.cmd)));
  await ctx2.close();

  /* ---- 首次使用弹窗：默认 ~/Migu ---- */
  const ctx3 = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const p3 = await ctx3.newPage();
  p3.on("pageerror", (e) => console.log("PAGEERROR", e.message));
  await p3.addInitScript((loc) => {
    window.__mockCalls = [];
    window.__TAURI_INTERNALS__ = {
      invoke: async (cmd, args) => {
        window.__mockCalls.push({ cmd, args });
        if (cmd === "get_workspace") return null;
        if (cmd === "create_workspace") return { id: "ws1", name: args.name, createdAt: 1, updatedAt: 1, syncState: "local", serverUrl: null };
        if (cmd === "list_pages") return [];
        if (cmd === "search_index_count") return 0;
        if (cmd === "get_data_location") return loc;
        return null;
      },
    };
  }, { ...LOC_DEFAULT, chosen: false });
  await p3.goto(BASE, { waitUntil: "networkidle" });
  await p3.waitForSelector("[data-testid='first-run-data-location']");
  const firstText = await p3.$eval("[data-testid='first-run-data-location']", (e) => e.textContent);
  check("首次弹窗显示 ~/Migu 默认", firstText.includes("用户目录下的 Migu") && firstText.includes("/home/u/Migu"), firstText.replace(/\s+/g, " ").slice(0, 140));
  await p3.screenshot({ path: path.join(shots, "55-first-run-data-location.png") });
  await p3.click("[data-testid='first-run-use-default']");
  await p3.waitForSelector(".empty-state img");
  calls = await p3.evaluate(() => window.__mockCalls);
  check("首次确认默认位置", calls.some((c) => c.cmd === "confirm_default_data_location"), JSON.stringify(calls.map((c) => c.cmd)));
  await ctx3.close();

  await browser.close();
} finally {
  try { process.kill(-server.pid); } catch {}
}
const failed = results.filter((r) => !r).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
