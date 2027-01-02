// 设置页存储用量面板（性能专项第2段C）：分类占用条 + 一键清理 +
// 自动清理开关 + 索引重建入口。联机走服务端 API（管理员权限），
// 单机走本机 IDB/SQLite 估算并注明口径。
import { useCallback, useEffect, useState } from "react";
import { Database, HardDrive, RefreshCw, Trash2 } from "lucide-react";
import type { ApiStorage } from "../storage/api";
import { DataLocationSection } from "./DataLocation";
import {
  clearLocalVectorIndex,
  formatBytes,
  hasLocalStorageOps,
  saveLocalStorageSettings,
  withTimeout,
  type AttachmentMigrationJob,
  type StorageCleanupOptions,
  type StorageCleanupResult,
  type StorageSettings,
  type StorageStats,
} from "../storage/manage";

const BAR_COLORS = [
  "#b03a2e", "#c96f2e", "#c9a227", "#5b8c5a", "#2e7d6b", "#2e6da4",
  "#5b5ea6", "#8e5ea2", "#a65e7e", "#7a6a53", "#5a7a8c", "#999999",
];

export default function StoragePane(props: {
  api: ApiStorage | null;
  /** 单机存储实现（IDB/Tauri，带存储管理操作）；联机时忽略。 */
  storage: unknown;
  workspaceId: string;
  toast: (msg: string) => void;
  onChanged?: () => void;
}) {
  const { api, workspaceId } = props;
  const local = !api && hasLocalStorageOps(props.storage) ? props.storage : null;
  const [stats, setStats] = useState<StorageStats | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState("");
  const [confirmKey, setConfirmKey] = useState("");
  const [cleanTrash, setCleanTrash] = useState(true);
  const [cleanOrphans, setCleanOrphans] = useState(true);
  const [cleanSnapshots, setCleanSnapshots] = useState(false);
  const [cleanReclaim, setCleanReclaim] = useState(false);
  const [migration, setMigration] = useState<AttachmentMigrationJob | null>(null);
  const [snapshotDays, setSnapshotDays] = useState(90);
  const [settings, setSettings] = useState<StorageSettings>({
    snapshotRetentionDays: null,
  });
  const [snapRetDays, setSnapRetDays] = useState(90);

  const [loadSeconds, setLoadSeconds] = useState(0);
  const [persistNote, setPersistNote] = useState("");
  const load = useCallback(async (force = false) => {
    setError("");
    setLoadSeconds(0);
    const ticker = setInterval(() => setLoadSeconds((v) => v + 1), 1000);
    try {
      const s = await withTimeout(
        api
          ? api.call<{ storage: StorageStats }>(
              "GET",
              `/api/workspaces/${workspaceId}/storage${force ? "?force=1" : ""}`,
            ).then((r) => r.storage)
          : local
            ? local.storageStats(workspaceId, { force })
            : Promise.resolve(null),
        35000,
        "盘点存储占用",
      );
      if (!s) throw new Error("当前模式不支持存储盘点");
      setStats(s);
      setSettings(s.settings);
      if (s.settings.snapshotRetentionDays) {
        setSnapRetDays(s.settings.snapshotRetentionDays);
      }
    } catch (e) {
      const status = (e as { status?: number }).status;
      setError(status === 403
        ? "需要工作区管理员权限才能查看与清理存储。"
        : `盘点失败：${(e as Error).message}`);
    } finally {
      clearInterval(ticker);
    }
  }, [api, local, workspaceId]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { void load(); }, [load]);

  const describeResult = (r: StorageCleanupResult): string => {
    const parts: string[] = [];
    if (r.trash) parts.push(`回收站彻底删除 ${r.trash.pages} 页`);
    if (r.orphans) parts.push(`孤儿附件回收 ${r.orphans.count} 个（${formatBytes(r.orphans.bytes)}）`);
    if (r.snapshots) parts.push(`过期快照解除 ${r.snapshots.pages} 页`);
    if (r.reclaimed && (r.reclaimed.localFilesRemoved || r.reclaimed.objectsRemoved)) {
      parts.push(
        `回收已迁移源副本 ${r.reclaimed.localFilesRemoved + r.reclaimed.objectsRemoved} 份（${formatBytes(r.reclaimed.bytes)}）`,
      );
    }
    return parts.length ? parts.join("，") : "没有可清理的内容";
  };

  /** 附件后端迁移：管理员触发后台批量，轮询到完成刷新盘点。 */
  const runMigration = async (direction: "toS3" | "toLocal") => {
    if (!api) return;
    setBusy(`migrate-${direction}`);
    try {
      const out = await api.call<{ job: AttachmentMigrationJob }>(
        "POST",
        `/api/workspaces/${workspaceId}/storage/migrate-attachments`,
        { direction },
      );
      setMigration(out.job);
      let job = out.job;
      while (job.status === "running") {
        await new Promise((r) => setTimeout(r, 1000));
        const next = await api.call<{ job: AttachmentMigrationJob | null }>(
          "GET",
          `/api/workspaces/${workspaceId}/storage/migrate-attachments`,
        );
        if (!next.job) break;
        job = next.job;
        setMigration(job);
      }
      props.toast(
        `附件迁移${direction === "toS3" ? "到 S3" : "回本地"}完成：` +
          `迁移 ${job.migrated} 个，跳过 ${job.skipped} 个` +
          (job.failed.length ? `，失败 ${job.failed.length} 个（可再次触发续跑）` : ""),
      );
      await load();
      props.onChanged?.();
    } catch (e) {
      props.toast((e as Error).message);
    } finally {
      setBusy("");
      setConfirmKey("");
    }
  };

  const runCleanup = async () => {
    const opts: StorageCleanupOptions = {
      trash: cleanTrash,
      orphanAttachments: cleanOrphans,
      // 面板经二次确认，孤儿不走 24 小时宽限
      orphanGraceHours: 0,
      expiredSnapshots: cleanSnapshots,
      snapshotMaxAgeDays: snapshotDays,
      reclaimMigratedSources: cleanReclaim,
    };
    setBusy("cleanup");
    try {
      const out = api
        ? await api.call<{ result: StorageCleanupResult; storage: StorageStats }>(
            "POST", `/api/workspaces/${workspaceId}/storage/cleanup`, opts,
          )
        : await local!.storageCleanup(workspaceId, opts);
      setStats(out.storage);
      props.toast(describeResult(out.result));
      props.onChanged?.();
    } catch (e) {
      props.toast((e as Error).message);
    } finally {
      setBusy("");
      setConfirmKey("");
    }
  };

  const saveSettings = async () => {
    setBusy("settings");
    try {
      if (api) {
        const out = await api.call<{
          settings: StorageSettings;
          expired: { pages: number } | null;
          storage: StorageStats;
        }>("PUT", `/api/workspaces/${workspaceId}/storage/settings`, settings);
        setStats(out.storage);
        setSettings(out.settings);
        props.toast(out.expired?.pages
          ? `已保存，立即解除过期快照 ${out.expired.pages} 页`
          : "自动清理设置已保存");
      } else if (local) {
        saveLocalStorageSettings(settings);
        const out = await local.storageCleanup(workspaceId, {
          expiredSnapshots: settings.snapshotRetentionDays !== null,
          snapshotMaxAgeDays: settings.snapshotRetentionDays ?? undefined,
          orphanAttachments: settings.snapshotRetentionDays !== null,
          orphanGraceHours: 24,
        });
        setStats(out.storage);
        props.toast("自动清理设置已保存（单机在每次打开应用时执行）");
      }
      props.onChanged?.();
    } catch (e) {
      props.toast((e as Error).message);
    } finally {
      setBusy("");
    }
  };

  const rebuildSearch = async () => {
    setBusy("search");
    try {
      if (api) {
        const out = await api.call<{ pages: number; ms: number; storage: StorageStats }>(
          "POST", `/api/workspaces/${workspaceId}/storage/rebuild-index`,
          { kind: "search" },
        );
        setStats(out.storage);
        props.toast(`搜索索引已重建：${out.pages} 页，${(out.ms / 1000).toFixed(1)} 秒`);
      } else if (local) {
        const out = await local.rebuildSearchIndex(workspaceId);
        props.toast(`搜索索引已重建：${out.pages} 页，${(out.ms / 1000).toFixed(1)} 秒`);
        await load();
      }
    } catch (e) {
      props.toast((e as Error).message);
    } finally {
      setBusy("");
    }
  };

  const rebuildVectors = async () => {
    setBusy("vectors");
    try {
      if (api) {
        const out = await api.call<{ clearedChunks: number; storage: StorageStats }>(
          "POST", `/api/workspaces/${workspaceId}/storage/rebuild-index`,
          { kind: "embeddings" },
        );
        setStats(out.storage);
        props.toast(`已清空 ${out.clearedChunks} 个向量块，请到 AI 问答面板重新建索引`);
      } else {
        const cleared = await clearLocalVectorIndex();
        props.toast(`已清空本机 ${cleared} 个向量块，请到 AI 问答面板重新建索引`);
        await load();
      }
    } catch (e) {
      props.toast((e as Error).message);
    } finally {
      setBusy("");
      setConfirmKey("");
    }
  };

  const confirmButton = (
    key: string,
    label: string,
    onRun: () => void,
    testId: string,
  ) => (
    <button
      className={confirmKey === key ? "primary-btn small danger" : "ghost-btn small"}
      data-testid={testId}
      disabled={Boolean(busy)}
      onClick={() => {
        if (confirmKey === key) onRun();
        else setConfirmKey(key);
      }}
    >
      <Trash2 size={14} />
      {busy === key ? "处理中…" : confirmKey === key ? "确认执行？不可恢复" : label}
    </button>
  );

  if (error) {
    return (
      <div data-testid="storage-pane">
        {!api && <DataLocationSection toast={props.toast} />}
        <p className="share-hint">{error}</p>
        <button className="ghost-btn small" onClick={() => void load()}>
          <RefreshCw size={14} /> 重试
        </button>
      </div>
    );
  }
  if (!stats) {
    return (
      <div data-testid="storage-pane">
        {!api && <DataLocationSection toast={props.toast} />}
        <p className="share-hint" data-testid="storage-loading">
          正在盘点存储占用…{loadSeconds > 0 ? `（已等待 ${loadSeconds} 秒）` : ""}

        </p>
      </div>
    );
  }

  const maxBytes = Math.max(1, ...stats.categories.map((c) => c.bytes));
  return (
    <div data-testid="storage-pane">
      {!api && <DataLocationSection toast={props.toast} />}
      <div className="storage-total">
        <HardDrive size={16} />
        <span>总占用 {formatBytes(stats.totalBytes)}</span>
        <span className="storage-mode-note">
          {stats.mode === "linked"
            ? "服务端"
            : "单机估算"}
        </span>
      </div>
      {stats.statsAt != null && (
        <p className="share-hint" data-testid="storage-stats-at">
          盘点于 {new Date(stats.statsAt).toLocaleString("zh-CN")}
          {stats.statsStale ? "（刷新中）" : ""}
        </p>
      )}
      {stats.mode === "local" && stats.estimateUsage != null && (
        <p className="share-hint" data-testid="storage-quota">
          浏览器存储估算：已用 {formatBytes(stats.estimateUsage)}
          {stats.estimateQuota
            ? ` / 配额 ${formatBytes(stats.estimateQuota)}（${Math.min(100, (stats.estimateUsage / stats.estimateQuota) * 100).toFixed(1)}%）`
            : ""}
          {stats.estimateQuota && stats.estimateUsage / stats.estimateQuota > 0.8
            ? "。配额快满了，导出备份或绑定服务端。"
            : ""}
        </p>
      )}
      {stats.mode === "local" && stats.persisted != null && (
        <p className="share-hint" data-testid="storage-persist">
          {stats.persisted
            ? "持久化存储已授权。"
            : "持久化存储未授权，浏览器可能回收本机数据。"}
          {!stats.persisted && (
            <button
              className="ghost-btn small"
              data-testid="storage-persist-request"
              onClick={async () => {
                const ok = await navigator.storage?.persist?.().catch(() => false);
                setPersistNote(
                  ok ? "已授权。" : "浏览器未批准，建议定期导出备份。",
                );
                if (ok) void load(true);
              }}
            >
              申请持久化
            </button>
          )}
          {persistNote && <span> {persistNote}</span>}
        </p>
      )}
      <div className="storage-categories">
        {stats.categories.map((c, i) => (
          <div className="storage-cat" key={c.key} data-testid={`storage-cat-${c.key}`}>
            <span className="storage-cat-label">{c.label}</span>
            <span className="storage-cat-bar">
              <span
                style={{
                  width: `${Math.max(c.bytes ? 1.5 : 0, (c.bytes / maxBytes) * 100)}%`,
                  background: BAR_COLORS[i % BAR_COLORS.length],
                }}
              />
            </span>
            <span className="storage-cat-bytes">
              {formatBytes(c.bytes)}
              {c.count > 0 ? ` · ${c.count}` : ""}
            </span>
          </div>
        ))}
      </div>
      {stats.tables && stats.dbTotalBytes != null && (
        <p className="share-hint">
          服务端全库 {formatBytes(stats.dbTotalBytes)}；最大表：
          {stats.tables.slice(0, 3)
            .map((t) => `${t.name} ${formatBytes(t.totalBytes)}`)
            .join("、")}
        </p>
      )}

      {api && stats.attachmentBackends && (
        <>
          <div className="share-label-row">
            <span className="share-label">附件存储后端</span>
          </div>
          <p className="share-hint" data-testid="storage-attachment-backends">
            {stats.attachmentBackends.s3Configured
              ? `S3 已启用${stats.attachmentBackends.s3PublicUrl ? "（公开直链）" : "（私有桶）"}。`
              : "附件存服务端本地。配 S3_BUCKET 等环境变量启用 S3。"}
            {" "}本地 {stats.attachmentBackends.backends.local.count} 个（
            {formatBytes(stats.attachmentBackends.backends.local.bytes)}）、
            S3 {stats.attachmentBackends.backends.s3.count} 个（
            {formatBytes(stats.attachmentBackends.backends.s3.bytes)}）
            {stats.attachmentBackends.backends.external.count > 0
              ? `、外链 ${stats.attachmentBackends.backends.external.count} 个`
              : ""}
            。
          </p>
          {stats.attachmentBackends.pending.count > 0 && (
            <p className="share-hint">
              {stats.attachmentBackends.pending.count} 个附件待补传 S3（
              {formatBytes(stats.attachmentBackends.pending.bytes)}）。
            </p>
          )}
          {stats.attachmentBackends.s3Configured && (
            <div className="storage-clean-opts">
              <button
                className="ghost-btn small" data-testid="storage-migrate-to-s3"
                disabled={Boolean(busy)}
                onClick={() => void runMigration("toS3")}
              >
                <HardDrive size={14} />
                {busy === "migrate-toS3" ? "迁移中…" : "本地附件迁移到 S3"}
              </button>
              <button
                className="ghost-btn small" data-testid="storage-migrate-to-local"
                disabled={Boolean(busy)}
                onClick={() => void runMigration("toLocal")}
              >
                <HardDrive size={14} />
                {busy === "migrate-toLocal" ? "迁移中…" : "S3 附件迁回本地"}
              </button>
            </div>
          )}
          {migration && (
            <p className="share-hint">
              最近迁移（{migration.direction === "toS3" ? "到 S3" : "回本地"}）：
              {migration.status === "running"
                ? `进行中 ${migration.processed}/${migration.total}`
                : `迁移 ${migration.migrated} 个、跳过 ${migration.skipped} 个、失败 ${migration.failed.length} 个`}
。
            </p>
          )}
        </>
      )}

      <div className="share-label-row">
        <span className="share-label">一键清理</span>
      </div>
      <div className="storage-clean-opts">
        <label className="check-label">
          <input type="checkbox" checked={cleanTrash}
            onChange={(e) => setCleanTrash(e.target.checked)} />
          清空回收站
        </label>
        <label className="check-label">
          <input type="checkbox" checked={cleanOrphans}
            onChange={(e) => setCleanOrphans(e.target.checked)} />
          回收孤儿附件
        </label>
        {api && (
          <label className="check-label">
            <input type="checkbox" checked={cleanReclaim}
              onChange={(e) => setCleanReclaim(e.target.checked)} />
            回收已迁移附件的源副本
          </label>
        )}
        <label className="check-label">
          <input type="checkbox" checked={cleanSnapshots}
            onChange={(e) => setCleanSnapshots(e.target.checked)} />
          过期剪藏快照（超过
          <input
            className="storage-days" type="number" min={0} max={3650}
            aria-label="快照过期天数" value={snapshotDays}
            onChange={(e) => setSnapshotDays(Number(e.target.value) || 0)}
          />
          天）
        </label>
      </div>
      <p className="share-hint">
        清理不可恢复。
      </p>
      {confirmButton("cleanup", "一键清理", () => void runCleanup(), "storage-cleanup-btn")}

      <div className="share-label-row">
        <span className="share-label">自动清理</span>
      </div>
      <p className="share-hint">
        回收站自动清理：{stats.trashRetentionDays
          ? `保留 ${stats.trashRetentionDays} 天，超期自动彻底删除`
          : "已关闭"}（{api ? "实例管理员在「管理」页调整" : "在本页上方调整"}）。
      </p>
      <div className="storage-setting-row">
        <span>剪藏快照保留</span>
        <input
          className="storage-days" type="number" min={1} max={3650}
          aria-label="快照保留天数" value={snapRetDays}
          disabled={settings.snapshotRetentionDays === null}
          onChange={(e) => {
            const v = Number(e.target.value) || 1;
            setSnapRetDays(v);
            setSettings((s) => ({ ...s, snapshotRetentionDays: v }));
          }}
        />
        <span>天后自动解除（正文保留）</span>
        <button
          className={"switch" + (settings.snapshotRetentionDays !== null ? " on" : "")}
          role="switch" aria-checked={settings.snapshotRetentionDays !== null}
          aria-label="快照自动清理开关"
          onClick={() => setSettings((s) => ({
            ...s,
            snapshotRetentionDays: s.snapshotRetentionDays === null ? snapRetDays : null,
          }))}
        ><span /></button>
      </div>
      <button
        className="ghost-btn small" data-testid="storage-settings-save"
        disabled={Boolean(busy)} onClick={() => void saveSettings()}
      >
        {busy === "settings" ? "保存中…" : "保存自动清理设置"}
      </button>

      <div className="share-label-row">
        <span className="share-label">索引维护</span>
      </div>
      <div className="storage-clean-opts">
        <button
          className="ghost-btn small" data-testid="storage-rebuild-search"
          disabled={Boolean(busy)} onClick={() => void rebuildSearch()}
        >
          <Database size={14} />
          {busy === "search" ? "重建中…" : "重建搜索索引"}
        </button>
        {confirmButton("vectors", "重建向量索引（先清空）",
          () => void rebuildVectors(), "storage-rebuild-vectors")}
      </div>
      <p className="share-hint">
        向量重建：先清空，再到 AI 问答面板重建。
      </p>
      <button className="ghost-btn small" onClick={() => void load(true)} disabled={Boolean(busy)}>
        <RefreshCw size={14} /> 刷新盘点
      </button>
    </div>
  );
}
