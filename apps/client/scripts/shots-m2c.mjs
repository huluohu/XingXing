// M2c 截图：分享浮层（25）+ 公开分享页（26）。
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
const PORT = 33214;
const BASE = `http://127.0.0.1:${PORT}`;
const dataDir = mkdtempSync(path.join(tmpdir(), "migu-m2c-shot-"));
const server = spawn("node", ["apps/server/dist/index.js"], {
  cwd: root,
  env: {
    ...process.env, PORT: String(PORT), HOST: "127.0.0.1",
    PGLITE_DATA_DIR: path.join(dataDir, "pglite"),
    ATTACHMENT_DIR: path.join(dataDir, "attachments"),
    ALLOW_REGISTRATION: "true", LOG_LEVEL: "silent",
  },
  stdio: ["ignore", "pipe", "pipe"],
});
let log = "";
server.stdout.on("data", (d) => (log += d));
server.stderr.on("data", (d) => (log += d));
async function api(method, p, token, body) {
  const r = await fetch(BASE + p, {
    method,
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: r.status, data: await r.json().catch(() => ({})) };
}
const block = (id, type, text, props = {}) => ({
  id, type, props, content: [{ type: "text", text, styles: {} }], children: [],
});
try {
  for (let i = 0; i < 80; i++) {
    try { if ((await fetch(`${BASE}/api/health`)).ok) break; } catch {}
    await new Promise((r) => setTimeout(r, 500));
  }
  const reg = await api("POST", "/api/auth/register", null, {
    email: "owner@test.dev", password: "password123", name: "诺多",
  });
  const token = reg.data.tokens.accessToken;
  const ws = reg.data.user.workspaceId;
  await api("POST", "/api/auth/register", null, { email: "mate@test.dev", password: "password123", name: "伙伴" });
  await api("POST", `/api/workspaces/${ws}/members`, token, { email: "mate@test.dev", role: "member" });
  const page = (await api("POST", `/api/workspaces/${ws}/pages`, token, { title: "产品思考" })).data.page;
  await api("PUT", `/api/pages/${page.id}/doc`, token, {
    content: [
      block("b1", "heading", "为什么做迷谷", { level: 1 }),
      block("b2", "paragraph", "本地优先、数据主权、中文体验——单机完整，联机是同一工作区的另一种状态。"),
      block("b3", "quote", "佩之不迷，存得下，找得回。"),
      block("b4", "checkListItem", "页面级权限与公开分享", { checked: true }),
      block("b5", "checkListItem", "邀请与 API Key", { checked: false }),
    ],
  });
  const priv = (await api("POST", `/api/workspaces/${ws}/pages`, token, { title: "我的私密日记" })).data.page;
  await api("PUT", `/api/pages/${priv.id}/permissions`, token, { visibility: "private", grants: [] });
  const share = await api("PUT", `/api/pages/${page.id}/share`, token, { enabled: true });

  const browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const pg = await ctx.newPage();
  await pg.goto(BASE);
  await pg.evaluate((session) => {
    localStorage.setItem("migu-server-session", JSON.stringify(session));
  }, {
    baseUrl: BASE, email: "owner@test.dev",
    accessToken: token, refreshToken: reg.data.tokens.refreshToken, workspaceId: ws,
  });
  await pg.reload();
  await pg.getByText("产品思考").first().click();
  await pg.waitForTimeout(1200);
  await pg.getByRole("button", { name: "分享", exact: true }).click();
  await pg.waitForTimeout(900);
  // 打开公开链接开关展示链接行（已开启则直接有）
  const sw = pg.getByRole("switch", { name: "公开链接开关" });
  if ((await sw.getAttribute("aria-checked")) !== "true") await sw.click();
  await pg.waitForTimeout(600);
  await pg.screenshot({ path: path.join(shots, "25-share-panel.png") });
  console.log("25 saved");

  const pub = await ctx.newPage();
  await pub.goto(BASE + share.data.path);
  await pub.waitForTimeout(600);
  await pub.screenshot({ path: path.join(shots, "26-public-page.png") });
  console.log("26 saved");
  await browser.close();
} finally {
  server.kill();
  rmSync(dataDir, { recursive: true, force: true });
}
