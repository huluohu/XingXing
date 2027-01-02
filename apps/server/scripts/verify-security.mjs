// 安全加固批防御性回归：逐项断言安全行为成立（快照沙箱/clip 确认/
// 批注守卫/导入作者/邀请原子/首用户锁/改密/refresh 重用/日志 redact/
// CSV 中和/ZIP 上限/Tauri CSP/SW 排除/publicBase/MCP 批上限/SSRF IPv6/
// 安全头/TRUST_PROXY/sourceUrl/Webhook 限读/WS 上限/递归深度/附件门）。
// 只验证防御是否生效，不构造可复用的攻击链。
// 用法：先 npm run build && npm run build:server，再 node 本脚本。
import { spawn, execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";
import { isPrivateIp, sanitizeSnapshot } from "../dist/clip.js";
import { validSourceUrl } from "../dist/app.js";
import { extractText, extractLinks } from "../dist/search.js";
import { blocksToMarkdown } from "../dist/markdown.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? " — " + detail : ""}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const readSrc = (rel) => readFileSync(path.join(root, rel), "utf8");

/* ---------- 单元：SSRF IPv6 / 清洗器 / sourceUrl / 递归深度 ---------- */
for (const [ip, priv] of [
  ["::ffff:127.0.0.1", true], ["::127.0.0.1", true], ["::1", true],
  ["64:ff9b::a9fe:a9fe", true], // NAT64 内嵌 169.254.169.254
  ["64:ff9b::808:808", false], // NAT64 内嵌 8.8.8.8
  ["2002:7f00:1::", true], // 6to4 内嵌 127.0.0.1
  ["2002:808:808::", false],
  ["2001:0:7f00:1::", true], // Teredo 服务器 127.0.0.1
  ["fe80::1", true], ["fd00::1", true], ["2606:4700:4700::1111", false],
]) {
  check(`SSRF IPv6 ${ip} 私有=${priv}`, isPrivateIp(ip) === priv);
}
{
  const dirty =
    `<html><head><meta http-equiv="refresh" content="0;url=https://x.example">` +
    `<script>alert(1)</script></head><body>` +
    `<a href="java\tscript:alert(1)" onclick="x()">a</a>` +
    `<a href="https://ok.example/p">ok</a>` +
    `<img data-src="javascript:alert(1)"><img data-src="https://img.example/a.png">` +
    `<form action="https://x.example"><button formaction="javascript:x">b</button></form>` +
    `<a href="https://ok.example" ping="https://track.example">p</a>` +
    `</body></html>`;
  const clean = sanitizeSnapshot(dirty, "https://site.example/post");
  check("快照清洗去 script/meta refresh", !clean.includes("<script") && !clean.includes("refresh"));
  check("快照清洗控制字符归一化挡 java\\tscript:", !/javascript:/i.test(clean.replace(/[\u0000-\u0020]/g, "")));
  check("快照清洗去 on*/formaction/ping", !clean.includes("onclick") && !clean.includes("formaction") && !clean.includes("ping="));
  check("快照 data-src 危险协议不提升", !clean.includes('src="javascript:'));
  check("快照 data-src https 正常提升", clean.includes('src="https://img.example/a.png"'));
  check("快照正常 https 链接保留", clean.includes('href="https://ok.example/p"'));
}
check("sourceUrl 只收 http/https",
  validSourceUrl("javascript:alert(1)") === null &&
  validSourceUrl("data:text/html,x") === null &&
  validSourceUrl("https://ok.example/a") === "https://ok.example/a");
{
  // 5000 层嵌套不栈溢出
  let deep = { type: "paragraph", content: [{ type: "text", text: "底" }], children: [] };
  for (let i = 0; i < 5000; i++) {
    deep = { type: "paragraph", content: [{ type: "text", text: "x" }], children: [deep] };
  }
  let ok = true;
  try {
    extractText([deep]); extractLinks([deep]);
    blocksToMarkdown([deep], { pageTitle: () => null });
  } catch { ok = false; }
  check("深层嵌套 extract/markdown 不崩", ok);
}

/* ---------- 单元：客户端纯函数（tsx 载入 TS 源） ---------- */
{
  const unitFile = path.join(tmpdir(), `migu-sec-unit-${process.pid}.mts`);
  writeFileSync(unitFile, `
import { toCsv } from ${JSON.stringify(path.join(root, "apps/client/src/io/markdown.ts"))};
import { safeName } from ${JSON.stringify(path.join(root, "apps/client/src/io/transfer.ts"))};
import { readZip, createZip } from ${JSON.stringify(path.join(root, "apps/client/src/io/zip.ts"))};
const out = {};
out.csv = toCsv([["=1+1", "+2", "-3", "@SUM(A1)", "  =x", "normal", "a,b"]]);
out.names = [safeName(".."), safeName("../etc"), safeName("CON"), safeName("正常标题"), safeName("a/b")];
try {
  const many = Array.from({length: 5001}, (_, i) => ({name: "f"+i+".md", data: new Uint8Array([65])}));
  await readZip(createZip(many)); out.zipCount = "no-throw";
} catch (e) { out.zipCount = String(e.message); }
try {
  const z = createZip([{name: "a.md", data: new TextEncoder().encode("hi")}]);
  const buf = new Uint8Array(await z.arrayBuffer());
  const view = new DataView(buf.buffer);
  for (let i = 0; i + 4 <= buf.length; i++) {
    if (view.getUint32(i, true) === 0x02014b50) { view.setUint32(i + 24, 200 * 1024 * 1024, true); break; }
  }
  await readZip(new Blob([buf])); out.zipDeclared = "no-throw";
} catch (e) { out.zipDeclared = String(e.message); }
console.log(JSON.stringify(out));
`);
  try {
    const stdout = execFileSync(
      path.join(root, "node_modules/.bin/tsx"), [unitFile],
      { cwd: root, encoding: "utf8", timeout: 120000 },
    );
    const out = JSON.parse(stdout.trim().split("\n").pop());
    check("CSV 公式注入中和 =+-@",
      out.csv.includes("'=1+1") && out.csv.includes("'+2") &&
      out.csv.includes("'-3") && out.csv.includes("'@SUM") &&
      out.csv.includes("normal") && out.csv.includes('"a,b"'), out.csv.trim());
    check("导出 safeName 中和 .. / 保留名",
      out.names[0] === "无标题" && out.names[1] === "etc" &&
      out.names[2] === "CON_" && out.names[3] === "正常标题" && !out.names[4].includes("/"),
      out.names.join("|"));
    check("ZIP 条目数上限拒绝", /太多/.test(out.zipCount), out.zipCount);
    check("ZIP 声明解压大小上限拒绝", /过大/.test(out.zipDeclared), out.zipDeclared);
  } finally {
    rmSync(unitFile, { force: true });
  }
}

/* ---------- 源码断言：客户端/配置面 ---------- */
{
  const app = readSrc("apps/client/src/App.tsx");
  check("快照沙箱 iframe srcdoc 打开",
    app.includes('sandbox=""') && app.includes("srcDoc={snapshotView.html}"));
  check("快照不再 blob 同源打开", !app.includes("new Blob([html]"));
  check("?clip= 不自动开剪（无 autoStart）",
    !app.includes("autoStart") && !readSrc("apps/client/src/components/Clipper.tsx").includes("autoStart"));
  const sw = readSrc("apps/client/public/sw.js");
  check("SW 排除 /s/ 与 /invite/",
    sw.includes('startsWith("/s/")') && sw.includes('startsWith("/invite/")'));
  const tauri = JSON.parse(readSrc("apps/client/src-tauri/tauri.conf.json"));
  check("Tauri CSP 已设定",
    typeof tauri.app.security.csp === "string" &&
    tauri.app.security.csp.includes("default-src 'self'") &&
    tauri.app.security.csp.includes("object-src 'none'"));
  const compose = readSrc("docker-compose.yml");
  check("compose cap_drop/read_only 已启用",
    compose.includes("cap_drop:") && compose.includes("read_only: true"));
  const serverApp = readSrc("apps/server/src/app.ts");
  check("日志 redact 含 /api/invites/", serverApp.includes("/api/invites/[redacted]"));
  check("Webhook 响应体限读 64KB", serverApp.includes("64 * 1024"));
  check("WS maxPayload 已设定", serverApp.includes("maxPayload: 8 * 1024 * 1024"));
}

/* ---------- 服务端行为 ---------- */
function startServer(port, dataDir, extraEnv) {
  const env = { ...process.env };
  delete env.ALLOW_REGISTRATION; delete env.TRUST_PROXY; delete env.PUBLIC_URL;
  const proc = spawn("node", ["apps/server/dist/index.js"], {
    cwd: root,
    env: {
      ...env, PORT: String(port), HOST: "127.0.0.1",
      PGLITE_DATA_DIR: path.join(dataDir, "pglite"),
      ATTACHMENT_DIR: path.join(dataDir, "attachments"),
      LOG_LEVEL: "silent", ...extraEnv,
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
    try { const r = await fetch(`${srv.base}/api/health`); if (r.ok) return; } catch {}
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
  return async (method, p, { token, body, raw, headers } = {}) => {
    const r = await fetch(srv.base + p, {
      method,
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(raw ? { "content-type": raw.type }
          : body ? { "content-type": "application/json" } : {}),
        ...(headers ?? {}),
      },
      body: raw ? raw.bytes : body ? JSON.stringify(body) : undefined,
    });
    const text = await r.text();
    let data = {};
    try { data = JSON.parse(text); } catch {}
    return { status: r.status, data, text, headers: r.headers };
  };
}
const reg = (api, name) =>
  api("POST", "/api/auth/register", {
    body: { email: `${name}@sec.dev`, password: "password-123", name },
  });

const dirA = mkdtempSync(path.join(tmpdir(), "migu-sec-a-"));
const dirB = mkdtempSync(path.join(tmpdir(), "migu-sec-b-"));
let srvA, srvB;
try {
  srvA = startServer(33241, dirA, { ALLOW_REGISTRATION: "1" });
  await waitHealth(srvA);
  const api = apiOf(srvA);

  let r = await api("GET", "/api/health");
  check("安全头 nosniff/referrer/frame/permissions",
    r.headers.get("x-content-type-options") === "nosniff" &&
    r.headers.get("referrer-policy") === "no-referrer" &&
    r.headers.get("x-frame-options") === "SAMEORIGIN" &&
    (r.headers.get("permissions-policy") ?? "").includes("camera=()"));
  check("http 下不发 HSTS", !r.headers.get("strict-transport-security"));

  const A = (await reg(api, "alice")).data;
  const B = (await reg(api, "bob")).data;
  const ws = A.user.workspaceId;
  const tokA = A.tokens.accessToken, tokB = B.tokens.accessToken;
  await api("POST", `/api/workspaces/${ws}/members`, {
    token: tokA, body: { email: "bob@sec.dev", role: "member" },
  });

  /* 附件页面引用门 */
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
  r = await api("POST", `/api/workspaces/${ws}/attachments`, {
    token: tokA, raw: { type: "image/png", bytes: png },
  });
  const att = r.data.attachment;
  r = await api("POST", `/api/workspaces/${ws}/pages`, {
    token: tokA, body: { title: "私有页" },
  });
  const privPage = r.data.page.id;
  await api("PUT", `/api/pages/${privPage}/doc`, {
    token: tokA,
    body: { content: [{ id: "b1", type: "image", props: { url: att.url }, children: [] }] },
  });
  await api("PUT", `/api/pages/${privPage}/permissions`, {
    token: tokA, body: { visibility: "private", grants: [] },
  });
  r = await api("GET", `/api/attachments/${att.id}/url`, { token: tokB });
  check("private 页附件：无权成员铸造签名 URL 被拒", r.status === 403, `status=${r.status}`);
  r = await api("GET", `/api/attachments/${att.id}`, { token: tokB });
  check("private 页附件：无权成员 Bearer 直读被拒", r.status === 403, `status=${r.status}`);
  r = await api("GET", `/api/attachments/${att.id}/url`, { token: tokA });
  check("private 页附件：有权者可铸造签名 URL", r.status === 200 && Boolean(r.data.url));

  /* PDF 批注 upsert 守卫 */
  r = await api("POST", `/api/workspaces/${ws}/pages`, {
    token: tokA, body: { title: "公开页" },
  });
  const pubPage = r.data.page.id;
  await api("POST", `/api/pages/${privPage}/annotations`, {
    token: tokA,
    body: { id: "ann-shared", pdfPage: 1, note: "原注", rects: [] },
  });
  r = await api("POST", `/api/pages/${pubPage}/annotations`, {
    token: tokB,
    body: { id: "ann-shared", pdfPage: 1, note: "串页改", rects: [] },
  });
  check("批注 upsert 跨页 id 被守卫拒绝", r.status === 409, `status=${r.status}`);
  r = await api("GET", `/api/pages/${privPage}/annotations`, { token: tokA });
  check("原页批注未被串页修改",
    r.data.annotations?.[0]?.note === "原注", JSON.stringify(r.data.annotations));

  /* 导入评论作者强制 + identical 权限门 */
  r = await api("POST", `/api/workspaces/${ws}/import`, {
    token: tokA,
    body: {
      pages: [{
        meta: { id: "imported-page-1", title: "导入页", kind: "page" },
        content: [],
        comments: [{
          id: "thread-1",
          comments: [{
            id: "comment-1", body: "导入的评论",
            authorId: B.user.id, authorName: "冒充者",
          }],
        }],
      }],
      templates: [],
    },
  });
  check("导入评论落库", r.data.report?.commentsCreated === 1, JSON.stringify(r.data.report));
  r = await api("GET", `/api/pages/imported-page-1/comments`, { token: tokA });
  const imported = r.data.threads?.[0]?.comments?.[0];
  check("导入评论作者强制为导入者",
    imported?.authorId === A.user.id && imported?.authorName !== "冒充者",
    JSON.stringify(imported));
  r = await api("POST", `/api/workspaces/${ws}/import`, {
    token: tokB,
    body: {
      pages: [{
        meta: { id: privPage, title: "私有页", kind: "page" },
        content: [{ id: "b1", type: "image", props: { url: att.url }, children: [] }],
        comments: [{
          id: "thread-2",
          comments: [{ id: "comment-2", body: "塞进私有页", authorName: "x" }],
        }],
      }],
      templates: [],
    },
  });
  check("identical 私有页无 edit 不导入评论",
    (r.data.report?.commentsSkipped ?? 0) >= 1 && r.data.report?.commentsCreated === 0,
    JSON.stringify(r.data.report));

  /* 邀请 maxUses 原子计数（含并发） */
  const C = (await reg(api, "carol")).data;
  const D = (await reg(api, "dave")).data;
  r = await api("POST", `/api/workspaces/${ws}/invites`, {
    token: tokA, body: { role: "member", maxUses: 1 },
  });
  const invToken = r.data.token;
  check("publicBase 不信任 Origin",
    typeof r.data.link === "string" && r.data.link.startsWith(srvA.base),
    r.data.link);
  r = await api("POST", `/api/workspaces/${ws}/invites`, {
    token: tokA, body: { role: "member", maxUses: 1 },
    headers: { origin: "https://evil.example", "x-forwarded-host": "evil.example" },
  });
  check("publicBase 不信任 Origin/x-forwarded-host（未开 TRUST_PROXY）",
    r.data.link.startsWith(srvA.base) && !r.data.link.includes("evil"), r.data.link);
  const inv2 = r.data.token;
  let a1 = await api("POST", `/api/invites/${invToken}/accept`, { token: C.tokens.accessToken });
  let a2 = await api("POST", `/api/invites/${invToken}/accept`, { token: D.tokens.accessToken });
  check("邀请 maxUses=1 第二次接受被拒",
    a1.status === 200 && (a2.status === 403 || a2.status === 404),
    `${a1.status}/${a2.status}`);
  const E = (await reg(api, "erin")).data;
  const F = (await reg(api, "frank")).data;
  const [c1, c2] = await Promise.all([
    api("POST", `/api/invites/${inv2}/accept`, { token: E.tokens.accessToken }),
    api("POST", `/api/invites/${inv2}/accept`, { token: F.tokens.accessToken }),
  ]);
  check("邀请并发接受只成一人",
    [c1.status, c2.status].filter((x) => x === 200).length === 1,
    `${c1.status}/${c2.status}`);

  /* 改密 + 吊销其他会话 */
  const G = (await reg(api, "grace")).data;
  r = await api("POST", "/api/auth/login", {
    body: { email: "grace@sec.dev", password: "password-123" },
  });
  const gSecond = r.data.tokens;
  r = await api("POST", "/api/auth/change-password", {
    token: G.tokens.accessToken,
    body: { currentPassword: "wrong-password", newPassword: "new-password-456" },
  });
  check("改密旧密码错误被拒", r.status === 401, `status=${r.status}`);
  r = await api("POST", "/api/auth/change-password", {
    token: G.tokens.accessToken,
    body: { currentPassword: "password-123", newPassword: "new-password-456" },
  });
  check("改密成功并吊销其他会话",
    r.status === 200 && r.data.revokedSessions >= 1, JSON.stringify(r.data));
  r = await api("GET", "/api/auth/me", { token: gSecond.accessToken });
  check("被吊销会话 access 失效", r.status === 401);
  r = await api("GET", "/api/auth/me", { token: G.tokens.accessToken });
  check("当前会话改密后仍有效", r.status === 200);
  r = await api("POST", "/api/auth/login", {
    body: { email: "grace@sec.dev", password: "password-123" },
  });
  check("旧密码登录被拒", r.status === 401);
  r = await api("POST", "/api/auth/login", {
    body: { email: "grace@sec.dev", password: "new-password-456" },
  });
  check("新密码登录成功", r.status === 200);

  /* refresh 重用检测吊销会话族 */
  const H = (await reg(api, "heidi")).data;
  const r1 = H.tokens.refreshToken;
  r = await api("POST", "/api/auth/refresh", { body: { refreshToken: r1 } });
  const rotated = r.data.tokens;
  check("refresh 正常轮换", r.status === 200 && rotated.refreshToken !== r1);
  r = await api("POST", "/api/auth/refresh", { body: { refreshToken: r1 } });
  check("旧 refresh 重用被检测", r.status === 401 && r.data.error?.code === "refresh_reuse",
    `status=${r.status} code=${r.data.error?.code}`);
  r = await api("POST", "/api/auth/refresh", { body: { refreshToken: rotated.refreshToken } });
  check("重用后整族 refresh 失效", r.status === 401);
  r = await api("GET", "/api/auth/me", { token: rotated.accessToken });
  check("重用后整族 access 失效", r.status === 401);

  /* sourceUrl / 分享密码 / bcrypt 72 */
  r = await api("PATCH", `/api/pages/${pubPage}`, {
    token: tokA, body: { sourceUrl: "javascript:alert(1)" },
  });
  check("PATCH sourceUrl 危险协议被拒", r.status === 400, `status=${r.status}`);
  r = await api("PATCH", `/api/pages/${pubPage}`, {
    token: tokA, body: { sourceUrl: "https://ok.example/a" },
  });
  check("PATCH sourceUrl https 放行", r.status === 200);
  r = await api("PUT", `/api/pages/${pubPage}/share`, {
    token: tokA, body: { enabled: true, password: "123" },
  });
  check("分享密码不足 6 位被拒", r.status === 400, `status=${r.status}`);
  r = await api("PUT", `/api/pages/${pubPage}/share`, {
    token: tokA, body: { enabled: true, password: "123456" },
  });
  check("分享密码 6 位放行", r.status === 200);
  r = await api("POST", "/api/auth/register", {
    body: { email: "long@sec.dev", password: "x".repeat(73), name: "long" },
  });
  check("bcrypt 72 字节超限注册被拒并提示",
    r.status === 400 && (r.data.error?.message ?? "").includes("72"),
    `status=${r.status} ${r.data.error?.message}`);

  /* MCP 批处理上限 */
  r = await api("POST", "/api/api-keys", {
    token: tokA, body: { name: "sec", scope: "read", workspaceId: ws },
  });
  const key = r.data.secret;
  const batch = (n) => Array.from({ length: n }, (_, i) => ({
    jsonrpc: "2.0", id: i, method: "ping",
  }));
  r = await api("POST", "/mcp", { token: key, body: batch(51) });
  check("MCP 批处理 51 条被拒", r.status === 400, `status=${r.status}`);
  r = await api("POST", "/mcp", { token: key, body: batch(2) });
  check("MCP 批处理 2 条放行", r.status === 200 && Array.isArray(r.data));

  /* WS maxPayload：超大帧被断开 */
  {
    const closeCode = await new Promise((resolve) => {
      const wsock = new WebSocket(
        `ws://127.0.0.1:33241/events?token=${tokA}&workspaceId=${ws}&clientId=sec`,
      );
      const timer = setTimeout(() => { wsock.terminate(); resolve(0); }, 8000);
      wsock.on("open", () => wsock.send(Buffer.alloc(9 * 1024 * 1024)));
      wsock.on("close", (code) => { clearTimeout(timer); resolve(code); });
      wsock.on("error", () => {});
    });
    check("WS 超大帧被断开（1009）", closeCode === 1009, `code=${closeCode}`);
  }

  /* 实例 B：TRUST_PROXY opt-in + 首用户并发锁 */
  srvB = startServer(33242, dirB, { TRUST_PROXY: "1" });
  await waitHealth(srvB);
  const apiB = apiOf(srvB);
  const [u1, u2] = await Promise.all([reg(apiB, "first1"), reg(apiB, "first2")]);
  const statuses = [u1.status, u2.status].sort();
  const admins = [u1, u2].filter((u) => u.data.user?.isAdmin).length;
  check("首用户并发注册只成一个管理员",
    statuses[0] === 201 && statuses[1] === 403 && admins === 1,
    `${u1.status}/${u2.status} admins=${admins}`);
  const winner = u1.status === 201 ? u1 : u2;
  r = await apiB("GET", "/api/health", { headers: { "x-forwarded-proto": "https" } });
  check("TRUST_PROXY 开时 https 发 HSTS",
    (r.headers.get("strict-transport-security") ?? "").includes("max-age="));
  r = await apiB("POST", `/api/workspaces/${winner.data.user.workspaceId}/invites`, {
    token: winner.data.tokens.accessToken,
    body: { role: "member" },
    headers: { "x-forwarded-proto": "https", "x-forwarded-host": "kb.example.com" },
  });
  check("TRUST_PROXY 开时邀请链接采信 forwarded host/proto",
    (r.data.link ?? "").startsWith("https://kb.example.com/invite/"), r.data.link);
} finally {
  if (srvA) await stopServer(srvA);
  if (srvB) await stopServer(srvB);
  rmSync(dirA, { recursive: true, force: true });
  rmSync(dirB, { recursive: true, force: true });
}
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} PASS`);
process.exit(failed.length ? 1 : 0);
