import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ClipboardEvent, type KeyboardEvent } from "react"
import { useSetting, useT, type PluginContext } from "@nakama/plugin-api"
import { Spinner } from "@nakama/plugin-api/ui"
import { cn } from "cn"
import { ArrowUpIcon, BrainIcon, CheckIcon, ChevronDownIcon, ChevronRightIcon, FolderOpenIcon, ImageIcon, LogInIcon, PlayIcon, ShieldQuestionIcon, SquareIcon, TerminalIcon, TextCursorInputIcon, TriangleAlertIcon, XIcon } from "lucide-react"

import type { AcpChat, AcpConfigOption } from "@nakama/agent-chat/acp-chat.ts"
import { visibleItems, type AssistantItem, type Item, type UserItem } from "@nakama/agent-chat/chat-model.ts"
import { ContextMeter, MessageTime, Notice, ToolCard, ViewToggles } from "@nakama/agent-chat/chat-parts.tsx"
import { KeptOpen, useKeptOpen } from "@nakama/agent-chat/kept-open.ts"
import { Markdown } from "@nakama/agent-chat/markdown.tsx"
import { MessageImage } from "@nakama/agent-chat/message-image.tsx"
import { Button } from "@nakama/agent-chat/ui/button.tsx"
import { Input } from "@nakama/agent-chat/ui/input.tsx"
import { Textarea } from "@/components/ui/textarea"
import { AGENTS_PAGE, NEW_RESOURCE, type AgentsStore, type Chat, type Form, type Permission } from "./store.ts"

const useStore = (store: AgentsStore) => useSyncExternalStore(store.subscribe, () => store.revision)

/** Состояние агента над чатом: не запущен, запускается, упал, нужен вход. */
export function AgentBanner({ ctx, store }: { ctx: PluginContext; store: AgentsStore }) {
  const t = useT(ctx)
  useStore(store)
  const s = store.status
  const configured = !!store.active
  const settings = (
    <Button size="sm" variant="outline" data-testid="agents-open-page" onClick={() => ctx.pages.open(AGENTS_PAGE)}>
      {t("connect.openAgents")}
    </Button>
  )
  if (store.needsLogin) {
    return (
      <div data-testid="agents-banner" data-kind="login" className="flex flex-col gap-2 rounded-lg border border-warning/50 bg-warning/10 px-3 py-2 text-sm">
        <div className="flex items-center gap-2 font-medium">
          <LogInIcon className="size-4 shrink-0 text-warning" />
          {t("login.needed")}
        </div>
        <p className="text-xs text-muted-foreground">{t("login.hint")}</p>
        <div className="flex flex-wrap gap-2">
          {store.loginCommand && (
            <Button size="sm" data-testid="agents-login" onClick={() => void store.login()}>
              <TerminalIcon />
              {t("login.terminal")}
            </Button>
          )}
          {settings}
          <Button size="sm" variant={store.loginCommand ? "outline" : "default"} data-testid="agents-restart" onClick={() => void store.reconnect()}>
            {t("login.restart")}
          </Button>
        </div>
      </div>
    )
  }
  if (store.connecting || s?.state === "starting") {
    return (
      <div data-testid="agents-banner" data-kind="starting" className="flex items-center gap-2 px-1 text-sm text-muted-foreground">
        <Spinner className="size-4" />
        {t("connect.starting")}
      </div>
    )
  }
  if (store.connected) return null
  if (!store.agentsLoaded) return null
  const reason = store.connectError
    ? t("connect.failed", { reason: store.connectError })
    : s?.state === "failed"
      ? t("connect.stopped", { reason: s.reason ?? "" })
      : configured
        ? t("connect.closed")
        : t("connect.noAgent")
  return (
    <div
      data-testid="agents-banner"
      data-kind={store.connectError || s?.state === "failed" ? "error" : "idle"}
      className={cn(
        "flex flex-col gap-2 rounded-lg border px-3 py-2 text-sm",
        store.connectError || s?.state === "failed" ? "border-destructive/40 text-destructive" : "text-muted-foreground",
      )}
    >
      <p className="break-words whitespace-pre-wrap">{reason}</p>
      <div className="flex flex-wrap gap-2">
        {configured && (
          <Button size="sm" onClick={() => void store.connect()} data-testid="agents-connect">
            <PlayIcon />
            {t("connect.button")}
          </Button>
        )}
        {settings}
      </div>
    </div>
  )
}

/** Новая сессия: папка проекта (путь или системный диалог). */
export function NewSession({ ctx, store }: { ctx: PluginContext; store: AgentsStore }) {
  const t = useT(ctx)
  useStore(store)
  const [cwd, setCwd] = useState(() => ctx.settings.get("lastCwd", ""))
  const [busy, setBusy] = useState(false)
  const start = async () => {
    const path = cwd.trim()
    if (!path.startsWith("/")) {
      ctx.ui.toast(t("new.noFolder"), { kind: "error" })
      return
    }
    setBusy(true)
    const sid = await store.newSession(path)
    setBusy(false)
    if (!sid) return
    ctx.settings.set("lastCwd", path)
    ctx.tabs.close(CHAT_PAGE_ID, NEW_RESOURCE)
    store.openTab(sid)
  }
  const browse = async () => {
    const picked = await ctx.agents.pickFolder({ title: t("new.pickTitle") })
    if (picked) setCwd(picked)
  }
  return (
    <div className="flex flex-col gap-3 pt-6">
      <h2 className="text-lg font-semibold">{store.name ? t("new.heading", { name: store.name }) : t("new.title")}</h2>
      <label className="flex flex-col gap-1.5 text-sm">
        <span className="font-medium">{t("new.folder")}</span>
        <div className="flex gap-2">
          <Input
            value={cwd}
            data-testid="agents-new-cwd"
            placeholder="/home/…/project"
            onChange={(e) => setCwd(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && void start()}
          />
          <Button variant="outline" onClick={() => void browse()}>
            <FolderOpenIcon />
            {t("new.browse")}
          </Button>
        </div>
        <span className="text-xs text-muted-foreground">{t("new.folderHint")}</span>
      </label>
      <div>
        <Button data-testid="agents-new-start" disabled={busy || !store.connected || store.needsLogin} onClick={() => void start()}>
          {busy && <Spinner className="size-4" />}
          {t("new.start")}
        </Button>
      </div>
    </div>
  )
}

const CHAT_PAGE_ID = "chat"

/** Настройка сессии агента кнопкой: выбор из списка ядра (поиск). */
function ConfigButton({ ctx, option, icon, onPick }: { ctx: PluginContext; option: AcpConfigOption; icon?: React.ReactNode; onPick: (value: string) => void }) {
  const t = useT(ctx)
  const current = option.options.find((o) => o.value === option.currentValue)
  const pick = async () => {
    const r = await ctx.ui.quickPick({
      placeholder: t("config.choose", { name: option.name }),
      items: option.options.map((o) => ({ id: o.value, label: o.name, description: o.description ?? undefined, icon: o.value === option.currentValue ? CheckIcon : undefined })),
    })
    if (r && r.id !== option.currentValue) onPick(r.id)
  }
  return (
    <button
      type="button"
      data-config={option.id}
      title={option.description ?? option.name}
      className="flex min-w-0 items-center gap-1 rounded px-1 hover:bg-muted hover:text-foreground"
      onClick={() => void pick()}
    >
      {icon}
      <span className="truncate">{current?.name ?? option.currentValue}</span>
      <ChevronDownIcon className="size-3 shrink-0" />
    </button>
  )
}

/** Строка над лентой: настройки сессии, вид, заполнение контекста. */
function ChatHeader({ ctx, store, sid, state }: { ctx: PluginContext; store: AgentsStore; sid: string; state: AcpChat }) {
  return (
    <div className="flex min-w-0 shrink-0 items-center gap-2 text-xs text-muted-foreground" data-testid="agents-header">
      <div className="flex min-w-0 flex-1 items-center gap-1">
        {state.configOptions.map((o) => (
          <ConfigButton
            key={o.id}
            ctx={ctx}
            option={o}
            icon={o.category === "thought_level" ? <BrainIcon className="size-3.5 shrink-0" /> : undefined}
            onPick={(v) => void store.setConfig(sid, o.id, v)}
          />
        ))}
      </div>
      <ViewToggles ctx={ctx} />
      {state.usage && <ContextMeter ctx={ctx} used={state.usage.contextTokens} limit={state.usage.contextLength} compressions={0} />}
    </div>
  )
}

/** Картинки ответа или результата инструмента (`data:` из блоков `image`): щелчок: во весь экран. */
function Images({ ctx, store, images }: { ctx: PluginContext; store: AgentsStore; images: string[] }) {
  return (
    <div className="flex flex-wrap gap-2" data-testid="agents-images">
      {images.map((src, i) => (
        <MessageImage key={i} ctx={ctx} src={src} files={store.files} />
      ))}
    </div>
  )
}

function UserBubble({ ctx, store, item }: { ctx: PluginContext; store: AgentsStore; item: UserItem }) {
  return (
    <div data-hermes-item="user" className="flex flex-col items-end gap-1">
      {item.images?.length ? (
        <div className="flex flex-wrap justify-end gap-2">
          {item.images.map((src, i) => (
            <MessageImage key={i} ctx={ctx} src={src} files={store.files} />
          ))}
        </div>
      ) : null}
      {item.text && <div className="max-w-[85%] rounded-lg bg-muted px-3 py-2 text-sm break-words whitespace-pre-wrap">{item.text}</div>}
      <MessageTime ctx={ctx} time={item.time} />
    </div>
  )
}

function Reasoning({ ctx, item, show }: { ctx: PluginContext; item: AssistantItem; show: boolean }) {
  const t = useT(ctx)
  const [open, toggle] = useKeptOpen(`reasoning:${item.id}`)
  if (!item.reasoning || !show) return null
  return (
    <div className="rounded-md border text-xs" data-reasoning>
      <button type="button" className="flex w-full items-center gap-1.5 px-2 py-1.5 text-left text-muted-foreground hover:bg-muted/60" onClick={toggle} aria-expanded={open}>
        <ChevronRightIcon className={cn("size-3.5 shrink-0 transition-transform", open && "rotate-90")} />
        <BrainIcon className="size-3.5 shrink-0" />
        {t("chat.reasoning")}
      </button>
      {open && <div className="border-t px-2 py-1.5 break-words whitespace-pre-wrap text-muted-foreground">{item.reasoning}</div>}
    </div>
  )
}

function AssistantBlock({ ctx, store, item, reasoning }: { ctx: PluginContext; store: AgentsStore; item: AssistantItem; reasoning: boolean }) {
  const t = useT(ctx)
  if (!item.text && !item.images?.length && !(item.reasoning && reasoning) && !item.outcome) return null
  return (
    <div data-hermes-item="assistant" data-streaming={item.streaming || undefined} className="flex min-w-0 flex-col gap-1.5">
      <Reasoning ctx={ctx} item={item} show={reasoning} />
      {item.text && (
        <div className="prose prose-sm min-w-0 max-w-none dark:prose-invert">
          <Markdown ctx={ctx} text={item.text} />
        </div>
      )}
      {!!item.images?.length && <Images ctx={ctx} store={store} images={item.images} />}
      <div className="flex items-center gap-2">
        {item.outcome === "cancelled" && <span className="text-xs text-muted-foreground">{t("chat.cancelled")}</span>}
        {item.outcome && item.outcome !== "cancelled" && <span className="text-xs text-muted-foreground">{item.outcome}</span>}
        {!item.streaming && <MessageTime ctx={ctx} time={item.time} />}
      </div>
    </div>
  )
}

function ItemView({ ctx, store, item, reasoning }: { ctx: PluginContext; store: AgentsStore; item: Item; reasoning: boolean }) {
  switch (item.kind) {
    case "user":
      return <UserBubble ctx={ctx} store={store} item={item} />
    case "assistant":
      return <AssistantBlock ctx={ctx} store={store} item={item} reasoning={reasoning} />
    case "tool":
      return (
        <div className="flex min-w-0 flex-col gap-1.5">
          <ToolCard ctx={ctx} item={item} />
          {!!item.images?.length && <Images ctx={ctx} store={store} images={item.images} />}
        </div>
      )
    case "notice":
      return <Notice ctx={ctx} item={item} />
    default:
      return null
  }
}

function PermissionCard({ ctx, store, sid, p }: { ctx: PluginContext; store: AgentsStore; sid: string; p: Permission }) {
  const t = useT(ctx)
  return (
    <div data-testid="agents-permission" className="flex flex-col gap-2 rounded-lg border border-warning/50 bg-warning/10 px-3 py-2 text-sm">
      <div className="flex items-center gap-2 font-medium">
        <ShieldQuestionIcon className="size-4 shrink-0" />
        {t("permission.title")}
      </div>
      {p.title && <pre className="max-h-48 overflow-auto rounded bg-background/60 px-2 py-1.5 font-mono text-xs whitespace-pre-wrap wrap-anywhere">{p.title}</pre>}
      <div className="flex flex-wrap gap-2">
        {p.options.map((o, i) => (
          <Button
            key={o.optionId}
            size="sm"
            variant={o.kind.startsWith("reject") ? "outline" : i === 0 ? "default" : "secondary"}
            data-option={o.optionId}
            onClick={() => void store.answerPermission(sid, p.requestId, o.optionId)}
          >
            {o.name}
          </Button>
        ))}
        <Button size="sm" variant="ghost" onClick={() => void store.answerPermission(sid, p.requestId, null)}>
          {t("permission.cancel")}
        </Button>
      </div>
    </div>
  )
}

/** Форма агента (расширение pi спрашивает текст и т. п.): поля по схеме, «Отправить» и «Отклонить». */
function FormCard({ ctx, store, sid, form }: { ctx: PluginContext; store: AgentsStore; sid: string; form: Form }) {
  const t = useT(ctx)
  const [values, setValues] = useState<Record<string, string | boolean>>(() =>
    Object.fromEntries(form.fields.map((f) => [f.name, f.kind === "boolean" ? f.default === true : f.default == null ? "" : String(f.default)])),
  )
  const set = (name: string, v: string | boolean) => setValues((x) => ({ ...x, [name]: v }))
  const submit = () => void store.answerForm(sid, form.requestId, values)
  return (
    <form
      data-testid="agents-form"
      className="flex flex-col gap-2 rounded-lg border border-warning/50 bg-warning/10 px-3 py-2 text-sm"
      onSubmit={(e) => {
        e.preventDefault()
        submit()
      }}
    >
      <div className="flex items-center gap-2 font-medium">
        <TextCursorInputIcon className="size-4 shrink-0" />
        {form.message || t("form.title")}
      </div>
      {form.fields.map((f, i) => (
        <label key={f.name} className={cn("flex gap-1.5", f.kind === "boolean" ? "items-center" : "flex-col")}>
          {f.kind === "boolean" ? (
            <input type="checkbox" data-field={f.name} checked={values[f.name] === true} onChange={(e) => set(f.name, e.target.checked)} />
          ) : null}
          {/* Одно поле с тем же текстом, что вопрос (так pi-acp переводит ctx.ui.input): без повтора. */}
          {!(form.fields.length === 1 && f.title === form.message && f.kind !== "boolean") && (
            <span className="font-medium">
              {f.title}
              {f.required && f.kind !== "boolean" ? " *" : ""}
            </span>
          )}
          {f.kind === "enum" ? (
            <select
              data-field={f.name}
              className="h-8 rounded-md border bg-background px-2"
              value={String(values[f.name] ?? "")}
              onChange={(e) => set(f.name, e.target.value)}
            >
              {!f.required && <option value="" />}
              {f.options.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </select>
          ) : f.kind !== "boolean" ? (
            <Input
              data-field={f.name}
              autoFocus={i === 0}
              inputMode={f.kind === "string" ? undefined : "decimal"}
              value={String(values[f.name] ?? "")}
              onChange={(e) => set(f.name, e.target.value)}
            />
          ) : null}
          {f.description && <span className="text-xs text-muted-foreground">{f.description}</span>}
        </label>
      ))}
      <div className="flex flex-wrap gap-2">
        <Button size="sm" type="submit" data-testid="agents-form-submit">
          {t("form.submit")}
        </Button>
        <Button size="sm" type="button" variant="outline" data-testid="agents-form-decline" onClick={() => void store.answerForm(sid, form.requestId, "decline")}>
          {t("form.decline")}
        </Button>
      </div>
    </form>
  )
}

/** Картинка из буфера обмена (`data:`-адрес). */
const readImage = (file: File) =>
  new Promise<string>((resolve, reject) => {
    const r = new FileReader()
    r.onload = () => resolve(String(r.result))
    r.onerror = () => reject(r.error)
    r.readAsDataURL(file)
  })

function Composer({ ctx, store, sid, chat }: { ctx: PluginContext; store: AgentsStore; sid: string; chat: Chat }) {
  const t = useT(ctx)
  const [text, setText] = useState("")
  const [images, setImages] = useState<string[]>([])
  const [pick, setPick] = useState(0)
  const area = useRef<HTMLTextAreaElement>(null)
  const running = chat.state.running
  const blocked = store.needsLogin || !store.connected || chat.loading
  const slash = /^\/(\S*)$/.exec(text)
  const commands = useMemo(
    () => (slash ? chat.state.commands.filter((c) => c.name.toLowerCase().startsWith(slash[1].toLowerCase())).slice(0, 8) : []),
    [slash, chat.state.commands],
  )
  const send = () => {
    const body = text.trim()
    if ((!body && images.length === 0) || blocked) return
    setText("")
    setImages([])
    void store.send(sid, body, images)
  }
  const complete = (name: string) => {
    setText(`/${name} `)
    setPick(0)
    area.current?.focus()
  }
  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (commands.length && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
      e.preventDefault()
      setPick((p) => (p + (e.key === "ArrowDown" ? 1 : commands.length - 1)) % commands.length)
      return
    }
    if (commands.length && e.key === "Tab") {
      e.preventDefault()
      complete(commands[Math.min(pick, commands.length - 1)].name)
      return
    }
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault()
      if (commands.length && slash && commands[0].name !== slash[1]) complete(commands[Math.min(pick, commands.length - 1)].name)
      else send()
    }
  }
  const onPaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const files = [...e.clipboardData.files].filter((f) => f.type.startsWith("image/"))
    if (files.length === 0) return
    e.preventDefault()
    void Promise.all(files.map(readImage)).then((urls) => setImages((prev) => [...prev, ...urls]))
  }
  return (
    <div className="relative flex shrink-0 flex-col gap-1.5" data-testid="agents-composer">
      {commands.length > 0 && (
        <div role="listbox" data-testid="agents-commands" className="absolute bottom-full left-0 z-10 mb-1 flex max-h-64 w-full flex-col overflow-auto rounded-md border bg-popover p-1 text-sm shadow-md">
          {commands.map((c, i) => (
            <button
              key={c.name}
              type="button"
              role="option"
              aria-selected={i === pick}
              data-command={c.name}
              className={cn("flex min-w-0 items-baseline gap-2 rounded px-2 py-1 text-left hover:bg-muted", i === pick && "bg-muted")}
              onMouseDown={(e) => {
                e.preventDefault()
                complete(c.name)
              }}
            >
              <span className="shrink-0 font-mono">/{c.name}</span>
              {c.hint && <span className="shrink-0 text-xs text-muted-foreground">{c.hint}</span>}
              <span className="min-w-0 truncate text-xs text-muted-foreground">{c.description}</span>
            </button>
          ))}
        </div>
      )}
      {images.length > 0 && (
        <div className="flex flex-wrap gap-2" data-testid="agents-images">
          {images.map((src, i) => (
            <div key={i} className="relative">
              <img src={src} alt="" className="h-16 rounded border object-cover" />
              <button
                type="button"
                aria-label={t("composer.removeImage")}
                className="absolute -top-1.5 -right-1.5 rounded-full border bg-background p-0.5 hover:bg-muted"
                onClick={() => setImages((prev) => prev.filter((_, j) => j !== i))}
              >
                <XIcon className="size-3" />
              </button>
            </div>
          ))}
        </div>
      )}
      {running && text.trim() && <p className="text-xs text-muted-foreground">{t("composer.queued")}</p>}
      <div className="flex items-end gap-2">
        <Textarea
          ref={area}
          value={text}
          rows={2}
          data-testid="agents-input"
          placeholder={t("composer.placeholder")}
          disabled={blocked}
          className="max-h-60 min-h-16 flex-1 resize-none"
          onChange={(e) => {
            setText(e.target.value)
            setPick(0)
          }}
          onKeyDown={onKeyDown}
          onPaste={onPaste}
        />
        <div className="flex flex-col gap-1">
          {running && (
            <Button size="icon" variant="outline" aria-label={t("composer.stop")} title={t("composer.stop")} data-testid="agents-stop" onClick={() => void store.cancel(sid)}>
              <SquareIcon />
            </Button>
          )}
          <Button size="icon" aria-label={t("composer.send")} title={t("composer.send")} data-testid="agents-send" disabled={blocked || (!text.trim() && images.length === 0)} onClick={send}>
            {images.length > 0 && !text.trim() ? <ImageIcon /> : <ArrowUpIcon />}
          </Button>
        </div>
      </div>
    </div>
  )
}

export function ChatView({ ctx, store, sid }: { ctx: PluginContext; store: AgentsStore; sid: string }) {
  const t = useT(ctx)
  useStore(store)
  const chat = store.chat(sid)
  const [tools] = useSetting(ctx, "showTools", true)
  const [reasoning] = useSetting(ctx, "showReasoning", false)
  const [wide] = useSetting(ctx, "wide", false)
  const opened = useMemo(() => new Set<string>(), [])
  const feed = useRef<HTMLDivElement>(null)
  const stick = useRef(true)
  const connected = store.connected

  useEffect(() => {
    if (connected) void store.open(sid)
  }, [store, sid, connected])

  const items = visibleItems(chat.state.items, { tools, reasoning: true })
  const last = chat.state.items[chat.state.items.length - 1]
  useLayoutEffect(() => {
    const el = feed.current
    if (el && stick.current) el.scrollTop = el.scrollHeight
  })

  return (
    <div className={cn("flex min-h-0 flex-1 flex-col gap-2", !wide && "mx-auto w-full max-w-3xl")} data-testid="agents-chat" data-session={sid} data-running={chat.state.running || undefined}>
      <ChatHeader ctx={ctx} store={store} sid={sid} state={chat.state} />
      <div
        ref={feed}
        className="hm-chat flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto pr-1"
        data-testid="agents-feed"
        onScroll={(e) => {
          const el = e.currentTarget
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40
        }}
      >
        <KeptOpen.Provider value={opened}>
          {chat.loading && (
            <div className="flex items-center gap-2 text-sm text-muted-foreground">
              <Spinner className="size-4" />
              {t("chat.loading")}
            </div>
          )}
          {chat.error && (
            <div className="flex items-center gap-2 rounded-lg border border-destructive/40 px-3 py-2 text-sm text-destructive">
              <TriangleAlertIcon className="size-4 shrink-0" />
              {t("chat.error", { reason: chat.error })}
            </div>
          )}
          {!chat.loading && !chat.error && items.length === 0 && <p className="text-sm text-muted-foreground">{t("chat.empty")}</p>}
          {items.map((item) => (
            <ItemView key={item.id} ctx={ctx} store={store} item={item} reasoning={reasoning} />
          ))}
          {chat.state.running && !(last?.kind === "assistant" && last.streaming && last.text) && (
            <div className="flex items-center gap-2 text-xs text-muted-foreground" data-testid="agents-working">
              <Spinner className="size-3.5" />
              {t("chat.thinking")}
            </div>
          )}
        </KeptOpen.Provider>
      </div>
      {chat.permissions.map((p) => (
        <PermissionCard key={p.requestId} ctx={ctx} store={store} sid={sid} p={p} />
      ))}
      {chat.forms.map((f) => (
        <FormCard key={f.requestId} ctx={ctx} store={store} sid={sid} form={f} />
      ))}
      <Composer ctx={ctx} store={store} sid={sid} chat={chat} />
    </div>
  )
}

