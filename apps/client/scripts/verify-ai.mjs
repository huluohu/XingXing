// AI 写作辅助验收（阶段 A）：mock OpenAI 兼容服务 + Playwright 实测。
// 用法：先 npm run build，再 node apps/client/scripts/verify-ai.mjs
// 覆盖：未配置引导 / 配置保存 / 连接测试（含坏 Key 报错）/ 首次隐私说明 /
// 选中润色流式呈现 / 放弃不落文 / 替换落文 / 斜杠 AI 写作插入 / 中断 /
// mock 报错提示 / Ollama 配置形态 / 移动端面板 / 关闭 AI 后入口消失。
import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";

const require = createRequire(
  process.env.PLAYWRIGHT_ANCHOR || "/home/hatch/workspace/verify-lab/anchor.js",
);
const { chromium } = require("playwright");

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../../..");
const shots = path.join(root, "docs/m0-screenshots");
const BASE = "http://127.0.0.1:4173";
const MOCK = "http://127.0.0.1:8791";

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
const mock = spawn("node", [path.join(here, "mock-openai.mjs")], {
  stdio: "ignore",
  detached: true,
});

async function waitUrl(url) {
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(url);
      if (r.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`server not up: ${url}`);
}

let browser;
try {
  await waitUrl(BASE);
  await waitUrl(`${MOCK}/health`);
  browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => console.log("PAGEERROR", e.message));

  const bodyText = () => page.evaluate(() => document.body.innerText);
  const selectParagraph = async (hasText) => {
    const para = page
      .locator(".bn-editor [data-content-type='paragraph']", { hasText })
      .first();
    // 三击选整段（Home 在 BlockNote 里不回行首，实测）
    await para.click({ clickCount: 3 });
    await page.waitForSelector("[data-testid='ai-toolbar-btn']", {
      timeout: 8000,
    });
    await page.waitForTimeout(250);
  };
  const openAiMenuAndPick = async (action) => {
    await page.click("[data-testid='ai-toolbar-btn']");
    await page.waitForSelector("[data-testid='ai-menu']", { timeout: 5000 });
    await page.click(`[data-testid='ai-action-${action}']`);
    await page.waitForSelector("[data-testid='ai-panel']", { timeout: 5000 });
  };
  const openSettingsAi = async () => {
    await page.click(".foot-row:has-text('设置')");
    await page.waitForSelector(".settings-modal", { timeout: 5000 });
    await page.click("[data-testid='settings-tab-ai']");
    await page.waitForSelector("[data-testid='ai-settings']", { timeout: 5000 });
  };
  const closeSettings = async () => {
    await page.click(".settings-modal .share-head .icon-btn");
    await page.waitForTimeout(300);
  };
  const setModel = async (model) => {
    await openSettingsAi();
    await page.fill("[data-testid='ai-model']", model);
    await closeSettings();
  };

  /* 建页 + 正文 */
  await page.goto(BASE, { waitUntil: "networkidle" });
  await page.waitForSelector(".empty-state img");
  await page.click("text=新建第一页");
  await page.waitForSelector(".page-title");
  await page.fill(".page-title", "AI 写作测试");
  await page.keyboard.press("Enter");
  await page.waitForTimeout(500);
  await page.keyboard.type("这是一段需要润色的文字，它写得有点啰嗦而且不够通顺。");
  await page.waitForTimeout(800);

  /* 1. 未配置引导：点 AI 出引导面板，去设置直达 AI 页签 */
  await selectParagraph("需要润色的文字");
  await page.click("[data-testid='ai-toolbar-btn']");
  await page.waitForSelector("[data-testid='ai-panel']", { timeout: 5000 });
  check("未配置点 AI 出引导面板", (await bodyText()).includes("还没有配置 AI 接口"));
  await page.click("[data-testid='ai-goto-settings']");
  await page.waitForSelector("[data-testid='ai-settings']", { timeout: 5000 });
  check("引导直达设置 AI 页签", true);

  /* 2. 配置保存 + 数据去向明示 */
  await page.fill("[data-testid='ai-base-url']", `${MOCK}/v1`);
  await page.fill("[data-testid='ai-api-key']", "sk-mock-test");
  await page.fill("[data-testid='ai-model']", "mock-model");
  await page.waitForTimeout(200);
  check(
    "设置页常驻数据去向说明（含接口 host）",
    (await page.textContent("[data-testid='ai-settings']"))?.includes(
      "127.0.0.1:8791",
    ) ?? false,
  );
  await closeSettings();
  await openSettingsAi();
  const savedKey = await page.inputValue("[data-testid='ai-api-key']");
  const savedModel = await page.inputValue("[data-testid='ai-model']");
  const lsHasKey = await page.evaluate(() =>
    (localStorage.getItem("xx-ai-config") ?? "").includes("sk-mock-test"),
  );
  check(
    "配置保存到本机（重开设置仍在）",
    savedKey === "sk-mock-test" && savedModel === "mock-model" && lsHasKey,
    `model=${savedModel}`,
  );

  /* 3. 连接测试：真发请求验通；坏 Key 明示原因 */
  await page.click("[data-testid='ai-test-connection']");
  await page.waitForSelector("[data-testid='ai-test-ok']", { timeout: 8000 });
  check("连接测试成功", true);
  await page.fill("[data-testid='ai-api-key']", "bad-key");
  await page.click("[data-testid='ai-test-connection']");
  await page.waitForSelector("[data-testid='ai-test-err']", { timeout: 8000 });
  const errText = await page.textContent("[data-testid='ai-test-err']");
  check("坏 Key 连接测试明示原因", errText?.includes("API Key 无效") ?? false, errText ?? "");
  await page.fill("[data-testid='ai-api-key']", "sk-mock-test");

  /* 4. Ollama 配置形态（地址/模型 + /v1 说明），切回不丢 OpenAI 配置 */
  await page.click("[data-testid='ai-provider-ollama']");
  await page.waitForSelector("[data-testid='ai-ollama-url']");
  const ollamaHint = await page.textContent("[data-testid='ai-settings']");
  check(
    "Ollama 本地配置形态",
    (ollamaHint?.includes("OpenAI 兼容端点") ?? false) &&
      (await page.inputValue("[data-testid='ai-ollama-url']")) ===
        "http://localhost:11434",
  );
  await page.click("[data-testid='ai-provider-openai']");
  await page.waitForSelector("[data-testid='ai-model']");
  check(
    "切回 OpenAI 配置保留",
    (await page.inputValue("[data-testid='ai-model']")) === "mock-model",
  );
  await closeSettings();

  /* 5. 首次隐私说明 + 选中润色流式呈现 */
  await selectParagraph("需要润色的文字");
  await page.click("[data-testid='ai-toolbar-btn']");
  await page.waitForSelector("[data-testid='ai-menu']", { timeout: 5000 });
  await page.waitForTimeout(300);
  // 真实可见性：菜单项中心点命中测试（防被工具栏 overflow 裁掉还假通过）
  const menuHit = await page.evaluate(() => {
    const item = document.querySelector("[data-testid='ai-action-polish']");
    if (!item) return false;
    const r = item.getBoundingClientRect();
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return !!hit?.closest("[data-testid='ai-menu']");
  });
  check("AI 菜单真实可见（命中测试）", menuHit);
  await page.click("[data-testid='ai-action-polish']");
  await page.waitForSelector("[data-testid='ai-panel']", { timeout: 5000 });
  const consentText = await page.textContent("[data-testid='ai-panel']");
  check(
    "首次使用隐私说明（发往地址明示）",
    (consentText?.includes("127.0.0.1:8791") ?? false) &&
      (consentText?.includes("直连本机地址") ?? false),
  );
  await page.click("[data-testid='ai-consent-accept']");
  // 流式：结果文本应逐步增长
  let prevLen = -1;
  let grew = false;
  for (let i = 0; i < 40; i++) {
    const t = await page
      .textContent("[data-testid='ai-result']")
      .catch(() => "");
    const len = (t ?? "").length;
    if (prevLen >= 0 && len > prevLen) grew = true;
    prevLen = len;
    if (await page.locator("[data-testid='ai-replace']").count()) break;
    await page.waitForTimeout(90);
  }
  await page.waitForSelector("[data-testid='ai-replace']", { timeout: 8000 });
  const resultText = await page.textContent("[data-testid='ai-result']");
  check("选中润色流式呈现", grew && (resultText?.includes("【润色结果】") ?? false));
  await page.screenshot({ path: path.join(shots, "29-ai-assist.png") });

  /* 6. 放弃不落文 */
  await page.click("[data-testid='ai-discard']");
  await page.waitForTimeout(400);
  const afterDiscard = await bodyText();
  check(
    "放弃不落文",
    afterDiscard.includes("需要润色的文字") && !afterDiscard.includes("【润色结果】"),
  );

  /* 7. 替换落文（第二次不再弹隐私说明） */
  await selectParagraph("需要润色的文字");
  await openAiMenuAndPick("polish");
  await page.waitForSelector("[data-testid='ai-replace']", { timeout: 8000 });
  check("隐私确认后记住（不再弹说明）", true);
  await page.click("[data-testid='ai-replace']");
  await page.waitForTimeout(600);
  const afterReplace = await bodyText();
  check(
    "替换落文",
    afterReplace.includes("【润色结果】") && !afterReplace.includes("有点啰嗦"),
  );

  /* 8. 斜杠菜单「AI 写作」：输入指令生成插入光标处 */
  const lastPara = page.locator(".bn-editor [data-content-type='paragraph']").last();
  await lastPara.click();
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  await page.waitForTimeout(300);
  let slashOpened = false;
  for (let i = 0; i < 6 && !slashOpened; i++) {
    await page.keyboard.type("/", { delay: 80 });
    try {
      await page.waitForSelector(".bn-suggestion-menu-item", { timeout: 4000 });
      slashOpened = true;
    } catch {
      await page.keyboard.press("Backspace");
      await page.waitForTimeout(250);
    }
  }
  check("斜杠菜单呼出", slashOpened);
  const aiSlashItem = page.locator(".bn-suggestion-menu-item", {
    hasText: "AI 写作",
  }).first();
  check("斜杠菜单含「AI 写作」", (await aiSlashItem.count()) > 0);
  await aiSlashItem.click();
  await page.waitForSelector("[data-testid='ai-prompt-input']", { timeout: 5000 });
  await page.fill("[data-testid='ai-prompt-input']", "写一段新产品发布的介绍");
  await page.click("[data-testid='ai-generate']");
  await page.waitForSelector("[data-testid='ai-insert']", { timeout: 8000 });
  await page.click("[data-testid='ai-insert']");
  await page.waitForTimeout(600);
  check("斜杠 AI 写作插入光标处", (await bodyText()).includes("【AI生成】"));

  /* 9. 中断：慢速流生成中停止，已生成部分可弃、原文不动 */
  await setModel("mock-slow");
  await selectParagraph("【润色结果】");
  await openAiMenuAndPick("expand");
  await page.waitForSelector("[data-testid='ai-stop']", { timeout: 5000 });
  await page.waitForFunction(
    () =>
      (document.querySelector("[data-testid='ai-result']")?.textContent ?? "")
        .length > 10,
    { timeout: 8000 },
  );
  await page.click("[data-testid='ai-stop']");
  await page.waitForSelector("[data-testid='ai-discard']", { timeout: 5000 });
  check("生成中可中断（保留部分预览）", true);
  await page.click("[data-testid='ai-discard']");
  await page.waitForTimeout(400);
  check("中断后放弃不落文", !(await bodyText()).includes("缓慢生成的内容"));

  /* 10. mock 报错时错误提示明示 */
  await setModel("mock-error");
  await selectParagraph("【润色结果】");
  await openAiMenuAndPick("polish");
  await page.waitForSelector("[data-testid='ai-error']", { timeout: 8000 });
  const genErr = await page.textContent("[data-testid='ai-error']");
  check(
    "生成报错明示原因",
    (genErr?.includes("mock upstream exploded") ?? false) &&
      (genErr?.includes("500") ?? false),
    genErr ?? "",
  );
  await page.keyboard.press("Escape");
  await page.waitForTimeout(300);
  await setModel("mock-model");

  /* 11. 移动端 390：设置 AI 页不溢出 + 面板底部弹层 */
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(500);
  await page.evaluate(() => {
    window.dispatchEvent(new Event("resize"));
  });
  // 移动端经底部导航「我的」进设置太绕，直接验编辑器斜杠面板形态
  const mobilePara = page
    .locator(".bn-editor [data-content-type='paragraph']")
    .last();
  await mobilePara.click();
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  await page.waitForTimeout(300);
  let mobileSlash = false;
  for (let i = 0; i < 6 && !mobileSlash; i++) {
    await page.keyboard.type("/", { delay: 80 });
    try {
      await page.waitForSelector(".bn-suggestion-menu-item", { timeout: 4000 });
      mobileSlash = true;
    } catch {
      await page.keyboard.press("Backspace");
      await page.waitForTimeout(250);
    }
  }
  if (mobileSlash) {
    await page
      .locator(".bn-suggestion-menu-item", { hasText: "AI 写作" })
      .first()
      .click();
    await page.waitForSelector("[data-testid='ai-panel']", { timeout: 5000 });
    const box = await page.locator("[data-testid='ai-panel']").boundingBox();
    const ov = await page.evaluate(() => ({
      sw: document.documentElement.scrollWidth,
      cw: document.documentElement.clientWidth,
    }));
    check(
      "移动端 AI 面板底部弹层且无横向溢出",
      !!box && box.y + box.height > 700 && ov.sw <= ov.cw,
      box ? `y=${Math.round(box.y)} h=${Math.round(box.height)} sw=${ov.sw} cw=${ov.cw}` : "no box",
    );
    await page.keyboard.press("Escape");
    await page.waitForTimeout(300);
  } else {
    check("移动端 AI 面板底部弹层且无横向溢出", false, "斜杠菜单未呼出");
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.waitForTimeout(500);

  /* 12. 关闭 AI 后入口全消失（工具栏 + 斜杠） */
  await openSettingsAi();
  await page.click("[data-testid='ai-enabled-switch']");
  await page.waitForTimeout(200);
  await closeSettings();
  const para2 = page
    .locator(".bn-editor [data-content-type='paragraph']", {
      hasText: "【润色结果】",
    })
    .first();
  await para2.click({ clickCount: 3 });
  await page.waitForTimeout(700);
  const toolbarBtnCount = await page
    .locator("[data-testid='ai-toolbar-btn']")
    .count();
  check("关闭 AI 后工具栏入口消失", toolbarBtnCount === 0);
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  await page.waitForTimeout(250);
  await page.keyboard.type("/", { delay: 80 });
  await page.waitForSelector(".bn-suggestion-menu-item", { timeout: 6000 });
  await page.waitForTimeout(300);
  const slashAiCount = await page
    .locator(".bn-suggestion-menu-item", { hasText: "AI 写作" })
    .count();
  check("关闭 AI 后斜杠入口消失", slashAiCount === 0);
  await page.keyboard.press("Escape");
} catch (e) {
  console.error("ERROR", e);
  check("脚本执行", false, String(e?.message ?? e));
} finally {
  await browser?.close();
  for (const proc of [server, mock]) {
    try {
      process.kill(-proc.pid, "SIGTERM");
    } catch {}
  }
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
