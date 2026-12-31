import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import { initPwa } from "./pwa";
import "./styles.css";

initPwa();

// MantineProvider 只服务 BlockNote 编辑器，随 EditorPane 懒加载分包，
// 不进首屏主包（见 components/EditorPane.tsx 默认导出包装）。
ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
