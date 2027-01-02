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
  warning: string | null;
}

export async function getDataLocation(): Promise<DataLocation | null> {
  if (!isTauri()) return null;
  return invoke<DataLocation>("get_data_location");
}

export async function confirmDefaultDataLocation(): Promise<void> {
  await invoke("confirm_default_data_location");
}

/** mode=migrate 复制当前库到目标（目标已有库拒绝）；adopt 指向已有库。重启生效。 */
export async function setDataLocation(
  path: string,
  mode: "migrate" | "adopt",
): Promise<void> {
  await invoke("set_data_location", { path, mode });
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
