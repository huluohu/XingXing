// 本地数据位置：设置页区块 + 首次使用选择弹窗（桌面 Tauri）。
// 迁移/指向已有都只写配置、重启生效；原目录数据保留不删。
import { useCallback, useEffect, useState } from "react";
import { FolderOpen, HardDrive } from "lucide-react";
import {
  confirmDefaultDataLocation,
  getDataLocation,
  pickDataDirectory,
  restartApp,
  setDataLocation,
  type DataLocation,
} from "../storage/datalocation";
import { formatBytes } from "../storage/manage";
import { humanizeError } from "../errors";

export function DataLocationSection(props: { toast: (msg: string) => void }) {
  const [loc, setLoc] = useState<DataLocation | null>(null);
  const [busy, setBusy] = useState(false);
  const [pendingRestart, setPendingRestart] = useState(false);

  const load = useCallback(async () => {
    try {
      setLoc(await getDataLocation());
    } catch {
      setLoc(null);
    }
  }, []);
  useEffect(() => { void load(); }, [load]);

  if (!loc) return null;
  if (loc.mobile) {
    return (
      <div data-testid="data-location">
        <div className="share-label-row">
          <span className="share-label">本地数据位置</span>
        </div>
        <p className="share-hint">
          移动端数据存放在系统应用沙盒中（{loc.currentDir}），不能更改目录；
          换设备请用导出工作区或连接服务端同步。
        </p>
      </div>
    );
  }

  const change = async (mode: "migrate" | "adopt") => {
    setBusy(true);
    try {
      const dir = await pickDataDirectory();
      if (!dir) return;
      await setDataLocation(dir, mode);
      setPendingRestart(true);
      props.toast("数据位置已更改，重启应用后生效（原目录数据保留未删）");
    } catch (e) {
      props.toast(humanizeError(e, "更改数据位置失败"));
    } finally {
      setBusy(false);
    }
  };

  const backToDefault = async () => {
    setBusy(true);
    try {
      await setDataLocation(
        loc.defaultDir,
        loc.defaultDbExists ? "adopt" : "migrate",
      );
      setPendingRestart(true);
      props.toast("已切回默认位置，重启应用后生效");
    } catch (e) {
      props.toast(humanizeError(e, "切回默认位置失败"));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div data-testid="data-location">
      <div className="share-label-row">
        <span className="share-label">本地数据位置</span>
      </div>
      {loc.warning && <p className="clip-error" role="alert">{loc.warning}</p>}
      <p className="share-hint data-location-path">
        <HardDrive size={14} /> 当前目录：{loc.currentDir}
        {loc.isCustom ? "（自定义）" : "（默认）"} · 数据库 {formatBytes(loc.dbSizeBytes)}
        <br />
        页面、数据库、附件都在这个目录的 xingxing.db 里。更改后重启生效，
        原目录数据保留不删，可随时切回。
      </p>
      <div className="storage-clean-opts">
        <button
          className="ghost-btn small" data-testid="data-location-migrate"
          disabled={busy} onClick={() => void change("migrate")}
        >
          <FolderOpen size={14} /> 迁移到其他目录…
        </button>
        <button
          className="ghost-btn small" data-testid="data-location-adopt"
          disabled={busy} onClick={() => void change("adopt")}
        >
          <FolderOpen size={14} /> 指向已有数据目录…
        </button>
        {loc.isCustom && (
          <button
            className="ghost-btn small" data-testid="data-location-default"
            disabled={busy} onClick={() => void backToDefault()}
          >
            恢复默认位置
          </button>
        )}
        {pendingRestart && (
          <button
            className="primary-btn small" data-testid="data-location-restart"
            onClick={() => void restartApp()}
          >
            立即重启生效
          </button>
        )}
      </div>
    </div>
  );
}

/** 首次使用（桌面、无工作区、未选过位置）：选默认或自选目录。 */
export function FirstRunDataLocationDialog(props: {
  location: DataLocation;
  onDone: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const useDefault = async () => {
    setBusy(true);
    try {
      await confirmDefaultDataLocation();
      props.onDone();
    } catch (e) {
      setError(humanizeError(e, "保存选择失败"));
      setBusy(false);
    }
  };

  const pickCustom = async () => {
    setBusy(true);
    setError("");
    try {
      const dir = await pickDataDirectory();
      if (!dir) {
        setBusy(false);
        return;
      }
      await setDataLocation(dir, "migrate");
      await restartApp();
    } catch (e) {
      setError(humanizeError(e, "更改数据位置失败"));
      setBusy(false);
    }
  };

  return (
    <div className="modal-backdrop">
      <div
        className="modal quick-modal" role="dialog" aria-modal="true"
        aria-label="选择数据存放位置" data-testid="first-run-data-location"
      >
        <div className="share-head">
          <span><HardDrive size={16} strokeWidth={1.9} /> 数据存放在哪里？</span>
        </div>
        <p className="share-hint">
          狌狌的页面、数据库和附件都存在本机一个目录里，不注册、不联网也能完整使用。
          默认位置：
        </p>
        <p className="share-hint data-location-path">{props.location.defaultDir}</p>
        <p className="share-hint">
          想放同步盘、移动硬盘或自己管理的文件夹，可以现在选；之后也能在
          设置 → 存储里迁移。
        </p>
        {error && <p className="clip-error" role="alert">{error}</p>}
        <div className="modal-actions">
          <button
            className="ghost-btn" data-testid="first-run-pick-custom"
            disabled={busy} onClick={() => void pickCustom()}
          >
            <FolderOpen size={15} /> 选择其他文件夹…
          </button>
          <button
            className="primary-btn" data-testid="first-run-use-default"
            disabled={busy} onClick={() => void useDefault()}
          >
            使用默认位置
          </button>
        </div>
      </div>
    </div>
  );
}
