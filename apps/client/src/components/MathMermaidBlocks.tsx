/**
 * 公式 / Mermaid 图表块（P3a）。
 * 性能口径：KaTeX、Mermaid 均动态 import 分包，页面无此类块时首屏零增量；
 * 渲染结果按源码缓存（LRU 上限），同公式重复出现/切页回来不重算。
 * 源码存 block props（tex / code），导出 MD 原样保留、搜索索引含源码。
 */
import { useEffect, useRef, useState } from "react";
import {
  createReactBlockSpec,
  createReactInlineContentSpec,
} from "@blocknote/react";
import { Sigma, Workflow } from "lucide-react";

/* ---------- KaTeX 懒加载 + 渲染缓存 ---------- */

type KatexModule = typeof import("katex");
let katexPromise: Promise<KatexModule> | null = null;
function loadKatex(): Promise<KatexModule> {
  if (!katexPromise) {
    katexPromise = Promise.all([
      import("katex"),
      // CSS 与字体随分包走，不进首屏
      import("katex/dist/katex.min.css"),
    ]).then(([mod]) => mod.default as unknown as KatexModule);
  }
  return katexPromise;
}

const CACHE_LIMIT = 500;
const mathCache = new Map<string, { html: string; error: string | null }>();

export async function renderMath(
  tex: string,
  displayMode: boolean,
): Promise<{ html: string; error: string | null }> {
  const key = `${displayMode ? "d" : "i"}\n${tex}`;
  const hit = mathCache.get(key);
  if (hit) {
    // LRU 触摸
    mathCache.delete(key);
    mathCache.set(key, hit);
    return hit;
  }
  const katex = await loadKatex();
  let result: { html: string; error: string | null };
  try {
    result = {
      html: katex.renderToString(tex, {
        displayMode,
        throwOnError: true,
        strict: false,
        trust: false,
      }),
      error: null,
    };
  } catch (e) {
    result = { html: "", error: (e as Error).message || "公式语法错误" };
  }
  mathCache.set(key, result);
  if (mathCache.size > CACHE_LIMIT) {
    const oldest = mathCache.keys().next().value;
    if (oldest !== undefined) mathCache.delete(oldest);
  }
  return result;
}

function useMathHtml(tex: string, displayMode: boolean) {
  const [state, setState] = useState<{ html: string; error: string | null }>({
    html: "",
    error: null,
  });
  useEffect(() => {
    let cancelled = false;
    if (!tex.trim()) {
      setState({ html: "", error: null });
      return;
    }
    void renderMath(tex, displayMode).then((r) => {
      if (!cancelled) setState(r);
    });
    return () => {
      cancelled = true;
    };
  }, [tex, displayMode]);
  return state;
}

/* ---------- Mermaid 懒加载 ---------- */

type MermaidModule = typeof import("mermaid");
let mermaidPromise: Promise<MermaidModule> | null = null;
let mermaidTheme = "";
function loadMermaid(): Promise<MermaidModule> {
  if (!mermaidPromise) {
    mermaidPromise = import("mermaid").then(
      (mod) => mod.default as unknown as MermaidModule,
    );
  }
  return mermaidPromise;
}

const mermaidCache = new Map<string, { svg: string; error: string | null }>();
let mermaidSeq = 0;

export async function renderMermaid(
  code: string,
): Promise<{ svg: string; error: string | null }> {
  const dark = document.documentElement.dataset.theme === "dark";
  const key = `${dark ? "dark" : "light"}\n${code}`;
  const hit = mermaidCache.get(key);
  if (hit) return hit;
  const mermaid = await loadMermaid();
  const theme = dark ? "dark" : "neutral";
  if (mermaidTheme !== theme) {
    mermaid.initialize({
      startOnLoad: false,
      theme,
      securityLevel: "strict",
      fontFamily: "inherit",
    });
    mermaidTheme = theme;
  }
  let result: { svg: string; error: string | null };
  try {
    mermaidSeq += 1;
    const { svg } = await mermaid.render(`xx-mermaid-${mermaidSeq}`, code);
    result = { svg, error: null };
  } catch (e) {
    result = { svg: "", error: (e as Error).message || "图表语法错误" };
  }
  mermaidCache.set(key, result);
  if (mermaidCache.size > CACHE_LIMIT) {
    const oldest = mermaidCache.keys().next().value;
    if (oldest !== undefined) mermaidCache.delete(oldest);
  }
  return result;
}

function useMermaidSvg(code: string) {
  const [state, setState] = useState<{ svg: string; error: string | null }>({
    svg: "",
    error: null,
  });
  useEffect(() => {
    let cancelled = false;
    if (!code.trim()) {
      setState({ svg: "", error: null });
      return;
    }
    void renderMermaid(code).then((r) => {
      if (!cancelled) setState(r);
    });
    return () => {
      cancelled = true;
    };
  }, [code]);
  return state;
}

/* ---------- 通用源码编辑器（源码 + 实时预览） ---------- */

function SourceEditor(props: {
  label: string;
  initial: string;
  placeholder: string;
  rows: number;
  onCommit: (value: string) => void;
  onCancel: () => void;
  children: React.ReactNode;
}) {
  const [value, setValue] = useState(props.initial);
  const ref = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    ref.current?.focus();
    ref.current?.select();
  }, []);
  return (
    <div className="src-block editing" contentEditable={false}>
      <div className="src-block-head">
        <span>{props.label}</span>
        <span className="src-block-actions">
          <button
            type="button"
            className="ghost-btn small"
            onMouseDown={(e) => e.preventDefault()}
            onClick={props.onCancel}
          >
            取消
          </button>
          <button
            type="button"
            className="primary-btn small"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => props.onCommit(value)}
          >
            完成
          </button>
        </span>
      </div>
      <textarea
        ref={ref}
        className="src-block-input"
        aria-label={`${props.label}源码`}
        placeholder={props.placeholder}
        rows={props.rows}
        value={value}
        spellCheck={false}
        onChange={(e) => setValue(e.target.value)}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === "Escape") props.onCancel();
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
            props.onCommit(value);
          }
        }}
      />
      {/* 实时预览：children 随 value 重渲染由父级传入 render prop 形态 */}
      <div className="src-block-preview">
        {typeof props.children === "function"
          ? (props.children as (v: string) => React.ReactNode)(value)
          : props.children}
      </div>
    </div>
  );
}

function MathPreview({ tex, displayMode }: { tex: string; displayMode: boolean }) {
  const { html, error } = useMathHtml(tex, displayMode);
  if (!tex.trim()) return <span className="src-block-empty">输入 LaTeX 公式…</span>;
  if (error) return <span className="src-block-error">{error}</span>;
  return (
    <span
      className={displayMode ? "math-display" : "math-inline"}
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
}

function MermaidPreview({ code }: { code: string }) {
  const { svg, error } = useMermaidSvg(code);
  if (!code.trim()) return <span className="src-block-empty">输入 Mermaid 图表源码…</span>;
  if (error) return <span className="src-block-error">{error}</span>;
  return (
    <div className="mermaid-svg" dangerouslySetInnerHTML={{ __html: svg }} />
  );
}

/* ---------- 块公式 ---------- */

export const mathBlockSpec = createReactBlockSpec(
  {
    type: "mathBlock",
    propSchema: { tex: { default: "" } },
    content: "none",
  },
  {
    render: ({ block, editor }) => {
      // eslint-disable-next-line react-hooks/rules-of-hooks
      const [editing, setEditing] = useState(!block.props.tex);
      const tex = block.props.tex as string;
      if (editing) {
        return (
          <SourceEditor
            label="公式"
            initial={tex}
            placeholder="E = mc^2"
            rows={3}
            onCancel={() => setEditing(false)}
            onCommit={(value) => {
              editor.updateBlock(block, { props: { tex: value } } as never);
              editor.focus();
              window.dispatchEvent(new CustomEvent("xx-doc-changed"));
              setEditing(false);
            }}
          >
            {((v: string) => <MathPreview tex={v} displayMode />) as never}
          </SourceEditor>
        );
      }
      return (
        <div
          className="src-block math-block"
          contentEditable={false}
          title="点击编辑公式"
          onClick={() => setEditing(true)}
        >
          <MathPreview tex={tex} displayMode />
        </div>
      );
    },
  },
);

/* ---------- Mermaid 图表块 ---------- */

export const mermaidBlockSpec = createReactBlockSpec(
  {
    type: "mermaidBlock",
    propSchema: { code: { default: "" } },
    content: "none",
  },
  {
    render: ({ block, editor }) => {
      // eslint-disable-next-line react-hooks/rules-of-hooks
      const [editing, setEditing] = useState(!block.props.code);
      const code = block.props.code as string;
      if (editing) {
        return (
          <SourceEditor
            label="Mermaid 图表"
            initial={code}
            placeholder={"graph TD\n  A[开始] --> B[结束]"}
            rows={6}
            onCancel={() => setEditing(false)}
            onCommit={(value) => {
              editor.updateBlock(block, { props: { code: value } } as never);
              editor.focus();
              window.dispatchEvent(new CustomEvent("xx-doc-changed"));
              setEditing(false);
            }}
          >
            {((v: string) => <MermaidPreview code={v} />) as never}
          </SourceEditor>
        );
      }
      return (
        <div
          className="src-block mermaid-block"
          contentEditable={false}
          title="点击编辑图表"
          onClick={() => setEditing(true)}
        >
          <MermaidPreview code={code} />
        </div>
      );
    },
  },
);

/* ---------- 行内公式 ---------- */

export const mathInlineSpec = createReactInlineContentSpec(
  {
    type: "mathInline",
    propSchema: { tex: { default: "" } },
    content: "none",
  },
  {
    render: ({ inlineContent }) => (
      <MathPreview tex={inlineContent.props.tex as string} displayMode={false} />
    ),
  },
);

export const MATH_SLASH = {
  title: "公式",
  subtext: "LaTeX 块公式",
  group: "高级块",
  aliases: ["math", "latex", "公式", "katex"],
  icon: <Sigma size={16} strokeWidth={1.8} />,
};
export const MERMAID_SLASH = {
  title: "Mermaid 图表",
  subtext: "流程图 / 时序图 / 甘特图",
  group: "高级块",
  aliases: ["mermaid", "图表", "流程图", "diagram"],
  icon: <Workflow size={16} strokeWidth={1.8} />,
};
