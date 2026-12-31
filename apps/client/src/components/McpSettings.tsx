// 设置「集成/MCP」页签下半：外部 MCP Server 管理（P2c MCP Client）。
// 配置只存本机 localStorage；HTTP 走 Streamable HTTP，stdio 仅桌面端。
import { humanizeError } from "../errors";
import { useState } from "react";
import {
  Check,
  CircleAlert,
  LoaderCircle,
  Plug,
  Plus,
  Trash2,
} from "lucide-react";
import { saveAiConfig, useAiConfig } from "../ai/config";
import {
  listMcpTools,
  newMcpServer,
  saveMcpServers,
  useMcpServers,
  type McpServerConfig,
  type McpTool,
} from "../ai/mcpClient";
import { isTauri } from "../storage/tauri";

/** headers 文本 ⇄ 对象：每行「Key: Value」。 */
function headersToText(headers: Record<string, string>): string {
  return Object.entries(headers)
    .map(([k, v]) => `${k}: ${v}`)
    .join("\n");
}
function textToHeaders(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const idx = line.indexOf(":");
    if (idx <= 0) continue;
    const k = line.slice(0, idx).trim();
    const v = line.slice(idx + 1).trim();
    if (k) out[k] = v;
  }
  return out;
}

/** args 文本 ⇄ 数组：空格分隔，支持双引号包裹含空格的参数。 */
function argsToText(args: string[]): string {
  return args
    .map((a) => (/\s/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a))
    .join(" ");
}
function textToArgs(text: string): string[] {
  const out: string[] = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) out.push(m[1] ?? m[2] ?? m[3]);
  return out;
}

export default function McpSettings(props: { toast: (msg: string) => void }) {
  const servers = useMcpServers();
  const cfg = useAiConfig();
  const desktop = isTauri();
  const [testingId, setTestingId] = useState<string | null>(null);
  const [toolsByServer, setToolsByServer] = useState<
    Record<string, McpTool[]>
  >({});
  const [errorByServer, setErrorByServer] = useState<Record<string, string>>(
    {},
  );

  const update = (id: string, patch: Partial<McpServerConfig>) =>
    saveMcpServers(
      servers.map((s) => (s.id === id ? { ...s, ...patch } : s)),
    );
  const remove = (id: string) =>
    saveMcpServers(servers.filter((s) => s.id !== id));
  const add = () => saveMcpServers([...servers, newMcpServer()]);

  const test = async (server: McpServerConfig) => {
    setTestingId(server.id);
    setErrorByServer((prev) => ({ ...prev, [server.id]: "" }));
    try {
      const tools = await listMcpTools(server);
      setToolsByServer((prev) => ({ ...prev, [server.id]: tools }));
      props.toast(
        `「${server.name || "未命名"}」连接正常，${tools.length} 个工具可用`,
      );
    } catch (e) {
      setErrorByServer((prev) => ({
        ...prev,
        [server.id]: humanizeError(e, "连接失败"),
      }));
    } finally {
      setTestingId(null);
    }
  };

  return (
    <div data-testid="mcp-client-settings">
      <div className="share-label-row">
        <span className="share-label">外部 MCP Server（内置 AI 调用外部工具）</span>
      </div>
      <p className="share-hint">
        添加联网搜索、GitHub、数据库等外部 MCP Server 后，AI 问答与斜杠
        AI 写作可以调用它们的工具。配置与请求头（含外部服务 Key）只存本机，
        工具参数直接发往该 Server，不经狌狌服务端。集成全档开放，不锁付费墙。
      </p>

      <div className="share-label-row">
        <span className="share-label">工具调用确认</span>
        <span className="mcp-confirm-options" role="radiogroup" aria-label="工具调用确认模式">
          <button
            type="button"
            className={"ai-preset-chip" + (cfg.toolConfirm === "ask" ? " active" : "")}
            data-testid="mcp-confirm-ask"
            onClick={() => saveAiConfig({ ...cfg, toolConfirm: "ask" })}
          >
            每次询问
          </button>
          <button
            type="button"
            className={"ai-preset-chip" + (cfg.toolConfirm === "always" ? " active" : "")}
            data-testid="mcp-confirm-always"
            onClick={() => saveAiConfig({ ...cfg, toolConfirm: "always" })}
          >
            总是允许
          </button>
        </span>
      </div>
      <p className="share-hint">
        每次询问（默认）：调用前弹卡片展示工具名与参数，你点头才执行；
        总是允许：AI 直接调用，适合完全信任的本地工具。
      </p>

      {servers.map((server) => (
        <div className="mcp-server-card" key={server.id} data-testid="mcp-server-card">
          <div className="mcp-server-head">
            <Plug size={15} strokeWidth={1.9} />
            <input
              className="mcp-server-name"
              aria-label="Server 名称"
              placeholder="名称，如：联网搜索"
              value={server.name}
              onChange={(e) => update(server.id, { name: e.target.value })}
            />
            <select
              aria-label="Server 类型"
              data-testid="mcp-server-kind"
              value={server.kind}
              onChange={(e) =>
                update(server.id, {
                  kind: e.target.value === "stdio" ? "stdio" : "http",
                })
              }
            >
              <option value="http">HTTP</option>
              <option value="stdio" disabled={!desktop}>
                stdio（桌面端）
              </option>
            </select>
            <button
              type="button"
              className={"switch" + (server.enabled ? " on" : "")}
              role="switch"
              aria-checked={server.enabled}
              aria-label={`启用 ${server.name || "外部 MCP"}`}
              onClick={() => update(server.id, { enabled: !server.enabled })}
            >
              <span />
            </button>
            <button
              type="button"
              className="icon-btn"
              aria-label="删除 Server"
              title="删除"
              onClick={() => remove(server.id)}
            >
              <Trash2 size={15} />
            </button>
          </div>

          {server.kind === "http" ? (
            <div className="ai-fields mcp-fields">
              <label className="ai-field">
                <span className="ai-field-label">URL（Streamable HTTP 端点）</span>
                <input
                  data-testid="mcp-server-url"
                  placeholder="https://example.com/mcp"
                  value={server.url}
                  spellCheck={false}
                  onChange={(e) => update(server.id, { url: e.target.value })}
                />
              </label>
              <label className="ai-field">
                <span className="ai-field-label">
                  请求头（每行一条，如 Authorization: Bearer …，只存本机）
                </span>
                <textarea
                  className="mcp-headers"
                  data-testid="mcp-server-headers"
                  rows={2}
                  placeholder={"Authorization: Bearer <外部服务的 Key>"}
                  value={headersToText(server.headers)}
                  spellCheck={false}
                  onChange={(e) =>
                    update(server.id, { headers: textToHeaders(e.target.value) })
                  }
                />
              </label>
            </div>
          ) : desktop ? (
            <div className="ai-fields mcp-fields">
              <label className="ai-field">
                <span className="ai-field-label">命令</span>
                <input
                  data-testid="mcp-server-command"
                  placeholder="如 npx / uvx / 本地可执行文件路径"
                  value={server.command}
                  spellCheck={false}
                  onChange={(e) =>
                    update(server.id, { command: e.target.value })
                  }
                />
              </label>
              <label className="ai-field">
                <span className="ai-field-label">参数（空格分隔）</span>
                <input
                  data-testid="mcp-server-args"
                  placeholder="-y @modelcontextprotocol/server-filesystem /path"
                  value={argsToText(server.args)}
                  spellCheck={false}
                  onChange={(e) =>
                    update(server.id, { args: textToArgs(e.target.value) })
                  }
                />
                <span className="ai-field-hint">
                  每次调用时启动该进程、逐行 JSON-RPC 通信，结束后自动退出。
                  只添加你信任的命令——它以你的系统权限运行。
                </span>
              </label>
            </div>
          ) : (
            <p className="share-hint" data-testid="mcp-stdio-disabled-note">
              stdio 类型需要在桌面端使用：浏览器无法启动本地进程。
              Web 端请用 HTTP 类型的外部 MCP Server，或在桌面 App 里添加这个 Server。
            </p>
          )}

          <div className="mcp-server-actions">
            <button
              type="button"
              className="ghost-btn small"
              data-testid="mcp-server-test"
              disabled={testingId === server.id}
              onClick={() => void test(server)}
            >
              {testingId === server.id ? (
                <LoaderCircle size={13} className="ai-spin" />
              ) : (
                <Check size={13} />
              )}
              {testingId === server.id ? "连接中…" : "连接测试"}
            </button>
            {errorByServer[server.id] && (
              <span className="ai-test-err">
                <CircleAlert size={14} /> {errorByServer[server.id]}
              </span>
            )}
          </div>

          {toolsByServer[server.id] && (
            <div className="mcp-tool-list" data-testid="mcp-tool-list">
              <span className="mcp-tool-list-label">
                可用工具 {toolsByServer[server.id].length} 个
              </span>
              {toolsByServer[server.id].map((tool) => (
                <div className="mcp-tool-row" key={tool.name}>
                  <code>{tool.name}</code>
                  <span>{tool.description || "（无描述）"}</span>
                </div>
              ))}
              {toolsByServer[server.id].length === 0 && (
                <p className="share-hint">这个 Server 没有提供工具。</p>
              )}
            </div>
          )}
        </div>
      ))}

      <button
        type="button"
        className="ghost-btn small"
        data-testid="mcp-server-add"
        onClick={add}
      >
        <Plus size={14} /> 添加外部 MCP Server
      </button>
      {!desktop && (
        <p className="share-hint">
          stdio 类型（本地命令）仅桌面端可用，Web 端已禁用该选项。
        </p>
      )}
    </div>
  );
}
