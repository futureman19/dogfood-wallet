import { defineConfig, externalizeDepsPlugin } from "electron-vite";
import react from "@vitejs/plugin-react";
import { resolve } from "node:path";

// electron-vite: three builds (main, preload, renderer). The main process is CommonJS with two
// entries: the app and the fresh-context worker (a node:worker_threads entry that imports only the
// core's backup module). @bsv/sdk is not a desktop dependency on purpose: it is bundled from the
// repository root so exactly one copy of the SDK exists in the process.
export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin()],
    build: {
      lib: {
        entry: {
          index: resolve(__dirname, "src/main/index.ts"),
          "fresh-context-worker": resolve(__dirname, "src/main/fresh-context-worker.ts"),
        },
      },
      rollupOptions: { output: { format: "cjs", entryFileNames: "[name].js" } },
    },
  },
  preload: {
    plugins: [externalizeDepsPlugin()],
    build: {
      lib: { entry: resolve(__dirname, "src/preload/index.ts") },
      rollupOptions: { output: { format: "cjs", entryFileNames: "[name].js" } },
    },
  },
  renderer: {
    root: resolve(__dirname, "src/renderer"),
    build: { rollupOptions: { input: resolve(__dirname, "src/renderer/index.html") } },
    plugins: [react()],
  },
});
