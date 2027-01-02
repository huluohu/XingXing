// 全界面主题适配验收：四主题真渲染 + 关键元素计算色对比度抽查。
// 根因防回归：Mantine 全局 body 浅色规则曾覆盖主题色，深色下靠继承颜色的
// 元素（strong/label/弹窗标题）变黑——断言 body 与关于页标题/开关标签计算色。
// 用法：先 npm run build，再 node apps/client/scripts/verify-theme.mjs
import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { readFileSync, mkdirSync } from "node:fs";

const require = createRequire(process.env.PLAYWRIGHT_ANCHOR || "/home/hatch/workspace/verify-lab/anchor.js");
const { chromium } = require("playwright");
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const PORT = Number(process.env.PREVIEW_PORT || 4213);
const BASE = `http://127.0.0.1:${PORT}`;
const shots = path.join(root, "docs/m0-screenshots");
mkdirSync(shots, { recursive: true });
const results = [];
const check = (n, ok, d = "") => { results.push(ok); console.log(`${ok ? "PASS" : "FAIL"} ${n}${d ? " — " + d : ""}`); };

const server = spawn("npx", ["vite", "preview", "--port", String(PORT), "--strictPort", "--bypass-lock"], {
  cwd: path.join(root, "apps/client"), stdio: "ignore", detached: true,
});
const waitUp = async () => { for (let i = 0; i < 60; i++) { try { const r = await fetch(BASE); if (r.ok) return; } catch {} await new Promise((r) => setTimeout(r, 500)); } throw new Error("preview not up"); };

// 页面内：元素文字与有效背景的对比度（祖先背景 alpha 合成）
const CONTRAST = (sel) => {
  const el = document.querySelector(sel);
  if (!el) return null;
  const parse = (s) => { const m = s.match(/rgba?\(([^)]+)\)/); if (!m) return null; const p = m[1].split(/[,\/]/).map(Number); return { r: p[0], g: p[1], b: p[2], a: p.length > 3 ? p[3] : 1 }; };
  const over = (f, b) => ({ r: f.r * f.a + b.r * (1 - f.a), g: f.g * f.a + b.g * (1 - f.a), b: f.b * f.a + b.b * (1 - f.a), a: 1 });
  const lum = ({ r, g, b }) => { const f = (c) => { c /= 255; return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4); }; return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b); };
  let bg = { r: 255, g: 255, b: 255, a: 1 };
  const chain = []; for (let n = el; n; n = n.parentElement) chain.unshift(n);
  for (const n of chain) { const c = parse(getComputedStyle(n).backgroundColor); if (c && c.a > 0) bg = over(c, bg); }
  const fg0 = parse(getComputedStyle(el).color); if (!fg0) return null;
  const fg = over(fg0, bg);
  const l1 = lum(fg), l2 = lum(bg);
  return { ratio: +((Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)).toFixed(2), color: getComputedStyle(el).color };
};

// 全页扫描：不存在近乎不可读的文字（<2.7）。白板 foreignObject 文字底是
// 同级 shape 非祖先，扫描器算不出有效背景，排除（另有描边断言）。
const SCAN_SEVERE = () => {
  const parse = (s) => { const m = s.match(/rgba?\(([^)]+)\)/); if (!m) return null; const p = m[1].split(/[,\/]/).map(Number); return { r: p[0], g: p[1], b: p[2], a: p.length > 3 ? p[3] : 1 }; };
  const over = (f, b) => ({ r: f.r * f.a + b.r * (1 - f.a), g: f.g * f.a + b.g * (1 - f.a), b: f.b * f.a + b.b * (1 - f.a), a: 1 });
  const lum = ({ r, g, b }) => { const f = (c) => { c /= 255; return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4); }; return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b); };
  const bad = [];
  for (const el of document.querySelectorAll("body *")) {
    if (el.closest(".wb-svg foreignObject")) continue;
    const txt = [...el.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent.trim()).join(" ");
    if (!txt) continue;
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2 || r.bottom < 0 || r.top > innerHeight) continue;
    const cs = getComputedStyle(el);
    if (cs.visibility === "hidden" || cs.display === "none" || parseFloat(cs.opacity) < 0.35) continue;
    let bg = { r: 255, g: 255, b: 255, a: 1 };
    const chain = []; for (let n = el; n; n = n.parentElement) chain.unshift(n);
    for (const n of chain) { const c = parse(getComputedStyle(n).backgroundColor); if (c && c.a > 0) bg = over(c, bg); }
    const fg0 = parse(cs.color); if (!fg0) continue;
    const fg = over(fg0, bg);
    const ratio = (Math.max(lum(fg), lum(bg)) + 0.05) / (Math.min(lum(fg), lum(bg)) + 0.05);
    if (ratio < 2.7) bad.push(`${el.tagName}.${(el.className.baseVal ?? el.className ?? "").toString().slice(0, 40)} "${txt.slice(0, 20)}" ${ratio.toFixed(2)}`);
  }
  return [...new Set(bad)].slice(0, 8);
};

try {
  await waitUp();
  const browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => console.log("PAGEERROR", e.message));
  await page.route("**api.github.com**", (r) => r.fulfill({ status: 403, headers: { "x-ratelimit-remaining": "0" }, body: "{}" }));
  await page.goto(BASE, { waitUntil: "networkidle" });
  await page.waitForSelector("text=新建第一页");
  await page.click("text=新建第一页");
  await page.waitForSelector(".page-title");
  await page.fill(".page-title", "主题验收页");
  await page.keyboard.press("Enter");
  await page.keyboard.type("正文一段用于主题验收。", { delay: 5 });
  await page.waitForTimeout(1000);
  // 白板 + 手绘线（深色描边映射断言用）
  await page.click("[data-testid='nav-new-menu']");
  await page.click("[data-testid='nav-new-whiteboard']");
  await page.waitForSelector("[data-testid='whiteboard']", { timeout: 15000 });
  await page.click("[data-testid='wb-tool-freehand']");
  const box = await page.locator("[data-testid='whiteboard']").boundingBox();
  await page.mouse.move(box.x + 150, box.y + 300); await page.mouse.down();
  await page.mouse.move(box.x + 450, box.y + 380, { steps: 10 }); await page.mouse.up();
  await page.click("[data-testid='wb-tool-select']");
  await page.waitForTimeout(700);

  for (const theme of ["light", "dark", "warm", "eye"]) {
    await page.evaluate((t) => localStorage.setItem("migu-theme", t), theme);
    await page.reload({ waitUntil: "networkidle" });
    await page.waitForTimeout(900);
    await page.locator(".tree-row:has-text('主题验收页')").first().click();
    await page.waitForTimeout(900);
    // body 计算色 = 主题 ink（Mantine 覆盖防回归）
    const body = await page.evaluate(() => ({
      color: getComputedStyle(document.body).color,
      ink: getComputedStyle(document.documentElement).getPropertyValue("--mg-ink").trim(),
      scheme: getComputedStyle(document.documentElement).colorScheme,
    }));
    const inkRgb = theme === "dark" ? "rgba(255, 255, 255, 0.81)"
      : theme === "warm" ? "rgb(67, 55, 43)" : theme === "eye" ? "rgb(47, 61, 44)" : "rgb(55, 53, 47)";
    check(`${theme} body 文字色随主题`, body.color === inkRgb, JSON.stringify(body));
    check(`${theme} color-scheme`, body.scheme === (theme === "dark" ? "dark" : "light"), body.scheme);
    const severe = await page.evaluate(SCAN_SEVERE);
    check(`${theme} 编辑器无不可读文字`, severe.length === 0, severe.join(" | "));
    const soft = await page.evaluate(CONTRAST, ".workspace-sub");
    check(`${theme} 次级文字对比度≥4.5`, soft && soft.ratio >= 4.5, JSON.stringify(soft));
    await page.screenshot({ path: path.join(shots, `51-theme-${theme}-editor.png`) });
    // 设置-关于：用户实锤面
    await page.evaluate(() => { [...document.querySelectorAll("button")].find((b) => b.textContent.trim() === "设置")?.click(); });
    await page.waitForSelector(".settings-nav");
    await page.click("[data-testid='settings-tab-about']");
    await page.waitForTimeout(600);
    const strong = await page.evaluate(CONTRAST, "[data-testid='update-pane'] strong");
    check(`${theme} 关于页「版本更新」标题可读`, strong && strong.ratio >= 4.5, JSON.stringify(strong));
    const label = await page.evaluate(() => {
      const el = [...document.querySelectorAll("[data-testid='update-pane'] label")][0];
      return el ? getComputedStyle(el).color : null;
    });
    check(`${theme} 关于页开关标签非黑色`, label !== "rgb(0, 0, 0)", label ?? "");
    const primary = await page.evaluate(CONTRAST, ".about-pane .primary-btn");
    if (primary) check(`${theme} 主按钮白字对比度≥4.5`, primary.ratio >= 4.5, JSON.stringify(primary));
    const severe2 = await page.evaluate(SCAN_SEVERE);
    check(`${theme} 设置关于无不可读文字`, severe2.length === 0, severe2.join(" | "));
    await page.screenshot({ path: path.join(shots, `51-theme-${theme}-about.png`) });
    await page.keyboard.press("Escape");
    await page.waitForTimeout(300);
  }

  // 深色专项：白板手绘描边转浅、连接弹窗、日记、搜索
  await page.evaluate(() => localStorage.setItem("migu-theme", "dark"));
  await page.reload({ waitUntil: "networkidle" });
  await page.waitForTimeout(900);
  await page.locator(".tree-row:has-text('未命名白板')").first().click();
  await page.waitForSelector("[data-testid='whiteboard']");
  await page.waitForTimeout(600);
  const stroke = await page.evaluate(() => document.querySelector(".wb-svg path")?.getAttribute("stroke"));
  check("dark 白板默认手绘描边转浅", stroke === "#d8d5cf", stroke ?? "无 path");
  await page.screenshot({ path: path.join(shots, "51-theme-dark-whiteboard.png") });
  await page.click(".workspace-main");
  await page.waitForTimeout(600);
  const conn = await page.evaluate(SCAN_SEVERE);
  check("dark 连接/登录弹窗无不可读文字", conn.length === 0, conn.join(" | "));
  await page.keyboard.press("Escape"); await page.waitForTimeout(300);
  await page.click("[data-testid='nav-diary']");
  await page.waitForTimeout(600);
  const diary = await page.evaluate(SCAN_SEVERE);
  check("dark 日记无不可读文字", diary.length === 0, diary.join(" | "));
  await page.keyboard.press("Escape"); await page.waitForTimeout(300);
  await page.keyboard.press("Control+k");
  await page.waitForTimeout(500);
  const search = await page.evaluate(SCAN_SEVERE);
  check("dark 搜索面板无不可读文字", search.length === 0, search.join(" | "));
  await page.keyboard.press("Escape");

  // 分享页 SSR 深色（静态断言服务端模板含媒体查询）
  const appTs = readFileSync(path.join(root, "apps/server/src/app.ts"), "utf8");
  check("分享页 SSR 含深色适配", appTs.includes("@media (prefers-color-scheme:dark)"));
  await browser.close();
} finally {
  try { process.kill(-server.pid); } catch { server.kill(); }
}
const failed = results.filter((r) => !r).length;
console.log(`verify-theme: ${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
