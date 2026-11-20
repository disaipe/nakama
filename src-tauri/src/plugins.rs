//! Плагины интерфейса: поиск на диске, чтение их файлов, наблюдение за изменениями.
//!
//! Плагин — папка `<app_data_dir>/plugins/<id>/` с файлами `manifest.json`,
//! `main.js` и необязательным `main.css`. Rust только читает эти файлы и сообщает
//! об изменениях; разбор и проверку манифеста делает TypeScript-ядро.
//!
//! Правило для новых команд: плагины выполняются в том же окне, что и приложение,
//! и могут вызвать любую команду. Поэтому опасные операции (произвольные файлы,
//! shell, сеть) отдельными командами не открываем — только узкие обёртки под
//! конкретную задачу, доступные плагинам через `ctx` в ядре. Пример — `files.rs`:
//! файлы только внутри папок, выбранных пользователем в системном диалоге.

use std::collections::BTreeSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;

use notify_debouncer_full::{
    DebounceEventResult, new_debouncer,
    notify::{EventKind, RecursiveMode},
};
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, Runtime};

/// Событие для фронтенда: список id плагинов, файлы которых изменились.
pub const CHANGED_EVENT: &str = "plugins://changed";

/// Какие файлы плагина можно прочитать через `read_plugin_file`.
const READABLE_FILES: &[&str] = &["main.js", "main.css"];

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscoveredPlugin {
    /// Имя папки; ядро требует, чтобы оно совпадало с `manifest.id`.
    dir_name: String,
    /// Содержимое `manifest.json`, если его удалось прочитать как JSON.
    manifest: Option<serde_json::Value>,
    /// Ошибка чтения манифеста.
    error: Option<String>,
    /// Есть ли подробное описание `README.md` (или его перевод).
    has_readme: bool,
}

/// Картинки, которые описание плагина может показать; остальное из папки не отдаём.
const ASSET_TYPES: &[&str] = &["png", "jpg", "jpeg", "gif", "webp", "svg", "avif"];
const ASSET_MAX_BYTES: u64 = 20 * 1024 * 1024;

fn is_readme(name: &str) -> bool {
    let Some(stem) = name.strip_suffix(".md") else {
        return false;
    };
    match stem.strip_prefix("README") {
        Some("") => true,
        Some(lang) => lang.strip_prefix('.').is_some_and(valid_lang),
        None => false,
    }
}

/// Язык из имени `README.<язык>.md`: `ru`, `en`, `pt-br`.
fn valid_lang(lang: &str) -> bool {
    let mut parts = lang.split('-');
    let main = parts.next().unwrap_or("");
    let region = parts.next();
    parts.next().is_none()
        && (2..=3).contains(&main.len())
        && main.chars().all(|c| c.is_ascii_lowercase())
        && region.is_none_or(|r| r.len() == 2 && r.chars().all(|c| c.is_ascii_alphabetic()))
}

/// Относительный путь картинки внутри папки плагина: без `..`, абсолютных путей и скрытых папок.
fn asset_rel_path(path: &str) -> Option<PathBuf> {
    if path.starts_with('/') {
        return None;
    }
    let mut out = PathBuf::new();
    for part in path.split('/') {
        if part.is_empty() || part == "." {
            continue;
        }
        if part == ".." || part.starts_with('.') || part.contains('\\') || part.contains(':') {
            return None;
        }
        out.push(part);
    }
    let ext = out.extension()?.to_str()?.to_ascii_lowercase();
    ASSET_TYPES.contains(&ext.as_str()).then_some(out)
}

pub fn plugins_dir<R: Runtime>(app: &AppHandle<R>) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("app data dir: {e}"))?
        .join("plugins");
    fs::create_dir_all(&dir).map_err(|e| format!("create {}: {e}", dir.display()))?;
    Ok(dir)
}

/// Имя папки плагина: только `a-z0-9-`, без точек и слэшей — защищает от выхода за пределы папки плагинов.
fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
        && !id.starts_with('-')
}

#[tauri::command]
pub fn get_plugins_dir(app: AppHandle) -> Result<String, String> {
    Ok(plugins_dir(&app)?.display().to_string())
}

#[tauri::command]
pub fn list_plugins(app: AppHandle) -> Result<Vec<DiscoveredPlugin>, String> {
    let dir = plugins_dir(&app)?;
    let mut out = Vec::new();
    let entries = fs::read_dir(&dir).map_err(|e| format!("read {}: {e}", dir.display()))?;
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_dir() {
            continue;
        }
        let dir_name = entry.file_name().to_string_lossy().into_owned();
        if !valid_id(&dir_name) {
            out.push(DiscoveredPlugin {
                dir_name,
                manifest: None,
                error: Some("invalid folder name: use a-z, 0-9 and '-'".into()),
                has_readme: false,
            });
            continue;
        }
        let (manifest, error) = match fs::read_to_string(path.join("manifest.json")) {
            Ok(text) => match serde_json::from_str(&text) {
                Ok(v) => (Some(v), None),
                Err(e) => (None, Some(format!("manifest.json: {e}"))),
            },
            Err(e) => (None, Some(format!("manifest.json: {e}"))),
        };
        let has_readme = fs::read_dir(&path).is_ok_and(|it| {
            it.flatten()
                .any(|e| is_readme(&e.file_name().to_string_lossy()))
        });
        out.push(DiscoveredPlugin {
            dir_name,
            manifest,
            error,
            has_readme,
        });
    }
    out.sort_by(|a, b| a.dir_name.cmp(&b.dir_name));
    Ok(out)
}

/// Возвращает текст файла плагина или `None`, если файла нет.
#[tauri::command]
pub fn read_plugin_file(
    app: AppHandle,
    id: String,
    file: String,
) -> Result<Option<String>, String> {
    if !valid_id(&id) {
        return Err(format!("invalid plugin id: {id}"));
    }
    if !READABLE_FILES.contains(&file.as_str()) {
        return Err(format!("file not allowed: {file}"));
    }
    let path = plugins_dir(&app)?.join(&id).join(&file);
    match fs::read_to_string(&path) {
        Ok(text) => Ok(Some(text)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!("read {}: {e}", path.display())),
    }
}

/// Описание плагина: `README.<lang>.md`, если есть, иначе `README.md`; `None` — описания нет.
#[tauri::command]
pub fn read_plugin_readme(
    app: AppHandle,
    id: String,
    lang: Option<String>,
) -> Result<Option<String>, String> {
    if !valid_id(&id) {
        return Err(format!("invalid plugin id: {id}"));
    }
    let dir = plugins_dir(&app)?.join(&id);
    let mut names = Vec::new();
    if let Some(lang) = lang
        .map(|l| l.to_ascii_lowercase())
        .filter(|l| valid_lang(l))
    {
        // `ru-RU` → сначала README.ru-ru.md, затем README.ru.md.
        if let Some((main, _)) = lang.split_once('-') {
            names.push(format!("README.{lang}.md"));
            names.push(format!("README.{main}.md"));
        } else {
            names.push(format!("README.{lang}.md"));
        }
    }
    names.push("README.md".into());
    for name in names {
        let path = dir.join(&name);
        match fs::read_to_string(&path) {
            Ok(text) => return Ok(Some(text)),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            Err(e) => return Err(format!("read {}: {e}", path.display())),
        }
    }
    Ok(None)
}

/// Картинка для описания плагина — только из папки плагина и только картинки.
#[tauri::command]
pub fn read_plugin_asset(
    app: AppHandle,
    id: String,
    path: String,
) -> Result<tauri::ipc::Response, String> {
    if !valid_id(&id) {
        return Err(format!("invalid plugin id: {id}"));
    }
    let rel = asset_rel_path(&path).ok_or_else(|| format!("asset not allowed: {path}"))?;
    let dir = plugins_dir(&app)?.join(&id);
    let dir = dir
        .canonicalize()
        .map_err(|e| format!("{}: {e}", dir.display()))?;
    let file = dir
        .join(rel)
        .canonicalize()
        .map_err(|e| format!("{path}: {e}"))?;
    // Symlink наружу из папки плагина не пускаем.
    if !file.starts_with(&dir) || !file.is_file() {
        return Err(format!("asset not allowed: {path}"));
    }
    let size = file.metadata().map_err(|e| format!("{path}: {e}"))?.len();
    if size > ASSET_MAX_BYTES {
        return Err(format!("{path}: too large ({size} bytes)"));
    }
    let bytes = fs::read(&file).map_err(|e| format!("{path}: {e}"))?;
    Ok(tauri::ipc::Response::new(bytes))
}

/// Id плагина по пути изменённого файла: первая компонента пути внутри папки плагинов.
fn plugin_id_of(root: &Path, path: &Path) -> Option<String> {
    let rel = path.strip_prefix(root).ok()?;
    let first = rel
        .components()
        .next()?
        .as_os_str()
        .to_string_lossy()
        .into_owned();
    valid_id(&first).then_some(first)
}

/// Следит за папкой плагинов и шлёт `plugins://changed` с id изменившихся плагинов.
/// Пачку событий от одной пересборки склеивает пауза 400 мс.
pub fn start_watcher<R: Runtime>(app: &AppHandle<R>) -> Result<(), String> {
    let root = plugins_dir(app)?;
    let handle = app.clone();
    let watch_root = root.clone();
    let mut debouncer = new_debouncer(
        Duration::from_millis(400),
        None,
        move |res: DebounceEventResult| {
            let Ok(events) = res else { return };
            let ids: BTreeSet<String> = events
                .iter()
                // Открытие/чтение файлов (в том числе самим ядром при загрузке плагина)
                // — не изменение; без этого фильтра плагин перезагружался бы по кругу.
                .filter(|e| !matches!(e.kind, EventKind::Access(_)))
                .flat_map(|e| e.paths.iter())
                .filter_map(|path| plugin_id_of(&watch_root, path))
                .collect();
            if !ids.is_empty() {
                let _ = handle.emit(CHANGED_EVENT, ids.into_iter().collect::<Vec<_>>());
            }
        },
    )
    .map_err(|e| format!("watcher: {e}"))?;
    debouncer
        .watch(&root, RecursiveMode::Recursive)
        .map_err(|e| format!("watch {}: {e}", root.display()))?;
    // Наблюдатель живёт всё время работы приложения.
    app.manage(debouncer);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ids() {
        assert!(valid_id("hello"));
        assert!(valid_id("my-plugin-2"));
        for bad in ["", "..", "a/b", "A", "-x", "a.b", "a b"] {
            assert!(!valid_id(bad), "{bad}");
        }
    }

    #[test]
    fn readme_names() {
        for ok in [
            "README.md",
            "README.ru.md",
            "README.pt-br.md",
            "README.pt-BR.md",
        ] {
            assert!(is_readme(ok), "{ok}");
        }
        for bad in [
            "readme.md",
            "README",
            "README.txt",
            "README..md",
            "README.r.md",
            "README.ru.en.md",
            "README.RU.md",
        ] {
            assert!(!is_readme(bad), "{bad}");
        }
    }

    #[test]
    fn asset_paths() {
        assert_eq!(
            asset_rel_path("docs/shot.png"),
            Some(PathBuf::from("docs/shot.png"))
        );
        assert_eq!(
            asset_rel_path("./docs//a.SVG"),
            Some(PathBuf::from("docs/a.SVG"))
        );
        for bad in [
            "../x.png",
            "docs/../../x.png",
            "/etc/x.png",
            ".git/x.png",
            "main.js",
            "docs/a",
            "C:/x.png",
            "a\\..\\b.png",
        ] {
            assert_eq!(asset_rel_path(bad), None, "{bad}");
        }
    }

    #[test]
    fn id_from_path() {
        let root = Path::new("/p");
        assert_eq!(
            plugin_id_of(root, Path::new("/p/hello/main.js")).as_deref(),
            Some("hello")
        );
        assert_eq!(
            plugin_id_of(root, Path::new("/p/hello")).as_deref(),
            Some("hello")
        );
        assert_eq!(plugin_id_of(root, Path::new("/p/Bad/x")), None);
        assert_eq!(plugin_id_of(root, Path::new("/other/x")), None);
    }
}
