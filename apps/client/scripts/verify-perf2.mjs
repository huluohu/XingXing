// 性能优化二期验收（§1.1 期 B 增量保存 / §2.1 索引并行 /
// §3.2 版本压缩 / §3.3 孤儿后台化 / §2.2 拼音缓存）：
// 数据完整性优先——增量增删移、基线冲突退整页、并发合并、
// 版本增量链+修剪物化+旧数据直读、索引最近优先可搜、
// 盘点缓存与强制刷新、孤儿清理不误删引用。
// 用法：先 npm run build && npm run build:server，再 node 本脚本。
import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

let chromium;
try {
  ({ chromium } = createRequire(import.meta.url)("playwright"));
} catch {
  const anchor =
    process.env.PLAYWRIGHT_ANCHOR || "/home/hatch/workspace/verify-lab/anchor.js";
  ({ chromium } = createRequire(anchor)("playwright"));
}
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const PORT = 4191;
const BASE = `http://127.0.0.1:${PORT}`;
const SRV_PORT = 33299;
const SRV = `http://127.0.0.1:${SRV_PORT}`;

const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? " — " + detail : ""}`);
};

let server = null;
let serverLog = "";
function startPreview() {
  serverLog = "";
  server = spawn(
    path.join(root, "node_modules/.bin/vite"),
    ["preview", "--port", String(PORT), "--strictPort", "--host", "127.0.0.1", "--bypass-lock"],
    { cwd: path.join(root, "apps/client"), detached: true },
  );
  server.stdout?.on("data", (d) => { serverLog += d; });
  server.stderr?.on("data", (d) => { serverLog += d; });
  server.on("error", (e) => { serverLog += String(e); });
}
async function waitPreview() {
  for (let attempt = 0; attempt < 2; attempt++) {
    startPreview();
    for (let i = 0; i < 120; i++) {
      try {
        const r = await fetch(BASE, { signal: AbortSignal.timeout(2000) });
        if (r.ok) return;
      } catch {}
      if (server.exitCode !== null) break;
      await new Promise((r) => setTimeout(r, 500));
    }
    try { process.kill(-server.pid, "SIGTERM"); } catch {}
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error(`preview server not up: ${serverLog.slice(-500)}`);
}

const uid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
let browser;
let page;
const dataDir = mkdtempSync(path.join(tmpdir(), "xx-perf2-srv-"));
let srv = null;
try {
  await waitPreview();
  browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  page = await ctx.newPage();
  page.on("pageerror", (e) => console.log("PAGEERROR", e.message.slice(0, 300)));
  page.on("console", (m) => {
    if (m.type() === "warning" || m.type() === "error") {
      console.log("CONSOLE", m.type(), m.text().slice(0, 300));
    }
  });
  await page.goto(BASE, { waitUntil: "commit" });
  await page.waitForFunction(() => window.__xxStorage, null, { timeout: 60000 });

  /* ---------- 单机增量保存 + 版本压缩 ---------- */
  const local = await page.evaluate(async (uidFn) => {
    const uid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
    const s = window.__xxStorage;
    let ws = null;
    for (let i = 0; i < 100 && !ws; i++) {
      try { ws = await s.getWorkspace(); } catch {}
      if (!ws) await new Promise((r) => setTimeout(r, 300));
    }
    if (!ws) ws = await s.createWorkspace("二期验收");
    const pageMeta = await s.createPage({ workspaceId: ws.id, parentId: null, title: "增量大页" });
    const block = (i, text) => ({
      id: uid(800000 + i), type: "paragraph", props: {},
      content: [{ type: "text", text: text ?? `第${i}块正文内容用于增量保存验收`, styles: {} }],
      children: [],
    });
    const N = 3000;
    let content = Array.from({ length: N }, (_, i) => block(i));
    await s.savePageDoc({ pageId: pageMeta.id, content, yjsState: null, updatedAt: Date.now() });
    const idb = await new Promise((resolve, reject) => {
      const req = indexedDB.open("xingxing");
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    const getAll = (store, index, key) => new Promise((resolve, reject) => {
      const os = idb.transaction(store).objectStore(store);
      const req = index ? os.index(index).getAll(key) : os.getAll();
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    const getOne = (store, key) => new Promise((resolve, reject) => {
      const req = idb.transaction(store).objectStore(store).get(key);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    const docRec = await getOne("docs", pageMeta.id);
    const blockRows = await getAll("doc_blocks", "by-page", pageMeta.id);

    // 单块修改（其余块引用不变，同大页分段编辑形态）：测增量保存耗时
    const doc1 = await s.getPageDoc(pageMeta.id);
    content = doc1.content.slice();
    content[1500] = block(1500, "改动块MARK1");
    const t0 = performance.now();
    await s.savePageDoc({ pageId: pageMeta.id, content, yjsState: null, updatedAt: Date.now() });
    const saveMs = performance.now() - t0;
    const doc2 = await s.getPageDoc(pageMeta.id);
    const textOf = (c, i) => c[i]?.content?.[0]?.text;
    const editOk = doc2.content.length === N && textOf(doc2.content, 1500) === "改动块MARK1"
      && textOf(doc2.content, 0).includes("第0块") && textOf(doc2.content, N - 1).includes(`第${N - 1}块`);

    // 增删移：删首块、尾部加块、把第 10 块移到第 20 位
    content = doc2.content.slice();
    const moved = content[10];
    content.splice(10, 1);
    content.splice(20, 0, moved);
    content = content.slice(1);
    content.push(block(9000, "新增尾块TAIL"));
    await s.savePageDoc({ pageId: pageMeta.id, content, yjsState: null, updatedAt: Date.now() });
    const doc3 = await s.getPageDoc(pageMeta.id);
    const structOk = doc3.content.length === N
      && textOf(doc3.content, N - 1) === "新增尾块TAIL"
      && !doc3.content.some((b) => b.id === uid(800000))
      && doc3.content[19].id === uid(800010);
    const blockRows2 = await getAll("doc_blocks", "by-page", pageMeta.id);

    // 版本：12 版小改动（增量链 + 周期全量），逐版恢复校验
    let cur = doc3.content;
    const versionTexts = [];
    for (let v = 0; v < 12; v++) {
      cur = cur.slice();
      cur[100] = { ...cur[100], content: [{ type: "text", text: `版本标记V${v}`, styles: {} }] };
      await s.savePageDoc({ pageId: pageMeta.id, content: cur, yjsState: null, updatedAt: Date.now() });
      const meta = await s.createVersion(pageMeta.id);
      versionTexts.push({ id: meta.id, expect: `版本标记V${v}` });
    }
    let versionsOk = true;
    for (const vt of versionTexts) {
      const ver = await s.getVersion(vt.id);
      if (!ver || ver.content[100]?.content?.[0]?.text !== vt.expect
        || ver.content.length !== N) versionsOk = false;
    }
    const versionRows = await getAll("page_versions", "by-page", pageMeta.id);
    const gzBytes = versionRows.reduce((a, r) => a + (r.gz?.byteLength ?? 0), 0);
    const rawBytes = JSON.stringify(cur).length;
    const formats = versionRows.map((r) => r.format);

    // 旧数据直读：手工塞一条旧内联版本
    const legacyId = uid(810000);
    await new Promise((resolve, reject) => {
      const tx = idb.transaction("page_versions", "readwrite");
      tx.objectStore("page_versions").put({
        id: legacyId, pageId: pageMeta.id, title: "旧版", chars: 4,
        createdAt: Date.now() - 100000,
        content: [block(1, "旧版内容LEGACY")],
      });
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
    });
    const legacy = await s.getVersion(legacyId);
    const legacyOk = legacy?.content?.[0]?.content?.[0]?.text === "旧版内容LEGACY";

    // 修剪：再打 45 版（共 >50），保留 50 且最旧保留版可恢复
    for (let v = 12; v < 57; v++) {
      cur = cur.slice();
      cur[100] = { ...cur[100], content: [{ type: "text", text: `版本标记V${v}`, styles: {} }] };
      await s.savePageDoc({ pageId: pageMeta.id, content: cur, yjsState: null, updatedAt: Date.now() });
      await s.createVersion(pageMeta.id);
    }
    const listed = await s.listVersions(pageMeta.id);
    const oldestKept = await s.getVersion(listed[listed.length - 1].id);
    const pruneOk = listed.length === 50
      && oldestKept?.content?.length === N
      && String(oldestKept.content[100]?.content?.[0]?.text).startsWith("版本标记V");

    return {
      wsId: ws.id, pageId: pageMeta.id,
      format2: docRec?.format === 2, blockRowCount: blockRows.length,
      blockRowCount2: blockRows2.length, saveMs, editOk, structOk,
      versionsOk, gzBytes, rawBytes, formats, legacyOk, pruneOk,
      listedCount: listed.length,
    };
  });
  check("大页迁移分块存储", local.format2 && local.blockRowCount === 24,
    `format2=${local.format2} rows=${local.blockRowCount}`);
  check("单块增量保存 <100ms", local.saveMs < 100, `${local.saveMs.toFixed(1)}ms`);
  check("增量编辑内容完整", local.editOk);
  check("增删移增量结构正确", local.structOk && local.blockRowCount2 === 24,
    `rows=${local.blockRowCount2}`);
  check("版本增量链逐版恢复", local.versionsOk, `formats=${local.formats.join(",")}`);
  check("版本压缩占用大降", local.gzBytes / 12 < local.rawBytes * 0.4,
    `12版 gz=${local.gzBytes}B 单版原文≈${local.rawBytes}B`);
  check("旧内联版本直读兼容", local.legacyOk);
  check("版本修剪 50 版且链不断", local.pruneOk, `listed=${local.listedCount}`);

  /* ---------- 索引并行 + 最近优先 ---------- */
  const indexRes = await page.evaluate(async ({ wsId }) => {
    const s = window.__xxStorage;
    const uid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
    const idb = await new Promise((resolve, reject) => {
      const req = indexedDB.open("xingxing");
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    const putAll = (store, rows) => new Promise((resolve, reject) => {
      const tx = idb.transaction(store, "readwrite");
      const os = tx.objectStore(store);
      for (const r of rows) os.put(r);
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
    });
    const now = Date.now();
    const pages = [], docs = [];
    const N = 2500;
    for (let i = 0; i < N; i++) {
      const id = uid(820000 + i);
      pages.push({
        id, workspaceId: wsId, parentId: null, kind: "page", databaseId: null,
        title: `索引页${i}`, icon: null, cover: null, tags: [],
        sortOrder: i, createdAt: now - (N - i) * 1000,
        updatedAt: now - (N - i) * 1000, deletedAt: null,
      });
      docs.push({
        pageId: id, yjsState: null, updatedAt: now,
        content: [{
          id: uid(830000 + i), type: "paragraph", props: {},
          content: [{ type: "text", text: `正文内容编号${i} 性能优化索引验收文本 bucketprefixword`, styles: {} }],
          children: [],
        }],
      });
    }
    for (let i = 0; i < pages.length; i += 1000) await putAll("pages", pages.slice(i, i + 1000));
    for (let i = 0; i < docs.length; i += 1000) await putAll("docs", docs.slice(i, i + 1000));
    const t0 = performance.now();
    const rebuilt = await s.rebuildSearchIndex(wsId);
    const buildMs = performance.now() - t0;
    const stats = window.__xxSearchStats;
    const recentHit = await s.searchPages("索引页2499", 5);
    const oldHit = await s.searchPages("索引页0", 5);
    const pyHit = await s.searchPages("suoyinye", 5);
    // 桶打包回归：拉丁前缀枚举（词表记录）+ 增量改桶（新建/删除）
    const prefixHit = await s.searchPages("bucketpref", 5);
    const incPage = await s.createPage({
      workspaceId: wsId, parentId: null, title: "增量桶页",
    });
    await s.savePageDoc({
      pageId: incPage.id, yjsState: null, updatedAt: Date.now(),
      content: [{
        id: uid(840001), type: "paragraph", props: {},
        content: [{ type: "text", text: "zebraunique 增量词", styles: {} }],
        children: [],
      }],
    });
    const incHit = await s.searchPages("zebrauniq", 5);
    await s.updatePage(incPage.id, { deletedAt: Date.now() });
    const goneHit = await s.searchPages("zebraunique", 5);
    return {
      rebuilt, buildMs, workerCount: stats?.workerCount,
      recentOk: recentHit.some((h) => h.title === "索引页2499"),
      oldOk: oldHit.some((h) => h.title === "索引页0"),
      pyOk: pyHit.length > 0,
      prefixOk: prefixHit.length > 0,
      incOk: incHit.some((h) => h.title === "增量桶页"),
      goneOk: !goneHit.some((h) => h.title === "增量桶页"),
    };
  }, { wsId: local.wsId });
  check("索引全量重建完成", indexRes.rebuilt.pages >= 2500,
    `${indexRes.rebuilt.pages}页 ${indexRes.buildMs.toFixed(0)}ms workers=${indexRes.workerCount}`);
  check("索引最近页可搜", indexRes.recentOk);
  check("索引旧页可搜", indexRes.oldOk);
  check("索引拼音可搜", indexRes.pyOk);
  check("索引拉丁前缀可搜（桶词表）", indexRes.prefixOk);
  check("索引增量新建可搜（改桶）", indexRes.incOk);
  check("索引删除后不可搜（改桶）", indexRes.goneOk);

  /* ---------- 盘点缓存 + 孤儿清理不误删 ---------- */
  const statsRes = await page.evaluate(async ({ wsId, pageId }) => {
    const s = window.__xxStorage;
    const orphanId = await s.putAttachment(new TextEncoder().encode("orphan-bytes").buffer, "text/plain");
    const refId = await s.putAttachment(new TextEncoder().encode("referenced-bytes").buffer, "text/plain");
    // 把引用写进大页一块（增量保存）
    const doc = await s.getPageDoc(pageId);
    const content = doc.content.slice();
    content[200] = {
      ...content[200],
      content: [{ type: "text", text: `引用附件 attachment:${refId}`, styles: {} }],
    };
    await s.savePageDoc({ pageId, content, yjsState: null, updatedAt: Date.now() });
    const t0 = performance.now();
    const first = await s.storageStats(wsId, { force: true });
    const forceMs = performance.now() - t0;
    const t1 = performance.now();
    const cached = await s.storageStats(wsId);
    const cachedMs = performance.now() - t1;
    const cleaned = await s.storageCleanup(wsId, {
      orphanAttachments: true, orphanGraceHours: 0,
    });
    const orphanGone = (await s.getAttachment(orphanId)) === null;
    const refKept = (await s.getAttachment(refId)) !== null;
    return {
      forceMs, cachedMs, statsAt: first.statsAt, cachedAt: cached.statsAt,
      orphansBefore: first.orphans.count,
      cleanedOrphans: cleaned.result.orphans?.count,
      orphanGone, refKept,
    };
  }, { wsId: local.wsId, pageId: local.pageId });
  check("盘点缓存即时返回", statsRes.cachedMs < 300 && statsRes.cachedAt === statsRes.statsAt,
    `force=${statsRes.forceMs.toFixed(0)}ms cached=${statsRes.cachedMs.toFixed(1)}ms`);
  check("孤儿清理删孤儿保引用", statsRes.orphanGone && statsRes.refKept,
    `orphansBefore=${statsRes.orphansBefore} cleaned=${statsRes.cleanedOrphans}`);

  /* ---------- 服务端增量/版本/拼音/盘点 ---------- */
  srv = spawn("node", ["apps/server/dist/index.js"], {
    cwd: root,
    env: {
      ...process.env, PORT: String(SRV_PORT), HOST: "127.0.0.1",
      PGLITE_DATA_DIR: path.join(dataDir, "pglite"),
      ATTACHMENT_DIR: path.join(dataDir, "attachments"),
      ALLOW_REGISTRATION: "1",
    },
    stdio: "ignore", detached: true,
  });
  const api = async (method, p, token, body) => {
    const r = await fetch(SRV + p, {
      method,
      headers: {
        "content-type": "application/json",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = await r.json().catch(() => ({}));
    return { status: r.status, data };
  };
  for (let i = 0; i < 120; i++) {
    try {
      const r = await fetch(`${SRV}/api/health`);
      if (r.ok) break;
    } catch {}
    await new Promise((r) => setTimeout(r, 500));
  }
  const reg = await api("POST", "/api/auth/register", null, {
    email: "perf2@test.local", password: "perf2-password-1", name: "二期验收",
  });
  const token = reg.data.tokens?.accessToken;
  const wsId = reg.data.user?.workspaceId;
  check("服务端注册建工作区", Boolean(token && wsId), `status=${reg.status}`);
  const created = await api("POST", `/api/workspaces/${wsId}/pages`, token, {
    parentId: null, title: "服务端大页", kind: "page",
  });
  const srvPageId = created.data.page.id;
  const block = (i, text) => ({
    id: uid(840000 + i), type: "paragraph", props: {},
    content: [{ type: "text", text: text ?? `服务端第${i}块正文`, styles: {} }],
    children: [],
  });
  const N = 3000;
  const content = Array.from({ length: N }, (_, i) => block(i));
  const put = await api("PUT", `/api/pages/${srvPageId}/doc`, token, { content });
  const baseUpdatedAt = put.data.updatedAt;
  const t0 = performance.now();
  const patch = await api("PATCH", `/api/pages/${srvPageId}/doc/blocks`, token, {
    delta: {
      baseUpdatedAt, upserts: [block(1500, "服务端改动SRV1")], deletes: [], order: null,
    },
  });
  const patchMs = performance.now() - t0;
  const docAfter = await api("GET", `/api/pages/${srvPageId}/doc`, token);
  check("服务端增量保存生效", patch.status === 200
    && docAfter.data.doc.content.length === N
    && docAfter.data.doc.content[1500].content[0].text === "服务端改动SRV1",
    `${patchMs.toFixed(0)}ms`);
  // 并发：基线已变 + deletes → 409；无 deletes → 合并保留服务端块
  const conflict = await api("PATCH", `/api/pages/${srvPageId}/doc/blocks`, token, {
    delta: { baseUpdatedAt, upserts: [], deletes: [uid(840000)], order: null },
  });
  check("并发基线冲突有 deletes 回 409", conflict.status === 409, `status=${conflict.status}`);
  const merge = await api("PATCH", `/api/pages/${srvPageId}/doc/blocks`, token, {
    delta: {
      baseUpdatedAt,
      upserts: [block(9000, "并发新增MERGE")],
      deletes: [],
      order: content.map((b) => b.id),
    },
  });
  const docMerged = await api("GET", `/api/pages/${srvPageId}/doc`, token);
  const mergedTexts = docMerged.data.doc.content.map((b) => b.content?.[0]?.text);
  check("并发增量合并保留双方", merge.status === 200
    && mergedTexts.includes("并发新增MERGE")
    && mergedTexts.includes("服务端改动SRV1")
    && docMerged.data.doc.content.length === N + 1,
    `mergeStatus=${merge.status} len=${docMerged.data.doc?.content?.length}`);
  // 服务端版本压缩链
  let versionOk = true;
  for (let v = 0; v < 3; v++) {
    const cur = docMerged.data.doc.content.slice();
    cur[10] = { ...cur[10], content: [{ type: "text", text: `服务端版本V${v}`, styles: {} }] };
    await api("PUT", `/api/pages/${srvPageId}/doc`, token, { content: cur });
    const ver = await api("POST", `/api/pages/${srvPageId}/versions`, token, {});
    const got = await api("GET", `/api/versions/${ver.data.version.id}`, token);
    if (got.data.version.content[10].content[0].text !== `服务端版本V${v}`) {
      versionOk = false;
    }
  }
  check("服务端版本压缩逐版恢复", versionOk);
  // 快照 gzip 存取 + 旧快照直读
  const snapHtml = `<html><body>${"快照正文SNAP".repeat(2000)}</body></html>`;
  const uploadAtt = async (bytes, mime) => {
    const r = await fetch(`${SRV}/api/workspaces/${wsId}/attachments`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": mime },
      body: bytes,
    });
    return (await r.json()).attachment;
  };
  const gzAtt = await uploadAtt(gzipSync(snapHtml), "text/html+gzip; charset=utf-8");
  await api("PATCH", `/api/pages/${srvPageId}`, token, {
    snapshotAttachmentId: gzAtt.id,
  });
  const snapRes = await fetch(`${SRV}/api/pages/${srvPageId}/snapshot`, {
    headers: { authorization: `Bearer ${token}` },
  });
  const snapText = await snapRes.text();
  const rawAtt = await uploadAtt(Buffer.from(snapHtml), "text/html; charset=utf-8");
  await api("PATCH", `/api/pages/${srvPageId}`, token, {
    snapshotAttachmentId: rawAtt.id,
  });
  const snapRes2 = await fetch(`${SRV}/api/pages/${srvPageId}/snapshot`, {
    headers: { authorization: `Bearer ${token}` },
  });
  check("快照 gzip 解压与旧快照直读",
    snapText === snapHtml && (await snapRes2.text()) === snapHtml,
    `gz=${gzipSync(snapHtml).length}B raw=${Buffer.byteLength(snapHtml)}B`);
  // 拼音搜索（缓存路径二次查询）
  const py1 = await api("GET", `/api/workspaces/${wsId}/search?q=fuwuduan&limit=5`, token);
  const tp0 = performance.now();
  const py2 = await api("GET", `/api/workspaces/${wsId}/search?q=fuwuduan&limit=5`, token);
  const pyMs = performance.now() - tp0;
  check("服务端拼音搜索命中", py1.data.hits?.length > 0 && py2.data.hits?.length > 0,
    `二次 ${pyMs.toFixed(0)}ms`);
  // 盘点缓存
  const st1 = await api("GET", `/api/workspaces/${wsId}/storage`, token);
  const ts0 = performance.now();
  const st2 = await api("GET", `/api/workspaces/${wsId}/storage`, token);
  const stMs = performance.now() - ts0;
  const stForce = await api("GET", `/api/workspaces/${wsId}/storage?force=1`, token);
  check("服务端盘点缓存即时", st2.data.storage.statsAt === st1.data.storage.statsAt
    && stMs < 300 && stForce.data.storage.statsAt >= st1.data.storage.statsAt,
    `cached=${stMs.toFixed(0)}ms`);
} catch (e) {
  check("verify-perf2 执行", false, String(e?.message ?? e).slice(0, 600));
  if (page) await page.screenshot({ path: "/tmp/verify-perf2-fail.png" }).catch(() => {});
} finally {
  if (browser) await browser.close().catch(() => {});
  try { if (server) process.kill(-server.pid, "SIGTERM"); } catch {}
  try { if (srv) process.kill(-srv.pid, "SIGTERM"); } catch {}
  await new Promise((r) => setTimeout(r, 500));
  rmSync(dataDir, { recursive: true, force: true });
}
const failed = results.filter((r) => !r.ok);
console.log(`\nverify-perf2: ${results.length - failed.length}/${results.length} PASS`);
process.exit(failed.length ? 1 : 0);
