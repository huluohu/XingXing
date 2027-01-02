// P2b 评论协作验收：
// API：viewer 可评论/回复/解决、@提及落库与非法过滤、删自己/代删拒绝、
// 私有页评论不可见+事件不下发、公开页开关/匿名/密码门、绑定导入评论幂等。
// 浏览器：单机评论增删回复解决、块评论锚定+删块孤立、联机双端实时、@补全。
// 用法：先 npm run build && npm run build:server，再 node 本脚本。
import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(
  process.env.PLAYWRIGHT_ANCHOR || "/home/hatch/workspace/verify-lab/anchor.js",
);
const { chromium } = require("playwright");
const rootRequire = createRequire(
  path.join(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../.."), "package.json"),
);
const WebSocket = rootRequire("ws");

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const shots = path.join(root, "docs/m0-screenshots");
const PORT = 33214;
const BASE = `http://127.0.0.1:${PORT}`;
const dataDir = mkdtempSync(path.join(tmpdir(), "migu-p2b-"));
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
let serverLog = "";
server.stdout.on("data", (d) => (serverLog += d));
server.stderr.on("data", (d) => (serverLog += d));
async function waitHealth() {
  for (let i = 0; i < 80; i++) {
    try { const r = await fetch(`${BASE}/api/health`); if (r.ok) return; } catch {}
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error("server not up\n" + serverLog);
}
async function api(method, p, token, body) {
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
const para = (id, text) => ({
  id, type: "paragraph", props: {},
  content: [{ type: "text", text, styles: {} }], children: [],
});
function eventsCollector(token, workspaceId) {
  const events = [];
  const ws = new WebSocket(
    `ws://127.0.0.1:${PORT}/events?workspaceId=${workspaceId}&token=${token}&clientId=probe-${Math.random()}`,
  );
  ws.on("message", (d) => {
    try { events.push(JSON.parse(d.toString())); } catch {}
  });
  return { events, close: () => ws.close(), ready: new Promise((res) => ws.on("open", res)) };
}

let browser;
let endA, endB;
try {
  await waitHealth();
  const reg = async (email, name) => {
    const r = await api("POST", "/api/auth/register", null, {
      email, password: "password123", name,
    });
    return { token: r.data.tokens.accessToken, id: r.data.user.id, ws: r.data.user.workspaceId, email };
  };
  const A = await reg("a@p2b.dev", "阿青");
  const B = await reg("b@p2b.dev", "小贝");
  const C = await reg("c@p2b.dev", "老陈");
  const ws = A.ws;
  await api("POST", `/api/workspaces/${ws}/members`, A.token, { email: B.email, role: "viewer" });
  await api("POST", `/api/workspaces/${ws}/members`, A.token, { email: C.email, role: "member" });

  const page = (await api("POST", `/api/workspaces/${ws}/pages`, A.token, { title: "评论协作页" })).data.page;
  await api("PUT", `/api/pages/${page.id}/doc`, A.token, {
    content: [para("blk-1", "第一段：项目背景与目标。"), para("blk-2", "第二段：排期与风险。")],
  });

  /* viewer 可评论 + @提及落库/非法过滤 */
  let r = await api("POST", `/api/pages/${page.id}/comments`, B.token, {
    body: "@阿青 这一段排期要再确认", mentions: [A.id, "not-a-member-id"],
  });
  check("viewer 可评论", r.status === 201, `status=${r.status}`);
  const thread1 = r.data.thread;
  check(
    "@提及落库且非法成员被过滤",
    JSON.stringify(thread1?.comments?.[0]?.mentions) === JSON.stringify([A.id]),
    JSON.stringify(thread1?.comments?.[0]?.mentions),
  );
  r = await api("POST", `/api/pages/${page.id}/comments/${thread1.id}/replies`, A.token, {
    body: "收到，我更新排期表。",
  });
  check("回复评论", r.status === 201 && r.data.comment?.authorName === "阿青");
  const replyId = r.data.comment.id;
  r = await api("PATCH", `/api/pages/${page.id}/comments/${thread1.id}`, B.token, { resolved: true });
  check("viewer 可解决线程", r.status === 200 && r.data.resolved === true);
  r = await api("GET", `/api/pages/${page.id}/comments`, C.token);
  check("解决状态落库", r.data.threads?.[0]?.resolved === true);
  r = await api("POST", `/api/pages/${page.id}/comments/${thread1.id}/replies`, B.token, {
    body: "补充一句，重新打开。",
  });
  r = await api("GET", `/api/pages/${page.id}/comments`, A.token);
  check("回复已解决线程自动重开", r.data.threads?.[0]?.resolved === false);

  /* 块评论锚定 */
  r = await api("POST", `/api/pages/${page.id}/comments`, A.token, {
    body: "这块的风险清单不全", blockId: "blk-2", blockQuote: "第二段：排期与风险。",
  });
  check("块评论锚定 blockId+引用", r.status === 201 && r.data.thread?.blockId === "blk-2");

  /* 删除权限：仅作者，owner 不代删 */
  r = await api("DELETE", `/api/pages/${page.id}/comments/${replyId}`, B.token);
  check("代删他人评论拒绝", r.status === 403, `status=${r.status}`);
  const bCommentId = thread1.comments[0].id;
  r = await api("DELETE", `/api/pages/${page.id}/comments/${bCommentId}`, A.token);
  check("owner 代删他人评论拒绝", r.status === 403, `status=${r.status}`);
  r = await api("DELETE", `/api/pages/${page.id}/comments/${replyId}`, A.token);
  check("作者删自己评论", r.status === 200);
  r = await api("GET", `/api/pages/${page.id}/comments`, A.token);
  check(
    "软删评论列表不可见",
    !r.data.threads.some((t) => t.comments.some((c) => c.id === replyId)),
  );

  /* 私有页：他人评论不可见不可评 + 事件不下发 */
  const priv = (await api("POST", `/api/workspaces/${ws}/pages`, A.token, { title: "阿青私密页" })).data.page;
  await api("PUT", `/api/pages/${priv.id}/permissions`, A.token, { visibility: "private", grants: [] });
  r = await api("GET", `/api/pages/${priv.id}/comments`, C.token);
  check("私有页他人评论列表 403", r.status === 403, `status=${r.status}`);
  r = await api("POST", `/api/pages/${priv.id}/comments`, C.token, { body: "偷看" });
  check("私有页他人不可评论 403", r.status === 403, `status=${r.status}`);
  const cEvents = eventsCollector(C.token, ws);
  await cEvents.ready;
  await new Promise((res) => setTimeout(res, 400));
  await api("POST", `/api/pages/${priv.id}/comments`, A.token, { body: "私密评论XYZ" });
  await api("POST", `/api/pages/${page.id}/comments`, A.token, { body: "公开线程评论" });
  await new Promise((res) => setTimeout(res, 1200));
  const commentEvents = cEvents.events.filter((e) => e.kind === "comment");
  check(
    "评论事件无权成员不下发、有权下发",
    commentEvents.length === 1 && commentEvents[0].id === page.id,
    JSON.stringify(commentEvents),
  );
  cEvents.close();

  /* 公开分享评论开关 */
  r = await api("PUT", `/api/pages/${page.id}/share`, A.token, { enabled: true });
  const sharePath = r.data.path;
  const shareToken = sharePath.split("/s/")[1];
  r = await api("GET", `/api/public/share/${shareToken}/comments`, null);
  check("公开评论关：列表不可见", r.status === 403, `status=${r.status}`);
  r = await api("POST", `/api/public/share/${shareToken}/comments`, null, { nickname: "路人", body: "hi" });
  check("公开评论关：不可匿名评", r.status === 403, `status=${r.status}`);
  let html = await (await fetch(BASE + sharePath)).text();
  check("公开评论关：SSR 无评论区", !html.includes("发表评论"));
  r = await api("PUT", `/api/pages/${page.id}/share`, A.token, { enabled: true, allowComments: true });
  check("开启公开评论开关落库", r.data.share?.allowComments === true);
  r = await api("POST", `/api/public/share/${shareToken}/comments`, null, {
    nickname: "访客小王", body: "写得清楚，排期那段很有用。",
  });
  check(
    "公开页匿名评论（昵称、authorId 空）",
    r.status === 201 && r.data.comment?.authorName === "访客小王" && r.data.comment?.authorId === null,
    `status=${r.status}`,
  );
  const anonId = r.data.comment.id;
  html = await (await fetch(BASE + sharePath)).text();
  check("公开页 SSR 显示评论与表单", html.includes("访客小王") && html.includes("发表评论"));
  /* 密码门 */
  await api("PUT", `/api/pages/${page.id}/share`, A.token, { enabled: true, password: "secretpw" });
  r = await api("POST", `/api/public/share/${shareToken}/comments`, null, { nickname: "x", body: "绕过密码门" });
  check("密码门未过不可匿名评", r.status === 403, `status=${r.status}`);
  r = await api("POST", `/api/public/share/${shareToken}/comments`, null, {
    nickname: "门内访客", body: "带密码评论", password: "secretpw",
  });
  check("密码门内可匿名评", r.status === 201, `status=${r.status}`);
  const gateResp = await fetch(BASE + sharePath, {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: "password=secretpw", redirect: "manual",
  });
  const cookie = (gateResp.headers.get("set-cookie") ?? "").split(";")[0];
  const formResp = await fetch(`${BASE}/s/${shareToken}/comments`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", cookie },
    body: new URLSearchParams({ nickname: "表单访客", body: "SSR 表单评论" }).toString(),
    redirect: "manual",
  });
  check("SSR 表单匿名评论（cookie 密码门）", formResp.status === 302, `status=${formResp.status}`);
  await api("PUT", `/api/pages/${page.id}/share`, A.token, { enabled: true, password: null });
  /* 匿名评论治理：页面可编辑者可删，viewer 不可 */
  r = await api("DELETE", `/api/pages/${page.id}/comments/${anonId}`, B.token);
  check("viewer 不可删匿名评论", r.status === 403, `status=${r.status}`);
  r = await api("DELETE", `/api/pages/${page.id}/comments/${anonId}`, A.token);
  check("页面可编辑者可删匿名评论", r.status === 200, `status=${r.status}`);
  /* 长度限制 */
  r = await api("POST", `/api/public/share/${shareToken}/comments`, null, {
    nickname: "x", body: "长".repeat(1001),
  });
  check("匿名评论长度限制", r.status === 400, `status=${r.status}`);

  /* 绑定导入评论幂等 */
  const importPayload = {
    pages: [{
      meta: {
        id: "import-page-1", workspaceId: ws, parentId: null, kind: "page",
        databaseId: null, title: "本地导入页", icon: null, cover: null, tags: [],
        sortOrder: 99, createdAt: Date.now(), updatedAt: Date.now(), deletedAt: null,
      },
      content: [para("ib-1", "本地内容")], yjsState: null, database: null, versions: [],
      comments: [{
        id: "import-thread-1", pageId: "import-page-1", blockId: "ib-1",
        blockQuote: "本地内容", resolved: false, resolvedBy: null, resolvedAt: null,
        createdAt: Date.now(), updatedAt: Date.now(),
        comments: [{
          id: "import-comment-1", threadId: "import-thread-1", pageId: "import-page-1",
          blockId: "ib-1", authorId: null, authorName: "我", body: "本地先写的评论",
          mentions: [], createdAt: Date.now(), updatedAt: Date.now(), deletedAt: null,
        }],
      }],
    }],
    templates: [],
  };
  r = await api("POST", `/api/workspaces/${ws}/import`, A.token, importPayload);
  check("绑定上行评论导入", r.data.report?.commentsCreated === 1, JSON.stringify(r.data.report));
  r = await api("POST", `/api/workspaces/${ws}/import`, A.token, importPayload);
  check("绑定上行评论幂等（重复导入不重）", r.data.report?.commentsCreated === 0);
  r = await api("GET", `/api/pages/import-page-1/comments`, A.token);
  check(
    "导入评论作者认领为导入者",
    r.data.threads?.[0]?.comments?.[0]?.authorId === A.id,
  );

  /* ---------- 浏览器：单机评论 ---------- */
  browser = await chromium.launch();
  const ctxLocal = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const p0 = await ctxLocal.newPage();
  p0.on("pageerror", (e) => console.log("PAGEERROR0", e.message));
  await p0.goto(BASE, { waitUntil: "networkidle" });
  await p0.waitForSelector(".empty-state img");
  await p0.click("text=新建第一页");
  await p0.waitForSelector(".page-title");
  await p0.fill(".page-title", "单机评论页");
  await p0.keyboard.press("Enter");
  await p0.waitForTimeout(400);
  await p0.keyboard.type("第一块：要讨论的方案细节。");
  await p0.keyboard.press("Enter");
  await p0.keyboard.type("第二块：待定的发布时间。");
  await p0.waitForTimeout(1200);
  await p0.click("[aria-label='评论']");
  await p0.waitForSelector(".comments-panel");
  await p0.fill("[aria-label='评论作者名']", "诺多");
  await p0.fill("[aria-label='新评论内容']", "页面评论：整体方向没问题。");
  await p0.click(".comment-composer .primary-btn");
  await p0.waitForFunction(() => document.body.innerText.includes("整体方向没问题"));
  check("单机页面评论（作者名可设）", await p0.evaluate(() =>
    document.querySelector(".comment-author")?.textContent === "诺多"));
  /* 回复 + 解决 + 重开 */
  await p0.click(".comment-reply-btn");
  await p0.fill("[aria-label='回复内容']", "补一句：下周再看数据。");
  await p0.click(".comment-reply-box .primary-btn");
  await p0.waitForFunction(() => document.body.innerText.includes("下周再看数据"));
  check("单机回复", true);
  await p0.click("[aria-label='解决线程']");
  await p0.waitForFunction(() => document.body.innerText.includes("已解决（1）"));
  check("单机解决进折叠区", true);
  await p0.click(".comment-resolved-toggle");
  await p0.waitForSelector("[aria-label='重新打开线程']");
  await p0.click("[aria-label='重新打开线程']");
  await p0.waitForFunction(() =>
    document.querySelector(".comment-badge")?.textContent === "1");
  check("单机重开+顶栏徽标", true);
  /* 块评论：hover 块出评论钮 */
  const block = p0.locator(".bn-block-content", { hasText: "第二块" }).first();
  await block.hover();
  await p0.waitForSelector(".block-comment-btn.show", { timeout: 5000 });
  await p0.click(".block-comment-btn");
  await p0.waitForSelector(".comment-pending");
  const pendingText = await p0.textContent(".comment-pending");
  check("块评论入口带引用片段", (pendingText ?? "").includes("第二块"), pendingText ?? "");
  await p0.fill("[aria-label='新评论内容']", "发布时间建议挪到周四。");
  await p0.click(".comment-composer .primary-btn");
  await p0.waitForFunction(() => document.body.innerText.includes("挪到周四"));
  await p0.waitForSelector(".block-comment-marker", { timeout: 5000 });
  check("块评论锚定+块上计数标记", true);
  await p0.screenshot({ path: path.join(shots, "33-comments.png") });
  /* 引用点击定位高亮 */
  await p0.click(".comment-quote");
  await p0.waitForFunction(() => document.querySelector(".mg-block-flash"), { timeout: 5000 });
  check("块引用点击定位高亮", true);
  /* 删块 → 孤立态（经存储删块后重开页面） */
  await p0.evaluate(async () => {
    const storage = window.__mgStorage;
    const wsLocal = await storage.getWorkspace();
    const pages = await storage.listPages(wsLocal.id);
    const target = pages.find((x) => x.title === "单机评论页");
    const doc = await storage.getPageDoc(target.id);
    const kept = doc.content.filter(
      (b) => !(b.content ?? []).some((c) => (c.text ?? "").includes("第二块")),
    );
    await storage.savePageDoc({ pageId: target.id, content: kept, yjsState: null, updatedAt: Date.now() });
  });
  await p0.reload({ waitUntil: "networkidle" });
  await p0.waitForSelector(".page-title");
  await p0.click("[aria-label='评论']");
  await p0.waitForFunction(() => document.body.innerText.includes("原块已删除"), { timeout: 10000 });
  check("删块后评论孤立态", true);
  /* 删除自己评论 */
  const before = await p0.locator(".comment-thread").count();
  await p0.locator(".comment-thread").first().hover();
  await p0.locator("[aria-label='删除评论']").first().click();
  await p0.waitForFunction(
    (n) => document.querySelectorAll(".comment-thread").length < n ||
      !document.body.innerText.includes("整体方向没问题"),
    before,
  );
  check("单机删自己评论", true);
  await ctxLocal.close();

  /* ---------- 浏览器：联机双端实时 + @补全 ---------- */
  const login = async (email) => {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const p = await ctx.newPage();
    p.on("pageerror", (e) => console.log("PAGEERROR", email, e.stack || e.message));
    await p.goto(BASE, { waitUntil: "networkidle" });
    await p.waitForSelector(".empty-state img");
    await p.click("[data-testid='nav-foot-more']");
  await p.click(".foot-more-menu button:has-text('连接 / 绑定服务端')");
    await p.waitForSelector(".connect-modal");
    await p.fill("[aria-label='邮箱']", email);
    await p.fill("[aria-label='密码']", "password123");
    await p.click(".connect-actions .primary-btn");
    await p.waitForSelector(".connect-ws-row");
    await p.click(".connect-ws-row .ghost-btn");
    await p.waitForSelector(".page-title", { timeout: 20000 });
    await p.getByText("评论协作页", { exact: true }).first().click();
    await p.waitForFunction(
      () => document.querySelector(".page-title")?.value === "评论协作页",
      { timeout: 15000 },
    );
    return { ctx, p };
  };
  endA = await login(A.email);
  endB = await login(B.email);
  await endB.p.click("[aria-label='评论']");
  await endB.p.waitForSelector(".comments-panel");
  await endB.p.waitForFunction(() => document.body.innerText.includes("排期要再确认"), { timeout: 15000 });
  check("联机打开面板见既有评论", true);
  /* A 发评论（含 @小贝 补全），B 不刷新实时见 */
  await endA.p.click("[aria-label='评论']");
  await endA.p.waitForSelector(".comments-panel");
  // 成员列表异步加载：补全菜单未出则重填触发
  for (let i = 0; i < 10; i++) {
    await endA.p.fill("[aria-label='新评论内容']", i % 2 ? "@小贝" : "@小");
    try {
      await endA.p.waitForSelector(".mention-item", { timeout: 2000 });
      break;
    } catch {
      if (i === 9) throw new Error("@补全菜单未出现");
    }
  }
  await endA.p.click(".mention-item");
  await endA.p.waitForFunction(
    () => document.querySelector("[aria-label='新评论内容']")?.value.includes("@小贝"),
  );
  await endA.p.click("[aria-label='新评论内容']");
  await endA.p.keyboard.press("End");
  await endA.p.keyboard.type("实时评论到了吗？");
  await endA.p.waitForFunction(
    () => document.querySelector("[aria-label='新评论内容']")?.value.includes("实时评论到了吗"),
  );
  await endA.p.click(".comment-composer .primary-btn");
  await endB.p.waitForFunction(
    () => document.body.innerText.includes("实时评论到了吗"),
    { timeout: 15000 },
  );
  check("联机双端实时见新评论", true);
  r = await api("GET", `/api/pages/${page.id}/comments`, A.token);
  const realtime = r.data.threads.flatMap((t) => t.comments)
    .find((c) => c.body.includes("实时评论到了吗"));
  check("@补全提及落库", realtime?.mentions?.includes(B.id), JSON.stringify(realtime?.mentions));
  /* B 是 viewer，UI 回复，A 实时见 */
  const threadEl = endB.p.locator(".comment-thread", { hasText: "实时评论到了吗" });
  await threadEl.locator(".comment-reply-btn").click();
  await endB.p.fill("[aria-label='回复内容']", "viewer 收到，实时可见。");
  await endB.p.click(".comment-reply-box .primary-btn");
  await endA.p.waitForFunction(
    () => document.body.innerText.includes("viewer 收到"),
    { timeout: 15000 },
  );
  check("viewer UI 回复且对方实时见", true);
  await endA.ctx.close();
  await endB.ctx.close();
} catch (e) {
  check("测试流程异常", false, String(e?.message ?? e));
  for (const [label, end] of [["A", endA], ["B", endB]]) {
    if (!end) continue;
    console.log(`--- ${label} 页面文本尾部 ---`);
    console.log((await end.p.evaluate(() => document.body.innerText).catch(() => "")).slice(-800));
    await end.p.screenshot({ path: path.join(shots, `33-comments-fail-${label}.png`) }).catch(() => {});
  }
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
