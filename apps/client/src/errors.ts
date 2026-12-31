/**
 * 全局错误人话映射（P2 错误处理批）。
 *
 * 口径：英文原始错误（Failed to fetch / HTTP 状态 / 服务端英文 message /
 * 浏览器与第三方库报错）不直出 UI，一律映射成人话；错误码以
 * 「（错误码 XXX）」小字保留在句尾，方便报障时对照。已经是中文的
 * 业务错误原样保留（服务端 message 多为中文人话）。
 *
 * 分类：网络 / 权限（未登录·无权）/ 不存在 / 冲突 / 校验 / 服务端 / 未知。
 */

export type ErrorKind =
  | "network"
  | "auth"
  | "forbidden"
  | "notFound"
  | "conflict"
  | "validation"
  | "server"
  | "unknown";

const KIND_TEXT: Record<ErrorKind, string> = {
  network: "网络连不上，检查网络或服务端地址后重试",
  auth: "登录状态已失效，请重新连接服务端",
  forbidden: "没有权限做这个操作",
  notFound: "要找的内容不存在，可能已被删除",
  conflict: "内容已被别处改动，刷新后再试",
  validation: "填写的内容有问题，检查后重试",
  server: "服务端出错了，稍后再试",
  unknown: "操作失败，稍后再试",
};

interface ErrorLike {
  message?: string;
  status?: number;
  code?: string | number;
  name?: string;
}

function asErrorLike(e: unknown): ErrorLike {
  if (e instanceof Error) return e as ErrorLike;
  if (typeof e === "string") return { message: e };
  if (e && typeof e === "object") return e as ErrorLike;
  return {};
}

const hasCjk = (s: string) => /[一-鿿]/.test(s);

/** 按 HTTP 状态码分类。 */
function kindOfStatus(status: number): ErrorKind {
  if (status === 401) return "auth";
  if (status === 403) return "forbidden";
  if (status === 404 || status === 410) return "notFound";
  if (status === 409) return "conflict";
  if (status === 400 || status === 422) return "validation";
  if (status === 408 || status === 429) return "network";
  if (status >= 500) return "server";
  return "unknown";
}

/** 按英文原始 message 模式分类（无状态码时）。 */
function kindOfMessage(msg: string): ErrorKind | null {
  const m = msg.toLowerCase();
  if (
    /failed to fetch|networkerror|network request failed|load failed|err_network|err_connection|err_internet|err_name_not_resolved|fetch failed|socket|econnrefused|enotfound|etimedout|timeout|timed out|aborted/.test(m)
  )
    return "network";
  if (/unauthorized|invalid token|token expired|jwt|session expired|not logged in/.test(m))
    return "auth";
  if (/forbidden|permission denied|not allowed|access denied/.test(m))
    return "forbidden";
  if (/not found|no such|does not exist|404/.test(m)) return "notFound";
  if (/conflict|already exists|duplicate|version mismatch/.test(m))
    return "conflict";
  if (/invalid|validation|required|must be|bad request|unprocessable/.test(m))
    return "validation";
  if (/internal server error|bad gateway|service unavailable|gateway timeout|50[0-9]\b/.test(m))
    return "server";
  if (/quota|storage.*full|indexeddb|idb/.test(m)) return "server";
  return null;
}

/**
 * 把任意错误转成人话。fallback 为调用方语境（如「评论操作失败」）：
 * 原错误已是中文时用原文；英文/无信息时用「fallback：分类人话」或纯分类人话。
 */
export function humanizeError(e: unknown, fallback?: string): string {
  const err = asErrorLike(e);
  const raw = (err.message ?? "").trim();
  const status = typeof err.status === "number" ? err.status : undefined;
  const code =
    status !== undefined
      ? `HTTP ${status}`
      : err.code !== undefined && String(err.code).trim()
        ? String(err.code)
        : undefined;
  const suffix = code ? `（错误码 ${code}）` : "";

  // 已是中文人话：原样保留（已有错误码尾巴的不重复加）
  if (raw && hasCjk(raw)) {
    return /错误码/.test(raw) ? raw : raw + suffix;
  }

  const kind =
    status !== undefined
      ? kindOfStatus(status)
      : raw
        ? (kindOfMessage(raw) ?? "unknown")
        : "unknown";
  const human = KIND_TEXT[kind];
  const base = fallback
    ? kind === "unknown"
      ? fallback
      : `${fallback}：${human}`
    : human;
  return base + suffix;
}

/** 静默降级统一日志：不打扰用户，但控制台留痕可查（错误审计口径）。 */
export function logDegraded(scope: string, e?: unknown): void {
  if (e === undefined) console.warn(`[xingxing] ${scope}`);
  else console.warn(`[xingxing] ${scope}`, e);
}
