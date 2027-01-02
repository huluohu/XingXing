// 性能防回归（性能专项第2段C）：PERF_SCALE=ci（1000 页/500 行/1000 块）
// 跑 perf-client + perf-server 并断言阈值，超阈值退出码 1（CI 红）。
// 用法：先 npm run build && npm run build:server，再 node 本脚本
//   --client-only / --server-only  只跑一端
//
// 阈值依据：2026-12-31 本机 CI 档实测（括号内）留约 4–6 倍余量防
// 宿主负载 flaky，同时卡住量级回归——全量扫描/全量渲染/旧倒排表示
// 这类退化在 CI 档也会越过阈值数倍（基线全量数字见 docs/performance.md：
// 服务端中文搜索 6.11s、树 DOM 429063、库体积原文 78 倍）。
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const args = new Set(process.argv.slice(2));
const tmp = mkdtempSync(path.join(tmpdir(), "migu-verify-perf-"));

const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? " — " + detail : ""}`);
};
const under = (name, value, limit, unit = "ms") =>
  check(name, typeof value === "number" && value < limit,
    `${typeof value === "number" ? value.toFixed(1) : value}${unit} < ${limit}${unit}`);

function runPerf(script, outFile, extraEnv = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn("node", [script], {
      cwd: root,
      env: Object.fromEntries(
        Object.entries({
          ...process.env, PERF_SCALE: "ci", PERF_OUT: outFile, ...extraEnv,
        }).filter(([, v]) => v !== undefined),
      ),
      stdio: "inherit",
    });
    child.on("error", reject);
    child.on("exit", (code) => {
      if (code !== 0) reject(new Error(`${script} 退出码 ${code}`));
      else resolve(JSON.parse(readFileSync(outFile, "utf8")));
    });
  });
}

try {
  if (!args.has("--server-only")) {
    const c = await runPerf(
      "apps/client/scripts/perf-client.mjs",
      path.join(tmp, "client.json"),
    );
    console.log("\n[verify-perf] 客户端阈值断言（CI 档 1000 页/500 行）");
    under("空工作区首载", c.emptyFirstLoadMs, 3000); // 实测 885
    under("冷启动（索引未建）", c.coldStartMs, 4000); // 实测 1070
    under("首次搜索（距 reload）", c.firstSearchFromReloadMs, 8000); // 实测 2100
    under("热重载中位", c.warmReloadMs, 4000); // 实测 1090
    for (const [cat, label] of [["zh", "中文"], ["pinyin", "拼音"], ["initials", "首字母"]]) {
      under(`搜索${label} p50`, c.search?.[cat]?.p50, 30); // 实测 1.3/4.7/4.3
      check(`搜索${label} 零命中查询为 0`,
        (c.search?.[cat]?.zeroHitQueries?.length ?? 1) === 0);
    }
    under("页面树展开 DOM 行数", c.treeRowsExpanded, 60, " 行"); // 实测 18
    under("页面树展开总 DOM", c.domNodesTreeExpanded, 6000, " 节点"); // 实测 2229
    under("数据库打开", c.dbOpenMs, 4000); // 实测 594
    under("数据库 DOM 行数", c.dbDomRows, 80, " 行"); // 实测 35
    under("看板打开", c.dbKanbanMs, 4000); // 实测 620
    under("看板 DOM 卡数", c.dbKanbanDomCards, 80, " 卡"); // 实测 36
    // 画廊按行虚拟化（性能优化一期 §1.2）：5000 卡全量曾 9.28s/DOM 222918
    under("画廊打开", c.dbGalleryMs, 4000);
    under("画廊 DOM 卡数", c.dbGalleryDomCards, 80, " 卡");
    check("客户端量测无阶段失败", !c.errors?.length && !c.fatal,
      JSON.stringify(c.errors ?? c.fatal ?? ""));
  }

  if (!args.has("--client-only")) {
    // PERF_PORT 是客户端 preview 端口，服务端量测用自己的默认端口
    const s = await runPerf(
      "apps/server/scripts/perf-server.mjs",
      path.join(tmp, "server.json"),
      { PERF_PORT: undefined },
    );
    console.log("\n[verify-perf] 服务端阈值断言（CI 档 1000 页/500 行，PGlite）");
    under("导入吞吐", s.import?.msPerPage, 60, "ms/页"); // 实测 14
    const seq = s.apiSequential ?? {};
    under("服务端搜索中文 p50", seq["search-zh"]?.p50, 150); // 实测 24.9
    under("服务端搜索拼音 p50", seq["search-pinyin"]?.p50, 150); // 实测 12.7
    under("服务端搜索首字母 p50", seq["search-initials"]?.p50, 150); // 实测 22.3
    under("页面列表第1页 p50", seq["pages-list-page1"]?.p50, 200); // 实测 31.5
    under("数据库第1页 p50", seq["database-page1"]?.p50, 200); // 实测 23.1
    under("页面详情 p50", seq["doc-get"]?.p50, 150); // 实测 14.6
    under("反链 p50", seq["backlinks"]?.p50, 150); // 实测 7.9
    under("全库体积/原文", s.dbRatioVsRaw, 8, "x"); // 实测 4.52
    const allErrors = [
      ...Object.values(seq),
      ...Object.entries(s.apiConcurrent ?? {})
        .filter(([k]) => !["wallMs", "totalRequests", "reqPerSec"].includes(k))
        .map(([, v]) => v),
    ].reduce((sum, v) => sum + (v?.errors ?? 0), 0);
    check("服务端接口零错误（顺序+5并发）", allErrors === 0, `errors=${allErrors}`);
    check("服务端量测无阶段失败", !s.errors?.length && !s.fatal,
      JSON.stringify(s.errors ?? s.fatal ?? ""));
  }
} catch (e) {
  check("verify-perf 执行", false, String(e?.message ?? e));
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
const failed = results.filter((r) => !r.ok);
console.log(`\nverify-perf: ${results.length - failed.length}/${results.length} PASS`);
process.exit(failed.length ? 1 : 0);
