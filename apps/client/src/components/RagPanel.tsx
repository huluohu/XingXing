// 知识库问答面板（P2c RAG）：右侧抽屉，对话流式回答 + 引用来源可跳转。
// 向量模式（已配置嵌入模型）/ 关键词降级（未配置）明示；索引状态与重建在此。
// 外部 MCP 工具可开关，调用前按确认模式弹卡片（ToolConfirm 共用）。
import { humanizeError, logDegraded } from "../errors";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  CircleAlert,
  FileText,
  LoaderCircle,
  Plug,
  RefreshCw,
  SendHorizontal,
  Settings2,
  Sparkles,
  Square,
  X,
} from "lucide-react";
import type { PageMeta, Storage } from "@xingxing/core";
import {
  isAiConfigured,
  isEmbeddingConfigured,
  resolveAiEndpoint,
  resolveEmbeddingEndpoint,
  useAiConfig,
} from "../ai/config";
import {
  aiTransportDescription,
  chatWithTools,
  streamChat,
  type ChatMessage,
  type ToolEvent,
} from "../ai/client";
import {
  indexStatus,
  keywordSearch,
  rebuildIndex,
  vectorSearch,
  type RagHit,
  type RagIndexStatus,
  type RagTarget,
} from "../ai/rag";
import {
  collectMcpTools,
  toToolDefs,
  useMcpServers,
  type McpTool,
} from "../ai/mcpClient";
import { ToolConfirmCard, useToolExecutor } from "./ToolConfirm";
import type { ApiStorage } from "../storage/api";
import type { SettingsTab } from "./SettingsPanel";

interface RagMessage {
  role: "user" | "assistant";
  content: string;
  citations?: RagHit[];
  toolEvents?: ToolEvent[];
  note?: string;
  error?: boolean;
}

const SYSTEM_PROMPT =
  "你是知识库问答助手。只依据下面提供的引用片段回答问题，不要编造引用之外的事实；" +
  "引用里没有相关内容时，明确回答「知识库里没有相关内容」，不要猜测。" +
  "回答简洁直接，关键结论后用 [1][2] 标注引用编号（与引用列表顺序对应）。" +
  "如果调用了外部工具，工具结果可以作为补充依据，并说明来自外部工具。";

function citationSnippet(hit: RagHit): string {
  const text = hit.chunkText.replace(/^《[^》]*》\n?/, "").replace(/\s+/g, " ").trim();
  return text.length > 150 ? `${text.slice(0, 150)}…` : text;
}

export default function RagPanel(props: {
  storage: Storage;
  api: ApiStorage | null;
  workspaceId: string;
  pages: PageMeta[];
  onOpenPage: (pageId: string) => void;
  onClose: () => void;
  onOpenSettings: (tab: SettingsTab) => void;
  toast: (msg: string) => void;
}) {
  const cfg = useAiConfig();
  const servers = useMcpServers();
  const enabledServers = useMemo(
    () => servers.filter((s) => s.enabled),
    [servers],
  );
  const [messages, setMessages] = useState<RagMessage[]>([]);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<RagIndexStatus | null>(null);
  const [rebuilding, setRebuilding] = useState<{
    done: number;
    total: number;
    title: string;
  } | null>(null);
  const [toolsOn, setToolsOn] = useState(true);
  const toolMapRef = useRef<Map<string, McpTool>>(new Map());
  const abortRef = useRef<AbortController | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  const target: RagTarget = useMemo(
    () => ({ api: props.api, workspaceId: props.workspaceId }),
    [props.api, props.workspaceId],
  );
  const pagesById = useMemo(
    () =>
      new Map(
        props.pages
          .filter((p) => p.deletedAt === null)
          .map((p) => [p.id, p] as const),
      ),
    [props.pages],
  );
  const aiReady = isAiConfigured(cfg);
  const vectorMode = isEmbeddingConfigured(cfg);
  const endpoint = resolveAiEndpoint(cfg, "qa");
  const embedEndpoint = resolveEmbeddingEndpoint(cfg);

  const { execute, pending, decide } = useToolExecutor(cfg, servers, toolMapRef);

  const refreshStatus = useCallback(async () => {
    try {
      setStatus(await indexStatus(target));
    } catch (e) {
      logDegraded("知识库索引状态读取失败", e);
      setStatus(null);
    }
  }, [target]);

  useEffect(() => {
    void refreshStatus();
    inputRef.current?.focus();
  }, [refreshStatus]);

  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages, pending]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") props.onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const runRebuild = async () => {
    if (rebuilding) return;
    setRebuilding({ done: 0, total: 0, title: "" });
    try {
      const r = await rebuildIndex(
        cfg,
        props.storage,
        props.pages,
        target,
        (done, total, title) => setRebuilding({ done, total, title }),
      );
      props.toast(
        `索引完成：${r.total} 页（新嵌 ${r.indexed} 页，未变化跳过 ${r.skipped} 页）`,
      );
    } catch (e) {
      props.toast(humanizeError(e));
    } finally {
      setRebuilding(null);
      void refreshStatus();
    }
  };

  const ask = async () => {
    const question = input.trim();
    if (!question || busy || !aiReady) return;
    setInput("");
    setBusy(true);
    const history = messages
      .filter((m) => !m.error)
      .slice(-6)
      .map<ChatMessage>((m) => ({ role: m.role, content: m.content }));
    setMessages((prev) => [
      ...prev,
      { role: "user", content: question },
      { role: "assistant", content: "", toolEvents: [] },
    ]);
    const patchLast = (patch: Partial<RagMessage>) =>
      setMessages((prev) => {
        const next = [...prev];
        next[next.length - 1] = { ...next[next.length - 1], ...patch };
        return next;
      });
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    try {
      /* 检索：向量优先，失败降级关键词并明示 */
      let hits: RagHit[] = [];
      let note: string | undefined;
      if (vectorMode) {
        try {
          hits = await vectorSearch(cfg, question, target, pagesById, 6);
        } catch (e) {
          note = `向量检索失败（${humanizeError(e)}），本次已降级为关键词检索。`;
          hits = await keywordSearch(props.storage, question, pagesById, 6);
        }
      } else {
        hits = await keywordSearch(props.storage, question, pagesById, 6);
      }
      /* 同页多块只留最相关一块作引用，上下文保留全部块 */
      const citations: RagHit[] = [];
      for (const h of hits) {
        if (!citations.some((c) => c.pageId === h.pageId)) citations.push(h);
      }
      patchLast({ citations, note });
      const context = hits.length
        ? hits
            .map(
              (h, i) =>
                `[${citations.findIndex((c) => c.pageId === h.pageId) + 1}] 《${h.title}》\n${h.chunkText.replace(/^《[^》]*》\n?/, "")}`,
            )
            .join("\n\n")
        : "（无引用片段）";
      const chatMessages: ChatMessage[] = [
        { role: "system", content: SYSTEM_PROMPT },
        ...history,
        {
          role: "user",
          content: `引用片段：\n${context}\n\n问题：${question}`,
        },
      ];

      /* 外部工具：开关开且有已启用 Server 时收集工具走 function calling */
      let usedTools = false;
      if (toolsOn && enabledServers.length > 0) {
        const { tools, errors } = await collectMcpTools(servers);
        if (errors.length) {
          patchLast({
            note: [note, ...errors].filter(Boolean).join(" "),
          });
        }
        if (tools.length > 0) {
          usedTools = true;
          const { defs, byFunctionName } = toToolDefs(tools);
          toolMapRef.current = byFunctionName;
          const text = await chatWithTools(
            cfg,
            chatMessages,
            defs,
            execute,
            {
              feature: "qa",
              signal: ctrl.signal,
              onToolEvent: (ev) =>
                setMessages((prev) => {
                  const next = [...prev];
                  const last = next[next.length - 1];
                  next[next.length - 1] = {
                    ...last,
                    toolEvents: [...(last.toolEvents ?? []), ev],
                  };
                  return next;
                }),
            },
          );
          patchLast({ content: text });
        }
      }
      if (!usedTools) {
        await streamChat(
          cfg,
          chatMessages,
          (_delta, full) => patchLast({ content: full }),
          ctrl.signal,
          "qa",
        );
      }
    } catch (e) {
      if ((e as Error)?.name === "AbortError" || ctrl.signal.aborted) {
        patchLast({ note: "已停止生成。" });
      } else {
        patchLast({
          content: humanizeError(e, "生成失败，请稍后再试"),
          error: true,
        });
      }
    } finally {
      setBusy(false);
      abortRef.current = null;
      void refreshStatus();
    }
  };

  const stop = () => {
    decide(false);
    abortRef.current?.abort();
  };

  return (
    <div className="rag-panel" data-testid="rag-panel" role="dialog" aria-label="AI 问答">
      <div className="rag-head">
        <span className="rag-title">
          <Sparkles size={16} strokeWidth={2} /> AI 问答
        </span>
        <span
          className={"rag-mode-badge" + (vectorMode ? " vector" : " keyword")}
          data-testid="rag-mode"
          title={
            vectorMode
              ? `语义向量检索（嵌入模型 ${embedEndpoint?.model}，接口 ${embedEndpoint?.host}）`
              : "未配置嵌入模型，使用全文关键词检索；在设置 AI 页填嵌入模型可开启语义检索"
          }
        >
          {vectorMode ? "向量检索" : "关键词检索 · 降级"}
        </span>
        <button
          type="button"
          className="icon-btn"
          aria-label="关闭 AI 问答"
          onClick={props.onClose}
        >
          <X size={16} />
        </button>
      </div>

      <div className="rag-index-row" data-testid="rag-index-status">
        <span className="rag-index-text">
          {status
            ? `已索引 ${status.pages} 页 · ${status.chunks} 块（${status.where === "linked" ? "服务端向量库" : "本机向量库"}${status.model ? ` · ${status.model}` : ""}）`
            : "索引状态读取中…"}
        </span>
        <button
          type="button"
          className="ghost-btn small"
          data-testid="rag-rebuild"
          disabled={!vectorMode || !!rebuilding}
          title={
            vectorMode
              ? "扫描全部页面，只重嵌内容变化的页"
              : "配置嵌入模型后可建向量索引"
          }
          onClick={() => void runRebuild()}
        >
          {rebuilding ? (
            <LoaderCircle size={13} className="ai-spin" />
          ) : (
            <RefreshCw size={13} />
          )}
          {rebuilding ? "索引中…" : "重建索引"}
        </button>
      </div>
      {rebuilding && (
        <div className="rag-progress" data-testid="rag-progress">
          <div
            className="rag-progress-bar"
            style={{
              width: rebuilding.total
                ? `${Math.round((rebuilding.done / rebuilding.total) * 100)}%`
                : "0%",
            }}
          />
          <span>
            {rebuilding.done}/{rebuilding.total}
            {rebuilding.title ? ` · ${rebuilding.title}` : ""}
          </span>
        </div>
      )}
      {vectorMode && status && status.pages === 0 && !rebuilding && (
        <p className="rag-hint">
          还没有向量索引，点「重建索引」把页面文本发往你配置的嵌入接口
          {embedEndpoint ? `（${embedEndpoint.host}）` : ""}生成向量
          {props.api ? "，向量与块文本存你的服务端" : "，向量只存本机"}；
          之后保存页面会自动增量更新。
        </p>
      )}
      {!vectorMode && aiReady && (
        <p className="rag-hint">
          当前用关键词检索找引用。在
          <button
            type="button"
            className="text-btn"
            onClick={() => props.onOpenSettings("ai")}
          >
            设置 · AI
          </button>
          填嵌入模型可开启语义向量检索，问法不用和原文用词一致。
        </p>
      )}

      {enabledServers.length > 0 && (
        <div className="rag-tools-row">
          <span className="rag-tools-label">
            <Plug size={13} /> 外部工具（{enabledServers.length} 个 MCP Server）
          </span>
          <span className="rag-tools-confirm">
            {cfg.toolConfirm === "always" ? "总是允许" : "调用前询问"}
          </span>
          <button
            type="button"
            className={"switch" + (toolsOn ? " on" : "")}
            role="switch"
            aria-checked={toolsOn}
            aria-label="启用外部工具"
            data-testid="rag-tools-switch"
            onClick={() => setToolsOn((v) => !v)}
          >
            <span />
          </button>
        </div>
      )}

      <div className="rag-scroll" ref={scrollRef}>
        {!aiReady && (
          <div className="rag-setup" data-testid="rag-setup">
            <p>
              还没有配置 AI 接口。填上你自己的 API Key（OpenAI 兼容）或连本地
              Ollama，就能对整个知识库提问，回答带引用出处。
            </p>
            <p className="rag-hint">
              Key 只存在这台设备。{aiTransportDescription(cfg)}
            </p>
            <button
              type="button"
              className="primary-btn small"
              data-testid="rag-goto-settings"
              onClick={() => props.onOpenSettings("ai")}
            >
              <Settings2 size={14} /> 去设置
            </button>
          </div>
        )}
        {aiReady && messages.length === 0 && (
          <div className="rag-empty">
            <Sparkles size={22} strokeWidth={1.6} />
            <p>问问你的知识库</p>
            <span>
              回答只依据检索到的页面片段，并附引用来源，点开跳原文。
              {vectorMode
                ? "保存页面后索引自动增量更新。"
                : "当前为关键词检索降级模式。"}
            </span>
          </div>
        )}
        {messages.map((m, i) => (
          <div key={i} className={`rag-msg ${m.role}`}>
            {m.role === "assistant" && m.toolEvents && m.toolEvents.length > 0 && (
              <div className="rag-tool-events">
                {m.toolEvents
                  .filter((ev) => ev.status !== "calling")
                  .map((ev, j) => (
                    <span key={j} className={`rag-tool-event ${ev.status}`}>
                      <Plug size={12} />
                      {ev.status === "done" && `已调用 ${ev.name.replace(/^mcp\d+_/, "")}`}
                      {ev.status === "denied" && `已拒绝调用 ${ev.name.replace(/^mcp\d+_/, "")}`}
                      {ev.status === "error" && `调用 ${ev.name.replace(/^mcp\d+_/, "")} 失败`}
                    </span>
                  ))}
              </div>
            )}
            <div
              className={"rag-msg-body" + (m.error ? " error" : "")}
              data-testid={m.role === "assistant" ? "rag-answer" : undefined}
            >
              {m.error && <CircleAlert size={15} />}
              <span>
                {m.content ||
                  (busy && i === messages.length - 1 ? (
                    <span className="ai-result-waiting">
                      <LoaderCircle size={14} className="ai-spin" /> 正在检索并生成…
                    </span>
                  ) : (
                    ""
                  ))}
              </span>
            </div>
            {m.note && <p className="rag-note">{m.note}</p>}
            {m.citations && m.citations.length > 0 && (
              <div className="rag-citations" data-testid="rag-citations">
                <span className="rag-citations-label">引用来源</span>
                {m.citations.map((c, j) => (
                  <button
                    key={c.pageId}
                    type="button"
                    className="rag-citation"
                    data-testid="rag-citation"
                    onClick={() => props.onOpenPage(c.pageId)}
                    title="打开原文页面"
                  >
                    <span className="rag-citation-head">
                      <span className="rag-citation-num">[{j + 1}]</span>
                      <span className="rag-citation-icon">
                        {c.icon ?? <FileText size={14} strokeWidth={1.8} />}
                      </span>
                      <span className="rag-citation-title">{c.title}</span>
                    </span>
                    <span className="rag-citation-snippet">
                      {citationSnippet(c)}
                    </span>
                  </button>
                ))}
              </div>
            )}
          </div>
        ))}
        {pending && <ToolConfirmCard pending={pending} onDecide={decide} />}
      </div>

      <div className="rag-input-row">
        <textarea
          ref={inputRef}
          className="rag-input"
          data-testid="rag-input"
          rows={2}
          placeholder={
            aiReady ? "向知识库提问，回车发送…" : "先配置 AI 接口才能提问"
          }
          value={input}
          disabled={!aiReady}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            if (
              e.key === "Enter" &&
              !e.shiftKey &&
              !e.nativeEvent.isComposing
            ) {
              e.preventDefault();
              void ask();
            }
          }}
        />
        {busy ? (
          <button
            type="button"
            className="ghost-btn small rag-send"
            data-testid="rag-stop"
            onClick={stop}
          >
            <Square size={13} /> 停止
          </button>
        ) : (
          <button
            type="button"
            className="primary-btn small rag-send"
            data-testid="rag-send"
            disabled={!aiReady || !input.trim()}
            onClick={() => void ask()}
          >
            <SendHorizontal size={14} /> 提问
          </button>
        )}
      </div>
      <p className="rag-privacy">
        问题与引用片段发往 {aiReady ? endpoint.host : "你配置的接口"}；
        {vectorMode
          ? `索引时页面文本发往嵌入接口 ${embedEndpoint?.host ?? ""}${props.api ? "，向量与块文本存你的服务端" : "，向量只存本机"}。`
          : "未配置嵌入模型，不生成向量。"}
      </p>
    </div>
  );
}
