// M2a API 集成测试：起服务端（PGlite 嵌入式真 Postgres，临时目录），
// 注册/登录/工作区/页面 CRUD/成员权限越权 403/搜索/反链/数据库/版本/模板。
// 用法：先 npm run build:server，再 node apps/server/scripts/verify-m2a.mjs
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const PORT = 33210;
const BASE = `http://127.0.0.1:${PORT}`;
const dataDir = mkdtempSync(path.join(tmpdir(), "migu-m2a-"));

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
      if (r.ok) return await r.json();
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
  const data = await r.json().catch(() => ({}));
  return { status: r.status, data };
}

const para = (text) => ({
  id: Math.random().toString(36).slice(2),
  type: "paragraph",
  props: {},
  content: [{ type: "text", text, styles: {} }],
  children: [],
});

try {
  const health = await waitHealth();
  check("健康检查", health.ok === true, `db=${health.db}`);

  // 注册：首个用户为实例管理员，自动建工作区
  const reg1 = await api("POST", "/api/auth/register", {
    body: { email: "owner@test.dev", password: "password-1", name: "主人" },
  });
  check("注册首个用户", reg1.status === 201 && reg1.data.user.isAdmin === true);
  const t1 = reg1.data.tokens.accessToken;
  const wsId = reg1.data.user.workspaceId;
  check("注册自动建工作区", typeof wsId === "string" && wsId.length > 0);

  const dup = await api("POST", "/api/auth/register", {
    body: { email: "owner@test.dev", password: "password-1" },
  });
  check("重复邮箱 409", dup.status === 409);

  const reg2 = await api("POST", "/api/auth/register", {
    body: { email: "viewer@test.dev", password: "password-2" },
  });
  const t2 = reg2.data.tokens.accessToken;
  check("注册第二用户非管理员", reg2.status === 201 && reg2.data.user.isAdmin === false);

  const badLogin = await api("POST", "/api/auth/login", {
    body: { email: "owner@test.dev", password: "wrong-password" },
  });
  check("错误密码 401", badLogin.status === 401);

  const noAuth = await api("GET", "/api/workspaces");
  check("无 token 401", noAuth.status === 401);

  // 页面 CRUD + 文档
  const p1 = await api("POST", `/api/workspaces/${wsId}/pages`, {
    token: t1,
    body: { parentId: null, title: "产品思考" },
  });
  check("建页面", p1.status === 201 && p1.data.page.title === "产品思考");
  const page1 = p1.data.page.id;

  const p2 = await api("POST", `/api/workspaces/${wsId}/pages`, {
    token: t1,
    body: { parentId: null, title: "读书笔记" },
  });
  const page2 = p2.data.page.id;

  const doc = [
    para("知识库的搜索要支持拼音，比如 chanpinsikao 也能找到。"),
    {
      id: "b2",
      type: "paragraph",
      props: {},
      content: [
        { type: "text", text: "参见 ", styles: {} },
        { type: "pageLink", props: { pageId: page2 } },
      ],
      children: [],
    },
  ];
  const put = await api("PUT", `/api/pages/${page1}/doc`, {
    token: t1,
    body: { content: doc },
  });
  check("写文档", put.status === 200);
  const got = await api("GET", `/api/pages/${page1}/doc`, { token: t1 });
  const canon = (v) =>
    Array.isArray(v)
      ? v.map(canon)
      : v && typeof v === "object"
        ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon(v[k])]))
        : v;
  check(
    "读文档往返",
    got.status === 200 &&
      JSON.stringify(canon(got.data.doc.content)) === JSON.stringify(canon(doc)),
  );

  const list = await api("GET", `/api/workspaces/${wsId}/pages`, { token: t1 });
  check("页面列表", list.data.pages.length === 2);

  // 搜索：中文 / 拼音全拼 / 首字母
  const s1 = await api("GET", `/api/workspaces/${wsId}/search?q=${encodeURIComponent("产品")}`, { token: t1 });
  check("搜索中文标题", s1.data.hits[0]?.pageId === page1, JSON.stringify(s1.data.hits.map((h) => h.title)));
  const s2 = await api("GET", `/api/workspaces/${wsId}/search?q=chanpinsikao`, { token: t1 });
  check("搜索拼音全拼", s2.data.hits.some((h) => h.pageId === page1));
  const s3 = await api("GET", `/api/workspaces/${wsId}/search?q=cpsk`, { token: t1 });
  check("搜索拼音首字母", s3.data.hits.some((h) => h.pageId === page1));
  const s4 = await api("GET", `/api/workspaces/${wsId}/search?q=${encodeURIComponent("拼音")}`, { token: t1 });
  check(
    "搜索正文带高亮片段",
    s4.data.hits[0]?.snippet.includes("拼音") && s4.data.hits[0]?.highlights.length > 0,
  );

  // 拼音多音字正确读音（pinyin-pro）：备份 beifen / 迁移 qianyi 必须命中，
  // 旧 tiny-pinyin 错音 baofen/qieyi 不得命中
  const p3 = await api("POST", `/api/workspaces/${wsId}/pages`, {
    token: t1,
    body: { parentId: null, title: "数据备份与迁移" },
  });
  const page3 = p3.data.page.id;
  await api("PUT", `/api/pages/${page3}/doc`, {
    token: t1,
    body: { content: [para("银行账户也要定期备份，迁移前先验证。")] },
  });
  for (const q of ["beifen", "qianyi", "bf", "yh"]) {
    const r = await api("GET", `/api/workspaces/${wsId}/search?q=${q}`, { token: t1 });
    check(`搜索正确拼音 ${q}`, r.data.hits.some((h) => h.pageId === page3),
      JSON.stringify(r.data.hits.map((h) => h.title)));
  }
  for (const q of ["baofen", "qieyi"]) {
    const r = await api("GET", `/api/workspaces/${wsId}/search?q=${q}`, { token: t1 });
    check(`搜索错音 ${q} 不命中`, !r.data.hits.some((h) => h.pageId === page3));
  }

  // 分页：limit/offset 窗口 + nextOffset 推进可拿全
  const pg1 = await api("GET", `/api/workspaces/${wsId}/pages?limit=2&offset=0`, { token: t1 });
  check("分页第一页", pg1.data.pages.length === 2 && pg1.data.total === 3 && pg1.data.nextOffset === 2,
    JSON.stringify({ n: pg1.data.pages.length, total: pg1.data.total, next: pg1.data.nextOffset }));
  const pg2 = await api("GET", `/api/workspaces/${wsId}/pages?limit=2&offset=${pg1.data.nextOffset}`, { token: t1 });
  check("分页第二页拿全且不重叠",
    pg2.data.pages.length === 1 && pg2.data.nextOffset === null &&
    !pg1.data.pages.some((p) => p.id === pg2.data.pages[0].id));

  // 硬删后 postings 摘除：删页再搜拼音应零命中
  const del3 = await api("DELETE", `/api/pages/${page3}`, { token: t1 });
  check("硬删页面", del3.status === 200);
  const sDel = await api("GET", `/api/workspaces/${wsId}/search?q=beifen`, { token: t1 });
  check("硬删后搜索零命中", !sDel.data.hits.some((h) => h.pageId === page3));

  // 反链
  const bl = await api("GET", `/api/pages/${page2}/backlinks`, { token: t1 });
  check(
    "反链真数据",
    bl.data.backlinks.length === 1 && bl.data.backlinks[0].pageId === page1 &&
      bl.data.backlinks[0].snippet.includes("读书笔记"),
    JSON.stringify(bl.data.backlinks),
  );

  // 权限：非成员 403；加为 viewer 后可读不可写
  const outsider = await api("GET", `/api/workspaces/${wsId}/pages`, { token: t2 });
  check("非成员读工作区 403", outsider.status === 403);
  const add = await api("POST", `/api/workspaces/${wsId}/members`, {
    token: t1,
    body: { email: "viewer@test.dev", role: "viewer" },
  });
  check("按邮箱加成员 viewer", add.status === 201);
  const viewerRead = await api("GET", `/api/workspaces/${wsId}/pages`, { token: t2 });
  check("viewer 可读", viewerRead.status === 200 && viewerRead.data.pages.length === 2);
  const viewerWrite = await api("POST", `/api/workspaces/${wsId}/pages`, {
    token: t2,
    body: { parentId: null, title: "越权页" },
  });
  check("viewer 写页面 403", viewerWrite.status === 403);
  const viewerDoc = await api("PUT", `/api/pages/${page1}/doc`, {
    token: t2,
    body: { content: [] },
  });
  check("viewer 写文档 403", viewerDoc.status === 403);
  const viewerMembers = await api("POST", `/api/workspaces/${wsId}/members`, {
    token: t2,
    body: { email: "owner@test.dev", role: "admin" },
  });
  check("viewer 管成员 403", viewerMembers.status === 403);

  // 升为 member 后可写
  const promote = await api("PATCH", `/api/workspaces/${wsId}/members/${reg2.data.user.id}`, {
    token: t1,
    body: { role: "member" },
  });
  check("改成员角色", promote.status === 200);
  const memberWrite = await api("POST", `/api/workspaces/${wsId}/pages`, {
    token: t2,
    body: { parentId: null, title: "成员的页" },
  });
  check("member 可写", memberWrite.status === 201);

  // 数据库 + 行
  const dbPage = await api("POST", `/api/workspaces/${wsId}/pages`, {
    token: t1,
    body: { parentId: null, title: "项目跟踪", kind: "database" },
  });
  const dbId = dbPage.data.page.id;
  const row = await api("POST", `/api/pages/${dbId}/rows`, {
    token: t1,
    body: { title: "第一行" },
  });
  check("数据库建行", row.status === 201 && row.data.page.kind === "row");
  const dbData = await api("GET", `/api/pages/${dbId}/database`, { token: t1 });
  check(
    "读数据库定义+行",
    dbData.data.database.def.properties.length === 2 &&
      dbData.data.database.rows.length === 1,
  );
  const statusProp = dbData.data.database.def.properties[0];
  const doneOpt = statusProp.options.find((o) => o.name === "已完成");
  const upd = await api("PUT", `/api/rows/${row.data.page.id}/values`, {
    token: t1,
    body: { values: { [statusProp.id]: doneOpt.id } },
  });
  check("写行属性值", upd.status === 200);
  const dbData2 = await api("GET", `/api/pages/${dbId}/database`, { token: t1 });
  check(
    "行属性值往返",
    dbData2.data.database.rows[0].values[statusProp.id] === doneOpt.id,
  );

  // 版本 + 模板
  const ver = await api("POST", `/api/pages/${page1}/versions`, { token: t1, body: {} });
  check("强制打版", ver.status === 201 && ver.data.version.chars > 0);
  const vers = await api("GET", `/api/pages/${page1}/versions`, { token: t1 });
  check("版本列表", vers.data.versions.length >= 1);
  const tpl = await api("POST", `/api/workspaces/${wsId}/templates`, {
    token: t1,
    body: { name: "周报", icon: null, content: [para("本周进展")] },
  });
  check("存模板", tpl.status === 201);
  const tpls = await api("GET", `/api/workspaces/${wsId}/templates`, { token: t1 });
  check("模板列表", tpls.data.templates.length === 1);
  const delTpl = await api("DELETE", `/api/templates/${tpl.data.template.id}`, { token: t1 });
  check("删模板", delTpl.status === 200);

  // refresh 轮换：旧 refresh 失效
  const refresh1 = await api("POST", "/api/auth/refresh", {
    body: { refreshToken: reg1.data.tokens.refreshToken },
  });
  check("refresh 轮换", refresh1.status === 200 && !!refresh1.data.tokens.accessToken);
  const t1b = refresh1.data.tokens.accessToken;
  const refreshOld = await api("POST", "/api/auth/refresh", {
    body: { refreshToken: reg1.data.tokens.refreshToken },
  });
  check("旧 refresh 失效 401", refreshOld.status === 401);
  // 安全加固批：旧 refresh 重用 = 整族吊销，轮换出的新 access 也失效
  const afterReuse = await api("GET", "/api/auth/me", { token: t1b });
  check("refresh 重用后整族吊销", afterReuse.status === 401);

  // 登录 + 登出
  const login = await api("POST", "/api/auth/login", {
    body: { email: "owner@test.dev", password: "password-1" },
  });
  check("登录", login.status === 200);
  const out = await api("POST", "/api/auth/logout", {
    token: login.data.tokens.accessToken,
    body: {},
  });
  check("登出", out.status === 200);
  const afterOut = await api("GET", "/api/auth/me", {
    token: login.data.tokens.accessToken,
  });
  check("登出后 token 失效", afterOut.status === 401);

  // 软删除后搜索不到、回收站列表含（原会话族已因重用吊销，重新登录）
  const login2 = await api("POST", "/api/auth/login", {
    body: { email: "owner@test.dev", password: "password-1" },
  });
  const t1c = login2.data.tokens.accessToken;
  await api("PATCH", `/api/pages/${page2}`, {
    token: t1c,
    body: { deletedAt: Date.now() },
  });
  const s5 = await api("GET", `/api/workspaces/${wsId}/search?q=${encodeURIComponent("读书")}`, { token: t1c });
  check("软删除后搜索不到", !s5.data.hits.some((h) => h.pageId === page2));
} catch (e) {
  check("测试流程异常", false, String(e?.message ?? e));
} finally {
  server.kill("SIGTERM");
  await new Promise((r) => setTimeout(r, 800));
  rmSync(dataDir, { recursive: true, force: true });
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} PASS`);
process.exit(failed.length ? 1 : 0);
