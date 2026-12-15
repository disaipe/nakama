//! Файлы для поля ввода чата агента: дополнение `@путь` по папке сессии и вложения.
//!
//! Плагин видит только то, что уже доверено агенту или выбрано пользователем:
//! - **папки сессий**: `cwd` и `additionalDirectories` из успешных `session/new|load|resume|fork`
//!   этого плагина; внутри них ядро отдаёт имена файлов и папок (`list_dir`), не содержимое;
//! - **выбранные файлы**: из системного диалога (`agents_pick_files`) и из буфера обмена
//!   (`agents_clipboard_files`); только их картинки ядро читает для `image` в `session/prompt`.
//!
//! Проверка после `canonicalize`: ссылка внутри папки сессии, ведущая наружу, не пройдёт.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::Serialize;
use serde_json::Value;

use super::{AgentError, ErrorCode, Result};

/// Сколько записей папки отдаётся плагину (дополнение показывает первые подходящие).
const MAX_ENTRIES: usize = 5000;
/// Картинка вложения больше не читается.
const MAX_IMAGE: u64 = 20 << 20;

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DirEntry {
    pub name: String,
    pub dir: bool,
}

#[derive(Default)]
struct Grants {
    dirs: HashSet<PathBuf>,
    picked: HashSet<PathBuf>,
}

/// Папки сессий и выбранные файлы по плагинам (в памяти, до выхода из nakama).
#[derive(Default)]
pub struct FileGrants {
    by_plugin: Mutex<HashMap<String, Grants>>,
}

fn denied(message: impl Into<String>) -> AgentError {
    AgentError::new(ErrorCode::Denied, message)
}

fn canonical(path: &str) -> Result<PathBuf> {
    let p = Path::new(path);
    if !p.is_absolute() {
        return Err(AgentError::new(
            ErrorCode::Invalid,
            "the path must be absolute",
        ));
    }
    fs::canonicalize(p).map_err(|e| AgentError::new(ErrorCode::NotFound, format!("{path}: {e}")))
}

/// MIME картинки по расширению (настоящего файла после `canonicalize`).
pub fn image_mime(path: &Path) -> Option<&'static str> {
    let ext = path.extension()?.to_str()?.to_ascii_lowercase();
    Some(match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        _ => return None,
    })
}

/// Записи папки: имена (не UTF-8 пропускаются), папки отмечены; по имени, не больше `MAX_ENTRIES`.
pub fn list_entries(dir: &Path) -> Result<Vec<DirEntry>> {
    let read = fs::read_dir(dir)
        .map_err(|e| AgentError::new(ErrorCode::NotFound, format!("{}: {e}", dir.display())))?;
    let mut out: Vec<DirEntry> = read
        .filter_map(|e| e.ok())
        .filter_map(|e| {
            let name = e.file_name().into_string().ok()?;
            // Ссылка на папку: тоже папка (метаданные цели).
            let dir = fs::metadata(e.path()).is_ok_and(|m| m.is_dir());
            Some(DirEntry { name, dir })
        })
        .collect();
    out.sort_by(|a, b| a.name.cmp(&b.name));
    out.truncate(MAX_ENTRIES);
    Ok(out)
}

impl FileGrants {
    /// Папки из параметров успешного запроса с `cwd` (`session/new|load|resume|fork`).
    pub fn grant_session_dirs(&self, plugin: &str, params: &Value) {
        let mut dirs: Vec<&str> = params
            .get("cwd")
            .and_then(Value::as_str)
            .into_iter()
            .collect();
        if let Some(list) = params
            .get("additionalDirectories")
            .and_then(Value::as_array)
        {
            dirs.extend(list.iter().filter_map(Value::as_str));
        }
        let mut all = self.by_plugin.lock().unwrap();
        let grants = all.entry(plugin.to_string()).or_default();
        for d in dirs {
            if let Ok(p) = fs::canonicalize(d) {
                grants.dirs.insert(p);
            }
        }
    }

    /// Файлы, выбранные пользователем (диалог, буфер обмена).
    pub fn pick(&self, plugin: &str, paths: &[String]) {
        let mut all = self.by_plugin.lock().unwrap();
        let grants = all.entry(plugin.to_string()).or_default();
        for p in paths {
            if let Ok(c) = fs::canonicalize(p) {
                grants.picked.insert(c);
            }
        }
    }

    /// Записи папки внутри одной из папок сессий плагина.
    pub fn list_dir(&self, plugin: &str, dir: &str) -> Result<Vec<DirEntry>> {
        let path = canonical(dir)?;
        let inside = self
            .by_plugin
            .lock()
            .unwrap()
            .get(plugin)
            .is_some_and(|g| g.dirs.iter().any(|root| path.starts_with(root)));
        if !inside {
            return Err(denied("the folder is outside the agent's session folders"));
        }
        list_entries(&path)
    }

    /// Внутри одной из папок сессий плагина (путь уже после `canonicalize`).
    fn in_session_dirs(&self, plugin: &str, real: &Path) -> bool {
        self.by_plugin
            .lock()
            .unwrap()
            .get(plugin)
            .is_some_and(|g| g.dirs.iter().any(|root| real.starts_with(root)))
    }

    /// Картинка, выбранная пользователем или из папки сессии (ответ агента), как `data:`-адрес.
    pub fn read_image(&self, plugin: &str, path: &str) -> Result<String> {
        use base64::Engine as _;
        let real = canonical(path)?;
        let picked = self
            .by_plugin
            .lock()
            .unwrap()
            .get(plugin)
            .is_some_and(|g| g.picked.contains(&real));
        if !picked && !self.in_session_dirs(plugin, &real) {
            return Err(denied(
                "the file was not chosen by the user and is outside the agent's session folders",
            ));
        }
        let mime = image_mime(&real).ok_or_else(|| denied("not an image"))?;
        let meta =
            fs::metadata(&real).map_err(|e| AgentError::new(ErrorCode::Io, e.to_string()))?;
        if !meta.is_file() || meta.len() > MAX_IMAGE {
            return Err(AgentError::new(
                ErrorCode::Invalid,
                "not a regular image file up to 20 MB",
            ));
        }
        let bytes = fs::read(&real).map_err(|e| AgentError::new(ErrorCode::Io, e.to_string()))?;
        Ok(format!(
            "data:{mime};base64,{}",
            base64::engine::general_purpose::STANDARD.encode(bytes)
        ))
    }

    /// Обычный файл внутри папок сессий плагина (настоящий путь после `canonicalize`).
    fn session_file(&self, plugin: &str, path: &str) -> Result<PathBuf> {
        let real = canonical(path)?;
        if !self.in_session_dirs(plugin, &real) {
            return Err(denied("the file is outside the agent's session folders"));
        }
        if !real.is_file() {
            return Err(AgentError::new(ErrorCode::Invalid, "not a file"));
        }
        Ok(real)
    }

    /// Текстовый файл из ответа агента (путь в тексте, `resource_link`) только внутри папок
    /// сессий: до 2 МБ, двоичный (нулевой байт в начале): `invalid`, не UTF-8: с заменой знаков.
    pub fn read_text(&self, plugin: &str, path: &str) -> Result<TextFile> {
        let real = self.session_file(plugin, path)?;
        let meta =
            fs::metadata(&real).map_err(|e| AgentError::new(ErrorCode::Io, e.to_string()))?;
        if meta.len() > MAX_TEXT {
            return Err(AgentError::new(ErrorCode::Invalid, "file is over 2 MB"));
        }
        let bytes = fs::read(&real).map_err(|e| AgentError::new(ErrorCode::Io, e.to_string()))?;
        if bytes[..bytes.len().min(8192)].contains(&0) {
            return Err(AgentError::new(ErrorCode::Invalid, "binary file"));
        }
        Ok(TextFile {
            path: real.display().to_string(),
            text: String::from_utf8_lossy(&bytes).into_owned(),
        })
    }

    /// Файл из папки сессии для программы по умолчанию; исполняемые и ярлыки (`files::launchable`):
    /// `denied` («открыть» их значило бы запустить).
    pub fn file_to_open(&self, plugin: &str, path: &str) -> Result<PathBuf> {
        let real = self.session_file(plugin, path)?;
        if sync_client::fs::launchable(&real)
            .map_err(|e| AgentError::new(ErrorCode::Io, e.to_string()))?
        {
            return Err(denied("not an openable document"));
        }
        Ok(real)
    }

    /// Записать новый файл (вложение с телефона) внутри папок сессий плагина: путь абсолютный,
    /// без `.` и `..`, имя не скрытое; недостающие папки создаются, проверка после
    /// `canonicalize` до и после создания (ссылка наружу не пройдёт). Существующий файл не
    /// перезаписывается: имя получает « (2)», « (3)»… Ответ: настоящий путь записанного файла.
    pub fn save_file(&self, plugin: &str, path: &str, data: &str) -> Result<String> {
        use base64::Engine as _;
        let p = Path::new(path);
        if !p.is_absolute() {
            return Err(AgentError::new(
                ErrorCode::Invalid,
                "the path must be absolute",
            ));
        }
        if p.components().any(|c| {
            matches!(
                c,
                std::path::Component::ParentDir | std::path::Component::CurDir
            )
        }) {
            return Err(AgentError::new(
                ErrorCode::Invalid,
                "the path must not contain . or ..",
            ));
        }
        let name = p
            .file_name()
            .and_then(|n| n.to_str())
            .filter(|n| !n.is_empty() && !n.starts_with('.') && n.len() <= 255)
            .filter(|n| !n.chars().any(char::is_control))
            .ok_or_else(|| AgentError::new(ErrorCode::Invalid, "invalid file name"))?;
        let parent = p
            .parent()
            .ok_or_else(|| AgentError::new(ErrorCode::Invalid, "no parent folder"))?;
        // Ближайшая существующая папка над файлом: внутри папок сессий.
        let mut existing = parent;
        while !existing.exists() {
            existing = existing
                .parent()
                .ok_or_else(|| denied("the file is outside the agent's session folders"))?;
        }
        let real = fs::canonicalize(existing)
            .map_err(|e| AgentError::new(ErrorCode::Io, format!("{}: {e}", existing.display())))?;
        if !self.in_session_dirs(plugin, &real) {
            return Err(denied("the file is outside the agent's session folders"));
        }
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(data)
            .map_err(|_| AgentError::new(ErrorCode::Invalid, "the content is not base64"))?;
        if bytes.len() as u64 > MAX_SAVE {
            return Err(AgentError::new(ErrorCode::Invalid, "file is over 20 MB"));
        }
        fs::create_dir_all(parent)
            .map_err(|e| AgentError::new(ErrorCode::Io, format!("{}: {e}", parent.display())))?;
        let dir = fs::canonicalize(parent)
            .map_err(|e| AgentError::new(ErrorCode::Io, format!("{}: {e}", parent.display())))?;
        if !self.in_session_dirs(plugin, &dir) || !dir.is_dir() {
            return Err(denied("the file is outside the agent's session folders"));
        }
        let (stem, ext) = match name.rfind('.') {
            Some(i) if i > 0 => (&name[..i], &name[i..]),
            _ => (name, ""),
        };
        for n in 1..=1000 {
            let candidate = if n == 1 {
                name.to_string()
            } else {
                format!("{stem} ({n}){ext}")
            };
            let file = dir.join(&candidate);
            let mut out = match fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&file)
            {
                Ok(f) => f,
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
                Err(e) => {
                    return Err(AgentError::new(
                        ErrorCode::Io,
                        format!("{}: {e}", file.display()),
                    ));
                }
            };
            use std::io::Write as _;
            if let Err(e) = out.write_all(&bytes).and_then(|_| out.sync_all()) {
                let _ = fs::remove_file(&file);
                return Err(AgentError::new(
                    ErrorCode::Io,
                    format!("{}: {e}", file.display()),
                ));
            }
            return Ok(file.display().to_string());
        }
        Err(AgentError::new(
            ErrorCode::Io,
            "too many files with this name",
        ))
    }

    /// Папка для файлового менеджера: существующий каталог внутри папок сессий плагина.
    pub fn folder_to_open(&self, plugin: &str, path: &str) -> Result<PathBuf> {
        let real = canonical(path)?;
        if !self.in_session_dirs(plugin, &real) {
            return Err(denied("the folder is outside the agent's session folders"));
        }
        if !real.is_dir() {
            return Err(AgentError::new(ErrorCode::Invalid, "not a folder"));
        }
        Ok(real)
    }
}

/// Текстовый файл для просмотра: настоящий путь и текст.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct TextFile {
    pub path: String,
    pub text: String,
}

/// Наибольший текстовый файл для просмотра.
const MAX_TEXT: u64 = 2 << 20;
/// Наибольший записываемый файл (вложение с телефона меньше: 2,9 МБ).
const MAX_SAVE: u64 = 20 << 20;

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn tmp(name: &str) -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("nakama-acp-files-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn lists_only_inside_session_folders() {
        let root = tmp("list");
        let work = root.join("work");
        fs::create_dir_all(work.join("src")).unwrap();
        fs::write(work.join("b.txt"), "b").unwrap();
        fs::write(work.join("src/a.ts"), "a").unwrap();
        fs::write(root.join("secret.txt"), "s").unwrap();
        let g = FileGrants::default();
        let w = work.display().to_string();
        // До сессии: нельзя.
        assert_eq!(g.list_dir("p", &w).unwrap_err().code, ErrorCode::Denied);
        g.grant_session_dirs("p", &json!({ "cwd": w, "mcpServers": [] }));
        assert_eq!(
            g.list_dir("p", &w).unwrap(),
            vec![
                DirEntry {
                    name: "b.txt".into(),
                    dir: false
                },
                DirEntry {
                    name: "src".into(),
                    dir: true
                }
            ]
        );
        assert_eq!(g.list_dir("p", &format!("{w}/src")).unwrap().len(), 1);
        // Выше папки сессии, через `..` и у другого плагина: нельзя.
        assert_eq!(
            g.list_dir("p", &root.display().to_string())
                .unwrap_err()
                .code,
            ErrorCode::Denied
        );
        assert_eq!(g.list_dir("p", &format!("{w}/src/..")).unwrap().len(), 2);
        assert_eq!(
            g.list_dir("p", &format!("{w}/..")).unwrap_err().code,
            ErrorCode::Denied
        );
        assert_eq!(g.list_dir("q", &w).unwrap_err().code, ErrorCode::Denied);
        // Относительный путь: неверный.
        assert_eq!(
            g.list_dir("p", "work").unwrap_err().code,
            ErrorCode::Invalid
        );
        let _ = fs::remove_dir_all(&root);
    }

    #[cfg(unix)]
    #[test]
    fn symlink_out_of_session_folder_is_denied() {
        let root = tmp("link");
        let work = root.join("work");
        fs::create_dir_all(&work).unwrap();
        fs::create_dir_all(root.join("outside")).unwrap();
        std::os::unix::fs::symlink(root.join("outside"), work.join("out")).unwrap();
        let g = FileGrants::default();
        g.grant_session_dirs("p", &json!({ "cwd": work.display().to_string() }));
        // Ссылка видна записью-папкой, но войти через неё нельзя.
        assert!(
            g.list_dir("p", &work.display().to_string())
                .unwrap()
                .iter()
                .any(|e| e.name == "out" && e.dir)
        );
        assert_eq!(
            g.list_dir("p", &format!("{}/out", work.display()))
                .unwrap_err()
                .code,
            ErrorCode::Denied
        );
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn additional_directories_are_granted() {
        let root = tmp("extra");
        fs::create_dir_all(root.join("a")).unwrap();
        fs::create_dir_all(root.join("b")).unwrap();
        let g = FileGrants::default();
        g.grant_session_dirs(
            "p",
            &json!({ "cwd": root.join("a").display().to_string(), "additionalDirectories": [root.join("b").display().to_string()] }),
        );
        assert!(
            g.list_dir("p", &root.join("b").display().to_string())
                .is_ok()
        );
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn reads_only_picked_images() {
        let root = tmp("image");
        let png = root.join("dot.png");
        fs::write(&png, b"\x89PNG\r\n\x1a\n").unwrap();
        let txt = root.join("note.txt");
        fs::write(&txt, "x").unwrap();
        // Ссылка с расширением картинки на текстовый файл.
        #[cfg(unix)]
        std::os::unix::fs::symlink(&txt, root.join("fake.png")).unwrap();
        let g = FileGrants::default();
        let p = png.display().to_string();
        assert_eq!(g.read_image("p", &p).unwrap_err().code, ErrorCode::Denied);
        g.pick(
            "p",
            &[
                p.clone(),
                txt.display().to_string(),
                root.join("fake.png").display().to_string(),
            ],
        );
        assert_eq!(
            g.read_image("p", &p).unwrap(),
            "data:image/png;base64,iVBORw0KGgo="
        );
        assert_eq!(
            g.read_image("p", &txt.display().to_string())
                .unwrap_err()
                .code,
            ErrorCode::Denied
        );
        #[cfg(unix)]
        assert_eq!(
            g.read_image("p", &root.join("fake.png").display().to_string())
                .unwrap_err()
                .code,
            ErrorCode::Denied
        );
        assert_eq!(g.read_image("q", &p).unwrap_err().code, ErrorCode::Denied);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn reads_files_only_inside_session_folders() {
        let root = tmp("text");
        let work = root.join("work");
        fs::create_dir_all(&work).unwrap();
        fs::write(work.join("a.md"), "# A\r\n").unwrap();
        fs::write(work.join("dot.png"), b"\x89PNG\r\n\x1a\n").unwrap();
        fs::write(work.join("bin.dat"), b"x\0y").unwrap();
        fs::write(root.join("secret.txt"), "s").unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(root.join("secret.txt"), work.join("out.txt")).unwrap();
        let g = FileGrants::default();
        let a = work.join("a.md").display().to_string();
        let png = work.join("dot.png").display().to_string();
        // До сессии: нельзя.
        assert_eq!(g.read_text("p", &a).unwrap_err().code, ErrorCode::Denied);
        assert_eq!(g.read_image("p", &png).unwrap_err().code, ErrorCode::Denied);
        g.grant_session_dirs("p", &json!({ "cwd": work.display().to_string() }));
        let f = g.read_text("p", &a).unwrap();
        assert_eq!(f.text, "# A\r\n");
        assert!(f.path.ends_with("/work/a.md"));
        assert!(
            g.read_image("p", &png)
                .unwrap()
                .starts_with("data:image/png;base64,")
        );
        // Вне папки, через ссылку наружу, двоичный, папка, у другого плагина.
        let secret = root.join("secret.txt").display().to_string();
        assert_eq!(
            g.read_text("p", &secret).unwrap_err().code,
            ErrorCode::Denied
        );
        #[cfg(unix)]
        assert_eq!(
            g.read_text("p", &work.join("out.txt").display().to_string())
                .unwrap_err()
                .code,
            ErrorCode::Denied
        );
        assert_eq!(
            g.read_text("p", &work.join("bin.dat").display().to_string())
                .unwrap_err()
                .code,
            ErrorCode::Invalid
        );
        assert_eq!(
            g.read_text("p", &work.display().to_string())
                .unwrap_err()
                .code,
            ErrorCode::Invalid
        );
        assert_eq!(g.read_text("q", &a).unwrap_err().code, ErrorCode::Denied);
        assert_eq!(
            g.read_text("p", &format!("{}/missing.md", work.display()))
                .unwrap_err()
                .code,
            ErrorCode::NotFound
        );
        // Открыть программой: документ можно, исполняемый нельзя.
        assert!(g.file_to_open("p", &a).is_ok());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            let sh = work.join("run.sh");
            fs::write(&sh, "#!/bin/sh\n").unwrap();
            fs::set_permissions(&sh, fs::Permissions::from_mode(0o755)).unwrap();
            assert_eq!(
                g.file_to_open("p", &sh.display().to_string())
                    .unwrap_err()
                    .code,
                ErrorCode::Denied
            );
        }
        assert_eq!(
            g.file_to_open("p", &secret).unwrap_err().code,
            ErrorCode::Denied
        );
        // Папка в файловом менеджере: папка сессии да; файл, папка вне сессий, другой плагин нет.
        assert!(g.folder_to_open("p", &work.display().to_string()).is_ok());
        assert_eq!(
            g.folder_to_open("p", &a).unwrap_err().code,
            ErrorCode::Invalid
        );
        assert_eq!(
            g.folder_to_open("p", &root.display().to_string())
                .unwrap_err()
                .code,
            ErrorCode::Denied
        );
        assert_eq!(
            g.folder_to_open("q", &work.display().to_string())
                .unwrap_err()
                .code,
            ErrorCode::Denied
        );
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn saves_new_files_only_inside_session_folders() {
        use base64::Engine as _;
        let root = tmp("save");
        let work = root.join("work");
        fs::create_dir_all(&work).unwrap();
        fs::create_dir_all(root.join("outside")).unwrap();
        let g = FileGrants::default();
        let b64 = |s: &str| base64::engine::general_purpose::STANDARD.encode(s);
        let inbox = work.join(".nakama/inbox/2026-12-10");
        let path = inbox.join("notes.txt").display().to_string();
        // До сессии: нельзя.
        assert_eq!(
            g.save_file("p", &path, &b64("a")).unwrap_err().code,
            ErrorCode::Denied
        );
        g.grant_session_dirs("p", &json!({ "cwd": work.display().to_string() }));
        // Папки создаются, файл пишется, повтор того же имени не затирает прежний.
        let first = g.save_file("p", &path, &b64("one")).unwrap();
        assert!(first.ends_with("/work/.nakama/inbox/2026-12-10/notes.txt"));
        assert_eq!(fs::read_to_string(&first).unwrap(), "one");
        let second = g.save_file("p", &path, &b64("two")).unwrap();
        assert!(second.ends_with("/notes (2).txt"));
        assert_eq!(fs::read_to_string(&first).unwrap(), "one");
        assert_eq!(fs::read_to_string(&second).unwrap(), "two");
        let bare = g
            .save_file("p", &inbox.join("README").display().to_string(), &b64("r"))
            .unwrap();
        assert!(bare.ends_with("/README"));
        // Вне папки сессии, через `..`, скрытое имя, относительный путь, не base64, другой плагин.
        let outside = root.join("outside/x.txt").display().to_string();
        assert_eq!(
            g.save_file("p", &outside, &b64("x")).unwrap_err().code,
            ErrorCode::Denied
        );
        assert!(!root.join("outside/x.txt").exists());
        let up = format!("{}/../outside/y.txt", work.display());
        assert_eq!(
            g.save_file("p", &up, &b64("x")).unwrap_err().code,
            ErrorCode::Invalid
        );
        assert_eq!(
            g.save_file("p", &inbox.join(".env").display().to_string(), &b64("x"))
                .unwrap_err()
                .code,
            ErrorCode::Invalid
        );
        assert_eq!(
            g.save_file("p", "work/a.txt", &b64("x")).unwrap_err().code,
            ErrorCode::Invalid
        );
        assert_eq!(
            g.save_file("p", &path, "не base64").unwrap_err().code,
            ErrorCode::Invalid
        );
        assert_eq!(
            g.save_file("q", &path, &b64("x")).unwrap_err().code,
            ErrorCode::Denied
        );
        // Ссылка внутри папки сессии, ведущая наружу: нельзя.
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(root.join("outside"), work.join("out")).unwrap();
            let via = work.join("out/sub/z.txt").display().to_string();
            assert_eq!(
                g.save_file("p", &via, &b64("x")).unwrap_err().code,
                ErrorCode::Denied
            );
            assert!(!root.join("outside/sub").exists());
        }
        let _ = fs::remove_dir_all(&root);
    }
}
