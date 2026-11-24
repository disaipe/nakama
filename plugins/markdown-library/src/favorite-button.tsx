import { useT, type PluginContext } from "@nakama/plugin-api"
import { cn } from "cn"
import { EllipsisIcon, StarIcon } from "lucide-react"

import { Button } from "@/components/ui/button"
import type { FileRef } from "./document"
import { createFileMenus } from "./file-menu"
import type { Library } from "./library"

/** Звёздочка в шапке документа или просмотра файла: в избранное и обратно. */
export function createFavoriteButton(ctx: PluginContext, library: Library) {
  return function FavoriteButton({ file }: { file: FileRef }) {
    const t = useT(ctx)
    const node = { ...file, kind: "file" as const }
    const on = library.isFavorite(node)
    const label = t(on ? "menu.unfavorite" : "menu.favorite")
    return (
      <Button
        size="icon-xs"
        variant="ghost"
        title={label}
        aria-label={label}
        aria-pressed={on}
        data-ml-favorite-button
        className={cn(on && "text-amber-500 dark:text-amber-400")}
        onClick={() => library.toggleFavorite(node)}
      >
        <StarIcon className={cn(on && "fill-current")} />
      </Button>
    )
  }
}

/** Кнопка «⋯» в шапке: ширина текста документа и те же операции, что в меню файла в дереве. */
export function createPageMenuButton(ctx: PluginContext, library: Library) {
  const { menuFor } = createFileMenus(ctx, library)
  return function PageMenuButton({ file }: { file: FileRef }) {
    const t = useT(ctx)
    return (
      <Button
        size="icon-xs"
        variant="ghost"
        title={t("menu.page")}
        aria-label={t("menu.page")}
        aria-haspopup="menu"
        data-ml-page-menu
        onClick={(e) => {
          // Меню — под кнопкой, по её правому краю.
          const r = e.currentTarget.getBoundingClientRect()
          ctx.ui.contextMenu({ clientX: r.right, clientY: r.bottom, currentTarget: e.currentTarget }, menuFor({ ...file, kind: "file" }, false, "page"))
        }}
      >
        <EllipsisIcon />
      </Button>
    )
  }
}
