# Плагин для nakama

Шаблон и пример плагина. Плагин добавляет в приложение пункты сайдбара, страницы, команды и панель настроек. Пишется на TypeScript + React, оформляется компонентами shadcn/ui и утилитами Tailwind в теме приложения.

## Быстрый старт

```bash
cp -r plugin-template ../my-plugin   # или работайте прямо в шаблоне
cd ../my-plugin
# поменяйте id/name в manifest.json и name в package.json
bun install
npm run dev     # пересборка при изменениях прямо в папку плагинов приложения
```

Приложение должно быть запущено как окно (`npm run tauri dev` в корне проекта): в обычном браузере ядро плагинов недоступно, и менеджер прямо об этом пишет.

Дальше в приложении: **Плагины** (внизу левой панели) → включить плагин. При первом включении приложение предупредит, что плагин получает полный доступ, — это нормально.

Пока работает `npm run dev`, каждое сохранение пересобирает плагин, и приложение подхватывает новую версию без перезапуска (открытая страница плагина остаётся открытой).

`npm run build` собирает плагин в `dist/<id>/` — эту папку целиком кладут в папку плагинов приложения.

## Где лежат плагины

`~/.local/share/ru.disaipe.nakama/plugins/<id>/` (точный путь показан в разделе «Плагины»). Другую папку для `npm run dev` можно задать: `NAKAMA_PLUGINS_DIR=/путь npm run dev`.

В папке плагина:

| Файл | Что это |
|---|---|
| `manifest.json` | `id` (= имя папки, `a-z0-9-`), `name`, `version`, `apiVersion` (сейчас `1`), необязательно `description`, `author` |
| `main.js` | код плагина, CommonJS, собирается из `src/main.tsx` |
| `main.css` | стили плагина (утилиты Tailwind), необязательный |

## API

Плагин экспортирует по умолчанию `definePlugin({ activate(ctx) { ... } })`. Всё, что плагин добавляет в приложение, — только через `ctx`; при выключении плагина ядро само отменяет все регистрации.

```ts
ctx.spaces.register({ id, title, icon, order?, page? })  // своё пространство (переключатель в шапке, Ctrl+1…9)
ctx.sidebar.addItem({ id, title, icon?, page?, onSelect?, order?, space? })   // title: строка или () => строка
ctx.sidebar.addSection({ id, title, component, action?, order?, side?, visible?, space? })
ctx.sidebar.reveal(id)                         // развернуть панель и показать секцию
                                                // своя секция: слева (дерево) или справа (side: "right"), visible() — когда показывать
ctx.pages.register({ id, title, component, space?, tabMenu? })    // страница в основной области; space — по умолчанию «Главная»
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
ctx.settings.define([{ type: "select" | "number" | "text" | "toggle", key, label, default, ... }])
                                                // поля в диалоге «Настройки» приложения (раздел плагина)
ctx.settings.registerPanel(component)           // свой компонент в том же разделе, под полями
ctx.i18n.addTranslations({ en: {...}, ru: {...} })   // строки плагина в своём namespace
ctx.i18n.t(key, values?) / ctx.i18n.language / ctx.i18n.subscribe(fn)
ctx.files.addRoot() / roots() / removeRoot(root)    // папки, выбранные пользователем в системном диалоге
ctx.files.tree(root, { extensions? }) / readText / readBytes / writeText(..., { expectedVersion })
ctx.files.createFile / createDir / rename / trash / reveal   // без перезаписи; удаление — в системную корзину
ctx.files.onChange(fn)                          // изменения в этих папках (в том числе снаружи)
ctx.git.addRepo() / repos() / removeRepo(repo)  // git-репозитории, выбранные пользователем
ctx.git.version() / info(path) / onChange(fn)   // ветка, upstream, merge/rebase; изменения ссылок, индекса и файлов
ctx.git.status(path) / worktrees(repo)          // изменённые файлы; рабочие каталоги репозитория
ctx.git.reveal(path)                            // открыть рабочий каталог в файловом менеджере
ctx.git.log(path, query) / findCommit / refs / commit   // история, ветки и теги, подробности коммита
ctx.git.diff(path, { kind, file, … })          // изменения файла текстом `git diff`
ctx.git.stage / unstage / discard / createCommit  // подготовка, отмена изменений, коммит
ctx.git.fetch / pull / push(path, { signal, onProgress })  // сеть: отмена и прогресс
ctx.git.createBranch / switch / renameBranch / deleteBranch / setUpstream  // ветки
ctx.git.createTag / deleteTag / pushTags / deleteRemoteRef               // теги, удаление на сервере
ctx.git.worktreeBase / pickWorktreeBase / addWorktree / removeWorktree     // worktree: где создать, создать, удалить
ctx.git.lockWorktree / unlockWorktree / moveWorktree / pruneWorktrees      // блокировка, перенос, очистка
ctx.git.merge / rebase / cherryPick / revert / reset                        // история; конфликт → { stopped }
ctx.git.operation(path, "continue" | "skip" | "abort") / resolve(path, file, side?)  // незавершённая операция
ctx.git.stashes / stashPush / stash(path, entry, "apply" | "pop" | "drop")  // stash
ctx.git.applyPatch(path, file, patch, "stage" | "unstage" | "discard")     // частичная подготовка
ctx.git.remoteList / addRemote / renameRemote / setRemoteUrl / removeRemote  // удалённые репозитории
ctx.ui.toast(text, { kind?, description?, action? })   // уведомление (sonner): info / success / warning / error
ctx.ui.contextMenu(event, items)                // контекстное меню: рисует приложение, пункты — плагин
ctx.ui.confirm({ title, description?, danger? })   // диалог подтверждения → Promise<boolean>
ctx.app.onBeforeClose(fn)                       // сохранить несохранённое перед закрытием окна (до 3 с)
ctx.log.info / warn / error
ctx.onDispose(fn)                               // своя очистка: таймеры, соединения
```

React-хук `useSetting(ctx, key, fallback)` из `@nakama/plugin-api` возвращает `[value, setValue]` и перерисовывает компонент при изменении настройки. Настройки хранит приложение, они переживают перезапуск и обновление плагина.

**Язык.** Язык выбирает пользователь в шапке приложения (по умолчанию — язык системы). В компонентах берите функцию перевода хуком `useT(ctx)` — компонент перерисуется при смене языка. Заголовки пунктов сайдбара и страниц задавайте функцией (`title: () => ctx.i18n.t("menu")`), тогда они тоже переводятся на лету. Пример — `src/i18n.ts` и `src/main.tsx`.

**Файлы.** Плагин видит только папки, которые пользователь сам выбрал в диалоге `ctx.files.addRoot()`; список хранит приложение. Пути — относительно папки, выйти за неё нельзя. `writeText` пишет атомарно и только в существующий файл; с `expectedVersion` (из `readText`) запись не затрёт изменения, сделанные снаружи, — будет `FileError` с кодом `conflict`. Пример — плагин `plugins/markdown-library`.

**Git.** Плагин работает только с репозиториями, которые пользователь выбрал в диалоге `ctx.git.addRepo()`, и с их worktree. Команды git собирает приложение — плагин передаёт только данные (пути, имена). Ошибки — `GitError` с кодами `denied`, `not_repo`, `not_installed`, `invalid`, `timeout`, `failed` (вывод git — в `stderr`), `io`, `cancelled`, `busy`, `auth`, `no_upstream`, `rejected`, `diverged`, `conflict`, `dirty`, `not_merged`, `exists`.

**Тема.** Светлая/тёмная тема переключается классом `dark` на `<html>`; цвета через токены (`bg-card`, `text-muted-foreground`, ...) подстраиваются сами, для особых случаев есть вариант `dark:`.

Полные типы с комментариями: `packages/plugin-api/src/index.ts`.

## Правила

- **React, react-dom и `@nakama/plugin-api` даёт приложение.** Они объявлены внешними в общем конфиге сборки (`@nakama/plugin-api/vite`, его подключает `vite.config.ts`); не меняйте это, иначе в окне окажутся две копии React и хуки сломаются. Любые другие зависимости (иконки, radix-ui, свои библиотеки) попадают в бандл плагина.
- **Компоненты shadcn копируются в плагин** (`src/components/ui/`), как в обычном проекте на shadcn: берите нужные из `src/components/ui/` приложения (шаблон уже содержит `button`, `card`, `input`). CLI shadcn в шаблоне не настроен. Внешний вид совпадает с приложением, потому что плагин использует его тему (`@nakama/plugin-api/theme.css`).
- **Стили — только утилиты Tailwind** (`src/style.css`), без собственного preflight и без глобальных селекторов, чтобы не ломать приложение.
- **Ошибки изолированы.** Исключение в `activate` переводит плагин в статус Error и откатывает всё, что он успел зарегистрировать. Ошибка в обработчике или при рендере компонента показывается в менеджере и не роняет приложение.
- **Доступ.** Плагин выполняется в окне приложения и технически может всё, что может приложение. Пользуйтесь только `ctx`: прямые вызовы команд приложения (`invoke`) не являются частью API и могут измениться без предупреждения.

## Версии API

Если приложение меняет контракт несовместимо, `apiVersion` увеличивается; плагины со старой версией получают статус Invalid с понятной причиной и не загружаются.

## Описание плагина

`README.md` в папке плагина (перевод — `README.<язык>.md`, например `README.ru.md`) приложение показывает по кнопке «Подробнее» в разделе «Плагины»: GFM, картинки по относительным путям (png, jpg, gif, webp, svg, avif — только из папки плагина) и по https. Сборка копирует `README*.md` и папку `docs/` рядом с `main.js`.
