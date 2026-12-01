/**
 * Сборка плагина nakama: один CommonJS-файл main.js (+ main.css) и manifest.json.
 *
 *   vite build                        сборка в dist/<id>/ (папку можно копировать в папку плагинов приложения)
 *   vite build --watch --mode development
 *                                     пересборка при изменениях прямо в папку плагинов приложения;
 *                                       приложение подхватывает новую версию без перезапуска.
 *
 * Папку назначения можно задать явно: NAKAMA_PLUGINS_DIR=/путь npm run dev
 *
 * Использование в vite.config.ts плагина:
 *   import { nakamaPlugin } from "@nakama/plugin-api/vite"
 *   export default nakamaPlugin(import.meta.dirname)
 */
import { copyFileSync, cpSync, existsSync, readdirSync, readFileSync, rmSync } from "node:fs"
import { homedir } from "node:os"
import path from "node:path"
import process from "node:process"
import tailwindcss from "@tailwindcss/vite"
import react from "@vitejs/plugin-react"
import { defineConfig, type Plugin, type UserConfigFnObject } from "vite"

// Эти модули отдаёт приложение; в бандл плагина их включать нельзя.
const SHARED = ["react", "react-dom", "react/jsx-runtime", "@nakama/plugin-api", "@nakama/plugin-api/ui"]

// Папка плагинов приложения: <app_data_dir>/plugins (идентификатор приложения из tauri.conf.json).
const APP_ID = "ru.disaipe.nakama"
const appPluginsDir = () => {
  if (process.env.NAKAMA_PLUGINS_DIR) return process.env.NAKAMA_PLUGINS_DIR
  const dataHome = process.env.XDG_DATA_HOME || path.join(homedir(), ".local/share")
  return path.join(dataHome, APP_ID, "plugins")
}

/** manifest.json, описание README*.md и картинки к нему из `docs/` кладутся рядом с main.js. */
const copyPluginFiles = (dir: string, outDir: string): Plugin => ({
  name: "nakama-copy-plugin-files",
  writeBundle() {
    copyFileSync(path.join(dir, "manifest.json"), path.join(outDir, "manifest.json"))
    for (const name of readdirSync(dir)) {
      if (/^README(\.[a-z]{2,3}(-[a-z]{2})?)?\.md$/i.test(name)) copyFileSync(path.join(dir, name), path.join(outDir, name))
    }
    const docs = path.join(dir, "docs")
    rmSync(path.join(outDir, "docs"), { recursive: true, force: true })
    if (existsSync(docs)) cpSync(docs, path.join(outDir, "docs"), { recursive: true })
  },
})

/** Конфиг Vite для плагина из папки `dir` (там лежат manifest.json и src/main.tsx). */
export function nakamaPlugin(dir: string): UserConfigFnObject {
  const manifestPath = path.join(dir, "manifest.json")
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { id: string }
  return defineConfig(({ mode }) => {
    const dev = mode === "development"
    const outDir = dev ? path.join(appPluginsDir(), manifest.id) : path.resolve(dir, "dist", manifest.id)
    return {
      plugins: [react(), tailwindcss(), copyPluginFiles(dir, outDir)],
      resolve: { alias: { "@": path.resolve(dir, "./src") } },
      // В библиотечном режиме Vite не подставляет NODE_ENV, а зависимости (radix-ui) его читают.
      define: { "process.env.NODE_ENV": JSON.stringify(dev ? "development" : "production") },
      build: {
        outDir,
        // В dev не чистим папку: иначе приложение увидит плагин без main.js посреди пересборки.
        emptyOutDir: !dev,
        minify: !dev,
        sourcemap: dev ? "inline" : false,
        // Приложение загружает только main.js, поэтому динамические import() встраиваем в него.
        chunkSizeWarningLimit: 4096,
        lib: {
          entry: path.join(dir, "src/main.tsx"),
          formats: ["cjs"],
          fileName: () => "main.js",
          cssFileName: "main",
        },
        rollupOptions: {
          external: (id) => SHARED.includes(id),
          output: { inlineDynamicImports: true },
        },
      },
    }
  })
}
