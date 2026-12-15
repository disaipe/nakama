//! nakama для Android (`docs/plans/mobile.md`): одна библиотека markdown в папке
//! данных приложения и её синхронизация с `nakama-server`.
//!
//! Файлы и синхронизация: общие крейты десктопа (`nakama-files`, `sync-client`) с
//! теми же командами Tauri. Своё здесь: папка библиотеки, корзина (`trash.rs`),
//! секреты (`secrets.rs`: Android Keystore), синхронизация при возврате в приложение
//! и в фоне (`background.rs`, `android.rs`: WorkManager).

#[cfg(target_os = "android")]
mod android;
mod background;
mod downloads;
mod secrets;
mod trash;

use std::path::Path;
use std::sync::{Arc, Mutex, OnceLock};

use sync_client::State;

use nakama_files as files;
use sync_client::commands::SyncState;
use tauri::{AppHandle, Emitter, Manager as _, RunEvent};

/// Плагин, чьи команды и корень у библиотеки: тот же id, что у десктопа.
pub const PLUGIN: &str = "markdown-library";
/// Канал компаньона раздела «Агенты»: тот же владелец, что у плагина agents на ПК.
pub const COMPANION: &str = "agents";

/// Корзина, синхронизация изменённой библиотеки; буфера обмена с файлами нет.
fn platform(app: &AppHandle, trash: Arc<trash::Trash>) -> files::Platform {
    let handle = app.clone();
    files::Platform {
        trash: Box::new(move |path: &Path| trash.put(path)),
        clipboard_files: Box::new(Vec::new),
        clipboard_png: Box::new(|| None),
        on_change: Box::new(move |plugin, root| {
            if let Some(sync) = handle.try_state::<SyncState>() {
                sync.manager.local_changed(plugin, root);
            }
        }),
    }
}

/// Окно приложения: ему уходят события `sync://status` (в фоне без окна их некому слушать).
static APP: OnceLock<AppHandle> = OnceLock::new();
/// Один `Manager` на процесс: фоновая синхронизация и окно могут работать в одном
/// процессе, а два менеджера над одной базой синхронизировали бы одно и то же разом.
static SYNC: Mutex<Option<Arc<sync_client::Manager>>> = Mutex::new(None);

/// Синхронизация: состояние в `<папка данных>/sync`, удалённое с других устройств:
/// в корзину приложения, смена состояния: событие `sync://status`.
fn shared_manager(data: &Path) -> Result<Arc<sync_client::Manager>, String> {
    let mut slot = SYNC.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(m) = slot.as_ref() {
        return Ok(m.clone());
    }
    let trash = Arc::new(trash::Trash::new(data.join("trash")));
    let manager = sync_client::Manager::new(
        &data.join("sync"),
        secrets::backend(data),
        Box::new(move |path| trash.put(path)),
        Box::new(|status| {
            if let Some(app) = APP.get() {
                let _ = app.emit("sync://status", status);
            }
        }),
    )
    .map_err(|e| e.message)?;
    *slot = Some(manager.clone());
    Ok(manager)
}

/// Фоновый проход (WorkManager, `android.rs`): все привязки библиотеки и канал агентов
/// (связь с ПК, `docs/plans/agent-companion.md`), кроме поставленных на паузу, по одному
/// разу. Окно, если оно есть в этом процессе, видит смену состояния.
pub fn background_sync(data: &Path) -> bool {
    let manager = match shared_manager(data) {
        Ok(m) => m,
        Err(e) => {
            log::warn!("background sync: {e}");
            return false;
        }
    };
    let mut statuses = match manager.statuses(PLUGIN) {
        Ok(s) => s,
        Err(e) => {
            log::warn!("background sync: {}", e.message);
            return false;
        }
    };
    match manager.companion_status(COMPANION) {
        Ok(Some(s)) => statuses.push(s),
        Ok(None) => {}
        Err(e) => log::warn!("background sync: {}", e.message),
    }
    let mut ok = true;
    for s in statuses.iter().filter(|s| s.state != State::Paused) {
        if let Err(e) = manager.sync_now(&s.binding) {
            log::info!("background sync {}: {}", s.vault_name, e.message);
            ok = false;
        }
    }
    ok
}

fn sync_state(app: &AppHandle, data: &Path) -> Result<SyncState, String> {
    let _ = APP.set(app.clone());
    let manager = shared_manager(data)?;
    if let Err(e) = manager.start() {
        log::warn!("sync: {}", e.message);
    }
    let files = app.clone();
    Ok(SyncState::new(manager, move |plugin, root| {
        files.state::<files::FilesState>().has_root(plugin, root)
    }))
}

fn setup(app: &AppHandle) -> Result<(), String> {
    // Настройки разделов (JSON в `settings/`, как у десктопа; без наблюдателя).
    files::settings::setup(app, false)?;
    let data = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("app data dir: {e}"))?;
    let library = data.join("library");
    std::fs::create_dir_all(&library).map_err(|e| format!("{}: {e}", library.display()))?;
    let trash = Arc::new(trash::Trash::new(data.join("trash")));
    trash.purge(trash::KEEP);

    app.manage(files::FilesState::load(app, platform(app, trash))?);
    files::add_root(app, PLUGIN, &library).map_err(|e| e.to_string())?;
    if let Err(e) = files::start_watcher(app) {
        log::warn!("files watcher disabled: {e}");
    }
    app.manage(sync_state(app, &data)?);
    Ok(())
}

/// Вернулись в приложение: сеть могла пропасть, пока оно было в фоне, а события
/// сервера не приходили. Переподключить каналы событий и синхронизировать сразу,
/// не дожидаясь повтора.
/// Окну сообщается событием `app://resumed`: оно открывает живой канал заново (его
/// соединение могло умереть так же молча).
fn resumed(app: &AppHandle) {
    log::info!("app resumed: reconnect sync streams");
    if let Some(sync) = app.try_state::<SyncState>()
        && let Err(e) = sync.manager.resume()
    {
        log::warn!("sync on resume: {}", e.message);
    }
    let _ = app.emit("app://resumed", ());
}

/// То же по `visibilitychange` окна: на части прошивок `RunEvent::Resumed` после сна
/// экрана не приходит, а страница своё «снова видно» получает.
#[tauri::command]
fn app_resume(app: AppHandle) {
    log::info!("window visible: reconnect sync streams");
    if let Some(sync) = app.try_state::<SyncState>()
        && let Err(e) = sync.manager.resume()
    {
        log::warn!("sync on resume: {}", e.message);
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        // Info и выше: подробности JNI, наблюдателя файлов и HTTP-клиента забивают
        // буфер журнала Android (256 КБ) за минуты, и ошибки из него пропадают.
        .plugin(
            tauri_plugin_log::Builder::new()
                .level(log::LevelFilter::Info)
                .build(),
        )
        .plugin(background::init())
        .plugin(downloads::init())
        .setup(|app| Ok(setup(app.handle())?))
        .invoke_handler(tauri::generate_handler![
            app_resume,
            files::settings::settings_load,
            files::settings::settings_write,
            files::settings::settings_flush,
            files::files_roots,
            files::files_tree,
            files::files_read_text,
            files::files_containing,
            files::files_read_bytes,
            files::files_write_text,
            files::files_create_file,
            files::files_create_dir,
            files::files_create_binary,
            files::files_rename,
            files::files_trash,
            files::files_move,
            files::files_copy,
            background::background_get,
            background::background_set,
            downloads::media_save,
            sync_client::commands::sync_device_name,
            sync_client::commands::sync_accounts,
            sync_client::commands::sync_connect,
            sync_client::commands::sync_disconnect,
            sync_client::commands::sync_remote_vaults,
            sync_client::commands::sync_devices,
            sync_client::commands::sync_invite,
            sync_client::commands::sync_revoke,
            sync_client::commands::sync_rename_device,
            sync_client::commands::sync_bind,
            sync_client::commands::sync_unbind,
            sync_client::commands::sync_status,
            sync_client::commands::sync_now,
            sync_client::commands::sync_pause,
            sync_client::commands::sync_vault_settings,
            sync_client::commands::sync_conflicts,
            sync_client::commands::sync_conflict_content,
            sync_client::commands::sync_resolve,
            sync_client::commands::sync_history,
            sync_client::commands::sync_version_content,
            sync_client::commands::companion_status,
            sync_client::commands::companion_enable,
            sync_client::commands::companion_disable,
            sync_client::commands::companion_read,
            sync_client::commands::companion_write,
            sync_client::commands::companion_remove,
            sync_client::commands::companion_list,
            sync_client::commands::companion_sync,
            sync_client::commands::companion_live_supported,
            sync_client::commands::companion_live_send,
            sync_client::commands::companion_live_listen,
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app, event| {
            if let RunEvent::Resumed = event {
                resumed(app);
            }
            if let RunEvent::Exit = event {
                files::settings::shutdown(app);
            }
        });
}
