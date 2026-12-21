import { memo, useEffect, useState } from "react"
import { useFormatDate, useSetting, useT, type PluginContext } from "@nakama/plugin-api"
import { Spinner, Tip, Tooltip, TooltipContent, TooltipTrigger } from "@nakama/plugin-api/ui"
import { cn } from "cn"
import { BellIcon, BotIcon, BrainIcon, ChevronRightIcon, ClockIcon, FoldHorizontalIcon, InfoIcon, ListIcon, MessageCircleQuestionIcon, PauseIcon, ShieldQuestionIcon, TerminalIcon, UnfoldHorizontalIcon, WrenchIcon, XIcon } from "lucide-react"

import { bareChoice, clarifyAnswers, EMPTY_STAGE, setDraft, toggleChoice, type AssistantItem, type ClarifyStage, type Item, type PendingInput, type Question, type ToolItem } from "./chat-model.ts"
import type { StepsRun } from "./chat-rows.ts"
import { contextMeter, kilo } from "./context-meter.ts"
import { runSummary, type MachineEntry, type MachineRun, type NoticeKind } from "./machine.ts"
import { Markdown } from "./markdown.tsx"
import type { MediaHost } from "./media-card.tsx"
import { useKeptOpen } from "./kept-open.ts"
import { hardBreaks, looksPreformatted, splitNotice } from "./notice-text.ts"
import { Button } from "./ui/button.tsx"
import { Input } from "./ui/input.tsx"

/**
 * Части ленты чата, общие для агентов: карточки инструментов, вопросов и уведомлений, время
 * сообщения, индикатор контекста, переключатели вида. Не знают о протоколе агента: всё нужное
 * приходит свойствами. Читают настройки плагина `wide`, `showTools`, `showReasoning` (вид чата):
 * плагин объявляет их у себя; время: по настройкам приложения (`ctx.app.formatDate`).
 */

/** Переключатели вида чата: ширина текста, вызовы инструментов, рассуждения (настройки плагина). */
export function ViewToggles({ ctx }: { ctx: PluginContext }) {
  const t = useT(ctx)
  const [wide, setWide] = useSetting(ctx, "wide", false)
  const [tools, setTools] = useSetting(ctx, "showTools", true)
  const [reasoning, setReasoning] = useSetting(ctx, "showReasoning", false)
  const toggle = (on: boolean) => cn("rounded p-1 hover:bg-muted hover:text-foreground", on && "bg-muted text-foreground")
  return (
    <div className="flex shrink-0 items-center gap-0.5" data-testid="hermes-view">
      <Tip content={wide ? t("view.column") : t("view.wide")}>
        <button type="button" className={toggle(wide)} aria-pressed={wide} aria-label={wide ? t("view.column") : t("view.wide")} data-view="wide" onClick={() => setWide(!wide)}>
          {wide ? <FoldHorizontalIcon className="size-3.5" /> : <UnfoldHorizontalIcon className="size-3.5" />}
        </button>
      </Tip>
      <Tip content={tools ? t("view.hideTools") : t("view.showTools")}>
        <button type="button" className={toggle(tools)} aria-pressed={tools} aria-label={tools ? t("view.hideTools") : t("view.showTools")} data-view="tools" onClick={() => setTools(!tools)}>
          <WrenchIcon className="size-3.5" />
        </button>
      </Tip>
      <Tip content={reasoning ? t("view.hideReasoning") : t("view.showReasoning")}>
        <button
          type="button"
          className={toggle(reasoning)}
          aria-pressed={reasoning}
          aria-label={reasoning ? t("view.hideReasoning") : t("view.showReasoning")}
          data-view="reasoning"
          onClick={() => setReasoning(!reasoning)}
        >
          <BrainIcon className="size-3.5" />
        </button>
      </Tip>
    </div>
  )
}


/** Кольцо заполнения 14 px: окружность r=5.5, линия 2 (поворот на −90°: начало сверху). */
const RING_R = 5.5
const RING_C = 2 * Math.PI * RING_R

const LEVEL_CLASS = { normal: "", warning: "text-warning", critical: "text-destructive" } as const
/** Полоса в подсказке: фон подсказки: `foreground`, поэтому обычный уровень рисуется цветом `background`. */
const LEVEL_BAR = { normal: "bg-background/80", warning: "bg-warning", critical: "bg-destructive" } as const

/**
 * Заполнение контекста над чатом: кольцо и процент (предел неизвестен: пустое кольцо и токены).
 * Наведение или фокус: подсказка shadcn с полосой, точными числами и числом сжатий
 * (при открытии подсказки `onOpen`: агент перечитывает статистику).
 */
export function ContextMeter({ ctx, used, limit, compressions, onOpen }: { ctx: PluginContext; used: number; limit: number | null; /** Сколько раз агент сжимал контекст. */ compressions: number; /** Подсказка открыта: агент может перечитать числа. */ onOpen?: () => void }) {
  const t = useT(ctx)
  const lang = ctx.i18n.language
  const { percent, level } = contextMeter(used, limit)
  const numbers =
    percent === null
      ? t("usage.tooltipUnknown", { used: used.toLocaleString(lang) })
      : t("usage.tooltip", { used: used.toLocaleString(lang), total: limit!.toLocaleString(lang), percent })
  return (
    <Tooltip onOpenChange={(open) => open && onOpen?.()}>
      <TooltipTrigger asChild>
        <span
          tabIndex={0}
          className={cn(
            "flex shrink-0 cursor-help items-center gap-1 rounded px-1 tabular-nums outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring",
            level === "normal" ? "hover:text-foreground" : LEVEL_CLASS[level],
          )}
          role="meter"
          aria-label={t("usage.label")}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={percent ?? undefined}
          aria-valuetext={numbers}
          data-testid="hermes-usage"
          data-level={level}
        >
          <svg viewBox="0 0 14 14" className="size-3.5 -rotate-90" aria-hidden>
            <circle cx="7" cy="7" r={RING_R} fill="none" strokeWidth="2" className="stroke-muted-foreground/30" />
            {percent !== null && percent > 0 && (
              <circle cx="7" cy="7" r={RING_R} fill="none" strokeWidth="2" strokeLinecap="round" strokeDasharray={`${(RING_C * percent) / 100} ${RING_C}`} className={cn(level === "normal" ? "stroke-foreground/70" : "stroke-current")} />
            )}
          </svg>
          {percent === null ? kilo(used) : `${percent}%`}
        </span>
      </TooltipTrigger>
      <TooltipContent side="bottom" sideOffset={4} collisionPadding={8} className="flex-col items-stretch gap-1.5" data-testid="hermes-usage-tooltip">
        <span className="font-medium">{t("usage.label")}</span>
        {percent !== null && (
          <span className="h-1.5 w-48 overflow-hidden rounded-full bg-background/25">
            <span className={cn("block h-full rounded-full", LEVEL_BAR[level])} style={{ width: `${Math.max(1, percent)}%` }} />
          </span>
        )}
        <span className="tabular-nums">{numbers}</span>
        {compressions > 0 && <span className="opacity-70">{t("usage.compressions", { n: compressions })}</span>}
      </TooltipContent>
    </Tooltip>
  )
}

const NOTE_ICON: Record<NoticeKind, typeof TerminalIcon> = { process: TerminalIcon, watch: TerminalIcon, agents: BotIcon, cron: ClockIcon, other: InfoIcon }

/**
 * Подпись времени по настройкам приложения «Дата и время» (`t`: секунды Unix): сегодня только
 * часы, в этом году без года. Компонент перерисуется при смене формата (сообщения под `memo`).
 */
const useClock = (ctx: PluginContext) => {
  const format = useFormatDate(ctx)
  return (t: number | undefined, style: "compact" | "full" = "compact") => (t ? format(t * 1000, style) : "")
}

/** Отметка «в очереди» под своим сообщением, пока агент его не принял; крестик: снять из очереди. */
export function QueuedMark({ ctx, onCancel, note }: { ctx: PluginContext; /** Агент умеет снять сообщение из очереди. */ onCancel?: () => void; /** Своя подпись вместо «в очереди» (очередь стоит из-за прерванного хода). */ note?: string }) {
  const t = useT(ctx)
  return (
    <div className="flex items-center gap-1 text-xs text-muted-foreground" data-queued-note={note ? "" : undefined}>
      <span>{note ?? t("queued")}</span>
      {onCancel && (
        <Tip content={t("queuedCancel")}>
          <button type="button" className="rounded p-0.5 hover:bg-muted hover:text-foreground" aria-label={t("queuedCancel")} onClick={onCancel}>
            <XIcon className="size-3" />
          </button>
        </Tip>
      )}
    </div>
  )
}

/** Время сообщения: видно всегда, полная дата в подсказке. */
export function MessageTime({ ctx, time }: { ctx: PluginContext; time?: number }) {
  const clock = useClock(ctx)
  const at = clock(time)
  if (!at) return null
  return (
    <Tip content={clock(time, "full")}>
      <span data-hermes-time={time} className="px-1 text-[10px] leading-none text-muted-foreground tabular-nums">
        {at}
      </span>
    </Tip>
  )
}

/** Служебные уведомления агента подряд: одно строкой, несколько свёрнутой группой «N уведомлений». */
/** Группа собирается заново при каждой отрисовке чата: сравниваем по записям, а не по объекту. */
const sameRun = (a: { ctx: PluginContext; run: MachineRun<Item> }, b: { ctx: PluginContext; run: MachineRun<Item> }) =>
  a.ctx === b.ctx &&
  a.run.first === b.run.first &&
  a.run.entries.length === b.run.entries.length &&
  a.run.entries.every((e, i) => e.entry === b.run.entries[i]!.entry && e.time === b.run.entries[i]!.time)

export const MachineRunView = memo(function MachineRunView({ ctx, run }: { ctx: PluginContext; run: MachineRun<Item> }) {
  const t = useT(ctx)
  const [open, toggle] = useKeptOpen(`run:${run.first.id}`)
  const clock = useClock(ctx)
  const { entries } = run
  if (entries.length === 1) {
    return (
      <div data-hermes-item="machine" className="min-w-0 rounded-md border text-xs">
        <MachineRow ctx={ctx} entry={entries[0].entry} time={entries[0].time} openKey={entries[0].key} />
      </div>
    )
  }
  const { counts, failed } = runSummary(entries)
  const kinds = (["process", "watch", "agents", "cron", "other"] as const).filter((k) => counts[k])
  const summary = kinds.map((k) => t(`note.sum.${k}`, { count: counts[k] })).join(", ")
  const from = clock(entries[0].time)
  const to = clock(entries[entries.length - 1].time)
  return (
    <div data-hermes-item="machine-group" data-count={entries.length} className="min-w-0 rounded-md border text-xs">
      <button type="button" className="flex w-full min-w-0 items-center gap-1.5 px-2 py-1.5 text-left text-muted-foreground hover:bg-muted/60" onClick={toggle} aria-expanded={open}>
        <ChevronRightIcon className={cn("size-3.5 shrink-0 transition-transform", open && "rotate-90")} />
        <BellIcon className="size-3.5 shrink-0" />
        <span className="shrink-0 font-medium text-foreground">{t("note.group", { count: entries.length })}</span>
        <span className="min-w-0 flex-1 truncate">{summary}</span>
        {failed > 0 && <span className="shrink-0 text-destructive">{t("note.groupFailed", { count: failed })}</span>}
        {from && <span className="shrink-0 tabular-nums">{from === to ? from : `${from}–${to}`}</span>}
      </button>
      {open && (
        <div className="divide-y border-t">
          {entries.map((e) => (
            <MachineRow key={e.key} ctx={ctx} entry={e.entry} time={e.time} openKey={e.key} nested />
          ))}
        </div>
      )}
    </div>
  )
}, sameRun)

/** Первая строка реплики для свёрнутого хода: без разметки Markdown. */
const stepLine = (text: string) =>
  (text.split("\n").find((l) => l.trim()) ?? "")
    .replace(/[*_`#>]/g, "")
    .trim()

/**
 * Свёрнутый ход работы (`StepsRun`): промежуточные реплики хода при скрытых инструментах одной
 * строкой «Ход работы · N» с последней репликой; щелчок раскрывает все реплики (раскрытие
 * помнит лента). На телефоне в ходе и вызовы инструментов (`turnWork`): раскрытый ход показывает
 * их карточками. Группа собирается заново при каждой отрисовке: сравниваем по репликам.
 */
export const StepsRunView = memo(
  function StepsRunView({ ctx, run, media }: { ctx: PluginContext; run: StepsRun<AssistantItem | ToolItem>; media?: MediaHost }) {
    const t = useT(ctx)
    const [open, toggle] = useKeptOpen(`steps:${run.first.id}`)
    const clock = useClock(ctx)
    const { steps } = run
    const last = steps[steps.length - 1]!
    const times = steps.map((s) => (s.kind === "assistant" ? s.time : undefined)).filter((x): x is number => x != null)
    const from = clock(times[0])
    const to = clock(times[times.length - 1])
    return (
      <div data-hermes-item="steps" data-count={steps.length} className="min-w-0 rounded-md border text-xs">
        <button type="button" className="flex w-full min-w-0 items-center gap-1.5 px-2 py-1.5 text-left text-muted-foreground hover:bg-muted/60" onClick={toggle} aria-expanded={open}>
          <ChevronRightIcon className={cn("size-3.5 shrink-0 transition-transform", open && "rotate-90")} />
          <ListIcon className="size-3.5 shrink-0" />
          <span className="shrink-0 font-medium text-foreground">{t("steps.title")}</span>
          <span className="shrink-0 tabular-nums">· {steps.length}</span>
          {!open && (
            <span className="min-w-0 flex-1 truncate" data-steps-last>
              {last.kind === "tool" ? `${last.name} ${last.context}`.trim() : stepLine(last.text)}
            </span>
          )}
          {open && <span className="flex-1" />}
          {from && <span className="shrink-0 tabular-nums">{from === to ? from : `${from}–${to}`}</span>}
        </button>
        {open && (
          <div className="flex flex-col gap-1.5 border-t px-2 py-1.5 pl-7 text-muted-foreground" data-steps-body>
            {steps.map((s) =>
              s.kind === "tool" ? (
                <div key={s.id} className="min-w-0 text-foreground" data-step={s.id} data-step-tool="">
                  <ToolCard ctx={ctx} item={s} />
                </div>
              ) : (
                <div key={s.id} className="min-w-0 [&_h1]:text-xs [&_h2]:text-xs [&_h3]:text-xs [&_h4]:text-xs [&_p]:my-0" data-step={s.id}>
                  <Markdown ctx={ctx} text={s.text} media={media} />
                </div>
              ),
            )}
          </div>
        )}
      </div>
    )
  },
  (a, b) => a.ctx === b.ctx && a.media === b.media && a.run.steps.length === b.run.steps.length && a.run.steps.every((s, i) => s === b.run.steps[i]),
)

function MachineRow({ ctx, entry, time, openKey, nested }: { ctx: PluginContext; entry: MachineEntry; time?: number; openKey: string; nested?: boolean }) {
  const t = useT(ctx)
  const [open, toggle] = useKeptOpen(`note:${openKey}`)
  const Icon = NOTE_ICON[entry.kind]
  const label = entry.kind === "watch" ? t("note.watch", { pattern: entry.pattern ?? "" }) : t(`note.${entry.kind}`)
  const mono = entry.kind === "process" || entry.kind === "watch"
  const at = useClock(ctx)(time)
  return (
    <div data-hermes-note={entry.kind} data-failed={entry.failed ? "" : undefined}>
      <button
        type="button"
        className={cn("flex w-full min-w-0 items-center gap-1.5 py-1.5 pr-2 text-left text-muted-foreground hover:bg-muted/60", nested ? "pl-6" : "pl-2")}
        onClick={toggle}
        aria-expanded={open}
      >
        <ChevronRightIcon className={cn("size-3.5 shrink-0 transition-transform", open && "rotate-90")} />
        <Icon className={cn("size-3.5 shrink-0", entry.failed && "text-destructive")} />
        <span className="shrink-0 font-medium text-foreground">{label}</span>
        <span className={cn("min-w-0 flex-1 truncate", mono && "font-mono")} title={entry.title}>
          {entry.title}
        </span>
        {entry.kind === "process" && entry.exit != null && (
          <span className={cn("shrink-0", entry.failed && "text-destructive")}>{t("note.exit", { code: entry.exit })}</span>
        )}
        {entry.kind === "agents" && entry.tasks != null && entry.tasks > 1 && <span className="shrink-0">{t("note.tasks", { count: entry.tasks })}</span>}
        {entry.kind !== "process" && entry.failed && <span className="shrink-0 text-destructive">{t("note.failed")}</span>}
        {at && <span className="shrink-0 tabular-nums">{at}</span>}
      </button>
      {open && (
        <div className={cn("border-t py-1.5 pr-2", nested ? "pl-11" : "pl-7")} data-hermes-note-body>
          {!entry.body.trim() ? (
            <p className="text-muted-foreground">{t("note.empty")}</p>
          ) : entry.markdown ? (
            <div className="max-h-96 min-w-0 overflow-auto [&_h1]:text-sm [&_h2]:text-sm [&_h3]:text-sm [&_h4]:text-sm">
              <Markdown ctx={ctx} text={entry.body} />
            </div>
          ) : (
            <pre className="max-h-48 max-w-full overflow-auto font-mono whitespace-pre-wrap wrap-anywhere">{entry.body}</pre>
          )}
        </div>
      )}
    </div>
  )
}

/** Строка ответа команды или служебная строка: Markdown, псевдографика как есть. */
export function Notice({ ctx, item }: { ctx: PluginContext; item: Extract<Item, { kind: "notice" }> }) {
  const error = item.tone === "error"
  const text = item.text === "compaction" ? ctx.i18n.t("history.compaction") : item.text
  const { command, body } = splitNotice(text)
  const raw = error || looksPreformatted(body)
  return (
    <div data-hermes-item="notice" className={cn("min-w-0 rounded-md border px-3 py-1.5 text-xs", error ? "border-destructive/40 text-destructive" : "text-muted-foreground")}>
      {command && <div className="font-mono whitespace-pre-wrap">{command}</div>}
      {body &&
        (raw ? (
          <div className={cn("font-mono whitespace-pre-wrap", command && "mt-1")} data-notice-raw>
            {body}
          </div>
        ) : (
          <div className={cn(command && "mt-1")} data-notice-markdown>
            <Markdown ctx={ctx} text={hardBreaks(body)} />
          </div>
        ))}
    </div>
  )
}

/** Вызов инструмента: строка со сводкой, по щелчку аргументы, изменения и результат. */
export function ToolCard({ ctx, item }: { ctx: PluginContext; item: ToolItem }) {
  const t = useT(ctx)
  const [open, toggle] = useKeptOpen(`tool:${item.id}`)
  const args = item.args == null ? "" : typeof item.args === "string" ? item.args : JSON.stringify(item.args, null, 2)
  return (
    <div data-hermes-item="tool" data-state={item.state} data-tool={item.name} className="min-w-0 rounded-md border text-xs">
      <button type="button" className="flex w-full min-w-0 items-center gap-1.5 px-2 py-1.5 text-left hover:bg-muted/60" onClick={toggle} aria-expanded={open}>
        <ChevronRightIcon className={cn("size-3.5 shrink-0 text-muted-foreground transition-transform", open && "rotate-90")} />
        {item.state === "running" ? (
          <Spinner className="size-3.5 shrink-0 text-muted-foreground" />
        ) : (
          <WrenchIcon className={cn("size-3.5 shrink-0", item.state === "error" ? "text-destructive" : "text-muted-foreground")} />
        )}
        <span className="shrink-0 font-medium">{item.name}</span>
        <span className="min-w-0 flex-1 truncate font-mono text-muted-foreground" title={item.context}>
          {item.summary || item.context}
        </span>
        {item.durationS != null && <span className="shrink-0 text-muted-foreground">{t("tool.duration", { s: item.durationS.toFixed(1) })}</span>}
      </button>
      {open && (
        <div className="flex flex-col gap-2 border-t px-2 py-2">
          {args && <Section label={t("tool.args")} text={args} />}
          {item.diff && <Section label={t("tool.diff")} text={item.diff} />}
          {item.result != null ? <Section label={t("tool.result")} text={prettyJson(item.result)} /> : item.state !== "running" && <p className="text-muted-foreground">{t("tool.noResult")}</p>}
        </div>
      )}
    </div>
  )
}

const prettyJson = (text: string) => {
  try {
    return JSON.stringify(JSON.parse(text), null, 2)
  } catch {
    return text
  }
}

function Section({ label, text }: { label: string; text: string }) {
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <span className="text-muted-foreground">{label}</span>
      <pre className="max-h-80 max-w-full overflow-auto rounded bg-muted/40 px-2 py-1.5 font-mono whitespace-pre-wrap wrap-anywhere">{text}</pre>
    </div>
  )
}

const letter = (i: number) => String.fromCharCode(65 + i)

/**
 * Вопросы агента (clarify): все вопросы пакета сразу, как в Hermes desktop: варианты с буквами,
 * строка «Другое» для своего ответа, один или несколько вариантов; ответ уходит одной кнопкой.
 */
export function ClarifyCard({ ctx, q, sent, onDone }: { ctx: PluginContext; q: Question; sent: boolean; onDone: (answers: Record<string, string | null> | null) => void }) {
  const t = useT(ctx)
  const [staged, setStaged] = useState<Record<string, ClarifyStage>>({})
  const keyOf = (i: number) => q.questions[i].qid || String(i)
  const answers = clarifyAnswers(q.questions, staged)
  const answered = Object.values(answers).filter((a) => a !== null).length
  const total = q.questions.length
  const update = (i: number, fn: (s: ClarifyStage) => ClarifyStage) => setStaged((all) => ({ ...all, [keyOf(i)]: fn(all[keyOf(i)] ?? EMPTY_STAGE) }))
  return (
    <form
      data-testid="hermes-question"
      data-kind="clarify"
      className="flex flex-col gap-3 rounded-lg border bg-muted/30 px-3 py-2.5 text-sm"
      onSubmit={(e) => {
        e.preventDefault()
        if (answered > 0) onDone(answers)
      }}
    >
      <div className="flex items-center gap-2 text-xs text-muted-foreground">
        <MessageCircleQuestionIcon className="size-4 shrink-0" />
        <span className="flex-1" data-testid="hermes-clarify-progress">
          {total === 1 ? t("question.clarify") : t("question.progress", { answered, total })}
        </span>
      </div>
      {q.questions.map((item, i) => {
        const stage = staged[keyOf(i)] ?? EMPTY_STAGE
        return (
          <div key={keyOf(i)} className="flex flex-col gap-1" data-clarify-question={keyOf(i)} data-multi={item.multi || undefined}>
            <div className="flex items-start gap-2">
              <span className="flex-1 font-medium whitespace-pre-wrap">{item.question}</span>
              {item.choices.length > 0 && (
                <span className="mt-0.5 shrink-0 rounded bg-muted px-1 text-[10px] text-muted-foreground">{item.multi ? t("question.multiHint") : t("question.singleHint")}</span>
              )}
            </div>
            {item.choices.map((c, ci) => {
              const selected = stage.choices.includes(c)
              const bare = bareChoice(c)
              return (
                <button
                  key={`${ci}-${c}`}
                  type="button"
                  disabled={sent}
                  aria-pressed={selected}
                  data-choice={bare}
                  className={cn(
                    "flex w-full items-start gap-2 rounded px-1.5 py-1 text-left text-muted-foreground hover:bg-muted hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50",
                    selected && "bg-muted text-foreground",
                  )}
                  onClick={() => update(i, (s) => toggleChoice(item, s, c))}
                >
                  <Badge char={letter(ci)} selected={selected} />
                  <span className="flex-1 wrap-anywhere">
                    {bare}
                    {bare !== c && <span className="ml-1 text-muted-foreground/70">{t("question.recommended")}</span>}
                  </span>
                </button>
              )
            })}
            <label className="flex items-center gap-2 rounded px-1.5 py-0.5">
              {item.choices.length > 0 && <Badge char={letter(item.choices.length)} selected={!!stage.draft.trim()} />}
              <Input
                value={stage.draft}
                disabled={sent}
                data-clarify-other
                placeholder={item.choices.length ? t("question.other") : t("question.own")}
                onChange={(e) => {
                  const v = e.target.value
                  update(i, (s) => setDraft(item, s, v))
                }}
                className="h-7 border-0 bg-transparent px-0 shadow-none focus-visible:ring-0 dark:bg-transparent"
              />
            </label>
          </div>
        )
      })}
      <div className="flex items-center justify-end gap-1">
        <Button size="sm" type="button" variant="ghost" disabled={sent} onClick={() => onDone(null)}>
          {t("question.skip")}
        </Button>
        <Button size="sm" type="submit" disabled={sent || answered === 0} data-testid="hermes-clarify-submit">
          {t("question.submit")}
        </Button>
      </div>
    </form>
  )
}

function Badge({ char, selected }: { char: string; selected: boolean }) {
  return (
    <span
      aria-hidden
      className={cn(
        "mt-px flex size-4.5 shrink-0 items-center justify-center rounded border font-mono text-[10px] leading-none",
        selected ? "border-primary bg-primary text-primary-foreground" : "bg-background text-muted-foreground",
      )}
    >
      {char}
    </span>
  )
}

const APPROVAL_ORDER = ["once", "session", "always", "deny"]

/**
 * Вопрос агента в конце ленты: разрешение на команду (ответы `once`, `session`, `always`, `deny`)
 * или вопросы clarify. Ответ уходит один раз: кнопки гаснут до ответа агента.
 */
export function QuestionCard({ ctx, q, onAnswer, onClarify }: { ctx: PluginContext; q: Question; onAnswer: (value: string) => void; onClarify: (answers: Record<string, string | null> | null) => void }) {
  const t = useT(ctx)
  const [sent, setSent] = useState(false)
  if (q.kind === "clarify") {
    return (
      <ClarifyCard
        ctx={ctx}
        q={q}
        sent={sent}
        onDone={(answers) => {
          if (sent) return
          setSent(true)
          onClarify(answers)
        }}
      />
    )
  }
  const answer = (v: string) => {
    if (sent) return
    setSent(true)
    onAnswer(v)
  }
  return (
    <div data-testid="hermes-question" data-kind={q.kind} className="flex flex-col gap-2 rounded-lg border border-warning/50 bg-warning/10 px-3 py-2 text-sm">
      <div className="flex items-center gap-2 font-medium">
        <ShieldQuestionIcon className="size-4 shrink-0" />
        {t("question.approval")}
      </div>
      {q.command && <pre className="max-h-48 overflow-auto rounded bg-background/60 px-2 py-1.5 font-mono text-xs whitespace-pre-wrap wrap-anywhere">{q.command}</pre>}
      {q.description && <p className="text-xs text-muted-foreground">{q.description}</p>}
      <div className="flex flex-wrap gap-2">
        {APPROVAL_ORDER.filter((c) => q.choices.includes(c)).map((c) => (
          <Button key={c} size="sm" variant={c === "deny" ? "outline" : c === "once" ? "default" : "secondary"} disabled={sent} data-choice={c} onClick={() => answer(c)}>
            {t(`question.${c}`)}
          </Button>
        ))}
      </div>
    </div>
  )
}

/**
 * Ход, потерянный при перезапуске агента (Hermes: `pending` со статусом `unknown`), в конце ленты.
 * Обычный: «Отбросить ход и продолжить». С `hold`: задача хода, возможно, ещё идёт: отсчёт проверки
 * Hermes, после него «Проверить снова»; отбросить такой ход нельзя (как в Hermes desktop).
 */
export function LostTurnCard({
  ctx,
  lost,
  onDiscard,
  onRecheck,
}: {
  ctx: PluginContext
  lost: readonly PendingInput[]
  onDiscard: () => Promise<void>
  onRecheck: () => Promise<"alive" | "dead" | "unverified">
}) {
  const t = useT(ctx)
  const [busy, setBusy] = useState(false)
  const [still, setStill] = useState(false)
  const [now, setNow] = useState(Date.now)
  const held = lost.find((p) => p.hold)
  const left = held?.hold ? Math.max(0, held.hold.deadline - now) : 0
  useEffect(() => {
    if (!left) return
    const timer = window.setTimeout(() => setNow(Date.now()), Math.min(left, 1000))
    return () => window.clearTimeout(timer)
  }, [left])
  const run = async (action: () => Promise<void>) => {
    if (busy) return
    setBusy(true)
    try {
      await action()
    } finally {
      setBusy(false)
    }
  }
  const box = "flex flex-col gap-2 rounded-lg border border-warning/50 bg-warning/10 px-3 py-2 text-sm"
  if (held?.hold && left > 0) {
    const seconds = Math.ceil(left / 1000)
    return (
      <div data-testid="hermes-lost-turn" data-state="checking" className={box}>
        <div className="flex items-center gap-2 font-medium">
          <ClockIcon className="size-4 shrink-0" />
          {t("lost.checking")}
          <span className="ml-auto font-normal text-muted-foreground tabular-nums">{t("lost.seconds", { n: seconds })}</span>
        </div>
        <progress aria-label={t("lost.checking")} className="h-1 w-full accent-warning" max={held.hold.duration} value={Math.max(0, held.hold.duration - left)} />
        <p className="text-xs text-muted-foreground">{t("lost.checkingBody")}</p>
      </div>
    )
  }
  if (held) {
    return (
      <div data-testid="hermes-lost-turn" data-state="paused" className={box}>
        <div className="flex items-center gap-2 font-medium">
          <PauseIcon className="size-4 shrink-0" />
          {t("lost.paused")}
        </div>
        <p className="text-xs text-muted-foreground" role="status">
          {still ? t("lost.stillPaused") : t("lost.pausedBody")}
        </p>
        <div className="flex flex-wrap gap-2">
          <Button
            size="sm"
            disabled={busy}
            data-lost-action="recheck"
            onClick={() =>
              void run(async () => {
                setStill((await onRecheck()) === "unverified")
              })
            }
          >
            {t("lost.recheck")}
          </Button>
        </div>
      </div>
    )
  }
  const text = lost.find((p) => p.text.trim())?.text.trim() ?? ""
  return (
    <div data-testid="hermes-lost-turn" data-state="lost" className={box}>
      <div className="flex items-center gap-2 font-medium">
        <PauseIcon className="size-4 shrink-0" />
        {t("lost.title")}
      </div>
      <p className="text-xs text-muted-foreground">{t("lost.body")}</p>
      {text && <p className="truncate border-l-2 pl-2 text-xs text-muted-foreground">{t("lost.turn", { text: text.length > 160 ? `${text.slice(0, 160)}…` : text })}</p>}
      <div className="flex flex-wrap gap-2">
        <Button size="sm" disabled={busy} data-lost-action="discard" onClick={() => void run(onDiscard)}>
          {t("lost.discard")}
        </Button>
      </div>
    </div>
  )
}

/** Исход хода под ответом (остановлен, ошибка…) с причиной. `stopped`: своя подпись остановки (у агента ACP «Остановлено»). */
export function OutcomeMark({ ctx, outcome, error, className }: { ctx: PluginContext; outcome: string; error?: string; className?: string }) {
  const t = useT(ctx)
  const known = ["interrupted", "cancelled", "failed"].includes(outcome)
  return (
    <span className={cn("text-xs text-muted-foreground", className)} data-outcome={outcome}>
      {known ? t(`outcome.${outcome}`) : t("outcome.other", { outcome })}
      {error ? `: ${error}` : ""}
    </span>
  )
}
