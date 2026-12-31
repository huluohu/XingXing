// 评论面板（P2b）：页面/块评论线程、回复、解决/重开、@成员补全。
// Notion/wolai 式右侧面板：头像首字母哈希色、相对时间、已解决折叠。
import { useEffect, useRef, useState } from "react";
import { Check, ChevronDown, ChevronRight, MessageSquare, RotateCcw, Trash2, X } from "lucide-react";
import type { Comment, CommentThread } from "@xingxing/core";
import { userColor } from "../sync/userColor";

export interface CommentMember {
  userId: string;
  name: string;
  email: string;
  role: string;
}

export interface PendingBlockComment {
  blockId: string;
  quote: string;
}

export function relativeTime(ts: number): string {
  const diff = Date.now() - ts;
  if (diff < 60_000) return "刚刚";
  if (diff < 3600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86400_000) return `${Math.floor(diff / 3600_000)} 小时前`;
  const d = new Date(ts);
  const today = new Date();
  if (d.getFullYear() === today.getFullYear()) {
    return `${d.getMonth() + 1}月${d.getDate()}日`;
  }
  return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日`;
}

/** 正文渲染：@成员名高亮（按 mentions 对应成员名匹配）。 */
function CommentBody({ comment, members }: { comment: Comment; members: CommentMember[] }) {
  const names = members
    .filter((m) => comment.mentions.includes(m.userId))
    .map((m) => m.name || m.email.split("@")[0])
    .filter(Boolean)
    .sort((a, b) => b.length - a.length);
  if (!names.length) return <p className="comment-text">{comment.body}</p>;
  const parts: (string | { mention: string })[] = [comment.body];
  for (const name of names) {
    const token = `@${name}`;
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      if (typeof part !== "string" || !part.includes(token)) continue;
      const split = part.split(token);
      const next: (string | { mention: string })[] = [];
      split.forEach((seg, j) => {
        if (seg) next.push(seg);
        if (j < split.length - 1) next.push({ mention: token });
      });
      parts.splice(i, 1, ...next);
    }
  }
  return (
    <p className="comment-text">
      {parts.map((part, i) =>
        typeof part === "string" ? (
          <span key={i}>{part}</span>
        ) : (
          <span key={i} className="comment-mention">{part.mention}</span>
        ),
      )}
    </p>
  );
}

function Avatar({ name, seed }: { name: string; seed: string }) {
  return (
    <span
      className="comment-avatar"
      style={{ background: userColor(seed || name) }}
      aria-hidden
    >
      {(name || "访").slice(0, 1).toUpperCase()}
    </span>
  );
}

/** 带 @补全的评论输入框（联机成员列表；单机无成员则纯文本）。 */
function MentionTextarea(props: {
  value: string;
  onChange: (value: string, mentions: string[]) => void;
  members: CommentMember[];
  placeholder: string;
  autoFocus?: boolean;
  ariaLabel: string;
  onSubmit: () => void;
}) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const [picked, setPicked] = useState<{ userId: string; name: string }[]>([]);
  const [query, setQuery] = useState<string | null>(null);

  const emit = (value: string, nextPicked = picked) => {
    props.onChange(
      value,
      nextPicked.filter((p) => value.includes(`@${p.name}`)).map((p) => p.userId),
    );
  };
  const detect = (value: string, caret: number) => {
    if (!props.members.length) return setQuery(null);
    const before = value.slice(0, caret);
    const m = before.match(/@([^\s@]*)$/);
    setQuery(m ? m[1] : null);
  };
  const candidates =
    query === null
      ? []
      : props.members
          .filter((m) => {
            const name = m.name || m.email.split("@")[0];
            return (
              !query ||
              name.toLowerCase().includes(query.toLowerCase()) ||
              m.email.toLowerCase().includes(query.toLowerCase())
            );
          })
          .slice(0, 6);
  const pick = (m: CommentMember) => {
    const el = ref.current;
    if (!el) return;
    const name = m.name || m.email.split("@")[0];
    const caret = el.selectionStart ?? props.value.length;
    const before = props.value.slice(0, caret).replace(/@([^\s@]*)$/, `@${name} `);
    const value = before + props.value.slice(caret);
    const nextPicked = [...picked.filter((p) => p.userId !== m.userId), { userId: m.userId, name }];
    setPicked(nextPicked);
    setQuery(null);
    emit(value, nextPicked);
    requestAnimationFrame(() => {
      el.focus();
      el.setSelectionRange(before.length, before.length);
    });
  };
  return (
    <div className="mention-wrap">
      <textarea
        ref={ref}
        className="comment-input"
        aria-label={props.ariaLabel}
        placeholder={props.placeholder}
        value={props.value}
        autoFocus={props.autoFocus}
        rows={2}
        maxLength={2000}
        onChange={(e) => {
          emit(e.target.value);
          detect(e.target.value, e.target.selectionStart ?? e.target.value.length);
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && !e.nativeEvent.isComposing) {
            e.preventDefault();
            props.onSubmit();
          }
          if (e.key === "Escape") setQuery(null);
        }}
      />
      {candidates.length > 0 && (
        <div className="mention-menu" role="listbox" aria-label="提及成员">
          {candidates.map((m) => {
            const name = m.name || m.email.split("@")[0];
            return (
              <button
                key={m.userId}
                className="mention-item"
                role="option"
                aria-selected={false}
                onMouseDown={(e) => {
                  e.preventDefault();
                  pick(m);
                }}
              >
                <Avatar name={name} seed={m.userId} />
                <span className="mention-name">{name}</span>
                <span className="mention-email">{m.email}</span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

export default function CommentsPanel(props: {
  threads: CommentThread[];
  members: CommentMember[];
  /** 当前登录用户 id；单机为 null。 */
  currentUserId: string | null;
  /** 单机模式（作者名可改、评论全可删）。 */
  local: boolean;
  authorName: string;
  onAuthorNameChange: (name: string) => void;
  /** 页面可编辑（匿名公开评论可删）。 */
  canEditPage: boolean;
  /** 当前文档存在的块 id 集合（孤立判定）。 */
  liveBlockIds: Set<string>;
  pendingBlock: PendingBlockComment | null;
  onClearPendingBlock: () => void;
  focusSignal: number;
  focusThreadId: string | null;
  onCreate: (body: string, mentions: string[]) => Promise<void>;
  onReply: (threadId: string, body: string, mentions: string[]) => Promise<void>;
  onResolve: (threadId: string, resolved: boolean) => Promise<void>;
  onDelete: (commentId: string) => Promise<void>;
  onLocateBlock: (blockId: string) => void;
}) {
  const [draft, setDraft] = useState("");
  const [draftMentions, setDraftMentions] = useState<string[]>([]);
  const [replyTo, setReplyTo] = useState<string | null>(null);
  const [replyDraft, setReplyDraft] = useState("");
  const [replyMentions, setReplyMentions] = useState<string[]>([]);
  const [showResolved, setShowResolved] = useState(false);
  const [busy, setBusy] = useState(false);
  const composerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (props.focusSignal > 0) {
      composerRef.current
        ?.querySelector<HTMLTextAreaElement>("textarea")
        ?.focus();
    }
  }, [props.focusSignal, props.pendingBlock]);

  useEffect(() => {
    if (!props.focusThreadId) return;
    document
      .querySelector(`[data-thread-id="${props.focusThreadId}"]`)
      ?.scrollIntoView({ behavior: "smooth", block: "center" });
  }, [props.focusThreadId, props.threads]);

  const open = props.threads.filter((t) => !t.resolved);
  const resolved = props.threads.filter((t) => t.resolved);

  const submit = async () => {
    const body = draft.trim();
    if (!body || busy) return;
    setBusy(true);
    try {
      await props.onCreate(body, draftMentions);
      setDraft("");
      setDraftMentions([]);
    } finally {
      setBusy(false);
    }
  };
  const submitReply = async (threadId: string) => {
    const body = replyDraft.trim();
    if (!body || busy) return;
    setBusy(true);
    try {
      await props.onReply(threadId, body, replyMentions);
      setReplyDraft("");
      setReplyMentions([]);
      setReplyTo(null);
    } finally {
      setBusy(false);
    }
  };
  const canDelete = (c: Comment) =>
    props.local ||
    (props.currentUserId !== null && c.authorId === props.currentUserId) ||
    (c.authorId === null && props.canEditPage);

  const renderThread = (t: CommentThread) => {
    const orphan = Boolean(t.blockId && !props.liveBlockIds.has(t.blockId));
    return (
      <article
        key={t.id}
        data-thread-id={t.id}
        className={"comment-thread" + (t.resolved ? " resolved" : "")}
      >
        {t.blockId && (
          <button
            className={"comment-quote" + (orphan ? " orphan" : "")}
            disabled={orphan}
            title={orphan ? "原块已删除" : "定位到原文块"}
            onClick={() => t.blockId && props.onLocateBlock(t.blockId)}
          >
            <span className="comment-quote-text">
              {t.blockQuote || "（块评论）"}
            </span>
            {orphan && <span className="comment-orphan-tag">原块已删除</span>}
          </button>
        )}
        {t.comments.map((c, i) => (
          <div key={c.id} className={"comment-row" + (i > 0 ? " reply" : "")}>
            <Avatar name={c.authorName} seed={c.authorId ?? c.authorName} />
            <div className="comment-main">
              <div className="comment-meta">
                <span className="comment-author">{c.authorName || "访客"}</span>
                <span className="comment-time" title={new Date(c.createdAt).toLocaleString("zh-CN")}>
                  {relativeTime(c.createdAt)}
                </span>
                {i === 0 && t.resolved && <span className="comment-resolved-tag">已解决</span>}
                <span className="comment-actions">
                  {i === 0 && (
                    <button
                      className="comment-act"
                      title={t.resolved ? "重新打开" : "标记为已解决"}
                      aria-label={t.resolved ? "重新打开线程" : "解决线程"}
                      onClick={() => void props.onResolve(t.id, !t.resolved)}
                    >
                      {t.resolved ? <RotateCcw size={14} /> : <Check size={14} />}
                    </button>
                  )}
                  {canDelete(c) && (
                    <button
                      className="comment-act danger"
                      title="删除这条评论"
                      aria-label="删除评论"
                      onClick={() => void props.onDelete(c.id)}
                    >
                      <Trash2 size={14} />
                    </button>
                  )}
                </span>
              </div>
              <CommentBody comment={c} members={props.members} />
            </div>
          </div>
        ))}
        {replyTo === t.id ? (
          <div className="comment-reply-box">
            <MentionTextarea
              ariaLabel="回复内容"
              placeholder="回复…"
              value={replyDraft}
              members={props.members}
              autoFocus
              onChange={(v, m) => {
                setReplyDraft(v);
                setReplyMentions(m);
              }}
              onSubmit={() => void submitReply(t.id)}
            />
            <div className="comment-form-actions">
              <button className="ghost-btn small" onClick={() => setReplyTo(null)}>
                取消
              </button>
              <button
                className="primary-btn small"
                disabled={!replyDraft.trim() || busy}
                onClick={() => void submitReply(t.id)}
              >
                回复
              </button>
            </div>
          </div>
        ) : (
          <button
            className="comment-reply-btn"
            onClick={() => {
              setReplyTo(t.id);
              setReplyDraft("");
              setReplyMentions([]);
            }}
          >
            回复
          </button>
        )}
      </article>
    );
  };

  return (
    <div className="comments-panel">
      <div className="comment-composer" ref={composerRef}>
        {props.pendingBlock && (
          <div className="comment-pending">
            <span className="comment-pending-label">评论块</span>
            <span className="comment-pending-quote">
              {props.pendingBlock.quote || "（无文字块）"}
            </span>
            <button
              className="comment-act"
              aria-label="取消块评论，改为页面评论"
              title="改为页面评论"
              onClick={props.onClearPendingBlock}
            >
              <X size={14} />
            </button>
          </div>
        )}
        <MentionTextarea
          ariaLabel="新评论内容"
          placeholder={
            props.pendingBlock
              ? "对这一块说点什么…"
              : props.members.length
                ? "添加评论…（@ 提及成员）"
                : "添加评论…"
          }
          value={draft}
          members={props.members}
          onChange={(v, m) => {
            setDraft(v);
            setDraftMentions(m);
          }}
          onSubmit={() => void submit()}
        />
        <div className="comment-form-actions">
          {props.local ? (
            <label className="comment-author-edit">
              以
              <input
                aria-label="评论作者名"
                value={props.authorName}
                maxLength={40}
                onChange={(e) => props.onAuthorNameChange(e.target.value)}
              />
              发表
            </label>
          ) : (
            <span className="comment-hint">能看这页的人都能评论</span>
          )}
          <button
            className="primary-btn small"
            disabled={!draft.trim() || busy}
            onClick={() => void submit()}
          >
            评论
          </button>
        </div>
      </div>

      {props.threads.length === 0 ? (
        <div className="panel-empty">
          <div className="tile">
            <MessageSquare size={20} strokeWidth={1.7} />
          </div>
          <p>还没有评论。在上方写第一条，或把鼠标停在正文块上点评论图标对那一块留言。</p>
        </div>
      ) : (
        <>
          <div className="comment-list">{open.map(renderThread)}</div>
          {resolved.length > 0 && (
            <div className="comment-resolved-section">
              <button
                className="comment-resolved-toggle"
                aria-expanded={showResolved}
                onClick={() => setShowResolved((v) => !v)}
              >
                {showResolved ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                已解决（{resolved.length}）
              </button>
              {showResolved && (
                <div className="comment-list">{resolved.map(renderThread)}</div>
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
}
