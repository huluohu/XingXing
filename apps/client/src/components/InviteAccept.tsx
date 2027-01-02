// 邀请接受页（/invite/:token）：未注册先注册（带邀请自动入组），
// 已注册登录后接受；成功保存服务端会话并进入该工作区。
import { humanizeError } from "../errors";
import { useEffect, useState } from "react";
import { saveServerSession } from "../storage/api";
import { loadLogoColor, logoColorOf } from "../brand";

/** 带 HTTP 状态抛错，供 humanizeError 分类（英文 message 不直出）。 */
function httpError(status: number, message?: string): Error {
  const e = new Error(message ?? "") as Error & { status?: number };
  e.status = status;
  return e;
}

export default function InviteAccept({ token }: { token: string }) {
  const baseUrl = window.location.origin;
  const [info, setInfo] = useState<{ workspaceName: string; role: string; email: string | null } | null>(null);
  const [error, setError] = useState("");
  const [mode, setMode] = useState<"register" | "login">("register");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    void fetch(`${baseUrl}/api/invites/${token}`)
      .then(async (r) => {
        const data = await r.json().catch(() => ({}));
        if (!r.ok) throw httpError(r.status, data?.error?.message ?? "邀请无效或已过期");
        setInfo(data.invite);
        if (data.invite.email) setEmail(data.invite.email);
      })
      .catch((e) => setError(humanizeError(e, "邀请信息载入失败")));
  }, [baseUrl, token]);

  const submit = async () => {
    setBusy(true);
    setError("");
    try {
      const authRes = await fetch(`${baseUrl}/api/auth/${mode}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          email, password,
          ...(mode === "register" ? { inviteToken: token } : {}),
        }),
      });
      const auth = await authRes.json().catch(() => ({}));
      if (!authRes.ok) throw httpError(authRes.status, auth?.error?.message ?? "登录失败");
      const accessToken = auth.tokens.accessToken as string;
      let workspaceId = "";
      if (mode === "login") {
        const accRes = await fetch(`${baseUrl}/api/invites/${token}/accept`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${accessToken}` },
          body: "{}",
        });
        const acc = await accRes.json().catch(() => ({}));
        if (!accRes.ok) throw httpError(accRes.status, acc?.error?.message ?? "接受邀请失败");
        workspaceId = acc.workspaceId;
      } else {
        workspaceId = info ? "" : "";
        const wsRes = await fetch(`${baseUrl}/api/workspaces`, {
          headers: { authorization: `Bearer ${accessToken}` },
        });
        const wsData = await wsRes.json().catch(() => ({}));
        const list = (wsData.workspaces ?? []) as { id: string; name: string }[];
        workspaceId =
          list.find((w) => w.name === info?.workspaceName)?.id ?? list[0]?.id ?? "";
      }
      saveServerSession({
        baseUrl, email,
        accessToken,
        refreshToken: auth.tokens.refreshToken,
        workspaceId,
      });
      window.location.href = "/";
    } catch (e) {
      setError(humanizeError(e, "接受邀请失败"));
    } finally { setBusy(false); }
  };

  return (
    <div className="invite-page">
      <div className="modal invite-card">
        <img src={logoColorOf(loadLogoColor()).logo} alt="迷谷" className="invite-logo" />
        {error && !info ? (
          <>
            <h3>邀请无效</h3>
            <p>{error}</p>
          </>
        ) : (
          <>
            <h3>加入「{info?.workspaceName ?? "…"}」</h3>
            <p>你被邀请以{info?.role === "viewer" ? "只读" : info?.role === "admin" ? "管理员" : "成员"}身份加入这个工作区。</p>
            <div className="settings-tabs">
              <button className={mode === "register" ? "active" : ""} onClick={() => setMode("register")}>注册并加入</button>
              <button className={mode === "login" ? "active" : ""} onClick={() => setMode("login")}>登录并加入</button>
            </div>
            <div className="invite-form">
              <input aria-label="邮箱" placeholder="邮箱" value={email} onChange={(e) => setEmail(e.target.value)} />
              <input type="password" aria-label="密码" placeholder="密码（至少 8 位）" value={password}
                onChange={(e) => setPassword(e.target.value)}
                onKeyDown={(e) => { if (e.key === "Enter" && !e.nativeEvent.isComposing) void submit(); }} />
              {error && <p className="err-text">{error}</p>}
              <button className="primary-btn" disabled={busy || !email || password.length < 8}
                onClick={() => void submit()}>
                {mode === "register" ? "注册并加入" : "登录并加入"}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
