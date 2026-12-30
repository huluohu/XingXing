import { useEffect, useRef } from "react";
import { useCreateBlockNote } from "@blocknote/react";
import { BlockNoteView } from "@blocknote/mantine";
import { zh } from "@blocknote/core/locales";
import type { PartialBlock } from "@blocknote/core";
import "@blocknote/mantine/style.css";

interface Props {
  pageId: string;
  /** BlockNote 文档 JSON；null 表示新页面。 */
  initialContent: unknown;
  onChange: (content: unknown) => void;
  /** 供大纲面板读取标题块。 */
  onHeadings: (headings: { id: string; level: number; text: string }[]) => void;
}

/**
 * BlockNote 编辑器。key=pageId 由父组件保证切页重建实例，
 * initialContent 只在挂载时读一次。
 */
export default function EditorPane({ initialContent, onChange, onHeadings }: Props) {
  const editor = useCreateBlockNote({
    dictionary: zh,
    initialContent:
      Array.isArray(initialContent) && initialContent.length > 0
        ? (initialContent as PartialBlock[])
        : undefined,
  });
  const first = useRef(true);

  useEffect(() => {
    // 挂载后先报一次大纲（不触发保存）
    emitHeadings();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const emitHeadings = () => {
    const headings: { id: string; level: number; text: string }[] = [];
    const walk = (blocks: typeof editor.document) => {
      for (const b of blocks) {
        if (b.type === "heading") {
          const text = (b.content as { text?: string }[] | undefined)
            ?.map((c) => c.text ?? "")
            .join("");
          if (text) {
            headings.push({
              id: b.id,
              level: (b.props as { level?: number })?.level ?? 1,
              text,
            });
          }
        }
        if (b.children?.length) walk(b.children as typeof editor.document);
      }
    };
    walk(editor.document);
    onHeadings(headings);
  };

  return (
    <div data-testid="editor">
      <BlockNoteView
        editor={editor}
        theme="light"
        onChange={() => {
          if (first.current) {
            first.current = false;
          }
          onChange(editor.document);
          emitHeadings();
        }}
      />
    </div>
  );
}
