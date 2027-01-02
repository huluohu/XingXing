// M2b 实时同步+绑定/解绑实测：
// 双浏览器上下文——本地建页绑定上行、另一端可见、实时改字、离线合并、
// 元数据广播、解绑本地继续编辑且服务端不删；API/WS 鉴权越权拒绝；附件鉴权。
// 用法：先 npm run build && npm run build:server，再 node 本脚本。
import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// ws 是 server 的依赖：以 apps/server/package.json 为锚解析（向上找
// node_modules），不再依赖 verify-lab 里恰好装了 ws。
const serverRequire = createRequire(
  new URL("../../server/package.json", import.meta.url),
);
const WebSocket = serverRequire("ws");
// playwright 非仓内依赖：先试本地解析，再试 PLAYWRIGHT_ANCHOR / verify-lab。
let chromium;
try {
  ({ chromium } = createRequire(import.meta.url)("playwright"));
} catch {
  const anchor =
    process.env.PLAYWRIGHT_ANCHOR || "/home/hatch/workspace/verify-lab/anchor.js";
  try {
    ({ chromium } = createRequire(anchor)("playwright"));
  } catch {
    throw new Error(
      "找不到 playwright：请在仓内安装或设置 PLAYWRIGHT_ANCHOR 指向装有 playwright 的 anchor 文件",
    );
  }
}
globalThis.WebSocket = WebSocket;
const Y = await import("yjs");
const { HocuspocusProvider } = await import("@hocuspocus/provider");

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const shots = path.join(root, "docs/m0-screenshots");
const PORT = 33212;
const BASE = `http://127.0.0.1:${PORT}`;
const dataDir = mkdtempSync(path.join(tmpdir(), "migu-m2b-"));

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

async function api(method, p, token, body, raw) {
  const r = await fetch(BASE + p, {
    method,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(raw ? { "content-type": raw.type } : body ? { "content-type": "application/json" } : {}),
    },
    body: raw ? raw.bytes : body ? JSON.stringify(body) : undefined,
  });
  const data = await r.json().catch(() => ({}));
  return { status: r.status, data };
}

/** 裸 WS 连 /events，返回是否被接受（hello 帧）。 */
function eventsProbe(token, workspaceId) {
  return new Promise((resolve) => {
    const ws = new WebSocket(
      `ws://127.0.0.1:${PORT}/events?workspaceId=${workspaceId}&token=${token}&clientId=probe`,
    );
    const timer = setTimeout(() => { ws.terminate(); resolve(false); }, 4000);
    ws.on("message", () => { clearTimeout(timer); ws.close(); resolve(true); });
    ws.on("error", () => { clearTimeout(timer); resolve(false); });
    ws.on("unexpected-response", () => { clearTimeout(timer); resolve(false); });
  });
}

let browser;
try {
  await waitHealth();

  /* ---------- API/WS 鉴权与附件 ---------- */
  const regA = await api("POST", "/api/auth/register", null, {
    email: "a@m2b.dev", password: "password-a1",
  });
  const regB = await api("POST", "/api/auth/register", null, {
    email: "b@m2b.dev", password: "password-b1",
  });
  const tokA = regA.data.tokens.accessToken;
  const tokB = regB.data.tokens.accessToken;
  const wsA = (await api("GET", "/api/workspaces", tokA)).data.workspaces[0];

  const forbidden = await api("GET", `/api/workspaces/${wsA.id}/pages`, tokB);
  check("非成员 REST 越权拒绝", forbidden.status === 403, `status=${forbidden.status}`);
  check("非成员事件 WS 拒绝", !(await eventsProbe(tokB, wsA.id)));
  check("成员事件 WS 接受", await eventsProbe(tokA, wsA.id));

  // 附件：上传/签名下载/无签名拒绝/成员 Bearer 下载
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=",
    "base64",
  );
  const up = await api("POST", `/api/workspaces/${wsA.id}/attachments`, tokA, null, {
    type: "image/png", bytes: png,
  });
  const att = up.data.attachment;
  check("附件上传", up.status === 201 && !!att?.url, `status=${up.status}`);
  const signed = await fetch(BASE + att.url);
  check("附件签名 URL 下载", signed.status === 200);
  const unsigned = await fetch(`${BASE}/api/attachments/${att.id}`);
  check("附件无签名无登录拒绝", unsigned.status === 401, `status=${unsigned.status}`);
  const outsider = await api("GET", `/api/attachments/${att.id}`, tokB);
  check("附件非成员 Bearer 拒绝", outsider.status === 403, `status=${outsider.status}`);

  /* ---------- Collab WS 鉴权：非成员拒绝、viewer 只读 ---------- */
  const probePage = (
    await api("POST", `/api/workspaces/${wsA.id}/pages`, tokA, { title: "鉴权探针页" })
  ).data.page;
  const collabProbe = (token, mutate) =>
    new Promise((resolve) => {
      const doc = new Y.Doc();
      let settled = false;
      const done = (v) => {
        if (!settled) { settled = true; provider.destroy(); resolve(v); }
      };
      const provider = new HocuspocusProvider({
        url: `ws://127.0.0.1:${PORT}/collab`,
        name: `page:${probePage.id}`,
        document: doc,
        token,
        onAuthenticationFailed: () => done("auth-failed"),
        onSynced: () => {
          if (mutate) doc.getText("t").insert(0, mutate);
          setTimeout(() => done(doc.getText("t").toString()), 600);
        },
      });
      setTimeout(() => done("timeout"), 8000);
    });
  check("非成员 Collab WS 鉴权拒绝", (await collabProbe(tokB)) === "auth-failed");
  await api("POST", `/api/workspaces/${wsA.id}/members`, tokA, {
    email: "b@m2b.dev", role: "viewer",
  });
  await collabProbe(tokB, "viewer-不该落盘");
  await new Promise((r) => setTimeout(r, 2500));
  const afterViewer = await collabProbe(tokA);
  check("viewer 只读（改动不落盘）", afterViewer === "", JSON.stringify(afterViewer));

  /* ---------- 绑定冲突副本：同 id 内容不同不覆盖 ---------- */
  const conflict = await api("POST", `/api/workspaces/${wsA.id}/import`, tokA, {
    pages: [{
      meta: { ...probePage, title: "鉴权探针页" },
      content: [{ type: "paragraph", content: [{ type: "text", text: "冲突内容", styles: {} }] }],
      yjsState: null, database: null, versions: [],
    }],
    templates: [],
  });
  check(
    "同 id 冲突生成副本不覆盖",
    conflict.data.report?.conflicts?.length === 1,
    JSON.stringify(conflict.data.report),
  );
  const sameAgain = await api("POST", `/api/workspaces/${wsA.id}/import`, tokA, {
    pages: [{
      meta: { ...probePage, title: "鉴权探针页" },
      content: [], yjsState: null, database: null, versions: [],
    }],
    templates: [],
  });
  check("同 id 同内容跳过", sameAgain.data.report?.skipped === 1);

  /* ---------- 浏览器：本地建页 → 绑定上行 ---------- */
  browser = await chromium.launch();
  const ctx1 = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const p1 = await ctx1.newPage();
  p1.on("pageerror", (e) => console.log("PAGEERROR1", e.message));
  await p1.goto(BASE, { waitUntil: "networkidle" });
  await p1.waitForSelector(".empty-state img");
  await p1.click("text=新建第一页");
  await p1.waitForSelector(".page-title");
  await p1.fill(".page-title", "绑定测试页");
  await p1.keyboard.press("Enter");
  await p1.waitForTimeout(400);
  await p1.keyboard.type("这是本地先写的内容，绑定后应该上行。");
  await p1.waitForTimeout(1200);

  await p1.click("[data-testid='nav-foot-more']");
  await p1.click(".foot-more-menu button:has-text('连接 / 绑定服务端')");
  await p1.waitForSelector(".connect-modal");
  await p1.fill("[aria-label='邮箱']", "a@m2b.dev");
  await p1.fill("[aria-label='密码']", "password-a1");
  await p1.click(".connect-actions .primary-btn");
  await p1.waitForSelector(".connect-ws-row");
  await p1.click(".connect-ws-row .primary-btn"); // 绑定本地
  await p1.waitForFunction(
    () => document.body.innerText.includes("绑定完成"),
    { timeout: 20000 },
  );
  const reportText = await p1.textContent(".connect-modal");
  check("绑定上行报告", /上行 1 页/.test(reportText ?? ""), (reportText ?? "").slice(0, 80));
  await p1.click("text=进入同步工作区");
  await p1.waitForFunction(
    () => document.querySelector(".sync-bar")?.textContent?.includes("已同步"),
    { timeout: 20000 },
  );
  await p1.waitForSelector(".page-title");
  await p1.getByText("绑定测试页", { exact: true }).first().click();
  await p1.waitForFunction(
    () => document.querySelector(".page-title")?.value === "绑定测试页",
    { timeout: 15000 },
  );
  check("绑定后进入同步工作区", true);

  /* ---------- 第二上下文同账号打开，看到绑定上行的页 ---------- */
  const ctx2 = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const p2 = await ctx2.newPage();
  p2.on("pageerror", (e) => console.log("PAGEERROR2", e.message));
  await p2.goto(BASE, { waitUntil: "networkidle" });
  await p2.waitForSelector(".empty-state img");
  await p2.click("[data-testid='nav-foot-more']");
  await p2.click(".foot-more-menu button:has-text('连接 / 绑定服务端')");
  await p2.waitForSelector(".connect-modal");
  await p2.fill("[aria-label='邮箱']", "a@m2b.dev");
  await p2.fill("[aria-label='密码']", "password-a1");
  await p2.click(".connect-actions .primary-btn");
  await p2.waitForSelector(".connect-ws-row");
  await p2.click(".connect-ws-row .ghost-btn"); // 打开
  await p2.waitForSelector(".page-title", { timeout: 20000 });
  await p2.getByText("绑定测试页", { exact: true }).first().click();
  await p2.waitForFunction(
    () => document.querySelector(".page-title")?.value === "绑定测试页",
    { timeout: 15000 },
  );
  await p2.waitForFunction(
    () => document.body.innerText.includes("绑定后应该上行"),
    { timeout: 20000 },
  );
  check("另一端看到绑定上行的页与内容", true);

  /* ---------- 实时改字 + 在线成员/光标 ---------- */
  await p1.waitForTimeout(800);
  await p1.click("[data-testid='editor'] [contenteditable='true']");
  await p1.keyboard.press("End");
  await p1.keyboard.type("【A端实时】");
  await p2.waitForFunction(
    () => document.body.innerText.includes("A端实时"),
    { timeout: 15000 },
  );
  check("A 改字 B 实时看到", true);

  await p2.click("[data-testid='editor'] [contenteditable='true']");
  await p2.keyboard.press("End");
  await p2.keyboard.type("【B端实时】");
  await p1.waitForFunction(
    () => document.body.innerText.includes("B端实时"),
    { timeout: 15000 },
  );
  check("B 改字 A 实时看到", true);
  await p1.waitForTimeout(600);
  const presence = await p1.textContent(".presence").catch(() => null);
  check("在线成员头像显示", !!presence, presence ?? "none");
  await p1.screenshot({ path: path.join(shots, "23-collab-cursors.png") });
  const cursorLabel = await p1.evaluate(() => {
    const el = document.querySelector(".bn-collaboration-cursor__label");
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { text: el.textContent, w: r.width, h: r.height };
  });
  check("协作者光标名签显示", !!cursorLabel && cursorLabel.w > 0, JSON.stringify(cursorLabel));
  await p1.screenshot({
    path: path.join(shots, "24-bind-status.png"),
    clip: { x: 0, y: 520, width: 560, height: 380 },
  });

  /* ---------- 元数据广播：A 改标题，B 侧栏更新 ---------- */
  await p1.fill(".page-title", "绑定测试页·改名");
  await p2.waitForFunction(
    () => document.body.innerText.includes("绑定测试页·改名"),
    { timeout: 15000 },
  );
  check("元数据广播（改名）", true);

  /* ---------- 离线合并：A 离线改、B 在线改，重连无丢失 ---------- */
  await ctx1.setOffline(true);
  await p1.waitForTimeout(1500);
  await p1.click("[data-testid='editor'] [contenteditable='true']");
  await p1.keyboard.press("End");
  await p1.keyboard.type("【A离线写】");
  await p1.waitForTimeout(800);
  await p2.click("[data-testid='editor'] [contenteditable='true']");
  await p2.keyboard.press("End");
  await p2.keyboard.type("【B在线写】");
  await p2.waitForTimeout(800);
  await ctx1.setOffline(false);
  await p1.waitForFunction(
    () =>
      document.body.innerText.includes("A离线写") &&
      document.body.innerText.includes("B在线写"),
    { timeout: 30000 },
  );
  await p2.waitForFunction(
    () =>
      document.body.innerText.includes("A离线写") &&
      document.body.innerText.includes("B在线写"),
    { timeout: 30000 },
  );
  check("离线/在线并发重连合并无丢失", true);

  /* ---------- 解绑：本地继续编辑，服务端数据不删 ---------- */
  await p1.waitForTimeout(2000); // 等镜像/队列落定
  await p1.click("[data-testid='nav-foot-more']");
  await p1.click(".foot-more-menu button:has-text('已绑定服务端')");
  await p1.waitForSelector(".connect-modal");
  await p1.click("text=解绑（本地保留）");
  await p1.waitForFunction(
    () => document.querySelector(".sync-bar")?.textContent?.includes("本地工作区"),
    { timeout: 20000 },
  );
  await p1.waitForSelector(".page-title");
  await p1.getByText("绑定测试页·改名", { exact: true }).first().click();
  await p1.waitForTimeout(800);
  const localBody = await p1.evaluate(() => document.body.innerText);
  check(
    "解绑后本地数据完整",
    localBody.includes("A离线写") && localBody.includes("B在线写"),
  );
  await p1.click("[data-testid='editor'] [contenteditable='true']");
  await p1.keyboard.press("End");
  await p1.keyboard.type("【解绑后本地写】");
  await p1.waitForTimeout(1500);
  await p1.reload({ waitUntil: "networkidle" });
  await p1.waitForSelector(".page-title");
  await p1.getByText("绑定测试页·改名", { exact: true }).first().click();
  await p1.waitForFunction(
    () => document.body.innerText.includes("解绑后本地写"),
    { timeout: 15000 },
  );
  check("解绑后本地可继续编辑并持久", true);

  await p2.reload({ waitUntil: "networkidle" });
  await p2.waitForSelector(".page-title", { timeout: 20000 });
  await p2.getByText("绑定测试页·改名", { exact: true }).first().click();
  await p2.waitForFunction(
    () => document.body.innerText.includes("B在线写"),
    { timeout: 20000 },
  );
  const serverBody = await p2.evaluate(() => document.body.innerText);
  check(
    "服务端数据未删且不含解绑后本地改动",
    serverBody.includes("A离线写") && !serverBody.includes("解绑后本地写"),
  );
} catch (e) {
  check("测试流程异常", false, String(e?.message ?? e));
  console.log(serverLog.slice(-2000));
} finally {
  await browser?.close().catch(() => {});
  server.kill("SIGTERM");
  await new Promise((r) => setTimeout(r, 800));
  rmSync(dataDir, { recursive: true, force: true });
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} PASS`);
process.exit(failed.length ? 1 : 0);
