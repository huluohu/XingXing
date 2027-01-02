// 图床二/三期验收：单机客户端 S3 + 外链模式（兰空/自定义接口）+
// PicGo/PicList 本地服务。内存 mock 四件套：S3（独立复算 SigV4，含
// 预签名）、兰空 Lsky Pro（multipart + data.links.url）、自定义接口
// （字段名/Header/JSON 路径）、PicGo（POST /heartbeat 探活 +
// POST /upload multipart files 字段 + {success,result:[url]}）。
// 覆盖：设置 UI 建配置/测试连接/掩码/外链强提示、S3 上传内容寻址
// 去重/预签名与公开直链读取/本地缓存离线/清缓存、失败回退本地待
// 同步+重试、兰空与自定义外链双写、私有页分流、导出默认打包（含
// 外链下载、失败逐项报告）/保留外链展开、本地↔图床迁移（哈希校验/
// 失败续跑/旧内嵌图转换）、凭据不进绑定上行载荷与页面请求；PicGo
// 上传落 external/双写/私有与非图片分流/失败（success=false 与服务
// 未启动）回退重试/探活+真上传测试连接/Web 联机形态不可用判定/导出
// 与迁移沿 external 路径。真实图床（R2/OSS/COS/MinIO/真实兰空/真实
// PicGo）不在本脚本范围，需另行实测。
// 用法：先 npm run build，再 node apps/client/scripts/verify-imghost.mjs
import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import { createHash, createHmac } from "node:crypto";
import { fileURLToPath } from "node:url";
import path from "node:path";
import fs from "node:fs";
import http from "node:http";

const require = createRequire(
  process.env.PLAYWRIGHT_ANCHOR || "/home/hatch/workspace/verify-lab/anchor.js",
);
const { chromium } = require("playwright");
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const shots = path.join(root, "docs/m0-screenshots");
const BASE = "http://127.0.0.1:4173";

const BUCKET = "migu-test";
const ACCESS = "test-access-key";
const SECRET = "test-secret-key-do-not-upload";
const REGION = "us-east-1";
const LSKY_TOKEN = "lsky-token-do-not-upload";
const CUSTOM_KEY = "custom-key-do-not-upload";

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
const pngOf = (fill, len = 1024) => Buffer.concat([PNG, Buffer.alloc(len, fill)]);

/* ---------- mock：S3 + 兰空 + 自定义接口（同端口不同路径） ---------- */
const s3Objects = new Map();
const s3Log = [];
const externalImages = new Map(); // path -> {bytes, contentType}
let failS3Put = false;
let failLsky = false;
let failPicgo = false; // true=HTTP 200 success=false（图床配置错形态）
const picgoLog = [];
let externalGone = false;
const hmac = (key, data) =>
  createHmac("sha256", key).update(data, "utf8").digest();
function signingKey(dateStamp) {
  return hmac(
    hmac(hmac(hmac(`AWS4${SECRET}`, dateStamp), REGION), "s3"),
    "aws4_request",
  );
}
function expectedSignature(o) {
  const canonicalHeaders = o.signedHeaders
    .map((n) => `${n}:${String(o.headers[n] ?? "").trim()}\n`)
    .join("");
  const canonicalRequest = [
    o.method,
    o.pathname,
    o.canonicalQuery,
    canonicalHeaders,
    o.signedHeaders.join(";"),
    o.payloadHash,
  ].join("\n");
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    o.amzDate,
    `${o.dateStamp}/${REGION}/s3/aws4_request`,
    sha256(canonicalRequest),
  ].join("\n");
  return createHmac("sha256", signingKey(o.dateStamp))
    .update(stringToSign, "utf8")
    .digest("hex");
}
/** 粗解析 multipart：取指定字段的文件字节与文件名。 */
function multipartFile(body, contentType, field) {
  const boundary = contentType.match(/boundary=(.+)$/)?.[1];
  if (!boundary) return null;
  const parts = body.toString("latin1").split(`--${boundary}`);
  for (const part of parts) {
    if (!part.includes(`name="${field}"`)) continue;
    const headEnd = part.indexOf("\r\n\r\n");
    if (headEnd < 0) continue;
    const head = part.slice(0, headEnd);
    const filename = head.match(/filename="([^"]*)"/)?.[1] ?? "file.png";
    let data = part.slice(headEnd + 4);
    if (data.endsWith("\r\n")) data = data.slice(0, -2);
    return { filename, bytes: Buffer.from(data, "latin1") };
  }
  return null;
}

const mock = http.createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    const body = Buffer.concat(chunks);
    const url = new URL(req.url, "http://mock");
    const pathname = url.pathname;
    res.setHeader("access-control-allow-origin", "*");
    res.setHeader("access-control-allow-headers", "*");
    res.setHeader("access-control-allow-methods", "GET,PUT,HEAD,DELETE,POST,OPTIONS");
    res.setHeader("access-control-expose-headers", "content-length,content-type,etag");
    if (req.method === "OPTIONS") {
      res.writeHead(204);
      return res.end();
    }
    const sendJson = (status, obj) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(obj));
    };
    const sendXml = (status, code) => {
      res.writeHead(status, { "content-type": "application/xml" });
      res.end(`<?xml version="1.0"?><Error><Code>${code}</Code></Error>`);
    };

    /* 兰空 */
    if (pathname === "/lsky/api/v1/upload" && req.method === "POST") {
      if (req.headers.authorization !== `Bearer ${LSKY_TOKEN}`) {
        return sendJson(401, { status: false, message: "unauthorized" });
      }
      if (failLsky) return sendJson(500, { status: false, message: "boom" });
      const file = multipartFile(body, req.headers["content-type"] ?? "", "file");
      if (!file) return sendJson(422, { status: false, message: "no file" });
      const imgPath = `/lsky/img/${file.filename}`;
      externalImages.set(imgPath, { bytes: file.bytes, contentType: "image/png" });
      return sendJson(200, {
        status: true,
        data: { links: { url: `http://${req.headers.host}${imgPath}` } },
      });
    }
    /* 自定义接口：字段 image + x-api-key 头，返回 data.url */
    if (pathname === "/custom/upload" && req.method === "POST") {
      if (req.headers["x-api-key"] !== CUSTOM_KEY) {
        return sendJson(403, { error: "bad key" });
      }
      const file = multipartFile(body, req.headers["content-type"] ?? "", "image");
      if (!file) return sendJson(422, { error: "no image field" });
      const imgPath = `/custom/img/${file.filename}`;
      externalImages.set(imgPath, { bytes: file.bytes, contentType: "image/png" });
      return sendJson(200, {
        data: { url: `http://${req.headers.host}${imgPath}` },
      });
    }
    /* PicGo/PicList 本地服务：探活 + multipart files 上传 */
    if (pathname === "/picgo/heartbeat" && req.method === "POST") {
      picgoLog.push("heartbeat");
      return sendJson(200, { success: true, result: "ok" });
    }
    if (pathname === "/picgo/upload" && req.method === "POST") {
      picgoLog.push("upload");
      if (failPicgo) {
        return sendJson(200, { success: false, message: "mock uploader boom" });
      }
      const file = multipartFile(body, req.headers["content-type"] ?? "", "files");
      if (!file) return sendJson(400, { success: false, message: "no files field" });
      const imgPath = `/picgo/img/${file.filename}`;
      externalImages.set(imgPath, { bytes: file.bytes, contentType: "image/png" });
      return sendJson(200, {
        success: true,
        result: [`http://${req.headers.host}${imgPath}`],
      });
    }
    /* 外链图片直读 */
    if (
      pathname.startsWith("/lsky/img/") ||
      pathname.startsWith("/custom/img/") ||
      pathname.startsWith("/picgo/img/")
    ) {
      if (externalGone) {
        res.writeHead(404);
        return res.end("gone");
      }
      const img = externalImages.get(pathname);
      if (!img) {
        res.writeHead(404);
        return res.end("not found");
      }
      res.writeHead(200, {
        "content-type": img.contentType,
        "content-length": img.bytes.length,
      });
      return res.end(req.method === "HEAD" ? undefined : img.bytes);
    }
    /* S3 公开直链前缀 */
    if (pathname.startsWith("/public/")) {
      const key = decodeURIComponent(pathname.slice("/public/".length));
      const obj = s3Objects.get(key);
      if (!obj) return sendXml(404, "NoSuchKey");
      res.writeHead(200, {
        "content-type": obj.contentType,
        "content-length": obj.bytes.length,
      });
      return res.end(req.method === "HEAD" ? undefined : obj.bytes);
    }
    /* S3 path-style */
    const parts = pathname.split("/").filter(Boolean).map(decodeURIComponent);
    if (parts[0] !== BUCKET || parts.length < 2) return sendXml(404, "NoSuchBucket");
    const key = parts.slice(1).join("/");
    s3Log.push({ method: req.method, key });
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
      const expect = expectedSignature({
        method: req.method,
        pathname,
        canonicalQuery,
        headers: req.headers,
        signedHeaders,
        payloadHash: "UNSIGNED-PAYLOAD",
        amzDate,
        dateStamp: amzDate.slice(0, 8),
      });
      authorized = expect === q.get("X-Amz-Signature");
    } else if (req.headers.authorization) {
      const m = req.headers.authorization.match(
        /^AWS4-HMAC-SHA256 Credential=([^/]+)\/(\d{8})\/([^/]+)\/s3\/aws4_request, SignedHeaders=([^,]+), Signature=([0-9a-f]+)$/,
      );
      if (m && m[1] === ACCESS) {
        const signedHeaders = m[4].split(";");
        const payloadHash = req.headers["x-amz-content-sha256"] ?? "";
        const expect = expectedSignature({
          method: req.method,
          pathname,
          canonicalQuery: "",
          headers: req.headers,
          signedHeaders,
          payloadHash,
          amzDate: req.headers["x-amz-date"] ?? "",
          dateStamp: m[2],
        });
        authorized = expect === m[5] && payloadHash === sha256(body);
      }
    }
    if (!authorized) return sendXml(403, "SignatureDoesNotMatch");
    if (req.method === "PUT") {
      if (failS3Put) return sendXml(500, "InternalError");
      s3Objects.set(key, {
        bytes: body,
        contentType: req.headers["content-type"] ?? "application/octet-stream",
      });
      res.writeHead(200, { etag: `"${sha256(body).slice(0, 32)}"` });
      return res.end();
    }
    if (req.method === "HEAD") {
      const obj = s3Objects.get(key);
      if (!obj) return sendXml(404, "NoSuchKey");
      res.writeHead(200, {
        "content-type": obj.contentType,
        "content-length": obj.bytes.length,
      });
      return res.end();
    }
    if (req.method === "GET") {
      const obj = s3Objects.get(key);
      if (!obj) return sendXml(404, "NoSuchKey");
      res.writeHead(200, {
        "content-type": obj.contentType,
        "content-length": obj.bytes.length,
      });
      return res.end(obj.bytes);
    }
    if (req.method === "DELETE") {
      s3Objects.delete(key);
      res.writeHead(204);
      return res.end();
    }
    return sendXml(405, "MethodNotAllowed");
  });
});
await new Promise((r) => mock.listen(0, "127.0.0.1", r));
const MOCK = `http://127.0.0.1:${mock.address().port}`;

const server = spawn("npm", ["run", "preview"], {
  cwd: root,
  stdio: "ignore",
  detached: true,
});
async function waitServer() {
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(BASE);
      if (r.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error("preview server not up");
}

let browser;
let page;
const appOriginRequests = [];
try {
  await waitServer();
  browser = await chromium.launch({ args: ["--no-proxy-server"] });
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' });
  page = await ctx.newPage();
  page.on("pageerror", (e) => console.log("PAGEERROR", e.message));
  page.on("request", (req) => {
    if (req.url().startsWith(BASE)) {
      appOriginRequests.push(req.url() + " " + (req.postData() ?? ""));
    }
  });
  await page.goto(BASE, { waitUntil: "networkidle" });
  await page.waitForSelector(".empty-state img");

  const seed = await page.evaluate(async () => {
    const storage = window.__mgStorage;
    const ws = await storage.getWorkspace();
    const mk = async (title, visibility) => {
      const p = await storage.createPage({
        workspaceId: ws.id,
        parentId: null,
        title,
      });
      if (visibility) await storage.updatePage(p.id, { visibility });
      await storage.savePageDoc({
        pageId: p.id,
        content: [
          {
            id: "p1",
            type: "paragraph",
            props: {},
            content: [{ type: "text", text: `${title}正文`, styles: {} }],
            children: [],
          },
        ],
        yjsState: null,
        updatedAt: Date.now(),
      });
      return p.id;
    };
    const normalId = await mk("图床测试页");
    const privateId = await mk("私密页", "private");
    return { wsId: ws.id, normalId, privateId };
  });
  await page.reload({ waitUntil: "networkidle" });

  /* ---------- 设置 UI：建 S3 配置 + 测试连接 + 设默认 ---------- */
  await page.waitForSelector(".foot-row:has-text('设置')"); await page.click(".foot-row:has-text('设置')");
  await page.waitForSelector("[data-testid='settings-tab-imghost']");
  await page.click("[data-testid='settings-tab-imghost']");
  await page.waitForSelector("[data-testid='imghost-pane']");
  await page.click("[data-testid='imghost-add-s3']");
  await page.fill("[data-testid='imghost-field-name']", "测试 S3");
  await page.fill("[data-testid='imghost-field-endpoint']", MOCK);
  await page.fill("[data-testid='imghost-field-bucket']", BUCKET);
  await page.fill("[data-testid='imghost-field-access']", ACCESS);
  await page.fill("[data-testid='imghost-field-secret']", SECRET);
  await page.click("[data-testid='imghost-test-draft']");
  await page.waitForSelector("[data-testid='imghost-test-result'].ok", {
    timeout: 15000,
  });
  check("S3 测试连接真实上传/核对/删除", true);
  check(
    "S3 测试对象已清理",
    ![...s3Objects.keys()].some((k) => k.includes("migu-test")),
  );
  await page.click("[data-testid='imghost-save']");
  await page.waitForSelector("[data-testid='imghost-card-s3']");
  const cardText = await page.textContent("[data-testid='imghost-card-s3']");
  check(
    "S3 卡片凭据掩码显示",
    cardText.includes("••••") && !cardText.includes(SECRET),
    cardText.trim().slice(0, 80),
  );
  await page.selectOption("[data-testid='imghost-default-select']", {
    label: "测试 S3（S3 兼容对象存储）",
  });
  await page.waitForSelector(".imghost-badge");
  check("S3 设为工作区默认", true);
  fs.mkdirSync(shots, { recursive: true });
  await page.screenshot({ path: path.join(shots, "imghost-settings.png") });

  const upload = (fill, visibility) =>
    page.evaluate(
      async ({ fill, visibility, wsId }) => {
        const PNG = Uint8Array.from(
          atob(
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=",
          ),
          (c) => c.charCodeAt(0),
        );
        const bytes = new Uint8Array(PNG.length + 1024);
        bytes.set(PNG);
        bytes.fill(fill, PNG.length);
        const file = new Blob([bytes], { type: "image/png" });
        return window.__mgImgHost.upload(wsId, file, visibility);
      },
      { fill, visibility, wsId: seed.wsId },
    );
  const recordOf = (id) =>
    page.evaluate(
      async (id) => window.__mgImgHost.store.getAttachmentRecord(id),
      id,
    );

  /* ---------- S3 上传/去重/预签名/缓存 ---------- */
  const up1 = await upload(11, "workspace");
  const rec1 = await recordOf(up1.id);
  check(
    "S3 上传落记录 backend=s3",
    up1.backend === "s3" && rec1.backend === "s3" && rec1.syncState === "synced",
  );
  check(
    "S3 内容寻址 key",
    rec1.objectKey === `attachments/${up1.id.slice(0, 2)}/${up1.id}.png`,
    rec1.objectKey,
  );
  check("S3 双写留底默认开（本地副本在）", rec1.hasLocalBytes === true);
  const putsBefore = s3Log.filter((l) => l.method === "PUT").length;
  const up1again = await upload(11, "workspace");
  const putsAfter = s3Log.filter((l) => l.method === "PUT").length;
  check(
    "同图去重不重复上传",
    up1again.id === up1.id && putsAfter === putsBefore,
  );
  const displayUrl = await page.evaluate(
    async (id) => window.__mgImgHost.resolveDisplayUrl(id),
    up1.id,
  );
  check(
    "S3 读取走预签名 URL",
    displayUrl.includes("X-Amz-Signature="),
    displayUrl.slice(0, 60),
  );
  const presignedFetch = await fetch(displayUrl);
  check("预签名 URL 可读且字节一致", presignedFetch.ok &&
    sha256(Buffer.from(await presignedFetch.arrayBuffer())) === up1.id);
  const tampered = await fetch(displayUrl.replace(/Signature=[0-9a-f]+/, "Signature=00"));
  check("预签名篡改被拒", tampered.status === 403);

  /* 正文 attachment:<id> 渲染 */
  await page.evaluate(
    async ({ pageId, ref }) => {
      const storage = window.__mgStorage;
      await storage.savePageDoc({
        pageId,
        content: [
          {
            id: "img1",
            type: "image",
            props: { url: ref, caption: "S3 图" },
            content: undefined,
            children: [],
          },
        ],
        yjsState: null,
        updatedAt: Date.now(),
      });
    },
    { pageId: seed.normalId, ref: up1.ref },
  );
  await page.keyboard.press("Escape");
  await page.reload({ waitUntil: "networkidle" });
  await page.click(".tree-row:has-text('图床测试页')");
  await page.waitForFunction(
    () => {
      const img = document.querySelector("[data-testid='editor'] img");
      return img && img.complete && img.naturalWidth > 0;
    },
    null,
    { timeout: 15000 },
  );
  const editorImgSrc = await page.evaluate(
    () => document.querySelector("[data-testid='editor'] img")?.getAttribute("src"),
  );
  check(
    "正文 attachment: 渲染为预签名图",
    editorImgSrc.includes("X-Amz-Signature="),
    editorImgSrc.slice(0, 60),
  );
  const docAfterRender = await page.evaluate(async (pageId) => {
    const doc = await window.__mgStorage.getPageDoc(pageId);
    return JSON.stringify(doc.content);
  }, seed.normalId);
  check(
    "渲染不改文档模型（仍 attachment:）",
    docAfterRender.includes(`attachment:${up1.id}`),
  );
  await page.screenshot({ path: path.join(shots, "imghost-editor.png") });

  /* 清缓存后离线不可看、回源可读 */
  const cleared = await page.evaluate(async () => window.__mgImgHost.clearCache());
  const recAfterClear = await recordOf(up1.id);
  check(
    "清本地缓存副本",
    cleared.count >= 1 && recAfterClear.hasLocalBytes === false,
  );
  const bytesBack = await page.evaluate(async (id) => {
    const buf = await window.__mgImgHost.getBytes(id);
    return buf ? buf.byteLength : 0;
  }, up1.id);
  check("清缓存后可回源 S3 取字节并回填", bytesBack > 1000);

  /* ---------- S3 失败回退 + 重试 ---------- */
  failS3Put = true;
  const upFail = await upload(22, "workspace");
  const recFail = await recordOf(upFail.id);
  check(
    "S3 上传失败回退本地待同步",
    upFail.pending === true &&
      recFail.backend === "local" &&
      recFail.syncState === "pending" &&
      recFail.hasLocalBytes === true,
  );
  failS3Put = false;
  const retry = await page.evaluate(async () => window.__mgImgHost.retryPending());
  const recRetried = await recordOf(upFail.id);
  check(
    "待同步重试补传成功",
    retry.done === 1 && recRetried.backend === "s3" && recRetried.syncState === "synced",
  );

  /* ---------- 兰空外链 + 强提示 + 双写 ---------- */
  await page.waitForSelector(".foot-row:has-text('设置')"); await page.click(".foot-row:has-text('设置')");
  await page.click("[data-testid='settings-tab-imghost']");
  await page.click("[data-testid='imghost-add-lsky']");
  await page.fill("[data-testid='imghost-field-name']", "测试兰空");
  await page.fill("[data-testid='imghost-field-baseurl']", `${MOCK}/lsky`);
  await page.fill("[data-testid='imghost-field-token']", LSKY_TOKEN);
  await page.click("[data-testid='imghost-test-draft']");
  await page.waitForSelector("[data-testid='imghost-test-result'].ok", {
    timeout: 15000,
  });
  check("兰空测试连接（真上传+Referer 加载）", true);
  await page.click("[data-testid='imghost-save']");
  await page.waitForSelector("[data-testid='imghost-card-lsky']");
  await page.selectOption("[data-testid='imghost-default-select']", {
    label: "测试兰空（兰空 Lsky Pro）",
  });
  await page.waitForSelector("[data-testid='imghost-ack']");
  check("外链启用强提示（图片公开）", true);
  await page.click("[data-testid='imghost-ack-confirm']");
  await page.waitForSelector("[data-testid='imghost-external-warn']");
  check("确认后外链设为默认并常驻警告", true);
  await page.keyboard.press("Escape");

  const upLsky = await upload(33, "workspace");
  const recLsky = await recordOf(upLsky.id);
  check(
    "兰空上传落 external 记录",
    recLsky.backend === "external" &&
      recLsky.externalUrl.includes("/lsky/img/") &&
      recLsky.hasLocalBytes === true,
    recLsky.externalUrl,
  );
  const lskyDisplay = await page.evaluate(
    async (id) => window.__mgImgHost.resolveDisplayUrl(id),
    upLsky.id,
  );
  check("外链读取原样输出 URL", lskyDisplay === recLsky.externalUrl);

  /* 私有页分流：不走外链（有 S3 配置则分流 S3） */
  const upPrivate = await upload(44, "private");
  const recPrivate = await recordOf(upPrivate.id);
  check(
    "私有页图片不走外链（分流 S3）",
    upPrivate.diverted === true && recPrivate.backend === "s3",
  );
  const upRestricted = await upload(45, "restricted");
  check(
    "受限页图片不走外链",
    (await recordOf(upRestricted.id)).backend !== "external",
  );

  /* 兰空失败回退 */
  failLsky = true;
  const upLskyFail = await upload(55, "workspace");
  check("兰空失败回退本地待同步", upLskyFail.pending === true);
  failLsky = false;
  await page.evaluate(async () => window.__mgImgHost.retryPending());
  check(
    "兰空待同步补传后变 external",
    (await recordOf(upLskyFail.id)).backend === "external",
  );

  /* ---------- 自定义接口 ---------- */
  await page.evaluate(
    ({ mock, key }) => {
      const settings = JSON.parse(localStorage.getItem("migu-imghost-config"));
      settings.profiles.push({
        id: "custom-test-profile",
        name: "测试自定义",
        kind: "custom",
        endpoint: "", bucket: "", region: "us-east-1", accessKey: "",
        secretKey: "", publicUrl: "", pathStyle: "auto", prefix: "",
        baseUrl: "", token: "", strategyId: "",
        uploadUrl: `${mock}/custom/upload`,
        fieldName: "image",
        headersText: `x-api-key: ${key}`,
        jsonPath: "data.url",
        extraFieldsText: "",
        picgoUrl: "http://127.0.0.1:36677",
      });
      const wsId = Object.keys(settings.defaultByWorkspace)[0];
      settings.defaultByWorkspace[wsId] = "custom-test-profile";
      localStorage.setItem("migu-imghost-config", JSON.stringify(settings));
    },
    { mock: MOCK, key: CUSTOM_KEY },
  );
  const upCustom = await upload(66, "workspace");
  const recCustom = await recordOf(upCustom.id);
  check(
    "自定义接口上传（字段名/Header/JSON 路径）",
    recCustom.backend === "external" &&
      recCustom.externalUrl.includes("/custom/img/"),
    recCustom.externalUrl,
  );

  /* ---------- PicGo 本地服务（三期） ---------- */
  const availability = await page.evaluate(() => ({
    desktop: window.__mgImgHost.picgoAvailability({
      tauri: true, hostname: "tauri.localhost", userAgent: "Mozilla/5.0",
    }),
    loopback: window.__mgImgHost.picgoAvailability({
      tauri: false, hostname: "127.0.0.1", userAgent: "Mozilla/5.0",
    }),
    webLinked: window.__mgImgHost.picgoAvailability({
      tauri: false, hostname: "notes.example.com", userAgent: "Mozilla/5.0",
    }),
    mobile: window.__mgImgHost.picgoAvailability({
      tauri: true, hostname: "tauri.localhost", userAgent: "Mozilla/5.0 (iPhone)",
    }),
  }));
  check(
    "PicGo 仅桌面/本机可用，Web 联机明示 localhost 限制",
    availability.desktop.available &&
      availability.loopback.available &&
      !availability.webLinked.available &&
      availability.webLinked.reason.includes("PicGo") &&
      !availability.mobile.available,
    availability.webLinked.reason.slice(0, 40),
  );
  await page.waitForSelector(".foot-row:has-text('设置')"); await page.click(".foot-row:has-text('设置')");
  await page.click("[data-testid='settings-tab-imghost']");
  await page.click("[data-testid='imghost-add-picgo']");
  const picgoDefaultUrl = await page.inputValue(
    "[data-testid='imghost-field-picgourl']",
  );
  check(
    "PicGo 配置默认地址 127.0.0.1:36677",
    picgoDefaultUrl === "http://127.0.0.1:36677",
    picgoDefaultUrl,
  );
  await page.fill("[data-testid='imghost-field-name']", "测试 PicGo");
  await page.fill("[data-testid='imghost-field-picgourl']", `${MOCK}/picgo`);
  const picgoLogBefore = picgoLog.length;
  await page.click("[data-testid='imghost-test-draft']");
  await page.waitForSelector("[data-testid='imghost-test-result'].ok", {
    timeout: 15000,
  });
  const picgoTestText = await page.textContent(
    "[data-testid='imghost-test-result']",
  );
  check(
    "PicGo 测试连接：探活+真上传小文件明示",
    picgoLog.slice(picgoLogBefore).join(",") === "heartbeat,upload" &&
      picgoTestText.includes("可达") &&
      picgoTestText.includes("真上传"),
    picgoTestText.trim().slice(0, 60),
  );
  const picgoDown = await page.evaluate(async () => {
    const settings = window.__mgImgHost.loadSettings();
    const base = settings.profiles[0];
    return window.__mgImgHost.testConnection({
      ...base,
      id: "picgo-down",
      kind: "picgo",
      picgoUrl: "http://127.0.0.1:9",
    });
  });
  check(
    "PicGo 未启动时测试连接明示先启动本地服务",
    picgoDown.ok === false && picgoDown.detail.includes("PicGo"),
    picgoDown.detail.slice(0, 60),
  );
  await page.click("[data-testid='imghost-save']");
  await page.waitForSelector("[data-testid='imghost-card-picgo']");
  const picgoCardText = await page.textContent("[data-testid='imghost-card-picgo']");
  check(
    "PicGo 卡片明示凭据由 PicGo 自管（零保管）",
    picgoCardText.includes("凭据由 PicGo 自管"),
    picgoCardText.trim().slice(0, 80),
  );
  await page.selectOption("[data-testid='imghost-default-select']", {
    label: "测试 PicGo（PicGo / PicList 本地服务）",
  });
  await page.waitForSelector("[data-testid='imghost-external-warn']");
  check("PicGo 设为工作区默认（外链警告常驻）", true);
  await page.screenshot({ path: path.join(shots, "imghost-picgo.png") });
  await page.keyboard.press("Escape");

  const upPicgo = await upload(88, "workspace");
  const recPicgo = await recordOf(upPicgo.id);
  check(
    "PicGo 上传落 external 记录+双写留底",
    recPicgo.backend === "external" &&
      recPicgo.externalUrl.includes("/picgo/img/") &&
      recPicgo.hasLocalBytes === true &&
      upPicgo.ref === `attachment:${upPicgo.id}`,
    recPicgo.externalUrl,
  );
  const picgoDisplay = await page.evaluate(
    async (id) => window.__mgImgHost.resolveDisplayUrl(id),
    upPicgo.id,
  );
  check("PicGo 外链读取原样输出 URL", picgoDisplay === recPicgo.externalUrl);
  const upPicgoPrivate = await upload(89, "private");
  check(
    "私有页图片不走 PicGo 外链（分流 S3）",
    upPicgoPrivate.diverted === true &&
      (await recordOf(upPicgoPrivate.id)).backend === "s3",
  );
  const upNonImage = await page.evaluate(async (wsId) => {
    const file = new Blob([new Uint8Array(512).fill(7)], {
      type: "application/pdf",
    });
    return window.__mgImgHost.upload(wsId, file, "workspace");
  }, seed.wsId);
  check(
    "非图片不走 PicGo 外链（分流本地）",
    upNonImage.diverted === true &&
      (await recordOf(upNonImage.id)).backend === "local",
  );
  failPicgo = true;
  const upPicgoFail = await upload(90, "workspace");
  const recPicgoFail = await recordOf(upPicgoFail.id);
  check(
    "PicGo 上传失败回退本地待同步（错误摘要带 PicGo 消息）",
    upPicgoFail.pending === true &&
      recPicgoFail.backend === "local" &&
      recPicgoFail.syncState === "pending" &&
      recPicgoFail.hasLocalBytes === true &&
      (recPicgoFail.lastError ?? "").includes("mock uploader boom"),
    recPicgoFail.lastError ?? "",
  );
  failPicgo = false;
  await page.evaluate(async () => window.__mgImgHost.retryPending());
  check(
    "PicGo 待同步补传后变 external",
    (await recordOf(upPicgoFail.id)).backend === "external",
  );

  /* 把外链图放进正文，供导出验证 */
  await page.evaluate(
    async ({ pageId, refs }) => {
      const storage = window.__mgStorage;
      await storage.savePageDoc({
        pageId,
        content: refs.map((ref, i) => ({
          id: `img${i}`,
          type: "image",
          props: { url: ref, caption: `图${i}` },
          content: undefined,
          children: [],
        })),
        yjsState: null,
        updatedAt: Date.now(),
      });
    },
    {
      pageId: seed.normalId,
      refs: [up1.ref, upLsky.ref, upCustom.ref, upPicgo.ref],
    },
  );

  /* ---------- 导出：默认打包 / 保留外链 / 失败报告 ---------- */
  const unzipText = (base64) => {
    // store 模式 ZIP：解析本地文件头，文件名/内容按 UTF-8 还原
    const buf = Buffer.from(base64, "base64");
    const parts = [];
    let pos = 0;
    while (pos + 30 <= buf.length && buf.readUInt32LE(pos) === 0x04034b50) {
      const nameLen = buf.readUInt16LE(pos + 26);
      const extraLen = buf.readUInt16LE(pos + 28);
      const size = buf.readUInt32LE(pos + 18);
      const name = buf.toString("utf8", pos + 30, pos + 30 + nameLen);
      const dataStart = pos + 30 + nameLen + extraLen;
      parts.push(name, buf.toString("utf8", dataStart, dataStart + size));
      pos = dataStart + size;
    }
    return parts.join("\n");
  };
  const expDefault = await page.evaluate(
    async () => window.__mgImgHost.exportWorkspace(false),
  );
  const zipText = unzipText(expDefault.zipBase64);
  check(
    "导出默认打包附件（含外链下载）",
    expDefault.attachmentsPackaged >= 4 &&
      zipText.includes("assets/image-") &&
      !zipText.includes("/lsky/img/") &&
      !zipText.includes("/picgo/img/"),
    `packaged=${expDefault.attachmentsPackaged}`,
  );
  const expKeep = await page.evaluate(
    async () => window.__mgImgHost.exportWorkspace(true),
  );
  const zipKeepText = unzipText(expKeep.zipBase64);
  check(
    "导出保留外链展开 URL",
    zipKeepText.includes("/lsky/img/") &&
      zipKeepText.includes("/custom/img/") &&
      zipKeepText.includes("/picgo/img/"),
  );
  // 外链失效 + 清本地副本 → 打包失败逐项报告
  await page.evaluate(async () => window.__mgImgHost.clearCache());
  externalGone = true;
  const expFail = await page.evaluate(
    async () => window.__mgImgHost.exportWorkspace(false),
  );
  externalGone = false;
  check(
    "导出外链失效逐项报告不静默缺图",
    expFail.attachmentFailures.length >= 3 &&
      unzipText(expFail.zipBase64).includes("导出失败报告"),
    JSON.stringify(expFail.attachmentFailures.map((f) => f.id.slice(0, 8))),
  );

  /* ---------- 迁移：本地↔图床 / 旧内嵌图 / 失败续跑 ---------- */
  // 先迁回本地（外链/S3 记录全回 local，图床原件不删）
  const migLocal = await page.evaluate(async () => window.__mgImgHost.migrate(null));
  const recLocal = await recordOf(upLsky.id);
  check(
    "迁移回本地（哈希校验后切换）",
    migLocal.migrated >= 3 && recLocal.backend === "local",
    JSON.stringify(migLocal),
  );
  check(
    "迁回本地不删图床原件",
    externalImages.has(new URL(recLsky.externalUrl).pathname),
  );
  // 旧正文 data: 内嵌图 + 迁往兰空
  const inlinePng = pngOf(77).toString("base64");
  await page.evaluate(
    async ({ pageId, dataUrl }) => {
      const storage = window.__mgStorage;
      const doc = await storage.getPageDoc(pageId);
      doc.content.push({
        id: "inline1",
        type: "image",
        props: { url: dataUrl, caption: "旧内嵌图" },
        content: undefined,
        children: [],
      });
      await storage.savePageDoc({
        pageId,
        content: doc.content,
        yjsState: null,
        updatedAt: Date.now(),
      });
    },
    {
      pageId: seed.normalId,
      dataUrl: `data:image/png;base64,${inlinePng}`,
    },
  );
  const lskyProfileId = await page.evaluate(() => {
    const settings = JSON.parse(localStorage.getItem("migu-imghost-config"));
    return settings.profiles.find((p) => p.kind === "lsky").id;
  });
  failLsky = true;
  const migFail = await page.evaluate(
    async (id) => window.__mgImgHost.migrate(id),
    lskyProfileId,
  );
  check(
    "迁移失败逐项报告（源保留）",
    migFail.failed.length >= 1 &&
      (await recordOf(upLsky.id)).backend === "local",
    `failed=${migFail.failed.length}`,
  );
  failLsky = false;
  const migLsky = await page.evaluate(
    async (id) => window.__mgImgHost.migrate(id),
    lskyProfileId,
  );
  const docAfterMig = await page.evaluate(async (pageId) => {
    const doc = await window.__mgStorage.getPageDoc(pageId);
    return JSON.stringify(doc.content);
  }, seed.normalId);
  check(
    "迁移续跑成功 + 旧内嵌图转附件",
    migLsky.migrated >= 1 &&
      migLsky.inlineConverted >= 0 &&
      !docAfterMig.includes("data:image/") &&
      (await recordOf(upLsky.id)).backend === "external",
    JSON.stringify(migLsky),
  );
  // 私有页引用图不迁外链
  await page.evaluate(
    async ({ pageId, ref }) => {
      const storage = window.__mgStorage;
      await storage.savePageDoc({
        pageId,
        content: [
          {
            id: "pimg",
            type: "image",
            props: { url: ref, caption: "私密图" },
            content: undefined,
            children: [],
          },
        ],
        yjsState: null,
        updatedAt: Date.now(),
      });
    },
    { pageId: seed.privateId, ref: upPrivate.ref },
  );
  await page.evaluate(async () => window.__mgImgHost.migrate(null));
  await page.evaluate(
    async (id) => window.__mgImgHost.migrate(id),
    lskyProfileId,
  );
  check(
    "私有页引用图迁移时不走外链",
    (await recordOf(upPrivate.id)).backend !== "external",
  );

  /* 迁移往 PicGo：沿 external 路径，私有页引用图仍不走外链 */
  const picgoProfileId = await page.evaluate(() => {
    const settings = JSON.parse(localStorage.getItem("migu-imghost-config"));
    return settings.profiles.find((p) => p.kind === "picgo").id;
  });
  const migPicgo = await page.evaluate(
    async (id) => window.__mgImgHost.migrate(id),
    picgoProfileId,
  );
  const recMigPicgo = await recordOf(upLsky.id);
  check(
    "迁移往 PicGo（external 路径，哈希校验后切换）",
    migPicgo.migrated >= 1 &&
      recMigPicgo.backend === "external" &&
      recMigPicgo.profileId === picgoProfileId &&
      recMigPicgo.externalUrl.includes("/picgo/img/") &&
      (await recordOf(upPrivate.id)).backend !== "external",
    JSON.stringify(migPicgo),
  );

  /* ---------- 凭据不上传断言 ---------- */
  const bindPayload = await page.evaluate(async () => {
    const payload = await window.__mgImgHost.collectBindPayload();
    return JSON.stringify(payload);
  });
  check(
    "绑定上行载荷不含图床凭据",
    !bindPayload.includes(SECRET) &&
      !bindPayload.includes(LSKY_TOKEN) &&
      !bindPayload.includes(CUSTOM_KEY),
  );
  check(
    "应用源请求不含图床凭据",
    !appOriginRequests.some(
      (r) =>
        r.includes(SECRET) || r.includes(LSKY_TOKEN) || r.includes(CUSTOM_KEY),
    ),
  );
  const stats = await page.evaluate(async () => window.__mgImgHost.stats());
  check(
    "附件分布统计",
    stats.backends.external.count >= 1 && stats.pending.count === 0,
    JSON.stringify(stats.backends),
  );
} finally {
  if (browser) await browser.close().catch(() => {});
  mock.close();
  try {
    process.kill(-server.pid, "SIGTERM");
  } catch {}
}

const failed = results.filter((r) => !r.ok);
console.log(
  `\nverify-imghost: ${results.length - failed.length}/${results.length} passed`,
);
if (failed.length) {
  console.log("FAILED:", failed.map((f) => f.name).join("；"));
  process.exit(1);
}
