// Лист снизу экрана (действия, ввод имени, выбор папки) и подтверждения `ctx.ui.confirm`
// поверх него: на телефоне вместо меню и диалогов десктопа.
import { useEffect, useRef, useSyncExternalStore, type ReactNode } from "react"
import { asks, type Ask } from "./ctx"
import { t } from "./i18n"
import { backLayers, danger, outline, primary } from "./ui"

/** Системная «Назад» вызывает `close`, пока компонент на экране (последний переданный `close`). */
function useBackLayer(close: () => void) {
  // Слой ставится один раз: обработчик, переданный стрелкой при каждой отрисовке, иначе
  // переставлял бы слой на каждой отрисовке (а это снова отрисовка корня).
  const latest = useRef(close)
  useEffect(() => {
    latest.current = close
  })
  useEffect(() => backLayers.push(() => latest.current()), [])
}

/** Лист у нижнего края; касание затемнения или системная «Назад» закрывают его. */
export function Sheet({ title, onClose, children, testid }: { title?: string; onClose: () => void; children: ReactNode; testid?: string }) {
  useBackLayer(onClose)
  return (
    <div className="fixed inset-0 z-40 flex flex-col justify-end" data-testid={testid ?? "sheet"}>
      <button className="absolute inset-0 bg-overlay/40" aria-label={t("cancel")} data-testid="sheet-backdrop" onClick={onClose} />
      <div className="safe-bottom relative max-h-[80%] overflow-y-auto rounded-t-xl border-t bg-popover text-popover-foreground shadow-lg">
        {title && <div className="truncate px-4 pt-4 pb-2 text-sm font-medium text-muted-foreground">{title}</div>}
        <div className="flex flex-col p-2">{children}</div>
      </div>
    </div>
  )
}

/** Строка листа действий. */
export function SheetItem({ icon, label, danger, onClick, testid }: { icon?: ReactNode; label: string; danger?: boolean; onClick: () => void; testid?: string }) {
  return (
    <button
      className={`flex w-full items-center gap-3 rounded-md px-3 py-3 text-left text-base active:bg-accent ${danger ? "text-destructive" : ""}`}
      data-sheet-item={testid}
      onClick={onClick}
    >
      {icon}
      <span className="min-w-0 flex-1 truncate">{label}</span>
    </button>
  )
}

function ConfirmSheet({ ask }: { ask: Ask }) {
  useBackLayer(ask.cancel)
  return (
    <div className="fixed inset-0 z-50 flex items-end" data-testid="confirm">
      <button className="absolute inset-0 bg-overlay/40" aria-label={ask.cancelLabel ?? t("cancel")} onClick={ask.cancel} />
      <div className="safe-bottom relative w-full rounded-t-xl border-t bg-popover p-4 text-popover-foreground shadow-lg">
        <div className="text-base font-semibold" data-testid="confirm-title">
          {ask.title}
        </div>
        {ask.description && <div className="max-h-48 overflow-y-auto pt-2 text-sm whitespace-pre-line text-muted-foreground">{ask.description}</div>}
        <div className="flex justify-end gap-2 pt-4">
          <button className={outline} data-testid="confirm-cancel" onClick={ask.cancel}>
            {ask.cancelLabel ?? t("cancel")}
          </button>
          <button className={ask.danger ? danger : primary} data-testid="confirm-ok" onClick={() => asks.answer(ask.id, true)}>
            {ask.confirmLabel ?? "OK"}
          </button>
        </div>
      </div>
    </div>
  )
}

/** Вопросы `ctx.ui.confirm` по одному. */
export function ConfirmHost() {
  const list = useSyncExternalStore(asks.subscribe, asks.get)
  return list[0] ? <ConfirmSheet key={list[0].id} ask={list[0]} /> : null
}
