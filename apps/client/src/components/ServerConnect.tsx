// 连接/绑定服务端对话框（M2b）：
// - 打开服务端工作区：多端同一份数据，本地工作区原样保留。
// - 绑定本地工作区：本地全部页面/数据库/版本/模板上行合并（同 id 保留、
//   冲突生成副本并报告），之后本地成为同步镜像，解绑照常单机。
import { humanizeError, logDegraded } from "../errors";
import { useState } from "react";
import { Cloud, Link2, LogOut, Server, Unlink } from "lucide-react";
import {
  ApiStorage,
  authToServer,
  clearServerSession,
  normalizeBaseUrl,
  saveServerSession,
  type ServerSession,
  type ServerWorkspace,
} from "../storage/api";
import { IdbStorage } from "../storage/idb";
import { LinkedStorage } from "../storage/linked";
import { collectLocalWorkspace } from "../sync/bind";

interface Pending {
  baseUrl: string;
  email: string;
  accessToken: string;
  refreshToken: string;
  workspaces: ServerWorkspace[];
}

interface BindReport {
  created: number;
  skipped: number;
  conflicts: { id: string; title: string; copyId: string }[];
  templatesCreated: number;
  templatesSkipped: number;
  commentsCreated: number;
}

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
  const [pending, setPending] = useState<Pending | null>(null);
  const [report, setReport] = useState<BindReport | null>(null);

  const enter = (workspaceId: string, p: Pending, bound = false) => {
    saveServerSession({
      baseUrl: p.baseUrl,
      email: p.email,
      accessToken: p.accessToken,
      refreshToken: p.refreshToken,
      workspaceId,
      bound,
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
      setPending({
        baseUrl: url,
        email: email.trim(),
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
        workspaces,
      });
    } catch (e) {
      setError(
        humanizeError(e, "连接失败").replace(
          "网络连不上，检查网络或服务端地址后重试",
          "连不上服务器，检查地址是否正确、服务是否在运行",
        ),
      );
    } finally {
      setBusy(false);
    }
  };

  /** 绑定：本地全量上行合并到目标工作区，报告出来再进联机。 */
  const bind = async (ws: ServerWorkspace) => {
    if (!pending) return;
    setBusy(true);
    setError(null);
    try {
      const local = new IdbStorage();
      await local.init();
      const { payload } = await collectLocalWorkspace(local);
      const candidate: ServerSession = {
        baseUrl: pending.baseUrl,
        email: pending.email,
        accessToken: pending.accessToken,
        refreshToken: pending.refreshToken,
        workspaceId: ws.id,
        bound: true,
      };
      const api = new ApiStorage(candidate);
      const result = await api.importWorkspace(payload);
      // 本地镜像工作区记录切到服务端 id：解绑后继续用这份
      await local.mirrorWorkspace({
        id: ws.id,
        name: ws.name,
        createdAt: ws.createdAt,
        updatedAt: Date.now(),
        syncState: "linked",
        serverUrl: pending.baseUrl,
      });
      saveServerSession(candidate);
      setReport(result);
    } catch (e) {
      setError(humanizeError(e, "绑定失败"));
    } finally {
      setBusy(false);
    }
  };

  /** 解绑：先全量镜像落本地，再断开；服务端数据不删，本地照常单机。 */
  const unbind = async () => {
    if (!session) return;
    setBusy(true);
    try {
      const linked = new LinkedStorage(session);
      await linked.init();
      await linked.mirrorAll();
      const local = new IdbStorage();
      await local.init();
      const ws = await local.getWorkspace();
      if (ws) {
        await local.mirrorWorkspace({
          ...ws,
          syncState: "local",
          serverUrl: null,
        });
      }
    } catch (e) {
      /* 镜像失败也允许解绑，本地已有逐页镜像兜底 */
      logDegraded("解绑前全量镜像失败", e);
    }
    clearServerSession();
    location.reload();
  };

  const disconnect = async () => {
    if (session) {
      await fetch(`${session.baseUrl}/api/auth/logout`, {
        method: "POST",
        headers: { authorization: `Bearer ${session.accessToken}` },
      }).catch((e) => logDegraded("服务端登出通知失败（本地会话已清除）", e));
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
          <Server size={17} strokeWidth={1.8} /> 连接 / 绑定服务端
        </h3>
        {report ? (
          <>
            <p>
              绑定完成：上行 {report.created} 页
              {report.skipped > 0 && `，${report.skipped} 页与服务端相同已跳过`}
              {report.templatesCreated > 0 &&
                `，模板 ${report.templatesCreated} 个`}
              {report.commentsCreated > 0 &&
                `，评论 ${report.commentsCreated} 条`}
              。
              {report.conflicts.length > 0 &&
                `其中 ${report.conflicts.length} 页与服务端同 id 内容不同，已生成冲突副本（${report.conflicts
                  .map((c) => c.title || "无标题")
                  .join("、")}），服务端原页未被覆盖。`}
            </p>
            <p>之后本地与服务端实时同步；解绑后本地完整保留，照常单机使用。</p>
            <div className="modal-actions">
              <button className="primary-btn" onClick={() => location.reload()}>
                进入同步工作区
              </button>
            </div>
          </>
        ) : session && !pending ? (
          <>
            <p>
              {session.bound
                ? `本地工作区已绑定 ${session.baseUrl}（${session.email}），改动实时同步，离线改动重连自动合并。解绑后本地数据完整保留，服务端数据不删。`
                : `已连接 ${session.baseUrl}（${session.email}），当前打开的是服务端工作区。断开后回到这台设备上的本地工作区，本地数据不受影响。`}
            </p>
            <div className="modal-actions">
              <button className="ghost-btn" onClick={onClose}>
                关闭
              </button>
              {session.bound ? (
                <button
                  className="danger-btn"
                  disabled={busy}
                  onClick={() => void unbind()}
                >
                  <Unlink size={15} strokeWidth={1.8} /> 解绑（本地保留）
                </button>
              ) : (
                <button className="danger-btn" onClick={() => void disconnect()}>
                  <LogOut size={15} strokeWidth={1.8} /> 断开连接
                </button>
              )}
            </div>
          </>
        ) : pending ? (
          <>
            <p>
              选择服务端工作区：直接打开，或把这台设备上的本地工作区绑定上去
              （全部页面上行合并，不迁移、不丢数据）。
            </p>
            <div className="connect-ws-list">
              {pending.workspaces.map((w) => (
                <div key={w.id} className="connect-ws-row">
                  <span className="connect-ws-name">
                    <Cloud size={16} strokeWidth={1.8} />
                    <span>{w.name}</span>
                    <small>{w.role === "owner" ? "所有者" : w.role}</small>
                  </span>
                  <button
                    className="ghost-btn"
                    disabled={busy}
                    onClick={() => enter(w.id, pending)}
                  >
                    打开
                  </button>
                  <button
                    className="primary-btn"
                    disabled={busy}
                    onClick={() => void bind(w)}
                  >
                    <Link2 size={14} strokeWidth={1.8} /> 绑定本地
                  </button>
                </div>
              ))}
              {pending.workspaces.length === 0 && (
                <p className="connect-empty">这个账号还没有工作区，注册时会自动创建一个。</p>
              )}
            </div>
            {error && <div className="connect-error">{error}</div>}
            <div className="modal-actions">
              <button className="ghost-btn" onClick={() => setPending(null)}>
                返回
              </button>
            </div>
          </>
        ) : (
          <>
            <p>
              连上你自托管的服务端后可多端同步、实时协作。本地工作区可直接
              绑定上行，同一个工作区不用迁移；不连也功能完整。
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
                  if (e.key === "Enter" && !e.nativeEvent.isComposing) void submit();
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
                {busy ? "连接中…" : mode === "login" ? "登录" : "注册"}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
