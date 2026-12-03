//! nakama для Android (`docs/plans/mobile.md`): одна библиотека markdown в папке
//! данных приложения и её синхронизация с `nakama-server`.
//!
//! Файлы и синхронизация: общие крейты десктопа (`nakama-files`, `sync-client`) с
//! теми же командами Tauri. Своё здесь: папка библиотеки, корзина (`trash.rs`),
//! секреты (`secrets.rs`: Android Keystore) и синхронизация при возврате в приложение.

mod secrets;
#[cfg(target_os = "android")]
mod tls;
mod trash;

use std::path::Path;
use std::sync::Arc;

use nakama_files as files;
use sync_client::commands::SyncState;
use tauri::{AppHandle, Emitter, Manager as _, RunEvent};

/// Плагин, чьи команды и корень у библиотеки: тот же id, что у десктопа.
pub const PLUGIN: &str = "markdown-library";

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

/// Синхронизация: состояние в `<папка данных>/sync`, удалённое с других устройств:
/// в корзину приложения, смена состояния: событие `sync://status`.
fn sync_state(app: &AppHandle, data: &Path, trash: Arc<trash::Trash>) -> Result<SyncState, String> {
    let handle = app.clone();
    let manager = sync_client::Manager::new(
        &data.join("sync"),
        secrets::backend(app, data)?,
        Box::new(move |path| trash.put(path)),
        Box::new(move |status| {
            let _ = handle.emit("sync://status", status);
        }),
    )
    .map_err(|e| e.message)?;
    if let Err(e) = manager.start() {
        log::warn!("sync: {}", e.message);
    }
    let files = app.clone();
    Ok(SyncState::new(manager, move |plugin, root| {
        files.state::<files::FilesState>().has_root(plugin, root)
    }))
}

fn setup(app: &AppHandle) -> Result<(), String> {
    #[cfg(target_os = "android")]
    tls::init()?;
    let data = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("app data dir: {e}"))?;
    let library = data.join("library");
    std::fs::create_dir_all(&library).map_err(|e| format!("{}: {e}", library.display()))?;
    let trash = Arc::new(trash::Trash::new(data.join("trash")));
    trash.purge(trash::KEEP);

    app.manage(files::FilesState::load(app, platform(app, trash.clone()))?);
    files::add_root(app, PLUGIN, &library).map_err(|e| e.to_string())?;
    if let Err(e) = files::start_watcher(app) {
        log::warn!("files watcher disabled: {e}");
    }
    app.manage(sync_state(app, &data, trash)?);
    Ok(())
}

/// Вернулись в приложение: сеть могла пропасть, пока оно было в фоне, а события
/// сервера не приходили. Переподключить каналы событий и синхронизировать сразу,
/// не дожидаясь повтора.
fn resumed(app: &AppHandle) {
    let Some(sync) = app.try_state::<SyncState>() else {
        return;
    };
    if let Err(e) = sync.manager.resume() {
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
        .plugin(secrets::init())
        .setup(|app| Ok(setup(app.handle())?))
        .invoke_handler(tauri::generate_handler![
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
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app, event| {
            if let RunEvent::Resumed = event {
                resumed(app);
            }
        });
}
