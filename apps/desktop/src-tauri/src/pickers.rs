//! Возможности окна для агентов (ACP и Hermes): системные диалоги выбора, буфер обмена,
//! программа по умолчанию. Крейты `nakama-acp` и `nakama-hermes` без Tauri получают их
//! колбэками (`Platform`); у хоста без окна их нет.

use std::path::{Path, PathBuf};

use tauri::AppHandle;
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_opener::OpenerExt;

/// Папка в системном диалоге; `None`: отмена. Блокирует: не из главного потока.
fn pick_folder(app: &AppHandle, title: Option<String>) -> Option<PathBuf> {
    let mut dialog = app.dialog().file();
    if let Some(title) = title {
        dialog = dialog.set_title(title);
    }
    dialog
        .blocking_pick_folder()
        .and_then(|p| p.into_path().ok())
}

/// Файлы в системном диалоге; пусто: отмена. Блокирует: не из главного потока.
fn pick_files(app: &AppHandle, title: Option<String>) -> Vec<PathBuf> {
    let mut dialog = app.dialog().file();
    if let Some(title) = title {
        dialog = dialog.set_title(title);
    }
    dialog
        .blocking_pick_files()
        .unwrap_or_default()
        .into_iter()
        .filter_map(|p| p.into_path().ok())
        .collect()
}

/// Файл или папка программой по умолчанию.
fn open_path(app: &AppHandle, path: &Path) -> Result<(), String> {
    app.opener()
        .open_path(path.to_string_lossy(), None::<&str>)
        .map_err(|e| e.to_string())
}

pub fn acp(app: &AppHandle) -> nakama_acp::Platform {
    let (a, b, c) = (app.clone(), app.clone(), app.clone());
    nakama_acp::Platform {
        pick_folder: Box::new(move |title| pick_folder(&a, title)),
        pick_files: Box::new(move |title| pick_files(&b, title)),
        clipboard_files: Box::new(crate::clipboard::file_list),
        clipboard_png: Box::new(crate::clipboard::image_png),
        open_path: Box::new(move |path| open_path(&c, path)),
    }
}

pub fn hermes(app: &AppHandle) -> nakama_hermes::Platform {
    let (a, b, c) = (app.clone(), app.clone(), app.clone());
    nakama_hermes::Platform {
        pick_folder: Box::new(move |title| pick_folder(&a, title)),
        pick_files: Box::new(move |title| pick_files(&b, title)),
        clipboard_files: Box::new(crate::clipboard::file_list),
        clipboard_png: Box::new(crate::clipboard::image_png),
        open_path: Box::new(move |path| open_path(&c, path)),
    }
}
