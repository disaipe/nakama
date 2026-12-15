/**
 * Кнопки «Назад» / «Вперёд» в шапке документа и просмотра файла: история переходов своей группы
 * вкладок (`library.nav`). Клавиши (`Ctrl+Alt+←/→`) и боковые кнопки мыши: в `editor-page.tsx`.
 */
import { usePagePlace, useT, type PluginContext } from "@nakama/plugin-api"
import { ArrowLeftIcon, ArrowRightIcon } from "lucide-react"

import { Button } from "@/components/ui/button"
import type { Library } from "./library"
import { useObservable } from "./observable"

export function createNavButtons(ctx: PluginContext, library: Library) {
  return function NavButtons() {
    const t = useT(ctx)
    // Доступность зависит от истории и от того, есть ли ещё файлы (дерево, список файлов корня).
    useObservable(library.nav)
    useObservable(library)
    useObservable(library.assets)
    const { group } = usePagePlace()
    const back = t("nav.back")
    const forward = t("nav.forward")
    return (
      <div className="flex shrink-0 items-center" role="group" aria-label={t("nav.label")} data-ml-nav>
        <Button
          size="icon-xs"
          variant="ghost"
          disabled={!library.canGoBack(group)}
          title={`${back} (Ctrl+Alt+←)`}
          aria-label={back}
          data-testid="ml-nav-back"
          onClick={() => library.goBack(group)}
        >
          <ArrowLeftIcon />
        </Button>
        <Button
          size="icon-xs"
          variant="ghost"
          disabled={!library.canGoForward(group)}
          title={`${forward} (Ctrl+Alt+→)`}
          aria-label={forward}
          data-testid="ml-nav-forward"
          onClick={() => library.goForward(group)}
        >
          <ArrowRightIcon />
        </Button>
      </div>
    )
  }
}
