//! Настройки приложения и плагинов в JSON-файлах ядра (docs/plans/settings-split.md).
//!
//! Файлы: `<папка данных>/settings/app.json` (настройки приложения) и
//! `settings/plugins/<id>.json` (по плагину); ключ файла в командах: `app` или `plugins/<id>`.
//! Окно присылает новое содержимое (`settings_write`), ядро пишет его не сразу, а через
//! [`DELAY`] после последнего изменения: атомарно, прежняя версия файла в `<файл>.bak`. При выходе
//! несохранённое пишется сразу ([`SettingsState::flush`]).
//!
//! Наблюдатель за папкой (только десктоп) присылает окну правки снаружи (`settings://changed`),
//! свои записи пропускает: содержимое сверяется с последним записанным или прочитанным. Файл с
//! ошибкой разбора не применяется: предупреждение в журнале и `settings://broken`, окно работает
//! на прежних значениях.

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use notify_debouncer_full::{
    DebounceEventResult, Debouncer, RecommendedCache, new_debouncer,
    notify::{EventKind, RecommendedWatcher, RecursiveMode},
};
use serde::Serialize;
use serde_json::{Map, Value};
use tauri::{AppHandle, Emitter, Manager, Runtime, State};

/// Задержка записи после последнего изменения.
pub const DELAY: Duration = Duration::from_millis(300);
/// Правка файла снаружи: `{ key, value }`.
pub const CHANGED_EVENT: &str = "settings://changed";
/// Файл изменён снаружи, но не разобран: `{ key, error }`.
pub const BROKEN_EVENT: &str = "settings://broken";

/// Имя плагина в имени файла: латиница, цифры, `-`, `_`, `.`, не с точки.
fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && !id.starts_with('.')
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
}

/// Путь файла по ключу (`app`, `plugins/<id>`); чужой ключ: `None`.
pub fn path_of(dir: &Path, key: &str) -> Option<PathBuf> {
    if key == "app" {
        return Some(dir.join("app.json"));
    }
    let id = key.strip_prefix("plugins/")?;
    valid_id(id).then(|| dir.join("plugins").join(format!("{id}.json")))
}

/// Ключ по пути файла внутри папки настроек; `.bak`, временные и прочие файлы: `None`.
pub fn key_of(dir: &Path, path: &Path) -> Option<String> {
    let rel = path.strip_prefix(dir).ok()?;
    let parts: Vec<&str> = rel.iter().map(|p| p.to_str()).collect::<Option<_>>()?;
    match parts.as_slice() {
        ["app.json"] => Some("app".into()),
        ["plugins", file] => {
            let id = file.strip_suffix(".json")?;
            valid_id(id).then(|| format!("plugins/{id}"))
        }
        _ => None,
    }
}

/// Текст файла: JSON с отступами и переводом строки в конце (файл читают и правят руками).
pub fn render(value: &Value) -> String {
    let mut text = serde_json::to_string_pretty(value).unwrap_or_else(|_| "{}".into());
    text.push('\n');
    text
}

/// Разбор файла: только объект.
pub fn parse(text: &str) -> Result<Map<String, Value>, String> {
    match serde_json::from_str::<Value>(text) {
        Ok(Value::Object(map)) => Ok(map),
        Ok(_) => Err("not a JSON object".into()),
        Err(e) => Err(e.to_string()),
    }
}

/// Всё, что прочитано при запуске окна.
#[derive(Serialize, Debug, Default, PartialEq)]
pub struct Loaded {
    /// Разобранные файлы по ключу.
    pub files: BTreeMap<String, Value>,
    /// Файлы, которые не разобрались: ключ и причина.
    pub broken: BTreeMap<String, String>,
}

struct Queue {
    /// Ждут записи: текст и срок.
    pending: BTreeMap<String, (String, Instant)>,
    /// Последнее записанное или прочитанное содержимое: правка снаружи отличается от него.
    known: BTreeMap<String, String>,
    stop: bool,
}

struct Inner {
    dir: PathBuf,
    delay: Duration,
    queue: Mutex<Queue>,
    wake: Condvar,
}

/// Состояние настроек ядра (Tauri `State`).
pub struct SettingsState {
    inner: Arc<Inner>,
    watcher: Mutex<Option<Debouncer<RecommendedWatcher, RecommendedCache>>>,
}

/// Исход правки файла снаружи.
#[derive(Debug, PartialEq)]
pub enum External {
    /// То же, что уже известно окну (своя запись, повторное событие).
    Same,
    Changed(Value),
    Broken(String),
}

impl SettingsState {
    pub fn new(dir: PathBuf, delay: Duration) -> Self {
        Self {
            inner: Arc::new(Inner {
                dir,
                delay,
                queue: Mutex::new(Queue {
                    pending: BTreeMap::new(),
                    known: BTreeMap::new(),
                    stop: false,
                }),
                wake: Condvar::new(),
            }),
            watcher: Mutex::new(None),
        }
    }

    pub fn dir(&self) -> &Path {
        &self.inner.dir
    }

    /// Прочитать все файлы (при запуске окна). Несохранённое ещё не записано: отдаётся оно.
    pub fn load(&self) -> Loaded {
        let mut out = Loaded::default();
        let mut keys = vec!["app".to_string()];
        if let Ok(entries) = fs::read_dir(self.inner.dir.join("plugins")) {
            for e in entries.flatten() {
                if let Some(key) = key_of(&self.inner.dir, &e.path()) {
                    keys.push(key);
                }
            }
        }
        let mut q = self.inner.queue.lock().unwrap();
        for key in keys {
            let text = match q.pending.get(&key) {
                Some((text, _)) => text.clone(),
                None => {
                    let Some(path) = path_of(&self.inner.dir, &key) else {
                        continue;
                    };
                    match fs::read_to_string(&path) {
                        Ok(t) => t,
                        Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
                        Err(e) => {
                            log::warn!("settings: {}: {e}", path.display());
                            out.broken.insert(key, e.to_string());
                            continue;
                        }
                    }
                }
            };
            match parse(&text) {
                Ok(map) => {
                    q.known.insert(key.clone(), text);
                    out.files.insert(key, Value::Object(map));
                }
                Err(e) => {
                    log::warn!("settings: {key}.json is not applied: {e}");
                    out.broken.insert(key, e);
                }
            }
        }
        out
    }

    /// Новое содержимое файла от окна: запишется через `delay`, если не придёт следующее.
    pub fn put(&self, key: &str, value: &Value) -> Result<(), String> {
        if path_of(&self.inner.dir, key).is_none() {
            return Err(format!("bad settings key: {key}"));
        }
        if !value.is_object() {
            return Err("settings must be a JSON object".into());
        }
        let mut q = self.inner.queue.lock().unwrap();
        q.pending.insert(
            key.to_string(),
            (render(value), Instant::now() + self.inner.delay),
        );
        self.inner.wake.notify_all();
        Ok(())
    }

    /// Записать то, чей срок наступил к `now`; число записанных файлов.
    pub fn write_due(&self, now: Instant) -> usize {
        let mut q = self.inner.queue.lock().unwrap();
        self.inner.write_due(&mut q, now)
    }

    /// Записать всё несохранённое сейчас (выход, проверка).
    pub fn flush(&self) -> usize {
        let mut q = self.inner.queue.lock().unwrap();
        self.inner
            .write_due(&mut q, Instant::now() + Duration::from_secs(3600))
    }

    /// Файл изменился на диске: сравнить с известным. Правка снаружи отменяет несохранённое окна
    /// по этому файлу (последним правил человек).
    pub fn external(&self, key: &str, text: &str) -> External {
        let mut q = self.inner.queue.lock().unwrap();
        if q.known.get(key).is_some_and(|k| k == text) {
            return External::Same;
        }
        match parse(text) {
            Ok(map) => {
                if q.pending.remove(key).is_some() {
                    log::info!("settings: {key}.json changed outside, unsaved changes dropped");
                }
                q.known.insert(key.to_string(), text.to_string());
                External::Changed(Value::Object(map))
            }
            Err(e) => External::Broken(e),
        }
    }

    /// Фоновая запись по сроку.
    pub fn start_writer(&self) {
        let inner = self.inner.clone();
        std::thread::Builder::new()
            .name("settings-writer".into())
            .spawn(move || {
                let mut q = inner.queue.lock().unwrap();
                loop {
                    if q.stop {
                        break;
                    }
                    let next = q.pending.values().map(|(_, at)| *at).min();
                    let now = Instant::now();
                    match next {
                        None => q = inner.wake.wait(q).unwrap(),
                        Some(at) if at <= now => {
                            inner.write_due(&mut q, now);
                        }
                        Some(at) => q = inner.wake.wait_timeout(q, at - now).unwrap().0,
                    }
                }
            })
            .expect("settings writer thread");
    }

    /// Остановить фоновую запись (после `flush`).
    pub fn stop(&self) {
        self.inner.queue.lock().unwrap().stop = true;
        self.inner.wake.notify_all();
    }
}

impl Inner {
    fn write_due(&self, q: &mut Queue, now: Instant) -> usize {
        let due: Vec<String> = q
            .pending
            .iter()
            .filter(|(_, (_, at))| *at <= now)
            .map(|(k, _)| k.clone())
            .collect();
        let mut written = 0;
        for key in due {
            let Some((text, _)) = q.pending.remove(&key) else {
                continue;
            };
            match write_file(&self.dir, &key, &text) {
                Ok(changed) => {
                    written += usize::from(changed);
                    q.known.insert(key, text);
                }
                Err(e) => log::error!("settings: write {key}.json: {e}"),
            }
        }
        written
    }
}

/// Записать файл: прежнюю версию в `<файл>.bak`, новую атомарно. То же содержимое не пишется.
pub fn write_file(dir: &Path, key: &str, text: &str) -> Result<bool, String> {
    let path = path_of(dir, key).ok_or_else(|| format!("bad settings key: {key}"))?;
    let previous = fs::read(&path).ok();
    if previous.as_deref() == Some(text.as_bytes()) {
        return Ok(false);
    }
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("{}: {e}", parent.display()))?;
    }
    if let Some(prev) = previous {
        let mut bak = path.clone().into_os_string();
        bak.push(".bak");
        sync_client::fs::write_atomic(Path::new(&bak), &prev).map_err(|e| e.to_string())?;
    }
    sync_client::fs::write_atomic(&path, text.as_bytes()).map_err(|e| e.to_string())?;
    Ok(true)
}

#[derive(Serialize, Clone)]
struct ChangedPayload {
    key: String,
    value: Value,
}

#[derive(Serialize, Clone)]
struct BrokenPayload {
    key: String,
    error: String,
}

/// Завести состояние: папка `<данные>/settings`, фоновая запись; `watch`: наблюдатель (десктоп).
pub fn setup<R: Runtime>(app: &AppHandle<R>, watch: bool) -> Result<(), String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join("settings");
    fs::create_dir_all(dir.join("plugins")).map_err(|e| format!("{}: {e}", dir.display()))?;
    let state = SettingsState::new(dir, DELAY);
    state.start_writer();
    app.manage(state);
    if watch && let Err(e) = start_watcher(app) {
        log::warn!("settings watcher disabled: {e}");
    }
    Ok(())
}

/// Выход из приложения: записать несохранённое.
pub fn shutdown<R: Runtime>(app: &AppHandle<R>) {
    if let Some(state) = app.try_state::<SettingsState>() {
        state.flush();
        state.stop();
    }
}

fn start_watcher<R: Runtime>(app: &AppHandle<R>) -> Result<(), String> {
    let handle = app.clone();
    let mut debouncer = new_debouncer(
        Duration::from_millis(200),
        None,
        move |res: DebounceEventResult| {
            let Ok(events) = res else { return };
            let state = handle.state::<SettingsState>();
            let mut keys: Vec<String> = events
                .iter()
                .filter(|e| !matches!(e.kind, EventKind::Access(_)))
                .flat_map(|e| e.paths.iter())
                .filter_map(|p| key_of(state.dir(), p))
                .collect();
            keys.sort();
            keys.dedup();
            for key in keys {
                let Some(path) = path_of(state.dir(), &key) else {
                    continue;
                };
                // Удалённый файл не применяется: окно остаётся на своих значениях.
                let Ok(text) = fs::read_to_string(&path) else {
                    continue;
                };
                match state.external(&key, &text) {
                    External::Same => {}
                    External::Changed(value) => {
                        log::info!("settings: {key}.json changed outside, applied");
                        let _ = handle.emit(CHANGED_EVENT, ChangedPayload { key, value });
                    }
                    External::Broken(error) => {
                        log::warn!("settings: {key}.json is not applied: {error}");
                        let _ = handle.emit(BROKEN_EVENT, BrokenPayload { key, error });
                    }
                }
            }
        },
    )
    .map_err(|e| format!("watcher: {e}"))?;
    let state = app.state::<SettingsState>();
    debouncer
        .watch(state.dir(), RecursiveMode::Recursive)
        .map_err(|e| format!("watch {}: {e}", state.dir().display()))?;
    *state.watcher.lock().unwrap() = Some(debouncer);
    Ok(())
}

// ---------- команды ----------

#[tauri::command]
pub fn settings_load(state: State<SettingsState>) -> Loaded {
    state.load()
}

#[tauri::command]
pub fn settings_write(
    state: State<SettingsState>,
    key: String,
    value: Value,
) -> Result<(), String> {
    state.put(&key, &value)
}

/// Записать несохранённое сейчас (e2e, перед перезагрузкой окна).
#[tauri::command]
pub fn settings_flush(state: State<SettingsState>) -> usize {
    state.flush()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn state(dir: &Path) -> SettingsState {
        SettingsState::new(dir.to_path_buf(), Duration::from_millis(300))
    }

    fn read(dir: &Path, name: &str) -> String {
        fs::read_to_string(dir.join(name)).unwrap()
    }

    #[test]
    fn keys_and_paths() {
        let d = Path::new("/data/settings");
        assert_eq!(path_of(d, "app").unwrap(), d.join("app.json"));
        assert_eq!(
            path_of(d, "plugins/markdown-library").unwrap(),
            d.join("plugins/markdown-library.json")
        );
        for bad in [
            "plugins/../x",
            "plugins/.x",
            "plugins/",
            "plugins/a/b",
            "x",
            "../app",
        ] {
            assert!(path_of(d, bad).is_none(), "{bad}");
        }
        assert_eq!(key_of(d, &d.join("app.json")).as_deref(), Some("app"));
        assert_eq!(
            key_of(d, &d.join("plugins/git.json")).as_deref(),
            Some("plugins/git")
        );
        for other in [
            "app.json.bak",
            "plugins/git.json.bak",
            ".app.json.nakama-1-0.tmp",
            "plugins/.git.json.nakama-1-0.tmp",
            "plugins/x/y.json",
        ] {
            assert!(key_of(d, &d.join(other)).is_none(), "{other}");
        }
    }

    #[test]
    fn writes_after_delay_only_last_value() {
        let t = tempfile::tempdir().unwrap();
        let s = state(t.path());
        s.put("app", &json!({"theme": "dark"})).unwrap();
        s.put("app", &json!({"theme": "light"})).unwrap();
        // Срок не наступил: файла нет.
        assert_eq!(s.write_due(Instant::now()), 0);
        assert!(!t.path().join("app.json").exists());
        // Наступил: одна запись, последнее значение.
        assert_eq!(s.write_due(Instant::now() + Duration::from_secs(1)), 1);
        assert_eq!(read(t.path(), "app.json"), "{\n  \"theme\": \"light\"\n}\n");
        // Первой записи: .bak нет.
        assert!(!t.path().join("app.json.bak").exists());
    }

    #[test]
    fn bak_keeps_previous_version() {
        let t = tempfile::tempdir().unwrap();
        let s = state(t.path());
        s.put("plugins/git", &json!({"a": 1})).unwrap();
        s.flush();
        s.put("plugins/git", &json!({"a": 2})).unwrap();
        s.flush();
        assert_eq!(read(t.path(), "plugins/git.json"), "{\n  \"a\": 2\n}\n");
        assert_eq!(read(t.path(), "plugins/git.json.bak"), "{\n  \"a\": 1\n}\n");
        // То же содержимое: файл и .bak не трогаются.
        s.put("plugins/git", &json!({"a": 2})).unwrap();
        assert_eq!(s.flush(), 0);
        assert_eq!(read(t.path(), "plugins/git.json.bak"), "{\n  \"a\": 1\n}\n");
    }

    #[test]
    fn rejects_bad_key_and_non_object() {
        let t = tempfile::tempdir().unwrap();
        let s = state(t.path());
        assert!(s.put("plugins/../evil", &json!({})).is_err());
        assert!(s.put("app", &json!([1])).is_err());
    }

    #[test]
    fn load_reports_broken_and_skips_other_files() {
        let t = tempfile::tempdir().unwrap();
        fs::create_dir_all(t.path().join("plugins")).unwrap();
        fs::write(t.path().join("app.json"), "{\"theme\": \"dark\"}").unwrap();
        fs::write(t.path().join("plugins/git.json"), "{\"a\": ").unwrap();
        fs::write(t.path().join("plugins/agents.json"), "[1]").unwrap();
        fs::write(t.path().join("plugins/terminal.json.bak"), "{}").unwrap();
        fs::write(t.path().join("plugins/readme.txt"), "x").unwrap();
        let s = state(t.path());
        let loaded = s.load();
        assert_eq!(loaded.files.keys().collect::<Vec<_>>(), ["app"]);
        assert_eq!(loaded.files["app"], json!({"theme": "dark"}));
        assert_eq!(
            loaded.broken.keys().collect::<Vec<_>>(),
            ["plugins/agents", "plugins/git"]
        );
    }

    #[test]
    fn load_returns_unsaved_value() {
        let t = tempfile::tempdir().unwrap();
        let s = state(t.path());
        s.put("app", &json!({"theme": "dark"})).unwrap();
        assert_eq!(s.load().files["app"], json!({"theme": "dark"}));
    }

    #[test]
    fn external_change_skips_own_writes() {
        let t = tempfile::tempdir().unwrap();
        let s = state(t.path());
        s.put("app", &json!({"theme": "dark"})).unwrap();
        s.flush();
        // Событие о своей записи.
        assert_eq!(
            s.external("app", &read(t.path(), "app.json")),
            External::Same
        );
        // Правка руками.
        assert_eq!(
            s.external("app", "{\"theme\": \"light\"}"),
            External::Changed(json!({"theme": "light"}))
        );
        // Повтор того же события.
        assert_eq!(s.external("app", "{\"theme\": \"light\"}"), External::Same);
        // Ошибка разбора: не применяется и не запоминается.
        assert!(matches!(
            s.external("app", "{\"theme\": "),
            External::Broken(_)
        ));
        assert!(matches!(
            s.external("app", "{\"theme\": "),
            External::Broken(_)
        ));
    }

    #[test]
    fn external_change_drops_unsaved() {
        let t = tempfile::tempdir().unwrap();
        let s = state(t.path());
        s.put("app", &json!({"theme": "dark"})).unwrap();
        assert!(matches!(
            s.external("app", "{\"theme\": \"light\"}"),
            External::Changed(_)
        ));
        assert_eq!(s.flush(), 0);
        assert!(!t.path().join("app.json").exists());
    }

    #[test]
    fn writer_thread_writes_after_delay() {
        let t = tempfile::tempdir().unwrap();
        let s = SettingsState::new(t.path().to_path_buf(), Duration::from_millis(50));
        s.start_writer();
        s.put("app", &json!({"x": 1})).unwrap();
        let path = t.path().join("app.json");
        let start = Instant::now();
        while !path.exists() && start.elapsed() < Duration::from_secs(5) {
            std::thread::sleep(Duration::from_millis(10));
        }
        assert_eq!(read(t.path(), "app.json"), "{\n  \"x\": 1\n}\n");
        s.stop();
    }
}
