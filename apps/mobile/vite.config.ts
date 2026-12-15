import process from "node:process"
import { fileURLToPath } from "node:url"
import { defineConfig } from "vite"
import react from "@vitejs/plugin-react"
import tailwindcss from "@tailwindcss/vite"
import { noE2eInBuild } from "../../scripts/no-e2e-in-build"

// На телефоне `tauri android dev` задаёт адрес ПК в TAURI_DEV_HOST.
const host = process.env.TAURI_DEV_HOST

export default defineConfig({
  plugins: [react(), tailwindcss(), noE2eInBuild()],
  // Модули markdown-library импортируют свои компоненты shadcn как `@/components/ui/…`.
  resolve: {
    alias: { "@/components/ui": fileURLToPath(new URL("../../plugins/markdown-library/src/components/ui", import.meta.url)) },
  },
  clearScreen: false,
  // Бандл лежит в APK, лимит Vite (500 kB) рассчитан на сеть.
  build: { chunkSizeWarningLimit: 2048 },
  // Порт не как у десктопа (1420): оба можно запускать одновременно.
  server: {
    port: 1430,
    strictPort: true,
    host: host || false,
    hmr: host ? { protocol: "ws", host, port: 1431 } : undefined,
    watch: { ignored: ["**/src-tauri/**"] },
  },
})
