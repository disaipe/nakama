// Корень мобильного приложения (docs/plans/mobile.md): разделы внизу («Заметки», «Агенты»,
// «Настройки»), у «Заметок» и «Настроек» свои стопки экранов, системная кнопка «Назад». Экраны:
// tree.tsx, search.tsx, sync-screen.tsx, settings.tsx, agents/, редактор: note-editor.tsx.
import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react"
import { Bot, NotebookText, Settings } from "lucide-react"
import { useObservable } from "../../../plugins/markdown-library/src/observable"
import { SyncModel } from "../../../plugins/markdown-library/src/sync"
import { PhoneLink } from "./agents/link"
import { createAgentsSection } from "./agents/screen"
import { files } from "./api"
import { Header, Toasts } from "./app"
import { createMobileContext } from "./ctx"
import { t } from "./i18n"
import { presetSearch } from "./last-search"
import { MobileLibrary } from "./library"
import { createNoteEditor } from "./note-editor"
import { SearchScreen } from "./search"
import { createSettings, type SettingsPage } from "./settings"
import { ConfirmHost } from "./sheet"
import { createSyncScreens } from "./sync-screen"
import { TreeScreen } from "./tree"
import { backLayers, useKeyboardOpen } from "./ui"

type Screen =
  | { kind: "list"; dir: string }
  | { kind: "note"; path: string }
  | { kind: "sync" }
  | { kind: "search" }
  | { kind: "conflict"; path: string }
  | { kind: "history"; path: string }

type Section = "notes" | "agents" | "settings"
const SECTIONS: readonly Section[] = ["notes", "agents", "settings"]

/** Экраны вкладки «Настройки»: главный и разделы; конфликт и история из синхронизации заметок. */
type SettingsScreen = { kind: "home" } | { kind: SettingsPage } | { kind: "conflict"; path: string } | { kind: "history"; path: string }
const SECTION_KEY = "nakama.mobile.section"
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
  let openSearch: (query: string) => void = () => {}
  const library = new MobileLibrary(
    ctx,
    root,
    (path) => openNote(path),
    (query) => openSearch(query),
  )
  // Состояние, конфликты, слияние и история: модель библиотеки десктопа; перед заменой файла
  // она дописывает несохранённое открытой заметки.
  const sync = new SyncModel(ctx, (file) => library.flush(file.path))
  void sync.load()
  const NoteEditor = createNoteEditor(ctx, library, { Header, sync, trash: (path) => files(root).trash(path) })
  const syncScreens = createSyncScreens(ctx, sync, root, Header)
  const { SyncScreen, ConflictScreen, HistoryScreen, BackgroundScreen } = syncScreens
  // Раздел «Агенты»: связь с ПК через канал компаньона (agents/). Пока связь не настроена, раздел
  // ведёт на её экран в «Настройках»: выставляет App.
  const link = new PhoneLink()
  let openSettings: (page: SettingsPage) => void = () => {}
  const { AgentsSection, LinkScreen } = createAgentsSection(ctx, link, () => openSettings("agents"))
  const { SettingsHome, DevicesPage } = createSettings(ctx, sync, root, link, syncScreens)

  return function App() {
    // Раздел внизу: «Заметки», «Агенты» или «Настройки», у каждого свои экраны; выбор запоминается.
    const [section, setSection] = useState<Section>(() => SECTIONS.find((x) => x === localStorage.getItem(SECTION_KEY)) ?? "notes")
    const sectionRef = useRef(section)
    useEffect(() => {
      sectionRef.current = section
      localStorage.setItem(SECTION_KEY, section)
    }, [section])
    // Стопка экранов: «Назад» снимает верхний (после перехода по ссылке: предыдущая заметка).
    const [stack, setStack] = useState<Screen[]>([{ kind: "list", dir: "" }])
    useObservable(sync)
    const status = sync.statusOf(root)
    const layers = useSyncExternalStore(backLayers.subscribe, backLayers.get)
    const push = useCallback((s: Screen) => setStack((st) => [...st, s]), [])
    const [settingsStack, setSettingsStack] = useState<SettingsScreen[]>([{ kind: "home" }])
    const pushSettings = useCallback((s: SettingsScreen) => setSettingsStack((st) => [...st, s]), [])
    const back = useCallback(() => history.back(), [])

    useEffect(() => {
      openNote = (path) => push({ kind: "note", path })
      openSearch = (query) => {
        presetSearch(query)
        push({ kind: "search" })
      }
      openSettings = (page) => {
        setSection("settings")
        setSettingsStack([{ kind: "home" }, { kind: page }])
      }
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
    const canBack = (section === "notes" && stack.length > 1) || (section === "settings" && settingsStack.length > 1) || layers.length > 0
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
        else if (sectionRef.current === "notes") setStack((st) => (st.length > 1 ? st.slice(0, -1) : st))
        else if (sectionRef.current === "settings") setSettingsStack((st) => (st.length > 1 ? st.slice(0, -1) : st))
      }
      addEventListener("popstate", onPop)
      return () => removeEventListener("popstate", onPop)
    }, [])

    const keyboard = useKeyboardOpen()
    const screen = stack[stack.length - 1]
    const settingsScreen = settingsStack[settingsStack.length - 1]
    // Нижняя панель разделов: в «Агентах», в «Настройках» и на первом экране «Заметок» (в заметке
    // и прочих экранах она отняла бы место у редактора и панели оформления).
    // С открытой клавиатурой панели нет: иначе она ложится на поле ввода над клавиатурой.
    const tabs = (section !== "notes" || stack.length === 1) && !keyboard
    const tab = (id: Section, label: string, icon: ReactNode) => (
      <button
        className={`flex flex-1 flex-col items-center gap-0.5 py-2 text-xs ${section === id ? "font-semibold text-foreground" : "text-muted-foreground"}`}
        aria-pressed={section === id}
        data-section={id}
        onClick={() => setSection(id)}
      >
        {icon}
        {label}
      </button>
    )
    return (
      <div className="flex h-full flex-col bg-background text-foreground">
        <div className={`flex min-h-0 flex-1 flex-col ${tabs ? "" : "safe-bottom"}`}>
          {section === "agents" && <AgentsSection />}
          {section === "notes" && screen.kind === "list" && (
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
        {section === "notes" && screen.kind === "note" && (
          <NoteEditor
            key={`${stack.length}\0${screen.path}`}
            path={screen.path}
            onBack={back}
            onConflict={(path) => push({ kind: "conflict", path })}
            onHistory={(path) => push({ kind: "history", path })}
          />
        )}
        {section === "notes" && screen.kind === "search" && <SearchScreen library={library} onBack={back} />}
        {section === "notes" && screen.kind === "sync" && <SyncScreen onBack={back} onConflict={(path) => push({ kind: "conflict", path })} />}
        {section === "notes" && screen.kind === "conflict" && <ConflictScreen key={screen.path} path={screen.path} onBack={back} />}
        {section === "notes" && screen.kind === "history" && <HistoryScreen key={screen.path} path={screen.path} onBack={back} />}
        {section === "settings" && settingsScreen.kind === "home" && <SettingsHome onOpen={(page) => pushSettings({ kind: page })} />}
        {section === "settings" && settingsScreen.kind === "sync" && <SyncScreen onBack={back} onConflict={(path) => pushSettings({ kind: "conflict", path })} />}
        {section === "settings" && settingsScreen.kind === "conflict" && <ConflictScreen key={settingsScreen.path} path={settingsScreen.path} onBack={back} />}
        {section === "settings" && settingsScreen.kind === "history" && <HistoryScreen key={settingsScreen.path} path={settingsScreen.path} onBack={back} />}
        {section === "settings" && settingsScreen.kind === "agents" && <LinkScreen onBack={back} />}
        {section === "settings" && settingsScreen.kind === "devices" && <DevicesPage onBack={back} />}
        {section === "settings" && settingsScreen.kind === "background" && <BackgroundScreen onBack={back} />}
        </div>
        {tabs && (
          <nav className="safe-bottom flex shrink-0 border-t bg-background" data-testid="sections">
            {tab("notes", t("notes"), <NotebookText className="size-5" />)}
            {tab("agents", t("agents.title"), <Bot className="size-5" />)}
            {tab("settings", t("settings"), <Settings className="size-5" />)}
          </nav>
        )}
        <ConfirmHost />
        <Toasts />
      </div>
    )
  }
}
