/**
 * Драйвер агента: протокол одного вида агентов (ACP, позже Hermes) за общим интерфейсом.
 * Состояние плагина (вкладки, дерево, отметки прочтения, очередь сообщений) держит `AgentsStore`;
 * драйвер запускает агента, читает его сессии, переводит события в общую модель чата и выполняет
 * действия над сессией. Возможность, которой у драйвера нет, интерфейс не показывает.
 */
import type { AgentInfo, AgentStatus } from "@nakama/plugin-api"

import type { AcpChat, AcpForm, AcpSession } from "@nakama/agent-chat/acp-chat.ts"
import type { Attachment, CompletionItem, CompletionToken, UserItem } from "@nakama/agent-chat/chat-model.ts"
import type { AgentFiles } from "@nakama/agent-chat/files.ts"

/** Вопрос агента о разрешении (`session/request_permission`): варианты агента. */
export interface Permission {
  requestId: string
  title: string
  options: { optionId: string; name: string; kind: string }[]
}

/** Форма агента (`elicitation/create`): поля по схеме, ответ: `answerForm`. */
export interface Form extends AcpForm {
  requestId: string
}

export interface Chat {
  state: AcpChat
  /** Идёт загрузка истории (у ACP: события повтора `session/load`). */
  loading: boolean
  loaded: boolean
  error: string | null
  permissions: Permission[]
  forms: Form[]
  /**
   * Сообщения во время хода: ждут в плагине и уходят агенту по одному после конца хода (так их
   * пузырь встаёт в ленту в начале своего хода: события следующего хода могут прийти раньше
   * ответа на `session/prompt`, и очередь агента перемешала бы ответы).
   */
  queue: QueuedPrompt[]
}

/** Сообщение, отправленное во время хода: ждёт в плагине и уходит агенту следующим ходом. */
export interface QueuedPrompt {
  item: UserItem
  prompt: object[]
}

/** Подключение к одному агенту и его сессии. */
export class AgentConn {
  readonly id: string
  status: AgentStatus | null = null
  /** Ошибка запуска агента (не одобрен, нет программы, файл окружения). */
  connectError: string | null = null
  connecting = false
  /** Агент просит войти (решение 13 плана): отправка недоступна, плашка над полем ввода. */
  needsLogin = false
  sessions: AcpSession[] = []
  sessionsLoading = false
  sessionsError: string | null = null
  /** Идущее чтение списка сессий: открытие сессии ждёт его, а не запускает второе. */
  sessionsReady: Promise<void> | null = null
  wired = false

  constructor(id: string) {
    this.id = id
  }

  get connected() {
    return this.status?.state === "connected"
  }

  /** Сброс после перезапуска или смены записи: прежние сессии и состояние не действуют. */
  reset() {
    this.status = null
    this.connectError = null
    this.needsLogin = false
    this.sessions = []
    this.sessionsError = null
  }
}

/** Что драйвер берёт у хранилища плагина. */
export interface DriverHost {
  conn(agent: string): AgentConn
  /** Запись агента (имя, программа и аргументы для входа). */
  info(agent: string): AgentInfo | null
  /** Чат сессии, если он уже открыт (событиям закрытой сессии чат не заводится). */
  openChat(key: string): Chat | undefined
  cwdOf(key: string): string | null
  titleOf(key: string): string
  /** Имя сессии сменилось у агента: обновить вкладку. */
  retitle(key: string): void
  changed(): void
  toastError(e: unknown): void
}

/** Сообщение, собранное драйвером: блоки для агента и что показать в пузыре. */
export interface PreparedPrompt {
  prompt: object[]
  images: string[]
  files: string[]
}

export interface AgentDriver {
  /** Файлы ответа (картинки, текст, открыть программой): только там, где их разрешает ядро. */
  readonly files: AgentFiles
  pickFiles(title: string): Promise<string[]>
  clipboardImage(): Promise<string | null>
  clipboardFiles(): Promise<string[]>
  openFile(path: string): Promise<void>

  /** Запуск или подключение (не одобрен: диалог ядра); статус пишется в `c.status`. */
  start(c: AgentConn): Promise<void>
  stop(agent: string): Promise<void>
  listSessions(c: AgentConn): Promise<AcpSession[]>
  /** История сессии в `chat.state`. */
  load(c: AgentConn, sid: string, session: AcpSession, chat: Chat): Promise<void>
  create(c: AgentConn, cwd: string): Promise<{ sessionId: string; state: AcpChat }>
  /** Блоки сообщения; `null`: отправить нельзя (причину драйвер уже показал). */
  prepare(c: AgentConn, text: string, attachments: Attachment[]): Promise<PreparedPrompt | null>
  /** Ход до конца: сообщение `item` в ленту, ответ агента в `chat.state`. */
  turn(c: AgentConn, sid: string, chat: Chat, item: UserItem, prompt: object[]): Promise<void>
  cancel(c: AgentConn, sid: string): Promise<void>
  /** Настройка сессии (модель, уровень, режим); ответ: как применить ответ агента к чату (события во время запроса не теряются). */
  setConfig(c: AgentConn, sid: string, configId: string, value: string): Promise<(chat: AcpChat) => AcpChat>
  deleteSession(c: AgentConn, sid: string): Promise<void>
  canFork(c: AgentConn): boolean
  /** Ветка всей сессии: id новой сессии. */
  fork(c: AgentConn, sid: string, cwd: string): Promise<string>
  complete(c: AgentConn, chat: AcpChat, cwd: string | null, token: CompletionToken): Promise<{ items: CompletionItem[]; replaceFrom: number | null }>
  answerPermission(c: AgentConn, requestId: string, optionId: string | null): Promise<void>
  answerForm(c: AgentConn, form: Form, answer: Record<string, string | boolean> | "decline" | "cancel"): Promise<boolean>
  loginMethods(agent: string): { id: string; name: string; command: string }[]
  login(agent: string, method?: string): Promise<void>
  /** Ошибка значит «нужен вход»: ставит `c.needsLogin`; `true`: это была такая ошибка. */
  checkAuth(c: AgentConn, e: unknown): boolean
}
