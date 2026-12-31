// 图床二/三期配置（单机客户端 S3 + 外链模式 + PicGo 本地服务）。
// 红线（方案 docs/image-hosting-plan.md §4.6）：
// - 配置与凭据只存本机 localStorage，永不上传服务端，绑定服务端不随同步
//   （绑定上行载荷 collectLocalWorkspace 不含本配置，验收脚本断言）；
// - 设置页只显示掩码；错误摘要不带凭据。
import { logDegraded } from "../errors";

export type HostKind = "s3" | "lsky" | "custom" | "picgo";

/** PicGo/PicList 本地服务默认地址（官方默认 127.0.0.1:36677）。 */
export const PICGO_DEFAULT_URL = "http://127.0.0.1:36677";

export interface HostProfile {
  id: string;
  name: string;
  kind: HostKind;
  /* S3 兼容（R2/OSS/COS/MinIO/AWS） */
  endpoint: string;
  bucket: string;
  region: string;
  accessKey: string;
  secretKey: string;
  /** 公开桶/自定义域名直链前缀；填了读取走直链（等同公开链接）。 */
  publicUrl: string;
  /** auto=按 endpoint 形态判定（IP/localhost/带端口走 path-style）。 */
  pathStyle: "auto" | "path" | "virtual";
  /** 对象 key 前缀（可空），如 xingxing/ */
  prefix: string;
  /* 兰空 Lsky Pro */
  baseUrl: string;
  token: string;
  strategyId: string;
  /* 通用自定义上传接口 */
  uploadUrl: string;
  fieldName: string;
  /** 每行一条 `Name: value` 请求头。 */
  headersText: string;
  /** 响应 JSON 里图片 URL 的路径，如 data.links.url / data[0].url。 */
  jsonPath: string;
  /** 额外表单字段，每行一条 key=value。 */
  extraFieldsText: string;
  /* PicGo/PicList 本地服务（三期）：凭据由 PicGo 自管，这里零保管，
     只存本机服务地址；上传走其当前默认图床。 */
  picgoUrl: string;
}

export interface ImgHostSettings {
  profiles: HostProfile[];
  /** 工作区 → 默认图床 profile id；null/缺省 = 本地（出厂默认）。 */
  defaultByWorkspace: Record<string, string | null>;
  /** 双写留底/本地缓存副本，默认开：外链失效、离线时本地仍可看。 */
  keepLocalCopy: boolean;
  /** 工作区 ZIP 导出保留外链不打包（默认关 = 下载打包进 assets/）。 */
  exportKeepExternal: boolean;
  /** 外链公开强提示已确认（启用外链默认前必须确认一次）。 */
  externalAcked: boolean;
}

export const IMGHOST_CONFIG_KEY = "xx-imghost-config";
const IMGHOST_EVENT = "xx-imghost-config-changed";

export function emptyProfile(kind: HostKind): HostProfile {
  return {
    id: crypto.randomUUID(),
    name:
      kind === "s3"
        ? "我的 S3"
        : kind === "lsky"
          ? "我的兰空图床"
          : kind === "picgo"
            ? "我的 PicGo"
            : "自定义图床",
    kind,
    endpoint: "",
    bucket: "",
    region: "us-east-1",
    accessKey: "",
    secretKey: "",
    publicUrl: "",
    pathStyle: "auto",
    prefix: "",
    baseUrl: "",
    token: "",
    strategyId: "",
    uploadUrl: "",
    fieldName: "file",
    headersText: "",
    jsonPath: "data.url",
    extraFieldsText: "",
    picgoUrl: PICGO_DEFAULT_URL,
  };
}

export const DEFAULT_IMGHOST_SETTINGS: ImgHostSettings = {
  profiles: [],
  defaultByWorkspace: {},
  keepLocalCopy: true,
  exportKeepExternal: false,
  externalAcked: false,
};

function normalizeProfile(raw: Partial<HostProfile>): HostProfile | null {
  if (!raw || typeof raw !== "object" || !raw.id) return null;
  const kind: HostKind =
    raw.kind === "lsky" || raw.kind === "custom" || raw.kind === "picgo"
      ? raw.kind
      : "s3";
  const base = emptyProfile(kind);
  const str = (v: unknown, fallback = "") =>
    typeof v === "string" ? v : fallback;
  return {
    ...base,
    id: String(raw.id),
    name: str(raw.name, base.name) || base.name,
    kind,
    endpoint: str(raw.endpoint),
    bucket: str(raw.bucket),
    region: str(raw.region, "us-east-1") || "us-east-1",
    accessKey: str(raw.accessKey),
    secretKey: str(raw.secretKey),
    publicUrl: str(raw.publicUrl),
    pathStyle:
      raw.pathStyle === "path" || raw.pathStyle === "virtual"
        ? raw.pathStyle
        : "auto",
    prefix: str(raw.prefix),
    baseUrl: str(raw.baseUrl),
    token: str(raw.token),
    strategyId: str(raw.strategyId),
    uploadUrl: str(raw.uploadUrl),
    fieldName: str(raw.fieldName, "file") || "file",
    headersText: str(raw.headersText),
    jsonPath: str(raw.jsonPath, "data.url") || "data.url",
    extraFieldsText: str(raw.extraFieldsText),
    picgoUrl: str(raw.picgoUrl, PICGO_DEFAULT_URL) || PICGO_DEFAULT_URL,
  };
}

export function loadImgHostSettings(): ImgHostSettings {
  try {
    const raw = localStorage.getItem(IMGHOST_CONFIG_KEY);
    if (!raw) return { ...DEFAULT_IMGHOST_SETTINGS };
    const parsed = JSON.parse(raw) as Partial<ImgHostSettings>;
    const profiles = Array.isArray(parsed.profiles)
      ? parsed.profiles
          .map((p) => normalizeProfile(p as Partial<HostProfile>))
          .filter((p): p is HostProfile => p !== null)
      : [];
    const defaults: Record<string, string | null> = {};
    if (parsed.defaultByWorkspace && typeof parsed.defaultByWorkspace === "object") {
      for (const [ws, id] of Object.entries(parsed.defaultByWorkspace)) {
        defaults[ws] =
          typeof id === "string" && profiles.some((p) => p.id === id)
            ? id
            : null;
      }
    }
    return {
      profiles,
      defaultByWorkspace: defaults,
      keepLocalCopy: parsed.keepLocalCopy !== false,
      exportKeepExternal: parsed.exportKeepExternal === true,
      externalAcked: parsed.externalAcked === true,
    };
  } catch {
    return { ...DEFAULT_IMGHOST_SETTINGS };
  }
}

export function saveImgHostSettings(settings: ImgHostSettings): void {
  try {
    localStorage.setItem(IMGHOST_CONFIG_KEY, JSON.stringify(settings));
  } catch (e) {
    logDegraded("图床配置保存失败（存储不可用），仅本次会话有效", e);
  }
  window.dispatchEvent(new CustomEvent(IMGHOST_EVENT));
}

export function onImgHostSettingsChange(fn: () => void): () => void {
  window.addEventListener(IMGHOST_EVENT, fn);
  window.addEventListener("storage", fn);
  return () => {
    window.removeEventListener(IMGHOST_EVENT, fn);
    window.removeEventListener("storage", fn);
  };
}

/** 工作区默认图床；未设置/已被删返回 null（本地）。 */
export function defaultProfile(
  settings: ImgHostSettings,
  workspaceId: string,
): HostProfile | null {
  const id = settings.defaultByWorkspace[workspaceId];
  if (!id) return null;
  return settings.profiles.find((p) => p.id === id) ?? null;
}

export function profileById(
  settings: ImgHostSettings,
  id: string | null | undefined,
): HostProfile | null {
  if (!id) return null;
  return settings.profiles.find((p) => p.id === id) ?? null;
}

/** 掩码显示：只露末 4 位。 */
export function maskSecret(value: string): string {
  if (!value) return "未填写";
  if (value.length <= 4) return "••••";
  return `••••${value.slice(-4)}`;
}

const trimSlash = (s: string) => s.trim().replace(/\/+$/, "");

/** 校验并归一化一条配置；返回人话问题清单（空 = 可用）。 */
export function validateProfile(p: HostProfile): string[] {
  const problems: string[] = [];
  if (!p.name.trim()) problems.push("给这套图床起个名字");
  const checkUrl = (label: string, value: string, required: boolean) => {
    const v = value.trim();
    if (!v) {
      if (required) problems.push(`${label}不能为空`);
      return;
    }
    try {
      const u = new URL(v);
      if (u.protocol !== "http:" && u.protocol !== "https:") {
        problems.push(`${label}只支持 http/https`);
      }
    } catch {
      problems.push(`${label}不是合法 URL`);
    }
  };
  if (p.kind === "s3") {
    checkUrl("Endpoint", p.endpoint, false);
    if (!p.bucket.trim()) problems.push("Bucket 不能为空");
    if (!p.accessKey.trim()) problems.push("Access Key 不能为空");
    if (!p.secretKey.trim()) problems.push("Secret Key 不能为空");
    checkUrl("公开直链前缀", p.publicUrl, false);
  } else if (p.kind === "lsky") {
    checkUrl("兰空站点地址", p.baseUrl, true);
    if (!p.token.trim()) problems.push("API Token 不能为空");
  } else if (p.kind === "picgo") {
    checkUrl("PicGo 本地服务地址", p.picgoUrl, true);
  } else {
    checkUrl("上传接口 URL", p.uploadUrl, true);
    if (!p.fieldName.trim()) problems.push("文件字段名不能为空");
    if (!p.jsonPath.trim()) problems.push("JSON 路径不能为空");
  }
  return problems;
}

/** 保存前归一化（去尾斜杠等），不改凭据本身。 */
export function normalizeProfileForSave(p: HostProfile): HostProfile {
  return {
    ...p,
    name: p.name.trim() || "未命名图床",
    endpoint: trimSlash(p.endpoint),
    bucket: p.bucket.trim(),
    region: p.region.trim() || "us-east-1",
    accessKey: p.accessKey.trim(),
    publicUrl: trimSlash(p.publicUrl),
    prefix: p.prefix.trim().replace(/^\/+/, ""),
    baseUrl: trimSlash(p.baseUrl),
    token: p.token.trim(),
    strategyId: p.strategyId.trim(),
    uploadUrl: p.uploadUrl.trim(),
    fieldName: p.fieldName.trim() || "file",
    jsonPath: p.jsonPath.trim() || "data.url",
    picgoUrl: trimSlash(p.picgoUrl) || PICGO_DEFAULT_URL,
  };
}

export function hostLabel(kind: HostKind): string {
  return kind === "s3"
    ? "S3 兼容对象存储"
    : kind === "lsky"
      ? "兰空 Lsky Pro"
      : kind === "picgo"
        ? "PicGo / PicList 本地服务"
        : "自定义上传接口";
}

/** 卡片副标题：只露 host/桶名，不露凭据。 */
export function profileSummary(p: HostProfile): string {
  const host = (url: string) => {
    try {
      return new URL(url).host;
    } catch {
      return url;
    }
  };
  if (p.kind === "s3") {
    const ep = p.endpoint ? host(p.endpoint) : `s3.${p.region}.amazonaws.com`;
    return `${ep} · 桶 ${p.bucket || "未填"}${p.publicUrl ? " · 公开直链" : " · 私有签名"}`;
  }
  if (p.kind === "lsky") return `${host(p.baseUrl) || "未填地址"} · 外链公开`;
  if (p.kind === "picgo")
    return `${host(p.picgoUrl) || "未填地址"} · 外链公开 · 凭据由 PicGo 自管`;
  return `${host(p.uploadUrl) || "未填地址"} · 外链公开`;
}
