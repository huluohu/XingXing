import { buildApp } from "./app.js";
import { openDb } from "./db.js";

const port = Number(process.env.PORT ?? 3210);
const host = process.env.HOST ?? "0.0.0.0";

const db = await openDb();
const app = await buildApp(db);
await app.listen({ port, host });
console.log(
  `狌狌服务端已启动 http://${host}:${port}（数据库：${
    db.kind === "postgres" ? "PostgreSQL" : "PGlite 嵌入式"
  }）`,
);

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, async () => {
    await app.close().catch(() => {});
    await db.close().catch(() => {});
    process.exit(0);
  });
}
