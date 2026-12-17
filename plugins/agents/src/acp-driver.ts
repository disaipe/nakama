/**
 * Драйвер ACP: агенты из записей ядра (`ctx.agents`), протокол Agent Client Protocol. События
 * агента переводит в общую модель чата `@nakama/agent-chat/acp-chat.ts`.
 */
import { AgentError, type AgentRequest, type PluginContext } from "@nakama/plugin-api"

import {
  applySessionSetup,
  applyUpdate,
  authRequired,
  authState,
  emptyAcpChat,
  finishReplay,
  finishTurn,
  formContent,
  parseForm,
  parseSessions,
  startTurn,
  terminalLogins,
  type AcpChat,
  type AcpSession,
} from "@nakama/agent-chat/acp-chat.ts"
import { canSetTitle, imageMime, joinDir, pathCompletions, pathQuery, promptBlocks, promptCaps, slashCompletions, type PromptPart } from "@nakama/agent-chat/acp-input.ts"
import type { Attachment, CompletionItem, CompletionToken, UserItem } from "@nakama/agent-chat/chat-model.ts"
import { cleanFileName, inboxDir } from "@nakama/agent-chat/companion-model.ts"
import type { AgentFiles } from "@nakama/agent-chat/files.ts"
import { resolveSessionPath } from "@nakama/agent-chat/path-links.ts"
import { TERMINAL_INSERT } from "@nakama/agent-chat/shell-block.ts"

import type { AgentConn, AgentDriver, Chat, DriverHost, Form, PreparedPrompt, SessionExtra } from "./driver.ts"

/** Срок хода агента (ACP держит ответ `session/prompt` до конца хода). */
const PROMPT_TIMEOUT = 6 * 3600_000
const LOAD_TIMEOUT = 120_000

type Obj = Record<string, unknown>
const obj = (v: unknown): Obj => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : {})
const sessionKey = (agent: string, sid: string) => `${agent}/${sid}`

export class AcpDriver implements AgentDriver {
  readonly ownQueue = false
  private readonly acpFiles: AgentFiles
  private readonly ctx: PluginContext
  private readonly host: DriverHost

  constructor(ctx: PluginContext, host: DriverHost) {
    this.ctx = ctx
    this.host = host
    // Файлы агента читает ядро: картинки, выбранные пользователем, и всё только внутри папок
    // сессий агентов плагина (`ctx.agents.readImage/readText/openFile`).
    this.acpFiles = {
      key: "agents",
      remote: false,
      readImage: async (path) => (path.startsWith("data:") ? path : ctx.agents.readImage(path)),
      readPreview: async () => {
        throw new AgentError("unsupported", "previews are only available in Hermes")
      },
      readText: async (path, session) => {
        const full = resolveSessionPath(path, host.cwdOf(session))
        if (!full) throw new AgentError("invalid", ctx.i18n.t("errors.resolvePath"))
        return ctx.agents.readText(full)
      },
      openExternal: (path) => ctx.agents.openFile(path),
    }
  }

  files(): AgentFiles {
    return this.acpFiles
  }

  private readonly pickers = {
    pickFiles: (title: string) => this.ctx.agents.pickFiles({ title }),
    clipboardImage: () => this.ctx.agents.clipboardImage(),
    clipboardFiles: () => this.ctx.agents.clipboardFiles(),
  }

  picker() {
    return this.pickers
  }

  openFile(_agent: string, path: string) {
    return this.ctx.agents.openFile(path)
  }

  async start(c: AgentConn): Promise<void> {
    this.wire(c)
    // Сброс до запуска: агент может сообщить «нет входа» (auth/status_update) раньше, чем connect вернётся.
    c.needsLogin = false
    c.status = await this.ctx.agents.connect(c.id)
  }

  async stop(agent: string): Promise<void> {
    await this.ctx.agents.disconnect(agent).catch(() => {})
  }

  /** Все сессии агента (страницами по `nextCursor`). */
  async listSessions(c: AgentConn): Promise<AcpSession[]> {
    const all: AcpSession[] = []
    let cursor: string | null = null
    for (let page = 0; page < 50; page++) {
      const r: unknown = await this.request(c, "session/list", cursor ? { cursor } : {})
      const { sessions, nextCursor } = parseSessions(r)
      all.push(...sessions)
      if (!nextCursor) break
      cursor = nextCursor
    }
    return all
  }

  /** История повтором `session/load` (события повтора идут в чат, пока `chat.loading`). */
  async load(c: AgentConn, sid: string, session: AcpSession, chat: Chat): Promise<void> {
    const r = await this.request(c, "session/load", { sessionId: sid, cwd: session.cwd, mcpServers: [] }, LOAD_TIMEOUT)
    chat.state = finishReplay(applySessionSetup(chat.state, r))
  }

  async create(c: AgentConn, cwd: string, title?: string, _config?: Record<string, string>, extra?: SessionExtra): Promise<{ sessionId: string; state: AcpChat }> {
    const params = { cwd, mcpServers: [] }
    let r: { sessionId: string }
    try {
      r = await this.request<{ sessionId: string }>(c, "session/new", extra?.tasks ? { ...params, nakamaTasks: extra.tasks } : params, LOAD_TIMEOUT)
    } catch (e) {
      // pi-acp не принимает своих MCP-серверов (-32602): сессия без них, исход через `result.json`.
      if (!(extra?.tasks && e instanceof AgentError && obj(e.agent).code === -32602)) throw e
      r = await this.request<{ sessionId: string }>(c, "session/new", params, LOAD_TIMEOUT)
    }
    // Имя, данное при создании (сессия задачи очереди: «T14: …»), получает и агент: иначе он
    // придумает своё по первым сообщениям. Агент без `sessionCapabilities.title` или старое ядро
    // (метода нет в списке разрешённых): имя остаётся только в списке nakama.
    const name = title?.trim()
    if (name && canSetTitle(c.status?.capabilities)) {
      await this.request(c, "session/set_title", { sessionId: r.sessionId, title: name }).catch((e: unknown) => console.warn("session/set_title", e))
    }
    return { sessionId: r.sessionId, state: applySessionSetup(emptyAcpChat(), r) }
  }

  /**
   * Картинки уходят блоками `image` (выбранные файлом читает ядро), если агент их принимает, иначе
   * файлы ссылками `resource_link`.
   */
  async prepare(c: AgentConn, text: string, attachments: Attachment[]): Promise<PreparedPrompt | null> {
    const caps = promptCaps(c.status?.capabilities)
    const parts: PromptPart[] = []
    const images: string[] = []
    const files: string[] = []
    for (const a of attachments) {
      if (a.kind === "image" && (caps.image || !a.path)) {
        if (!caps.image) {
          this.ctx.ui.toast(this.ctx.i18n.t("attach.noImages"), { kind: "error" })
          return null
        }
        try {
          const dataUrl = a.base64 ? `data:${imageMime(a.name)};base64,${a.base64}` : await this.ctx.agents.readImage(a.path ?? "")
          parts.push({ kind: "image", dataUrl })
          images.push(dataUrl)
        } catch (e) {
          this.ctx.ui.toast(this.ctx.i18n.t("attach.imageFailed", { name: a.name, reason: e instanceof Error ? e.message : String(e) }), { kind: "error" })
          return null
        }
      } else if (a.path) {
        parts.push({ kind: "file", path: a.path, name: a.name })
        files.push(a.name)
      }
    }
    const prompt = promptBlocks(text, parts, caps)
    return prompt.length ? { prompt, images, files, text, attachments } : null
  }

  /** Файл с телефона: в папку вложений сессии (ядро проверяет, что она внутри папки сессии), агенту ссылкой. */
  async attachFile(_agent: string, cwd: string, name: string, base64: string): Promise<Attachment> {
    const path = await this.ctx.agents.saveFile(`${inboxDir(cwd, new Date())}/${cleanFileName(name)}`, base64)
    return { id: crypto.randomUUID(), kind: "file", name: path.split("/").pop() || name, path }
  }

  /** Ход: сообщение в ленту, `session/prompt` до конца хода (ACP держит ответ весь ход). */
  async turn(c: AgentConn, sid: string, chat: Chat, item: UserItem, prepared: PreparedPrompt): Promise<void> {
    const prompt = prepared.prompt
    chat.state = startTurn({ ...chat.state, items: [...chat.state.items, item] })
    this.host.changed()
    try {
      const r = await this.request<{ stopReason?: string }>(c, "session/prompt", { sessionId: sid, prompt }, PROMPT_TIMEOUT)
      chat.state = finishTurn(chat.state, r?.stopReason ?? null)
    } catch (e) {
      // Нужен вход: плашка над чатом; в ленте: ответ агента (причина от провайдера).
      this.checkAuth(c, e)
      chat.state = finishTurn(chat.state, null, e instanceof Error ? e.message : String(e))
    }
  }

  async cancel(c: AgentConn, sid: string): Promise<void> {
    await this.request(c, "session/cancel", { sessionId: sid })
  }

  async setConfig(c: AgentConn, sid: string, configId: string, value: string): Promise<(chat: AcpChat) => AcpChat> {
    const r = await this.request(c, "session/set_config_option", { sessionId: sid, configId, value })
    return (chat) => applySessionSetup(chat, r)
  }

  async deleteSession(c: AgentConn, sid: string): Promise<void> {
    await this.request(c, "session/delete", { sessionId: sid })
  }

  /** Агент умеет ветку сессии (`session/fork`, возможность `sessionCapabilities.fork`). */
  canFork(c: AgentConn): boolean {
    const caps = c.status?.capabilities as Record<string, unknown> | null | undefined
    return !!obj(caps?.sessionCapabilities).fork
  }

  /** Агент умеет закрыть сессию (`session/close`, возможность `sessionCapabilities.close`): процесс сессии завершается. */
  canClose(c: AgentConn): boolean {
    const caps = c.status?.capabilities as Record<string, unknown> | null | undefined
    return !!obj(caps?.sessionCapabilities).close
  }

  async closeSession(c: AgentConn, sid: string): Promise<void> {
    await this.request(c, "session/close", { sessionId: sid })
  }

  async fork(c: AgentConn, sid: string, cwd: string): Promise<string> {
    const r = await this.request<{ sessionId: string }>(c, "session/fork", { sessionId: sid, cwd, mcpServers: [] }, LOAD_TIMEOUT)
    return r.sessionId
  }

  /** `/команда` агента сессии, `@путь` внутри папки сессии (записи читает ядро). */
  async complete(_c: AgentConn, _sid: string, chat: AcpChat, cwd: string | null, token: CompletionToken): Promise<{ items: CompletionItem[]; replaceFrom: number | null }> {
    const none = { items: [], replaceFrom: null }
    if (token.kind === "slash") return slashCompletions(chat.commands, token)
    const q = pathQuery(token)
    if (!q || !cwd) return none
    try {
      const entries = await this.ctx.agents.listDir(joinDir(cwd, q.dir))
      const t = this.ctx.i18n.t
      return { items: pathCompletions(entries, q, { file: t("composer.file"), folder: t("composer.folder") }), replaceFrom: null }
    } catch {
      return none
    }
  }

  async answerPermission(c: AgentConn, requestId: string, optionId: string | null): Promise<void> {
    const outcome = optionId ? { outcome: "selected", optionId } : { outcome: "cancelled" }
    await this.ctx.agents.respond(c.id, requestId, { result: { outcome } }).catch((e) => this.host.toastError(e))
  }

  /** Значения полей (`accept`), «Отклонить» (`decline`) или отмена; `false`: поля не прошли проверку. */
  sessionOps() {
    return { rename: false, pin: false, archive: false }
  }

  async renameSession(): Promise<void> {}

  async pinSession(): Promise<void> {}

  async archiveSession(): Promise<void> {}

  /** ACP повторяет историю целиком (`session/load`): ранних страниц нет. */
  async loadOlder(): Promise<void> {}

  canRewind(): boolean {
    return false
  }

  async rewindTo(): Promise<void> {}

  async branchFrom(): Promise<boolean> {
    return false
  }

  /** Очередь ACP держит плагин (`chat.queue`), у агента её нет. */
  async cancelQueued(): Promise<void> {}

  busyMode(): "queue" {
    return "queue"
  }

  /** У ACP вопросы приходят запросами (`permissions`, `forms`), не в `state.questions`. */
  async answerQuestion(): Promise<void> {}

  async answerForm(c: AgentConn, form: Form, answer: Record<string, string | boolean> | "decline" | "cancel"): Promise<boolean> {
    let result: object
    if (typeof answer === "string") {
      result = { action: answer }
    } else {
      const r = formContent(form, answer)
      if ("error" in r) {
        const field = form.fields.find((f) => f.name === r.error)
        this.ctx.ui.toast(this.ctx.i18n.t("form.invalid", { field: field?.title ?? r.error }), { kind: "error" })
        return false
      }
      result = { action: "accept", content: r.content }
    }
    await this.ctx.agents.respond(c.id, form.requestId, { result }).catch((e) => this.host.toastError(e))
    return true
  }

  /**
   * Способы входа агента в терминале (`terminal` из `initialize`: у pi один, у Claude Code подписка
   * и консоль Anthropic); пусто: нет способа или нет плагина «Терминал».
   */
  loginMethods(agent: string): { id: string; name: string; command: string }[] {
    const info = this.host.info(agent)
    if (!info?.program || !this.ctx.commands.has(TERMINAL_INSERT)) return []
    return terminalLogins(this.host.conn(agent).status?.authMethods, info.program, info.args)
  }

  /** Вход: команда агента во встроенном терминале (`method`: id способа, иначе первый). */
  async login(agent: string, method?: string): Promise<void> {
    const methods = this.loginMethods(agent)
    const command = (methods.find((m) => m.id === method) ?? methods[0])?.command
    if (!command) return
    try {
      await this.ctx.commands.execute(TERMINAL_INSERT, command, { run: true })
      this.ctx.ui.toast(this.ctx.i18n.t("login.started"), { kind: "info" })
    } catch (e) {
      this.host.toastError(e)
    }
  }

  /** Агент просит войти: признак ставится, отправка блокируется; `true`: это была такая ошибка. */
  checkAuth(c: AgentConn, e: unknown): boolean {
    if (!(e instanceof AgentError && authRequired(e.agent))) return false
    c.needsLogin = true
    this.host.changed()
    return true
  }

  private request<T>(c: AgentConn, method: Parameters<PluginContext["agents"]["request"]>[1], params: object, timeoutMs?: number): Promise<T> {
    if (!c.connected) return Promise.reject(new AgentError("disconnected", this.ctx.i18n.t("errors.notConnected")))
    return this.ctx.agents.request<T>(c.id, method, params, timeoutMs ? { timeoutMs } : undefined)
  }

  private wire(c: AgentConn) {
    if (c.wired) return
    c.wired = true
    const agent = c.id
    this.ctx.agents.onStatus(agent, (s) => {
      const was = c.connected
      c.status = s
      // Процесс завершился (упал, переустановлен, остановлен из командной строки хоста):
      // сессии прежнего процесса новый процесс сам не знает, их нужно загрузить заново.
      if (was && !c.connected) this.host.lost(agent)
      this.host.changed()
    })
    this.ctx.agents.onEvent(agent, (e) => {
      // Агент сам сообщает, есть ли вход (claude-agent-acp): плашка «нужен вход» сразу, без хода.
      const auth = authState(e.method, e.params)
      if (auth !== null) {
        if (c.needsLogin !== !auth) {
          c.needsLogin = !auth
          this.host.changed()
        }
        return
      }
      if (e.method !== "session/update") return
      const sid = typeof e.params.sessionId === "string" ? e.params.sessionId : null
      if (!sid) return
      const key = sessionKey(agent, sid)
      const chat = this.host.openChat(key)
      const update = obj(e.params.update)
      if (update.sessionUpdate === "session_info_update" && typeof update.title === "string") {
        c.sessions = c.sessions.map((x) => (x.sessionId === sid ? { ...x, title: update.title as string } : x))
        this.host.retitle(key)
      }
      if (chat) chat.state = applyUpdate(chat.state, update, chat.loading)
      // Повтор истории: лента его не рисует (см. `ChatView`), перерисовка один раз в конце `open`.
      if (!chat?.loading) this.host.changed()
    })
    this.ctx.agents.onRequest(agent, (r) => this.onRequest(c, r))
  }

  private onRequest(c: AgentConn, r: AgentRequest) {
    const chatOf = () => this.host.openChat(sessionKey(c.id, typeof r.params.sessionId === "string" ? r.params.sessionId : ""))
    if (r.method === "session/request_permission") {
      const chat = chatOf()
      const options = (Array.isArray(r.params.options) ? r.params.options : []).map(obj).map((o) => ({
        optionId: String(o.optionId ?? ""),
        name: String(o.name ?? o.optionId ?? ""),
        kind: String(o.kind ?? ""),
      }))
      if (!chat || options.length === 0) {
        void this.ctx.agents.respond(c.id, r.id, { result: { outcome: { outcome: "cancelled" } } }).catch(() => {})
        return
      }
      const call = obj(r.params.toolCall)
      const tool = String(obj(obj(call._meta).claudeCode).toolName ?? call.name ?? "")
      chat.permissions = [...chat.permissions, { requestId: r.id, title: String(call.title ?? ""), options, ...(tool ? { tool } : {}) }]
      this.host.changed()
      return
    }
    if (r.method === "elicitation/create") {
      const chat = chatOf()
      const form = parseForm(r.params)
      if (chat && form) {
        chat.forms = [...chat.forms, { ...form, requestId: r.id }]
        this.host.changed()
        return
      }
    }
    // Показать нельзя (не форма, сложная схема, нет чата сессии): отказ, чтобы агент не ждал.
    void this.ctx.agents.respond(c.id, r.id, { result: { action: "cancel" } }).catch(() => {})
  }
}

