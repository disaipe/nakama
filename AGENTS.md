# AGENTS.md

Инструкции для ИИ-агентов, которые работают в этом репозитории. Подробности по плагинам: в [`docs/`](docs/README.md).

## Проект

**nakama**: десктоп-приложение на Tauri 2 (Rust) + React 19 + shadcn/ui (блок sidebar-15) + Tailwind 4, с плагинами в стиле Obsidian. Плагины грузятся во время работы из папки данных приложения и расширяют интерфейс только через объект `ctx`.

| Путь | Что там |
|---|---|
| `apps/desktop/` | приложение: фронтенд (`src/`, `index.html`, `vite.config.ts`, `components.json`) и Rust (`src-tauri/`) |
| `apps/desktop/src/` | ядро интерфейса: `App.tsx`, левая/правая панели, i18n (`src/i18n/locales/{en,ru}.json`), тема (`src/lib/theme.ts`, значения токенов в `src/themes/default.css`) |
| `apps/desktop/src/plugins/host.ts` | ядро плагинов: поиск, включение, `ctx`, отмена регистраций, изоляция ошибок |
| `apps/desktop/src/plugins/ui/` | менеджер плагинов, описание плагина (README), диалог «Настройки», меню и подтверждения |
| `apps/desktop/src/components/ui/` | компоненты shadcn приложения (добавлять из `apps/desktop`: `npx shadcn@latest add <name>`) |
| `apps/desktop/src-tauri/src/plugins.rs` | Rust: список плагинов, чтение `main.js`/`main.css`/README/картинок, наблюдение за папкой |
| `crates/files/` | Rust (`nakama-files`, общий с мобильным приложением): файлы только внутри папок, выбранных пользователем; атомарная запись, корзина, watcher. Только десктоп (диалог выбора папки, «показать в папке», «открыть программой»): `apps/desktop/src-tauri/src/files.rs` |
| `apps/desktop/src-tauri/src/git.rs` | Rust: git (системный `git`) только для репозиториев, выбранных пользователем, и их worktree; watcher каталога `.git` |
| `apps/desktop/src-tauri/src/terminal.rs` | Rust: терминал, профили запуска с одобрением пользователя, сеансы в PTY (живут в ядре), поток вывода с подтверждением |
| `crates/ssh/` | Rust (`nakama-ssh`, терминал и Hermes): хосты `~/.ssh/config` (Include, разделы по комментариям) и свои SSH-хосты; argv `ssh` собирает Rust |
| `crates/acp/` | Rust (`nakama-acp`, без Tauri, для окна и будущего `nakama-host`): агенты ACP (`ctx.agents`): записи запуска с одобрением, файл окружения, процесс агента в ядре, политика методов, файлы папок сессий; команды Tauri за возможностью `tauri`, возможности окна (диалоги, буфер, «открыть программой»): `Platform` из `apps/desktop/src-tauri/src/pickers.rs` |
| `crates/hermes/` | Rust (`nakama-hermes`, так же устроен): Hermes (`ctx.hermes`): программа и одобрение, подключения (этот компьютер, SSH, адрес), соединение с gateway, политика методов, файлы агента |
| `apps/desktop/src-tauri/src/tmux.rs` | Rust: свой сервер tmux терминала (сокет и конфиг в папке данных), сеансы переживают закрытие приложения |
| `apps/mobile/` | приложение для Android (Tauri 2 mobile): библиотека markdown в папке данных и её синхронизация; файлы и синхронизация из общих крейтов, свои корзина (`trash.rs`) и секреты (`secrets.rs` + `gen/android/.../SecretsPlugin.kt`, Android Keystore). План: `docs/plans/mobile.md` |
| `apps/server/` | сервер синхронизации `nakama-server`; `deploy/`: образ, compose, скрипт кросс-сборки (развёртывание: `docs/sync-server.md`) |
| `apps/host/` | хост агентов без окна `nakama-host` (сервер, Raspberry Pi): ядро Rust из общих крейтов (`src/`: мост stdio, командная строка, сокет службы, секреты в файле, копии картинок) и логика плагина agents в Node (`js/host.ts`, бандл вшит в бинарник); `deploy/`: скрипт кросс-сборки, юнит systemd (развёртывание: `docs/agent-host.md`) |
| `crates/sync-proto/` | общие Rust-библиотеки: протокол синхронизации для приложения и сервера |
| `crates/sync-client/` | клиент синхронизации (движок, состояние, HTTP и SSE), общий для десктопа и мобильного приложения; команды Tauri в нём же (возможность `tauri`) |
| `packages/agent-chat/` | общий код чата агентов (плагин agents): модель ленты, драйвер ACP (`acp-chat.ts`), лента и поле ввода, дерево сессий, окно выбора модели, Markdown, карточки, медиа; клиент Hermes, проекты, расписание, подключения (`src/hermes/`) |
| `packages/plugin-api/` | контракт плагинов: типы `ctx` (`src/index.ts`), общая тема (`theme.css`), конфиг сборки (`vite.ts`) |
| `templates/plugin/` | шаблон и пример плагина `hello` |
| `plugins/markdown-library/` | рабочий плагин: библиотека markdown на CodeMirror 6, образец для сложных плагинов |
| `plugins/terminal/` | встроенный терминал на xterm.js: профили, вкладки, сеансы в ядре |
| `plugins/agents/` | пространство «Агенты»: агенты ACP (pi, Claude Code, свои команды) и Hermes (`ctx.hermes`, драйвер `hermes-driver.ts`) в одном чате и общем дереве сессий: проекты, подключения и профили Hermes, расписание, модели, файлы из ответов; план: `docs/plans/agent-chat.md` |
| `scripts/build-app.js` | сборка приложения в `bin/` |
| `.github/workflows/release.yml` | релиз по тегу `v<версия>` (как в `tauri.conf.json`): rpm/AppImage, архивы плагинов, `nakama-server` и `nakama-host` (arm64, amd64) в GitHub Releases |
| `bin/` | все собранные бинарники (вне git): `nakama`, пакеты rpm/AppImage, `nakama-server-<arch>`, `nakama-host-<arch>` |
| `Cargo.toml`, `target/` | один cargo workspace на весь Rust-код: общий `Cargo.lock`, профили сборки, кэш |

## Команды

```bash
npm run tauri dev                         # приложение в режиме разработки (окно + vite на :1420)
npm run lint                              # ESLint, 0 предупреждений
npm run typecheck                         # tsc ядра и всех workspaces
npm run plugin:build                      # сборка всех плагинов в <плагин>/dist/<id>/
npm run build -w plugins/<имя>            # один плагин (typecheck + тесты + vite build)
npm test -w plugins/markdown-library      # модульные тесты плагина (node --test)
npm run library:dev                       # пересборка markdown-library прямо в папку плагинов
npm run build:app                         # только бинарник → bin/nakama, профиль release-local (~1 мин)
npm run build:release                     # бинарник + пакеты rpm/AppImage, полная оптимизация
npm run mobile -- android build --debug --apk --target aarch64   # APK для Android (окружение: docs/plans/mobile.md)
npm run build:server [-- arm64|amd64]     # сервер синхронизации → bin/nakama-server-<arch> (кросс-сборка musl)
npm run build:host [-- arm64|amd64]       # хост агентов без окна → bin/nakama-host-<arch> (бандл JS + кросс-сборка musl)
npm run build -w apps/host                # только бандл логики хоста (типы, тесты, apps/host/js/dist/host.mjs)
cargo test && cargo clippy --all-targets && cargo fmt --check   # весь Rust, из корня репозитория
```

Папка плагинов пользователя: `~/.local/share/ru.disaipe.nakama/plugins/<id>/`. Установка собранного плагина:

```bash
rm -rf ~/.local/share/ru.disaipe.nakama/plugins/<id> && cp -r plugins/<имя>/dist/<id> ~/.local/share/ru.disaipe.nakama/plugins/
```

Изменился только плагин: бинарник не пересобирать. Изменились ядро, `packages/plugin-api` или Rust: нужен `npm run build:app`, иначе новый плагин упадёт на старом бинарнике (`ctx.<что-то> is not a function`).

## Правила работы

- **Язык.** Ответы, комментарии в коде, документация и тексты интерфейса по-русски; строки интерфейса всегда в двух языках (en, ru).
- **Без длинного тире (U+2014).** Символ не использовать нигде: ни в ответах, ни в коде, комментариях, документации, текстах интерфейса и сообщениях коммитов. Вместо него запятая, двоеточие, скобки или отдельное предложение; пустое значение в интерфейсе обозначать словами.
- **Сначала диагноз.** На неоднозначную задачу: короткий разбор и пронумерованные варианты; делать только одобренное.
- **Не оставлять приложение запущенным.** После каждой проверки закрыть `nakama` и `vite`, убедиться: `pgrep -ax nakama; pgrep -af vite`. Экземпляр `bin/nakama`, запущенный пользователем, не трогать.
- **Данные пользователя не трогать.** e2e только с отдельной папкой данных: `XDG_DATA_HOME=~/.hermes/cache/scratch/e2e-xdg`. Скриншоты только окна приложения по его PID (`import -window <id>`), никогда `import -window root`. xdotool и прочую автоматизацию рабочего стола без разрешения не использовать.
- **Файлы пользователя: источник истины.** Записывать только после настоящей правки, байт в байт сохраняя остальное (CRLF/LF, BOM, frontmatter).
- **Проверка по настоящему пути пользователя** (в окне приложения), а не обходным тестом. Вывод «работает» только после реального прогона.
- **Коммиты**: Conventional Commits (`feat(markdown-library): …`), описание по-русски; коммиты локальные, push делает пользователь. Pre-commit (husky + lint-staged) прогоняет ESLint и `rustfmt --check`.
- **Проверки экономно.** После правки Rust во время работы только `cargo test` и `cargo build` (для e2e); `cargo clippy`, `cargo fmt --check` и `npm run lint` перед коммитом; `npm run build:app` один раз в конце этапа. Каждый профиль Cargo (dev, test, clippy, release-local) компилирует код заново.
- **Сборки и тесты с низким приоритетом:** `nice -n 19 ionice -c3 <команда>`: рабочий стол не тормозит, скорость при простое та же.
- **Зависимости только через bun:** `bun add`/`bun remove`/`bun install` (lockfile: `bun.lock`), не `npm install`. Скрипты по-прежнему `npm run …`.
- **Без хрупких подстроек.** Никаких платформенных CSS-хаков и параметров, которые придётся вспоминать и перенастраивать.

## Плагины

Перед созданием или изменением плагина прочитать:

1. [`docs/plugins/architecture.md`](docs/plugins/architecture.md): как устроены плагины, жизненный цикл, границы ядра и плагина, безопасность.
2. [`docs/plugins/implementation.md`](docs/plugins/implementation.md): как реализовать плагин (структура, манифест, `ctx`, настройки, файлы, i18n, расширение API).
3. [`docs/plugins/design.md`](docs/plugins/design.md): как оформлять (shadcn, токены темы, раскладка страниц, уведомления, меню, клавиши).
4. [`docs/plugins/testing.md`](docs/plugins/testing.md): модульные тесты и e2e в окне приложения.
5. [`docs/plugins/checklist.md`](docs/plugins/checklist.md): что проверить перед сдачей.
