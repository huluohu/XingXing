// 万页存储盘点量测（性能专项第2段C）：确定性语料 10000 页 + 5000 行
// （perf-seed.mjs）之上按真实使用比例造齐各分类数据——回收站 500 页、
// 版本历史 2000 页×5 版、评论 5000 条、向量 1000 页×4 块×384 维、
// 剪藏快照 200×200KB（100 天前）、被引用附件 100×500KB、
// 孤儿附件 50×500KB、Yjs 状态 1000 页×10KB——直灌 PGlite 后起服务端，
// 调存储 API 盘点，再一键清理（回收站+孤儿+90 天过期快照）复测对比。
// 用法：先 npm run build:server，再 node apps/server/scripts/perf-storage.mjs
//   PERF_OUT=path.json  结果落盘；PERF_KEEP=1 保留数据目录
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, readdirSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes, createHash, randomUUID } from "node:crypto";
import {
  layout, pageAt, bigPage, databasePage, rowAt, fmtMs, fmtBytes,
} from "../../client/scripts/perf-seed.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const PORT = Number(process.env.PERF_PORT || 33299);
const BASE = `http://127.0.0.1:${PORT}`;
const PAGES = 10000;
const ROWS = 5000;
const lay = layout(PAGES);
const perfTmpBase = process.env.PERF_TMP || path.join(root, ".perf-tmp");
mkdirSync(perfTmpBase, { recursive: true });
const dataDir = mkdtempSync(path.join(perfTmpBase, "migu-perf-storage-"));
const pgliteDir = path.join(dataDir, "pglite");
const attachDir = path.join(dataDir, "attachments");
mkdirSync(attachDir, { recursive: true });

const R = { pages: PAGES, rows: ROWS };
const log = (s) => console.log(s);
log(`[perf-storage] pages=${PAGES} rows=${ROWS} dataDir=${dataDir}`);

let server = null;
let serverLog = "";
function startServer() {
  serverLog = "";
  server = spawn("node", ["apps/server/dist/index.js"], {
    cwd: root,
    env: {
      ...process.env, PORT: String(PORT), HOST: "127.0.0.1",
      PGLITE_DATA_DIR: pgliteDir, ATTACHMENT_DIR: attachDir,
      ALLOW_REGISTRATION: "true", LOG_LEVEL: "silent",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  server.stdout.on("data", (d) => (serverLog += d));
  server.stderr.on("data", (d) => (serverLog += d));
}
async function waitHealth() {
  for (let i = 0; i < 240; i++) {
    try {
      const r = await fetch(`${BASE}/api/health`);
      if (r.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error("server not up\n" + serverLog.slice(-2000));
}
async function stopServer() {
  if (!server) return;
  const exited = new Promise((r) => server.once("exit", r));
  server.kill("SIGTERM");
  await Promise.race([exited, new Promise((r) => setTimeout(r, 10000))]);
  server = null;
}
async function api(method, p, token, body) {
  const r = await fetch(BASE + p, {
    method,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await r.json().catch(() => ({}));
  if (r.status >= 300) throw new Error(`${method} ${p}: ${r.status} ${JSON.stringify(data).slice(0, 200)}`);
  return data;
}
const bodyTextOf = (content) =>
  content.map((b) => b.content?.map((c) => c.text ?? "").join("") ?? "").filter(Boolean).join("\n");
const attachDiskBytes = () =>
  readdirSync(attachDir).reduce((s, f) => s + statSync(path.join(attachDir, f)).size, 0);

const DAY = 24 * 3600 * 1000;
const NOW = Date.now();
const TRASH_N = 500;
const trashIds = new Set();
for (let i = 0; i < TRASH_N; i++) trashIds.add(lay.pageId(PAGES - 1 - i));

let token;
let wsId;
let ownerId;
let rawTextBytes = 0;

try {
  startServer();
  await waitHealth();
  const reg = await api("POST", "/api/auth/register", null, {
    email: "storage@perf.dev", password: "password-p1",
  });
  token = reg.tokens.accessToken;
  wsId = reg.user.workspaceId;
  ownerId = reg.user.id;
  await stopServer();

  /* ---------- 直灌语料 + 各分类数据 ---------- */
  const seedT0 = Date.now();
  const { PGlite } = await import("@electric-sql/pglite");
  const db = new PGlite(pgliteDir);
  await db.waitReady;
  await db.exec("SET synchronous_commit=off");
  const insertChunk = async (table, cols, rows, chunkSize = 200) => {
    for (let s = 0; s < rows.length; s += chunkSize) {
      const part = rows.slice(s, s + chunkSize);
      const values = part.map((_, ri) =>
        `(${cols.map((_, ci) => `$${ri * cols.length + ci + 1}`).join(",")})`).join(",");
      await db.query(
        `INSERT INTO ${table}(${cols.join(",")}) VALUES ${values}`,
        part.flat(),
      );
    }
  };

  // 附件文件先落盘（内容寻址 sha 文件名，与 storeAttachment 同规则）
  const makeAttachment = (size, createdAt) => {
    const bytes = randomBytes(size);
    const sha = createHash("sha256").update(bytes).digest("hex");
    writeFileSync(path.join(attachDir, sha), bytes);
    return { id: randomUUID(), sha, size, createdAt };
  };
  const snapshots = Array.from({ length: 200 }, () => makeAttachment(200 * 1024, NOW - 100 * DAY));
  const referencedAtts = Array.from({ length: 100 }, () => makeAttachment(500 * 1024, NOW - 10 * DAY));
  const orphanAtts = Array.from({ length: 50 }, () => makeAttachment(500 * 1024, NOW - 2 * DAY));
  const snapshotByPage = new Map(snapshots.map((a, i) => [lay.pageId(i), a.id]));
  const coverByPage = new Map(referencedAtts.map((a, i) => [lay.pageId(1000 + i), `attachment:${a.id}`]));

  const batches = [];
  const normal = [];
  for (let i = 0; i < PAGES; i++) normal.push(() => pageAt(i, PAGES, wsId));
  batches.push(normal);
  batches.push([() => bigPage(PAGES, 5000, wsId), () => databasePage(PAGES, wsId)]);
  const rowFns = [];
  for (let i = 0; i < ROWS; i++) rowFns.push(() => rowAt(i, PAGES, wsId));
  batches.push(rowFns);

  for (const batch of batches) {
    for (let s = 0; s < batch.length; s += 200) {
      const items = batch.slice(s, s + 200).map((f) => f());
      for (const p of items) if (p.rawTextBytes) rawTextBytes += p.rawTextBytes;
      await db.query("BEGIN");
      try {
        await insertChunk("pages",
          ["id", "workspace_id", "parent_id", "kind", "database_id", "title", "icon", "cover", "tags", "sort_order", "created_at", "updated_at", "deleted_at", "created_by", "snapshot_attachment_id"],
          items.map((p) => [
            p.meta.id, wsId, p.meta.parentId, p.meta.kind, p.meta.databaseId, p.meta.title,
            p.meta.icon, coverByPage.get(p.meta.id) ?? p.meta.cover,
            JSON.stringify(p.meta.tags), p.meta.sortOrder,
            p.meta.createdAt, p.meta.updatedAt,
            trashIds.has(p.meta.id) ? NOW - 40 * DAY : null,
            ownerId, snapshotByPage.get(p.meta.id) ?? null,
          ]));
        await insertChunk("page_docs", ["page_id", "content", "yjs_state", "updated_at"],
          items.map((p, i) => [
            p.meta.id, JSON.stringify(p.content),
            // 前 1000 页带 10KB Yjs 状态
            s + i < 1000 && batch === normal ? randomBytes(10 * 1024) : null,
            p.meta.updatedAt,
          ]));
        const dbItem = items.find((p) => p.def);
        if (dbItem) {
          await db.query("INSERT INTO databases(page_id,def,updated_at) VALUES($1,$2::jsonb,$3)",
            [dbItem.meta.id, JSON.stringify(dbItem.def), dbItem.meta.updatedAt]);
        }
        const rowItems = items.filter((p) => p.values);
        if (rowItems.length) {
          await insertChunk("row_values", ["row_page_id", "database_id", "values", "sort_order", "updated_at"],
            rowItems.map((p) => [p.meta.id, lay.dbPageId, JSON.stringify(p.values), p.sortOrder, p.meta.updatedAt]));
        }
        // 回收站页不进搜索索引（与 reindexPage 语义一致）
        const aliveItems = items.filter((p) => !trashIds.has(p.meta.id));
        await insertChunk("search_pages",
          ["page_id", "workspace_id", "title", "icon", "body_text", "title_pinyin", "title_initials", "body_initials", "updated_at"],
          aliveItems.map((p) => [
            p.meta.id, wsId, p.meta.title, null, bodyTextOf(p.content),
            "", "", "", p.meta.updatedAt,
          ]));
        await db.query("COMMIT");
      } catch (e) {
        await db.query("ROLLBACK").catch(() => {});
        throw e;
      }
    }
    log(`seed progress: ${fmtMs(Date.now() - seedT0)}`);
  }

  // 版本历史：2000 页 × 5 版（内容为该页正文副本）
  {
    const rows = [];
    for (let i = 0; i < 2000; i++) {
      const p = pageAt(i, PAGES, wsId);
      for (let v = 0; v < 5; v++) {
        rows.push([randomUUID(), p.meta.id, p.meta.title, 800,
          JSON.stringify(p.content), NOW - (5 - v) * DAY]);
      }
    }
    await db.query("BEGIN");
    await insertChunk("page_versions",
      ["id", "page_id", "title", "chars", "content", "created_at"], rows, 100);
    await db.query("COMMIT");
  }
  // 评论：5000 线程各 1 条
  {
    const threads = [];
    const comments = [];
    for (let i = 0; i < 5000; i++) {
      const pageId = lay.pageId(i % 5000);
      const tid = randomUUID();
      threads.push([tid, pageId, null, null, false, NOW - DAY, NOW - DAY]);
      comments.push([randomUUID(), tid, pageId, null, ownerId, "压测",
        "这条评论讨论同步引擎与搜索索引的取舍，结论是先量测再优化。".repeat(3),
        "[]", NOW - DAY, NOW - DAY, null]);
    }
    await db.query("BEGIN");
    await insertChunk("comment_threads",
      ["id", "page_id", "block_id", "block_quote", "resolved", "created_at", "updated_at"], threads);
    await insertChunk("comments",
      ["id", "thread_id", "page_id", "block_id", "author_id", "author_name", "body", "mentions", "created_at", "updated_at", "deleted_at"], comments);
    await db.query("COMMIT");
  }
  // 向量：1000 页 × 4 块 × 384 维
  {
    const rows = [];
    const vec = JSON.stringify(Array.from({ length: 384 }, (_, i) => +(((i * 37) % 100) / 1000).toFixed(3)));
    const chunkText = "知识库的同步与搜索是同一工作区的两种状态。".repeat(12);
    for (let i = 0; i < 1000; i++) {
      for (let c = 0; c < 4; c++) {
        rows.push([lay.pageId(i), wsId, c, chunkText, vec, "perf-embed-384", NOW - DAY]);
      }
    }
    await db.query("BEGIN");
    await insertChunk("page_embeddings",
      ["page_id", "workspace_id", "chunk_index", "chunk_text", "embedding", "model", "updated_at"], rows, 100);
    await db.query("COMMIT");
  }
  // 附件行
  {
    const rows = [
      ...snapshots.map((a) => [a.id, wsId, a.sha, "text/html", a.size, ownerId, a.createdAt]),
      ...referencedAtts.map((a) => [a.id, wsId, a.sha, "image/png", a.size, ownerId, a.createdAt]),
      ...orphanAtts.map((a) => [a.id, wsId, a.sha, "application/octet-stream", a.size, ownerId, a.createdAt]),
    ];
    await insertChunk("attachments",
      ["id", "workspace_id", "sha256", "mime", "size", "created_by", "created_at"], rows);
  }
  await db.query("DELETE FROM kv WHERE key='search_index_version'");
  await db.close();
  R.seedMs = Date.now() - seedT0;
  R.rawTextBytes = rawTextBytes;
  log(`seeded in ${fmtMs(R.seedMs)}, raw text ${fmtBytes(rawTextBytes)}, attachment files ${fmtBytes(attachDiskBytes())}`);

  /* ---------- 起服盘点 → 清理 → 复测 ---------- */
  const bootT0 = Date.now();
  startServer();
  await waitHealth();
  R.bootMs = Date.now() - bootT0;
  log(`server up (boot+index rebuild ${fmtMs(R.bootMs)})`);

  const before = (await api("GET", `/api/workspaces/${wsId}/storage`, token)).storage;
  R.before = before;
  R.attachDiskBefore = attachDiskBytes();
  log(`\n盘点（清理前）总占用 ${fmtBytes(before.totalBytes)}，附件文件落盘 ${fmtBytes(R.attachDiskBefore)}，全库物理 ${fmtBytes(before.dbTotalBytes)}`);
  for (const c of before.categories) {
    log(`  ${c.label}: ${fmtBytes(c.bytes)}（count=${c.count}）`);
  }
  log("  最大表: " + before.tables.slice(0, 6)
    .map((t) => `${t.name}=${fmtBytes(t.totalBytes)}`).join(" "));

  const cleanT0 = Date.now();
  const cleaned = await api("POST", `/api/workspaces/${wsId}/storage/cleanup`, token, {
    trash: true,
    orphanAttachments: true,
    orphanGraceHours: 0,
    expiredSnapshots: true,
    snapshotMaxAgeDays: 90,
  });
  R.cleanupMs = Date.now() - cleanT0;
  R.cleanup = cleaned.result;
  R.after = cleaned.storage;
  R.attachDiskAfter = attachDiskBytes();
  log(`\n一键清理 ${fmtMs(R.cleanupMs)}: ${JSON.stringify(cleaned.result)}`);
  log(`盘点（清理后）总占用 ${fmtBytes(R.after.totalBytes)}，附件文件落盘 ${fmtBytes(R.attachDiskAfter)}，全库物理 ${fmtBytes(R.after.dbTotalBytes)}`);
  for (const c of R.after.categories) {
    log(`  ${c.label}: ${fmtBytes(c.bytes)}（count=${c.count}）`);
  }
  log(`释放逻辑字节 ${fmtBytes(before.totalBytes - R.after.totalBytes)}，附件文件释放 ${fmtBytes(R.attachDiskBefore - R.attachDiskAfter)}`);
} catch (e) {
  console.error("ERROR", e, serverLog.slice(-1000));
  R.fatal = String(e.message ?? e).slice(0, 500);
  process.exitCode = 1;
} finally {
  await stopServer().catch(() => {});
  if (process.env.PERF_KEEP) log(`kept dataDir ${dataDir}`);
  else rmSync(dataDir, { recursive: true, force: true });
}
if (process.env.PERF_OUT) {
  writeFileSync(process.env.PERF_OUT, JSON.stringify(R, null, 2));
  log(`wrote ${process.env.PERF_OUT}`);
}
process.exit(process.exitCode ?? 0);
