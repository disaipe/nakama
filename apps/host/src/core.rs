//! Ядро хоста: состояние синхронизации (`sync-client`), агентов ACP (`nakama-acp`), Hermes
//! (`nakama-hermes`), секреты в файле, настройки плагина agents и связь с логикой JS (`Js`).
//!
//! Одно ядро на папку данных: его держит служба (`run`); командная строка без службы открывает
//! своё (`Core::open` без фоновых потоков), а при работающей службе шлёт операции в её сокет
//! (`socket.rs`), и их выполняет то же ядро службы (`ops.rs`).

use std::collections::HashMap;
use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::process::ChildStdin;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use nakama_acp::AgentsState;
use nakama_hermes::HermesState;
use serde_json::{Value, json};
use sync_client::Manager;
use sync_client::live::LiveHandle;
use sync_client::secrets::FileSecrets;

use crate::settings::Doc;

/// Плагин, от имени которого работает логика (записи агентов, канал компаньона, настройки).
pub const PLUGIN: &str = "agents";

/// Связь с процессом Node: строки JSON в его stdin. Поколение меняется с каждым запуском Node:
/// каналы событий прежнего процесса (агенты, установка) новому не пишут.
#[derive(Clone, Default)]
pub struct Js {
    inner: Arc<Mutex<Option<(u64, ChildStdin)>>>,
    generation: Arc<AtomicU64>,
}

impl Js {
    /// Новый процесс Node: его stdin и номер поколения.
    pub fn attach(&self, stdin: ChildStdin) -> u64 {
        let g = self.generation.fetch_add(1, Ordering::SeqCst) + 1;
        *self.lock() = Some((g, stdin));
        g
    }

    pub fn detach(&self) {
        *self.lock() = None;
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Option<(u64, ChildStdin)>> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Послать строку текущему процессу; `false`: Node нет или запись не удалась.
    pub fn send(&self, value: &Value) -> bool {
        self.send_to(None, value)
    }

    /// Послать, только если Node того же поколения (`None`: любому).
    pub fn send_to(&self, generation: Option<u64>, value: &Value) -> bool {
        let mut line = match serde_json::to_vec(value) {
            Ok(v) => v,
            Err(_) => return false,
        };
        line.push(b'\n');
        let mut guard = self.lock();
        let Some((g, stdin)) = guard.as_mut() else {
            return false;
        };
        if generation.is_some_and(|want| want != *g) {
            return false;
        }
        stdin.write_all(&line).and_then(|_| stdin.flush()).is_ok()
    }

    /// Событие ядра для логики: `{ev, …}`.
    pub fn event(&self, ev: &str, data: Value) -> bool {
        self.send(&json!({ "ev": ev, "data": data }))
    }
}

pub struct Core {
    pub data: PathBuf,
    pub manager: Arc<Manager>,
    pub agents: AgentsState,
    pub hermes: HermesState,
    /// Настройки плагина (`settings/plugins/agents.json`) и состояние вида (`state/agents.json`).
    pub settings: Doc,
    pub state: Doc,
    pub js: Js,
    /// Слушатели живого канала по плагину (`companion_live_listen`).
    pub live: Mutex<HashMap<String, LiveHandle>>,
}

/// Папка данных по умолчанию: `$XDG_DATA_HOME/nakama-host` или `~/.local/share/nakama-host`.
pub fn default_data_dir() -> Option<PathBuf> {
    let xdg = std::env::var_os("XDG_DATA_HOME")
        .map(PathBuf::from)
        .filter(|p| p.is_absolute());
    let base = xdg.or_else(|| {
        std::env::var_os("HOME")
            .map(PathBuf::from)
            .filter(|p| p.is_absolute())
            .map(|h| h.join(".local/share"))
    })?;
    Some(base.join("nakama-host"))
}

/// Папка данных с правами 0700 (секреты, сокет).
pub fn ensure_private_dir(dir: &Path) -> Result<(), String> {
    use std::os::unix::fs::PermissionsExt as _;
    std::fs::create_dir_all(dir).map_err(|e| format!("{}: {e}", dir.display()))?;
    std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700))
        .map_err(|e| format!("{}: {e}", dir.display()))
}

impl Core {
    /// Открыть ядро папки данных. `service`: фоновые потоки синхронизации (служба); командная
    /// строка без службы работает без них.
    pub fn open(data: &Path, service: bool) -> Result<Arc<Self>, String> {
        ensure_private_dir(data)?;
        let secrets = FileSecrets::new(&data.join("secrets.json"), "sync");
        let js = Js::default();
        let emit_js = js.clone();
        let manager = Manager::with_threads(
            &data.join("sync"),
            Box::new(secrets.clone()),
            // Корзины на сервере нет: канал компаньона удаляет файлы сразу (как у телефона).
            Box::new(|path| std::fs::remove_file(path)),
            Box::new(move |status| {
                if let Ok(v) = serde_json::to_value(status) {
                    emit_js.event("sync", v);
                }
            }),
            service,
        )
        .map_err(|e| e.message)?;
        if service && let Err(e) = manager.start() {
            log::warn!("sync: {}", e.message);
        }
        let agents = AgentsState::open(data, None)?;
        let hermes = HermesState::open(data, Arc::new(secrets.with_prefix("hermes")), None)?;
        let settings = Doc::open(&data.join("settings/plugins").join(format!("{PLUGIN}.json")))?;
        let state = Doc::open(&data.join("state").join(format!("{PLUGIN}.json")))?;
        Ok(Arc::new(Self {
            data: data.to_path_buf(),
            manager,
            agents,
            hermes,
            settings,
            state,
            js,
            live: Mutex::new(HashMap::new()),
        }))
    }

    /// Настройки изменились не из JS (командная строка): новые значения логике.
    pub fn settings_changed(&self, keys: &[&str]) {
        let mut data = serde_json::Map::new();
        for k in keys {
            data.insert(k.to_string(), self.settings.get(k).unwrap_or(Value::Null));
        }
        self.js.event("settings", Value::Object(data));
    }

    /// Записать несохранённые настройки (выход, командная строка).
    pub fn flush(&self) {
        for doc in [&self.settings, &self.state] {
            if let Err(e) = doc.flush() {
                log::warn!("settings: {e}");
            }
        }
    }

    /// Имя хоста для телефона: имя устройства подключения канала (`connect --name`), иначе
    /// первого подключения, иначе имя компьютера.
    pub fn host_name(&self) -> String {
        let accounts = self.manager.accounts().unwrap_or_default();
        let channel = self
            .manager
            .companion_status(PLUGIN)
            .ok()
            .flatten()
            .map(|s| s.account);
        accounts
            .iter()
            .find(|a| Some(&a.id) == channel.as_ref())
            .or(accounts.first())
            .map(|a| a.device_name.clone())
            .filter(|n| !n.trim().is_empty())
            .unwrap_or_else(machine_name)
    }

    /// Выход службы: агенты завершаются (как при закрытии окна), соединения Hermes закрываются,
    /// слушатели живого канала останавливаются, настройки записываются.
    pub fn shutdown(&self) {
        self.live.lock().unwrap_or_else(|e| e.into_inner()).clear();
        self.hermes.disconnect(PLUGIN, None);
        self.agents.shutdown();
        self.flush();
    }
}

/// Имя компьютера (`/etc/hostname`), как подпись устройства по умолчанию у окна.
pub fn machine_name() -> String {
    ["/etc/hostname", "/proc/sys/kernel/hostname"]
        .iter()
        .find_map(|f| std::fs::read_to_string(f).ok())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "nakama-host".into())
}
