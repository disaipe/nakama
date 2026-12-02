//! Файлы плагинов: общий крейт `nakama-files` (корни, дерево, чтение и запись,
//! наблюдение) плюс то, что есть только на десктопе: выбор папки в системном
//! диалоге, «показать в папке» и «открыть программой по умолчанию».

use std::path::Path;

use tauri::{AppHandle, Manager as _};
use tauri_plugin_dialog::DialogExt;

pub use nakama_files::*;

/// Корзина рабочего стола, буфер обмена, синхронизация изменённых корней.
pub fn platform(app: &AppHandle) -> Platform {
    let handle = app.clone();
    Platform {
        trash: Box::new(|path: &Path| trash::delete(path).map_err(std::io::Error::other)),
        clipboard_files: Box::new(crate::clipboard::file_list),
        clipboard_png: Box::new(crate::clipboard::image_png),
        on_change: Box::new(move |plugin, root| {
            if let Some(sync) = handle.try_state::<crate::sync::commands::SyncState>() {
                sync.manager.local_changed(plugin, root);
            }
        }),
    }
}

/// Системный диалог выбора папки; выбранная папка становится корнем плагина.
/// `None`: пользователь закрыл диалог.
#[tauri::command]
pub async fn files_add_root(
    app: AppHandle,
    plugin: String,
    title: Option<String>,
) -> Result<Option<RootInfo>> {
    let mut dialog = app.dialog().file();
    if let Some(title) = title {
        dialog = dialog.set_title(title);
    }
    // Команда async: выполняется не в главном потоке, блокирующий диалог здесь допустим.
    let Some(picked) = dialog.blocking_pick_folder() else {
        return Ok(None);
    };
    let path = picked
        .into_path()
        .map_err(|e| FileError::new(ErrorCode::Io, format!("picked folder: {e}")))?;
    add_root(&app, &plugin, &path).map(Some)
}

/// Показать в файловом менеджере: файл выделенным в его папке; `""`: сам корень.
#[tauri::command]
pub fn files_reveal(app: AppHandle, plugin: String, root: String, path: String) -> Result<()> {
    use tauri_plugin_opener::OpenerExt;
    let state = app.state::<FilesState>();
    let root = state.root_of(&plugin, &root)?;
    let target = if path.is_empty() {
        root
    } else {
        resolve_inside(&root, &path)?
    };
    app.opener()
        .reveal_item_in_dir(&target)
        .map_err(|e| FileError::new(ErrorCode::Io, e.to_string()))
}

/// Открыть файл программой по умолчанию. Исполняемые файлы и папки: `denied`.
#[tauri::command]
pub async fn files_open_external(
    app: AppHandle,
    plugin: String,
    root: String,
    path: String,
) -> Result<()> {
    use tauri_plugin_opener::OpenerExt;
    let target = {
        let state = app.state::<FilesState>();
        let root = state.root_of(&plugin, &root)?;
        resolve_inside(&root, &path)?
    };
    tauri::async_runtime::spawn_blocking(move || {
        if launchable(&target).map_err(|e| FileError::io(&target, e))? {
            return Err(FileError::new(
                ErrorCode::Denied,
                format!("not an openable document: {path}"),
            ));
        }
        app.opener()
            .open_path(target.to_string_lossy(), None::<&str>)
            .map_err(|e| FileError::new(ErrorCode::Io, e.to_string()))
    })
    .await
    .map_err(|e| FileError::new(ErrorCode::Io, e.to_string()))?
}
