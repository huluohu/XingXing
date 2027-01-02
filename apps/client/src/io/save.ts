// 导出保存统一入口：所有导出（单页 MD/HTML、工作区 ZIP、PDF 打印
// HTML 降级、PDF 批注、白板 PNG/MD）都走这里选保存位置。
// - 桌面 Tauri：系统保存对话框选路径，Rust command 写字节到所选路径。
//   对话框异常分三类：取消（返回 null，不报错）、移动端不可用
//   （降级下载并如实说明）、桌面端真错误（抛错如实报，绝不降级
//   下载后报假成功——用户以为存到了选的位置其实没有）。
// - Web：优先 showSaveFilePicker 选位置；不支持则浏览器下载。
// - 先选位置后生成内容：prepareSave 在用户手势内先拿保存 handle/路径，
//   调用方再慢慢打包（ZIP 打包耗时会让手势激活过期，事后再弹
//   picker 会被浏览器拒绝）。saveBlob 是「内容已就绪」的便捷封装。
import { isTauri } from "../storage/tauri";

export type SaveResult =
  | { status: "saved"; via: "dialog" | "picker" | "download"; path?: string }
  | { status: "cancelled" };

/** 预取的保存位置：cancelled 时调用方应放弃生成；save 写入已选位置。 */
export interface PreparedSave {
  cancelled: boolean;
  save: (blob: Blob) => Promise<SaveResult>;
}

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

/** Tauri 移动端（保存对话框在部分移动 WebView 不可用，允许降级下载）。 */
function isMobileTauri(): boolean {
  return /android|iphone|ipad|ipod/i.test(navigator.userAgent);
}

function cancelledSave(): PreparedSave {
  return { cancelled: true, save: async () => ({ status: "cancelled" }) };
}

function downloadSave(filename: string): PreparedSave {
  return {
    cancelled: false,
    save: async (blob) => {
      downloadBlob(blob, filename);
      return { status: "saved", via: "download" };
    },
  };
}

/**
 * Tauri 保存对话框预取路径。取消 → cancelled；移动端对话框不可用 →
 * 下载降级；桌面端对话框真错误 → 抛错（不假成功）。写文件失败抛错。
 */
async function prepareTauriSave(filename: string): Promise<PreparedSave> {
  const ext = extOf(filename);
  const filter = FILTERS[ext];
  let path: string | null;
  try {
    const { save } = await import("@tauri-apps/plugin-dialog");
    path = await save({
      defaultPath: filename,
      filters: filter ? [{ name: filter.name, extensions: [ext] }] : undefined,
    });
  } catch (e) {
    if (isMobileTauri()) return downloadSave(filename);
    const detail = e instanceof Error ? e.message : String(e);
    throw new Error(`保存对话框打开失败：${detail}`);
  }
  if (!path) return cancelledSave();
  const chosen = path;
  return {
    cancelled: false,
    save: async (blob) => {
      const { invoke } = await import("@tauri-apps/api/core");
      const bytes = new Uint8Array(await blob.arrayBuffer());
      // 路径走请求头（百分号编码），字节走 raw body；Rust 侧校验后写文件
      await invoke("save_export_file", bytes, {
        headers: { "x-migu-save-path": encodeURIComponent(chosen) },
      });
      return { status: "saved", via: "dialog", path: chosen };
    },
  };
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

/**
 * Web picker 预取 handle。必须在用户手势内同步调用到 picker 本身，
 * 所以本函数在第一次 await 前就发起 showSaveFilePicker。
 * 取消 → cancelled；手势过期（NotAllowedError）→ 下载降级如实说明；
 * 其他错误抛错，不伪装成功。
 */
function preparePickerSave(filename: string): Promise<PreparedSave> | null {
  const picker = (window as unknown as SaveFilePickerWindow)
    .showSaveFilePicker;
  if (!picker) return null;
  const ext = extOf(filename);
  const filter = FILTERS[ext];
  const handlePromise = picker.call(window, {
    suggestedName: filename,
    types: filter
      ? [{ description: filter.name, accept: { [filter.mime]: [`.${ext}`] } }]
      : undefined,
  });
  return handlePromise.then(
    (handle): PreparedSave => ({
      cancelled: false,
      save: async (blob) => {
        const writable = await handle.createWritable();
        await writable.write(blob);
        await writable.close();
        return { status: "saved", via: "picker", path: handle.name };
      },
    }),
    (e: unknown): PreparedSave => {
      if (e instanceof DOMException && e.name === "AbortError") {
        return cancelledSave();
      }
      if (e instanceof DOMException && e.name === "NotAllowedError") {
        // 手势激活已过期选不了位置：降级下载，toast 如实说明
        return downloadSave(filename);
      }
      throw e;
    },
  );
}

/**
 * 先选保存位置（用户手势内调用），再生成内容，最后 prepared.save(blob)。
 * 内容生成耗时（工作区 ZIP 打包、附件取字节）不会再让 picker 过期，
 * 用户取消时也能在打包前就放弃。
 */
export function prepareSave(filename: string): Promise<PreparedSave> {
  if (isTauri()) return prepareTauriSave(filename);
  return preparePickerSave(filename) ?? Promise.resolve(downloadSave(filename));
}

/** 内容已就绪时的一步保存（白板 PNG、PDF 批注等即时生成场景）。 */
export async function saveBlob(
  blob: Blob,
  filename: string,
): Promise<SaveResult> {
  const prepared = await prepareSave(filename);
  if (prepared.cancelled) return { status: "cancelled" };
  return prepared.save(blob);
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
