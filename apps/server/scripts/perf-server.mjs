// 服务端性能基线量测（PGlite 嵌入式）：种子 10000 页 + 5000 行数据库，
// 量导入吞吐、页面列表/搜索/详情/数据库/反链/保存接口的单用户与 5 并发
// p50/p95、Yjs 文档加载、附件去重落盘、数据库各表大小。
// 用法：先 npm run build:server，再 node apps/server/scripts/perf-server.mjs
//   PERF_SCALE=ci   缩小到 1000 页 / 500 行（CI 防回归）
//   PERF_OUT=path.json  结果 JSON 落盘
//   PERF_KEEP=1     保留临时数据目录（缺省量完删除）
// 方法说明：全量种子经 import API 逐页重索引约 350ms/页（本脚本单独量测
// 前 200 页的导入吞吐），万页全走 API 需近一小时，故其余种子停服后直灌
// PGlite（搜索索引按 apps/server/src/search.ts 的 buildPageIndex 同规则
// 在脚本内复刻生成，规则变更时两处同步——与 search.ts 头注的双份维护一致）。
// 外部 PostgreSQL：本机无环境，未测（DATABASE_URL 路径与 PGlite 同 SQL，
// 但连接池/并发行为不同，数字不可外推）。
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, readdirSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes, createHash } from "node:crypto";
import TinyPinyin from "tiny-pinyin";
import * as Y from "yjs";
import { HocuspocusProvider } from "@hocuspocus/provider";
import WebSocket from "ws";
import {
  scaleFromEnv, layout, pageAt, bigPage, databasePage, rowAt,
  SEARCH_QUERIES, stats, fmtMs, fmtBytes,
} from "../../client/scripts/perf-seed.mjs";

globalThis.WebSocket = WebSocket;
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const PORT = Number(process.env.PERF_PORT || 33298);
const BASE = `http://127.0.0.1:${PORT}`;
const { scale, pages: PAGES, rows: ROWS, bigBlocks: BIG } = scaleFromEnv();
const lay = layout(PAGES);
// 数据目录放仓库磁盘：PGlite 全量语料数 GB，/tmp 可能是小 tmpfs 会写爆。
const perfTmpBase = process.env.PERF_TMP || path.join(root, ".perf-tmp");
mkdirSync(perfTmpBase, { recursive: true });
const dataDir = mkdtempSync(path.join(perfTmpBase, "xx-perf-server-"));
const pgliteDir = path.join(dataDir, "pglite");
const attachDir = path.join(dataDir, "attachments");

const R = { scale, pages: PAGES, rows: ROWS, bigBlocks: BIG, dbKind: "pglite", externalPostgres: "未测（本机无环境）" };
const log = (s) => console.log(s);
log(`[perf-server] scale=${scale} pages=${PAGES} rows=${ROWS} dataDir=${dataDir}`);

let server = null;
let serverLog = "";
let serverExit = null;
function startServer() {
  serverLog = "";
  serverExit = null;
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
  server.once("exit", (code, signal) => {
    serverExit = { code, signal };
    log(`[server] exited code=${code} signal=${signal}`);
  });
}
async function waitHealth() {
  for (let i = 0; i < 120; i++) {
    try { const r = await fetch(`${BASE}/api/health`); if (r.ok) return await r.json(); } catch {}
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
  serverExit = null; // 主动停服不算崩溃
}

async function api(method, p, token, body, raw) {
  const t0 = performance.now();
  const r = await fetch(BASE + p, {
    method,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(raw ? { "content-type": raw.type } : body !== undefined ? { "content-type": "application/json" } : {}),
    },
    body: raw ? raw.bytes : body !== undefined ? JSON.stringify(body) : undefined,
  });
  const buf = Buffer.from(await r.arrayBuffer());
  let data = {};
  try { data = JSON.parse(buf.toString("utf8")); } catch {}
  return { status: r.status, data, bytes: buf.length, ms: performance.now() - t0 };
}

const stage = async (name, fn) => {
  const t0 = Date.now();
  try {
    const out = await fn();
    log(`[stage] ${name} ok (${fmtMs(Date.now() - t0)})`);
    return out;
  } catch (e) {
    log(`[stage] ${name} FAILED (${fmtMs(Date.now() - t0)}): ${String(e.message ?? e).slice(0, 300)}`);
    if (serverExit) log(`[stage] server already exited ${JSON.stringify(serverExit)}; log tail:\n${serverLog.slice(-1500)}`);
    R.errors = [...(R.errors ?? []), { stage: name, error: String(e.message ?? e).slice(0, 500), serverExit }];
    return null;
  }
};

/* ---------- 索引复刻（与 apps/server/src/search.ts buildPageIndex 同规则） ---------- */
const HAN_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;
const SEGMENT_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+|[a-z0-9]+/g;
function termFrequencies(text) {
  const tf = new Map();
  const add = (t) => tf.set(t, (tf.get(t) ?? 0) + 1);
  for (const m of text.toLowerCase().matchAll(SEGMENT_RE)) {
    const seg = m[0];
    if (!HAN_RE.test(seg[0])) { add(seg); continue; }
    const chars = [...seg];
    for (const c of chars) add(c);
    for (let i = 0; i + 1 < chars.length; i++) add(chars[i] + chars[i + 1]);
  }
  return tf;
}
function pinyinFields(text) {
  let full = "", initials = "";
  for (const tok of TinyPinyin.parse(text)) {
    if (tok.type === 2) {
      const py = tok.target.toLowerCase();
      full += py;
      initials += py[0] ?? "";
    }
  }
  return { full, initials };
}
const bodyTextOf = (content) =>
  content.map((b) => b.content?.map((c) => c.text ?? "").join("") ?? "").filter(Boolean).join("\n");
function buildIndex(title, content) {
  const bodyText = bodyTextOf(content);
  const terms = new Map();
  for (const [t, n] of termFrequencies(title)) terms.set(t, (terms.get(t) ?? 0) + n * 10);
  for (const [t, n] of termFrequencies(bodyText)) terms.set(t, (terms.get(t) ?? 0) + Math.min(n, 8));
  const tp = pinyinFields(title);
  const bp = pinyinFields(bodyText);
  return { bodyText, titlePinyin: tp.full, titleInitials: tp.initials, bodyInitials: bp.initials, terms };
}

let users = [];
let wsId = null;
let ownerId = null;
let rawTextBytes = 0;

try {
  startServer();
  const health = await waitHealth();
  log(`server up: ${JSON.stringify(health)}`);

  /* ---------- 注册 5 用户 + 建成员关系 ---------- */
  await stage("register-users", async () => {
    for (let i = 0; i < 5; i++) {
      const reg = await api("POST", "/api/auth/register", null, {
        email: `perf${i}@perf.dev`, password: "password-p1",
      });
      if (reg.status !== 201 && reg.status !== 200) throw new Error(`register ${i}: ${reg.status}`);
      users.push({ email: `perf${i}@perf.dev`, token: reg.data.tokens.accessToken });
    }
    const ws = (await api("GET", "/api/workspaces", users[0].token)).data.workspaces[0];
    wsId = ws.id;
    ownerId = (await api("GET", "/api/auth/me", users[0].token)).data.user.id;
    for (let i = 1; i < 5; i++) {
      const r = await api("POST", `/api/workspaces/${wsId}/members`, users[0].token, {
        email: users[i].email, role: "member",
      });
      if (r.status >= 300) throw new Error(`add member ${i}: ${r.status} ${JSON.stringify(r.data).slice(0, 200)}`);
    }
    log(`workspace ${wsId}, 5 users ready`);
  });

  /* ---------- 导入吞吐（真实 import API，前 N 页） ---------- */
  const IMPORT_N = Math.min(scale === "ci" ? 50 : 200, PAGES);
  await stage("import-throughput", async () => {
    const entries = [];
    for (let i = 0; i < IMPORT_N; i++) {
      const p = pageAt(i, PAGES, wsId);
      rawTextBytes += p.rawTextBytes;
      entries.push({ meta: p.meta, content: p.content, yjsState: null, database: null, versions: [] });
    }
    const t0 = Date.now();
    const imp = await api("POST", `/api/workspaces/${wsId}/import`, users[0].token, { pages: entries, templates: [] });
    const ms = Date.now() - t0;
    if (imp.status !== 200) throw new Error(`import status ${imp.status}`);
    R.import = {
      pages: IMPORT_N, totalMs: ms, msPerPage: ms / IMPORT_N,
      projectedFullMs: (ms / IMPORT_N) * (PAGES + 2 + ROWS),
      report: imp.data.report,
    };
    log(`import ${IMPORT_N} pages: ${fmtMs(ms)} (${R.import.msPerPage.toFixed(0)}ms/page), projected ${(PAGES + 2 + ROWS)} pages ≈ ${fmtMs(R.import.projectedFullMs)}`);
  });

  /* ---------- 停服直灌其余种子 ---------- */
  await stopServer();
  await stage("bulk-seed-pglite", async () => {
    const { PGlite } = await import("@electric-sql/pglite");
    const db = new PGlite(pgliteDir);
    await db.waitReady;
    const t0 = Date.now();
    let termRows = 0;

    const insertChunk = async (table, cols, rows, chunkSize = 500) => {
      for (let s = 0; s < rows.length; s += chunkSize) {
        const part = rows.slice(s, s + chunkSize);
        const values = part.map((_, ri) => `(${cols.map((_, ci) => `$${ri * cols.length + ci + 1}`).join(",")})`).join(",");
        await db.query(`INSERT INTO ${table}(${cols.join(",")}) VALUES ${values}`, part.flat());
      }
    };
    await db.exec("SET synchronous_commit=off");
    // search_terms 千万行级：先卸 PK/索引/FK 做 heap 字面插入、灌完原样重建，
    // 最终 schema 与迁移一致（仅种子装载优化，PGlite 参数化插入慢一个量级）。
    const fk = await db.query(
      `SELECT conname FROM pg_constraint WHERE conrelid='search_terms'::regclass AND contype='f'`,
    );
    const fkName = fk.rows[0]?.conname;
    await db.exec(`
      ALTER TABLE search_terms DROP CONSTRAINT IF EXISTS search_terms_pkey;
      DROP INDEX IF EXISTS idx_search_terms_lookup;
      DROP INDEX IF EXISTS idx_search_terms_page;
      ${fkName ? `ALTER TABLE search_terms DROP CONSTRAINT "${fkName}";` : ""}
    `);
    let termBuf = [];
    const flushTerms = async () => {
      while (termBuf.length) {
        const part = termBuf.splice(0, 20000);
        await db.exec(`INSERT INTO search_terms(workspace_id,term,page_id,score) VALUES ${part.join(",")}`);
      }
    };

    // 收集待灌页面（流式分批，批内建索引）
    const batches = [];
    const normal = [];
    for (let i = IMPORT_N; i < PAGES; i++) normal.push(() => pageAt(i, PAGES, wsId));
    batches.push(normal);
    batches.push([() => bigPage(PAGES, BIG, wsId), () => databasePage(PAGES, wsId)]);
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
            ["id", "workspace_id", "parent_id", "kind", "database_id", "title", "icon", "cover", "tags", "sort_order", "created_at", "updated_at", "deleted_at", "created_by"],
            items.map((p) => [
              p.meta.id, wsId, p.meta.parentId, p.meta.kind, p.meta.databaseId, p.meta.title,
              p.meta.icon, p.meta.cover, JSON.stringify(p.meta.tags), p.meta.sortOrder,
              p.meta.createdAt, p.meta.updatedAt, null, ownerId,
            ]));
          await insertChunk("page_docs", ["page_id", "content", "yjs_state", "updated_at"],
            items.map((p) => [p.meta.id, JSON.stringify(p.content), null, p.meta.updatedAt]));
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
          const searchPages = [];
          for (const p of items) {
            const idx = buildIndex(p.meta.title, p.content);
            searchPages.push([p.meta.id, wsId, p.meta.title, null, idx.bodyText, idx.titlePinyin, idx.titleInitials, idx.bodyInitials, p.meta.updatedAt]);
            for (const [term, score] of idx.terms) {
              // term 只含汉字/拉丁/数字，仍转义单引号保底
              termBuf.push(`('${wsId}','${term.replace(/'/g, "''")}','${p.meta.id}',${score})`);
              termRows += 1;
            }
          }
          await insertChunk("search_pages",
            ["page_id", "workspace_id", "title", "icon", "body_text", "title_pinyin", "title_initials", "body_initials", "updated_at"],
            searchPages, 200);
          await db.query("COMMIT");
          if (termBuf.length >= 20000) await flushTerms();
        } catch (e) {
          await db.query("ROLLBACK").catch(() => {});
          throw e;
        }
      }
      log(`bulk seed progress: ${fmtMs(Date.now() - t0)} elapsed, termRows so far ${termRows}`);
    }
    await flushTerms();
    log(`terms inserted, rebuilding PK/indexes/FK (${fmtMs(Date.now() - t0)} elapsed)`);
    await db.exec(`
      ALTER TABLE search_terms ADD PRIMARY KEY(workspace_id, term, page_id);
      CREATE INDEX idx_search_terms_lookup ON search_terms(workspace_id, term);
      CREATE INDEX idx_search_terms_page ON search_terms(page_id);
      ${fkName ? `ALTER TABLE search_terms ADD CONSTRAINT "${fkName}" FOREIGN KEY(page_id) REFERENCES pages(id) ON DELETE CASCADE;` : ""}
      ANALYZE search_terms;
      ANALYZE search_pages;
      ANALYZE pages;
    `);
    const count = await db.query("SELECT count(*)::int AS n FROM pages WHERE workspace_id=$1", [wsId]);
    R.bulkSeed = { ms: Date.now() - t0, termRowsInserted: termRows, pagesInDb: count.rows[0].n };
    R.rawTextBytes = rawTextBytes;
    log(`bulk seeded: pages=${count.rows[0].n} termRows=${termRows} in ${fmtMs(R.bulkSeed.ms)}, raw text ${fmtBytes(rawTextBytes)}`);
    await db.close();
  });

  startServer();
  await waitHealth();
  log("server restarted with full corpus");

  /* ---------- 接口量测：单用户顺序基线 ---------- */
  const scratchPages = [];
  await stage("create-scratch-pages", async () => {
    for (let i = 0; i < 5; i++) {
      const r = await api("POST", `/api/workspaces/${wsId}/pages`, users[i].token, { title: `压测草稿页 ${i}` });
      scratchPages.push(r.data.page.id);
    }
  });

  const endpoints = (userIdx, round) => {
    const zh = SEARCH_QUERIES.zh[round % SEARCH_QUERIES.zh.length];
    const py = SEARCH_QUERIES.pinyin[round % SEARCH_QUERIES.pinyin.length];
    const ini = SEARCH_QUERIES.initials[round % SEARCH_QUERIES.initials.length];
    const pageId = lay.pageId((round * 37 + userIdx * 101) % PAGES);
    return [
      ["pages-list", () => api("GET", `/api/workspaces/${wsId}/pages`, users[userIdx].token)],
      ["search-zh", () => api("GET", `/api/workspaces/${wsId}/search?q=${encodeURIComponent(zh)}`, users[userIdx].token)],
      ["search-pinyin", () => api("GET", `/api/workspaces/${wsId}/search?q=${py}`, users[userIdx].token)],
      ["search-initials", () => api("GET", `/api/workspaces/${wsId}/search?q=${ini}`, users[userIdx].token)],
      ["doc-get", () => api("GET", `/api/pages/${pageId}/doc`, users[userIdx].token)],
      ["database-get", () => api("GET", `/api/pages/${lay.dbPageId}/database`, users[userIdx].token)],
      ["backlinks", () => api("GET", `/api/pages/${pageId}/backlinks`, users[userIdx].token)],
      ["doc-put", () => api("PUT", `/api/pages/${scratchPages[userIdx]}/doc`, users[userIdx].token, {
        content: [{ id: "perf-block", type: "paragraph", props: {}, content: [{ type: "text", text: `压测保存 ${round}：同步引擎保证多端一致，搜索索引增量更新。`, styles: {} }], children: [] }],
        yjsState: null,
      })],
    ];
  };

  const collect = (bucket, name, r) => {
    bucket[name] ??= { ms: [], bytes: [], errors: 0 };
    if (r.status >= 300) bucket[name].errors += 1;
    else { bucket[name].ms.push(r.ms); bucket[name].bytes.push(r.bytes); }
  };
  const summarize = (bucket) => {
    const out = {};
    for (const [name, v] of Object.entries(bucket)) {
      out[name] = {
        ...stats(v.ms), errors: v.errors,
        avgBytes: v.bytes.length ? Math.round(v.bytes.reduce((a, b) => a + b, 0) / v.bytes.length) : null,
      };
      log(`  ${name}: p50=${fmtMs(out[name].p50)} p95=${fmtMs(out[name].p95)} max=${fmtMs(out[name].max)} avgResp=${fmtBytes(out[name].avgBytes)} errors=${v.errors}`);
    }
    return out;
  };

  await stage("api-sequential", async () => {
    const bucket = {};
    const ITER = scale === "ci" ? 10 : 15;
    // 预热一轮（不计）
    for (const [, fn] of endpoints(0, 0)) await fn();
    for (let round = 0; round < ITER; round++) {
      for (const [name, fn] of endpoints(0, round)) collect(bucket, name, await fn());
      log(`  sequential round ${round + 1}/${ITER} done`);
    }
    log(`sequential single-user (${ITER} iter/endpoint):`);
    R.apiSequential = summarize(bucket);
  });

  /* ---------- 5 并发模拟用户 ---------- */
  await stage("api-concurrent-5", async () => {
    const bucket = {};
    const ROUNDS = scale === "ci" ? 8 : 16;
    const t0 = Date.now();
    await Promise.all(users.map(async (_, userIdx) => {
      for (let round = 0; round < ROUNDS; round++) {
        for (const [name, fn] of endpoints(userIdx, round)) collect(bucket, name, await fn());
      }
    }));
    const wallMs = Date.now() - t0;
    const total = Object.values(bucket).reduce((a, v) => a + v.ms.length + v.errors, 0);
    log(`concurrent 5 users × ${ROUNDS} rounds × 8 endpoints = ${total} req in ${fmtMs(wallMs)} (${(total / (wallMs / 1000)).toFixed(1)} req/s):`);
    R.apiConcurrent = { ...summarize(bucket), wallMs, totalRequests: total, reqPerSec: total / (wallMs / 1000) };
  });

  /* ---------- Yjs 文档加载 ---------- */
  const collabLoad = (pageId, token) =>
    new Promise((resolve, reject) => {
      const doc = new Y.Doc();
      const t0 = performance.now();
      const timer = setTimeout(() => { provider.destroy(); reject(new Error("collab sync timeout")); }, 60000);
      const provider = new HocuspocusProvider({
        url: `ws://127.0.0.1:${PORT}/collab`,
        name: `page:${pageId}`,
        document: doc,
        token,
        onSynced: () => {
          clearTimeout(timer);
          const ms = performance.now() - t0;
          const frag = doc.getXmlFragment("perf");
          const stateBytes = Y.encodeStateAsUpdate(doc).length;
          provider.destroy();
          resolve({ ms, elements: frag.length, stateBytes });
        },
        onAuthenticationFailed: () => { clearTimeout(timer); reject(new Error("collab auth failed")); },
      });
    });

  await stage("yjs-load", async () => {
    // 普通页（无 Yjs 状态）首次同步
    const normal = await collabLoad(lay.pageId(42), users[0].token);
    log(`yjs normal page sync: ${fmtMs(normal.ms)} state=${fmtBytes(normal.stateBytes)}`);

    // 大文档：5000 个 XmlElement 段落写入 → 等落盘 → 新连接加载
    const bigId = scratchPages[0];
    const writeMs = await new Promise((resolve, reject) => {
      const doc = new Y.Doc();
      const t0 = performance.now();
      const provider = new HocuspocusProvider({
        url: `ws://127.0.0.1:${PORT}/collab`,
        name: `page:${bigId}`,
        document: doc,
        token: users[0].token,
        onSynced: () => {
          const frag = doc.getXmlFragment("perf");
          doc.transact(() => {
            for (let i = 0; i < BIG; i++) {
              const el = new Y.XmlElement("paragraph");
              el.insert(0, [new Y.XmlText(`第${i + 1}块：同步引擎保证多端一致，增量索引只重算被修改的那一页。`)]);
              frag.push([el]);
            }
          });
          const ms = performance.now() - t0;
          // 等服务端 debounce 落盘（2s）+ 余量后断开
          setTimeout(() => { provider.destroy(); resolve(ms); }, 3500);
        },
        onAuthenticationFailed: () => reject(new Error("collab auth failed")),
      });
      setTimeout(() => reject(new Error("collab write timeout")), 120000);
    });
    const loaded = await collabLoad(bigId, users[1].token);
    log(`yjs big doc (${BIG} elements) write+sync: ${fmtMs(writeMs)}; fresh load: ${fmtMs(loaded.ms)} elements=${loaded.elements} state=${fmtBytes(loaded.stateBytes)}`);

    // 5 并发加载同一大文档
    const t0 = Date.now();
    const loads = await Promise.all(users.map((u) => collabLoad(bigId, u.token)));
    const concWall = Date.now() - t0;
    const concStats = stats(loads.map((l) => l.ms));
    log(`yjs big doc 5-concurrent load: wall=${fmtMs(concWall)} p50=${fmtMs(concStats.p50)} max=${fmtMs(concStats.max)}`);
    R.yjs = { normal, bigWriteMs: writeMs, bigLoad: loaded, bigConcurrent: { wallMs: concWall, ...concStats } };
  });

  /* ---------- 附件去重 ---------- */
  await stage("attachment-dedup", async () => {
    const bytes = randomBytes(1024 * 1024);
    const ids = [];
    const times = [];
    for (let i = 0; i < 10; i++) {
      const r = await api("POST", `/api/workspaces/${wsId}/attachments`, users[i % 5].token, null, {
        type: "application/octet-stream", bytes,
      });
      if (r.status !== 201) throw new Error(`upload ${i}: ${r.status}`);
      ids.push(r.data.attachment.id);
      times.push(r.ms);
    }
    const other = await api("POST", `/api/workspaces/${wsId}/attachments`, users[0].token, null, {
      type: "application/octet-stream", bytes: randomBytes(1024 * 1024),
    });
    const files = readdirSync(attachDir).map((f) => ({ name: f, size: statSync(path.join(attachDir, f)).size }));
    R.attachments = {
      uploads: 10, fileBytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex").slice(0, 16),
      distinctIds: new Set(ids).size, otherId: other.data.attachment.id,
      filesOnDisk: files.length, diskBytes: files.reduce((a, f) => a + f.size, 0),
      uploadMs: stats(times),
    };
    log(`attachment dedup: 10 uploads of same 1MB → distinctIds=${R.attachments.distinctIds}, files on disk=${files.length} (incl. 1 different file), disk=${fmtBytes(R.attachments.diskBytes)}, upload p50=${fmtMs(R.attachments.uploadMs.p50)}`);
  });

  /* ---------- 停服量表大小 ---------- */
  await stopServer();
  await stage("table-sizes", async () => {
    const { PGlite } = await import("@electric-sql/pglite");
    const db = new PGlite(pgliteDir);
    await db.waitReady;
    const res = await db.query(`
      SELECT relname AS table_name,
             pg_total_relation_size(c.oid)::bigint AS total_bytes,
             pg_relation_size(c.oid)::bigint AS heap_bytes,
             pg_indexes_size(c.oid)::bigint AS index_bytes
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind = 'r'
      ORDER BY total_bytes DESC`);
    R.tables = [];
    let total = 0;
    for (const row of res.rows) {
      const cnt = await db.query(`SELECT count(*)::bigint AS n FROM "${row.table_name}"`);
      const entry = {
        table: row.table_name,
        rows: Number(cnt.rows[0].n),
        totalBytes: Number(row.total_bytes),
        heapBytes: Number(row.heap_bytes),
        indexBytes: Number(row.index_bytes),
      };
      total += entry.totalBytes;
      R.tables.push(entry);
      log(`  table ${entry.table}: rows=${entry.rows} total=${fmtBytes(entry.totalBytes)} heap=${fmtBytes(entry.heapBytes)} indexes=${fmtBytes(entry.indexBytes)}`);
    }
    R.dbTotalBytes = total;
    R.dbRatioVsRaw = total / rawTextBytes;
    log(`db total=${fmtBytes(total)} ratio vs raw text=${R.dbRatioVsRaw.toFixed(2)}x`);
    await db.close();
  });
} catch (e) {
  console.error("ERROR", e, serverLog.slice(-1000));
  R.fatal = String(e.message ?? e).slice(0, 500);
  process.exitCode = 1;
} finally {
  await stopServer().catch(() => {});
  if (process.env.PERF_KEEP) log(`kept dataDir ${dataDir}`);
  else rmSync(dataDir, { recursive: true, force: true });
}

log("\n=== perf-server summary ===");
log(JSON.stringify(R, null, 2));
if (process.env.PERF_OUT) {
  writeFileSync(process.env.PERF_OUT, JSON.stringify(R, null, 2));
  log(`wrote ${process.env.PERF_OUT}`);
}
if (R.errors?.length) process.exitCode = 1;
// HocuspocusProvider/ws 可能留重连定时器挂住事件循环，显式退出。
process.exit(process.exitCode ?? 0);
