// 编辑器 AI 写作辅助（阶段 A）：选中文本浮动工具栏「AI」菜单 +
// 流式预览面板（生成中可中断，结果预览后替换/插入/放弃，放弃不落文）。
// 首次使用先弹隐私说明；未配置时引导去设置页，不报错装死。
import { humanizeError } from "../errors";
import { createPortal } from "react-dom";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  ArrowRight,
  Check,
  ChevronDown,
  CircleAlert,
  Expand,
  Languages,
  Heading1,
  ListChecks,
  MessagesSquare,
  ScrollText,
  LoaderCircle,
  Replace,
  Settings2,
  ShieldCheck,
  Shrink,
  Sparkles,
  Square,
  WandSparkles,
  X,
} from "lucide-react";
import {
  isAiConfigured,
  resolveAiEndpoint,
  saveAiConfig,
  type AiConfig,
} from "../ai/config";
import {
  AI_TONES,
  aiTransportDescription,
  buildActionMessages,
  buildInstructionMessages,
  chatWithTools,
  streamChat,
  type AiActionId,
  type AiTone,
  type AiMessage,
  type ToolEvent,
} from "../ai/client";
import {
  collectMcpTools,
  toToolDefs,
  useMcpServers,
  type McpTool,
} from "../ai/mcpClient";
import { ToolConfirmCard, useToolExecutor } from "./ToolConfirm";

export interface AiAnchor {
  left: number;
  top: number;
  bottom: number;
}

export type AiSession =
  | {
      kind: "selection";
      action: AiActionId;
      text: string;
      from: number;
      to: number;
      anchor: AiAnchor;
    }
  | {
      kind: "slash";
      from: number;
      to: number;
      contextText: string;
      anchor: AiAnchor;
    }
  | { kind: "setup"; anchor: AiAnchor };

export const AI_ACTIONS: {
  id: AiActionId;
  label: string;
  desc: string;
  icon: ReactNode;
}[] = [
  { id: "polish", label: "润色", desc: "让表达更通顺自然", icon: <WandSparkles size={15} strokeWidth={1.8} /> },
  { id: "expand", label: "扩写", desc: "补充细节，展开论述", icon: <Expand size={15} strokeWidth={1.8} /> },
  { id: "shorten", label: "缩写", desc: "精简篇幅，保留要点", icon: <Shrink size={15} strokeWidth={1.8} /> },
  { id: "translate", label: "翻译", desc: "中英互译", icon: <Languages size={15} strokeWidth={1.8} /> },
  { id: "continue", label: "续写", desc: "顺着语气往下写", icon: <ArrowRight size={15} strokeWidth={1.8} /> },
  { id: "summarize", label: "总结", desc: "提炼核心要点", icon: <ListChecks size={15} strokeWidth={1.8} /> },
  { id: "tone", label: "改语气", desc: "正式 / 口语化 / 亲切…", icon: <MessagesSquare size={15} strokeWidth={1.8} /> },
  { id: "title", label: "生成标题", desc: "为选中内容拟标题", icon: <Heading1 size={15} strokeWidth={1.8} /> },
  { id: "summary", label: "生成摘要", desc: "2–3 句概括核心", icon: <ScrollText size={15} strokeWidth={1.8} /> },
];

const actionLabel = (id: AiActionId) =>
  AI_ACTIONS.find((a) => a.id === id)?.label ?? "AI";

/** 浮动工具栏里的「AI」按钮 + 动作菜单（选中文本时出现）。 */
export function AiToolbarButton(props: {
  cfg: AiConfig;
  onPick: (action: AiActionId) => void;
  onNeedSetup: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [menuPos, setMenuPos] = useState<{ left: number; top: number }>({
    left: 0,
    top: 0,
  });
  const wrapRef = useRef<HTMLSpanElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const configured = isAiConfigured(props.cfg);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node;
      if (!wrapRef.current?.contains(t) && !menuRef.current?.contains(t)) {
        setOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  return (
    <span className="ai-toolbar-wrap" ref={wrapRef}>
      <button
        type="button"
        className={"ai-toolbar-btn" + (open ? " open" : "")}
        data-testid="ai-toolbar-btn"
        title={configured ? "AI 写作辅助" : "AI 写作辅助（尚未配置）"}
        onMouseDown={(e) => e.preventDefault()}
        onClick={(e) => {
          if (!configured) {
            props.onNeedSetup();
            return;
          }
          /* 菜单走 Portal 固定定位：工具栏容器 overflow 会裁掉绝对定位子菜单 */
          const r = (e.currentTarget as HTMLButtonElement).getBoundingClientRect();
          const menuW = Math.min(248, window.innerWidth - 24);
          const left = Math.max(
            12,
            Math.min(r.left, window.innerWidth - menuW - 12),
          );
          const top =
            r.bottom + 8 + 460 > window.innerHeight && r.top > 470
              ? r.top - 468
              : r.bottom + 8;
          setMenuPos({ left, top });
          setOpen((v) => !v);
        }}
      >
        <Sparkles size={14} strokeWidth={2} />
        AI
        <ChevronDown size={12} strokeWidth={2} className="ai-toolbar-chev" />
      </button>
      {open &&
        createPortal(
          <div
            className="ai-menu"
            data-testid="ai-menu"
            role="menu"
            ref={menuRef}
            style={{ left: menuPos.left, top: menuPos.top }}
          >
          {AI_ACTIONS.map((a) => (
            <button
              key={a.id}
              type="button"
              role="menuitem"
              className="ai-menu-item"
              data-testid={`ai-action-${a.id}`}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                setOpen(false);
                props.onPick(a.id);
              }}
            >
              <span className="ai-menu-icon">{a.icon}</span>
              <span className="ai-menu-text">
                <span className="ai-menu-label">{a.label}</span>
                <span className="ai-menu-desc">{a.desc}</span>
              </span>
            </button>
          ))}
            <div className="ai-menu-foot">
              内容将发往 {resolveAiEndpoint(props.cfg).host}
            </div>
          </div>,
          document.body,
        )}
    </span>
  );
}

type Phase = "setup" | "consent" | "prompt" | "tone" | "streaming" | "done" | "error";

/** AI 预览面板：锚定选区/光标浮出，移动端变底部弹层（CSS 媒体查询）。 */
export function AiAssistPanel(props: {
  session: AiSession;
  cfg: AiConfig;
  onClose: () => void;
  onOpenSettings: () => void;
  /** 落文：replace=替换选区，insert=插入到选区下方/光标处。 */
  onApply: (result: string, mode: "replace" | "insert") => void;
}) {
  const { session, cfg } = props;
  const endpoint = resolveAiEndpoint(cfg, "writing");
  const [phase, setPhase] = useState<Phase>(() => {
    if (session.kind === "setup" || !isAiConfigured(cfg)) return "setup";
    if (!cfg.privacyAcked) return "consent";
    if (session.kind === "slash") return "prompt";
    return session.action === "tone" ? "tone" : "streaming";
  });
  const [instruction, setInstruction] = useState("");
  const [tone, setTone] = useState<AiTone>("正式");
  const [result, setResult] = useState("");
  const [error, setError] = useState("");
  const abortRef = useRef<AbortController | null>(null);
  const servers = useMcpServers();
  const toolMapRef = useRef<Map<string, McpTool>>(new Map());
  const { execute, pending, decide } = useToolExecutor(cfg, servers, toolMapRef);
  const [toolEvents, setToolEvents] = useState<ToolEvent[]>([]);
  const startedRef = useRef(false);
  const resultRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  const messagesFor = useCallback((): AiMessage[] => {
    if (session.kind === "selection") {
      return buildActionMessages(session.action, session.text, { tone });
    }
    return buildInstructionMessages(
      instruction,
      session.kind === "slash" ? session.contextText : "",
    );
  }, [session, instruction, tone]);

  const run = useCallback(() => {
    abortRef.current?.abort();
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    setResult("");
    setError("");
    setToolEvents([]);
    setPhase("streaming");
    const generate = async (): Promise<string> => {
      /* 斜杠指令生成可带外部 MCP 工具（已启用 Server 时）；选中类动作保持纯文本流式 */
      if (session.kind === "slash" && servers.some((s) => s.enabled)) {
        const { tools } = await collectMcpTools(servers);
        if (tools.length > 0) {
          const { defs, byFunctionName } = toToolDefs(tools);
          toolMapRef.current = byFunctionName;
          return chatWithTools(cfg, messagesFor(), defs, execute, {
            feature: "writing",
            signal: ctrl.signal,
            onToolEvent: (ev) =>
              setToolEvents((prev) => [...prev, ev]),
          });
        }
      }
      return streamChat(
        cfg,
        messagesFor(),
        (_delta, full) => setResult(full),
        ctrl.signal,
        "writing",
      );
    };
    void generate()
      .then((full) => {
        if (ctrl.signal.aborted) return;
        setResult(full);
        setPhase("done");
      })
      .catch((e: Error) => {
        if (e?.name === "AbortError" || ctrl.signal.aborted) return;
        setError(humanizeError(e, "生成失败，请稍后再试"));
        setPhase("error");
      });
  }, [cfg, messagesFor, session.kind, servers, execute]);

  /* 选中类动作挂载即生成（同意隐私后由 consent 分支触发） */
  useEffect(() => {
    if (phase === "streaming" && !startedRef.current) {
      startedRef.current = true;
      run();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase]);

  useEffect(() => {
    if (phase === "prompt") inputRef.current?.focus();
  }, [phase]);

  /* 流式呈现时结果区跟随滚动到底 */
  useEffect(() => {
    const el = resultRef.current;
    if (el && phase === "streaming") el.scrollTop = el.scrollHeight;
  }, [result, phase]);

  const close = useCallback(() => {
    abortRef.current?.abort();
    props.onClose();
  }, [props]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") close();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [close]);

  useEffect(() => () => abortRef.current?.abort(), []);

  const acceptPrivacy = () => {
    saveAiConfig({ ...cfg, privacyAcked: true });
    if (session.kind === "slash") {
      setPhase("prompt");
    } else if (session.kind === "selection" && session.action === "tone") {
      setPhase("tone");
    } else {
      startedRef.current = false;
      setPhase("streaming");
    }
  };

  const stop = () => {
    decide(false);
    abortRef.current?.abort();
    /* 已生成的部分保留预览，可用可弃 */
    setPhase(result.trim() ? "done" : "error");
    if (!result.trim()) setError("已停止生成。");
  };

  const apply = (mode: "replace" | "insert") => {
    if (!result.trim()) return;
    props.onApply(result.trim(), mode);
    props.onClose();
  };

  const title =
    session.kind === "selection"
      ? `AI ${actionLabel(session.action)}`
      : session.kind === "slash"
        ? "AI 写作"
        : "AI 写作辅助";

  /* 锚定定位：优先选区下方，空间不足翻到上方；左右夹在视口内 */
  const panelW = Math.min(560, window.innerWidth - 24);
  const left = Math.max(
    12,
    Math.min(session.anchor.left, window.innerWidth - panelW - 12),
  );
  const below = session.anchor.bottom + 10;
  const flipUp = below + 340 > window.innerHeight && session.anchor.top > 360;
  const style = flipUp
    ? { left, bottom: window.innerHeight - session.anchor.top + 10, width: panelW }
    : { left, top: below, width: panelW };

  const insertFirst =
    session.kind === "slash" ||
    (session.kind === "selection" &&
      (session.action === "continue" ||
        session.action === "summarize" ||
        session.action === "title" ||
        session.action === "summary"));

  return (
    <div
      className="ai-panel"
      data-testid="ai-panel"
      style={style}
      role="dialog"
      aria-label={title}
      onMouseDown={(e) => e.stopPropagation()}
    >
      <div className="ai-panel-head">
        <span className="ai-panel-title">
          <Sparkles size={15} strokeWidth={2} />
          {title}
        </span>
        {phase !== "setup" && (
          <span className="ai-panel-model" title={endpoint.url}>
            {endpoint.model} · {endpoint.host}
          </span>
        )}
        <button
          type="button"
          className="icon-btn"
          aria-label="关闭"
          onClick={close}
        >
          <X size={15} />
        </button>
      </div>

      {phase === "setup" && (
        <div className="ai-panel-body">
          <p className="ai-panel-text">
            还没有配置 AI 接口。填上你自己的 API Key（OpenAI 兼容，
            通吃 DeepSeek / 通义 / Kimi 等），或连本地 Ollama，
            就能在这里润色、扩写、翻译、续写。
          </p>
          <p className="ai-panel-text ai-panel-muted">
            Key 只存在这台设备。{aiTransportDescription(props.cfg)}
          </p>
          <div className="ai-panel-actions">
            <button type="button" className="ghost-btn small" onClick={close}>
              以后再说
            </button>
            <button
              type="button"
              className="primary-btn small"
              data-testid="ai-goto-settings"
              onClick={() => {
                props.onClose();
                props.onOpenSettings();
              }}
            >
              <Settings2 size={14} /> 去设置
            </button>
          </div>
        </div>
      )}

      {phase === "consent" && (
        <div className="ai-panel-body">
          <p className="ai-panel-text ai-consent-text">
            <ShieldCheck size={16} strokeWidth={1.8} />
            <span>
              使用 AI 时，你选中的内容（或输入的指令）将发往
              你配置的接口地址 <strong>{endpoint.host}</strong>。
              {aiTransportDescription(props.cfg)}
              API Key 只存在本机。
            </span>
          </p>
          <p className="ai-panel-text ai-panel-muted">
            确认后不再提醒；随时可在设置里关闭 AI，入口会全部隐藏。
          </p>
          <div className="ai-panel-actions">
            <button type="button" className="ghost-btn small" onClick={close}>
              取消
            </button>
            <button
              type="button"
              className="primary-btn small"
              data-testid="ai-consent-accept"
              onClick={acceptPrivacy}
            >
              <Check size={14} /> 同意并继续
            </button>
          </div>
        </div>
      )}

      {phase === "tone" && session.kind === "selection" && (
        <div className="ai-panel-body">
          <p className="ai-panel-text">改成什么语气？原意不变，只换表达方式。</p>
          <div className="ai-tone-row" data-testid="ai-tone-row">
            {AI_TONES.map((t) => (
              <button
                key={t}
                type="button"
                className={"ai-preset-chip" + (tone === t ? " active" : "")}
                data-testid={`ai-tone-${t}`}
                onClick={() => setTone(t)}
              >
                {t}
              </button>
            ))}
          </div>
          <div className="ai-original">
            <span className="ai-original-label">原文</span>
            <span className="ai-original-text">{session.text}</span>
          </div>
          <div className="ai-panel-actions">
            <button type="button" className="ghost-btn small" onClick={close}>
              取消
            </button>
            <button
              type="button"
              className="primary-btn small"
              data-testid="ai-tone-generate"
              onClick={run}
            >
              <Sparkles size={14} /> 改成{tone}语气
            </button>
          </div>
        </div>
      )}

      {phase === "prompt" && (
        <div className="ai-panel-body">
          <textarea
            ref={inputRef}
            className="ai-prompt-input"
            data-testid="ai-prompt-input"
            rows={3}
            placeholder="告诉 AI 写什么，例如：写一段新产品发布的介绍，语气克制一点…"
            value={instruction}
            onChange={(e) => setInstruction(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                if (instruction.trim()) run();
              }
            }}
          />
          <div className="ai-panel-actions">
            <span className="ai-panel-hint">回车生成，Shift+回车换行</span>
            <button type="button" className="ghost-btn small" onClick={close}>
              取消
            </button>
            <button
              type="button"
              className="primary-btn small"
              data-testid="ai-generate"
              disabled={!instruction.trim()}
              onClick={run}
            >
              <Sparkles size={14} /> 生成
            </button>
          </div>
        </div>
      )}

      {(phase === "streaming" || phase === "done") && (
        <div className="ai-panel-body">
          {session.kind === "selection" && (
            <div className="ai-original">
              <span className="ai-original-label">原文</span>
              <span className="ai-original-text">{session.text}</span>
            </div>
          )}
          {toolEvents.filter((ev) => ev.status !== "calling").length > 0 && (
            <div className="rag-tool-events">
              {toolEvents
                .filter((ev) => ev.status !== "calling")
                .map((ev, j) => (
                  <span key={j} className={`rag-tool-event ${ev.status}`}>
                    {ev.status === "done" &&
                      `已调用外部工具 ${ev.name.replace(/^mcp\d+_/, "")}`}
                    {ev.status === "denied" &&
                      `已拒绝调用 ${ev.name.replace(/^mcp\d+_/, "")}`}
                    {ev.status === "error" &&
                      `调用 ${ev.name.replace(/^mcp\d+_/, "")} 失败`}
                  </span>
                ))}
            </div>
          )}
          {pending && <ToolConfirmCard pending={pending} onDecide={decide} />}
          <div
            className="ai-result"
            data-testid="ai-result"
            ref={resultRef}
            aria-live="polite"
          >
            {result}
            {phase === "streaming" && <span className="ai-caret" aria-hidden />}
            {phase === "streaming" && !result && (
              <span className="ai-result-waiting">
                <LoaderCircle size={14} className="ai-spin" /> 正在生成…
              </span>
            )}
          </div>
          <div className="ai-panel-actions">
            {phase === "streaming" ? (
              <>
                <span className="ai-panel-hint">
                  已生成 {result.length} 字
                </span>
                <button
                  type="button"
                  className="ghost-btn small"
                  data-testid="ai-stop"
                  onClick={stop}
                >
                  <Square size={13} /> 停止生成
                </button>
              </>
            ) : (
              <>
                {session.kind === "slash" && (
                  <button
                    type="button"
                    className="ghost-btn small"
                    onClick={() => setPhase("prompt")}
                  >
                    改指令
                  </button>
                )}
                <button
                  type="button"
                  className="ghost-btn small"
                  data-testid="ai-regenerate"
                  onClick={run}
                >
                  重新生成
                </button>
                <span className="ai-actions-spacer" />
                <button
                  type="button"
                  className="ghost-btn small"
                  data-testid="ai-discard"
                  onClick={close}
                >
                  放弃
                </button>
                {session.kind === "selection" && (
                  <button
                    type="button"
                    className={(insertFirst ? "primary-btn" : "ghost-btn") + " small"}
                    data-testid="ai-insert"
                    onClick={() => apply("insert")}
                  >
                    插入到下方
                  </button>
                )}
                <button
                  type="button"
                  className={(insertFirst && session.kind === "selection" ? "ghost-btn" : "primary-btn") + " small"}
                  data-testid={session.kind === "selection" ? "ai-replace" : "ai-insert"}
                  onClick={() => apply(session.kind === "selection" ? "replace" : "insert")}
                >
                  {session.kind === "selection" ? (
                    <>
                      <Replace size={14} /> 替换原文
                    </>
                  ) : (
                    <>
                      <Check size={14} /> 插入
                    </>
                  )}
                </button>
              </>
            )}
          </div>
        </div>
      )}

      {phase === "error" && (
        <div className="ai-panel-body">
          <p className="ai-error" data-testid="ai-error">
            <CircleAlert size={16} strokeWidth={1.8} />
            <span>{error}</span>
          </p>
          {result.trim() && (
            <div className="ai-result ai-result-partial">{result}</div>
          )}
          <div className="ai-panel-actions">
            <button type="button" className="ghost-btn small" onClick={close}>
              放弃
            </button>
            <button
              type="button"
              className="ghost-btn small"
              onClick={() => {
                props.onClose();
                props.onOpenSettings();
              }}
            >
              <Settings2 size={14} /> 检查设置
            </button>
            <button
              type="button"
              className="primary-btn small"
              data-testid="ai-retry"
              onClick={() => {
                if (session.kind === "slash" && !instruction.trim()) {
                  setPhase("prompt");
                } else {
                  run();
                }
              }}
            >
              重试
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
