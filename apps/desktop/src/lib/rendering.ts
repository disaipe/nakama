import { invoke, isTauri } from "@tauri-apps/api/core"

import { writeLog } from "./log"
import { Store } from "./store"

/**
 * «Ускорение отрисовки видеокартой»: композитинг WebKitGTK (`src-tauri/src/rendering.rs`).
 * Выключено (по умолчанию): весь текст сглажен одинаково, но анимации перерисовывает процессор.
 * Включено: прокрутка и анимации идут через видеокарту, текст в прокручиваемых областях
 * выглядит чуть полужирным. Значение хранит ядро (`rendering.json`), действует после перезапуска:
 * выключить композитинг у работающего окна нельзя без поломки прокрутки колесом.
 *
 * `saved`: сохранённое значение, `active`: с каким запущено окно (`null`: ещё не прочитано).
 */
export const gpuRendering = new Store<{ saved: boolean; active: boolean } | null>(null)

/** Прочитать сохранённое значение при запуске. */
export function startRendering() {
  if (!isTauri()) return
  invoke<boolean>("rendering_gpu")
    .then((on) => gpuRendering.set({ saved: on, active: on }))
    .catch((e) => writeLog("error", "app", "rendering_gpu failed:", e))
}

/** Сохранить новое значение (применится после перезапуска). */
export function setGpuRendering(on: boolean) {
  const cur = gpuRendering.get()
  if (!cur) return
  gpuRendering.set({ ...cur, saved: on })
  invoke("rendering_set_gpu", { enabled: on }).catch((e) => {
    writeLog("error", "app", "rendering_set_gpu failed:", e)
    gpuRendering.set(cur)
  })
}
