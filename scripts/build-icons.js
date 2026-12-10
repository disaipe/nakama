// Иконки приложений из исходников assets/icon/ (описание: assets/icon/icon.json).
// tauri icon пишет полный набор во временную папку, отсюда раскладываем только нужное:
// десктоп и мобильное приложение (их icons/) и ресурсы Android (mipmap, цвет фона).
import { execFileSync } from "node:child_process"
import { cpSync, mkdtempSync, readdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const root = join(import.meta.dirname, "..")
const out = mkdtempSync(join(tmpdir(), "nakama-icons-"))

try {
  execFileSync("npx", ["tauri", "icon", join(root, "assets/icon/icon.json"), "-o", out], {
    cwd: join(root, "apps/desktop"),
    stdio: ["ignore", "ignore", "inherit"],
  })

  // В каждую папку icons/ кладём те же файлы, что там уже лежат (их перечисляет tauri.conf.json и сборка пакетов).
  for (const app of ["apps/desktop", "apps/mobile"]) {
    const dir = join(root, app, "src-tauri/icons")
    for (const name of readdirSync(dir)) cpSync(join(out, name), join(dir, name))
  }

  const res = join(root, "apps/mobile/src-tauri/gen/android/app/src/main/res")
  for (const sub of readdirSync(join(out, "android"))) {
    cpSync(join(out, "android", sub), join(res, sub), { recursive: true })
  }
  console.log("Иконки обновлены")
} finally {
  rmSync(out, { recursive: true, force: true })
}
