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

pub fn token_name(account: &str) -> String {
    format!("token:{account}")
}

pub fn key_name(binding: &str) -> String {
    format!("key:{binding}")
}
