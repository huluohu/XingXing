// 绑定上行：把本地工作区全量打包（页面/文档/Yjs 状态/数据库/版本/模板），
// 交服务端 import 接口合并（同 id 保留、冲突生成副本，见服务端报告）。
import { logDegraded } from "../errors";
import * as Y from "yjs";
import { BlockNoteEditor } from "@blocknote/core";
import { blocksToYDoc } from "@blocknote/core/yjs";
import type { PageMeta } from "@xingxing/core";
import { editorSchema } from "../components/editorSchema";
import type { IdbStorage } from "../storage/idb";

function toBase64(bytes: Uint8Array): string {
  let bin = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

/** 父先子后排序（服务端导入要求父页先落库）。 */
function sortParentsFirst(pages: PageMeta[]): PageMeta[] {
  const byId = new Map(pages.map((p) => [p.id, p]));
  const depth = (p: PageMeta): number => {
    let d = 0;
    let cur: PageMeta | undefined = p;
    const seen = new Set<string>();
    while (cur?.parentId && byId.has(cur.parentId) && !seen.has(cur.id)) {
      seen.add(cur.id);
      d++;
      cur = byId.get(cur.parentId);
    }
    // 数据库页先于其行页
    if (p.kind === "row") d += 100;
    return d;
  };
  return [...pages].sort((a, b) => depth(a) - depth(b));
}

export async function collectLocalWorkspace(local: IdbStorage) {
  const ws = await local.getWorkspace();
  if (!ws) throw new Error("本地还没有工作区");
  const pages = sortParentsFirst(await local.listPages(ws.id));
  // 无头编辑器只为 blocks→Y.Doc 转换（与编辑器同一 schema，含 pageLink）
  const editor = BlockNoteEditor.create({ schema: editorSchema });
  const entries = [];
  for (const meta of pages) {
    const doc = await local.getPageDoc(meta.id);
    const content = doc?.content ?? [];
    let yjsState: string | null = null;
    if (Array.isArray(content) && content.length > 0) {
      try {
        const ydoc = blocksToYDoc(editor, content as never, "prosemirror");
        yjsState = toBase64(Y.encodeStateAsUpdate(ydoc));
        ydoc.destroy();
      } catch (e) {
        logDegraded(`绑定上行 Y.Doc 转换失败（${meta.title || meta.id}），首开种子化兜底`, e);
        yjsState = null; // 转换失败则联机首开时由 claim 种子化兜底
      }
    }
    const database =
      meta.kind === "database" ? await local.getDatabase(meta.id) : null;
    let rowValues: Record<string, unknown> | undefined;
    let rowSortOrder: number | undefined;
    if (meta.kind === "row" && meta.databaseId) {
      const data = await local.getDatabase(meta.databaseId);
      const row = data?.rows.find((r) => r.page.id === meta.id);
      rowValues = row?.values ?? {};
      rowSortOrder = row?.sortOrder ?? meta.sortOrder;
    }
    const versionMetas = await local.listVersions(meta.id);
    const versions = [];
    for (const vm of versionMetas) {
      const v = await local.getVersion(vm.id);
      if (v) versions.push(v);
    }
    const comments = await local.listComments(meta.id).catch((e) => { logDegraded("绑定上行评论读取失败，该页评论未上行", e); return []; });
    const boardElements = meta.kind === "whiteboard"
      ? await local.listBoardElements(meta.id).catch((e) => { logDegraded("绑定上行白板元素读取失败，该页白板未上行", e); return []; })
      : [];
    // 可见范围在 meta.visibility 里随载荷上行；restricted 的显式授权
    // 本地镜像若存了 permissions 一并带上，服务端按现成员过滤落库
    const permissions =
      meta.visibility === "restricted"
        ? ((meta as { permissions?: unknown }).permissions ?? [])
        : [];
    entries.push({
      comments,
      boardElements,
      permissions,
      meta,
      content,
      yjsState,
      database: database ? { def: database.def } : null,
      rowValues,
      rowSortOrder,
      versions,
    });
  }
  const templates = await local.listTemplates();
  return { workspace: ws, payload: { pages: entries, templates } };
}
