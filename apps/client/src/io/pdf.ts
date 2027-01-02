// 页面导出 PDF：客户端打印路线（选型结论，见 docs/product.md 现状标注）。
// 为什么不用生成库/服务端：
// - jsPDF 类库不带中文字体，中文会乱码；嵌入 CJK 字体要多带数 MB；
//   html2canvas 光栅化后文字不可选、体积大、分页差。
// - 服务端无头 Chromium 要给单容器镜像加 ~150MB+，违背轻量自托管。
// - 浏览器/系统打印零新增体积：原生中文字体、文字可选中、分页由
//   @page + break-inside 控制；公式预渲染为 MathML（浏览器原生排版，
//   不依赖 KaTeX 字体文件），图片/表格走既有 HTML 导出同一渲染。
// 流程：生成打印 HTML → 新窗口打开 → 等图片载完 → 调系统打印，
// 用户在打印对话框选「另存为 PDF」。弹窗被拦时降级下载打印 HTML。
import type { PageMeta, Storage } from "@migu/core";
import { pageToHtml } from "./markdown";
import { prepareSave, safeName, type PreparedSave, type SaveResult } from "./save";
import { resolveAttachmentUrls, type ExportPageOptions } from "./transfer";

export type PdfExportResult =
  | "print"
  | { kind: "downloaded-html"; save: SaveResult };

/** KaTeX 懒加载渲染器：MathML 输出，失败回 null（保留 $$ 原文）。 */
async function loadMathRenderer(): Promise<
  (tex: string, display: boolean) => string | null
> {
  try {
    const katex = (await import("katex")).default;
    return (tex, display) => {
      try {
        return katex.renderToString(tex, {
          displayMode: display,
          output: "mathml",
          throwOnError: false,
        });
      } catch {
        return null;
      }
    };
  } catch {
    return () => null;
  }
}

/** 生成单页打印 HTML（公式/图片/表格齐全），供打印窗口与验收共用。 */
export async function pageToPrintHtml(
  storage: Storage,
  page: PageMeta,
  pages: PageMeta[],
  exportOpts: ExportPageOptions = {},
): Promise<string> {
  const doc = await storage.getPageDoc(page.id);
  const byId = new Map(pages.map((p) => [p.id, p]));
  const renderMath = await loadMathRenderer();
  // 本地附件内嵌 data URL：打印窗口里 attachment: 引用必然断链
  const { urls, failures } = await resolveAttachmentUrls(
    storage,
    doc?.content,
    exportOpts,
  );
  let html = pageToHtml(page.title, doc?.content, {
    pageTitle: (id) => {
      const target = byId.get(id);
      return target && target.deletedAt === null ? target.title || "无标题" : null;
    },
    imageUrl: (url: string): string => {
      const id = url.match(/^attachment:([0-9a-fA-F-]{36,64})$/)?.[1];
      return (id && urls.get(id)) || url;
    },
    renderMath,
    print: true,
  });
  if (failures.length) {
    html += `\n<p>⚠️ 以下附件未能内嵌（已删除或取不到）：${failures
      .map((id) => `attachment:${id}`)
      .join("、")}</p>\n`;
  }
  return html;
}

/**
 * 导出 PDF：打开打印窗口并调系统打印（另存为 PDF）。
 * 弹窗被浏览器拦截时把同内容打印 HTML 交 saveBlob 选位置保存，
 * 返回 downloaded-html + 保存结果，调用方提示用户打开后打印。
 * 桌面 WebView 同理降级，不装死。
 */
export async function exportPagePdf(
  storage: Storage,
  page: PageMeta,
  pages: PageMeta[],
  preopened?: Window | null,
  exportOpts: ExportPageOptions & { prepared?: Promise<PreparedSave> } = {},
): Promise<PdfExportResult> {
  // 窗口须在点击的同步阶段打开（调用方传入），await 后再 open 会被
  // 浏览器弹窗拦截判为非用户手势；未传入时在此尝试打开。
  const win = preopened ?? window.open("", "_blank");
  // 弹窗被拦要降级保存 HTML 时，保存位置同样先预取再生成内容
  const preparedPromise = win
    ? null
    : (exportOpts.prepared ??
      prepareSave(`${safeName(page.title)}-打印.html`));
  let html: string;
  try {
    html = await pageToPrintHtml(storage, page, pages, exportOpts);
  } catch (e) {
    win?.close();
    throw e;
  }
  if (!win) {
    const prepared = await preparedPromise!;
    if (prepared.cancelled) {
      return { kind: "downloaded-html", save: { status: "cancelled" } };
    }
    const save = await prepared.save(
      new Blob([html], { type: "text/html;charset=utf-8" }),
    );
    return { kind: "downloaded-html", save };
  }
  win.document.open();
  win.document.write(html);
  win.document.close();
  win.document.title = page.title || "无标题";
  // 等图片载完再打印（最长 3 秒，避免外链图挂住打印）
  await Promise.race([
    Promise.all(
      [...win.document.images].map((img) =>
        img.complete
          ? Promise.resolve()
          : new Promise<void>((resolve) => {
              img.addEventListener("load", () => resolve(), { once: true });
              img.addEventListener("error", () => resolve(), { once: true });
            }),
      ),
    ),
    new Promise((resolve) => setTimeout(resolve, 3000)),
  ]);
  win.focus();
  win.print();
  return "print";
}
