// 图床一期验收：服务端 S3 兼容附件后端。
// 内存 mock S3 独立复算 SigV4（请求头签名 + 预签名 query），覆盖：
// 上传进桶/内容寻址 key/去重（同工作区与跨工作区 HEAD 去重）、
// 预签名读取与篡改拒绝、签名 URL 302 现签、Bearer 代理直读、
// 权限门（局外人/未引用/私有页）、分享 SSR 现签与密码门不泄漏、
// 剪藏图片+快照同管线进桶、PUT 失败回退本地待同步、后台重试、
// 本地↔S3 双向迁移（哈希校验/不删源/失败续跑/幂等）、源副本回收、
// 孤儿回收删对象、存储面板后端分布、导出打包 S3 附件+失败逐项报告、
// 公开直链模式、未配置 S3 行为不变、凭据不进日志与统计接口。
// 真实云厂商（R2/OSS/COS/MinIO）不在本脚本范围，需另行实测。
// 用法：先 npm run build:server，再 node apps/server/scripts/verify-s3-attachments.mjs
import { spawn, execFile } from "node:child_process";
import { createHash, createHmac } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const PORT = 33247;
const BASE = `http://127.0.0.1:${PORT}`;
const BUCKET = "migu-test";
const ACCESS = "test-access-key";
const SECRET = "test-secret-key-do-not-log";
const REGION = "us-east-1";
const PW = "password-123";

const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? " — " + detail : ""}`);
};
const sha256 = (b) => createHash("sha256").update(b).digest("hex");
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=",
  "base64",
);
const pngOf = (fill, len = 2048) => Buffer.concat([PNG, Buffer.alloc(len, fill)]);

/* ---------- 内存 mock S3（独立验 SigV4） ---------- */
const objects = new Map(); // key -> {bytes, contentType}
const mockLog = []; // {method, key}
let failPutFor = null; // (key) => bool
const hmac = (key, data) => createHmac("sha256", key).update(data, "utf8").digest();
function signingKey(dateStamp) {
  return hmac(hmac(hmac(hmac(`AWS4${SECRET}`, dateStamp), REGION), "s3"), "aws4_request");
}
function expectedSignature({ method, pathname, canonicalQuery, headers, signedHeaders, payloadHash, amzDate, dateStamp }) {
  const canonicalHeaders = signedHeaders.map((n) => `${n}:${String(headers[n] ?? "").trim()}\n`).join("");
  const canonicalRequest = [method, pathname, canonicalQuery, canonicalHeaders, signedHeaders.join(";"), payloadHash].join("\n");
  const stringToSign = ["AWS4-HMAC-SHA256", amzDate, `${dateStamp}/${REGION}/s3/aws4_request`, sha256(canonicalRequest)].join("\n");
  return createHmac("sha256", signingKey(dateStamp)).update(stringToSign, "utf8").digest("hex");
}
const mock = http.createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    const body = Buffer.concat(chunks);
    const url = new URL(req.url, "http://mock");
    const pathname = url.pathname;
    const sendXml = (status, code) => {
      res.writeHead(status, { "content-type": "application/xml" });
      res.end(`<?xml version="1.0"?><Error><Code>${code}</Code></Error>`);
    };
    // 公开直链前缀（S3_PUBLIC_URL 模式）：免签
    if (pathname.startsWith("/public/")) {
      const key = decodeURIComponent(pathname.slice("/public/".length));
      const obj = objects.get(key);
      if (!obj) return sendXml(404, "NoSuchKey");
      res.writeHead(200, { "content-type": obj.contentType, "content-length": obj.bytes.length });
      return res.end(req.method === "HEAD" ? undefined : obj.bytes);
    }
    const parts = pathname.split("/").filter(Boolean).map(decodeURIComponent);
    if (parts[0] !== BUCKET || parts.length < 2) return sendXml(404, "NoSuchBucket");
    const key = parts.slice(1).join("/");
    mockLog.push({ method: req.method, key });

    // 鉴权：预签名 query 或 Authorization 头，二选一独立复算
    const q = url.searchParams;
    let authorized = false;
    if (q.get("X-Amz-Signature")) {
      const signedHeaders = (q.get("X-Amz-SignedHeaders") ?? "host").split(";");
      const canonicalQuery = [...q.entries()]
        .filter(([k]) => k !== "X-Amz-Signature")
        .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
        .sort()
        .join("&");
      const amzDate = q.get("X-Amz-Date") ?? "";
      const expires = Number(q.get("X-Amz-Expires") ?? 0);
      const issued = Date.UTC(
        +amzDate.slice(0, 4), +amzDate.slice(4, 6) - 1, +amzDate.slice(6, 8),
        +amzDate.slice(9, 11), +amzDate.slice(11, 13), +amzDate.slice(13, 15),
      );
      const expect = expectedSignature({
        method: req.method, pathname, canonicalQuery,
        headers: req.headers, signedHeaders,
        payloadHash: "UNSIGNED-PAYLOAD",
        amzDate, dateStamp: amzDate.slice(0, 8),
      });
      authorized = expect === q.get("X-Amz-Signature") && issued + expires * 1000 > Date.now();
    } else if (req.headers.authorization) {
      const m = req.headers.authorization.match(
        /^AWS4-HMAC-SHA256 Credential=([^/]+)\/(\d{8})\/([^/]+)\/s3\/aws4_request, SignedHeaders=([^,]+), Signature=([0-9a-f]+)$/,
      );
      if (m && m[1] === ACCESS) {
        const signedHeaders = m[4].split(";");
        const payloadHash = req.headers["x-amz-content-sha256"] ?? "";
        const expect = expectedSignature({
          method: req.method, pathname, canonicalQuery: "",
          headers: req.headers, signedHeaders, payloadHash,
          amzDate: req.headers["x-amz-date"] ?? "", dateStamp: m[2],
        });
        authorized = expect === m[5] && payloadHash === sha256(body);
      }
    }
    if (!authorized) return sendXml(403, "SignatureDoesNotMatch");

    if (req.method === "PUT") {
      if (failPutFor && failPutFor(key)) return sendXml(500, "InternalError");
      objects.set(key, { bytes: body, contentType: req.headers["content-type"] ?? "application/octet-stream" });
      res.writeHead(200, { etag: `"${sha256(body).slice(0, 32)}"` });
      return res.end();
    }
    if (req.method === "HEAD") {
      const obj = objects.get(key);
      if (!obj) return sendXml(404, "NoSuchKey");
      res.writeHead(200, { "content-type": obj.contentType, "content-length": obj.bytes.length });
      return res.end();
    }
    if (req.method === "GET") {
      const obj = objects.get(key);
      if (!obj) return sendXml(404, "NoSuchKey");
      res.writeHead(200, { "content-type": obj.contentType, "content-length": obj.bytes.length });
      return res.end(obj.bytes);
    }
    if (req.method === "DELETE") {
      objects.delete(key);
      res.writeHead(204);
      return res.end();
    }
    return sendXml(405, "MethodNotAllowed");
  });
});
await new Promise((r) => mock.listen(0, "127.0.0.1", r));
const MOCK = `http://127.0.0.1:${mock.address().port}`;

/* ---------- 本地剪藏文章源 ---------- */
const clipPng = pngOf(77, 1024);
const article = http.createServer((req, res) => {
  if (req.url.startsWith("/img/")) {
    res.writeHead(200, { "content-type": "image/png" });
    return res.end(clipPng);
  }
  res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  res.end(`<!DOCTYPE html><html><head><title>S3剪藏文</title></head><body><article>
    <h1>S3剪藏文</h1><p>${"这是剪藏正文段落，验证图片与快照走同一附件管线进 S3。".repeat(6)}</p>
    <p><img src="/img/clip.png" alt="剪藏图"></p>
    <p>${"第二段正文继续填充长度，确保提取算法命中正文区域。".repeat(6)}</p>
    </article></body></html>`);
});
await new Promise((r) => article.listen(0, "127.0.0.1", r));
const ARTICLE = `http://127.0.0.1:${article.address().port}`;

/* ---------- 服务端进程管理 ---------- */
const dataDir = mkdtempSync(path.join(tmpdir(), "migu-s3-"));
const attachDir = path.join(dataDir, "attachments");
let server = null;
let serverLog = "";
function startServer(extraEnv) {
  serverLog = "";
  server = spawn("node", ["apps/server/dist/index.js"], {
    cwd: root,
    env: {
      ...process.env,
      PORT: String(PORT), HOST: "127.0.0.1",
      PGLITE_DATA_DIR: path.join(dataDir, "pglite"),
      ATTACHMENT_DIR: attachDir,
      ALLOW_REGISTRATION: "true", LOG_LEVEL: "silent",
      MIGU_CLIP_TEST_ORIGIN: ARTICLE,
      MIGU_ATTACHMENT_RETRY_INTERVAL_MS: "3600000",
      ...extraEnv,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  server.stdout.on("data", (d) => (serverLog += d));
  server.stderr.on("data", (d) => (serverLog += d));
}
const s3Env = {
  S3_ENDPOINT: MOCK, S3_BUCKET: BUCKET,
  S3_ACCESS_KEY: ACCESS, S3_SECRET_KEY: SECRET,
  S3_REGION: REGION, S3_FORCE_PATH_STYLE: "1",
};
async function stopServer() {
  if (!server) return;
  server.kill("SIGTERM");
  await new Promise((r) => setTimeout(r, 600));
  server = null;
}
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
async function api(method, p, { token, body } = {}) {
  const r = await fetch(BASE + p, {
    method,
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: r.status, data: await r.json().catch(() => ({})) };
}
async function upload(wsId, token, bytes, mime = "image/png") {
  const r = await fetch(`${BASE}/api/workspaces/${wsId}/attachments`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": mime },
    body: bytes,
  });
  const data = await r.json().catch(() => ({}));
  if (r.status >= 300) throw new Error(`upload ${r.status}: ${JSON.stringify(data)}`);
  return data.attachment;
}
const para = (text) => ({
  id: Math.random().toString(36).slice(2), type: "paragraph", props: {},
  content: [{ type: "text", text, styles: {} }], children: [],
});
const imageBlock = (url) => ({
  id: Math.random().toString(36).slice(2), type: "image",
  props: { url, caption: "" }, content: undefined, children: [],
});
const putsFor = (key) => mockLog.filter((l) => l.method === "PUT" && l.key === key).length;
const keyOf = (bytes, ext = "png") => {
  const sha = sha256(bytes);
  return `attachments/${sha.slice(0, 2)}/${sha}.${ext}`;
};

let A, B, C; // owner / member / outsider
let img1, img1Bytes, sharePath, sharePageId;
try {
  startServer(s3Env);
  await waitHealth();
  const reg = async (email) => {
    const r = await api("POST", "/api/auth/register", { body: { email, password: PW } });
    return { token: r.data.tokens.accessToken, id: r.data.user.id, ws: r.data.user.workspaceId, email };
  };
  A = await reg("owner@s3.dev");
  B = await reg("member@s3.dev");
  C = await reg("outsider@s3.dev");
  await api("POST", `/api/workspaces/${A.ws}/members`, {
    token: A.token, body: { email: B.email, role: "member" },
  });

  /* 上传进桶 + 内容寻址 key + 本地不留文件 */
  img1Bytes = pngOf(11);
  img1 = await upload(A.ws, A.token, img1Bytes);
  const key1 = keyOf(img1Bytes);
  check("上传返回 backend=s3", img1.backend === "s3" && img1.syncState === "synced", JSON.stringify(img1));
  check("对象已进桶且 key 内容寻址", objects.has(key1) && objects.get(key1).bytes.equals(img1Bytes), key1);
  check("本地不留文件", !existsSync(path.join(attachDir, sha256(img1Bytes))));
  check("返回本站签名 URL（不落预签名进正文）",
    img1.url.startsWith(`/api/attachments/${img1.id}?t=`) && !img1.url.includes("X-Amz"));

  /* 去重：同工作区同字节复用；跨工作区 HEAD 去重不重复 PUT */
  const again = await upload(A.ws, A.token, img1Bytes);
  check("同工作区去重复用同一 id", again.id === img1.id && putsFor(key1) === 1);
  const crossWs = await upload(B.ws, B.token, img1Bytes);
  check("跨工作区新记录但不重复 PUT", crossWs.id !== img1.id && crossWs.backend === "s3" && putsFor(key1) === 1,
    `puts=${putsFor(key1)}`);

  /* 预签名读取 */
  const urlRes = await api("GET", `/api/attachments/${img1.id}/url`, { token: A.token });
  const presigned = urlRes.data.url ?? "";
  check("/url 现签预签名", urlRes.status === 200 && presigned.startsWith(`${MOCK}/${BUCKET}/`)
    && presigned.includes("X-Amz-Signature=") && presigned.includes("X-Amz-Expires=3600"), presigned.slice(0, 120));
  const fetched = await fetch(presigned);
  check("预签名可读字节", fetched.status === 200
    && Buffer.from(await fetched.arrayBuffer()).equals(img1Bytes));
  const tampered = presigned.replace(/X-Amz-Signature=[0-9a-f]+/, `X-Amz-Signature=${"0".repeat(64)}`);
  check("篡改预签名被拒 403", (await fetch(tampered)).status === 403);
  check("无签名直读桶被拒 403", (await fetch(`${MOCK}/${BUCKET}/${key1}`)).status === 403);

  /* 签名 URL 302 现签 / Bearer 代理直读 / 未登录拒绝 */
  const redirect = await fetch(BASE + img1.url, { redirect: "manual" });
  check("本站签名 URL 302 到预签名", redirect.status === 302
    && (redirect.headers.get("location") ?? "").includes("X-Amz-Signature="));
  const followed = await fetch(BASE + img1.url);
  check("跟随跳转读到字节", followed.status === 200
    && Buffer.from(await followed.arrayBuffer()).equals(img1Bytes));
  const bearer = await fetch(`${BASE}/api/attachments/${img1.id}`, {
    headers: { authorization: `Bearer ${A.token}` },
  });
  check("Bearer 直读代理字节 200", bearer.status === 200
    && Buffer.from(await bearer.arrayBuffer()).equals(img1Bytes));
  check("未登录无签名 401", (await fetch(`${BASE}/api/attachments/${img1.id}`)).status === 401);

  /* 权限门：局外人、未引用成员、私有页 */
  check("局外人 /url 403", (await api("GET", `/api/attachments/${img1.id}/url`, { token: C.token })).status === 403);
  check("局外人 Bearer 直读 403", (await fetch(`${BASE}/api/attachments/${img1.id}`, {
    headers: { authorization: `Bearer ${C.token}` },
  })).status === 403);
  const unref = await upload(A.ws, A.token, pngOf(22));
  check("未引用附件成员不可铸 URL", (await api("GET", `/api/attachments/${unref.id}/url`, { token: B.token })).status === 403);
  const privPage = (await api("POST", `/api/workspaces/${A.ws}/pages`, {
    token: A.token, body: { title: "私有页" },
  })).data.page;
  await api("PUT", `/api/pages/${privPage.id}/doc`, {
    token: A.token, body: { content: [imageBlock(`attachment:${img1.id}`)] },
  });
  await api("PUT", `/api/pages/${privPage.id}/permissions`, {
    token: A.token, body: { visibility: "private", grants: [] },
  });
  check("私有页附件成员不可铸 URL", (await api("GET", `/api/attachments/${img1.id}/url`, { token: B.token })).status === 403);
  check("私有页附件创建者可铸 URL", (await api("GET", `/api/attachments/${img1.id}/url`, { token: A.token })).status === 200);

  /* 分享 SSR 现签 + 密码门不泄漏 */
  const sharePage = (await api("POST", `/api/workspaces/${A.ws}/pages`, {
    token: A.token, body: { title: "分享页" },
  })).data.page;
  sharePageId = sharePage.id;
  const img2Bytes = pngOf(33);
  const img2 = await upload(A.ws, A.token, img2Bytes);
  await api("PUT", `/api/pages/${sharePage.id}/doc`, {
    token: A.token,
    body: { content: [para("分享正文"), imageBlock(`attachment:${img1.id}`), imageBlock(img2.url)] },
  });
  const share = await api("PUT", `/api/pages/${sharePage.id}/share`, {
    token: A.token, body: { enabled: true },
  });
  sharePath = share.data.path;
  let html = await (await fetch(BASE + sharePath)).text();
  check("分享 SSR 现签预签名（attachment: 与签名 URL 两种引用）",
    (html.match(/X-Amz-Signature=/g) ?? []).length >= 2 && !html.includes("attachment:"),
    `sigs=${(html.match(/X-Amz-Signature=/g) ?? []).length}`);
  await api("PUT", `/api/pages/${sharePage.id}/share`, {
    token: A.token, body: { enabled: true, password: "share-pw-1" },
  });
  html = await (await fetch(BASE + sharePath)).text();
  check("密码门未过不泄漏预签名", !html.includes("X-Amz-Signature="));
  const unlock = await fetch(BASE + sharePath, {
    method: "POST", redirect: "manual",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: "password=share-pw-1",
  });
  const cookie = (unlock.headers.get("set-cookie") ?? "").split(";")[0];
  html = await (await fetch(BASE + sharePath, { headers: { cookie } })).text();
  check("解锁后分享 SSR 现签", html.includes("X-Amz-Signature="));
  await api("PUT", `/api/pages/${sharePage.id}/share`, {
    token: A.token, body: { enabled: true, password: null },
  });

  /* 剪藏同管线：图片 + 快照都进桶 */
  const objectsBefore = objects.size;
  const clip = await api("POST", "/api/clip", {
    token: A.token, body: { url: `${ARTICLE}/post`, workspaceId: A.ws, snapshot: true },
  });
  check("剪藏 201 且图片转附件", clip.status === 201 && clip.data.images?.stored === 1,
    JSON.stringify(clip.data.images ?? clip.data).slice(0, 160));
  check("剪藏图片对象进桶", objects.has(keyOf(clipPng)));
  const snapUrl = await api("GET", `/api/attachments/${clip.data.snapshotAttachmentId}/url`, { token: A.token });
  check("剪藏快照附件在 S3 后端", snapUrl.data.backend === "s3" && objects.size >= objectsBefore + 2);
  const snapRes = await fetch(`${BASE}/api/pages/${clip.data.page.id}/snapshot`, {
    headers: { authorization: `Bearer ${A.token}` },
  });
  check("快照从 S3 读回渲染", snapRes.status === 200 && (await snapRes.text()).includes("剪藏正文"));

  /* 存储面板后端分布 + 凭据不外泄 */
  const stats = (await api("GET", `/api/workspaces/${A.ws}/storage`, { token: A.token })).data.storage;
  check("存储统计含后端分布", stats.attachmentBackends?.s3Configured === true
    && stats.attachmentBackends.backends.s3.count >= 4
    && stats.attachmentBackends.pending.count === 0,
    JSON.stringify(stats.attachmentBackends));
  check("统计接口不含凭据", !JSON.stringify(stats).includes(SECRET) && !JSON.stringify(stats).includes(ACCESS));
  check("member 无权迁移 403", (await api("POST",
    `/api/workspaces/${A.ws}/storage/migrate-attachments`,
    { token: B.token, body: { direction: "toLocal" } })).status === 403);

  /* PUT 失败回退本地待同步，读取不受影响 */
  const failBytes = pngOf(44);
  failPutFor = (key) => key === keyOf(failBytes);
  const pendingAtt = await upload(A.ws, A.token, failBytes);
  check("PUT 失败回退本地待同步", pendingAtt.backend === "local" && pendingAtt.syncState === "pending",
    JSON.stringify(pendingAtt));
  check("回退本地文件存在且可读", existsSync(path.join(attachDir, sha256(failBytes)))
    && (await fetch(BASE + pendingAtt.url)).status === 200);
  let stats2 = (await api("GET", `/api/workspaces/${A.ws}/storage`, { token: A.token })).data.storage;
  check("待同步在存储统计可见", stats2.attachmentBackends.pending.count === 1
    && stats2.attachmentBackends.pending.bytes === failBytes.length);

  /* 迁移失败逐项记录 + 续跑：再加一个可成功的本地附件 */
  const okLocalBytes = pngOf(55);
  const okLocal = await upload(A.ws, A.token, okLocalBytes); // failPutFor 只拦 failBytes，此件直进 S3
  check("同批其他附件不受单件失败影响", okLocal.backend === "s3");
  const migFail = await api("POST", `/api/workspaces/${A.ws}/storage/migrate-attachments`, {
    token: A.token, body: { direction: "toS3", wait: true },
  });
  check("迁移失败逐项记录", migFail.data.job.status === "done"
    && migFail.data.job.failed.some((f) => f.id === pendingAtt.id),
    JSON.stringify(migFail.data.job.failed));
  failPutFor = null;
  const migOk = await api("POST", `/api/workspaces/${A.ws}/storage/migrate-attachments`, {
    token: A.token, body: { direction: "toS3", wait: true },
  });
  check("故障恢复后迁移续跑成功", migOk.data.job.migrated >= 1 && migOk.data.job.failed.length === 0,
    JSON.stringify(migOk.data.job));
  check("迁移后对象进桶且本地源未删", objects.has(keyOf(failBytes))
    && existsSync(path.join(attachDir, sha256(failBytes))));
  const pendingUrl = await api("GET", `/api/attachments/${pendingAtt.id}/url`, { token: A.token });
  check("迁移后后端切 s3 待同步清零", pendingUrl.data.backend === "s3"
    && migOk.data.storage.attachmentBackends.pending.count === 0);
  const migAgain = await api("POST", `/api/workspaces/${A.ws}/storage/migrate-attachments`, {
    token: A.token, body: { direction: "toS3", wait: true },
  });
  check("迁移幂等（已迁移全跳过）", migAgain.data.job.migrated === 0 && migAgain.data.job.failed.length === 0);

  /* 双向迁移：S3 -> 本地（不删对象）-> 再回 S3 */
  const toLocal = await api("POST", `/api/workspaces/${A.ws}/storage/migrate-attachments`, {
    token: A.token, body: { direction: "toLocal", wait: true },
  });
  check("S3 迁回本地", toLocal.data.job.migrated >= 4 && toLocal.data.job.failed.length === 0,
    JSON.stringify(toLocal.data.job));
  check("迁回本地后文件在、对象未删", existsSync(path.join(attachDir, sha256(img1Bytes)))
    && objects.has(key1));
  const localUrl = await api("GET", `/api/attachments/${img1.id}/url`, { token: A.token });
  check("迁回后 /url 回本站签名", localUrl.data.backend === "local"
    && localUrl.data.url.startsWith("/api/attachments/"));
  const backToS3 = await api("POST", `/api/workspaces/${A.ws}/storage/migrate-attachments`, {
    token: A.token, body: { direction: "toS3", wait: true },
  });
  check("本地再迁回 S3", backToS3.data.job.migrated >= 4 && backToS3.data.job.failed.length === 0);

  /* 后台任务形态：202 + 状态查询 */
  const asyncMig = await api("POST", `/api/workspaces/${A.ws}/storage/migrate-attachments`, {
    token: A.token, body: { direction: "toS3" },
  });
  check("迁移后台任务 202", asyncMig.status === 202 && Boolean(asyncMig.data.job.id));
  let jobState = asyncMig.data.job;
  for (let i = 0; i < 40 && jobState.status === "running"; i++) {
    await new Promise((r) => setTimeout(r, 250));
    jobState = (await api("GET", `/api/workspaces/${A.ws}/storage/migrate-attachments`,
      { token: A.token })).data.job;
  }
  check("迁移任务状态可查至完成", jobState.status === "done");

  /* 源副本回收：删本地副本，S3 读取仍通 */
  const reclaim = await api("POST", `/api/workspaces/${A.ws}/storage/cleanup`, {
    token: A.token, body: { reclaimMigratedSources: true },
  });
  check("回收已迁移本地源副本", reclaim.data.result.reclaimed.localFilesRemoved >= 1
    && !existsSync(path.join(attachDir, sha256(img1Bytes))),
    JSON.stringify(reclaim.data.result.reclaimed));
  check("回收后预签名读取仍通",
    (await fetch((await api("GET", `/api/attachments/${img1.id}/url`, { token: A.token })).data.url)).status === 200);

  /* 孤儿回收删 S3 对象 */
  const orphanBytes = pngOf(66);
  const orphan = await upload(A.ws, A.token, orphanBytes);
  check("孤儿附件先在桶里", objects.has(keyOf(orphanBytes)));
  const swept = await api("POST", `/api/workspaces/${A.ws}/storage/cleanup`, {
    token: A.token, body: { orphanAttachments: true, orphanGraceHours: 0 },
  });
  check("孤儿回收删行删对象", swept.data.result.orphans.count >= 1
    && swept.data.result.orphans.objectsRemoved >= 1
    && !objects.has(keyOf(orphanBytes)),
    JSON.stringify(swept.data.result.orphans));
  check("被引用附件未误删", objects.has(key1)
    && (await api("GET", `/api/attachments/${img1.id}/url`, { token: A.token })).status === 200);

  /* 导出：打包 S3 附件 + 失败逐项报告（真实 transfer.ts 经 tsx 跑） */
  const exportScript = path.join(dataDir, "export-check.mts");
  writeFileSync(exportScript, `
import { exportWorkspace } from ${JSON.stringify(path.join(root, "apps/client/src/io/transfer.ts"))};
import { readZip } from ${JSON.stringify(path.join(root, "apps/client/src/io/zip.ts"))};
const [base, token, imgId, missingId] = process.argv.slice(2);
const storage = {
  async getPageDoc() {
    return { pageId: "p1", content: [
      { id: "b1", type: "image", props: { url: "attachment:" + imgId, caption: "" }, children: [] },
      { id: "b2", type: "image", props: { url: "attachment:" + missingId, caption: "" }, children: [] },
      { id: "b3", type: "image", props: { url: "https://example.com/ext.png", caption: "" }, children: [] },
    ] };
  },
  async getDatabase() { return null; },
  async getAttachment(id) {
    const r = await fetch(base + "/api/attachments/" + id, {
      headers: { authorization: "Bearer " + token },
    });
    return r.ok ? r.arrayBuffer() : null;
  },
};
const pages = [{ id: "p1", workspaceId: "ws", parentId: null, kind: "page",
  databaseId: null, title: "导出页", icon: null, cover: null, tags: [],
  sourceUrl: null, snapshotAttachmentId: null, pdfAttachmentId: null,
  sortOrder: 0, createdAt: 1, updatedAt: 1, deletedAt: null,
  visibility: "workspace", createdBy: null }];
const out = await exportWorkspace(storage, "测试工作区", pages);
const entries = await readZip(out.blob);
const md = new TextDecoder().decode(entries.find((e) => e.name.endsWith(".md")).data);
const report = entries.find((e) => e.name === "导出失败报告.txt");
console.log(JSON.stringify({
  packaged: out.attachmentsPackaged,
  failures: out.attachmentFailures,
  entryNames: entries.map((e) => e.name),
  mdHasAssetRef: /assets\\/image-\\d+\\.png/.test(md),
  mdKeepsMissing: md.includes("attachment:" + missingId),
  mdKeepsExternal: md.includes("https://example.com/ext.png"),
  reportText: report ? new TextDecoder().decode(report.data) : "",
}));
`);
  const tsxBin = path.join(root, "node_modules/.bin/tsx");
  const missingId = "00000000-0000-4000-8000-000000000099";
  const exportOut = await new Promise((resolve, reject) => {
    execFile(tsxBin, [exportScript, BASE, A.token, img1.id, missingId],
      { cwd: root, timeout: 60000 },
      (err, stdout, stderr) => err ? reject(new Error(stderr || err.message)) : resolve(stdout));
  });
  const exp = JSON.parse(exportOut.trim().split("\n").pop());
  check("导出打包 S3 附件进 assets/", exp.packaged === 1 && exp.mdHasAssetRef
    && exp.entryNames.some((n) => /^assets\/image-\d+\.png$/.test(n)),
    JSON.stringify(exp.entryNames));
  check("导出失败逐项报告且保留原引用", exp.failures.length === 1
    && exp.failures[0].id === missingId && exp.mdKeepsMissing
    && exp.reportText.includes(missingId));
  check("导出外链图片保持原链接", exp.mdKeepsExternal);

  /* 待同步 + 重启：公开直链模式 + 后台重试补传 */
  const retryBytes = pngOf(88);
  failPutFor = (key) => key === keyOf(retryBytes);
  const retryAtt = await upload(A.ws, A.token, retryBytes);
  check("重启前制造待同步附件", retryAtt.syncState === "pending");
  failPutFor = null;
  await stopServer();
  startServer({
    ...s3Env,
    S3_PUBLIC_URL: `${MOCK}/public`,
    MIGU_ATTACHMENT_RETRY_INTERVAL_MS: "1000",
  });
  await waitHealth();
  const pubUrl = await api("GET", `/api/attachments/${img1.id}/url`, { token: A.token });
  check("公开直链模式 /url 给直链", pubUrl.data.url === `${MOCK}/public/${key1}`, pubUrl.data.url);
  check("公开直链可读", (await fetch(pubUrl.data.url)).status === 200);
  html = await (await fetch(BASE + sharePath)).text();
  check("分享 SSR 用公开直链", html.includes(`${MOCK}/public/`) && !html.includes("X-Amz-Signature="));
  let pendingAfter = -1;
  for (let i = 0; i < 30; i++) {
    const s = (await api("GET", `/api/workspaces/${A.ws}/storage`, { token: A.token })).data.storage;
    pendingAfter = s.attachmentBackends.pending.count;
    if (pendingAfter === 0) break;
    await new Promise((r) => setTimeout(r, 500));
  }
  check("待同步后台重试自动补传", pendingAfter === 0 && objects.has(keyOf(retryBytes)),
    `pending=${pendingAfter}`);

  /* 撤掉 S3 配置重启：新附件本地、S3 附件无本地副本报 503 不伪造 */
  await stopServer();
  startServer({});
  await waitHealth();
  const localAtt = await upload(A.ws, A.token, pngOf(99));
  check("未配置 S3 新附件存本地", localAtt.backend === "local" && localAtt.syncState === "synced"
    && (await fetch(BASE + localAtt.url)).status === 200);
  const statsNoS3 = (await api("GET", `/api/workspaces/${A.ws}/storage`, { token: A.token })).data.storage;
  check("未配置时统计如实报未启用", statsNoS3.attachmentBackends.s3Configured === false
    && statsNoS3.attachmentBackends.backends.s3.count >= 1);
  check("未配置时迁移明确拒绝", (await api("POST",
    `/api/workspaces/${A.ws}/storage/migrate-attachments`,
    { token: A.token, body: { direction: "toS3", wait: true } })).status === 400);
  const orphanS3 = await api("GET", `/api/attachments/${img1.id}/url`, { token: A.token });
  check("S3 附件无配置无直链 /url 503", orphanS3.status === 503, `status=${orphanS3.status}`);
  check("凭据不进服务端日志", !serverLog.includes(SECRET));
} catch (e) {
  console.error("ERROR", e, serverLog.slice(-1000));
  results.push({ name: "fatal", ok: false });
} finally {
  await stopServer();
  mock.close();
  article.close();
  rmSync(dataDir, { recursive: true, force: true });
}
const passed = results.filter((r) => r.ok).length;
console.log(`\nverify-s3-attachments: ${passed}/${results.length} passed`);
process.exit(passed === results.length ? 0 : 1);
