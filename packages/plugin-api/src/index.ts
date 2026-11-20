/**
 * Контракт плагинов nakama.
 *
 * Плагин — CommonJS-модуль (`main.js`), который экспортирует по умолчанию результат
 * `definePlugin(...)`. Приложение выполняет его в своём окне и передаёт в `activate`
 * контекст `ctx` — единственный поддерживаемый способ что-то добавить в приложение.
 *
 * Во время выполнения этот модуль, `react`, `react/jsx-runtime` и `react-dom`
 * плагину отдаёт приложение (их нельзя включать в бандл плагина).
 */
import { useSyncExternalStore, type ComponentType } from "react"

export * from "./find.ts"

/** Версия контракта. Плагин указывает её в `manifest.json` → `apiVersion`. */
export const API_VERSION = 1

/** Отменяет регистрацию. Всё зарегистрированное через `ctx` ядро отменяет само при выключении плагина. */
export type Dispose = () => void

/** `manifest.json` в папке плагина. */
export interface PluginManifest {
  /** Совпадает с именем папки: `a-z`, `0-9`, `-`. */
  id: string
  name: string
  version: string
  apiVersion: number
  description?: string
  author?: string
}

/*
 * Подробное описание плагина — `README.md` в папке плагина (перевод — `README.<язык>.md`,
 * например `README.ru.md`). Приложение показывает его по кнопке «Подробнее» в менеджере
 * плагинов: GFM, картинки по относительным путям из папки плагина (png, jpg, gif, webp,
 * svg, avif) и по https. Сборка `@nakama/plugin-api/vite` копирует README*.md и папку `docs/`.
 */

export type IconComponent = ComponentType<{ className?: string }>

/** Текст или функция, которая его возвращает. Функцию ядро вызывает при каждой отрисовке —
 *  так заголовки следуют за языком: `title: () => ctx.i18n.t("menu")`. */
export type Label = string | (() => string)

/** Пункт в группе «Plugins» левого сайдбара. */
export interface SidebarItemSpec {
  /** Уникален в пределах плагина. */
  id: string
  title: Label
  icon?: IconComponent
  /** Id страницы этого плагина, которая откроется по клику. */
  page?: string
  /** Действие по клику (если не задана `page`). */
  onSelect?: () => void
  /** Порядок в группе, меньше — выше. По умолчанию 100. */
  order?: number
  /** Пространство, в котором виден пункт (см. `SpaceSpec`). По умолчанию — «Главная». */
  space?: string
}

/**
 * Пространство — режим работы со своим левым меню (например, «Заметки» или «Git»):
 * в левой панели видны только секции открытого пространства, «Плагины» и «Настройки» — во всех.
 * Переключатель — в шапке левой панели (Ctrl+1…9). Секции и страницы без `space` — в «Главной».
 *
 * Ссылка на пространство в `space` секции, пункта или страницы: id своего пространства (`"repos"`)
 * или полный ключ чужого `"<pluginId>.<id>"` (`"git.repos"`) — так плагин дополняет пространство другого.
 */
export interface SpaceSpec {
  /** Уникален в пределах плагина; без точки. */
  id: string
  title: Label
  icon: IconComponent
  /** Порядок в переключателе, меньше — выше («Главная» всегда первая). По умолчанию 100. */
  order?: number
  /** Id страницы этого плагина, которая открывается при первом входе в пространство. */
  page?: string
}

/**
 * Секция сайдбара: заголовок группы и компонент плагина под ним (дерево, список,
 * оглавление). Слева секции идут над группой «Plugins», справа — в правой панели.
 */
export interface SidebarSectionSpec {
  /** Уникален в пределах плагина. */
  id: string
  title: Label
  component: ComponentType
  /** Кнопка справа от заголовка (например, «добавить»). */
  action?: { title: Label; icon: IconComponent; onSelect: () => void }
  /** Порядок секций, меньше — выше. По умолчанию 100. */
  order?: number
  /** Левая (по умолчанию) или правая панель. */
  side?: "left" | "right"
  /** Показывать ли секцию сейчас; вызывается при каждой отрисовке и смене страницы. */
  visible?: () => boolean
  /** Пространство левой секции (см. `SpaceSpec`); по умолчанию — «Главная». Правая панель от пространства не зависит. */
  space?: string
}

/** Страница в основной области окна. */
export interface PageSpec {
  /** Уникален в пределах плагина. */
  id: string
  title: Label
  component: ComponentType
  /**
   * Пространство страницы (см. `SpaceSpec`): открыли страницу — открывается и её пространство.
   * У каждого пространства свой набор вкладок; он сохраняется между запусками.
   */
  space?: string
  /** Дополнительные пункты меню вкладки этой страницы (например, «Показать в библиотеке»); `resource` — ресурс вкладки. */
  tabMenu?: (resource: string | null) => MenuItem[]
}

/**
 * Вкладка страницы с ресурсом (документ, файл). Ресурс — строка плагина, по которой он находит,
 * что показать (например, абсолютный путь файла); одна страница + один ресурс = одна вкладка.
 */
export interface TabSpec {
  /** Id страницы этого плагина. */
  page: string
  resource: string
  /** Текст на вкладке (имя файла); нет — заголовок страницы. */
  title?: string
  /** Подсказка при наведении (полный путь). */
  tooltip?: string
}

/**
 * Как открыть вкладку. Что именно произойдёт, решает настройка приложения «Открытие вкладок»:
 * - `"browse"` — одиночный клик в дереве: временная вкладка (как в VS Code — следующий клик её заменит,
 *   пока в документе нет правок) или документ в текущей вкладке (как в Obsidian);
 * - `"keep"` — двойной клик: постоянная вкладка (как в Obsidian — тоже в текущей вкладке);
 * - `"new"` — «Открыть в новой вкладке» из меню или средней кнопкой: всегда новая вкладка.
 */
export type TabOpenMode = "browse" | "keep" | "new"

export type CommandHandler = (...args: unknown[]) => unknown

export interface PluginLogger {
  info(...args: unknown[]): void
  warn(...args: unknown[]): void
  error(...args: unknown[]): void
}

/** Общие поля описания настройки. */
interface SettingFieldBase {
  /** Ключ в `ctx.settings`; значение читается через `get`/`useSetting`. */
  key: string
  label: Label
  description?: Label
  /** Показывать ли поле; вызывается при каждой отрисовке и изменении настроек. */
  visible?: () => boolean
}

/**
 * Настройка в общем диалоге «Настройки». Поля рисует приложение — у всех плагинов
 * они выглядят одинаково. Значение по умолчанию — `default`, пока пользователь его не изменил.
 */
export type SettingField =
  | (SettingFieldBase & { type: "select"; default: string; options: { value: string; label: Label }[] })
  | (SettingFieldBase & { type: "number"; default: number; min?: number; max?: number; step?: number; unit?: string })
  | (SettingFieldBase & { type: "text"; default: string; placeholder?: Label })
  | (SettingFieldBase & { type: "toggle"; default: boolean })

/** Настройки плагина. Хранит ядро, они переживают перезапуск и обновление плагина. */
export interface PluginSettings {
  get<T>(key: string, fallback: T): T
  set<T>(key: string, value: T): void
  /** Подписка на любое изменение настроек этого плагина. */
  subscribe(listener: () => void): Dispose
  /**
   * Поля настроек плагина в диалоге «Настройки» приложения (раздел с именем плагина).
   * Повторный вызов заменяет поля.
   */
  define(fields: SettingField[]): Dispose
  /**
   * Свой компонент настроек — если полей `define` не хватает. Показывается в том же
   * разделе диалога «Настройки», под полями. Один на плагин.
   */
  registerPanel(component: ComponentType): Dispose
}

/** Переводы плагина: `{ en: { key: "Text" }, ru: { key: "Текст" } }`, интерполяция `{{name}}`. */
export type Translations = Record<string, Record<string, string>>

/** Локализация плагина. Ключи плагина живут в отдельном namespace и не пересекаются с приложением. */
export interface PluginI18n {
  /** Текущий язык приложения (`en`, `ru`, ...). */
  readonly language: string
  addTranslations(resources: Translations): Dispose
  /**
   * Перевод ключа на текущий язык (если перевода нет — английский, затем сам ключ).
   * Функция заменяется новой при смене языка или переводов; в компонентах используйте useT(ctx).
   */
  readonly t: (key: string, values?: Record<string, unknown>) => string
  /** Подписка на смену языка. */
  subscribe(listener: () => void): Dispose
}

// ---------- файлы ----------

/** Папка, которую пользователь добавил плагину через системный диалог. */
export interface FileRoot {
  /** Абсолютный путь — идентификатор корня во всех методах `ctx.files`. */
  path: string
  name: string
  /** `false`, если папки сейчас нет (удалена, диск отключён). */
  exists: boolean
}

export interface FileNode {
  name: string
  /** Путь относительно корня, разделитель `/`. */
  path: string
  kind: "file" | "dir"
  children?: FileNode[]
}

export interface TextFile {
  content: string
  /** Версия на диске; передайте её в `writeText`, чтобы не затереть чужие изменения. */
  version: string
}

export type FileErrorCode = "denied" | "not_found" | "conflict" | "too_large" | "exists" | "invalid_name" | "io"

/**
 * Ошибка операции с файлом. `conflict` — файл изменили на диске после чтения,
 * `exists` — элемент с таким именем уже есть, `invalid_name` — пустое имя, `/`, `.`, `..`.
 */
export class FileError extends Error {
  readonly code: FileErrorCode
  constructor(code: FileErrorCode, message: string) {
    super(message)
    this.name = "FileError"
    this.code = code
  }
}

export interface FileChange {
  root: string
  /** Изменившиеся пути относительно корня (файлы и папки, без скрытых). */
  paths: string[]
}

/**
 * Файлы — только внутри папок, которые пользователь выбрал сам. Пути — относительно
 * корня; выйти за его пределы (`..`, абсолютный путь, symlink наружу) нельзя.
 */
export interface PluginFiles {
  /** Папки этого плагина (сохраняются между запусками). */
  roots(): Promise<FileRoot[]>
  /** Системный диалог выбора папки. `null` — пользователь отменил выбор. */
  addRoot(options?: { title?: string }): Promise<FileRoot | null>
  /** Убрать папку из списка. Файлы на диске не трогаются. */
  removeRoot(root: string): Promise<void>
  /**
   * Дерево папки: папки сверху, по имени. Скрытые (`.git`), `node_modules` и symlink-и
   * пропускаются. С `extensions` — только эти файлы и папки, где они есть.
   */
  tree(root: string, options?: { extensions?: string[]; keepEmptyDirs?: boolean }): Promise<FileNode[]>
  readText(root: string, path: string): Promise<TextFile>
  readBytes(root: string, path: string): Promise<Uint8Array>
  /**
   * Атомарно перезаписывает существующий файл (новые файлы не создаёт).
   * С `expectedVersion` — только если файл не менялся с тех пор (иначе `FileError("conflict")`).
   */
  writeText(root: string, path: string, content: string, options?: { expectedVersion?: string }): Promise<{ version: string }>
  /** Новый файл в папке `dir` (`""` — корень). Существующий не перезаписывается (`exists`). */
  createFile(root: string, dir: string, name: string, content?: string): Promise<{ path: string }>
  createDir(root: string, dir: string, name: string): Promise<{ path: string }>
  /** Переименовать в пределах той же папки; существующее не затирается (`exists`). */
  rename(root: string, path: string, newName: string): Promise<{ path: string }>
  /** В системную корзину (восстанавливается средствами системы). Корень удалить нельзя. */
  trash(root: string, path: string): Promise<void>
  /** Показать в файловом менеджере; `""` — сам корень. */
  reveal(root: string, path: string): Promise<void>
  /** Изменения в папках плагина, в том числе собственные записи (сверяйте `version`). */
  onChange(listener: (change: FileChange) => void): Dispose
}

// ---------- git ----------

/** Репозиторий, который пользователь добавил плагину (основной рабочий каталог). */
export interface GitRepo {
  /** Абсолютный путь — идентификатор репозитория во всех методах `ctx.git`. */
  path: string
  name: string
  /** `false`, если каталога сейчас нет (удалён, диск отключён). */
  exists: boolean
}

export interface GitHead {
  /** Хеш коммита; `null` — в ветке ещё нет коммитов. */
  oid: string | null
  /** Имя ветки; `null` — detached HEAD. */
  branch: string | null
}

export interface GitUpstream {
  /** `origin/main`. */
  name: string
  /** Коммитов, которых нет на удалённом репозитории. */
  ahead: number
  /** Коммитов удалённого репозитория, которых нет локально (на момент последнего fetch). */
  behind: number
  /** Ветку на удалённом репозитории удалили. */
  gone: boolean
}

/** Незавершённая операция в рабочем каталоге. */
export type GitOperation = "merge" | "rebase" | "cherry-pick" | "revert" | "bisect"

export interface GitInfo {
  /** Рабочий каталог, о котором ответ (репозиторий или его worktree). */
  path: string
  /** Репозиторий из `repos()`, которому он принадлежит. */
  repo: string
  head: GitHead
  /** `null` — у ветки не настроена отслеживаемая ветка. */
  upstream: GitUpstream | null
  operation: GitOperation | null
}

export type GitErrorCode =
  | "denied"
  | "not_repo"
  | "not_installed"
  | "invalid"
  | "timeout"
  | "failed"
  | "io"
  /** Операция отменена (`signal`). */
  | "cancelled"
  /** В репозитории уже идёт сетевая операция. */
  | "busy"
  /** Сервер не принял ключ или пароль: нужен ssh-agent или credential helper. */
  | "auth"
  /** У ветки нет отслеживаемой ветки — push с `setUpstream`. */
  | "no_upstream"
  /** Push отклонён: на сервере есть новые коммиты. */
  | "rejected"
  /** Pull `ff-only` невозможен: ветки разошлись. */
  | "diverged"
  /** Конфликт при pull (merge/rebase) — разрешить вручную. */
  | "conflict"
  /** Изменения в рабочем каталоге мешают переключению — `switch` с `stash`. */
  | "dirty"
  /** Ветка не слита — `deleteBranch` с `force`. */
  | "not_merged"
  /** Ветка или тег с таким именем уже есть (или каталог для worktree). */
  | "exists"
  /** Worktree заблокирован — сначала `unlockWorktree`. */
  | "locked"
  /** Ветка уже выбрана в другом рабочем каталоге. */
  | "checked_out"
  /** Индекс занят другим процессом git (IDE, терминал) — повторить. */
  | "index_locked"

/**
 * Ошибка операции git. `denied` — репозиторий не добавлен пользователем, `not_repo` — каталог
 * не репозиторий (или bare), `not_installed` — нет `git` нужной версии, `failed` — git
 * завершился с ошибкой (его вывод — в `stderr`).
 */
export class GitError extends Error {
  readonly code: GitErrorCode
  /** Вывод git в stderr, если git запускался. */
  readonly stderr: string
  constructor(code: GitErrorCode, message: string, stderr = "") {
    super(message)
    this.name = "GitError"
    this.code = code
    this.stderr = stderr
  }
}

/**
 * Что изменилось: ветки и теги (`refs`), индекс, состояние merge/rebase, список worktree,
 * файлы рабочего каталога (`files`; игнорируемые git файлы не отслеживаются).
 */
export type GitChangeKind = "refs" | "index" | "state" | "worktrees" | "files"

export interface GitChange {
  /** Репозиторий из `repos()`; изменение может касаться любого его worktree. */
  repo: string
  what: GitChangeKind[]
  /** Рабочие каталоги, где изменились файлы (для `files`). */
  worktrees: string[]
}

/** Файл из `git status`. */
export interface GitFileStatus {
  /** Путь относительно рабочего каталога, разделитель `/`. */
  path: string
  /** Прежний путь переименованного или скопированного файла. */
  origPath: string | null
  /**
   * Состояние в индексе и в рабочем каталоге (`XY` git status): `.` — без изменений, `M` — изменён,
   * `T` — сменился тип, `A` — добавлен, `D` — удалён, `R` — переименован, `C` — скопирован,
   * `U` — конфликт; у новых файлов оба `?`.
   */
  index: string
  worktree: string
  kind: "changed" | "renamed" | "unmerged" | "untracked"
  submodule: boolean
}

export interface GitStatus {
  files: GitFileStatus[]
  /** Файлов слишком много (больше 20 000) — показаны первые. */
  truncated: boolean
}

/**
 * Куда положить worktree: имя каталога в базе. База — каталог по умолчанию рядом с репозиторием
 * (`worktreeBase`) или выбранный пользователем (`pickWorktreeBase`); другие ядро не примет (`denied`).
 */
export interface GitWorktreeLocation {
  /** Нет — каталог по умолчанию. */
  base?: string
  /** Одно имя, без `/` и `..`. */
  name: string
}

/** Что выбрать в новом worktree: ветку, новую ветку (от коммита или удалённой ветки) или коммит (detached). */
export type GitWorktreeTarget =
  | { branch: string }
  | { newBranch: string; from: string }
  | { newBranch: string; remote: string }
  | { from: string }

export type GitResetMode = "soft" | "mixed" | "hard"

/** Итог merge, rebase, cherry-pick, revert и `operation`. */
export interface GitStepResult {
  /** Операция остановилась (конфликт, пустой коммит) — продолжить, пропустить или прервать. */
  stopped: GitOperation | null
  output: string
}

export interface GitStash {
  /** `stash@{index}`; меняется, когда добавляют или удаляют записи. */
  index: number
  oid: string
  /** Секунды Unix. */
  time: number
  /** `On main: сообщение` или `WIP on main: …`. */
  message: string
}

export interface GitWorktree {
  path: string
  head: string | null
  /** Короткое имя ветки; `null` — detached HEAD или bare. */
  branch: string | null
  detached: boolean
  bare: boolean
  /** Заблокирован (`git worktree lock`): причина или `""`. */
  locked: string | null
  /** git предлагает удалить запись (каталога нет): причина. */
  prunable: string | null
  /** Основной рабочий каталог. */
  main: boolean
  exists: boolean
}

export interface GitCommit {
  oid: string
  /** Родители: первый — основная линия, у слияния их больше одного. */
  parents: string[]
  author: string
  authorEmail: string
  /** Время автора, секунды Unix. */
  authorTime: number
  subject: string
}

export interface GitLogQuery {
  /** Все ветки, теги и удалённые ветки; по умолчанию — только HEAD рабочего каталога. */
  all?: boolean
  /** Ещё коммиты, от которых показать историю (например, HEAD других worktree) — только хеши. */
  include?: string[]
  skip?: number
  /** По умолчанию 500, не больше 2000. */
  limit?: number
  /** Подстрока сообщения, без учёта регистра. */
  grep?: string
  /** Подстрока имени или почты автора, без учёта регистра. */
  author?: string
  /** Только эти ветки (`refs/heads/x`, `refs/remotes/origin/x`) вместо HEAD; с `all` не учитывается. */
  refs?: string[]
  /** Поиск везде сразу: сообщение, автор (имя или почта) и начало хеша; найденное по хешу — первым. */
  text?: string
}

export interface GitRef {
  /** `refs/heads/main`. */
  name: string
  /** `main`, `origin/main`, `v1.0`. */
  short: string
  kind: "branch" | "remote" | "tag"
  /** Коммит, на который указывает ссылка (у аннотированного тега — коммит, а не объект тега). */
  oid: string
  annotated: boolean
  /** Первая строка сообщения аннотированного тега. */
  message: string | null
  /** Отслеживаемая ветка локальной ветки (`origin/main`). */
  upstream: string | null
}

export interface GitCommitFile {
  /** `A`, `M`, `D`, `R`, `C`, `T`. */
  status: string
  path: string
  origPath: string | null
}

export interface GitCommitDetails {
  oid: string
  parents: string[]
  author: string
  authorEmail: string
  authorTime: number
  committer: string
  committerEmail: string
  commitTime: number
  /** Сообщение целиком. */
  message: string
  /** Изменённые файлы относительно первого родителя. */
  files: GitCommitFile[]
}

/**
 * Какие изменения файла показать: `worktree` — рабочий каталог против индекса,
 * `staged` — индекс против HEAD, `untracked` — новый файл целиком, `commit` — коммит против первого родителя.
 */
export type GitDiffKind = "worktree" | "staged" | "untracked" | "commit"

export interface GitDiffQuery {
  kind: GitDiffKind
  /** Путь от корня рабочего каталога. */
  file: string
  /** Прежний путь переименованного файла (`staged`, `commit`). */
  origPath?: string | null
  /** Коммит (`kind: "commit"`). */
  oid?: string
  /** Строк контекста вокруг изменений; по умолчанию 3, `1_000_000` — весь файл. */
  context?: number
  /** Не учитывать изменения пробелов (`--ignore-all-space`). */
  ignoreWhitespace?: boolean
}

export interface GitDiff {
  /** Unified diff в формате `git diff` (пусто — изменений нет). */
  text: string
  /** Diff больше 8 МБ — обрезан по границе строки. */
  truncated: boolean
}

/** Долгая операция: отмена и строки прогресса git (`Receiving objects: 45% …`). */
export interface GitOpOptions {
  signal?: AbortSignal
  onProgress?: (line: string) => void
}

export interface GitCommitOptions {
  /** Сообщение целиком (первая строка — заголовок); строки-комментарии `#` убираются. */
  message: string
  /** Заменить последний коммит. */
  amend?: boolean
  /** Добавить `Signed-off-by`. */
  signoff?: boolean
}

export interface GitCommitResult {
  oid: string
  /** Вывод git и хуков. */
  output: string
}

export interface GitFetchOptions {
  /** Удалённый репозиторий; по умолчанию — по настройкам ветки. */
  remote?: string
  /** Все удалённые репозитории. */
  all?: boolean
  /** Удалить ветки, которых больше нет на сервере. */
  prune?: boolean
}

/** `ff-only` — только перемотка (по умолчанию), `rebase` — свои коммиты поверх, `merge` — коммит слияния. */
export type GitPullMode = "ff-only" | "rebase" | "merge"

export interface GitPushOptions {
  /** Вместе с `branch`; без них — по настройкам ветки. */
  remote?: string
  /** Локальная ветка (отправляется в ветку с тем же именем). */
  branch?: string
  /** Сделать отправленную ветку отслеживаемой. */
  setUpstream?: boolean
  /** Перезаписать ветку на сервере, только если там нет чужих новых коммитов. */
  forceWithLease?: boolean
}

/** Удалённый репозиторий; учётные данные из адреса скрыты (`https://***@host/…`). */
export interface GitRemote {
  name: string
  url: string
  /** Отдельный адрес для push, если задан. */
  pushUrl: string | null
  /** В адресе были пароль или токен — показан без них. */
  secret: boolean
}

export interface GitNetResult {
  /** Итоговый вывод git. */
  output: string
}

/**
 * Git — только для репозиториев, которые пользователь выбрал сам, и их worktree.
 * Работает через установленный `git` (2.36+) с настройками, хуками и ключами пользователя.
 */
export interface PluginGit {
  /** Версия git (`2.55.0`); `GitError("not_installed")`, если его нет или он старый. */
  version(): Promise<string>
  /** Репозитории этого плагина (сохраняются между запусками). */
  repos(): Promise<GitRepo[]>
  /**
   * Системный диалог выбора каталога. Выбран подкаталог или worktree — добавляется основной
   * рабочий каталог репозитория. `null` — пользователь отменил выбор.
   */
  addRepo(options?: { title?: string }): Promise<GitRepo | null>
  /** Убрать репозиторий из списка. Файлы на диске не трогаются. */
  removeRepo(repo: string): Promise<void>
  /** Ветка, upstream и незавершённая операция рабочего каталога (репозитория или его worktree). */
  info(path: string): Promise<GitInfo>
  /** Изменённые, подготовленные, новые и конфликтные файлы рабочего каталога. */
  status(path: string): Promise<GitStatus>
  /** Рабочие каталоги репозитория: основной (первый) и связанные. */
  worktrees(repo: string): Promise<GitWorktree[]>
  /** Открыть рабочий каталог (репозиторий или его worktree) в файловом менеджере. */
  reveal(path: string): Promise<void>
  /** Каталог по умолчанию для новых worktree (`<родитель>/<репозиторий>.worktrees`, может ещё не существовать). */
  worktreeBase(repo: string): Promise<string>
  /** Системный диалог выбора каталога для worktree; `null` — закрыт. Выбранный годится как `base`. */
  pickWorktreeBase(repo: string, options?: { title?: string }): Promise<string | null>
  /**
   * Новый worktree; возвращает его путь. Каталог занят или имя ветки занято — `exists`,
   * ветка выбрана в другом рабочем каталоге — `checked_out`.
   */
  addWorktree(repo: string, options: { location: GitWorktreeLocation } & GitWorktreeTarget): Promise<string>
  /** Удалить связанный worktree (каталог и запись). Есть изменения — `dirty`, пока не `force`; заблокирован — `locked`. */
  removeWorktree(path: string, options?: { force?: boolean }): Promise<void>
  lockWorktree(path: string, reason?: string): Promise<void>
  unlockWorktree(path: string): Promise<void>
  /** Перенести или переименовать связанный worktree; возвращает новый путь. */
  moveWorktree(path: string, location: GitWorktreeLocation): Promise<string>
  /** Убрать записи worktree, каталогов которых больше нет. */
  pruneWorktrees(repo: string): Promise<void>
  /**
   * Слить ревизию (ветку, удалённую ветку, тег или коммит) в текущую ветку; `noFf` — всегда коммит
   * слияния. Конфликт — не ошибка: `stopped: "merge"`, дальше `operation(path, …)`. Идёт другая
   * операция — `busy`, изменения мешают — `dirty`.
   */
  merge(path: string, options: { rev: string; noFf?: boolean }): Promise<GitStepResult>
  /** Перенести текущую ветку на ревизию (неинтерактивно). Остановка — `stopped: "rebase"`. */
  rebase(path: string, onto: string): Promise<GitStepResult>
  /** Перенести коммит в текущую ветку (у коммита слияния — относительно первого родителя). */
  cherryPick(path: string, oid: string): Promise<GitStepResult>
  /** Новый коммит, отменяющий `oid`. */
  revert(path: string, oid: string): Promise<GitStepResult>
  /** Перевести текущую ветку на коммит: `soft` — изменения подготовлены, `mixed` — в рабочем каталоге, `hard` — пропадают. */
  reset(path: string, oid: string, mode: GitResetMode): Promise<void>
  /** Незавершённая операция (merge, rebase, cherry-pick, revert): продолжить, пропустить коммит, прервать. */
  operation(path: string, action: "continue" | "skip" | "abort"): Promise<GitStepResult>
  /**
   * Конфликт файла: `side` — взять свою (`ours`) или их (`theirs`) версию; без `side` — отметить решённым
   * (файл правили вручную). Версии нет (файл удалён на той стороне) — файл удаляется.
   */
  resolve(path: string, file: string, side?: "ours" | "theirs"): Promise<void>
  /** Записи stash, новые — первыми. */
  stashes(path: string): Promise<GitStash[]>
  /** Спрятать изменения; `false` — нечего прятать. */
  stashPush(path: string, options?: { message?: string; includeUntracked?: boolean; keepIndex?: boolean }): Promise<boolean>
  /**
   * Применить (`apply`), применить и удалить (`pop`) или удалить (`drop`). Номер и `oid` — из `stashes`:
   * список изменился — `invalid`. Конфликт при применении — `conflict` (запись остаётся).
   */
  stash(path: string, entry: Pick<GitStash, "index" | "oid">, action: "apply" | "pop" | "drop"): Promise<void>
  /**
   * Частичное индексирование: патч одного файла `file` (заголовок diff и выбранные ханки/строки)
   * подготовить, убрать из подготовленного или отменить в рабочем каталоге.
   */
  applyPatch(path: string, file: string, patch: string, target: "stage" | "unstage" | "discard"): Promise<void>
  /** История: коммиты в topo-порядке (дети раньше родителей), порциями через `skip`/`limit`. */
  log(path: string, query?: GitLogQuery): Promise<GitCommit[]>
  /** Коммит по хешу или его началу (от 4 знаков); `null` — не найден. */
  findCommit(path: string, oid: string): Promise<GitCommit | null>
  /** Ветки, удалённые ветки и теги. */
  refs(path: string): Promise<GitRef[]>
  /** Подробности коммита: автор, коммитер, сообщение, файлы. */
  commit(path: string, oid: string): Promise<GitCommitDetails>
  /** Изменения одного файла в формате `git diff`. */
  diff(path: string, query: GitDiffQuery): Promise<GitDiff>
  /** Подготовить файлы к коммиту (новые, изменённые, удалённые). */
  stage(path: string, files: string[]): Promise<void>
  /** Убрать из подготовленного; файлы на диске не меняются. */
  unstage(path: string, files: string[]): Promise<void>
  /**
   * Отменить не подготовленные изменения: отслеживаемые файлы — к подготовленной версии,
   * новые — в корзину. Необратимо для отслеживаемых: спросите подтверждение (`ctx.ui.confirm`).
   */
  discard(path: string, files: string[]): Promise<void>
  /** Коммит подготовленного (хуки репозитория выполняются). */
  createCommit(path: string, options: GitCommitOptions & Pick<GitOpOptions, "signal">): Promise<GitCommitResult>
  /** Имена удалённых репозиториев (`origin`, …). */
  remotes(path: string): Promise<string[]>
  /** Удалённые репозитории с адресами (без паролей и токенов). */
  remoteList(path: string): Promise<GitRemote[]>
  /** Добавить удалённый; имя занято — `exists`, недопустимые имя или адрес — `invalid`. */
  addRemote(path: string, name: string, url: string): Promise<void>
  renameRemote(path: string, from: string, to: string): Promise<void>
  setRemoteUrl(path: string, name: string, url: string): Promise<void>
  /** Удалить удалённый вместе с его удалёнными ветками (спросите подтверждение). */
  removeRemote(path: string, name: string): Promise<void>
  /** Сетевые операции — по одной на репозиторий (`busy`), с прогрессом и отменой. */
  fetch(path: string, options?: GitFetchOptions & GitOpOptions): Promise<GitNetResult>
  /** Без `remote`/`branch` — из отслеживаемой ветки; с ними — из ветки `branch` удалённого `remote`. */
  pull(path: string, options?: { mode?: GitPullMode; remote?: string; branch?: string } & GitOpOptions): Promise<GitNetResult>
  push(path: string, options?: GitPushOptions & GitOpOptions): Promise<GitNetResult>
  /** Создать ветку от коммита (по умолчанию HEAD), с `switch` — сразу переключиться. */
  createBranch(path: string, options: { name: string; from?: string; switch?: boolean }): Promise<void>
  /**
   * Переключиться: на ветку, на удалённую ветку (`origin/x` — создаётся отслеживающая локальная)
   * или на коммит без ветки. Изменения мешают — `dirty`; с `stash` они сначала прячутся в stash.
   */
  switch(path: string, target: ({ branch: string } | { remote: string } | { detach: string }) & { stash?: boolean }): Promise<{ stashed: boolean }>
  renameBranch(path: string, from: string, to: string): Promise<void>
  /** Не слитая ветка — `not_merged`; `force` удаляет и её (спросите подтверждение). */
  deleteBranch(path: string, name: string, options?: { force?: boolean }): Promise<void>
  /** Отслеживать удалённую ветку (`origin/x`) или перестать (`null`). */
  setUpstream(path: string, branch: string, upstream: string | null): Promise<void>
  /** Тег на коммите; с `message` — аннотированный. */
  createTag(path: string, options: { name: string; oid: string; message?: string }): Promise<void>
  deleteTag(path: string, name: string): Promise<void>
  /** Отправить тег или (`tag` не задан) все теги. */
  pushTags(path: string, options: { remote: string; tag?: string } & GitOpOptions): Promise<GitNetResult>
  /** Удалить ветку или тег на сервере. */
  deleteRemoteRef(path: string, options: { remote: string; kind: "branch" | "tag"; name: string } & GitOpOptions): Promise<GitNetResult>
  /** Изменения в репозиториях плагина, в том числе сделанные снаружи (терминал, IDE, редактор). */
  onChange(listener: (change: GitChange) => void): Dispose
}

// ---------- интерфейс ----------

export type MenuItem =
  | {
      label: Label
      icon?: IconComponent
      /** Подсказка о клавише справа: `F2`, `Del`. Саму клавишу плагин обрабатывает сам. */
      shortcut?: string
      /** Красный пункт (удаление). */
      danger?: boolean
      disabled?: boolean
      onSelect: () => void
    }
  | { type: "separator" }

export interface ConfirmOptions {
  title: string
  /** Переводы строк сохраняются (список файлов); длинное описание прокручивается. */
  description?: string
  confirmLabel?: string
  cancelLabel?: string
  /** Кнопка подтверждения красная (удаление). */
  danger?: boolean
}

export interface ToastOptions {
  /** По умолчанию `info`. */
  kind?: "info" | "success" | "warning" | "error"
  description?: string
  /** Сколько показывать, мс. По умолчанию 4 с, для ошибок — 8 с. */
  duration?: number
  /** Кнопка в уведомлении («Повторить», «Открыть»). */
  action?: { label: string; onSelect: () => void }
}

export interface PluginUI {
  /** Всплывающее уведомление в общем стиле приложения. */
  toast(message: string, options?: ToastOptions): void
  /**
   * Контекстное меню в точке события (`onContextMenu`). Рисует приложение — вид и клавиатура
   * у всех плагинов одинаковые. Открытое меню одно: новое закрывает предыдущее.
   */
  contextMenu(event: { clientX: number; clientY: number; currentTarget?: EventTarget | null }, items: MenuItem[]): void
  /** Диалог подтверждения; `true` — пользователь подтвердил. */
  confirm(options: ConfirmOptions): Promise<boolean>
}

export interface PluginContext {
  readonly manifest: Readonly<PluginManifest>
  i18n: PluginI18n
  sidebar: {
    addItem(item: SidebarItemSpec): Dispose
    addSection(section: SidebarSectionSpec): Dispose
    /**
     * Показать секцию этого плагина: развернуть её боковую панель (если свёрнута) и прокрутить к секции.
     * На узком окне правая панель скрыта всегда — тогда ничего не происходит.
     */
    reveal(sectionId: string): void
  }
  spaces: {
    /** Своё пространство; выключили плагин — оно пропадает, открытым становится первое. */
    register(space: SpaceSpec): Dispose
  }
  /**
   * Вкладки над основной областью. Страница без ресурса (`pages.open`) — одна вкладка на страницу;
   * страница с ресурсами (документы) — вкладка на каждый ресурс. Закрытие, порядок, закрепление,
   * клавиши (Ctrl+W, Ctrl+Tab, Ctrl+Shift+T) и сохранение между запусками — на ядре.
   */
  tabs: {
    /** Открыть вкладку ресурса или перейти на уже открытую. */
    open(tab: TabSpec, how?: TabOpenMode): void
    /** Временная вкладка становится постоянной (первая правка в документе). */
    keep(page: string, resource: string): void
    /** Ресурс активной вкладки этой страницы в открытом пространстве или `null`. */
    active(page: string): string | null
    /** Ресурсы всех открытых вкладок этой страницы (во всех пространствах) — что держать в памяти. */
    list(page: string): string[]
    /** Новый текст или подсказка вкладки ресурса. */
    update(page: string, resource: string, tab: { title?: string; tooltip?: string }): void
    /** Ресурс переименовали или перенесли: вкладки переходят на новый (`from` — и всё внутри `from/`). */
    retarget(page: string, from: string, to: string, describe: (resource: string) => { title?: string; tooltip?: string }): void
    /** Закрыть вкладки ресурса (и всё внутри `resource/`), даже закреплённые: файл удалён. */
    close(page: string, resource: string): void
    /** Изменились вкладки или активная вкладка. */
    subscribe(listener: () => void): Dispose
  }
  pages: {
    register(page: PageSpec): Dispose
    /** Открыть страницу этого плагина по её id. Заголовки перечитываются — можно вызывать повторно. */
    open(pageId: string): void
    /** Id открытой страницы этого плагина или `null`, если открыто что-то другое. */
    current(): string | null
    /** Подписка на смену открытой страницы. */
    subscribe(listener: () => void): Dispose
  }
  commands: {
    /** Регистрирует команду `<pluginId>.<id>`. */
    register(id: string, handler: CommandHandler): Dispose
    /** Выполняет команду по полному id, в том числе команду другого плагина. */
    execute<T = unknown>(fullId: string, ...args: unknown[]): Promise<T>
  }
  settings: PluginSettings
  files: PluginFiles
  git: PluginGit
  ui: PluginUI
  app: {
    /**
     * Вызвать перед закрытием окна (сохранить несохранённое). Окно ждёт обработчики,
     * но не дольше 3 секунд.
     */
    onBeforeClose(handler: () => void | Promise<void>): Dispose
  }
  log: PluginLogger
  /** Вызвать функцию при выключении плагина (таймеры, подписки и т. п.). */
  onDispose(fn: Dispose): void
}

export interface PluginModule {
  activate(ctx: PluginContext): void | Promise<void>
  deactivate?(): void | Promise<void>
}

/** Объявление плагина. Нужен ради проверки типов: возвращает аргумент как есть. */
export function definePlugin(plugin: PluginModule): PluginModule {
  return plugin
}

/** React-хук: функция перевода; компонент перерисовывается при смене языка. */
export function useT(ctx: PluginContext): PluginI18n["t"] {
  return useSyncExternalStore(ctx.i18n.subscribe, () => ctx.i18n.t)
}

/** React-хук: значение настройки, компонент перерисовывается при её изменении. */
export function useSetting<T>(
  ctx: PluginContext,
  key: string,
  fallback: T,
): [T, (value: T) => void] {
  const value = useSyncExternalStore(
    ctx.settings.subscribe,
    () => ctx.settings.get(key, fallback),
  )
  return [value, (v: T) => ctx.settings.set(key, v)]
}
