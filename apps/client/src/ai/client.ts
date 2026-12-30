// AI 写作辅助客户端：浏览器直连用户配置的 OpenAI 兼容端点（SSE 流式）。
// 内容只发往用户配置的接口地址，狌狌服务端不经手。
import { resolveAiEndpoint, type AiConfig } from "./config";

export type AiActionId =
  | "polish"
  | "expand"
  | "shorten"
  | "translate"
  | "continue"
  | "summarize";

export interface AiMessage {
  role: "system" | "user";
  content: string;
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
};

/** 选中文本类动作的消息。 */
export function buildActionMessages(
  action: AiActionId,
  text: string,
): AiMessage[] {
  return [
    { role: "system", content: SYSTEM_PROMPT },
    { role: "user", content: `${ACTION_INSTRUCTIONS[action]}\n\n${text}` },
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

export class AiRequestError extends Error {}

/** 把 HTTP 状态与供应商报错翻成人话，错误明示原因。 */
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

function networkErrorMessage(host: string): string {
  return (
    `连接失败：无法访问 ${host}。请检查接口地址与网络；` +
    `若地址无误，可能是该接口未开放浏览器跨域（CORS）访问，` +
    `或本地模型（Ollama）未启动 / 未允许跨域来源。`
  );
}

async function postChat(
  cfg: AiConfig,
  messages: AiMessage[],
  stream: boolean,
  signal?: AbortSignal,
): Promise<Response> {
  const ep = resolveAiEndpoint(cfg);
  let resp: Response;
  try {
    resp = await fetch(ep.url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${ep.apiKey}`,
      },
      body: JSON.stringify({ model: ep.model, messages, stream }),
      signal,
    });
  } catch (e) {
    if ((e as Error)?.name === "AbortError") throw e;
    throw new AiRequestError(networkErrorMessage(ep.host));
  }
  if (!resp.ok) {
    throw new AiRequestError(
      httpErrorMessage(resp.status, await readErrorDetail(resp), ep.host),
    );
  }
  return resp;
}

/**
 * 流式生成：解析 SSE（data: {...} / data: [DONE]），逐 token 回调。
 * 兼容少数不返回流、直接给 JSON 的端点。返回完整文本。
 * 中断靠 signal（AbortError 原样抛出，调用方区分）。
 */
export async function streamChat(
  cfg: AiConfig,
  messages: AiMessage[],
  onToken: (delta: string, full: string) => void,
  signal?: AbortSignal,
): Promise<string> {
  const resp = await postChat(cfg, messages, true, signal);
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
        throw new AiRequestError(`生成中断：${msg}`);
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
    return json.model || ep.model;
  } catch (e) {
    if ((e as Error)?.name === "AbortError") {
      throw new AiRequestError(`连接超时：20 秒内 ${ep.host} 没有响应。`);
    }
    throw e;
  } finally {
    window.clearTimeout(timer);
  }
}
