// P2c 服务端验收：Webhook 派发（签名/重试/投递日志/启停/test ping）、
// 自动化规则（状态变更触发评论+改属性+webhook 动作/日志/防递归/权限）、
// 联机向量（存取/余弦搜索/页面级权限过滤/状态）。
// 本地起 HTTP 接收端模拟外部系统，先 500 后 200 验重试；
// WEBHOOK_RETRY_DELAYS_MS 把 1s/5s/25s 压到 60ms 加速（生产缺省不变）。
// 用法：先 npm run build:server，再 node apps/server/scripts/verify-p2c-server.mjs
import { spawn } from "node:child_process";
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const PORT = 33214;
const HOOK_PORT = 33215;
const BASE = `http://127.0.0.1:${PORT}`;
const dataDir = mkdtempSync(path.join(tmpdir(), "xx-p2c-"));

const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? " — " + detail : ""}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(label, fn, timeout = 8000) {
  const start = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - start > timeout) throw new Error(`等待超时: ${label}`);
    await sleep(100);
  }
}

/* ---------- Webhook 接收端（可控失败） ---------- */
const received = [];
let failNext = 0;
let alwaysFail = false;
const receiver = http.createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", () => {
    let json = {};
    try { json = JSON.parse(raw || "{}"); } catch {}
    received.push({ headers: req.headers, raw, json });
    if (alwaysFail || failNext > 0) {
      if (failNext > 0) failNext--;
      res.writeHead(500).end("boom");
    } else {
      res.writeHead(200, { "content-type": "application/json" }).end("{}");
    }
  });
});
await new Promise((r) => receiver.listen(HOOK_PORT, "127.0.0.1", r));
const hookUrl = `http://127.0.0.1:${HOOK_PORT}/hook`;
const gotEvent = (event, pred = () => true) =>
  received.filter((r) => r.json.event === event && pred(r.json.data ?? {}));

const server = spawn("node", ["apps/server/dist/index.js"], {
  cwd: root,
  env: {
    ...process.env,
    PORT: String(PORT),
    HOST: "127.0.0.1",
    PGLITE_DATA_DIR: path.join(dataDir, "pglite"),
    ATTACHMENT_DIR: path.join(dataDir, "attachments"),
    ALLOW_REGISTRATION: "true",
    // 本地接收端在 127.0.0.1：显式放行内网 webhook（SSRF 防护的自托管开关）
    ALLOW_PRIVATE_WEBHOOKS: "1",
    LOG_LEVEL: "silent",
    WEBHOOK_RETRY_DELAYS_MS: "60,60,60",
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
    await sleep(500);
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
const para = (text) => [{
  id: "b1", type: "paragraph", props: {},
  content: [{ type: "text", text, styles: {} }], children: [],
}];

try {
  const health = await waitHealth();
  check("健康检查", health.ok === true, `db=${health.db}`);

  const reg = async (email, name) => {
    const r = await api("POST", "/api/auth/register", {
      body: { email, password: "password123", name },
    });
    return { token: r.data.tokens.accessToken, id: r.data.user.id, ws: r.data.user.workspaceId, email };
  };
  const A = await reg("owner@p2c.dev", "主人");
  const B = await reg("member@p2c.dev", "成员");
  const C = await reg("viewer@p2c.dev", "访客");
  const ws = A.ws;
  await api("POST", `/api/workspaces/${ws}/members`, { token: A.token, body: { email: B.email, role: "member" } });
  await api("POST", `/api/workspaces/${ws}/members`, { token: A.token, body: { email: C.email, role: "viewer" } });

  /* ---------- Webhook CRUD ---------- */
  const SECRET = "test-secret-123";
  let r = await api("POST", `/api/workspaces/${ws}/webhooks`, {
    token: A.token,
    body: {
      url: hookUrl, secret: SECRET,
      events: ["page.created", "page.updated", "page.deleted", "comment.created", "database.row_changed", "automation.triggered"],
    },
  });
  check("创建 webhook 返回 secret", r.status === 201 && r.data.webhook.secret === SECRET, `status=${r.status}`);
  const hookId = r.data.webhook.id;
  r = await api("GET", `/api/workspaces/${ws}/webhooks`, { token: A.token });
  check("webhook 列表不回显 secret", r.status === 200 && r.data.webhooks.length === 1 && !("secret" in r.data.webhooks[0]));
  r = await api("GET", `/api/workspaces/${ws}/webhooks`, { token: B.token });
  check("member 看 webhook 403（admin 专属）", r.status === 403);
  r = await api("POST", `/api/workspaces/${ws}/webhooks`, {
    token: A.token, body: { url: hookUrl, events: ["nope.event"] },
  });
  check("未知事件 400", r.status === 400);
  r = await api("POST", `/api/workspaces/${ws}/webhooks`, {
    token: A.token, body: { url: "ftp://example.com/x" },
  });
  check("非 http/https url 400", r.status === 400);
  r = await api("POST", `/api/workspaces/${ws}/webhooks`, {
    token: A.token, body: { url: hookUrl },
  });
  check("不带 secret 自动生成 whsec_ 且默认订阅全部业务事件",
    r.status === 201 && r.data.webhook.secret.startsWith("whsec_") &&
    r.data.webhook.events.includes("page.created") && !r.data.webhook.events.includes("ping"));
  const hook2Id = r.data.webhook.id;
  await api("DELETE", `/api/webhooks/${hook2Id}`, { token: A.token });

  /* ---------- 派发 + 签名 + 重试（先 500 后 200） ---------- */
  failNext = 1;
  const p1 = (await api("POST", `/api/workspaces/${ws}/pages`, {
    token: A.token, body: { parentId: null, title: "第一页" },
  })).data.page;
  await waitFor("page.created 重试送达", () =>
    gotEvent("page.created", (d) => d.pageId === p1.id).length >= 2);
  const createdHits = gotEvent("page.created", (d) => d.pageId === p1.id);
  check("500 后重试同一 body 送达", createdHits.length === 2 && createdHits[0].raw === createdHits[1].raw);
  const expectSig = "sha256=" + createHmac("sha256", SECRET).update(createdHits[1].raw).digest("hex");
  check("HMAC 签名头正确", createdHits[1].headers["x-xingxing-signature"] === expectSig);
  check("事件头 + 信封字段",
    createdHits[1].headers["x-xingxing-event"] === "page.created" &&
    createdHits[1].json.workspaceId === ws &&
    typeof createdHits[1].json.timestamp === "number" &&
    createdHits[1].json.data.title === "第一页");
  r = await waitFor("投递记录 success", async () => {
    const d = await api("GET", `/api/workspaces/${ws}/webhook-deliveries?limit=10`, { token: A.token });
    const row = d.data.deliveries.find((x) => x.eventType === "page.created");
    return row?.status === "success" ? row : null;
  });
  check("投递日志 attempts=2 状态 success", r.attempts === 2 && r.lastStatusCode === 200, JSON.stringify(r));

  /* ---------- page.updated / comment.created ---------- */
  await api("PUT", `/api/pages/${p1.id}/doc`, { token: A.token, body: { content: para("正文") } });
  await waitFor("PUT doc 触发 page.updated", () =>
    gotEvent("page.updated", (d) => d.pageId === p1.id && d.doc === true).length >= 1);
  check("PUT doc 触发 page.updated", true);
  await api("PATCH", `/api/pages/${p1.id}`, { token: A.token, body: { title: "第一页改名" } });
  await waitFor("PATCH 触发 page.updated", () =>
    gotEvent("page.updated", (d) => d.pageId === p1.id && d.title === "第一页改名").length >= 1);
  check("PATCH 触发 page.updated 带新标题", true);

  const c1 = await api("POST", `/api/pages/${p1.id}/comments`, {
    token: B.token, body: { body: "第一条评论" },
  });
  const threadId = c1.data.thread.id;
  await api("POST", `/api/pages/${p1.id}/comments/${threadId}/replies`, {
    token: A.token, body: { body: "回复一下" },
  });
  await waitFor("comment.created 两条", () =>
    gotEvent("comment.created", (d) => d.pageId === p1.id).length >= 2);
  const commentHits = gotEvent("comment.created", (d) => d.pageId === p1.id);
  check("评论+回复各触发 comment.created",
    commentHits.some((x) => x.json.data.body === "第一条评论") &&
    commentHits.some((x) => x.json.data.body === "回复一下" && x.json.data.reply === true));

  /* ---------- test ping ---------- */
  r = await api("POST", `/api/webhooks/${hookId}/test`, { token: A.token, body: {} });
  check("test 返回 deliveryId", r.status === 200 && typeof r.data.deliveryId === "string");
  await waitFor("ping 送达", () => gotEvent("ping").length >= 1);
  check("ping 事件送达且 delivery 头对齐",
    gotEvent("ping")[0].headers["x-xingxing-delivery"] === r.data.deliveryId);

  /* ---------- 重试耗尽 → failed ---------- */
  alwaysFail = true;
  const p2 = (await api("POST", `/api/workspaces/${ws}/pages`, {
    token: A.token, body: { parentId: null, title: "注定失败页" },
  })).data.page;
  const failedRow = await waitFor("投递最终 failed", async () => {
    const d = await api("GET", `/api/workspaces/${ws}/webhook-deliveries?limit=10`, { token: A.token });
    const row = d.data.deliveries.find(
      (x) => x.eventType === "page.created" && x.payload?.data?.pageId === p2.id);
    return row?.status === "failed" ? row : null;
  });
  alwaysFail = false;
  check("重试耗尽 attempts=4（首发+3 重试）状态 failed",
    failedRow.attempts === 4 && failedRow.lastStatusCode === 500 &&
    gotEvent("page.created", (d) => d.pageId === p2.id).length === 4,
    `attempts=${failedRow.attempts}`);

  /* ---------- enabled=false 不派发 ---------- */
  await api("PATCH", `/api/webhooks/${hookId}`, { token: A.token, body: { enabled: false } });
  const p3 = (await api("POST", `/api/workspaces/${ws}/pages`, {
    token: A.token, body: { parentId: null, title: "静默页" },
  })).data.page;
  await sleep(500);
  check("禁用后不派发", gotEvent("page.created", (d) => d.pageId === p3.id).length === 0);
  await api("PATCH", `/api/webhooks/${hookId}`, { token: A.token, body: { enabled: true } });

  /* ---------- 自动化 ---------- */
  const dbPage = (await api("POST", `/api/workspaces/${ws}/pages`, {
    token: A.token, body: { parentId: null, title: "任务库", kind: "database" },
  })).data.page;
  let dbData = (await api("GET", `/api/pages/${dbPage.id}/database`, { token: A.token })).data.database;
  const statusProp = dbData.def.properties.find((p) => p.type === "select");
  const dateProp = dbData.def.properties.find((p) => p.type === "date");
  const doingId = statusProp.options.find((o) => o.name === "进行中").id;
  const doneId = statusProp.options.find((o) => o.name === "已完成").id;
  // 加一个「优先级」单选列，验 set_property 按选项名落库换 id
  const prioProp = {
    id: "prio-prop", name: "优先级", type: "select", width: 120, hidden: false,
    options: [
      { id: "prio-high", name: "高", color: "red" },
      { id: "prio-low", name: "低", color: "gray" },
    ],
  };
  await api("PUT", `/api/pages/${dbPage.id}/database`, {
    token: A.token,
    body: { def: { ...dbData.def, properties: [...dbData.def.properties, prioProp] } },
  });

  r = await api("POST", `/api/workspaces/${ws}/automation-rules`, {
    token: B.token,
    body: { databaseId: dbPage.id, name: "越权规则", trigger: { propertyId: statusProp.id, toValue: "已完成" }, actions: [{ type: "comment", text: "x" }] },
  });
  check("member 建规则 403（admin 可写）", r.status === 403);
  r = await api("POST", `/api/workspaces/${ws}/automation-rules`, {
    token: A.token,
    body: {
      databaseId: dbPage.id, name: "完成通知",
      trigger: { propertyId: statusProp.id, toValue: "已完成" }, // 选项名触发
      actions: [
        { type: "comment", text: "任务完成了" },
        { type: "set_property", propertyId: dateProp.id, value: "2026-12-31" },
        { type: "set_property", propertyId: "prio-prop", value: "高" }, // 选项名落库
        { type: "webhook" },
      ],
    },
  });
  check("建自动化规则", r.status === 201 && r.data.rule.name === "完成通知", `status=${r.status}`);
  const rule1Id = r.data.rule.id;
  // 规则2 盯日期：规则1 改日期若递归触发规则，会打出这条评论（防递归验证）
  r = await api("POST", `/api/workspaces/${ws}/automation-rules`, {
    token: A.token,
    body: {
      databaseId: dbPage.id, name: "日期哨兵",
      trigger: { propertyId: dateProp.id, toValue: "2026-12-31" },
      actions: [{ type: "comment", text: "日期到了" }],
    },
  });
  const rule2Id = r.data.rule.id;
  r = await api("GET", `/api/workspaces/${ws}/automation-rules`, { token: B.token });
  check("member 可读规则列表", r.status === 200 && r.data.rules.length === 2);
  r = await api("POST", `/api/workspaces/${ws}/automation-rules`, {
    token: A.token,
    body: { databaseId: dbPage.id, trigger: { propertyId: statusProp.id, toValue: "已完成" }, actions: [{ type: "webhook", url: "https://example.com" }] },
  });
  check("webhook 动作带 url 400（只走工作区 webhook）", r.status === 400);

  const row = (await api("POST", `/api/pages/${dbPage.id}/rows`, {
    token: A.token, body: { title: "写周报" },
  })).data.page;
  const getRowValues = async () => {
    const d = (await api("GET", `/api/pages/${dbPage.id}/database`, { token: A.token })).data.database;
    return d.rows.find((x) => x.page.id === row.id).values;
  };
  const putValues = (values) =>
    api("PUT", `/api/rows/${row.id}/values`, { token: A.token, body: { values } });
  const getLogs = async () =>
    (await api("GET", `/api/workspaces/${ws}/automation-logs?limit=50`, { token: A.token })).data.logs;
  const getRowComments = async () => {
    const d = (await api("GET", `/api/pages/${row.id}/comments`, { token: A.token })).data;
    return d.threads.flatMap((t) => t.comments);
  };

  await putValues({ [statusProp.id]: doingId });
  await sleep(500);
  check("状态=进行中不触发", (await getLogs()).length === 0 && (await getRowComments()).length === 0);
  await waitFor("database.row_changed 送达", () =>
    gotEvent("database.row_changed", (d) => d.rowPageId === row.id).length >= 1);
  check("行值变更触发 database.row_changed", true);

  await putValues({ [statusProp.id]: doneId });
  await waitFor("自动化评论出现", async () =>
    (await getRowComments()).some((c) => c.body === "任务完成了"));
  const comments1 = await getRowComments();
  check("状态→已完成（选项名匹配）触发评论，作者=规则创建者",
    comments1.length === 1 && comments1[0].authorId === A.id);
  const values1 = await getRowValues();
  check("set_property 改日期 + 优先级按选项名落 id",
    values1[dateProp.id] === "2026-12-31" && values1["prio-prop"] === "prio-high",
    JSON.stringify(values1));
  await waitFor("automation.triggered 送达", () =>
    gotEvent("automation.triggered", (d) => d.ruleId === rule1Id).length >= 1);
  check("webhook 动作经工作区派发 automation.triggered", true);
  const logs1 = await getLogs();
  check("自动化日志 success 且 detail 记各动作",
    logs1.length === 1 && logs1[0].status === "success" &&
    logs1[0].detail.includes("comment:ok") && logs1[0].detail.includes("webhook:ok"),
    JSON.stringify(logs1[0]));
  await sleep(500);
  check("自动化改值不递归触发其他规则（深度 1）",
    !(await getRowComments()).some((c) => c.body === "日期到了") &&
    (await getLogs()).length === 1);

  // 同值重复 PUT 不再触发（旧值已等于 toValue）
  await putValues(await getRowValues());
  await sleep(500);
  check("同值重复写不重复触发", (await getLogs()).length === 1);
  // 离开再回来重新触发
  await putValues({ ...(await getRowValues()), [statusProp.id]: doingId });
  await sleep(300);
  await putValues({ ...(await getRowValues()), [statusProp.id]: doneId });
  await waitFor("二次触发日志", async () => (await getLogs()).length === 2);
  check("离开目标值再回来重新触发", true);

  // 禁用规则不触发；删规则后日志保留
  await api("PATCH", `/api/automation-rules/${rule1Id}`, { token: A.token, body: { enabled: false } });
  await putValues({ ...(await getRowValues()), [statusProp.id]: doingId });
  await sleep(300);
  await putValues({ ...(await getRowValues()), [statusProp.id]: doneId });
  await sleep(500);
  check("禁用规则不触发", (await getLogs()).length === 2);
  await api("DELETE", `/api/automation-rules/${rule1Id}`, { token: A.token });
  await api("DELETE", `/api/automation-rules/${rule2Id}`, { token: A.token });
  const logsAfterDelete = await getLogs();
  check("删规则后日志保留（rule_id 置空）",
    logsAfterDelete.length === 2 && logsAfterDelete.every((l) => l.ruleId === null));

  /* ---------- 向量 ---------- */
  r = await api("POST", `/api/pages/${p1.id}/embeddings`, {
    token: A.token,
    body: {
      model: "test-model",
      chunks: [
        { text: "苹果香蕉水果", embedding: [1, 0, 0] },
        { text: "汽车火车交通", embedding: [0, 1, 0] },
      ],
    },
  });
  check("写入页面向量块", r.status === 200 && r.data.chunks === 2);
  await api("POST", `/api/pages/${p2.id}/embeddings`, {
    token: A.token,
    body: { model: "test-model", chunks: [{ text: "苹果手机", embedding: [0.9, 0.1, 0] }] },
  });
  r = await api("GET", `/api/workspaces/${ws}/embeddings/status`, { token: A.token });
  check("向量状态 页数/块数/模型",
    r.data.pages === 2 && r.data.chunks === 3 && r.data.model === "test-model",
    JSON.stringify(r.data));
  r = await api("POST", `/api/workspaces/${ws}/embeddings/search`, {
    token: A.token, body: { embedding: [1, 0, 0], limit: 2 },
  });
  check("余弦搜索排序（最像在前、score≈1）",
    r.data.hits.length === 2 && r.data.hits[0].pageId === p1.id &&
    Math.abs(r.data.hits[0].score - 1) < 1e-9 && r.data.hits[1].pageId === p2.id,
    JSON.stringify(r.data.hits));
  r = await api("POST", `/api/pages/${p1.id}/embeddings`, {
    token: A.token,
    body: { model: "m", chunks: [
      { text: "a", embedding: [1, 0] }, { text: "b", embedding: [1, 0, 0] },
    ] },
  });
  check("块间维度不一致 400", r.status === 400);
  r = await api("POST", `/api/pages/${p1.id}/embeddings`, {
    token: C.token, body: { model: "m", chunks: [{ text: "x", embedding: [1, 0, 0] }] },
  });
  check("viewer 写向量 403（member 权限）", r.status === 403);

  // 私有页向量：他人（含 owner）搜索不可见，本人可见
  const priv = (await api("POST", `/api/workspaces/${ws}/pages`, {
    token: B.token, body: { parentId: null, title: "B的私密页" },
  })).data.page;
  await api("PUT", `/api/pages/${priv.id}/permissions`, {
    token: B.token, body: { visibility: "private", grants: [] },
  });
  await api("POST", `/api/pages/${priv.id}/embeddings`, {
    token: B.token,
    body: { model: "test-model", chunks: [{ text: "绝密向量内容", embedding: [1, 0, 0] }] },
  });
  r = await api("POST", `/api/workspaces/${ws}/embeddings/search`, {
    token: A.token, body: { embedding: [1, 0, 0], limit: 10 },
  });
  check("私有页向量他人搜索不可见", !r.data.hits.some((h) => h.pageId === priv.id));
  r = await api("POST", `/api/workspaces/${ws}/embeddings/search`, {
    token: B.token, body: { embedding: [1, 0, 0], limit: 10 },
  });
  check("私有页向量本人搜索可见", r.data.hits.some((h) => h.pageId === priv.id));
  r = await api("GET", `/api/workspaces/${ws}/embeddings/status`, { token: A.token });
  check("状态计数不含无权私有页", r.data.pages === 2 && r.data.chunks === 3, JSON.stringify(r.data));

  // 全量替换 + 删除
  await api("POST", `/api/pages/${p2.id}/embeddings`, {
    token: A.token,
    body: { model: "test-model", chunks: [{ text: "换成交通", embedding: [0, 1, 0] }] },
  });
  r = await api("POST", `/api/workspaces/${ws}/embeddings/search`, {
    token: A.token, body: { embedding: [1, 0, 0], limit: 10 },
  });
  check("整页全量替换后旧块不再命中高分",
    !r.data.hits.some((h) => h.pageId === p2.id && h.score > 0.5));
  r = await api("DELETE", `/api/pages/${p2.id}/embeddings`, { token: A.token });
  check("删除页面向量", r.status === 200 && r.data.deleted === 1);
  r = await api("POST", `/api/workspaces/${ws}/embeddings/search`, {
    token: A.token, body: { embedding: [0, 0, 0], limit: 5 },
  });
  check("零向量查询返回空", r.status === 200 && r.data.hits.length === 0);

  /* ---------- page.deleted：软删 + 硬删 ---------- */
  await api("PATCH", `/api/pages/${p1.id}`, { token: A.token, body: { deletedAt: Date.now() } });
  await waitFor("软删 page.deleted", () =>
    gotEvent("page.deleted", (d) => d.pageId === p1.id).length >= 1);
  check("PATCH 软删触发 page.deleted", true);
  await api("DELETE", `/api/pages/${p3.id}`, { token: A.token });
  await waitFor("硬删 page.deleted", () =>
    gotEvent("page.deleted", (d) => d.pageId === p3.id).length >= 1);
  check("DELETE 硬删触发 page.deleted", true);
  r = await api("GET", `/api/workspaces/${ws}/webhook-deliveries?limit=5`, { token: B.token });
  check("member 看投递日志 403", r.status === 403);
} catch (e) {
  check("测试流程异常", false, String(e?.message ?? e));
} finally {
  server.kill("SIGTERM");
  receiver.close();
  await sleep(800);
  rmSync(dataDir, { recursive: true, force: true });
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} PASS`);
process.exit(failed.length ? 1 : 0);
