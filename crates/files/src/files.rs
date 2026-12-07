//! Доступ плагинов к файлам только внутри каталогов, которые пользователь сам
//! выбрал в системном диалоге («корни»).
//!
//! Корни хранятся по плагинам в `<app_data_dir>/file-roots.json`. Любой путь от
//! плагина: относительный путь внутри корня, абсолютные пути и `..` отклоняются,
//! а после разрешения символических ссылок путь обязан остаться внутри корня.
//!
//! Плагины не изолированы (см. `plugins.rs`), поэтому это защита от ошибок
//! плагина и от случайной записи за пределы библиотеки, а не от злого умысла.
//!
//! Запись атомарная: временный файл рядом с целевым, `fsync`, `rename`. Права
//! исходного файла сохраняются. `write_text` только перезаписывает существующие
//! файлы; новые создаются отдельно (`create_file`, `create_dir`) и никогда не
//! затирают существующие. Переименование в пределах той же папки, без перезаписи.
//! Удаление только в корзину (системную на десктопе, свою на телефоне).
//!
//! Общий для десктопа и мобильного приложения (`docs/plans/mobile.md`): платформенное
//! (корзина, буфер обмена, реакция на изменения) приложение передаёт в `Platform`;
//! выбор папки в диалоге, «показать в папке» и «открыть программой» остаются у приложения.
//!
//! Версия файла (`version`): время изменения и размер. Запись с `expected_version`
//! не выполнится, если файл успели изменить снаружи (ошибка `conflict`).

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::io::Write;
use std::path::{Component, Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, UNIX_EPOCH};

use notify_debouncer_full::{
    DebounceEventResult, Debouncer, RecommendedCache, new_debouncer,
    notify::{EventKind, RecommendedWatcher, RecursiveMode},
};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, Runtime, State};

/// Событие для фронтенда: файлы внутри корня изменились.
pub const CHANGED_EVENT: &str = "files://changed";

/// Больше файлов и папок в одном дереве не отдаём: это явно не библиотека документов.
const MAX_TREE_ENTRIES: usize = 50_000;
/// Предел для `files_read_text` / `files_read_bytes`.
const MAX_FILE_BYTES: u64 = 64 * 1024 * 1024;
/// Копия файла из буфера (вставка вложения): видео и архивы бывают большими.
const MAX_IMPORT_BYTES: u64 = 2 * 1024 * 1024 * 1024;
/// Каталоги, которые никогда не показываем в дереве (и не синхронизируем).
pub use sync_client::fs::SKIPPED_DIRS;

// ---------- ошибки ----------

#[derive(Debug, Serialize, PartialEq)]
#[serde(rename_all = "snake_case")]
pub enum ErrorCode {
    /// Корень не выбран пользователем или путь выходит за его пределы.
    Denied,
    NotFound,
    /// Файл изменился на диске после чтения (`expected_version` не совпала).
    Conflict,
    TooLarge,
    /// Файл или папка с таким именем уже есть.
    Exists,
    /// Недопустимое имя (пустое, со `/`, `.` или `..`).
    InvalidName,
    /// Не текст в UTF-8 (страница «Файл» показывает его иначе).
    Binary,
    Io,
}

#[derive(Debug, Serialize)]
pub struct FileError {
    pub code: ErrorCode,
    message: String,
}

impl FileError {
    pub fn new(code: ErrorCode, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }

    pub fn io(path: &Path, e: std::io::Error) -> Self {
        let code = if e.kind() == std::io::ErrorKind::NotFound {
            ErrorCode::NotFound
        } else {
            ErrorCode::Io
        };
        Self::new(code, format!("{}: {e}", path.display()))
    }
}

impl std::fmt::Display for FileError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

pub type Result<T> = std::result::Result<T, FileError>;

// ---------- корни ----------

/// Корни по плагинам: id плагина → канонические абсолютные пути.
#[derive(Default, Serialize, Deserialize)]
struct Roots(BTreeMap<String, Vec<PathBuf>>);

impl Roots {
    fn of(&self, plugin: &str) -> &[PathBuf] {
        self.0.get(plugin).map(Vec::as_slice).unwrap_or_default()
    }

    fn all(&self) -> BTreeSet<PathBuf> {
        self.0.values().flatten().cloned().collect()
    }
}

/// Удаление в корзину: файл или папка целиком.
pub type Trash = dyn Fn(&Path) -> std::io::Result<()> + Send + Sync;
/// Файлы корня `(plugin, root)` изменились на диске.
pub type OnChange = dyn Fn(&str, &str) + Send + Sync;

/// Платформенные действия: их подставляет приложение (десктоп или телефон).
pub struct Platform {
    /// Удаление в корзину: файл или папка целиком.
    pub trash: Box<Trash>,
    /// Пути файлов, скопированных в файловом менеджере (системный буфер обмена).
    pub clipboard_files: Box<dyn Fn() -> Vec<PathBuf> + Send + Sync>,
    /// Картинка из буфера обмена в PNG.
    pub clipboard_png: Box<dyn Fn() -> Option<Vec<u8>> + Send + Sync>,
    /// Файлы корня `(plugin, root)` изменились на диске (синхронизация отправит их).
    pub on_change: Box<OnChange>,
}

pub struct FilesState {
    roots: Mutex<Roots>,
    store: PathBuf,
    watcher: Mutex<Option<Watcher>>,
    platform: Platform,
}

struct Watcher {
    debouncer: Debouncer<RecommendedWatcher, RecommendedCache>,
    /// Корни под наблюдением (у notify нет публичного списка).
    watched: BTreeSet<PathBuf>,
}

impl FilesState {
    pub fn load<R: Runtime>(
        app: &AppHandle<R>,
        platform: Platform,
    ) -> std::result::Result<Self, String> {
        let dir = app
            .path()
            .app_data_dir()
            .map_err(|e| format!("app data dir: {e}"))?;
        fs::create_dir_all(&dir).map_err(|e| format!("create {}: {e}", dir.display()))?;
        let store = dir.join("file-roots.json");
        let roots = match fs::read_to_string(&store) {
            Ok(text) => serde_json::from_str(&text).unwrap_or_else(|e| {
                log::warn!("{}: {e}; starting with no folders", store.display());
                Roots::default()
            }),
            Err(_) => Roots::default(),
        };
        Ok(Self {
            roots: Mutex::new(roots),
            store,
            watcher: Mutex::new(None),
            platform,
        })
    }

    fn save(&self, roots: &Roots) -> Result<()> {
        let text = serde_json::to_string_pretty(roots).expect("roots serialize");
        write_atomic(&self.store, text.as_bytes())
    }

    /// Корень `root` выбран пользователем для плагина `plugin`.
    pub fn has_root(&self, plugin: &str, root: &str) -> bool {
        self.roots
            .lock()
            .unwrap()
            .of(plugin)
            .contains(&PathBuf::from(root))
    }

    /// Канонический путь файла `rel` внутри корня `root` плагина `plugin`.
    fn resolve(&self, plugin: &str, root: &str, rel: &str) -> Result<PathBuf> {
        let root = PathBuf::from(root);
        if !self.roots.lock().unwrap().of(plugin).contains(&root) {
            return Err(FileError::new(
                ErrorCode::Denied,
                format!("folder is not in the library: {}", root.display()),
            ));
        }
        resolve_inside(&root, rel)
    }
}

/// Папка внутри корня: `""` означает сам корень.
fn resolve_dir(root: &Path, rel: &str) -> Result<PathBuf> {
    let dir = if rel.is_empty() {
        root.to_path_buf()
    } else {
        resolve_inside(root, rel)?
    };
    if !dir.is_dir() {
        return Err(FileError::new(
            ErrorCode::NotFound,
            format!("not a folder: {rel}"),
        ));
    }
    Ok(dir)
}

/// Имя одного элемента папки: без разделителей, не `.`/`..`, не пустое.
fn check_name(name: &str) -> Result<()> {
    let bad = name.trim().is_empty()
        || name == "."
        || name == ".."
        || name.contains(['/', '\\', '\0'])
        || name.len() > 255;
    if bad {
        return Err(FileError::new(
            ErrorCode::InvalidName,
            format!("invalid name: {name:?}"),
        ));
    }
    Ok(())
}

/// Путь от корня с разделителем `/` для фронтенда.
fn rel_of(root: &Path, path: &Path) -> String {
    path.strip_prefix(root)
        .map(|p| {
            p.components()
                .map(|c| c.as_os_str().to_string_lossy().into_owned())
                .collect::<Vec<_>>()
                .join("/")
        })
        .unwrap_or_default()
}

/// `rel`: относительный путь из обычных компонентов; итог (с учётом symlink) внутри `root`.
pub fn resolve_inside(root: &Path, rel: &str) -> Result<PathBuf> {
    let rel_path = Path::new(rel);
    if rel.is_empty()
        || !rel_path
            .components()
            .all(|c| matches!(c, Component::Normal(_)))
    {
        return Err(FileError::new(
            ErrorCode::Denied,
            format!("invalid path: {rel}"),
        ));
    }
    let full = root.join(rel_path);
    let real = full.canonicalize().map_err(|e| FileError::io(&full, e))?;
    if !real.starts_with(root) {
        return Err(FileError::new(
            ErrorCode::Denied,
            format!("path leaves the folder: {rel}"),
        ));
    }
    Ok(real)
}

#[derive(Serialize)]
pub struct RootInfo {
    path: String,
    name: String,
    exists: bool,
}

fn root_info(path: &Path) -> RootInfo {
    RootInfo {
        path: path.display().to_string(),
        name: path
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_else(|| path.display().to_string()),
        exists: path.is_dir(),
    }
}

#[tauri::command]
pub fn files_roots(state: State<FilesState>, plugin: String) -> Vec<RootInfo> {
    state
        .roots
        .lock()
        .unwrap()
        .of(&plugin)
        .iter()
        .map(|p| root_info(p))
        .collect()
}

/// Делает папку корнем плагина (выбрана в диалоге или задана приложением) и
/// начинает следить за ней.
pub fn add_root<R: Runtime>(app: &AppHandle<R>, plugin: &str, path: &Path) -> Result<RootInfo> {
    let path = path.canonicalize().map_err(|e| FileError::io(path, e))?;
    let state = app.state::<FilesState>();
    {
        let mut roots = state.roots.lock().unwrap();
        let list = roots.0.entry(plugin.to_string()).or_default();
        if !list.contains(&path) {
            list.push(path.clone());
            state.save(&roots)?;
        }
    }
    sync_watches(app);
    Ok(root_info(&path))
}

/// Убирает папку из библиотеки. Файлы на диске не трогает.
#[tauri::command]
pub fn files_remove_root(
    app: AppHandle,
    state: State<FilesState>,
    plugin: String,
    root: String,
) -> Result<()> {
    {
        let mut roots = state.roots.lock().unwrap();
        if let Some(list) = roots.0.get_mut(&plugin) {
            list.retain(|p| p != Path::new(&root));
            if list.is_empty() {
                roots.0.remove(&plugin);
            }
        }
        state.save(&roots)?;
    }
    sync_watches(&app);
    Ok(())
}

// ---------- дерево ----------

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Node {
    name: String,
    /// Путь относительно корня, разделитель `/`.
    path: String,
    kind: NodeKind,
    #[serde(skip_serializing_if = "Option::is_none")]
    children: Option<Vec<Node>>,
}

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum NodeKind {
    Dir,
    File,
}

/// Дерево каталога. Скрытые файлы и папки (`.git`, `.obsidian`, ...), `node_modules`
/// и символические ссылки пропускаются. С `extensions` остаются только файлы с этими
/// расширениями; папки без таких файлов только если `keep_empty_dirs`.
fn build_tree(root: &Path, extensions: &[String], keep_empty_dirs: bool) -> Result<Vec<Node>> {
    let exts: Vec<String> = extensions.iter().map(|e| e.to_lowercase()).collect();
    let mut count = 0;
    walk(
        root,
        "",
        &Filter {
            exts: &exts,
            keep_empty_dirs,
        },
        &mut count,
    )
}

struct Filter<'a> {
    exts: &'a [String],
    keep_empty_dirs: bool,
}

fn walk(dir: &Path, rel: &str, filter: &Filter, count: &mut usize) -> Result<Vec<Node>> {
    let exts = filter.exts;
    let mut nodes = Vec::new();
    let entries = fs::read_dir(dir).map_err(|e| FileError::io(dir, e))?;
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.starts_with('.') {
            continue;
        }
        // file_type не следует по ссылкам: symlink-и пропускаем, циклов не будет.
        let Ok(ft) = entry.file_type() else { continue };
        let path = if rel.is_empty() {
            name.clone()
        } else {
            format!("{rel}/{name}")
        };
        *count += 1;
        if *count > MAX_TREE_ENTRIES {
            return Err(FileError::new(
                ErrorCode::TooLarge,
                format!("more than {MAX_TREE_ENTRIES} files and folders"),
            ));
        }
        if ft.is_dir() {
            if SKIPPED_DIRS.contains(&name.as_str()) {
                continue;
            }
            let children = walk(&entry.path(), &path, filter, count)?;
            if exts.is_empty() || filter.keep_empty_dirs || !children.is_empty() {
                nodes.push(Node {
                    name,
                    path,
                    kind: NodeKind::Dir,
                    children: Some(children),
                });
            }
        } else if ft.is_file() {
            let ext = Path::new(&name)
                .extension()
                .map(|e| e.to_string_lossy().to_lowercase());
            if exts.is_empty() || ext.is_some_and(|e| exts.contains(&e)) {
                nodes.push(Node {
                    name,
                    path,
                    kind: NodeKind::File,
                    children: None,
                });
            }
        }
    }
    // Папки сверху, дальше по имени без учёта регистра.
    nodes.sort_by(|a, b| {
        (a.kind != NodeKind::Dir, a.name.to_lowercase(), &a.name).cmp(&(
            b.kind != NodeKind::Dir,
            b.name.to_lowercase(),
            &b.name,
        ))
    });
    Ok(nodes)
}

#[tauri::command]
pub async fn files_tree(
    app: AppHandle,
    plugin: String,
    root: String,
    extensions: Option<Vec<String>>,
    keep_empty_dirs: Option<bool>,
) -> Result<Vec<Node>> {
    let root_path = PathBuf::from(&root);
    {
        let state = app.state::<FilesState>();
        if !state.roots.lock().unwrap().of(&plugin).contains(&root_path) {
            return Err(FileError::new(
                ErrorCode::Denied,
                format!("folder is not in the library: {root}"),
            ));
        }
    }
    // Обход большого каталога не должен держать поток команд.
    tauri::async_runtime::spawn_blocking(move || {
        build_tree(
            &root_path,
            &extensions.unwrap_or_default(),
            keep_empty_dirs.unwrap_or(false),
        )
    })
    .await
    .map_err(|e| FileError::new(ErrorCode::Io, e.to_string()))?
}

// ---------- чтение и запись ----------

fn version_of(path: &Path) -> Result<String> {
    file_version(path).map_err(|e| FileError::io(path, e))
}

/// Версия файла для записи с проверкой: время изменения и размер.
pub fn file_version(path: &Path) -> std::io::Result<String> {
    let meta = fs::metadata(path)?;
    let mtime = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or_default();
    Ok(format!("{mtime}-{}", meta.len()))
}

fn check_size(path: &Path) -> Result<()> {
    let len = fs::metadata(path)
        .map_err(|e| FileError::io(path, e))?
        .len();
    if len > MAX_FILE_BYTES {
        return Err(FileError::new(
            ErrorCode::TooLarge,
            format!("{}: {len} bytes", path.display()),
        ));
    }
    Ok(())
}

#[derive(Serialize, Debug)]
pub struct TextFile {
    content: String,
    version: String,
}

/// Текст файла в UTF-8 как есть (BOM и переводы строк не меняются).
#[tauri::command]
pub fn files_read_text(
    state: State<FilesState>,
    plugin: String,
    root: String,
    path: String,
) -> Result<TextFile> {
    let file = state.resolve(&plugin, &root, &path)?;
    check_size(&file)?;
    let version = version_of(&file)?;
    let content = fs::read_to_string(&file).map_err(|e| FileError::io(&file, e))?;
    Ok(TextFile { content, version })
}

/// Какие из файлов `paths` содержат `query` без учёта регистра. Поиск по библиотеке на
/// телефоне: чтение тысяч заметок по одной через мост к странице занимает секунды, а так
/// страница читает только найденные. Нечитаемые, недоступные и слишком большие пропускаются.
#[tauri::command]
pub async fn files_containing(
    app: AppHandle,
    plugin: String,
    root: String,
    paths: Vec<String>,
    query: String,
) -> Result<Vec<String>> {
    let root = app.state::<FilesState>().root_of(&plugin, &root)?;
    let needle = query.to_lowercase();
    if needle.is_empty() {
        return Ok(Vec::new());
    }
    tauri::async_runtime::spawn_blocking(move || containing(&root, &paths, &needle))
        .await
        .map_err(|e| FileError::new(ErrorCode::Io, e.to_string()))
}

fn containing(root: &Path, paths: &[String], needle: &str) -> Vec<String> {
    paths
        .iter()
        .filter(|rel| {
            let Ok(file) = resolve_inside(root, rel) else {
                return false;
            };
            if check_size(&file).is_err() {
                return false;
            }
            fs::read(&file)
                .is_ok_and(|b| String::from_utf8_lossy(&b).to_lowercase().contains(needle))
        })
        .cloned()
        .collect()
}

/// Содержимое файла как есть (картинки для превью).
#[tauri::command]
pub fn files_read_bytes(
    state: State<FilesState>,
    plugin: String,
    root: String,
    path: String,
) -> Result<tauri::ipc::Response> {
    let file = state.resolve(&plugin, &root, &path)?;
    check_size(&file)?;
    let bytes = fs::read(&file).map_err(|e| FileError::io(&file, e))?;
    Ok(tauri::ipc::Response::new(bytes))
}

#[derive(Serialize, Debug)]
pub struct WriteResult {
    version: String,
}

/// Перезаписывает существующий файл. С `expected_version` только если файл
/// с тех пор не менялся на диске.
#[tauri::command]
pub fn files_write_text(
    state: State<FilesState>,
    plugin: String,
    root: String,
    path: String,
    content: String,
    expected_version: Option<String>,
) -> Result<WriteResult> {
    let file = state.resolve(&plugin, &root, &path)?;
    write_checked(&file, &content, expected_version.as_deref())
}

pub fn write_checked(file: &Path, content: &str, expected: Option<&str>) -> Result<WriteResult> {
    if let Some(expected) = expected {
        let current = version_of(file)?;
        if current != expected {
            return Err(FileError::new(
                ErrorCode::Conflict,
                format!("{} changed on disk", file.display()),
            ));
        }
    }
    write_atomic(file, content.as_bytes())?;
    Ok(WriteResult {
        version: version_of(file)?,
    })
}

/// Атомарная запись (`sync_client::fs::write_atomic`: временный файл, fsync, rename).
pub fn write_atomic(target: &Path, bytes: &[u8]) -> Result<()> {
    sync_client::fs::write_atomic(target, bytes).map_err(|e| {
        let code = if e.kind() == std::io::ErrorKind::NotFound {
            ErrorCode::NotFound
        } else {
            ErrorCode::Io
        };
        FileError::new(code, e.to_string())
    })
}

// ---------- создание, переименование, корзина ----------

#[derive(Serialize, Debug)]
pub struct PathResult {
    /// Новый путь относительно корня.
    path: String,
}

impl FilesState {
    /// Корень `root` плагина `plugin`, если пользователь его выбрал.
    pub fn root_of(&self, plugin: &str, root: &str) -> Result<PathBuf> {
        let root = PathBuf::from(root);
        if !self.roots.lock().unwrap().of(plugin).contains(&root) {
            return Err(FileError::new(
                ErrorCode::Denied,
                format!("folder is not in the library: {}", root.display()),
            ));
        }
        Ok(root)
    }
}

fn create_entry(root: &Path, dir: &str, name: &str, content: Option<&str>) -> Result<PathResult> {
    check_name(name)?;
    let parent = resolve_dir(root, dir)?;
    let target = parent.join(name);
    let result = match content {
        // create_new: существующий файл не затирается даже при гонке.
        Some(text) => fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&target)
            .and_then(|mut f| f.write_all(text.as_bytes())),
        None => fs::create_dir(&target),
    };
    match result {
        Ok(()) => Ok(PathResult {
            path: rel_of(root, &target),
        }),
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => Err(FileError::new(
            ErrorCode::Exists,
            format!("already exists: {name}"),
        )),
        Err(e) => Err(FileError::io(&target, e)),
    }
}

/// Новый файл в папке `dir` (`""`: корень). Существующий не перезаписывается.
#[tauri::command]
pub fn files_create_file(
    state: State<FilesState>,
    plugin: String,
    root: String,
    dir: String,
    name: String,
    content: Option<String>,
) -> Result<PathResult> {
    let root = state.root_of(&plugin, &root)?;
    create_entry(&root, &dir, &name, Some(content.as_deref().unwrap_or("")))
}

/// Аргументы `files_create_binary` в заголовке `x-nakama-args` (JSON, %-кодирование:
/// заголовки только ASCII), байты телом запроса без JSON.
#[derive(Deserialize)]
struct BinaryArgs {
    plugin: String,
    root: String,
    dir: String,
    name: String,
}

/// `%D0%9F` → байты UTF-8; `None`: испорченная последовательность.
fn percent_decode(s: &str) -> Option<String> {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            let hex = s.get(i + 1..i + 3)?;
            out.push(u8::from_str_radix(hex, 16).ok()?);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

/// Новый двоичный файл (картинка из буфера и т. п.). Существующий не перезаписывается (`exists`).
#[tauri::command]
pub fn files_create_binary(
    state: State<FilesState>,
    request: tauri::ipc::Request<'_>,
) -> Result<PathResult> {
    let invalid = |m: &str| FileError::new(ErrorCode::Io, m.to_string());
    let args: BinaryArgs = request
        .headers()
        .get("x-nakama-args")
        .and_then(|v| v.to_str().ok())
        .and_then(percent_decode)
        .and_then(|j| serde_json::from_str(&j).ok())
        .ok_or_else(|| invalid("missing x-nakama-args"))?;
    // На Android вызовы идут через postMessage (свой протокол там не принимает тело
    // POST), и байты приходят JSON-массивом чисел.
    let json_bytes;
    let bytes = match request.body() {
        tauri::ipc::InvokeBody::Raw(bytes) => bytes,
        tauri::ipc::InvokeBody::Json(value) => {
            json_bytes = serde_json::from_value::<Vec<u8>>(value.clone())
                .map_err(|_| invalid("expected bytes"))?;
            &json_bytes
        }
    };
    if bytes.len() as u64 > MAX_FILE_BYTES {
        return Err(FileError::new(
            ErrorCode::TooLarge,
            format!("larger than {MAX_FILE_BYTES} bytes"),
        ));
    }
    let root = state.root_of(&args.plugin, &args.root)?;
    check_name(&args.name)?;
    let parent = resolve_dir(&root, &args.dir)?;
    let target = parent.join(&args.name);
    match write_new(&target, bytes) {
        Ok(()) => Ok(PathResult {
            path: rel_of(&root, &target),
        }),
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => Err(FileError::new(
            ErrorCode::Exists,
            format!("already exists: {}", args.name),
        )),
        Err(e) => Err(FileError::io(&target, e)),
    }
}

/// Записать новый файл; существующий не затирается даже при гонке (`create_new`).
fn write_new(target: &Path, bytes: &[u8]) -> std::io::Result<()> {
    fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(target)
        .and_then(|mut f| f.write_all(bytes))
}

/// Имена-кандидаты: `name`, `stem 1.ext`, `stem 2.ext`, …
fn numbered(name: &str, n: usize) -> String {
    if n == 0 {
        return name.to_string();
    }
    match name.rfind('.') {
        Some(dot) if dot > 0 => format!("{} {n}{}", &name[..dot], &name[dot..]),
        _ => format!("{name} {n}"),
    }
}

#[derive(Serialize, Debug, PartialEq)]
pub struct ImportedFile {
    /// Путь копии относительно корня.
    path: String,
    /// Имя исходного файла.
    name: String,
}

/// Записать новый файл `name` в папку `parent` корня; занятое имя: `имя 1.ext`.
fn import_bytes(root: &Path, parent: &Path, name: &str, bytes: &[u8]) -> Result<ImportedFile> {
    for n in 0..1000 {
        let candidate = parent.join(numbered(name, n));
        match fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&candidate)
        {
            Ok(mut dest) => {
                if let Err(e) = dest.write_all(bytes).and_then(|_| dest.sync_all()) {
                    let _ = fs::remove_file(&candidate);
                    return Err(FileError::io(&candidate, e));
                }
                return Ok(ImportedFile {
                    path: rel_of(root, &candidate),
                    name: name.to_string(),
                });
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(FileError::io(&candidate, e)),
        }
    }
    Err(FileError::new(
        ErrorCode::Exists,
        format!("no free name for {name}"),
    ))
}

/// Скопировать файлы в папку `parent` корня; занятое имя: `имя 1.ext`. Папки пропускаются.
fn import_files(root: &Path, parent: &Path, sources: &[PathBuf]) -> Result<Vec<ImportedFile>> {
    let mut out = Vec::new();
    for source in sources {
        let meta = fs::metadata(source).map_err(|e| FileError::io(source, e))?;
        if !meta.is_file() {
            continue;
        }
        if meta.len() > MAX_IMPORT_BYTES {
            return Err(FileError::new(
                ErrorCode::TooLarge,
                format!("{}: larger than {MAX_IMPORT_BYTES} bytes", source.display()),
            ));
        }
        let name = source
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_default();
        check_name(&name)?;
        let mut done = false;
        for n in 0..1000 {
            let candidate = parent.join(numbered(&name, n));
            // Сначала занять имя (create_new), потом копировать: чужой файл не затирается.
            match fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&candidate)
            {
                Ok(mut dest) => {
                    let mut src = fs::File::open(source).map_err(|e| FileError::io(source, e))?;
                    if let Err(e) = std::io::copy(&mut src, &mut dest) {
                        let _ = fs::remove_file(&candidate);
                        return Err(FileError::io(&candidate, e));
                    }
                    out.push(ImportedFile {
                        path: rel_of(root, &candidate),
                        name: name.clone(),
                    });
                    done = true;
                    break;
                }
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
                Err(e) => return Err(FileError::io(&candidate, e)),
            }
        }
        if !done {
            return Err(FileError::new(
                ErrorCode::Exists,
                format!("no free name for {name}"),
            ));
        }
    }
    Ok(out)
}

/// Файлы, скопированные в файловом менеджере (список путей в системном буфере): копиями
/// в папку `dir` корня. Буфер читает приложение само: плагин не может подсунуть чужой путь.
/// Файлов нет, а есть картинка и задано `image_name`: она записывается PNG под этим именем
/// (занятое: `имя 1.png`). Нет ни того, ни другого (текст): пустой список.
#[tauri::command]
pub async fn files_paste_files(
    app: AppHandle,
    plugin: String,
    root: String,
    dir: String,
    image_name: Option<String>,
) -> Result<Vec<ImportedFile>> {
    let (root, parent) = {
        let state = app.state::<FilesState>();
        let root = state.root_of(&plugin, &root)?;
        let parent = resolve_dir(&root, &dir)?;
        (root, parent)
    };
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<FilesState>();
        let sources = (state.platform.clipboard_files)();
        if !sources.is_empty() {
            return import_files(&root, &parent, &sources);
        }
        let Some(name) = image_name else {
            return Ok(Vec::new());
        };
        check_name(&name)?;
        match (state.platform.clipboard_png)() {
            Some(png) => Ok(vec![import_bytes(&root, &parent, &name, &png)?]),
            None => Ok(Vec::new()),
        }
    })
    .await
    .map_err(|e| FileError::new(ErrorCode::Io, e.to_string()))?
}

#[tauri::command]
pub fn files_create_dir(
    state: State<FilesState>,
    plugin: String,
    root: String,
    dir: String,
    name: String,
) -> Result<PathResult> {
    let root = state.root_of(&plugin, &root)?;
    create_entry(&root, &dir, &name, None)
}

fn rename_entry(root: &Path, path: &str, new_name: &str) -> Result<PathResult> {
    check_name(new_name)?;
    // Путь существует и (с учётом symlink-ов) лежит внутри корня.
    resolve_inside(root, path)?;
    // Переименовываем саму запись в папке, а не цель symlink-а.
    let rel = Path::new(path);
    let parent = match rel.parent() {
        Some(p) if !p.as_os_str().is_empty() => resolve_inside(root, &p.to_string_lossy())?,
        _ => root.to_path_buf(),
    };
    let source = parent.join(rel.file_name().unwrap_or_default());
    let target = parent.join(new_name);
    if target == source {
        return Ok(PathResult {
            path: rel_of(root, &target),
        });
    }
    // Смена только регистра на регистронезависимой ФС: тот же файл, это не «уже есть».
    let same_file = fs::symlink_metadata(&target).is_ok()
        && target.canonicalize().ok().as_deref() == Some(source.as_path());
    if fs::symlink_metadata(&target).is_ok() && !same_file {
        return Err(FileError::new(
            ErrorCode::Exists,
            format!("already exists: {new_name}"),
        ));
    }
    fs::rename(&source, &target).map_err(|e| FileError::io(&source, e))?;
    Ok(PathResult {
        path: rel_of(root, &target),
    })
}

/// Переименовать файл или папку в пределах той же папки. Существующее не затирается.
#[tauri::command]
pub fn files_rename(
    state: State<FilesState>,
    plugin: String,
    root: String,
    path: String,
    new_name: String,
) -> Result<PathResult> {
    let root = state.root_of(&plugin, &root)?;
    rename_entry(&root, &path, &new_name)
}

/// Путь записи `path` в корне (сама запись, а не цель symlink-а) и путь папки назначения.
fn entry_and_dest(
    root: &Path,
    path: &str,
    dest_root: &Path,
    dest_dir: &str,
) -> Result<(PathBuf, PathBuf)> {
    resolve_inside(root, path)?;
    let rel = Path::new(path);
    let parent = match rel.parent() {
        Some(p) if !p.as_os_str().is_empty() => resolve_inside(root, &p.to_string_lossy())?,
        _ => root.to_path_buf(),
    };
    let source = parent.join(rel.file_name().unwrap_or_default());
    let dest = resolve_dir(dest_root, dest_dir)?;
    // Папку в саму себя или внутрь себя нельзя.
    if dest == source || dest.starts_with(&source) {
        return Err(FileError::new(
            ErrorCode::InvalidName,
            format!("cannot put a folder inside itself: {path}"),
        ));
    }
    Ok((source, dest))
}

/// Скопировать файл или папку целиком. Symlink-и внутри пропускаются (дерево их не показывает).
fn copy_recursive(source: &Path, target: &Path) -> std::io::Result<()> {
    let meta = fs::symlink_metadata(source)?;
    if meta.is_dir() {
        fs::create_dir(target)?;
        for entry in fs::read_dir(source)? {
            let entry = entry?;
            if entry.file_type()?.is_symlink() {
                continue;
            }
            copy_recursive(&entry.path(), &target.join(entry.file_name()))?;
        }
        Ok(())
    } else {
        // create_new: чужой файл не затирается даже при гонке.
        let mut dest = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(target)?;
        let mut src = fs::File::open(source)?;
        std::io::copy(&mut src, &mut dest)?;
        Ok(())
    }
}

fn move_entry(root: &Path, path: &str, dest_root: &Path, dest_dir: &str) -> Result<PathResult> {
    let (source, dest) = entry_and_dest(root, path, dest_root, dest_dir)?;
    let name = source.file_name().unwrap_or_default().to_owned();
    let target = dest.join(&name);
    if target == source {
        return Ok(PathResult {
            path: rel_of(dest_root, &target),
        });
    }
    if fs::symlink_metadata(&target).is_ok() {
        return Err(FileError::new(
            ErrorCode::Exists,
            format!("already exists: {}", name.to_string_lossy()),
        ));
    }
    match fs::rename(&source, &target) {
        Ok(()) => {}
        // Другая файловая система (папки библиотеки на разных дисках): копия, потом удаление.
        Err(e) if e.kind() == std::io::ErrorKind::CrossesDevices => {
            if let Err(e) = copy_recursive(&source, &target) {
                let _ = if target.is_dir() {
                    fs::remove_dir_all(&target)
                } else {
                    fs::remove_file(&target)
                };
                return Err(FileError::io(&source, e));
            }
            let removed = if source.is_dir() {
                fs::remove_dir_all(&source)
            } else {
                fs::remove_file(&source)
            };
            removed.map_err(|e| FileError::io(&source, e))?;
        }
        Err(e) => return Err(FileError::io(&source, e)),
    }
    Ok(PathResult {
        path: rel_of(dest_root, &target),
    })
}

fn copy_entry(root: &Path, path: &str, dest_root: &Path, dest_dir: &str) -> Result<PathResult> {
    let (source, dest) = entry_and_dest(root, path, dest_root, dest_dir)?;
    let name = source
        .file_name()
        .unwrap_or_default()
        .to_string_lossy()
        .into_owned();
    // Занятое имя (в том числе копия в ту же папку): «имя 1.ext», «имя 2.ext», …
    for n in 0..1000 {
        let target = dest.join(numbered(&name, n));
        if fs::symlink_metadata(&target).is_ok() {
            continue;
        }
        match copy_recursive(&source, &target) {
            Ok(()) => {
                return Ok(PathResult {
                    path: rel_of(dest_root, &target),
                });
            }
            Err(e)
                if e.kind() == std::io::ErrorKind::AlreadyExists
                    && fs::symlink_metadata(&target).is_ok()
                    && n < 999 =>
            {
                // Имя заняли между проверкой и записью: начатую копию папки не трогаем, берём следующее имя.
                continue;
            }
            Err(e) => {
                if source.is_dir() {
                    let _ = fs::remove_dir_all(&target);
                }
                return Err(FileError::io(&source, e));
            }
        }
    }
    Err(FileError::new(
        ErrorCode::Exists,
        format!("no free name for {name}"),
    ))
}

/// Переместить файл или папку в папку `dest_dir` корня `dest_root` (может быть другой папкой
/// библиотеки). Имя сохраняется; занятое: `exists`. Папку внутрь себя: `invalid_name`.
#[tauri::command]
pub async fn files_move(
    app: AppHandle,
    plugin: String,
    root: String,
    path: String,
    dest_root: String,
    dest_dir: String,
) -> Result<PathResult> {
    let (root, dest_root) = {
        let state = app.state::<FilesState>();
        (
            state.root_of(&plugin, &root)?,
            state.root_of(&plugin, &dest_root)?,
        )
    };
    tauri::async_runtime::spawn_blocking(move || move_entry(&root, &path, &dest_root, &dest_dir))
        .await
        .map_err(|e| FileError::new(ErrorCode::Io, e.to_string()))?
}

/// Скопировать файл или папку в папку `dest_dir` корня `dest_root`; занятое имя: `имя 1.ext`.
#[tauri::command]
pub async fn files_copy(
    app: AppHandle,
    plugin: String,
    root: String,
    path: String,
    dest_root: String,
    dest_dir: String,
) -> Result<PathResult> {
    let (root, dest_root) = {
        let state = app.state::<FilesState>();
        (
            state.root_of(&plugin, &root)?,
            state.root_of(&plugin, &dest_root)?,
        )
    };
    tauri::async_runtime::spawn_blocking(move || copy_entry(&root, &path, &dest_root, &dest_dir))
        .await
        .map_err(|e| FileError::new(ErrorCode::Io, e.to_string()))?
}

/// Файл или папку в корзину (можно восстановить). Сам корень удалить нельзя.
#[tauri::command]
pub async fn files_trash(app: AppHandle, plugin: String, root: String, path: String) -> Result<()> {
    let target = {
        let state = app.state::<FilesState>();
        let root = state.root_of(&plugin, &root)?;
        resolve_inside(&root, &path)?
    };
    tauri::async_runtime::spawn_blocking(move || {
        (app.state::<FilesState>().platform.trash)(&target)
            .map_err(|e| FileError::new(ErrorCode::Io, format!("{}: {e}", target.display())))
    })
    .await
    .map_err(|e| FileError::new(ErrorCode::Io, e.to_string()))?
}

/// Файл, который нельзя отдавать «программе по умолчанию»: исполняемый (бит `x`) или ярлык
/// `.desktop`: открытие запустило бы его, а не показало. Папки тоже не открываются.
pub fn launchable(path: &Path) -> std::io::Result<bool> {
    let meta = std::fs::metadata(path)?;
    if !meta.is_file() {
        return Ok(true);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if meta.permissions().mode() & 0o111 != 0 {
            return Ok(true);
        }
    }
    let ext = path.extension().and_then(|e| e.to_str()).unwrap_or("");
    Ok([
        "desktop", "exe", "bat", "cmd", "com", "msi", "app", "appimage", "sh",
    ]
    .iter()
    .any(|e| ext.eq_ignore_ascii_case(e)))
}

// ---------- наблюдение ----------

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct ChangedPayload {
    plugin_id: String,
    root: String,
    /// Изменившиеся пути относительно корня (`/`); скрытые не включаются.
    paths: Vec<String>,
}

fn rel_path(root: &Path, path: &Path) -> Option<String> {
    let rel = path.strip_prefix(root).ok()?;
    let parts: Vec<String> = rel
        .components()
        .map(|c| c.as_os_str().to_string_lossy().into_owned())
        .collect();
    if parts.iter().any(|p| p.starts_with('.')) {
        return None;
    }
    Some(parts.join("/"))
}

pub fn start_watcher<R: Runtime>(app: &AppHandle<R>) -> std::result::Result<(), String> {
    let handle = app.clone();
    let debouncer = new_debouncer(
        Duration::from_millis(300),
        None,
        move |res: DebounceEventResult| {
            let Ok(events) = res else { return };
            let changed: BTreeSet<&PathBuf> = events
                .iter()
                .filter(|e| !matches!(e.kind, EventKind::Access(_)))
                .flat_map(|e| e.paths.iter())
                .collect();
            if changed.is_empty() {
                return;
            }
            let state = handle.state::<FilesState>();
            let roots = state.roots.lock().unwrap();
            for (plugin, list) in &roots.0 {
                for root in list {
                    let paths: BTreeSet<String> =
                        changed.iter().filter_map(|p| rel_path(root, p)).collect();
                    if !paths.is_empty() {
                        let root = root.display().to_string();
                        // Синхронизация корня (если он подключён) отправит изменения.
                        (state.platform.on_change)(plugin, &root);
                        let _ = handle.emit(
                            CHANGED_EVENT,
                            ChangedPayload {
                                plugin_id: plugin.clone(),
                                root,
                                paths: paths.into_iter().collect(),
                            },
                        );
                    }
                }
            }
        },
    )
    .map_err(|e| format!("watcher: {e}"))?;
    *app.state::<FilesState>().watcher.lock().unwrap() = Some(Watcher {
        debouncer,
        watched: BTreeSet::new(),
    });
    sync_watches(app);
    Ok(())
}

/// Наблюдатель следит ровно за текущими корнями всех плагинов.
fn sync_watches<R: Runtime>(app: &AppHandle<R>) {
    let state = app.state::<FilesState>();
    let wanted = state.roots.lock().unwrap().all();
    let mut guard = state.watcher.lock().unwrap();
    let Some(w) = guard.as_mut() else {
        return;
    };
    for path in w.watched.difference(&wanted).cloned().collect::<Vec<_>>() {
        let _ = w.debouncer.unwatch(&path);
        w.watched.remove(&path);
    }
    for path in wanted.difference(&w.watched).cloned().collect::<Vec<_>>() {
        // Папки может не быть (диск отключён): попробуем снова при следующей синхронизации.
        match w.debouncer.watch(&path, RecursiveMode::Recursive) {
            Ok(()) => {
                w.watched.insert(path);
            }
            Err(e) => log::warn!("watch {}: {e}", path.display()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp() -> tempfile::TempDir {
        tempfile::tempdir().unwrap()
    }

    fn canon(dir: &tempfile::TempDir) -> PathBuf {
        dir.path().canonicalize().unwrap()
    }

    #[test]
    fn containing_ignores_case_and_skips_outside() {
        let d = tmp();
        let root = canon(&d);
        fs::create_dir(root.join("Папка")).unwrap();
        fs::write(root.join("a.md"), "Здесь ИГОЛКА в тексте").unwrap();
        fs::write(root.join("Папка/b.md"), "иголка").unwrap();
        fs::write(root.join("c.md"), "ничего").unwrap();
        let paths: Vec<String> = ["a.md", "Папка/b.md", "c.md", "нет.md", "../a.md"]
            .map(String::from)
            .to_vec();
        assert_eq!(
            containing(&root, &paths, &"Иголка".to_lowercase()),
            ["a.md", "Папка/b.md"]
        );
    }

    #[test]
    fn resolve_rejects_escapes() {
        let d = tmp();
        let root = canon(&d);
        fs::write(root.join("a.md"), "x").unwrap();
        let outside = tmp();
        fs::write(outside.path().join("secret.md"), "s").unwrap();
        std::os::unix::fs::symlink(outside.path().join("secret.md"), root.join("link.md")).unwrap();

        assert!(resolve_inside(&root, "a.md").is_ok());
        for bad in ["", "../a.md", "/etc/passwd", "./a.md", "sub/../../a.md"] {
            assert_eq!(
                resolve_inside(&root, bad).unwrap_err().code,
                ErrorCode::Denied,
                "{bad}"
            );
        }
        assert_eq!(
            resolve_inside(&root, "link.md").unwrap_err().code,
            ErrorCode::Denied
        );
        assert_eq!(
            resolve_inside(&root, "missing.md").unwrap_err().code,
            ErrorCode::NotFound
        );
    }

    #[test]
    fn import_files_numbers_names_and_skips_dirs() {
        let d = tmp();
        let root = canon(&d);
        fs::create_dir(root.join("att")).unwrap();
        fs::write(root.join("att/photo.png"), "old").unwrap();
        let src = tmp();
        let s = canon(&src);
        fs::write(s.join("photo.png"), "new").unwrap();
        fs::write(s.join("README"), "r").unwrap();
        fs::create_dir(s.join("folder")).unwrap();
        let got = import_files(
            &root,
            &root.join("att"),
            &[
                s.join("photo.png"),
                s.join("folder"),
                s.join("README"),
                s.join("photo.png"),
            ],
        )
        .unwrap();
        let paths: Vec<_> = got.iter().map(|f| f.path.as_str()).collect();
        assert_eq!(paths, ["att/photo 1.png", "att/README", "att/photo 2.png"]);
        assert_eq!(got[0].name, "photo.png");
        assert_eq!(
            fs::read_to_string(root.join("att/photo.png")).unwrap(),
            "old"
        );
        assert_eq!(
            fs::read_to_string(root.join("att/photo 1.png")).unwrap(),
            "new"
        );
        assert!(import_files(&root, &root, &[s.join("missing.png")]).is_err());
    }

    #[test]
    fn import_bytes_takes_a_free_name() {
        let d = tmp();
        let root = canon(&d);
        fs::write(root.join("Pasted image.png"), "old").unwrap();
        let got = import_bytes(&root, &root, "Pasted image.png", b"png").unwrap();
        assert_eq!(got.path, "Pasted image 1.png");
        assert_eq!(fs::read(root.join("Pasted image 1.png")).unwrap(), b"png");
        assert_eq!(fs::read(root.join("Pasted image.png")).unwrap(), b"old");
    }

    #[test]
    fn move_and_copy_entries() {
        let d = tmp();
        let root = canon(&d);
        for dir in ["a/sub", "b"] {
            fs::create_dir_all(root.join(dir)).unwrap();
        }
        fs::write(root.join("a/x.md"), "x").unwrap();
        fs::write(root.join("a/sub/y.png"), "y").unwrap();
        fs::write(root.join("b/x.md"), "other").unwrap();

        // Файл: занятое имя, exists, файл на месте.
        assert_eq!(
            move_entry(&root, "a/x.md", &root, "b").unwrap_err().code,
            ErrorCode::Exists
        );
        assert!(root.join("a/x.md").exists());
        // Копия рядом с собой и в занятую папку: с номером.
        assert_eq!(
            copy_entry(&root, "a/x.md", &root, "a").unwrap().path,
            "a/x 1.md"
        );
        assert_eq!(
            copy_entry(&root, "a/x.md", &root, "b").unwrap().path,
            "b/x 1.md"
        );
        assert_eq!(fs::read_to_string(root.join("b/x.md")).unwrap(), "other");
        // Папка целиком.
        assert_eq!(copy_entry(&root, "a", &root, "b").unwrap().path, "b/a");
        assert_eq!(fs::read_to_string(root.join("b/a/sub/y.png")).unwrap(), "y");
        assert_eq!(move_entry(&root, "a/sub", &root, "").unwrap().path, "sub");
        assert!(root.join("sub/y.png").exists() && !root.join("a/sub").exists());
        // Внутрь себя нельзя; в корень другой папки библиотеки можно.
        assert_eq!(
            move_entry(&root, "b", &root, "b/a").unwrap_err().code,
            ErrorCode::InvalidName
        );
        assert_eq!(
            copy_entry(&root, "b", &root, "b").unwrap_err().code,
            ErrorCode::InvalidName
        );
        let other = tmp();
        let root2 = canon(&other);
        assert_eq!(move_entry(&root, "sub", &root2, "").unwrap().path, "sub");
        assert!(root2.join("sub/y.png").exists() && !root.join("sub").exists());
        assert_eq!(
            move_entry(&root, "../x", &root2, "").unwrap_err().code,
            ErrorCode::Denied
        );
    }

    #[test]
    fn numbered_and_percent_decode() {
        assert_eq!(numbered("a.png", 0), "a.png");
        assert_eq!(numbered("a.tar.gz", 2), "a.tar 2.gz");
        assert_eq!(numbered("README", 1), "README 1");
        assert_eq!(numbered(".env", 1), ".env 1");
        assert_eq!(percent_decode("%D0%9F%20x").as_deref(), Some("П x"));
        assert_eq!(percent_decode("%zz"), None);
    }

    #[test]
    fn launchable_blocks_executables_and_dirs() {
        use std::os::unix::fs::PermissionsExt;
        let d = tmp();
        let root = canon(&d);
        for f in ["doc.pdf", "run.sh", "app.desktop", "tool", "Photo.PNG"] {
            fs::write(root.join(f), "x").unwrap();
        }
        fs::set_permissions(root.join("tool"), fs::Permissions::from_mode(0o755)).unwrap();
        fs::create_dir(root.join("dir")).unwrap();
        assert!(!launchable(&root.join("doc.pdf")).unwrap());
        assert!(!launchable(&root.join("Photo.PNG")).unwrap());
        for bad in ["run.sh", "app.desktop", "tool", "dir"] {
            assert!(launchable(&root.join(bad)).unwrap(), "{bad}");
        }
    }

    #[test]
    fn tree_filters_and_sorts() {
        let d = tmp();
        let root = canon(&d);
        for dir in ["docs/deep", "empty", ".git", "node_modules/pkg", "Images"] {
            fs::create_dir_all(root.join(dir)).unwrap();
        }
        for file in [
            "b.md",
            "A.MD",
            "notes.txt",
            "docs/deep/c.md",
            ".hidden.md",
            ".git/x.md",
            "node_modules/pkg/r.md",
            "Images/p.png",
        ] {
            fs::write(root.join(file), "").unwrap();
        }
        let tree = build_tree(&root, &["md".into()], false).unwrap();
        let names: Vec<&str> = tree.iter().map(|n| n.name.as_str()).collect();
        assert_eq!(names, ["docs", "A.MD", "b.md"]);
        let deep = &tree[0].children.as_ref().unwrap()[0];
        assert_eq!(deep.path, "docs/deep");
        assert_eq!(deep.children.as_ref().unwrap()[0].path, "docs/deep/c.md");

        let all = build_tree(&root, &[], false).unwrap();
        let names: Vec<&str> = all.iter().map(|n| n.name.as_str()).collect();
        assert_eq!(
            names,
            ["docs", "empty", "Images", "A.MD", "b.md", "notes.txt"]
        );

        // Только .md, но пустые папки тоже (для «Новая папка»).
        let keep = build_tree(&root, &["md".into()], true).unwrap();
        let names: Vec<&str> = keep.iter().map(|n| n.name.as_str()).collect();
        assert_eq!(names, ["docs", "empty", "Images", "A.MD", "b.md"]);
        assert!(keep[2].children.as_ref().unwrap().is_empty());
    }

    #[test]
    fn create_never_overwrites() {
        let d = tmp();
        let root = canon(&d);
        fs::create_dir(root.join("sub")).unwrap();
        assert_eq!(
            create_entry(&root, "", "a.md", Some("x")).unwrap().path,
            "a.md"
        );
        assert_eq!(
            create_entry(&root, "sub", "b.md", Some("")).unwrap().path,
            "sub/b.md"
        );
        assert_eq!(
            create_entry(&root, "sub", "new", None).unwrap().path,
            "sub/new"
        );
        assert_eq!(
            create_entry(&root, "", "a.md", Some("y")).unwrap_err().code,
            ErrorCode::Exists
        );
        assert_eq!(fs::read_to_string(root.join("a.md")).unwrap(), "x");
        assert_eq!(
            create_entry(&root, "", "sub", None).unwrap_err().code,
            ErrorCode::Exists
        );
        for bad in ["", " ", ".", "..", "a/b", "a\\b"] {
            assert_eq!(
                create_entry(&root, "", bad, None).unwrap_err().code,
                ErrorCode::InvalidName,
                "{bad:?}"
            );
        }
        assert_eq!(
            create_entry(&root, "../x", "a.md", None).unwrap_err().code,
            ErrorCode::Denied
        );
        assert_eq!(
            create_entry(&root, "missing", "a.md", None)
                .unwrap_err()
                .code,
            ErrorCode::NotFound
        );
    }

    #[test]
    fn rename_stays_in_folder_and_never_overwrites() {
        let d = tmp();
        let root = canon(&d);
        fs::create_dir_all(root.join("dir/inner")).unwrap();
        fs::write(root.join("dir/a.md"), "a").unwrap();
        fs::write(root.join("dir/b.md"), "b").unwrap();

        assert_eq!(
            rename_entry(&root, "dir/a.md", "c.md").unwrap().path,
            "dir/c.md"
        );
        assert_eq!(fs::read_to_string(root.join("dir/c.md")).unwrap(), "a");
        assert_eq!(
            rename_entry(&root, "dir/c.md", "b.md").unwrap_err().code,
            ErrorCode::Exists
        );
        assert_eq!(fs::read_to_string(root.join("dir/b.md")).unwrap(), "b");
        assert_eq!(
            rename_entry(&root, "dir/c.md", "../c.md").unwrap_err().code,
            ErrorCode::InvalidName
        );
        assert_eq!(
            rename_entry(&root, "dir/c.md", "C.md").unwrap().path,
            "dir/C.md"
        );
        assert_eq!(
            rename_entry(&root, "dir", "renamed").unwrap().path,
            "renamed"
        );
        assert!(root.join("renamed/inner").is_dir());
        assert_eq!(
            rename_entry(&root, "../x", "y").unwrap_err().code,
            ErrorCode::Denied
        );
    }

    #[test]
    fn write_keeps_permissions_and_detects_conflicts() {
        use std::os::unix::fs::PermissionsExt;
        let d = tmp();
        let file = canon(&d).join("a.md");
        fs::write(&file, "one\r\n").unwrap();
        fs::set_permissions(&file, fs::Permissions::from_mode(0o640)).unwrap();

        let v1 = version_of(&file).unwrap();
        let v2 = write_checked(&file, "two\r\n", Some(&v1)).unwrap().version;
        assert_eq!(fs::read_to_string(&file).unwrap(), "two\r\n");
        assert_eq!(
            fs::metadata(&file).unwrap().permissions().mode() & 0o777,
            0o640
        );

        // Внешняя правка между чтением и записью.
        std::thread::sleep(Duration::from_millis(10));
        fs::write(&file, "external").unwrap();
        let err = write_checked(&file, "three", Some(&v2)).unwrap_err();
        assert_eq!(err.code, ErrorCode::Conflict);
        assert_eq!(fs::read_to_string(&file).unwrap(), "external");
        // Без ожидаемой версии: перезапись.
        write_checked(&file, "forced", None).unwrap();
        assert_eq!(fs::read_to_string(&file).unwrap(), "forced");
        // Временных файлов не осталось.
        assert_eq!(fs::read_dir(d.path()).unwrap().count(), 1);
    }

    #[test]
    fn rel_paths_skip_hidden() {
        let root = Path::new("/r");
        assert_eq!(
            rel_path(root, Path::new("/r/a/b.md")).as_deref(),
            Some("a/b.md")
        );
        assert_eq!(rel_path(root, Path::new("/r/.a.md.nakama-1.tmp")), None);
        assert_eq!(rel_path(root, Path::new("/r/.git/HEAD")), None);
        assert_eq!(rel_path(root, Path::new("/other/a.md")), None);
    }
}
