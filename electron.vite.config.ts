import { resolve } from "node:path";
import { defineConfig, externalizeDepsPlugin } from "electron-vite";
import react from "@vitejs/plugin-react";

// main / preload 走 Node 侧：外部化 node 内置与 native 依赖，只 bundle 我们自己的源码。
// renderer 是纯浏览器环境：react 由 vite 打包。
export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin()],
    build: {
      outDir: resolve("out/main"),
      lib: { entry: resolve("app/main/index.ts") },
    },
  },
  preload: {
    plugins: [externalizeDepsPlugin()],
    build: {
      outDir: resolve("out/preload"),
      lib: { entry: resolve("app/preload/index.ts") },
    },
  },
  renderer: {
    root: resolve("app/renderer"),
    plugins: [react()],
    build: {
      outDir: resolve("out/renderer"),
      rollupOptions: { input: resolve("app/renderer/index.html") },
    },
  },
});
