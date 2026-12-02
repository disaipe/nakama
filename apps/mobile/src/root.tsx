// Корень мобильного приложения (docs/plans/mobile.md): экраны списка, заметки и синхронизации,
// системная кнопка «Назад». Экраны: app.tsx, редактор markdown-library: note-editor.tsx.
import { useCallback, useEffect, useState } from "react"
import { listen } from "@tauri-apps/api/event"
import { files, sync, type Status } from "./api"
import { Header, NoteList, SyncScreen, Toasts, type Screen } from "./app"
import { createMobileContext } from "./ctx"
import { MobileLibrary } from "./library"
import { createNoteEditor } from "./note-editor"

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

/**
 * Приложение для папки библиотеки `root` (main.tsx узнаёт её до первой отрисовки): `ctx`,
 * библиотека и экран заметки создаются один раз, не во время отрисовки.
 */
export function createApp(root: string) {
  const ctx = createMobileContext()
  // Переход по ссылке в заметке открывает другую заметку: экран выставляет App.
  let openNote: (path: string) => void = () => {}
  const library = new MobileLibrary(ctx, root, (path) => openNote(path))
  const NoteEditor = createNoteEditor(ctx, library, { Header, trash: (path) => files(root).trash(path) })

  return function App() {
    const [screen, setScreen] = useState<Screen>({ kind: "list", dir: "" })
    const [status, reloadStatus] = useSyncStatus()
    useEffect(() => {
      openNote = (path) => setScreen({ kind: "note", path })
    }, [])
    // Системная кнопка «Назад»: шаг назад по экранам, а не выход из приложения.
    const back = useCallback(() => {
      setScreen((s) => {
        if (s.kind === "note") return { kind: "list", dir: s.path.split("/").slice(0, -1).join("/") }
        if (s.kind === "list" && s.dir) return { kind: "list", dir: s.dir.split("/").slice(0, -1).join("/") }
        return { kind: "list", dir: "" }
      })
    }, [])
    useEffect(() => {
      const atTop = screen.kind === "list" && !screen.dir
      if (atTop) return
      history.pushState(null, "")
      const onPop = () => back()
      addEventListener("popstate", onPop)
      return () => removeEventListener("popstate", onPop)
    }, [screen, back])

    return (
      <div className="flex h-full flex-col bg-background text-foreground">
        {screen.kind === "list" && (
          <NoteList root={root} dir={screen.dir} status={status} onOpen={setScreen} onBack={screen.dir ? () => history.back() : undefined} />
        )}
        {screen.kind === "note" && <NoteEditor key={screen.path} path={screen.path} onBack={() => history.back()} />}
        {screen.kind === "sync" && <SyncScreen root={root} status={status} reloadStatus={reloadStatus} onBack={() => history.back()} />}
        <Toasts />
      </div>
    )
  }
}
