import { memo, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type MouseEvent } from "react"
import { usePagePlace, useSetting, useT, useViewState, type PluginContext } from "@nakama/plugin-api"
import { Spinner, Tip } from "@nakama/plugin-api/ui"
import { cn } from "cn"
import {
  BotIcon,
  BrainIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  GitBranchIcon,
  CopyIcon,
  FileIcon,
  FolderGit2Icon,
  FolderIcon,
  FolderOpenIcon,
  GitForkIcon,
  LogInIcon,
  PencilLineIcon,
  PlayIcon,
  PowerOffIcon,
  RefreshCwIcon,
  RotateCcwIcon,
  ShieldQuestionIcon,
  TerminalIcon,
  TextCursorInputIcon,
  TriangleAlertIcon,
} from "lucide-react"

import type { AcpChat, AcpConfigOption } from "@nakama/agent-chat/acp-chat.ts"
import { turnEnds, turnStatus } from "@nakama/agent-chat/acp-input.ts"
import { ActionButton, MessageActions } from "@nakama/agent-chat/chat-actions.tsx"
import { ChatFeed, type ChatFeedHandle } from "@nakama/agent-chat/chat-feed.tsx"
import { interimSteps, previewCards, splitPreviews, visibleItems, type AssistantItem, type Item, type UserItem } from "@nakama/agent-chat/chat-model.ts"
import { ContextMeter, LostTurnCard, MachineRunView, MessageTime, StepsRunView, Notice, OutcomeMark, QuestionCard, QueuedMark, ToolCard, ViewToggles } from "@nakama/agent-chat/chat-parts.tsx"
import { groupRuns, isRun } from "@nakama/agent-chat/machine.ts"
import { chatFontVars, CHAT_FONT_SIZE_DEFAULT } from "@nakama/agent-chat/chat-font.ts"
import { copyText } from "@nakama/agent-chat/clipboard.ts"
import { Composer } from "@nakama/agent-chat/composer.tsx"
import { useChatDraft } from "@nakama/agent-chat/draft.ts"
import { useKeptOpen } from "@nakama/agent-chat/kept-open.ts"
import { Markdown } from "@nakama/agent-chat/markdown.tsx"
import { MessageImage } from "@nakama/agent-chat/message-image.tsx"
import { acpModelGroups } from "@nakama/agent-chat/model-options.ts"
import { ModelPicker } from "@nakama/agent-chat/model-picker.tsx"
import { MediaCard } from "@nakama/agent-chat/media-card.tsx"
import { PreviewFrame } from "@nakama/agent-chat/preview-frame.tsx"
import { Button } from "@nakama/agent-chat/ui/button.tsx"
import { Input } from "@nakama/agent-chat/ui/input.tsx"
import { WorkStack } from "@nakama/agent-chat/work-stack.tsx"
import { foldSteps, isSteps, rowIndexOf, type StepsRun } from "@nakama/agent-chat/chat-rows.ts"
import { TipBody } from "@nakama/agent-chat/tip-body.tsx"
import { AgentIcon } from "@nakama/agent-chat/agent-icon.tsx"
import { agentIconComponent } from "./agent-icon-menu.ts"
import { hermesIconTag } from "./hermes-driver.ts"
import { AGENTS_PAGE, NEW_RESOURCE, type AgentsStore, type Form, type Permission, type SessionRepo } from "./store.ts"

const useStore = (store: AgentsStore) => useSyncExternalStore(store.subscribe, () => store.revision)

/** Состояние агента над чатом: не запущен, запускается, упал, нужен вход. */
/** Кнопки входа в терминале: одна «Войти в терминале» или по кнопке на способ агента. */
export function LoginButtons({ ctx, store, agent }: { ctx: PluginContext; store: AgentsStore; agent: string }) {
  const t = useT(ctx)
  const methods = store.loginMethods(agent)
  return methods.map((m, i) => (
    <Button key={m.id} size="sm" variant={i ? "outline" : "default"} data-testid="agents-login" data-method={m.id} onClick={() => void store.login(agent, m.id)}>
      <TerminalIcon />
      {methods.length > 1 ? t("login.method", { name: m.name }) : t("login.terminal")}
    </Button>
  ))
}

export function AgentBanner({ ctx, store, agent }: { ctx: PluginContext; store: AgentsStore; agent: string | null }) {
  const t = useT(ctx)
  useStore(store)
  const c = agent ? store.conn(agent) : null
  const s = c?.status ?? null
  const info = store.info(agent)
  const configured = !!info
  const settings = (
    <Button size="sm" variant="outline" data-testid="agents-open-page" onClick={() => ctx.pages.open(AGENTS_PAGE)}>
      {t("connect.openAgents")}
    </Button>
  )
  if (c && agent && c.needsLogin) {
    const login = store.loginMethods(agent).length > 0
    return (
      <div data-testid="agents-banner" data-kind="login" className="flex flex-col gap-2 rounded-lg border border-warning/50 bg-warning/10 px-3 py-2 text-sm">
        <div className="flex items-center gap-2 font-medium">
          <LogInIcon className="size-4 shrink-0 text-warning" />
          {t("login.needed")}
        </div>
        <p className="text-xs text-muted-foreground">{t("login.hint")}</p>
        <div className="flex flex-wrap gap-2">
          <LoginButtons ctx={ctx} store={store} agent={agent} />
          {settings}
          <Button size="sm" variant={login ? "outline" : "default"} data-testid="agents-restart" onClick={() => void store.reconnect(agent)}>
            {t("login.restart")}
          </Button>
        </div>
      </div>
    )
  }
  if (c?.connecting || s?.state === "starting") {
    return (
      <div data-testid="agents-banner" data-kind="starting" className="flex items-center gap-2 px-1 text-sm text-muted-foreground">
        <Spinner className="size-4" />
        {c?.reconnecting
          ? t("connect.reconnecting", { name: info?.name ?? "", reason: c.reconnecting.reason ?? "" })
          : store.agents.length > 1 && info
            ? t("connect.startingName", { name: info.name })
            : t("connect.starting")}
      </div>
    )
  }
  if (c?.connected && c.outdated) {
    // Hermes старше этой версии nakama: работает, но часть функций недоступна (как у плагина hermes).
    return (
      <div data-testid="agents-banner" data-kind="outdated" className="flex items-start gap-2 rounded-lg border border-warning/50 bg-warning/10 px-3 py-2 text-sm">
        <TriangleAlertIcon className="mt-0.5 size-4 shrink-0 text-warning" />
        <p>
          {t("connect.outdated", { name: info?.name ?? "Hermes", version: c.outdated.version ? ` ${c.outdated.version}` : "" })} <code className="text-xs">hermes update</code>
        </p>
      </div>
    )
  }
  if (c?.connected) return null
  if (!store.agentsLoaded) return null
  const error = c?.connectError ?? null
  const reason = error
    ? t("connect.failed", { reason: error })
    : s?.state === "failed"
      ? t("connect.stopped", { reason: s.reason ?? "" })
      : configured
        ? t("connect.closed")
        : agent && store.agents.length
          ? t("connect.gone")
          : t("connect.noAgent")
  return (
    <div
      data-testid="agents-banner"
      data-kind={error || s?.state === "failed" ? "error" : "idle"}
      data-agent={agent ?? undefined}
      className={cn(
        "flex flex-col gap-2 rounded-lg border px-3 py-2 text-sm",
        error || s?.state === "failed" ? "border-destructive/40 text-destructive" : "text-muted-foreground",
      )}
    >
      <p className="break-words whitespace-pre-wrap">{reason}</p>
      <div className="flex flex-wrap gap-2">
        {configured && agent && (
          <Button size="sm" onClick={() => void store.connect(agent)} data-testid="agents-connect">
            <PlayIcon />
            {t("connect.button")}
          </Button>
        )}
        {settings}
      </div>
    </div>
  )
}

/**
 * Новая сессия: папка проекта (путь или системный диалог) и первое сообщение. Сессия создаётся
 * при отправке (как форма новой сессии Hermes); черновик и вложения формы переживают переключение вкладок.
 */
export function NewSession({ ctx, store }: { ctx: PluginContext; store: AgentsStore }) {
  const t = useT(ctx)
  useStore(store)
  const { focused } = usePagePlace()
  // Папка формы: введённая, иначе последняя использованная, иначе «Папка новых сессий» из настроек
  // (настройка может поменяться, пока форма открыта).
  const [lastCwd] = useViewState(ctx, "lastCwd", "")
  const [defaultCwd] = useSetting(ctx, "defaultCwd", "")
  const [typed, setCwd] = useState<string | null>(null)
  const cwd = typed ?? (lastCwd || defaultCwd)
  const [text, setText] = useChatDraft(ctx, NEW_RESOURCE)
  const attachments = store.attachmentsOf(NEW_RESOURCE)
  const [busy, setBusy] = useState(false)
  const agent = store.active
  const conn = agent ? store.conn(agent.id) : null
  // Модель и рассуждения, выбранные в форме (у своего агента); не выбраны: как у агента по умолчанию.
  const [picked, setPicked] = useState<{ agent: string; values: Record<string, string> } | null>(null)
  const config = picked && picked.agent === agent?.id ? picked.values : {}
  const setConfig = (id: string, value: string) => agent && setPicked({ agent: agent.id, values: { ...config, [id]: value } })
  const start = async () => {
    const path = cwd.trim()
    if (!path.startsWith("/")) {
      ctx.ui.toast(t("new.noFolder"), { kind: "error" })
      return
    }
    if (busy || !agent || (!text.trim() && !attachments.length)) return
    setBusy(true)
    const sid = await store.newSession(agent.id, path, undefined, config)
    setBusy(false)
    if (!sid) return
    ctx.state.set("lastCwd", path)
    const body = text.trim()
    // Черновик формы: сразу (форма закроется раньше отложенной записи хука).
    const drafts = { ...ctx.state.get<Record<string, string>>("drafts", {}) }
    delete drafts[NEW_RESOURCE]
    ctx.state.set("drafts", drafts)
    setText("")
    store.setAttachments(NEW_RESOURCE, [])
    // Без вкладок для сессий сессия занимает вкладку формы (она текущая), иначе форма закрывается.
    if (store.openHow === "replace") store.openTab(sid)
    else {
      ctx.tabs.close(CHAT_PAGE_ID, NEW_RESOURCE)
      store.openTab(sid)
    }
    void store.send(sid, body, attachments)
  }
  // Агент новой сессии: выбор запоминается (тот же, что «По умолчанию» на странице «Агенты»).
  const pickAgent = async () => {
    const r = await ctx.ui.quickPick({
      placeholder: t("new.chooseAgent"),
      items: store.agents.map((a) => ({
        id: a.id,
        label: a.name,
        icon: agentIconComponent(a.source, a.name, hermesIconTag(a)),
        description: a.id === agent?.id ? t("agents.inChat") : undefined,
      })),
    })
    if (r && r.id !== agent?.id) store.use(r.id)
  }
  const browse = async () => {
    const picked = await store.pickFolder(agent?.id ?? null, t("new.pickTitle"))
    if (picked) setCwd(picked)
  }
  return (
    <div className="flex flex-1 flex-col justify-end gap-3 pb-2">
      <h2 className="text-center text-sm text-muted-foreground">{agent ? t("new.heading", { name: agent.name }) : t("new.title")}</h2>
      {store.agents.length > 1 && (
        <div className="flex items-center gap-2 text-sm">
          <BotIcon className="size-4 shrink-0 text-muted-foreground" />
          <span className="shrink-0 text-muted-foreground">{t("new.agent")}</span>
          <Button size="sm" variant="outline" className="h-8 min-w-0" data-testid="agents-new-agent" data-agent={agent?.id} onClick={() => void pickAgent()}>
            {agent && <AgentIcon source={agent.source} name={agent.name} tag={hermesIconTag(agent)} className="size-4" />}
            <span className="truncate">{agent?.name}</span>
            <ChevronDownIcon />
          </Button>
        </div>
      )}
      <label className="flex items-center gap-2 text-sm">
        <FolderOpenIcon className="size-4 shrink-0 text-muted-foreground" />
        <span className="shrink-0 text-muted-foreground">{t("new.folder")}</span>
        <Input value={cwd} data-testid="agents-new-cwd" placeholder="/home/…/project" onChange={(e) => setCwd(e.target.value)} className="h-8 font-mono text-xs" />
        <Button size="sm" variant="outline" className="h-8 shrink-0" data-testid="agents-new-cwd-pick" onClick={() => void browse()}>
          {t("new.browse")}
        </Button>
      </label>
      <NewModelRow ctx={ctx} options={store.formConfig(agent?.id ?? null)} config={config} onPick={setConfig} />
      <Composer
        ctx={ctx}
        host={store.composerHostOf(`${agent?.id ?? ""}/`)}
        sessionId={null}
        value={text}
        onChange={setText}
        attachments={attachments}
        onAttachments={(list) => store.setAttachments(NEW_RESOURCE, list)}
        onSend={() => void start()}
        disabled={busy || !conn?.connected || conn.needsLogin}
        autoFocus={focused}
        placeholder={t("composer.newHint")}
        testId="agents-new-input"
        testPrefix="agents"
      />
    </div>
  )
}

const CHAT_PAGE_ID = "chat"

/**
 * Модель и рассуждения новой сессии (у агента с `formConfig`: Hermes): то же окно выбора, что в
 * чате; выбранное уходит в создание сессии. Не выбрано: модель агента по умолчанию.
 */
function NewModelRow({ ctx, options, config, onPick }: { ctx: PluginContext; options: AcpConfigOption[] | null; config: Record<string, string>; onPick: (id: string, value: string) => void }) {
  const t = useT(ctx)
  const [anchor, setAnchor] = useState<HTMLElement | null>(null)
  const model = options?.find((o) => o.category === "model")
  if (!model) return null
  const level = options?.find((o) => o.category === "thought_level")
  const modelValue = config[model.id] ?? null
  const levelValue = level ? (config[level.id] ?? null) : null
  const nameOf = (o: AcpConfigOption, v: string) => o.options.find((x) => x.value === v)?.name ?? v
  const label = modelValue ? nameOf(model, modelValue) : t("new.modelDefault", { model: nameOf(model, model.currentValue) })
  return (
    <div className="flex items-center gap-2 text-sm">
      <BrainIcon className="size-4 shrink-0 text-muted-foreground" />
      <span className="shrink-0 text-muted-foreground">{t("new.model")}</span>
      <Button
        size="sm"
        variant="outline"
        className="h-8 min-w-0 justify-start gap-1 font-normal"
        data-testid="agents-new-model"
        data-model={modelValue ?? undefined}
        data-reasoning={levelValue ?? undefined}
        aria-expanded={!!anchor}
        onClick={(e) => setAnchor(anchor ? null : e.currentTarget)}
      >
        <span className="min-w-0 truncate">{label}</span>
        {level && levelValue && <span className="rounded bg-muted px-1 text-[10px]">{nameOf(level, levelValue)}</span>}
        <ChevronDownIcon className="size-3 shrink-0" />
      </Button>
      {anchor && (
        <ModelPicker
          ctx={ctx}
          anchor={anchor}
          load={async () => acpModelGroups(model)}
          current={modelValue ?? model.currentValue}
          onPick={(v) => onPick(model.id, v)}
          onClose={() => setAnchor(null)}
          levels={
            level
              ? {
                  title: level.name || t("picker.reasoning"),
                  options: level.options.map((o) => ({ value: o.value, label: o.name })),
                  current: levelValue,
                  onPick: (v) => onPick(level.id, v),
                }
              : undefined
          }
        />
      )}
    </div>
  )
}

/** Настройка сессии агента кнопкой: выбор из списка ядра (поиск). */
function ConfigButton({ ctx, option, icon, onPick }: { ctx: PluginContext; option: AcpConfigOption; icon?: React.ReactNode; onPick: (value: string) => void }) {
  const t = useT(ctx)
  const current = option.options.find((o) => o.value === option.currentValue)
  // Выключатель (`on`/`off`, у Claude: «Fast mode», «Ultracode»): имя кнопкой, щелчок переключает.
  const values = option.options.map((o) => o.value).sort().join(",")
  if (!icon && values === "off,on") {
    const on = option.currentValue === "on"
    return (
      <button
        type="button"
        data-config={option.id}
        data-on={on || undefined}
        aria-pressed={on}
        title={`${option.description ?? option.name}: ${current?.name ?? option.currentValue}`}
        className={cn("shrink-0 rounded px-1 hover:bg-muted hover:text-foreground", on ? "bg-muted text-foreground" : "text-muted-foreground/70")}
        onClick={() => onPick(on ? "off" : "on")}
      >
        {option.name}
      </button>
    )
  }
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
      {/* Без значка подпись с именем настройки: «Off» или «Default» сами по себе непонятны. */}
      {!icon && <span className="truncate text-muted-foreground/70">{option.name}:</span>}
      <span className="shrink-0">{current?.name ?? option.currentValue}</span>
      <ChevronDownIcon className="size-3 shrink-0" />
    </button>
  )
}

/**
 * Репозиторий Git папки сессии (плагин Git его знает): имя, worktree и ветка. Событий о смене ветки
 * между плагинами нет: перечитывается при смене папки, в начале и конце хода и при возврате в окно.
 */
function useSessionRepo(store: AgentsStore, sid: string, cwd: string | null, running: boolean) {
  const [found, setFound] = useState<{ key: string; repo: SessionRepo | null } | null>(null)
  const [focused, setFocused] = useState(0)
  useEffect(() => {
    const onFocus = () => setFocused((n) => n + 1)
    window.addEventListener("focus", onFocus)
    return () => window.removeEventListener("focus", onFocus)
  }, [])
  const key = `${sid}\0${cwd ?? ""}`
  useEffect(() => {
    let live = true
    void store.repoOf(sid).then((repo) => live && setFound({ key, repo }))
    return () => {
      live = false
    }
  }, [store, sid, key, running, focused])
  return found?.key === key ? found.repo : null
}

const HEADER_CHIP = "flex min-w-0 items-center gap-1 rounded px-1 hover:bg-muted hover:text-foreground"

/** Строка над лентой (как у hermes): вид, папка сессии, модель и рассуждение (окно выбора), прочие настройки сессии, заполнение контекста. */
function ChatHeader({ ctx, store, sid, state }: { ctx: PluginContext; store: AgentsStore; sid: string; state: AcpChat }) {
  const t = useT(ctx)
  const [anchor, setAnchor] = useState<HTMLElement | null>(null)
  const model = state.configOptions.find((o) => o.category === "model")
  const level = state.configOptions.find((o) => o.category === "thought_level")
  const rest = state.configOptions.filter((o) => o !== model && o !== level)
  const close = useCallback(() => setAnchor(null), [])
  // `/model` без аргумента: то же окно выбора у кнопки модели.
  const button = useRef<HTMLButtonElement>(null)
  const request = store.uiRequest
  const ask = request?.key === sid && request.kind === "model" ? request : null
  useEffect(() => {
    if (!ask) return
    store.doneRequest(ask.rev)
    if (button.current) setAnchor(button.current)
  }, [store, ask])
  const modelName = model ? (model.options.find((o) => o.value === model.currentValue)?.name ?? model.currentValue) : null
  const levelName = level ? (level.options.find((o) => o.value === level.currentValue)?.name ?? level.currentValue) : null
  const cwd = store.cwdOf(sid)
  const repo = useSessionRepo(store, sid, cwd, state.running)
  const openFolder = store.folderOpener(sid)
  const folderMenu = (e: MouseEvent<HTMLElement>) => {
    if (!cwd) return
    e.preventDefault()
    const r = e.currentTarget.getBoundingClientRect()
    ctx.ui.contextMenu(e.type === "contextmenu" ? e : { clientX: r.left, clientY: r.bottom, currentTarget: e.currentTarget }, [
      ...(openFolder ? [{ label: t("project.openFolder"), icon: FolderOpenIcon, onSelect: () => openFolder(cwd) }] : []),
      { label: t("tree.copyPath"), icon: CopyIcon, onSelect: () => void copyText(ctx, cwd, "pathCopied") },
    ])
  }
  // Папка вне репозитория: её имя; в репозитории (и его worktree): имя репозитория. Мало места:
  // сначала сокращается ветка, затем worktree (до значка), имя папки последним. Сжатие делится
  // пропорционально весу, поэтому веса на порядки разные: иначе и папка теряет пиксель и многоточие.
  const folderName = repo?.name ?? (cwd ? cwd.replace(/\/+$/, "").split("/").pop() || cwd : "")
  return (
    <div className="flex min-w-0 shrink-0 items-center gap-2 text-xs text-muted-foreground" data-testid="agents-header">
      <ViewToggles ctx={ctx} />
      {cwd && (
        <div className="flex min-w-0 items-center gap-1">
          <Tip content={<TipBody ctx={ctx} title={cwd} actions={[{ how: "click", text: t("header.folderMenu") }]} />}>
            <button type="button" data-testid="agents-cwd" data-path={cwd} className={cn(HEADER_CHIP, "min-w-8")} style={{ flexShrink: 1 }} onClick={folderMenu} onContextMenu={folderMenu}>
              <FolderIcon className="size-3.5 shrink-0" />
              <span className="truncate">{folderName}</span>
            </button>
          </Tip>
          {repo?.worktree && (
            <Tip content={t("header.worktree", { name: repo.worktree, path: repo.path })}>
              <span data-testid="agents-worktree" className="flex min-w-[22px] items-center gap-1 overflow-hidden px-1" style={{ flexShrink: 1e5 }}>
                <FolderGit2Icon className="size-3.5 shrink-0" />
                <span className="truncate">{repo.worktree}</span>
              </span>
            </Tip>
          )}
          {repo && (
            <Tip content={<TipBody
                  ctx={ctx}
                  title={t("repo.button", { name: repo.name })}
                  actions={[
                    { how: "click", text: t("repo.click") },
                    { how: "ctrlClick", text: t("repo.ctrlClick") },
                  ]}
                />}>
              <button
                type="button"
                data-testid="agents-repo"
                data-branch={repo.branch ?? undefined}
                aria-label={t("repo.button", { name: repo.name })}
                className={cn(HEADER_CHIP, "min-w-[22px] overflow-hidden")}
                style={{ flexShrink: 1e10 }}
                onClick={(e) => store.showRepo(repo.path, { space: e.ctrlKey || e.metaKey })}
              >
                <GitBranchIcon className="size-3.5 shrink-0" />
                {repo.branch && <span className="truncate">{repo.branch}</span>}
              </button>
            </Tip>
          )}
        </div>
      )}
      <span className="flex-1" />
      <div className="flex min-w-0 shrink items-center gap-1">
        {model ? (
          <button
            ref={button}
            type="button"
            data-config={model.id}
            data-testid="agents-model-button"
            title={t("picker.title")}
            aria-expanded={!!anchor}
            className="flex min-w-0 items-center gap-1 rounded px-1 hover:bg-muted hover:text-foreground"
            onClick={(e) => setAnchor(anchor ? null : e.currentTarget)}
          >
            <span className="truncate font-mono">{modelName}</span>
            {levelName && (
              <span className="flex shrink-0 items-center gap-0.5" data-config={level?.id}>
                <BrainIcon className="size-3.5 shrink-0" />
                {levelName}
              </span>
            )}
            <ChevronDownIcon className="size-3 shrink-0" />
          </button>
        ) : (
          level && <ConfigButton ctx={ctx} option={level} icon={<BrainIcon className="size-3.5 shrink-0" />} onPick={(v) => void store.setConfig(sid, level.id, v)} />
        )}
        {rest.map((o) => (
          <ConfigButton key={o.id} ctx={ctx} option={o} onPick={(v) => void store.setConfig(sid, o.id, v)} />
        ))}
      </div>
      {/* Число сжатий знает Hermes (`session.stats`, перечитывается при открытии подсказки); у ACP его нет. */}
      {state.usage && (
        <ContextMeter
          ctx={ctx}
          used={state.usage.contextTokens}
          limit={state.usage.contextLength}
          compressions={store.statsOf(sid)?.compressions ?? 0}
          onOpen={store.isHermesSession(sid) ? () => void store.refreshStats(sid) : undefined}
        />
      )}
      {anchor && model && (
        <ModelPicker
          ctx={ctx}
          anchor={anchor}
          load={async () => acpModelGroups(model)}
          current={model.currentValue}
          onPick={(v) => void store.setConfig(sid, model.id, v)}
          onClose={close}
          levels={
            level
              ? {
                  title: level.name || t("picker.reasoning"),
                  options: level.options.map((o) => ({ value: o.value, label: o.name })),
                  current: level.currentValue,
                  onPick: (v) => void store.setConfig(sid, level.id, v),
                }
              : undefined
          }
        />
      )}
    </div>
  )
}

/** Картинки ответа или результата инструмента (`data:` из блоков `image`): щелчок: во весь экран. */
function Images({ ctx, store, sid, images }: { ctx: PluginContext; store: AgentsStore; sid: string; images: string[] }) {
  return (
    <div className="flex flex-wrap gap-2" data-testid="agents-images">
      {images.map((src, i) => (
        <MessageImage key={i} ctx={ctx} src={src} files={store.filesOf(sid)} />
      ))}
    </div>
  )
}

/** Подсказка поля во время хода по режиму агента. */
const BUSY_HINT = { queue: "composer.queueHint", steer: "composer.steerHint", interrupt: "composer.redirectHint" } as const

function UserBubble({ ctx, store, sid, item, busy, onUnqueue }: { ctx: PluginContext; store: AgentsStore; sid: string; item: UserItem; busy?: boolean; onUnqueue?: () => void }) {
  const t = useT(ctx)
  // Откат (Hermes) только у принятого сообщения и не во время хода.
  const rewind = store.canRewind(sid) && !item.queued && !item.failed && !onUnqueue
  const canRewind = rewind && !busy
  return (
    <div data-hermes-item="user" data-queued={item.queued || undefined} className="group/msg flex flex-col items-end gap-1">
      <div
        className="max-w-[85%] rounded-lg bg-muted px-3 py-2"
        onContextMenu={(e) => {
          if (window.getSelection()?.toString() || !item.text) return
          e.preventDefault()
          ctx.ui.contextMenu(e, [
            { label: t("msg.copy"), icon: CopyIcon, onSelect: () => void copyText(ctx, item.text) },
            ...(rewind
              ? [
                  { type: "separator" as const },
                  { label: t("msg.rewind"), icon: RotateCcwIcon, disabled: !canRewind, onSelect: () => void store.rewindTo(sid, item.id, "rerun") },
                  { label: t("msg.rewindEdit"), icon: PencilLineIcon, disabled: !canRewind, onSelect: () => void store.rewindTo(sid, item.id, "edit") },
                ]
              : []),
          ])
        }}
      >
        {item.text && <div className="text-sm break-words whitespace-pre-wrap">{item.text}</div>}
        {item.images?.length ? (
          <div className={cn("flex flex-wrap justify-end gap-1.5", item.text && "mt-1.5")} data-testid="agents-user-images">
            {item.images.map((src, i) => (
              <MessageImage key={`${i}-${src.slice(0, 80)}`} ctx={ctx} src={src} files={store.filesOf(sid)} />
            ))}
          </div>
        ) : null}
        {item.attachments?.length ? (
          <div className="mt-1 flex flex-wrap gap-1 text-xs text-muted-foreground" data-testid="agents-user-attachments">
            {item.attachments.map((name, i) => (
              <span key={`${name}-${i}`} className="flex items-center gap-1 rounded border px-1.5 py-0.5">
                <FileIcon className="size-3" />
                {name}
              </span>
            ))}
          </div>
        ) : null}
      </div>
      {item.failed && <div className="text-xs text-destructive">{t("sendFailed", { reason: item.failed })}</div>}
      {item.queued ? (
        <QueuedMark
          ctx={ctx}
          note={!onUnqueue && store.lostOf(sid).length ? t("queued.lost") : undefined}
          onCancel={onUnqueue ?? (item.admissionId ? () => void store.cancelQueued(sid, item) : undefined)}
        />
      ) : (
        <div className="flex items-center">
          {item.text && (
            <MessageActions>
              {rewind && (
                <ActionButton label={t("msg.rewind")} action="rewind" disabled={!canRewind} onClick={(e) => void store.rewindTo(sid, item.id, "rerun", e.currentTarget)}>
                  <RotateCcwIcon className="size-3.5" />
                </ActionButton>
              )}
              <ActionButton label={t("msg.copy")} action="copy" onClick={() => void copyText(ctx, item.text)}>
                <CopyIcon className="size-3.5" />
              </ActionButton>
            </MessageActions>
          )}
          <MessageTime ctx={ctx} time={item.time} />
        </div>
      )}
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

function AssistantBlock({
  ctx,
  store,
  sid,
  item,
  reasoning,
  answer,
  last,
  busy,
}: {
  ctx: PluginContext
  store: AgentsStore
  sid: string
  item: AssistantItem
  reasoning: boolean
  /** Последний ответ хода: у него кнопки. */
  answer: boolean
  /** Последний ответ сессии: у него «Ветка» (ACP ветвит сессию целиком). */
  last: boolean
  busy: boolean
}) {
  const t = useT(ctx)
  // Пока ответ идёт, директива может прийти не целиком: превью и медиа только у готового текста.
  const parts = useMemo(() => (item.streaming ? null : splitPreviews(item.text)), [item.streaming, item.text])
  if (!item.text && !item.images?.length && !(item.reasoning && reasoning) && !item.outcome) return null
  const media = store.mediaHost(sid)
  // Hermes ветвит от любого ответа хода и отвечает заново; ACP ветвит сессию целиком (только последний ответ).
  const rewind = answer && store.canRewind(sid)
  const fork = rewind || (last && store.canFork(sid))
  return (
    <div
      data-hermes-item="assistant"
      data-streaming={item.streaming || undefined}
      className="group/msg flex min-w-0 flex-col gap-1.5"
      onContextMenu={(e) => {
        if (window.getSelection()?.toString() || !item.text) return
        e.preventDefault()
        ctx.ui.contextMenu(e, [
          { label: t("msg.copyMarkdown"), icon: CopyIcon, onSelect: () => void copyText(ctx, item.text) },
          ...(fork || rewind ? [{ type: "separator" as const }] : []),
          ...(fork ? [{ label: t("msg.branch"), icon: GitForkIcon, disabled: busy, onSelect: () => void store.branchFrom(sid, item.id) }] : []),
          ...(rewind ? [{ label: t("msg.retry"), icon: RefreshCwIcon, disabled: busy, onSelect: () => void store.rewindTo(sid, item.id, "rerun") }] : []),
        ])
      }}
    >
      <Reasoning ctx={ctx} item={item} show={reasoning} />
      {item.text && (
        <div className="prose prose-sm min-w-0 max-w-none dark:prose-invert">
          {parts && parts.some((p) => p.kind !== "markdown") ? (
            parts.map((p, i) =>
              p.kind === "markdown" ? (
                <Markdown key={i} ctx={ctx} text={p.text} media={media} />
              ) : p.kind === "media" ? (
                <MediaCard key={`${i}-${p.path}`} ctx={ctx} host={media} path={p.path} />
              ) : (
                <PreviewFrame key={`${i}-${p.file}`} ctx={ctx} files={media.files} file={p.file} height={p.height} onSend={(prompt) => void store.send(sid, prompt)} />
              ),
            )
          ) : (
            <Markdown ctx={ctx} text={item.text} media={item.streaming ? undefined : media} />
          )}
        </div>
      )}
      {!!item.images?.length && <Images ctx={ctx} store={store} sid={sid} images={item.images} />}
      <div className="flex items-center gap-2">
        {item.outcome && <OutcomeMark ctx={ctx} outcome={item.outcome} error={item.error} />}
        {!item.streaming && <MessageTime ctx={ctx} time={item.time} />}
        {answer && !item.streaming && item.text && (
          <MessageActions>
            <ActionButton label={t("msg.copy")} action="copy" onClick={() => void copyText(ctx, item.text)}>
              <CopyIcon className="size-3.5" />
            </ActionButton>
            {fork && (
              <ActionButton label={t("msg.branch")} action="branch" disabled={busy} onClick={(e) => void store.branchFrom(sid, item.id, e.currentTarget)}>
                <GitForkIcon className="size-3.5" />
              </ActionButton>
            )}
            {rewind && (
              <ActionButton label={t("msg.retry")} action="retry" disabled={busy} onClick={(e) => void store.rewindTo(sid, item.id, "rerun", e.currentTarget)}>
                <RefreshCwIcon className="size-3.5" />
              </ActionButton>
            )}
          </MessageActions>
        )}
      </div>
    </div>
  )
}

/** Строка ленты; сообщения неизменяемы: перерисовывается только изменившаяся. */
const ItemView = memo(function ItemView({
  ctx,
  store,
  sid,
  item,
  reasoning,
  tools,
  preview,
  answer,
  last,
  busy,
}: {
  ctx: PluginContext
  store: AgentsStore
  sid: string
  item: Item
  reasoning: boolean
  tools: boolean
  /** Файл `desktop_preview` карточкой (`previewCards`): у повторных открытий в ходе нет. */
  preview: string | null
  answer: boolean
  last: boolean
  busy: boolean
}) {
  switch (item.kind) {
    case "user":
      return <UserBubble ctx={ctx} store={store} sid={sid} item={item} busy={busy} />
    case "assistant":
      return <AssistantBlock ctx={ctx} store={store} sid={sid} item={item} reasoning={reasoning} answer={answer} last={last} busy={busy} />
    case "tool": {
      // Файл, открытый агентом в панели предпросмотра Hermes desktop: карточкой и при скрытых инструментах.
      const file = preview
      return (
        <div className="flex min-w-0 flex-col gap-1.5">
          {(tools || !file) && <ToolCard ctx={ctx} item={item} />}
          {file && <MediaCard ctx={ctx} host={store.mediaHost(sid)} path={file} />}
          {!!item.images?.length && <Images ctx={ctx} store={store} sid={sid} images={item.images} />}
        </div>
      )
    }
    case "notice":
      return <Notice ctx={ctx} item={item} />
    case "machine":
      return null // рисует MachineRunView (подряд идущие одной группой)
    default:
      return null
  }
})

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

/** Сессия выгружена из меню, пока была на экране: процесс агента закрыт, загрузка только по кнопке. */
export function UnloadedNotice({ ctx, store, sid }: { ctx: PluginContext; store: AgentsStore; sid: string }) {
  const t = useT(ctx)
  return (
    <div data-testid="agents-unloaded" data-session={sid} className="mx-auto flex w-full max-w-3xl flex-1 flex-col items-center justify-center gap-3 text-center">
      <PowerOffIcon className="size-8 text-muted-foreground" />
      <p className="font-medium">{t("unloaded.title")}</p>
      <p className="max-w-md text-sm text-muted-foreground">{t("unloaded.text")}</p>
      <Button size="sm" data-testid="agents-unloaded-load" onClick={() => store.resume(sid)}>
        <PlayIcon />
        {t("unloaded.load")}
      </Button>
    </div>
  )
}

export function ChatView({ ctx, store, sid }: { ctx: PluginContext; store: AgentsStore; sid: string }) {
  const t = useT(ctx)
  useStore(store)
  const { focused } = usePagePlace()
  const chat = store.chat(sid)
  const s = chat.state
  const [tools] = useSetting(ctx, "showTools", true)
  const [reasoning] = useSetting(ctx, "showReasoning", false)
  const [wide] = useSetting(ctx, "wide", false)
  const [fontSize] = useSetting<number | null>(ctx, "chatFontSize", CHAT_FONT_SIZE_DEFAULT)
  const [font] = useSetting<string>(ctx, "chatFont", "app")
  const fontVars = chatFontVars(fontSize, font) as CSSProperties
  const feed = useRef<ChatFeedHandle>(null)
  const conn = store.connOf(sid)
  const connected = !!conn?.connected

  // `chat`: чат забыли (выгрузка, перезапуск агента), а вкладка смонтирована: загрузить снова.
  useEffect(() => {
    if (connected) void store.open(sid)
  }, [store, sid, connected, chat])

  // Скрытые инструменты и рассуждения не дают строк: иначе ответ из одного рассуждения остаётся
  // пустой строкой с отступом, и между сообщениями копятся пустоты. Служебные уведомления Hermes
  // подряд идут одной группой (как в плагине hermes).
  const items = s.items
  // Пока грузится история, лента показывает отложенное (`chat.held`): повтор в неё не попадает.
  const shown = chat.loading && chat.held ? chat.held : items
  // Скрытые инструменты: промежуточные реплики хода одной строкой «Ход работы».
  const previews = previewCards(shown)
  const rows = foldSteps(
    groupRuns(visibleItems(shown, { tools, reasoning, previews }), (it) => (it.kind === "machine" ? it : null)),
    interimSteps(shown, { tools, reasoning }),
  )
  const { answers, last } = turnEnds(items)
  // «Показать в чате» из правой панели («Файлы агента»).
  const reveal = store.revealRequest?.key === sid ? store.revealRequest : null
  useEffect(() => {
    if (!reveal) return
    store.doneReveal(reveal.rev)
    const i = rowIndexOf(rows, reveal.itemId)
    if (i >= 0) feed.current?.scrollToIndex(i)
  }, [store, reveal, rows])
  // Черновик и вложения переживают переключение вкладок и перезапуск.
  const [draft, setDraft] = useChatDraft(ctx, sid)
  // Команда вернула текст для поля ввода (`/undo`, «Изменить»).
  const request = store.uiRequest
  const prefill = request?.key === sid && request.kind === "prefill" ? request : null
  const [prefillRev, setPrefillRev] = useState(0)
  if (prefill && prefill.rev !== prefillRev) {
    setPrefillRev(prefill.rev)
    setDraft(prefill.text)
  }
  useEffect(() => {
    if (prefill) store.doneRequest(prefill.rev)
  }, [store, prefill])
  const attachments = store.attachmentsOf(sid)
  const lost = store.lostOf(sid)
  const blocked = !!conn?.needsLogin || !connected || chat.loading
  const send = (how?: "queue") => {
    if (blocked || (!draft.trim() && !attachments.length)) return
    feed.current?.stickToBottom()
    void store.send(sid, draft.trim(), attachments, how)
    setDraft("")
    store.setAttachments(sid, [])
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2" data-testid="agents-chat" data-session={sid} data-agent={conn?.id} data-running={s.running || undefined}>
      <div className={cn("mx-auto flex w-full flex-col gap-1.5", !wide && "max-w-3xl")}>
        {store.sessionHooks.bar?.(sid)}
        <ChatHeader ctx={ctx} store={store} sid={sid} state={s} />
      </div>
      <ChatFeed
        ref={feed}
        ctx={ctx}
        rows={rows}
        itemCount={shown.length}
        renderRow={(item) =>
          isSteps(item) ? (
            <StepsRunView ctx={ctx} run={item as StepsRun<AssistantItem>} media={store.mediaHost(sid)} />
          ) : isRun(item) ? (
            <MachineRunView ctx={ctx} run={item} />
          ) : (
          <ItemView
            ctx={ctx}
            store={store}
            sid={sid}
            item={item}
            reasoning={reasoning}
            tools={tools}
            preview={previews.get(item.id) ?? null}
            answer={answers.has(item.id)}
            last={item.id === last}
            busy={s.running}
          />
          )
        }
        hasOlder={!!chat.olderCursor}
        loadingOlder={chat.loadingOlder}
        onLoadOlder={() => void store.loadOlder(sid)}
        loading={chat.loading}
        error={chat.error}
        onRetry={() => void store.reopen(sid)}
        footer={
          <>
            {chat.queue.map(({ item }) => (
              <UserBubble key={item.id} ctx={ctx} store={store} sid={sid} item={item} onUnqueue={() => store.unqueue(sid, item.id)} />
            ))}
            {chat.permissions.map((p) => (
              <PermissionCard key={p.requestId} ctx={ctx} store={store} sid={sid} p={p} />
            ))}
            {chat.forms.map((f) => (
              <FormCard key={f.requestId} ctx={ctx} store={store} sid={sid} form={f} />
            ))}
            {s.questions.map((q) => (
              <QuestionCard
                key={q.key}
                ctx={ctx}
                q={q}
                onAnswer={(choice) => void store.answerQuestion(sid, q, { choice })}
                onClarify={(answers) => void store.answerQuestion(sid, q, { answers })}
              />
            ))}
            {lost.length > 0 && <LostTurnCard ctx={ctx} lost={lost} onDiscard={() => store.discardLost(sid)} onRecheck={() => store.recheckLost(sid)} />}
          </>
        }
        wide={wide}
        style={fontVars}
        testPrefix="agents"
      />
      <div className={cn("hm-chat mx-auto w-full", !wide && "max-w-3xl")} style={fontVars}>
        <WorkStack ctx={ctx} work={store.isHermesSession(sid) ? store.workSource : undefined} id={sid} running={s.running} status={turnStatus(s)} />
        <Composer
          ctx={ctx}
          host={store.composerHostOf(sid)}
          sessionId={sid}
          value={draft}
          onChange={setDraft}
          attachments={attachments}
          onAttachments={(list) => store.setAttachments(sid, list)}
          onSend={send}
          disabled={blocked}
          running={s.running}
          onStop={() => void store.cancel(sid)}
          autoFocus={focused}
          placeholder={s.running ? t(BUSY_HINT[store.busyMode(sid)]) : t("composer.placeholder")}
          testId="agents-input"
          testPrefix="agents"
        />
      </div>
    </div>
  )
}
