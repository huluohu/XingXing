// AI 写作辅助客户端：OpenAI 兼容端点（SSE 流式）。
// 传输按形态：桌面/移动插件直连，Docker 版 Web 经服务端代理（见 aiFetch）。
import { tauriFetchSmart, lastTauriFetchPath, proxyHint } from "../net/proxy";
import { humanizeError } from "../errors";
import { resolveAiEndpoint, type AiConfig, type AiFeature } from "./config";
import { loadServerSession } from "../storage/api";
import { isTauri } from "../storage/tauri";

export type AiActionId =
  | "polish"
  | "expand"
  | "shorten"
  | "translate"
  | "continue"
  | "summarize"
  | "tone"
  | "title"
  | "summary";

/** 改语气可选语气（选中菜单二级选择）。 */
export const AI_TONES = ["正式", "口语化", "亲切", "专业", "幽默"] as const;
export type AiTone = (typeof AI_TONES)[number];

export interface AiMessage {
  role: "system" | "user";
  content: string;
}

/** 带工具对话的消息（OpenAI function calling 形态）。 */
export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
}

export interface ToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

/** 给模型的工具定义（parameters 为 JSON Schema）。 */
export interface ToolDef {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

const SYSTEM_PROMPT =
  "你是写作助手。只输出处理后的文本本身，不要解释、不要前言后语、" +
  "不要用引号或 Markdown 代码块包裹，不要复述指令。保持原文的语言与语气，除非指令要求改变。";

const ACTION_INSTRUCTIONS: Record<AiActionId, string> = {
  polish:
    "润色下面这段文字：修正语病与别扭的表达，让它更通顺自然，不改变原意，不增删信息。",
  expand:
    "扩写下面这段文字：在不偏离原意的前提下补充细节与展开论述，篇幅约为原文的 1.5–2 倍。",
  shorten:
    "缩写下面这段文字：删去冗余，保留核心信息，篇幅约为原文的一半。",
  translate:
    "翻译下面这段文字：中文译为英文，英文或其他语言译为中文。译文自然地道，不加注释。",
  continue:
    "续写下面这段文字：顺着语气与内容往下写一段（约 100–200 字），只输出续写的部分，不要重复原文。",
  summarize:
    "总结下面这段文字：提炼核心要点，用简洁的条目或一小段话呈现。",
  tone:
    "改写下面这段文字的语气：保持原意与信息不变，只调整表达方式与措辞风格。",
  title:
    "为下面这段文字生成一个标题：准确概括主题，简洁有吸引力，只输出标题本身，不要书名号或引号包裹，不要解释。",
  summary:
    "为下面这段文字写一段摘要：用 2–3 句话概括核心内容与结论，只输出摘要本身。",
};

/** 选中文本类动作的消息。 */
export function buildActionMessages(
  action: AiActionId,
  text: string,
  opts?: { tone?: AiTone },
): AiMessage[] {
  const instruction =
    action === "tone" && opts?.tone
      ? `把下面这段文字改成${opts.tone}的语气：保持原意与信息不变，只调整表达方式与措辞风格。`
      : ACTION_INSTRUCTIONS[action];
  return [
    { role: "system", content: SYSTEM_PROMPT },
    { role: "user", content: `${instruction}\n\n${text}` },
  ];
}

/** 斜杠菜单「AI 写作」：按用户指令生成，可带光标处上下文。 */
export function buildInstructionMessages(
  instruction: string,
  contextText: string,
): AiMessage[] {
  const ctx = contextText.trim()
    ? `\n\n（光标所在段落的已有内容，供参考，不要重复：\n${contextText.trim()}）`
    : "";
  return [
    { role: "system", content: SYSTEM_PROMPT },
    { role: "user", content: `${instruction.trim()}${ctx}` },
  ];
}

/* ---------- AI 请求传输（按产品形态，修供应商 CORS 设计缺口） ----------
 * 供应商接口普遍未开放浏览器跨域，Web 直连必然被拦。产品只有两种形态：
 * - 桌面/移动端（Tauri）：HTTP 插件直连供应商，无 CORS；
 * - Docker 版 Web 客户端（服务端托管，PWA 同源）：一律经服务端
 *   /api/ai/proxy 转发（Key 只在请求体经手，不落库、不记日志，设置页明示）。
 * Ollama/本地地址始终浏览器直连（服务端够不到用户本机）。 */

export type AiTransport = "tauri" | "proxy" | "direct";

export function aiTransportFor(url: string): AiTransport {
  if (isTauri()) return "tauri";
  let host = "";
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return "direct";
  }
  const isLocal =
    host === "localhost" ||
    host.endsWith(".local") ||
    /^127\./.test(host) ||
    /^192\.168\./.test(host) ||
    /^10\./.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
    host === "::1";
  if (isLocal) return "direct";
  return "proxy";
}

/** 当前路径的数据去向说明（设置页/隐私提示明示用）。 */
export function aiTransportDescription(cfg: AiConfig): string {
  const ep = resolveAiEndpoint(cfg);
  const transport = aiTransportFor(ep.url);
  if (transport === "tauri") {
    return `本机直连 ${ep.host}，不经任何中转。`;
  }
  if (transport === "proxy") {
    const session = loadServerSession();
    const serverHost = session
      ? new URL(session.baseUrl).host
      : window.location.host;
    return (
      `经你的狌狌服务端（${serverHost}）代理转发到 ${ep.host}：` +
      `供应商未开放浏览器跨域，Web 端直连会被拦。API Key 只随请求经手服务端，不落库、不记日志。`
    );
  }
  return `浏览器直连本机地址 ${ep.host}，内容不出本机；连不上时检查 Ollama 是否启动并允许跨域来源（OLLAMA_ORIGINS）。`;
}

export type AiErrorKind = "cors" | "auth" | "notfound" | "timeout" | "http" | "network";

export class AiRequestError extends Error {
  kind: AiErrorKind;
  constructor(message: string, kind: AiErrorKind = "http") {
    super(message);
    this.kind = kind;
  }
}

function httpErrorMessage(status: number, detail: string, host: string): string {
  const suffix = detail ? `（${detail}）` : "";
  if (status === 401 || status === 403) {
    return `API Key 无效或无权限（HTTP ${status}）${suffix}，请检查设置里的 Key。`;
  }
  if (status === 404) {
    return `接口或模型不存在（HTTP 404）${suffix}，请检查接口地址与模型名。`;
  }
  if (status === 429) {
    return `请求被限流或额度不足（HTTP 429）${suffix}，稍后再试或检查账户额度。`;
  }
  if (status >= 500) {
    return `${host} 服务端出错（HTTP ${status}）${suffix}，稍后再试。`;
  }
  return `请求失败（HTTP ${status}）${suffix}`;
}

function httpErrorKind(status: number): AiErrorKind {
  if (status === 401 || status === 403) return "auth";
  if (status === 404) return "notfound";
  return "http";
}

async function readErrorDetail(resp: Response): Promise<string> {
  try {
    const text = await resp.text();
    if (!text) return "";
    try {
      const json = JSON.parse(text) as {
        error?: { message?: string } | string;
        message?: string;
      };
      if (typeof json.error === "string") return json.error;
      return json.error?.message ?? json.message ?? text.slice(0, 200);
    } catch {
      return text.slice(0, 200);
    }
  } catch {
    return "";
  }
}

function networkError(host: string, transport: AiTransport, cause?: unknown): AiRequestError {
  if (transport === "direct" && !isTauri()) {
    return new AiRequestError(
      `连接失败：浏览器无法访问本机地址 ${host}。检查本地模型服务（Ollama / LM Studio）是否启动，` +
        `并允许跨域来源（Ollama 需 OLLAMA_ORIGINS=* 后重启；LM Studio 在设置里开启 CORS）。`,
      "cors",
    );
  }
  const raw = cause ? `原始错误：${((cause as Error)?.message ?? String(cause)).slice(0, 300)}。` : "";
  return new AiRequestError(
    `连接失败：无法访问 ${host}。${raw}请检查接口地址与网络。${transport === "tauri" ? proxyHint() : ""}`,
    "network",
  );
}

/**
 * 发一个 OpenAI 兼容 POST（chat/completions 或 embeddings），按传输路径走。
 * 返回原始 Response（流式由调用方读 body）；非 2xx 在此分类抛错。
 */
export async function aiFetch(
  url: string,
  apiKey: string,
  payload: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<Response> {
  const host = (() => {
    try {
      return new URL(url).host;
    } catch {
      return url;
    }
  })();
  const transport = aiTransportFor(url);
  let resp: Response;
  try {
    if (transport === "tauri") {
      resp = await tauriFetchSmart(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify(payload),
        signal,
      });
    } else if (transport === "proxy") {
      const session = loadServerSession();
      const proxyBase = session?.baseUrl ?? window.location.origin;
      resp = await fetch(`${proxyBase}/api/ai/proxy`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(session ? { Authorization: `Bearer ${session.accessToken}` } : {}),
        },
        body: JSON.stringify({ url, apiKey, payload }),
        signal,
      });
      // 无上游头 = 代理自身错误（登录过期/SSRF 拒绝/服务端够不到供应商）
      if (!resp.ok && !resp.headers.get("x-xx-ai-upstream")) {
        const detail = await readErrorDetail(resp);
        if (resp.status === 401) {
          throw new AiRequestError(
            "狌狌服务端登录已过期，重新登录后再试。",
            "auth",
          );
        }
        throw new AiRequestError(
          detail || `服务端代理转发失败（HTTP ${resp.status}）`,
          resp.status === 504 ? "timeout" : "network",
        );
      }
    } else {
      resp = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify(payload),
        signal,
      });
    }
  } catch (e) {
    if (e instanceof AiRequestError) throw e;
    if ((e as Error)?.name === "AbortError") throw e;
    throw networkError(host, transport, e);
  }
  if (!resp.ok) {
    throw new AiRequestError(
      httpErrorMessage(resp.status, await readErrorDetail(resp), host),
      httpErrorKind(resp.status),
    );
  }
  return resp;
}

async function postChat(
  cfg: AiConfig,
  messages: AiMessage[] | ChatMessage[],
  stream: boolean,
  signal?: AbortSignal,
  extra?: Record<string, unknown>,
  feature?: AiFeature,
): Promise<Response> {
  const ep = resolveAiEndpoint(cfg, feature);
  return aiFetch(
    ep.url,
    ep.apiKey,
    { model: ep.model, messages, stream, ...extra },
    signal,
  );
}
/**
 * 流式生成：解析 SSE（data: {...} / data: [DONE]），逐 token 回调。
 * 兼容少数不返回流、直接给 JSON 的端点。返回完整文本。
 * 中断靠 signal（AbortError 原样抛出，调用方区分）。
 */
export async function streamChat(
  cfg: AiConfig,
  messages: AiMessage[] | ChatMessage[],
  onToken: (delta: string, full: string) => void,
  signal?: AbortSignal,
  feature?: AiFeature,
): Promise<string> {
  const resp = await postChat(cfg, messages, true, signal, undefined, feature);
  const contentType = resp.headers.get("content-type") ?? "";

  if (!resp.body || contentType.includes("application/json")) {
    const json = (await resp.json().catch(() => null)) as {
      choices?: { message?: { content?: string } }[];
    } | null;
    const text = json?.choices?.[0]?.message?.content ?? "";
    if (!text) {
      throw new AiRequestError("接口返回了空内容，请换个模型或稍后再试。");
    }
    onToken(text, text);
    return text;
  }

  const reader = resp.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let full = "";

  const handleLine = (line: string) => {
    const trimmed = line.trim();
    if (!trimmed.startsWith("data:")) return;
    const data = trimmed.slice(5).trim();
    if (!data || data === "[DONE]") return;
    try {
      const json = JSON.parse(data) as {
        choices?: { delta?: { content?: string } }[];
        error?: { message?: string } | string;
      };
      if (json.error) {
        const msg =
          typeof json.error === "string"
            ? json.error
            : (json.error.message ?? "未知错误");
        throw new AiRequestError(humanizeError(new Error(msg), "生成中断"));
      }
      const delta = json.choices?.[0]?.delta?.content ?? "";
      if (delta) {
        full += delta;
        onToken(delta, full);
      }
    } catch (e) {
      if (e instanceof AiRequestError) throw e;
      /* 单行解析失败（心跳/注释行）跳过，不中断整流 */
    }
  };

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let idx: number;
      while ((idx = buffer.indexOf("\n")) >= 0) {
        handleLine(buffer.slice(0, idx));
        buffer = buffer.slice(idx + 1);
      }
    }
    buffer += decoder.decode();
    if (buffer.trim()) handleLine(buffer);
  } finally {
    try {
      reader.releaseLock();
    } catch {
      /* 已释放 */
    }
  }

  if (!full.trim()) {
    throw new AiRequestError("接口返回了空内容，请换个模型或稍后再试。");
  }
  return full;
}

/** 连接测试：真发一个小请求验通，成功返回模型名，失败抛明示原因的错误。 */
export async function testAiConnection(cfg: AiConfig): Promise<string> {
  const ep = resolveAiEndpoint(cfg);
  const ctrl = new AbortController();
  const timer = window.setTimeout(() => ctrl.abort(), 20000);
  try {
    const resp = await postChat(
      cfg,
      [{ role: "user", content: "ping" }],
      false,
      ctrl.signal,
    );
    const json = (await resp.json().catch(() => null)) as {
      model?: string;
      choices?: unknown[];
    } | null;
    if (!json || !Array.isArray(json.choices)) {
      throw new AiRequestError(
        `${ep.host} 有响应，但不是 OpenAI 兼容格式，请检查接口地址。`,
      );
    }
    const lp = isTauri() ? lastTauriFetchPath() : null;
    const pathNote = lp
      ? `（${lp.path === "proxy" ? "经代理" : "直连"}${lp.fellBack ? "，首选路径失败后自动切换" : ""}）`
      : "";
    return `${json.model || ep.model}${pathNote}`;
  } catch (e) {
    if ((e as Error)?.name === "AbortError") {
      throw new AiRequestError(`连接超时：20 秒内 ${ep.host} 没有响应。`, "timeout");
    }
    throw e;
  } finally {
    window.clearTimeout(timer);
  }
}

/** 工具调用事件（UI 展示「正在调用 X / 已拒绝」等状态）。 */
export interface ToolEvent {
  name: string;
  args: Record<string, unknown>;
  status: "calling" | "done" | "denied" | "error";
  detail?: string;
}

/**
 * 带外部工具的对话（非流式 function calling）：
 * 模型返回 tool_calls → execute 执行（确认逻辑在 execute 内，拒绝时返回
 * 说明文本回填模型）→ role=tool 回填 → 继续，直到模型给出文本或达上限。
 * 工具参数会发往外部 MCP Server，确认模式由调用方按配置处理。
 */
export async function chatWithTools(
  cfg: AiConfig,
  messages: ChatMessage[],
  tools: ToolDef[],
  execute: (
    name: string,
    args: Record<string, unknown>,
  ) => Promise<{ text: string; denied?: boolean }>,
  opts?: {
    signal?: AbortSignal;
    maxRounds?: number;
    onToolEvent?: (ev: ToolEvent) => void;
    feature?: AiFeature;
  },
): Promise<string> {
  const maxRounds = opts?.maxRounds ?? 5;
  const history: ChatMessage[] = [...messages];
  const toolPayload = tools.map((t) => ({
    type: "function",
    function: {
      name: t.name,
      description: t.description,
      parameters: t.parameters,
    },
  }));

  for (let round = 0; round <= maxRounds; round++) {
    const resp = await postChat(
      cfg,
      history,
      false,
      opts?.signal,
      { tools: toolPayload, tool_choice: "auto" },
      opts?.feature,
    );
    const json = (await resp.json().catch(() => null)) as {
      choices?: {
        message?: {
          content?: string | null;
          tool_calls?: ToolCall[];
        };
      }[];
      error?: { message?: string } | string;
    } | null;
    if (json?.error) {
      const msg =
        typeof json.error === "string"
          ? json.error
          : (json.error.message ?? "未知错误");
      throw new AiRequestError(humanizeError(new Error(msg), "生成中断"));
    }
    const message = json?.choices?.[0]?.message;
    const calls = message?.tool_calls ?? [];
    if (!calls.length) {
      const text = message?.content ?? "";
      if (!text.trim()) {
        throw new AiRequestError("接口返回了空内容，请换个模型或稍后再试。");
      }
      return text;
    }
    if (round === maxRounds) {
      throw new AiRequestError(
        `工具调用已达上限（${maxRounds} 轮），已停止。可以换个问法再试。`,
      );
    }
    history.push({
      role: "assistant",
      content: message?.content ?? null,
      tool_calls: calls,
    });
    for (const call of calls) {
      const name = call.function?.name ?? "";
      let args: Record<string, unknown> = {};
      try {
        args = JSON.parse(call.function?.arguments || "{}") as Record<
          string,
          unknown
        >;
      } catch {
        args = {};
      }
      opts?.onToolEvent?.({ name, args, status: "calling" });
      let result: { text: string; denied?: boolean };
      try {
        result = await execute(name, args);
      } catch (e) {
        result = { text: `工具调用失败：${humanizeError(e)}` };
        opts?.onToolEvent?.({
          name,
          args,
          status: "error",
          detail: humanizeError(e),
        });
      }
      if (result.denied) {
        opts?.onToolEvent?.({ name, args, status: "denied" });
      } else if (!result.text.startsWith("工具调用失败")) {
        opts?.onToolEvent?.({ name, args, status: "done" });
      }
      history.push({
        role: "tool",
        tool_call_id: call.id,
        content: result.text.slice(0, 12000),
      });
    }
  }
  throw new AiRequestError("工具调用轮次异常，已停止。");
}
