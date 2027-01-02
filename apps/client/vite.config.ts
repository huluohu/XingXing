import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const pkg = JSON.parse(
  readFileSync(path.join(here, "package.json"), "utf8"),
) as { version: string };

/**
 * SW 缓存名随版本号（P2）：public/sw.js 里写占位符 __MIGU_VERSION__，
 * 构建后注入 package.json 版本，缓存名 mg-shell-v<version> 与发版对齐，
 * 旧缓存随 activate 清理，不再靠手改 sw.js。
 */
function swVersionPlugin(): Plugin {
  return {
    name: "migu-sw-version",
    apply: "build",
    closeBundle() {
      const swPath = path.join(here, "dist", "sw.js");
      if (!existsSync(swPath)) {
        throw new Error("dist/sw.js 不存在，SW 版本注入失败");
      }
      const src = readFileSync(swPath, "utf8");
      if (!src.includes("__MIGU_VERSION__")) {
        throw new Error("sw.js 缺 __MIGU_VERSION__ 占位符，缓存名无法随版本");
      }
      writeFileSync(swPath, src.replaceAll("__MIGU_VERSION__", pkg.version));
    },
  };
}

// Tauri 2 要求固定端口且不清空终端；Web 预览同配置。
export default defineConfig({
  plugins: [react(), swVersionPlugin()],
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
    host: "127.0.0.1",
  },
  preview: {
    port: 4173,
    strictPort: true,
    host: "127.0.0.1",
  },
  build: {
    target: "es2022",
    sourcemap: false,
  },
});
