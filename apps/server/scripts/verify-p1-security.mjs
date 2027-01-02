// P1 服务端安全验收：Webhook SSRF / 回收站自动清理 / 注册安全默认 /
// CSP / 越权小漏（clientId 探标题、snapshot 跨工作区、auth-me sessionId）。
// 用法：先 npm run build && npm run build:server，再 node 本脚本。
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? " — " + detail : ""}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function startServer(port, dataDir, extraEnv) {
  const env = { ...process.env };
  delete env.ALLOW_REGISTRATION;
  delete env.ALLOW_PRIVATE_WEBHOOKS;
  delete env.TRASH_RETENTION_DAYS;
  const proc = spawn("node", ["apps/server/dist/index.js"], {
    cwd: root,
    env: {
      ...env,
      PORT: String(port),
      HOST: "127.0.0.1",
      PGLITE_DATA_DIR: path.join(dataDir, "pglite"),
      ATTACHMENT_DIR: path.join(dataDir, "attachments"),
      LOG_LEVEL: "silent",
      WEBHOOK_RETRY_DELAYS_MS: "50,50",
      ...extraEnv,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  proc.stdout.on("data", (d) => (log += d));
  proc.stderr.on("data", (d) => (log += d));
  return { proc, log: () => log, base: `http://127.0.0.1:${port}` };
}
async function waitHealth(srv) {
  for (let i = 0; i < 80; i++) {
    try {
      const r = await fetch(`${srv.base}/api/health`);
      if (r.ok) return;
    } catch {}
    await sleep(500);
  }
  throw new Error("server not up\n" + srv.log());
}
async function stopServer(srv) {
  srv.proc.kill("SIGTERM");
  await Promise.race([
    new Promise((r) => srv.proc.once("exit", r)),
    sleep(5000).then(() => srv.proc.kill("SIGKILL")),
  ]);
}
function apiOf(srv) {
  return async (method, p, { token, body, raw } = {}) => {
    const r = await fetch(srv.base + p, {
      method,
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(raw
          ? { "content-type": raw.type }
          : body
            ? { "content-type": "application/json" }
            : {}),
      },
      body: raw ? raw.bytes : body ? JSON.stringify(body) : undefined,
    });
    const text = await r.text();
    let data = {};
    try { data = JSON.parse(text); } catch {}
    return { status: r.status, data, text, headers: r.headers };
  };
}
const register = (api, email) =>
  api("POST", "/api/auth/register", {
    body: { email, password: "password-123", name: email.split("@")[0] },
  });

/* webhook 接收端（实例 B 用） */
const HOOK_PORT = 34581;
let hookHits = 0;
const receiver = createServer((req, res) => {
  let b = "";
  req.on("data", (d) => (b += d));
  req.on("end", () => {
    if (req.url === "/redir") {
      res.writeHead(302, { location: "/hook" });
      res.end();
      return;
    }
    hookHits++;
    res.writeHead(200, { "content-type": "application/json" });
    res.end("{}");
  });
});
await new Promise((r) => receiver.listen(HOOK_PORT, "127.0.0.1", r));

const dirA = mkdtempSync(path.join(tmpdir(), "migu-p1a-"));
const dirB = mkdtempSync(path.join(tmpdir(), "migu-p1b-"));
let srvA, srvB;
try {
  /* ---------- 实例 A：默认安全姿态（无 ALLOW_* 环境变量） ---------- */
  srvA = startServer(33231, dirA, {});
  await waitHealth(srvA);
  let api = apiOf(srvA);

  const regA = await register(api, "a@p1.dev");
  check("首用户可注册且为管理员", regA.status === 201 && regA.data.user.isAdmin === true, `status=${regA.status}`);
  const tokA = regA.data.tokens.accessToken;
  const regB0 = await register(api, "b@p1.dev");
  check("未显式开放时第二用户注册被拒 403", regB0.status === 403 && regB0.data.error?.code === "registration_closed", `status=${regB0.status}`);

  let r = await api("GET", "/api/admin/settings", { token: tokA });
  check("管理员设置默认关注册/回收站30天", r.data.registrationOpen === false && r.data.trashRetentionDays === 30, JSON.stringify(r.data));
  await api("PUT", "/api/admin/settings", { token: tokA, body: { registrationOpen: true } });
  const regB = await register(api, "b@p1.dev");
  check("管理员后台打开后可注册", regB.status === 201, `status=${regB.status}`);
  const tokB = regB.data.tokens.accessToken;
  await api("PUT", "/api/admin/settings", { token: tokA, body: { registrationOpen: false } });
  const regC = await register(api, "c@p1.dev");
  check("管理员后台关闭后注册再拒", regC.status === 403, `status=${regC.status}`);

  r = await api("GET", "/api/auth/me", { token: tokA });
  check("auth/me 不回 sessionId", r.status === 200 && !("sessionId" in r.data.user) && !r.text.includes("sessionId"), r.text.slice(0, 120));

  const wsA = (await api("GET", "/api/workspaces", { token: tokA })).data.workspaces[0];
  const wsB = (await api("GET", "/api/workspaces", { token: tokB })).data.workspaces[0];
  await api("POST", `/api/workspaces/${wsA.id}/members`, {
    token: tokA, body: { email: "b@p1.dev", role: "member" },
  });

  /* clientId 探标题 */
  r = await api("POST", `/api/workspaces/${wsA.id}/pages`, {
    token: tokA, body: { id: "probe-page-1", title: "秘密标题XYZ" },
  });
  check("建私有页（clientId）", r.status === 201, `status=${r.status}`);
  await api("PUT", "/api/pages/probe-page-1/permissions", {
    token: tokA, body: { visibility: "private", grants: [] },
  });
  r = await api("POST", `/api/workspaces/${wsA.id}/pages`, {
    token: tokB, body: { id: "probe-page-1", title: "x" },
  });
  check("同工作区无权 clientId 探页 404 不漏标题", r.status === 404 && !r.text.includes("秘密标题XYZ"), `status=${r.status}`);
  r = await api("POST", `/api/workspaces/${wsB.id}/pages`, {
    token: tokB, body: { id: "probe-page-1", title: "x" },
  });
  check("跨工作区 clientId 探页 404 不漏标题", r.status === 404 && !r.text.includes("秘密标题XYZ"), `status=${r.status}`);
  r = await api("POST", `/api/workspaces/${wsA.id}/pages`, {
    token: tokA, body: { id: "probe-page-1", title: "x" },
  });
  check("本人有权 clientId 幂等回页", r.status === 200 && r.data.page.title === "秘密标题XYZ", `status=${r.status}`);

  const dbA = (await api("POST", `/api/workspaces/${wsA.id}/pages`, {
    token: tokA, body: { title: "库A", kind: "database" },
  })).data.page;
  await api("POST", `/api/pages/${dbA.id}/rows`, {
    token: tokA, body: { id: "probe-row-1", title: "行秘密XYZ" },
  });
  const dbB = (await api("POST", `/api/workspaces/${wsB.id}/pages`, {
    token: tokB, body: { title: "库B", kind: "database" },
  })).data.page;
  r = await api("POST", `/api/pages/${dbB.id}/rows`, {
    token: tokB, body: { id: "probe-row-1", title: "x" },
  });
  check("跨库 clientId 探行 404 不漏标题", r.status === 404 && !r.text.includes("行秘密XYZ"), `status=${r.status}`);
  r = await api("POST", `/api/pages/${dbA.id}/rows`, {
    token: tokA, body: { id: "probe-row-1", title: "x" },
  });
  check("本库 clientId 幂等回行", r.status === 200 && r.data.page.title === "行秘密XYZ", `status=${r.status}`);

  /* snapshot 跨工作区 */
  const attA = (await api("POST", `/api/workspaces/${wsA.id}/attachments`, {
    token: tokA, raw: { type: "application/octet-stream", bytes: Buffer.from("<html><body>快照正文A</body></html>") },
  })).data.attachment;
  const attB = (await api("POST", `/api/workspaces/${wsB.id}/attachments`, {
    token: tokB, raw: { type: "application/octet-stream", bytes: Buffer.from("<html><body>快照正文B</body></html>") },
  })).data.attachment;
  const snapPage = (await api("POST", `/api/workspaces/${wsA.id}/pages`, {
    token: tokA, body: { title: "剪藏页" },
  })).data.page;
  r = await api("PATCH", `/api/pages/${snapPage.id}`, {
    token: tokA, body: { snapshotAttachmentId: attB.id },
  });
  check("挂他工作区快照附件被拒 404", r.status === 404, `status=${r.status}`);
  r = await api("PATCH", `/api/pages/${snapPage.id}`, {
    token: tokA, body: { snapshotAttachmentId: attA.id },
  });
  check("挂本工作区快照附件 ok", r.status === 200, `status=${r.status}`);
  r = await api("GET", `/api/pages/${snapPage.id}/snapshot`, { token: tokA });
  check("快照可读且带沙箱 CSP", r.status === 200 && r.text.includes("快照正文A") &&
    (r.headers.get("content-security-policy") ?? "").includes("sandbox"), `status=${r.status}`);

  /* Webhook SSRF（创建时） */
  for (const url of [
    "http://169.254.169.254/latest/meta-data/",
    "http://127.0.0.1:9/hook",
    "http://localhost:9/hook",
    "http://10.0.0.5/hook",
    "http://192.168.1.5/hook",
    "https://[::1]/hook",
    "http://metadata.google.internal/computeMetadata/v1/",
  ]) {
    r = await api("POST", `/api/workspaces/${wsA.id}/webhooks`, { token: tokA, body: { url } });
    check(`webhook 内网目标拒绝 ${url}`, r.status === 400, `status=${r.status}`);
  }
  r = await api("POST", `/api/workspaces/${wsA.id}/webhooks`, {
    token: tokA, body: { url: "https://user:pass@93.184.216.34/hook" },
  });
  check("webhook URL 带凭据拒绝", r.status === 400, `status=${r.status}`);
  r = await api("POST", `/api/workspaces/${wsA.id}/webhooks`, {
    token: tokA, body: { url: "https://93.184.216.34/hook" },
  });
  check("webhook 公网目标可建", r.status === 201, `status=${r.status}`);

  /* CSP */
  r = await api("GET", "/");
  const appCsp = r.headers.get("content-security-policy") ?? "";
  check("应用壳 CSP 同源脚本", appCsp.includes("script-src 'self'") && !appCsp.includes("script-src 'self' 'unsafe-inline'"), appCsp.slice(0, 80));
  r = await api("GET", "/s/no-such-token");
  const shareCsp = r.headers.get("content-security-policy") ?? "";
  check("分享页严格 CSP", shareCsp.includes("default-src 'none'") && !shareCsp.includes("script-src"), shareCsp.slice(0, 80));
  r = await api("GET", "/api/health");
  check("API 响应带 CSP", Boolean(r.headers.get("content-security-policy")));

  /* 回收站自动清理 */
  const DAY = 24 * 3600 * 1000;
  const mkDeleted = async (title, ageDays) => {
    const p = (await api("POST", `/api/workspaces/${wsA.id}/pages`, {
      token: tokA, body: { title },
    })).data.page;
    await api("PATCH", `/api/pages/${p.id}`, {
      token: tokA, body: { deletedAt: Date.now() - ageDays * DAY },
    });
    return p;
  };
  const listIds = async () =>
    new Set((await api("GET", `/api/workspaces/${wsA.id}/pages`, { token: tokA })).data.pages.map((p) => p.id));
  const old1 = await mkDeleted("超期页1", 31);
  const recent = await mkDeleted("近期删除页", 1);
  r = await api("PUT", "/api/admin/settings", { token: tokA, body: { trashRetentionDays: 30 } });
  let ids = await listIds();
  check("改保留天数立即清理超期页", r.data.purged >= 1 && !ids.has(old1.id) && ids.has(recent.id), `purged=${r.data.purged}`);
  await api("PUT", "/api/admin/settings", { token: tokA, body: { trashRetentionDays: 0 } });
  const old2 = await mkDeleted("超期页2", 100);
  r = await api("PUT", "/api/admin/settings", { token: tokA, body: { trashRetentionDays: 0 } });
  ids = await listIds();
  check("保留天数 0 关闭清理", r.data.purged === 0 && ids.has(old2.id), `purged=${r.data.purged}`);
  r = await api("PUT", "/api/admin/settings", { token: tokA, body: { trashRetentionDays: 30 } });
  ids = await listIds();
  check("恢复 30 天后超期页清掉", !ids.has(old2.id));
  const old3 = await mkDeleted("超期页3", 40);
  await stopServer(srvA);
  srvA = startServer(33231, dirA, {});
  await waitHealth(srvA);
  api = apiOf(srvA);
  const loginA = await api("POST", "/api/auth/login", {
    body: { email: "a@p1.dev", password: "password-123" },
  });
  const tokA2 = loginA.data.tokens.accessToken;
  ids = new Set((await api("GET", `/api/workspaces/${wsA.id}/pages`, { token: tokA2 })).data.pages.map((p) => p.id));
  check("启动时清理超期回收站", !ids.has(old3.id) && ids.has(recent.id));
  await stopServer(srvA);
  srvA = null;

  /* ---------- 实例 B：显式开放注册 + 内网 webhook 开关 ---------- */
  srvB = startServer(33232, dirB, { ALLOW_REGISTRATION: "1", ALLOW_PRIVATE_WEBHOOKS: "1" });
  await waitHealth(srvB);
  api = apiOf(srvB);
  const regX = await register(api, "x@p1.dev");
  const regY = await register(api, "y@p1.dev");
  check("ALLOW_REGISTRATION=1 持续开放", regX.status === 201 && regY.status === 201);
  const tokX = regX.data.tokens.accessToken;
  const wsX = (await api("GET", "/api/workspaces", { token: tokX })).data.workspaces[0];
  r = await api("POST", `/api/workspaces/${wsX.id}/webhooks`, {
    token: tokX, body: { url: `http://127.0.0.1:${HOOK_PORT}/hook` },
  });
  check("ALLOW_PRIVATE_WEBHOOKS=1 内网 webhook 可建", r.status === 201, `status=${r.status}`);
  const hookId = r.data.webhook.id;
  const hitsBefore = hookHits;
  await api("POST", `/api/webhooks/${hookId}/test`, { token: tokX, body: {} });
  for (let i = 0; i < 20 && hookHits === hitsBefore; i++) await sleep(200);
  check("内网 webhook ping 真投递", hookHits > hitsBefore);

  r = await api("POST", `/api/workspaces/${wsX.id}/webhooks`, {
    token: tokX, body: { url: `http://127.0.0.1:${HOOK_PORT}/redir` },
  });
  const redirHookId = r.data.webhook.id;
  const hitsBeforeRedir = hookHits;
  const testRedir = await api("POST", `/api/webhooks/${redirHookId}/test`, { token: tokX, body: {} });
  let redirDelivery = null;
  for (let i = 0; i < 30; i++) {
    const d = await api("GET", `/api/workspaces/${wsX.id}/webhook-deliveries?webhookId=${redirHookId}`, { token: tokX });
    redirDelivery = d.data.deliveries.find((x) => x.id === testRedir.data.deliveryId);
    if (redirDelivery?.status === "failed") break;
    await sleep(200);
  }
  check("webhook 重定向不跟随且记失败", redirDelivery?.status === "failed" &&
    hookHits === hitsBeforeRedir && (redirDelivery.lastError ?? "").includes("重定向"),
    JSON.stringify(redirDelivery));

  await stopServer(srvB);
  srvB = startServer(33232, dirB, { ALLOW_REGISTRATION: "1" });
  await waitHealth(srvB);
  api = apiOf(srvB);
  const loginX = await api("POST", "/api/auth/login", {
    body: { email: "x@p1.dev", password: "password-123" },
  });
  const tokX2 = loginX.data.tokens.accessToken;
  r = await api("POST", `/api/workspaces/${wsX.id}/webhooks`, {
    token: tokX2, body: { url: `http://127.0.0.1:${HOOK_PORT}/hook` },
  });
  check("开关关闭后内网 webhook 创建被拒", r.status === 400, `status=${r.status}`);
  const hitsBeforeBlocked = hookHits;
  const testBlocked = await api("POST", `/api/webhooks/${hookId}/test`, { token: tokX2, body: {} });
  let blockedDelivery = null;
  for (let i = 0; i < 30; i++) {
    const d = await api("GET", `/api/workspaces/${wsX.id}/webhook-deliveries?webhookId=${hookId}`, { token: tokX2 });
    blockedDelivery = d.data.deliveries.find((x) => x.id === testBlocked.data.deliveryId);
    if (blockedDelivery?.status === "failed") break;
    await sleep(200);
  }
  check("开关关闭后旧内网 hook 派发前拦截", blockedDelivery?.status === "failed" &&
    hookHits === hitsBeforeBlocked && (blockedDelivery.lastError ?? "").includes("内网"),
    JSON.stringify(blockedDelivery));
  await stopServer(srvB);
  srvB = null;
} catch (e) {
  console.error("ERROR", e);
  check("脚本执行", false, String(e?.message ?? e));
} finally {
  if (srvA) await stopServer(srvA).catch(() => {});
  if (srvB) await stopServer(srvB).catch(() => {});
  receiver.close();
  rmSync(dirA, { recursive: true, force: true });
  rmSync(dirB, { recursive: true, force: true });
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
