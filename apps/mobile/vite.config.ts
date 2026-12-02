import process from "node:process"
import { defineConfig } from "vite"
import react from "@vitejs/plugin-react"
import tailwindcss from "@tailwindcss/vite"

// На телефоне `tauri android dev` задаёт адрес ПК в TAURI_DEV_HOST.
const host = process.env.TAURI_DEV_HOST

export default defineConfig({
  plugins: [react(), tailwindcss()],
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
