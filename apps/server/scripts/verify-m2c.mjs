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
const dataDir = mkdtempSync(path.join(tmpdir(), "migu-m2c-"));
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
    ALLOW_REGISTRATION: "true", LOG_LEVEL: "silent", PUBLIC_URL: "https://xx.example.com",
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
  check("分享 url 拼 PUBLIC_URL", r.data.url === `https://xx.example.com${sharePath}`, r.data.url);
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
  check("密码对发 cookie 跳转（按 token 分名）", resp.status === 302 && /mg_share_[0-9a-f]{12}=/.test(cookie), cookie.split(";")[0]);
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
  check("生成 API Key 只显示一次", readKey?.startsWith("mgk_"));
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
  /* ---------- review 修复回归（P0/P1 安全小修） ---------- */
  // health 版本号读 package.json
  r = await api("GET", "/api/health");
  check("health 版本非写死 0.0.1", /^\d+\.\d+\.\d+/.test(r.data.version) && r.data.version !== "0.0.1", r.data.version);

  // 附件存储型 XSS：svg / octet-stream 装 HTML 一律下载处置，png 内联
  const upload = async (contentType, bodyText) => {
    const resp = await fetch(`${BASE}/api/workspaces/${ws}/attachments`, {
      method: "POST",
      headers: { authorization: `Bearer ${A.token}`, "content-type": contentType },
      body: bodyText,
    });
    return { status: resp.status, data: await resp.json().catch(() => ({})) };
  };
  let up = await upload("image/svg+xml", '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
  check("svg 上传成功", up.status === 201, `status=${up.status}`);
  resp = await fetch(BASE + up.data.attachment.url);
  check("svg 下载处置+沙箱（不内联执行）",
    (resp.headers.get("content-disposition") ?? "").includes("attachment") &&
    (resp.headers.get("content-security-policy") ?? "").includes("sandbox") &&
    !(resp.headers.get("content-type") ?? "").includes("svg"),
    `${resp.headers.get("content-type")} / ${resp.headers.get("content-disposition")}`);
  up = await upload("application/octet-stream", "<html><script>alert(2)</script></html>");
  resp = await fetch(BASE + up.data.attachment.url);
  check("octet-stream 装 HTML 下载处置",
    (resp.headers.get("content-disposition") ?? "").includes("attachment") &&
    (resp.headers.get("content-type") ?? "").includes("octet-stream"));
  up = await upload("image/png", "not-really-png-bytes");
  resp = await fetch(BASE + up.data.attachment.url);
  check("png 白名单内联+nosniff",
    (resp.headers.get("content-type") ?? "").includes("image/png") &&
    !resp.headers.get("content-disposition") &&
    resp.headers.get("x-content-type-options") === "nosniff");

  // javascript: 链接分享 SSR 不直出
  const xssPage = await mkPage(A.token, "链接过滤页");
  await api("PUT", `/api/pages/${xssPage.id}/doc`, {
    token: A.token,
    body: { content: [{ id: "b1", type: "paragraph", props: {}, children: [], content: [
      { type: "link", href: "javascript:alert(1)", content: [{ type: "text", text: "点我", styles: {} }] },
      { type: "link", href: " JaVaScRiPt:alert(2)", content: [{ type: "text", text: "再点", styles: {} }] },
      { type: "link", href: "https://example.com/ok", content: [{ type: "text", text: "正常链接", styles: {} }] },
    ] }] },
  });
  r = await api("PUT", `/api/pages/${xssPage.id}/share`, { token: A.token, body: { enabled: true } });
  html = await (await fetch(BASE + r.data.path)).text();
  check("分享页 javascript: 不出 href", !/href="[^"]*javascript:/i.test(html) && html.includes("点我"));
  check("分享页 https 链接正常", html.includes('href="https://example.com/ok"'));

  // 绑定导入保留 visibility + restricted 授权
  const impPrivId = crypto.randomUUID();
  const impRestId = crypto.randomUUID();
  const impMeta = (id, title, visibility) => ({
    id, title, kind: "page", parentId: null, databaseId: null, icon: null,
    cover: null, tags: [], sortOrder: 0, createdAt: Date.now(), updatedAt: Date.now(),
    deletedAt: null, visibility,
  });
  r = await api("POST", `/api/workspaces/${ws}/import`, {
    token: B.token,
    body: { pages: [
      { meta: impMeta(impPrivId, "导入私有页", "private"), content: para("导入绝密") },
      { meta: impMeta(impRestId, "导入受限页", "restricted"), content: para("导入受限内容"),
        permissions: [{ userId: C.id, level: "view" }, { userId: crypto.randomUUID(), level: "edit" }] },
    ], templates: [] },
  });
  check("导入两页成功", r.data.report?.created === 2, JSON.stringify(r.data.report));
  r = await api("GET", `/api/pages/${impPrivId}/doc`, { token: C.token });
  check("导入 private 他人 403", r.status === 403, `status=${r.status}`);
  r = await api("GET", `/api/pages/${impPrivId}/doc`, { token: A.token });
  check("导入 private owner 亦 403", r.status === 403);
  r = await api("GET", `/api/pages/${impPrivId}/doc`, { token: B.token });
  check("导入 private 导入者可看", r.status === 200);
  r = await api("GET", `/api/pages/${impRestId}/doc`, { token: C.token });
  check("导入 restricted 授权成员可看", r.status === 200);
  r = await api("GET", `/api/pages/${impRestId}/doc`, { token: A.token });
  check("导入 restricted 未授权 403", r.status === 403);

  // 被移除成员：private/restricted 立即失效，旧授权不清不复活
  const F = await reg("f@test.dev");
  await api("POST", `/api/workspaces/${ws}/members`, { token: A.token, body: { email: F.email, role: "member" } });
  const fPriv = await mkPage(F.token, "F的私有页");
  await api("PUT", `/api/pages/${fPriv.id}/permissions`, { token: F.token, body: { visibility: "private", grants: [] } });
  const grantF = await mkPage(B.token, "授权F的受限页");
  await api("PUT", `/api/pages/${grantF.id}/permissions`, {
    token: B.token, body: { visibility: "restricted", grants: [{ userId: F.id, level: "edit" }] },
  });
  r = await api("GET", `/api/pages/${grantF.id}/doc`, { token: F.token });
  check("移除前授权成员可看受限页", r.status === 200);
  r = await api("DELETE", `/api/workspaces/${ws}/members/${F.id}`, { token: A.token });
  check("移除成员成功", r.status === 200);
  r = await api("GET", `/api/pages/${grantF.id}/doc`, { token: F.token });
  check("被移除成员受限页 403", r.status === 403, `status=${r.status}`);
  r = await api("PUT", `/api/pages/${grantF.id}/doc`, { token: F.token, body: { content: para("篡改") } });
  check("被移除成员受限页不可写 403", r.status === 403);
  r = await api("GET", `/api/pages/${fPriv.id}/doc`, { token: F.token });
  check("被移除成员自己私有页亦 403", r.status === 403);
  await api("POST", `/api/workspaces/${ws}/members`, { token: A.token, body: { email: F.email, role: "member" } });
  r = await api("GET", `/api/pages/${grantF.id}/doc`, { token: F.token });
  check("重新入组旧授权不复活", r.status === 403);
  await api("DELETE", `/api/workspaces/${ws}/members/${F.id}`, { token: A.token });

  // admin 不得降级/移除 owner
  await api("PATCH", `/api/workspaces/${ws}/members/${C.id}`, { token: A.token, body: { role: "admin" } });
  r = await api("PATCH", `/api/workspaces/${ws}/members/${A.id}`, { token: C.token, body: { role: "member" } });
  check("admin 降级 owner 拒绝 403", r.status === 403, `status=${r.status}`);
  r = await api("DELETE", `/api/workspaces/${ws}/members/${A.id}`, { token: C.token });
  check("admin 移除 owner 拒绝 403", r.status === 403);
  r = await api("POST", `/api/workspaces/${ws}/members`, { token: C.token, body: { email: A.email, role: "member" } });
  check("admin 经加成员覆盖 owner 角色拒绝 403", r.status === 403);
  await api("PATCH", `/api/workspaces/${ws}/members/${C.id}`, { token: A.token, body: { role: "member" } });

  // 分享密码：https 时 cookie Secure + 尝试限速
  r = await api("PUT", `/api/pages/${pub.id}/share`, { token: A.token, body: { enabled: true, password: "secretpw" } });
  const pwPath = sharePath;
  resp = await fetch(BASE + pwPath, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", "x-forwarded-proto": "https" },
    body: "password=" + "secret" + "pw", redirect: "manual",
  });
  check("https 分享 cookie 带 Secure", (resp.headers.get("set-cookie") ?? "").includes("; Secure"),
    `status=${resp.status} cookie=${resp.headers.get("set-cookie") ?? ""}`);
  let limited = false;
  for (let i = 0; i < 12 && !limited; i++) {
    resp = await fetch(BASE + pwPath, {
      method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "password=" + "wrong" + "pw", redirect: "manual",
    });
    if (resp.status === 429) limited = true;
  }
  check("分享密码尝试限速 429", limited);
  await api("DELETE", `/api/pages/${pub.id}/share`, { token: A.token });

} finally {
  server.kill();
  rmSync(dataDir, { recursive: true, force: true });
}
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} PASS`);
process.exit(failed.length ? 1 : 0);
