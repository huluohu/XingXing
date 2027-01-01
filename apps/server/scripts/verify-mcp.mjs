// AI 集成阶段 B 验收：远程 MCP（/mcp Streamable HTTP）+ 本地 stdio MCP
// + 设置页集成/MCP 截图 + 技能页入口。
// 用法：先 npm run build && npm run build:server，再 node 本脚本。
// 本地 stdio：本机无 webkit 运行时、桌面主二进制跑不起来，故用同源模块
// （store_core/markdown/mcp.rs 原文件 #[path] 引入）组一个 harness 二进制
// 实测同一套代码；全包 cargo check 另行验证 GUI 入口接线。
import { createRequire } from "node:module";
import { spawn, spawnSync } from "node:child_process";
import http from "node:http";
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(
  process.env.PLAYWRIGHT_ANCHOR || "/home/hatch/workspace/verify-lab/anchor.js",
);
const { chromium } = require("playwright");

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const shots = path.join(root, "docs/m0-screenshots");
const PORT = 33212;
const BASE = `http://127.0.0.1:${PORT}`;
const dataDir = mkdtempSync(path.join(tmpdir(), "xx-mcp-"));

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
    ALLOW_PRIVATE_WEBHOOKS: "1",
    WEBHOOK_RETRY_DELAYS_MS: "10,10",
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

let rpcId = 0;
async function mcp(key, method, params, { notification = false } = {}) {
  const r = await fetch(`${BASE}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(key ? { authorization: `Bearer ${key}` } : {}),
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      ...(notification ? {} : { id: ++rpcId }),
      method,
      ...(params !== undefined ? { params } : {}),
    }),
  });
  const data = await r.json().catch(() => null);
  return { status: r.status, data };
}
const toolText = (r) => r.data?.result?.content?.[0]?.text ?? "";
const toolErr = (r) => r.data?.result?.isError === true;
const toolStructured = (r) => r.data?.result?.structuredContent ?? {};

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

  /* ---------- 远程 MCP ---------- */
  const reg1 = await api("POST", "/api/auth/register", {
    body: { email: "mcp-owner@test.dev", password: "password-1", name: "主人" },
  });
  const t1 = reg1.data.tokens.accessToken;
  const wsId = reg1.data.user.workspaceId;
  const reg2 = await api("POST", "/api/auth/register", {
    body: { email: "mcp-other@test.dev", password: "password-2", name: "同事" },
  });
  const t2 = reg2.data.tokens.accessToken;
  const ws2Id = reg2.data.user.workspaceId;
  // 同事加入主人工作区（member），用于私有页不可见测试
  await api("POST", `/api/workspaces/${wsId}/members`, {
    token: t1,
    body: { email: "mcp-other@test.dev", role: "member" },
  });

  // 种子页 + 私有页 + 数据库（含一行、状态=进行中）
  const seed = await api("POST", `/api/workspaces/${wsId}/pages`, {
    token: t1,
    body: { title: "产品路线图" },
  });
  const seedId = seed.data.page.id;
  await api("PUT", `/api/pages/${seedId}/doc`, {
    token: t1,
    body: { content: [para("狌狌的季度规划与里程碑都在这里。")] },
  });
  const priv = await api("POST", `/api/workspaces/${wsId}/pages`, {
    token: t1,
    body: { title: "私人备忘" },
  });
  const privId = priv.data.page.id;
  await api("PUT", `/api/pages/${privId}/doc`, {
    token: t1,
    body: { content: [para("绝密暗号紫苏叶，只给自己看。")] },
  });
  await api("PUT", `/api/pages/${privId}/permissions`, {
    token: t1,
    body: { visibility: "private", grants: [] },
  });
  const dbPage = await api("POST", `/api/workspaces/${wsId}/pages`, {
    token: t1,
    body: { title: "任务库", kind: "database" },
  });
  const dbId = dbPage.data.page.id;
  const dbData = await api("GET", `/api/pages/${dbId}/database`, { token: t1 });
  const statusProp = dbData.data.database.def.properties.find((p) => p.name === "状态");
  const doingOpt = statusProp.options.find((o) => o.name === "进行中");
  const row = await api("POST", `/api/pages/${dbId}/rows`, {
    token: t1,
    body: { title: "写 MCP" },
  });
  await api("PUT", `/api/rows/${row.data.page.id}/values`, {
    token: t1,
    body: { values: { [statusProp.id]: doingOpt.id } },
  });

  const mkKey = async (token, scope, workspaceId) =>
    (
      await api("POST", "/api/api-keys", {
        token,
        body: { name: `mcp-${scope}`, scope, ...(workspaceId ? { workspaceId } : {}) },
      })
    ).data.secret;
  const writeKey = await mkKey(t1, "write", wsId);
  const readKey = await mkKey(t1, "read", wsId);
  const otherKey = await mkKey(t2, "write", wsId);

  const noAuth = await mcp(null, "tools/list");
  check("远程无 Key 拒绝 401", noAuth.status === 401, `status=${noAuth.status}`);
  const sessionAsKey = await mcp(t1, "tools/list");
  check("远程会话 token 不能当 Key", sessionAsKey.status === 401);

  const init = await mcp(writeKey, "initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "verify", version: "0" },
  });
  check(
    "远程 initialize 版本协商（回客户端受支持版）",
    init.data?.result?.protocolVersion === "2025-06-18" &&
      init.data?.result?.serverInfo?.name === "xingxing",
    init.data?.result?.protocolVersion,
  );
  const initUnknown = await mcp(writeKey, "initialize", {
    protocolVersion: "1999-01-01",
    capabilities: {},
    clientInfo: { name: "verify", version: "0" },
  });
  check(
    "远程 initialize 未知版本回最新握手版",
    initUnknown.data?.result?.protocolVersion === "2025-11-25",
  );
  const notif = await mcp(writeKey, "notifications/initialized", undefined, {
    notification: true,
  });
  check("远程通知回 202", notif.status === 202, `status=${notif.status}`);

  const list = await mcp(writeKey, "tools/list");
  const toolNames = (list.data?.result?.tools ?? []).map((t) => t.name).sort();
  check(
    "远程 tools/list 十工具",
    JSON.stringify(toolNames) ===
      JSON.stringify(
        [
          "append_blocks",
          "create_database_row",
          "create_page",
          "get_backlinks",
          "get_page",
          "list_pages",
          "query_database",
          "search_pages",
          "update_block",
          "update_page",
        ].sort(),
      ),
    toolNames.join(","),
  );

  const search = await mcp(writeKey, "tools/call", {
    name: "search_pages",
    arguments: { query: "季度规划" },
  });
  check(
    "远程 search_pages 命中种子页",
    toolStructured(search).results?.some((r) => r.pageId === seedId),
    toolText(search).slice(0, 60),
  );

  const created = await mcp(writeKey, "tools/call", {
    name: "create_page",
    arguments: {
      markdown:
        "# MCP 建的页\n\n这页由外部 Agent 创建，引用 [[产品路线图]]。\n\n- 要点一\n- 要点二",
    },
  });
  const createdId = toolStructured(created).page?.id;
  check("远程 create_page（H1 作标题）", Boolean(createdId) && !toolErr(created), toolText(created));

  const got = await mcp(writeKey, "tools/call", {
    name: "get_page",
    arguments: { pageId: createdId },
  });
  check(
    "远程 get_page Markdown + 双链呈现",
    toolText(got).startsWith("# MCP 建的页") && toolText(got).includes("[[产品路线图]]"),
  );

  const backlinks = await mcp(writeKey, "tools/call", {
    name: "get_backlinks",
    arguments: { pageId: seedId },
  });
  check(
    "远程 get_backlinks 含新建页",
    toolStructured(backlinks).backlinks?.some((b) => b.pageId === createdId),
  );

  const versionsBefore = (
    await api("GET", `/api/pages/${createdId}/versions`, { token: t1 })
  ).data.versions.length;
  check("远程 create 后版本快照存在", versionsBefore >= 1, `versions=${versionsBefore}`);

  const appended = await mcp(writeKey, "tools/call", {
    name: "update_page",
    arguments: { pageId: createdId, mode: "append", markdown: "追加一段：紫苏叶暗号测试。" },
  });
  const gotAfterAppend = await mcp(writeKey, "tools/call", {
    name: "get_page",
    arguments: { pageId: createdId },
  });
  check(
    "远程 update_page append 生效",
    !toolErr(appended) && toolText(gotAfterAppend).includes("追加一段"),
  );
  const versionsAfterAppend = (
    await api("GET", `/api/pages/${createdId}/versions`, { token: t1 })
  ).data.versions.length;
  check(
    "远程 update 后改前版快照入版本历史",
    versionsAfterAppend > versionsBefore,
    `${versionsBefore} -> ${versionsAfterAppend}`,
  );

  const replaced = await mcp(writeKey, "tools/call", {
    name: "update_page",
    arguments: {
      pageId: createdId,
      mode: "replace",
      markdown: "整页替换后的内容，旧要点不再保留。",
      title: "MCP 改过的页",
    },
  });
  const gotAfterReplace = await mcp(writeKey, "tools/call", {
    name: "get_page",
    arguments: { pageId: createdId },
  });
  check(
    "远程 update_page replace + 改名",
    !toolErr(replaced) &&
      toolText(gotAfterReplace).startsWith("# MCP 改过的页") &&
      toolText(gotAfterReplace).includes("整页替换") &&
      !toolText(gotAfterReplace).includes("要点一"),
  );

  const readWrite = await mcp(readKey, "tools/call", {
    name: "create_page",
    arguments: { title: "只读 Key 不该建成" },
  });
  check("远程只读 Key 写拒绝", toolErr(readWrite), toolText(readWrite));
  const readSearch = await mcp(readKey, "tools/call", {
    name: "search_pages",
    arguments: { query: "路线图" },
  });
  check("远程只读 Key 可查", !toolErr(readSearch));

  const crossWs = await mcp(writeKey, "tools/call", {
    name: "search_pages",
    arguments: { query: "x", workspaceId: ws2Id },
  });
  check("远程越权工作区拒绝（Key 限定）", toolErr(crossWs), toolText(crossWs));

  const listPages = await mcp(writeKey, "tools/call", {
    name: "list_pages",
    arguments: {},
  });
  check(
    "远程 list_pages 含种子/数据库/新建页",
    [seedId, dbId, createdId].every((id) =>
      toolStructured(listPages).pages?.some((p) => p.id === id),
    ),
  );

  const queryDb = await mcp(writeKey, "tools/call", {
    name: "query_database",
    arguments: { name: "任务库" },
  });
  const dbRows = toolStructured(queryDb).rows ?? [];
  check(
    "远程 query_database 按名称查行+选项解析",
    dbRows.length === 1 && dbRows[0].title === "写 MCP" && dbRows[0].values["状态"] === "进行中",
    JSON.stringify(dbRows),
  );


  /* 文档销账批：append_blocks / update_block / create_database_row */
  const appendedBlocks = await mcp(writeKey, "tools/call", {
    name: "append_blocks",
    arguments: { pageId: createdId, markdown: "append_blocks 追加的段落。" },
  });
  check(
    "远程 append_blocks 追加生效",
    !toolErr(appendedBlocks) && toolStructured(appendedBlocks).appended >= 1,
    toolText(appendedBlocks),
  );
  const gotBlocks = await mcp(writeKey, "tools/call", {
    name: "get_page",
    arguments: { pageId: createdId },
  });
  const targetBlock = (toolStructured(gotBlocks).blocks ?? []).find(
    (b) => JSON.stringify(b.content ?? "").includes("append_blocks"),
  );
  const updatedBlock = await mcp(writeKey, "tools/call", {
    name: "update_block",
    arguments: {
      pageId: createdId,
      blockId: targetBlock?.id,
      markdown: "update_block 改过的段落。",
    },
  });
  const gotAfterBlock = await mcp(writeKey, "tools/call", {
    name: "get_page",
    arguments: { pageId: createdId },
  });
  check(
    "远程 update_block 按 blockId 替换单块",
    Boolean(targetBlock?.id) &&
      !toolErr(updatedBlock) &&
      toolText(gotAfterBlock).includes("update_block 改过") &&
      !toolText(gotAfterBlock).includes("append_blocks 追加"),
    toolText(updatedBlock),
  );
  const badBlock = await mcp(writeKey, "tools/call", {
    name: "update_block",
    arguments: { pageId: createdId, blockId: "不存在的块", markdown: "x" },
  });
  check("远程 update_block 块不存在报错", toolErr(badBlock), toolText(badBlock));
  const readAppend = await mcp(readKey, "tools/call", {
    name: "append_blocks",
    arguments: { pageId: createdId, markdown: "只读不该追加" },
  });
  check("远程只读 Key append_blocks 拒绝", toolErr(readAppend), toolText(readAppend));

  const newRow = await mcp(writeKey, "tools/call", {
    name: "create_database_row",
    arguments: {
      name: "任务库",
      title: "补 MCP 三工具",
      values: { "状态": "进行中" },
      markdown: "行页正文：销账批。",
    },
  });
  const queryDb2 = await mcp(writeKey, "tools/call", {
    name: "query_database",
    arguments: { name: "任务库" },
  });
  const dbRows2 = toolStructured(queryDb2).rows ?? [];
  check(
    "远程 create_database_row 建行+选项名落值",
    !toolErr(newRow) &&
      dbRows2.some((r) => r.title === "补 MCP 三工具" && r.values["状态"] === "进行中"),
    toolText(newRow) + " / " + JSON.stringify(dbRows2),
  );
  const badRow = await mcp(writeKey, "tools/call", {
    name: "create_database_row",
    arguments: { name: "任务库", title: "坏行", values: { "不存在的属性": 1 } },
  });
  check("远程 create_database_row 未知属性报错", toolErr(badRow), toolText(badRow));

  /* MCP 审计日志：管理员可见，非管理员拒绝 */
  const audit = await api("GET", "/api/admin/mcp-audit?limit=100", { token: t1 });
  const auditTools = (audit.data.entries ?? []).map((e) => e.tool);
  check(
    "MCP 审计日志记录调用者/工具/结果",
    audit.status === 200 &&
      ["append_blocks", "update_block", "create_database_row"].every((t) =>
        auditTools.includes(t),
      ) &&
      (audit.data.entries ?? []).some(
        (e) => e.tool === "update_block" && e.status === "error" && e.userEmail === "mcp-owner@test.dev",
      ) &&
      (audit.data.entries ?? []).every((e) => e.createdAt > 0),
    JSON.stringify(auditTools.slice(0, 12)),
  );
  const auditForbidden = await api("GET", "/api/admin/mcp-audit", { token: t2 });
  check("MCP 审计日志非管理员拒绝", auditForbidden.status === 403, `status=${auditForbidden.status}`);

  /* OpenAPI 文档公开可达且覆盖主要 REST */
  const openapiRes = await fetch(`${BASE}/api/openapi.json`);
  const openapi = await openapiRes.json().catch(() => ({}));
  const openapiPaths = Object.keys(openapi.paths ?? {});
  check(
    "OpenAPI /api/openapi.json 可达且覆盖主要 REST",
    openapiRes.status === 200 &&
      String(openapi.openapi).startsWith("3.") &&
      ["/api/workspaces/{id}/pages", "/api/pages/{id}/doc", "/api/workspaces/{id}/search",
       "/api/pages/{id}/rows", "/api/api-keys", "/api/workspaces/{id}/webhooks",
       "/api/admin/mcp-audit"].every((path) => openapiPaths.includes(path)),
    `${openapiRes.status} paths=${openapiPaths.length}`,
  );

  /* Webhook share.viewed：分享页被打开才派发 */
  const received = [];
  const receiver = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", () => {
      received.push({ event: req.headers["x-xingxing-event"], body: JSON.parse(raw || "{}") });
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
    });
  });
  await new Promise((r) => receiver.listen(0, "127.0.0.1", r));
  const receiverPort = receiver.address().port;
  const hook = await api("POST", `/api/workspaces/${wsId}/webhooks`, {
    token: t1,
    body: { url: `http://127.0.0.1:${receiverPort}/hook`, events: ["share.viewed"] },
  });
  check("Webhook 可订阅 share.viewed", hook.status === 201, JSON.stringify(hook.data).slice(0, 120));
  const share = await api("PUT", `/api/pages/${seedId}/share`, {
    token: t1,
    body: { enabled: true },
  });
  const sharePath = share.data.path;
  const shareRes = await fetch(`${BASE}${sharePath}`);
  const shareHtml = await shareRes.text();
  for (let i = 0; i < 20 && received.length === 0; i++) {
    await new Promise((r) => setTimeout(r, 250));
  }
  check(
    "Webhook share.viewed 分享访问派发",
    shareRes.status === 200 &&
      shareHtml.includes("产品路线图") &&
      received.some(
        (r) => r.event === "share.viewed" && r.body.data?.pageId === seedId,
      ),
    JSON.stringify(received).slice(0, 200),
  );
  receiver.close();

  // 私有页：同事（member）Key 搜不到、读不到；主人 Key 能读
  const otherSearch = await mcp(otherKey, "tools/call", {
    name: "search_pages",
    arguments: { query: "紫苏叶" },
  });
  const otherGet = await mcp(otherKey, "tools/call", {
    name: "get_page",
    arguments: { pageId: privId },
  });
  check(
    "远程私有页对无权 Key 不可见",
    !(toolStructured(otherSearch).results ?? []).some((r) => r.pageId === privId) &&
      toolErr(otherGet),
  );
  const ownerGet = await mcp(writeKey, "tools/call", {
    name: "get_page",
    arguments: { pageId: privId },
  });
  check("远程私有页主人 Key 可读", toolText(ownerGet).includes("私人备忘"));

  const skillPage = await mcp(writeKey, "tools/call", {
    name: "create_page",
    arguments: { title: "周报技能", kind: "skill", markdown: "触发场景：每周五。" },
  });
  check(
    "远程 create_page kind=skill",
    toolStructured(skillPage).page?.kind === "skill" && !toolErr(skillPage),
  );

  const get405 = await fetch(`${BASE}/mcp`, {
    headers: { authorization: `Bearer ${writeKey}` },
  });
  check("远程 GET /mcp 回 405（无 SSE）", get405.status === 405);

  /* ---------- 本地 stdio MCP（同源模块 harness） ---------- */
  const harnessDir = path.join(tmpdir(), "xingxing-mcp-harness");
  mkdirSync(path.join(harnessDir, "src"), { recursive: true });
  const srcDir = path.join(root, "apps/client/src-tauri/src");
  writeFileSync(
    path.join(harnessDir, "Cargo.toml"),
    `[package]\nname = "xingxing-mcp-harness"\nversion = "0.1.0"\nedition = "2021"\n\n[dependencies]\nrusqlite = { version = "=0.44.0", features = ["bundled"] }\nserde = { version = "=1.0.230", features = ["derive"] }\nserde_json = "=1.0.157"\nuuid = { version = "=1.30.0", features = ["v4"] }\nflate2 = { version = "=1.2.0", default-features = false, features = ["rust_backend"] }\n`,
  );
  writeFileSync(
    path.join(harnessDir, "src/main.rs"),
    `#[path = ${JSON.stringify(path.join(srcDir, "store_core.rs"))}]\nmod store_core;\n` +
      `#[path = ${JSON.stringify(path.join(srcDir, "markdown.rs"))}]\nmod markdown;\n` +
      `#[path = ${JSON.stringify(path.join(srcDir, "mcp.rs"))}]\nmod mcp;\n` +
      `fn main() { let args: Vec<String> = std::env::args().skip(1).collect(); std::process::exit(mcp::run_stdio(&args)); }\n`,
  );
  const cargoBin = existsSync(path.join(process.env.HOME, ".cargo/bin/cargo"))
    ? path.join(process.env.HOME, ".cargo/bin/cargo")
    : "cargo";
  // 先离线构建（本地 cargo 缓存命中、沙盒无外网也能跑）；
  // 缓存缺失时（如 CI runner）再联网拉 crates 重试。
  let build = spawnSync(cargoBin, ["build", "--offline"], {
    cwd: harnessDir,
    encoding: "utf8",
    timeout: 600000,
  });
  if (build.status !== 0) {
    build = spawnSync(cargoBin, ["build"], {
      cwd: harnessDir,
      encoding: "utf8",
      timeout: 600000,
    });
  }
  check(
    "本地 harness 构建（同源 mcp.rs）",
    build.status === 0,
    build.status === 0 ? "" : (build.stderr || "").slice(-500),
  );
  const harnessBin = path.join(harnessDir, "target/debug/xingxing-mcp-harness");
  const localDb = path.join(dataDir, "local.db");
  const local = spawn(harnessBin, ["--db", localDb], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  let localBuf = "";
  const waiters = [];
  local.stdout.on("data", (d) => {
    localBuf += d;
    let idx;
    while ((idx = localBuf.indexOf("\n")) >= 0) {
      const line = localBuf.slice(0, idx);
      localBuf = localBuf.slice(idx + 1);
      if (line.trim() && waiters.length) waiters.shift()(JSON.parse(line));
    }
  });
  let localErr = "";
  local.stderr.on("data", (d) => (localErr += d));
  let localId = 0;
  const localRpc = (method, params, notification = false) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`本地 MCP 超时 ${method}\n${localErr}`)),
        15000,
      );
      if (!notification) {
        waiters.push((v) => {
          clearTimeout(timer);
          resolve(v);
        });
      } else {
        clearTimeout(timer);
        resolve(null);
      }
      local.stdin.write(
        JSON.stringify({
          jsonrpc: "2.0",
          ...(notification ? {} : { id: ++localId }),
          method,
          ...(params !== undefined ? { params } : {}),
        }) + "\n",
      );
    });

  const localInit = await localRpc("initialize", {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "verify", version: "0" },
  });
  check(
    "本地 initialize 版本协商",
    localInit.result?.protocolVersion === "2025-03-26",
    localInit.result?.protocolVersion,
  );
  await localRpc("notifications/initialized", undefined, true);
  const localList = await localRpc("tools/list");
  check(
    "本地 tools/list 十工具（含 query_database）",
    (localList.result?.tools ?? []).length === 10 &&
      (localList.result?.tools ?? []).some((t) => t.name === "query_database"),
    (localList.result?.tools ?? []).map((t) => t.name).join(","),
  );
  const localCreate = await localRpc("tools/call", {
    name: "create_page",
    arguments: {
      markdown: "# 本地页\n\n空库建页，关键词蓝莓派。引用 [[本地页]] 自链测试。",
    },
  });
  const localPageId = localCreate.result?.structuredContent?.page?.id;
  check("本地空库 create_page", Boolean(localPageId), JSON.stringify(localCreate.result?.content));
  const localSearch = await localRpc("tools/call", {
    name: "search_pages",
    arguments: { query: "蓝莓派" },
  });
  check(
    "本地 search_pages 命中新建页",
    (localSearch.result?.structuredContent?.results ?? []).some(
      (r) => r.pageId === localPageId,
    ),
    JSON.stringify(localSearch.result?.structuredContent),
  );
  const localGet = await localRpc("tools/call", {
    name: "get_page",
    arguments: { pageId: localPageId },
  });
  check(
    "本地 get_page Markdown",
    (localGet.result?.content?.[0]?.text ?? "").includes("# 本地页"),
  );
  const localAppend = await localRpc("tools/call", {
    name: "update_page",
    arguments: { pageId: localPageId, mode: "append", markdown: "追加：覆盆子也好吃。" },
  });
  const localSearch2 = await localRpc("tools/call", {
    name: "search_pages",
    arguments: { query: "覆盆子" },
  });
  check(
    "本地 update append 后可搜",
    localAppend.result?.isError === false &&
      (localSearch2.result?.structuredContent?.results ?? []).some(
        (r) => r.pageId === localPageId,
      ),
  );

  const localAppendBlocks = await localRpc("tools/call", {
    name: "append_blocks",
    arguments: { pageId: localPageId, markdown: "本地 append_blocks 段落。" },
  });
  const localGotBlocks = await localRpc("tools/call", {
    name: "get_page",
    arguments: { pageId: localPageId },
  });
  const localTarget = (localGotBlocks.result?.structuredContent?.blocks ?? []).find(
    (b) => JSON.stringify(b.content ?? "").includes("本地 append_blocks"),
  );
  const localUpdateBlock = await localRpc("tools/call", {
    name: "update_block",
    arguments: {
      pageId: localPageId,
      blockId: localTarget?.id,
      markdown: "本地 update_block 改过的段落。",
    },
  });
  const localGotAfter = await localRpc("tools/call", {
    name: "get_page",
    arguments: { pageId: localPageId },
  });
  check(
    "本地 append_blocks + update_block",
    localAppendBlocks.result?.isError === false &&
      Boolean(localTarget?.id) &&
      localUpdateBlock.result?.isError === false &&
      (localGotAfter.result?.content?.[0]?.text ?? "").includes("本地 update_block 改过"),
    JSON.stringify(localUpdateBlock.result?.content),
  );
  const localDbPage = await localRpc("tools/call", {
    name: "create_page",
    arguments: { title: "本地任务库", kind: "database" },
  });
  const localDbId = localDbPage.result?.structuredContent?.page?.id;
  const localRow = await localRpc("tools/call", {
    name: "create_database_row",
    arguments: { name: "本地任务库", title: "本地行", values: { "状态": "进行中" } },
  });
  const localQueryDb = await localRpc("tools/call", {
    name: "query_database",
    arguments: { databaseId: localDbId },
  });
  const localRows = localQueryDb.result?.structuredContent?.rows ?? [];
  check(
    "本地 create_database_row + query_database 查回",
    Boolean(localDbId) &&
      localRow.result?.isError === false &&
      localRows.some((r) => r.title === "本地行" && r.values["状态"] === "进行中"),
    JSON.stringify(localRows),
  );
  local.stdin.end();
  await new Promise((r) => local.on("close", r));
  const snapCount = spawnSync(
    "python3",
    [
      "-c",
      `import sqlite3,sys; print(sqlite3.connect(sys.argv[1]).execute("SELECT COUNT(*) FROM page_versions WHERE page_id=?", (sys.argv[2],)).fetchone()[0])`,
      localDb,
      localPageId,
    ],
    { encoding: "utf8" },
  );
  check(
    "本地写后版本快照存在（初始+改前 ≥2）",
    Number(snapCount.stdout.trim()) >= 2,
    `versions=${snapCount.stdout.trim()}`,
  );

  /* ---------- 设置页截图 + 技能页入口 ---------- */
  browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => console.log("PAGEERROR", e.message));
  await page.goto(BASE, { waitUntil: "networkidle" });
  await page.waitForSelector(".empty-state img");
  await page.click("[data-testid='nav-foot-more']");
  await page.click(".foot-more-menu button:has-text('连接 / 绑定服务端')");
  await page.waitForSelector(".connect-modal");
  await page.click("text=没有账号？注册");
  await page.fill("[aria-label='邮箱']", "mcp-ui@test.dev");
  await page.fill("[aria-label='密码']", "password-ui");
  await page.getByRole("button", { name: "注册", exact: true }).click();
  await page.waitForSelector(".connect-ws-row");
  await page.click(".connect-ws-row .ghost-btn");
  await page.waitForSelector(".empty-state img", { timeout: 15000 });

  await page.click("[data-testid='nav-new-menu']");
  await page.click(".new-menu button:has-text('新建技能页')");
  await page.waitForFunction(
    () => document.body.innerText.includes("触发场景"),
    { timeout: 15000 },
  );
  check("侧栏新建技能页 + SKILL.md 骨架预填", true);

  await page.getByRole("button", { name: "设置", exact: true }).click();
  await page.waitForSelector("[data-testid='settings-tab-integration']");
  await page.click("[data-testid='settings-tab-integration']");
  await page.waitForSelector("[data-testid='mcp-pane']");
  const mcpUrl = await page.inputValue("[aria-label='远程 MCP 地址']");
  check("设置集成/MCP 远程地址展示", mcpUrl === `${BASE}/mcp`, mcpUrl);
  await page.screenshot({ path: path.join(shots, "30-mcp-settings.png") });
  check("截图 30-mcp-settings.png", existsSync(path.join(shots, "30-mcp-settings.png")));
} catch (e) {
  check("脚本异常", false, e.stack || String(e));
} finally {
  if (browser) await browser.close().catch(() => {});
  server.kill();
  rmSync(dataDir, { recursive: true, force: true });
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} PASS`);
  process.exit(failed.length ? 1 : 0);
}
