# План: плагин «Агент» — чат с hermes-agent

Плагин `plugins/hermes` — лёгкий интерфейс к локальному Hermes: список сессий, создание и продолжение, чат с потоком ответа, инструменты, подтверждения. Соединение с Hermes держит ядро (`apps/desktop/src-tauri/src/hermes/`), плагин получает узкий `ctx.hermes`.

**Статус: этапы 0–7 готовы.** Проверено в окне приложения:
- тестовый gateway — 15 шагов: одобрение, история, поток, инструмент, подтверждение, sudo, правка сессий, слэш-команда, разрыв и переподключение, новая сессия, поиск, профили;
- настоящий Hermes — ход с инструментом, остановка, перезагрузка окна посреди хода, удаление;
- временный второй профиль — переключатель, сессия в базе профиля, удаление.

Не проверено на настоящем Hermes: подтверждение команды (Hermes пользователя одобряет сам) и перезапуск gateway посреди простоя — он оборвал бы все сессии пользователя, включая работающие; разрыв проверен тестовым gateway.

Опыт (этап 0) — на Rust (`~/.hermes/cache/scratch/hermes-spike`, кадры — `frames.jsonl`): `hermes gateway attach` → WebSocket → `session.create` → `prompt.submit` → события хода → `session.transcript`. Удаление сессии — `session.mutate {operation: "delete"}` со свежими `revision`/`execution_generation` (проверено). Подтверждения (approval) до клиента не дошли: Hermes пользователя одобряет команды сам (smart approval пропустил и `rm -rf`) — путь подтверждения проверяется тестовым gateway в `cargo test`, режим подтверждений Hermes пользователя не меняется.

## Решения

1. **Протокол — Hermes gateway JSON-RPC** (`/api/ws`, подпротокол `hermes-gateway-v1`, Hermes 0.23+). Те же сессии, что у TUI, Hermes desktop и мессенджеров. Методы — только из `x-canonical-methods` контракта (`apps/shared/src/gateway-contract.openrpc.json` в исходниках Hermes) плюс `slash.exec`/`commands.catalog`/`client.capabilities`. ACP — возможный отдельный плагин позже (см. «Не в первой версии»).
2. **Соединение — в ядре, не в окне.** Gateway принимает локальный тикет только без заголовка `Origin` (WebView его ставит → HTTP 403), а у плагинов нет сети. Rust:
   - запускает `hermes gateway attach --json --recover` (gateway поднимается, если не запущен; поднятый так завершится сам после простоя), берёт `url` и `protocols`;
   - открывает WebSocket (`tungstenite`, `default-features = false, features = ["handshake"]`, только `ws://127.0.0.1`), свой поток на соединение — как остальной код ядра, без tokio;
   - после `gateway.ready` отправляет `client.capabilities {server_requests: true}` и `runtime.describe` (без этого gateway отклоняет все подтверждения и вопросы);
   - тикет живёт 30 с и одноразовый: каждое переподключение — новый `attach`. Тикет, `api_origin` и прочие данные `attach` плагину не отдаются и в журнал не пишутся.
3. **Программа `hermes` одобряется пользователем**, как профиль терминала: путь (по умолчанию — найденный в `PATH`, затем `~/.local/bin/hermes`) показывается в диалоге ядра, одобрение — по отпечатку пути, меняется только в настройках плагина с повторным одобрением. argv собирает Rust; от плагина приходит только «подключиться».
4. **Профили Hermes — ключ соединения с самого начала.** Соединение ядра — по имени профиля (`null` = профиль по умолчанию; другой — `hermes -p <имя> gateway attach`). В первой версии интерфейса — только профиль по умолчанию; переключатель — этап 5. Мультипрофильный gateway обслуживает все профили на одном сокете и выбирает профиль по параметру `profile` запроса, а не по тикету. Поэтому ядро само ставит профиль соединения в методы, которые его принимают (`policy::PROFILE_METHODS`, включая повторный `resume` после разрыва); от плагина `profile` в параметрах по-прежнему не принимается. Контракт `ctx.hermes` при этом не меняется.
5. **Разрешённые методы — список в Rust** (остальное — `denied` без отправки):
   `runtime.describe`, `profiles.list`, `session.list`, `session.create`, `session.resume`, `session.detach`, `session.info`, `session.transcript`, `session.events.since`, `session.interrupt`, `session.mutate` (только `rename`, `sidebar` — закрепить, `archive`, `delete`), `prompt.submit`, `prompt.cancel`, `prompt.receipt`, `approval.respond`, `clarify.respond`, `commands.catalog`, `slash.exec`. В `session.create` ядро само ставит `source: "gui"` и `client: {name: "nakama", version}`; `api_key`, `base_url`, `yolo`, `safe_mode`, `ignore_user_config`, `accept_hooks` от плагина не принимаются.
6. **События — поток в окно**: Tauri `Channel` на соединение плагина, кадр = `{type, sessionId, admissionId, seq, replayEpoch, executionGeneration, payload}`. Ядро не копит кадры, пока окна нет (перезагрузка): пропущенное плагин дочитывает у gateway (`session.events.since`), второй буфер в ядре не нужен. Ядро не разбирает ответы, а только пересылает; `sessions.changed`/`platforms.changed` (десятки за ход, пустые) склеивает в одно событие раз в 500 мс.
7. **Переподключение — ядро.** Разрыв → статус `reconnecting` → новый `attach` с паузой (1, 2, 5, 10, 30 с) → повторный `session.resume` для сессий, на которые подписан плагин → статус `connected` с `resumed: [sessionId…]`. Пропущенное плагин дочитывает сам: `session.events.since {last_sequence, replay_epoch}`, при `reset` — `session.transcript`. Ход, отправленный до разрыва, не переотправляется (ключ `input_id` — идемпотентность на стороне gateway).
8. **Запросы агента к клиенту** (`approval`, `clarify`, `sudo`, `secret`, `vault.*`, `preview.*`, `terminal.read`, `window.read`, `tour`, `connection`):
   - `approval`, `clarify` — плагину (карточка в чате), ответ — через `ctx.hermes.respond(requestId, result)`;
   - `sudo`, `secret` — диалог ядра (пароль не проходит через плагин), ответ — из Rust;
   - остальное — сразу JSON-RPC ошибка `-32601` (агент не ждёт).

   Пришли ли подтверждения запросом (документировано) или событием `approval.request` + `approval.respond` (так делает ACP-адаптер Hermes) — проверить на этапе 1 и поддержать оба.
9. **Окно не владеет сессиями.** Сессии живут в Hermes; ядро держит соединение, пока плагин включён (перезагрузка окна его не рвёт). Выключение плагина — `session.detach` подписанных и закрытие сокета.
10. **Текст пользователя в журнал не пишется** (как сообщения коммитов): в журнале — метод, код ошибки, длительность, id сессии.

## `ctx.hermes` (набросок)

```ts
interface PluginHermes {
  /** Подключиться (одобрение программы — диалог ядра); profile: null — по умолчанию. */
  connect(options?: { profile?: string | null }): Promise<HermesStatus>
  status(profile?: string | null): Promise<HermesStatus>
  onStatus(listener: (status: HermesStatus) => void): Dispose
  /** Запрос из разрешённого списка; ошибка gateway — HermesError с его кодом и reason. */
  request<T = unknown>(method: HermesMethod, params?: object, options?: { profile?: string | null; timeoutMs?: number }): Promise<T>
  /** События всех подписанных сессий профиля; обработчик подтверждает кадр, вернув Promise. */
  subscribe(listener: (event: HermesEvent) => void | Promise<void>, options?: { profile?: string | null }): Dispose
  /** Вопросы агента (approval, clarify) — до ответа или отмены (`cancelled: true`). */
  onRequest(listener: (request: HermesRequest) => void): Dispose
  respond(requestId: string, result: object): Promise<void>
  disconnect(profile?: string | null): Promise<void>
}

type HermesStatus = { profile: string | null; state: "idle" | "connecting" | "connected" | "reconnecting" | "failed"; reason?: string; version?: string; capabilities?: string[]; resumed?: string[] }
```

Коды ошибок: `not_approved`, `declined`, `denied` (метод не в списке), `not_found` (нет программы `hermes`), `gateway` (ответ gateway: `{code, reason}`), `timeout`, `disconnected`.

## Плагин `plugins/hermes`

- **Пространство «Агент»** (значок `Bot`), страница по умолчанию — последняя сессия или пустой чат.
- **Левая секция «Сессии»**: поиск (`session.list {query}`), закреплённые сверху, затем по `last_active_at`; у строки — заголовок/превью, точка «выполняется» (`running`), меню (переименовать, закрепить, архивировать, удалить с подтверждением — `session.mutate`). Кнопка «Новая сессия»: папка (`cwd`, по умолчанию — последняя) и заголовок.
- **Чат — вкладка на сессию** (`ctx.tabs`, ресурс `hermes:<profile>/<sessionId>`). Открытие: `session.resume` → снимок (`messages`, `pending`, `open_requests`, `last_sequence`, `replay_epoch`); старые сообщения — `session.transcript {order: "latest", cursor}` при прокрутке вверх.
- **Сообщения**: пользователь, ответ (Markdown: `react-markdown` + `remark-gfm`, код — подсветка разборщиками CodeMirror как в плагине git), инструмент — свёрнутая карточка (имя, `context`, время; раскрыть — аргументы и результат, `inline_diff`), строка состояния хода (`thinking.delta`/`status.update`), итог `session.usage` в подвале.
- **Поле ввода**: Enter — отправить, Shift+Enter — перенос; пока агент занят — сообщение встаёт в очередь (`pending`, видно над полем, можно отменить `prompt.cancel`); кнопка «Остановить» — `session.interrupt`. Текст с `/` — `slash.exec` (автодополнение — не в первой версии).
- **Карточки вопросов агента**: `approval` — команда и описание, кнопки «Один раз», «На сессию», «Всегда», «Отклонить»; `clarify` — варианты или своё поле. Ответ на устаревший вопрос (`stale_generation`) — карточка закрывается с пояснением.
- **Модель чата — чистые функции** (`src/model.ts`): кадр → состояние сессии. Сверка текста на `message.complete` (итог против накопленных `message.delta`, текст до вызова инструмента не теряется), сегменты (`message.delta` с `text: null`), повтор кадров после переподключения по `seq`. Модульные тесты — на кадрах из `frames.jsonl` опыта.
- **Настройки**: путь к программе `hermes` (одобрение заново), показывать рассуждения (`config.set show_reasoning` для сессии), папка новых сессий по умолчанию.
- Тексты — en и ru (`plugin:hermes`), README и README.ru.

## Этапы

0. ~~Опыт: подключение из Rust, одна сессия, один ход.~~ Готов.
1. **Ядро.** `hermes.rs`: одобрение программы, `attach`, WebSocket-поток, список методов и фильтр параметров `session.create`, корреляция id, пересылка событий с подтверждением и склейкой `sessions.changed`, переподключение с повторным `resume`, запросы агента (плагину / диалог ядра / `-32601`), журнал без текста. Тесты `cargo test hermes::`: свой WebSocket-сервер на `127.0.0.1:0` (tungstenite server) — рукопожатие с подпротоколом, отказ методу вне списка, переподключение с новым тикетом (команда `attach` подменяется в тесте), запрос `approval` → ответ клиента. Проверка на живом gateway: `approval` (команда, требующая подтверждения) — каким путём приходит.
2. **Контракт и host.** `PluginHermes` в `packages/plugin-api/src/index.ts`, обёртка в `apps/desktop/src/plugins/host.ts` (диалог одобрения, диалог `sudo`/`secret`, отписка при выключении плагина), i18n ядра.
3. **Плагин, первая версия.** Пространство, список сессий, новая сессия, чат (поток, Markdown, инструменты, очередь, остановка), подтверждения и clarify, переподключение с дочитыванием, настройки. Модульные тесты модели чата.
4. **e2e в окне** (отдельный `XDG_DATA_HOME`, настоящий gateway пользователя): подключение с одобрением, создание сессии «nakama e2e», ход с инструментом, подтверждение, остановка, перезагрузка окна посреди хода, перезапуск gateway (`hermes gateway restart`) посреди простоя. Одна тестовая сессия на прогон, в конце удаляется (`session.mutate delete`). Тратит токены — прогон по согласию пользователя.
5. **Профили.** Переключатель профиля в секции сессий (`profiles.list`), соединение на профиль, профиль в ресурсе вкладки (`@<профиль>/<id>`; у профиля по умолчанию — без префикса, вкладки первой версии восстанавливаются). Проверено с временным профилем: сессия создаётся в базе профиля. Новый профиль без своих ключей ход не выполнит — Hermes отвечает ошибкой, она видна в чате.

## Найдено на настоящем Hermes

- Остановка хода: `message.complete` приходит с `outcome: "cancelled"` и `status: "interrupted"` и без текста — отметка «Остановлено» ставится по `status`.
- `session.interrupt` требует `execution_generation` (без него — `stale_generation`), удаление идущей сессии — `session_busy`.
- `message.start` бывает раньше ответа на `prompt.submit`: сообщение пользователя сверяется по `admission_id`, чтобы не задвоиться.

## Этап 6 (сделан)

- **Автодополнение** — `complete.slash` (без сессии тоже) и `complete.path` (только с `session_id`: корень — папка сессии; `@`, `@file:`, `@folder:`, `./`, `apps/…`). Ответ — `{text, display, meta}`; у команд `replace_from` — с какого символа заменять.
- **Модель и рассуждения** — `model.options {session_id}` (провайдеры с `authenticated`), `session.mutate` `model {model, provider}` и `reasoning {effort | null}`. На дорогую смену gateway отвечает `status: "confirmation_required"` с `confirm` и `confirm_message` — после подтверждения тот же запрос с `payload.confirm`.
- **Вложения** — как у Hermes desktop на каноническом протоколе: картинка — `image.attach_bytes` (байты; ответ — путь в кэше gateway и `mime`), затем `prompt.submit {attachments: [{path, mime}]}`; другие файлы — `file.attach {path}` → `ref_text` (`@file:…`) в начале текста. Путь с диска принимается только выбранный пользователем в диалоге ядра (`ctx.hermes.pickFiles`, `attach.rs`); картинку по такому пути ядро читает само (до 20 МБ). `pdf.attach` на каноническом gateway нет — PDF уходит обычным файлом.
- **Уведомления** — по образцу терминала: сессия на экране и окно в фокусе — ничего; окно в фокусе — `toast` с «Открыть»; иначе — `desktopNotify`. О конце хода (`message.complete`) и о вопросе агента. Настройка `notify`.
- Проверено: тестовый gateway (21 шаг e2e), настоящий Hermes — картинка из буфера обмена (агент назвал цвет), автодополнение команд и путей, провайдеры и смена рассуждений, `file.attach` по пути (пробный запрос). Системный диалог выбора файлов в e2e не нажать без автоматизации рабочего стола — проверены правило ядра (модульный тест) и ответ gateway.

## Этап 7 (сделан)

- **Проекты Hermes** (`projects.*`, общие с Hermes desktop; методы — в списке ядра, профиль ставит ядро): дерево в секции по `projects.tree` (`sessionIds` каждого проекта; новая сессия, которой там ещё нет, — по самой глубокой папке проекта), «Без проекта» — первой. Управление: `projects.create` (папка — диалог ядра `pickFolder`), `update`, `add_folder`, `remove_folder`, `set_primary`, `archive`, `delete`; перенос сессии — `session.mutate workspace {cwd}` (основная папка проекта).
- **Вид** (настройки `wide`, `showTools`, `showReasoning`; кнопки над полем ввода): рассуждения gateway шлёт, только если сессии включён `show_reasoning` — смена настройки шлёт `config.set` всем открытым чатам.
- **Файлы из буфера обмена**: `text/uri-list` при вставке → `ctx.hermes.clipboardFiles()` — ядро читает список (`arboard`, как `files.rs`), берёт только обычные файлы и запоминает их как выбранные пользователем.
- **Окно выбора модели** (`model-picker.tsx`, по одобренному макету): поиск по всем провайдерам (`filterModels`), группы, прокрутка, клавиши, рассуждения внизу; в форме новой сессии — то же окно, выбор уходит в `session.create {model, provider, reasoning}` (их принимает и ядро, и gateway — `runtime.describe`). Подпись «модель профиля» — `model.options` без сессии.
- **Подменю ядра** (`plugin-overlays.tsx`) — высота не больше доступной, прокрутка (длинные списки моделей).
- Проверено: тестовый gateway (30 шагов), настоящий Hermes — дерево проектов пользователя (только чтение), новая сессия с моделью из окна (gemini-3.8-flash, «Низкие») и поиск в окне. Системные диалоги выбора папки и вставка файлов из настоящего буфера обмена в e2e не нажать без автоматизации рабочего стола.

## Этап 8 (сделан): замечания из TODO

- **Вопросы clarify пакетом** — все вопросы запроса в одной карточке (как в Hermes desktop): варианты с буквами, «Другое», один/несколько вариантов, счётчик; ответ — `{answers: {qid: строка | null}}` одним `respond` (несколько вариантов — JSON-список строк, вариант без метки `(Recommended)`), «Пропустить» — `{}`. Раньше показывались только варианты первого вопроса.
- **Картинки в сообщениях** — строки `[Image attached at: …]`/`[screenshot]` из истории (так Hermes сохраняет вложения всех клиентов) — миниатюрами. Файл читает ядро: `ctx.hermes.readImage` (`hermes/media.rs`: картинка до 20 МБ из `$HERMES_HOME`/`~/.hermes` или выбранная пользователем; путь — после `canonicalize`).
- **`::preview{file="…"}`** — HTML-виджет в `iframe sandbox="allow-scripts"` (`srcdoc`, пролог с токенами темы, высота по `postMessage`, `hermes.send` → сообщение агенту). Файл — `ctx.hermes.readPreview` (`.html`/`.htm` до 5 МБ, любой абсолютный путь). Директива в блоке кода — текст.
- **«Остановить»** — на месте «Отправить», пока идёт ход и поле пусто (значок — квадрат); с текстом — «Поставить в очередь».
- **Открывать вкладки для сессий** — переключатель `sessionTabs` (включён): выключен — сессия открывается в текущей вкладке чата, новый режим ядра `tabs.open(…, "replace")` (закреплённые не заменяются, настройку приложения не учитывает).
- Проверено: тестовый gateway, 15 шагов (`MODE=extras`), обе темы. Не проверено на настоящем Hermes: настоящий запрос clarify (Hermes пользователя спрашивает его сам по ходу) и виджет из настоящего ответа.
- **Папка проекта** — в подменю «Открыть каталог» (`ctx.hermes.openFolder`) и «Копировать путь».
- **Вид секции** (кнопка «Вид» у поиска, только плагин, настройки `projectSort`, `projectOrder`, `showAllSessions`, `expandedProjects`): порядок проектов — по активности / по имени / вручную (перетаскивание заголовка, «Выше»/«Ниже»; порядок хранится локально, как `hermes.desktop.projectOrder` у Hermes desktop — в Hermes поля порядка нет); в проекте — 3 последние сессии + закреплённые, работающие и открытые, «Показать ещё N» / «Свернуть». Проверено: тестовый gateway, 9 шагов (`MODE=sort`, с перезагрузкой окна).
- **Источники сессий** (только плагин, `src/sources.ts`, настройки `splitSources`, `hiddenSources`): ключ источника — `hermes` для `gui/desktop/local/cli/tui/acp/codex/gateway/kanban/oneshot` и пустого (как `LOCAL_SESSION_SOURCE_IDS` Hermes Desktop), остальные — по имени; подписи — как `SOURCE_LABELS` Hermes Desktop. Группы источников — после проектов, по активности; скрытые не видны (и в поиске), кроме сессии текущей вкладки. Данные: дома внешние источники почти не попадают в проекты (cron 1), на myhost проектов нет (cron 17, telegram 13). Проверено: тестовый gateway, 7 шагов (`e2e-sources`, `MODE=todo`).
- **Отметка пространства** (ядро `ctx.spaces.setBadge`, плагин — `Profiles.syncBadge`, `countWork` в `status.ts`): число сессий в работе (`working`/`background`) и ждущих ответа (`waiting`) по всем уже подключённым парам подключение+профиль, без учёта поиска; ждут ответа — `attention`. Проверено: тестовый gateway, 6 шагов (`e2e-badge`, `MODE=todo`). Ярлык пространства на полосе вкладок (ядро: `pinnedSpaces` в `tabs.ts`, `SpaceLauncher` в `tab-strip.tsx`; закрепление вручную из меню вкладки, по умолчанию нет) — 6 шагов (`e2e-launcher`). Замечено: вопрос Hermes в сессии без открытой вкладки открывает её вкладку и тем переключает пространство на «Агент» (`onRequest` → `open`).
- **Состояния сессий** (`status.ts`, только плагин): ждёт ответа (`questions` открытого чата) > работает (крутилка в строке и `tabs.setBusy` на вкладке) > новый ответ (своя отметка `readMarks`: id → увиденный `lastActive`, до 500 записей; прочитано — вкладка активна на странице чата и окно в фокусе). Найдено на живом gateway: строки `session.list` (`picker: true`, live и stored) не содержат ни `status`, ни `unread` — поэтому «ждёт ответа» видно только у сессий с открытым чатом, а «новый ответ» не общий с Hermes desktop (тот читает `unread` по REST). Субагенты и фоновые процессы после хода — `subagent.roster` (разрешён в ядре, профиль ставит ядро), опрос раз в 5 с и после `message.complete`, состояние `background` (полое кольцо, между «работает» и «новый ответ»). Задачи субагентов в самом чате (`subagent.list`, события `subagent.*`) — не сделано. Проверено: тестовый gateway (`MODE=status`, с перезагрузкой окна).

## Этап 9: всё, что делается из чата (как в Hermes desktop)

Решено: поддерживается всё, что Hermes делает из чата — команды, навыки, субагенты, ветки, сжатие. Панели Hermes desktop (расписания, браузер навыков, память, профили, подключения, MCP) — отдельным планом позже. Чисто внешние функции Hermes desktop (`/pet`, `/hatch`, `/skin`, `/wake`, `/palette`, `/timestamps`, `/journey`) не делаем — понятное «недоступно в nakama».

Найдено на живом gateway (`commands.catalog`, `slash.exec` на временной сессии, удалена):
- 131 команда с синонимами (`canon`), описания и подкоманды (`categories`, `sub`), 134 навыка (`skills`); у команды `desktop` — `null` (выполняется), `hidden`, `terminal`, `advanced`, `composer-voice`, `settings`.
- `slash.exec` для сессии gateway выполняет только проверенные Hermes команды (`gateway/session_commands.py`: чтения, `/title`, настройки сессии, `/goal`…); ответ — `type`: `exec` (текст `output`), `send` (`message` агенту, `display` для пузыря, `notice`), `skill` (`message` — развёрнутый навык, `display`), `prefill`, `alias`, `plugin`. Остальное — `unsupported_command`, иногда с `data.detail` (что делать вместо).
- Команды клиента (Hermes desktop выполняет сам): `/new` `/stop` `/model` `/resume` `/sessions` `/queue` `/compress` `/branch` `/undo` `/retry` `/steer` `/btw` `/bg` `/agents` `/save` `/history` `/config` `/rollback`; сжатие, ветка, откат — `session.mutate` (`compress {focus}`, `branch`, `rewind`).

Этапы:
- **А (только плагин).** Ответы `slash.exec` по типам: `send`/`skill` — отправить `message` агенту, в пузыре — `display`, `notice` — строкой; `prefill` — в поле ввода; `alias` — повтор. Отказ — понятным текстом и `detail`. Команды, которые уже есть в окне: `/new` (`/reset`, `/clear`), `/stop`, `/model` (без аргумента — окно выбора, с аргументом — `session.mutate model`, разбор имени — у Hermes), `/resume`/`/sessions` (поиск в секции), `/queue`/`/q`, `/profile <имя>`. Подсказка ввода: команды этапов Б/В — с пометкой «пока не поддерживается», внешние — скрыты.
  Сделано (`slash.ts`, только плагин). Проверено: тестовый gateway — 11 шагов (`MODE=slash`); настоящий Hermes — команды без хода модели на временной сессии (`/help` из формы, `/status`, `/cron list`, отказ `/snapshot` с пояснением, подсказка: 127 вариантов, `/skin` скрыта; сессия удалена; `MODE=realslash`). Найдено при этом: точное совпадение `complete.slash` приходит с пробелом на конце (`snapshot `), и Enter на набранной целиком команде подставлял её заново вместо отправки (ошибка была и раньше) — теперь сравнение без конечных пробелов и по любому варианту, пока стрелками ничего не выбрано. Не проверено на настоящем Hermes: команды, которые запускают ход модели (`/plan`, навыки) — только формат ответа `slash.exec` пробой.
- **Б (ядро + плагин).** `/compress` (`/compact`, `--preview`), `/branch` (`/fork`), `/undo`, `/retry`, `/steer`, `/btw`, `/bg`; заодно — `/rollback`, `/agents` (`/tasks`) и фоновые процессы в `/stop` (те же методы, ответ строкой).
  Сделано. Ядро: `session.mutate` — операции `compress`, `branch`, `rewind`; методы `session.steer`, `prompt.btw`, `prompt.background`, `rollback.list|diff|restore`, `subagent.list`, `process.list`, `process.stop` — только с `session_id` (без него gateway отвечает про все сессии; `process.stop` останавливает всё). Плагин: цель `/undo` и `/retry` — N-й с конца ход человека по снимку `session.resume` (как Hermes desktop: без служебных, сжатых и пересказа), после отката и сжатия история перечитывается; ответы `btw.complete` / `background.complete` заменяют строку «отвечаю…». Проверено: тестовый gateway — 13 шагов (`MODE=slashb`); настоящий Hermes — `/undo`, `/compress`, `/rollback`, `/agents`, `/stop`, `/branch` на временной сессии (`MODE=realslash`); методы этапа — пробой на временной сессии. Не проверено на настоящем Hermes: то, что зовёт модель (`/compress` непустой сессии, `/retry`, `/steer`, `/btw`, `/bg`). Найдено на настоящем Hermes: пока `/compress` пишет базу, чтение ждёт записи и `session.list` не укладывается в 30 с — под поиском была ошибка «нет ответа». Теперь задержка списка при уже загруженном списке — тихий повтор через 5 с, ошибка — с третьей задержки подряд; `/compress` ждёт до 10 минут (потолок ядра поднят с 300 до 600 с), не дождался или соединение пропало — тот же запрос с тем же `request_id` (gateway не сжимает дважды: повтор ждёт идущее сжатие и возвращает его итог), до трёх раз. Проверено на тестовом gateway: обрыв соединения во время сжатия, список дольше срока.
- **В (новые части окна, с макетом).** `/save` и `/history`, `/config`, `/browser`, `/handoff`; откат и ветка с выбранного сообщения (кнопки у сообщения).
  Сделано: откат и ветка с выбранного сообщения (как Hermes desktop). У сообщения человека — «Откатить сюда и запустить снова» (`session.mutate rewind` к нему + повтор текста) и в меню «…— текст в поле ввода»; у последнего ответа хода — «Ветка отсюда» (`branch` с `through_message_id`: свой номер строки, у только что пришедшего — конец хода) и «Ответить заново». Строка снимка: у сообщения из истории id — `r<row_id>` (номера `session.transcript` и `session.resume` совпадают, проверено на настоящем Hermes), у только что пришедшего — порядок с конца среди ходов человека с проверкой текста (`message-actions.ts`). Проверено: тестовый gateway — 7 шагов (`MODE=msgact`). На настоящем Hermes не проверено: `session.create` этой версии не принимает `messages`, временную сессию с историей без хода модели не создать (`MODE=realmsg` готов).

## Сообщение во время хода

Сделано по образцу Hermes desktop: Enter во время хода — по `config.get busy` (`display.busy_input_mode`): `interrupt` → `session.redirect`, `steer` → `session.steer`, `queue` → `prompt.submit` в очередь; вложения и команды — в очередь; кнопка «Поставить в очередь» — очередь всегда. Отказ до доставки (`execution_not_ready`, `stale_generation`, `unsupported_control`) — тот же текст следующим ходом. Ядро: разрешены `session.redirect` (с `session_id`) и `config.get` только для ключа `busy` своей сессии. Проверено: тестовый gateway — 5 шагов (`MODE=busy`); настоящий Hermes — `config.get busy` пробой (`interrupt`). Не проверено на настоящем Hermes: сам `redirect` (нужен ход модели).

## Этап 10 (сделан): удалённый Hermes

- Подключения хранит ядро (`hermes.json`: `connections`, `approved_connections`), плагин только просит (`ctx.hermes.connections/saveConnection/removeConnection`). Ключ соединения — (плагин, подключение, профиль); ресурс вкладки удалённого подключения — `~<подключение>/<профиль>/<id>`, у этого компьютера — как раньше.
- **SSH** — так же, как этот компьютер: `ssh <alias> bash -s` → `hermes [-p <профиль>] gateway attach --json` на хосте (без `--start`/`--recover`: gateway хоста, например с ботами, nakama не запускает и не заменяет), `ssh -N -L` на порт его loopback-листенера, WebSocket с подпротоколом `hermes-gateway-v1` и одноразовым тикетом (30 с). Почему не `hermes serve --isolated`, как Hermes Desktop: у `serve` нет session authority, его `/api/ws` — прежний протокол tui_gateway (`session.transcript`, `session.mutate` и др. там нет — «unknown method … not available on this Hermes backend»); Hermes Desktop знает оба протокола, nakama — только канонический. REST gateway (`/api/fs/*`) без входа в dashboard отвечает 401, поэтому файлы хоста ядро читает короткими командами по SSH (`backend.rs`: `file_script`, `DIRS_SCRIPT`, `HOME_SCRIPT`; общее соединение ControlMaster в `$XDG_RUNTIME_DIR/nakama-ssh`). Старый Hermes без `gateway attach` — прежний путь: свой `serve` (ключ через stdin, конец stdin останавливает его), только список сессий и плашка «устарел».
- **Адрес** — `POST /auth/password-login {provider: "basic"}` → cookie, перед каждым подключением `POST /api/auth/ws-ticket` → подпротокол `hermes-gateway-ticket.<тикет>`; `wss://` — rustls. Не проверено на настоящем dashboard (нужен пароль пользователя) — только тесты разбора и формы. Отдельно запущенный `hermes dashboard` (не gateway) session authority не имеет — скорее всего, там тот же прежний протокол: список сессий есть, истории нет.
- Вложения удалённому Hermes: `file.attach {data_url, name}` (ядро читает выбранный файл), картинки — `image.attach_bytes` как раньше.
- Старый Hermes (0.22.4 на myhost): нет `runtime.describe` → соединение работает, `status.outdated`, плашка в чате; `session.list` без `scope`/`picker` (поиск — в плагине); `session.transcript` и создание сессий (`gui` нет в `session_create`) недоступны — понятные ошибки.

## Не сделано

Остановка отдельного субагента (`subagent.interrupt`), экспорт. Не нужно (решение пользователя): замена сообщения в очереди, правка сообщений, перетаскивание файлов в поле ввода.

## ACP (отдельный плагин позже)

ACP-адаптер Hermes (`hermes acp`) сам работает через тот же gateway, поэтому даёт подмножество: обычный чат почти целиком, но без `session.mutate`, постраничной истории, очереди и steer, строк состояния, подагентов, `sudo`/`secret`, отката, профилей и вложений, кроме картинок. Ценность — переносимость: тот же клиент подойдёт для Claude Code, Codex, Gemini через их ACP-адаптеры. Транспорт в ядре другой (процесс со stdio, одобрение команды — как у терминала); модель чата и компоненты сообщений можно вынести в общий код, когда появится второй плагин.

## Решённые вопросы

- `source` — `gui`, как у Hermes desktop; сессии nakama отличаются полем `client.name = "nakama"`.
- Сессии других клиентов (TUI, Telegram, cron) — все в списке, с меткой источника; фильтра нет.
