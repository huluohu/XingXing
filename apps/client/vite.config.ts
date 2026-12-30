import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// Tauri 2 要求固定端口且不清空终端；Web 预览同配置。
export default defineConfig({
  plugins: [react()],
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
