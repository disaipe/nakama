/**
 * Слэш-команды Hermes и действия с сообщениями (откат, «Ответить заново», ветка): общий код плагина
 * hermes и драйвера Hermes плагина agents. Окно (вкладки, поле ввода, окно модели, поиск) отдаёт
 * хост; команды пишут строки ответа (`notice`) в ленту сессии.
 */
import { HermesError, type ConfirmAnchor, type HermesEvent } from "@nakama/plugin-api"

import type { CompletionItem, Item } from "../chat-model.ts"
import { describeHermesError, mutateSession, type HermesRequest } from "./client.ts"
import { branchThrough, findUserRow, questionOf, userOrdinal } from "./message-actions.ts"
import type { ChatState } from "./model.ts"
import {
  completionKind,
  EMPTY_CATALOG,
  parseCatalog,
  parseDispatch,
  planSlash,
  preview,
  retryText,
  rollbackRequest,
  slashBubble,
  undoCount,
  userDisplayText,
  userTurnFromEnd,
  type SlashCatalog,
  type SlashPlan,
  type SnapshotRow,
} from "./slash.ts"

/** `/compress`: ждать ответа (вызов модели) и сколько раз повторить тот же запрос, если не дождались. */
const COMPRESS_TIMEOUT_MS = 600_000
const COMPRESS_RETRIES = 3

const str = (v: unknown): string => (typeof v === "string" ? v : v == null ? "" : String(v))
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {})

/** Первая строка без Markdown-шума, для уведомления. */
export const oneLine = (text: string) => {
  const line = text.replace(/[`*_#>]/g, "").split("\n").map((l) => l.trim()).find(Boolean) ?? ""
  return line.length > 140 ? `${line.slice(0, 139)}…` : line
}

type Tone = "info" | "error"

/** Что команды просят у окна и подключения. id сессии: id Hermes. */
export interface CommandHost {
  request: HermesRequest
  t: (key: string, options?: Record<string, unknown>) => string
  /** Состояние чата сессии (открытого или заведённого для ответа команды). */
  state(id: string): ChatState
  /** Заменить состояние чата сессии и перерисовать. */
  setState(id: string, state: ChatState): void
  /** Чат сессии открыт (ответ фоновой задачи без чата не нужен). */
  isOpen(id: string): boolean
  /** История заново (после сжатия и отката). */
  reload(id: string): Promise<void>
  /** Ход: `shown` в пузыре, `body` агенту. */
  sendPrompt(id: string, shown: string, body: string): Promise<void>
  interrupt(id: string): Promise<void>
  titleOf(id: string): string
  cwdOf(id: string): string | undefined
  confirm(options: { title: string; description: string; confirmLabel: string; danger?: boolean; anchor?: ConfirmAnchor }): Promise<boolean>
  /** Текст в поле ввода сессии (`/undo`, «Изменить»). */
  prefill(id: string, text: string): void
  /** Окно выбора модели (`/model` без аргумента). */
  pickModel(id: string): void
  setModel(id: string, model: string, provider: string): Promise<void>
  /** Поиск по сессиям слева (`/sessions`). */
  search(query: string): void
  /** `/new`: с названием сразу сессия, без: форма новой сессии. */
  newSession(cwd: string | undefined, title: string): Promise<void>
  /** Новая ветка `child` от `parent`: в дерево сразу и открыть. */
  openBranch(parent: string, child: string): void
  /** `/profile`: `false`: нет такого профиля. */
  switchProfile?(name: string): boolean
  /** Уведомление (конец `/bg`). */
  notify?(id: string, title: string, body: string, kind: "success" | "error"): void
}

export class HermesCommands {
  catalog: SlashCatalog = EMPTY_CATALOG
  private readonly host: CommandHost
  private readonly sideTasks = new Map<string, { session: string; notice: string; command: string; kind: "btw" | "bg" }>()

  constructor(host: CommandHost) {
    this.host = host
  }

  async refreshCatalog() {
    try {
      this.catalog = parseCatalog(await this.host.request("commands.catalog", {}, { timeoutMs: 30_000 }))
    } catch {
      // Без каталога синонимы не распознаются, команды всё равно уходят в Hermes.
    }
  }

  /** Строка ответа команды в ленте; ключ: чтобы заменить её потом (`setNotice`). */
  addNotice(id: string, text: string, tone: Tone = "info"): string {
    const s = this.host.state(id)
    const key = crypto.randomUUID()
    this.host.setState(id, { ...s, items: [...s.items, { kind: "notice", id: key, text, tone }] })
    return key
  }

  notice(id: string, text: string, tone: Tone = "info"): void {
    this.addNotice(id, text, tone)
  }

  /** Заменить строку ответа (ответ `/btw`, `/bg` на месте «отвечаю…»); нет её: добавить. */
  setNotice(id: string, key: string, text: string, tone: Tone = "info") {
    if (!this.host.isOpen(id)) return
    const s = this.host.state(id)
    const i = s.items.findIndex((it) => it.kind === "notice" && it.id === key)
    if (i < 0) return void this.notice(id, text, tone)
    const items: Item[] = [...s.items]
    items[i] = { kind: "notice", id: key, text, tone }
    this.host.setState(id, { ...s, items })
  }

  /** Подсказки `complete.slash`: внешние функции Hermes desktop не предлагать, команды следующих этапов с пометкой. */
  completions(items: CompletionItem[]): CompletionItem[] {
    return items.flatMap((item) => {
      const kind = completionKind(item.display, this.catalog)
      return kind === "hide" ? [] : kind === "later" ? [{ ...item, meta: `${this.host.t("slash.later.meta")} · ${item.meta}` }] : [item]
    })
  }

  /** Команда этого окна или Hermes: план по каталогу; `null`: не команда, обычное сообщение. */
  plan(text: string): SlashPlan | null {
    return planSlash(text.trim(), this.catalog)
  }

  /** Команда в форме новой сессии: выполнить без сессии, если можно (`false`: нужна сессия). */
  draftCommand(text: string): boolean {
    const plan = this.plan(text)
    if (plan?.kind !== "local") return false
    if (plan.action === "sessions") {
      this.host.search(plan.arg)
      return true
    }
    if (plan.action === "profile") return this.host.switchProfile?.(plan.arg) ?? false
    // /new и /stop в пустой форме ничего не меняют.
    return plan.action === "new" || plan.action === "stop"
  }

  /** Слэш-команда: своё действие окна или `slash.exec` и ответ по его типу. */
  async run(id: string, command: string, plan: SlashPlan, depth = 0): Promise<void> {
    const t = this.host.t
    if (plan.kind === "local") return this.runLocal(id, command, plan)
    if (plan.kind === "later") return this.notice(id, t("slash.later", { name: plan.name }))
    if (plan.kind === "absent") return this.notice(id, t("slash.absent", { name: plan.name }))
    let raw: unknown
    try {
      raw = await this.host.request<Record<string, unknown>>("slash.exec", { session_id: id, command }, { timeoutMs: 120_000 })
    } catch (e) {
      return this.notice(id, `${command}: ${this.slashError(plan.name, e)}`, "error")
    }
    const d = parseDispatch(raw)
    if (d.type === "exec") return this.notice(id, `${command}${d.output ? `\n${d.output}` : ""}`)
    if (d.type === "alias") {
      const next = `/${d.target.replace(/^\//, "")}${plan.arg ? ` ${plan.arg}` : ""}`
      const nextPlan = planSlash(next, this.catalog)
      if (depth < 3 && nextPlan) return this.run(id, next, nextPlan, depth + 1)
      return this.notice(id, `${command}: ${t("slash.loop")}`, "error")
    }
    if (d.type !== "skill" && d.notice.trim()) this.notice(id, d.notice.trim())
    if (d.type === "prefill") return this.host.prefill(id, d.message)
    if (!d.message.trim()) return this.notice(id, `${command}: ${t("slash.empty")}`, "error")
    return this.host.sendPrompt(id, slashBubble(d, command), d.message)
  }

  /** Отказ Hermes понятным текстом: почему не здесь и что сделать вместо (`data.detail`). */
  private slashError(name: string, e: unknown): string {
    const t = this.host.t
    if (!(e instanceof HermesError) || e.reason !== "unsupported_command") return describeHermesError(e)
    const where = this.catalog.surface[name]
    const detail = typeof e.gateway?.data?.detail === "string" ? e.gateway.data.detail : ""
    const why = where && ["terminal", "composer-voice", "messaging"].includes(where) ? t(`slash.where.${where}`) : t("slash.unsupported")
    return detail ? `${why}\n${detail}` : why
  }

  /** Команды, которые выполняет окно (Hermes для сессии gateway их не выполняет). */
  private async runLocal(id: string, command: string, plan: Extract<SlashPlan, { kind: "local" }>) {
    const t = this.host.t
    switch (plan.action) {
      case "new":
        return this.host.newSession(this.host.cwdOf(id), plan.arg)
      case "stop": {
        await this.host.interrupt(id)
        // Как у Hermes: /stop останавливает и фоновые процессы этой сессии (кнопка «Остановить»: только ход).
        try {
          const r = await this.host.request<{ killed?: number }>("process.stop", { session_id: id })
          if (r.killed) this.notice(id, `${command}\n${t("slash.killed", { count: r.killed })}`)
        } catch {
          // Старый Hermes без process.stop: ход всё равно остановлен.
        }
        return
      }
      case "compress":
        return this.compress(id, command, plan.arg)
      case "branch":
        return this.branch(id, command, plan.arg)
      case "undo":
      case "retry":
        return this.rewind(id, command, plan.action, plan.arg)
      case "steer":
        return this.steer(id, command, plan.arg)
      case "btw":
      case "bg":
        return this.side(id, command, plan.action, plan.arg)
      case "rollback":
        return this.rollback(id, command, plan.arg)
      case "agents":
        return this.agents(id, command)
      case "model": {
        if (!plan.arg) return this.host.pickModel(id)
        const m = /^(.*?)(?:\s+--provider[\s=]+(\S+))?\s*$/.exec(plan.arg)
        return this.host.setModel(id, (m?.[1] ?? plan.arg).trim(), m?.[2] ?? "")
      }
      case "sessions":
        return this.host.search(plan.arg)
      case "queue": {
        const word = plan.arg.split(/\s+/)[0]?.toLowerCase() ?? ""
        if (!plan.arg || ["list", "edit", "rm", "move", "clear", "add"].includes(word)) {
          return this.notice(id, `${command}\n${t("slash.queueHint")}`)
        }
        return this.host.sendPrompt(id, plan.arg, plan.arg)
      }
      case "profile":
        if (!this.host.switchProfile?.(plan.arg)) this.notice(id, `${command}: ${t("slash.noProfile", { name: plan.arg })}`, "error")
        return
    }
  }

  /** Отказ команды: «сессия занята»: что сделать, остальное: как есть. */
  private commandError(e: unknown): string {
    if (!(e instanceof HermesError) || e.reason !== "session_busy") return describeHermesError(e)
    return this.host.t(e.gateway?.data?.field === "compression" ? "slash.busyCompressing" : "slash.busy")
  }

  private failed(id: string, command: string, e: unknown) {
    this.notice(id, `${command}: ${this.commandError(e)}`, "error")
  }

  /**
   * `/compress [тема | --preview | here N]`: сжать контекст (вызов модели: долго); аргумент разбирает
   * Hermes. История заново: сжатое уходит в пересказ.
   */
  private async compress(id: string, command: string, focus: string) {
    const t = this.host.t
    const wait = this.addNotice(id, `${command}\n${t("slash.compressing")}`)
    let r: Record<string, unknown>
    try {
      r = await this.compressRequest(id, focus, () => this.setNotice(id, wait, `${command}\n${t("slash.compressPending")}`))
    } catch (e) {
      this.setNotice(id, wait, `${command}: ${this.commandError(e)}`, "error")
      return
    }
    if (str(r.status) === "pending") return this.setNotice(id, wait, `${command}\n${str(r.message) || t("slash.compressPending")}`)
    // `--preview`: только отчёт, ничего не записано.
    if (str(r.status) === "preview") return this.setNotice(id, wait, [command, ...(Array.isArray(r.lines) ? r.lines.map(str) : [])].join("\n"))
    const sum = obj(r.summary)
    const lines = [str(sum.headline), str(sum.token_line), str(sum.note)].filter(Boolean)
    if (str(r.status) === "noop") return this.setNotice(id, wait, `${command}\n${lines.join("\n")}`)
    // Сжатое уходит в пересказ: история заново (строка «сжимаю…» при этом исчезает).
    await this.host.reload(id)
    this.notice(id, `${command}\n${lines.join("\n")}`)
  }

  /**
   * Сжатие с повтором: ответа нет в срок или соединение пропало: тот же запрос (тот же
   * `request_id`) ещё раз. Gateway не сожмёт дважды: повтор ждёт идущее сжатие и возвращает его итог.
   */
  private async compressRequest(id: string, focus: string, onWait: () => void): Promise<Record<string, unknown>> {
    const snap = await this.host.request<Record<string, unknown>>("session.resume", { session_id: id, omit_messages: true })
    const frame = {
      session_id: id,
      request_id: crypto.randomUUID(),
      expected_revision: snap.revision ?? 0,
      expected_generation: snap.execution_generation ?? null,
      operation: "compress",
      payload: focus ? { focus } : {},
    }
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.host.request<Record<string, unknown>>("session.mutate", frame, { timeoutMs: COMPRESS_TIMEOUT_MS })
      } catch (e) {
        const unknown = e instanceof HermesError && (e.code === "timeout" || e.code === "disconnected")
        if (!unknown || attempt >= COMPRESS_RETRIES) throw e
        onWait()
      }
    }
  }

  /** `/branch [название]`: копия разговора новой сессией, в новой вкладке. */
  private async branch(id: string, command: string, title: string) {
    try {
      const r = await mutateSession(this.host.request, id, "branch", title ? { title } : {})
      const child = str(r.branched_session_id)
      if (!child) throw new Error("no branched_session_id")
      this.notice(id, `${command}\n${this.host.t("slash.branched", { title: title || this.host.titleOf(id) })}`)
      this.host.openBranch(id, child)
    } catch (e) {
      this.failed(id, command, e)
    }
  }

  /**
   * `/undo [N]` и `/retry`: откатить N-й с конца ход пользователя (`session.mutate rewind`) по снимку
   * Hermes. `/undo` кладёт убранное сообщение в поле ввода, `/retry` отправляет его заново.
   */
  private async rewind(id: string, command: string, intent: "undo" | "retry", arg: string) {
    const t = this.host.t
    const n = intent === "retry" ? 1 : undoCount(arg)
    if (n == null) return void this.notice(id, `${command}\n${t("slash.undoUsage")}`)
    const nothing = t(intent === "retry" ? "slash.retryNothing" : "slash.undoNothing")
    try {
      const snap = await this.host.request<{ messages?: SnapshotRow[] }>("session.resume", { session_id: id }, { timeoutMs: 60_000 })
      const target = userTurnFromEnd(Array.isArray(snap.messages) ? snap.messages : [], n)
      if (!target) return void this.notice(id, `${command}\n${nothing}`)
      const again = intent === "retry" ? retryText(target.content) : null
      if (intent === "retry" && again === null) return void this.notice(id, `${command}\n${t("slash.retryUnsupported")}`)
      if (intent === "retry" && !again) return void this.notice(id, `${command}\n${nothing}`)
      const r = await mutateSession(this.host.request, id, "rewind", { target_message_id: target.row_id })
      const count = Number(r.rewound_count ?? 0)
      if (str(r.status) === "nothing" || count <= 0) return void this.notice(id, `${command}\n${nothing}`)
      await this.host.reload(id)
      if (intent === "retry") return this.host.sendPrompt(id, userDisplayText(again!), again!)
      const removed = obj(r.target_message)
      const text = typeof removed.content === "string" ? removed.content : (retryText(removed.content) ?? "")
      if (text.trim()) this.host.prefill(id, text)
      // Файлы /undo не трогает: Hermes называет изменённые за эти ходы и подсказывает /rollback.
      const hint = await this.undoHint(id, removed)
      this.notice(id, [command, t("slash.undid", { count }), hint].filter(Boolean).join("\n"))
    } catch (e) {
      this.failed(id, command, e)
    }
  }

  /**
   * Откат к сообщению человека (кнопка у сообщения): всё после него уходит из разговора;
   * `rerun`: сообщение отправляется заново, `edit`: его текст в поле ввода. С ответа агента то же
   * от ответа агента («Ответить заново»): откат к вопросу, на который он отвечал. `anchor`: кнопка,
   * у которой спросить подтверждение поповером (из меню: диалог).
   */
  async rewindTo(id: string, itemId: string, mode: "rerun" | "edit", anchor?: ConfirmAnchor) {
    const t = this.host.t
    const state = this.host.state(id)
    if (state.running) return
    const items = state.items
    const at = items.findIndex((it) => it.id === itemId)
    const retry = items[at]?.kind === "assistant"
    const index = retry ? questionOf(items, at) : at
    const label = t(retry ? "msg.retry" : mode === "rerun" ? "msg.rewind" : "msg.rewindEdit")
    if (index < 0 || userOrdinal(items, index) == null) return void this.notice(id, `${label}: ${t("msg.notFound")}`, "error")
    const ok = await this.host.confirm({
      title: t(retry ? "msg.retryTitle" : "msg.rewindTitle"),
      description: t(mode === "rerun" ? "msg.rewindBody" : "msg.rewindEditBody"),
      confirmLabel: t(mode === "rerun" ? "msg.rewindConfirm" : "msg.rewindEditConfirm"),
      danger: true,
      anchor,
    })
    if (!ok || this.host.state(id).running) return
    try {
      const snap = await this.host.request<{ messages?: SnapshotRow[] }>("session.resume", { session_id: id }, { timeoutMs: 60_000 })
      // Окно могло измениться, пока шло подтверждение: искать по свежему списку.
      const now = this.host.state(id).items
      const fresh = now.indexOf(items[index])
      const target = fresh < 0 ? null : findUserRow(Array.isArray(snap.messages) ? snap.messages : [], now, fresh)
      if (!target) return void this.notice(id, `${label}: ${t("msg.notFound")}`, "error")
      const again = retryText(target.content)
      if (mode === "rerun" && !again) return void this.notice(id, `${label}: ${t("slash.retryUnsupported")}`, "error")
      const r = await mutateSession(this.host.request, id, "rewind", { target_message_id: target.row_id })
      if (str(r.status) === "nothing" || Number(r.rewound_count ?? 0) <= 0) return void this.notice(id, `${label}: ${t("msg.notFound")}`, "error")
      await this.host.reload(id)
      if (mode === "rerun") return this.host.sendPrompt(id, userDisplayText(again!), again!)
      const removed = obj(r.target_message)
      const text = typeof removed.content === "string" ? removed.content : (retryText(removed.content) ?? again ?? "")
      if (text.trim()) this.host.prefill(id, text)
      const hint = await this.undoHint(id, removed)
      this.notice(id, [t("msg.rewound", { count: Number(r.rewound_count) }), hint].filter(Boolean).join("\n"))
    } catch (e) {
      this.notice(id, `${label}: ${this.commandError(e)}`, "error")
    }
  }

  /** Ветка от ответа агента (кнопка у сообщения): разговор до этого ответа новой сессией в новой вкладке. */
  async branchFrom(id: string, itemId: string) {
    const t = this.host.t
    const label = t("msg.branch")
    try {
      const snap = await this.host.request<{ messages?: SnapshotRow[] }>("session.resume", { session_id: id }, { timeoutMs: 60_000 })
      const items = this.host.state(id).items
      const through = branchThrough(Array.isArray(snap.messages) ? snap.messages : [], items, items.findIndex((it) => it.id === itemId))
      if (through === undefined) return void this.notice(id, `${label}: ${t("msg.notFound")}`, "error")
      const r = await mutateSession(this.host.request, id, "branch", through == null ? {} : { through_message_id: through })
      const child = str(r.branched_session_id)
      if (!child) throw new Error("no branched_session_id")
      this.notice(id, t("slash.branched", { title: this.host.titleOf(id) }))
      this.host.openBranch(id, child)
    } catch (e) {
      this.notice(id, `${label}: ${this.commandError(e)}`, "error")
    }
  }

  /** Подсказка Hermes после отката: какие файлы менялись в убранных ходах и как вернуть (`/rollback`). */
  private async undoHint(id: string, removed: Record<string, unknown>): Promise<string> {
    if (typeof removed.timestamp !== "number") return ""
    const listed = await this.host
      .request<{ undo_hint?: { text?: string } | null }>("rollback.list", {
        session_id: id,
        undo_since: removed.timestamp,
        ...(typeof removed.id === "number" ? { undo_message_id: removed.id } : {}),
      })
      .catch(() => null)
    return listed?.undo_hint?.text ?? ""
  }

  /** `/steer <текст>`: поправка идущему ходу; хода нет, следующим сообщением. */
  private async steer(id: string, command: string, text: string) {
    const t = this.host.t
    if (!text) return void this.notice(id, `${command}\n${t("slash.steerUsage")}`)
    if (!this.host.state(id).running) {
      this.notice(id, `${command}\n${t("slash.steerNext")}`)
      return this.host.sendPrompt(id, text, text)
    }
    try {
      const snap = await this.host.request<Record<string, unknown>>("session.resume", { session_id: id, omit_messages: true })
      const r = await this.host.request<{ status?: string }>("session.steer", { session_id: id, text, execution_generation: snap.execution_generation ?? 0 })
      if (r.status === "queued" || r.status === "redirected") return void this.notice(id, `${command}\n${t("slash.steered", { text: preview(text) })}`)
    } catch (e) {
      if (!(e instanceof HermesError && e.reason === "stale_generation")) return this.failed(id, command, e)
    }
    // Ход кончился раньше, чем поправка дошла: слова следующим сообщением.
    this.notice(id, `${command}\n${t("slash.steerNext")}`)
    return this.host.sendPrompt(id, text, text)
  }

  /** `/btw <вопрос>` и `/bg <задача>`: отдельный агент; ответ придёт событием и встанет на место строки «отвечаю…». */
  private async side(id: string, command: string, kind: "btw" | "bg", text: string) {
    const t = this.host.t
    if (!text) return void this.notice(id, `${command}\n${t(kind === "btw" ? "slash.btwUsage" : "slash.bgUsage")}`)
    const key = this.addNotice(id, `${command}\n${t(kind === "btw" ? "slash.btwAsked" : "slash.bgStarted")}`)
    try {
      const r = await this.host.request<{ task_id?: string }>(kind === "btw" ? "prompt.btw" : "prompt.background", { session_id: id, text })
      if (r.task_id) this.sideTasks.set(r.task_id, { session: id, notice: key, command, kind })
    } catch (e) {
      this.setNotice(id, key, `${command}: ${describeHermesError(e)}`, "error")
    }
  }

  /** Ответ `/btw` или `/bg` (событие `btw.complete`/`background.complete` сессии, из которой их задали). */
  sideDone(id: string, e: HermesEvent) {
    if (e.type !== "btw.complete" && e.type !== "background.complete") return
    const p = obj(e.payload)
    const taskId = str(p.task_id)
    const task = this.sideTasks.get(taskId)
    this.sideTasks.delete(taskId)
    const bg = e.type === "background.complete"
    const command = task?.command ?? (bg ? "/bg" : `/btw ${str(p.question)}`.trim())
    const text = str(p.text)
    const failed = text.startsWith("error:")
    if (bg) this.host.notify?.(id, `${this.host.t("slash.bgDone")}: ${this.host.titleOf(id)}`, oneLine(text), failed ? "error" : "success")
    if (this.host.isOpen(id)) this.setNotice(id, task?.notice ?? "", `${command}\n${text}`, failed ? "error" : "info")
  }

  /** `/rollback`: точки отката файлов папки сессии: список, разница, восстановление. */
  private async rollback(id: string, command: string, arg: string) {
    const t = this.host.t
    const req = rollbackRequest(arg)
    if (!req) return void this.notice(id, `${command}\n${t("slash.rollbackUsage")}`)
    try {
      const r = obj(await this.host.request(req.method, { session_id: id, ...req.params }, { timeoutMs: 120_000 }))
      if (req.method === "rollback.list") {
        if (r.enabled === false) return void this.notice(id, `${command}\n${t("slash.checkpointsOff")}`)
        const rows = Array.isArray(r.checkpoints) ? r.checkpoints.map(obj) : []
        if (!rows.length) return void this.notice(id, `${command}\n${t("slash.checkpointsEmpty")}`)
        const list = rows.map((c, i) => `${i + 1}. \`${str(c.hash).slice(0, 8)}\` ${str(c.timestamp)} ${str(c.message)}`.trimEnd())
        return void this.notice(id, [command, t("slash.checkpointsHeader"), ...list, "", t("slash.checkpointsHint")].join("\n"))
      }
      if (req.method === "rollback.diff") {
        const body = [str(r.stat), str(r.diff)].filter(Boolean).join("\n")
        return void this.notice(id, `${command}\n${body ? `\`\`\`diff\n${body.replace(/\n$/, "")}\n\`\`\`` : t("slash.noDiff")}`)
      }
      if (!r.success) return void this.notice(id, `${command}\n${t("slash.rollbackFailed", { error: str(r.error) || str(r.reason) || "?" })}`, "error")
      const lines = [t("slash.restored", { hash: str(r.restored_to) }), str(r.reason)]
      if (r.history_removed) lines.push(t("slash.rewound", { count: r.history_removed }))
      // Полный откат убирает и ходы разговора: история заново.
      if (r.history_removed && !req.params.file_path) await this.host.reload(id)
      this.notice(id, [command, ...lines.filter(Boolean)].join("\n"))
    } catch (e) {
      this.failed(id, command, e)
    }
  }

  /** `/agents`: субагенты и фоновые процессы этой сессии. */
  private async agents(id: string, command: string) {
    const t = this.host.t
    try {
      const [subs, procs] = await Promise.all([
        this.host.request<{ subagents?: unknown[] }>("subagent.list", { session_id: id }),
        this.host.request<{ processes?: unknown[] }>("process.list", { session_id: id }),
      ])
      const subagents = (Array.isArray(subs.subagents) ? subs.subagents : []).map(obj)
      const running = (Array.isArray(procs.processes) ? procs.processes : []).map(obj).filter((p) => !p.status || p.status === "running")
      if (!subagents.length && !running.length) return void this.notice(id, `${command}\n${t("slash.agentsEmpty")}`)
      const lines: string[] = [command]
      if (subagents.length) {
        lines.push(t("slash.subagents", { count: subagents.length }))
        for (const a of subagents) {
          const indent = "  ".repeat(Math.max(0, Number(a.depth ?? 1) - 1))
          const tools = a.tool_count ? ` · ${t("slash.toolCalls", { count: a.tool_count })}` : ""
          lines.push(`${indent}- [${str(a.status) || "running"}] ${str(a.goal) || str(a.subagent_id)}${tools}`)
        }
      }
      if (running.length) {
        lines.push(t("slash.processes", { count: running.length }))
        for (const p of running) lines.push(`- \`${str(p.command)}\``)
      }
      this.notice(id, lines.join("\n"))
    } catch (e) {
      this.failed(id, command, e)
    }
  }
}
