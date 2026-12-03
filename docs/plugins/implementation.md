# Реализация плагина

## 1. Создать плагин

Плагины репозитория живут в `plugins/<имя>/` (workspace `plugins/*`), шаблон: `templates/plugin/`.

```bash
cp -r templates/plugin plugins/<имя>
rm -rf plugins/<имя>/dist plugins/<имя>/node_modules
# manifest.json: id, name, version, description, author; apiVersion: 1
# package.json: "name": "nakama-plugin-<id>"
bun install                              # из корня, подключит новый workspace (зависимости: только через bun)
npm run build -w plugins/<имя>
```

`id` = имя папки в `dist/` и в папке плагинов: `a-z`, `0-9`, `-`, не начинается с `-`, не `core`.

Структура:

```
plugins/<имя>/
  manifest.json
  package.json          # build = typecheck (+ test) + vite build; dev = vite build --watch --mode development
  vite.config.ts        # export default nakamaPlugin(import.meta.dirname), не менять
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
    await state?.flush()   // регистрации ctx ядро снимет само; здесь только своё
    state = null
  },
})
```

Правила:

- **Всё: через `ctx`.** Регистрации снимаются ядром автоматически. Таймеры, подписки вне `ctx`, соединения: через `ctx.onDispose(fn)` или в `deactivate`.
- **Компоненты получают `ctx` замыканием**: фабрика `createXxx(ctx, ...)` возвращает компонент (`createEditorPage`, `createSidebarTree`). Не держите `ctx` в глобальной переменной модуля.
- **Состояние плагина** вне React: класс с подпиской и хук `useSyncExternalStore` (образец: `plugins/markdown-library/src/observable.ts`: `Observable` + `useObservable`). Не создавайте контексты React ради этого.
- **Асинхронный `activate`** допустим, но окно ждёт его: долгую загрузку (`void lib.load()`) запускайте без `await`.
- Ошибки, которые пользователь должен увидеть: `ctx.ui.toast(..., { kind: "error" })`; остальное: `ctx.log`.

## 3. Страницы и панели

- `ctx.pages.register({ id, title, component })`: страница в основной области. Заголовок в шапке: `title`; функцией можно показывать, например, имя открытого файла. `ctx.pages.open(id)` открывает и перечитывает заголовок.
- `ctx.sidebar.addSection({ id, title, component, action?, side?, visible?, order? })`: секция панели: дерево слева, оглавление справа (`side: "right"`). `visible()` вызывается при каждой отрисовке и смене страницы: показывайте контекстные секции только на своей странице: `visible: () => ctx.pages.current() === "main"`. Правой секции перечислите страницы, где она может появиться: `pages: ["main"]`. На страницах, где ни одной правой секции быть не может, ядро скрывает правую панель (кнопка в полосе недоступна), а где может, но `visible()` сейчас ложно, показывает заглушку «здесь пока ничего нет»; без `pages` секция считается возможной везде. `ctx.sidebar.reveal(id)`: развернуть панель с секцией (если свёрнута) и прокрутить к ней. `collapsible: true`: заголовок сворачивает секцию (свёрнутое ядро запоминает между запусками). Пустой `title` (`""`): секция без строки заголовка: так ставят одну строку-ссылку над другой секцией (у hermes: «Расписание» над «Сессиями», `order` меньше). `visible()` ядро перечитывает при смене страницы и вкладки; если видимость зависит от состояния плагина (появились записи), после его изменения вызовите `ctx.sidebar.refresh()` (лучше только когда результат `visible()` поменялся).
- `ctx.sidebar.addItem`: пункт в группе «Плагины» для входа на страницу.
- **Готовые инструменты**, чтобы одинаковое поведение не писать в каждом плагине заново:
  - поиск: `compileFind(query, { caseSensitive, wholeWord, regex })` → `RegExp` / `Error` / `null`, `findInText(text, re)` → совпадения, `useFind()`: состояние (запрос, флаги, текущее совпадение) из `@nakama/plugin-api`; панель `FindBar` (как в VS Code: «Aa», «слово целиком», «.*», счётчик, Enter / Shift+Enter, Esc, Alt+C/W/R) из `@nakama/plugin-api/ui`. Где искать, как подсвечивать и куда прокручивать: дело плагина; Ctrl+F и F3 плагин ловит сам, пока его место поиска на экране. Образец: `plugins/git/src/diff-view.tsx`;
  - `ResizeHandle` из `@nakama/plugin-api/ui`: та же ручка, что у боковых панелей (мышь, двойной клик: по умолчанию, стрелки, Home/End).
  - `Spinner` из `@nakama/plugin-api/ui`: индикатор загрузки (кольцо лепестков), размер и цвет классами как у значков lucide (`className="size-4 text-muted-foreground"`). Вращение подчиняется настройке «Анимации»; свои `LoaderCircleIcon` с `animate-spin` не рисовать: при 8 кадрах в секунду дуга дёргается.
  - Подсказки из `@nakama/plugin-api/ui`: `<Tip content={…} side?>` к одному элементу (пустой `content`: без подсказки, `\n`: перенос строки) или `Tooltip`/`TooltipTrigger`/`TooltipContent` для сложного содержимого. Провайдер один на всё окно (держит ядро): первая подсказка появляется через `TOOLTIP_DELAY_MS` (600 мс), соседние, пока мышь переходит между ними, сразу. Своих копий `tooltip.tsx` и `TooltipProvider` в плагине не заводить: отдельная копия Radix не видит провайдер ядра, и задержка станет своей. Содержимое подсказки получает стили плагина (ядро оборачивает портал в его область).

  Компоненты `@nakama/plugin-api/ui` отдаёт приложение во время работы (как React), их классы Tailwind попадают в CSS плагина через `theme.css`. Новое в них это правка ядра: нужен `npm run build:app`.
- **Вкладки.** `ctx.pages.open(id)` открывает страницу вкладкой (одна вкладка на страницу; уже открытая активируется). Страница документов открывает вкладку на каждый ресурс: `ctx.tabs.open({ page, resource, title, tooltip }, how)`, где `resource`: строка плагина (абсолютный путь файла), `how`: намерение: `"browse"` (клик в дереве), `"keep"` (двойной клик), `"new"` (меню «Открыть в новой вкладке», средняя кнопка). Что именно произойдёт (временная вкладка или текущая вкладка) решает настройка приложения «Открытие вкладок», плагин её не читает. `"replace"`: для плагина, где своих вкладок у ресурсов нет (переключатель в его настройках): ресурс в текущей вкладке страницы (закреплённые не заменяются), без учёта настройки приложения. Страница показывает документ своей вкладки, `usePageResource()` (или `usePagePlace()`: ресурс, группа, фокус, `primary`), и держит в памяти документы `ctx.tabs.list(page)` (подписка: `ctx.tabs.subscribe`): так у каждой вкладки своя история правок, а закрытая вкладка освобождает документ (сохранив его).

  **Две группы вкладок.** Область контента делится на левую и правую группу (меню вкладки «Перенести в правую/левую группу», Ctrl+\, перетаскивание вкладки на другую полосу); у каждой группы своя полоса над ней, граница: ручкой, раскладка сохраняется по пространствам. Закреплённая вкладка при «Закреплённые: во всех пространствах» это настоящая вкладка везде: открывается в текущем пространстве (терминал рядом с чатом Hermes), группа у каждого пространства своя; страница открывается в текущем пространстве и тогда, когда в нём уже есть её вкладка, поэтому страница не должна рассчитывать на свои левые секции. Одна и та же страница бывает открыта в обеих группах с разными ресурсами, поэтому:
  - ресурс страница берёт из `usePageResource()`, а не из `ctx.tabs.active(page)`: тот про группу в фокусе (для команд и боковых панелей, обе группы: `ctx.tabs.shown(page)`);
  - фокус ввода (`autoFocus`, `view.focus()`, `term.focus()`) и глобальные клавиши страницы только при `usePagePlace().focused`: иначе страница соседней группы заберёт фокус и клавиши сработают дважды;
  - общее для всех копий (диалоги и окна, которые открываются не из документа) рисует копия с `primary`;
  - «виден ли ресурс» (прочитано, уведомления): `ctx.tabs.shown(page).includes(resource)`;
  - открыть рядом: `ctx.tabs.open(spec, how, { side: true })`: в соседней группе (область делится), уже открытая вкладка ресурса переезжает туда. Один ресурс, одна вкладка в пространстве: открытие ресурса из другой группы переходит на его вкладку. Первая правка: `ctx.tabs.keep(page, resource)`; переименование: `ctx.tabs.retarget`, удаление: `ctx.tabs.close` (закрывает и закреплённые). `PageSpec.tabMenu(resource)` добавляет пункты в меню вкладки. Закрепление, закрытие (Ctrl+W, средняя кнопка, «Закрыть другие/справа/все»: закреплённые пропускаются), Ctrl+Tab, Ctrl+Shift+T, перетаскивание, прокрутка страницы каждой вкладки и сохранение вкладок между запусками: ядро. Настройка приложения «Закреплённые вкладки» показывает закреплённые в своём пространстве или во всех (переход на вкладку открывает её пространство), для плагина ничего не меняется: вкладка по-прежнему живёт в пространстве своей страницы. Образец: `plugins/markdown-library/src/library.ts`.
- **Файл: страницей ядра.** Показать пользователю файл (путь из ответа агента, вложение, результат команды): `ctx.pages.openFile(path, { line?, endLine?, side? })`: страница «Файл» ядра открывает любой файл этого компьютера по абсолютному пути: текст с подсветкой и правкой (сохраняется сама, BOM и переводы строк: как были, запись снаружи: перечитывание или выбор при конфликте), Markdown и HTML: ещё и вид (HTML: в песочнице), картинки; не текст: «Открыть программой по умолчанию». `line`: строки выделить и показать, `side: true`: в соседней группе (рядом со своей страницей). Плагин содержимое файла не получает и разрешения `files` для этого не нужно. Своя страница просмотра нужна только для того, чего у ядра нет (файлы на удалённой машине у hermes).
- **Пространства.** Плагину с собственным разделом работы (заметки, git): своё пространство, чтобы его меню не смешивалось с чужими: `ctx.spaces.register({ id, title, icon, order?, page? })` (`id` без точки, `page`: страница при первом входе). Левые секции, пункты и страницы относятся к пространству через `space: "<id>"` (своё) или `space: "<pluginId>.<id>"` (дополнить чужое); без `space`: «Главная». Ядро само: показывает в левой панели только секции открытого пространства (правая следует за страницей), хранит свой набор вкладок у каждого пространства и открытое пространство между запусками, переключает пространство при `pages.open` страницы другого пространства, а при выключении плагина открытого пространства уходит в «Главную». «Плагины» и «Настройки» видны во всех пространствах. Пространство не нужно маленькому плагину с одной страницей: ему хватит пункта в «Главной». Отметка пространства: `ctx.spaces.setBadge(id, { count, attention?, tooltip? } | null)`: число того, что идёт в пространстве сейчас (сессии агента в работе). Число стоит на ярлыке пространства на полосе вкладок (если пользователь его закрепил) и у пространства в списке переключателя; `attention` (нужен ответ пользователя): заливкой, `tooltip`: в подсказке ярлыка, `busy`: крутящийся значок на ярлыке. `count: 0` или `null` убирают отметку; она не сохраняется и снимается при выключении плагина. Ярлык пространства на полосе вкладок закрепляет пользователь (меню любой вкладки пространства → «Закрепить вкладку пространства», открепить: «Открепить вкладку пространства» там же или в меню самого ярлыка); ярлык стоит перед вкладками во всех пространствах, показывает отметку и открывает пространство с его последней вкладкой; от плагина ничего не требуется. Пересчитывать с задержкой (много изменений подряд: одна отметка).

## 4. Настройки

Простые настройки описываются полями: их рисует приложение в диалоге «Настройки» (раздел с именем плагина):

```ts
ctx.settings.define([
  {
    type: "select", key: "font", default: "app",
    label: t("settings.font"), description: t("settings.fontHint"),
    options: [{ value: "app", label: t("font.app") }, { value: "custom", label: t("font.custom") }],
  },
  { type: "text", key: "customFont", default: "", label: t("settings.customFont"),
    visible: () => ctx.settings.get<string>("font", "app") === "custom" },
  { type: "number", key: "fontSize", default: null, min: 10, max: 32, unit: "px", label: t("settings.fontSize"),
    placeholder: () => String(ctx.app.fontSize()) },
  { type: "toggle", key: "wrap", default: true, label: t("settings.wrap") },
])
```

- Типы полей: `select`, `number` (min/max/step/unit; вне диапазона, приводится к границе; `default: null`: поле может быть пустым: пустое поле даёт `null`, значение берётся из другого места, например размер шрифта приложения; что подставится: в `placeholder`), `text` (placeholder), `toggle`.
- `visible()` пересчитывается при любом изменении настроек плагина: зависимые поля.
- Повторный `define` заменяет поля.
- В компонентах значение читается хуком `useSetting(ctx, key, default)` → `[value, setValue]`; компонент перерисуется при изменении. Значения по умолчанию держите в одном месте (`DEFAULTS` в `settings.ts`) и передавайте одинаковые в `define` и `useSetting`.
- Настройки применяются сразу, без перезапуска и без кнопки «Сохранить».
- `group`: заголовок группы в разделе («Интерфейс», «Подключение»): поля одной группы идут вместе, группы в порядке первого поля, поля без группы первыми и без заголовка. Значок раздела в диалоге: значок пространства плагина.
- Нужен нестандартный интерфейс: `ctx.settings.registerPanel(Component, { group? })`, он показывается под полями (с `group` в конце этой группы).
- Состояние интерфейса (режим «редактор/просмотр» и т. п.) тоже можно хранить в `ctx.settings`, не объявляя полей.

Образец: `plugins/markdown-library/src/settings.ts`.

## 5. Тексты и языки

- Все строки интерфейса в `src/i18n.ts`, обязательно `en` и `ru`, одинаковый набор ключей. Ключи с точками по смыслу: `menu.rename`, `error.exists`, `settings.font`.
- В компонентах: `const t = useT(ctx)`; в обработчиках вне React: `ctx.i18n.t(key, values)`; интерполяция `{{name}}`.
- Подписи, которые хранит ядро (`title`, `label`, `description`) задавайте функциями `() => ctx.i18n.t(key)`, не готовыми строками: иначе не переведутся при смене языка.
- Числа, даты, размеры через `Intl` с `ctx.i18n.language`.

## 6. Файлы

- Доступ только к папкам, которые пользователь выбрал в системном диалоге `ctx.files.addRoot()`; список хранит приложение. Пути: относительные к корню, разделитель `/`.
- `readText` возвращает `{ content, version }`. Пишите с `expectedVersion`: файл, изменённый снаружи, не затрётся: будет `FileError` с кодом `conflict`.
- Ошибки: `FileError` (`import { FileError } from "@nakama/plugin-api"`), коды: `denied`, `not_found`, `conflict`, `too_large`, `exists`, `invalid_name`, `io`. Проверяйте `e instanceof FileError && e.code === "..."`.
- `writeText` перезаписывает только существующий файл; новые: `createFile`/`createDir` (без перезаписи, `exists`). Удаление: `trash` (системная корзина) и только после `ctx.ui.confirm({ danger: true })`.
- `openExternal(root, path)`: открыть файл программой системы по умолчанию. Папки и исполняемые файлы (бит `x`, `.desktop`, `.sh`, `.exe` и т. п.): `denied`, открытие запустило бы их. `reveal(root, path)`: показать в файловом менеджере.
- `move(root, path, destRoot, destDir)` / `copy(…)`: перенести или скопировать файл/папку (можно в другую папку плагина). Перемещение не затирает (`exists`), копия получает `имя 1.ext`; папку внутрь себя: `invalid_name`. После перемещения открытого файла его версия на диске другая (меняется ctime): перечитайте `version`, прежде чем писать с `expectedVersion`.
- Перетаскивание внутри страницы (HTML5 drag and drop) работает потому, что у окна выключен `dragDropEnabled` (`tauri.conf.json`): иначе Tauri перехватывает события перетаскивания.
- `createBinary(root, dir, name, bytes)`: новый двоичный файл (без перезаписи, `exists`); байты идут телом запроса, без JSON. `pasteFiles(root, dir, { imageName? })`: файлы, скопированные в файловом менеджере, копиями в папку: системный буфер читает приложение (`arboard`), поэтому плагин может скопировать только то, что скопировал пользователь; занятое имя: `имя 1.ext`, папки пропускаются. Файлов нет, а в буфере картинка (снимок экрана) и задано `imageName`, она записывается PNG под этим именем. WebKitGTK картинку из буфера странице не отдаёт: событие `paste` приходит без файлов и без текста: по такому признаку и звать `pasteFiles` с `imageName`.
- PDF показывайте `<iframe>` с blob-адресом (`URL.createObjectURL(new Blob([bytes], { type: "application/pdf" }))`): в WebKitGTK ≥ 2.40 есть встроенный просмотрщик на PDF.js (страницы, масштаб, поиск).
- `onChange` сообщает об изменениях в папках плагина, включая собственные записи: сверяйте `version`, чтобы не перечитывать своё.
- **Файл пользователя: источник истины.** Пишите только после настоящей правки и байт в байт сохраняйте то, что не менялось: переводы строк (CRLF), BOM, frontmatter. Не переформатируйте документ целиком.
- Несохранённое дописывайте: по таймеру после правки, при смене документа, в `ctx.app.onBeforeClose` и в `deactivate`.

### Git

- Репозитории выбирает пользователь: `ctx.git.addRepo()` (системный диалог; выбран подкаталог или worktree: добавится основной рабочий каталог), список хранит приложение. Методы принимают абсолютный путь репозитория или его worktree; другой путь: `GitError` с кодом `denied`.
- Работает установленный `git` (2.36+) с настройками, хуками и ключами пользователя. Аргументы git собирает приложение: плагин передаёт только данные.
- Ошибки: `GitError` (`import { GitError } from "@nakama/plugin-api"`), коды: `denied`, `not_repo`, `not_installed`, `invalid`, `timeout`, `failed` (вывод git в `stderr`, показывайте его в `description` toast), `io`.
- `status(path)`: изменённые файлы рабочего каталога, `worktrees(repo)`: основной и связанные рабочие каталоги, `reveal(path)`: открыть рабочий каталог в файловом менеджере.
- `log(path, query)`: история в topo-порядке порциями (`skip`/`limit`), поиск по сообщению (`grep`) и автору, только выбранные ветки (`refs`), поиск везде сразу (`text`: сообщение, автор, хеш); `findCommit`: по началу хеша; `refs`: ветки, удалённые ветки и теги; `commit`: подробности и файлы коммита.
- `diff(path, { kind, file, origPath?, oid?, context?, ignoreWhitespace? })`: изменения одного файла текстом `git diff` (`worktree`: рабочий каталог против индекса, `staged`: индекс против HEAD, `untracked`: новый файл целиком, `commit`: против первого родителя); больше 8 МБ, обрезается (`truncated`). Пути: буквально, без магии pathspec; путь вне рабочего каталога: `invalid`.
- Изменение: `stage`/`unstage(path, files)`, `discard(path, files)` (не подготовленные изменения; новые файлы в корзину; перед вызовом `ctx.ui.confirm` с `danger`), `createCommit(path, { message, amend?, signoff?, signal? })` (сообщение через stdin, хуки выполняются).
- Сеть: `fetch`, `pull({ mode: "ff-only" | "rebase" | "merge", remote?, branch? })`, `push({ remote?, branch?, setUpstream?, forceWithLease?, noVerify?, followTags? })`, `remotes`; настройка удалённых: `remoteList` (адреса без паролей и токенов, флаг `secret`), `addRemote`, `renameRemote`, `setRemoteUrl`, `removeRemote` (транспорты `ext::`/`fd::` не принимаются). По одной на репозиторий (иначе `busy`), прогресс: `onProgress(line)`, отмена: `signal` (`AbortController`): останавливаются git и его ssh. Пароли не спрашиваются: ssh: из ssh-agent (`BatchMode`), https: credential helper; иначе код `auth`. Коды для действий пользователя: `no_upstream` (push с `setUpstream`), `rejected` (pull и push снова или force with lease), `diverged` (pull с rebase или merge), `conflict`.
- Ветки и теги: `createBranch`, `switch` (ветка, удалённая ветка с отслеживанием или коммит; `dirty`: повторить со `stash`), `renameBranch`, `deleteBranch` (`not_merged`: повторить с `force` после красного подтверждения), `setUpstream`, `createTag` (с `message`: аннотированный), `deleteTag`, `pushTags`, `deleteRemoteRef`. Имена проверяет git (`check-ref-format`); занятое имя: `exists`, недопустимое: `invalid`. У `refs()` для локальных веток: `upstream`.
- Worktree: `addWorktree(repo, { location, branch | newBranch + from | newBranch + remote | from })` возвращает путь; `location = { base?, name }`: имя каталога в базе, база: по умолчанию (`worktreeBase`, `<родитель>/<репозиторий>.worktrees`) или выбранная пользователем (`pickWorktreeBase`, системный диалог), иначе `denied`. `removeWorktree(path, { force })` (изменения: `dirty`), `lockWorktree`/`unlockWorktree` (заблокированный: `locked`), `moveWorktree(path, location)` (на месте: без выбора базы), `pruneWorktrees(repo)`. Ветка уже выбрана в другом рабочем каталоге: `checked_out`. Основной рабочий каталог удалить или перенести нельзя.
- История: `merge(path, { rev, mode, noCommit })` (`mode`: `"ff"` | `"no-ff"` | `"squash"`; у squash сообщение для коммита в `message`, нет его: сливать нечего), `rebase(path, onto)`, `cherryPick`, `revert`, `dropCommit(path, oid)` возвращают `{ stopped, output }`: конфликт не ошибка, а `stopped: "merge" | "rebase" | …`; дальше `operation(path, "continue" | "skip" | "abort")` и `resolve(path, file, "ours" | "theirs")` или `resolve(path, file)`: отметить решённым. Идёт другая операция: `busy`, изменения мешают: `dirty`. `reset(path, oid, "soft" | "mixed" | "hard")`: `hard` только после красного подтверждения. `localCommits(path)`: неотправленные коммиты текущей ветки (нет ни в одной удалённой ветке); `dropCommit` удаляет такой коммит с изменениями (HEAD: незакоммиченные правки остаются, глубже: rebase), отправленный, корневой или со слияниями после него: `invalid`. `rewordCommit(path, oid, message)` меняет сообщение такого коммита (корневого тоже) и возвращает его новый хеш: коммит и более поздние пересоздаются с теми же деревьями без rebase (рабочий каталог и индекс не трогаются, слияния сохраняются, подпись GPG снимается); пустое сообщение, отправленный коммит, detached HEAD: `invalid`.
- Stash: `stashes`, `stashPush(path, { message, includeUntracked, keepIndex })` (`false`: нечего прятать), `stash(path, { index, oid }, "apply" | "pop" | "drop")`: запись сверяется по `oid`, конфликт при применении: `conflict`.
- Частичная подготовка: `applyPatch(path, file, patch, "stage" | "unstage" | "discard")`: патч одного файла (заголовок diff и выбранные ханки или строки; счётчики git пересчитает сам).
- Правка файлов рабочего каталога: `readFile(path, file)` → `{ content, version }` (текст как есть, двоичный: `binary`, больше 8 МБ: `too_large`), `baseText(path, file, "index" | "head")`: версия для сравнения в виде рабочего каталога (фильтры `.gitattributes`, `core.autocrlf`; нет: `null`), `writeFile(path, file, content, { expectedVersion })`: атомарно поверх существующего, файл изменился с чтения: `changed`. Пути только внутри рабочего каталога и не в `.git` (symlink наружу: `invalid`); новых файлов `writeFile` не создаёт.
- Индекс держит другой процесс git (IDE, терминал): `index_locked`, показать «повторите» и не считать это поломкой.
- `onChange` сообщает об изменении ссылок, индекса, состояния merge/rebase, списка worktree и файлов рабочего каталога (`what`, для файлов: `worktrees`), в том числе сделанных в терминале или редакторе. Игнорируемые git файлы не отслеживаются.

### Синхронизация

- `ctx.sync` синхронизирует папки плагина (корни `ctx.files`) с сервером `nakama-server` (`apps/server`, план: `docs/plans/sync.md`). Сеть, файлы, токены и ключи шифрования живут в ядре: плагин только подключает папки и показывает состояние. Файлы на диске синхронизация меняет сама: изменения приходят обычным `ctx.files.onChange`, открытый документ перечитывайте как при любой внешней правке.
- Подключение: `connect(url, code, deviceName)`: код приглашения (`nakama-server invite` на сервере или `invite(account)` на подключённом устройстве); `deviceName()`: имя компьютера по умолчанию. Адрес: только `https://` (`http://`: для своего компьютера). Подключения общие для всех плагинов.
- Папка: `bind(root, { account, vault })`: существующее хранилище, `bind(root, { account, name, encrypted, passphrase })`: новое. Шифрование выбирается при создании и потом не меняется; неверный пароль: `SyncError` с кодом `wrong_password`. `unbind(root)`: файлы на диске и на сервере остаются; убирая папку из библиотеки, снимайте и синхронизацию.
- Состояние: `status()` и `onStatus(fn)`: `state` (`idle`, `syncing`, `offline`, `error`, `locked`, `paused`), время последней синхронизации, ошибка, число конфликтов, пропущенные файлы (больше предела хранилища). `syncNow`, `pause`, `updateVault(root, { maxFileSize, historyDays })`.
- Конфликт: правили и здесь, и на другом устройстве: файл на диске остаётся правкой этого устройства, рядом ничего не появляется. `conflicts(root)`, версия сервера: `conflictContent(root, path)`, решение: `resolve(root, path, "local" | "remote")`: `local` отправляет файл с диска (в том числе слитый вручную) поверх версии сервера. Перед `resolve` дописывайте несохранённое документа. Текст из байтов: `new TextDecoder("utf-8", { ignoreBOM: true })`, в редакторе слияния разделитель строк как в тексте (иначе потеряются BOM и CRLF).
- История: `history(root, path)`: версии сервера (новые сверху, конфликтные помечены), `versionContent(root, blob)`; «вернуть версию»: обычная запись файла (`writeText` с `expectedVersion`), уйдёт на сервер новой версией.
- Ошибки: `SyncError` (`import { SyncError } from "@nakama/plugin-api"`), коды: `offline`, `unauthorized`, `not_found`, `invalid`, `wrong_password`, `denied`, `refused` (папка пропала или опустела: синхронизация остановлена, чтобы не удалить файлы на сервере), `server`, `io`.
- Образец: `plugins/markdown-library/src/sync.ts`, `sync-dialog.tsx`, `sync-views.tsx`.

### Терминал

- `ctx.terminal` запускает процессы в псевдотерминале (PTY, `apps/desktop/src-tauri/src/terminal.rs`). Команду собирает ядро из **профиля**; плагин передаёт только id профиля и папку. Профили общие для всех плагинов (`<папка данных>/terminal.json`): `profiles()`, `saveProfile` (пустой `id`: новый), `removeProfile` (последний: `invalid`), `setDefaultProfile`. Профиль по умолчанию: оболочка пользователя (`$SHELL`).
- **Одобрение.** Новый или изменённый профиль (команда, аргументы, папка, окружение) при `spawn` показывает диалог ядра с командой; согласие запоминается для этой версии профиля. Отказ: `TerminalError` с кодом `declined`: просто ничего не открывать. Переименование одобрения не снимает.
- `spawn({ profile?, cwd?, cols, rows })` → `TerminalSession`. `cwd`: существующий каталог внутри домашнего (иначе `denied`); папка самого профиля может быть любой: её одобрил пользователь. Программы нет: `not_found`.
- Процесс живёт в ядре, а не в окне: перезагрузка плагина или окна его не убивает. `sessions()`: сеансы плагина, `attach(id, onData)`: сначала последний вывод (до 1 МБ), потом новый; `onData` возвращает Promise, пока xterm не отрисовал (`(data) => new Promise((r) => term.write(data, r))`), иначе при потоке вывода окно отстанет, а с ним ядро приостановит программу. `write`, `resize`, `close` (SIGHUP и забыть сеанс), `onExit(fn)`: код и сигнал. Завершившийся сеанс остаётся до `close`. Выход из приложения завершает все процессы (SIGHUP).
- **tmux.** Профиль с `tmux: true` запускается внутри сеанса tmux на своём сервере приложения (сокет и конфиг: `<папка данных>/tmux.sock`, `tmux.conf`: без статус-строки и префикса, мышь включена, выделение мышью уходит в буфер обмена через OSC 52; `~/.tmux.conf` и сеансы пользователя не участвуют). `TerminalSession.tmux`: имя сеанса (`<плагин>_<id>`); сохраните его: после перезапуска приложения подключитесь снова `attachTmux({ name, cols, rows })` (без подтверждения: ничего нового не запускается). `close(id)` завершает и сеанс tmux, `close(id, { keepTmux: true })` оставляет в фоне; выход из приложения сеансы не завершает. `tmuxSessions()`: сеансы плагина (`attached: 0`: без вкладки; `title`: имя от пользователя), `renameTmux(name, title)`: имя хранится в самом сеансе (`@nakama_title`), поэтому переживает перезапуск приложения, `killTmux(name)`, `tmuxVersion()`: `null`, если tmux 3.2+ нет (тогда `spawn` такого профиля: `not_found`).
- Вид терминала в профиле, без одобрения (в отпечаток не входит): `copyOnSelect`, `contextMenu`. Правый клик в сеансе tmux: `tmuxAppMenu(id, true)`: меню рисует плагин, tmux своё не показывает (привязка `MouseDown3Pane` в `tmux.conf` смотрит настройку сеанса `@nakama_app_menu`; иначе привязка tmux по умолчанию, взятая из установленной версии); `tmuxMouse(id)`: программа в tmux сама ждёт мышь, меню не показывать (без tmux: `term.modes.mouseTrackingMode`). Событие `contextmenu` на терминале всегда `preventDefault`: иначе WebKit показывает своё меню.
- **SSH:** `sshHosts()`: хосты `~/.ssh/config` (как у `ssh`: из домашнего каталога в базе пользователей; шаблоны пропущены) и свои. Группа: хосты файла из `Include`: имя файла (`config.d/work.conf` → `work`); внутри файла группу начинает рамка: строка из `#` (от трёх), название, снова строка из `#`; остальные комментарии над `Host`: описание. `saveSshHost`/`removeSshHost`: свои хосты (хост и пользователь не начинаются с `-`, без пробелов). `connectSsh({ target, tmux?, cols, rows })`: `ssh -- <alias>` или `ssh [-i <ключ> -o IdentitiesOnly=yes] -p … -l … -- <host>`; подтверждение не нужно: ни команд, ни произвольных путей плагин передать не может: `identityFile` своего хоста принимается, только если пользователь выбрал файл в системном диалоге `pickSshKey()` (или он уже был у этого хоста). Для e2e `NAKAMA_SSH_CONFIG` подменяет конфиг (и `ssh` получает его через `-F`).
- **Занятость и завершение команд** (`activity.rs`): ядро раз в секунду читает `/proc/<корень>/stat` (`tpgid`: группа переднего плана PTY; корень: оболочка или `#{pane_pid}` панели tmux). Не корень: выполняется команда (строка: из `/proc/<группа>/cmdline`). Событие: `onActivity({ id, tmux, running, ended })`, текущее: `activity()`; сеанс tmux без вкладки: `id: null`. Настройка оболочки не нужна; SSH без tmux «занят» не бывает (корень: `ssh`). Если оболочка сама шлёт метки OSC 133 (`C`: начало, `D;<код>`: конец; 633;E: строка команды), плагин берёт их вместо опроса: так появляется код выхода. Уведомление о завершении: терминал на экране и окно в фокусе (`ctx.app.isFocused()`): ничего; окно активно: `toast`; иначе: `ctx.ui.desktopNotify()` (щелчок разворачивает окно, плагин открывает вкладку). Индикатор на вкладке: `ctx.tabs.setBusy(page, resource, busy)`. Для e2e: `NAKAMA_NOTIFY_LOG=<файл>` пишет уведомления в файл вместо рабочего стола, `NAKAMA_NOTIFY_CLICK=1`: «щелчок».
- **Пароли и passphrase SSH** (`askpass.rs`): `setSshRemember(target, true)`: у хоста включено «Запоминать». Тогда `ssh` запускается с `SSH_ASKPASS=<бинарник nakama>`, `SSH_ASKPASS_REQUIRE=force` и токеном сеанса; `nakama`, увидев `NAKAMA_ASKPASS_SOCKET`, работает помощником: передаёт текст запроса в сокет `<папка данных>/askpass.sock` (0600) и печатает ответ. Ядро отдаёт сохранённый секрет из системного хранилища (служба `nakama-ssh`, имя `<папка данных>:ssh:<target>:<запрос>`), один раз на запрос сеанса, повтор (не подошёл): снова диалог; иначе показывает свой диалог (`askpass-dialog.tsx`: пароль/passphrase с «Запомнить», код, подтверждение ключа сервера). Плагин секретов не видит: `sshHosts()` возвращает только `remember`/`stored` (у каких хостов включено и что-то сохранено), `onSshChange`: сигнал перечитать. `setSshRemember(target, false)` и удаление своего хоста удаляют сохранённое. Хост без «Запоминать»: обычный `ssh`, вопросы: в терминале.
- Клавиши: элемент терминала помечайте `data-capture-keys`: ядро отдаёт ему Ctrl+W, а вкладку там закрывает Ctrl+Shift+W. Сочетания приложения (Ctrl+Tab, Ctrl+PageUp/PageDown, Ctrl+1…9, Ctrl+B, Ctrl+Shift+T) терминал пропускает (`attachCustomKeyEventHandler` → `false`).
- Ошибки: `TerminalError`, коды: `not_found`, `not_approved`, `declined`, `invalid`, `denied`, `io`. Образец: `plugins/terminal`.

### Hermes

- `ctx.hermes`: соединение с gateway агента Hermes (`apps/desktop/src-tauri/src/hermes/`, план: `docs/plans/hermes-chat.md`). Ядро держит WebSocket; тикет, ключ и адрес плагин не видит. Программу этого компьютера одобряет пользователь в диалоге ядра (по пути; `program()`, `setProgram()`).
- Подключения (`connections()`, `saveConnection()`, `removeConnection()`; хранит ядро, `hermes.json`): `local`: этот компьютер (`hermes [-p <профиль>] gateway attach`), `ssh`: хост из `~/.ssh/config` (`sshHosts()`): ядро по `ssh <alias> bash -s` выполняет там `hermes [-p <профиль>] gateway attach --json` (только присоединиться к работающему gateway, не запускать), пробрасывает порт его loopback-листенера (`ssh -N -L`) и подключается тем же протоколом, что к этому компьютеру; вход: ключом или ssh-agent; файлы хоста (картинки, превью, папки) ядро читает по тому же SSH; у старого Hermes без `gateway attach`: свой `hermes serve --isolated` (прежний протокол: только список сессий, плашка «устарел»); `url`: `hermes dashboard` с входом по паролю (пароль спрашивает диалог ядра, `signIn(id)`, хранится в хранилище секретов). Новое удалённое подключение (и изменение хоста, программы, адреса, пользователя) пользователь одобряет в диалоге ядра при `connect`.
- `connect({ connection, profile })`: соединение на тройку «плагин, подключение, профиль» (`null`: этот компьютер и профиль по умолчанию), переживает перезагрузку окна; `HermesStatus` сообщает `remote`, `version` и `outdated` (старый Hermes без `runtime.describe`: соединение работает, часть методов недоступна); `onStatus`, `onEvent` (события подписанных сессий как есть, snake_case), `onRequest` (вопросы агента `approval`, `clarify`; ответ: `respond(id, result)`). Пароли `sudo` и `secret` спрашивает ядро, плагин их не видит.
- `request(method, params, { profile, timeoutMs })` (`timeoutMs` по умолчанию 30 с, не больше 600 с): только методы из `HermesMethod` (список: `policy.rs`); `profile` в параметрах не принимается: его ставит ядро. В `session.create` ядро ставит `source: "gui"` и `client.name: "nakama"`; ключи, адреса и отключение защит не принимаются. `session.mutate`: только `rename`, `sidebar`, `archive`, `delete`, `model`, `reasoning`, `workspace` и команды чата `compress`, `branch`, `rewind`.
- Вложения: `pickFiles()`: системный диалог, `clipboardFiles()`: файлы, скопированные в файловом менеджере; только выбранные так пути принимают `file.attach {path}` и `image.attach_bytes {path}` (картинку читает ядро; у удалённого подключения и файл ядро отправляет байтами: `data_url`). Байты из буфера обмена: `image.attach_bytes {content_base64, filename}`; картинку, которую WebKitGTK не отдал (вставка без файлов и текста): `clipboardImage()` (PNG в base64 или `null`).
- Проекты Hermes: `projects.*` (список, дерево, создание, папки, архив, удаление); `pickFolder()`: папка этого компьютера в системном диалоге, на хосте удалённого подключения: `listDirs(path, { connection })` и `defaultCwd({ connection })` (своё окно выбора плагина); перенос сессии: `session.mutate workspace {cwd}`.
- Команды чата (как у Hermes desktop): `session.steer` (поправка идущему ходу, с `execution_generation`), `session.redirect` (сообщение во время хода при `busy_input_mode: interrupt`, параметры как у `steer`), `config.get` (только ключ `busy` своей сессии: что делать с сообщением во время хода), `prompt.btw` и `prompt.background` (ответ событием `btw.complete` / `background.complete` с тем же `task_id`), `rollback.list|diff|restore`, `subagent.list`, `process.list`, `process.stop`: только с `session_id` (иначе `invalid`: без сессии gateway отвечает про все, `process.stop` останавливает всё).
- `subagent.roster` (только чтение): `{sessions: [{session_id, subagents, background}]}`, у каких сессий после хода ещё работают субагенты и фоновые процессы. Событий об этом нет: опрашивать (плагин hermes: раз в 5 с и после `message.complete`); профиль ставит ядро.
- Показать с диска: `readImage(path, { connection })`: картинка вложения (`png`, `jpg`, `gif`, `webp` до 20 МБ) из папки Hermes или выбранная пользователем, ответ: `data:`-адрес; `readPreview(path, { connection })`: HTML-превью агента (`::preview{file="…"}`, `.html`/`.htm` до 5 МБ), ответ: текст; показывать только в `iframe sandbox="allow-scripts"` без `allow-same-origin`. Путь проверяется после разрешения ссылок; у удалённого подключения файл читается на хосте через его HTTP-сервер (`/api/fs/*`, правила Hermes).
- `openFolder(path)`: папка (папка проекта Hermes) в файловом менеджере: только существующий каталог этого компьютера по абсолютному пути (после разрешения ссылок), файл не открывается.
- `openFile(path)`: файл агента (`MEDIA:`) программой по умолчанию: только существующий обычный файл этого компьютера по абсолютному пути (после разрешения ссылок); папки, исполняемые файлы (бит `x`) и ярлыки (`.desktop`, `.sh` и т. п.): `denied`.
- Пути в тексте ответа (`` `docs/a.md` ``): `resolvePath(path, { connection, session })`: абсолютный путь (относительный: от папки сессии, которую ядро спрашивает у gateway `session.info`, `~`: от дома; файл не читается); `readText(path, { connection, session })`: текст для просмотра (до 2 МБ, не двоичный), только внутри папки сессии, папок проектов (`projects.list`) и папки Hermes, ответ: `{ path, text }` с настоящим путём. У SSH-подключения файл читается по SSH с той же проверкой папок на хосте, у «адреса»: `/api/fs/read-text` (правила Hermes).
- `session.stats`: только чтение, счётчики сессии для `/status` (`model`, `provider`, `fallback_model`, `context_tokens`, `context_length`, `total_tokens`, `prompt_tokens`, `completion_tokens`, `cache_read_tokens`, `reasoning_tokens`, `api_calls`, `tokens_per_s`, `avg_latency_s`, `compression_count`); событий об изменении нет: перечитывать после `message.complete`.
- `cron.manage`: задачи по расписанию профиля соединения (профиль ставит ядро): `action` `list` (`include_disabled`: с выключенными и завершёнными) → `{jobs, count}`; `add` (`name`, `schedule`, `prompt`, `repeat`, `deliver`) → `{job_id, job}`; `pause`, `resume`, `remove`: id задачи в `name`. Навык, папку и модель задачи этот метод не принимает; правки и «запустить сейчас» в нём нет. Ошибка инструмента приходит ответом `{success: false, error}`, не `HermesError`.
- Ошибки: `HermesError`, коды: `not_found`, `not_approved`, `declined`, `sign_in` (нужен вход в подключение `url`), `denied`, `invalid`, `gateway` (`reason`: ответ gateway), `timeout`, `disconnected`, `io`. Образец: `plugins/hermes`.

## 7. Описание плагина (README)

`README.md` в корне плагина: описание для пользователя, кнопка «Подробнее» в разделе «Плагины». Перевод: `README.<язык>.md` (`README.en.md`), берётся по языку приложения, иначе `README.md`.

- Первая строка: `# <name из манифеста>`, затем одно предложение, что делает плагин, и скриншот: `![…](docs/screenshot.png)`.
- Дальше: возможности списком: что пользователь видит и какими клавишами/меню пользуется. Отдельный пункт про настройки.
- Раздел для разработчика («Сборка и тесты») в конце.
- Картинки только в `docs/` (сборка копирует `README*.md` и `docs/`), форматы png, jpg, gif, webp, svg, avif; внешние: только https. Скриншот снимайте с окна приложения по PID (см. testing.md).

## 8. Сборка и установка

- `npm run build -w plugins/<имя>` → `plugins/<имя>/dist/<id>/` (`manifest.json`, `main.js`, `main.css`, `README*.md`, `docs/`).
- `npm run dev -w plugins/<имя>` → пересборка прямо в папку плагинов приложения.
- Общие модули (`react`, `react-dom`, `react/jsx-runtime`, `@nakama/plugin-api`) внешние, их не бандлить; конфиг сборки (`@nakama/plugin-api/vite`) это уже делает. Остальные зависимости в `dependencies` плагина, попадут в `main.js`. Динамические `import()` встраиваются в `main.js`.
- Следите за размером `main.js`: тяжёлые библиотеки подключайте выборочно (например, только нужные языки подсветки).

## 9. Если `ctx` не хватает, расширить API

Не обходить ядро прямым `invoke`. Порядок:

1. Тип и комментарий в `packages/plugin-api/src/index.ts` (интерфейс `PluginContext` и вложенные). Добавление методов совместимо, `API_VERSION` не меняется; несовместимое изменение: +1.
2. Реализация в `createContext` в `apps/desktop/src/plugins/host.ts`. Регистрации оборачивать в `track(...)` (снимаются при выключении), обработчики плагина в `guard(id, fn)` (исключения не уходят в приложение), подписи: тип `Label` + `resolveLabel`.
3. Нужен Rust: узкая команда в `apps/desktop/src-tauri/src/*.rs` под конкретную задачу (проверка id, путей, расширений, размера; `canonicalize` + `starts_with` против symlink), регистрация в `lib.rs`, тесты в `#[cfg(test)]`. Разрешения окна: `apps/desktop/src-tauri/capabilities/default.json`.
4. Общий интерфейс (меню, диалоги, поля) рисует ядро в `apps/desktop/src/plugins/ui/` компонентами из `apps/desktop/src/components/ui/`.
5. Обновить документацию: `templates/plugin/README.md` (список API), этот каталог.
6. Пересобрать бинарник (`npm run build:app`): плагин с новыми вызовами на старом бинарнике падает.
