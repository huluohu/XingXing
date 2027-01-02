// 嵌入式 PGlite → 外部 PostgreSQL 迁移工具（性能三期 §4.1）。
//
// 一条命令：
//   node apps/server/dist/migrate-to-pg.js \
//     --to postgres://user:pass@host:5432/migu \
//     [--from-pglite ./data/pglite] [--attachments ./data/attachments]
//     [--backup-dir ./data/backup-<时间>] [--force]
//     [--allow-missing-attachments]
//
// 安全顺序（任一步失败都不动源数据）：
//   1. 先备份：整拷 PGlite 数据目录 + 附件 sha 清单到 backup-dir，
//      备份失败直接中止；
//   2. 附件对账：attachments 表每条 sha256 与附件目录文件逐个
//      校验（存在+哈希），不一致中止（--allow-missing-attachments
//      只放行缺失，不放行哈希不一致）；
//   3. 目标库须为空（已有用户/页面数据拒绝，--force 先清空全部
//      业务表）；目标先跑版本化迁移建 schema；
//   4. 全表复制在目标单事务内完成：中途失败/被杀进程整体回滚，
//      目标保持空库（只有 schema），源库只读不写；
//   5. 索引重建：删目标 kv 的 search_index_version 标记并真实
//      buildApp 一次触发 ensureSearchIndex 全量重建 postings，
//      再对账页数/附件/索引行数，报告 JSON 打到 stdout 并落
//      backup-dir/migration-report.json。
// 迁移期间请先停服（源库单写者，工具不做在线双写）。
//
// 测试钩子（verify-perf3 故障注入用，生产勿设）：
//   MIGU_MIGRATE_FAIL_AFTER=<table>   复制该表后抛错
//   MIGU_MIGRATE_SLEEP_AFTER=<table>:<ms> 复制该表后停留（模拟中断）
import { cp, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import path from "node:path";
import { openDbAt, type Db } from "./db.js";
import { buildApp } from "./app.js";

/** FK 安全复制顺序（父表先行）；未知表按字母序追加在后。 */
const TABLE_ORDER = [
  "users", "workspaces", "workspace_members", "sessions",
  "refresh_token_history", "pages", "page_docs", "databases",
  "row_values", "page_links", "page_versions", "templates",
  "search_pages", "search_terms", "search_postings", "attachments",
  "kv", "page_permissions", "page_shares", "workspace_invites",
  "api_keys", "comment_threads", "comments", "webhooks",
  "webhook_deliveries", "automation_rules", "automation_logs",
  "page_embeddings", "pdf_annotations", "board_elements",
  "mcp_audit_log",
];
const SEQUENCES = ["search_page_seq", "workspace_seq"];

interface Args {
  to: string;
  fromPglite: string;
  attachments: string;
  backupDir: string;
  force: boolean;
  allowMissingAttachments: boolean;
}

function parseArgs(argv: string[]): Args {
  const get = (name: string): string | undefined => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const to = get("--to") ?? process.env.DATABASE_URL;
  if (!to) {
    throw new Error("缺少目标库：--to postgres://… 或环境变量 DATABASE_URL");
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  return {
    to,
    fromPglite: get("--from-pglite") ?? process.env.PGLITE_DATA_DIR ?? "./data/pglite",
    attachments: get("--attachments") ?? process.env.ATTACHMENT_DIR ?? "./data/attachments",
    backupDir: get("--backup-dir") ?? `./data/backup-before-pg-migration-${stamp}`,
    force: argv.includes("--force"),
    allowMissingAttachments: argv.includes("--allow-missing-attachments"),
  };
}

const log = (s: string) => console.error(`[migrate-to-pg] ${s}`);

async function sha256File(file: string): Promise<string> {
  const buf = await readFile(file);
  return createHash("sha256").update(buf).digest("hex");
}

interface ColumnInfo { name: string; dataType: string; udtName: string }

async function listTables(db: Db): Promise<string[]> {
  const rows = await db.query<{ table_name: string }>(
    `SELECT table_name FROM information_schema.tables
     WHERE table_schema='public' AND table_type='BASE TABLE'`,
  );
  return rows.map((r) => r.table_name);
}

async function listColumns(db: Db, table: string): Promise<ColumnInfo[]> {
  const rows = await db.query<Record<string, string>>(
    `SELECT column_name, data_type, udt_name FROM information_schema.columns
     WHERE table_schema='public' AND table_name=$1 ORDER BY ordinal_position`,
    [table],
  );
  return rows.map((r) => ({
    name: r.column_name, dataType: r.data_type, udtName: r.udt_name,
  }));
}

function convert(value: unknown, col: ColumnInfo): unknown {
  if (value === null || value === undefined) return null;
  if (col.dataType === "jsonb" || col.dataType === "json") {
    return typeof value === "string" ? value : JSON.stringify(value);
  }
  if (col.dataType === "bytea") {
    if (Buffer.isBuffer(value)) return value;
    if (value instanceof Uint8Array) return Buffer.from(value);
    return value;
  }
  if (typeof value === "bigint") return Number(value);
  return value;
}

async function countRows(db: Db, table: string): Promise<number> {
  const rows = await db.query<{ n: number }>(
    `SELECT COUNT(*)::int AS n FROM "${table}"`,
  );
  return Number(rows[0].n);
}

export async function migrateToPg(args: Args): Promise<Record<string, unknown>> {
  const startedAt = Date.now();
  // 1) 先备份（源目录整拷；附件只记清单，文件本体不搬家——
  //    外部 PG 模式附件仍走 ATTACHMENT_DIR/S3，路径不变）
  await stat(args.fromPglite).catch(() => {
    throw new Error(`源 PGlite 数据目录不存在：${args.fromPglite}`);
  });
  await mkdir(args.backupDir, { recursive: true });
  const backupPglite = path.join(args.backupDir, "pglite");
  log(`备份源数据目录 → ${backupPglite}`);
  await cp(args.fromPglite, backupPglite, { recursive: true });

  const source = await openDbAt({ pgliteDir: args.fromPglite });
  let target: Db | null = null;
  try {
    // 2) 附件对账（先于任何目标写入）
    const attachmentRows = await source.query<Record<string, unknown>>(
      "SELECT id, sha256, backend FROM attachments",
    ).catch(() => [] as Record<string, unknown>[]);
    const manifest: { id: string; sha256: string; status: string }[] = [];
    let missing = 0;
    let mismatched = 0;
    for (const row of attachmentRows) {
      const sha = String(row.sha256);
      if (row.backend && row.backend !== "local") {
        manifest.push({ id: String(row.id), sha256: sha, status: `backend:${row.backend}` });
        continue;
      }
      const file = path.join(args.attachments, sha);
      try {
        const actual = await sha256File(file);
        if (actual === sha) manifest.push({ id: String(row.id), sha256: sha, status: "ok" });
        else { mismatched++; manifest.push({ id: String(row.id), sha256: sha, status: "sha-mismatch" }); }
      } catch {
        missing++;
        manifest.push({ id: String(row.id), sha256: sha, status: "missing" });
      }
    }
    await writeFile(
      path.join(args.backupDir, "attachments-manifest.json"),
      JSON.stringify(manifest, null, 2),
    );
    log(`附件对账：共 ${manifest.length}，缺失 ${missing}，哈希不一致 ${mismatched}`);
    if (mismatched > 0) throw new Error(`附件哈希不一致 ${mismatched} 个，中止（源数据未动）`);
    if (missing > 0 && !args.allowMissingAttachments) {
      throw new Error(
        `附件文件缺失 ${missing} 个，中止。确认可接受后加 --allow-missing-attachments 重跑`,
      );
    }

    // 3) 目标建 schema + 空库检查
    target = await openDbAt({ databaseUrl: args.to });
    const targetTables = await listTables(target);
    const existingUsers = targetTables.includes("users")
      ? await countRows(target, "users") : 0;
    const existingPages = targetTables.includes("pages")
      ? await countRows(target, "pages") : 0;
    if ((existingUsers > 0 || existingPages > 0) && !args.force) {
      throw new Error(
        `目标库已有数据（users=${existingUsers} pages=${existingPages}），拒绝覆盖；` +
        "确认清空重迁加 --force",
      );
    }

    const sourceTables = (await listTables(source))
      .filter((t) => t !== "schema_migrations");
    const ordered = [
      ...TABLE_ORDER.filter((t) => sourceTables.includes(t)),
      ...sourceTables.filter((t) => !TABLE_ORDER.includes(t)).sort(),
    ];
    const tableCounts: Record<string, number> = {};

    // 4) 单事务复制（失败/中断整体回滚）
    const failAfter =
      process.env.MIGU_MIGRATE_FAIL_AFTER ?? process.env.XINGXING_MIGRATE_FAIL_AFTER;
    const sleepSpec =
      process.env.MIGU_MIGRATE_SLEEP_AFTER ?? process.env.XINGXING_MIGRATE_SLEEP_AFTER;
    await target.tx(async (tx) => {
      if (args.force) {
        const wipe = [...ordered].reverse()
          .map((t) => `"${t}"`).join(", ");
        if (wipe) await tx.exec(`TRUNCATE ${wipe} CASCADE`);
      }
      for (const table of ordered) {
        const cols = await listColumns(source, table);
        const colNames = cols.map((c) => `"${c.name}"`).join(", ");
        const rows = await source.query<Record<string, unknown>>(
          `SELECT ${colNames} FROM "${table}"`,
        );
        const CHUNK = 200;
        for (let s = 0; s < rows.length; s += CHUNK) {
          const part = rows.slice(s, s + CHUNK);
          const values = part.map((_, ri) =>
            `(${cols.map((c, ci) => {
              const ph = `$${ri * cols.length + ci + 1}`;
              return c.dataType === "jsonb" ? `${ph}::jsonb` : ph;
            }).join(",")})`,
          ).join(",");
          const params = part.flatMap((row) =>
            cols.map((c) => convert(row[c.name], c)),
          );
          await tx.query(
            `INSERT INTO "${table}" (${colNames}) VALUES ${values}`,
            params,
          );
        }
        tableCounts[table] = rows.length;
        log(`复制 ${table}: ${rows.length} 行`);
        if (failAfter === table) {
          throw new Error(`故障注入：复制 ${table} 后失败（测试钩子）`);
        }
        if (sleepSpec) {
          const [t, ms] = sleepSpec.split(":");
          if (t === table) {
            log(`故障注入：复制 ${table} 后停留 ${ms}ms（测试钩子）`);
            await new Promise((r) => setTimeout(r, Number(ms) || 0));
          }
        }
      }
      for (const seq of SEQUENCES) {
        const rows = await source.query<Record<string, unknown>>(
          `SELECT last_value, is_called FROM ${seq}`,
        ).catch(() => [] as Record<string, unknown>[]);
        if (rows[0]) {
          await tx.query(
            "SELECT setval($1, $2, $3)",
            [seq, Number(rows[0].last_value), Boolean(rows[0].is_called)],
          );
        }
      }
      // 索引重建标记：删掉让首启 ensureSearchIndex 全量重建
      await tx.query("DELETE FROM kv WHERE key='search_index_version'");
    });

    // 5) 真实 buildApp 触发索引重建 + 对账
    log("触发索引重建（buildApp → ensureSearchIndex）…");
    const app = await buildApp(target);
    await app.close();
    const [srcPages, dstPages, srcSearch, dstSearch, dstPostings] =
      await Promise.all([
        countRows(source, "pages"),
        countRows(target, "pages"),
        countRows(source, "search_pages"),
        countRows(target, "search_pages"),
        countRows(target, "search_postings"),
      ]);
    const report = {
      ok: srcPages === dstPages && srcSearch === dstSearch,
      durationMs: Date.now() - startedAt,
      backupDir: args.backupDir,
      tables: tableCounts,
      pages: { source: srcPages, target: dstPages },
      attachments: {
        total: manifest.length, missing, mismatched,
        manifest: path.join(args.backupDir, "attachments-manifest.json"),
      },
      searchIndex: {
        searchPagesSource: srcSearch,
        searchPagesTarget: dstSearch,
        postingsRowsAfterRebuild: dstPostings,
      },
      nextStep:
        "把 DATABASE_URL 指向目标库启动服务即可；源 PGlite 目录与备份保留，确认无误后再自行清理",
    };
    await writeFile(
      path.join(args.backupDir, "migration-report.json"),
      JSON.stringify(report, null, 2),
    );
    if (!report.ok) throw new Error(`对账不一致：${JSON.stringify(report.pages)}`);
    return report;
  } finally {
    await source.close().catch(() => {});
    if (target) await target.close().catch(() => {});
  }
}

const isMain = process.argv[1]
  && path.resolve(process.argv[1]).endsWith("migrate-to-pg.js");
if (isMain) {
  process.env.LOG_LEVEL ??= "silent"; // stdout 只留对账报告 JSON
  migrateToPg(parseArgs(process.argv.slice(2)))
    .then((report) => {
      console.log(JSON.stringify(report, null, 2));
    })
    .catch((e) => {
      console.error(`[migrate-to-pg] 失败：${e instanceof Error ? e.message : e}`);
      console.error("[migrate-to-pg] 源数据未动；目标库若已开始复制已整体回滚。备份目录保留。");
      process.exit(1);
    });
}
