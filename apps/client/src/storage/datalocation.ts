// 本地数据位置（桌面 Tauri）：首次使用可选目录、设置里可迁移/指向已有。
// 配置与校验在 Rust 侧（storage.rs），这里只做调用封装。
import { invoke } from "@tauri-apps/api/core";
import { isTauri } from "./tauri";

export interface DataLocation {
  currentDir: string;
  defaultDir: string;
  dbPath: string;
  dbSizeBytes: number;
  isCustom: boolean;
  chosen: boolean;
  mobile: boolean;
  defaultDbExists: boolean;
  /** 旧默认目录（app_data_dir）；默认位置已改为用户目录下 Migu。 */
  legacyDefaultDir: string;
  /** 旧数据待迁移到 ~/Migu 且未处理：启动弹窗提示。 */
  migrationPending: boolean;
  /** 当前正用旧默认目录（待迁移或已拒绝，设置里可迁）。 */
  usingLegacyDefault: boolean;
  warning: string | null;
  /** 自定义目录不可用回退：本次只读，不能编辑。 */
  readOnly: boolean;
  /** 数据位置已更改、写入已冻结，必须重启生效。 */
  restartPending: boolean;
  /** 检测到的旧版数据库路径（一次性导入用）；无旧数据为 null。 */
  legacyDbPath: string | null;
  /** 旧库存在且新库尚无页面时可一键导入。 */
  legacyImportAvailable: boolean;
}

export async function getDataLocation(): Promise<DataLocation | null> {
  if (!isTauri()) return null;
  return invoke<DataLocation>("get_data_location");
}

export async function confirmDefaultDataLocation(): Promise<void> {
  await invoke("confirm_default_data_location");
}

/** 迁移提示选「暂不迁移」：记住已拒绝，继续用旧位置不再反复弹。 */
export async function declineHomeMigration(): Promise<void> {
  await invoke("decline_home_migration");
}

/** mode=migrate 快照当前库到目标（目标已有可用库拒绝，空/坏文件改名
 * 留底）；adopt 指向已有库。成功后写入冻结，必须立即重启生效——
 * 重启前编辑会被拒绝，不会写进旧库后消失。 */
export async function setDataLocation(
  path: string,
  mode: "migrate" | "adopt",
): Promise<void> {
  await invoke("set_data_location", { path, mode });
}

/** 一键导入旧版数据到新目录（复制为 migu.db，旧数据保留不删）。 */
export async function importLegacyData(): Promise<void> {
  await invoke("import_legacy_data");
}

export async function restartApp(): Promise<void> {
  await invoke("restart_app");
}

/** 系统目录选择器；取消返回 null。 */
export async function pickDataDirectory(): Promise<string | null> {
  const { open } = await import("@tauri-apps/plugin-dialog");
  const picked = await open({
    directory: true,
    multiple: false,
    title: "选择迷谷数据存放目录",
  });
  return typeof picked === "string" ? picked : null;
}
