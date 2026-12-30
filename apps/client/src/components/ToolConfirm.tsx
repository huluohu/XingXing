// 外部 MCP 工具调用确认（问答面板与 AI 写作共用）：
// 确认模式「每次询问」（默认）时，调用前弹卡片展示工具名+参数，用户允许/拒绝；
// 「总是允许」则直接执行。拒绝不抛错，返回说明文本回填模型。
import { useCallback, useRef, useState } from "react";
import { Plug, ShieldAlert } from "lucide-react";
import type { AiConfig } from "../ai/config";
import {
  callMcpTool,
  type McpServerConfig,
  type McpTool,
} from "../ai/mcpClient";

export interface PendingToolCall {
  tool: McpTool;
  args: Record<string, unknown>;
  resolve: (ok: boolean) => void;
}

/**
 * 工具执行器：按确认模式决定是否先问用户，再真正调用外部 MCP。
 * 返回 execute（传给 chatWithTools）+ pending（渲染确认卡片用）+ decide。
 */
export function useToolExecutor(
  cfg: AiConfig,
  servers: McpServerConfig[],
  /** function 名 → 工具映射（ref：收集工具后立即可用，不等 state 渲染）。 */
  byFunctionNameRef: { current: Map<string, McpTool> },
) {
  const [pending, setPending] = useState<PendingToolCall | null>(null);
  const pendingRef = useRef<PendingToolCall | null>(null);

  const decide = useCallback((ok: boolean) => {
    pendingRef.current?.resolve(ok);
    pendingRef.current = null;
    setPending(null);
  }, []);

  const execute = useCallback(
    async (
      fnName: string,
      args: Record<string, unknown>,
    ): Promise<{ text: string; denied?: boolean }> => {
      const tool = byFunctionNameRef.current.get(fnName);
      if (!tool) return { text: `未知工具 ${fnName}，已跳过。` };
      if (cfg.toolConfirm !== "always") {
        const ok = await new Promise<boolean>((resolve) => {
          const call: PendingToolCall = { tool, args, resolve };
          pendingRef.current = call;
          setPending(call);
        });
        if (!ok) {
          return {
            text: `用户拒绝了这次工具调用（${tool.serverName} 的 ${tool.name}）。请不要重试同一调用，改用已有信息回答，并说明未能调用外部工具。`,
            denied: true,
          };
        }
      }
      const server = servers.find((s) => s.id === tool.serverId);
      if (!server) return { text: `外部 MCP「${tool.serverName}」配置已不存在。` };
      const text = await callMcpTool(server, tool.name, args);
      return { text };
    },
    [cfg.toolConfirm, servers, byFunctionNameRef],
  );

  return { execute, pending, decide };
}

export function ToolConfirmCard(props: {
  pending: PendingToolCall;
  onDecide: (ok: boolean) => void;
}) {
  const { tool, args } = props.pending;
  return (
    <div className="tool-confirm" data-testid="tool-confirm" role="alertdialog" aria-label="工具调用确认">
      <div className="tool-confirm-head">
        <ShieldAlert size={15} strokeWidth={1.9} />
        <span>
          AI 想调用外部工具 <strong>{tool.name}</strong>
          <span className="tool-confirm-server">
            <Plug size={12} /> {tool.serverName}
          </span>
        </span>
      </div>
      {tool.description && (
        <p className="tool-confirm-desc">{tool.description}</p>
      )}
      <pre className="tool-confirm-args" data-testid="tool-confirm-args">
        {JSON.stringify(args, null, 2)}
      </pre>
      <p className="tool-confirm-hint">
        参数将发往该外部 MCP Server。拒绝后 AI 会改用已有信息回答。
        可在设置「集成/MCP」里改成总是允许。
      </p>
      <div className="tool-confirm-actions">
        <button
          type="button"
          className="ghost-btn small"
          data-testid="tool-confirm-deny"
          onClick={() => props.onDecide(false)}
        >
          拒绝
        </button>
        <button
          type="button"
          className="primary-btn small"
          data-testid="tool-confirm-allow"
          onClick={() => props.onDecide(true)}
        >
          允许调用
        </button>
      </div>
    </div>
  );
}
