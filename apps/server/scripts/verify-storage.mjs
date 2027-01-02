// 存储管理验收（性能专项第2段C）：分类盘点/孤儿附件回收（含宽限与
// 跨工作区共享文件）/过期快照/回收站清理与保留天数/版本上限 50/
// 搜索与向量索引重建入口/权限（member 与 API Key 不可清理）。
// 用法：先 npm run build:server，再 node apps/server/scripts/verify-storage.mjs
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const PORT = 33231;
const BASE = `http://127.0.0.1:${PORT}`;
const dataDir = mkdtempSync(path.join(tmpdir(), "migu-storage-"));
const attachDir = path.join(dataDir, "attachments");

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
    ATTACHMENT_DIR: attachDir,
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
  return { status: r.status, data: await r.json().catch(() => ({})) };
}
async function upload(wsId, token, bytes, mime = "application/octet-stream") {
  const r = await fetch(`${BASE}/api/workspaces/${wsId}/attachments`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": mime },
    body: bytes,
  });
  const data = await r.json().catch(() => ({}));
  if (r.status >= 300) throw new Error(`upload ${r.status}: ${JSON.stringify(data)}`);
  return { status: r.status, data };
}
const para = (text) => ({
  id: Math.random().toString(36).slice(2),
  type: "paragraph",
  props: {},
  content: [{ type: "text", text, styles: {} }],
  children: [],
});
const cat = (storage, key) => storage.categories.find((c) => c.key === key);

try {
  await waitHealth();
  const reg1 = await api("POST", "/api/auth/register", {
    body: { email: "owner@storage.dev", password: "password-1" },
  });
  const t1 = reg1.data.tokens.accessToken;
  const wsId = reg1.data.user.workspaceId;
  const reg2 = await api("POST", "/api/auth/register", {
    body: { email: "member@storage.dev", password: "password-1" },
  });
  const t2 = reg2.data.tokens.accessToken;
  const ws2Id = reg2.data.user.workspaceId;
  await api("POST", `/api/workspaces/${wsId}/members`, {
    token: t1, body: { email: "member@storage.dev", role: "member" },
  });

  // 页面 A：正文引用附件 + 剪藏快照附件
  const pageA = (await api("POST", `/api/workspaces/${wsId}/pages`, {
    token: t1, body: { title: "存储验收页" },
  })).data.page;
  const img = await upload(wsId, t1, Buffer.alloc(3000, 7), "application/octet-stream");
  const imgId = img.data.attachment.id;
  await api("PUT", `/api/pages/${pageA.id}/doc`, {
    token: t1,
    body: { content: [para(`正文引用附件 /api/attachments/${imgId} 紫石英标记`)] },
  });
  const snap = await upload(wsId, t1, Buffer.alloc(5000, 9), "text/html");
  const snapId = snap.data.attachment.id;
  await api("PATCH", `/api/pages/${pageA.id}`, {
    token: t1, body: { snapshotAttachmentId: snapId },
  });
  // 孤儿附件（上传后从未引用）
  const orphan = await upload(wsId, t1, Buffer.alloc(4000, 3));
  // 回收站页 B
  const pageB = (await api("POST", `/api/workspaces/${wsId}/pages`, {
    token: t1, body: { title: "待清回收站页" },
  })).data.page;
  await api("PUT", `/api/pages/${pageB.id}/doc`, {
    token: t1, body: { content: [para("回收站里的正文".repeat(50))] },
  });
  await api("PATCH", `/api/pages/${pageB.id}`, {
    token: t1, body: { deletedAt: Date.now() },
  });
  // 版本上限：连打 55 版只留 50
  const pageC = (await api("POST", `/api/workspaces/${wsId}/pages`, {
    token: t1, body: { title: "版本页" },
  })).data.page;
  await api("PUT", `/api/pages/${pageC.id}/doc`, {
    token: t1, body: { content: [para("版本内容")] },
  });
  for (let i = 0; i < 55; i++) {
    await api("POST", `/api/pages/${pageC.id}/versions`, { token: t1, body: {} });
  }
  const versions = await api("GET", `/api/pages/${pageC.id}/versions`, { token: t1 });
  check("版本历史上限 50 生效", versions.data.versions.length === 50,
    `versions=${versions.data.versions.length}`);
  // 向量索引一条
  await api("POST", `/api/pages/${pageA.id}/embeddings`, {
    token: t1,
    body: { model: "test-embed", chunks: [{ text: "块文本", embedding: [0.1, 0.2, 0.3] }] },
  });

  const stats1 = (await api("GET", `/api/workspaces/${wsId}/storage`, { token: t1 })).data.storage;
  check("盘点分类齐全", ["docs", "trash", "versions", "snapshots", "attachments",
    "orphans", "searchIndex", "embeddings", "comments", "yjs", "databases"]
    .every((k) => cat(stats1, k)), `total=${stats1.totalBytes}`);
  check("回收站计数", cat(stats1, "trash").count === 1 && cat(stats1, "trash").bytes > 0,
    JSON.stringify(cat(stats1, "trash")));
  check("孤儿附件识别", cat(stats1, "orphans").count === 1 && cat(stats1, "orphans").bytes === 4000,
    JSON.stringify(cat(stats1, "orphans")));
  check("快照与被引用附件分开计",
    cat(stats1, "snapshots").bytes === 5000 && cat(stats1, "attachments").bytes === 3000,
    `snap=${cat(stats1, "snapshots").bytes} att=${cat(stats1, "attachments").bytes}`);
  check("向量/搜索索引占用", cat(stats1, "embeddings").count === 1
    && cat(stats1, "searchIndex").bytes > 0 && stats1.postingsCount > 0);
  check("表大小 API", Array.isArray(stats1.tables) && stats1.dbTotalBytes > 0
    && stats1.tables.some((t) => t.name === "search_postings"));
  check("总量=分类和",
    stats1.totalBytes === stats1.categories.reduce((s, c) => s + c.bytes, 0));
  check("快照保留默认关+回收站保留展示既有值30", stats1.settings.snapshotRetentionDays === null
    && stats1.trashRetentionDays === 30);

  const memberStats = await api("GET", `/api/workspaces/${wsId}/storage`, { token: t2 });
  check("member 无权看存储盘点 403", memberStats.status === 403);
  const key = await api("POST", "/api/api-keys", {
    token: t1, body: { name: "storage-test", scope: "write", workspaceId: wsId },
  });
  const keyCleanup = await api("POST", `/api/workspaces/${wsId}/storage/cleanup`, {
    token: key.data.secret, body: { trash: true },
  });
  check("API Key 不可清理 403", keyCleanup.status === 403);

  // 孤儿宽限：默认 24h 不删刚上传的；显式 0 才删
  const grace = await api("POST", `/api/workspaces/${wsId}/storage/cleanup`, {
    token: t1, body: { orphanAttachments: true },
  });
  check("孤儿宽限期内保留", grace.data.result.orphans.count === 0
    && grace.data.result.orphans.keptInGrace === 1,
    JSON.stringify(grace.data.result.orphans));
  const swept = await api("POST", `/api/workspaces/${wsId}/storage/cleanup`, {
    token: t1, body: { orphanAttachments: true, orphanGraceHours: 0 },
  });
  check("孤儿回收（宽限 0）", swept.data.result.orphans.count === 1
    && swept.data.result.orphans.bytes === 4000
    && cat(swept.data.storage, "orphans").count === 0);
  const imgUrl = await api("GET", `/api/attachments/${imgId}/url`, { token: t1 });
  check("被引用附件未误删", imgUrl.status === 200);

  // 跨工作区同 sha 共享文件：一边回收孤儿不删另一边的文件
  const shared = Buffer.alloc(2000, 42);
  await upload(wsId, t1, shared);
  const shared2 = await upload(ws2Id, t2, shared);
  await api("POST", `/api/workspaces/${wsId}/storage/cleanup`, {
    token: t1, body: { orphanAttachments: true, orphanGraceHours: 0 },
  });
  const dl = await fetch(BASE + shared2.data.attachment.url);
  check("共享 sha 文件不误删", dl.status === 200 && (await dl.arrayBuffer()).byteLength === 2000);

  // 过期快照：解除引用 + 同轮孤儿回收，正文保留
  const expired = await api("POST", `/api/workspaces/${wsId}/storage/cleanup`, {
    token: t1,
    body: { expiredSnapshots: true, snapshotMaxAgeDays: 0, orphanAttachments: true, orphanGraceHours: 0 },
  });
  check("过期快照清理", expired.data.result.snapshots.pages === 1
    && cat(expired.data.storage, "snapshots").count === 0
    && cat(expired.data.storage, "orphans").count === 0,
    JSON.stringify(expired.data.result));
  const pagesAfter = await api("GET", `/api/workspaces/${wsId}/pages`, { token: t1 });
  const aAfter = pagesAfter.data.pages.find((p) => p.id === pageA.id);
  check("快照引用已解除", aAfter.snapshotAttachmentId === null);

  // 回收站一键清理
  const trashClean = await api("POST", `/api/workspaces/${wsId}/storage/cleanup`, {
    token: t1, body: { trash: true },
  });
  check("回收站一键清理", trashClean.data.result.trash.pages === 1
    && cat(trashClean.data.storage, "trash").count === 0);

  // 快照保留设置：非法值 400、开启回显、可关闭（回收站保留走既有
  // 实例级机制，存储设置不再设第二套开关）
  const badDays = await api("PUT", `/api/workspaces/${wsId}/storage/settings`, {
    token: t1, body: { snapshotRetentionDays: 0 },
  });
  check("保留天数非法值 400", badDays.status === 400);
  const setRet = await api("PUT", `/api/workspaces/${wsId}/storage/settings`, {
    token: t1, body: { snapshotRetentionDays: 90 },
  });
  check("开启快照保留回显设置", setRet.data.settings.snapshotRetentionDays === 90,
    JSON.stringify(setRet.data.settings));
  const offRet = await api("PUT", `/api/workspaces/${wsId}/storage/settings`, {
    token: t1, body: { snapshotRetentionDays: null },
  });
  check("保留天数可关闭", offRet.data.settings.snapshotRetentionDays === null);

  // 索引重建入口
  const searchBefore = await api("GET",
    `/api/workspaces/${wsId}/search?q=${encodeURIComponent("紫石英")}`, { token: t1 });
  const rebuild = await api("POST", `/api/workspaces/${wsId}/storage/rebuild-index`, {
    token: t1, body: { kind: "search" },
  });
  const searchAfter = await api("GET",
    `/api/workspaces/${wsId}/search?q=${encodeURIComponent("紫石英")}`, { token: t1 });
  check("搜索索引重建后仍可搜", rebuild.data.ok === true && rebuild.data.pages >= 2
    && searchBefore.data.hits.length > 0 && searchAfter.data.hits.length > 0,
    `pages=${rebuild.data.pages} ms=${rebuild.data.ms}`);
  const rebuildEmb = await api("POST", `/api/workspaces/${wsId}/storage/rebuild-index`, {
    token: t1, body: { kind: "embeddings" },
  });
  check("向量索引重建入口（清空待重嵌）", rebuildEmb.data.clearedChunks === 1
    && cat(rebuildEmb.data.storage, "embeddings").count === 0);
} catch (e) {
  console.error("ERROR", e, serverLog.slice(-1000));
  results.push({ name: "fatal", ok: false });
} finally {
  server.kill("SIGTERM");
  await new Promise((r) => setTimeout(r, 500));
  rmSync(dataDir, { recursive: true, force: true });
}
const passed = results.filter((r) => r.ok).length;
console.log(`\nverify-storage: ${passed}/${results.length} passed`);
process.exit(passed === results.length ? 0 : 1);
