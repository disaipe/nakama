# Документация nakama

| Документ | О чём |
|---|---|
| [plugins/architecture.md](plugins/architecture.md) | Устройство плагинов: загрузка, `ctx`, жизненный цикл, что делает ядро и что плагин, модель доступа |
| [plugins/implementation.md](plugins/implementation.md) | Реализация плагина: от шаблона до установки, все точки расширения, настройки, файлы, i18n, изменение API |
| [plugins/design.md](plugins/design.md) | Оформление: компоненты, тема, раскладка, уведомления, меню, клавиши, тексты |
| [plugins/testing.md](plugins/testing.md) | Модульные тесты и e2e в окне приложения |
| [plugins/checklist.md](plugins/checklist.md) | Чек-лист готовности плагина |
| [sync-server.md](sync-server.md) | Сервер синхронизации `nakama-server`: настройки, сборка образа, развёртывание на myhost (`sync.example.com`), обслуживание |
| [agent-host.md](agent-host.md) | Хост агентов без окна `nakama-host`: что внутри, сборка, установка на сервер, настройка командной строкой, служба systemd, обновление |
| [known-bugs.md](known-bugs.md) | Известные, ещё не исправленные ошибки: симптом, воспроизведение, причина, варианты исправления |

Общие правила для агентов описаны в [`AGENTS.md`](../AGENTS.md). Полные типы API с комментариями лежат в `packages/plugin-api/src/index.ts`; это главный источник истины, документы его поясняют.
