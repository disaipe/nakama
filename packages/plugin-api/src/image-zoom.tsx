/**
 * Просмотр картинки с масштабом: колесо мыши (относительно курсора), перетаскивание, двойной щелчок
 * (вписать или 100%), клавиши `+` `-` `0` `1` и кнопки в углу. Сначала картинка вписана в область
 * (меньше области: в исходном размере); область меняет размер: вписанная следует за ней.
 */
import { useEffect, useLayoutEffect, useRef, useState, type ImgHTMLAttributes, type KeyboardEvent, type MouseEvent, type PointerEvent, type ReactNode } from "react"
import { ShrinkIcon, ZoomInIcon, ZoomOutIcon } from "lucide-react"

const LABELS = {
  en: { zoomIn: "Zoom in (+, wheel)", zoomOut: "Zoom out (-, wheel)", fit: "Fit (0, double-click)", actual: "Actual size (1, double-click)" },
  ru: { zoomIn: "Крупнее (+, колесо)", zoomOut: "Мельче (-, колесо)", fit: "Вписать (0, двойной щелчок)", actual: "Исходный размер (1, двойной щелчок)" },
}

/** Отступ вписанной картинки от краёв области. */
const PAD = 16
const MAX_SCALE = 16
/** Шаг кнопок и клавиш. */
const STEP = 1.25
/** Сдвиг указателя, после которого нажатие считается перетаскиванием, а не щелчком. */
const DRAG_SLOP = 3

const iconButton =
  "inline-flex size-7 shrink-0 items-center justify-center rounded-sm text-muted-foreground outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-40 [&_svg]:size-4"

interface View {
  k: number
  x: number
  y: number
}

type ImgProps = Omit<ImgHTMLAttributes<HTMLImageElement>, "src" | "alt" | "style" | "className" | "draggable"> & Record<`data-${string}`, unknown>

export function ImageZoom({
  src,
  alt,
  language,
  className,
  autoFocus,
  onBackgroundClick,
  imgProps,
}: {
  src: string
  alt: string
  /** Язык подсказок (`ctx.i18n.language`). */
  language: string
  className?: string
  /** Фокус в область сразу (клавиши без щелчка), например в окне во весь экран. */
  autoFocus?: boolean
  /** Щелчок мимо картинки (не перетаскивание): например, закрыть окно. */
  onBackgroundClick?: () => void
  /** Свойства `<img>`: атрибуты `data-*` для тестов, `onLoad`. */
  imgProps?: ImgProps
}) {
  const l = language.startsWith("ru") ? LABELS.ru : LABELS.en
  const box = useRef<HTMLDivElement>(null)
  const [size, setSize] = useState<{ w: number; h: number } | null>(null)
  const [nat, setNat] = useState<{ w: number; h: number } | null>(null)
  /** `null`: вписана. */
  const [zoom, setZoom] = useState<View | null>(null)
  const drag = useRef<{ id: number; sx: number; sy: number; x: number; y: number; moved: boolean } | null>(null)
  const [dragging, setDragging] = useState(false)

  useLayoutEffect(() => {
    const el = box.current
    if (!el) return
    const measure = () => setSize({ w: el.clientWidth, h: el.clientHeight })
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  useEffect(() => {
    setNat(null)
    setZoom(null)
  }, [src])

  useEffect(() => {
    if (autoFocus) box.current?.focus({ preventScroll: true })
  }, [autoFocus])

  const fitK = nat && size ? Math.min(1, Math.max(1, size.w - 2 * PAD) / nat.w, Math.max(1, size.h - 2 * PAD) / nat.h) : 1
  /** Сдвиг по оси: картинка уже области: посередине, шире: края не уходят внутрь. */
  const place = (pos: number, len: number, room: number) => (len <= room ? (room - len) / 2 : Math.min(0, Math.max(room - len, pos)))
  const clamp = (v: View): View => (nat && size ? { k: v.k, x: place(v.x, nat.w * v.k, size.w), y: place(v.y, nat.h * v.k, size.h) } : v)
  const fitView = clamp({ k: fitK, x: 0, y: 0 })
  const view: View = zoom ? clamp(zoom) : fitView
  const fitted = !zoom
  /**
   * Вид с учётом ещё не отрисованных шагов: несколько щелчков колеса или клавиш до перерисовки
   * считаются от последнего шага, а не от вида на экране (иначе шаги терялись бы).
   */
  const cur = useRef(view)
  cur.current = view

  /** Масштаб `k` (от текущего: `rel`) с неподвижной точкой (`px`, `py`) области; не меньше вписанного. */
  const zoomAt = (k: number | ((k: number) => number), px?: number, py?: number) => {
    if (!nat || !size) return
    const v = cur.current
    const next = Math.min(MAX_SCALE, Math.max(fitK, typeof k === "function" ? k(v.k) : k))
    if (next <= fitK + 1e-6) {
      cur.current = fitView
      return setZoom(null)
    }
    const cx = px ?? size.w / 2
    const cy = py ?? size.h / 2
    const z = clamp({ k: next, x: cx - ((cx - v.x) * next) / v.k, y: cy - ((cy - v.y) * next) / v.k })
    cur.current = z
    setZoom(z)
  }
  const fit = () => {
    cur.current = fitView
    setZoom(null)
  }
  const local = (e: { clientX: number; clientY: number }) => {
    const r = box.current!.getBoundingClientRect()
    return [e.clientX - r.left, e.clientY - r.top] as const
  }

  // Колесо: обработчик React пассивный, `preventDefault` в нём не действует (прокрутилась бы страница).
  const latest = useRef({ zoomAt, local })
  latest.current = { zoomAt, local }
  useEffect(() => {
    const el = box.current
    if (!el) return
    const onWheel = (e: WheelEvent) => {
      e.preventDefault()
      const { zoomAt, local } = latest.current
      const dy = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaMode === 2 ? e.deltaY * el.clientHeight : e.deltaY
      const f = Math.exp(-Math.max(-100, Math.min(100, dy)) * 0.002)
      zoomAt((k) => k * f, ...local(e))
    }
    el.addEventListener("wheel", onWheel, { passive: false })
    return () => el.removeEventListener("wheel", onWheel)
  }, [])

  const movable = !!nat && !!size && (nat.w * view.k > size.w || nat.h * view.k > size.h)

  const down = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return
    try {
      e.currentTarget.setPointerCapture(e.pointerId)
    } catch {
      // Указатель уже отпущен: перетаскивание обойдётся без захвата.
    }
    drag.current = { id: e.pointerId, sx: e.clientX, sy: e.clientY, x: view.x, y: view.y, moved: false }
  }
  const move = (e: PointerEvent<HTMLDivElement>) => {
    const d = drag.current
    if (!d || d.id !== e.pointerId) return
    const dx = e.clientX - d.sx
    const dy = e.clientY - d.sy
    if (!d.moved && Math.hypot(dx, dy) < DRAG_SLOP) return
    if (!d.moved) {
      d.moved = true
      setDragging(true)
    }
    if (!movable) return
    const z = clamp({ k: view.k, x: d.x + dx, y: d.y + dy })
    cur.current = z
    setZoom(z)
  }
  const up = (e: PointerEvent<HTMLDivElement>) => {
    const d = drag.current
    if (!d || d.id !== e.pointerId) return
    drag.current = null
    setDragging(false)
    if (!d.moved && e.type === "pointerup" && !(e.target instanceof HTMLImageElement)) onBackgroundClick?.()
  }
  const doubleClick = (e: MouseEvent<HTMLDivElement>) => {
    if (!(e.target instanceof HTMLImageElement)) return
    if (fitted) zoomAt(fitK < 1 ? 1 : 2, ...local(e))
    else fit()
  }
  const keyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.ctrlKey || e.metaKey || e.altKey) return
    const act = e.key === "+" || e.key === "=" ? () => zoomAt((k) => k * STEP) : e.key === "-" ? () => zoomAt((k) => k / STEP) : e.key === "0" ? fit : e.key === "1" ? () => zoomAt(1) : null
    if (!act) return
    e.preventDefault()
    e.stopPropagation()
    act()
  }

  const button = (label: string, onClick: () => void, children: ReactNode, action: string, disabled = false) => (
    <button type="button" className={iconButton} title={label} aria-label={label} data-image-zoom-action={action} disabled={disabled} onClick={onClick}>
      {children}
    </button>
  )

  return (
    <div
      ref={box}
      tabIndex={0}
      role="group"
      aria-label={alt}
      className={`relative min-h-0 touch-none overflow-hidden outline-none select-none focus-visible:ring-2 focus-visible:ring-ring/50 ${movable ? (dragging ? "cursor-grabbing" : "cursor-grab") : ""} ${className ?? ""}`}
      data-testid="image-zoom"
      data-zoom={fitted ? "fit" : view.k.toFixed(3)}
      onPointerDown={down}
      onPointerMove={move}
      onPointerUp={up}
      onPointerCancel={up}
      onDoubleClick={doubleClick}
      onKeyDown={keyDown}
    >
      <img
        {...imgProps}
        src={src}
        alt={alt}
        draggable={false}
        onLoad={(e) => {
          setNat({ w: e.currentTarget.naturalWidth || 1, h: e.currentTarget.naturalHeight || 1 })
          imgProps?.onLoad?.(e)
        }}
        className="absolute top-0 left-0 max-w-none origin-top-left"
        style={
          nat
            ? {
                width: nat.w * view.k,
                height: nat.h * view.k,
                transform: `translate(${view.x}px, ${view.y}px)`,
                // Крупно (макеты): видны пиксели, а не размытое пятно.
                imageRendering: view.k >= 2 ? "pixelated" : undefined,
              }
            : { visibility: "hidden" }
        }
      />
      <div
        className="absolute right-2 bottom-2 flex items-center gap-0.5 rounded-md border bg-background/90 p-0.5 shadow-sm"
        onPointerDown={(e) => e.stopPropagation()}
        onDoubleClick={(e) => e.stopPropagation()}
      >
        {button(l.zoomOut, () => zoomAt((k) => k / STEP), <ZoomOutIcon />, "out", fitted)}
        {button(l.zoomIn, () => zoomAt((k) => k * STEP), <ZoomInIcon />, "in", view.k >= MAX_SCALE)}
        {button(l.fit, fit, <ShrinkIcon />, "fit", fitted)}
        {button(l.actual, () => zoomAt(1), <span className="text-xs font-medium tabular-nums">1:1</span>, "actual", Math.abs(view.k - 1) < 1e-6)}
      </div>
    </div>
  )
}
