// 数据库层：生产 PostgreSQL（pg），本地/测试无 PG 时用 PGlite
// （嵌入式真 Postgres，同一套 SQL 与迁移）。DATABASE_URL 存在走 pg，
// 否则走 PGlite（PGLITE_DATA_DIR 指定目录，缺省 ./data/pglite）。
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

export interface Db {
  query<T = Record<string, unknown>>(
    sql: string,
    params?: unknown[],
  ): Promise<T[]>;
  tx<T>(fn: (db: Db) => Promise<T>): Promise<T>;
  /** 多语句脚本（迁移用）：pg simple query / PGlite exec。 */
  exec(sql: string): Promise<void>;
  close(): Promise<void>;
  kind: "postgres" | "pglite";
}

class PgDb implements Db {
  kind = "postgres" as const;
  private pool: pg.Pool;
  constructor(url: string) {
    const max = Math.max(1, Math.floor(Number(process.env.PG_POOL_MAX)) || 10);
    this.pool = new pg.Pool({ connectionString: url, max });
    // bigint 时间戳按 number 返回（epoch ms 在安全整数内）
    pg.types.setTypeParser(20, (v: string) => Number(v));
  }
  async query<T>(sql: string, params: unknown[] = []): Promise<T[]> {
    const r = await this.pool.query(sql, params as never[]);
    return r.rows as T[];
  }
  async tx<T>(fn: (db: Db) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    const inner: Db = {
      kind: this.kind,
      query: async <U>(sql: string, params: unknown[] = []) =>
        (await client.query(sql, params as never[])).rows as U[],
      tx: async (f) => f(inner),
      exec: async (sql: string) => { await client.query(sql); },
      close: async () => {},
    };
    try {
      await client.query("BEGIN");
      const out = await fn(inner);
      await client.query("COMMIT");
      return out;
    } catch (e) {
      await client.query("ROLLBACK").catch(() => {});
      throw e;
    } finally {
      client.release();
    }
  }
  async exec(sql: string): Promise<void> {
    await this.pool.query(sql);
  }
  async close(): Promise<void> {
    await this.pool.end();
  }
}

class PgliteDb implements Db {
  kind = "pglite" as const;
  private db: import("@electric-sql/pglite").PGlite;
  private queue: Promise<unknown> = Promise.resolve();
  private constructor(db: import("@electric-sql/pglite").PGlite) {
    this.db = db;
  }
  static async open(dataDir: string): Promise<PgliteDb> {
    const { PGlite } = await import("@electric-sql/pglite");
    const db = new PGlite(dataDir);
    await db.waitReady;
    return new PgliteDb(db);
  }
  private run<T>(fn: () => Promise<T>): Promise<T> {
    // PGlite 单连接：串行化，避免事务交错
    const p = this.queue.then(fn, fn);
    this.queue = p.catch(() => {});
    return p;
  }
  private async rawQuery<T>(sql: string, params: unknown[]): Promise<T[]> {
    const r = await this.db.query(sql, params as never[]);
    return (r.rows as Record<string, unknown>[]).map((row) => {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(row)) {
        out[k] = typeof v === "bigint" ? Number(v) : v;
      }
      return out;
    }) as T[];
  }
  query<T>(sql: string, params: unknown[] = []): Promise<T[]> {
    return this.run(() => this.rawQuery<T>(sql, params));
  }
  tx<T>(fn: (db: Db) => Promise<T>): Promise<T> {
    return this.run(async () => {
      const inner: Db = {
        kind: this.kind,
        query: <U>(sql: string, params: unknown[] = []) =>
          this.rawQuery<U>(sql, params),
        tx: async (f) => f(inner),
        exec: async (sql: string) => { await this.db.exec(sql); },
        close: async () => {},
      };
      await this.rawQuery("BEGIN", []);
      try {
        const out = await fn(inner);
        await this.rawQuery("COMMIT", []);
        return out;
      } catch (e) {
        await this.rawQuery("ROLLBACK", []).catch(() => {});
        throw e;
      }
    });
  }
  exec(sql: string): Promise<void> {
    return this.run(async () => { await this.db.exec(sql); });
  }
  async close(): Promise<void> {
    await this.db.close();
  }
}

export async function openDb(): Promise<Db> {
  const url = process.env.DATABASE_URL;
  return openDbAt(
    url ? { databaseUrl: url } : { pgliteDir: process.env.PGLITE_DATA_DIR ?? "./data/pglite" },
  );
}

/** 按显式目标开库并跑迁移（迁移工具/测试用，不读环境变量）。 */
export async function openDbAt(
  target: { databaseUrl: string } | { pgliteDir: string },
): Promise<Db> {
  const db = "databaseUrl" in target
    ? new PgDb(target.databaseUrl)
    : await PgliteDb.open(target.pgliteDir);
  await migrate(db);
  return db;
}

/** 版本化迁移：migrations/NNN_name.sql 按序执行，已应用记录在 schema_migrations。 */
async function migrate(db: Db): Promise<void> {
  await db.query(
    `CREATE TABLE IF NOT EXISTS schema_migrations (
       version TEXT PRIMARY KEY, applied_at BIGINT NOT NULL)`,
  );
  const here = path.dirname(fileURLToPath(import.meta.url));
  const dir = path.resolve(here, "../migrations");
  const files = (await readdir(dir)).filter((f) => f.endsWith(".sql")).sort();
  const applied = new Set(
    (await db.query<{ version: string }>("SELECT version FROM schema_migrations")).map(
      (r) => r.version,
    ),
  );
  for (const file of files) {
    if (applied.has(file)) continue;
    const sql = await readFile(path.join(dir, file), "utf8");
    await db.tx(async (tx) => {
      // 迁移文件多语句：pg/PGlite 均支持 simple query 多语句（无参数）
      await tx.exec(sql);
      await tx.query(
        "INSERT INTO schema_migrations(version, applied_at) VALUES($1,$2)",
        [file, Date.now()],
      );
    });
  }
}
