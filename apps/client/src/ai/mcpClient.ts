// MCP Client（P2c）：内置 AI 调用外部 MCP Server 的工具。
// - 配置存本机 localStorage（名称/类型/URL+headers 或桌面命令+args/启用），
//   不上传狌狌服务端；headers 里可能有外部服务的 Key，只存本机。
// - HTTP：Streamable HTTP JSON-RPC（initialize → notifications/initialized →
//   tools/list / tools/call），兼容 JSON 与 SSE 两种响应、Mcp-Session-Id 头。
// - stdio：仅桌面 Tauri（Rust 命令 mcp_stdio spawn 子进程逐行 JSON-RPC）；
//   Web 端禁用并明示。每次操作 spawn 一次、无状态，简单且不留僵尸进程。
import { humanizeError, logDegraded } from "../errors";
import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { isTauri } from "../storage/tauri";
import type { ToolDef } from "./client";

export interface McpServerConfig {
  id: string;
  name: string;
  kind: "http" | "stdio";
  /** http：Streamable HTTP 端点，如 https://example.com/mcp */
  url: string;
  /** http：附加请求头（如 Authorization），只存本机。 */
  headers: Record<string, string>;
  /** stdio（桌面）：命令与参数，如 npx / -y @modelcontextprotocol/server-filesystem */
  command: string;
  args: string[];
  enabled: boolean;
}

export interface McpTool {
  serverId: string;
  serverName: string;
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

const MCP_SERVERS_KEY = "xx-mcp-servers";
const MCP_SERVERS_EVENT = "xx-mcp-servers-changed";

export function loadMcpServers(): McpServerConfig[] {
  try {
    const raw = localStorage.getItem(MCP_SERVERS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as Partial<McpServerConfig>[];
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((s) => s && typeof s.name === "string")
      .map((s) => ({
        id: typeof s.id === "string" ? s.id : crypto.randomUUID(),
        name: s.name as string,
        kind: s.kind === "stdio" ? "stdio" : "http",
        url: typeof s.url === "string" ? s.url : "",
        headers:
          s.headers && typeof s.headers === "object" ? s.headers : {},
        command: typeof s.command === "string" ? s.command : "",
        args: Array.isArray(s.args)
          ? s.args.filter((a): a is string => typeof a === "string")
          : [],
        enabled: s.enabled !== false,
      }));
  } catch {
    return [];
  }
}

export function saveMcpServers(servers: McpServerConfig[]): void {
  try {
    localStorage.setItem(MCP_SERVERS_KEY, JSON.stringify(servers));
  } catch (e) {
    logDegraded("MCP Server 配置保存失败（存储不可用），仅本次会话有效", e);
  }
  window.dispatchEvent(new CustomEvent(MCP_SERVERS_EVENT));
}

export function useMcpServers(): McpServerConfig[] {
  const [servers, setServers] = useState<McpServerConfig[]>(() =>
    loadMcpServers(),
  );
  useEffect(() => {
    const reload = () => setServers(loadMcpServers());
    window.addEventListener(MCP_SERVERS_EVENT, reload);
    window.addEventListener("storage", reload);
    return () => {
      window.removeEventListener(MCP_SERVERS_EVENT, reload);
      window.removeEventListener("storage", reload);
    };
  }, []);
  return servers;
}

export function newMcpServer(): McpServerConfig {
  return {
    id: crypto.randomUUID(),
    name: "",
    kind: "http",
    url: "",
    headers: {},
    command: "",
    args: [],
    enabled: true,
  };
}

/* ---------- JSON-RPC 基础 ---------- */

interface RpcResponse {
  jsonrpc?: string;
  id?: number | string | null;
  result?: Record<string, unknown>;
  error?: { code?: number; message?: string };
}

const PROTOCOL_VERSION = "2025-03-26";
let rpcSeq = 0;

function initializeMessage(id: number): Record<string, unknown> {
  return {
    jsonrpc: "2.0",
    id,
    method: "initialize",
    params: {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: "xingxing", version: "0.1.1" },
    },
  };
}
const INITIALIZED_NOTIFICATION = {
  jsonrpc: "2.0",
  method: "notifications/initialized",
};

function rpcResult(resp: RpcResponse | undefined, what: string): Record<string, unknown> {
  if (!resp) throw new Error(`${what}没有收到响应。`);
  if (resp.error) {
    throw new Error(
      humanizeError(new Error(resp.error.message ?? ""), `${what}被外部 MCP Server 拒绝`),
    );
  }
  return resp.result ?? {};
}

/** 解析 HTTP 响应体：JSON 直给或 SSE（data: 行里挑 id 匹配的一条）。 */
function parseRpcBody(text: string, contentType: string, id: number): RpcResponse | undefined {
  if (!text.trim()) return undefined;
  if (contentType.includes("text/event-stream") || text.startsWith("event:") || text.includes("\ndata:")) {
    let found: RpcResponse | undefined;
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("data:")) continue;
      const data = trimmed.slice(5).trim();
      if (!data || data === "[DONE]") continue;
      try {
        const json = JSON.parse(data) as RpcResponse;
        if (json.id === id) found = json;
      } catch {
        /* 心跳/注释行跳过 */
      }
    }
    return found;
  }
  try {
    return JSON.parse(text) as RpcResponse;
  } catch {
    return undefined;
  }
}

async function httpRpc(
  server: McpServerConfig,
  method: string,
  params?: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const url = server.url.trim();
  if (!url) throw new Error(`外部 MCP「${server.name}」还没有填 URL。`);
  const baseHeaders: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    ...server.headers,
  };
  const post = async (
    body: Record<string, unknown>,
    sessionId: string | null,
  ): Promise<{ resp: Response; text: string }> => {
    let resp: Response;
    try {
      resp = await fetch(url, {
        method: "POST",
        headers: {
          ...baseHeaders,
          ...(sessionId ? { "Mcp-Session-Id": sessionId } : {}),
          "MCP-Protocol-Version": PROTOCOL_VERSION,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(30000),
      });
    } catch (e) {
      if ((e as Error)?.name === "TimeoutError") {
        throw new Error(`连接外部 MCP「${server.name}」超时（30 秒）。`);
      }
      throw new Error(
        `连接外部 MCP「${server.name}」失败：无法访问 ${url}。` +
          `请检查地址、网络，或该服务未开放浏览器跨域（CORS）访问。`,
      );
    }
    return { resp, text: await resp.text().catch(() => "") };
  };

  const initId = ++rpcSeq;
  const init = await post(initializeMessage(initId), null);
  if (!init.resp.ok) {
    throw new Error(
      `外部 MCP「${server.name}」initialize 失败（HTTP ${init.resp.status}）` +
        (init.resp.status === 401 || init.resp.status === 403
          ? "，请检查请求头里的鉴权信息。"
          : "。"),
    );
  }
  rpcResult(
    parseRpcBody(init.text, init.resp.headers.get("content-type") ?? "", initId),
    "initialize ",
  );
  const sessionId = init.resp.headers.get("mcp-session-id");
  await post({ ...INITIALIZED_NOTIFICATION }, sessionId).catch(() => {
    /* 通知失败不阻塞后续调用（部分实现不要求） */
  });

  const id = ++rpcSeq;
  const { resp, text } = await post(
    {
      jsonrpc: "2.0",
      id,
      method,
      ...(params !== undefined ? { params } : {}),
    },
    sessionId,
  );
  if (!resp.ok) {
    throw new Error(
      `外部 MCP「${server.name}」${method} 失败（HTTP ${resp.status}）。`,
    );
  }
  return rpcResult(
    parseRpcBody(text, resp.headers.get("content-type") ?? "", id),
    `${method} `,
  );
}

async function stdioRpc(
  server: McpServerConfig,
  method: string,
  params?: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  if (!isTauri()) {
    throw new Error(
      "stdio 类型的外部 MCP 只能在桌面端使用（浏览器无法启动本地进程）。",
    );
  }
  const command = server.command.trim();
  if (!command) throw new Error(`外部 MCP「${server.name}」还没有填命令。`);
  const initId = ++rpcSeq;
  const id = ++rpcSeq;
  let responses: RpcResponse[];
  try {
    responses = await invoke<RpcResponse[]>("mcp_stdio", {
      command,
      args: server.args,
      messages: [
        initializeMessage(initId),
        { ...INITIALIZED_NOTIFICATION },
        {
          jsonrpc: "2.0",
          id,
          method,
          ...(params !== undefined ? { params } : {}),
        },
      ],
      timeoutMs: 30000,
    });
  } catch (e) {
    throw new Error(
      humanizeError(e, `外部 MCP「${server.name}」stdio 调用失败`),
    );
  }
  rpcResult(responses.find((r) => r.id === initId), "initialize ");
  return rpcResult(responses.find((r) => r.id === id), `${method} `);
}

function rpc(
  server: McpServerConfig,
  method: string,
  params?: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  return server.kind === "stdio"
    ? stdioRpc(server, method, params)
    : httpRpc(server, method, params);
}

/* ---------- 工具发现与调用 ---------- */

export async function listMcpTools(
  server: McpServerConfig,
): Promise<McpTool[]> {
  const result = await rpc(server, "tools/list");
  const tools = Array.isArray(result.tools) ? result.tools : [];
  return tools
    .filter(
      (t): t is Record<string, unknown> =>
        !!t && typeof t === "object" && typeof t.name === "string",
    )
    .map((t) => ({
      serverId: server.id,
      serverName: server.name,
      name: t.name as string,
      description: typeof t.description === "string" ? t.description : "",
      inputSchema:
        t.inputSchema && typeof t.inputSchema === "object"
          ? (t.inputSchema as Record<string, unknown>)
          : { type: "object", properties: {} },
    }));
}

/** 调用工具，返回给模型的文本（content 文本块拼接，structuredContent 附后）。 */
export async function callMcpTool(
  server: McpServerConfig,
  toolName: string,
  args: Record<string, unknown>,
): Promise<string> {
  const result = await rpc(server, "tools/call", {
    name: toolName,
    arguments: args,
  });
  const content = Array.isArray(result.content) ? result.content : [];
  const texts = content
    .filter(
      (c): c is Record<string, unknown> =>
        !!c && typeof c === "object" && c.type === "text",
    )
    .map((c) => String(c.text ?? ""));
  let text = texts.join("\n").trim();
  if (!text && result.structuredContent !== undefined) {
    text = JSON.stringify(result.structuredContent);
  }
  if (result.isError) {
    throw new Error(text || `工具 ${toolName} 执行出错。`);
  }
  return text || "（工具没有返回文本内容）";
}

/** 已启用 Server 的全部工具；单个 Server 失败不拖垮其余，错误一并返回。 */
export async function collectMcpTools(
  servers: McpServerConfig[],
): Promise<{ tools: McpTool[]; errors: string[] }> {
  const enabled = servers.filter((s) => s.enabled);
  const settled = await Promise.allSettled(enabled.map(listMcpTools));
  const tools: McpTool[] = [];
  const errors: string[] = [];
  settled.forEach((r, i) => {
    if (r.status === "fulfilled") tools.push(...r.value);
    else errors.push(humanizeError(r.reason, `${enabled[i].name} 连接失败`));
  });
  return { tools, errors };
}

/**
 * 工具 → 模型 function 定义。function 名须 ^[a-zA-Z0-9_-]+$，
 * 用序号前缀防重名，映射表回查真实 Server 与工具名。
 */
export function toToolDefs(tools: McpTool[]): {
  defs: ToolDef[];
  byFunctionName: Map<string, McpTool>;
} {
  const byFunctionName = new Map<string, McpTool>();
  const defs = tools.map((tool, i) => {
    const safe = tool.name.replace(/[^a-zA-Z0-9_-]/g, "_");
    const fnName = `mcp${i}_${safe}`.slice(0, 64);
    byFunctionName.set(fnName, tool);
    return {
      name: fnName,
      description:
        `[外部工具 · ${tool.serverName}] ${tool.description}`.trim(),
      parameters:
        tool.inputSchema && typeof tool.inputSchema === "object"
          ? tool.inputSchema
          : { type: "object", properties: {} },
    };
  });
  return { defs, byFunctionName };
}
