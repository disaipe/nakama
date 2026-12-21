import { useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode, type Ref } from "react"
import { useVirtualizer } from "@tanstack/react-virtual"
import { useT, type PluginContext } from "@nakama/plugin-api"
import { cn } from "cn"
import { AlertTriangleIcon } from "lucide-react"

import { Button } from "./ui/button.tsx"
import { KeptOpen } from "./kept-open.ts"
import { anchoredOffset, estimateRow, rowKey, type Row } from "./chat-rows.ts"
import { Spinner } from "@nakama/plugin-api/ui"

/** Управление лентой из чата: держаться низа (своя отправка) и показать строку («Показать в чате»). */
export interface ChatFeedHandle {
  stickToBottom(): void
  scrollToIndex(index: number): void
}

/**
 * Лента держится низа (новые сообщения тянут её вниз) после прокрутки из `prev` в текущее место:
 * у нижнего края (до него меньше 40px), но движение вверх отпускает низ сразу. Иначе мелкие шаги
 * тачпада и плавной прокрутки остаются в этих 40px, и любая перерисовка возвращает ленту вниз.
 * Сдвиг вверх из-за того, что содержимое уменьшилось, оставляет ленту у самого низа: она держится дальше.
 */
function followsBottom(el: HTMLElement, prev: number): boolean {
  const gap = el.scrollHeight - el.scrollTop - el.clientHeight
  if (el.scrollTop < prev - 0.5 && gap > 1) return false
  return gap < 40
}

/**
 * Виртуальная лента чата: в DOM только видимые строки и запас вокруг (длинная сессия: тысячи
 * строк). Держится низа, пока её не прокрутили вверх; при смене высот и догрузке ранних
 * сообщений возвращает видимую строку на место (в WebKit нет привязки прокрутки). Шапка ленты:
 * «Показать ранние», загрузка, ошибка с повтором, «нет сообщений»; `footer`: под строками
 * (вопросы агента). Строки рисует плагин (`renderRow`), раскрытые карточки помнит лента.
 */
export function ChatFeed<T extends { id: string; kind: string; text?: string }>({
  ref,
  ctx,
  rows,
  itemCount,
  renderRow,
  hasOlder,
  loadingOlder,
  onLoadOlder,
  loading,
  error,
  onRetry,
  footer,
  wide,
  style,
  testPrefix,
}: {
  ref?: Ref<ChatFeedHandle>
  ctx: PluginContext
  rows: readonly Row<T>[]
  /** Сообщений в чате до фильтров вида: «нет сообщений» только при пустом чате. */
  itemCount: number
  renderRow: (row: Row<T>, index: number) => ReactNode
  /** Есть ранние сообщения: кнопка «Показать ранние». */
  hasOlder: boolean
  loadingOlder: boolean
  onLoadOlder: () => void
  loading: boolean
  error: string | null
  onRetry: () => void
  footer?: ReactNode
  wide: boolean
  style?: CSSProperties
  /** `data-testid` ленты: `<prefix>-messages`, число строк: `data-<prefix>-rows`. */
  testPrefix: string
}) {
  const t = useT(ctx)
  const scroller = useRef<HTMLDivElement>(null)
  const stick = useRef(true)
  const keys = useMemo(() => rows.map(rowKey), [rows])
  // Высота шапки ленты («Показать ранние», ошибка): отступ списка от начала прокрутки.
  const head = useRef<HTMLDivElement>(null)
  const [headHeight, setHeadHeight] = useState(12)
  useEffect(() => {
    const el = head.current
    if (!el) return
    const ro = new ResizeObserver(() => setHeadHeight(el.offsetHeight))
    ro.observe(el)
    return () => ro.disconnect()
  }, [])
  // Высота области или содержимого поменялась без перерисовки ленты (клавиатура телефона, размер
  // окна, выросла карточка или пузырь под строками): лента, которая держится низа, остаётся внизу.
  const content = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const el = scroller.current
    const box = content.current
    if (!el || !box) return
    const ro = new ResizeObserver(() => {
      if (!stick.current || el.scrollHeight - el.scrollTop - el.clientHeight < 1) return
      el.scrollTop = el.scrollHeight
      placedAt.current = el.scrollTop
    })
    ro.observe(el)
    ro.observe(box)
    return () => ro.disconnect()
  }, [])
  // Раскрытые карточки (инструменты, уведомления) переживают уход сообщения за край ленты.
  const [opened] = useState(() => new Set<string>())
  // Видимое место ленты: верхняя нарисованная строка и её отступ от края области. В WebKit нет
  // привязки прокрутки: когда меняются высоты строк выше (первое измерение, догрузилась картинка) или
  // сверху добавились ранние сообщения, после отрисовки и до кадра возвращаем эту строку на место.
  const list = useRef<HTMLDivElement>(null)
  const anchor = useRef<{ key: string; delta: number } | null>(null)
  // eslint-disable-next-line react-hooks/incompatible-library -- значения виртуализатора читаются только при отрисовке ленты
  const virt = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scroller.current,
    estimateSize: (i) => estimateRow(rows[i] as Row<{ id: string; kind: string; text?: string }>),
    getItemKey: (i) => keys[i]!,
    // Запас строк за краем: входящая в экран строка уже измерена (шаг колеса или PageUp: сотни px).
    overscan: 24,
    scrollMargin: headHeight,
    // Открытый чат начинается снизу.
    initialOffset: () => Number.MAX_SAFE_INTEGER,
  })
  useLayoutEffect(() => {
    // Свои поправки прокрутки библиотеки выключены: она сверяет «строка выше экрана» по устаревшим
    // позициям и при прокрутке вверх пропускает часть строк: место держит `keepPlace`.
    virt.shouldAdjustScrollPositionOnItemSizeChange = () => false
  }, [virt])
  // Прокрутка, при которой запомнено место: сдвинул кто-то другой (пользователь, «Показать в чате»),
  // место запоминается заново, а не возвращается.
  const placedAt = useRef(0)
  function capture() {
    const el = scroller.current
    const box = list.current
    if (!el || !box) return
    if (stick.current) {
      placedAt.current = el.scrollTop
      return
    }
    const top = el.getBoundingClientRect().top
    let best: { key: string; delta: number } | null = null
    for (const row of box.children as HTMLCollectionOf<HTMLElement>) {
      const r = row.getBoundingClientRect()
      if (r.bottom > top && (!best || r.top - top < best.delta)) best = { key: row.dataset.key!, delta: r.top - top }
    }
    // Строки для этого места ещё не нарисованы (над первой пусто): запомнить после отрисовки,
    // прокрутка остаётся «сдвинутой», и эффект после отрисовки вызовет `capture` снова.
    if (!best || (best.delta > 1 && el.scrollTop > headHeight)) return
    anchor.current = best
    placedAt.current = el.scrollTop
  }
  // После каждой отрисовки, до кадра: внизу: держаться низа; прокрутку двигали: запомнить место;
  // иначе (поменялись высоты, сверху добавились сообщения): вернуть запомненную строку на место.
  useLayoutEffect(() => {
    const el = scroller.current
    if (!el) return
    // Прокрутку сдвинули (библиотека перерисовывает ленту прямо из события прокрутки, раньше
    // `onScroll`): сначала понять, внизу ли теперь, и запомнить место, а не тянуть назад.
    if (Math.abs(el.scrollTop - placedAt.current) >= 1) {
      stick.current = followsBottom(el, placedAt.current)
      return capture()
    }
    if (stick.current) {
      el.scrollTop = el.scrollHeight
      placedAt.current = el.scrollTop
      return
    }
    const a = anchor.current
    if (!a) return
    const row = list.current?.querySelector<HTMLElement>(`:scope > [data-key="${CSS.escape(a.key)}"]`)
    if (row) {
      const d = row.getBoundingClientRect().top - el.getBoundingClientRect().top - a.delta
      if (Math.abs(d) >= 1) el.scrollTop += d
    } else {
      // Строки нет в DOM (сверху добавились сообщения, она вне отрисованного): по расчётным позициям.
      virt.getVirtualItems()
      const top = anchoredOffset(keys, virt.measurementsCache.map((m) => m.start), a)
      if (top !== null) el.scrollTop = top
    }
    placedAt.current = el.scrollTop
  })
  // Первая раскладка невидима: строки сначала стоят по расчётной высоте, и ленту поправляют после
  // замера. Показать, когда каждая нарисованная строка стоит на своей измеренной высоте (прокрутку к низу
  // уже сделал эффект выше): до кадра, без задержек. Лента опустела (история грузится заново): снова ждать.
  const [ready, setReady] = useState(false)
  // Замер строки меняет список нарисованных (новый массив с новыми высотами): проверка снова.
  const drawn = virt.getVirtualItems()
  const empty = rows.length === 0
  useLayoutEffect(() => {
    if (empty) {
      setReady(false)
      return
    }
    const box = list.current
    if (ready || !box || !drawn.length) return
    const placed = drawn.every((v) => {
      const row = box.querySelector<HTMLElement>(`:scope > [data-index="${v.index}"]`)
      return !!row && Math.abs(row.getBoundingClientRect().height - v.size) < 1
    })
    if (placed) setReady(true)
  }, [empty, ready, drawn])
  useImperativeHandle(
    ref,
    () => ({
      stickToBottom: () => void (stick.current = true),
      scrollToIndex: (i: number) => {
        stick.current = false
        virt.scrollToIndex(i, { align: "center" })
      },
    }),
    [virt],
  )
  const loadOlder = () => {
    stick.current = false
    capture()
    onLoadOlder()
  }
  const rowsAttr = { [`data-${testPrefix}-rows`]: rows.length }

  return (
    <div
      ref={scroller}
      data-testid={`${testPrefix}-messages`}
      className="hm-chat relative min-h-0 flex-1 overflow-y-auto rounded-lg border"
      style={style}
      onScroll={(e) => {
        const el = e.currentTarget
        // Отголосок своей же поправки или уже учтённая прокрутка (лента перерисовалась раньше
        // `onScroll`): место и «держаться низа» уже верные.
        if (Math.abs(el.scrollTop - placedAt.current) < 1) return
        stick.current = followsBottom(el, placedAt.current)
        capture()
      }}
    >
      <div ref={content} className={cn("mx-auto w-full px-4", !wide && "max-w-3xl")}>
        <div ref={head} className="flex flex-col gap-3 pt-3 has-[*]:pb-3">
          {hasOlder && (
            <Button variant="ghost" size="sm" className="self-center" disabled={loadingOlder} onClick={loadOlder}>
              {loadingOlder ? <Spinner /> : null}
              {t("history.older")}
            </Button>
          )}
          {loading && itemCount === 0 && <p className="text-sm text-muted-foreground">{t("history.loading")}</p>}
          {error && (
            <div className="flex items-center gap-2 rounded-lg border border-destructive/40 px-3 py-2 text-sm text-destructive">
              <AlertTriangleIcon className="size-4 shrink-0" />
              <span className="min-w-0 flex-1">{t("history.error", { reason: error })}</span>
              <Button size="sm" variant="outline" onClick={onRetry}>
                {t("history.retry")}
              </Button>
            </div>
          )}
          {!loading && !error && itemCount === 0 && <p className="text-sm text-muted-foreground">{t("history.empty")}</p>}
        </div>
        <KeptOpen.Provider value={opened}>
          {/* Строки в обычном потоке, сдвинуты отступом сверху, а не `absolute`: протяжка выделения
              за левый край текста (поле колонки) ищет позицию среди потоковых детей списка; при
              абсолютных строках их нет, и WebKit выделял всё до края списка (всю историю). */}
          <div
            ref={list}
            className={cn("w-full", !ready && "invisible")}
            style={{ height: virt.getTotalSize(), paddingTop: drawn.length ? drawn[0]!.start - headHeight : 0 }}
            {...rowsAttr}
          >
            {drawn.map((v) => (
              <div key={v.key} data-index={v.index} data-key={v.key} ref={virt.measureElement} className="flex w-full flex-col pb-3 empty:hidden">
                {renderRow(rows[v.index]!, v.index)}
              </div>
            ))}
          </div>
        </KeptOpen.Provider>
        <div className={cn("flex flex-col gap-3 has-[*]:pb-3", rows.length > 0 && !ready && "invisible")}>{footer}</div>
      </div>
    </div>
  )
}
