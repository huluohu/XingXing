// AI 代理验收：mock OpenAI 兼容上游（SSE 流式/401/404），经服务端
// /api/ai/proxy 转发；未登录 401、SSRF 内网拒绝、路径限制、Key 透传不落库。
// 用法：先 npm run build:server，再 node 本脚本。
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const PORT = 33221;
const UPSTREAM_PORT = 34571;
const BASE = `http://127.0.0.1:${PORT}`;
const UPSTREAM = `http://127.0.0.1:${UPSTREAM_PORT}`;
const dataDir = mkdtempSync(path.join(tmpdir(), "migu-ai-proxy-"));

const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? " — " + detail : ""}`);
};

/* mock 上游：按 model 分流正常 SSE / 401 / 404，并记录收到的 Authorization */
let lastAuth = null;
const upstream = createServer((req, res) => {
  let body = "";
  req.on("data", (d) => (body += d));
  req.on("end", () => {
    lastAuth = req.headers.authorization ?? null;
    const payload = JSON.parse(body || "{}");
    if (payload.model === "bad-key") {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "invalid api key" } }));
      return;
    }
    if (payload.model === "no-model") {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "model not found" } }));
      return;
    }
    if (payload.model === "hang-first") {
      // 首包挂起：4 秒不回响应头（代理首包超时应快速失败）
      const t = setTimeout(() => { res.writeHead(200); res.end("{}"); }, 4000);
      req.on("close", () => clearTimeout(t));
      return;
    }
    if (payload.model === "stall-stream") {
      // 流式中途空闲：回一包后不再发（代理空闲超时应收尾）
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "半截" } }] })}\n\n`);
      return;
    }
    if (req.url.endsWith("/embeddings")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ index: 0, embedding: [0.1, 0.2] }] }));
      return;
    }
    if (payload.stream) {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "你好" } }] })}\n\n`);
      setTimeout(() => {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "，世界" } }] })}\n\n`);
        res.write("data: [DONE]\n\n");
        res.end();
      }, 150);
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        model: payload.model,
        choices: [{ message: { content: "pong" } }],
      }),
    );
  });
});
await new Promise((r) => upstream.listen(UPSTREAM_PORT, "127.0.0.1", r));

const server = spawn("node", ["apps/server/dist/index.js"], {
  cwd: root,
  env: {
    ...process.env,
    PORT: String(PORT),
    HOST: "127.0.0.1",
    PGLITE_DATA_DIR: dataDir,
    ALLOW_REGISTRATION: "true",
    LOG_LEVEL: "silent",
    // 验收专用：精确放行 mock 上游 origin（生产不设，SSRF 校验照常）
    MIGU_AI_PROXY_TEST_ORIGIN: UPSTREAM,
    // 超时验收：首包/空闲都压到 900ms（生产默认 15s/60s）
    MIGU_AI_PROXY_FIRST_BYTE_MS: "900",
    MIGU_AI_PROXY_IDLE_MS: "900",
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
      if (r.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error("server not up\n" + serverLog);
}

async function proxy(token, body) {
  const r = await fetch(`${BASE}/api/ai/proxy`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });
  return r;
}

try {
  await waitHealth();
  const reg = await fetch(`${BASE}/api/auth/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: "ai@test.dev", password: "password-1", name: "AI" }),
  }).then((r) => r.json());
  const token = reg.tokens.accessToken;
  check("注册拿 token", Boolean(token));

  const unauth = await proxy(null, {
    url: `${UPSTREAM}/v1/chat/completions`,
    apiKey: "sk-test",
    payload: { model: "glm-5.3-flash", messages: [] },
  });
  check("未登录代理 401", unauth.status === 401, String(unauth.status));

  const t0 = Date.now();
  const streamResp = await proxy(token, {
    url: `${UPSTREAM}/api/coding/paas/v4/chat/completions`,
    apiKey: "sk-zhipu-test",
    payload: { model: "glm-5.3-flash", messages: [{ role: "user", content: "hi" }], stream: true },
  });
  const reader = streamResp.body.getReader();
  const decoder = new TextDecoder();
  let firstChunkMs = null;
  let text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (firstChunkMs === null) firstChunkMs = Date.now() - t0;
    text += decoder.decode(value, { stream: true });
  }
  check(
    "SSE 流式透传",
    streamResp.status === 200 && text.includes("你好") && text.includes("，世界") && text.includes("[DONE]"),
    `首包 ${firstChunkMs}ms`,
  );
  check("流式不缓冲（首包早于上游第二包）", firstChunkMs !== null && firstChunkMs < 140, `${firstChunkMs}ms`);
  check("Key 透传到上游", lastAuth === "Bearer sk-zhipu-test", String(lastAuth));
  check("上游状态头", streamResp.headers.get("x-migu-ai-upstream") === "200");

  const badKey = await proxy(token, {
    url: `${UPSTREAM}/v1/chat/completions`,
    apiKey: "sk-wrong",
    payload: { model: "bad-key", messages: [] },
  });
  const badKeyBody = await badKey.text();
  check(
    "供应商 401 原样透传（区别于登录 401）",
    badKey.status === 401 &&
      badKey.headers.get("x-migu-ai-upstream") === "401" &&
      badKeyBody.includes("invalid api key"),
  );

  const noModel = await proxy(token, {
    url: `${UPSTREAM}/v1/chat/completions`,
    apiKey: "sk-test",
    payload: { model: "no-model", messages: [] },
  });
  check("供应商 404 透传", noModel.status === 404 && noModel.headers.get("x-migu-ai-upstream") === "404");

  const embed = await proxy(token, {
    url: `${UPSTREAM}/v1/embeddings`,
    apiKey: "sk-test",
    payload: { model: "embedding-3", input: ["hi"] },
  });
  const embedJson = await embed.json();
  check("embeddings 转发", embed.status === 200 && embedJson.data?.[0]?.embedding?.length === 2);

  const ssrf = await proxy(token, {
    url: `http://127.0.0.1:${PORT}/api/health/chat/completions`,
    apiKey: "sk-test",
    payload: { model: "x", messages: [] },
  });
  check("SSRF 内网拒绝", ssrf.status === 400 && !ssrf.headers.get("x-migu-ai-upstream"), String(ssrf.status));

  const badPath = await proxy(token, {
    url: `${UPSTREAM}/v1/models`,
    apiKey: "sk-test",
    payload: { model: "x" },
  });
  check("非 chat/embeddings 路径拒绝", badPath.status === 400, String(badPath.status));

  const hangT0 = Date.now();
  const hang = await proxy(token, {
    url: `${UPSTREAM}/v1/chat/completions`,
    apiKey: "sk-test",
    payload: { model: "hang-first", messages: [], stream: true },
  });
  const hangBody = await hang.text();
  check(
    "首包超时快速失败 504 人话报错",
    hang.status === 504 && Date.now() - hangT0 < 3000 && hangBody.includes("没响应"),
    `status=${hang.status} ${Date.now() - hangT0}ms`,
  );

  const stallT0 = Date.now();
  const stall = await proxy(token, {
    url: `${UPSTREAM}/v1/chat/completions`,
    apiKey: "sk-test",
    payload: { model: "stall-stream", messages: [], stream: true },
  });
  const stallText = await stall.text();
  check(
    "流式空闲超时收尾（不无限挂起）",
    stall.status === 200 && stallText.includes("半截") && Date.now() - stallT0 < 3000,
    `${Date.now() - stallT0}ms`,
  );

  const unreachable = await proxy(token, {
    url: "https://nonexistent-provider-xyz.invalid/v1/chat/completions",
    apiKey: "sk-test",
    payload: { model: "x", messages: [] },
  });
  check(
    "上游不可达分类 502/422/400/504（首包超时）",
    [400, 422, 502, 504].includes(unreachable.status) && !unreachable.headers.get("x-migu-ai-upstream"),
    String(unreachable.status),
  );
} catch (e) {
  console.error("ERROR", e);
  check("脚本执行", false, String(e?.message ?? e));
} finally {
  upstream.close();
  server.kill("SIGTERM");
  rmSync(dataDir, { recursive: true, force: true });
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
