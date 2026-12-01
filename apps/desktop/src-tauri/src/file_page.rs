//! Страница «Файл» ядра: просмотр и правка любого файла этого компьютера по абсолютному пути.
//!
//! В отличие от `files.rs` (корни, выбранные пользователем для плагина), страница открывает любой
//! файл: её открывает пользователь (вкладка, ссылка в ответе агента), а правит он сам в окне
//! ядра; плагин содержимое не получает, он только открывает вкладку. Решение пользователя:
//! правка без вопросов о доступе.
//!
//! Запись как в `files.rs`: только существующий файл, атомарно, права сохраняются, с проверкой
//! версии (файл не менялся на диске после чтения, иначе `conflict`). Байты, которые страница не
//! правила (BOM, переводы строк), сохраняет фронтенд: текст приходит и уходит как есть.

use std::fs;
use std::path::{Path, PathBuf};

use serde::Serialize;
use tauri::AppHandle;

use crate::files::{ErrorCode, FileError, WriteResult, file_version, launchable, write_checked};

type Result<T> = std::result::Result<T, FileError>;

/// Больше не открываем текстом (редактор и подсветка такой файл не потянут).
const MAX_TEXT_BYTES: u64 = 16 * 1024 * 1024;
/// Картинки и прочее двоичное для просмотра.
const MAX_BYTES: u64 = 64 * 1024 * 1024;

/// Путь от фронтенда только абсолютный и без `..` (символические ссылки разрешаются как есть).
fn absolute(path: &str) -> Result<PathBuf> {
    let p = Path::new(path);
    if !p.is_absolute()
        || p.components()
            .any(|c| matches!(c, std::path::Component::ParentDir))
    {
        return Err(FileError::new(
            ErrorCode::Denied,
            format!("not an absolute path: {path}"),
        ));
    }
    Ok(p.to_path_buf())
}

fn regular_file(path: &Path, limit: u64) -> Result<()> {
    let meta = fs::metadata(path).map_err(|e| FileError::io(path, e))?;
    if !meta.is_file() {
        return Err(FileError::new(
            ErrorCode::Denied,
            format!("not a file: {}", path.display()),
        ));
    }
    if meta.len() > limit {
        return Err(FileError::new(
            ErrorCode::TooLarge,
            format!("{}: {} bytes", path.display(), meta.len()),
        ));
    }
    Ok(())
}

#[derive(Serialize, Debug)]
pub struct PageText {
    content: String,
    version: String,
}

/// Текст файла как есть (BOM и переводы строк не меняются). Не UTF-8 или с нулевыми байтами: `binary`.
fn read_text(path: &Path) -> Result<PageText> {
    regular_file(path, MAX_TEXT_BYTES)?;
    let version = file_version(path).map_err(|e| FileError::io(path, e))?;
    let bytes = fs::read(path).map_err(|e| FileError::io(path, e))?;
    if bytes.contains(&0) {
        return Err(FileError::new(
            ErrorCode::Binary,
            path.display().to_string(),
        ));
    }
    let content = String::from_utf8(bytes)
        .map_err(|_| FileError::new(ErrorCode::Binary, path.display().to_string()))?;
    Ok(PageText { content, version })
}

#[tauri::command]
pub async fn file_page_read_text(path: String) -> Result<PageText> {
    let file = absolute(&path)?;
    tauri::async_runtime::spawn_blocking(move || read_text(&file))
        .await
        .map_err(|e| FileError::new(ErrorCode::Io, e.to_string()))?
}

/// Байты файла как есть (картинка для просмотра).
#[tauri::command]
pub async fn file_page_read_bytes(path: String) -> Result<tauri::ipc::Response> {
    let file = absolute(&path)?;
    let bytes = tauri::async_runtime::spawn_blocking(move || {
        regular_file(&file, MAX_BYTES)?;
        fs::read(&file).map_err(|e| FileError::io(&file, e))
    })
    .await
    .map_err(|e| FileError::new(ErrorCode::Io, e.to_string()))??;
    Ok(tauri::ipc::Response::new(bytes))
}

/// Версия файла (время изменения и размер): страница сверяет её, чтобы заметить правку снаружи.
#[tauri::command]
pub fn file_page_version(path: String) -> Result<String> {
    let file = absolute(&path)?;
    file_version(&file).map_err(|e| FileError::io(&file, e))
}

/// Перезаписать существующий файл (с `expected_version` только если он не менялся на диске).
#[tauri::command]
pub async fn file_page_write_text(
    path: String,
    content: String,
    expected_version: Option<String>,
) -> Result<WriteResult> {
    let file = absolute(&path)?;
    tauri::async_runtime::spawn_blocking(move || {
        regular_file(&file, u64::MAX)?;
        write_checked(&file, &content, expected_version.as_deref())
    })
    .await
    .map_err(|e| FileError::new(ErrorCode::Io, e.to_string()))?
}

/// Открыть программой по умолчанию. Исполняемые файлы и папки: `denied`.
#[tauri::command]
pub async fn file_page_open_external(app: AppHandle, path: String) -> Result<()> {
    use tauri_plugin_opener::OpenerExt;
    let file = absolute(&path)?;
    tauri::async_runtime::spawn_blocking(move || {
        if launchable(&file).map_err(|e| FileError::io(&file, e))? {
            return Err(FileError::new(
                ErrorCode::Denied,
                format!("not an openable document: {path}"),
            ));
        }
        app.opener()
            .open_path(file.to_string_lossy(), None::<&str>)
            .map_err(|e| FileError::new(ErrorCode::Io, e.to_string()))
    })
    .await
    .map_err(|e| FileError::new(ErrorCode::Io, e.to_string()))?
}

/// Показать файл в файловом менеджере.
#[tauri::command]
pub fn file_page_reveal(app: AppHandle, path: String) -> Result<()> {
    use tauri_plugin_opener::OpenerExt;
    let file = absolute(&path)?;
    app.opener()
        .reveal_item_in_dir(&file)
        .map_err(|e| FileError::new(ErrorCode::Io, e.to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_absolute_paths() {
        assert!(absolute("/tmp/a.md").is_ok());
        for bad in ["a.md", "./a.md", "/tmp/../etc/passwd", ""] {
            assert_eq!(absolute(bad).unwrap_err().code, ErrorCode::Denied, "{bad}");
        }
    }

    #[test]
    fn text_as_is_binary_rejected() {
        let d = tempfile::tempdir().unwrap();
        let text = d.path().join("crlf.txt");
        fs::write(&text, "\u{feff}a\r\nб\r\n").unwrap();
        assert_eq!(read_text(&text).unwrap().content, "\u{feff}a\r\nб\r\n");
        let bin = d.path().join("x.bin");
        fs::write(&bin, [0x89, b'P', b'N', b'G', 0, 1]).unwrap();
        assert_eq!(read_text(&bin).unwrap_err().code, ErrorCode::Binary);
        let latin = d.path().join("latin1.txt");
        fs::write(&latin, [b'c', 0xe9]).unwrap();
        assert_eq!(read_text(&latin).unwrap_err().code, ErrorCode::Binary);
        assert_eq!(read_text(d.path()).unwrap_err().code, ErrorCode::Denied);
    }

    #[test]
    fn write_keeps_bytes_and_checks_version() {
        let d = tempfile::tempdir().unwrap();
        let f = d.path().join("a.md");
        fs::write(&f, "old").unwrap();
        let v = file_version(&f).unwrap();
        write_checked(&f, "new\r\n", Some(&v)).unwrap();
        assert_eq!(fs::read(&f).unwrap(), b"new\r\n");
        assert_eq!(
            write_checked(&f, "again", Some(&v)).unwrap_err().code,
            ErrorCode::Conflict
        );
    }
}
