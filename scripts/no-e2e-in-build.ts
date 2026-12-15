// Защита рабочей сборки от сценариев e2e (vite.config.ts приложений): сценарий подключается в
// main.tsx только как `if (import.meta.env.DEV) void import("./e2e")`, и в сборке ветка
// выпадает. Попал в бандл (подключён без условия): сборка падает, а не уходит к пользователю.
// Так 8 декабря 2026 сценарий из сборки переписал настройки пользователя.
import type { Plugin } from "vite"

export function noE2eInBuild(): Plugin {
  return {
    name: "nakama-no-e2e-in-build",
    apply: "build",
    transform(_code, id) {
      if (/[\\/]src[\\/]e2e\.tsx?$/.test(id.split("?")[0])) {
        this.error(`сценарий e2e попал в рабочую сборку (${id}): подключайте его только как if (import.meta.env.DEV) void import("./e2e")`)
      }
      return null
    },
  }
}
