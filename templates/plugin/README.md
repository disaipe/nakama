# Плагин для nakama

Шаблон и пример плагина. Плагин добавляет в приложение пункты сайдбара, страницы, команды и панель настроек. Пишется на TypeScript + React, оформляется компонентами shadcn/ui и утилитами Tailwind в теме приложения.

## Быстрый старт

```bash
cp -r templates/plugin ../my-plugin   # или работайте прямо в шаблоне
cd ../my-plugin
# поменяйте id/name в manifest.json и name в package.json
bun install
npm run dev     # пересборка при изменениях прямо в папку плагинов приложения
```

Приложение должно быть запущено как окно (`npm run tauri dev` в корне проекта): в обычном браузере ядро плагинов недоступно, и менеджер прямо об этом пишет.

Дальше в приложении: **Плагины** (внизу левой панели) → включить плагин. При первом включении приложение предупредит, что плагин получает полный доступ, это нормально.

Пока работает `npm run dev`, каждое сохранение пересобирает плагин, и приложение подхватывает новую версию без перезапуска (открытая страница плагина остаётся открытой).

`npm run build` собирает плагин в `dist/<id>/`: эту папку целиком кладут в папку плагинов приложения.

## Где лежат плагины

`~/.local/share/ru.disaipe.nakama/plugins/<id>/` (точный путь показан в разделе «Плагины» окна «Настройки»). Другую папку для `npm run dev` можно задать: `NAKAMA_PLUGINS_DIR=/путь npm run dev`.

В папке плагина:

| Файл | Что это |
|---|---|
| `manifest.json` | `id` (= имя папки, `a-z0-9-`), `name`, `version`, `apiVersion` (сейчас `1`), необязательно `description`, `author` |
| `main.js` | код плагина, CommonJS, собирается из `src/main.tsx` |
| `main.css` | стили плагина (утилиты Tailwind), необязательный |

## API

Плагин экспортирует по умолчанию `definePlugin({ activate(ctx) { ... } })`. Всё, что плагин добавляет в приложение, только через `ctx`; при выключении плагина ядро само отменяет все регистрации.

```ts
ctx.spaces.register({ id, title, icon, order?, page? })  // своё пространство (переключатель в шапке, Ctrl+1…9)
ctx.spaces.setBadge(id, { count, attention?, tooltip? } | null)  // число в переключателе (видно из любого пространства)
ctx.sidebar.addItem({ id, title, icon?, page?, onSelect?, order?, space? })   // title: строка или () => строка
ctx.sidebar.addSection({ id, title, component, action?, order?, side?, visible?, space?, pages? })
ctx.sidebar.reveal(id)                         // развернуть панель и показать секцию
                                                // своя секция: слева (дерево) или справа (side: "right"), visible(): когда показывать,
                                                // pages: страницы, где правая секция может быть (на других правая панель скрыта)
ctx.pages.register({ id, title, component, space?, tabMenu?, section? })    // страница в основной области; space по умолчанию «Главная»; section: раздел без вкладки
ctx.pages.open(id)                               // открыть вкладкой (одна на страницу)
ctx.tabs.open({ page, resource, title?, tooltip? }, "browse" | "keep" | "new")  // вкладка документа
ctx.tabs.active(page) / list(page) / keep / update / retarget / close / subscribe

// Инструменты (не ctx): поиск и ручка размера
import { compileFind, findInText, useFind } from "@nakama/plugin-api"
import { FindBar, ResizeHandle } from "@nakama/plugin-api/ui"
ctx.pages.open(pageId)                          // повторный вызов перечитывает заголовок
ctx.pages.current() / ctx.pages.subscribe(fn)   // какая страница плагина открыта сейчас
ctx.commands.register(id, handler)              // команда "<pluginId>.<id>"
ctx.commands.execute(fullId, ...args)           // в том числе команды других плагинов
ctx.settings.get(key, fallback) / set(key, value) / subscribe(fn)
                                                // настройки: JSON-файл ядра settings/plugins/<id>.json
ctx.state.get(key, fallback) / set(key, value) / subscribe(fn)
                                                // состояние вида (свёрнутое, выбранное, черновики): localStorage
ctx.state.moveFromSettings(keys)                // перенос ключей, которые раньше лежали в настройках
useSetting(ctx, key, fallback) / useViewState(ctx, key, fallback)   // React-хуки для них
ctx.settings.define([{ type: "select" | "number" | "text" | "toggle", key, label, default, ... }])
                                                // поля в диалоге «Настройки» приложения (раздел плагина)
ctx.settings.registerPanel(component)           // свой компонент в том же разделе, под полями
ctx.settings.open()                             // открыть «Настройки» на разделе плагина
ctx.i18n.addTranslations({ en: {...}, ru: {...} })   // строки плагина в своём namespace
ctx.i18n.t(key, values?) / ctx.i18n.language / ctx.i18n.subscribe(fn)
ctx.files.addRoot() / roots() / removeRoot(root)    // папки, выбранные пользователем в системном диалоге
ctx.files.tree(root, { extensions? }) / readText / readBytes / writeText(..., { expectedVersion })
ctx.files.createFile / createDir / rename / trash / reveal   // без перезаписи; удаление в системную корзину
ctx.files.openExternal(root, path)              // программой по умолчанию; исполняемые: denied
ctx.files.createBinary(root, dir, name, bytes)  // двоичный файл (картинка из буфера)
ctx.files.pasteFiles(root, dir, { imageName })  // скопированные файлы (или картинка из буфера) копиями в папку
ctx.files.move / copy(root, path, destRoot, destDir) // перенести / скопировать файл или папку
ctx.files.onChange(fn)                          // изменения в этих папках (в том числе снаружи)
ctx.sync.connect(url, code, device) / accounts() / disconnect(account)  // сервер синхронизации nakama-server
ctx.sync.bind(root, { account, vault | name, encrypted?, passphrase? }) / unbind(root) / status() / onStatus(fn)
ctx.sync.conflicts(root) / conflictContent / resolve(root, path, "local" | "remote") / history / versionContent
ctx.terminal.profiles() / saveProfile / removeProfile / setDefaultProfile  // профили терминала (общие, хранит ядро)
ctx.terminal.spawn({ profile?, cwd?, cols, rows })  // новый профиль после подтверждения пользователя; отказ: declined
ctx.terminal.attach(id, onData) / write / resize / close(id, { keepTmux? }) / sessions() / onExit(fn)  // PTY живёт в ядре
ctx.terminal.attachTmux({ name, cols, rows }) / tmuxSessions() / killTmux(name) / tmuxVersion()  // сеансы tmux: переживают закрытие приложения
ctx.terminal.sshHosts() / saveSshHost / removeSshHost / connectSsh({ target, tmux?, cols, rows })  // ~/.ssh/config и свои хосты
ctx.terminal.tmuxAppMenu(id, enabled) / tmuxMouse(id)  // правый клик в tmux: меню плагина или tmux; программа ждёт мышь
ctx.git.addRepo() / repos() / removeRepo(repo)  // git-репозитории, выбранные пользователем
ctx.git.version() / info(path) / onChange(fn)   // ветка, upstream, merge/rebase; изменения ссылок, индекса и файлов
ctx.git.status(path) / worktrees(repo)          // изменённые файлы; рабочие каталоги репозитория
ctx.git.reveal(path)                            // открыть рабочий каталог в файловом менеджере
ctx.git.log(path, query) / findCommit / refs / commit   // история, ветки и теги, подробности коммита
ctx.git.diff(path, { kind, file, … })          // изменения файла текстом `git diff`
ctx.git.readFile / baseText / writeFile        // правка файла рабочего каталога: текст с версией, индекс/HEAD, запись с проверкой
ctx.git.stage / unstage / discard / createCommit  // подготовка, отмена изменений, коммит
ctx.git.fetch / pull / push(path, { signal, onProgress })  // сеть: отмена и прогресс
ctx.git.createBranch / switch / renameBranch / deleteBranch / setUpstream  // ветки
ctx.git.createTag / deleteTag / pushTags / deleteRemoteRef               // теги, удаление на сервере
ctx.git.worktreeBase / pickWorktreeBase / addWorktree / removeWorktree     // worktree: где создать, создать, удалить
ctx.git.addWorktreeByScript                                               // worktree командой проекта (с одобрением)
ctx.git.lockWorktree / unlockWorktree / moveWorktree / pruneWorktrees      // блокировка, перенос, очистка
ctx.git.merge / rebase / cherryPick / revert / reset / dropCommit           // история; конфликт → { stopped }
ctx.git.rewordCommit(path, oid, message)                                    // новое сообщение неотправленного коммита → новый хеш
ctx.git.operation(path, "continue" | "skip" | "abort") / resolve(path, file, side?)  // незавершённая операция
ctx.git.stashes / stashPush / stash(path, entry, "apply" | "pop" | "drop")  // stash
ctx.git.applyPatch(path, file, patch, "stage" | "unstage" | "discard")     // частичная подготовка
ctx.git.remoteList / addRemote / renameRemote / setRemoteUrl / removeRemote  // удалённые репозитории
ctx.ui.toast(text, { kind?, description?, action? })   // уведомление (sonner): info / success / warning / error
ctx.ui.contextMenu(event, items)                // контекстное меню: рисует приложение, пункты задаёт плагин
ctx.ui.confirm({ title, description?, danger? })   // диалог подтверждения → Promise<boolean>
ctx.app.onBeforeClose(fn)                       // сохранить несохранённое перед закрытием окна (до 3 с)
ctx.log.info / warn / error
ctx.onDispose(fn)                               // своя очистка: таймеры, соединения
```

React-хук `useSetting(ctx, key, fallback)` из `@nakama/plugin-api` возвращает `[value, setValue]` и перерисовывает компонент при изменении настройки. Настройки хранит приложение в JSON-файле `<папка данных>/settings/plugins/<id>.json` (его можно править руками, правка применяется сразу), они переживают перезапуск и обновление плагина. Состояние вида (свёрнутое, выбранное, черновики) кладите в `ctx.state` (хук `useViewState`): оно в localStorage окна и в файл настроек не попадает. Что куда: `docs/plugins/implementation.md`, «Настройки и состояние вида».

**Язык.** Язык выбирает пользователь в шапке приложения (по умолчанию язык системы). В компонентах берите функцию перевода хуком `useT(ctx)`: компонент перерисуется при смене языка. Заголовки пунктов сайдбара и страниц задавайте функцией (`title: () => ctx.i18n.t("menu")`), тогда они тоже переводятся на лету. Пример: `src/i18n.ts` и `src/main.tsx`.

**Файлы.** Плагин видит только папки, которые пользователь сам выбрал в диалоге `ctx.files.addRoot()`; список хранит приложение. Пути относительно папки, выйти за неё нельзя. `writeText` пишет атомарно и только в существующий файл; с `expectedVersion` (из `readText`) запись не затрёт изменения, сделанные снаружи: будет `FileError` с кодом `conflict`. Пример: плагин `plugins/markdown-library`.

**Git.** Плагин работает только с репозиториями, которые пользователь выбрал в диалоге `ctx.git.addRepo()`, и с их worktree. Команды git собирает приложение, плагин передаёт только данные (пути, имена). Ошибки: `GitError` с кодами `denied`, `not_repo`, `not_installed`, `invalid`, `timeout`, `failed` (вывод git в `stderr`), `io`, `cancelled`, `busy`, `auth`, `no_upstream`, `rejected`, `diverged`, `conflict`, `dirty`, `not_merged`, `exists`.

**Тема.** Цвета: только токены темы (`bg-card`, `text-muted-foreground`, `bg-warning/10`, `var(--syntax-keyword)`…): они подстраиваются под светлую/тёмную тему (класс `dark` на `<html>`) и под тему оформления (`data-theme`). Своих значений цветов в плагине нет; список токенов: `docs/plugins/design.md`, «Цвета и темы».

Полные типы с комментариями: `packages/plugin-api/src/index.ts`.

## Правила

- **React, react-dom и `@nakama/plugin-api` даёт приложение.** Они объявлены внешними в общем конфиге сборки (`@nakama/plugin-api/vite`, его подключает `vite.config.ts`); не меняйте это, иначе в окне окажутся две копии React и хуки сломаются. Любые другие зависимости (иконки, radix-ui, свои библиотеки) попадают в бандл плагина.
- **Компоненты shadcn копируются в плагин** (`src/components/ui/`), как в обычном проекте на shadcn: берите нужные из `apps/desktop/src/components/ui/` приложения (шаблон уже содержит `button`, `card`, `input`). CLI shadcn в шаблоне не настроен. Внешний вид совпадает с приложением, потому что плагин использует его тему (`@nakama/plugin-api/theme.css`).
- **Стили: только утилиты Tailwind** (`src/style.css`), без собственного preflight и без глобальных селекторов, чтобы не ломать приложение.
- **Ошибки изолированы.** Исключение в `activate` переводит плагин в статус Error и откатывает всё, что он успел зарегистрировать. Ошибка в обработчике или при рендере компонента показывается в менеджере и не роняет приложение.
- **Доступ.** Плагин выполняется в окне приложения и технически может всё, что может приложение. Пользуйтесь только `ctx`: прямые вызовы команд приложения (`invoke`) не являются частью API и могут измениться без предупреждения.

## Версии API

Если приложение меняет контракт несовместимо, `apiVersion` увеличивается; плагины со старой версией получают статус Invalid с понятной причиной и не загружаются.

## Описание плагина

`README.md` в папке плагина (перевод: `README.<язык>.md`, например `README.ru.md`) приложение показывает по кнопке «Подробнее» в разделе «Плагины» окна «Настройки»: GFM, картинки по относительным путям (png, jpg, gif, webp, svg, avif, только из папки плагина) и по https. Сборка копирует `README*.md` и папку `docs/` рядом с `main.js`.
