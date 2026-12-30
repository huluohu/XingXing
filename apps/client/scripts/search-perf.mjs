// 搜索性能量测：种子灌 200 页 × 平均约 2000 字，量首次建索引耗时（Worker）、
// 单查耗时（多类查询）、索引体积（search_terms+search_pages JSON 字节 vs 原文）。
// 用法：先 npm run build，再 node apps/client/scripts/search-perf.mjs
import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";

const require = createRequire(process.env.PLAYWRIGHT_ANCHOR || "/home/hatch/workspace/verify-lab/anchor.js");
const { chromium } = require("playwright");
const BASE = "http://127.0.0.1:4173";

const server = spawn("npm", ["run", "preview"], {
  cwd: "/home/hatch/workspace/xingxing",
  stdio: "ignore",
  detached: true,
});
async function waitServer() {
  for (let i = 0; i < 60; i++) {
    try { const r = await fetch(BASE); if (r.ok) return; } catch {}
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error("preview server not up");
}

const SENTENCES = [
  "本地优先的知识库把数据主权还给用户，离线也能完整工作。",
  "中文搜索需要预分词，二字词的召回率决定了日常体验。",
  "同步引擎用冲突自由复制数据类型保证多端一致。",
  "产品思考的第一原则是数据可靠性，其次才是功能广度。",
  "块编辑器支持拖拽排序、斜杠菜单与 Markdown 快捷输入。",
  "自托管部署用单个容器加数据库，运维成本压到最低。",
  "双链与反向链接让笔记之间形成网状结构而非孤岛。",
  "拼音首字母搜索是中文用户的高频习惯，必须支持。",
  "版本历史与回收站是误删恢复的最后防线。",
  "导出自由是信任货币，数据格式必须开放可读。",
  "移动端输入法兼容性要在骨架期就做真机矩阵验证。",
  "数据库表格视图支持属性、筛选、排序与分组。",
  "人工智能写作辅助走用户自己的密钥，不锁档位。",
  "页面级权限决定了团队协作的边界与安全感。",
  "全文索引增量更新只重算被修改的那一页。",
  "命令面板是高效导航的入口，键盘流不能断。",
  "主题系统用变量成套校准，深色与护眼都要精致。",
  "山海经异兽志记录招摇之山的白耳猿，能言知往事。",
  "旅行计划包含京都五日行程与行李清单的细节。",
  "读书笔记摘录了存储接口与同步协议的关键段落。",
];
const TOPICS = ["产品", "搜索", "同步", "编辑器", "部署", "协作", "导出", "移动端", "数据库", "主题"];

function makePage(i) {
  const title = `第${i + 1}页·${TOPICS[i % TOPICS.length]}研究`;
  const paras = [];
  let chars = 0;
  let k = i;
  while (chars < 2000) {
    const s = SENTENCES[k % SENTENCES.length] + SENTENCES[(k + 7) % SENTENCES.length];
    paras.push(s);
    chars += s.length;
    k += 3;
  }
  paras.push(`本页专属标记词是紫石英${i}号矿脉，仅此一页出现。`);
  const t = (text) => [{ type: "text", text, styles: {} }];
  const doc = paras.map((p) => ({
    id: randomUUID(), type: "paragraph", props: {}, content: t(p), children: [],
  }));
  return { title, doc, chars };
}

let browser;
try {
  await waitServer();
  browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => console.log("PAGEERROR", e.message));
  await page.goto(BASE, { waitUntil: "networkidle" });
  await page.waitForSelector(".empty-state img");

  const seed = Array.from({ length: 200 }, (_, i) => makePage(i));
  const avgChars = Math.round(seed.reduce((a, p) => a + p.chars, 0) / seed.length);
  await page.evaluate(async (seedPages) => {
    const db = await new Promise((resolve, reject) => {
      const req = indexedDB.open("xingxing");
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    const ws = await new Promise((resolve, reject) => {
      const req = db.transaction("workspaces").objectStore("workspaces").getAll();
      req.onsuccess = () => resolve(req.result[0]);
      req.onerror = () => reject(req.error);
    });
    const now = Date.now();
    for (let start = 0; start < seedPages.length; start += 50) {
      await new Promise((resolve, reject) => {
        const tx = db.transaction(["pages", "docs"], "readwrite");
        seedPages.slice(start, start + 50).forEach((s, j) => {
          const i = start + j;
          const id = crypto.randomUUID();
          tx.objectStore("pages").put({
            id, workspaceId: ws.id, parentId: null, title: s.title, icon: null,
            sortOrder: i, createdAt: now - i * 1000, updatedAt: now - i * 1000,
            deletedAt: null,
          });
          tx.objectStore("docs").put({
            pageId: id, content: s.doc, yjsState: null, updatedAt: now,
          });
        });
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
      });
    }
  }, seed);
  console.log(`seeded 200 pages, avg ${avgChars} chars/page`);

  const reloadStart = Date.now();
  await page.reload({ waitUntil: "networkidle" });
  await page.waitForSelector(".page-title");
  // 等 Worker 建索引完成（searchPages 内部也会等 ready）
  const firstHit = await page.evaluate(async () => {
    const t0 = performance.now();
    const hits = await window.__xxStorage.searchPages("紫石英137号");
    return { ms: performance.now() - t0, hits: hits.length, title: hits[0]?.title };
  });
  const stats = await page.evaluate(() => window.__xxSearchStats ?? null);
  console.log("index stats:", JSON.stringify(stats));
  console.log(`reload→first search ready: ${Date.now() - reloadStart}ms, first query ${firstHit.ms.toFixed(1)}ms hits=${firstHit.hits} ${firstHit.title}`);

  const queries = [
    "本地优先", "中文搜索", "同步", "数据主权", "命令面板",
    "chanpin", "cpsk", "sousuo", "ss", "紫石英42号",
    "数据库表格", "拼音首字母", "导出自由", "主题", "编辑器",
    "notion", "kuaijie", "版本历史", "回收站", "山海经",
  ];
  const timings = await page.evaluate(async (qs) => {
    const out = [];
    for (const q of qs) {
      const t0 = performance.now();
      const hits = await window.__xxStorage.searchPages(q);
      out.push({ q, ms: performance.now() - t0, hits: hits.length });
    }
    return out;
  }, queries);
  const sorted = [...timings].sort((a, b) => a.ms - b.ms);
  const avg = timings.reduce((a, t) => a + t.ms, 0) / timings.length;
  const p95 = sorted[Math.floor(sorted.length * 0.95) - 1] ?? sorted[sorted.length - 1];
  console.log("queries:", timings.map((t) => `${t.q}=${t.ms.toFixed(1)}ms/${t.hits}`).join(" "));
  console.log(`query avg=${avg.toFixed(1)}ms p95=${p95.ms.toFixed(1)}ms max=${sorted[sorted.length - 1].ms.toFixed(1)}ms`);

  const sizes = await page.evaluate(async () => {
    const db = await new Promise((resolve, reject) => {
      const req = indexedDB.open("xingxing");
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    const all = (store) =>
      new Promise((resolve, reject) => {
        const req = db.transaction(store).objectStore(store).getAll();
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
    const bytes = (v) => new Blob([JSON.stringify(v)]).size;
    const terms = await all("search_terms");
    const pages = await all("search_pages");
    const docs = await all("docs");
    return {
      termRecords: terms.length,
      termsBytes: bytes(terms),
      pagesBytes: bytes(pages),
      bodyTextBytes: pages.reduce((a, p) => a + new Blob([p.bodyText]).size, 0),
      docsBytes: bytes(docs),
    };
  });
  const indexBytes = sizes.termsBytes + sizes.pagesBytes;
  console.log(
    `index size: terms=${(sizes.termsBytes / 1024).toFixed(0)}KB (${sizes.termRecords} terms) ` +
    `pages=${(sizes.pagesBytes / 1024).toFixed(0)}KB total=${(indexBytes / 1024 / 1024).toFixed(2)}MB ` +
    `bodyText=${(sizes.bodyTextBytes / 1024).toFixed(0)}KB ratio=${(indexBytes / sizes.bodyTextBytes).toFixed(2)}x`,
  );

  // 增量重索引耗时：改一页正文后立刻搜新词（flush 含防抖外的工作量）
  const inc = await page.evaluate(async () => {
    const storage = window.__xxStorage;
    const ws = await storage.getWorkspace();
    const pages = await storage.listPages(ws.id);
    const target = pages[0];
    const doc = await storage.getPageDoc(target.id);
    const content = [
      ...doc.content,
      {
        id: crypto.randomUUID(), type: "paragraph", props: {},
        content: [{ type: "text", text: "新增段落提到青金石矿脉与孔雀石。", styles: {} }],
        children: [],
      },
    ];
    const t0 = performance.now();
    await storage.savePageDoc({ pageId: target.id, content, yjsState: null, updatedAt: Date.now() });
    const hits = await storage.searchPages("青金石");
    return { ms: performance.now() - t0, hits: hits.length };
  });
  console.log(`incremental save+search: ${inc.ms.toFixed(1)}ms hits=${inc.hits}`);
} catch (e) {
  console.error("ERROR", e);
  process.exitCode = 1;
} finally {
  await browser?.close();
  try { process.kill(-server.pid, "SIGTERM"); } catch {}
}
