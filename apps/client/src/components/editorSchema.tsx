// 编辑器 schema 独立模块：sync/bind 绑定上行只需 schema 构造 Y.Doc，
// 不应拖入整个 EditorPane（BlockNoteView/Mantine/AI 助手）进首屏主包。
import { createContext, useContext } from "react";
import { createReactInlineContentSpec } from "@blocknote/react";
import {
  BlockNoteSchema,
  defaultBlockSpecs,
  defaultInlineContentSpecs,
} from "@blocknote/core";
import { FileText } from "lucide-react";
import {
  mathBlockSpec,
  mathInlineSpec,
  mermaidBlockSpec,
} from "./MathMermaidBlocks";

export interface LinkablePage {
  id: string;
  title: string;
  icon: string | null;
  deletedAt: number | null;
}

interface PageLinkCtx {
  pages: Map<string, LinkablePage>;
  onNavigate: (pageId: string) => void;
}

/** pageLink 渲染时按 pageId 查当前标题/图标：改名同步、删除变灰都靠它。 */
export const PageLinkContext = createContext<PageLinkCtx>({
  pages: new Map(),
  onNavigate: () => undefined,
});

/**
 * 双链内联内容（BlockNote 0.59 自定义 inline content）：
 * 只存 pageId，不存标题快照。content: "none" 为原子节点，
 * 光标整块跳过、退格整块删除（Notion 提及同款行为）。
 */
const pageLinkSpec = createReactInlineContentSpec(
  {
    type: "pageLink",
    propSchema: { pageId: { default: "" } },
    content: "none",
  },
  {
    render: ({ inlineContent }) => {
      // eslint-disable-next-line react-hooks/rules-of-hooks
      const { pages, onNavigate } = useContext(PageLinkContext);
      const target = pages.get(inlineContent.props.pageId);
      if (!target || target.deletedAt !== null) {
        return (
          <span className="page-link dead" title="目标页面已删除">
            <FileText size={15} strokeWidth={1.8} />
            已删除页面
          </span>
        );
      }
      return (
        <span
          className="page-link"
          role="link"
          title={target.title || "无标题"}
          onMouseDown={(e) => {
            // mousedown 抢在编辑器选区变化前跳转，避免先落光标再跳
            e.preventDefault();
            e.stopPropagation();
            onNavigate(target.id);
          }}
        >
          <span className="page-link-icon">
            {target.icon ?? <FileText size={15} strokeWidth={1.8} />}
          </span>
          {target.title || "无标题"}
        </span>
      );
    },
  },
);

export const editorSchema = BlockNoteSchema.create({
  blockSpecs: {
    ...defaultBlockSpecs,
    mathBlock: mathBlockSpec(),
    mermaidBlock: mermaidBlockSpec(),
  },
  inlineContentSpecs: {
    ...defaultInlineContentSpecs,
    pageLink: pageLinkSpec,
    mathInline: mathInlineSpec,
  },
});

