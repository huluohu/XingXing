// 图床上传客户端（图床二/三期）：S3 直连 / 兰空 Lsky Pro / 通用自定义
// 接口 / PicGo·PicList 本地服务。
// 三者统一返回附件记录要落的 backend + objectKey/externalUrl；
// 正文永远只写 attachment:<id>，换图床只改记录映射（方案 §4.1）。
import type { HostProfile } from "./config";
import { validateProfile } from "./config";
import {
  BrowserS3Client,
  attachmentObjectKey,
  extForMime,
  s3TargetFromProfile,
} from "./s3client";
import {
  currentPicgoAvailability,
  errorSummary,
  hostFetch,
  sha256Hex,
} from "./transport";

export interface UploadOutcome {
  backend: "s3" | "external";
  objectKey: string | null;
  externalUrl: string | null;
  /** S3 内容寻址命中已有对象，未重复 PUT。 */
  deduped: boolean;
}

export class HostUploadError extends Error {
  summary(): string {
    return this.message.slice(0, 300);
  }
}

function assertValid(profile: HostProfile): void {
  const problems = validateProfile(profile);
  if (problems.length) {
    throw new HostUploadError(`图床配置不完整：${problems.join("；")}`);
  }
}

async function uploadToS3(
  profile: HostProfile,
  sha256: string,
  bytes: Uint8Array,
  mime: string,
): Promise<UploadOutcome> {
  const target = s3TargetFromProfile(profile);
  const client = new BrowserS3Client(target);
  const key = attachmentObjectKey(target.prefix, sha256, mime);
  // 内容寻址去重：同 key 同大小已在桶里就不重复 PUT。
  const head = await client.headObject(key).catch(() => null);
  if (head && head.size === bytes.byteLength) {
    return { backend: "s3", objectKey: key, externalUrl: null, deduped: true };
  }
  await client.putObject(key, bytes, mime || "application/octet-stream");
  return { backend: "s3", objectKey: key, externalUrl: null, deduped: false };
}

/** 按 JSON 路径取值：data.links.url / data[0].url / data.0.url。 */
export function extractJsonPath(data: unknown, path: string): unknown {
  const parts = path
    .replace(/\[(\d+)\]/g, ".$1")
    .split(".")
    .map((s) => s.trim())
    .filter(Boolean);
  let cur: unknown = data;
  for (const part of parts) {
    if (cur === null || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

function parseHeaderLines(text: string): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const idx = line.indexOf(":");
    if (idx <= 0) continue;
    const name = line.slice(0, idx).trim();
    const value = line.slice(idx + 1).trim();
    if (name) headers[name] = value;
  }
  return headers;
}

function parseFieldLines(text: string): [string, string][] {
  const fields: [string, string][] = [];
  for (const line of text.split(/\r?\n/)) {
    const idx = line.indexOf("=");
    if (idx <= 0) continue;
    const name = line.slice(0, idx).trim();
    if (name) fields.push([name, line.slice(idx + 1).trim()]);
  }
  return fields;
}

async function readJsonOrThrow(
  res: Response,
  what: string,
): Promise<Record<string, unknown>> {
  const text = await res.text().catch(() => "");
  let data: Record<string, unknown> = {};
  try {
    data = JSON.parse(text) as Record<string, unknown>;
  } catch {
    /* 非 JSON 响应：下面按状态码报错，不回显响应体（可能含敏感信息） */
  }
  if (!res.ok) {
    const message =
      typeof data.message === "string"
        ? data.message
        : typeof data.error === "string"
          ? data.error
          : "";
    throw new HostUploadError(
      `${what}失败（HTTP ${res.status}${message ? `：${message.slice(0, 120)}` : ""}）`,
    );
  }
  return data;
}

async function uploadToLsky(
  profile: HostProfile,
  sha256: string,
  bytes: Uint8Array,
  mime: string,
): Promise<UploadOutcome> {
  // 兰空 Lsky Pro：POST /api/v1/upload，Bearer Token，multipart 字段 file，
  // 返回 data.links.url（方案 §3）。文件名用内容哈希，图床侧可溯源。
  const form = new FormData();
  const filename = `${sha256}.${extForMime(mime)}`;
  form.append(
    "file",
    new Blob([bytes as BlobPart], { type: mime || "application/octet-stream" }),
    filename,
  );
  if (profile.strategyId.trim()) {
    form.append("strategy_id", profile.strategyId.trim());
  }
  let res: Response;
  try {
    res = await hostFetch(`${profile.baseUrl.replace(/\/+$/, "")}/api/v1/upload`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${profile.token.trim()}`,
        accept: "application/json",
      },
      body: form,
    });
  } catch (e) {
    throw new HostUploadError(`兰空上传网络失败：${errorSummary(e)}`);
  }
  const data = await readJsonOrThrow(res, "兰空上传");
  const url = extractJsonPath(data, "data.links.url");
  if (typeof url !== "string" || !/^https?:\/\//i.test(url)) {
    throw new HostUploadError("兰空上传成功但响应里没有 data.links.url");
  }
  return { backend: "external", objectKey: null, externalUrl: url, deduped: false };
}

async function uploadToCustom(
  profile: HostProfile,
  sha256: string,
  bytes: Uint8Array,
  mime: string,
): Promise<UploadOutcome> {
  // 通用自定义接口：URL + 文件字段名 + 自定义 Header + 额外字段 +
  // JSON 路径提取 URL，覆盖 Chevereto/SM.MS 等多数图床的上传形态。
  const form = new FormData();
  const filename = `${sha256}.${extForMime(mime)}`;
  form.append(
    profile.fieldName.trim() || "file",
    new Blob([bytes as BlobPart], { type: mime || "application/octet-stream" }),
    filename,
  );
  for (const [name, value] of parseFieldLines(profile.extraFieldsText)) {
    form.append(name, value);
  }
  let res: Response;
  try {
    res = await hostFetch(profile.uploadUrl.trim(), {
      method: "POST",
      headers: {
        accept: "application/json",
        ...parseHeaderLines(profile.headersText),
      },
      body: form,
    });
  } catch (e) {
    throw new HostUploadError(`自定义图床上传网络失败：${errorSummary(e)}`);
  }
  const data = await readJsonOrThrow(res, "自定义图床上传");
  const url = extractJsonPath(data, profile.jsonPath.trim() || "data.url");
  if (typeof url !== "string" || !/^https?:\/\//i.test(url)) {
    throw new HostUploadError(
      `上传成功但按 JSON 路径「${profile.jsonPath}」没取到图片 URL`,
    );
  }
  return { backend: "external", objectKey: null, externalUrl: url, deduped: false };
}


const picgoBase = (profile: HostProfile) =>
  profile.picgoUrl.trim().replace(/\/+$/, "");

const PICGO_DOWN_HINT =
  "连不上 PicGo 本地服务：请确认 PicGo/PicList 已启动、已开启本地服务（PicGo-Server，默认 127.0.0.1:36677），且地址/端口与设置一致";

/**
 * PicGo/PicList 本地服务上传（三期，官方接口）：
 * POST <picgoUrl>/upload，multipart 字段名 files（2.4.0+；JSON 路径
 * 方式 {list:[本地路径]} 要求文件已在 PicGo 所在机器磁盘上，附件
 * 字节在我们手里，故走 multipart），响应 {success, result:[url]}。
 * 图床凭据全由 PicGo 自管，我们零保管；用其当前默认图床。
 */
async function uploadToPicgo(
  profile: HostProfile,
  sha256: string,
  bytes: Uint8Array,
  mime: string,
): Promise<UploadOutcome> {
  const availability = currentPicgoAvailability();
  if (!availability.available) {
    throw new HostUploadError(availability.reason);
  }
  const form = new FormData();
  form.append(
    "files",
    new Blob([bytes as BlobPart], { type: mime || "application/octet-stream" }),
    `${sha256}.${extForMime(mime)}`,
  );
  let res: Response;
  try {
    // PicGo 还要再转传到它配置的图床，给足超时
    res = await hostFetch(
      `${picgoBase(profile)}/upload`,
      { method: "POST", headers: { accept: "application/json" }, body: form },
      60_000,
    );
  } catch (e) {
    throw new HostUploadError(`${PICGO_DOWN_HINT}（${errorSummary(e)}）`);
  }
  const data = await readJsonOrThrow(res, "PicGo 上传");
  if (data.success === false) {
    const message =
      typeof data.message === "string" && data.message
        ? data.message.slice(0, 160)
        : "PicGo 返回 success=false，请看 PicGo 里的图床配置与日志";
    throw new HostUploadError(`PicGo 上传失败：${message}`);
  }
  const result = Array.isArray(data.result) ? data.result : [];
  const url = result.find(
    (u): u is string => typeof u === "string" && /^https?:\/\//i.test(u),
  );
  if (!url) {
    throw new HostUploadError("PicGo 上传成功但响应 result 里没有图片 URL");
  }
  return { backend: "external", objectKey: null, externalUrl: url, deduped: false };
}

/**
 * PicGo 探活：POST /heartbeat（新版 PicGo-Core 支持；旧版 GUI 无此
 * 路由会回 404，但只要有 HTTP 响应就说明服务在听）。网络层失败
 * （连接被拒/超时）才判未启动。
 */
async function probePicgo(profile: HostProfile): Promise<boolean> {
  try {
    await hostFetch(
      `${picgoBase(profile)}/heartbeat`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      },
      5_000,
    );
    return true;
  } catch {
    return false;
  }
}

/** 上传一份字节到指定图床（调用方负责去重记录/回退/双写）。 */
export async function uploadToProfile(
  profile: HostProfile,
  sha256: string,
  bytes: Uint8Array,
  mime: string,
): Promise<UploadOutcome> {
  assertValid(profile);
  if (profile.kind === "s3") return uploadToS3(profile, sha256, bytes, mime);
  if (profile.kind === "lsky") return uploadToLsky(profile, sha256, bytes, mime);
  if (profile.kind === "picgo") return uploadToPicgo(profile, sha256, bytes, mime);
  return uploadToCustom(profile, sha256, bytes, mime);
}

/** 1×1 透明 PNG，测试连接用真实小文件。 */
const TEST_PNG = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=",
  ),
  (c) => c.charCodeAt(0),
);

export interface TestConnectionResult {
  ok: boolean;
  detail: string;
  /** 外链图床测试图 URL（无标准删除接口，测试图会留在图床上）。 */
  testUrl?: string;
}

/** 防盗链实测：以当前页 Referer 加载图片，能显示才算通过。 */
function imageLoadsWithReferer(url: string): Promise<boolean> {
  return new Promise((resolve) => {
    const img = new Image();
    img.referrerPolicy = "origin";
    const timer = window.setTimeout(() => resolve(false), 8000);
    img.onload = () => {
      window.clearTimeout(timer);
      resolve(true);
    };
    img.onerror = () => {
      window.clearTimeout(timer);
      resolve(false);
    };
    img.src = url;
  });
}

/**
 * 测试连接：真实上传小文件。
 * S3：PUT 测试对象 → HEAD 核对 → DELETE 清理；
 * PicGo：先探活本地服务，再真上传小文件并带 Referer 实测加载；
 * 外链：上传后拿到 URL 并带 Referer 实测加载（测试图留在图床，无标准删除）。
 */
export async function testProfileConnection(
  profile: HostProfile,
): Promise<TestConnectionResult> {
  assertValid(profile);
  if (profile.kind === "s3") {
    const target = s3TargetFromProfile(profile);
    const client = new BrowserS3Client(target);
    const prefix = target.prefix ? `${target.prefix.replace(/\/?$/, "/")}` : "";
    const key = `${prefix}xingxing-test/${crypto.randomUUID()}.png`;
    await client.putObject(key, TEST_PNG, "image/png");
    try {
      const head = await client.headObject(key);
      if (!head || head.size !== TEST_PNG.byteLength) {
        throw new HostUploadError("测试对象写入后 HEAD 核对不一致");
      }
      if (target.publicUrl) {
        const url = client.publicObjectUrl(key)!;
        const loads = await imageLoadsWithReferer(url);
        if (!loads) {
          return {
            ok: false,
            detail:
              "S3 写入正常，但公开直链加载失败：检查桶是否公开、自定义域名与防盗链（Referer）规则。",
            testUrl: url,
          };
        }
      }
    } finally {
      await client.deleteObject(key).catch(() => {});
    }
    return {
      ok: true,
      detail: target.publicUrl
        ? "S3 上传/核对/删除与公开直链加载都正常。"
        : "S3 上传/核对/删除正常，读取将走预签名短时链接。",
    };
  }
  if (profile.kind === "picgo") {
    // 先探活再真上传小文件，两步分别明示（服务没起 vs 图床配置错）
    const availability = currentPicgoAvailability();
    if (!availability.available) {
      return { ok: false, detail: availability.reason };
    }
    if (!(await probePicgo(profile))) {
      return { ok: false, detail: `${PICGO_DOWN_HINT}。` };
    }
    let outcome: UploadOutcome;
    try {
      const sha = await sha256Hex(TEST_PNG.buffer as ArrayBuffer);
      outcome = await uploadToProfile(profile, sha, TEST_PNG, "image/png");
    } catch (e) {
      return {
        ok: false,
        detail: `PicGo 本地服务可达，但真上传小文件失败：${errorSummary(e)}`,
      };
    }
    const url = outcome.externalUrl!;
    const loads = await imageLoadsWithReferer(url);
    if (!loads) {
      return {
        ok: false,
        detail:
          "PicGo 服务可达、上传成功拿到外链，但带本站 Referer 加载失败：多半是 PicGo 所用图床的防盗链拦截，把本站域名加入白名单后再测。测试图已留在图床上。",
        testUrl: url,
      };
    }
    return {
      ok: true,
      detail:
        "PicGo 本地服务可达，真上传小文件与外链加载都正常（测试图会留在 PicGo 所用图床上，可到 PicGo 相册/图床后台删除）。",
      testUrl: url,
    };
  }
  const sha = await sha256Hex(TEST_PNG.buffer as ArrayBuffer);
  const outcome = await uploadToProfile(profile, sha, TEST_PNG, "image/png");
  const url = outcome.externalUrl!;
  const loads = await imageLoadsWithReferer(url);
  if (!loads) {
    return {
      ok: false,
      detail:
        "上传成功拿到外链，但带本站 Referer 加载失败：多半是图床防盗链拦截，把本站域名加入白名单后再测。测试图已留在图床上。",
      testUrl: url,
    };
  }
  return {
    ok: true,
    detail: "上传与外链加载都正常（测试图会留在图床上，可到图床后台删除）。",
    testUrl: url,
  };
}

/** S3 读取 URL：公开直链优先，否则预签名。 */
export async function s3ReadUrl(
  profile: HostProfile,
  objectKey: string,
): Promise<string> {
  const client = new BrowserS3Client(s3TargetFromProfile(profile));
  return client.publicObjectUrl(objectKey) ?? client.presignedGetUrl(objectKey);
}

/** 从图床取回字节（导出打包/迁回本地用）。 */
export async function fetchFromProfile(
  profile: HostProfile,
  record: { objectKey: string | null; externalUrl: string | null },
): Promise<Uint8Array> {
  if (profile.kind === "s3") {
    if (!record.objectKey) throw new HostUploadError("附件记录缺少 S3 对象 key");
    const client = new BrowserS3Client(s3TargetFromProfile(profile));
    return client.getObject(record.objectKey);
  }
  if (!record.externalUrl) throw new HostUploadError("附件记录缺少外链 URL");
  let res: Response;
  try {
    res = await hostFetch(record.externalUrl, { method: "GET" }, 60_000);
  } catch (e) {
    throw new HostUploadError(`外链下载失败：${errorSummary(e)}`);
  }
  if (!res.ok) {
    throw new HostUploadError(`外链下载失败（HTTP ${res.status}）`);
  }
  return new Uint8Array(await res.arrayBuffer());
}
