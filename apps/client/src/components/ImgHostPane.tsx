// 设置页图床面板（图床二/三期）：多套配置（S3/兰空/自定义/PicGo）、
// 双写留底、测试连接、待同步重试、缓存清理、批量迁移。
// 凭据只存本机 localStorage、掩码显示，永不上传服务端（方案 §4.6）。
import { useCallback, useEffect, useState } from "react";
import {
  AlertTriangle,
  Check,
  Cloud,
  HardDrive,
  Image as ImageIcon,
  Laptop,
  Link2,
  Plus,
  RefreshCw,
  ShieldCheck,
  Trash2,
  X,
} from "lucide-react";
import type { Storage } from "@xingxing/core";
import {
  defaultProfile,
  emptyProfile,
  hostLabel,
  loadImgHostSettings,
  maskSecret,
  normalizeProfileForSave,
  profileSummary,
  saveImgHostSettings,
  validateProfile,
  type HostKind,
  type HostProfile,
  type ImgHostSettings,
} from "../imghost/config";
import { testProfileConnection } from "../imghost/clients";
import { currentPicgoAvailability } from "../imghost/transport";
import {
  asRecordStore,
  clearAttachmentCache,
  imgHostStats,
  migrateAttachments,
  retryPendingUploads,
  type ImgHostStats,
  type MigrationReport,
} from "../imghost/service";
import { formatBytes } from "../storage/manage";
import { humanizeError } from "../errors";

const KIND_ICON = {
  s3: <Cloud size={16} strokeWidth={1.8} />,
  lsky: <ImageIcon size={16} strokeWidth={1.8} />,
  custom: <Link2 size={16} strokeWidth={1.8} />,
  picgo: <Laptop size={16} strokeWidth={1.8} />,
} as const;

export default function ImgHostPane(props: {
  /** 联机时非 null：附件走服务端后端，本机配置不生效也不上传。 */
  linked: boolean;
  storage: unknown;
  workspaceId: string;
  toast: (msg: string) => void;
}) {
  const store =
    !props.linked && props.storage
      ? asRecordStore(props.storage as Storage)
      : null;
  const [settings, setSettings] = useState<ImgHostSettings>(() =>
    loadImgHostSettings(),
  );
  const [draft, setDraft] = useState<HostProfile | null>(null);
  const [draftIsNew, setDraftIsNew] = useState(false);
  const [busy, setBusy] = useState("");
  const [testResult, setTestResult] = useState<{
    profileId: string;
    ok: boolean;
    detail: string;
  } | null>(null);
  const [stats, setStats] = useState<ImgHostStats | null>(null);
  const [migrationTarget, setMigrationTarget] = useState<string>("local");
  const [migrationReport, setMigrationReport] =
    useState<MigrationReport | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const [ackFor, setAckFor] = useState<string | null>(null);

  const persist = (next: ImgHostSettings) => {
    setSettings(next);
    saveImgHostSettings(next);
  };

  const loadStats = useCallback(async () => {
    if (!store) return;
    try {
      setStats(await imgHostStats(store));
    } catch {
      setStats(null);
    }
  }, [store]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    void loadStats();
  }, [loadStats]);

  const currentDefault = defaultProfile(settings, props.workspaceId);
  // PicGo 只在桌面/本机形态可用；Web 联机/移动端明示原因（三期）
  const picgoAvailability = currentPicgoAvailability();

  const setDefault = (profile: HostProfile | null) => {
    if (profile?.kind === "picgo" && !picgoAvailability.available) {
      props.toast(picgoAvailability.reason);
      return;
    }
    // 外链启用强提示：图片即公开，确认后才设为默认（方案 §4.3/§5）
    if (
      profile &&
      profile.kind !== "s3" &&
      !settings.externalAcked &&
      ackFor !== profile.id
    ) {
      setAckFor(profile.id);
      return;
    }
    setAckFor(null);
    persist({
      ...settings,
      externalAcked:
        settings.externalAcked || (profile !== null && profile.kind !== "s3"),
      defaultByWorkspace: {
        ...settings.defaultByWorkspace,
        [props.workspaceId]: profile?.id ?? null,
      },
    });
    props.toast(
      profile
        ? `新图片将存入「${profile.name}」`
        : "新图片将存本地（默认）",
    );
  };

  const saveDraft = () => {
    if (!draft) return;
    const normalized = normalizeProfileForSave(draft);
    const problems = validateProfile(normalized);
    if (problems.length) {
      props.toast(problems.join("；"));
      return;
    }
    const profiles = draftIsNew
      ? [...settings.profiles, normalized]
      : settings.profiles.map((p) =>
          p.id === normalized.id ? normalized : p,
        );
    persist({ ...settings, profiles });
    setDraft(null);
    props.toast(`已保存「${normalized.name}」（凭据只存本机）`);
  };

  const deleteProfile = (profile: HostProfile) => {
    if (confirmDelete !== profile.id) {
      setConfirmDelete(profile.id);
      return;
    }
    const defaults = { ...settings.defaultByWorkspace };
    for (const ws of Object.keys(defaults)) {
      if (defaults[ws] === profile.id) defaults[ws] = null;
    }
    persist({
      ...settings,
      profiles: settings.profiles.filter((p) => p.id !== profile.id),
      defaultByWorkspace: defaults,
    });
    setConfirmDelete(null);
    if (draft?.id === profile.id) setDraft(null);
    props.toast(`已删除「${profile.name}」配置（图床上的图片不动）`);
  };

  const runTest = async (profile: HostProfile) => {
    setBusy(`test-${profile.id}`);
    setTestResult(null);
    try {
      const result = await testProfileConnection(
        normalizeProfileForSave(profile),
      );
      setTestResult({
        profileId: profile.id,
        ok: result.ok,
        detail: result.detail,
      });
    } catch (e) {
      setTestResult({
        profileId: profile.id,
        ok: false,
        detail: humanizeError(e, "测试连接失败"),
      });
    } finally {
      setBusy("");
    }
  };

  const runRetry = async () => {
    if (!store) return;
    setBusy("retry");
    try {
      const r = await retryPendingUploads(store, settings);
      props.toast(
        r.total === 0
          ? "没有待同步附件"
          : `补传完成 ${r.done}/${r.total}` +
              (r.failed.length ? `，仍失败 ${r.failed.length} 个` : ""),
      );
      await loadStats();
    } catch (e) {
      props.toast(humanizeError(e, "补传失败"));
    } finally {
      setBusy("");
    }
  };

  const runClearCache = async () => {
    if (!store) return;
    setBusy("cache");
    try {
      const r = await clearAttachmentCache(store);
      props.toast(
        r.count
          ? `已清本地缓存 ${r.count} 个（${formatBytes(r.bytes)}），图床原件不动`
          : "没有可清的本地缓存",
      );
      await loadStats();
    } catch (e) {
      props.toast(humanizeError(e, "清缓存失败"));
    } finally {
      setBusy("");
    }
  };

  const runMigration = async () => {
    if (!store) return;
    const target =
      migrationTarget === "local"
        ? null
        : (settings.profiles.find((p) => p.id === migrationTarget) ?? null);
    if (migrationTarget !== "local" && !target) {
      props.toast("先选迁移目标图床");
      return;
    }
    if (target?.kind === "picgo" && !picgoAvailability.available) {
      props.toast(picgoAvailability.reason);
      return;
    }
    if (
      target &&
      target.kind !== "s3" &&
      !settings.externalAcked &&
      ackFor !== target.id
    ) {
      setAckFor(target.id);
      props.toast("迁移到外链前请先确认公开提示");
      return;
    }
    setBusy("migrate");
    setMigrationReport(null);
    try {
      const pages = await store.listPages(props.workspaceId);
      const report = await migrateAttachments(
        store,
        props.workspaceId,
        pages,
        target,
        settings,
      );
      setMigrationReport(report);
      props.toast(
        `迁移完成：${report.migrated} 个` +
          (report.inlineConverted
            ? `，旧内嵌图转换 ${report.inlineConverted} 张`
            : "") +
          (report.failed.length
            ? `，失败 ${report.failed.length} 个（可再次触发续跑）`
            : ""),
      );
      await loadStats();
    } catch (e) {
      props.toast(humanizeError(e, "迁移失败"));
    } finally {
      setBusy("");
    }
  };

  const field = (
    label: string,
    value: string,
    onChange: (v: string) => void,
    opts: {
      placeholder?: string;
      type?: string;
      hint?: string;
      testId?: string;
    } = {},
  ) => (
    <label className="imghost-field">
      <span>{label}</span>
      <input
        type={opts.type ?? "text"}
        value={value}
        placeholder={opts.placeholder}
        data-testid={opts.testId}
        autoComplete="off"
        spellCheck={false}
        onChange={(e) => onChange(e.target.value)}
      />
      {opts.hint && <small>{opts.hint}</small>}
    </label>
  );

  const patchDraft = (patch: Partial<HostProfile>) =>
    setDraft((d) => (d ? { ...d, ...patch } : d));

  return (
    <div data-testid="imghost-pane" className="imghost-pane">
      <p className="share-hint">
        单机模式的图片/附件可以存到你自己的 S3 兼容对象存储（R2、OSS、
        COS、MinIO）、图床外链（兰空、自定义接口），或经本机 PicGo/
        PicList 转传到它已配置的图床（凭据由 PicGo 自管，这里零保管）。
        正文永远只写附件引用，
        换图床、迁回本地都不用改文。出厂默认存本地，不配置行为不变。
      </p>
      <p className="share-hint imghost-cred-note">
        <ShieldCheck size={14} />
        密钥与 Token 只存这台设备，永不上传服务端，绑定服务端也不会随同步带走。
        建议用只能写指定桶/前缀的受限子账号。PicGo 配置只存本地服务地址，
        不保管任何图床凭据。
      </p>
      {props.linked && (
        <p className="share-hint imghost-warn">
          <AlertTriangle size={14} />
          当前已连接服务端：附件走服务端存储后端（管理员在服务端环境变量
          配置 S3），这里的本机图床配置不生效、也不会上传。解绑回单机后恢复。
        </p>
      )}

      {!picgoAvailability.available && (
        <p className="share-hint imghost-warn" data-testid="imghost-picgo-unavailable">
          <AlertTriangle size={14} />
          {picgoAvailability.reason}
        </p>
      )}

      {/* 默认策略 */}
      <div className="share-label-row">
        <span className="share-label">本工作区新图片存到</span>
        <select
          className="imghost-select"
          aria-label="工作区默认图床"
          data-testid="imghost-default-select"
          value={currentDefault?.id ?? ""}
          onChange={(e) => {
            const id = e.target.value;
            setDefault(
              id
                ? (settings.profiles.find((p) => p.id === id) ?? null)
                : null,
            );
          }}
        >
          <option value="">本地（默认）</option>
          {settings.profiles.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}（{hostLabel(p.kind)}）
            </option>
          ))}
        </select>
      </div>
      {currentDefault && currentDefault.kind !== "s3" && (
        <p className="share-hint imghost-warn" data-testid="imghost-external-warn">
          <AlertTriangle size={14} />
          外链模式下图片是公开链接：知道链接的人都能看，私有/受限页面
          的图片会自动分流本地或 S3，不走外链。纯外链（关双写）离线无图。
        </p>
      )}
      {currentDefault?.kind === "s3" && currentDefault.publicUrl && (
        <p className="share-hint imghost-warn">
          <AlertTriangle size={14} />
          已填公开直链：知道链接的人都能看。私有桶请清空公开直链，
          读取会走预签名短时链接。
        </p>
      )}
      {ackFor && (
        <div className="imghost-ack" data-testid="imghost-ack">
          <p>
            <AlertTriangle size={15} />
            外链图床的图片是<strong>公开链接</strong>：任何拿到链接的人都能
            查看，图床停运或改规则图片也会失效。双写留底默认开，本地始终
            留一份，失效可切回。私有/受限页面的图片不会走外链。
          </p>
          <div className="imghost-actions">
            <button
              className="primary-btn small"
              data-testid="imghost-ack-confirm"
              onClick={() => {
                const profile = settings.profiles.find((p) => p.id === ackFor);
                if (profile) setDefault(profile);
              }}
            >
              我知道图片会公开，启用外链
            </button>
            <button className="ghost-btn small" onClick={() => setAckFor(null)}>
              取消
            </button>
          </div>
        </div>
      )}

      <div className="share-label-row">
        <span className="share-label">双写留底（本地缓存副本）</span>
        <button
          className={"switch" + (settings.keepLocalCopy ? " on" : "")}
          role="switch"
          aria-checked={settings.keepLocalCopy}
          aria-label="双写留底开关"
          data-testid="imghost-keep-local"
          onClick={() =>
            persist({ ...settings, keepLocalCopy: !settings.keepLocalCopy })
          }
        >
          <span />
        </button>
      </div>
      <p className="share-hint">
        默认开：上传图床后本机仍留一份，离线可看、外链失效可切回。
        关掉则纯外置省空间，离线看不到图（缓存可随时在下方清理）。
      </p>
      <div className="share-label-row">
        <span className="share-label">导出 ZIP 保留外链不打包</span>
        <button
          className={"switch" + (settings.exportKeepExternal ? " on" : "")}
          role="switch"
          aria-checked={settings.exportKeepExternal}
          aria-label="导出保留外链开关"
          data-testid="imghost-export-keep"
          onClick={() =>
            persist({
              ...settings,
              exportKeepExternal: !settings.exportKeepExternal,
            })
          }
        >
          <span />
        </button>
      </div>
      <p className="share-hint">
        默认关：导出时把外置附件下载打包进 assets/，失败逐项附报告。
        打开后 Markdown 里保留外链/公开直链，不下载图片。
      </p>

      {/* 配置列表 */}
      <div className="share-label-row">
        <span className="share-label">图床配置</span>
        <span className="imghost-add-row">
          {(["s3", "lsky", "custom", "picgo"] as HostKind[]).map((kind) => (
            <button
              key={kind}
              className="ghost-btn small"
              data-testid={`imghost-add-${kind}`}
              onClick={() => {
                setDraft(emptyProfile(kind));
                setDraftIsNew(true);
                setTestResult(null);
              }}
            >
              <Plus size={13} />
              {kind === "s3"
                ? "S3"
                : kind === "lsky"
                  ? "兰空"
                  : kind === "picgo"
                    ? "PicGo"
                    : "自定义"}
            </button>
          ))}
        </span>
      </div>
      {settings.profiles.length === 0 && !draft && (
        <p className="share-hint">
          还没有图床配置。添加一套后设为本工作区默认，新图片就会存过去；
          存量图片可用下方迁移批量搬。
        </p>
      )}
      <div className="imghost-cards">
        {settings.profiles.map((profile) => {
          const isDefault = currentDefault?.id === profile.id;
          const secret =
            profile.kind === "s3"
              ? profile.secretKey
              : profile.kind === "lsky"
                ? profile.token
                : "";
          return (
            <div
              className={"imghost-card" + (isDefault ? " is-default" : "")}
              key={profile.id}
              data-testid={`imghost-card-${profile.kind}`}
            >
              <span className="imghost-card-icon">{KIND_ICON[profile.kind]}</span>
              <span className="imghost-card-meta">
                <span className="imghost-card-name">
                  {profile.name}
                  {isDefault && <em className="imghost-badge">本工作区默认</em>}
                  <em className="imghost-badge subtle">
                    {hostLabel(profile.kind)}
                  </em>
                  {profile.kind === "picgo" &&
                    !picgoAvailability.available && (
                      <em className="imghost-badge subtle">当前形态不可用</em>
                    )}
                </span>
                <span className="imghost-card-sub">
                  {profileSummary(profile)}
                  {secret ? ` · 凭据 ${maskSecret(secret)}` : ""}
                </span>
                {testResult?.profileId === profile.id && (
                  <span
                    className={
                      "imghost-test-result" + (testResult.ok ? " ok" : " bad")
                    }
                    data-testid="imghost-test-result"
                  >
                    {testResult.ok ? <Check size={13} /> : <X size={13} />}
                    {testResult.detail}
                  </span>
                )}
              </span>
              <span className="imghost-card-actions">
                {!isDefault && (
                  <button
                    className="ghost-btn small"
                    onClick={() => setDefault(profile)}
                  >
                    设为默认
                  </button>
                )}
                <button
                  className="ghost-btn small"
                  disabled={Boolean(busy)}
                  onClick={() => void runTest(profile)}
                >
                  {busy === `test-${profile.id}` ? "测试中…" : "测试连接"}
                </button>
                <button
                  className="ghost-btn small"
                  onClick={() => {
                    setDraft({ ...profile });
                    setDraftIsNew(false);
                    setTestResult(null);
                  }}
                >
                  编辑
                </button>
                <button
                  className={
                    confirmDelete === profile.id
                      ? "primary-btn small danger"
                      : "icon-btn"
                  }
                  aria-label={`删除 ${profile.name}`}
                  title="删除配置（图床上的图片不动）"
                  onClick={() => deleteProfile(profile)}
                >
                  {confirmDelete === profile.id ? (
                    "确认删除？"
                  ) : (
                    <Trash2 size={15} />
                  )}
                </button>
              </span>
            </div>
          );
        })}
      </div>

      {/* 编辑表单 */}
      {draft && (
        <div className="imghost-form" data-testid="imghost-form">
          <div className="imghost-form-head">
            <span>
              {draftIsNew ? "添加" : "编辑"}
              {hostLabel(draft.kind)}
            </span>
            <button
              className="icon-btn"
              aria-label="关闭编辑"
              onClick={() => setDraft(null)}
            >
              <X size={15} />
            </button>
          </div>
          <div className="imghost-grid">
            {field("名称", draft.name, (v) => patchDraft({ name: v }), {
              testId: "imghost-field-name",
            })}
            {draft.kind === "s3" && (
              <>
                {field(
                  "Endpoint",
                  draft.endpoint,
                  (v) => patchDraft({ endpoint: v }),
                  {
                    placeholder:
                      "https://<account>.r2.cloudflarestorage.com",
                    hint: "AWS S3 可留空；MinIO 填 http://主机:9000。浏览器版需桶配 CORS，桌面版直连不受限。",
                    testId: "imghost-field-endpoint",
                  },
                )}
                {field("Bucket", draft.bucket, (v) => patchDraft({ bucket: v }), {
                  testId: "imghost-field-bucket",
                })}
                {field("Region", draft.region, (v) => patchDraft({ region: v }), {
                  hint: "R2 填 auto；OSS/COS 填桶所在地域。",
                  testId: "imghost-field-region",
                })}
                {field(
                  "Access Key",
                  draft.accessKey,
                  (v) => patchDraft({ accessKey: v }),
                  { testId: "imghost-field-access" },
                )}
                {field(
                  "Secret Key",
                  draft.secretKey,
                  (v) => patchDraft({ secretKey: v }),
                  {
                    type: "password",
                    placeholder: draft.secretKey
                      ? maskSecret(draft.secretKey)
                      : "",
                    testId: "imghost-field-secret",
                  },
                )}
                {field(
                  "公开直链前缀（可选）",
                  draft.publicUrl,
                  (v) => patchDraft({ publicUrl: v }),
                  {
                    placeholder: "https://img.example.com",
                    hint: "填了读取走直链，知道链接的人都能看；私有桶不要填。",
                    testId: "imghost-field-public",
                  },
                )}
                <label className="imghost-field">
                  <span>寻址方式</span>
                  <select
                    className="imghost-select"
                    value={draft.pathStyle}
                    onChange={(e) =>
                      patchDraft({
                        pathStyle: e.target.value as HostProfile["pathStyle"],
                      })
                    }
                  >
                    <option value="auto">自动判定</option>
                    <option value="path">Path-style（endpoint/桶/key）</option>
                    <option value="virtual">
                      Virtual-hosted（桶.endpoint/key）
                    </option>
                  </select>
                </label>
                {field(
                  "对象前缀（可选）",
                  draft.prefix,
                  (v) => patchDraft({ prefix: v }),
                  { placeholder: "xingxing/" },
                )}
              </>
            )}
            {draft.kind === "lsky" && (
              <>
                {field(
                  "兰空站点地址",
                  draft.baseUrl,
                  (v) => patchDraft({ baseUrl: v }),
                  {
                    placeholder: "https://img.example.com",
                    hint: "走 POST /api/v1/upload，返回 data.links.url。",
                    testId: "imghost-field-baseurl",
                  },
                )}
                {field("API Token", draft.token, (v) => patchDraft({ token: v }), {
                  type: "password",
                  placeholder: draft.token ? maskSecret(draft.token) : "",
                  hint: "在兰空后台「接口」里生成。",
                  testId: "imghost-field-token",
                })}
                {field(
                  "存储策略 ID（可选）",
                  draft.strategyId,
                  (v) => patchDraft({ strategyId: v }),
                )}
              </>
            )}
            {draft.kind === "picgo" && (
              <>
                {field(
                  "PicGo 本地服务地址",
                  draft.picgoUrl,
                  (v) => patchDraft({ picgoUrl: v }),
                  {
                    placeholder: "http://127.0.0.1:36677",
                    hint: "PicGo/PicList 默认 127.0.0.1:36677，在 PicGo 设置里改过端口/地址才需要改这里。上传走 POST /upload（multipart），用 PicGo 当前默认图床，凭据由 PicGo 自管。",
                    testId: "imghost-field-picgourl",
                  },
                )}
                {!picgoAvailability.available && (
                  <p className="share-hint imghost-warn">
                    <AlertTriangle size={14} />
                    {picgoAvailability.reason}
                    配置可以先保存，回桌面端即可使用。
                  </p>
                )}
              </>
            )}
            {draft.kind === "custom" && (
              <>
                {field(
                  "上传接口 URL",
                  draft.uploadUrl,
                  (v) => patchDraft({ uploadUrl: v }),
                  {
                    placeholder: "https://example.com/api/upload",
                    testId: "imghost-field-uploadurl",
                  },
                )}
                {field(
                  "文件字段名",
                  draft.fieldName,
                  (v) => patchDraft({ fieldName: v }),
                  { placeholder: "file", testId: "imghost-field-fieldname" },
                )}
                {field(
                  "JSON 路径（图片 URL）",
                  draft.jsonPath,
                  (v) => patchDraft({ jsonPath: v }),
                  {
                    placeholder: "data.url",
                    hint: "如 data.links.url、data[0].url。",
                    testId: "imghost-field-jsonpath",
                  },
                )}
                <label className="imghost-field wide">
                  <span>请求头（每行一条 Name: value）</span>
                  <textarea
                    value={draft.headersText}
                    placeholder={"Authorization: Bearer xxx"}
                    rows={2}
                    spellCheck={false}
                    data-testid="imghost-field-headers"
                    onChange={(e) =>
                      patchDraft({ headersText: e.target.value })
                    }
                  />
                </label>
                <label className="imghost-field wide">
                  <span>额外表单字段（每行一条 key=value）</span>
                  <textarea
                    value={draft.extraFieldsText}
                    placeholder={"album_id=1"}
                    rows={2}
                    spellCheck={false}
                    onChange={(e) =>
                      patchDraft({ extraFieldsText: e.target.value })
                    }
                  />
                </label>
              </>
            )}
          </div>
          {draft.kind !== "s3" && (
            <p className="share-hint imghost-warn">
              <AlertTriangle size={14} />
              外链图床的图片是公开链接。测试连接会
              {draft.kind === "picgo"
                ? "先探活 PicGo 本地服务，再真上传一张小图"
                : "真上传一张小图"}
              ，测试图会留在图床上（无标准删除接口）。
            </p>
          )}
          <div className="imghost-actions">
            <button
              className="primary-btn small"
              data-testid="imghost-save"
              onClick={saveDraft}
            >
              保存配置
            </button>
            <button
              className="ghost-btn small"
              disabled={Boolean(busy)}
              data-testid="imghost-test-draft"
              onClick={() => void runTest(draft)}
            >
              {busy === `test-${draft.id}` ? "测试中…" : "测试连接"}
            </button>
            <button className="ghost-btn small" onClick={() => setDraft(null)}>
              取消
            </button>
          </div>
          {testResult?.profileId === draft.id && (
            <p
              className={
                "imghost-test-result" + (testResult.ok ? " ok" : " bad")
              }
              data-testid="imghost-test-result"
            >
              {testResult.ok ? <Check size={13} /> : <X size={13} />}
              {testResult.detail}
            </p>
          )}
        </div>
      )}

      {/* 状态与维护（单机） */}
      {store && (
        <>
          <div className="share-label-row">
            <span className="share-label">附件分布与维护</span>
            <button
              className="ghost-btn small"
              onClick={() => void loadStats()}
            >
              <RefreshCw size={13} /> 刷新
            </button>
          </div>
          {stats ? (
            <p className="share-hint" data-testid="imghost-stats">
              本地 {stats.backends.local.count} 个（
              {formatBytes(stats.backends.local.bytes)}）、S3{" "}
              {stats.backends.s3.count} 个（
              {formatBytes(stats.backends.s3.bytes)}）、外链{" "}
              {stats.backends.external.count} 个（
              {formatBytes(stats.backends.external.bytes)}）
              {stats.pending.count > 0
                ? `；待同步 ${stats.pending.count} 个（${formatBytes(stats.pending.bytes)}）`
                : ""}
              ；本地缓存副本 {stats.cache.count} 个（
              {formatBytes(stats.cache.bytes)}）。
            </p>
          ) : (
            <p className="share-hint">正在盘点附件…</p>
          )}
          <div className="imghost-actions">
            <button
              className="ghost-btn small"
              disabled={Boolean(busy)}
              data-testid="imghost-retry"
              onClick={() => void runRetry()}
            >
              <RefreshCw size={13} />
              {busy === "retry" ? "补传中…" : "重试待同步"}
            </button>
            <button
              className="ghost-btn small"
              disabled={Boolean(busy)}
              data-testid="imghost-clear-cache"
              onClick={() => void runClearCache()}
            >
              <HardDrive size={13} />
              {busy === "cache" ? "清理中…" : "清本地缓存副本"}
            </button>
          </div>
          <div className="share-label-row">
            <span className="share-label">批量迁移存量附件</span>
          </div>
          <p className="share-hint">
            逐个校验哈希后切换存放位置，失败逐项报告、可再次触发续跑；
            不先删源（迁回本地不删图床原件）。旧正文内嵌图会先转成附件。
            私有/受限页引用的图片不会迁往外链。
          </p>
          <div className="imghost-actions">
            <select
              className="imghost-select"
              aria-label="迁移目标"
              data-testid="imghost-migrate-target"
              value={migrationTarget}
              onChange={(e) => setMigrationTarget(e.target.value)}
            >
              <option value="local">迁回本地</option>
              {settings.profiles.map((p) => (
                <option key={p.id} value={p.id}>
                  迁往「{p.name}」
                </option>
              ))}
            </select>
            <button
              className="primary-btn small"
              disabled={Boolean(busy)}
              data-testid="imghost-migrate-run"
              onClick={() => void runMigration()}
            >
              {busy === "migrate" ? "迁移中…" : "开始迁移"}
            </button>
          </div>
          {migrationReport && (
            <div className="imghost-report" data-testid="imghost-migrate-report">
              <p>
                迁移 {migrationReport.migrated} 个、跳过{" "}
                {migrationReport.skipped} 个
                {migrationReport.inlineConverted
                  ? `、旧内嵌图转换 ${migrationReport.inlineConverted} 张`
                  : ""}
                、失败 {migrationReport.failed.length} 个。
              </p>
              {migrationReport.failed.length > 0 && (
                <ul>
                  {migrationReport.failed.slice(0, 10).map((f) => (
                    <li key={f.id}>
                      attachment:{f.id.slice(0, 12)}…：{f.error}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
}
