// Корень мобильного приложения (docs/plans/mobile.md): стопка экранов (дерево, заметка, поиск,
// синхронизация, конфликт, история) и системная кнопка «Назад». Экраны: tree.tsx, search.tsx,
// sync-screen.tsx, редактор markdown-library: note-editor.tsx.
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react"
import { useObservable } from "../../../plugins/markdown-library/src/observable"
import { SyncModel } from "../../../plugins/markdown-library/src/sync"
import { files } from "./api"
import { Header, Toasts } from "./app"
import { createMobileContext } from "./ctx"
import { MobileLibrary } from "./library"
import { createNoteEditor } from "./note-editor"
import { SearchScreen } from "./search"
import { ConfirmHost } from "./sheet"
import { createSyncScreens } from "./sync-screen"
import { TreeScreen } from "./tree"
import { backLayers } from "./ui"

type Screen =
  | { kind: "list"; dir: string }
  | { kind: "note"; path: string }
  | { kind: "sync" }
  | { kind: "search" }
  | { kind: "conflict"; path: string }
  | { kind: "history"; path: string }

/** Путь `p` после переноса `from` → `to`: `undefined` не затронут, `null` удалён вместе с `from`. */
function moved(p: string, from: string, to: string | null): string | null | undefined {
  if (p !== from && !p.startsWith(`${from}/`)) return undefined
  return to === null ? null : to + p.slice(from.length)
}

/** Экран после переноса `from` → `to`: `undefined` не затронут, `null` убран. */
function movedScreen(s: Screen, from: string, to: string | null): Screen | null | undefined {
  if (s.kind === "list") {
    const m = s.dir ? moved(s.dir, from, to) : undefined
    return m === undefined || m === null ? m : { kind: "list", dir: m }
  }
  if (s.kind === "sync" || s.kind === "search") return undefined
  const m = moved(s.path, from, to)
  return m === undefined || m === null ? m : { ...s, path: m }
}

/**
 * Приложение для папки библиотеки `root` (main.tsx узнаёт её до первой отрисовки): `ctx`,
 * библиотека, синхронизация и экраны создаются один раз, не во время отрисовки.
 */
export function createApp(root: string) {
  const ctx = createMobileContext()
  // Переход по ссылке или из поиска открывает заметку поверх текущего экрана: выставляет App.
  let openNote: (path: string) => void = () => {}
  const library = new MobileLibrary(ctx, root, (path) => openNote(path))
  // Состояние, конфликты, слияние и история: модель библиотеки десктопа; перед заменой файла
  // она дописывает несохранённое открытой заметки.
  const sync = new SyncModel(ctx, (file) => library.flush(file.path))
  void sync.load()
  const NoteEditor = createNoteEditor(ctx, library, { Header, sync, trash: (path) => files(root).trash(path) })
  const { SyncScreen, ConflictScreen, HistoryScreen } = createSyncScreens(ctx, sync, root, Header)

  return function App() {
    // Стопка экранов: «Назад» снимает верхний (после перехода по ссылке: предыдущая заметка).
    const [stack, setStack] = useState<Screen[]>([{ kind: "list", dir: "" }])
    useObservable(sync)
    const status = sync.statusOf(root)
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
            const m = movedScreen(s, from, to)
            if (m === undefined) next.push(s)
            else if (m !== null) next.push(m)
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
        {screen.kind === "note" && (
          <NoteEditor
            key={`${stack.length}\0${screen.path}`}
            path={screen.path}
            onBack={back}
            onConflict={(path) => push({ kind: "conflict", path })}
            onHistory={(path) => push({ kind: "history", path })}
          />
        )}
        {screen.kind === "search" && <SearchScreen library={library} onBack={back} />}
        {screen.kind === "sync" && <SyncScreen onBack={back} onConflict={(path) => push({ kind: "conflict", path })} />}
        {screen.kind === "conflict" && <ConflictScreen key={screen.path} path={screen.path} onBack={back} />}
        {screen.kind === "history" && <HistoryScreen key={screen.path} path={screen.path} onBack={back} />}
        <ConfirmHost />
        <Toasts />
      </div>
    )
  }
}
