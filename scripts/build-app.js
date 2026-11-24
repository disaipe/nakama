#!/usr/bin/env node
// Релизная сборка приложения с копированием результата в bin/.
//
//   npm run build:app                        — только бинарник (для разработки), профиль release-local
//   npm run build:release                    — бинарник и пакеты из bundle.targets в tauri.conf.json
//   npm run build:release -- --bundles deb   — бинарник и указанный формат
//
// `--cargo-profile <имя>` — профиль Cargo (см. корневой Cargo.toml); по умолчанию release.
//
// Cargo собирает в общий target/ workspace (там кэш инкрементальной сборки);
// в bin/ попадают только файлы этой сборки: бинарник и пакеты, созданные в ней.
// Каталог bin/ не очищается: файлы с теми же именами заменяются, остальные остаются как есть.
import { spawnSync } from "node:child_process"
import { copyFileSync, existsSync, mkdirSync, readdirSync, renameSync, statSync } from "node:fs"
import path from "node:path"
import process from "node:process"

const root = path.resolve(import.meta.dirname, "..")
const args = process.argv.slice(2)
const i = args.indexOf("--cargo-profile")
const profile = i === -1 ? "release" : args.splice(i, 2)[1]
const release = path.join(root, "target", profile)
const bin = path.join(root, "bin")
const exe = process.platform === "win32" ? "nakama.exe" : "nakama"

const started = Date.now()
const cargoArgs = profile === "release" ? [] : ["--", "--profile", profile]
const build = spawnSync("npx", ["tauri", "build", ...args, ...cargoArgs], {
  cwd: path.join(root, "apps/desktop"),
  stdio: "inherit",
  shell: process.platform === "win32",
})
if (build.status !== 0) process.exit(build.status ?? 1)
console.log(`Built in ${Math.round((Date.now() - started) / 1000)} s (profile ${profile})`)

mkdirSync(bin, { recursive: true })

// Копия рядом и переименование: запущенный бинарник поверх не перезаписать (Text file busy),
// а заменить можно — работающий процесс останется со старым файлом.
const copy = (from) => {
  const to = path.join(bin, path.basename(from))
  const tmp = `${to}.tmp`
  copyFileSync(from, tmp)
  renameSync(tmp, to)
  console.log(`  ${path.relative(root, to)}`)
}

console.log("Copied to bin/:")
copy(path.join(release, exe))

// Пакеты: bundle/<формат>/<файл>, только созданные этой сборкой.
const bundleDir = path.join(release, "bundle")
if (existsSync(bundleDir)) {
  for (const format of readdirSync(bundleDir)) {
    const dir = path.join(bundleDir, format)
    if (!statSync(dir).isDirectory()) continue
    for (const name of readdirSync(dir)) {
      const file = path.join(dir, name)
      const st = statSync(file)
      if (st.isFile() && st.mtimeMs >= started) copy(file)
    }
  }
}
