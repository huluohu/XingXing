// 分享浮层（M2c）：页面可见范围/指定成员 + 公开链接 + 工作区邀请。
// Notion 式：顶栏「分享」锚定浮层，成员角色、公开链接开关一处管完。
import { humanizeError } from "../errors";
import { useCallback, useEffect, useState } from "react";
import { Check, Copy, Globe, Link2, Lock, Mail, Users, X } from "lucide-react";
import type { PageMeta } from "@migu/core";
import type { ApiStorage } from "../storage/api";

interface Member { userId: string; email: string; name: string; role: string }
interface Grant { userId: string; level: "view" | "edit"; email: string; name: string }
type Visibility = "workspace" | "restricted" | "private";

const VIS_OPTIONS: { id: Visibility; label: string; desc: string }[] = [
  { id: "workspace", label: "工作区成员", desc: "所有成员按角色可看/可编辑" },
  { id: "restricted", label: "指定成员", desc: "只有下方选中的人能看" },
  { id: "private", label: "仅自己", desc: "私有页，其他成员看不到" },
];

export default function SharePanel(props: {
  api: ApiStorage;
  page: PageMeta;
  workspaceId: string;
  baseUrl: string;
  onClose: () => void;
  onChanged: () => void;
  toast: (msg: string) => void;
}) {
  const { api, page } = props;
  const [visibility, setVisibility] = useState<Visibility>(page.visibility ?? "workspace");
  const [grants, setGrants] = useState<Grant[]>([]);
  const [members, setMembers] = useState<Member[]>([]);
  const [canManage, setCanManage] = useState(false);
  const [shareOn, setShareOn] = useState(false);
  const [allowComments, setAllowComments] = useState(false);
  const [shareUrl, setShareUrl] = useState("");
  const [hasPassword, setHasPassword] = useState(false);
  const [password, setPassword] = useState("");
  const [expiry, setExpiry] = useState("");
  const [inviteEmail, setInviteEmail] = useState("");
  const [inviteRole, setInviteRole] = useState("member");
  const [inviteLink, setInviteLink] = useState("");
  const [copied, setCopied] = useState("");
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const perm = await api.call<{
        visibility: Visibility; grants: Grant[]; members: Member[]; canManage: boolean;
      }>("GET", `/api/pages/${page.id}/permissions`);
      setVisibility(perm.visibility);
      setGrants(perm.grants);
      setMembers(perm.members);
      setCanManage(perm.canManage);
      const sh = await api.call<{ share: { enabled: boolean; hasPassword: boolean; expiresAt: number | null; allowComments?: boolean } | null }>(
        "GET", `/api/pages/${page.id}/share`,
      );
      setShareOn(Boolean(sh.share?.enabled));
      setAllowComments(Boolean(sh.share?.allowComments));
      setHasPassword(Boolean(sh.share?.hasPassword));
      if (sh.share?.expiresAt) setExpiry(new Date(sh.share.expiresAt).toISOString().slice(0, 10));
      setShareUrl(localStorage.getItem(`migu-share-url-${page.id}`) ?? "");
    } catch (e) {
      props.toast(humanizeError(e));
    }
  }, [api, page.id]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { void load(); }, [load]);

  const copy = async (text: string, tag: string) => {
    try {
      await navigator.clipboard.writeText(text);
    } catch (e) {
      props.toast(humanizeError(e, "复制失败，请手动复制链接"));
      return;
    }
    setCopied(tag);
    setTimeout(() => setCopied(""), 1600);
  };

  const savePermissions = async (vis: Visibility, nextGrants: Grant[]) => {
    setBusy(true);
    try {
      await api.call("PUT", `/api/pages/${page.id}/permissions`, {
        visibility: vis,
        grants: nextGrants.map((g) => ({ userId: g.userId, level: g.level })),
      });
      setVisibility(vis);
      setGrants(nextGrants);
      props.onChanged();
      props.toast("权限已更新");
    } catch (e) {
      props.toast(humanizeError(e));
    } finally { setBusy(false); }
  };

  const toggleShare = async (on: boolean) => {
    setBusy(true);
    try {
      if (!on) {
        await api.call("DELETE", `/api/pages/${page.id}/share`);
        setShareOn(false);
        props.toast("公开链接已关闭");
      } else {
        const r = await api.call<{ path?: string; url?: string }>("PUT", `/api/pages/${page.id}/share`, {
          enabled: true,
          ...(shareUrl ? {} : { regenerate: true }),
        });
        setShareOn(true);
        if (r.path) {
          const url = r.url ?? props.baseUrl + r.path;
          setShareUrl(url);
          localStorage.setItem(`migu-share-url-${page.id}`, url);
        }
      }
    } catch (e) { props.toast(humanizeError(e)); } finally { setBusy(false); }
  };

  const applyShareSettings = async () => {
    setBusy(true);
    try {
      const r = await api.call<{ path?: string; url?: string }>("PUT", `/api/pages/${page.id}/share`, {
        enabled: true,
        allowComments,
        password: password ? password : undefined,
        expiresAt: expiry ? new Date(expiry + "T23:59:59").getTime() : null,
      });
      setHasPassword(Boolean(password) || hasPassword);
      setPassword("");
      if (r.path) {
        const url = r.url ?? props.baseUrl + r.path;
        setShareUrl(url);
        localStorage.setItem(`migu-share-url-${page.id}`, url);
      }
      props.toast("分享设置已保存");
    } catch (e) { props.toast(humanizeError(e)); } finally { setBusy(false); }
  };

  const toggleComments = async (on: boolean) => {
    setBusy(true);
    try {
      await api.call("PUT", `/api/pages/${page.id}/share`, {
        enabled: true,
        allowComments: on,
      });
      setAllowComments(on);
      props.toast(on ? "公开页评论已开启" : "公开页评论已关闭");
    } catch (e) { props.toast(humanizeError(e)); } finally { setBusy(false); }
  };

  const makeInvite = async () => {
    setBusy(true);
    try {
      const r = await api.call<{ link: string; mail: { sent: boolean; reason?: string } | null }>(
        "POST", `/api/workspaces/${props.workspaceId}/invites`,
        { role: inviteRole, ...(inviteEmail.trim() ? { email: inviteEmail.trim() } : {}) },
      );
      setInviteLink(r.link);
      props.toast(
        inviteEmail.trim()
          ? r.mail?.sent ? "邀请邮件已发送" : `邮件未发（${r.mail?.reason ?? ""}），请复制链接手动发送`
          : "邀请链接已生成",
      );
    } catch (e) { props.toast(humanizeError(e)); } finally { setBusy(false); }
  };

  const grantOf = (userId: string) => grants.find((g) => g.userId === userId);
  const setGrant = (m: Member, level: "none" | "view" | "edit") => {
    const next = grants.filter((g) => g.userId !== m.userId);
    if (level !== "none") next.push({ userId: m.userId, level, email: m.email, name: m.name });
    void savePermissions(visibility, next);
  };

  return (
    <div className="share-pop" role="dialog" aria-modal="true" aria-label="分享">
      <div className="share-head">
        <span>分享「{page.title || "无标题"}」</span>
        <button className="icon-btn" aria-label="关闭" onClick={props.onClose}><X size={16} /></button>
      </div>

      <div className="share-section">
        <div className="share-label"><Users size={14} /> 谁能看这页</div>
        <div className="vis-options">
          {VIS_OPTIONS.map((o) => (
            <button
              key={o.id}
              className={"vis-option" + (visibility === o.id ? " active" : "")}
              disabled={!canManage || busy}
              title={canManage ? o.desc : "只有页面创建者能改权限"}
              onClick={() => void savePermissions(o.id, grants)}
            >
              {o.id === "private" ? <Lock size={14} /> : o.id === "restricted" ? <Users size={14} /> : <Globe size={14} />}
              {o.label}
            </button>
          ))}
        </div>
        {!canManage && <p className="share-hint">只有页面创建者能改可见范围。</p>}
        {visibility === "restricted" && (
          <div className="member-list">
            {members.map((m) => (
              <div className="member-row" key={m.userId}>
                <span className="member-avatar">{(m.name || m.email).slice(0, 1).toUpperCase()}</span>
                <span className="member-meta">
                  <span className="member-name">{m.name || m.email}</span>
                  <span className="member-email">{m.email} · {m.role}</span>
                </span>
                <select
                  value={grantOf(m.userId)?.level ?? "none"}
                  disabled={!canManage || busy}
                  onChange={(e) => setGrant(m, e.target.value as "none" | "view" | "edit")}
                >
                  <option value="none">无权限</option>
                  <option value="view">可看</option>
                  <option value="edit">可编辑</option>
                </select>
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="share-section">
        <div className="share-label-row">
          <span className="share-label"><Globe size={14} /> 公开链接（未登录只读）</span>
          <button
            className={"switch" + (shareOn ? " on" : "")}
            role="switch" aria-checked={shareOn} aria-label="公开链接开关"
            disabled={busy}
            onClick={() => void toggleShare(!shareOn)}
          ><span /></button>
        </div>
        {shareOn && (
          <>
            <div className="link-row">
              <input readOnly aria-label="公开分享链接" value={shareUrl || "链接已生成"} />
              {shareUrl ? (
                <button className="ghost-btn small" onClick={() => void copy(shareUrl, "share")}>
                  {copied === "share" ? <Check size={14} /> : <Copy size={14} />} 复制
                </button>
              ) : (
                <button className="ghost-btn small" disabled={busy}
                  onClick={() => void api.call<{ path?: string; url?: string }>("PUT", `/api/pages/${page.id}/share`, { enabled: true, regenerate: true })
                    .then((r) => {
                      if (r.path) {
                        const url = r.url ?? props.baseUrl + r.path;
                        setShareUrl(url);
                        localStorage.setItem(`migu-share-url-${page.id}`, url);
                      }
                    }).catch((e) => props.toast(humanizeError(e)))}>
                  重新生成
                </button>
              )}
            </div>
            <div className="share-label-row share-comments-row">
              <span className="share-label">允许访客评论（匿名填昵称）</span>
              <button
                className={"switch" + (allowComments ? " on" : "")}
                role="switch" aria-checked={allowComments} aria-label="公开页评论开关"
                disabled={busy}
                onClick={() => void toggleComments(!allowComments)}
              ><span /></button>
            </div>
            <div className="share-fields">
              <label>密码{hasPassword ? "（已设，填新值更换）" : "（可选）"}
                <input type="password" value={password} placeholder="留空不设，设置时至少 6 位"
                  onChange={(e) => setPassword(e.target.value)} />
              </label>
              <label>过期日期（可选）
                <input type="date" value={expiry} onChange={(e) => setExpiry(e.target.value)} />
              </label>
              <button className="primary-btn small" disabled={busy} onClick={() => void applyShareSettings()}>保存设置</button>
            </div>
          </>
        )}
      </div>

      <div className="share-section">
        <div className="share-label"><Mail size={14} /> 邀请加入工作区</div>
        <div className="invite-row">
          <input aria-label="邀请邮箱" placeholder="邮箱（可选，填了尝试发邮件）" value={inviteEmail}
            onChange={(e) => setInviteEmail(e.target.value)} />
          <select aria-label="邀请角色" value={inviteRole} onChange={(e) => setInviteRole(e.target.value)}>
            <option value="viewer">只读</option>
            <option value="member">成员</option>
            <option value="admin">管理员</option>
          </select>
          <button className="primary-btn small" disabled={busy} onClick={() => void makeInvite()}>
            <Link2 size={14} /> 生成邀请
          </button>
        </div>
        {inviteLink && (
          <div className="link-row">
            <input readOnly aria-label="邀请链接" value={inviteLink} />
            <button className="ghost-btn small" onClick={() => void copy(inviteLink, "invite")}>
              {copied === "invite" ? <Check size={14} /> : <Copy size={14} />} 复制
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
