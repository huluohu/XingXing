// 性能优化三期验收（§4.1 外部 PG 迁移 / §1.3 数据库窗口增量加载 /
// §3.1 配额明示+persist / §4.2 全量接口默认分页）：
// - 迁移：先备份、附件 sha 对账、故障注入回滚、中断回滚、成功
//   对账报告（页数/附件/索引重建）、迁后服务端可登录搜索；
// - 分页：默认 limit=1000 有界、?full=1 显式全量、nextOffset 推进；
// - 窗口：首窗 500 先回调、补齐后与全量版逐行一致、筛选/排序/
//   汇总语义不破；
// - 配额：存储面板配额与 persist 状态真渲染。
// 外部 PG 段需 PERF3_DATABASE_URL（空库）；未设时明示 SKIP 该段
// （CI 用 postgres service 提供）。用法：先 build + build:server。
import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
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
const PORT = 43193;
const BASE = `http://127.0.0.1:${PORT}`;
const SRV_PORT = 33301;
const SRV = `http://127.0.0.1:${SRV_PORT}`;
const PG_URL = process.env.PERF3_DATABASE_URL || null;

const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? " — " + detail : ""}`);
};
const uid = (n) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

const dataDir = mkdtempSync(path.join(tmpdir(), "xx-perf3-"));
const pgliteDir = path.join(dataDir, "pglite");
const attachDir = path.join(dataDir, "attachments");
let preview = null;
let server = null;

function startPreview() {
  preview = spawn(
    path.join(root, "node_modules/.bin/vite"),
    ["preview", "--port", String(PORT), "--strictPort", "--host", "127.0.0.1", "--bypass-lock"],
    { cwd: path.join(root, "apps/client"), detached: true, stdio: "ignore" },
  );
}
async function waitUrl(url, tries = 120) {
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(2000) });
      if (r.ok) return true;
    } catch {}
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
}
function startServer(env) {
  server = spawn("node", ["apps/server/dist/index.js"], {
    cwd: root,
    env: {
      ...process.env, PORT: String(SRV_PORT), HOST: "127.0.0.1",
      ATTACHMENT_DIR: attachDir, ALLOW_REGISTRATION: "1", ...env,
    },
    stdio: "ignore", detached: true,
  });
}
async function stopServer() {
  if (server) {
    try { process.kill(-server.pid, "SIGTERM"); } catch {}
    server = null;
    await new Promise((r) => setTimeout(r, 800));
  }
}
const api = async (method, p, token, body) => {
  const r = await fetch(SRV + p, {
    method,
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: r.status, data: await r.json().catch(() => ({})) };
};

function runMigrate(env = {}, extraArgs = []) {
  return new Promise((resolve) => {
    const child = spawn("node", [
      "apps/server/dist/migrate-to-pg.js",
      "--to", PG_URL,
      "--from-pglite", pgliteDir,
      "--attachments", attachDir,
      "--backup-dir", path.join(dataDir, `backup-${Date.now()}`),
      ...extraArgs,
    ], { cwd: root, env: { ...process.env, LOG_LEVEL: "silent", ...env } });
    let out = "", err = "";
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { err += d; });
    child.on("close", (code) => resolve({ code, out, err, child }));
  });
}

async function pgCount(table) {
  const { default: pg } = await import("pg");
  const client = new pg.Client({ connectionString: PG_URL });
  await client.connect();
  try {
    const r = await client.query(`SELECT COUNT(*)::int AS n FROM "${table}"`);
    return r.rows[0].n;
  } finally {
    await client.end();
  }
}

let browser = null;
try {
  /* ---------- 服务端造数（PGlite） ---------- */
  startServer({ PGLITE_DATA_DIR: pgliteDir });
  if (!(await waitUrl(`${SRV}/api/health`))) throw new Error("server not up");
  const reg = await api("POST", "/api/auth/register", null, {
    email: "perf3@test.local", password: "perf3-password-1", name: "三期验收",
  });
  const token = reg.data.tokens?.accessToken;
  const wsId = reg.data.user?.workspaceId;
  check("服务端注册建工作区", Boolean(token && wsId), `status=${reg.status}`);
  let dbPageId = null;
  for (let i = 0; i < 12; i++) {
    const created = await api("POST", `/api/workspaces/${wsId}/pages`, token, {
      parentId: null, title: `迁移验收页${i}`,
      kind: i === 0 ? "database" : "page",
    });
    if (i === 0) dbPageId = created.data.page.id;
    await api("PUT", `/api/pages/${created.data.page.id}/doc`, token, {
      content: [{
        id: uid(850000 + i), type: "paragraph", props: {},
        content: [{ type: "text", text: `迁移正文${i} 性能优化三期`, styles: {} }],
        children: [],
      }],
    });
  }
  for (let i = 0; i < 5; i++) {
    await api("POST", `/api/pages/${dbPageId}/rows`, token, { title: `行${i}` });
  }
  const att = await fetch(`${SRV}/api/workspaces/${wsId}/attachments`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/octet-stream" },
    body: "perf3-attachment-bytes",
  });
  check("附件上传", att.status === 201, `status=${att.status}`);

  /* ---------- §4.2 默认分页 ---------- */
  const defList = await api("GET", `/api/workspaces/${wsId}/pages`, token);
  check("页面列表默认分页有界",
    defList.data.limit === 1000 && defList.data.pages.length <= 1000
      && typeof defList.data.total === "number",
    `limit=${defList.data.limit} total=${defList.data.total}`);
  const fullList = await api("GET", `/api/workspaces/${wsId}/pages?full=1`, token);
  check("页面列表显式 full=1 全量",
    fullList.data.limit === null
      && fullList.data.pages.length === defList.data.total,
    `full=${fullList.data.pages.length} total=${defList.data.total}`);
  const page1 = await api("GET", `/api/workspaces/${wsId}/pages?limit=5&offset=0`, token);
  check("页面列表 limit/nextOffset 推进",
    page1.data.pages.length === 5 && page1.data.nextOffset === 5,
    `nextOffset=${page1.data.nextOffset}`);
  const defDb = await api("GET", `/api/pages/${dbPageId}/database`, token);
  check("数据库默认分页有界",
    defDb.data.limit === 1000 && defDb.data.database.rows.length === 5,
    `limit=${defDb.data.limit} rows=${defDb.data.database.rows.length}`);
  await stopServer();

  /* ---------- §4.1 迁移（需外部 PG） ---------- */
  if (!PG_URL) {
    console.log("SKIP 外部 PG 迁移段（未设 PERF3_DATABASE_URL）");
  } else {
    // 故障注入：复制 pages 后抛错 → 目标整体回滚为空
    const fail = await runMigrate({ XINGXING_MIGRATE_FAIL_AFTER: "pages" });
    check("迁移故障注入失败退出", fail.code !== 0, `code=${fail.code}`);
    check("迁移失败目标回滚为空", (await pgCount("pages")) === 0
      && (await pgCount("users")) === 0);
    // 中断：复制中杀进程 → 目标仍为空
    const interrupt = spawn("node", [
      "apps/server/dist/migrate-to-pg.js",
      "--to", PG_URL, "--from-pglite", pgliteDir,
      "--attachments", attachDir,
      "--backup-dir", path.join(dataDir, "backup-interrupt"),
    ], {
      cwd: root,
      env: { ...process.env, XINGXING_MIGRATE_SLEEP_AFTER: "pages:30000" },
    });
    await new Promise((r) => setTimeout(r, 6000));
    interrupt.kill("SIGKILL");
    await new Promise((r) => interrupt.on("close", r));
    check("迁移中断目标回滚为空", (await pgCount("pages")) === 0);
    // 成功迁移 + 对账报告
    const ok = await runMigrate();
    let report = null;
    try { report = JSON.parse(ok.out); } catch {}
    check("迁移成功且对账 ok", ok.code === 0 && report?.ok === true,
      ok.code === 0 ? `pages=${report?.pages?.target}` : ok.err.slice(-300));
    check("迁移先备份", Boolean(report?.backupDir)
      && existsSync(path.join(report.backupDir, "pglite"))
      && existsSync(path.join(report.backupDir, "migration-report.json")));
    check("附件 sha 对账全过",
      report?.attachments?.total >= 1
        && report.attachments.missing === 0
        && report.attachments.mismatched === 0,
      `total=${report?.attachments?.total}`);
    check("索引重建 postings 非空",
      (report?.searchIndex?.postingsRowsAfterRebuild ?? 0) > 0,
      `postings=${report?.searchIndex?.postingsRowsAfterRebuild}`);
    // 重跑拒绝覆盖非空目标
    const again = await runMigrate();
    check("迁移拒绝覆盖非空目标", again.code !== 0);
    // 迁后服务端（外部 PG）可登录+搜索
    startServer({ DATABASE_URL: PG_URL });
    if (!(await waitUrl(`${SRV}/api/health`))) throw new Error("pg server not up");
    const health = await api("GET", "/api/health", null);
    check("迁后服务端走外部 PG", health.data.db === "postgres",
      `db=${health.data.db}`);
    const login = await api("POST", "/api/auth/login", null, {
      email: "perf3@test.local", password: "perf3-password-1",
    });
    const token2 = login.data.tokens?.accessToken;
    const search = await api(
      "GET", `/api/workspaces/${wsId}/search?q=${encodeURIComponent("迁移正文")}`,
      token2,
    );
    check("迁后登录+搜索命中", Boolean(token2) && (search.data.hits?.length ?? 0) > 0,
      `hits=${search.data.hits?.length}`);
    await stopServer();
  }

  /* ---------- §1.3 窗口增量 + §3.1 配额（浏览器单机） ---------- */
  startPreview();
  if (!(await waitUrl(BASE))) throw new Error("preview not up");
  browser = await chromium.launch();
  let page = await browser.newPage();
  page.on("console", (m) => {
    if (m.type() === "error") console.log("PAGE CONSOLE", m.text().slice(0, 200));
  });
  page.on("pageerror", (e) => console.log("PAGEERROR", String(e).slice(0, 300)));
  page.on("crash", () => console.log("PAGE CRASH"));
  try {
    await page.goto(BASE, { waitUntil: "networkidle", timeout: 60000 });
  } catch (e) {
    // 共享 VM 内存紧张时渲染进程偶发崩溃：换新浏览器重试一次
    if (!String(e).includes("crashed")) throw e;
    console.log("浏览器渲染崩溃，重启重试一次");
    await browser.close().catch(() => {});
    await new Promise((r) => setTimeout(r, 3000));
    browser = await chromium.launch();
    page = await browser.newPage();
    await page.goto(BASE, { waitUntil: "networkidle", timeout: 60000 });
  }
  await page.waitForFunction(() => Boolean(window.__xxStorage), null, { timeout: 30000 });
  const winRes = await page.evaluate(async () => {
    const s = window.__xxStorage;
    let ws;
    try { ws = await s.getWorkspace(); } catch {}
    if (!ws) ws = await s.createWorkspace("三期验收");
    const dbPage = await s.createPage({
      workspaceId: ws.id, parentId: null, title: "窗口数据库", kind: "database",
    });
    const def = await s.getDatabase(dbPage.id);
    const propId = def.def.properties[0].id;
    // 直灌 1200 行页 + row_values（绕逐行创建，量窗口语义）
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
    const pages = [], values = [];
    const N = 1200;
    for (let i = 0; i < N; i++) {
      const id = `00000000-0000-4000-8000-${String(860000 + i).padStart(12, "0")}`;
      pages.push({
        id, workspaceId: ws.id, parentId: null, kind: "row",
        databaseId: dbPage.id, title: `窗口行${i}`, icon: null, cover: null,
        tags: [], sortOrder: 0, createdAt: now + i, updatedAt: now + i,
        deletedAt: null,
      });
      values.push({
        rowPageId: id, databaseId: dbPage.id,
        values: { [propId]: `状态${i % 3}` }, sortOrder: i, updatedAt: now,
      });
    }
    for (let i = 0; i < N; i += 500) {
      await putAll("pages", pages.slice(i, i + 500));
      await putAll("row_values", values.slice(i, i + 500));
    }
    const windows = [];
    const t0 = performance.now();
    let firstWindowMs = null;
    const full = await s.getDatabaseWindowed(dbPage.id, (data, loaded, total) => {
      if (firstWindowMs === null) firstWindowMs = performance.now() - t0;
      windows.push({ loaded, total, rows: data.rows.length });
    });
    const fullMs = performance.now() - t0;
    const plain = await s.getDatabase(dbPage.id);
    const sameOrder = full.rows.every(
      (r, i) => r.page.id === plain.rows[i].page.id
        && JSON.stringify(r.values) === JSON.stringify(plain.rows[i].values),
    );
    // 筛选/排序/汇总语义：窗口补齐后与全量版同结果
    const summarize = (rows) => ({
      filtered: rows.filter((r) => r.values[propId] === "状态1").length,
      sortedFirst: [...rows].sort((a, b) => b.sortOrder - a.sortOrder)[0].page.title,
      count: rows.length,
    });
    const a = summarize(full.rows);
    const b = summarize(plain.rows);
    return {
      windows, firstWindowMs, fullMs, sameOrder,
      semanticsSame: JSON.stringify(a) === JSON.stringify(b),
      summary: a, dbPageId: dbPage.id, wsId: ws.id,
    };
  });
  check("窗口首窗 500 先回调",
    winRes.windows[0]?.loaded === 500 && winRes.windows.length >= 3,
    `windows=${JSON.stringify(winRes.windows)} first=${winRes.firstWindowMs?.toFixed(0)}ms full=${winRes.fullMs.toFixed(0)}ms`);
  check("窗口补齐与全量逐行一致", winRes.sameOrder && winRes.summary.count === 1200);
  check("筛选/排序/汇总语义不破", winRes.semanticsSame,
    JSON.stringify(winRes.summary));

  // 配额明示 + persist 状态真渲染（设置→存储）
  await page.reload({ waitUntil: "networkidle", timeout: 60000 });
  await page.waitForSelector(".foot-row:has-text('设置')", { timeout: 30000 });
  await page.click(".foot-row:has-text('设置')");
  await page.waitForSelector("[data-testid='settings-tab-storage']", { timeout: 15000 });
  await page.click("[data-testid='settings-tab-storage']");
  await page.waitForSelector("[data-testid='storage-quota']", { timeout: 30000 });
  const quotaText = await page.textContent("[data-testid='storage-quota']");
  check("存储配额明示渲染", /配额/.test(quotaText ?? ""), (quotaText ?? "").slice(0, 80));
  const persistText = await page.textContent("[data-testid='storage-persist']")
    .catch(() => null);
  check("persist 状态明示渲染", /持久化存储/.test(persistText ?? ""),
    (persistText ?? "无（浏览器不支持时隐藏）").slice(0, 80));
} catch (e) {
  check("verify-perf3 执行", false, String(e?.message ?? e).slice(0, 300));
} finally {
  if (browser) await browser.close().catch(() => {});
  await stopServer();
  if (preview) try { process.kill(-preview.pid, "SIGTERM"); } catch {}
  rmSync(dataDir, { recursive: true, force: true });
}
const passed = results.filter((r) => r.ok).length;
console.log(`\nverify-perf3: ${passed}/${results.length} PASS`);
process.exit(passed === results.length ? 0 : 1);
