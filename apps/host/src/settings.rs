//! Настройки и состояние логики плагина agents в JSON-файлах папки данных хоста.
//!
//! Тот же формат, что у окна: `settings/plugins/agents.json` (настройки плагина, плоский
//! объект ключей) и `state/agents.json` (состояние вида: журнал связи с телефоном, обработанные
//! команды, модели агентов). Единственный писатель: процесс, который держит документ (служба или
//! командная строка без службы). Логика JS меняет ключи по одному (`settings_set`), командная
//! строка через сокет службы тоже: правки друг друга не затираются. Запись атомарная, не чаще
//! раза в `DELAY` (после выхода несохранённое пишется сразу, `flush`).

use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde_json::{Map, Value};

/// Пауза записи после изменения.
pub const DELAY: Duration = Duration::from_millis(300);

pub struct Doc {
    path: PathBuf,
    inner: Mutex<Inner>,
}

struct Inner {
    map: Map<String, Value>,
    /// Когда изменено и ещё не записано.
    dirty: Option<Instant>,
}

impl Doc {
    /// Прочитать файл; нет файла: пустой документ. Битый файл: ошибка (не затирать правку
    /// пользователя пустым документом).
    pub fn open(path: &Path) -> Result<Self, String> {
        let map = match std::fs::read_to_string(path) {
            Ok(text) => match serde_json::from_str::<Value>(&text) {
                Ok(Value::Object(map)) => map,
                Ok(_) => return Err(format!("{}: не объект JSON", path.display())),
                Err(e) => return Err(format!("{}: {e}", path.display())),
            },
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Map::new(),
            Err(e) => return Err(format!("{}: {e}", path.display())),
        };
        Ok(Self {
            path: path.to_path_buf(),
            inner: Mutex::new(Inner { map, dirty: None }),
        })
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn all(&self) -> Map<String, Value> {
        self.lock().map.clone()
    }

    pub fn get(&self, key: &str) -> Option<Value> {
        self.lock().map.get(key).cloned()
    }

    /// Значение ключа; `None`: удалить ключ. Ответ: изменилось ли.
    pub fn set(&self, key: &str, value: Option<Value>) -> bool {
        let mut inner = self.lock();
        let changed = match value {
            Some(v) => {
                inner.map.get(key) != Some(&v) && {
                    inner.map.insert(key.to_string(), v);
                    true
                }
            }
            None => inner.map.remove(key).is_some(),
        };
        if changed && inner.dirty.is_none() {
            inner.dirty = Some(Instant::now());
        }
        changed
    }

    /// Записать, если изменено не раньше чем `DELAY` назад (или `now`: сразу).
    pub fn write_due(&self, now: bool) -> Result<bool, String> {
        let mut inner = self.lock();
        let Some(since) = inner.dirty else {
            return Ok(false);
        };
        if !now && since.elapsed() < DELAY {
            return Ok(false);
        }
        let mut text = serde_json::to_string_pretty(&Value::Object(inner.map.clone()))
            .map_err(|e| e.to_string())?;
        text.push('\n');
        if let Some(dir) = self.path.parent() {
            std::fs::create_dir_all(dir).map_err(|e| format!("{}: {e}", dir.display()))?;
        }
        sync_client::fs::write_atomic(&self.path, text.as_bytes()).map_err(|e| e.to_string())?;
        inner.dirty = None;
        Ok(true)
    }

    pub fn flush(&self) -> Result<bool, String> {
        self.write_due(true)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn keys_change_one_by_one_and_file_is_pretty() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("settings/plugins/agents.json");
        let doc = Doc::open(&path).unwrap();
        assert!(doc.all().is_empty());
        assert!(doc.set("phone.allProjects", Some(json!(true))));
        assert!(!doc.set("phone.allProjects", Some(json!(true))));
        assert!(doc.set("timeFormat", Some(json!("24h"))));
        // Пауза записи ещё не прошла: файла нет.
        assert!(!doc.write_due(false).unwrap());
        assert!(!path.exists());
        assert!(doc.flush().unwrap());
        assert!(!doc.flush().unwrap());
        let text = std::fs::read_to_string(&path).unwrap();
        assert!(text.ends_with("}\n") && text.contains("\n  \"phone.allProjects\": true"));
        assert!(doc.set("timeFormat", None));
        doc.flush().unwrap();
        let again = Doc::open(&path).unwrap();
        assert_eq!(
            Value::Object(again.all()),
            json!({"phone.allProjects": true})
        );
    }

    #[test]
    fn broken_file_is_an_error_and_stays() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("agents.json");
        std::fs::write(&path, "{ broken").unwrap();
        assert!(Doc::open(&path).is_err());
        std::fs::write(&path, "[1]").unwrap();
        assert!(Doc::open(&path).is_err());
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "[1]");
    }
}
