//! Токены устройств и ключи шифрованных хранилищ в системном хранилище секретов
//! (Secret Service: KWallet/ksecretd, GNOME Keyring), а не в файлах папки данных.
//!
//! Имя записи включает папку данных приложения: у отдельного профиля
//! (`XDG_DATA_HOME` для e2e) свои записи, основной профиль они не трогают.

use std::collections::HashMap;
use std::sync::Mutex;

#[cfg(feature = "keyring")]
const SERVICE: &str = "nakama-sync";

pub trait Secrets: Send + Sync {
    fn get(&self, name: &str) -> Result<Option<String>, String>;
    fn set(&self, name: &str, value: &str) -> Result<(), String>;
    fn delete(&self, name: &str) -> Result<(), String>;
}

/// Системное хранилище секретов (возможность `keyring`; на Android свой бэкенд).
#[cfg(feature = "keyring")]
pub struct Keyring {
    service: &'static str,
    /// Префикс имён: папка данных приложения.
    scope: String,
}

#[cfg(feature = "keyring")]
impl Keyring {
    pub fn new(scope: &str) -> Self {
        Self::with_service(SERVICE, scope)
    }

    /// Свой сервис (терминал: `nakama-ssh`), те же правила имён.
    pub fn with_service(service: &'static str, scope: &str) -> Self {
        Self {
            service,
            scope: scope.to_string(),
        }
    }

    fn entry(&self, name: &str) -> Result<keyring::Entry, String> {
        keyring::Entry::new(self.service, &format!("{}:{name}", self.scope))
            .map_err(|e| e.to_string())
    }
}

#[cfg(feature = "keyring")]
impl Secrets for Keyring {
    fn get(&self, name: &str) -> Result<Option<String>, String> {
        match self.entry(name)?.get_password() {
            Ok(v) => Ok(Some(v)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(e) => Err(format!("хранилище секретов: {e}")),
        }
    }

    fn set(&self, name: &str, value: &str) -> Result<(), String> {
        self.entry(name)?
            .set_password(value)
            .map_err(|e| format!("хранилище секретов: {e}"))
    }

    fn delete(&self, name: &str) -> Result<(), String> {
        match self.entry(name)?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(e) => Err(format!("хранилище секретов: {e}")),
        }
    }
}

/// Секреты в памяти (тесты).
#[derive(Default)]
pub struct Memory(Mutex<HashMap<String, String>>);

impl Secrets for Memory {
    fn get(&self, name: &str) -> Result<Option<String>, String> {
        Ok(self.0.lock().unwrap().get(name).cloned())
    }

    fn set(&self, name: &str, value: &str) -> Result<(), String> {
        self.0.lock().unwrap().insert(name.into(), value.into());
        Ok(())
    }

    fn delete(&self, name: &str) -> Result<(), String> {
        self.0.lock().unwrap().remove(name);
        Ok(())
    }
}

/// Секреты в файле JSON (хост без Secret Service, `nakama-host`): права файла 0600, папки
/// 0700; запись атомарная (временный файл с теми же правами и переименование). Файл читается
/// при каждом обращении: другой процесс с тем же файлом видит свежие значения. `prefix`
/// разделяет записи разных служб в одном файле (`sync`, `hermes`); клоны делят один замок.
#[derive(Clone)]
pub struct FileSecrets {
    file: std::sync::Arc<(std::path::PathBuf, Mutex<()>)>,
    prefix: String,
}

impl FileSecrets {
    pub fn new(file: &std::path::Path, prefix: &str) -> Self {
        Self {
            file: std::sync::Arc::new((file.to_path_buf(), Mutex::new(()))),
            prefix: prefix.to_string(),
        }
    }

    /// Тот же файл и замок, другой префикс имён.
    pub fn with_prefix(&self, prefix: &str) -> Self {
        Self {
            file: self.file.clone(),
            prefix: prefix.to_string(),
        }
    }

    fn key(&self, name: &str) -> String {
        format!("{}:{name}", self.prefix)
    }

    fn load(path: &std::path::Path) -> Result<std::collections::BTreeMap<String, String>, String> {
        match std::fs::read(path) {
            Ok(bytes) => serde_json::from_slice(&bytes)
                .map_err(|e| format!("файл секретов {}: {e}", path.display())),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Default::default()),
            Err(e) => Err(format!("файл секретов {}: {e}", path.display())),
        }
    }

    fn save(
        path: &std::path::Path,
        map: &std::collections::BTreeMap<String, String>,
    ) -> Result<(), String> {
        use std::io::Write as _;
        #[cfg(unix)]
        use std::os::unix::fs::{OpenOptionsExt as _, PermissionsExt as _};
        let err = |e: std::io::Error| format!("файл секретов {}: {e}", path.display());
        let dir = path
            .parent()
            .ok_or_else(|| format!("файл секретов {}: нет папки", path.display()))?;
        std::fs::create_dir_all(dir).map_err(err)?;
        #[cfg(unix)]
        std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700)).map_err(err)?;
        let tmp = dir.join(format!(".secrets.{}.tmp", std::process::id()));
        let text = serde_json::to_vec_pretty(map).map_err(|e| e.to_string())?;
        let result = (|| {
            let mut opts = std::fs::OpenOptions::new();
            opts.write(true).create(true).truncate(true);
            #[cfg(unix)]
            opts.mode(0o600);
            let mut f = opts.open(&tmp)?;
            #[cfg(unix)]
            f.set_permissions(std::fs::Permissions::from_mode(0o600))?;
            f.write_all(&text)?;
            f.sync_all()?;
            std::fs::rename(&tmp, path)
        })();
        if result.is_err() {
            let _ = std::fs::remove_file(&tmp);
        }
        result.map_err(err)
    }

    fn update(
        &self,
        f: impl FnOnce(&mut std::collections::BTreeMap<String, String>) -> bool,
    ) -> Result<(), String> {
        let (path, lock) = &*self.file;
        let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
        let mut map = Self::load(path)?;
        if f(&mut map) {
            Self::save(path, &map)?;
        }
        Ok(())
    }
}

impl Secrets for FileSecrets {
    fn get(&self, name: &str) -> Result<Option<String>, String> {
        let (path, lock) = &*self.file;
        let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
        Ok(Self::load(path)?.remove(&self.key(name)))
    }

    fn set(&self, name: &str, value: &str) -> Result<(), String> {
        let key = self.key(name);
        self.update(|map| {
            map.insert(key, value.to_string());
            true
        })
    }

    fn delete(&self, name: &str) -> Result<(), String> {
        let key = self.key(name);
        self.update(|map| map.remove(&key).is_some())
    }
}

pub fn token_name(account: &str) -> String {
    format!("token:{account}")
}

pub fn key_name(binding: &str) -> String {
    format!("key:{binding}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn file_secrets_keep_values_private_and_separate() {
        use std::os::unix::fs::PermissionsExt as _;
        let tmp = tempfile::tempdir().unwrap();
        let file = tmp.path().join("data").join("secrets.json");
        let sync = FileSecrets::new(&file, "sync");
        let hermes = sync.with_prefix("hermes");
        assert_eq!(sync.get("token:a").unwrap(), None);
        sync.set("token:a", "t1").unwrap();
        hermes.set("token:a", "h1").unwrap();
        assert_eq!(sync.get("token:a").unwrap().as_deref(), Some("t1"));
        assert_eq!(hermes.get("token:a").unwrap().as_deref(), Some("h1"));
        // Другой экземпляр с тем же файлом (другой процесс) видит записанное.
        let other = FileSecrets::new(&file, "sync");
        assert_eq!(other.get("token:a").unwrap().as_deref(), Some("t1"));
        let mode = |p: &std::path::Path| std::fs::metadata(p).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode(&file), 0o600);
        assert_eq!(mode(file.parent().unwrap()), 0o700);
        sync.delete("token:a").unwrap();
        sync.delete("token:a").unwrap();
        assert_eq!(sync.get("token:a").unwrap(), None);
        assert_eq!(hermes.get("token:a").unwrap().as_deref(), Some("h1"));
        // Временных файлов не осталось.
        let names: Vec<_> = std::fs::read_dir(file.parent().unwrap())
            .unwrap()
            .map(|e| e.unwrap().file_name().into_string().unwrap())
            .collect();
        assert_eq!(names, ["secrets.json"]);
    }
}
