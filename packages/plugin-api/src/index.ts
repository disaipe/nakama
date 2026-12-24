/**
 * Контракт плагинов nakama.
 *
 * Плагин: CommonJS-модуль (`main.js`), который экспортирует по умолчанию результат
 * `definePlugin(...)`. Приложение выполняет его в своём окне и передаёт в `activate`
 * контекст `ctx`: единственный поддерживаемый способ что-то добавить в приложение.
 *
 * Во время выполнения этот модуль, `react`, `react/jsx-runtime` и `react-dom`
 * плагину отдаёт приложение (их нельзя включать в бандл плагина).
 */
import { createContext, useContext, useMemo, useSyncExternalStore, type ComponentType } from "react"

import type { DateTimePrefs, DateTimeStyle } from "./date-format.ts"

export * from "./date-format.ts"
export * from "./find.ts"
export * from "./sandbox.ts"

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
 * Подробное описание плагина: `README.md` в папке плагина (перевод: `README.<язык>.md`,
 * например `README.ru.md`). Приложение показывает его по кнопке «Подробнее» в менеджере
 * плагинов: GFM, картинки по относительным путям из папки плагина (png, jpg, gif, webp,
 * svg, avif) и по https. Сборка `@nakama/plugin-api/vite` копирует README*.md и папку `docs/`.
 */

export type IconComponent = ComponentType<{ className?: string }>

/** Текст или функция, которая его возвращает. Функцию ядро вызывает при каждой отрисовке,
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
  /** Порядок в группе, чем меньше, тем выше. По умолчанию 100. */
  order?: number
  /** Пространство, в котором виден пункт (см. `SpaceSpec`). По умолчанию «Главная». */
  space?: string
  /**
   * Где пункт: `"main"` (по умолчанию): группа «Плагины» в прокручиваемой части панели;
   * `"footer"`: нижнее меню панели, над «Плагинами» и «Настройками» ядра (всегда на виду).
   */
  slot?: SidebarItemSlot
  /** Виден ли пункт сейчас; ядро перечитывает при отрисовке и по `ctx.sidebar.refresh()`. */
  visible?: () => boolean
  /** Отметка справа (число, точка состояния); `null`: нет. Перечитывается как `visible()`. */
  badge?: () => SidebarItemBadge | null
}

export type SidebarItemSlot = "main" | "footer"

/** Отметка пункта меню: текст (число, «3 активных») и/или точка цвета состояния темы. */
export interface SidebarItemBadge {
  text?: string
  dot?: "error" | "warning" | "success" | "info"
  /** Подсказка к отметке (что считается, какая ошибка). */
  tooltip?: string
}

/**
 * Пространство: режим работы со своим левым меню (например, «Библиотека» или «Git»):
 * в левой панели видны только секции открытого пространства, «Плагины» и «Настройки» во всех.
 * Переключатель находится в шапке левой панели (Ctrl+1…9). Секции и страницы без `space` попадают в «Главную».
 *
 * Ссылка на пространство в `space` секции, пункта или страницы: id своего пространства (`"repos"`)
 * или полный ключ чужого `"<pluginId>.<id>"` (`"git.repos"`): так плагин дополняет пространство другого.
 */
export interface SpaceSpec {
  /** Уникален в пределах плагина; без точки. */
  id: string
  title: Label
  icon: IconComponent
  /** Порядок в переключателе, чем меньше, тем выше («Главная» всегда первая). По умолчанию 100. */
  order?: number
  /** Id страницы этого плагина, которая открывается при первом входе в пространство. */
  page?: string
  /**
   * Пункты меню ярлыка пространства на полосе вкладок (правый щелчок), над «Открепить»: например,
   * сеансы терминала. Вызывается при каждом открытии меню.
   */
  menu?: () => MenuItem[]
}

/**
 * Отметка пространства (`ctx.spaces.setBadge`): число того, что идёт в нём сейчас (например, сессии
 * агента в работе). Видна на ярлыке пространства на полосе вкладок (его закрепляет пользователь), из
 * любого пространства, а также у пространства в списке переключателя.
 */
export interface SpaceBadge {
  /** Сколько; 0: отметки нет. */
  count: number
  /** Нужно внимание пользователя (агент ждёт ответа): отметка заметнее. */
  attention?: boolean
  /** Что-то выполняется прямо сейчас: у ярлыка пространства на полосе вкладок крутящийся значок. */
  busy?: boolean
  /** Подсказка: что считается («В работе 2, ждут ответа 1»). */
  tooltip?: string
}

/**
 * Секция сайдбара: заголовок группы и компонент плагина под ним (дерево, список,
 * оглавление). Слева секции идут над группой «Plugins», справа в правой панели.
 */
export interface SidebarSectionSpec {
  /** Уникален в пределах плагина. */
  id: string
  /** Заголовок секции; пустая строка: секция без заголовка (строка-ссылка над другой секцией). */
  title: Label
  component: ComponentType
  /** Кнопка справа от заголовка (например, «добавить»). */
  action?: { title: Label; icon: IconComponent; onSelect: () => void }
  /** Порядок секций, чем меньше, тем выше. По умолчанию 100. */
  order?: number
  /** Левая (по умолчанию) или правая панель. */
  side?: "left" | "right"
  /** Показывать ли секцию сейчас; вызывается при каждой отрисовке и смене страницы. */
  visible?: () => boolean
  /** Пространство левой секции (см. `SpaceSpec`); по умолчанию «Главная». Правая панель от пространства не зависит. */
  space?: string
  /**
   * Правая секция: id страниц плагина, на которых она может появиться. На странице, где не может появиться ни одна
   * правая секция, ядро скрывает правую панель; где может, но `visible()` сейчас ложно, показывает заглушку.
   * Без `pages` секция считается возможной на любой странице (панель не скрывается нигде).
   */
  pages?: readonly string[]
  /** Заголовок сворачивает и разворачивает секцию; свёрнутое ядро запоминает между запусками. */
  collapsible?: boolean
}

/** Страница в основной области окна. */
export interface PageSpec {
  /** Уникален в пределах плагина. */
  id: string
  title: Label
  component: ComponentType
  /**
   * Пространство страницы (см. `SpaceSpec`): открыли страницу, открывается и её пространство.
   * У каждого пространства свой набор вкладок; он сохраняется между запусками. Исключение: в
   * открытом пространстве уже есть вкладка этой страницы (например, закреплённая из её пространства,
   * открытая рядом с другой страницей): новая вкладка открывается там же. Страница должна
   * работать и вне своего пространства: левые секции тогда чужие.
   */
  space?: string
  /** Дополнительные пункты меню вкладки этой страницы (например, «Показать в библиотеке»); `resource`: ресурс вкладки. */
  tabMenu?: (resource: string | null) => MenuItem[]
  /**
   * Рабочая папка вкладки (абсолютный путь на этом компьютере): например, каталог проекта сессии
   * агента. Другие плагины берут её через `ctx.tabs.folder()` (терминал предлагает новый терминал в
   * ней). `null`: папки нет или она не на этом компьютере. Вызывается по запросу, должна быть быстрой.
   */
  folder?: (resource: string | null) => string | null
  /**
   * Самостоятельный раздел (пункты нижнего меню: «Задачи», «Навыки»): открывается не вкладкой, а на
   * всю область контента своего пространства; полоса вкладок остаётся без выделенной, переход на
   * вкладку или открытие вкладки возвращает к вкладкам. У каждого пространства свой открытый раздел,
   * он сохраняется между запусками. Открывается так же: `pages.open`, пункт сайдбара с `page`.
   */
  section?: boolean
}

/**
 * Вкладка страницы с ресурсом (документ, файл). Ресурс: строка плагина, по которой он находит,
 * что показать (например, абсолютный путь файла); одна страница + один ресурс = одна вкладка.
 */
export interface TabSpec {
  /** Id страницы этого плагина. */
  page: string
  /** `null`: страница без ресурса (одна вкладка, как у страницы пространства). */
  resource: string | null
  /** Текст на вкладке (имя файла); нет: заголовок страницы. */
  title?: string
  /** Подсказка при наведении (полный путь). */
  tooltip?: string
}

/**
 * Как открыть вкладку. Для `"browse"` и `"keep"` что именно произойдёт, решает настройка приложения
 * «Открытие вкладок» (временная вкладка или текущая вкладка):
 * - `"browse"`: одиночный клик в дереве: временная вкладка (следующий клик её заменит, пока в ней
 *   нет правок) или ресурс в текущей вкладке;
 * - `"keep"`: двойной клик: постоянная вкладка (при «В текущей вкладке»: тоже в текущей);
 * - `"new"`: «Открыть в новой вкладке» из меню или средней кнопкой: всегда новая вкладка;
 * - `"replace"`: без своих вкладок (настройка плагина): ресурс в текущей вкладке этой страницы,
 *   а если открыта другая страница, в последней незакреплённой вкладке этой страницы; закреплённые
 *   не заменяются. Настройку приложения не учитывает.
 */
export type TabOpenMode = "browse" | "keep" | "new" | "replace"

/** Где открыть вкладку. */
export interface TabOpenOptions {
  /**
   * В соседней группе: область контента делится надвое, вкладка во второй половине (уже разделена:
   * в группе, где сейчас нет фокуса). Вкладка этого ресурса уже открыта: переезжает туда.
   */
  side?: boolean
  /**
   * В какой половине, независимо от фокуса: `left` в левой (основной), `right` в правой (область
   * делится, если ещё не разделена). Вкладка этого ресурса уже открыта: переход на неё там, где она
   * есть. С `side` не учитывается. Не задано: в группе в фокусе.
   */
  group?: "left" | "right"
  /**
   * В каком пространстве. `current`: в открытом, даже если страница из другого (терминал рядом с
   * чатом Hermes); `page`: в пространстве страницы. Вкладка этого ресурса в другом пространстве
   * переезжает туда: у ресурса одна вкладка. Не задано: где вкладка ресурса уже есть, иначе в
   * открытом, если там есть вкладки этой страницы, иначе в пространстве страницы.
   */
  space?: "current" | "page"
}

/** Как открыть файл на странице «Файл» ядра. */
export interface OpenFileOptions extends TabOpenOptions {
  /** Строка (с 1), до `endLine` включительно. */
  line?: number
  endLine?: number
}

/**
 * Место страницы в области контента. Область делится на две группы вкладок (левая `0`, правая `1`);
 * страница рисуется в группе, и одна страница может быть открыта в обеих сразу с разными ресурсами.
 */
export interface PagePlace {
  /** Ресурс вкладки этой группы (`null`: страница без ресурса). */
  resource: string | null
  group: 0 | 1
  /** Группа в фокусе: в неё открываются вкладки, к ней относятся клавиши (Ctrl+F, Ctrl+S страницы). */
  focused: boolean
  /**
   * Главная копия страницы: она одна или это левая из двух. Общее для всех копий (диалоги и окна
   * страницы, глобальные клавиши без привязки к ресурсу) рисует и слушает только она.
   */
  primary: boolean
}

/** Контекст места страницы: его даёт ядро вокруг компонента страницы. Плагину он не нужен: см. `usePagePlace`. */
export const PagePlaceContext = createContext<PagePlace | null>(null)

const NO_PLACE: PagePlace = { resource: null, group: 0, focused: true, primary: true }

/**
 * React-хук: место страницы: ресурс своей вкладки, группа и фокус. Страница читает ресурс отсюда,
 * а не из `ctx.tabs.active` (он про группу в фокусе): в разделённой области их две.
 * Вне страницы (боковая панель, диалог): `{ resource: null, group: 0, focused: true, primary: true }`.
 */
export function usePagePlace(): PagePlace {
  return useContext(PagePlaceContext) ?? NO_PLACE
}

/** React-хук: ресурс вкладки этой страницы в её группе (см. `usePagePlace`). */
export function usePageResource(): string | null {
  return usePagePlace().resource
}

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
  /**
   * Группа раздела («Интерфейс», «Подключение»): поля с одной группой идут вместе под её
   * заголовком, группы в порядке первого поля. Без группы: без заголовка, первыми.
   */
  group?: Label
}

/**
 * Настройка в общем диалоге «Настройки». Поля рисует приложение, у всех плагинов
 * они выглядят одинаково. Значение по умолчанию: `default`, пока пользователь его не изменил.
 */
export type SettingField =
  | (SettingFieldBase & { type: "select"; default: string; options: { value: string; label: Label }[] })
  | (SettingFieldBase & {
      type: "number"
      /**
       * `null`: поле может быть пустым: если пусто, значение берётся из другого места (размер шрифта
       * плагина: `ctx.app.fontSize()`), очистка поля возвращает `null`. Что подставляется вместо
       * пустого, покажите в `placeholder` и `description`.
       */
      default: number | null
      min?: number
      max?: number
      step?: number
      unit?: string
      placeholder?: Label
    })
  | (SettingFieldBase & { type: "text"; default: string; placeholder?: Label })
  | (SettingFieldBase & { type: "toggle"; default: boolean })

/**
 * Настройки плагина (`ctx.settings`): сознательно выставленные параметры, которые жалко потерять.
 * Ядро хранит их в JSON-файле `<папка данных>/settings/plugins/<id>.json` (его можно читать и
 * править руками, правка при запущенном приложении применяется сразу, перед записью прежняя
 * версия уходит в `<файл>.bak`); они переживают перезапуск и обновление плагина. Сюда: поля
 * `define`, закрепления и имена, скрытое и порядок, выбор по умолчанию. Состояние вида, которое
 * меняется само при работе, в `ctx.state`.
 */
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
   * Свой компонент настроек, если полей `define` не хватает. Показывается в том же
   * разделе диалога «Настройки», под полями (с `group` в конце этой группы полей). Один на плагин.
   */
  registerPanel(component: ComponentType, options?: { group?: Label }): Dispose
  /** Открыть диалог «Настройки» на разделе этого плагина (кнопка «Настройки агента» в плашке). */
  open(): void
}

/**
 * Состояние вида плагина (`ctx.state`): то, что меняется само при работе и восстанавливается за
 * секунды: свёрнутые группы, раскрытые папки, выбранный элемент, отметки прочтения, черновики,
 * ширины колонок. Хранится в localStorage окна (в файл настроек не попадает). Форма та же, что
 * у `ctx.settings`.
 */
export interface PluginState {
  get<T>(key: string, fallback: T): T
  set<T>(key: string, value: T): void
  /** Подписка на любое изменение состояния этого плагина. */
  subscribe(listener: () => void): Dispose
  /**
   * Перенос: ключи, которые прежние версии плагина хранили в `ctx.settings`, переезжают сюда
   * (значение из настроек, ключ из файла настроек убирается). Звать при активации до чтения
   * этих ключей; повторный вызов ничего не меняет.
   */
  moveFromSettings(keys: readonly string[]): void
}

/** Переводы плагина: `{ en: { key: "Text" }, ru: { key: "Текст" } }`, интерполяция `{{name}}`. */
export type Translations = Record<string, Record<string, string>>

/** Локализация плагина. Ключи плагина живут в отдельном namespace и не пересекаются с приложением. */
export interface PluginI18n {
  /** Текущий язык приложения (`en`, `ru`, ...). */
  readonly language: string
  addTranslations(resources: Translations): Dispose
  /**
   * Перевод ключа на текущий язык (если перевода нет: английский, затем сам ключ).
   * Функция заменяется новой при смене языка или переводов; в компонентах используйте useT(ctx).
   */
  readonly t: (key: string, values?: Record<string, unknown>) => string
  /** Подписка на смену языка. */
  subscribe(listener: () => void): Dispose
}

// ---------- файлы ----------

/** Папка, которую пользователь добавил плагину через системный диалог. */
export interface FileRoot {
  /** Абсолютный путь: идентификатор корня во всех методах `ctx.files`. */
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
 * Ошибка операции с файлом. `conflict`: файл изменили на диске после чтения,
 * `exists`: элемент с таким именем уже есть, `invalid_name`: пустое имя, `/`, `.`, `..`.
 */
export class FileError extends Error {
  readonly code: FileErrorCode
  constructor(code: FileErrorCode, message: string) {
    super(message)
    this.name = "FileError"
    this.code = code
  }
}

export interface PastedFile {
  /** Путь копии от корня. */
  path: string
  /** Имя исходного файла. */
  name: string
}

export interface FileChange {
  root: string
  /** Изменившиеся пути относительно корня (файлы и папки, без скрытых). */
  paths: string[]
}

/**
 * Файлы: только внутри папок, которые пользователь выбрал сам. Пути относительно
 * корня; выйти за его пределы (`..`, абсолютный путь, symlink наружу) нельзя.
 */
export interface PluginFiles {
  /** Папки этого плагина (сохраняются между запусками). */
  roots(): Promise<FileRoot[]>
  /** Системный диалог выбора папки. `null`: пользователь отменил выбор. */
  addRoot(options?: { title?: string }): Promise<FileRoot | null>
  /** Убрать папку из списка. Файлы на диске не трогаются. */
  removeRoot(root: string): Promise<void>
  /**
   * Дерево папки: папки сверху, по имени. Скрытые (`.git`), `node_modules` и symlink-и
   * пропускаются. С `extensions`: только эти файлы и папки, где они есть.
   */
  tree(root: string, options?: { extensions?: string[]; keepEmptyDirs?: boolean }): Promise<FileNode[]>
  readText(root: string, path: string): Promise<TextFile>
  readBytes(root: string, path: string): Promise<Uint8Array>
  /**
   * Атомарно перезаписывает существующий файл (новые файлы не создаёт).
   * С `expectedVersion`: только если файл не менялся с тех пор (иначе `FileError("conflict")`).
   */
  writeText(root: string, path: string, content: string, options?: { expectedVersion?: string }): Promise<{ version: string }>
  /** Новый файл в папке `dir` (`""`: корень). Существующий не перезаписывается (`exists`). */
  createFile(root: string, dir: string, name: string, content?: string): Promise<{ path: string }>
  createDir(root: string, dir: string, name: string): Promise<{ path: string }>
  /** Переименовать в пределах той же папки; существующее не затирается (`exists`). */
  rename(root: string, path: string, newName: string): Promise<{ path: string }>
  /**
   * Переместить файл или папку в папку `destDir` корня `destRoot` (можно в другую папку библиотеки).
   * Имя сохраняется: занятое: `exists`, папку внутрь себя: `invalid_name`.
   */
  move(root: string, path: string, destRoot: string, destDir: string): Promise<{ path: string }>
  /** Скопировать файл или папку целиком в папку `destDir` корня `destRoot`; занятое имя: `имя 1.ext`. */
  copy(root: string, path: string, destRoot: string, destDir: string): Promise<{ path: string }>
  /** В системную корзину (восстанавливается средствами системы). Корень удалить нельзя. */
  trash(root: string, path: string): Promise<void>
  /** Показать в файловом менеджере; `""`: сам корень. */
  reveal(root: string, path: string): Promise<void>
  /**
   * Открыть файл программой по умолчанию. Папки и исполняемые файлы (бит `x`, `.desktop`, `.sh`
   * и т. п.) не открываются (`denied`): открытие запустило бы их.
   */
  openExternal(root: string, path: string): Promise<void>
  /** Новый двоичный файл (картинка из буфера и т. п.) в папке `dir`; существующий не перезаписывается (`exists`). */
  createBinary(root: string, dir: string, name: string, bytes: Uint8Array): Promise<{ path: string }>
  /**
   * Файлы, скопированные в файловом менеджере: копиями в папку `dir` (занятое имя: `имя 1.ext`).
   * Системный буфер читает приложение, а не плагин: скопировать можно только то, что скопировал
   * пользователь. Папки пропускаются. Файлов нет, а есть картинка (снимок экрана) и задано
   * `imageName`: она записывается PNG под этим именем (WebKitGTK картинку из буфера странице не
   * отдаёт). Нет ни того, ни другого: пустой список.
   */
  pasteFiles(root: string, dir: string, options?: { imageName?: string }): Promise<PastedFile[]>
  /** Изменения в папках плагина, в том числе собственные записи (сверяйте `version`). */
  onChange(listener: (change: FileChange) => void): Dispose
}

// ---------- git ----------

/** Репозиторий, который пользователь добавил плагину (основной рабочий каталог). */
export interface GitRepo {
  /** Абсолютный путь: идентификатор репозитория во всех методах `ctx.git`. */
  path: string
  name: string
  /** `false`, если каталога сейчас нет (удалён, диск отключён). */
  exists: boolean
}

export interface GitHead {
  /** Хеш коммита; `null`: в ветке ещё нет коммитов. */
  oid: string | null
  /** Имя ветки; `null`: detached HEAD. */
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
  /** `null`: у ветки не настроена отслеживаемая ветка. */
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
  /** У ветки нет отслеживаемой ветки: push с `setUpstream`. */
  | "no_upstream"
  /** Push отклонён: на сервере есть новые коммиты. */
  | "rejected"
  /** Pull `ff-only` невозможен: ветки разошлись. */
  | "diverged"
  /** Конфликт при pull (merge/rebase): разрешить вручную. */
  | "conflict"
  /** Изменения в рабочем каталоге мешают переключению: `switch` с `stash`. */
  | "dirty"
  /** Ветка не слита: `deleteBranch` с `force`. */
  | "not_merged"
  /** Ветка или тег с таким именем уже есть (или каталог для worktree). */
  | "exists"
  /** Worktree заблокирован: сначала `unlockWorktree`. */
  | "locked"
  /** Ветка уже выбрана в другом рабочем каталоге. */
  | "checked_out"
  /** Индекс занят другим процессом git (IDE, терминал): повторить. */
  | "index_locked"
  /** `writeFile`: файл изменился на диске после чтения (`expectedVersion` не совпала). */
  | "changed"
  /** `readFile` / `writeFile`: файла нет. */
  | "not_found"
  /** `readFile` / `baseText`: файл больше 8 МБ: правка невозможна. */
  | "too_large"
  /** `readFile` / `baseText`: двоичный файл или не UTF-8. */
  | "binary"
  /** `addWorktreeByScript`: пользователь не одобрил команду (отказался в диалоге ядра). */
  | "not_approved"

/**
 * Ошибка операции git. `denied`: репозиторий не добавлен пользователем, `not_repo`: каталог
 * не репозиторий (или bare), `not_installed`: нет `git` нужной версии, `failed`: git
 * завершился с ошибкой (его вывод в `stderr`).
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
   * Состояние в индексе и в рабочем каталоге (`XY` git status): `.`: без изменений, `M`: изменён,
   * `T`: сменился тип, `A`: добавлен, `D`: удалён, `R`: переименован, `C`: скопирован,
   * `U`: конфликт; у новых файлов оба `?`.
   */
  index: string
  worktree: string
  kind: "changed" | "renamed" | "unmerged" | "untracked"
  submodule: boolean
}

export interface GitStatus {
  files: GitFileStatus[]
  /** Файлов слишком много (больше 20 000): показаны первые. */
  truncated: boolean
}

/** Состояние рабочего каталога (`git.treeState`). */
export interface GitTreeState {
  info: GitInfo
  status: GitStatus
}

/**
 * Куда положить worktree: имя каталога в базе. База: каталог по умолчанию рядом с репозиторием
 * (`worktreeBase`) или выбранный пользователем (`pickWorktreeBase`); другие ядро не примет (`denied`).
 */
export interface GitWorktreeLocation {
  /** Нет: каталог по умолчанию. */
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

/** Слияние: перемотка, когда возможно; всегда коммит слияния; squash: изменения одним набором в индекс, без коммита. */
export type GitMergeMode = "ff" | "no-ff" | "squash"

/** Итог merge, rebase, cherry-pick, revert, `dropCommit` и `operation`. */
export interface GitStepResult {
  /** Операция остановилась (конфликт, пустой коммит, `noCommit`): продолжить, пропустить или прервать. */
  stopped: GitOperation | null
  output: string
  /** Squash: сообщение для коммита, которое подготовил git; нет: сливать было нечего. */
  message?: string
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
  /** Короткое имя ветки; `null`: detached HEAD или bare. */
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
  /** Родители: первый: основная линия, у слияния их больше одного. */
  parents: string[]
  author: string
  authorEmail: string
  /** Время автора, секунды Unix. */
  authorTime: number
  subject: string
}

export interface GitLogQuery {
  /** Все ветки, теги и удалённые ветки; по умолчанию только HEAD рабочего каталога. */
  all?: boolean
  /** Ещё коммиты, от которых показать историю (например, HEAD других worktree): только хеши. */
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
  /** Поиск везде сразу: сообщение, автор (имя или почта) и начало хеша; найденное по хешу первым. */
  text?: string
}

export interface GitRef {
  /** `refs/heads/main`. */
  name: string
  /** `main`, `origin/main`, `v1.0`. */
  short: string
  kind: "branch" | "remote" | "tag"
  /** Коммит, на который указывает ссылка (у аннотированного тега коммит, а не объект тега). */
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
 * Какие изменения файла показать: `worktree`: рабочий каталог против индекса,
 * `staged`: индекс против HEAD, `untracked`: новый файл целиком, `commit`: коммит против первого родителя.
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
  /** Строк контекста вокруг изменений; по умолчанию 3, `1_000_000`: весь файл. */
  context?: number
  /** Не учитывать изменения пробелов (`--ignore-all-space`). */
  ignoreWhitespace?: boolean
}

/** Текст файла рабочего каталога и его версия (для `writeFile` с проверкой). */
export interface GitTextFile {
  content: string
  version: string
}

export interface GitDiff {
  /** Unified diff в формате `git diff` (пусто: изменений нет). */
  text: string
  /** Diff больше 8 МБ обрезан по границе строки. */
  truncated: boolean
}

/** Долгая операция: отмена и строки прогресса git (`Receiving objects: 45% …`). */
export interface GitOpOptions {
  signal?: AbortSignal
  onProgress?: (line: string) => void
}

export interface GitCommitOptions {
  /** Сообщение целиком (первая строка: заголовок); строки-комментарии `#` убираются. */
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
  /** Удалённый репозиторий; по умолчанию по настройкам ветки. */
  remote?: string
  /** Все удалённые репозитории. */
  all?: boolean
  /** Удалить ветки, которых больше нет на сервере. */
  prune?: boolean
}

/** `ff-only`: только перемотка (по умолчанию), `rebase`: свои коммиты поверх, `merge`: коммит слияния. */
export type GitPullMode = "ff-only" | "rebase" | "merge"

export interface GitPushOptions {
  /** Вместе с `branch`; без них: по настройкам ветки. */
  remote?: string
  /** Локальная ветка (отправляется в ветку с тем же именем). */
  branch?: string
  /** Сделать отправленную ветку отслеживаемой. */
  setUpstream?: boolean
  /** Перезаписать ветку на сервере, только если там нет чужих новых коммитов. */
  forceWithLease?: boolean
  /** Не запускать хук `pre-push` (`--no-verify`). */
  noVerify?: boolean
  /**
   * Вместе с коммитами отправить теги: аннотированные: `--follow-tags`, лёгкие на отправляемых
   * коммитах и на вершине ветки ядро добавляет явными refspec.
   */
  followTags?: boolean
}

/** Удалённый репозиторий; учётные данные из адреса скрыты (`https://***@host/…`). */
export interface GitRemote {
  name: string
  url: string
  /** Отдельный адрес для push, если задан. */
  pushUrl: string | null
  /** В адресе были пароль или токен: показан без них. */
  secret: boolean
}

export interface GitNetResult {
  /** Итоговый вывод git. */
  output: string
}

/** Команда проекта для нового worktree (`addWorktreeByScript`). */
export interface GitWorktreeScript {
  /** Шаблон: программа и аргументы с `{name}` и `{base}`. */
  argv: string[]
  /** Имя нового worktree (`{name}`). */
  name: string
  /** Хеш коммита, от которого он начинается (`{base}`). */
  base: string
}

/**
 * Git только для репозиториев, которые пользователь выбрал сам, и их worktree.
 * Работает через установленный `git` (2.36+) с настройками, хуками и ключами пользователя.
 */
export interface PluginGit {
  /** Версия git (`2.55.0`); `GitError("not_installed")`, если его нет или он старый. */
  version(): Promise<string>
  /** Репозитории этого плагина (сохраняются между запусками). */
  repos(): Promise<GitRepo[]>
  /**
   * Системный диалог выбора каталога. Выбран подкаталог или worktree: добавляется основной
   * рабочий каталог репозитория. `null`: пользователь отменил выбор.
   */
  addRepo(options?: { title?: string }): Promise<GitRepo | null>
  /** Убрать репозиторий из списка. Файлы на диске не трогаются. */
  removeRepo(repo: string): Promise<void>
  /** Ветка, upstream и незавершённая операция рабочего каталога (репозитория или его worktree). */
  info(path: string): Promise<GitInfo>
  /** Изменённые, подготовленные, новые и конфликтные файлы рабочего каталога. */
  status(path: string): Promise<GitStatus>
  /** `info` и `status` разом: одним запуском `git status` вместо двух. */
  treeState(path: string): Promise<GitTreeState>
  /** Рабочие каталоги репозитория: основной (первый) и связанные. */
  worktrees(repo: string): Promise<GitWorktree[]>
  /** Открыть рабочий каталог (репозиторий или его worktree) в файловом менеджере. */
  reveal(path: string): Promise<void>
  /** Каталог по умолчанию для новых worktree (`<родитель>/<репозиторий>.worktrees`, может ещё не существовать). */
  worktreeBase(repo: string): Promise<string>
  /** Системный диалог выбора каталога для worktree; `null`: закрыт. Выбранный годится как `base`. */
  pickWorktreeBase(repo: string, options?: { title?: string }): Promise<string | null>
  /**
   * Новый worktree; возвращает его путь. Каталог занят или имя ветки занято: `exists`,
   * ветка выбрана в другом рабочем каталоге: `checked_out`.
   */
  addWorktree(repo: string, options: { location: GitWorktreeLocation } & GitWorktreeTarget): Promise<string>
  /**
   * Новый worktree командой проекта (у проекта свой способ: `bin/wt new {name} --base {base}`
   * создаёт каталог, базу и зависимости); возвращает его путь. `argv`: программа и аргументы,
   * в аргументах подставляются `{name}` (латиница, цифры, `.`, `_`, `-`) и `{base}` (хеш коммита).
   * Программа с `/`: от корня репозитория, без `/`: из `PATH`. Команда запускается в корне
   * репозитория и печатает путь worktree последней строкой stdout. Первый запуск этой команды
   * в этом репозитории (и после её изменения): ядро показывает её и спрашивает пользователя;
   * отказ: `not_approved`. Ошибка команды: `failed` (её stderr в `stderr`), дольше 20 минут:
   * `timeout`, напечатан не worktree этого репозитория: `failed`.
   */
  addWorktreeByScript(repo: string, script: GitWorktreeScript): Promise<string>
  /** Удалить связанный worktree (каталог и запись). Есть изменения: `dirty`, пока не `force`; заблокирован: `locked`. */
  removeWorktree(path: string, options?: { force?: boolean }): Promise<void>
  lockWorktree(path: string, reason?: string): Promise<void>
  unlockWorktree(path: string): Promise<void>
  /** Перенести или переименовать связанный worktree; возвращает новый путь. */
  moveWorktree(path: string, location: GitWorktreeLocation): Promise<string>
  /** Убрать записи worktree, каталогов которых больше нет. */
  pruneWorktrees(repo: string): Promise<void>
  /**
   * Слить ревизию (ветку, удалённую ветку, тег или коммит) в текущую ветку; `mode` по умолчанию `ff`.
   * `noCommit`: остановиться перед коммитом слияния (`stopped: "merge"`, даже если возможна перемотка);
   * у `squash` коммита нет и так: изменения в индексе, сообщение в `message`.
   * Конфликт не ошибка: `stopped: "merge"`, дальше `operation(path, …)`. Идёт другая
   * операция: `busy`, изменения мешают: `dirty`.
   */
  merge(path: string, options: { rev: string; mode?: GitMergeMode; noCommit?: boolean }): Promise<GitStepResult>
  /** Неотправленные коммиты текущей ветки (нет ни в одной удалённой ветке), от HEAD; не больше 1000. */
  localCommits(path: string): Promise<string[]>
  /**
   * Убрать неотправленный коммит текущей ветки вместе с изменениями, как будто его не было. HEAD:
   * незакоммиченные правки остаются (пересекаются с коммитом: `dirty`); более ранний: следующие
   * коммиты пересоздаются (rebase), конфликт: `stopped: "rebase"`. Отправлен, не в ветке, корневой,
   * после него есть слияния, detached HEAD: `invalid`.
   */
  dropCommit(path: string, oid: string): Promise<GitStepResult>
  /**
   * Заменить сообщение неотправленного коммита текущей ветки; возвращает новый хеш этого коммита.
   * Коммит и более поздние пересоздаются с теми же деревьями (без rebase): рабочий каталог и индекс
   * не меняются, подпись GPG снимается. Сообщение очищается как при коммите (комментарии `#`, пустые
   * строки по краям). Пустое, отправлен, не в ветке, detached HEAD: `invalid`.
   */
  rewordCommit(path: string, oid: string, message: string): Promise<string>
  /** Перенести текущую ветку на ревизию (неинтерактивно). Остановка: `stopped: "rebase"`. */
  rebase(path: string, onto: string): Promise<GitStepResult>
  /** Перенести коммит в текущую ветку (у коммита слияния относительно первого родителя). */
  cherryPick(path: string, oid: string): Promise<GitStepResult>
  /** Новый коммит, отменяющий `oid`. */
  revert(path: string, oid: string): Promise<GitStepResult>
  /** Перевести текущую ветку на коммит: `soft`: изменения подготовлены, `mixed`: в рабочем каталоге, `hard`: пропадают. */
  reset(path: string, oid: string, mode: GitResetMode): Promise<void>
  /** Незавершённая операция (merge, rebase, cherry-pick, revert): продолжить, пропустить коммит, прервать. */
  operation(path: string, action: "continue" | "skip" | "abort"): Promise<GitStepResult>
  /**
   * Конфликт файла: `side`: взять свою (`ours`) или их (`theirs`) версию; без `side`: отметить решённым
   * (файл правили вручную). Версии нет (файл удалён на той стороне): файл удаляется.
   */
  resolve(path: string, file: string, side?: "ours" | "theirs"): Promise<void>
  /** Записи stash, новые первыми. */
  stashes(path: string): Promise<GitStash[]>
  /** Спрятать изменения; `false`: нечего прятать. */
  stashPush(path: string, options?: { message?: string; includeUntracked?: boolean; keepIndex?: boolean }): Promise<boolean>
  /**
   * Применить (`apply`), применить и удалить (`pop`) или удалить (`drop`). Номер и `oid` из `stashes`:
   * список изменился: `invalid`. Конфликт при применении: `conflict` (запись остаётся).
   */
  stash(path: string, entry: Pick<GitStash, "index" | "oid">, action: "apply" | "pop" | "drop"): Promise<void>
  /**
   * Частичное индексирование: патч одного файла `file` (заголовок diff и выбранные ханки/строки)
   * подготовить, убрать из подготовленного или отменить в рабочем каталоге.
   */
  applyPatch(path: string, file: string, patch: string, target: "stage" | "unstage" | "discard"): Promise<void>
  /** История: коммиты в topo-порядке (дети раньше родителей), порциями через `skip`/`limit`. */
  log(path: string, query?: GitLogQuery): Promise<GitCommit[]>
  /** Коммит по хешу или его началу (от 4 знаков); `null`: не найден. */
  findCommit(path: string, oid: string): Promise<GitCommit | null>
  /** Ветки, удалённые ветки и теги. */
  refs(path: string): Promise<GitRef[]>
  /** Подробности коммита: автор, коммитер, сообщение, файлы. */
  commit(path: string, oid: string): Promise<GitCommitDetails>
  /** Изменения одного файла в формате `git diff`. */
  diff(path: string, query: GitDiffQuery): Promise<GitDiff>
  /**
   * Текст файла рабочего каталога `path` (`file`: путь от его корня) как есть (BOM и переводы
   * строк не меняются) и версия для `writeFile`. Только внутри рабочего каталога, не в `.git`;
   * двоичный: `binary`, больше 8 МБ: `too_large`.
   */
  readFile(path: string, file: string): Promise<GitTextFile>
  /**
   * Открыть файл рабочего каталога `path` (`file`: путь от его корня) программой по умолчанию.
   * Только обычный файл внутри каталога, не в `.git`; исполняемые (бит `x`, `.desktop`, `.sh`
   * и т. п.): `denied`, открытие запустило бы их. Нет файла: `not_found`.
   */
  openFile(path: string, file: string): Promise<void>
  /**
   * Версия файла в индексе (`index`, stage 0) или в HEAD, в виде рабочего каталога (фильтры
   * `.gitattributes`, `core.autocrlf`): для сравнения с файлом на диске. Нет там: `null`.
   */
  baseText(path: string, file: string, from: "index" | "head"): Promise<string | null>
  /**
   * Перезаписать существующий файл рабочего каталога (атомарно, права сохраняются). С
   * `expectedVersion`: только если файл с тех пор не менялся, иначе `changed`.
   */
  writeFile(path: string, file: string, content: string, options?: { expectedVersion?: string }): Promise<{ version: string }>
  /**
   * Записи папки рабочего каталога `path` (`dir`: путь от его корня, `""`: корень) по имени: имя и
   * папка ли. Скрытые тоже (`.nakama`), `.git` нет, symlink: не папка. Нет папки: `not_found`.
   */
  listDir(path: string, dir: string): Promise<{ name: string; dir: boolean }[]>
  /**
   * Новый файл рабочего каталога (недостающие папки создаются внутри него, текст появляется
   * целиком). Путь занят: `exists`, существующий файл не меняется. Ответ: версия для `writeFile`.
   */
  createFile(path: string, file: string, content: string): Promise<{ version: string }>
  /** Подготовить файлы к коммиту (новые, изменённые, удалённые). */
  stage(path: string, files: string[]): Promise<void>
  /** Убрать из подготовленного; файлы на диске не меняются. */
  unstage(path: string, files: string[]): Promise<void>
  /**
   * Отменить не подготовленные изменения: отслеживаемые файлы к подготовленной версии,
   * новые: в корзину. Необратимо для отслеживаемых: спросите подтверждение (`ctx.ui.confirm`).
   */
  discard(path: string, files: string[]): Promise<void>
  /** Коммит подготовленного (хуки репозитория выполняются). */
  createCommit(path: string, options: GitCommitOptions & Pick<GitOpOptions, "signal">): Promise<GitCommitResult>
  /** Имена удалённых репозиториев (`origin`, …). */
  remotes(path: string): Promise<string[]>
  /** Удалённые репозитории с адресами (без паролей и токенов). */
  remoteList(path: string): Promise<GitRemote[]>
  /** Добавить удалённый; имя занято: `exists`, недопустимые имя или адрес: `invalid`. */
  addRemote(path: string, name: string, url: string): Promise<void>
  renameRemote(path: string, from: string, to: string): Promise<void>
  setRemoteUrl(path: string, name: string, url: string): Promise<void>
  /** Удалить удалённый вместе с его удалёнными ветками (спросите подтверждение). */
  removeRemote(path: string, name: string): Promise<void>
  /** Сетевые операции по одной на репозиторий (`busy`), с прогрессом и отменой. */
  fetch(path: string, options?: GitFetchOptions & GitOpOptions): Promise<GitNetResult>
  /** Без `remote`/`branch`: из отслеживаемой ветки; с ними: из ветки `branch` удалённого `remote`. */
  pull(path: string, options?: { mode?: GitPullMode; remote?: string; branch?: string } & GitOpOptions): Promise<GitNetResult>
  push(path: string, options?: GitPushOptions & GitOpOptions): Promise<GitNetResult>
  /** Создать ветку от коммита (по умолчанию HEAD), с `switch` сразу переключиться. */
  createBranch(path: string, options: { name: string; from?: string; switch?: boolean }): Promise<void>
  /**
   * Переключиться: на ветку, на удалённую ветку (`origin/x`: создаётся отслеживающая локальная)
   * или на коммит без ветки. Изменения мешают: `dirty`; с `stash` они сначала прячутся в stash.
   */
  switch(path: string, target: ({ branch: string } | { remote: string } | { detach: string }) & { stash?: boolean }): Promise<{ stashed: boolean }>
  renameBranch(path: string, from: string, to: string): Promise<void>
  /** Не слитая ветка: `not_merged`; `force` удаляет и её (спросите подтверждение). */
  deleteBranch(path: string, name: string, options?: { force?: boolean }): Promise<void>
  /** Отслеживать удалённую ветку (`origin/x`) или перестать (`null`). */
  setUpstream(path: string, branch: string, upstream: string | null): Promise<void>
  /** Тег на коммите; с `message` аннотированный. */
  createTag(path: string, options: { name: string; oid: string; message?: string }): Promise<void>
  deleteTag(path: string, name: string): Promise<void>
  /** Отправить тег или (`tag` не задан) все теги. */
  pushTags(path: string, options: { remote: string; tag?: string } & GitOpOptions): Promise<GitNetResult>
  /** Удалить ветку или тег на сервере. */
  deleteRemoteRef(path: string, options: { remote: string; kind: "branch" | "tag"; name: string } & GitOpOptions): Promise<GitNetResult>
  /** Изменения в репозиториях плагина, в том числе сделанные снаружи (терминал, IDE, редактор). */
  onChange(listener: (change: GitChange) => void): Dispose
}

// ---------- синхронизация ----------

/**
 * Синхронизация папок плагина с сервером `nakama-server` (docs/plans/sync.md). Сеть, файлы,
 * токены и ключи хранятся в ядре; плагин подключает свои папки (`root`: корень `ctx.files`) и
 * показывает состояние, конфликты и историю. Файлы на диске синхронизация меняет сама:
 * изменения приходят обычным `ctx.files.onChange`.
 */
export type SyncStateKind = "idle" | "syncing" | "offline" | "error" | "locked" | "paused"

/** Подключение к серверу (общее для всех плагинов). */
export interface SyncAccount {
  id: string
  url: string
  deviceId: string
  deviceName: string
}

export interface SyncVaultSettings {
  /** Предел размера файла в байтах; больше: не синхронизируется. */
  maxFileSize: number
  /** Сколько дней хранить прежние версии; `0`: только текущие. */
  historyDays: number
}

/** Хранилище на сервере. */
export interface SyncVault {
  id: string
  name: string
  /** Сквозное шифрование: сервер не видит ни путей, ни содержимого. */
  encrypted: boolean
  settings: SyncVaultSettings
  created: number
}

/** Файл, который не синхронизируется. */
export type SyncSkipped =
  | { reason: "tooLarge"; path: string; size: number; limit: number }
  | { reason: "failed"; path: string; message: string }

/** Состояние синхронизации папки. */
export interface SyncStatus {
  root: string
  account: string
  vault: string
  vaultName: string
  encrypted: boolean
  state: SyncStateKind
  lastSync: number | null
  error: string | null
  /** Нерешённых конфликтов. */
  conflicts: number
  skipped: SyncSkipped[]
}

/** Конфликт: файл правили и здесь, и на другом устройстве. Файл на диске: правка этого устройства. */
export interface SyncConflict {
  path: string
  /** Устройство (id), записавшее версию сервера, и время записи. */
  device: string
  time: number
}

/** Версия файла на сервере (`history`). */
export interface SyncVersion {
  seq: number
  /** Содержимое для `versionContent`; `null`: файл удалён. */
  blob: string | null
  size: number
  mtime: number
  device: string
  time: number
  /** Конфликтная версия (не стала текущей). */
  conflict: boolean
  /** Текущая версия. */
  head: boolean
}

export interface SyncDevice {
  id: string
  name: string
  created: number
  lastSeen: number | null
  /** Это устройство. */
  current: boolean
}

export type SyncErrorCode =
  | "offline"
  | "unauthorized"
  | "not_found"
  | "invalid"
  | "wrong_password"
  | "denied"
  | "refused"
  | "server"
  | "io"
  | "unsupported"

/**
 * Ошибка синхронизации: `offline`: сервер недоступен, `unauthorized`: код приглашения
 * неверен или устройство отозвано, `wrong_password`: пароль шифрования не подходит,
 * `refused`: синхронизация остановлена ради сохранности файлов (папка пропала или опустела),
 * `unsupported`: сервер этого не умеет (старая версия, например без живого канала).
 */
export class SyncError extends Error {
  readonly code: SyncErrorCode
  constructor(code: SyncErrorCode, message: string) {
    super(message)
    this.name = "SyncError"
    this.code = code
  }
}

export interface PluginSync {
  /** Имя этого компьютера: подпись устройства по умолчанию. */
  deviceName(): Promise<string>
  accounts(): Promise<SyncAccount[]>
  /** Подключиться к серверу кодом приглашения (`nakama-server invite` или `invite` с другого устройства). */
  connect(url: string, code: string, deviceName: string): Promise<SyncAccount>
  /** Отключиться от сервера: папки этого сервера перестают синхронизироваться, файлы остаются. */
  disconnect(account: string): Promise<void>
  vaults(account: string): Promise<SyncVault[]>
  devices(account: string): Promise<SyncDevice[]>
  /** Код для подключения нового устройства (одноразовый, 15 минут). */
  invite(account: string): Promise<{ code: string; expires: number }>
  revoke(account: string, device: string): Promise<void>
  /**
   * Синхронизировать папку: с существующим хранилищем (`vault`) или новым (`name`, `encrypted`).
   * Шифрованному: `passphrase` (неверный: `wrong_password`).
   */
  bind(
    root: string,
    options: { account: string; vault?: string; name?: string; encrypted?: boolean; passphrase?: string },
  ): Promise<SyncStatus>
  /** Перестать синхронизировать папку; файлы на диске и на сервере остаются. */
  unbind(root: string): Promise<void>
  /** Состояние синхронизируемых папок плагина. */
  status(): Promise<SyncStatus[]>
  syncNow(root: string): Promise<void>
  pause(root: string, paused: boolean): Promise<void>
  updateVault(root: string, patch: { name?: string; maxFileSize?: number; historyDays?: number }): Promise<SyncVault>
  conflicts(root: string): Promise<SyncConflict[]>
  /** Версия сервера в конфликте. */
  conflictContent(root: string, path: string): Promise<Uint8Array>
  /**
   * Решить конфликт: `local`: файл на диске (в том числе слитый вручную) уходит поверх версии
   * сервера; `remote`: версия сервера записывается на диск.
   */
  resolve(root: string, path: string, choice: "local" | "remote"): Promise<void>
  /** Версии файла на сервере, новые сверху. */
  history(root: string, path: string): Promise<SyncVersion[]>
  versionContent(root: string, blob: string): Promise<Uint8Array>
  /** Смена состояния синхронизации папки плагина. */
  onStatus(listener: (status: SyncStatus) => void): Dispose
}

// ---------- связь с телефоном (канал компаньона) ----------

/**
 * Канал компаньона плагина (docs/plans/agent-companion.md): папка, которую выбирает ядро, в
 * шифрованном хранилище `nakama-server`. Через неё устройства обмениваются небольшими JSON-файлами
 * (снимки состояния, команды, итоги). У каждого плагина свой канал; `ctx.sync` до него не достаёт.
 * История версий в хранилище выключена, удалённые файлы не попадают в корзину.
 *
 * Пути: относительные, части из латиницы, цифр и `._-@=+`, не с точки, до 8 уровней;
 * файл до 4 МБ. Ошибки: `SyncError` (`not_found`: канал не включён, `denied`: хранилище без
 * шифрования, `wrong_password`, `invalid`: путь или размер).
 */
export type CompanionStatus = SyncStatus

export interface PluginCompanion {
  /** Состояние канала; `null`: не включён. */
  status(): Promise<CompanionStatus | null>
  /**
   * Включить канал: существующее шифрованное хранилище (`vault`) или новое (`name`). Ядро
   * спрашивает согласие пользователя; отказ: `false`. `host`: это устройство хост канала
   * (протокол 2, `hosts/<id устройства>/`): синхронизировать только свою папку хоста (правило
   * ядра пишется до первой синхронизации; у канала, включённого раньше, с первой записью в
   * `hosts/<свой id>/`). id устройства: `ctx.sync.accounts()` по `status().account`.
   */
  enable(options: { account: string; vault?: string; name?: string; passphrase: string; host?: boolean }): Promise<boolean>
  /** Выключить: папка канала на этом устройстве удаляется, хранилище на сервере остаётся. */
  disable(): Promise<void>
  /** JSON файла; нет файла: `null`. */
  read<T = unknown>(path: string): Promise<T | null>
  /** Записать JSON (атомарно) и синхронизировать; то же содержимое: `false`, ничего не пишется. */
  write(path: string, value: unknown): Promise<boolean>
  /** Удалить файл; не было: `false`. */
  remove(path: string): Promise<boolean>
  /** Файлы под папкой `dir` (рекурсивно; пусто: весь канал), пути от корня канала, по алфавиту. */
  list(dir?: string): Promise<string[]>
  syncNow(): Promise<void>
  /** Смена состояния; после каждого прохода синхронизации (`idle`) файлы могли измениться. */
  onStatus(listener: (status: CompanionStatus) => void): Dispose
  /**
   * Живой канал: короткие сообщения другим устройствам канала мимо файлов, сразу (сервер с
   * `nakama-server` 0.3.0; старый: `unsupported`). Шифруются ключом хранилища, сервер их не
   * хранит: доходят только до слушающих сейчас, поэтому состояние остаётся в файлах. Старый
   * `bin/nakama`: поля нет.
   */
  live?: CompanionLive
}

/**
 * Событие живого канала: `ready` (поток открыт) и `presence` (состав изменился): `others`, другие
 * устройства, которые слушают сейчас; `message`: JSON от другого устройства (`time`: время отправки
 * по его часам, мс); `resync`: сообщения пропущены, состояние взять из файлов; `closed`: поток
 * прервался (переподключается сам: после `unsupported` через 5 минут, после `not_found`/`denied` нет).
 */
export type CompanionLiveEvent =
  | { kind: "ready" | "presence"; others: string[] }
  | { kind: "message"; device: string; time: number; value: unknown }
  | { kind: "resync" }
  | { kind: "closed"; error: SyncError | null }

export interface CompanionLive {
  /** Сервер канала умеет живой канал. */
  supported(): Promise<boolean>
  /** Отправить JSON (до ~380 КБ); ответ: сколько потоков других устройств его получат (0: никто). */
  send(value: unknown): Promise<number>
  /** Слушать: поток открывается с первым слушателем и закрывается с последним. */
  listen(listener: (event: CompanionLiveEvent) => void): Dispose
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
      /**
       * Переключатель: `true`: галочка справа (оформление уже стоит), `false`: место под неё.
       * Не задано: обычный пункт.
       */
      checked?: boolean
      onSelect: () => void
      /**
       * Второе действие пункта: кнопка-значок справа в строке (например, «Открыть рядом»). Щелчок по
       * ней выполняет его вместо `onSelect`; с клавиатуры: Shift+Enter на пункте.
       */
      aside?: { label: Label; icon: IconComponent; onSelect: () => void }
    }
  | {
      /** Подменю: пункт со стрелкой, варианты открываются сбоку (наведение, → или Enter). */
      label: Label
      icon?: IconComponent
      danger?: boolean
      /** Недоступно всё подменю; без этого: недоступно, если недоступны все его пункты. */
      disabled?: boolean
      items: MenuItem[]
    }
  | { type: "separator" }

/**
 * Профиль терминала: что запускать. Профили хранит ядро (общие для всех плагинов); профиль по
 * умолчанию: оболочка пользователя (`$SHELL`).
 */
export interface TerminalProfile {
  id: string
  name: string
  /** Программа: путь или имя из `PATH`. */
  command: string
  args: string[]
  /** Папка запуска (абсолютная или с `~`); пусто: домашняя или папка из `spawn`. */
  cwd: string
  env: Record<string, string>
  /** Запускать внутри tmux: сеанс переживает закрытие приложения. */
  tmux: boolean
  /** Вид терминала (одобрения не требует): копировать выделенное сразу. */
  copyOnSelect: boolean
  /** Меню приложения по правому клику; `false`: клик получает программа (в tmux меню tmux). */
  contextMenu: boolean
}

export interface TerminalProfileInfo extends TerminalProfile {
  /** Пользователь одобрил именно эту команду (после правки профиля снова нет). */
  approved: boolean
}

export interface TerminalExit {
  code: number
  /** Сигнал, которым завершён процесс (`Hangup`, `Killed`…), иначе `null`. */
  signal: string | null
}

export interface TerminalSession {
  id: string
  /** Id профиля, которым запущен сеанс. */
  profile: string
  /** Папка запуска. */
  cwd: string
  /** Процесс завершился (сеанс остаётся до `close`: вывод можно перечитать). */
  exit: TerminalExit | null
  /** Имя сеанса tmux, если терминал работает внутри него (профиль с `tmux`). */
  tmux: string | null
}

/** Хост из `~/.ssh/config` (только для списка: подключается сам `ssh <alias>`). */
export interface TerminalSshConfigHost {
  alias: string
  hostName: string | null
  user: string | null
  port: string | null
  proxyJump: string | null
  /** Раздел: заголовок-комментарий в конфиге (блок `#`, за ним пустая строка). */
  group: string | null
  /** Комментарий прямо над `Host`. */
  comment: string | null
}

/** Свой SSH-хост, сохранённый в приложении (`id` пуст: новый). */
export interface TerminalSshHost {
  id: string
  name: string
  /** Имя или адрес; не может начинаться с `-`. */
  host: string
  user: string
  port: number | null
  group: string
  /** Ключ (`-i`, `IdentitiesOnly`): путь только из `pickSshKey` (или прежний), иначе `invalid`. */
  identityFile: string | null
}

/** Куда подключиться: alias из `~/.ssh/config` или свой хост. */
export type TerminalSshTarget = { kind: "config"; alias: string } | { kind: "saved"; id: string }

/** Сеанс tmux плагина на сервере tmux приложения. */
export interface TerminalTmuxSession {
  name: string
  /** Сколько клиентов подключено (0: работает в фоне без вкладки). */
  attached: number
  /** Время создания, секунды Unix. */
  created: number
  /** Папка и программа активной панели. */
  path: string
  command: string
  /** Имя, данное пользователем (`renameTmux`): `null`, если не задано. */
  title: string | null
}

/**
 * `not_approved`: профиль не одобрен (ядро уже спросило пользователя), `declined`: пользователь
 * отказался запускать, `denied`: папка запуска вне домашней, `invalid`: неверные данные профиля
 * или размеры, `not_found`: нет профиля, сеанса, папки или программы.
 */
export type TerminalErrorCode = "not_found" | "not_approved" | "declined" | "invalid" | "denied" | "io"

export class TerminalError extends Error {
  readonly code: TerminalErrorCode
  constructor(code: TerminalErrorCode, message: string) {
    super(message)
    this.name = "TerminalError"
    this.code = code
  }
}

/**
 * Терминал: процессы в псевдотерминале (PTY), которые живут в ядре, а не в окне. Перезагрузка
 * плагина или окна процессы не убивает: плагин снова подключается (`attach`) и получает
 * последний вывод. Команду собирает ядро из профиля; новый или изменённый профиль запускается
 * только после подтверждения пользователя в диалоге ядра.
 */
export interface PluginTerminal {
  profiles(): Promise<{ profiles: TerminalProfileInfo[]; default: string }>
  /** Создать (`id` пуст) или изменить профиль; изменённая команда снова требует одобрения. */
  saveProfile(profile: TerminalProfile): Promise<TerminalProfile>
  /** Последний профиль удалить нельзя (`invalid`). */
  removeProfile(id: string): Promise<void>
  setDefaultProfile(id: string): Promise<void>
  /**
   * Запустить профиль (по умолчанию профиль по умолчанию) в папке `cwd` (каталог внутри
   * домашнего; нет: папка профиля или домашняя). Профиль не одобрен: ядро показывает команду
   * и спрашивает; отказ: `TerminalError("declined")`.
   */
  spawn(options: { profile?: string; cwd?: string; cols: number; rows: number }): Promise<TerminalSession>
  /**
   * Подключиться к работающему сеансу tmux этого плагина (после перезапуска приложения или
   * оставленному в фоне): новый сеанс-клиент, ничего нового не запускается, подтверждение не нужно.
   * `profile`: только для `TerminalSession.profile`. Сеанса нет: `not_found`.
   */
  attachTmux(options: { name: string; profile?: string; cols: number; rows: number }): Promise<TerminalSession>
  /**
   * Подключиться по SSH: `ssh <alias>` или `ssh -p … -l … -- <host>` своего хоста (argv собирает ядро,
   * подтверждение не нужно). `tmux`: внутри сеанса tmux (переживает закрытие приложения).
   * Alias нет в конфиге или хоста нет: `not_found`.
   */
  connectSsh(options: { target: TerminalSshTarget; tmux?: boolean; cols: number; rows: number }): Promise<TerminalSession>
  /** Хосты `~/.ssh/config` (читается заново при каждом вызове) и свои; `ssh`: установлен ли клиент. */
  sshHosts(): Promise<{
    config: TerminalSshConfigHost[]
    saved: TerminalSshHost[]
    configPath: string
    ssh: boolean
    /** Хосты с «Запоминать пароль» и с уже сохранёнными секретами (`config:<alias>`, `saved:<id>`). */
    remember: string[]
    stored: string[]
  }>
  /** Ключ для своего хоста в системном диалоге (папка `~/.ssh`); отмена: `null`. */
  pickSshKey(options?: { title?: string }): Promise<string | null>
  /**
   * «Запоминать пароль и passphrase» хоста. Включено: запросы `ssh` (пароль, passphrase ключа,
   * подтверждение ключа сервера, коды) показывает диалог ядра, введённое можно сохранить в системном
   * хранилище секретов; плагин секретов не видит. Выключение удаляет сохранённое.
   */
  setSshRemember(target: TerminalSshTarget, enabled: boolean): Promise<void>
  saveSshHost(host: TerminalSshHost): Promise<TerminalSshHost>
  removeSshHost(id: string): Promise<void>
  /** Версия tmux, если он установлен и подходит (3.2+), иначе `null`. */
  tmuxVersion(): Promise<string | null>
  /**
   * Сеансы tmux плагина. Сервер tmux у приложения свой (сокет в папке данных, свой конфиг без
   * статус-строки и префикса): сеансы пользователя не видны, его `~/.tmux.conf` не участвует.
   */
  tmuxSessions(): Promise<TerminalTmuxSession[]>
  /** Завершить сеанс tmux, к которому не подключена вкладка. */
  killTmux(name: string): Promise<void>
  /**
   * Имя сеанса tmux от пользователя (пустое: снять): хранится в самом сеансе, поэтому видно в
   * `tmuxSessions()` и после перезапуска приложения. Управляющие символы: пробел, не длиннее 100.
   */
  renameTmux(name: string, title: string): Promise<void>
  /**
   * Правый клик в сеансе tmux: `true`: меню рисует плагин (tmux своё не показывает, клик
   * получает только программа, которая сама ждёт мышь), `false`: меню tmux. Не tmux: ничего.
   */
  tmuxAppMenu(id: string, enabled: boolean): Promise<void>
  /** Программа в сеансе tmux сама обрабатывает мышь (mc, htop): правый клик её, меню не нужно. */
  tmuxMouse(id: string): Promise<boolean>
  /** Сеансы этого плагина, в том числе завершившиеся и пока не закрытые. */
  sessions(): Promise<TerminalSession[]>
  /**
   * Получать вывод: сначала последний накопленный (до 1 МБ), затем новый. Пока Promise из
   * `onData` не выполнен, байты считаются необработанными: при отставании окна программа
   * приостанавливается, а не копит вывод в памяти. Новый `attach` заменяет прежний; при
   * выключении плагина ядро отключает сам.
   */
  attach(id: string, onData: (data: Uint8Array) => void | Promise<void>): Promise<TerminalSession>
  detach(id: string): Promise<void>
  /** Ввод (то, что отдаёт `onData` xterm.js). */
  write(id: string, data: string): Promise<void>
  resize(id: string, cols: number, rows: number): Promise<void>
  /**
   * Завершить процесс (SIGHUP) и забыть сеанс; сеанс tmux завершается тоже, а с `keepTmux`:
   * остаётся работать в фоне. Выход из приложения сеансы tmux не завершает.
   */
  close(id: string, options?: { keepTmux?: boolean }): Promise<void>
  /** Процесс сеанса этого плагина завершился. */
  onExit(listener: (id: string, exit: TerminalExit) => void): Dispose
  /** Изменилось «Запоминать пароль» или сохранённые секреты (в том числе из диалога ядра): перечитать `sshHosts()`. */
  onSshChange(listener: () => void): Dispose
  /** Какие терминалы плагина сейчас заняты (для старта; дальше `onActivity`). */
  activity(): Promise<TerminalActivity[]>
  /**
   * Терминал занят командой или освободился. Ядро раз в секунду смотрит процесс переднего плана
   * PTY (у tmux панели): не оболочка, выполняется команда. Без настройки оболочки; SSH без
   * tmux «занят» не бывает (корень: сам `ssh`). Событие и для сеансов tmux без вкладки (`id: null`).
   */
  onActivity(listener: (activity: TerminalActivity) => void): Dispose
}

/** Занятость терминала. */
export interface TerminalActivity {
  /** Сеанс (вкладка); `null`: сеанс tmux без вкладки. */
  id: string | null
  tmux: string | null
  /** Выполняется: строка команды (последней в периоде) и начало периода, мс Unix; `null`: свободен. */
  running: { command: string; since: number } | null
  /** Только что завершилось: в событии перехода «занят → свободен». */
  ended: { command: string; since: number } | null
}

// ---------- Hermes (чат с агентом) ----------

/** Методы gateway Hermes, доступные плагинам (остальные ядро отклоняет с `denied`). */
export type HermesMethod =
  | "runtime.describe"
  | "profiles.list"
  | "session.list"
  | "session.create"
  | "session.resume"
  | "session.detach"
  | "session.info"
  /** Счётчики сессии для `/status`: `{model, provider, context_tokens, context_length, total_tokens, api_calls, tokens_per_s…}` (только чтение). */
  | "session.stats"
  | "session.transcript"
  | "session.events.since"
  | "session.interrupt"
  | "session.mutate"
  | "prompt.submit"
  | "prompt.cancel"
  | "prompt.receipt"
  /** Отбросить ход, потерянный при перезапуске Hermes (`pending` со статусом `unknown`): `{session_id, admission_id, execution_generation}`. */
  | "prompt.resolve_unknown"
  /** Ещё раз проверить задачу потерянного хода, которая, возможно, ещё идёт (`detached_hold`); ответ `{status: "alive" | "dead" | "unverified"}`. */
  | "prompt.recheck_detached_hold"
  | "approval.respond"
  | "clarify.respond"
  | "commands.catalog"
  | "slash.exec"
  | "config.set"
  | "complete.slash"
  | "complete.path"
  | "model.options"
  | "image.attach_bytes"
  | "file.attach"
  | "projects.list"
  | "projects.tree"
  | "projects.create"
  | "projects.update"
  | "projects.archive"
  | "projects.delete"
  | "projects.add_folder"
  | "projects.remove_folder"
  | "projects.set_primary"
  /** `{sessions: [{session_id, subagents, background}]}`: где ещё работают субагенты и фоновые процессы. */
  | "subagent.roster"
  /** Поправка идущему ходу (`/steer`): `{session_id, text, execution_generation}` → `{status}`. */
  | "session.steer"
  /** Сообщение идущему ходу при `busy_input_mode: interrupt`: те же параметры и ответ, что у `session.steer`. */
  | "session.redirect"
  /** Чтение настройки Hermes для сессии: только `{session_id, key: "busy"}` → `{value: "interrupt" | "steer" | "queue"}`. */
  | "config.get"
  /** Вопрос «между делом» (`/btw`) и фоновая задача (`/bg`): `{task_id}`, ответ событием `btw.complete` / `background.complete`. */
  | "prompt.btw"
  | "prompt.background"
  /** Точки отката файлов (`/rollback`): список, разница, восстановление. */
  | "rollback.list"
  | "rollback.diff"
  | "rollback.restore"
  /** Субагенты и фоновые процессы сессии (`/agents`), остановка процессов (`/stop`). */
  | "subagent.list"
  | "process.list"
  | "process.stop"
  /**
   * Задачи по расписанию профиля: `{action: "list", include_disabled?}` → `{jobs, count}`;
   * `{action: "add", name, schedule, prompt, repeat?, deliver?}` → `{job_id, job}`;
   * `{action: "pause" | "resume" | "remove", name: <job_id>}`. Ошибка инструмента: `{success: false, error}`.
   */
  | "cron.manage"

/**
 * `not_found`: нет программы `hermes`, соединения или вопроса агента; `not_approved`: программа
 * или подключение не одобрены; `declined`: пользователь отказался их запускать или входить;
 * `sign_in`: подключению «адрес» нужен вход (`signIn`); `denied`: метод или операция
 * недоступны плагинам; `invalid`: неверные параметры; `gateway`: ответ gateway с ошибкой
 * (`reason`, `gateway`); `timeout`, `disconnected`: ответа нет, исход неизвестен (повтор с тем же
 * `input_id`, gateway не выполнит его дважды); `io`: ошибка ядра.
 */
export type HermesErrorCode =
  | "not_found"
  | "not_approved"
  | "declined"
  | "sign_in"
  | "denied"
  | "invalid"
  | "gateway"
  | "timeout"
  | "disconnected"
  | "io"

export class HermesError extends Error {
  readonly code: HermesErrorCode
  /** Ответ gateway: `{ code, message, data: { reason, … } }`. */
  readonly gateway: { code: number; message: string; data?: Record<string, unknown> } | null
  constructor(code: HermesErrorCode, message: string, gateway: HermesError["gateway"] = null) {
    super(message)
    this.name = "HermesError"
    this.code = code
    this.gateway = gateway
  }
  /** Причина отказа gateway (`not_found`, `permission_denied`, `revision_conflict`…). */
  get reason(): string | null {
    const r = this.gateway?.data?.reason
    return typeof r === "string" ? r : null
  }
}

export interface HermesStatus {
  /** Подключение (`"local"`: этот компьютер). */
  connection: string
  /** Hermes на другой машине: пути этого компьютера ему не видны (вложения уходят байтами). */
  remote: boolean
  /** Профиль Hermes (`null`: по умолчанию). */
  profile: string | null
  state: "connecting" | "connected" | "reconnecting" | "failed" | "closed"
  /** Почему не подключено (последняя ошибка). */
  reason: string | null
  /** Возможности gateway (`runtime.describe`). */
  capabilities: string[]
  /** Сессии, на которые соединение подписалось заново после переподключения: дочитать пропущенное. */
  resumed: string[]
  retryInMs: number | null
  /** Версия Hermes, если он её сообщил. */
  version: string | null
  /** Hermes старше этого клиента (нет `runtime.describe`): часть функций недоступна, нужен `hermes update`. */
  outdated: boolean
}

/**
 * Подключение к Hermes. Список хранит ядро; новое удалённое подключение пользователь одобряет
 * в диалоге ядра при первом `connect`. `local`: этот компьютер, есть всегда.
 */
export type HermesTarget =
  | { kind: "local" }
  /** Хост из `~/.ssh/config`: ядро запускает там свой `hermes serve` и пробрасывает порт (вход ключом). */
  | { kind: "ssh"; host: string; /** `hermes` на хосте; пусто: найти самому. */ program: string }
  /** `hermes dashboard` с входом по логину и паролю (пароль спрашивает ядро). */
  | { kind: "url"; url: string; username: string }

export type HermesConnection = HermesTarget & {
  /** Пустой при создании: id выдаёт ядро. */
  id: string
  name: string
  /** Одобрено пользователем (у `local` всегда; программу этого компьютера одобряют отдельно). */
  approved: boolean
  /** У `url` сохранён пароль; у остальных `true`. */
  signedIn: boolean
}

/** Какое соединение: подключение (`null`: этот компьютер) и профиль (`null`: по умолчанию). */
export interface HermesConnectionOptions {
  connection?: string | null
  profile?: string | null
}

/** Хост из `~/.ssh/config` для подключения по SSH. */
export interface HermesSshHost {
  alias: string
  hostName: string | null
  user: string | null
  group: string | null
  comment: string | null
}

/** Событие gateway как есть (поля Hermes, snake_case). */
export interface HermesEvent {
  type: string
  session_id?: string
  admission_id?: string
  seq?: number
  replay_epoch?: string
  execution_generation?: number
  payload: Record<string, unknown>
}

/**
 * Вопрос агента, ждущий ответа плагина: `approval` (ответ `{ choice: "once" | "session" | "always" | "deny" }`)
 * или `clarify` (`{ answers: { [qid]: string | null } }`, `{}`: отмена). Пароли sudo и секреты
 * спрашивает диалог ядра, плагин их не получает.
 */
export interface HermesRequest {
  id: string | number
  method: "approval" | "clarify"
  params: Record<string, unknown>
}

export interface HermesProgram {
  /** Путь или имя, заданное пользователем (пусто: `hermes` из `PATH` или `~/.local/bin`). */
  program: string
  /** Найденная программа; `null`: Hermes не установлен. */
  path: string | null
  approved: boolean
}

/**
 * Чат с Hermes (этот компьютер, SSH-хост или адрес dashboard): соединение держит ядро (тикет,
 * ключ и пароль плагину не отдаются), плагин шлёт запросы из `HermesMethod` и получает события.
 * Соединение открывается на подключение и профиль, переживает перезагрузку окна; выключение плагина его закрывает. Пропущенное без окна плагин дочитывает сам
 * (`session.events.since`, после переподключения: сессии из `HermesStatus.resumed`).
 */
export interface PluginHermes {
  /** Подключиться (или подключить окно к работающему соединению). Программа или подключение не одобрены: ядро спросит; нужен вход: спросит пароль. */
  connect(options?: HermesConnectionOptions): Promise<HermesStatus>
  status(options?: HermesConnectionOptions): Promise<HermesStatus | null>
  onStatus(listener: (status: HermesStatus) => void, options?: HermesConnectionOptions): Dispose
  /** Запрос gateway; без соединения ждёт его до `timeoutMs` (по умолчанию 30 с, не больше 600 с). */
  request<T = unknown>(method: HermesMethod, params?: object, options?: HermesConnectionOptions & { timeoutMs?: number }): Promise<T>
  onEvent(listener: (event: HermesEvent) => void, options?: HermesConnectionOptions): Dispose
  onRequest(listener: (request: HermesRequest) => void, options?: HermesConnectionOptions): Dispose
  /** Ответ на вопрос агента; на уже отвеченный или отменённый: `not_found`. */
  respond(id: HermesRequest["id"], result: object, options?: HermesConnectionOptions): Promise<void>
  disconnect(options?: HermesConnectionOptions): Promise<void>
  /** Подключения: этот компьютер (первым) и сохранённые. */
  connections(): Promise<HermesConnection[]>
  /**
   * Сохранить подключение (пустой `id`: новое). Изменилось, куда ходит ядро (хост, программа, адрес,
   * пользователь): открытые соединения закрываются, при следующем `connect` ядро спросит одобрение.
   */
  saveConnection(connection: HermesTarget & { id?: string; name: string }): Promise<HermesConnection>
  /** Удалить подключение (не `local`): соединения закрываются, пароль удаляется. */
  removeConnection(id: string): Promise<void>
  /** Войти в подключение `url`: пароль спрашивает диалог ядра. `false`: отмена. */
  signIn(id: string): Promise<boolean>
  /** Забыть пароль подключения `url`. */
  signOut(id: string): Promise<void>
  /** Хосты `~/.ssh/config` для подключения по SSH. */
  sshHosts(): Promise<HermesSshHost[]>
  /** Каталоги папки на хосте удалённого подключения (выбор папки проекта). */
  listDirs(path: string, options: HermesConnectionOptions): Promise<{ path: string; dirs: { name: string; path: string }[]; error: string | null }>
  /** Рабочая папка по умолчанию на хосте удалённого подключения. */
  defaultCwd(options: HermesConnectionOptions): Promise<string | null>
  program(): Promise<HermesProgram>
  /** Сменить программу (пусто: по умолчанию); новая потребует одобрения. */
  setProgram(program: string): Promise<HermesProgram>
  /**
   * Файлы для вложения в системном диалоге (несколько; пусто: отмена). Только выбранные так пути
   * принимают `file.attach {path}` и `image.attach_bytes {path}` (картинку ядро читает само,
   * до 20 МБ; у удалённого подключения и файл уходит байтами); байты из буфера обмена:
   * `image.attach_bytes {content_base64}`.
   */
  pickFiles(options?: { title?: string }): Promise<string[]>
  /**
   * Файлы, скопированные в буфер обмена (Ctrl+C в файловом менеджере): только обычные файлы;
   * пусто: файлов в буфере нет. Вкладываются так же, как выбранные в `pickFiles`.
   */
  clipboardFiles(): Promise<string[]>
  /**
   * Картинка из буфера обмена (снимок экрана): PNG в base64 для `image.attach_bytes`; нет: `null`.
   * Звать при вставке, у которой нет ни файлов, ни текста: WebKitGTK картинку странице не отдаёт.
   */
  clipboardImage(): Promise<string | null>
  /** Папка этого компьютера в системном диалоге (проект, папка сессии); `null`: отмена. */
  pickFolder(options?: { title?: string }): Promise<string | null>
  /**
   * Картинка вложения как `data:`-адрес (показать в сообщении): `png`, `jpg`, `gif`, `webp` до 20 МБ
   * из папки Hermes (`$HERMES_HOME`, `~/.hermes`: туда gateway кладёт вложения) или выбранная
   * пользователем (`pickFiles`, `clipboardFiles`). У удалённого подключения с хоста (по его
   * правилам). Другое: `denied`, нет файла: `not_found`.
   */
  readImage(path: string, options?: HermesConnectionOptions): Promise<string>
  /**
   * HTML-превью из ответа агента (`::preview{file="…"}`) как текст: только `.html`/`.htm` до 5 МБ
   * по абсолютному пути (у удалённого подключения на хосте). Показывать в `iframe` с
   * `sandbox="allow-scripts"` (без `allow-same-origin`).
   */
  readPreview(path: string, options?: HermesConnectionOptions): Promise<string>
  /**
   * Путь из ответа агента (`` `docs/a.md` ``, `~/x.md`, `/etc/y`) как абсолютный: относительный:
   * от папки сессии `session` (её называет gateway, нужна живая сессия), `~`: от дома (у удалённого
   * подключения на хосте). Файл не читается и может не существовать.
   */
  resolvePath(path: string, options?: HermesConnectionOptions & { session?: string }): Promise<string>
  /**
   * Текстовый файл из ответа агента для просмотра (путь как в `resolvePath`): до 2 МБ, не двоичный
   * (иначе `invalid`), только внутри папки сессии, папок проектов Hermes и (у этого компьютера)
   * папки Hermes: проверка после разрешения ссылок, другое: `denied`, нет файла: `not_found`.
   * Ответ: настоящий путь и текст (не UTF-8: с заменой знаков).
   */
  readText(path: string, options?: HermesConnectionOptions & { session?: string }): Promise<{ path: string; text: string }>
  /** Папка (папка проекта Hermes) в файловом менеджере: только существующий каталог этого компьютера, иначе `denied`/`not_found`. */
  openFolder(path: string): Promise<void>
  /**
   * Файл агента (`MEDIA:`) программой по умолчанию: только существующий документ этого компьютера по
   * абсолютному пути. Папки, исполняемые файлы и ярлыки: `denied` (открытие запустило бы их).
   */
  openFile(path: string): Promise<void>
}

/** Строка таблицы диалога подтверждения: подпись и значение. */
export interface ConfirmDetail {
  label: string
  /** Переводы строк сохраняются. */
  value: string
  /** Моноширинный шрифт: пути, команды, суммы. */
  mono?: boolean
}

export interface ConfirmOptions {
  title: string
  /** Переводы строк сохраняются (список файлов); длинное описание прокручивается. */
  description?: string
  /** Таблица «подпись: значение» под описанием: что именно запустится, скачается или удалится. */
  details?: ConfirmDetail[]
  /** Предупреждение под таблицей (права, когда спросят снова), со значком. */
  note?: string
  confirmLabel?: string
  cancelLabel?: string
  /** Кнопка подтверждения красная (удаление). */
  danger?: boolean
  /**
   * Откуда спросили. Элемент (кнопка, по которой щёлкнули: `event.currentTarget`) или точка
   * (`{ clientX, clientY }`, само событие мыши): то же подтверждение всплывает поповером у него.
   * Не задано (пункт контекстного меню, команда) или элемента уже нет в документе: диалог.
   */
  anchor?: ConfirmAnchor
}

/** Опора поповера подтверждения: элемент или точка окна. */
export type ConfirmAnchor = Element | { clientX: number; clientY: number }

export interface ToastOptions {
  /** По умолчанию `info`. */
  kind?: "info" | "success" | "warning" | "error"
  description?: string
  /** Сколько показывать, мс. По умолчанию 4 с, для ошибок 8 с. */
  duration?: number
  /** Кнопка в уведомлении («Повторить», «Открыть»). */
  action?: { label: string; onSelect: () => void }
}

/** Строка списка `ctx.ui.quickPick`. */
export interface QuickPickItem {
  /** Возвращается в ответе; уникален в списке. */
  id: string
  label: string
  /** Серым справа от названия (каталог, команда); поиск идёт и по нему. */
  description?: string
  icon?: IconComponent
  /** Идёт работа: вместо значка крутится индикатор. */
  busy?: boolean
  /** Заголовок группы: строки с одним `group` идут под общим заголовком. */
  group?: string
}

export interface QuickPickOptions {
  items: QuickPickItem[]
  /** Подсказка в поле поиска. */
  placeholder?: string
  /** Что делает Enter (строка подсказок внизу). */
  enterLabel?: string
  /** Что делает Shift+Enter; не задано: второго действия нет. */
  altLabel?: string
}

export interface QuickPickResult {
  id: string
  /** Выбрано вторым действием: Shift+Enter или щелчок с Shift. */
  alt: boolean
}

export interface PluginUI {
  /** Всплывающее уведомление в общем стиле приложения. */
  toast(message: string, options?: ToastOptions): void
  /**
   * Уведомление на рабочем столе (когда окно неактивно). `true`, если по нему щёлкнули: окно уже
   * развёрнуто и в фокусе, осталось показать нужное; `false`: закрыли или оно истекло.
   */
  desktopNotify(options: { title: string; body?: string; actionLabel?: string }): Promise<boolean>
  /**
   * Контекстное меню в точке события (`onContextMenu`). Рисует приложение: вид и клавиатура
   * у всех плагинов одинаковые. Открытое меню одно: новое закрывает предыдущее.
   */
  contextMenu(event: { clientX: number; clientY: number; currentTarget?: EventTarget | null }, items: MenuItem[]): void
  /** Диалог подтверждения; `true`: пользователь подтвердил. */
  confirm(options: ConfirmOptions): Promise<boolean>
  /**
   * Список с поиском поверх окна (переключатель сеансов, выбор цели): ↑↓, Enter, Shift+Enter, Esc.
   * `null`: закрыли без выбора (фокус вернётся туда, где был). Выбор переводит фокус сам плагин.
   */
  quickPick(options: QuickPickOptions): Promise<QuickPickResult | null>
  /**
   * Внешняя ссылка в браузере (программе по умолчанию). Только `http:`, `https:` и `mailto:`;
   * другой адрес: отказ (`Error`). Ошибку показывает плагин.
   */
  openUrl(url: string): Promise<void>
}

// ---------- агенты ACP ----------

/** Код ошибки `ctx.agents`. `declined`: пользователь не одобрил запуск агента. */
export type AgentErrorCode =
  | "not_found"
  | "not_approved"
  | "declined"
  | "denied"
  | "invalid"
  | "agent"
  | "timeout"
  | "disconnected"
  | "busy"
  | "unsupported"
  | "io"

export class AgentError extends Error {
  readonly code: AgentErrorCode
  /** Ошибка JSON-RPC агента: `{ code, message, data }` (у `pi-acp` нет входа: `-32000`, `data.authMethods`). */
  readonly agent: { code: number; message: string; data?: unknown } | null
  constructor(code: AgentErrorCode, message: string, agent: AgentError["agent"] = null) {
    super(message)
    this.name = "AgentError"
    this.code = code
    this.agent = agent
  }
}

/** Запись агента плагина: что запускать. `id` пуст: новая запись. */
export interface AgentRecord {
  id?: string
  name: string
  /** Программа: абсолютный путь, `~/…` или имя из `PATH` (запасные: `~/.local/bin`, volta, fnm, nvm). */
  command: string
  args?: string[]
  /** Файл окружения `KEY=VALUE` (абсолютный путь или `~/…`); пусто: без него. */
  envFile?: string
}

export interface AgentInfo {
  id: string
  name: string
  command: string
  args: string[]
  envFile: string
  /** Найденная программа; `null`: не найдена. */
  program: string | null
  /** Запуск одобрен пользователем (изменение программы, аргументов или файла окружения снимает одобрение). */
  approved: boolean
  /** Агент каталога, поставивший запись (`install`); `null`: своя запись плагина. */
  source: string | null
}

/** Релиз агента каталога (GitHub, описание версии рядом с архивом). */
export interface AgentRelease {
  tag: string
  version: string
  publishedAt: string | null
  archiveName: string
  archiveUrl: string
  /** Размер архива; у пакета npm заранее неизвестен (0). */
  size: number
  /** `sha256` архива релиза GitHub; у пакета npm пусто. */
  sha256: string
  /** `integrity` пакета npm (`sha512-…`). */
  integrity: string | null
  /** Точка входа внутри архива. */
  entry: string
  /** Требование к Node (`>=22.19.0`). */
  node: string | null
  /** Версия агента (pi), с которой релиз проверен. */
  testedWith: string | null
  upstreamCommit: string | null
}

/**
 * Ход установки агента каталога (`install({ onProgress })`). `stage`: `download` (`done` из `total`
 * байт архива), `verify` (сумма), `unpack`, `deps` (зависимости npm: `done` байт в папке пакета;
 * общего объёма npm не сообщает, `total` нет).
 */
export interface AgentInstallProgress {
  stage: "download" | "verify" | "unpack" | "deps"
  done?: number
  total?: number
}

/** Агент, чьи навыки описывает `ctx.agents.skills()`. */
export type SkillAgent = "pi" | "claude" | "codex" | "hermes"

/** Каталог навыков агента. */
export interface SkillLocation {
  /**
   * `shared`: `~/.agents/skills` (Agent Skills, читают pi и Codex), `claude`: `~/.claude/skills`,
   * `claude-plugin`: навыки включённого плагина Claude Code, `pi`: `~/.pi/agent/skills`,
   * `codex`: `~/.codex/skills`, `hermes`: `~/.hermes/skills`, `hermes-external`: папка из `skills.external_dirs`.
   */
  kind: "shared" | "claude" | "claude-plugin" | "pi" | "codex" | "hermes" | "hermes-external"
  path: string
  /** Агенты, которые читают навыки отсюда. */
  agents: SkillAgent[]
  exists: boolean
  /** Плагин Claude Code (`claude-plugin`). */
  plugin?: string
}

/** Навык в каталоге (один и тот же файл через ссылки бывает в нескольких каталогах). */
export interface SkillEntry {
  /** Имя для агента: имя папки; у плагина Claude Code `<плагин>:<папка>`. */
  name: string
  /** Описание из frontmatter `SKILL.md`, в одну строку. */
  description: string
  /** Индекс в `SkillsReport.locations`. */
  location: number
  /** Папка навыка в каталоге (без разрешения ссылок). */
  path: string
  /** `SKILL.md` после разрешения ссылок; `null`: ссылка битая или файла нет. */
  file: string | null
  /** Папка навыка: ссылка сюда. */
  link: string | null
  /** Подпапка каталога (категория Hermes, `.system` Codex). */
  category: string | null
  /** Выключен у агента каталога (`skills.disabled` Hermes). */
  disabled: boolean
}

/** Использование навыка агентом: оценка по журналам сессий, у Hermes его счётчик. */
export interface SkillUsage {
  agent: SkillAgent
  skill: string
  count: number
  /** Последний вызов, ISO 8601 как записал агент. */
  lastUsed: string | null
}

export interface SkillsReport {
  /** Агенты, чья папка настроек есть в домашнем каталоге. */
  agents: SkillAgent[]
  locations: SkillLocation[]
  skills: SkillEntry[]
  usage: SkillUsage[]
}

/** Агент каталога ядра: последний релиз, установленная версия, нужные программы. */
export interface AgentCatalogEntry {
  id: string
  name: string
  description: string
  /** `owner/repo` на GitHub или имя пакета npm. */
  repository: string
  /** Происхождение: релизы GitHub или пакет npm (зависимости ставит `npm install --ignore-scripts`). */
  kind: "github" | "npm"
  /** Страница источника. */
  url: string
  latest: AgentRelease | null
  /** Когда релизы проверены последний раз (мс от эпохи). */
  checkedAt: number | null
  /** Последняя проверка не удалась (показан последний известный релиз). */
  error: string | null
  installed: { tag: string; version: string; sha256: string; integrity: string | null; entry: string; installedAt: number } | null
  /** Папка установки и программа запуска (`node`; у готовой сборки сама программа агента). */
  dir: string
  program: string | null
  /** Команда запуска после установки: программа и аргументы; пусто, пока нет релиза или Node. */
  run: string[]
  /** Нужные программы (`node` с версией, `pi`): `ok: false`, если нет или старая. */
  requirements: { name: string; found: string | null; version: string | null; need: string | null; ok: boolean }[]
  /** Все нужные программы есть. */
  ready: boolean
  /** Есть версия новее установленной. */
  update: boolean
  /** Запись агента плагина, созданная установкой. */
  agentId: string | null
}

export interface AgentStatus {
  agent: string
  /** `failed`: процесс завершился сам (причина в `reason`, с хвостом stderr); `closed`: закрыт. */
  state: "starting" | "connected" | "failed" | "closed"
  reason: string | null
  /** Из ответа `initialize`. */
  protocolVersion: unknown
  agentInfo: { name?: string; title?: string; version?: string } | null
  capabilities: Record<string, unknown> | null
  authMethods: unknown[] | null
  /** Сколько переменных прочитано из файла окружения. */
  envCount: number | null
  /** Идёт ход (`session/prompt` ждёт ответа). */
  busy: boolean
}

/** Методы ACP, доступные плагину; `initialize` и `authenticate` выполняет ядро. `session/cancel`: уведомление (ответ `null`). */
export type AcpMethod =
  | "session/new"
  | "session/load"
  | "session/resume"
  | "session/list"
  | "session/delete"
  | "session/fork"
  | "session/close"
  | "session/prompt"
  | "session/cancel"
  | "session/set_config_option"
  | "session/set_mode"
  /** Имя сессии (агент с `sessionCapabilities.title`). */
  | "session/set_title"

/** Уведомление агента (`session/update` и прочие). */
export interface AgentEvent {
  method: string
  params: Record<string, unknown>
}

/** Запрос агента к клиенту: `session/request_permission`, `elicitation/create`. Ответ: `respond`. */
export interface AgentRequest {
  id: string
  method: string
  params: Record<string, unknown>
}

/**
 * Агенты по Agent Client Protocol (pi через `pi-acp`, Claude Code, Codex…). Процесс агента живёт
 * в ядре (перезагрузка окна его не рвёт, выключение плагина закрывает), запускается только
 * одобренный пользователем (диалог ядра). Записи агентов плагина хранит ядро.
 * `mcpServers` в `session/new|load|resume|fork` ядро ставит пустым, `cwd` должен быть
 * существующей абсолютной папкой. Единственное исключение: поле `nakamaTasks: {project, task,
 * attempt, tools}` (очередь задач): по нему ядро само ставит один сервер `nakama-tasks`, команда:
 * свой бинарник с подкомандой `mcp-tasks` (`project`: абсолютная папка с `.nakama/tasks`, `task`:
 * `T<номер>`, `attempt` от 1, `tools`: `worker` или `planner`; иначе `AgentError("invalid")`).
 * Запросы агента к файлам и терминалу ядро отклоняет.
 */
export interface PluginAgents {
  list(): Promise<AgentInfo[]>
  /** Создать или изменить запись; изменённый запуск требует нового одобрения (работающий процесс закрывается). */
  save(agent: AgentRecord): Promise<AgentInfo>
  remove(agentId: string): Promise<void>
  /** Проверить файл окружения: число переменных или `AgentError("invalid")` с номером строки. Значения и имена не отдаются. */
  checkEnv(agentId: string): Promise<number>
  /** Запустить агента (не одобрен: диалог ядра) и выполнить `initialize`; работающий: подключить окно. */
  connect(agentId: string): Promise<AgentStatus>
  status(agentId: string): Promise<AgentStatus | null>
  onStatus(agentId: string, listener: (status: AgentStatus) => void): Dispose
  /** Метод ACP; ошибка агента: `AgentError("agent")` с его `{code, message, data}`. Срок по умолчанию 60 с, наибольший 6 ч. */
  request<T = unknown>(agentId: string, method: AcpMethod, params?: object, options?: { timeoutMs?: number }): Promise<T>
  onEvent(agentId: string, listener: (event: AgentEvent) => void): Dispose
  onRequest(agentId: string, listener: (request: AgentRequest) => void): Dispose
  /** Ответ на запрос агента: результат или ошибка JSON-RPC. */
  respond(agentId: string, requestId: string, answer: { result: unknown } | { error: { code: number; message: string } }): Promise<void>
  disconnect(agentId: string): Promise<void>
  /** Папка (новой сессии) в системном диалоге; `null`: отмена. */
  pickFolder(options?: { title?: string }): Promise<string | null>
  /** Файлы для вложения в системном диалоге; пусто: отмена. Ядро запоминает их как выбранные пользователем. */
  pickFiles(options?: { title?: string }): Promise<string[]>
  /** Файлы, скопированные в файловом менеджере (`text/uri-list`): пути, запоминаются как выбранные. */
  clipboardFiles(): Promise<string[]>
  /** Картинка из буфера обмена (снимок экрана, его WebKitGTK странице не отдаёт): PNG в base64 или `null`. */
  clipboardImage(): Promise<string | null>
  /**
   * Записи папки (имена, `dir`) внутри папок сессий агентов плагина (`cwd` и `additionalDirectories`
   * успешных `session/new|load|resume|fork`): дополнение `@путь`. Вне них: `AgentError("denied")`.
   */
  listDir(path: string): Promise<{ name: string; dir: boolean }[]>
  /**
   * Картинка `data:`-адресом: выбранная пользователем (`pickFiles`, `clipboardFiles`) или внутри
   * папок сессий агентов плагина (картинка из ответа); иначе `AgentError("denied")`.
   */
  readImage(path: string): Promise<string>
  /**
   * Текстовый файл по абсолютному пути (путь из ответа агента) только внутри папок сессий агентов
   * плагина, до 2 МБ, проверка после `canonicalize`; вне них `denied`, двоичный `invalid`.
   */
  readText(path: string): Promise<{ path: string; text: string }>
  /**
   * Записать новый файл (вложение с телефона) по абсолютному пути внутри папок сессий агентов
   * плагина: недостающие папки создаются, существующий файл не перезаписывается (имя получает
   * « (2)»…), проверка после `canonicalize`; вне папок `denied`, `..`, скрытое имя, не base64 `invalid`.
   * Ответ: настоящий путь записанного файла.
   */
  saveFile(path: string, base64: string): Promise<string>
  /** Файл из папки сессии агента программой по умолчанию; исполняемые и вне папок: `denied`. */
  openFile(path: string): Promise<void>
  /** Папка внутри папок сессий агентов плагина в файловом менеджере; вне них `denied`, не папка `invalid`. */
  openFolder(path: string): Promise<void>
  /**
   * Агенты каталога ядра. Релизы проверяются в сети не чаще раза в 6 часов, `refresh`: сразу;
   * без сети: последнее известное (`error`).
   */
  catalog(options?: { refresh?: boolean }): Promise<AgentCatalogEntry[]>
  /**
   * Поставить или обновить агента каталога до последнего релиза: диалог ядра (источник, версия,
   * `sha256`, команда запуска), затем скачивание с проверкой суммы; `onProgress` получает ход
   * установки (этап и байты) для полосы прогресса. Запись агента одобрена
   * вместе с установкой; работающий процесс прежней версии закрывается. Отказ:
   * `AgentError("declined")`, агент посреди хода: `AgentError("busy")`.
   */
  install(catalogId: string, options?: { envFile?: string; onProgress?: (p: AgentInstallProgress) => void }): Promise<AgentInfo>
  /** Удалить агента каталога (диалог ядра): запись, процесс и папку установки. Разговоры остаются у агента. */
  uninstall(catalogId: string): Promise<void>
  /**
   * Опись навыков агентов этого компьютера (pi, Claude Code, Codex, Hermes): каталоги, навыки
   * с описанием и ссылками, оценка использования по журналам сессий. Только чтение; текст
   * навыка не отдаётся (показать: `ctx.pages.openFile(file)`).
   */
  skills(): Promise<SkillsReport>
}

export interface PluginContext {
  readonly manifest: Readonly<PluginManifest>
  i18n: PluginI18n
  sidebar: {
    addItem(item: SidebarItemSpec): Dispose
    addSection(section: SidebarSectionSpec): Dispose
    /**
     * Показать секцию этого плагина: развернуть её боковую панель (если свёрнута) и прокрутить к секции.
     * На узком окне правая панель скрыта всегда: тогда ничего не происходит.
     */
    reveal(sectionId: string): void
    /**
     * Перечитать `visible()` секций: ядро вызывает его само при смене страницы и вкладки, а
     * состояние плагина (появились записи) меняется без них.
     */
    refresh(): void
  }
  spaces: {
    /** Своё пространство; выключили плагин: оно пропадает, открытым становится первое. */
    register(space: SpaceSpec): Dispose
    /** Отметка своего пространства в переключателе; `null`: убрать. Не сохраняется, снимается при выключении плагина. */
    setBadge(spaceId: string, badge: SpaceBadge | null): void
    /**
     * Своё пространство открыто (видно пользователю). Скрытое можно не обновлять: например,
     * копить изменения и применить при входе (`subscribe`).
     */
    isOpen(spaceId: string): boolean
    /** Подписка на смену открытого пространства. */
    subscribe(listener: () => void): Dispose
  }
  /**
   * Вкладки над основной областью. Страница без ресурса (`pages.open`): одна вкладка на страницу;
   * страница с ресурсами (документы): вкладка на каждый ресурс. Закрытие, порядок, закрепление,
   * клавиши (Ctrl+W, Ctrl+Tab, Ctrl+Shift+T) и сохранение между запусками на ядре.
   */
  tabs: {
    /** Открыть вкладку ресурса или перейти на уже открытую. */
    open(tab: TabSpec, how?: TabOpenMode, where?: TabOpenOptions): void
    /** Временная вкладка становится постоянной (первая правка в документе). */
    keep(page: string, resource: string): void
    /**
     * Ресурс активной вкладки этой страницы в открытом пространстве: в группе в фокусе, иначе в другой;
     * нет: `null`. Для команд и боковых панелей; страница берёт свой ресурс из `usePageResource()`.
     */
    active(page: string): string | null
    /** Ресурсы всех открытых вкладок этой страницы (во всех пространствах): что держать в памяти. */
    list(page: string): string[]
    /** Ресурсы этой страницы на экране: активные вкладки обеих групп открытого пространства. */
    shown(page: string): string[]
    /** Новый текст или подсказка вкладки ресурса. */
    update(page: string, resource: string, tab: { title?: string; tooltip?: string }): void
    /** Индикатор работы на вкладке ресурса (крутящийся значок); не сохраняется, снимается при выключении плагина. */
    setBusy(page: string, resource: string, busy: boolean): void
    /** Ресурс переименовали или перенесли: вкладки переходят на новый (`from` и всё внутри `from/`). */
    retarget(page: string, from: string, to: string, describe: (resource: string) => { title?: string; tooltip?: string }): void
    /** Закрыть вкладки ресурса (и всё внутри `resource/`), даже закреплённые: файл удалён. */
    close(page: string, resource: string): void
    /**
     * Рабочая папка активной вкладки (страницы любого плагина, см. `PageSpec.folder`): в группе, где
     * курсор ввода, иначе в группе в фокусе; нет: `null`.
     */
    folder(): string | null
    /** Изменились вкладки или активная вкладка. */
    subscribe(listener: () => void): Dispose
  }
  pages: {
    register(page: PageSpec): Dispose
    /** Открыть страницу этого плагина по её id. Заголовки перечитываются: можно вызывать повторно. */
    open(pageId: string): void
    /** Id открытой страницы этого плагина или `null`, если открыто что-то другое. */
    current(): string | null
    /**
     * Страница этого плагина на экране: активная вкладка одной из групп открытого пространства, в
     * том числе чужого (страница Git рядом с чатом агента). Для страниц без ресурса; с ресурсом:
     * `tabs.shown`.
     */
    shown(pageId: string): boolean
    /** Подписка на смену открытой страницы. */
    subscribe(listener: () => void): Dispose
    /**
     * Открыть файл на странице «Файл» ядра (абсолютный путь): текст с подсветкой и правкой, Markdown и
     * HTML: ещё и вид, картинки. Плагин содержимое не получает: показывает и правит ядро. `line`:
     * строки выделить и показать.
     */
    openFile(path: string, options?: OpenFileOptions): void
  }
  commands: {
    /** Регистрирует команду `<pluginId>.<id>`. */
    register(id: string, handler: CommandHandler): Dispose
    /** Выполняет команду по полному id, в том числе команду другого плагина. */
    execute<T = unknown>(fullId: string, ...args: unknown[]): Promise<T>
    /** Команда зарегистрирована (плагин с ней включён). */
    has(fullId: string): boolean
  }
  settings: PluginSettings
  /** Состояние вида в localStorage (см. `PluginState`; настройки: `settings`). */
  state: PluginState
  files: PluginFiles
  git: PluginGit
  sync: PluginSync
  /** Связь с телефоном: канал компаньона в шифрованном хранилище. */
  companion: PluginCompanion
  terminal: PluginTerminal
  hermes: PluginHermes
  /** Агенты ACP: записи, процесс в ядре, методы `session/*`. */
  agents: PluginAgents
  ui: PluginUI
  app: {
    /**
     * Вызвать перед закрытием окна (сохранить несохранённое). Окно ждёт обработчики,
     * но не дольше 3 секунд.
     */
    onBeforeClose(handler: () => void | Promise<void>): Dispose
    /** Окно приложения активно (в фокусе): свёрнутое или за другим окном: `false`. */
    isFocused(): boolean
    /**
     * Основной размер шрифта контента (px) из настроек приложения: размер по умолчанию для
     * документов, чатов и прочего содержимого плагина. В CSS: `var(--content-font-size)`.
     */
    fontSize(): number
    /** Подписка на смену `fontSize()`. */
    onFontSizeChange(listener: () => void): Dispose
    /** Формат даты и времени из настроек приложения («Дата и время»); объект меняется только при смене. */
    dateTime(): DateTimePrefs
    /** Подписка на смену `dateTime()`. */
    onDateTimeChange(listener: () => void): Dispose
    /**
     * Дата и время по настройкам приложения и языку интерфейса (`style` по умолчанию `datetime`).
     * `value`: миллисекунды Unix или `Date`; неверная дата: пустая строка. В React: `useFormatDate(ctx)`.
     */
    formatDate(value: number | Date, style?: DateTimeStyle): string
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

/** React-хук: основной размер шрифта приложения (`ctx.app.fontSize()`), перерисовка при смене. */
export function useAppFontSize(ctx: PluginContext): number {
  return useSyncExternalStore(ctx.app.onFontSizeChange, () => ctx.app.fontSize())
}

/**
 * React-хук: `ctx.app.formatDate`, компонент перерисовывается при смене формата даты и времени
 * в настройках приложения и языка интерфейса (функция новая после каждой смены).
 */
export function useFormatDate(ctx: PluginContext): PluginContext["app"]["formatDate"] {
  const prefs = useSyncExternalStore(ctx.app.onDateTimeChange, () => ctx.app.dateTime())
  useT(ctx)
  const language = ctx.i18n.language
  return useMemo(
    () => (value, style) => ctx.app.formatDate(value, style),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- новая функция при смене формата и языка
    [ctx, prefs, language],
  )
}

/**
 * Длина для `style` в левой панели: `px`: при размере шрифта меню по умолчанию (14 px). Значение
 * считается от `--spacing`, поэтому отступы растут вместе с «Размером шрифта бокового меню», как
 * утилиты Tailwind (`pl-2`, `size-4`). Голые px и rem в панели не масштабируются.
 */
export function sidebarPx(px: number): string {
  return `calc(var(--spacing) * ${px / 4})`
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

/** React-хук: значение состояния вида (`ctx.state`), компонент перерисовывается при его изменении. */
export function useViewState<T>(
  ctx: PluginContext,
  key: string,
  fallback: T,
): [T, (value: T) => void] {
  const value = useSyncExternalStore(
    ctx.state.subscribe,
    () => ctx.state.get(key, fallback),
  )
  return [value, (v: T) => ctx.state.set(key, v)]
}
