//! Отрисовка страницы WebKitGTK: ускорение видеокартой (композитинг).
//!
//! Без композитинга WebKitGTK рисует весь текст одинаково, с ним текст в прокручиваемых
//! областях (отдельные GPU-слои) идёт без субпиксельного сглаживания и выглядит полужирным.
//! Зато без композитинга каждый кадр анимации перерисовывается процессором. Поэтому это
//! настройка приложения («Ускорение отрисовки видеокартой»), по умолчанию выключена.
//!
//! Выключать композитинг можно только до запуска WebKit, переменной
//! `WEBKIT_DISABLE_COMPOSITING_MODE`: политика `Never` в настройках уже созданного окна
//! оставляет асинхронную прокрутку WebKit, и колесо мыши перестаёт прокручивать страницу.
//! Поэтому значение хранится в `<app_data_dir>/rendering.json`, `main` читает его до старта,
//! а изменение действует после перезапуска.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use tauri::Manager;

/// `identifier` из `tauri.conf.json`: папка данных до запуска Tauri.
#[cfg(target_os = "linux")]
const IDENTIFIER: &str = "ru.disaipe.nakama";
const FILE: &str = "rendering.json";

#[derive(Serialize, Deserialize, Default)]
struct Settings {
    #[serde(default)]
    gpu: bool,
}

fn read(path: &Path) -> Settings {
    std::fs::read(path)
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or_default()
}

/// Папка данных так же, как у Tauri на Linux: `$XDG_DATA_HOME` или `~/.local/share`.
#[cfg(target_os = "linux")]
fn data_dir_before_start() -> Option<PathBuf> {
    let base = std::env::var_os("XDG_DATA_HOME")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".local/share")))?;
    Some(base.join(IDENTIFIER))
}

/// Для `main`, до запуска WebKit: без ускорения выключить композитинг. Значение переменной,
/// заданное пользователем, не перетирается.
pub fn prepare() {
    #[cfg(target_os = "linux")]
    {
        let gpu = data_dir_before_start().is_some_and(|d| read(&d.join(FILE)).gpu);
        if !gpu && std::env::var_os("WEBKIT_DISABLE_COMPOSITING_MODE").is_none() {
            // SAFETY: вызывается первым делом в main, до запуска любых потоков.
            unsafe { std::env::set_var("WEBKIT_DISABLE_COMPOSITING_MODE", "1") };
        }
    }
}

fn path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_data_dir()
        .map(|d| d.join(FILE))
        .map_err(|e| format!("app data dir: {e}"))
}

/// Сохранённое значение (действует с последнего запуска или после следующего).
#[tauri::command]
pub fn rendering_gpu(app: tauri::AppHandle) -> Result<bool, String> {
    Ok(read(&path(&app)?).gpu)
}

/// Включить или выключить ускорение со следующего запуска.
#[tauri::command]
pub fn rendering_set_gpu(app: tauri::AppHandle, enabled: bool) -> Result<(), String> {
    let path = path(&app)?;
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| format!("{}: {e}", dir.display()))?;
    }
    let json = serde_json::to_vec_pretty(&Settings { gpu: enabled }).map_err(|e| e.to_string())?;
    crate::files::write_atomic(&path, &json).map_err(|e| e.to_string())?;
    log::info!(
        "rendering: gpu compositing {} after restart",
        if enabled { "on" } else { "off" }
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn missing_or_broken_file_means_off() {
        let dir = std::env::temp_dir().join(format!("nakama-rendering-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join(FILE);
        assert!(!read(&file).gpu);
        std::fs::write(&file, b"not json").unwrap();
        assert!(!read(&file).gpu);
        std::fs::write(&file, br#"{"gpu":true}"#).unwrap();
        assert!(read(&file).gpu);
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
