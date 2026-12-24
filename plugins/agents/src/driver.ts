/**
 * Драйвер агента: протокол одного вида агентов (ACP, позже Hermes) за общим интерфейсом.
 * Состояние плагина (вкладки, дерево, отметки прочтения, очередь сообщений) держит `AgentsStore`;
 * драйвер запускает агента, читает его сессии, переводит события в общую модель чата и выполняет
 * действия над сессией. Возможность, которой у драйвера нет, интерфейс не показывает.
 */
import type { AgentInfo, AgentStatus, ConfirmAnchor } from "@nakama/plugin-api"

import type { AcpChat, AcpConfigOption, AcpForm, AcpSession } from "@nakama/agent-chat/acp-chat.ts"
import type { Attachment, CompletionItem, CompletionToken, Item, Question, UserItem } from "@nakama/agent-chat/chat-model.ts"
import type { ComposerHost } from "@nakama/agent-chat/composer.tsx"
import type { AgentFiles } from "@nakama/agent-chat/files.ts"
import type { TreeProject } from "@nakama/agent-chat/session-tree.ts"

/** Сессия из списка агента; у Hermes и источник, ветка, закрепление и ход. */
export interface AgentSession extends AcpSession {
  /** Внешний источник (`cron`, `telegram`…); у сессий самого агента нет. */
  source?: string
  /** Родитель ветки. */
  parent?: string
  /** Закреплена у самого агента (Hermes). */
  pinned?: boolean
  /** Идёт ход (по списку агента, без открытого чата). */
  running?: boolean
}

/** Вопрос агента о разрешении (`session/request_permission`): варианты агента. */
export interface Permission {
  requestId: string
  title: string
  options: { optionId: string; name: string; kind: string }[]
  /** Имя инструмента (`mcp__nakama-tasks__task_complete`), если агент его прислал. */
  tool?: string
}

/** Форма агента (`elicitation/create`): поля по схеме, ответ: `answerForm`. */
export interface Form extends AcpForm {
  requestId: string
}

export interface Chat {
  state: AcpChat
  /** Идёт загрузка истории (у ACP: события повтора `session/load`). */
  loading: boolean
  /**
   * Что лента показывает, пока идёт загрузка: пусто у новой загрузки, прежняя лента у перезагрузки
   * с `keep`. История рисуется один раз целиком, а не растёт на глазах, таща ленту вниз.
   */
  held?: Item[]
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
  /** Курсор более ранней страницы истории (Hermes); `null`: история целиком. */
  olderCursor: string | null
  loadingOlder: boolean
}

/** Сообщение, отправленное во время хода: ждёт в плагине и уходит агенту следующим ходом. */
export interface QueuedPrompt {
  item: UserItem
  prompt: PreparedPrompt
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
  sessions: AgentSession[] = []
  /** Проекты агента (Hermes): имена и вид групп дерева для папок этой машины. */
  projects: TreeProject[] = []
  sessionsLoading = false
  sessionsError: string | null = null
  /** Идущее чтение списка сессий: открытие сессии ждёт его, а не запускает второе. */
  sessionsReady: Promise<void> | null = null
  wired = false
  /** Связь потеряна, агент подключается заново (Hermes): плашка «Переподключение…», а не «Запуск…». */
  reconnecting: { reason: string | null } | null = null
  /** Hermes подключения старше этой версии nakama (часть функций недоступна): версия или пусто. */
  outdated: { version: string | null } | null = null

  constructor(id: string) {
    this.id = id
  }

  get connected() {
    return this.status?.state === "connected"
  }

  /** Сброс после перезапуска или смены записи: прежние сессии и состояние не действуют. */
  reset() {
    this.status = null
    this.reconnecting = null
    this.outdated = null
    this.connectError = null
    this.needsLogin = false
    this.sessions = []
    this.projects = []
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
  /** Чат сессии (заводится, если его нет). */
  chat(key: string): Chat
  /** Процесс агента завершился: открытые сессии жили в нём, новый процесс поднимет их заново. */
  lost(agent: string): void
  /** История сессии заново (после сжатия, отката). */
  reopen(key: string, keep?: boolean): Promise<void>
  /** Просьба команды к окну чата: текст в поле ввода или окно выбора модели. */
  requestUi(key: string, kind: "prefill" | "model", text?: string): void
  /** Поиск по сессиям слева. */
  setQuery(q: string): void
  /** Форма новой сессии с папкой (`agent`: выбран в форме). */
  newIn(cwd: string, agent?: string): void
  /** Новая сессия агента; ответ: ключ. */
  newSession(agent: string, cwd: string, title?: string): Promise<string | null>
  openTab(key: string): void
  setConfig(key: string, configId: string, value: string): Promise<void>
  /** `fresh`: список, прочитанный после правки (идущее чтение могло начаться до неё). */
  refreshSessions(agent: string, fresh?: boolean): Promise<void>
  changed(): void
  toastError(e: unknown): void
}

/**
 * Сессия задачи очереди: MCP-сервер `nakama-tasks` (запись собирает ядро, поле `nakamaTasks`
 * параметров ACP). Агент без своих MCP-серверов (pi) получает сессию без него: исход тогда только
 * через `result.json`.
 */
export interface SessionExtra {
  tasks?: { project: string; task: string; attempt: number; tools: "worker" | "planner" }
}

/** Сообщение, собранное драйвером: блоки для агента и что показать в пузыре. */
export interface PreparedPrompt {
  prompt: object[]
  images: string[]
  files: string[]
  /** Текст и вложения как есть (драйвер отправляет их сам во время хода). */
  text: string
  attachments: Attachment[]
}

export interface AgentDriver {
  /**
   * Очередь сообщений держит сам агент (Hermes: сообщение во время хода уходит сразу и ждёт у
   * него; ход виден по событиям). Иначе очередь у плагина и ход длится, пока идёт `turn`.
   */
  readonly ownQueue: boolean
  /** Файлы ответа (картинки, текст, открыть программой): только там, где их разрешает ядро. Один объект на агента. */
  files(agent: string): AgentFiles
  /** Скрепка и буфер обмена поля ввода (выбранное читает ядро для этого агента). */
  picker(agent: string): Pick<ComposerHost, "pickFiles" | "clipboardImage" | "clipboardFiles">
  openFile(agent: string, path: string): Promise<void>

  /** Запуск или подключение (не одобрен: диалог ядра); статус пишется в `c.status`. */
  start(c: AgentConn): Promise<void>
  stop(agent: string): Promise<void>
  /** Список сессий (и проекты агента в `c.projects`). */
  listSessions(c: AgentConn): Promise<AgentSession[]>
  /** История сессии в `chat.state`. */
  load(c: AgentConn, sid: string, session: AgentSession, chat: Chat): Promise<void>
  /**
   * Сессия у агента. `config`: выбранное в форме новой сессии (`id` настройки → значение из
   * `formConfig`); агент, у которого формы нет, его не получает.
   */
  create(c: AgentConn, cwd: string, title?: string, config?: Record<string, string>, extra?: SessionExtra): Promise<{ sessionId: string; state: AcpChat }>
  /**
   * Настройки, которые можно выбрать до создания сессии (модель, рассуждения: Hermes); `currentValue`:
   * что будет без выбора (модель профиля). Нет (ACP: настройки приходят только с сессией): строки нет.
   */
  formConfig?(agent: string): AcpConfigOption[] | null
  /** Блоки сообщения; `null`: отправить нельзя (причину драйвер уже показал). */
  prepare(c: AgentConn, text: string, attachments: Attachment[]): Promise<PreparedPrompt | null>
  /**
   * Файл с телефона (байты, base64) вложением сообщения в сессии с папкой `cwd`. ACP: файл
   * пишется в `<cwd>/.nakama/inbox/<день>/` через ядро и уходит агенту ссылкой; Hermes: байтами,
   * gateway кладёт его в папку сессии сам.
   */
  attachFile(agent: string, cwd: string, name: string, base64: string): Promise<Attachment>
  /**
   * Сообщение `item` в ленту и ход: у `ownQueue` до приёма агентом, иначе до конца хода.
   * `how: "queue"`: во время хода явно в очередь (кнопка), иначе по `busyMode`.
   */
  turn(c: AgentConn, sid: string, chat: Chat, item: UserItem, prompt: PreparedPrompt, how?: "queue"): Promise<void>
  cancel(c: AgentConn, sid: string): Promise<void>
  /** Настройка сессии (модель, уровень, режим); ответ: как применить ответ агента к чату (события во время запроса не теряются). */
  setConfig(c: AgentConn, sid: string, configId: string, value: string): Promise<(chat: AcpChat) => AcpChat>
  deleteSession(c: AgentConn, sid: string): Promise<void>
  canFork(c: AgentConn): boolean
  /** Ветка всей сессии: id новой сессии. */
  fork(c: AgentConn, sid: string, cwd: string): Promise<string>
  complete(c: AgentConn, sid: string, chat: AcpChat, cwd: string | null, token: CompletionToken): Promise<{ items: CompletionItem[]; replaceFrom: number | null }>
  answerPermission(c: AgentConn, requestId: string, optionId: string | null): Promise<void>
  answerForm(c: AgentConn, form: Form, answer: Record<string, string | boolean> | "decline" | "cancel"): Promise<boolean>
  /**
   * Ответ на вопрос из `state.questions` (Hermes: разрешение команды `choice` или пакет clarify
   * `answers`, `null`: отказ). Вопрос уже закрыт: `AgentError("not_found")`.
   */
  /**
   * Имя, закрепление и архив хранит агент (Hermes); без этого имя и закрепление держит плагин в
   * своих настройках, архива нет.
   */
  sessionOps(agent: string): { rename: boolean; pin: boolean; archive: boolean }
  renameSession(c: AgentConn, sid: string, title: string): Promise<void>
  pinSession(c: AgentConn, sid: string, pinned: boolean): Promise<void>
  archiveSession(c: AgentConn, sid: string): Promise<void>
  /** Более ранняя страница истории в начало ленты (по `chat.olderCursor`). */
  loadOlder(c: AgentConn, sid: string, chat: Chat): Promise<void>
  /** Откат к сообщению и ветка от ответа (Hermes); у ACP только ветка всей сессии (`canFork`). */
  canRewind(agent: string): boolean
  /**
   * Откат к сообщению: `rerun` отправить заново, `edit` текст в поле; с ответа: «Ответить заново».
   * `anchor`: кнопка, у которой спросить подтверждение поповером (из меню: диалог).
   */
  rewindTo(c: AgentConn, sid: string, itemId: string, mode: "rerun" | "edit", anchor?: ConfirmAnchor): Promise<void>
  /** Ветка от ответа `itemId`; `false`: агент так не умеет (у ACP ветка всей сессии, `fork`). */
  branchFrom(c: AgentConn, sid: string, itemId: string): Promise<boolean>
  /** Убрать сообщение из очереди агента (`ownQueue`): пузырь с отметкой «в очереди». */
  cancelQueued(c: AgentConn, sid: string, item: UserItem): Promise<void>
  /**
   * Ход, потерянный при перезапуске агента (Hermes: `pending` со статусом `unknown`): отбросить его,
   * чтобы очередь пошла дальше (ввод не повторяется). Нет метода: агент так не теряет ходы.
   */
  discardLost?(c: AgentConn, sid: string, chat: Chat): Promise<void>
  /** Ещё раз проверить задачу потерянного хода, которая, возможно, ещё идёт; `unverified`: проверка ничего не дала. */
  recheckLost?(c: AgentConn, sid: string, chat: Chat): Promise<"alive" | "dead" | "unverified">
  /**
   * Что сделает Enter во время хода (`ownQueue`): `queue`: в очередь, `steer`: поправка к ходу
   * после текущего инструмента, `interrupt`: сообщение ходу на ближайшей границе. Для подсказки поля.
   */
  busyMode(agent: string, sid: string): "queue" | "steer" | "interrupt"
  answerQuestion(c: AgentConn, sid: string, q: Question, answer: { choice: string } | { answers: Record<string, string | null> | null }): Promise<void>
  loginMethods(agent: string): { id: string; name: string; command: string }[]
  login(agent: string, method?: string): Promise<void>
  /** Ошибка значит «нужен вход»: ставит `c.needsLogin`; `true`: это была такая ошибка. */
  checkAuth(c: AgentConn, e: unknown): boolean
}
