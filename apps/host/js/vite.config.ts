// Бандл логики nakama-host под Node 20+: один файл js/dist/host.mjs со всеми зависимостями
// (React из контракта плагинов тоже: модули логики импортируют его только ради типов и
// контекстов, DOM им не нужен). Файл вшивает в бинарник apps/host/build.rs.
import { defineConfig } from "vite"

export default defineConfig({
  root: import.meta.dirname,
  logLevel: "warn",
  build: {
    ssr: "host.ts",
    target: "node20",
    outDir: "dist",
    emptyOutDir: true,
    minify: false,
    sourcemap: false,
    rollupOptions: {
      output: { format: "es", entryFileNames: "host.mjs", codeSplitting: false },
    },
  },
  ssr: { noExternal: true, target: "node" },
  define: { "import.meta.env.DEV": "false", "process.env.NODE_ENV": JSON.stringify("production") },
})
