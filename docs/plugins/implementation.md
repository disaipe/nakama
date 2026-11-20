# Реализация плагина

## 1. Создать плагин

Плагины репозитория живут в `plugins/<имя>/` (workspace `plugins/*`), шаблон — `plugin-template/`.

```bash
cp -r plugin-template plugins/<имя>
rm -rf plugins/<имя>/dist plugins/<имя>/node_modules
# manifest.json: id, name, version, description, author; apiVersion: 1
# package.json: "name": "nakama-plugin-<id>"
bun install                              # из корня — подключит новый workspace (зависимости — только через bun)
npm run build -w plugins/<имя>
```

`id` = имя папки в `dist/` и в папке плагинов: `a-z`, `0-9`, `-`, не начинается с `-`, не `core`.

Структура:

```
plugins/<имя>/
  manifest.json
  package.json          # build = typecheck (+ test) + vite build; dev = vite build --watch --mode development
  vite.config.ts        # export default nakamaPlugin(import.meta.dirname) — не менять
  tsconfig.json         # алиас @/* → src/*, allowImportingTsExtensions
  README.md             # описание для пользователя (кнопка «Подробнее»)
  docs/                 # картинки к README
  src/
    main.tsx            # definePlugin({ activate, deactivate })
    i18n.ts             # translations: { en: {...}, ru: {...} }
    style.css           # утилиты Tailwind + тема приложения
    components/ui/      # нужные компоненты shadcn, скопированные из src/components/ui приложения
  tests/*.test.ts       # node --test, чистая логика
```

## 2. Точка входа

```tsx
import { definePlugin } from "@nakama/plugin-api"
import { FileTextIcon } from "lucide-react"

import "./style.css"
import { translations } from "./i18n"
import { createMainPage } from "./main-page"

let state: MyState | null = null   // состояние, которое надо дописать в deactivate

export default definePlugin({
  activate(ctx) {
    ctx.i18n.addTranslations(translations)
    const t = (key: string) => () => ctx.i18n.t(key)   // подпись, которая следует за языком

    ctx.pages.register({ id: "main", title: t("pageTitle"), component: createMainPage(ctx) })
    ctx.sidebar.addItem({ id: "open", title: t("sidebar"), icon: FileTextIcon, page: "main" })
    defineSettings(ctx)
    ctx.app.onBeforeClose(() => state?.flush())
  },
  async deactivate() {
    await state?.flush()   // регистрации ctx ядро снимет само; здесь — только своё
    state = null
  },
})
```

Правила:

- **Всё — через `ctx`.** Регистрации снимаются ядром автоматически. Таймеры, подписки вне `ctx`, соединения — через `ctx.onDispose(fn)` или в `deactivate`.
- **Компоненты получают `ctx` замыканием**: фабрика `createXxx(ctx, ...)` возвращает компонент (`createEditorPage`, `createSidebarTree`). Не держите `ctx` в глобальной переменной модуля.
- **Состояние плагина** вне React — класс с подпиской и хук `useSyncExternalStore` (образец — `plugins/markdown-library/src/observable.ts`: `Observable` + `useObservable`). Не создавайте контексты React ради этого.
- **Асинхронный `activate`** допустим, но окно ждёт его: долгую загрузку (`void lib.load()`) запускайте без `await`.
- Ошибки, которые пользователь должен увидеть, — `ctx.ui.toast(..., { kind: "error" })`; остальное — `ctx.log`.

## 3. Страницы и панели

- `ctx.pages.register({ id, title, component })` — страница в основной области. Заголовок в шапке — `title`; функцией можно показывать, например, имя открытого файла. `ctx.pages.open(id)` открывает и перечитывает заголовок.
- `ctx.sidebar.addSection({ id, title, component, action?, side?, visible?, order? })` — секция панели: дерево слева, оглавление справа (`side: "right"`). `visible()` вызывается при каждой отрисовке и смене страницы — показывайте контекстные секции только на своей странице: `visible: () => ctx.pages.current() === "main"`. `ctx.sidebar.reveal(id)` — развернуть панель с секцией (если свёрнута) и прокрутить к ней.
- `ctx.sidebar.addItem` — пункт в группе «Плагины» для входа на страницу.
- **Готовые инструменты** — чтобы одинаковое поведение не писать в каждом плагине заново:
  - поиск: `compileFind(query, { caseSensitive, wholeWord, regex })` → `RegExp` / `Error` / `null`, `findInText(text, re)` → совпадения, `useFind()` — состояние (запрос, флаги, текущее совпадение) из `@nakama/plugin-api`; панель `FindBar` (как в VS Code: «Aa», «слово целиком», «.*», счётчик, Enter / Shift+Enter, Esc, Alt+C/W/R) — из `@nakama/plugin-api/ui`. Где искать, как подсвечивать и куда прокручивать — дело плагина; Ctrl+F и F3 плагин ловит сам, пока его место поиска на экране. Образец — `plugins/git/src/diff-view.tsx`;
  - `ResizeHandle` из `@nakama/plugin-api/ui` — та же ручка, что у боковых панелей (мышь, двойной клик — по умолчанию, стрелки, Home/End).

  Компоненты `@nakama/plugin-api/ui` отдаёт приложение во время работы (как React), их классы Tailwind попадают в CSS плагина через `theme.css`. Новое в них — правка ядра: нужен `npm run build:app`.
- **Вкладки.** `ctx.pages.open(id)` открывает страницу вкладкой (одна вкладка на страницу; уже открытая — активируется). Страница документов открывает вкладку на каждый ресурс: `ctx.tabs.open({ page, resource, title, tooltip }, how)`, где `resource` — строка плагина (абсолютный путь файла), `how` — намерение: `"browse"` (клик в дереве), `"keep"` (двойной клик), `"new"` (меню «Открыть в новой вкладке», средняя кнопка). Что именно произойдёт — временная вкладка как в VS Code или текущая вкладка как в Obsidian — решает настройка приложения «Открытие документов», плагин её не читает. Страница показывает документ `ctx.tabs.active(page)` и держит в памяти документы `ctx.tabs.list(page)` (подписка — `ctx.tabs.subscribe`): так у каждой вкладки своя история правок, а закрытая вкладка освобождает документ (сохранив его). Первая правка — `ctx.tabs.keep(page, resource)`; переименование — `ctx.tabs.retarget`, удаление — `ctx.tabs.close` (закрывает и закреплённые). `PageSpec.tabMenu(resource)` добавляет пункты в меню вкладки. Закрепление, закрытие (Ctrl+W, средняя кнопка, «Закрыть другие/справа/все» — закреплённые пропускаются), Ctrl+Tab, Ctrl+Shift+T, перетаскивание, прокрутка страницы каждой вкладки и сохранение вкладок между запусками — ядро. Образец — `plugins/markdown-library/src/library.ts`.
- **Пространства.** Плагину с собственным разделом работы (заметки, git) — своё пространство, чтобы его меню не смешивалось с чужими: `ctx.spaces.register({ id, title, icon, order?, page? })` (`id` без точки, `page` — страница при первом входе). Левые секции, пункты и страницы относятся к пространству через `space: "<id>"` (своё) или `space: "<pluginId>.<id>"` (дополнить чужое); без `space` — «Главная». Ядро само: показывает в левой панели только секции открытого пространства (правая следует за страницей), хранит свой набор вкладок у каждого пространства и открытое пространство между запусками, переключает пространство при `pages.open` страницы другого пространства, а при выключении плагина открытого пространства — уходит в «Главную». «Плагины» и «Настройки» видны во всех пространствах. Пространство не нужно маленькому плагину с одной страницей — ему хватит пункта в «Главной».

## 4. Настройки

Простые настройки описываются полями — их рисует приложение в диалоге «Настройки» (раздел с именем плагина):

```ts
ctx.settings.define([
  {
    type: "select", key: "font", default: "app",
    label: t("settings.font"), description: t("settings.fontHint"),
    options: [{ value: "app", label: t("font.app") }, { value: "custom", label: t("font.custom") }],
  },
  { type: "text", key: "customFont", default: "", label: t("settings.customFont"),
    visible: () => ctx.settings.get<string>("font", "app") === "custom" },
  { type: "number", key: "fontSize", default: 15, min: 10, max: 32, unit: "px", label: t("settings.fontSize") },
  { type: "toggle", key: "wrap", default: true, label: t("settings.wrap") },
])
```

- Типы полей: `select`, `number` (min/max/step/unit; вне диапазона — приводится к границе), `text` (placeholder), `toggle`.
- `visible()` пересчитывается при любом изменении настроек плагина — зависимые поля.
- Повторный `define` заменяет поля.
- В компонентах значение читается хуком `useSetting(ctx, key, default)` → `[value, setValue]`; компонент перерисуется при изменении. Значения по умолчанию держите в одном месте (`DEFAULTS` в `settings.ts`) и передавайте одинаковые в `define` и `useSetting`.
- Настройки применяются сразу, без перезапуска и без кнопки «Сохранить».
- Нужен нестандартный интерфейс — `ctx.settings.registerPanel(Component)`, он показывается под полями.
- Состояние интерфейса (режим «редактор/просмотр» и т. п.) тоже можно хранить в `ctx.settings`, не объявляя полей.

Образец — `plugins/markdown-library/src/settings.ts`.

## 5. Тексты и языки

- Все строки интерфейса — в `src/i18n.ts`, обязательно `en` и `ru`, одинаковый набор ключей. Ключи с точками по смыслу: `menu.rename`, `error.exists`, `settings.font`.
- В компонентах — `const t = useT(ctx)`; в обработчиках вне React — `ctx.i18n.t(key, values)`; интерполяция `{{name}}`.
- Подписи, которые хранит ядро (`title`, `label`, `description`), — функциями `() => ctx.i18n.t(key)`, не готовыми строками: иначе не переведутся при смене языка.
- Числа, даты, размеры — через `Intl` с `ctx.i18n.language`.

## 6. Файлы

- Доступ только к папкам, которые пользователь выбрал в системном диалоге `ctx.files.addRoot()`; список хранит приложение. Пути — относительные к корню, разделитель `/`.
- `readText` возвращает `{ content, version }`. Пишите с `expectedVersion`: файл, изменённый снаружи, не затрётся — будет `FileError` с кодом `conflict`.
- Ошибки — `FileError` (`import { FileError } from "@nakama/plugin-api"`), коды: `denied`, `not_found`, `conflict`, `too_large`, `exists`, `invalid_name`, `io`. Проверяйте `e instanceof FileError && e.code === "..."`.
- `writeText` перезаписывает только существующий файл; новые — `createFile`/`createDir` (без перезаписи, `exists`). Удаление — `trash` (системная корзина) и только после `ctx.ui.confirm({ danger: true })`.
- `onChange` сообщает об изменениях в папках плагина, включая собственные записи — сверяйте `version`, чтобы не перечитывать своё.
- **Файл пользователя — источник истины.** Пишите только после настоящей правки и байт в байт сохраняйте то, что не менялось: переводы строк (CRLF), BOM, frontmatter. Не переформатируйте документ целиком.
- Несохранённое дописывайте: по таймеру после правки, при смене документа, в `ctx.app.onBeforeClose` и в `deactivate`.

### Git

- Репозитории выбирает пользователь: `ctx.git.addRepo()` (системный диалог; выбран подкаталог или worktree — добавится основной рабочий каталог), список хранит приложение. Методы принимают абсолютный путь репозитория или его worktree; другой путь — `GitError` с кодом `denied`.
- Работает установленный `git` (2.36+) с настройками, хуками и ключами пользователя. Аргументы git собирает приложение — плагин передаёт только данные.
- Ошибки — `GitError` (`import { GitError } from "@nakama/plugin-api"`), коды: `denied`, `not_repo`, `not_installed`, `invalid`, `timeout`, `failed` (вывод git — в `stderr`, показывайте его в `description` toast), `io`.
- `status(path)` — изменённые файлы рабочего каталога, `worktrees(repo)` — основной и связанные рабочие каталоги, `reveal(path)` — открыть рабочий каталог в файловом менеджере.
- `log(path, query)` — история в topo-порядке порциями (`skip`/`limit`), поиск по сообщению (`grep`) и автору, только выбранные ветки (`refs`), поиск везде сразу (`text`: сообщение, автор, хеш); `findCommit` — по началу хеша; `refs` — ветки, удалённые ветки и теги; `commit` — подробности и файлы коммита.
- `diff(path, { kind, file, origPath?, oid?, context?, ignoreWhitespace? })` — изменения одного файла текстом `git diff` (`worktree` — рабочий каталог против индекса, `staged` — индекс против HEAD, `untracked` — новый файл целиком, `commit` — против первого родителя); больше 8 МБ — обрезается (`truncated`). Пути — буквально, без магии pathspec; путь вне рабочего каталога — `invalid`.
- Изменение: `stage`/`unstage(path, files)`, `discard(path, files)` (не подготовленные изменения; новые файлы — в корзину; перед вызовом — `ctx.ui.confirm` с `danger`), `createCommit(path, { message, amend?, signoff?, signal? })` (сообщение — через stdin, хуки выполняются).
- Сеть: `fetch`, `pull({ mode: "ff-only" | "rebase" | "merge", remote?, branch? })`, `push({ remote?, branch?, setUpstream?, forceWithLease? })`, `remotes`; настройка удалённых — `remoteList` (адреса без паролей и токенов, флаг `secret`), `addRemote`, `renameRemote`, `setRemoteUrl`, `removeRemote` (транспорты `ext::`/`fd::` не принимаются). По одной на репозиторий (иначе `busy`), прогресс — `onProgress(line)`, отмена — `signal` (`AbortController`): останавливаются git и его ssh. Пароли не спрашиваются: ssh — из ssh-agent (`BatchMode`), https — credential helper; иначе код `auth`. Коды для действий пользователя: `no_upstream` (push с `setUpstream`), `rejected` (pull и push снова или force with lease), `diverged` (pull с rebase или merge), `conflict`.
- Ветки и теги: `createBranch`, `switch` (ветка, удалённая ветка с отслеживанием или коммит; `dirty` — повторить со `stash`), `renameBranch`, `deleteBranch` (`not_merged` — повторить с `force` после красного подтверждения), `setUpstream`, `createTag` (с `message` — аннотированный), `deleteTag`, `pushTags`, `deleteRemoteRef`. Имена проверяет git (`check-ref-format`); занятое имя — `exists`, недопустимое — `invalid`. У `refs()` для локальных веток — `upstream`.
- Worktree: `addWorktree(repo, { location, branch | newBranch + from | newBranch + remote | from })` возвращает путь; `location = { base?, name }` — имя каталога в базе, база — по умолчанию (`worktreeBase`, `<родитель>/<репозиторий>.worktrees`) или выбранная пользователем (`pickWorktreeBase`, системный диалог), иначе `denied`. `removeWorktree(path, { force })` (изменения — `dirty`), `lockWorktree`/`unlockWorktree` (заблокированный — `locked`), `moveWorktree(path, location)` (на месте — без выбора базы), `pruneWorktrees(repo)`. Ветка уже выбрана в другом рабочем каталоге — `checked_out`. Основной рабочий каталог удалить или перенести нельзя.
- История: `merge(path, { rev, noFf })`, `rebase(path, onto)`, `cherryPick`, `revert` возвращают `{ stopped, output }`: конфликт — не ошибка, а `stopped: "merge" | "rebase" | …`; дальше `operation(path, "continue" | "skip" | "abort")` и `resolve(path, file, "ours" | "theirs")` или `resolve(path, file)` — отметить решённым. Идёт другая операция — `busy`, изменения мешают — `dirty`. `reset(path, oid, "soft" | "mixed" | "hard")` — `hard` только после красного подтверждения.
- Stash: `stashes`, `stashPush(path, { message, includeUntracked, keepIndex })` (`false` — нечего прятать), `stash(path, { index, oid }, "apply" | "pop" | "drop")` — запись сверяется по `oid`, конфликт при применении — `conflict`.
- Частичная подготовка: `applyPatch(path, file, patch, "stage" | "unstage" | "discard")` — патч одного файла (заголовок diff и выбранные ханки или строки; счётчики git пересчитает сам).
- Индекс держит другой процесс git (IDE, терминал) — `index_locked`: показать «повторите» и не считать это поломкой.
- `onChange` сообщает об изменении ссылок, индекса, состояния merge/rebase, списка worktree и файлов рабочего каталога (`what`, для файлов — `worktrees`), в том числе сделанных в терминале или редакторе. Игнорируемые git файлы не отслеживаются.

## 7. Описание плагина (README)

`README.md` в корне плагина — описание для пользователя, кнопка «Подробнее» в разделе «Плагины». Перевод — `README.<язык>.md` (`README.en.md`), берётся по языку приложения, иначе `README.md`.

- Первая строка — `# <name из манифеста>`, затем одно предложение, что делает плагин, и скриншот: `![…](docs/screenshot.png)`.
- Дальше — возможности списком: что пользователь видит и какими клавишами/меню пользуется. Отдельный пункт про настройки.
- Раздел для разработчика («Сборка и тесты») — в конце.
- Картинки — только в `docs/` (сборка копирует `README*.md` и `docs/`), форматы png, jpg, gif, webp, svg, avif; внешние — только https. Скриншот снимайте с окна приложения по PID (см. testing.md).

## 8. Сборка и установка

- `npm run build -w plugins/<имя>` → `plugins/<имя>/dist/<id>/` (`manifest.json`, `main.js`, `main.css`, `README*.md`, `docs/`).
- `npm run dev -w plugins/<имя>` → пересборка прямо в папку плагинов приложения.
- Общие модули (`react`, `react-dom`, `react/jsx-runtime`, `@nakama/plugin-api`) — внешние, их не бандлить; конфиг сборки (`@nakama/plugin-api/vite`) это уже делает. Остальные зависимости — в `dependencies` плагина, попадут в `main.js`. Динамические `import()` встраиваются в `main.js`.
- Следите за размером `main.js`: тяжёлые библиотеки подключайте выборочно (например, только нужные языки подсветки).

## 9. Если `ctx` не хватает — расширить API

Не обходить ядро прямым `invoke`. Порядок:

1. Тип и комментарий — в `packages/plugin-api/src/index.ts` (интерфейс `PluginContext` и вложенные). Добавление методов совместимо, `API_VERSION` не меняется; несовместимое изменение — +1.
2. Реализация — в `createContext` в `src/plugins/host.ts`. Регистрации оборачивать в `track(...)` (снимаются при выключении), обработчики плагина — в `guard(id, fn)` (исключения не уходят в приложение), подписи — тип `Label` + `resolveLabel`.
3. Нужен Rust — узкая команда в `src-tauri/src/*.rs` под конкретную задачу (проверка id, путей, расширений, размера; `canonicalize` + `starts_with` против symlink), регистрация в `lib.rs`, тесты в `#[cfg(test)]`. Разрешения окна — `src-tauri/capabilities/default.json`.
4. Общий интерфейс (меню, диалоги, поля) рисует ядро в `src/plugins/ui/` компонентами из `src/components/ui/`.
5. Обновить документацию: `plugin-template/README.md` (список API), этот каталог.
6. Пересобрать бинарник (`npm run build:app`) — плагин с новыми вызовами на старом бинарнике падает.
