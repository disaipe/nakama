// Корень мобильного приложения (docs/plans/mobile.md): стопка экранов (дерево, заметка, поиск,
// синхронизация) и системная кнопка «Назад». Экраны: tree.tsx, search.tsx, app.tsx,
// редактор markdown-library: note-editor.tsx.
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react"
import { listen } from "@tauri-apps/api/event"
import { files, sync, type Status } from "./api"
import { Header, SyncScreen, Toasts } from "./app"
import { createMobileContext } from "./ctx"
import { MobileLibrary } from "./library"
import { createNoteEditor } from "./note-editor"
import { SearchScreen } from "./search"
import { ConfirmHost } from "./sheet"
import { TreeScreen } from "./tree"
import { backLayers } from "./ui"

type Screen = { kind: "list"; dir: string } | { kind: "note"; path: string } | { kind: "sync" } | { kind: "search" }

/** Состояние синхронизации библиотеки (событие `sync://status`). */
function useSyncStatus(): [Status | null, () => void] {
  const [status, setStatus] = useState<Status | null>(null)
  const reload = useCallback(() => void sync.status().then((l) => setStatus(l[0] ?? null)), [])
  useEffect(() => {
    reload()
    const un = listen<Status>("sync://status", (e) => setStatus(e.payload))
    return () => void un.then((f) => f())
  }, [reload])
  return [status, reload]
}

/** Путь `p` после переноса `from` → `to`: `undefined` не затронут, `null` удалён вместе с `from`. */
function moved(p: string, from: string, to: string | null): string | null | undefined {
  if (p !== from && !p.startsWith(`${from}/`)) return undefined
  return to === null ? null : to + p.slice(from.length)
}

/**
 * Приложение для папки библиотеки `root` (main.tsx узнаёт её до первой отрисовки): `ctx`,
 * библиотека и экран заметки создаются один раз, не во время отрисовки.
 */
export function createApp(root: string) {
  const ctx = createMobileContext()
  // Переход по ссылке или из поиска открывает заметку поверх текущего экрана: выставляет App.
  let openNote: (path: string) => void = () => {}
  const library = new MobileLibrary(ctx, root, (path) => openNote(path))
  const NoteEditor = createNoteEditor(ctx, library, { Header, trash: (path) => files(root).trash(path) })

  return function App() {
    // Стопка экранов: «Назад» снимает верхний (после перехода по ссылке: предыдущая заметка).
    const [stack, setStack] = useState<Screen[]>([{ kind: "list", dir: "" }])
    const [status, reloadStatus] = useSyncStatus()
    const layers = useSyncExternalStore(backLayers.subscribe, backLayers.get)
    const push = useCallback((s: Screen) => setStack((st) => [...st, s]), [])
    const back = useCallback(() => history.back(), [])

    useEffect(() => {
      openNote = (path) => push({ kind: "note", path })
      // Переименовали или перенесли папку/заметку: экраны в стопке следуют за ней, удалённые уходят.
      return library.onMoved((from, to) =>
        setStack((st) => {
          const next: Screen[] = []
          for (const s of st) {
            const key = s.kind === "note" ? s.path : s.kind === "list" ? s.dir : null
            const m = key ? moved(key, from, to) : undefined
            if (m === undefined) next.push(s)
            else if (m !== null) next.push(s.kind === "note" ? { kind: "note", path: m } : { kind: "list", dir: m })
          }
          return next.length ? next : [{ kind: "list", dir: "" }]
        }),
      )
    }, [push])

    // Системная «Назад»: одна запись истории («сторож»), пока есть куда возвращаться (экран под
    // верхним или открытый лист). Событие закрывает лист или снимает экран; без сторожа
    // «Назад» на корне закрывает приложение.
    const canBack = stack.length > 1 || layers.length > 0
    const guard = useRef(false)
    const skipPop = useRef(false)
    // После каждого «Назад» перерисовка: эффект ниже заново ставит сторожа, если он ещё нужен
    // (в том числе когда пропущенное событие пришло уже после открытия нового листа).
    const [, bump] = useState(0)
    useEffect(() => {
      if (canBack && !guard.current) {
        history.pushState({ nakama: true }, "")
        guard.current = true
      } else if (!canBack && guard.current) {
        // Сторож больше не нужен (лист закрыли касанием): убрать запись, экраны не трогать.
        skipPop.current = true
        guard.current = false
        history.back()
      }
    })
    useEffect(() => {
      const onPop = () => {
        guard.current = false
        bump((n) => n + 1)
        if (skipPop.current) {
          skipPop.current = false
          return
        }
        const top = backLayers.top()
        if (top) top()
        else setStack((st) => (st.length > 1 ? st.slice(0, -1) : st))
      }
      addEventListener("popstate", onPop)
      return () => removeEventListener("popstate", onPop)
    }, [])

    const screen = stack[stack.length - 1]
    return (
      <div className="flex h-full flex-col bg-background text-foreground">
        {screen.kind === "list" && (
          <TreeScreen
            key={screen.dir}
            root={root}
            library={library}
            dir={screen.dir}
            status={status}
            onOpenDir={(dir) => push({ kind: "list", dir })}
            onOpenNote={(path) => push({ kind: "note", path })}
            onSearch={() => push({ kind: "search" })}
            onSync={() => push({ kind: "sync" })}
            onBack={stack.length > 1 ? back : undefined}
          />
        )}
        {screen.kind === "note" && <NoteEditor key={`${stack.length}\0${screen.path}`} path={screen.path} onBack={back} />}
        {screen.kind === "search" && <SearchScreen library={library} onBack={back} />}
        {screen.kind === "sync" && <SyncScreen root={root} status={status} reloadStatus={reloadStatus} onBack={back} />}
        <ConfirmHost />
        <Toasts />
      </div>
    )
  }
}
