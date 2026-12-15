//! Команды Tauri для `ctx.agents` (возможность `tauri`). Логика в `AgentsState`; здесь только
//! связка с окном: состояние приложения, канал событий, ожидание вне потока команд.
//! Состояние окно создаёт само: `AgentsState::load(app, platform)`.

use serde_json::Value;
use tauri::ipc::Channel;
use tauri::{AppHandle, Manager, Runtime, State};

use crate::catalog::{self, Entry};
use crate::conn::{Sink, Status};
use crate::files::{DirEntry, TextFile};
use crate::registry::{AgentInfo, AgentRecord};
use crate::{AgentError, AgentsState, Busy, ErrorCode, Platform, Result, skills};

impl AgentsState {
    /// Состояние в папке данных приложения (`app_data_dir`).
    pub fn load<R: Runtime>(
        app: &AppHandle<R>,
        platform: Platform,
    ) -> std::result::Result<Self, String> {
        let dir = app
            .path()
            .app_data_dir()
            .map_err(|e| format!("app data dir: {e}"))?;
        Self::open(&dir, Some(platform))
    }
}

fn join_err(e: impl std::fmt::Display) -> AgentError {
    AgentError::new(ErrorCode::Io, e.to_string())
}

/// Вызов состояния вне потока команд (процессы, сеть, диалоги, D-Bus).
async fn blocking<T: Send + 'static>(
    app: AppHandle,
    f: impl FnOnce(&AgentsState) -> Result<T> + Send + 'static,
) -> Result<T> {
    tauri::async_runtime::spawn_blocking(move || f(&app.state::<AgentsState>()))
        .await
        .map_err(join_err)?
}

#[tauri::command]
pub fn agents_list(state: State<AgentsState>, plugin: String) -> Vec<AgentInfo> {
    state.agents(&plugin)
}

#[tauri::command]
pub fn agents_save(
    state: State<AgentsState>,
    plugin: String,
    agent: AgentRecord,
) -> Result<AgentInfo> {
    state.save(&plugin, agent)
}

#[tauri::command]
pub fn agents_remove(state: State<AgentsState>, plugin: String, agent: String) -> Result<()> {
    state.remove(&plugin, &agent)
}

#[tauri::command]
pub fn agents_approve(
    state: State<AgentsState>,
    plugin: String,
    agent: String,
    fingerprint: String,
) -> Result<()> {
    state.approve(&plugin, &agent, &fingerprint)
}

#[tauri::command]
pub fn agents_check_env(state: State<AgentsState>, plugin: String, agent: String) -> Result<usize> {
    state.check_env(&plugin, &agent)
}

/// Подключиться (или подключить окно к работающему процессу): сообщения в `events`
/// (`{kind: "status" | "event" | "request", …}`).
#[tauri::command]
pub async fn agents_connect(
    app: AppHandle,
    plugin: String,
    agent: String,
    events: Channel<Value>,
) -> Result<Status> {
    // Запуск и `initialize` ждут ответа агента: не в потоке команд.
    blocking(app, move |state| {
        let sink: Sink = Box::new(move |message| events.send(message).is_ok());
        state.connect(&plugin, &agent, sink)
    })
    .await
}

#[tauri::command]
pub fn agents_status(state: State<AgentsState>, plugin: String, agent: String) -> Option<Status> {
    state.status(&plugin, &agent)
}

#[tauri::command]
pub async fn agents_request(
    app: AppHandle,
    plugin: String,
    agent: String,
    method: String,
    params: Option<Value>,
    timeout_ms: Option<u64>,
    ticket: Option<String>,
) -> Result<Value> {
    blocking(app, move |state| {
        state.request(
            &plugin,
            &agent,
            &method,
            params.unwrap_or(Value::Null),
            timeout_ms,
            ticket,
        )
    })
    .await
}

#[tauri::command]
pub fn agents_respond(
    state: State<AgentsState>,
    plugin: String,
    agent: String,
    id: String,
    body: Value,
) -> Result<()> {
    state.respond(&plugin, &agent, &id, body)
}

#[tauri::command]
pub fn agents_disconnect(state: State<AgentsState>, plugin: String, agent: Option<String>) {
    state.disconnect(&plugin, agent.as_deref());
}

#[tauri::command]
pub fn agents_busy(state: State<AgentsState>) -> Vec<Busy> {
    state.busy()
}

/// Папка новой сессии в системном диалоге (`cwd` агента).
#[tauri::command]
pub async fn agents_pick_folder(app: AppHandle, title: Option<String>) -> Result<Option<String>> {
    blocking(app, move |state| state.pick_folder(title)).await
}

/// Файлы для вложения в системном диалоге; пусто: отмена. Выбранные ядро запоминает:
/// только их картинки плагин может прочитать (`agents_read_image`).
#[tauri::command]
pub async fn agents_pick_files(
    app: AppHandle,
    plugin: String,
    title: Option<String>,
) -> Result<Vec<String>> {
    blocking(app, move |state| state.pick_files(&plugin, title)).await
}

/// Файлы, скопированные в файловом менеджере (только обычные файлы): запоминаются как выбранные.
#[tauri::command]
pub async fn agents_clipboard_files(app: AppHandle, plugin: String) -> Result<Vec<String>> {
    blocking(app, move |state| state.clipboard_files(&plugin)).await
}

/// Картинка из буфера обмена (снимок экрана, его WebKitGTK странице не отдаёт): PNG в base64.
#[tauri::command]
pub async fn agents_clipboard_image(app: AppHandle) -> Result<Option<String>> {
    blocking(app, |state| state.clipboard_image()).await
}

/// Записи папки внутри папок сессий агентов плагина (дополнение `@путь`).
#[tauri::command]
pub async fn agents_list_dir(
    app: AppHandle,
    plugin: String,
    path: String,
) -> Result<Vec<DirEntry>> {
    blocking(app, move |state| state.files.list_dir(&plugin, &path)).await
}

/// Картинка, выбранная пользователем или из папки сессии агента, `data:`-адресом.
#[tauri::command]
pub async fn agents_read_image(app: AppHandle, plugin: String, path: String) -> Result<String> {
    blocking(app, move |state| state.files.read_image(&plugin, &path)).await
}

/// Текстовый файл из ответа агента: только внутри папок сессий агентов плагина.
#[tauri::command]
pub async fn agents_read_text(app: AppHandle, plugin: String, path: String) -> Result<TextFile> {
    blocking(app, move |state| state.files.read_text(&plugin, &path)).await
}

/// Новый файл (вложение с телефона) внутри папок сессий агентов плагина; ответ: настоящий путь.
#[tauri::command]
pub async fn agents_save_file(
    app: AppHandle,
    plugin: String,
    path: String,
    data: String,
) -> Result<String> {
    blocking(app, move |state| {
        state.files.save_file(&plugin, &path, &data)
    })
    .await
}

/// Файл из папки сессии агента программой по умолчанию (исполняемые: `denied`).
#[tauri::command]
pub async fn agents_open_file(app: AppHandle, plugin: String, path: String) -> Result<()> {
    blocking(app, move |state| state.open_file(&plugin, &path)).await
}

/// Папка сессии агента в файловом менеджере (только внутри папок сессий плагина).
#[tauri::command]
pub async fn agents_open_folder(app: AppHandle, plugin: String, path: String) -> Result<()> {
    blocking(app, move |state| state.open_folder(&plugin, &path)).await
}

/// Агенты каталога (сеть: не чаще `CHECK_EVERY`, `refresh`: сразу).
#[tauri::command]
pub async fn agents_catalog(
    app: AppHandle,
    plugin: String,
    refresh: Option<bool>,
) -> Result<Vec<Entry>> {
    blocking(app, move |state| {
        Ok(state.catalog(&plugin, refresh.unwrap_or(false)))
    })
    .await
}

/// Установка или обновление агента каталога (диалог показало ядро, `agents-host.ts`).
#[tauri::command]
pub async fn agents_install(
    app: AppHandle,
    plugin: String,
    id: String,
    tag: String,
    env_file: Option<String>,
    events: Channel<catalog::Progress>,
) -> Result<AgentInfo> {
    blocking(app, move |state| {
        state.install(&plugin, &id, &tag, env_file, &|p| {
            let _ = events.send(p);
        })
    })
    .await
}

/// Опись навыков агентов (`skills.rs`): каталоги, навыки, оценка использования. Только чтение.
#[tauri::command]
pub async fn agents_skills() -> Result<skills::Report> {
    tauri::async_runtime::spawn_blocking(crate::skills_report)
        .await
        .map_err(join_err)?
}

#[tauri::command]
pub async fn agents_uninstall(app: AppHandle, plugin: String, id: String) -> Result<()> {
    blocking(app, move |state| state.uninstall(&plugin, &id)).await
}
