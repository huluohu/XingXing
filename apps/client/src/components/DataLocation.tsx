// 本地数据位置：设置页区块 + 首次使用选择弹窗（桌面 Tauri）。
// 迁移/指向已有都只写配置、重启生效；原目录数据保留不删。
import { useCallback, useEffect, useState } from "react";
import { FolderOpen, HardDrive } from "lucide-react";
import {
  confirmDefaultDataLocation,
  getDataLocation,
  importLegacyData,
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
          移动端数据在系统沙盒，不能更改。
          从旧版升级：新版是独立应用，读不到旧版数据——先在旧版
          「导出工作区」存成 ZIP，再到新版「导入」选择该 ZIP 即可，
          旧版数据在你卸载旧版前一直保留。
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

  const importLegacy = async () => {
    setBusy(true);
    try {
      await importLegacyData();
      props.toast("旧版数据已导入，正在重启");
      await restartApp();
    } catch (e) {
      props.toast(humanizeError(e, "导入旧版数据失败"));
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
        页面、数据库、附件都在这个目录的 migu.db 里。更改后重启生效，
        原目录数据保留不删，可随时切回。
      </p>
      {loc.legacyDbPath && loc.legacyImportAvailable && (
        <>
          <p className="share-hint data-location-path">
            检测到旧版数据：{loc.legacyDbPath}
            <br />
            一键导入会把它复制为当前目录的 migu.db，旧数据保留不删。
          </p>
          <div className="storage-clean-opts">
            <button
              className="primary-btn small" data-testid="data-location-import-legacy"
              disabled={busy} onClick={() => void importLegacy()}
            >
              <HardDrive size={14} /> 一键导入旧版数据
            </button>
          </div>
        </>
      )}
      {loc.legacyDbPath && !loc.legacyImportAvailable && (
        <p className="share-hint data-location-path">
          旧版数据仍保留在：{loc.legacyDbPath}
          <br />
          新版里已有页面，不能整库覆盖导入；可在旧版「导出工作区」
          存成 ZIP，再到新版「导入」合并。
        </p>
      )}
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

  const importLegacy = async () => {
    setBusy(true);
    setError("");
    try {
      await importLegacyData();
      await restartApp();
    } catch (e) {
      setError(humanizeError(e, "导入旧版数据失败"));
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
          默认位置：
        </p>
        <p className="share-hint data-location-path">{props.location.defaultDir}</p>
        <p className="share-hint">
          之后也能在设置 → 存储里迁移。
        </p>
        {props.location.legacyImportAvailable && props.location.legacyDbPath && (
          <>
            <p className="share-hint data-location-path">
              检测到旧版数据：{props.location.legacyDbPath}
            </p>
            <p className="share-hint">
              一键导入会把它复制为新目录的 migu.db，旧数据保留不删；
              不导入则从空白知识库开始，之后也能在设置 → 存储里导入。
            </p>
          </>
        )}
        {error && <p className="clip-error" role="alert">{error}</p>}
        <div className="modal-actions">
          <button
            className="ghost-btn" data-testid="first-run-pick-custom"
            disabled={busy} onClick={() => void pickCustom()}
          >
            <FolderOpen size={15} /> 选择其他文件夹…
          </button>
          <button
            className={props.location.legacyImportAvailable ? "ghost-btn" : "primary-btn"}
            data-testid="first-run-use-default"
            disabled={busy} onClick={() => void useDefault()}
          >
            使用默认位置
          </button>
          {props.location.legacyImportAvailable && (
            <button
              className="primary-btn" data-testid="first-run-import-legacy"
              disabled={busy} onClick={() => void importLegacy()}
            >
              一键导入旧版数据
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
