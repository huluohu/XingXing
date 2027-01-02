// P2c 客户端验收：RAG 问答（向量/关键词降级/增量重嵌/引用跳转/无依据明说）、
// MCP Client（连自家服务端 /mcp、工具确认拒绝与允许、stdio Web 禁用）、
// Webhook UI（创建 secret 一次展示/测试 ping/事件验签/发送日志）、
// 自动化规则 UI（建规则→改状态触发→评论+webhook+执行日志）、余弦性能量测。
// 用法：先 npm run build && npm run build:server，再 node 本脚本。
import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(
  process.env.PLAYWRIGHT_ANCHOR || "/home/hatch/workspace/verify-lab/anchor.js",
);
const { chromium } = require("playwright");

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../../..");
const shots = path.join(root, "docs/m0-screenshots");
const PREVIEW = "http://127.0.0.1:4173";
const SERVER_PORT = 33216;
const HOOK_PORT = 33217;
const BASE = `http://127.0.0.1:${SERVER_PORT}`;
const MOCK = "http://127.0.0.1:8793";
const dataDir = mkdtempSync(path.join(tmpdir(), "migu-p2c-client-"));

const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? " — " + detail : ""}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(label, fn, timeout = 12000) {
  const start = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - start > timeout) throw new Error(`等待超时: ${label}`);
    await sleep(150);
  }
}

/* ---------- Webhook 接收端 ---------- */
const received = [];
const receiver = http.createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", () => {
    let json = {};
    try { json = JSON.parse(raw || "{}"); } catch {}
    received.push({ headers: req.headers, raw, json });
    res.writeHead(200, { "content-type": "application/json" }).end("{}");
  });
});
await new Promise((r) => receiver.listen(HOOK_PORT, "127.0.0.1", r));
const hookUrl = `http://127.0.0.1:${HOOK_PORT}/hook`;
const gotEvent = (event) => received.filter((r) => r.json.event === event);
const verifySig = (entry, secret) =>
  entry.headers["x-migu-signature"] ===
  "sha256=" + createHmac("sha256", secret).update(entry.raw).digest("hex");

/* ---------- 进程：服务端 / mock / 预览 ---------- */
const server = spawn("node", ["apps/server/dist/index.js"], {
  cwd: root,
  env: {
    ...process.env,
    PORT: String(SERVER_PORT),
    HOST: "127.0.0.1",
    PGLITE_DATA_DIR: path.join(dataDir, "pglite"),
    ATTACHMENT_DIR: path.join(dataDir, "attachments"),
    ALLOW_REGISTRATION: "true",
    LOG_LEVEL: "silent",
    WEBHOOK_RETRY_DELAYS_MS: "60,60,60",
    // 测试接收器在 127.0.0.1：显式放行内网 webhook（P1 SSRF 防护后必需）
    ALLOW_PRIVATE_WEBHOOKS: "1",
  },
  stdio: ["ignore", "pipe", "pipe"],
  detached: true,
});
let serverLog = "";
server.stdout.on("data", (d) => (serverLog += d));
server.stderr.on("data", (d) => (serverLog += d));
const mock = spawn("node", [path.join(here, "mock-openai.mjs")], {
  env: { ...process.env, MOCK_PORT: "8793" },
  stdio: "ignore",
  detached: true,
});
const preview = spawn("npm", ["run", "preview"], {
  cwd: root,
  stdio: "ignore",
  detached: true,
});

async function waitUrl(url) {
  for (let i = 0; i < 80; i++) {
    try {
      const r = await fetch(url);
      if (r.ok) return;
    } catch {}
    await sleep(500);
  }
  throw new Error(`server not up: ${url}\n${serverLog}`);
}
async function api(method, p, { token, body } = {}) {
  const r = await fetch(BASE + p, {
    method,
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: r.status, data: await r.json().catch(() => ({})) };
}
const mockCounts = async () => (await fetch(`${MOCK}/__counts`)).json();
const mockReset = () => fetch(`${MOCK}/__reset`, { method: "POST" });
const para = (text) => ({
  id: Math.random().toString(36).slice(2),
  type: "paragraph",
  props: {},
  content: [{ type: "text", text, styles: {} }],
  children: [],
});
const aiConfig = {
  enabled: true,
  provider: "openai",
  baseUrl: `${MOCK}/v1`,
  apiKey: "sk-mock-test",
  model: "mock-model",
  ollamaUrl: "http://localhost:11434",
  ollamaModel: "",
  embeddingModel: "mock-embed",
  ollamaEmbeddingModel: "",
  toolConfirm: "ask",
  privacyAcked: true,
};

let browser;
try {
  await waitUrl(`${BASE}/api/health`);
  await waitUrl(`${MOCK}/health`);
  await waitUrl(PREVIEW);
  browser = await chromium.launch();

  /* ================= 单机：RAG 问答 ================= */
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => console.log("PAGEERROR", e.message));
  await page.goto(PREVIEW, { waitUntil: "networkidle" });
  await page.waitForSelector(".sidebar", { timeout: 10000 });

  /* 种子三页（经 storage 接口，与真实保存同一路径） */
  await page.evaluate(async (cfg) => {
    const storage = window.__mgStorage;
    const ws = (await storage.getWorkspace()) ?? (await storage.createWorkspace("我的知识库"));
    const seed = [
      ["茶水间使用说明", "🫖", [
        "紫水晶茶壶放在三楼靠窗的柜子里，平时不要乱动，清洗时用温水。",
        "咖啡豆在茶水间抽屉第二格，奶精和方糖在冰箱门上。",
        "每周五下午茶水间统一清理，个人杯子请带回工位。",
      ]],
      ["会议室预订规则", "📅", [
        "会议室在二楼，投影仪遥控器放在讲台抽屉里，用完请放回原处。",
        "预订会议室提前一天在日历上登记，超过十人的会议用大会议室。",
      ]],
      ["新员工入职清单", "🌱", [
        "入职第一天先到前台领取工牌和笔记本电脑，再开通邮箱账号。",
        "试用期导师由部门负责人指定，第一周完成安全培训课程。",
      ]],
    ];
    for (const [title, icon, lines] of seed) {
      const p = await storage.createPage({ workspaceId: ws.id, parentId: null, title });
      await storage.updatePage(p.id, { icon });
      await storage.savePageDoc({
        pageId: p.id,
        content: lines.map((text, i) => ({
          id: `b${i}`, type: "paragraph", props: {},
          content: [{ type: "text", text, styles: {} }], children: [],
        })),
        yjsState: null,
        updatedAt: Date.now(),
      });
    }
    localStorage.setItem("migu-ai-config", JSON.stringify(cfg));
  }, aiConfig);
  await page.reload({ waitUntil: "networkidle" });
  await page.waitForSelector("[data-testid='nav-rag']", { timeout: 10000 });
  check("单机侧栏有「AI 问答」入口", true);

  /* 性能：1000 块余弦查询（768/1536 维） */
  const perf = await page.evaluate(() => {
    const { cosineTopK } = window.__mgRag;
    const measure = (dim) => {
      const chunks = Array.from({ length: 1000 }, () => ({
        vector: Array.from({ length: dim }, () => Math.random() - 0.5),
      }));
      const query = Array.from({ length: dim }, () => Math.random() - 0.5);
      cosineTopK(chunks, query, 6);
      const t0 = performance.now();
      for (let i = 0; i < 20; i++) cosineTopK(chunks, query, 6);
      return (performance.now() - t0) / 20;
    };
    return { d768: measure(768), d1536: measure(1536) };
  });
  console.log(
    `PERF 1000 块余弦 Top6：768 维 ${perf.d768.toFixed(2)}ms/次，1536 维 ${perf.d1536.toFixed(2)}ms/次`,
  );
  check("1000 块余弦查询性能", perf.d768 < 50 && perf.d1536 < 100,
    `768维=${perf.d768.toFixed(2)}ms 1536维=${perf.d1536.toFixed(2)}ms`);

  /* 设置 AI 页嵌入模型字段已保存 */
  const openSettings = async (tabTestId) => {
    await page.click(".foot-row:has-text('设置')");
    await page.waitForSelector(".settings-modal", { timeout: 5000 });
    if (tabTestId) await page.click(`[data-testid='${tabTestId}']`);
    await page.waitForTimeout(300);
  };
  const closeSettings = async () => {
    await page.click(".settings-modal .share-head .icon-btn");
    await page.waitForTimeout(300);
  };
  await openSettings("settings-tab-ai");
  check("设置 AI 页嵌入模型字段",
    (await page.inputValue("[data-testid='ai-embedding-model']")) === "mock-embed");
  check("设置页明示问答索引数据去向",
    ((await page.textContent("[data-testid='ai-settings']")) ?? "").includes("内容发往"));
  await closeSettings();

  /* 建索引 + 向量问答带引用 */
  await mockReset();
  await page.click("[data-testid='nav-rag']");
  await page.waitForSelector("[data-testid='rag-panel']", { timeout: 5000 });
  check("问答面板明示向量检索模式",
    ((await page.textContent("[data-testid='rag-mode']")) ?? "").includes("向量检索"));
  await page.click("[data-testid='rag-rebuild']");
  await page.waitForFunction(
    () => document.querySelector("[data-testid='rag-index-status']")
      ?.textContent?.includes("已索引 3 页"),
    { timeout: 15000 },
  );
  const afterBuild = await mockCounts();
  check("重建索引嵌三页（每页一块）",
    afterBuild.embeddingInputs === 3, JSON.stringify(afterBuild));
  check("索引状态明示本机向量库",
    ((await page.textContent("[data-testid='rag-index-status']")) ?? "").includes("本机向量库"));

  await page.fill("[data-testid='rag-input']", "紫水晶茶壶放在哪里？");
  await page.click("[data-testid='rag-send']");
  await page.waitForFunction(
    () => [...document.querySelectorAll("[data-testid='rag-answer']")]
      .some((el) => el.textContent?.includes("三楼靠窗")),
    { timeout: 15000 },
  );
  const citations = await page.textContent("[data-testid='rag-citations']");
  check("向量问答回答带引用来源",
    (citations ?? "").includes("茶水间使用说明"), (citations ?? "").slice(0, 80));
  await page.waitForTimeout(600);
  await page.screenshot({ path: path.join(shots, "35-rag-qa.png") });

  /* 引用点击跳转原文 */
  await page.click("[data-testid='rag-citation']");
  await page.waitForTimeout(600);
  check("引用点击跳转原文页面",
    (await page.inputValue(".page-title").catch(() => "")) === "茶水间使用说明");

  /* 增量重嵌：编辑该页保存后只重嵌该页一块 */
  await mockReset();
  const paraEl = page
    .locator(".bn-editor [data-content-type='paragraph']", { hasText: "紫水晶茶壶" })
    .first();
  await paraEl.click();
  await page.keyboard.press("End");
  await page.keyboard.type("茶壶的盖子有点松，拿的时候扶稳。");
  const inc = await waitFor("增量重嵌请求", async () => {
    const c = await mockCounts();
    return c.embeddingInputs >= 1 ? c : null;
  }, 15000);
  await sleep(1200);
  const incFinal = await mockCounts();
  check("保存后增量重嵌只嵌变化页",
    incFinal.embeddingInputs === 1 && incFinal.embeddingRequests === 1,
    JSON.stringify(incFinal));

  /* 关键词降级：清掉嵌入模型 */
  await openSettings("settings-tab-ai");
  await page.fill("[data-testid='ai-embedding-model']", "");
  await closeSettings();
  await page.click("[data-testid='nav-rag']");
  await page.waitForSelector("[data-testid='rag-panel']");
  check("未配置嵌入明示关键词降级",
    ((await page.textContent("[data-testid='rag-mode']")) ?? "").includes("关键词"));
  await page.fill("[data-testid='rag-input']", "投影仪遥控器放在哪里？");
  await page.click("[data-testid='rag-send']");
  await page.waitForFunction(
    () => [...document.querySelectorAll("[data-testid='rag-answer']")]
      .some((el) => el.textContent?.includes("讲台抽屉")),
    { timeout: 15000 },
  );
  check("关键词降级问答带引用",
    ((await page.textContent("[data-testid='rag-citations']")) ?? "").includes("会议室预订规则"));

  /* 无依据明说 */
  await page.fill("[data-testid='rag-input']", "公司股票代码是多少？");
  await page.click("[data-testid='rag-send']");
  await page.waitForFunction(
    () => [...document.querySelectorAll("[data-testid='rag-answer']")]
      .some((el) => el.textContent?.includes("知识库里没有相关内容")),
    { timeout: 15000 },
  );
  check("无依据时明说知识库里没有相关内容", true);
  await page.click("[aria-label='关闭 AI 问答']");
  await page.waitForTimeout(300);

  /* AI 关闭后入口消失 */
  await openSettings("settings-tab-ai");
  await page.click("[data-testid='ai-enabled-switch']");
  await closeSettings();
  check("关闭 AI 后问答入口消失",
    (await page.locator("[data-testid='nav-rag']").count()) === 0);
  await ctx.close();

  /* ================= 联机：MCP 工具 + Webhook + 自动化 ================= */
  const reg = await api("POST", "/api/auth/register", {
    body: { email: "owner@p2c-client.dev", password: "password123", name: "主人" },
  });
  const token = reg.data.tokens.accessToken;
  const refreshToken = reg.data.tokens.refreshToken;
  const wsId = reg.data.user.workspaceId;
  const keyR = await api("POST", "/api/api-keys", {
    token, body: { name: "验收 MCP", scope: "write", workspaceId: wsId },
  });
  const apiKey = keyR.data.secret;
  check("联机种子：API Key 生成", typeof apiKey === "string" && apiKey.length > 8);

  const manual = (await api("POST", `/api/workspaces/${wsId}/pages`, {
    token, body: { title: "服务器运维手册" },
  })).data.page;
  await api("PUT", `/api/pages/${manual.id}/doc`, {
    token,
    body: { content: [
      para("备份任务在凌晨三点运行，备份文件保留十四天。"),
      para("证书到期前三十天续期，续期后重启反向代理。"),
    ] },
  });
  const dbPage = (await api("POST", `/api/workspaces/${wsId}/pages`, {
    token, body: { title: "任务看板", kind: "database" },
  })).data.page;
  const dbData = (await api("GET", `/api/pages/${dbPage.id}/database`, { token }))
    .data.database;
  const statusProp = dbData.def.properties.find((p) => p.type === "select");
  const doneOption = statusProp.options.find((o) => o.name === "已完成");

  const ctx2 = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await ctx2.addInitScript(
    ({ session, cfg, servers }) => {
      localStorage.setItem("migu-server-session", JSON.stringify(session));
      localStorage.setItem("migu-ai-config", JSON.stringify(cfg));
      localStorage.setItem("migu-mcp-servers", JSON.stringify(servers));
    },
    {
      session: {
        baseUrl: BASE, email: "owner@p2c-client.dev",
        accessToken: token, refreshToken, workspaceId: wsId, bound: false,
      },
      cfg: aiConfig,
      servers: [{
        id: "mcp-accept", name: "迷谷服务端", kind: "http",
        url: `${BASE}/mcp`,
        headers: { Authorization: `Bearer ${apiKey}` },
        command: "", args: [], enabled: true,
      }],
    },
  );
  const page2 = await ctx2.newPage();
  page2.on("pageerror", (e) => console.log("PAGEERROR(linked)", e.message));
  await page2.goto(BASE, { waitUntil: "networkidle" });
  await page2.waitForSelector("[data-testid='nav-rag']", { timeout: 15000 });
  const openSettings2 = async (tabTestId) => {
    await page2.click(".foot-row:has-text('设置')");
    await page2.waitForSelector(".settings-modal", { timeout: 5000 });
    if (tabTestId) await page2.click(`[data-testid='${tabTestId}']`);
    await page2.waitForTimeout(300);
  };
  const closeSettings2 = async () => {
    await page2.click(".settings-modal .share-head .icon-btn");
    await page2.waitForTimeout(300);
  };

  /* MCP 设置：外部 Server 列表 + stdio Web 禁用 + 连接测试工具列表 */
  await openSettings2("settings-tab-integration");
  await page2.waitForSelector("[data-testid='mcp-server-card']", { timeout: 5000 });
  check("外部 MCP Server 已列出",
    (await page2.inputValue("[data-testid='mcp-server-url']")) === `${BASE}/mcp`);
  const stdioDisabled = await page2.evaluate(() => {
    const sel = document.querySelector("[data-testid='mcp-server-kind']");
    const opt = sel?.querySelector("option[value='stdio']");
    return opt?.disabled === true;
  });
  check("Web 端 stdio 选项禁用", stdioDisabled);
  await page2.click("[data-testid='mcp-server-test']");
  await page2.waitForSelector("[data-testid='mcp-tool-list']", { timeout: 15000 });
  const toolList = await page2.textContent("[data-testid='mcp-tool-list']");
  check("MCP 连接测试列出工具",
    (toolList ?? "").includes("search_pages") && (toolList ?? "").includes("get_page"),
    (toolList ?? "").slice(0, 100));
  await closeSettings2();

  /* 联机 RAG：向量同步服务端 + 工具确认拒绝/允许 */
  await page2.click("[data-testid='nav-rag']");
  await page2.waitForSelector("[data-testid='rag-panel']");
  await page2.click("[data-testid='rag-rebuild']");
  await page2.waitForFunction(
    () => /已索引 [1-9]\d* 页/.test(
      document.querySelector("[data-testid='rag-index-status']")?.textContent ?? "",
    ),
    { timeout: 20000 },
  );
  check("联机索引状态为服务端向量库",
    ((await page2.textContent("[data-testid='rag-index-status']")) ?? "").includes("服务端向量库"));
  const embStatus = await api("GET", `/api/workspaces/${wsId}/embeddings/status`, { token });
  check("向量已同步到服务端", embStatus.data.chunks >= 1, JSON.stringify(embStatus.data));

  await page2.fill("[data-testid='rag-input']", "备份任务几点运行？");
  await page2.click("[data-testid='rag-send']");
  await page2.waitForSelector("[data-testid='tool-confirm']", { timeout: 20000 });
  const confirmText = await page2.textContent("[data-testid='tool-confirm']");
  check("工具调用前确认卡片（工具名+参数）",
    (confirmText ?? "").includes("search_pages") &&
      (confirmText ?? "").includes("备份任务"),
    (confirmText ?? "").slice(0, 120));
  await page2.click("[data-testid='tool-confirm-deny']");
  await page2.waitForFunction(
    () => [...document.querySelectorAll("[data-testid='rag-answer']")]
      .some((el) => el.textContent?.includes("拒绝了外部工具调用")),
    { timeout: 15000 },
  );
  check("确认拒绝路径：不执行工具、改用引用回答", true);

  await page2.fill("[data-testid='rag-input']", "备份任务几点运行？");
  await page2.click("[data-testid='rag-send']");
  await page2.waitForSelector("[data-testid='tool-confirm']", { timeout: 20000 });
  await page2.click("[data-testid='tool-confirm-allow']");
  await page2.waitForFunction(
    () => [...document.querySelectorAll("[data-testid='rag-answer']")]
      .some((el) => el.textContent?.includes("外部工具返回")),
    { timeout: 20000 },
  );
  const toolAnswer = await page2.evaluate(() =>
    [...document.querySelectorAll("[data-testid='rag-answer']")]
      .map((el) => el.textContent).join("\n"));
  check("确认允许路径：MCP search_pages 真调用并回填",
    toolAnswer.includes("服务器运维手册") || toolAnswer.includes("备份"),
    toolAnswer.slice(-160));
  await page2.click("[aria-label='关闭 AI 问答']");
  await page2.waitForTimeout(300);

  /* Webhook UI：创建 secret 一次展示 + 测试 ping 验签 + 事件验签 */
  await openSettings2("settings-tab-automation");
  await page2.waitForSelector("[data-testid='automation-pane']");
  await page2.fill("[data-testid='webhook-url']", hookUrl);
  await page2.click("[data-testid='webhook-create']");
  await page2.waitForSelector("[data-testid='webhook-secret']", { timeout: 10000 });
  const secret = await page2.inputValue(
    "[data-testid='webhook-secret'] input",
  );
  check("Webhook 创建 secret 展示一次可复制",
    typeof secret === "string" && secret.length >= 8);
  await page2.waitForSelector("[data-testid='webhook-row']");
  await page2.click("[data-testid='webhook-test']");
  const ping = await waitFor("ping 送达", () => gotEvent("ping")[0]);
  check("测试发送 ping 送达且签名有效", verifySig(ping, secret));

  await api("POST", `/api/workspaces/${wsId}/pages`, {
    token, body: { title: "触发页" },
  });
  const created = await waitFor("page.created 送达", () => gotEvent("page.created")[0]);
  check("page.created 事件送达且签名有效", verifySig(created, secret));

  await page2.click("[data-testid='automation-refresh']");
  await page2.waitForFunction(
    () => document.querySelector("[data-testid='webhook-deliveries']")
      ?.textContent?.includes("已送达"),
    { timeout: 10000 },
  );
  check("发送日志列表（事件/状态/attempts）",
    ((await page2.textContent("[data-testid='webhook-deliveries']")) ?? "")
      .includes("尝试"));

  /* 自动化规则 UI：建规则 → API 改状态 → 评论 + webhook + 日志 */
  await page2.fill("[data-testid='rule-name']", "任务完成通知");
  await page2.selectOption("[data-testid='rule-database']", dbPage.id);
  await page2.waitForFunction(
    () => document.querySelector("[data-testid='rule-trigger-prop']")
      ?.querySelectorAll("option").length > 1,
    { timeout: 10000 },
  );
  await page2.selectOption("[data-testid='rule-trigger-prop']", statusProp.id);
  await page2.selectOption("[data-testid='rule-trigger-value']", "已完成");
  await page2.fill("[data-testid='rule-comment-text']", "任务完成了，辛苦了");
  await page2.check("[data-testid='rule-action-webhook']");
  await page2.click("[data-testid='rule-create']");
  await page2.waitForFunction(
    () => document.querySelector("[data-testid='rule-row']")
      ?.textContent?.includes("任务完成通知"),
    { timeout: 10000 },
  );
  check("自动化规则经 UI 创建并列出", true);

  const row = (await api("POST", `/api/pages/${dbPage.id}/rows`, {
    token, body: { title: "验收任务" },
  })).data.page;
  await api("PUT", `/api/rows/${row.id}/values`, {
    token, body: { values: { [statusProp.id]: doneOption.id } },
  });
  const logs = await waitFor("自动化执行日志", async () => {
    const r = await api("GET", `/api/workspaces/${wsId}/automation-logs?limit=10`, { token });
    return r.data.logs?.length ? r.data.logs : null;
  });
  check("规则触发执行日志成功",
    logs[0].status === "success", JSON.stringify(logs[0]));
  const comments = await waitFor("自动化评论", async () => {
    const r = await api("GET", `/api/pages/${row.id}/comments`, { token });
    const all = (r.data.threads ?? []).flatMap((t) => t.comments);
    return all.some((c) => c.body.includes("任务完成了")) ? all : null;
  });
  check("规则触发追加评论", comments.length >= 1);
  const autoHook = await waitFor("automation.triggered 送达",
    () => gotEvent("automation.triggered")[0]);
  check("规则 webhook 动作派发且签名有效", verifySig(autoHook, secret));

  await page2.click("[data-testid='automation-refresh']");
  await page2.waitForFunction(
    () => document.querySelector("[data-testid='automation-logs']")
      ?.textContent?.includes("成功"),
    { timeout: 10000 },
  );
  check("执行日志 UI 列表", true);
  await page2.waitForTimeout(500);
  await page2.screenshot({ path: path.join(shots, "36-automation.png") });

  /* 启停与删除 */
  await page2.click("[data-testid='webhook-row'] .switch");
  await page2.waitForFunction(
    () => document.querySelector("[data-testid='webhook-row']")
      ?.textContent?.includes("已停用"),
    { timeout: 10000 },
  );
  check("Webhook 启停切换", true);
  await page2.click("[data-testid='rule-row'] [aria-label='删除规则']");
  await page2.waitForFunction(
    () => !document.querySelector("[data-testid='rule-row']"),
    { timeout: 10000 },
  );
  check("自动化规则删除", true);
  await closeSettings2();
  await ctx2.close();
} catch (e) {
  console.error("ERROR", e);
  check("脚本执行", false, String(e?.message ?? e));
} finally {
  await browser?.close();
  receiver.close();
  for (const proc of [server, mock, preview]) {
    try { process.kill(-proc.pid, "SIGTERM"); } catch {}
  }
  rmSync(dataDir, { recursive: true, force: true });
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
