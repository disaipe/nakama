import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import { useSetting, useT, type PluginContext } from "@nakama/plugin-api"
import { cn } from "cn"
import {
  AlertTriangleIcon,
  BellIcon,
  BotIcon,
  BrainIcon,
  ClockIcon,
  InfoIcon,
  TerminalIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CopyIcon,
  FileIcon,
  FolderIcon,
  FoldHorizontalIcon,
  GitForkIcon,
  PencilLineIcon,
  RotateCcwIcon,
  UnfoldHorizontalIcon,
  LoaderCircleIcon,
  MessageCircleQuestionIcon,
  PlugZapIcon,
  RefreshCwIcon,
  ShieldQuestionIcon,
  WrenchIcon,
  XIcon,
} from "lucide-react"
import { LogInIcon, TriangleAlertIcon } from "lucide-react"

import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import type { Agent, Attachment } from "./agent.ts"
import { copyText } from "./clipboard.ts"
import { CHAT_FONT_SIZE_DEFAULT, chatFontVars } from "./chat-font.ts"
import { WorkStack } from "./work-stack.tsx"
import { ModelPicker, type Route } from "./model-picker.tsx"
import { Composer } from "./composer.tsx"
import { Markdown, Plain } from "./markdown.tsx"
import { turnAnswers } from "./message-actions.ts"
import { groupRuns, isRun, runSummary, type MachineEntry, type MachineRun, type NoticeKind } from "./notices.ts"
import { MessageImage } from "./message-image.tsx"
import {
  bareChoice,
  clarifyAnswers,
  EMPTY_STAGE,
  setDraft,
  splitPreviews,
  toggleChoice,
  visibleItems,
  type AssistantItem,
  type ClarifyStage,
  type Item,
  type Question,
  type ToolItem,
  type UserItem,
} from "./model.ts"
import { PreviewFrame } from "./preview-frame.tsx"
import { MediaCard, type MediaHost } from "./media-card.tsx"
import { hardBreaks, looksPreformatted, splitNotice } from "./slash.ts"

/** Плашка подключения: подключаемся, переподключаемся, не вышло, нужен вход, Hermes устарел. */
export function ConnectionBanner({ ctx, agent, title }: { ctx: PluginContext; agent: Agent; title?: string }) {
  const t = useT(ctx)
  const s = agent.status
  const err = agent.connectError
  const box = "flex shrink-0 flex-wrap items-center gap-2 rounded-lg border px-3 py-2 text-sm"
  if (!err && s?.state === "connected") {
    if (!s.outdated) return null
    return (
      <div data-testid="hermes-conn" data-state="outdated" className={cn(box, "border-warning/50 bg-warning/10")}>
        <TriangleAlertIcon className="size-4 shrink-0 text-warning" />
        <span className="min-w-0 flex-1">
          {t("conn.outdated", { name: title ?? t("conn.local"), version: s.version ? ` ${s.version}` : "" })} <code className="text-xs">hermes update</code>
        </span>
      </div>
    )
  }
  if (!err && !s) return null
  if (err || s?.state === "failed" || s?.state === "closed") {
    // Вход отменили или он не подошёл (соединение остановлено с причиной входа).
    const signIn = err?.code === "sign_in" || (agent.connection !== "local" && s?.state === "failed" && /sign in|session expired|password/.test(s.reason ?? ""))
    const text =
      err?.code === "not_found"
        ? agent.remote
          ? t("conn.failed", { reason: err.message })
          : t("conn.notInstalled")
        : signIn
          ? t("conn.signInNeeded", { name: title ?? "" })
          : err?.code === "declined"
            ? t("conn.declined")
            : t("conn.failed", { reason: err?.message ?? s?.reason ?? "" })
    return (
      <div data-testid="hermes-conn" data-state={signIn ? "sign-in" : "failed"} className={cn(box, "border-destructive/40 text-destructive")}>
        <PlugZapIcon className="size-4 shrink-0" />
        <span className="min-w-0 flex-1">{text}</span>
        {signIn ? (
          <Button
            size="sm"
            variant="outline"
            data-testid="hermes-conn-sign-in"
            onClick={() =>
              void ctx.hermes.signIn(agent.connection).then(
                (ok) => ok && void agent.connect(),
                (e: unknown) => ctx.ui.toast(t("conn.signInFailed"), { kind: "error", description: e instanceof Error ? e.message : String(e) }),
              )
            }
          >
            <LogInIcon />
            {t("conn.signIn")}
          </Button>
        ) : (
          <Button size="sm" variant="outline" onClick={() => void agent.connect()}>
            <RefreshCwIcon />
            {t("conn.retry")}
          </Button>
        )}
      </div>
    )
  }
  return (
    <div data-testid="hermes-conn" data-state={s?.state} className={cn(box, "border-warning/50 bg-warning/10")}>
      <LoaderCircleIcon className="size-4 shrink-0 animate-spin" />
      <span className="min-w-0 flex-1">
        {s?.state === "reconnecting" ? t("conn.reconnecting", { reason: s.reason ?? "" }) : t("conn.connecting")}
      </span>
    </div>
  )
}

/** Новая сессия: папка и первое сообщение. Сессия создаётся при отправке. */
export function NewChat({ ctx, agent, draft }: { ctx: PluginContext; agent: Agent; draft: string | null }) {
  const t = useT(ctx)
  // Своя папка у каждой вкладки формы: страница одна на все вкладки, форма пересоздаётся по `key`.
  const [cwd, setCwdState] = useState(() => agent.draftFolder(draft))
  const setCwd = (value: string) => {
    setCwdState(value)
    agent.setDraftFolder(draft, value)
  }
  const [text, setText] = useState("")
  const [attachments, setAttachments] = useState<Attachment[]>([])
  const [route, setRoute] = useState<Route>({ model: null, provider: null, reasoning: null })
  const [busy, setBusy] = useState(false)
  const send = async () => {
    if (busy || (!text.trim() && !attachments.length) || !agent.connected) return
    // Команды окна (/sessions, /profile …) выполняются без новой сессии.
    if (!attachments.length && agent.draftCommand(text)) {
      setText("")
      return
    }
    setBusy(true)
    ctx.settings.set("lastCwd", cwd.trim())
    const id = await agent.create({
      cwd,
      text,
      attachments,
      draft: draft ?? undefined,
      route: { model: route.model ?? undefined, provider: route.provider ?? undefined, reasoning: route.reasoning },
    })
    setBusy(false)
    if (id) {
      setText("")
      setAttachments([])
    }
  }
  return (
    <div className="flex flex-1 flex-col justify-end gap-3 pb-2">
      <div className="flex flex-col items-center gap-2 text-center text-muted-foreground">
        <BotIcon className="size-8 opacity-60" />
        <p className="text-sm">{t("new.hint")}</p>
      </div>
      <label className="flex items-center gap-2 text-sm">
        <FolderIcon className="size-4 shrink-0 text-muted-foreground" />
        <span className="shrink-0 text-muted-foreground">{t("new.cwd")}</span>
        <Input
          data-testid="hermes-new-cwd"
          value={cwd}
          placeholder={t("new.cwdHint")}
          onChange={(e) => setCwd(e.target.value)}
          className="h-8 font-mono text-xs"
        />
        <Button
          size="sm"
          variant="outline"
          className="h-8 shrink-0"
          data-testid="hermes-new-cwd-pick"
          onClick={() =>
            void agent.pickFolder(t("new.cwd")).then((path) => {
              if (path) setCwd(path)
            })
          }
        >
          {t("new.pickFolder")}
        </Button>
      </label>
      <div className="flex items-center gap-2 text-sm">
        <BrainIcon className="size-4 shrink-0 text-muted-foreground" />
        <span className="shrink-0 text-muted-foreground">{t("new.model")}</span>
        <NewModelButton ctx={ctx} agent={agent} route={route} onChange={setRoute} />
      </div>
      <Composer
        ctx={ctx}
        agent={agent}
        sessionId={null}
        value={text}
        onChange={setText}
        attachments={attachments}
        onAttachments={setAttachments}
        onSend={() => void send()}
        disabled={busy || !agent.connected}
        autoFocus
        testId="hermes-new-input"
      />
    </div>
  )
}

export function ChatView({ ctx, agent, id }: { ctx: PluginContext; agent: Agent; id: string }) {
  const t = useT(ctx)
  const [wide] = useSetting(ctx, "wide", false)
  const [showTools] = useSetting(ctx, "showTools", true)
  const [showReasoning] = useSetting(ctx, "showReasoning", false)
  const [fontSize] = useSetting<number | null>(ctx, "chatFontSize", CHAT_FONT_SIZE_DEFAULT)
  const [font] = useSetting<string>(ctx, "chatFont", "app")
  const fontVars = chatFontVars(fontSize, font) as React.CSSProperties
  const chat = agent.chat(id)
  const s = chat.state
  const answers = turnAnswers(s.items)
  const row = agent.row(id)
  const scroller = useRef<HTMLDivElement>(null)
  const stick = useRef(true)
  const [draft, setDraft] = useState(() => ctx.settings.get<Record<string, string>>("drafts", {})[id] ?? "")

  // Черновик сообщения переживает переключение вкладок и перезапуск.
  useEffect(() => {
    const timer = setTimeout(() => {
      const all = { ...ctx.settings.get<Record<string, string>>("drafts", {}) }
      if (draft) all[id] = draft
      else delete all[id]
      ctx.settings.set("drafts", all)
    }, 300)
    return () => clearTimeout(timer)
  }, [ctx, draft, id])

  // Команда вернула текст для поля ввода (`prefill`).
  const request = agent.uiRequest
  const prefill = request?.id === id && request.kind === "prefill" ? request : null
  const [prefillRev, setPrefillRev] = useState(0)
  if (prefill && prefill.rev !== prefillRev) {
    setPrefillRev(prefill.rev)
    setDraft(prefill.text)
  }
  useEffect(() => {
    if (prefill) agent.doneRequest(prefill.rev)
  }, [agent, prefill])

  // Внизу — остаёмся внизу при новых сообщениях; пользователь прокрутил вверх — не мешаем.
  useLayoutEffect(() => {
    const el = scroller.current
    if (el && stick.current) el.scrollTop = el.scrollHeight
  })

  const attachments = agent.attachmentsOf(id)
  const send = (how?: "queue") => {
    if (!draft.trim() && !attachments.length) return
    stick.current = true
    void agent.submit(id, draft, attachments, how)
    setDraft("")
    agent.setAttachments(id, [])
  }

  return (
    <>
      <div className="flex shrink-0 items-center gap-2 text-xs text-muted-foreground" data-testid="hermes-chat-info">
        <ViewToggles ctx={ctx} />
        {s.running && <LoaderCircleIcon className="size-3.5 shrink-0 animate-spin" data-testid="hermes-running" />}
        <span className="min-w-0 truncate font-mono" title={row?.cwd}>
          {row?.cwd}
        </span>
        <span className="flex-1" />
        <ModelButton ctx={ctx} agent={agent} id={id} />
        {s.usage && (
          <span className="shrink-0" title={t("usage.title")}>
            {t("usage.short", { used: kilo(s.usage.contextTokens), total: s.usage.contextLength ? kilo(s.usage.contextLength) : "?" })}
          </span>
        )}
      </div>
      <div
        ref={scroller}
        data-testid="hermes-messages"
        className="hm-chat min-h-0 flex-1 overflow-y-auto rounded-lg border"
        style={fontVars}
        onScroll={(e) => {
          const el = e.currentTarget
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40
        }}
      >
        <div className={cn("mx-auto flex w-full flex-col gap-3 px-4 py-3", !wide && "max-w-3xl")}>
          {chat.olderCursor && (
            <Button variant="ghost" size="sm" className="self-center" disabled={chat.loadingOlder} onClick={() => void agent.loadOlder(id)}>
              {chat.loadingOlder ? <LoaderCircleIcon className="animate-spin" /> : null}
              {t("history.older")}
            </Button>
          )}
          {chat.loading && s.items.length === 0 && <p className="text-sm text-muted-foreground">{t("history.loading")}</p>}
          {chat.error && (
            <div className="flex items-center gap-2 rounded-lg border border-destructive/40 px-3 py-2 text-sm text-destructive">
              <AlertTriangleIcon className="size-4 shrink-0" />
              <span className="min-w-0 flex-1">{t("history.error", { reason: chat.error })}</span>
              <Button size="sm" variant="outline" onClick={() => void agent.load(id)}>
                {t("conn.retry")}
              </Button>
            </div>
          )}
          {!chat.loading && !chat.error && s.items.length === 0 && <p className="text-sm text-muted-foreground">{t("history.empty")}</p>}
          {groupRuns(visibleItems(s.items, { tools: showTools, reasoning: showReasoning }), (it) => (it.kind === "machine" ? it : null)).map((item) =>
            isRun(item) ? (
              <MachineRunView key={item.first.id} ctx={ctx} run={item} />
            ) : (
              <ItemView key={item.id} ctx={ctx} agent={agent} id={id} item={item} answer={answers.has(item.id)} busy={s.running} />
          ))}
          {s.running && (
            <div className="flex items-center gap-2 text-xs text-muted-foreground" data-testid="hermes-status">
              <LoaderCircleIcon className="size-3.5 animate-spin" />
              <span className="truncate">{s.status || t("status.working")}</span>
            </div>
          )}
          {s.questions.map((q) => (
            <QuestionCard key={q.key} ctx={ctx} onAnswer={(v) => void agent.answer(id, q, v)} onClarify={(answers) => void agent.answerClarify(id, q, answers)} q={q} />
          ))}
        </div>
      </div>
      <div className={cn("hm-chat mx-auto w-full", !wide && "max-w-3xl")} style={fontVars}>
        <WorkStack ctx={ctx} agent={agent} id={id} running={s.running} />
        <Composer
          ctx={ctx}
          agent={agent}
          sessionId={id}
          value={draft}
          onChange={setDraft}
          attachments={attachments}
          onAttachments={(list) => agent.setAttachments(id, list)}
          onSend={send}
          disabled={!agent.connected}
          running={s.running}
          onStop={() => void agent.interrupt(id)}
          autoFocus
          testId="hermes-input"
        />
      </div>
    </>
  )
}

/** Вид всех чатов: ширина текста, вызовы инструментов, рассуждения (те же пункты — в настройках). */
function ViewToggles({ ctx }: { ctx: PluginContext }) {
  const t = useT(ctx)
  const [wide, setWide] = useSetting(ctx, "wide", false)
  const [tools, setTools] = useSetting(ctx, "showTools", true)
  const [reasoning, setReasoning] = useSetting(ctx, "showReasoning", false)
  const toggle = (on: boolean) => cn("rounded p-1 hover:bg-muted hover:text-foreground", on && "bg-muted text-foreground")
  return (
    <div className="flex shrink-0 items-center gap-0.5" data-testid="hermes-view">
      <button type="button" className={toggle(wide)} aria-pressed={wide} data-view="wide" title={wide ? t("view.column") : t("view.wide")} onClick={() => setWide(!wide)}>
        {wide ? <FoldHorizontalIcon className="size-3.5" /> : <UnfoldHorizontalIcon className="size-3.5" />}
      </button>
      <button type="button" className={toggle(tools)} aria-pressed={tools} data-view="tools" title={tools ? t("view.hideTools") : t("view.showTools")} onClick={() => setTools(!tools)}>
        <WrenchIcon className="size-3.5" />
      </button>
      <button
        type="button"
        className={toggle(reasoning)}
        aria-pressed={reasoning}
        data-view="reasoning"
        title={reasoning ? t("view.hideReasoning") : t("view.showReasoning")}
        onClick={() => setReasoning(!reasoning)}
      >
        <BrainIcon className="size-3.5" />
      </button>
    </div>
  )
}

/** Модель и уровень рассуждений сессии; щелчок — окно выбора (поиск по всем провайдерам). */
function ModelButton({ ctx, agent, id }: { ctx: PluginContext; agent: Agent; id: string }) {
  const t = useT(ctx)
  const s = agent.chat(id).state
  const model = s.model || agent.row(id)?.model
  const [anchor, setAnchor] = useState<HTMLElement | null>(null)
  const button = useRef<HTMLButtonElement>(null)
  // `/model` без аргумента — то же окно выбора.
  const request = agent.uiRequest
  const ask = request?.id === id && request.kind === "model" ? request : null
  useEffect(() => {
    if (!ask) return
    agent.doneRequest(ask.rev)
    // Окно выбора у кнопки модели: её положение известно только после отрисовки.
    if (button.current) setAnchor(button.current)
  }, [agent, ask])
  if (!model) return null
  return (
    <>
      <button
        ref={button}
        type="button"
        data-testid="hermes-model"
        aria-expanded={!!anchor}
        className="flex shrink-0 items-center gap-1 rounded px-1 hover:bg-muted hover:text-foreground"
        title={t("model.title")}
        onClick={(e) => setAnchor(anchor ? null : e.currentTarget)}
      >
        <span>{model}</span>
        {s.reasoning && <span className="rounded bg-muted px-1 text-[10px]">{t(`reasoning.${s.reasoning}`, { defaultValue: s.reasoning })}</span>}
        <ChevronDownIcon className="size-3" />
      </button>
      {anchor && (
        <ModelPicker
          ctx={ctx}
          agent={agent}
          sessionId={id}
          anchor={anchor}
          route={{ model, provider: s.provider, reasoning: s.reasoning }}
          onModel={(m, p) => m && p && void agent.setModel(id, m, p)}
          onReasoning={(level) => void agent.setReasoning(id, level)}
          onClose={() => setAnchor(null)}
        />
      )}
    </>
  )
}

/** Модель новой сессии: не выбрана — модель профиля; выбор уходит в `session.create`. */
function NewModelButton({ ctx, agent, route, onChange }: { ctx: PluginContext; agent: Agent; route: Route; onChange: (r: Route) => void }) {
  const t = useT(ctx)
  const [anchor, setAnchor] = useState<HTMLElement | null>(null)
  useEffect(() => agent.loadProfileModel(), [agent, agent.connected])
  const label = route.model ?? t("model.profileDefault", { model: agent.profileModel?.model ?? "" })
  return (
    <>
      <Button
        size="sm"
        variant="outline"
        className="h-8 min-w-0 justify-start gap-1 font-normal"
        data-testid="hermes-new-model"
        aria-expanded={!!anchor}
        disabled={!agent.connected}
        onClick={(e) => setAnchor(anchor ? null : e.currentTarget)}
      >
        <span className="min-w-0 truncate">{label}</span>
        {route.reasoning && <span className="rounded bg-muted px-1 text-[10px]">{t(`reasoning.${route.reasoning}`, { defaultValue: route.reasoning })}</span>}
        <ChevronDownIcon className="size-3 shrink-0" />
      </Button>
      {anchor && (
        <ModelPicker
          ctx={ctx}
          agent={agent}
          sessionId={null}
          anchor={anchor}
          route={route}
          allowDefault
          onModel={(model, provider) => onChange({ ...route, model, provider })}
          onReasoning={(reasoning) => onChange({ ...route, reasoning })}
          onClose={() => setAnchor(null)}
        />
      )}
    </>
  )
}

const kilo = (n: number) => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(n % 1_000_000 ? 1 : 0)}M` : n >= 1000 ? `${Math.round(n / 1000)}k` : String(n))

function ItemView({ ctx, agent, id, item, answer, busy }: { ctx: PluginContext; agent: Agent; id: string; item: Item; answer: boolean; busy: boolean }) {
  switch (item.kind) {
    case "user":
      return <UserBubble ctx={ctx} agent={agent} id={id} item={item} busy={busy} />
    case "assistant":
      return <AssistantBlock ctx={ctx} agent={agent} id={id} item={item} answer={answer} busy={busy} onSend={(prompt) => void agent.submit(id, prompt)} />
    case "tool":
      return <ToolCard ctx={ctx} item={item} />
    case "notice":
      return <Notice ctx={ctx} item={item} />
    case "machine":
      return null // рисует MachineRunView (подряд идущие — одной группой)
  }
}

const NOTE_ICON: Record<NoticeKind, typeof TerminalIcon> = { process: TerminalIcon, watch: TerminalIcon, agents: BotIcon, cron: ClockIcon, other: InfoIcon }

const clock = (ctx: PluginContext, t?: number) =>
  t ? new Date(t * 1000).toLocaleTimeString(ctx.i18n.language, { hour: "2-digit", minute: "2-digit" }) : ""

/** Уведомления Hermes подряд: одно — строкой, несколько — свёрнутой группой «N уведомлений». */
function MachineRunView({ ctx, run }: { ctx: PluginContext; run: MachineRun<Item> }) {
  const t = useT(ctx)
  const [open, setOpen] = useState(false)
  const { entries } = run
  if (entries.length === 1) {
    return (
      <div data-hermes-item="machine" className="min-w-0 rounded-md border text-xs">
        <MachineRow ctx={ctx} entry={entries[0].entry} time={entries[0].time} />
      </div>
    )
  }
  const { counts, failed } = runSummary(entries)
  const kinds = (["process", "watch", "agents", "cron", "other"] as const).filter((k) => counts[k])
  const summary = kinds.map((k) => t(`note.sum.${k}`, { count: counts[k] })).join(", ")
  const from = clock(ctx, entries[0].time)
  const to = clock(ctx, entries[entries.length - 1].time)
  return (
    <div data-hermes-item="machine-group" data-count={entries.length} className="min-w-0 rounded-md border text-xs">
      <button type="button" className="flex w-full min-w-0 items-center gap-1.5 px-2 py-1.5 text-left text-muted-foreground hover:bg-muted/60" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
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
            <MachineRow key={e.key} ctx={ctx} entry={e.entry} time={e.time} nested />
          ))}
        </div>
      )}
    </div>
  )
}

function MachineRow({ ctx, entry, time, nested }: { ctx: PluginContext; entry: MachineEntry; time?: number; nested?: boolean }) {
  const t = useT(ctx)
  const [open, setOpen] = useState(false)
  const Icon = NOTE_ICON[entry.kind]
  const label = entry.kind === "watch" ? t("note.watch", { pattern: entry.pattern ?? "" }) : t(`note.${entry.kind}`)
  const mono = entry.kind === "process" || entry.kind === "watch"
  const at = clock(ctx, time)
  return (
    <div data-hermes-note={entry.kind} data-failed={entry.failed ? "" : undefined}>
      <button
        type="button"
        className={cn("flex w-full min-w-0 items-center gap-1.5 py-1.5 pr-2 text-left text-muted-foreground hover:bg-muted/60", nested ? "pl-6" : "pl-2")}
        onClick={() => setOpen((o) => !o)}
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

/** Строка ответа команды или служебная строка: Markdown, псевдографика — как есть. */
function Notice({ ctx, item }: { ctx: PluginContext; item: Extract<Item, { kind: "notice" }> }) {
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

function UserBubble({ ctx, agent, id, item, busy }: { ctx: PluginContext; agent: Agent; id: string; item: UserItem; busy: boolean }) {
  const t = useT(ctx)
  // Откат — только у принятого сообщения и не во время хода (Hermes не откатит идущий ход).
  const canRewind = !busy && !item.queued && !item.failed
  return (
    <div data-hermes-item="user" data-queued={item.queued || undefined} className="group/msg flex flex-col items-end gap-1">
      <div
        className="max-w-[85%] rounded-lg bg-muted px-3 py-2"
        onContextMenu={(e) => {
          e.preventDefault()
          ctx.ui.contextMenu(e, [
            { label: t("copy"), icon: CopyIcon, onSelect: () => void copyText(ctx, item.text) },
            { type: "separator" },
            { label: t("msg.rewind"), icon: RotateCcwIcon, disabled: !canRewind, onSelect: () => void agent.rewindTo(id, item.id, "rerun") },
            { label: t("msg.rewindEdit"), icon: PencilLineIcon, disabled: !canRewind, onSelect: () => void agent.rewindTo(id, item.id, "edit") },
          ])
        }}
      >
        {item.text && <Plain>{item.text}</Plain>}
        {item.images && (
          <div className={cn("flex flex-wrap gap-1.5", item.text && "mt-1.5")} data-testid="hermes-user-images">
            {item.images.map((src, i) => (
              <MessageImage key={`${i}-${src.slice(0, 80)}`} ctx={ctx} src={src} scope={agent.scope} />
            ))}
          </div>
        )}
        {item.attachments && (
          <div className="mt-1 flex flex-wrap gap-1 text-xs text-muted-foreground" data-testid="hermes-user-attachments">
            {item.attachments.map((name, i) => (
              <span key={`${name}-${i}`} className="flex items-center gap-1 rounded border px-1.5 py-0.5">
                <FileIcon className="size-3" />
                {name}
              </span>
            ))}
          </div>
        )}
      </div>
      {item.queued && (
        <div className="flex items-center gap-1 text-xs text-muted-foreground">
          <span>{t("queued")}</span>
          {item.admissionId && (
            <button
              type="button"
              className="rounded p-0.5 hover:bg-muted hover:text-foreground"
              title={t("queuedCancel")}
              aria-label={t("queuedCancel")}
              onClick={() => void agent.cancelQueued(id, item.admissionId!)}
            >
              <XIcon className="size-3" />
            </button>
          )}
        </div>
      )}
      {item.failed && <div className="text-xs text-destructive">{t("sendFailed", { reason: item.failed })}</div>}
      {!item.queued && !item.failed && (
        <MessageActions>
          <ActionButton label={t("msg.rewind")} action="rewind" disabled={!canRewind} onClick={() => void agent.rewindTo(id, item.id, "rerun")}>
            <RotateCcwIcon className="size-3.5" />
          </ActionButton>
          <ActionButton label={t("msg.copy")} action="copy" onClick={() => void copyText(ctx, item.text)}>
            <CopyIcon className="size-3.5" />
          </ActionButton>
        </MessageActions>
      )}
    </div>
  )
}

/** Кнопки сообщения: видны при наведении и фокусе, место занимают всегда (история не прыгает). */
function MessageActions({ children }: { children: React.ReactNode }) {
  return (
    <div data-hermes-actions className="flex items-center gap-0.5 text-muted-foreground opacity-0 transition-opacity group-hover/msg:opacity-100 focus-within:opacity-100">
      {children}
    </div>
  )
}

function ActionButton({ label, action, disabled, onClick, children }: { label: string; action: string; disabled?: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      type="button"
      className="inline-flex size-6 items-center justify-center rounded hover:bg-muted hover:text-foreground disabled:pointer-events-none disabled:opacity-40"
      title={label}
      aria-label={label}
      data-hermes-action={action}
      disabled={disabled}
      onClick={onClick}
    >
      {children}
    </button>
  )
}

function AssistantBlock({
  ctx,
  agent,
  id,
  item,
  answer,
  busy,
  onSend,
}: {
  ctx: PluginContext
  agent: Agent
  id: string
  item: AssistantItem
  /** Последний ответ хода: у него кнопки ветки и повтора. */
  answer: boolean
  busy: boolean
  onSend: (prompt: string) => void
}) {
  const t = useT(ctx)
  const [showReasoning] = useSetting(ctx, "showReasoning", false)
  // Пока ответ идёт, директива может прийти не целиком — превью только у готового текста.
  const parts = useMemo(() => (item.streaming ? null : splitPreviews(item.text)), [item.streaming, item.text])
  const media = useMemo<MediaHost>(() => ({ scope: agent.scope, openFolder: agent.remote ? undefined : (p) => void agent.openFolder(p) }), [agent])
  return (
    <div
      data-hermes-item="assistant"
      data-hermes-item-id={item.id}
      data-streaming={item.streaming || undefined}
      className="group/msg flex min-w-0 flex-col gap-1"
      onContextMenu={(e) => {
        if (window.getSelection()?.toString()) return
        e.preventDefault()
        ctx.ui.contextMenu(e, [
          { label: t("copyMarkdown"), icon: CopyIcon, onSelect: () => void copyText(ctx, item.text) },
          ...(answer
            ? [
                { type: "separator" as const },
                { label: t("msg.branch"), icon: GitForkIcon, disabled: busy, onSelect: () => void agent.branchFrom(id, item.id) },
                { label: t("msg.retry"), icon: RefreshCwIcon, disabled: busy, onSelect: () => void agent.rewindTo(id, item.id, "rerun") },
              ]
            : []),
        ])
      }}
    >
      {showReasoning && item.reasoning && (
        <details className="group/r text-xs text-muted-foreground">
          <summary className="flex cursor-pointer list-none items-center gap-1 select-none">
            <ChevronRightIcon className="size-3.5 transition-transform group-open/r:rotate-90" />
            {t("reasoning")}
          </summary>
          <div className="mt-1 border-l-2 pl-3 whitespace-pre-wrap">{item.reasoning}</div>
        </details>
      )}
      {item.text &&
        (parts && parts.some((p) => p.kind !== "markdown") ? (
          parts.map((p, i) =>
            p.kind === "markdown" ? (
              <Markdown key={i} ctx={ctx} text={p.text} media={media} />
            ) : p.kind === "media" ? (
              <MediaCard key={`${i}-${p.path}`} ctx={ctx} host={media} path={p.path} onSend={onSend} />
            ) : (
              <PreviewFrame key={`${i}-${p.file}`} ctx={ctx} scope={agent.scope} file={p.file} height={p.height} onSend={onSend} />
            ),
          )
        ) : (
          <Markdown ctx={ctx} text={item.text} media={item.streaming ? undefined : media} />
        ))}
      {item.outcome && (
        <div className="text-xs text-muted-foreground">
          {t(`outcome.${item.outcome}`, { defaultValue: t("outcome.other", { outcome: item.outcome }) })}
          {item.error ? ` — ${item.error}` : ""}
        </div>
      )}
      {answer && (
        <MessageActions>
          <ActionButton label={t("msg.copy")} action="copy" onClick={() => void copyText(ctx, item.text)}>
            <CopyIcon className="size-3.5" />
          </ActionButton>
          <ActionButton label={t("msg.branch")} action="branch" disabled={busy} onClick={() => void agent.branchFrom(id, item.id)}>
            <GitForkIcon className="size-3.5" />
          </ActionButton>
          <ActionButton label={t("msg.retry")} action="retry" disabled={busy} onClick={() => void agent.rewindTo(id, item.id, "rerun")}>
            <RefreshCwIcon className="size-3.5" />
          </ActionButton>
        </MessageActions>
      )}
    </div>
  )
}

function ToolCard({ ctx, item }: { ctx: PluginContext; item: ToolItem }) {
  const t = useT(ctx)
  const [open, setOpen] = useState(false)
  const args = item.args == null ? "" : typeof item.args === "string" ? item.args : JSON.stringify(item.args, null, 2)
  return (
    <div data-hermes-item="tool" data-state={item.state} data-tool={item.name} className="min-w-0 rounded-md border text-xs">
      <button type="button" className="flex w-full min-w-0 items-center gap-1.5 px-2 py-1.5 text-left hover:bg-muted/60" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
        <ChevronRightIcon className={cn("size-3.5 shrink-0 text-muted-foreground transition-transform", open && "rotate-90")} />
        {item.state === "running" ? (
          <LoaderCircleIcon className="size-3.5 shrink-0 animate-spin text-muted-foreground" />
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

const APPROVAL_ORDER = ["once", "session", "always", "deny"]

const letter = (i: number) => String.fromCharCode(65 + i)

function QuestionCard({ ctx, q, onAnswer, onClarify }: { ctx: PluginContext; q: Question; onAnswer: (value: string) => void; onClarify: (answers: Record<string, string | null> | null) => void }) {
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
 * Вопросы агента (clarify) — все вопросы пакета сразу, как в Hermes desktop: варианты с буквами,
 * строка «Другое» для своего ответа, один или несколько вариантов; ответ уходит одной кнопкой.
 */
function ClarifyCard({ ctx, q, sent, onDone }: { ctx: PluginContext; q: Question; sent: boolean; onDone: (answers: Record<string, string | null> | null) => void }) {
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
