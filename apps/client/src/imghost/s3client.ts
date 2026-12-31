// 客户端 S3 兼容直连（图床二期）：手写 SigV4（WebCrypto），与服务端
// apps/server/src/s3.ts 同一套签名规则（path-style/virtual-hosted、
// 预签名 GET、内容寻址 key），覆盖 R2/OSS/COS/MinIO/AWS。
// 凭据只在本机内存与 localStorage 配置里，签名在本机完成。
import type { HostProfile } from "./config";
import { hostFetch } from "./transport";

export class S3ClientError extends Error {
  constructor(
    message: string,
    public status: number | null = null,
    public code: string | null = null,
  ) {
    super(message);
  }
  summary(): string {
    return [this.status ? `HTTP ${this.status}` : null, this.code, this.message]
      .filter(Boolean)
      .join(" ")
      .slice(0, 300);
  }
}

const encoder = new TextEncoder();

async function sha256HexOf(data: Uint8Array | string): Promise<string> {
  const buf = typeof data === "string" ? encoder.encode(data) : data;
  const digest = await crypto.subtle.digest(
    "SHA-256",
    buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer,
  );
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

async function hmac(key: Uint8Array | string, data: string): Promise<Uint8Array> {
  const keyBytes = typeof key === "string" ? encoder.encode(key) : key;
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    keyBytes.buffer.slice(
      keyBytes.byteOffset,
      keyBytes.byteOffset + keyBytes.byteLength,
    ) as ArrayBuffer,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", cryptoKey, encoder.encode(data));
  return new Uint8Array(sig);
}

const hex = (bytes: Uint8Array) =>
  [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");

/** SigV4 URI 编码：unreserved 不编码，其余 %XX 大写（/ 在 key 里保留）。 */
export function uriEncode(value: string, encodeSlash = true): string {
  return [...encoder.encode(value)]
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

export interface S3Target {
  endpoint: string;
  bucket: string;
  region: string;
  accessKey: string;
  secretKey: string;
  publicUrl: string | null;
  forcePathStyle: boolean;
  prefix: string;
}

export function s3TargetFromProfile(p: HostProfile): S3Target {
  const region = p.region.trim() || "us-east-1";
  const endpoint = (p.endpoint.trim() || `https://s3.${region}.amazonaws.com`)
    .replace(/\/+$/, "");
  let looksSelfHosted = false;
  try {
    const url = new URL(endpoint);
    looksSelfHosted =
      url.hostname === "localhost" ||
      /^\d+\.\d+\.\d+\.\d+$/.test(url.hostname) ||
      url.hostname.includes(":") ||
      Boolean(url.port);
  } catch {
    /* validateProfile 已拦截非法 URL */
  }
  return {
    endpoint,
    bucket: p.bucket.trim(),
    region,
    accessKey: p.accessKey.trim(),
    secretKey: p.secretKey,
    publicUrl: p.publicUrl.trim().replace(/\/+$/, "") || null,
    forcePathStyle:
      p.pathStyle === "path" ? true : p.pathStyle === "virtual" ? false : looksSelfHosted,
    prefix: p.prefix.trim().replace(/^\/+/, ""),
  };
}

export class BrowserS3Client {
  constructor(private cfg: S3Target) {}

  get publicUrl(): string | null {
    return this.cfg.publicUrl;
  }

  objectUrl(key: string): string {
    const encodedKey = uriEncode(key, false);
    const base = new URL(this.cfg.endpoint);
    if (this.cfg.forcePathStyle) {
      return `${this.cfg.endpoint}/${uriEncode(this.cfg.bucket)}/${encodedKey}`;
    }
    return `${base.protocol}//${this.cfg.bucket}.${base.host}${base.pathname.replace(/\/$/, "")}/${encodedKey}`;
  }

  publicObjectUrl(key: string): string | null {
    return this.cfg.publicUrl
      ? `${this.cfg.publicUrl}/${uriEncode(key, false)}`
      : null;
  }

  private async signingKey(dateStamp: string): Promise<Uint8Array> {
    const kDate = await hmac(`AWS4${this.cfg.secretKey}`, dateStamp);
    const kRegion = await hmac(kDate, this.cfg.region);
    const kService = await hmac(kRegion, "s3");
    return hmac(kService, "aws4_request");
  }

  private credentialScope(dateStamp: string): string {
    return `${dateStamp}/${this.cfg.region}/s3/aws4_request`;
  }

  /** 预签名 GET URL（默认 1 小时）。 */
  async presignedGetUrl(key: string, expiresSeconds = 3600): Promise<string> {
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
      await sha256HexOf(canonicalRequest),
    ].join("\n");
    const signature = hex(
      await hmac(await this.signingKey(dateStamp), stringToSign),
    );
    return `${url.origin}${url.pathname}?${canonicalQuery}&X-Amz-Signature=${signature}`;
  }

  private async request(
    method: "PUT" | "GET" | "HEAD" | "DELETE",
    key: string,
    body?: Uint8Array,
    contentType?: string,
  ): Promise<Response> {
    const url = new URL(this.objectUrl(key));
    const { amzDate, dateStamp } = amzDates(new Date());
    const payloadHash = await sha256HexOf(body ?? new Uint8Array(0));
    // host 列入签名头：浏览器 fetch 不允许手设 Host，但实际发出的 Host
    // 与 URL 一致，服务端按收到的 Host 复算（AWS 浏览器 SDK 同款做法）。
    const signed: Record<string, string> = {
      host: url.host,
      "x-amz-content-sha256": payloadHash,
      "x-amz-date": amzDate,
    };
    if (contentType) signed["content-type"] = contentType;
    const names = Object.keys(signed).sort();
    const canonicalHeaders = names
      .map((n) => `${n}:${signed[n].trim()}\n`)
      .join("");
    const canonicalRequest = [
      method,
      url.pathname,
      "",
      canonicalHeaders,
      names.join(";"),
      payloadHash,
    ].join("\n");
    const stringToSign = [
      "AWS4-HMAC-SHA256",
      amzDate,
      this.credentialScope(dateStamp),
      await sha256HexOf(canonicalRequest),
    ].join("\n");
    const signature = hex(
      await hmac(await this.signingKey(dateStamp), stringToSign),
    );
    const headers: Record<string, string> = {
      "x-amz-content-sha256": payloadHash,
      "x-amz-date": amzDate,
      authorization:
        `AWS4-HMAC-SHA256 Credential=${this.cfg.accessKey}/${this.credentialScope(dateStamp)}, ` +
        `SignedHeaders=${names.join(";")}, Signature=${signature}`,
    };
    if (contentType) headers["content-type"] = contentType;
    try {
      return await hostFetch(url.toString(), {
        method,
        headers,
        body: body && body.length ? (body as BodyInit) : undefined,
      });
    } catch (e) {
      throw new S3ClientError(
        `S3 ${method} 网络失败：${(e as Error).message ?? "未知错误"}`,
      );
    }
  }

  private async throwIfError(
    res: Response,
    method: string,
    key: string,
  ): Promise<void> {
    if (res.ok) return;
    const text = await res.text().catch(() => "");
    const code = text.match(/<Code>([^<]+)<\/Code>/)?.[1] ?? null;
    throw new S3ClientError(`S3 ${method} ${key} 失败`, res.status, code);
  }

  async putObject(
    key: string,
    bytes: Uint8Array,
    contentType: string,
  ): Promise<void> {
    const res = await this.request("PUT", key, bytes, contentType);
    await this.throwIfError(res, "PUT", key);
    await res.arrayBuffer().catch(() => {});
  }

  async headObject(key: string): Promise<{ size: number } | null> {
    const res = await this.request("HEAD", key);
    if (res.status === 404) return null;
    await this.throwIfError(res, "HEAD", key);
    return { size: Number(res.headers.get("content-length") ?? 0) };
  }

  async getObject(key: string): Promise<Uint8Array> {
    const res = await this.request("GET", key);
    await this.throwIfError(res, "GET", key);
    return new Uint8Array(await res.arrayBuffer());
  }

  async deleteObject(key: string): Promise<void> {
    const res = await this.request("DELETE", key);
    if (res.status === 404) return;
    await this.throwIfError(res, "DELETE", key);
    await res.arrayBuffer().catch(() => {});
  }
}

/** MIME → 对象 key 扩展名（与服务端 s3.ts 同表）。 */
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

export function extForMime(mime: string): string {
  return MIME_EXT[mime] ?? "bin";
}

/** 内容寻址对象 key：<prefix>attachments/<sha256 前缀>/<sha256>.<ext>。 */
export function attachmentObjectKey(
  prefix: string,
  sha256: string,
  mime: string,
): string {
  const clean = prefix ? `${prefix.replace(/\/?$/, "/")}` : "";
  return `${clean}attachments/${sha256.slice(0, 2)}/${sha256}.${extForMime(mime)}`;
}
