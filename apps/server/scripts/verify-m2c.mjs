// M2c 验收：页面级权限（私有不可见/指定成员/子页继承更严者）、
// 公开分享（未登录可看/关后 404/密码/过期）、邀请入组、
// API Key 读写与吊销、管理员禁用与注册开关。
// 用法：先 npm run build:server，再 node apps/server/scripts/verify-m2c.mjs
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const PORT = 33213;
const BASE = `http://127.0.0.1:${PORT}`;
const dataDir = mkdtempSync(path.join(tmpdir(), "xx-m2c-"));
const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? " — " + detail : ""}`);
};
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
async function waitHealth() {
  for (let i = 0; i < 80; i++) {
    try { const r = await fetch(`${BASE}/api/health`); if (r.ok) return; } catch {}
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error("server not up\n" + log);
}
async function api(method, p, { token, body } = {}) {
  const r = await fetch(BASE + p, {
    method,
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: r.status, data: await r.json().catch(() => ({})) };
}
const para = (text) => [{ id: "b1", type: "paragraph", props: {}, content: [{ type: "text", text, styles: {} }], children: [] }];

try {
  await waitHealth();
  // 三个用户：A 实例管理员+工作区 owner，B/C 成员
  const reg = async (email) => {
    const r = await api("POST", "/api/auth/register", { body: { email, password: "password123", name: email.split("@")[0] } });
    return { token: r.data.tokens.accessToken, id: r.data.user.id, ws: r.data.user.workspaceId, email };
  };
  const A = await reg("a@test.dev");
  const B = await reg("b@test.dev");
  const C = await reg("c@test.dev");
  const ws = A.ws;
  await api("POST", `/api/workspaces/${ws}/members`, { token: A.token, body: { email: B.email, role: "member" } });
  await api("POST", `/api/workspaces/${ws}/members`, { token: A.token, body: { email: C.email, role: "member" } });

  const mkPage = async (token, title, parentId = null) =>
    (await api("POST", `/api/workspaces/${ws}/pages`, { token, body: { title, parentId } })).data.page;
  const setDoc = (token, id, text) => api("PUT", `/api/pages/${id}/doc`, { token, body: { content: para(text) } });

  // 私有页：B 创建并设 private，A(owner)/C 不可见
  const priv = await mkPage(B.token, "B的私密日记");
  await setDoc(B.token, priv.id, "绝密内容XYZ");
  let r = await api("PUT", `/api/pages/${priv.id}/permissions`, { token: B.token, body: { visibility: "private", grants: [] } });
  check("设私有页", r.status === 200, `status=${r.status}`);
  r = await api("GET", `/api/workspaces/${ws}/pages`, { token: C.token });
  check("私有页他人列表不可见", !r.data.pages.some((p) => p.id === priv.id));
  r = await api("GET", `/api/workspaces/${ws}/pages`, { token: A.token });
  check("私有页 owner 亦不可见（不绕过）", !r.data.pages.some((p) => p.id === priv.id));
  r = await api("GET", `/api/pages/${priv.id}/doc`, { token: C.token });
  check("私有页直链 403", r.status === 403, `status=${r.status}`);
  r = await api("GET", `/api/workspaces/${ws}/search?q=${encodeURIComponent("绝密内容")}`, { token: C.token });
  check("私有页搜索不可见", !r.data.hits.some((h) => h.pageId === priv.id));
  r = await api("GET", `/api/pages/${priv.id}/doc`, { token: B.token });
  check("私有页创建者可看", r.status === 200);

  // 指定成员：restricted + C view
  const shared = await mkPage(B.token, "指定分享页");
  await setDoc(B.token, shared.id, "指定成员内容");
  await api("PUT", `/api/pages/${shared.id}/permissions`, {
    token: B.token, body: { visibility: "restricted", grants: [{ userId: C.id, level: "view" }] },
  });
  r = await api("GET", `/api/pages/${shared.id}/doc`, { token: C.token });
  check("指定成员可看", r.status === 200);
  r = await api("PUT", `/api/pages/${shared.id}/doc`, { token: C.token, body: { content: para("篡改") } });
  check("指定成员 view 不可改 403", r.status === 403);
  r = await api("GET", `/api/pages/${shared.id}/doc`, { token: A.token });
  check("未授权成员不可看 restricted", r.status === 403);

  // 子页继承：private 父页下子页（workspace）对他人仍不可见；收紧子页生效
  const child = await mkPage(B.token, "私密子页", priv.id);
  r = await api("GET", `/api/pages/${child.id}/doc`, { token: C.token });
  check("子页继承父页私有（更严者）", r.status === 403);
  const pubParent = await mkPage(B.token, "公开父页");
  const tightChild = await mkPage(B.token, "收紧子页", pubParent.id);
  await api("PUT", `/api/pages/${tightChild.id}/permissions`, { token: B.token, body: { visibility: "private", grants: [] } });
  r = await api("GET", `/api/pages/${tightChild.id}/doc`, { token: C.token });
  check("子页单独收紧生效", r.status === 403);
  r = await api("GET", `/api/pages/${pubParent.id}/doc`, { token: C.token });
  check("父页仍可看", r.status === 200);

  // 反链过滤：C 的页链向 B 私有页，B 看反链可见，A 看目标页本身 403 已验；
  // 公开页被私有页引用时，反链不暴露私有来源
  const target = await mkPage(A.token, "被引用页");
  const linker = await mkPage(B.token, "私密引用源");
  await api("PUT", `/api/pages/${linker.id}/permissions`, { token: B.token, body: { visibility: "private", grants: [] } });
  await api("PUT", `/api/pages/${linker.id}/doc`, {
    token: B.token,
    body: { content: [{ id: "b1", type: "paragraph", props: {}, content: [{ type: "pageLink", props: { pageId: target.id } }], children: [] }] },
  });
  r = await api("GET", `/api/pages/${target.id}/backlinks`, { token: C.token });
  check("反链不暴露私有来源页", !r.data.backlinks.some((b) => b.pageId === linker.id));
  r = await api("GET", `/api/pages/${target.id}/backlinks`, { token: B.token });
  check("反链对来源创建者可见", r.data.backlinks.some((b) => b.pageId === linker.id));

  // 公开分享
  const pub = await mkPage(A.token, "公开分享文章");
  await setDoc(A.token, pub.id, "公开正文内容");
  r = await api("PUT", `/api/pages/${pub.id}/share`, { token: A.token, body: { enabled: true } });
  const sharePath = r.data.path;
  check("生成分享链接", Boolean(sharePath), sharePath);
  let html = await (await fetch(BASE + sharePath)).text();
  check("未登录可看公开页", html.includes("公开正文内容") && html.includes("og:title"));
  await api("PUT", `/api/pages/${pub.id}/share`, { token: A.token, body: { enabled: true, password: "secretpw" } });
  let resp = await fetch(BASE + sharePath);
  html = await resp.text();
  check("设密码后需密码门", html.includes("需要密码") && !html.includes("公开正文内容"));
  resp = await fetch(BASE + sharePath, {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: "password=wrong", redirect: "manual",
  });
  check("密码错拒绝 401", resp.status === 401);
  resp = await fetch(BASE + sharePath, {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: "password=secretpw", redirect: "manual",
  });
  const cookie = resp.headers.get("set-cookie") ?? "";
  check("密码对发 cookie 跳转", resp.status === 302 && cookie.includes("xx_share="));
  html = await (await fetch(BASE + sharePath, { headers: { cookie: cookie.split(";")[0] } })).text();
  check("带 cookie 可看", html.includes("公开正文内容"));
  await api("PUT", `/api/pages/${pub.id}/share`, { token: A.token, body: { enabled: true, password: null, expiresAt: Date.now() - 1000 } });
  resp = await fetch(BASE + sharePath);
  check("过期分享 404", resp.status === 404);
  await api("PUT", `/api/pages/${pub.id}/share`, { token: A.token, body: { enabled: true, expiresAt: null } });
  resp = await fetch(BASE + sharePath);
  check("恢复过期后可看", resp.status === 200);
  await api("DELETE", `/api/pages/${pub.id}/share`, { token: A.token });
  resp = await fetch(BASE + sharePath);
  check("关闭分享后 404", resp.status === 404);

  // 邀请链接入组 + 邮箱邀请（无 SMTP 返回链接）
  const D = await reg("d@test.dev");
  r = await api("POST", `/api/workspaces/${ws}/invites`, { token: A.token, body: { role: "viewer", maxUses: 1 } });
  const invToken = r.data.token;
  check("生成邀请链接", Boolean(invToken) && r.data.link.includes("/invite/"));
  r = await api("GET", `/api/invites/${invToken}`);
  check("邀请公开信息", r.status === 200 && r.data.invite.role === "viewer");
  r = await api("POST", `/api/invites/${invToken}/accept`, { token: D.token, body: {} });
  check("邀请链接入组", r.status === 200 && r.data.workspaceId === ws);
  r = await api("GET", `/api/workspaces/${ws}/pages`, { token: D.token });
  check("入组后可看工作区页", r.status === 200 && r.data.pages.some((p) => p.id === pubParent.id));
  const E = await reg("e@test.dev");
  r = await api("POST", `/api/invites/${invToken}/accept`, { token: E.token, body: {} });
  check("邀请次数用尽拒绝", r.status === 404);
  r = await api("POST", `/api/workspaces/${ws}/invites`, { token: A.token, body: { role: "member", email: "new@test.dev" } });
  check("邮箱邀请无 SMTP 返回链接", r.status === 201 && r.data.mail?.sent === false && Boolean(r.data.link), JSON.stringify(r.data.mail));
  const inv2 = r.data.token;
  r = await api("POST", "/api/auth/register", { body: { email: "new@test.dev", password: "password123", inviteToken: inv2 } });
  check("带邀请注册自动入组", r.status === 201);
  const newTok = r.data.tokens.accessToken;
  r = await api("GET", "/api/workspaces", { token: newTok });
  check("注册入组工作区在列", r.data.workspaces.some((w) => w.id === ws));

  // API Key
  r = await api("POST", "/api/api-keys", { token: A.token, body: { name: "只读键", scope: "read", workspaceId: ws } });
  const readKey = r.data.secret;
  check("生成 API Key 只显示一次", readKey?.startsWith("xxk_"));
  r = await api("GET", `/api/workspaces/${ws}/search?q=${encodeURIComponent("公开父页")}`, { token: readKey });
  check("API Key 读搜索", r.status === 200 && r.data.hits.length > 0);
  r = await api("POST", `/api/workspaces/${ws}/pages`, { token: readKey, body: { title: "越权写" } });
  check("只读 Key 写拒绝 403", r.status === 403);
  r = await api("POST", "/api/api-keys", { token: A.token, body: { name: "读写键", scope: "write", workspaceId: ws } });
  const writeKey = r.data.secret; const writeKeyId = r.data.key.id;
  r = await api("POST", `/api/workspaces/${ws}/pages`, { token: writeKey, body: { title: "API 建的页" } });
  check("读写 Key 建页", r.status === 201);
  r = await api("GET", `/api/workspaces/${B.ws}/pages`, { token: writeKey });
  check("Key 限定工作区越界 403", r.status === 403);
  await api("DELETE", `/api/api-keys/${writeKeyId}`, { token: A.token });
  r = await api("GET", "/api/open/me", { token: writeKey });
  check("吊销后 Key 失效 401", r.status === 401);
  r = await api("GET", "/api/api-keys", { token: A.token });
  check("Key 列表含最后使用时间", r.data.keys.some((k) => k.lastUsedAt));

  // 管理员：禁用用户 + 注册开关
  r = await api("GET", "/api/admin/users", { token: B.token });
  check("非管理员禁入后台 403", r.status === 403);
  r = await api("GET", "/api/admin/users", { token: A.token });
  check("管理员用户列表", r.status === 200 && r.data.users.length >= 5);
  await api("PATCH", `/api/admin/users/${E.id}`, { token: A.token, body: { disabled: true } });
  r = await api("POST", "/api/auth/login", { body: { email: E.email, password: "password123" } });
  check("禁用后登录拒绝", r.status === 403);
  r = await api("GET", "/api/workspaces", { token: E.token });
  check("禁用后旧 token 失效", r.status === 401);
  await api("PUT", "/api/admin/settings", { token: A.token, body: { registrationOpen: false } });
  r = await api("POST", "/api/auth/register", { body: { email: "late@test.dev", password: "password123" } });
  check("关注册后注册拒绝", r.status === 403);
  await api("PUT", "/api/admin/settings", { token: A.token, body: { registrationOpen: true } });
  r = await api("POST", "/api/auth/register", { body: { email: "late@test.dev", password: "password123" } });
  check("开注册后可注册", r.status === 201);
} finally {
  server.kill();
  rmSync(dataDir, { recursive: true, force: true });
}
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} PASS`);
process.exit(failed.length ? 1 : 0);
