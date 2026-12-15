# Хост агентов `nakama-host`

Отдельный бинарник для машины без экрана (сервер, Raspberry Pi): держит агентов ACP и подключение к Hermes этой машины и отвечает телефону через сервер синхронизации, как окно nakama на ПК. На телефоне такой хост виден отдельной строкой панели «Агенты» с ролью «шлюз», рядом с ПК. План и решения: [`plans/agent-host.md`](plans/agent-host.md); канал телефона: [`plans/agent-companion.md`](plans/agent-companion.md).

## Что внутри

| Что | Где |
|---|---|
| Ядро: синхронизация и канал телефона, агенты ACP, Hermes, секреты, настройки, мост, сокет, командная строка | `apps/host/src` (крейты `sync-client`, `nakama-acp`, `nakama-hermes`) |
| Логика: сессии, драйверы ACP и Hermes, связь с телефоном (тот же код, что у плагина agents) | `apps/host/js/host.ts` + `plugins/agents/src`, `packages/agent-chat` |
| Бандл логики (вшит в бинарник) | `apps/host/js/dist/host.mjs` (`npm run build -w apps/host`) |
| Скрипт сборки, юнит systemd | `apps/host/deploy/` |
| Собранный бинарник | `bin/nakama-host-<arch>` (статический, musl) |

Как работает: `nakama-host run` открывает ядро, пишет бандл логики в папку данных (`host.mjs`) и запускает `node host.mjs`. Логика вызывает методы ядра строками JSON по stdio (те же имена, что у команд окна: `agents_*`, `hermes_*`, `companion_*`); ядро шлёт ей события (процессы агентов, синхронизация, живой канал). Node упал: перезапуск через 1 с, вдвое до минуты. SIGTERM: логика закрывается, агенты получают SIGTERM (через 2 с SIGKILL), как при закрытии окна.

Папка данных (по умолчанию `$XDG_DATA_HOME/nakama-host` или `~/.local/share/nakama-host`, другая: `--data <папка>`), права 0700:

```
acp.json                     агенты ACP: записи и одобрения (как у окна)
agents/                      агенты каталога (agents install)
hermes.json                  программа hermes и её одобрение
secrets.json                 токен сервера, ключ хранилища, пароли Hermes (права 0600)
settings/plugins/agents.json настройки плагина agents (тот же формат, что у окна)
state/agents.json            журнал команд телефона, обработанные команды, модели агентов
sync/                        база синхронизации и канал телефона (sync/companion/agents/hosts/<id>/)
host.mjs                     бандл логики (пишется при каждом запуске)
host.sock, host.lock         сокет службы для командной строки, замок папки
```

Секреты: Secret Service на сервере обычно нет, поэтому файл `secrets.json` (0600 в папке 0700). Кто читает папку данных, тот читает и секреты: бэкап папки хранить так же бережно.

## Что поставить

- **Node.js 20 или новее** (`node` в `PATH` службы или `--node <путь>`): Debian 13 `apt install nodejs` (Node 20). Проверка: `node --version`. Без Node служба не запускается и пишет почему.
- **Агенты**: свои команды ACP (`agents add`) или агенты каталога (`agents install`, им нужен Node и, у части, npm).
- **Hermes** (необязательно): `hermes` в `PATH` службы; подключение `gateway attach`, как «этот компьютер» в окне.

## Сборка

```bash
npm run build:host              # arm64 (Raspberry Pi), bin/nakama-host-arm64
npm run build:host -- amd64     # x86_64, bin/nakama-host-amd64
```

Скрипт собирает бандл логики (типы, тесты, vite), затем статический бинарник через `cargo zigbuild` (тулчейн как у сервера: [`sync-server.md`](sync-server.md), «Сборка образа»; для amd64 нужна цель `x86_64-unknown-linux-musl` в том же `rustup`).

## Установка на сервер

На сервере (пользователь, от которого будут работать агенты):

```bash
mkdir -p ~/.local/bin
# с ПК: scp bin/nakama-host-arm64 myhost:.local/bin/nakama-host
chmod 755 ~/.local/bin/nakama-host
nakama-host --version
```

Настройка (только командной строкой; пароль хранилища никогда не передаётся аргументом):

```bash
# 1. Подключение к серверу синхронизации: код приглашения из «Устройств» nakama на ПК.
nakama-host connect https://sync.example.com <код> --name myhost
# 2. Связь с телефоном: то же шифрованное хранилище, что у телефона и ПК; пароль спросит без эха.
nakama-host phone enable --vault "Агенты"
#    (из скрипта: printf '%s\n' "$PASS" | nakama-host phone enable --vault "Агенты" --password-stdin)
# 3. Агенты: своя команда ACP или агент каталога; одобрение показывает, что запустится.
nakama-host agents add Pi --env ~/.config/pi.env -- pi-acp
nakama-host agents approve <id>
nakama-host agents phone <id> on        # или: agents all on
nakama-host agents catalog && nakama-host agents install <id каталога>
#    Claude Code без входа в `~/.claude`: токен в файле окружения (0600), иначе сессия падает с «auth required».
#    --env нужен и при каждой переустановке: без него запись агента теряет файл окружения.
nakama-host agents install claude --env ~/.config/claude-code/env --yes
# 4. Проекты: папки, в которых телефон может начинать задачи.
nakama-host projects add ~/services
# 5. Hermes этого компьютера (если есть): одобрить и открыть телефону.
nakama-host hermes approve
nakama-host agents phone hermes-local on
nakama-host status
```

Служба (`apps/host/deploy/nakama-host.service`):

```bash
install -D -m 644 nakama-host.service ~/.config/systemd/user/nakama-host.service
systemctl --user daemon-reload
systemctl --user enable --now nakama-host
loginctl enable-linger $USER            # работать без входа пользователя
journalctl --user -u nakama-host -f
```

Если `journalctl --user` отвечает «No journal files were found» (журнал пользователя не ведётся, например без постоянного хранения журнала), строки службы лежат в системном журнале: `journalctl _SYSTEMD_USER_UNIT=nakama-host.service -f` (нужна группа `adm` или `systemd-journal`).

Команды настройки работают и при запущенной службе: тогда их выполняет служба (сокет `host.sock`), и правки сразу видны телефону. Без службы командная строка пишет файлы сама.

## Обновление

```bash
# с ПК: npm run build:host && scp bin/nakama-host-arm64 myhost:.local/bin/nakama-host.new
mv ~/.local/bin/nakama-host ~/.local/bin/nakama-host.prev
mv ~/.local/bin/nakama-host.new ~/.local/bin/nakama-host
systemctl --user restart nakama-host
journalctl --user -u nakama-host -n 20
```

Откат: вернуть `nakama-host.prev` и перезапустить. Перезапуск прерывает идущие ходы агентов (как закрытие окна); завершённые сессии агенты хранят сами.

## Если не работает

- `nakama-host status`: подключение, связь с телефоном (состояние и ошибка синхронизации), агенты (одобрен ли, доступен ли телефону, найдена ли программа), проекты, Hermes.
- Телефон показывает хост «не в сети»: служба не запущена или нет связи с сервером (журнал службы, см. «Служба»); отметка присутствия обновляется раз в минуту, «не в сети» через 2 минуты без неё.
- Агент не запускается: `agents list` (не одобрен, программа не найдена в `PATH` службы). После смены программы или аргументов одобрить снова.
- `служба запущена, но её сокет не отвечает`: служба зависла или запускается; `systemctl --user restart nakama-host`.
