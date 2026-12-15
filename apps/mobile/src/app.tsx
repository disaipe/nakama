// Общие части экранов телефона (docs/plans/mobile.md): шапка, уведомления, значок
// синхронизации. Корень и переходы: root.tsx, дерево: tree.tsx, поиск: search.tsx,
// редактор: note-editor.tsx, синхронизация, конфликты и история: sync-screen.tsx.
import { useSyncExternalStore, type ReactNode } from "react"
import { ChevronLeft, Cloud, CloudOff, RefreshCw } from "lucide-react"
import type { SyncStatus } from "@nakama/plugin-api"
import { toasts } from "./ctx"
import { t } from "./i18n"
import { ghost } from "./ui"

/** Шапка экрана: заголовок, под ним необязательная строка (`subtitle`: хост и агент сессии). */
export function Header({ title, subtitle, onBack, children }: { title: string; subtitle?: ReactNode; onBack?: () => void; children?: ReactNode }) {
  return (
    <header className="safe-top shrink-0 border-b">
      <div className="flex h-14 items-center gap-1 px-2">
        {onBack && (
          <button className={ghost} onClick={onBack} aria-label={t("back")}>
            <ChevronLeft className="size-5" />
          </button>
        )}
        {subtitle ? (
          <div className="min-w-0 flex-1 px-2 leading-tight">
            <h1 className="truncate text-base font-semibold">{title}</h1>
            <div className="truncate text-xs text-muted-foreground" data-testid="header-subtitle">
              {subtitle}
            </div>
          </div>
        ) : (
          <h1 className="min-w-0 flex-1 truncate px-2 text-lg font-semibold">{title}</h1>
        )}
        {children}
      </div>
    </header>
  )
}

/** Уведомления `ctx.ui.toast` под шапкой: внизу их закрывали бы листы и панель оформления. */
export function Toasts() {
  const list = useSyncExternalStore(toasts.subscribe, toasts.get)
  if (list.length === 0) return null
  return (
    <div className="safe-top pointer-events-none fixed inset-x-0 top-14 z-50 flex flex-col items-center gap-2 p-3" data-testid="toasts">
      {list.map((x) => (
        <button
          key={x.id}
          className={`pointer-events-auto w-full max-w-md rounded-lg border bg-popover px-3 py-2 text-left text-sm text-popover-foreground shadow-md ${x.kind === "error" ? "border-destructive/50" : ""}`}
          data-toast={x.kind ?? "info"}
          onClick={() => toasts.remove(x.id)}
        >
          <div className={x.kind === "error" ? "font-medium text-destructive" : "font-medium"}>{x.message}</div>
          {x.description && <div className="truncate text-xs text-muted-foreground">{x.description}</div>}
        </button>
      ))}
    </div>
  )
}

export function SyncBadge({ status, onClick }: { status: SyncStatus | null; onClick: () => void }) {
  const bad = status && ["offline", "error", "locked"].includes(status.state)
  return (
    <button className={ghost} onClick={onClick} aria-label={t("sync")} data-testid="sync-badge" data-state={status?.state ?? "none"}>
      {status?.state === "syncing" ? (
        <RefreshCw className="size-5 animate-spin" />
      ) : bad || !status ? (
        <CloudOff className={`size-5 ${bad ? "text-destructive" : "text-muted-foreground"}`} />
      ) : (
        <Cloud className="size-5" />
      )}
      {!!status?.conflicts && <span className="text-xs text-destructive">{status.conflicts}</span>}
    </button>
  )
}
