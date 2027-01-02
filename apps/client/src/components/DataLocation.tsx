// 本地数据位置：设置页区块 + 首次使用选择弹窗（桌面 Tauri）。
// 迁移/指向已有都只写配置、重启生效；原目录数据保留不删。
import { useCallback, useEffect, useState } from "react";
import { FolderOpen, HardDrive } from "lucide-react";
import {
  confirmDefaultDataLocation,
  declineHomeMigration,
  getDataLocation,
  importLegacyData,
  pickDataDirectory,
  restartApp,
  setDataLocation,
  type DataLocation,
} from "../storage/datalocation";
import { formatBytes } from "../storage/manage";
import { humanizeError } from "../errors";
import { isTauri } from "../storage/tauri";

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

  if (!loc) {
    if (isTauri()) return null;
    return (
      <div data-testid="data-location">
        <div className="share-label-row">
          <span className="share-label">本地数据位置</span>
        </div>
        <p className="share-hint">
          Web 版数据存在浏览器本地存储里。导出文件时，支持的浏览器会先
          让你选保存位置；不支持的浏览器按下载保存，位置由浏览器决定，
          可在浏览器设置里开启「下载前询问每个文件的保存位置」。
        </p>
      </div>
    );
  }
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

  /* setDataLocation 失败（被拒/校验不过）与重启失败必须分开：
     前者位置没改成，不冒重启按钮；后者位置已改成、写入已冻结，
     才留「立即重启生效」手动点。 */
  const restartOrPending = async (doneMsg: string) => {
    props.toast(doneMsg);
    try {
      await restartApp();
    } catch (e) {
      props.toast(humanizeError(e, "重启失败，请点「立即重启生效」手动重启"));
      setPendingRestart(true);
      void load();
      setBusy(false);
    }
  };

  const change = async (mode: "migrate" | "adopt") => {
    setBusy(true);
    let dir: string | null;
    try {
      dir = await pickDataDirectory();
      if (!dir) {
        setBusy(false);
        return;
      }
      await setDataLocation(dir, mode);
    } catch (e) {
      props.toast(humanizeError(e, "更改数据位置失败"));
      void load();
      setBusy(false);
      return;
    }
    await restartOrPending("数据位置已更改，正在重启生效");
  };

  const importLegacy = async () => {
    setBusy(true);
    try {
      await importLegacyData();
    } catch (e) {
      props.toast(humanizeError(e, "导入旧版数据失败"));
      setBusy(false);
      return;
    }
    await restartOrPending("旧版数据已导入，正在重启");
  };

  const backToDefault = async () => {
    setBusy(true);
    try {
      await setDataLocation(
        loc.defaultDir,
        loc.defaultDbExists ? "adopt" : "migrate",
      );
    } catch (e) {
      props.toast(humanizeError(e, "切回默认位置失败"));
      void load();
      setBusy(false);
      return;
    }
    await restartOrPending("已切回默认位置，正在重启生效");
  };

  return (
    <div data-testid="data-location">
      <div className="share-label-row">
        <span className="share-label">本地数据位置</span>
      </div>
      {loc.warning && <p className="clip-error" role="alert">{loc.warning}</p>}
      {loc.readOnly && (
        <p className="clip-error" role="alert">
          当前为只读模式：可以查看和导出，不能编辑，也不能迁移数据
          （当前打开的是回退数据，迁移会丢掉自定义目录里的真数据）。
          修复自定义目录后重启，或在下方指向已有数据目录。
        </p>
      )}
      {loc.restartPending && (
        <p className="clip-error" role="alert">
          数据位置已更改，编辑已冻结，必须重启应用生效。
        </p>
      )}
      <p className="share-hint data-location-path">
        <HardDrive size={14} /> 当前目录：{loc.currentDir}
        {loc.isCustom
          ? "（自定义）"
          : loc.usingLegacyDefault
            ? "（旧默认位置）"
            : "（默认）"}{" "}
        · 数据库 {formatBytes(loc.dbSizeBytes)}
        <br />
        页面、数据库、附件都在这个目录的 migu.db 里。更改后重启生效，
        原目录数据保留不删，可随时切回。
      </p>
      {loc.usingLegacyDefault && (
        <p className="share-hint data-location-path">
          默认位置已改为用户目录下的 Migu：{loc.defaultDir}
          <br />
          点「迁移到默认位置」会把数据复制过去并校验，重启后生效；
          不迁移就继续用当前旧位置。
        </p>
      )}
      {loc.legacyDbPath && loc.legacyImportAvailable && (
        <>
          <p className="share-hint data-location-path">
            检测到旧版数据：{loc.legacyDbPath}
            <br />
            一键导入会把它复制为当前目录的 migu.db。
          </p>
          <div className="storage-clean-opts">
            <button
              className="primary-btn small" data-testid="data-location-import-legacy"
              disabled={busy || loc.readOnly || loc.restartPending}
              title={loc.readOnly ? "只读模式不能导入，请修复自定义目录后重启" : undefined}
              onClick={() => void importLegacy()}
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
          disabled={busy || loc.restartPending || loc.readOnly}
          title={loc.readOnly ? "只读模式不能迁移数据，请修复自定义目录后重启，或指向已有数据目录" : undefined}
          onClick={() => void change("migrate")}
        >
          <FolderOpen size={14} /> 迁移到其他目录…
        </button>
        <button
          className="ghost-btn small" data-testid="data-location-adopt"
          disabled={busy || loc.restartPending} onClick={() => void change("adopt")}
        >
          <FolderOpen size={14} /> 指向已有数据目录…
        </button>
        {(loc.isCustom || loc.usingLegacyDefault) && (
          <button
            className={loc.usingLegacyDefault ? "primary-btn small" : "ghost-btn small"}
            data-testid="data-location-default"
            disabled={busy || loc.restartPending || (loc.readOnly && !loc.defaultDbExists)}
            title={loc.readOnly && !loc.defaultDbExists
              ? "只读模式不能迁移数据，请修复自定义目录后重启，或指向已有数据目录"
              : undefined}
            onClick={() => void backToDefault()}
          >
            {loc.usingLegacyDefault ? "迁移到默认位置" : "恢复默认位置"}
          </button>
        )}
        {(pendingRestart || loc.restartPending) && (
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

  const [pendingRestart, setPendingRestart] = useState(false);
  const restartOrPending = async () => {
    try {
      await restartApp();
    } catch (e) {
      setError(humanizeError(e, "已更改，重启失败，请点「立即重启生效」手动重启"));
      setPendingRestart(true);
      setBusy(false);
    }
  };

  const importLegacy = async () => {
    setBusy(true);
    setError("");
    try {
      await importLegacyData();
    } catch (e) {
      setError(humanizeError(e, "导入旧版数据失败"));
      setBusy(false);
      return;
    }
    await restartOrPending();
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
    } catch (e) {
      setError(humanizeError(e, "更改数据位置失败"));
      setBusy(false);
      return;
    }
    await restartOrPending();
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
          默认位置（用户目录下的 Migu 文件夹）：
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
              一键导入会把它复制为新目录的 migu.db；
              不导入则从空白知识库开始，之后也能在设置 → 存储里导入。
            </p>
          </>
        )}
        {props.location.readOnly && (
          <p className="clip-error" role="alert">
            当前为只读模式（自定义数据目录不可用），不能迁移或导入数据；
            请修复该目录后重启。
          </p>
        )}
        {error && <p className="clip-error" role="alert">{error}</p>}
        <div className="modal-actions">
          <button
            className="ghost-btn" data-testid="first-run-pick-custom"
            disabled={busy || props.location.readOnly} onClick={() => void pickCustom()}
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
              disabled={busy || props.location.readOnly} onClick={() => void importLegacy()}
            >
              一键导入旧版数据
            </button>
          )}
          {pendingRestart && (
            <button
              className="primary-btn" data-testid="first-run-restart"
              onClick={() => void restartApp()}
            >
              立即重启生效
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

/** 旧默认位置数据迁移提示：默认已改 ~/Migu，不静默搬家。
 * 迁移 = 复制 + 校验 + 重启（旧目录保留不删）；暂不 = 记住已拒绝，
 * 继续用旧位置、不再反复弹，设置 → 存储里仍可迁。 */
export function HomeMigrationDialog(props: {
  location: DataLocation;
  onDone: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [pendingRestart, setPendingRestart] = useState(false);

  const migrate = async () => {
    setBusy(true);
    setError("");
    try {
      await setDataLocation(props.location.defaultDir, "migrate");
    } catch (e) {
      setError(humanizeError(e, "迁移失败，数据仍在旧位置"));
      setBusy(false);
      return;
    }
    try {
      await restartApp();
    } catch (e) {
      setError(humanizeError(e, "已迁移，重启失败，请点「立即重启生效」手动重启"));
      setPendingRestart(true);
      setBusy(false);
    }
  };

  const decline = async () => {
    setBusy(true);
    try {
      await declineHomeMigration();
      props.onDone();
    } catch (e) {
      setError(humanizeError(e, "保存选择失败"));
      setBusy(false);
    }
  };

  return (
    <div className="modal-backdrop">
      <div
        className="modal quick-modal" role="dialog" aria-modal="true"
        aria-label="迁移数据到默认位置" data-testid="home-migration-dialog"
      >
        <div className="share-head">
          <span><HardDrive size={16} strokeWidth={1.9} /> 数据位置有新默认</span>
        </div>
        <p className="share-hint">
          迷谷的默认数据位置已改为用户目录下的 Migu 文件夹，好找也好备份：
        </p>
        <p className="share-hint data-location-path">{props.location.defaultDir}</p>
        <p className="share-hint">
          你的数据现在还在旧位置：
        </p>
        <p className="share-hint data-location-path">{props.location.currentDir}</p>
        <p className="share-hint">
          现在迁移会把数据复制到新位置并校验，重启后生效。
          暂不迁移就继续用旧位置，之后也能在设置 → 存储里迁移。
        </p>
        {props.location.readOnly && (
          <p className="clip-error" role="alert">
            当前为只读模式（自定义数据目录不可用），不能迁移数据，
            以免丢掉自定义目录里的真数据；请修复该目录后重启，
            或在设置 → 存储里指向已有数据目录。
          </p>
        )}
        {error && <p className="clip-error" role="alert">{error}</p>}
        <div className="modal-actions">
          <button
            className="ghost-btn" data-testid="home-migration-decline"
            disabled={busy} onClick={() => void decline()}
          >
            暂不迁移，继续用旧位置
          </button>
          <button
            className="primary-btn" data-testid="home-migration-migrate"
            disabled={busy || props.location.readOnly} onClick={() => void migrate()}
          >
            迁移到默认位置
          </button>
          {pendingRestart && (
            <button
              className="primary-btn" data-testid="home-migration-restart"
              onClick={() => void restartApp()}
            >
              立即重启生效
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

/** 只读回退且回退位置没有工作区：不建新工作区（会写回退库分叉），
 * 直接给可走的路——修复自定义目录后重启，或指向已有数据目录。
 * 设置页要工作区才进得去，所以入口必须在这里自带。 */
export function ReadOnlyFallbackDialog(props: { location: DataLocation }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [pendingRestart, setPendingRestart] = useState(false);

  const adopt = async () => {
    setBusy(true);
    setError("");
    try {
      const dir = await pickDataDirectory();
      if (!dir) {
        setBusy(false);
        return;
      }
      await setDataLocation(dir, "adopt");
    } catch (e) {
      setError(humanizeError(e, "指向已有数据目录失败"));
      setBusy(false);
      return;
    }
    try {
      await restartApp();
    } catch (e) {
      setError(humanizeError(e, "已更改，重启失败，请点「立即重启生效」手动重启"));
      setPendingRestart(true);
      setBusy(false);
    }
  };

  return (
    <div className="modal-backdrop">
      <div
        className="modal quick-modal" role="dialog" aria-modal="true"
        aria-label="数据目录不可用" data-testid="read-only-fallback-dialog"
      >
        <div className="share-head">
          <span><HardDrive size={16} strokeWidth={1.9} /> 数据目录不可用</span>
        </div>
        {props.location.warning && (
          <p className="clip-error" role="alert">{props.location.warning}</p>
        )}
        <p className="share-hint">
          当前以只读方式打开，没有可用的工作区，所以先不新建数据，
          以免与自定义目录里的真数据分叉。接上移动硬盘、恢复目录权限
          或把数据放回原处后重启即可；也可以指向一个已有 migu.db
          的数据目录。
        </p>
        {error && <p className="clip-error" role="alert">{error}</p>}
        <div className="modal-actions">
          <button
            className="ghost-btn" data-testid="read-only-adopt"
            disabled={busy} onClick={() => void adopt()}
          >
            <FolderOpen size={15} /> 指向已有数据目录…
          </button>
          <button
            className="primary-btn" data-testid="read-only-restart"
            disabled={busy} onClick={() => void restartApp()}
          >
            修复后重启
          </button>
          {pendingRestart && (
            <button
              className="primary-btn" data-testid="read-only-pending-restart"
              onClick={() => void restartApp()}
            >
              立即重启生效
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
