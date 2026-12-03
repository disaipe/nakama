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

/** Лента у нижнего края: новые сообщения тянут её вниз. */
const atBottom = (el: HTMLElement) => el.scrollHeight - el.scrollTop - el.clientHeight < 40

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
      stick.current = atBottom(el)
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
        stick.current = atBottom(el)
        // Отголосок своей же поправки: место уже верное.
        if (Math.abs(el.scrollTop - placedAt.current) >= 1) capture()
      }}
    >
      <div className={cn("mx-auto w-full px-4", !wide && "max-w-3xl")}>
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
          <div ref={list} className="relative w-full" style={{ height: virt.getTotalSize() }} {...rowsAttr}>
            {virt.getVirtualItems().map((v) => (
              <div
                key={v.key}
                data-index={v.index}
                data-key={v.key}
                ref={virt.measureElement}
                className="absolute top-0 left-0 flex w-full flex-col pb-3"
                style={{ transform: `translateY(${v.start - headHeight}px)` }}
              >
                {renderRow(rows[v.index]!, v.index)}
              </div>
            ))}
          </div>
        </KeptOpen.Provider>
        <div className="flex flex-col gap-3 has-[*]:pb-3">{footer}</div>
      </div>
    </div>
  )
}
