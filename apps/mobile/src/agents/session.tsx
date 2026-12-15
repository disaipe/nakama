// Экран сессии телефона (docs/plans/agent-companion.md, этап 3): лента ПК на общих компонентах
// `packages/agent-chat` (лента, Markdown, карточки инструментов, «Ход работы», уведомления,
// вопросы), состояние своих команд под сообщениями, разрешения и формы агента, поле ввода и «Стоп».
// Всё действие: команды в канал (link.ts); агентов телефон не знает.
import { useRef, useState } from "react"
import { useSetting, useT, type PluginContext } from "@nakama/plugin-api"
import { Brain, ChevronRight, LoaderCircle, ShieldQuestion, TextCursorInput } from "lucide-react"
import { ChatFeed, type ChatFeedHandle } from "@nakama/agent-chat/chat-feed.tsx"
import { visibleItems, turnWork, type AssistantItem, type Item, type ToolItem, type UserItem } from "@nakama/agent-chat/chat-model.ts"
import { MachineRunView, MessageTime, Notice, OutcomeMark, QuestionCard, StepsRunView, ToolCard } from "@nakama/agent-chat/chat-parts.tsx"
import { foldSteps, isSteps, type StepsRun } from "@nakama/agent-chat/chat-rows.ts"
import { groupRuns, isRun } from "@nakama/agent-chat/machine.ts"
import { Markdown } from "@nakama/agent-chat/markdown.tsx"
import { placeSent, settled, type Answer, type HostFile, type MirrorForm, type MirrorPermission, type SentCommand } from "@nakama/agent-chat/companion-model.ts"
import { errText } from "../api"
import { t } from "../i18n"
import { outline, primary } from "../ui"
import { readFiles, useAttachments } from "./attach"
import { AttachButton, AttachList, AttachedNames } from "./attach-bar"
import { bad, stateText } from "./command-text"
import { ComposerCard, SendButton, StopButton, composerText } from "./composer"
import { ExpandButton, FullEditor } from "./expand"
import { isTall, useAutoGrow } from "./grow"
import { MediaImages } from "./media"
import { usePathLinks } from "./path-links"
import type { MediaHost } from "@nakama/agent-chat/media-card.tsx"
import type { LinkState, PhoneLink } from "./link"

function CommandMark({ c, label }: { c: SentCommand; label?: (state: string) => string }) {
  return (
    <span className={`text-[10px] leading-none ${bad(c) ? "text-destructive" : "text-muted-foreground"}`} data-command={c.id} data-command-state={c.state} data-command-reason={c.reason}>
      {label ? label(stateText(c)) : stateText(c)}
    </span>
  )
}

/** Картинки ленты: связь, сессия и ПК в сети (оригинал по запросу). */
type MediaScope = { link: PhoneLink; session: string; online: boolean; paths?: MediaHost }

/** Строка сессии в списке (папка сессии, пока нет `head.json`). */
const entry0 = (state: LinkState, key: string) => state.index?.sessions.find((s) => s.key === key)

/** Картинки элемента ленты (копии и заглушки недошедших). */
function ItemMedia({ ctx, scope, item }: { ctx: PluginContext; scope?: MediaScope; item: (UserItem | AssistantItem) & { imagesFailed?: string[]; imagesOmitted?: number } }) {
  if (!scope) return null
  return <MediaImages ctx={ctx} link={scope.link} session={scope.session} online={scope.online} images={item.images} failed={item.imagesFailed} omitted={item.imagesOmitted} />
}

function UserBubble({ ctx, item, text, command, scope }: { ctx: PluginContext; item?: UserItem; text: string; command?: SentCommand; scope?: MediaScope }) {
  // Файлы сообщения: из ленты хоста, до неё (пузырь отправленной команды) из самой команды.
  const files = item ? item.attachments : command?.attachments
  return (
    <div className="flex flex-col items-end gap-1" data-phone-item="user" data-item={item?.id}>
      <div className="flex max-w-[85%] flex-col gap-2 rounded-lg bg-muted px-3 py-2">
        {text && <div className="text-sm break-words whitespace-pre-wrap">{text}</div>}
        <AttachedNames names={files} />
        {item && <ItemMedia ctx={ctx} scope={scope} item={item} />}
      </div>
      <div className="flex items-center gap-1">
        {item && <MessageTime ctx={ctx} time={item.time} />}
        {item && command && <span className="text-[10px] leading-none text-muted-foreground">·</span>}
        {command && <CommandMark c={command} />}
      </div>
    </div>
  )
}

/** Рассуждения модели над ответом, свёрнутые (видны, когда в «⋯» включены «Рассуждения»). */
function Reasoning({ text }: { text: string }) {
  const [open, setOpen] = useState(false)
  return (
    <div className="rounded-md border text-xs" data-phone-reasoning="">
      <button type="button" className="flex w-full items-center gap-1.5 px-2 py-1.5 text-left text-muted-foreground" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
        <ChevronRight className={`size-3.5 shrink-0 transition-transform ${open ? "rotate-90" : ""}`} />
        <Brain className="size-3.5 shrink-0" />
        {t("agents.reasoning")}
      </button>
      {open && <div className="border-t px-2 py-1.5 break-words whitespace-pre-wrap text-muted-foreground">{text}</div>}
    </div>
  )
}

function AssistantBlock({ ctx, item, scope, reasoning }: { ctx: PluginContext; item: AssistantItem & { imagesFailed?: string[]; imagesOmitted?: number }; scope?: MediaScope; reasoning: boolean }) {
  const thought = reasoning && item.reasoning?.trim() ? item.reasoning : null
  if (!item.text && !thought && !item.outcome && !item.images?.length && !item.imagesFailed?.length && !item.imagesOmitted) return null
  return (
    <div className="flex min-w-0 flex-col gap-1.5" data-phone-item="assistant" data-item={item.id}>
      {thought && <Reasoning text={thought} />}
      {item.text && (
        <div className="prose prose-sm max-w-none min-w-0 dark:prose-invert">
          <Markdown ctx={ctx} text={item.text} media={scope?.paths} />
        </div>
      )}
      <ItemMedia ctx={ctx} scope={scope} item={item} />
      <div className="flex items-center gap-2">
        {item.outcome && <OutcomeMark ctx={ctx} outcome={item.outcome} error={item.error} />}
        {!item.streaming && <MessageTime ctx={ctx} time={item.time} />}
      </div>
    </div>
  )
}

/** Последний ответ телефона на запрос агента `request` в этой сессии. */
function answerOf(sent: readonly SentCommand[], session: string, request: string): SentCommand | undefined {
  return [...sent].reverse().find((c) => c.kind === "respond" && c.session === session && c.request === request)
}

function AnswerState({ c }: { c: SentCommand | undefined }) {
  if (!c) return null
  if (!settled(c.state)) return <p className="text-xs text-muted-foreground">{t("agents.answerSent")}</p>
  return bad(c) ? <p className="text-xs text-destructive" data-answer-state={c.state}>{stateText(c)}</p> : null
}

function PermissionCard({ p, canAnswer, pending, onAnswer }: { p: MirrorPermission; canAnswer: boolean; pending: SentCommand | undefined; onAnswer: (optionId: string | null) => void }) {
  const busy = !!pending && !settled(pending.state)
  return (
    <div data-testid="phone-permission" data-request={p.requestId} className="flex flex-col gap-2 rounded-lg border border-warning/50 bg-warning/10 px-3 py-2 text-sm">
      <div className="flex items-center gap-2 font-medium">
        <ShieldQuestion className="size-4 shrink-0" />
        {t("agents.permission")}
      </div>
      {p.title && <pre className="max-h-40 overflow-auto rounded bg-background/60 px-2 py-1.5 font-mono text-xs whitespace-pre-wrap wrap-anywhere">{p.title}</pre>}
      {canAnswer ? (
        <div className="flex flex-wrap gap-2">
          {p.options.map((o, i) => (
            <button key={o.optionId} className={i === 0 && !o.kind.startsWith("reject") ? primary : outline} disabled={busy} data-option={o.optionId} onClick={() => onAnswer(o.optionId)}>
              {o.name}
            </button>
          ))}
        </div>
      ) : (
        <p className="text-xs text-muted-foreground">{t("agents.answerOnPc")}</p>
      )}
      <AnswerState c={pending} />
    </div>
  )
}

function FormCard({ form, canAnswer, pending, onAnswer }: { form: MirrorForm; canAnswer: boolean; pending: SentCommand | undefined; onAnswer: (a: Record<string, string | boolean> | "decline") => void }) {
  const [values, setValues] = useState<Record<string, string | boolean>>(() =>
    Object.fromEntries(form.fields.map((f) => [f.name, f.kind === "boolean" ? f.default === true : f.default == null ? "" : String(f.default)])),
  )
  const busy = !!pending && !settled(pending.state)
  const set = (name: string, v: string | boolean) => setValues((x) => ({ ...x, [name]: v }))
  return (
    <div data-testid="phone-form" data-request={form.requestId} className="flex flex-col gap-2 rounded-lg border border-warning/50 bg-warning/10 px-3 py-2 text-sm">
      <div className="flex items-center gap-2 font-medium">
        <TextCursorInput className="size-4 shrink-0" />
        {form.message || t("agents.form")}
      </div>
      {canAnswer ? (
        <>
          {form.fields.map((f) => (
            <label key={f.name} className={`flex gap-1.5 ${f.kind === "boolean" ? "items-center" : "flex-col"}`}>
              {f.kind === "boolean" && <input type="checkbox" data-field={f.name} checked={values[f.name] === true} onChange={(e) => set(f.name, e.target.checked)} />}
              {!(form.fields.length === 1 && f.title === form.message && f.kind !== "boolean") && <span className="font-medium">{f.title}</span>}
              {f.kind === "enum" ? (
                <select data-field={f.name} className="h-9 rounded-md border bg-background px-2" value={String(values[f.name] ?? "")} onChange={(e) => set(f.name, e.target.value)}>
                  {!f.required && <option value="" />}
                  {f.options.map((o) => (
                    <option key={o.value} value={o.value}>
                      {o.label}
                    </option>
                  ))}
                </select>
              ) : f.kind !== "boolean" ? (
                <input data-field={f.name} className="rounded-md border bg-background px-2 py-1.5" value={String(values[f.name] ?? "")} onChange={(e) => set(f.name, e.target.value)} />
              ) : null}
            </label>
          ))}
          <div className="flex flex-wrap gap-2">
            <button className={primary} disabled={busy} data-testid="phone-form-submit" onClick={() => onAnswer(values)}>
              {t("agents.formSubmit")}
            </button>
            <button className={outline} disabled={busy} data-testid="phone-form-decline" onClick={() => onAnswer("decline")}>
              {t("agents.formDecline")}
            </button>
          </div>
        </>
      ) : (
        <p className="text-xs text-muted-foreground">{t("agents.answerOnPc")}</p>
      )}
      <AnswerState c={pending} />
    </div>
  )
}

/** «обновлено N с назад» по времени снимка ПК. */
function agoText(ms: number) {
  const s = Math.max(0, Math.round(ms / 1000))
  return s < 60 ? t("agents.secondsAgo", { n: s }) : t("agents.minutesAgo", { n: Math.round(s / 60) })
}

export function SessionView({ ctx, link, state, host, online, now }: { ctx: PluginContext; link: PhoneLink; state: LinkState; host: HostFile | null; online: boolean; now: number }) {
  const tc = useT(ctx)
  // Вид ленты: те же настройки, что у ПК (`showTools`, `showReasoning`), свои на телефоне (меню «⋯»).
  const [tools] = useSetting(ctx, "showTools", true)
  const [reasoning] = useSetting(ctx, "showReasoning", false)
  const attach = useAttachments(ctx)
  const [sending, setSending] = useState(false)
  const [draft, setDraft] = useState("")
  const feed = useRef<ChatFeedHandle>(null)
  const input = useRef<HTMLTextAreaElement>(null)
  useAutoGrow(input, draft)
  const [full, setFull] = useState(false)
  const open = state.open!
  const key = open.key
  const head = open.head
  const paths = usePathLinks({ ctx, link, session: key, cwd: head?.cwd ?? entry0(state, key)?.cwd ?? null, online })
  const scope: MediaScope = { link, session: key, online, paths: paths.host }
  const entry = state.index?.sessions.find((s) => s.key === key)
  const sent = state.sent.filter((c) => c.session === key)
  const items = open.items
  const rows = foldSteps(
    groupRuns(visibleItems(items, { tools, reasoning }), (it) => (it.kind === "machine" ? it : null)),
    turnWork(items),
  )
  const { under, loose } = placeSent(items, sent)
  const running = !!head?.running || !!entry?.running
  const canAnswer = online && host?.respond !== false
  const fail = (e: unknown) => ctx.ui.toast(errText(e), { kind: "error" })
  const respond = (answer: Answer) => void link.send({ kind: "respond", session: key, answer }).catch(fail)
  const lastStop = [...sent].reverse().find((c) => c.kind === "cancel")
  const lastOpen = [...sent].reverse().find((c) => c.kind === "open")

  const canSend = online && !sending && (!!draft.trim() || attach.files.length > 0)
  const submit = async () => {
    const text = draft.trim()
    if (!canSend) return
    // Своё сообщение: лента едет вниз к нему, даже если её перед этим прокрутили вверх (как на ПК).
    feed.current?.stickToBottom()
    setSending(true)
    try {
      const files = await readFiles(attach.files)
      setDraft("")
      await link.send({ kind: "prompt", session: key, text, ...(files.length ? { files } : {}) })
      attach.clear()
    } catch (e) {
      setDraft(text)
      fail(e)
    } finally {
      setSending(false)
    }
  }

  if (!head && !open.loading) {
    // Сессию только что создал ПК по команде телефона: лента придёт со следующим снимком.
    const made = sent.find((c) => c.kind === "new" && !settled(c.state))
    if (made) {
      return (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 p-6 text-center" data-testid="phone-creating" data-session={key}>
          <LoaderCircle className="size-5 animate-spin text-muted-foreground" />
          <p className="text-sm text-muted-foreground">{t("agents.creating")}</p>
          <UserBubble ctx={ctx} text={made.text ?? ""} command={made} />
        </div>
      )
    }
    return (
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 p-6 text-center" data-testid="phone-not-mirrored" data-session={key}>
        <p className="text-sm text-muted-foreground">{t("agents.notMirrored")}</p>
        <button className={primary} disabled={!online || (!!lastOpen && !settled(lastOpen.state))} data-testid="phone-load-feed" onClick={() => void link.send({ kind: "open", session: key }).catch(fail)}>
          {lastOpen && !settled(lastOpen.state) && <LoaderCircle className="size-4 animate-spin" />}
          {t("agents.loadFeed")}
        </button>
        {lastOpen && (
          <p className="text-xs text-muted-foreground" data-testid="phone-open-state">
            {t("agents.cmd.open", { state: stateText(lastOpen) })}
          </p>
        )}
      </div>
    )
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="phone-chat" data-session={key} data-running={running || undefined} data-live={open.live || undefined}>
      <ChatFeed
        ref={feed}
        ctx={ctx}
        rows={rows}
        itemCount={items.length}
        renderRow={(row) =>
          isSteps(row) ? (
            <StepsRunView ctx={ctx} run={row as StepsRun<AssistantItem | ToolItem>} />
          ) : isRun(row) ? (
            <MachineRunView ctx={ctx} run={row} />
          ) : (
            <RowView ctx={ctx} item={row as Item} command={under.get((row as Item).id)} scope={scope} reasoning={reasoning} />
          )
        }
        hasOlder={false}
        loadingOlder={false}
        onLoadOlder={() => {}}
        loading={open.loading}
        error={head?.error ?? null}
        onRetry={() => void link.syncNow().catch(fail)}
        footer={
          <>
            {loose.map((c) => (
              <UserBubble key={c.id} ctx={ctx} text={c.text ?? ""} command={c} />
            ))}
            {!!head?.queued && <p className="text-xs text-muted-foreground">{t("agents.queued", { n: head.queued })}</p>}
            {head?.permissions.map((p) => (
              <PermissionCard
                key={p.requestId}
                p={p}
                canAnswer={canAnswer}
                pending={answerOf(sent, key, p.requestId)}
                onAnswer={(optionId) => respond({ kind: "permission", requestId: p.requestId, optionId })}
              />
            ))}
            {head?.forms.map((f) => (
              <FormCard key={f.requestId} form={f} canAnswer={canAnswer} pending={answerOf(sent, key, f.requestId)} onAnswer={(answer) => respond({ kind: "form", requestId: f.requestId, answer })} />
            ))}
            {head?.questions.map((q) =>
              canAnswer ? (
                <div key={q.key} data-testid="phone-question" data-request={q.key}>
                  <QuestionCard
                    ctx={ctx}
                    q={q}
                    onAnswer={(choice) => respond({ kind: "question", key: q.key, answer: { choice } })}
                    onClarify={(answers) => respond({ kind: "question", key: q.key, answer: { answers } })}
                  />
                  <AnswerState c={answerOf(sent, key, q.key)} />
                </div>
              ) : (
                <div key={q.key} className="rounded-lg border border-warning/50 bg-warning/10 px-3 py-2 text-sm" data-testid="phone-question" data-request={q.key}>
                  <div className="font-medium">{q.command || q.questions[0]?.question || q.description}</div>
                  <p className="text-xs text-muted-foreground">{t("agents.answerOnPc")}</p>
                </div>
              ),
            )}
          </>
        }
        wide
        style={{ border: "none", borderRadius: 0 }}
        testPrefix="phone"
      />
      {running && (
        <div className="flex items-center gap-2 px-3 pb-1 text-xs text-muted-foreground" data-testid="phone-runline">
          <LoaderCircle className="size-3.5 animate-spin" />
          <span className="min-w-0 flex-1 truncate">{t("agents.runningLine", { ago: agoText(now - (Math.max(state.index?.updated ?? 0, state.liveAt ?? 0) || now)) })}</span>
        </div>
      )}
      {lastStop && !(lastStop.state === "done" && !running) && (
        <div className="px-3 pb-1 text-xs" data-testid="phone-stop-state">
          <CommandMark c={lastStop} label={(state) => t("agents.cmd.stop", { state })} />
        </div>
      )}
      <ComposerCard
        testid="phone-composer"
        top={<AttachList files={attach.files} onRemove={attach.remove} testid="phone-attachments" />}
        right={
          <>
            <AttachButton disabled={!online || sending} onPick={attach.add} testid="phone-attach" />
            {running && !draft.trim() && !attach.files.length ? (
              <StopButton disabled={!online || (!!lastStop && !settled(lastStop.state))} testid="phone-stop" onClick={() => void link.send({ kind: "cancel", session: key }).catch(fail)} />
            ) : (
              <SendButton disabled={!canSend} busy={sending} testid="phone-send" onClick={() => void submit()} />
            )}
          </>
        }
      >
        <textarea
          ref={input}
          className={`${composerText} ${isTall(draft) ? "pr-9" : ""}`}
          rows={1}
          value={draft}
          disabled={!online}
          placeholder={online ? t("agents.message") : t("agents.messageOffline")}
          aria-label={tc("composer.placeholder")}
          data-testid="phone-input"
          onChange={(e) => setDraft(e.target.value)}
        />
        {online && isTall(draft) && <ExpandButton testid="phone-expand" onClick={() => setFull(true)} />}
      </ComposerCard>
      {paths.layer}
      {full && (
        <FullEditor
          value={draft}
          onChange={setDraft}
          onClose={() => setFull(false)}
          onSend={() => void submit()}
          canSend={canSend}
          placeholder={t("agents.message")}
          testid="phone-full"
        />
      )}
    </div>
  )
}

function RowView({ ctx, item, command, scope, reasoning }: { ctx: PluginContext; item: Item; command?: SentCommand; scope: MediaScope; reasoning: boolean }) {
  switch (item.kind) {
    case "user":
      return <UserBubble ctx={ctx} item={item} text={item.text} command={command} scope={scope} />
    case "assistant":
      return <AssistantBlock ctx={ctx} item={item} scope={scope} reasoning={reasoning} />
    case "tool":
      return <ToolCard ctx={ctx} item={item} />
    case "notice":
      return <Notice ctx={ctx} item={item} />
    default:
      return null
  }
}


