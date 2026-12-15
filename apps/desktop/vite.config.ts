import path from "node:path";
import process from "node:process";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { pluginTheme } from "./scripts/plugin-theme";
import { noE2eInBuild } from "../../scripts/no-e2e-in-build";

const host = process.env.TAURI_DEV_HOST;

// https://vite.dev/config/
export default defineConfig(() => ({
  plugins: [react(), tailwindcss(), noE2eInBuild(), pluginTheme(
      path.resolve(import.meta.dirname, "src/index.css"),
      path.resolve(import.meta.dirname, "../../packages/plugin-api/theme.css"),
    )],
  resolve: {
    alias: {
      "@": path.resolve(import.meta.dirname, "./src"),
    },
  },

  // Vite options tailored for Tauri development and only applied in `tauri dev` or `tauri build`
  // 1. prevent Vite from obscuring rust errors
  clearScreen: false,
  // Десктоп-приложение грузит бандл с диска, лимит Vite (500 kB) рассчитан на сеть.
  build: { chunkSizeWarningLimit: 2048 },
  // 2. tauri expects a fixed port, fail if that port is not available
  server: {
    port: 1420,
    strictPort: true,
    host: host || false,
    hmr: host
      ? {
          protocol: "ws",
          host,
          port: 1421,
        }
      : undefined,
    watch: {
      // 3. tell Vite to ignore watching `src-tauri`
      ignored: ["**/src-tauri/**"],
    },
  },
}));
