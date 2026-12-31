/**
 * 剪藏 + 快速记录（P2b 二期）。
 * - ClipDialog：粘贴 URL 剪藏（服务端抓取提取；单机无服务端如实引导连接，
 *   浏览器直抓受 CORS 限制，不做假功能）。bookmarklet 以 ?clip=<url> 打开
 *   本应用，联机时自动开剪。
 * - QuickNoteDialog：单输入框回车即存入「收件箱」，存完清空可连记。
 * - bookmarkletCode：设置页生成书签栏小书签代码（服务端地址可自填）。
 */
import { humanizeError } from "../errors";
import { useEffect, useRef, useState } from "react";
import { Bookmark, Cloud, Inbox, LoaderCircle, PenLine, X } from "lucide-react";

/** 书签栏小书签：点击把当前页 URL 发到用户服务端剪藏入口（?clip=）。 */
export function bookmarkletCode(serverUrl: string): string {
  const base = serverUrl.trim().replace(/\/+$/, "");
  return (
    "javascript:void(window.open(" +
    JSON.stringify(base + "/?clip=") +
    "+encodeURIComponent(location.href),'_blank'))"
  );
}

export function clipSnapshotDefault(): boolean {
  return localStorage.getItem("xx-clip-snapshot") !== "0";
}

export function ClipDialog(props: {
  /** 是否已连接服务端（剪藏抓取在服务端做）。 */
  linked: boolean;
  initialUrl?: string;
  /** bookmarklet 打开时自动开剪。 */
  autoStart?: boolean;
  onClip: (url: string, snapshot: boolean) => Promise<void>;
  onConnect: () => void;
  onClose: () => void;
}) {
  const [url, setUrl] = useState(props.initialUrl ?? "");
  const [snapshot, setSnapshot] = useState(clipSnapshotDefault);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const startedRef = useRef(false);

  const submit = async (target?: string) => {
    const value = (target ?? url).trim();
    if (!value || busy) return;
    if (!/^https?:\/\//i.test(value)) {
      setError("粘贴完整的 http(s) 链接试试");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await props.onClip(value, snapshot);
      props.onClose();
    } catch (e) {
      setError(humanizeError(e, "剪藏失败，稍后再试"));
      setBusy(false);
    }
  };

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
    if (props.autoStart && props.linked && props.initialUrl && !startedRef.current) {
      startedRef.current = true;
      void submit(props.initialUrl);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <div className="modal-backdrop" onClick={busy ? undefined : props.onClose}>
      <div
        className="modal clip-modal"
        role="dialog"
        aria-label="剪藏网页"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="share-head">
          <span>
            <Bookmark size={16} strokeWidth={1.9} /> 剪藏网页
          </span>
          <button className="icon-btn" aria-label="关闭" onClick={props.onClose}>
            <X size={16} />
          </button>
        </div>
        {props.linked ? (
          <>
            <p className="share-hint">
              粘贴文章链接，正文、图片会提取成一页存进知识库；
              公众号文章链接也可以（微信里复制链接粘过来）。
            </p>
            <input
              ref={inputRef}
              className="clip-url-input"
              aria-label="剪藏链接"
              placeholder="https://…"
              value={url}
              disabled={busy}
              onChange={(e) => setUrl(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.nativeEvent.isComposing) void submit();
                if (e.key === "Escape") props.onClose();
              }}
            />
            <label className="clip-snapshot-row">
              <span>
                保存原文快照
                <small>原文失效后仍可查看（清洗脚本后存附件）</small>
              </span>
              <button
                type="button"
                className={"switch" + (snapshot ? " on" : "")}
                role="switch"
                aria-checked={snapshot}
                aria-label="保存原文快照"
                disabled={busy}
                onClick={() => setSnapshot((v) => !v)}
              >
                <span />
              </button>
            </label>
            {error && (
              <p className="clip-error" role="alert">
                {error}
              </p>
            )}
            <div className="modal-actions">
              <button className="ghost-btn" disabled={busy} onClick={props.onClose}>
                取消
              </button>
              <button
                className="primary-btn"
                disabled={busy || !url.trim()}
                onClick={() => void submit()}
              >
                {busy ? (
                  <>
                    <LoaderCircle size={15} className="clip-spin" /> 正在抓取提取…
                  </>
                ) : (
                  "剪藏"
                )}
              </button>
            </div>
          </>
        ) : (
          <>
            <p className="share-hint">
              剪藏需要服务端抓取网页正文：浏览器直接抓会被跨域（CORS）拦下，
              所以单机模式下这一步做不了。连接或绑定你自己的服务端后，
              这里就能粘贴链接剪藏，书签栏小书签和微信链接也走同一条路。
            </p>
            {url && (
              <input
                className="clip-url-input"
                aria-label="剪藏链接"
                readOnly
                value={url}
              />
            )}
            <div className="modal-actions">
              <button className="ghost-btn" onClick={props.onClose}>
                先不剪
              </button>
              <button
                className="primary-btn"
                onClick={() => {
                  props.onClose();
                  props.onConnect();
                }}
              >
                <Cloud size={15} /> 连接服务端
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

export function QuickNoteDialog(props: {
  onSave: (text: string) => Promise<void>;
  /** 追加到今日日记（P3a）；不传则只有收件箱目标。 */
  onSaveToDiary?: (text: string) => Promise<void>;
  onOpenInbox: () => void;
  onClose: () => void;
}) {
  const [target, setTarget] = useState<"inbox" | "diary">("inbox");
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [savedCount, setSavedCount] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  const submit = async () => {
    const value = text.trim();
    if (!value || busy) return;
    setBusy(true);
    setError(null);
    try {
      if (target === "diary" && props.onSaveToDiary) {
        await props.onSaveToDiary(value);
      } else {
        await props.onSave(value);
      }
      setText("");
      setSavedCount((v) => v + 1);
      inputRef.current?.focus();
    } catch (e) {
      setError(humanizeError(e, "保存失败，稍后再试"));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="modal-backdrop" onClick={props.onClose}>
      <div
        className="modal quick-modal"
        role="dialog"
        aria-label="快速记录"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="share-head">
          <span>
            <PenLine size={16} strokeWidth={1.9} /> 快速记录
          </span>
          <button className="icon-btn" aria-label="关闭" onClick={props.onClose}>
            <X size={16} />
          </button>
        </div>
        <input
          ref={inputRef}
          className="clip-url-input"
          aria-label="速记内容"
          placeholder={target === "diary" ? "写一句，追加到今日日记…" : "想到什么写什么，回车存入收件箱…"}
          value={text}
          disabled={busy}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.nativeEvent.isComposing) void submit();
            if (e.key === "Escape") props.onClose();
          }}
        />
        {error && (
          <p className="clip-error" role="alert">
            {error}
          </p>
        )}
        <div className="quick-foot">
          <span className="quick-hint">
            {savedCount > 0
              ? `已存 ${savedCount} 条到${target === "diary" ? "今日日记" : "收件箱"}，可继续写`
              : "回车即存，不用想标题和分类"}
          </span>
          {props.onSaveToDiary && (
            <span className="quick-target" role="group" aria-label="速记去向">
              <button
                type="button"
                className={"quick-target-btn" + (target === "inbox" ? " on" : "")}
                aria-pressed={target === "inbox"}
                onClick={() => setTarget("inbox")}
              >
                收件箱
              </button>
              <button
                type="button"
                className={"quick-target-btn" + (target === "diary" ? " on" : "")}
                aria-pressed={target === "diary"}
                onClick={() => setTarget("diary")}
              >
                今日日记
              </button>
            </span>
          )}
          <span className="quick-actions">
            <button
              className="ghost-btn small"
              onClick={() => {
                props.onClose();
                props.onOpenInbox();
              }}
            >
              <Inbox size={14} /> 打开收件箱
            </button>
            <button
              className="primary-btn small"
              disabled={busy || !text.trim()}
              onClick={() => void submit()}
            >
              {target === "diary" ? "追加到日记" : "存入收件箱"}
            </button>
          </span>
        </div>
      </div>
    </div>
  );
}
