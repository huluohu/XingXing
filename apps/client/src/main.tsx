import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import { initPwa } from "./pwa";
import "./styles.css";

initPwa();

// MantineProvider 只服务 BlockNote 编辑器，随 EditorPane 懒加载分包，
// 不进首屏主包（见 components/EditorPane.tsx 默认导出包装）。
/** 全局错误边界：渲染崩溃时给出恢复入口，不白屏。 */
class ErrorBoundary extends React.Component<
  { children: React.ReactNode },
  { error: Error | null }
> {
  state: { error: Error | null } = { error: null };
  static getDerivedStateFromError(error: Error) {
    return { error };
  }
  componentDidCatch(error: Error) {
    console.error("[xingxing] 界面崩溃", error);
  }
  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div
        style={{
          minHeight: "100dvh",
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          justifyContent: "center",
          gap: 12,
          padding: 24,
          textAlign: "center",
          fontFamily: "-apple-system, 'PingFang SC', 'Microsoft YaHei', sans-serif",
        }}
      >
        <h2 style={{ margin: 0 }}>界面出了点问题</h2>
        <p style={{ margin: 0, opacity: 0.65, maxWidth: 420 }}>
          你的数据都在本地/服务端，不会因为这次崩溃丢失。重新加载即可恢复。
        </p>
        <button
          onClick={() => window.location.reload()}
          style={{
            padding: "9px 22px",
            border: "none",
            borderRadius: 9,
            background: "#d63a2a",
            color: "#fff",
            fontSize: 15,
            cursor: "pointer",
          }}
        >
          重新加载
        </button>
      </div>
    );
  }
}

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </React.StrictMode>,
);
