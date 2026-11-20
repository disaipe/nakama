import { definePlugin } from "@nakama/plugin-api"
import { FolderPlusIcon, FolderTreeIcon, NotebookTextIcon } from "lucide-react"

import "./style.css"
import { createEditorPage } from "./editor-page"
import { translations } from "./i18n"
import { EDITOR_PAGE, Library } from "./library"
import { createOutlinePanel } from "./outline-panel"
import { defineSettings } from "./settings"
import { createSidebarTree } from "./sidebar-tree"

let library: Library | null = null

export default definePlugin({
  activate(ctx) {
    ctx.i18n.addTranslations(translations)
    const lib = (library = new Library(ctx))
    const t = (key: string) => () => ctx.i18n.t(key)

    // Своё пространство «Заметки»: дерево файлов не смешивается с секциями других плагинов.
    ctx.spaces.register({ id: "notes", title: t("space"), icon: NotebookTextIcon, order: 10, page: EDITOR_PAGE })
    ctx.sidebar.addSection({
      id: "tree",
      space: "notes",
      title: t("section"),
      component: createSidebarTree(ctx, lib),
      action: { title: t("addFolder"), icon: FolderPlusIcon, onSelect: () => void lib.addRoot() },
      order: 10,
    })
    // Оглавление открытого документа — в правой панели, пока открыт редактор.
    ctx.sidebar.addSection({
      id: "outline",
      title: t("outline"),
      component: createOutlinePanel(ctx, lib),
      side: "right",
      visible: () => ctx.pages.current() === EDITOR_PAGE && lib.session !== null,
    })
    ctx.pages.register({
      id: EDITOR_PAGE,
      space: "notes",
      // Заголовок страницы — имя открытого файла.
      title: () => lib.session?.name.replace(/\.(md|markdown)$/i, "") ?? ctx.i18n.t("pageTitle"),
      component: createEditorPage(ctx, lib),
      tabMenu: (resource) =>
        resource ? [{ label: t("menu.showInLibrary"), icon: FolderTreeIcon, onSelect: () => lib.showInTree(resource) }] : [],
    })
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
