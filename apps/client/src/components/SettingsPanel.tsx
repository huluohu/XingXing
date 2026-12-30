// 设置面板（M2c API Key/管理员 + M3a 关于/安装）：单机模式只有「关于」页签。
import { useCallback, useEffect, useState } from "react";
import { Copy, Download, Info, KeyRound, ShieldCheck, Sparkles, Trash2, X } from "lucide-react";
import AiSettingsPane from "./AiSettingsPane";
import type { ApiStorage } from "../storage/api";
import { APP_NAME, APP_VERSION } from "../version";
import {
  canInstall,
  isIosSafari,
  isStandalone,
  onInstallAvailabilityChange,
  promptInstall,
} from "../pwa";

interface ApiKeyRow {
  id: string; name: string; prefix: string; scope: string;
  workspaceId: string | null; lastUsedAt: number | null; revoked: boolean; createdAt: number;
}
interface AdminUser {
  id: string; email: string; name: string; isAdmin: boolean;
  disabled: boolean; createdAt: number; workspaces: number;
}

export type SettingsTab = "about" | "ai" | "keys" | "admin";

export default function SettingsPanel(props: {
  /** 单机模式为 null：显示「关于」与「AI」页签（AI 纯客户端，单机可用）。 */
  api: ApiStorage | null;
  workspaceId: string;
  onClose: () => void;
  toast: (msg: string) => void;
  /** 打开时落在哪个页签（编辑器未配置引导直达 AI 页）。 */
  initialTab?: SettingsTab;
}) {
  const { api } = props;
  const [tab, setTab] = useState<SettingsTab>(
    props.initialTab ?? (api ? "keys" : "about"),
  );
  const [, forceInstall] = useState(0);
  useEffect(
    () => onInstallAvailabilityChange(() => forceInstall((v) => v + 1)),
    [],
  );
  const [keys, setKeys] = useState<ApiKeyRow[]>([]);
  const [keyName, setKeyName] = useState("");
  const [keyScope, setKeyScope] = useState("read");
  const [keyWsOnly, setKeyWsOnly] = useState(true);
  const [newSecret, setNewSecret] = useState("");
  const [users, setUsers] = useState<AdminUser[] | null>(null);
  const [regOpen, setRegOpen] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);

  const loadKeys = useCallback(async () => {
    if (!api) return;
    try {
      const r = await api.call<{ keys: ApiKeyRow[] }>("GET", "/api/api-keys");
      setKeys(r.keys);
    } catch (e) { props.toast((e as Error).message); }
  }, [api]); // eslint-disable-line react-hooks/exhaustive-deps
  const loadAdmin = useCallback(async () => {
    if (!api) return;
    try {
      const r = await api.call<{ users: AdminUser[] }>("GET", "/api/admin/users");
      setUsers(r.users);
      const s = await api.call<{ registrationOpen: boolean }>("GET", "/api/admin/settings");
      setRegOpen(s.registrationOpen);
    } catch { setUsers(null); }
  }, [api]);
  useEffect(() => { void loadKeys(); void loadAdmin(); }, [loadKeys, loadAdmin]);

  const createKey = async () => {
    if (!api) return;
    setBusy(true);
    try {
      const r = await api.call<{ secret: string }>("POST", "/api/api-keys", {
        name: keyName.trim() || "未命名 Key",
        scope: keyScope,
        ...(keyWsOnly ? { workspaceId: props.workspaceId } : {}),
      });
      setNewSecret(r.secret);
      setKeyName("");
      await loadKeys();
    } catch (e) { props.toast((e as Error).message); } finally { setBusy(false); }
  };

  return (
    <div className="modal-backdrop" onClick={props.onClose}>
      <div className="modal settings-modal" onClick={(e) => e.stopPropagation()}>
        <div className="share-head">
          <span>设置</span>
          <button className="icon-btn" aria-label="关闭" onClick={props.onClose}><X size={16} /></button>
        </div>
        <div className="settings-tabs">
          <button className={tab === "about" ? "active" : ""} onClick={() => setTab("about")}>
            <Info size={14} /> 关于
          </button>
          <button className={tab === "ai" ? "active" : ""} data-testid="settings-tab-ai" onClick={() => setTab("ai")}>
            <Sparkles size={14} /> AI
          </button>
          {api && (
            <button className={tab === "keys" ? "active" : ""} onClick={() => setTab("keys")}>
              <KeyRound size={14} /> API Key
            </button>
          )}
          {users && (
            <button className={tab === "admin" ? "active" : ""} onClick={() => setTab("admin")}>
              <ShieldCheck size={14} /> 管理员
            </button>
          )}
        </div>

        {tab === "about" && (
          <div className="about-pane">
            <img src="/icon-512.png" alt="" className="about-icon" />
            <div className="about-name">{APP_NAME}</div>
            <div className="about-version">版本 {APP_VERSION}</div>
            <p className="share-hint">
              本地优先知识库：不注册、不联网功能完整；绑定服务端即可多端同步，
              同一个工作区不用迁移。
            </p>
            {!isStandalone() && (
              <button
                className="primary-btn"
                onClick={() => {
                  if (canInstall()) {
                    void promptInstall().then((ok) =>
                      props.toast(ok ? "已安装到桌面" : "已取消安装"),
                    );
                  } else if (isIosSafari()) {
                    props.toast("点浏览器分享按钮，选择「添加到主屏幕」");
                  } else {
                    props.toast("在浏览器菜单里选择「安装应用 / 添加到主屏幕」");
                  }
                }}
              >
                <Download size={15} /> 安装到桌面
              </button>
            )}
            {isStandalone() && (
              <p className="share-hint">已作为应用安装，离线可打开，数据保存在本机。</p>
            )}
            <p className="share-hint">
              检查更新：发布渠道（GitHub Release / 应用商店）就绪后开启自动更新，
              当前版本请手动更新。
            </p>
          </div>
        )}

        {tab === "ai" && <AiSettingsPane toast={props.toast} />}

        {tab === "keys" && (
          <div>
            <p className="share-hint">
              用 Bearer Key 调用开放接口（页面读写/搜索），scope 分只读/读写，可限定工作区。明文只显示一次。
            </p>
            <div className="invite-row">
              <input placeholder="Key 名称，如：脚本备份" value={keyName}
                onChange={(e) => setKeyName(e.target.value)} />
              <select value={keyScope} onChange={(e) => setKeyScope(e.target.value)}>
                <option value="read">只读</option>
                <option value="write">读写</option>
              </select>
              <label className="check-label">
                <input type="checkbox" checked={keyWsOnly}
                  onChange={(e) => setKeyWsOnly(e.target.checked)} /> 限本工作区
              </label>
              <button className="primary-btn small" disabled={busy} onClick={() => void createKey()}>生成</button>
            </div>
            {newSecret && (
              <div className="link-row secret-row">
                <input readOnly value={newSecret} />
                <button className="ghost-btn small"
                  onClick={() => void navigator.clipboard.writeText(newSecret).then(() => props.toast("已复制"))}>
                  <Copy size={14} /> 复制
                </button>
              </div>
            )}
            <div className="member-list">
              {keys.map((k) => (
                <div className="member-row" key={k.id}>
                  <span className="member-meta">
                    <span className="member-name">{k.name} <code>{k.prefix}…</code></span>
                    <span className="member-email">
                      {k.scope === "write" ? "读写" : "只读"}
                      {k.workspaceId ? " · 限工作区" : " · 全部工作区"}
                      {k.lastUsedAt ? ` · 最后使用 ${new Date(k.lastUsedAt).toLocaleString()}` : " · 未使用"}
                      {k.revoked ? " · 已吊销" : ""}
                    </span>
                  </span>
                  {!k.revoked && (
                    <button className="icon-btn" aria-label="吊销" title="吊销"
                      onClick={() => void api?.call("DELETE", `/api/api-keys/${k.id}`).then(loadKeys)}>
                      <Trash2 size={15} />
                    </button>
                  )}
                </div>
              ))}
              {keys.length === 0 && <p className="share-hint">还没有 API Key。</p>}
            </div>
          </div>
        )}

        {tab === "admin" && users && (
          <div>
            <div className="share-label-row">
              <span className="share-label">开放注册</span>
              <button
                className={"switch" + (regOpen ? " on" : "")}
                role="switch" aria-checked={Boolean(regOpen)} aria-label="开放注册开关"
                onClick={() => void api?.call("PUT", "/api/admin/settings", { registrationOpen: !regOpen })
                  .then(() => { setRegOpen(!regOpen); props.toast(!regOpen ? "已开放注册" : "已关闭注册（邀请仍可注册）"); })}
              ><span /></button>
            </div>
            <div className="member-list">
              {users.map((u) => (
                <div className="member-row" key={u.id}>
                  <span className="member-avatar">{(u.name || u.email).slice(0, 1).toUpperCase()}</span>
                  <span className="member-meta">
                    <span className="member-name">{u.name || u.email}{u.isAdmin ? " · 实例管理员" : ""}</span>
                    <span className="member-email">
                      {u.email} · {u.workspaces} 个工作区{u.disabled ? " · 已禁用" : ""}
                    </span>
                  </span>
                  {!u.isAdmin && (
                    <button className="ghost-btn small"
                      onClick={() => void api?.call("PATCH", `/api/admin/users/${u.id}`, { disabled: !u.disabled })
                        .then(() => { props.toast(u.disabled ? "已启用" : "已禁用"); return loadAdmin(); })
                        .catch((e) => props.toast((e as Error).message))}>
                      {u.disabled ? "启用" : "禁用"}
                    </button>
                  )}
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
