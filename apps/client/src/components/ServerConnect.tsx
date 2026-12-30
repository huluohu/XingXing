// 连接服务端对话框：填服务器地址 + 登录/注册，选服务端工作区后进入联机模式。
// 单机数据不动；断开连接回到本地工作区（绑定合并在 M2b）。
import { useState } from "react";
import { Cloud, LogOut, Server } from "lucide-react";
import {
  authToServer,
  clearServerSession,
  normalizeBaseUrl,
  saveServerSession,
  type ServerSession,
  type ServerWorkspace,
} from "../storage/api";

export default function ServerConnect({
  session,
  onClose,
}: {
  session: ServerSession | null;
  onClose: () => void;
}) {
  const [mode, setMode] = useState<"login" | "register">("login");
  const [baseUrl, setBaseUrl] = useState(
    session?.baseUrl ??
      (location.protocol.startsWith("http") ? location.origin : ""),
  );
  const [email, setEmail] = useState(session?.email ?? "");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState<{
    baseUrl: string;
    email: string;
    accessToken: string;
    refreshToken: string;
    workspaces: ServerWorkspace[];
  } | null>(null);

  const enter = (workspaceId: string, p = pending) => {
    if (!p) return;
    saveServerSession({
      baseUrl: p.baseUrl,
      email: p.email,
      accessToken: p.accessToken,
      refreshToken: p.refreshToken,
      workspaceId,
    });
    location.reload();
  };

  const submit = async () => {
    const url = normalizeBaseUrl(baseUrl);
    if (!url) return setError("请填写服务器地址");
    if (!email.trim()) return setError("请填写邮箱");
    if (password.length < 8) return setError("密码至少 8 位");
    setBusy(true);
    setError(null);
    try {
      const { tokens, workspaces } = await authToServer(
        url,
        mode,
        email.trim(),
        password,
      );
      const p = {
        baseUrl: url,
        email: email.trim(),
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
        workspaces,
      };
      if (workspaces.length === 1) enter(workspaces[0].id, p);
      else setPending(p);
    } catch (e) {
      setError(
        e instanceof Error
          ? e.message === "Failed to fetch"
            ? "连不上服务器，检查地址是否正确、服务是否在运行"
            : e.message
          : "连接失败",
      );
    } finally {
      setBusy(false);
    }
  };

  const disconnect = async () => {
    if (session) {
      await fetch(`${session.baseUrl}/api/auth/logout`, {
        method: "POST",
        headers: { authorization: `Bearer ${session.accessToken}` },
      }).catch(() => {});
    }
    clearServerSession();
    location.reload();
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className="modal connect-modal"
        role="dialog"
        aria-label="连接服务端"
        onClick={(e) => e.stopPropagation()}
      >
        <h3>
          <Server size={17} strokeWidth={1.8} /> 连接服务端
        </h3>
        {session && !pending ? (
          <>
            <p>
              已连接 {session.baseUrl}（{session.email}），当前打开的是服务端
              工作区。断开后回到这台设备上的本地工作区，本地数据不受影响。
            </p>
            <div className="modal-actions">
              <button className="ghost-btn" onClick={onClose}>
                关闭
              </button>
              <button className="danger-btn" onClick={() => void disconnect()}>
                <LogOut size={15} strokeWidth={1.8} /> 断开连接
              </button>
            </div>
          </>
        ) : pending ? (
          <>
            <p>选择要打开的服务端工作区：</p>
            <div className="connect-ws-list">
              {pending.workspaces.map((w) => (
                <button key={w.id} onClick={() => enter(w.id)}>
                  <Cloud size={16} strokeWidth={1.8} />
                  <span>{w.name}</span>
                  <small>{w.role === "owner" ? "所有者" : w.role}</small>
                </button>
              ))}
              {pending.workspaces.length === 0 && (
                <p className="connect-empty">这个账号还没有工作区，注册时会自动创建一个。</p>
              )}
            </div>
            <div className="modal-actions">
              <button className="ghost-btn" onClick={() => setPending(null)}>
                返回
              </button>
            </div>
          </>
        ) : (
          <>
            <p>
              连上自托管或官方服务端后，打开的是服务端工作区，多端同一份数据。
              本地工作区原样保留，断开即回单机。
            </p>
            <label className="connect-field">
              <span>服务器地址</span>
              <input
                aria-label="服务器地址"
                placeholder="https://xingxing.example.com"
                value={baseUrl}
                onChange={(e) => setBaseUrl(e.target.value)}
              />
            </label>
            <label className="connect-field">
              <span>邮箱</span>
              <input
                aria-label="邮箱"
                type="email"
                autoComplete="email"
                placeholder="you@example.com"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
              />
            </label>
            <label className="connect-field">
              <span>密码</span>
              <input
                aria-label="密码"
                type="password"
                autoComplete={mode === "register" ? "new-password" : "current-password"}
                placeholder="至少 8 位"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") void submit();
                }}
              />
            </label>
            {error && <div className="connect-error">{error}</div>}
            <div className="modal-actions connect-actions">
              <button
                className="connect-switch"
                onClick={() => {
                  setMode(mode === "login" ? "register" : "login");
                  setError(null);
                }}
              >
                {mode === "login" ? "没有账号？注册" : "已有账号？登录"}
              </button>
              <button className="ghost-btn" onClick={onClose}>
                取消
              </button>
              <button
                className="primary-btn"
                disabled={busy}
                onClick={() => void submit()}
              >
                {busy ? "连接中…" : mode === "login" ? "登录并连接" : "注册并连接"}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
