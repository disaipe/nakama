/** Ручка изменения размера — общая для ядра (боковые панели) и плагинов (колонки страниц). */
import type { KeyboardEvent, PointerEvent } from "react"

const cn = (...parts: (string | false | undefined)[]) => parts.filter(Boolean).join(" ")

/** Шаг стрелок с клавиатуры; с Shift — крупный. */
const STEP = 16
const BIG_STEP = 64

/**
 * Ручка изменения размера панели: перетаскивание мышью, двойной клик — размер по умолчанию,
 * стрелки (с Shift — крупнее), Home/End — наименьший/наибольший.
 * `edge` — край панели, на котором стоит ручка: от него зависит, в какую сторону панель растёт.
 */
export function ResizeHandle({
  edge,
  value,
  min,
  max,
  defaultValue,
  onChange,
  label,
  className,
  ...rest
}: {
  edge: "left" | "right" | "top"
  value: number
  min: number
  max: number
  defaultValue: number
  onChange: (value: number) => void
  label: string
  className?: string
  "data-testid"?: string
}) {
  const vertical = edge === "top"
  // Ручка справа от панели: тянем вправо — шире; слева или сверху — наоборот.
  const sign = edge === "right" ? 1 : -1
  const clamp = (v: number) => Math.round(Math.min(Math.max(v, min), max))
  // Движение слушаем на окне: курсор уходит с узкой ручки, а отпустить кнопку можно где угодно.
  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return
    e.preventDefault()
    const coord = (ev: { clientX: number; clientY: number }) => (vertical ? ev.clientY : ev.clientX)
    const start = coord(e)
    const from = value
    const move = (ev: globalThis.PointerEvent) => onChange(clamp(from + sign * (coord(ev) - start)))
    const end = () => {
      window.removeEventListener("pointermove", move)
      window.removeEventListener("pointerup", end)
      window.removeEventListener("pointercancel", end)
      window.removeEventListener("blur", end)
      delete document.documentElement.dataset.resizing
    }
    window.addEventListener("pointermove", move)
    window.addEventListener("pointerup", end)
    window.addEventListener("pointercancel", end)
    window.addEventListener("blur", end)
    // Пока тянут — без анимации ширины и без выделения текста.
    document.documentElement.dataset.resizing = vertical ? "row" : "col"
  }
  const onKeyDown = (e: KeyboardEvent) => {
    const step = e.shiftKey ? BIG_STEP : STEP
    const grow = vertical ? "ArrowUp" : edge === "right" ? "ArrowRight" : "ArrowLeft"
    const shrink = vertical ? "ArrowDown" : edge === "right" ? "ArrowLeft" : "ArrowRight"
    let next: number | null = null
    if (e.code === grow) next = value + step
    else if (e.code === shrink) next = value - step
    else if (e.code === "Home") next = min
    else if (e.code === "End") next = max
    else if (e.code === "Enter" || e.code === "NumpadEnter") next = defaultValue
    if (next === null) return
    e.preventDefault()
    onChange(clamp(next))
  }

  return (
    <div
      role="separator"
      aria-orientation={vertical ? "horizontal" : "vertical"}
      aria-label={label}
      aria-valuenow={value}
      aria-valuemin={min}
      aria-valuemax={Math.round(max)}
      title={label}
      tabIndex={0}
      className={cn(
        "group/resize absolute z-20 touch-none outline-none select-none",
        vertical ? "inset-x-0 -top-1 h-2 cursor-row-resize" : "inset-y-0 w-2 cursor-col-resize",
        edge === "right" && "-right-1",
        edge === "left" && "-left-1",
        className,
      )}
      onPointerDown={onPointerDown}
      onDoubleClick={() => onChange(clamp(defaultValue))}
      onKeyDown={onKeyDown}
      {...rest}
    >
      {/* Видимая линия — при наведении, перетаскивании и фокусе с клавиатуры. */}
      <div
        className={cn(
          "absolute bg-transparent transition-colors group-hover/resize:bg-sidebar-border group-focus-visible/resize:bg-ring group-active/resize:bg-ring",
          vertical ? "inset-x-0 top-1/2 h-0.5 -translate-y-1/2" : "inset-y-0 left-1/2 w-0.5 -translate-x-1/2",
        )}
      />
    </div>
  )
}
