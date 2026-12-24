import { definePlugin } from "@nakama/plugin-api"
import { FolderPlusIcon, FolderTreeIcon, NotebookTextIcon, XIcon } from "lucide-react"

import "./style.css"
import { createEditorPage } from "./editor-page"
import { translations } from "./i18n"
import { fileInRoots, findInRoots } from "./external"
import { EDITOR_PAGE, Library } from "./library"
import { createOutlinePanel } from "./outline-panel"
import { createResultPanels } from "./result-panels"
import { defineSettings, LIBRARY_STATE_KEYS } from "./settings"
import { createSidebarTree } from "./sidebar-tree"

let library: Library | null = null

export default definePlugin({
  activate(ctx) {
    ctx.i18n.addTranslations(translations)
    // Раскрытые папки, свёрнутые корни, последний режим редактора: состояние вида (прежде в настройках).
    ctx.state.moveFromSettings(LIBRARY_STATE_KEYS)
    const lib = (library = new Library(ctx))
    const t = (key: string) => () => ctx.i18n.t(key)

    // Своё пространство «Библиотека»: дерево файлов не смешивается с секциями других плагинов.
    ctx.spaces.register({ id: "notes", title: t("space"), icon: NotebookTextIcon, order: 10, page: EDITOR_PAGE })
    ctx.sidebar.addSection({
      id: "tree",
      space: "notes",
      title: t("section"),
      component: createSidebarTree(ctx, lib),
      action: { title: t("addFolder"), icon: FolderPlusIcon, onSelect: () => void lib.addRoot() },
      order: 10,
    })
    // Другие плагины (файлы агента Hermes): `ctx.commands.execute("markdown-library.openPath", "/абс/путь.md")` →
    // `true`, если документ лежит в папке библиотеки и открыт во вкладке; иначе `false`.
    ctx.commands.register("openPath", async (path) => {
      if (typeof path !== "string") return false
      const file = fileInRoots(path, (await ctx.files.roots()).map((r) => r.path))
      if (!file) return false
      lib.open(file, "keep")
      return true
    })
    // Поле сообщения Hermes (`@TODO`): `ctx.commands.execute("markdown-library.findFiles", "todo", 20)` →
    // markdown-документы библиотеки по имени и пути (`FoundFile[]`, абсолютные пути); деревья уже в памяти.
    ctx.commands.register("findFiles", (query, limit) =>
      typeof query === "string"
        ? findInRoots(
            lib.roots.map((r) => ({ path: r.info.path, name: r.info.name, tree: r.tree })),
            query,
            typeof limit === "number" ? limit : undefined,
          )
        : [],
    )
    // Оглавление открытого документа в правой панели, пока открыт редактор.
    ctx.sidebar.addSection({
      id: "outline",
      title: t("outline"),
      component: createOutlinePanel(ctx, lib),
      side: "right",
      pages: [EDITOR_PAGE],
      visible: () => ctx.pages.current() === EDITOR_PAGE && lib.session !== null,
    })
    ctx.pages.register({
      id: EDITOR_PAGE,
      space: "notes",
      // Заголовок страницы: имя открытого файла.
      title: () => lib.session?.name.replace(/\.(md|markdown)$/i, "") ?? ctx.i18n.t("pageTitle"),
      component: createEditorPage(ctx, lib),
      tabMenu: (resource) =>
        resource ? [{ label: t("menu.showInLibrary"), icon: FolderTreeIcon, onSelect: () => lib.showInTree(resource) }] : [],
    })
    // «Поиск» (слева) и «Ссылки на файл» (справа): секции, пока они открыты: добавляются и
    // убираются по состоянию библиотеки (так панель перерисовывается сразу).
    const { SearchPanel, BacklinksPanel } = createResultPanels(ctx, lib)
    let searchSection: (() => void) | null = null
    let backlinksSection: { dispose: () => void; target: string } | null = null
    const syncPanels = () => {
      if (lib.search.open && !searchSection) {
        searchSection = ctx.sidebar.addSection({
          id: "search",
          space: "notes",
          title: t("search.title"),
          component: SearchPanel,
          action: { title: t("search.close"), icon: XIcon, onSelect: () => lib.closeSearch() },
          order: 5,
        })
        ctx.sidebar.reveal("search")
      } else if (!lib.search.open && searchSection) {
        searchSection()
        searchSection = null
      }
      const target = lib.backlinks ? `${lib.backlinks.target.root}/${lib.backlinks.target.path}` : null
      if (backlinksSection && backlinksSection.target !== target) {
        backlinksSection.dispose()
        backlinksSection = null
      }
      if (target && !backlinksSection) {
        const name = target.split("/").pop() ?? target
        backlinksSection = {
          target,
          dispose: ctx.sidebar.addSection({
            id: "backlinks",
            title: () => ctx.i18n.t("backlinks.title", { name }),
            component: BacklinksPanel,
            side: "right",
            pages: [EDITOR_PAGE],
            action: { title: t("search.close"), icon: XIcon, onSelect: () => lib.closeBacklinks() },
            order: 5,
          }),
        }
        ctx.sidebar.reveal("backlinks")
      }
    }
    ctx.onDispose(lib.subscribe(syncPanels))
    // Ctrl+Shift+F: поиск по библиотеке (по физической клавише: и в русской раскладке).
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || !e.shiftKey || e.altKey || e.code !== "KeyF") return
      if (ctx.pages.current() !== EDITOR_PAGE) return
      e.preventDefault()
      e.stopPropagation()
      lib.openSearch()
    }
    document.addEventListener("keydown", onKey, true)
    ctx.onDispose(() => document.removeEventListener("keydown", onKey, true))
    defineSettings(ctx)
    ctx.files.onChange((change) => lib.onFsChange(change))
    ctx.app.onBeforeClose(() => lib.flushAll().then(() => undefined))
    void lib.load()
  },
  async deactivate() {
    // Выключение или перезагрузка плагина: дописать несохранённое.
    await library?.closeAll()
    library = null
  },
})
