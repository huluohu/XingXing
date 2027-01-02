// 导出保存统一入口：所有导出（单页 MD/HTML、工作区 ZIP、PDF 打印
// HTML 降级、PDF 批注、白板 PNG/MD）都走 saveBlob 选保存位置。
// - 桌面 Tauri：系统保存对话框选路径，Rust command 写字节到所选路径。
// - Web：优先 showSaveFilePicker 选位置；不支持则浏览器下载
//   （保存位置由浏览器决定，可在浏览器设置里开启下载前询问）。
// - 移动端 Tauri：保存对话框可用则用，不可用降级下载并如实说明。
// 取消保存不报错，返回 cancelled，调用方 toast 如实说已取消。
import { isTauri } from "../storage/tauri";

export type SaveResult =
  | { status: "saved"; via: "dialog" | "picker" | "download"; path?: string }
  | { status: "cancelled" };

export function safeName(title: string): string {
  // 去路径分隔/非法字符、控制字符；纯点段（. / ..）与尾随点空格会
  // 变成目录穿越或 Windows 保留形态，一律中和；CON/PRN 等保留名加后缀
  let cleaned = title
    .replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^[.\s]+/, "")
    .replace(/[.\s]+$/, "");
  if (!cleaned || /^\.+$/.test(cleaned)) cleaned = "无标题";
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(cleaned)) cleaned += "_";
  return cleaned.slice(0, 120).replace(/[.\s]+$/, "") || "无标题";
}

/** 浏览器下载降级（Web 不支持选位置 / 移动端对话框不可用时）。 */
export function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 4000);
}

const FILTERS: Record<string, { name: string; mime: string }> = {
  md: { name: "Markdown", mime: "text/markdown" },
  html: { name: "HTML", mime: "text/html" },
  zip: { name: "ZIP 压缩包", mime: "application/zip" },
  png: { name: "PNG 图片", mime: "image/png" },
  txt: { name: "文本", mime: "text/plain" },
};

function extOf(filename: string): string {
  return filename.split(".").pop()?.toLowerCase() ?? "";
}

/** 返回 null = 保存对话框不可用（移动端等），调用方降级下载；
 * 写文件失败则抛错如实报，不伪装成对话框不可用。 */
async function saveViaTauriDialog(
  blob: Blob,
  filename: string,
): Promise<SaveResult | null> {
  const { save } = await import("@tauri-apps/plugin-dialog");
  const ext = extOf(filename);
  const filter = FILTERS[ext];
  let path: string | null;
  try {
    path = await save({
      defaultPath: filename,
      filters: filter ? [{ name: filter.name, extensions: [ext] }] : undefined,
    });
  } catch {
    return null;
  }
  if (!path) return { status: "cancelled" };
  const { invoke } = await import("@tauri-apps/api/core");
  const bytes = new Uint8Array(await blob.arrayBuffer());
  // 路径走请求头（百分号编码），字节走 raw body；Rust 侧校验后写文件
  await invoke("save_export_file", bytes, {
    headers: { "x-migu-save-path": encodeURIComponent(path) },
  });
  return { status: "saved", via: "dialog", path };
}

interface SaveFilePickerWindow {
  showSaveFilePicker?: (opts: {
    suggestedName?: string;
    types?: { description: string; accept: Record<string, string[]> }[];
  }) => Promise<{
    name: string;
    createWritable: () => Promise<{
      write: (data: Blob) => Promise<void>;
      close: () => Promise<void>;
    }>;
  }>;
}

async function saveViaPicker(
  blob: Blob,
  filename: string,
): Promise<SaveResult | null> {
  const picker = (window as unknown as SaveFilePickerWindow)
    .showSaveFilePicker;
  if (!picker) return null;
  const ext = extOf(filename);
  const filter = FILTERS[ext];
  try {
    const handle = await picker.call(window, {
      suggestedName: filename,
      types: filter
        ? [{ description: filter.name, accept: { [filter.mime]: [`.${ext}`] } }]
        : undefined,
    });
    const writable = await handle.createWritable();
    await writable.write(blob);
    await writable.close();
    return { status: "saved", via: "picker", path: handle.name };
  } catch (e) {
    // 用户在选择器里取消：不降级、不报错
    if (e instanceof DOMException && e.name === "AbortError") {
      return { status: "cancelled" };
    }
    // 手势过期等原因选不了位置：降级浏览器下载，toast 如实说明
    return null;
  }
}

export async function saveBlob(
  blob: Blob,
  filename: string,
): Promise<SaveResult> {
  if (isTauri()) {
    const viaDialog = await saveViaTauriDialog(blob, filename);
    if (viaDialog) return viaDialog;
    // 移动端保存对话框不可用：降级下载，调用方 toast 如实说明
    downloadBlob(blob, filename);
    return { status: "saved", via: "download" };
  }
  const picked = await saveViaPicker(blob, filename);
  if (picked) return picked;
  downloadBlob(blob, filename);
  return { status: "saved", via: "download" };
}

/** 导出结果 toast 文案：成功带保存路径，取消/降级如实说。 */
export function describeSaveResult(
  result: SaveResult,
  filename: string,
): string {
  if (result.status === "cancelled") return "已取消导出";
  if (result.via === "dialog" && result.path) {
    return `已保存到 ${result.path}`;
  }
  if (result.via === "picker") return `已保存「${result.path ?? filename}」`;
  return isTauri()
    ? `已导出「${filename}」（保存对话框不可用，已按下载方式保存）`
    : `已下载「${filename}」（保存位置由浏览器决定，可在浏览器设置里开启下载前询问）`;
}
