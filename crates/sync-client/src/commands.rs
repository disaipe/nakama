//! Команды Tauri синхронизации (возможность `tauri`), общие для десктопа и телефона.
//! Сеть и диск в `spawn_blocking`: клиент блокирующий. Корень принимается, только
//! если приложение подтвердило, что он выбран для этого плагина (`SyncState::new`).

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use serde::{Deserialize, Serialize};
use sync_proto::api::{Device, HistoryEntry, Invite, UpdateVault, Vault};
use tauri::{AppHandle, Emitter as _, Manager as _, State};

use crate::engine::Choice;
use crate::live::{LiveHandle, LiveIn};
use crate::store::{Account, Conflict};
use crate::{BindRequest, BindTarget, Error, ErrorCode, Manager, Result, Status};

/// Проверка корня: `(plugin, root)` выбран пользователем (на десктопе: `files.rs`).
type RootCheck = dyn Fn(&str, &str) -> bool + Send + Sync;

pub struct SyncState {
    pub manager: Arc<Manager>,
    has_root: Box<RootCheck>,
    /// Слушатели живого канала по плагину-владельцу канала.
    live: Mutex<HashMap<String, LiveHandle>>,
}

impl SyncState {
    pub fn new(
        manager: Arc<Manager>,
        has_root: impl Fn(&str, &str) -> bool + Send + Sync + 'static,
    ) -> Self {
        Self {
            manager,
            has_root: Box::new(has_root),
            live: Mutex::new(HashMap::new()),
        }
    }

    fn live_slots(&self) -> std::sync::MutexGuard<'_, HashMap<String, LiveHandle>> {
        self.live.lock().unwrap_or_else(|e| e.into_inner())
    }
}

async fn blocking<T: Send + 'static>(f: impl FnOnce() -> Result<T> + Send + 'static) -> Result<T> {
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(|e| Error::new(ErrorCode::Io, e.to_string()))?
}

fn manager(app: &AppHandle) -> Arc<Manager> {
    app.state::<SyncState>().manager.clone()
}

fn check_root(app: &AppHandle, plugin: &str, root: &str) -> Result<()> {
    if (app.state::<SyncState>().has_root)(plugin, root) {
        Ok(())
    } else {
        Err(Error::new(
            ErrorCode::Denied,
            format!("папка не в библиотеке: {root}"),
        ))
    }
}

/// Привязка корня плагина (корень проверен).
fn binding(app: &AppHandle, plugin: &str, root: &str) -> Result<String> {
    check_root(app, plugin, root)?;
    Ok(manager(app).binding_of(plugin, root)?.id)
}

/// Имя компьютера: подпись устройства по умолчанию.
#[tauri::command]
pub fn sync_device_name() -> String {
    // У Android в hostname всегда `localhost`.
    if cfg!(target_os = "android") {
        return "Android".into();
    }
    ["/etc/hostname", "/proc/sys/kernel/hostname"]
        .iter()
        .find_map(|f| std::fs::read_to_string(f).ok())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "nakama".into())
}

#[tauri::command]
pub fn sync_accounts(state: State<SyncState>) -> Result<Vec<Account>> {
    state.manager.accounts()
}

#[tauri::command]
pub async fn sync_connect(
    app: AppHandle,
    url: String,
    code: String,
    device_name: String,
) -> Result<Account> {
    let m = manager(&app);
    blocking(move || m.connect(&url, &code, &device_name)).await
}

#[tauri::command]
pub async fn sync_disconnect(app: AppHandle, account: String) -> Result<()> {
    let m = manager(&app);
    blocking(move || m.disconnect(&account)).await
}

#[tauri::command]
pub async fn sync_remote_vaults(app: AppHandle, account: String) -> Result<Vec<Vault>> {
    let m = manager(&app);
    blocking(move || m.remote_vaults(&account)).await
}

#[tauri::command]
pub async fn sync_devices(app: AppHandle, account: String) -> Result<Vec<Device>> {
    let m = manager(&app);
    blocking(move || m.devices(&account)).await
}

#[tauri::command]
pub async fn sync_invite(app: AppHandle, account: String) -> Result<Invite> {
    let m = manager(&app);
    blocking(move || m.invite(&account)).await
}

#[tauri::command]
pub async fn sync_revoke(app: AppHandle, account: String, device: String) -> Result<()> {
    let m = manager(&app);
    blocking(move || m.revoke(&account, &device)).await
}

#[tauri::command]
pub async fn sync_rename_device(
    app: AppHandle,
    account: String,
    device: String,
    name: String,
) -> Result<()> {
    let m = manager(&app);
    blocking(move || m.rename_device(&account, &device, &name)).await
}

/// Куда привязать: `vault`: существующее хранилище, иначе новое `name`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BindArgs {
    plugin: String,
    root: String,
    account: String,
    #[serde(default)]
    vault: Option<String>,
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    encrypted: bool,
    #[serde(default)]
    passphrase: Option<String>,
}

#[tauri::command]
pub async fn sync_bind(app: AppHandle, args: BindArgs) -> Result<Status> {
    check_root(&app, &args.plugin, &args.root)?;
    let target = match (args.vault, args.name) {
        (Some(id), _) => BindTarget::Existing(id),
        (None, Some(name)) => BindTarget::New {
            name,
            encrypted: args.encrypted,
        },
        (None, None) => return Err(Error::new(ErrorCode::Invalid, "не выбрано хранилище")),
    };
    let m = manager(&app);
    let req = BindRequest {
        plugin: args.plugin,
        root: args.root,
        account: args.account,
        target,
        passphrase: args.passphrase,
    };
    blocking(move || m.bind(req)).await
}

#[tauri::command]
pub async fn sync_unbind(app: AppHandle, plugin: String, root: String) -> Result<()> {
    let id = binding(&app, &plugin, &root)?;
    let m = manager(&app);
    blocking(move || m.unbind(&id)).await
}

#[tauri::command]
pub fn sync_status(state: State<SyncState>, plugin: String) -> Result<Vec<Status>> {
    state.manager.statuses(&plugin)
}

#[tauri::command]
pub fn sync_now(app: AppHandle, plugin: String, root: String) -> Result<()> {
    let id = binding(&app, &plugin, &root)?;
    manager(&app).trigger(&id);
    Ok(())
}

#[tauri::command]
pub fn sync_pause(app: AppHandle, plugin: String, root: String, paused: bool) -> Result<()> {
    let id = binding(&app, &plugin, &root)?;
    manager(&app).set_paused(&id, paused)
}

#[tauri::command]
pub async fn sync_vault_settings(
    app: AppHandle,
    plugin: String,
    root: String,
    patch: UpdateVault,
) -> Result<Vault> {
    let id = binding(&app, &plugin, &root)?;
    let m = manager(&app);
    blocking(move || m.update_vault(&id, &patch)).await
}

#[tauri::command]
pub fn sync_conflicts(app: AppHandle, plugin: String, root: String) -> Result<Vec<Conflict>> {
    let id = binding(&app, &plugin, &root)?;
    manager(&app).conflicts(&id)
}

#[tauri::command]
pub async fn sync_conflict_content(
    app: AppHandle,
    plugin: String,
    root: String,
    path: String,
) -> Result<tauri::ipc::Response> {
    let id = binding(&app, &plugin, &root)?;
    let m = manager(&app);
    let bytes = blocking(move || m.with_engine(&id, |e| e.conflict_content(&path))).await?;
    Ok(tauri::ipc::Response::new(bytes))
}

#[derive(Deserialize, Clone, Copy)]
#[serde(rename_all = "snake_case")]
pub enum ChoiceArg {
    Local,
    Remote,
}

#[tauri::command]
pub async fn sync_resolve(
    app: AppHandle,
    plugin: String,
    root: String,
    path: String,
    choice: ChoiceArg,
) -> Result<()> {
    let id = binding(&app, &plugin, &root)?;
    let m = manager(&app);
    let choice = match choice {
        ChoiceArg::Local => Choice::Local,
        ChoiceArg::Remote => Choice::Remote,
    };
    blocking(move || m.resolve(&id, &path, choice)).await
}

#[tauri::command]
pub async fn sync_history(
    app: AppHandle,
    plugin: String,
    root: String,
    path: String,
) -> Result<Vec<HistoryEntry>> {
    let id = binding(&app, &plugin, &root)?;
    let m = manager(&app);
    blocking(move || m.with_engine(&id, |e| e.history(&path))).await
}

#[tauri::command]
pub async fn sync_version_content(
    app: AppHandle,
    plugin: String,
    root: String,
    blob: String,
) -> Result<tauri::ipc::Response> {
    let id = binding(&app, &plugin, &root)?;
    let m = manager(&app);
    let bytes = blocking(move || {
        let b = m.binding_of(&plugin, &root)?;
        let limit = m
            .remote_vaults(&b.account)?
            .into_iter()
            .find(|v| v.id == b.vault)
            .map_or(u64::MAX / 2, |v| v.settings.max_file_size);
        m.with_engine(&id, |e| e.version_content(&blob, limit))
    })
    .await?;
    Ok(tauri::ipc::Response::new(bytes))
}

// ---- Канал компаньона (`companion`): папка плагина, которую выбирает ядро ----

#[tauri::command]
pub fn companion_status(state: State<SyncState>, plugin: String) -> Result<Option<Status>> {
    state.manager.companion_status(&plugin)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompanionEnableArgs {
    account: String,
    #[serde(default)]
    vault: Option<String>,
    #[serde(default)]
    name: Option<String>,
    passphrase: String,
    /// Хост протокола 2: синхронизировать только свою папку `hosts/<id>/`.
    #[serde(default)]
    host: bool,
}

#[tauri::command]
pub async fn companion_enable(
    app: AppHandle,
    plugin: String,
    args: CompanionEnableArgs,
) -> Result<Status> {
    let m = manager(&app);
    let req = crate::companion::Enable {
        account: args.account,
        vault: args.vault,
        name: args.name,
        passphrase: args.passphrase,
        host: args.host,
    };
    blocking(move || m.companion_enable(&plugin, req)).await
}

#[tauri::command]
pub async fn companion_disable(app: AppHandle, plugin: String) -> Result<()> {
    app.state::<SyncState>().live_slots().remove(&plugin);
    let m = manager(&app);
    blocking(move || m.companion_disable(&plugin)).await
}

// ---- Живой канал компаньона (`live.rs`): поток текущего хода мимо файлов ----

/// Событие `companion://live`: событие живого канала плагина `plugin` (без пульса).
#[derive(Serialize, Clone)]
pub struct LivePayload {
    plugin: String,
    event: LiveIn,
}

#[tauri::command]
pub async fn companion_live_supported(app: AppHandle, plugin: String) -> Result<bool> {
    let m = manager(&app);
    blocking(move || m.companion_live_supported(&plugin)).await
}

/// Отправить текст другим устройствам канала; ответ: сколько потоков его получат.
#[tauri::command]
pub async fn companion_live_send(app: AppHandle, plugin: String, text: String) -> Result<u32> {
    let m = manager(&app);
    blocking(move || m.companion_live_send(&plugin, &text)).await
}

/// Слушать живой канал (`on`) или перестать. Повторное включение начинает поток заново
/// (прежний, например остановленный ошибкой, заменяется).
#[tauri::command]
pub fn companion_live_listen(app: AppHandle, plugin: String, on: bool) -> Result<()> {
    let state = app.state::<SyncState>();
    let mut slots = state.live_slots();
    slots.remove(&plugin);
    if on {
        let emitter = app.clone();
        let owner = plugin.clone();
        let handle = state.manager.companion_live_listen(&plugin, move |event| {
            if matches!(event, LiveIn::Ping) {
                return;
            }
            let _ = emitter.emit(
                "companion://live",
                LivePayload {
                    plugin: owner.clone(),
                    event,
                },
            );
        });
        slots.insert(plugin, handle);
    }
    Ok(())
}

/// Текст файла канала (UTF-8); нет файла: `None`.
#[tauri::command]
pub async fn companion_read(
    app: AppHandle,
    plugin: String,
    path: String,
) -> Result<Option<String>> {
    let m = manager(&app);
    blocking(move || {
        m.companion_read(&plugin, &path)?
            .map(|b| {
                String::from_utf8(b)
                    .map_err(|_| Error::new(ErrorCode::Invalid, format!("не UTF-8: {path}")))
            })
            .transpose()
    })
    .await
}

#[tauri::command]
pub async fn companion_write(
    app: AppHandle,
    plugin: String,
    path: String,
    text: String,
) -> Result<bool> {
    let m = manager(&app);
    blocking(move || m.companion_write(&plugin, &path, text.as_bytes())).await
}

#[tauri::command]
pub async fn companion_remove(app: AppHandle, plugin: String, path: String) -> Result<bool> {
    let m = manager(&app);
    blocking(move || m.companion_remove(&plugin, &path)).await
}

#[tauri::command]
pub async fn companion_list(app: AppHandle, plugin: String, dir: String) -> Result<Vec<String>> {
    let m = manager(&app);
    blocking(move || m.companion_list(&plugin, &dir)).await
}

#[tauri::command]
pub fn companion_sync(state: State<SyncState>, plugin: String) -> Result<()> {
    state.manager.companion_sync(&plugin)
}
