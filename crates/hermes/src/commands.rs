//! Команды Tauri для `ctx.hermes` (возможность `tauri`). Логика в `HermesState`; здесь только
//! связка с окном: состояние приложения, канал событий, ожидание вне потока команд.
//! Состояние окно создаёт само: `HermesState::load(app, platform)`.

use std::sync::Arc;

use serde_json::Value;
use tauri::ipc::Channel;
use tauri::{AppHandle, Manager, Runtime, State};

use crate::backend::{ConnectionSpec, LOCAL};
use crate::conn::{self, Status};
use crate::{
    ConnectionInfo, ErrorCode, HermesError, HermesState, Platform, ProgramInfo, Result, media,
};

impl HermesState {
    /// Состояние в папке данных приложения (`app_data_dir`), пароли в системном хранилище
    /// секретов (служба `nakama-hermes`).
    pub fn load<R: Runtime>(
        app: &AppHandle<R>,
        platform: Platform,
    ) -> std::result::Result<Self, String> {
        let dir = app
            .path()
            .app_data_dir()
            .map_err(|e| format!("app data dir: {e}"))?;
        // Имя записи включает папку данных: у e2e (`XDG_DATA_HOME`): свои пароли.
        let secrets = Arc::new(sync_client::secrets::Keyring::with_service(
            "nakama-hermes",
            &dir.display().to_string(),
        ));
        Self::open(&dir, secrets, Some(platform))
    }
}

fn join_err(e: impl std::fmt::Display) -> HermesError {
    HermesError::new(ErrorCode::Io, e.to_string())
}

/// Вызов состояния вне потока команд (сеть, процессы, диалоги, D-Bus хранилища секретов).
async fn blocking<T: Send + 'static>(
    app: AppHandle,
    f: impl FnOnce(&HermesState) -> Result<T> + Send + 'static,
) -> Result<T> {
    tauri::async_runtime::spawn_blocking(move || f(&app.state::<HermesState>()))
        .await
        .map_err(join_err)?
}

#[tauri::command]
pub fn hermes_program(state: State<HermesState>) -> ProgramInfo {
    state.program().info()
}

#[tauri::command]
pub fn hermes_set_program(state: State<HermesState>, program: String) -> Result<ProgramInfo> {
    state.program().set(program)
}

#[tauri::command]
pub fn hermes_approve(state: State<HermesState>, fingerprint: String) -> Result<()> {
    state.program().approve(&fingerprint)
}

#[tauri::command]
pub async fn hermes_connections(app: AppHandle) -> Result<Vec<ConnectionInfo>> {
    // Пароли читает хранилище секретов (D-Bus), не в потоке команд.
    blocking(app, |state| Ok(state.connections())).await
}

#[tauri::command]
pub async fn hermes_save_connection(
    app: AppHandle,
    connection: ConnectionSpec,
) -> Result<ConnectionInfo> {
    blocking(app, move |state| state.save_connection(connection)).await
}

#[tauri::command]
pub async fn hermes_remove_connection(app: AppHandle, id: String) -> Result<()> {
    blocking(app, move |state| state.remove_connection(&id)).await
}

#[tauri::command]
pub fn hermes_approve_connection(
    state: State<HermesState>,
    id: String,
    fingerprint: String,
) -> Result<()> {
    state.approve_connection(&id, &fingerprint)
}

/// Пароль из диалога ядра (плагин его не видит): вход и сохранение в хранилище секретов.
#[tauri::command]
pub async fn hermes_sign_in(app: AppHandle, connection: String, password: String) -> Result<()> {
    blocking(app, move |state| state.sign_in(&connection, &password)).await
}

#[tauri::command]
pub async fn hermes_sign_out(app: AppHandle, connection: String) -> Result<()> {
    blocking(app, move |state| state.sign_out(&connection)).await
}

/// Хосты `~/.ssh/config` для подключения по SSH (читается при каждом вызове).
#[tauri::command]
pub async fn hermes_ssh_hosts() -> Result<Vec<nakama_ssh::ConfigHost>> {
    tauri::async_runtime::spawn_blocking(crate::ssh_hosts)
        .await
        .map_err(join_err)
}

/// Подключиться (или подключить окно к работающему соединению): сообщения в `events`
/// (`{kind: "status" | "event" | "request", …}`).
#[tauri::command]
pub async fn hermes_connect(
    app: AppHandle,
    plugin: String,
    connection: Option<String>,
    profile: Option<String>,
    events: Channel<Value>,
) -> Result<Status> {
    // Описание подключения и пароль из хранилища секретов (D-Bus): не в потоке команд.
    blocking(app, move |state| {
        let sink: conn::Sink = Box::new(move |message| events.send(message).is_ok());
        state.connect(
            &plugin,
            connection.as_deref().unwrap_or(LOCAL),
            profile,
            sink,
        )
    })
    .await
}

#[tauri::command]
pub fn hermes_status(
    state: State<HermesState>,
    plugin: String,
    connection: Option<String>,
    profile: Option<String>,
) -> Option<Status> {
    state.status(&plugin, connection.as_deref().unwrap_or(LOCAL), profile)
}

#[tauri::command]
pub async fn hermes_request(
    app: AppHandle,
    plugin: String,
    connection: Option<String>,
    profile: Option<String>,
    method: String,
    params: Option<Value>,
    timeout_ms: Option<u64>,
) -> Result<Value> {
    // Ожидание ответа не должно держать поток команд.
    blocking(app, move |state| {
        state.request(
            &plugin,
            connection.as_deref().unwrap_or(LOCAL),
            profile,
            &method,
            params.unwrap_or(Value::Null),
            timeout_ms,
        )
    })
    .await
}

#[tauri::command]
pub async fn hermes_respond(
    app: AppHandle,
    plugin: String,
    connection: Option<String>,
    profile: Option<String>,
    id: Value,
    body: Value,
) -> Result<()> {
    blocking(app, move |state| {
        state.respond(
            &plugin,
            connection.as_deref().unwrap_or(LOCAL),
            profile,
            id,
            body,
        )
    })
    .await
}

/// Файлы для вложения в системном диалоге; пусто: отмена. Выбранные ядро запоминает:
/// только их плагин может вложить по пути (`attach.rs`).
#[tauri::command]
pub async fn hermes_pick_files(
    app: AppHandle,
    plugin: String,
    title: Option<String>,
) -> Result<Vec<String>> {
    blocking(app, move |state| state.pick_files(&plugin, title)).await
}

/// Папка (проекта, новой сессии) в системном диалоге; `None`: отмена.
#[tauri::command]
pub async fn hermes_pick_folder(app: AppHandle, title: Option<String>) -> Result<Option<String>> {
    blocking(app, move |state| state.pick_folder(title)).await
}

/// Файлы, скопированные в буфер обмена: только обычные файлы, запоминаются как выбранные.
#[tauri::command]
pub async fn hermes_clipboard_files(app: AppHandle, plugin: String) -> Result<Vec<String>> {
    blocking(app, move |state| state.clipboard_files(&plugin)).await
}

/// Картинка из буфера обмена (снимок экрана): PNG в base64 для `image.attach_bytes`; нет: `None`.
/// WebKitGTK её странице не отдаёт, поэтому плагин просит ядро при вставке без данных.
#[tauri::command]
pub async fn hermes_clipboard_image(app: AppHandle) -> Result<Option<String>> {
    blocking(app, |state| state.clipboard_image()).await
}

/// Картинка вложения как `data:`-адрес (`HermesState::read_image`).
#[tauri::command]
pub async fn hermes_read_image(
    app: AppHandle,
    plugin: String,
    connection: Option<String>,
    profile: Option<String>,
    path: String,
) -> Result<String> {
    blocking(app, move |state| {
        state.read_image(
            &plugin,
            connection.as_deref().unwrap_or(LOCAL),
            profile.as_deref(),
            &path,
        )
    })
    .await
}

/// HTML-превью из ответа агента как текст (`HermesState::read_preview`).
#[tauri::command]
pub async fn hermes_read_preview(
    app: AppHandle,
    connection: Option<String>,
    profile: Option<String>,
    path: String,
) -> Result<String> {
    blocking(app, move |state| {
        state.read_preview(
            connection.as_deref().unwrap_or(LOCAL),
            profile.as_deref(),
            &path,
        )
    })
    .await
}

/// Путь из ответа агента как абсолютный (`HermesState::resolve_path`).
#[tauri::command]
pub async fn hermes_resolve_path(
    app: AppHandle,
    plugin: String,
    connection: Option<String>,
    profile: Option<String>,
    session: Option<String>,
    path: String,
) -> Result<String> {
    blocking(app, move |state| {
        state.resolve_path(
            &plugin,
            connection.as_deref().unwrap_or(LOCAL),
            profile,
            session.as_deref(),
            &path,
        )
    })
    .await
}

/// Текстовый файл из ответа агента для просмотра (`HermesState::read_text`).
#[tauri::command]
pub async fn hermes_read_text(
    app: AppHandle,
    plugin: String,
    connection: Option<String>,
    profile: Option<String>,
    session: Option<String>,
    path: String,
) -> Result<media::TextFile> {
    blocking(app, move |state| {
        state.read_text(
            &plugin,
            connection.as_deref().unwrap_or(LOCAL),
            profile,
            session.as_deref(),
            &path,
        )
    })
    .await
}

/// Папка на хосте удалённого подключения (`/api/fs/list`): только каталоги, по имени.
#[tauri::command]
pub async fn hermes_list_dirs(
    app: AppHandle,
    connection: String,
    profile: Option<String>,
    path: String,
) -> Result<Value> {
    blocking(app, move |state| {
        state.list_dirs(&connection, profile.as_deref(), &path)
    })
    .await
}

/// Рабочая папка по умолчанию на хосте удалённого подключения (`/api/fs/default-cwd`).
#[tauri::command]
pub async fn hermes_default_cwd(
    app: AppHandle,
    connection: String,
    profile: Option<String>,
) -> Result<Option<String>> {
    blocking(app, move |state| {
        state.default_cwd(&connection, profile.as_deref())
    })
    .await
}

/// Файл агента программой по умолчанию: только документ этого компьютера (`media.rs`).
#[tauri::command]
pub async fn hermes_open_file(app: AppHandle, path: String) -> Result<()> {
    blocking(app, move |state| state.open_file(&path)).await
}

/// Папка проекта в файловом менеджере: только существующий каталог (`media.rs`).
#[tauri::command]
pub async fn hermes_open_folder(app: AppHandle, path: String) -> Result<()> {
    blocking(app, move |state| state.open_folder(&path)).await
}

/// `all`: все соединения плагина (выключение плагина), иначе только профиль подключения.
#[tauri::command]
pub fn hermes_disconnect(
    state: State<HermesState>,
    plugin: String,
    connection: Option<String>,
    profile: Option<String>,
    all: Option<bool>,
) {
    let which = if all.unwrap_or(false) {
        None
    } else {
        Some((connection.unwrap_or_else(|| LOCAL.into()), profile))
    };
    state.disconnect(&plugin, which);
}
