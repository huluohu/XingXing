// S3 兼容附件后端客户端（图床一期）：零新依赖手写 SigV4，覆盖
// R2 / OSS / COS / MinIO / AWS S3 一套代码。只实现附件需要的
// PUT / GET / HEAD / DELETE + 预签名 GET，不做分片上传（附件上限
// 由上层 bodyLimit 约束，单 PUT 足够）。
//
// 配置只走环境变量（凭据不进 DB、不进日志）：
//   S3_BUCKET / S3_ACCESS_KEY / S3_SECRET_KEY  三者齐全才启用，
//     缺一即视为未配置（行为与纯本地完全一致）；只配了一部分时
//     启动日志点名缺哪个变量（不打印值），仍按未配置运行。
//   S3_ENDPOINT   如 https://<account>.r2.cloudflarestorage.com、
//     https://oss-cn-hangzhou.aliyuncs.com、http://minio:9000；
//     不填走 AWS https://s3.<region>.amazonaws.com。
//   S3_REGION     默认 us-east-1；R2 填 auto，OSS/COS 填桶所在地域
//     （如 cn-hangzhou / ap-guangzhou，以厂商文档为准）。
//   S3_PUBLIC_URL 公开桶/自定义域名直链前缀（如 https://img.example.com）。
//     填了读取走直链不再预签名——等同公开链接，知道链接的人都能看，
//     默认不推荐；私有桶不要填。
//   S3_FORCE_PATH_STYLE  1=path-style（endpoint/bucket/key），
//     0=virtual-hosted（bucket.endpoint/key）。不填时：endpoint 为
//     IP/localhost/带端口（MinIO 自建典型形态）走 path-style，
//     其余走 virtual-hosted（OSS/COS/R2/AWS 官方推荐形态）。
// 桶须预先建好（本客户端不自动建桶，避免在云厂商误建/权限惊喜）。
import { createHash, createHmac } from "node:crypto";

export interface S3Config {
  endpoint: string;
  bucket: string;
  accessKey: string;
  secretKey: string;
  region: string;
  publicUrl: string | null;
  forcePathStyle: boolean;
}

export class S3Error extends Error {
  constructor(
    message: string,
    public status: number | null = null,
    public code: string | null = null,
  ) {
    super(message);
  }
  /** 落库/回报用的安全摘要：只有状态与厂商错误码，绝不含凭据与签名。 */
  summary(): string {
    const parts = [
      this.status ? `HTTP ${this.status}` : null,
      this.code,
      this.message,
    ].filter(Boolean);
    return parts.join(" ").slice(0, 300);
  }
}

const env = (name: string): string => (process.env[name] ?? "").trim();

function parseBool(raw: string): boolean | null {
  if (!raw) return null;
  if (["1", "true", "yes"].includes(raw.toLowerCase())) return true;
  if (["0", "false", "no"].includes(raw.toLowerCase())) return false;
  return null;
}

/** 读 S3 配置：未配置返回 null（纯本地）；配了一半也返回 null 并警告点名。 */
export function s3ConfigFromEnv(
  warn: (msg: string) => void = (m) => console.warn(m),
): S3Config | null {
  const bucket = env("S3_BUCKET");
  const accessKey = env("S3_ACCESS_KEY");
  const secretKey = env("S3_SECRET_KEY");
  const present = [
    ["S3_BUCKET", bucket],
    ["S3_ACCESS_KEY", accessKey],
    ["S3_SECRET_KEY", secretKey],
  ] as const;
  const missing = present.filter(([, v]) => !v).map(([k]) => k);
  if (missing.length === 3) return null; // 完全未配置：默认本地，静默
  if (missing.length > 0) {
    warn(
      `S3 附件后端配置不完整（缺 ${missing.join("、")}），按未配置运行，附件存本地`,
    );
    return null;
  }
  const region = env("S3_REGION") || "us-east-1";
  const endpoint = (env("S3_ENDPOINT") || `https://s3.${region}.amazonaws.com`)
    .replace(/\/+$/, "");
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    warn("S3_ENDPOINT 不是合法 URL，按未配置运行，附件存本地");
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    warn("S3_ENDPOINT 只支持 http/https，按未配置运行，附件存本地");
    return null;
  }
  const forced = parseBool(env("S3_FORCE_PATH_STYLE"));
  const host = url.hostname;
  const looksSelfHosted =
    host === "localhost" ||
    /^\d+\.\d+\.\d+\.\d+$/.test(host) ||
    host.includes(":") ||
    Boolean(url.port);
  const publicUrl = env("S3_PUBLIC_URL").replace(/\/+$/, "") || null;
  return {
    endpoint,
    bucket,
    accessKey,
    secretKey,
    region,
    publicUrl,
    forcePathStyle: forced ?? looksSelfHosted,
  };
}

/** 单独配置的公开直链前缀（S3 凭据被撤掉后仍可拼公开桶链接）。 */
export function s3PublicUrlFromEnv(): string | null {
  return env("S3_PUBLIC_URL").replace(/\/+$/, "") || null;
}

const sha256Hex = (data: Buffer | string): string =>
  createHash("sha256").update(data).digest("hex");
const hmac = (key: Buffer | string, data: string): Buffer =>
  createHmac("sha256", key).update(data, "utf8").digest();

/** SigV4 URI 编码：unreserved 不编码，其余 %XX 大写（/ 在 key 里保留）。 */
export function uriEncode(value: string, encodeSlash = true): string {
  return [...Buffer.from(value, "utf8")]
    .map((b) => {
      const ch = String.fromCharCode(b);
      if (/[A-Za-z0-9\-._~]/.test(ch)) return ch;
      if (ch === "/" && !encodeSlash) return ch;
      return `%${b.toString(16).toUpperCase().padStart(2, "0")}`;
    })
    .join("");
}

function amzDates(at: Date): { amzDate: string; dateStamp: string } {
  const iso = at.toISOString().replace(/[:-]|\.\d{3}/g, "");
  return { amzDate: iso, dateStamp: iso.slice(0, 8) };
}

export class S3Client {
  constructor(private cfg: S3Config) {}

  get bucket(): string {
    return this.cfg.bucket;
  }
  get publicUrl(): string | null {
    return this.cfg.publicUrl;
  }

  /** 对象 URL（未签名）：按 path-style / virtual-hosted 拼。 */
  objectUrl(key: string): string {
    const encodedKey = uriEncode(key, false);
    const base = new URL(this.cfg.endpoint);
    if (this.cfg.forcePathStyle) {
      return `${this.cfg.endpoint}/${uriEncode(this.cfg.bucket)}/${encodedKey}`;
    }
    return `${base.protocol}//${this.cfg.bucket}.${base.host}${base.pathname.replace(/\/$/, "")}/${encodedKey}`;
  }

  /** 公开直链（配了 S3_PUBLIC_URL 才有）。 */
  publicObjectUrl(key: string): string | null {
    return this.cfg.publicUrl
      ? `${this.cfg.publicUrl}/${uriEncode(key, false)}`
      : null;
  }

  private signingKey(dateStamp: string): Buffer {
    const kDate = hmac(`AWS4${this.cfg.secretKey}`, dateStamp);
    const kRegion = hmac(kDate, this.cfg.region);
    const kService = hmac(kRegion, "s3");
    return hmac(kService, "aws4_request");
  }

  private credentialScope(dateStamp: string): string {
    return `${dateStamp}/${this.cfg.region}/s3/aws4_request`;
  }

  /**
   * 预签名 GET URL（短时有效，默认 1 小时，上限 7 天为 SigV4 硬限）。
   * 配了公开直链时调用方应优先用 publicObjectUrl，不走预签名。
   */
  presignedGetUrl(key: string, expiresSeconds = 3600): string {
    const expires = Math.min(604800, Math.max(1, Math.floor(expiresSeconds)));
    const { amzDate, dateStamp } = amzDates(new Date());
    const url = new URL(this.objectUrl(key));
    const params: [string, string][] = [
      ["X-Amz-Algorithm", "AWS4-HMAC-SHA256"],
      ["X-Amz-Credential", `${this.cfg.accessKey}/${this.credentialScope(dateStamp)}`],
      ["X-Amz-Date", amzDate],
      ["X-Amz-Expires", String(expires)],
      ["X-Amz-SignedHeaders", "host"],
    ];
    const canonicalQuery = params
      .map(([k, v]) => `${uriEncode(k)}=${uriEncode(v)}`)
      .sort()
      .join("&");
    const canonicalRequest = [
      "GET",
      url.pathname,
      canonicalQuery,
      `host:${url.host}\n`,
      "host",
      "UNSIGNED-PAYLOAD",
    ].join("\n");
    const stringToSign = [
      "AWS4-HMAC-SHA256",
      amzDate,
      this.credentialScope(dateStamp),
      sha256Hex(canonicalRequest),
    ].join("\n");
    const signature = createHmac("sha256", this.signingKey(dateStamp))
      .update(stringToSign, "utf8")
      .digest("hex");
    return `${url.origin}${url.pathname}?${canonicalQuery}&X-Amz-Signature=${signature}`;
  }

  private async request(
    method: "PUT" | "GET" | "HEAD" | "DELETE",
    key: string,
    body?: Buffer,
    contentType?: string,
  ): Promise<Response> {
    const url = new URL(this.objectUrl(key));
    const { amzDate, dateStamp } = amzDates(new Date());
    const payloadHash = sha256Hex(body ?? Buffer.alloc(0));
    const headers: Record<string, string> = {
      host: url.host,
      "x-amz-content-sha256": payloadHash,
      "x-amz-date": amzDate,
    };
    if (contentType) headers["content-type"] = contentType;
    const signedHeaderNames = Object.keys(headers).sort();
    const canonicalHeaders =
      signedHeaderNames.map((n) => `${n}:${headers[n].trim()}\n`).join("");
    const canonicalRequest = [
      method,
      url.pathname,
      "",
      canonicalHeaders,
      signedHeaderNames.join(";"),
      payloadHash,
    ].join("\n");
    const stringToSign = [
      "AWS4-HMAC-SHA256",
      amzDate,
      this.credentialScope(dateStamp),
      sha256Hex(canonicalRequest),
    ].join("\n");
    const signature = createHmac("sha256", this.signingKey(dateStamp))
      .update(stringToSign, "utf8")
      .digest("hex");
    headers.authorization =
      `AWS4-HMAC-SHA256 Credential=${this.cfg.accessKey}/${this.credentialScope(dateStamp)}, ` +
      `SignedHeaders=${signedHeaderNames.join(";")}, Signature=${signature}`;
    let res: Response;
    try {
      res = await fetch(url, {
        method,
        headers,
        body: body && body.length ? new Uint8Array(body) : undefined,
        signal: AbortSignal.timeout(30_000),
      });
    } catch (e) {
      // 网络层失败：只带错误名/消息（fetch 错误不含请求头与凭据）
      throw new S3Error(`S3 ${method} 网络失败：${(e as Error).message}`);
    }
    return res;
  }

  private async throwIfError(
    res: Response,
    method: string,
    key: string,
  ): Promise<void> {
    if (res.ok) return;
    const text = await res.text().catch(() => "");
    const code = text.match(/<Code>([^<]+)<\/Code>/)?.[1] ?? null;
    throw new S3Error(
      `S3 ${method} ${key} 失败`,
      res.status,
      code,
    );
  }

  async putObject(key: string, bytes: Buffer, contentType: string): Promise<void> {
    const res = await this.request("PUT", key, bytes, contentType);
    await this.throwIfError(res, "PUT", key);
    await res.arrayBuffer().catch(() => {});
  }

  /** 对象是否存在及大小；不存在返回 null，其余错误抛 S3Error。 */
  async headObject(key: string): Promise<{ size: number } | null> {
    const res = await this.request("HEAD", key);
    if (res.status === 404) return null;
    await this.throwIfError(res, "HEAD", key);
    return { size: Number(res.headers.get("content-length") ?? 0) };
  }

  async getObject(key: string): Promise<Buffer> {
    const res = await this.request("GET", key);
    await this.throwIfError(res, "GET", key);
    return Buffer.from(await res.arrayBuffer());
  }

  async deleteObject(key: string): Promise<void> {
    const res = await this.request("DELETE", key);
    // S3 DELETE 幂等：204 或 404 都算已删
    if (res.status === 404) return;
    await this.throwIfError(res, "DELETE", key);
    await res.arrayBuffer().catch(() => {});
  }
}

/** MIME → 对象 key 扩展名（未知一律 bin；key 只作寻址不作类型判定）。 */
const MIME_EXT: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/avif": "avif",
  "image/bmp": "bmp",
  "image/x-icon": "ico",
  "image/svg+xml": "svg",
  "audio/mpeg": "mp3",
  "audio/ogg": "ogg",
  "audio/wav": "wav",
  "audio/x-wav": "wav",
  "audio/mp4": "m4a",
  "audio/webm": "weba",
  "video/mp4": "mp4",
  "video/webm": "webm",
  "video/ogg": "ogv",
  "video/quicktime": "mov",
  "application/pdf": "pdf",
  "text/html": "html",
  "text/plain": "txt",
  "text/markdown": "md",
  "application/json": "json",
  "application/zip": "zip",
};

/** 内容寻址对象 key：attachments/<sha256 前缀>/<sha256>.<ext>。 */
export function attachmentObjectKey(sha256: string, mime: string): string {
  const ext = MIME_EXT[mime] ?? "bin";
  return `attachments/${sha256.slice(0, 2)}/${sha256}.${ext}`;
}
