//! Записи агентов плагина и одобрение программы (решения 6, 9 плана `docs/plans/agent-chat.md`).
//!
//! Запись принадлежит плагину: он создаёт и меняет её, но запускает ядро и только одобренное
//! пользователем. Отпечаток: путь к программе (найденный в `PATH`), аргументы и путь файла
//! окружения; название не входит. Любое изменение запуска требует нового одобрения.
//! Файл: `<app_data_dir>/acp.json`.

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

use super::{AgentError, ErrorCode, Result};
use sync_client::fs::write_atomic;

/// Запись агента. Пустой `id` при сохранении: новая запись.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentRecord {
    #[serde(default)]
    pub id: String,
    pub name: String,
    /// Программа: абсолютный путь, `~/…` или имя из `PATH`.
    pub command: String,
    #[serde(default)]
    pub args: Vec<String>,
    /// Файл окружения (абсолютный путь или `~/…`); пусто: без него.
    #[serde(default)]
    pub env_file: String,
    /// Агент каталога, поставивший запись (`catalog.rs`); ставит только ядро.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
}

/// Запись для плагина и диалога одобрения.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentInfo {
    #[serde(flatten)]
    pub record: AgentRecord,
    /// Найденная программа; `None`: не найдена.
    pub program: Option<String>,
    pub approved: bool,
    /// Отпечаток запуска (для одобрения; плагину обёртка его не отдаёт).
    pub fingerprint: Option<String>,
}

#[derive(Default, Serialize, Deserialize)]
struct Store {
    /// Записи по id плагина.
    #[serde(default)]
    plugins: BTreeMap<String, Vec<AgentRecord>>,
    #[serde(default)]
    approved: BTreeSet<String>,
}

pub struct Registry {
    store: Mutex<Store>,
    file: PathBuf,
}

fn invalid(m: &str) -> AgentError {
    AgentError::new(ErrorCode::Invalid, m)
}

fn plain(text: &str, max: usize) -> bool {
    text.len() <= max && !text.chars().any(char::is_control)
}

fn new_id() -> String {
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis());
    format!("a{ms:x}{:x}", SEQ.fetch_add(1, Ordering::Relaxed))
}

pub fn home() -> Option<PathBuf> {
    std::env::var_os("HOME")
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
}

fn executable(path: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    fs::metadata(path).is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
}

/// `~/x` → путь в домашней папке; абсолютный как есть; иначе `None`.
pub fn expand_home(path: &str, home: Option<&Path>) -> Option<PathBuf> {
    if let Some(rest) = path.strip_prefix("~/") {
        return home.map(|h| h.join(rest));
    }
    let p = PathBuf::from(path);
    p.is_absolute().then_some(p)
}

/// Программа: путь (`/…`, `~/…`) или имя из `PATH`, затем папки, которых в `PATH` приложения из
/// меню рабочего стола обычно нет (их добавляет `.bashrc`): `~/.local/bin` и менеджеры версий
/// Node (`node`, `npm` и программы, поставленные через них): volta, fnm, nvm (самая новая версия).
pub fn resolve(command: &str, path_var: Option<&str>, home: Option<&Path>) -> Option<PathBuf> {
    let name = command.trim();
    if name.is_empty() {
        return None;
    }
    if name.starts_with("~/") || name.contains('/') {
        return expand_home(name, home).filter(|p| executable(p));
    }
    path_var
        .into_iter()
        .flat_map(|v| v.split(':'))
        .filter(|d| d.starts_with('/'))
        .map(PathBuf::from)
        .chain(home.into_iter().flat_map(user_bin_dirs))
        .map(|d| d.join(name))
        .find(|p| executable(p))
}

/// Пользовательские папки программ вне `PATH` приложения, по порядку поиска.
fn user_bin_dirs(home: &Path) -> Vec<PathBuf> {
    let mut dirs = vec![
        home.join(".local/bin"),
        home.join(".volta/bin"),
        home.join(".local/share/fnm/aliases/default/bin"),
        home.join(".fnm/aliases/default/bin"),
    ];
    dirs.extend(nvm_bins(&home.join(".nvm/versions/node")));
    dirs
}

/// Папки `bin` версий Node из nvm: новые первыми (`v24.16.0` новее `v9.0.0`).
fn nvm_bins(root: &Path) -> Vec<PathBuf> {
    let mut versions: Vec<(Vec<u64>, PathBuf)> = fs::read_dir(root)
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|e| {
            let name = e.file_name().into_string().ok()?;
            let parts = name
                .strip_prefix('v')?
                .split('.')
                .map(|p| p.parse::<u64>().ok())
                .collect::<Option<Vec<_>>>()?;
            Some((parts, e.path().join("bin")))
        })
        .collect();
    versions.sort_by(|a, b| b.0.cmp(&a.0));
    versions.into_iter().map(|(_, p)| p).collect()
}

/// Отпечаток запуска: найденная программа, аргументы, файл окружения.
pub fn fingerprint(program: &Path, record: &AgentRecord) -> String {
    let data = serde_json::json!([program, record.args, record.env_file]);
    sync_proto::content_hash(data.to_string().as_bytes())
}

impl AgentRecord {
    fn validate(&self) -> Result<()> {
        if self.name.trim().is_empty() || !plain(&self.name, 200) {
            return Err(invalid("bad agent name"));
        }
        if self.command.trim().is_empty() || !plain(&self.command, 4096) {
            return Err(invalid("bad agent command"));
        }
        if self.args.len() > 64 || self.args.iter().any(|a| a.len() > 4096 || a.contains('\0')) {
            return Err(invalid("bad agent arguments"));
        }
        if !self.env_file.is_empty()
            && (!plain(&self.env_file, 4096)
                || expand_home(&self.env_file, Some(Path::new("/"))).is_none())
        {
            return Err(invalid(
                "the environment file must be an absolute path or ~/…",
            ));
        }
        Ok(())
    }
}

impl Registry {
    pub fn load(file: PathBuf) -> Self {
        let store = fs::read_to_string(&file)
            .ok()
            .and_then(|text| {
                serde_json::from_str(&text)
                    .map_err(|e| log::warn!("{}: {e}; no agents", file.display()))
                    .ok()
            })
            .unwrap_or_default();
        Self {
            store: Mutex::new(store),
            file,
        }
    }

    /// Папка файла реестра (данные приложения).
    pub fn dir(&self) -> &Path {
        self.file.parent().unwrap_or(Path::new("/"))
    }

    fn save(&self, store: &Store) -> Result<()> {
        let text = serde_json::to_string_pretty(store).expect("acp store serialize");
        write_atomic(&self.file, text.as_bytes())
            .map_err(|e| AgentError::new(ErrorCode::Io, e.to_string()))
    }

    fn info(store: &Store, record: &AgentRecord) -> AgentInfo {
        let path_var = std::env::var("PATH").ok();
        let program = resolve(&record.command, path_var.as_deref(), home().as_deref());
        let fingerprint = program.as_deref().map(|p| fingerprint(p, record));
        AgentInfo {
            record: record.clone(),
            program: program.map(|p| p.display().to_string()),
            approved: fingerprint
                .as_ref()
                .is_some_and(|f| store.approved.contains(f)),
            fingerprint,
        }
    }

    pub fn list(&self, plugin: &str) -> Vec<AgentInfo> {
        let store = self.store.lock().unwrap();
        store
            .plugins
            .get(plugin)
            .map(|list| list.iter().map(|r| Self::info(&store, r)).collect())
            .unwrap_or_default()
    }

    pub fn get(&self, plugin: &str, id: &str) -> Result<AgentInfo> {
        let store = self.store.lock().unwrap();
        let record = store
            .plugins
            .get(plugin)
            .and_then(|list| list.iter().find(|r| r.id == id))
            .ok_or_else(|| AgentError::new(ErrorCode::NotFound, "no such agent"))?;
        Ok(Self::info(&store, record))
    }

    /// Создать (пустой `id`) или изменить запись плагина. Источник (`source`) плагин не
    /// задаёт: у новой записи его нет, у изменённой остаётся прежний.
    pub fn put(&self, plugin: &str, record: AgentRecord) -> Result<AgentInfo> {
        self.put_with(plugin, record, false)
    }

    /// Запись установки из каталога: с источником и сразу одобренная (одобрение входит в
    /// диалог установки ядра).
    pub fn put_installed(&self, plugin: &str, record: AgentRecord) -> Result<AgentInfo> {
        self.put_with(plugin, record, true)
    }

    fn put_with(
        &self,
        plugin: &str,
        mut record: AgentRecord,
        installed: bool,
    ) -> Result<AgentInfo> {
        record.validate()?;
        let mut store = self.store.lock().unwrap();
        let list = store.plugins.entry(plugin.to_string()).or_default();
        if record.id.is_empty() {
            if list.len() >= 100 {
                return Err(invalid("too many agents"));
            }
            record.id = new_id();
            if !installed {
                record.source = None;
            }
            list.push(record.clone());
        } else {
            let slot = list
                .iter_mut()
                .find(|r| r.id == record.id)
                .ok_or_else(|| AgentError::new(ErrorCode::NotFound, "no such agent"))?;
            if !installed {
                record.source = slot.source.clone();
            }
            *slot = record.clone();
        }
        if installed {
            let info = Self::info(&store, &record);
            if let Some(fp) = info.fingerprint {
                store.approved.insert(fp);
            }
        }
        self.prune(&mut store);
        self.save(&store)?;
        Ok(Self::info(&store, &record))
    }

    /// Запись плагина, поставленная из каталога агентом `source`.
    pub fn by_source(&self, plugin: &str, source: &str) -> Option<AgentRecord> {
        let store = self.store.lock().unwrap();
        store
            .plugins
            .get(plugin)?
            .iter()
            .find(|r| r.source.as_deref() == Some(source))
            .cloned()
    }

    pub fn remove(&self, plugin: &str, id: &str) -> Result<()> {
        let mut store = self.store.lock().unwrap();
        let list = store.plugins.entry(plugin.to_string()).or_default();
        let before = list.len();
        list.retain(|r| r.id != id);
        if list.len() == before {
            return Err(AgentError::new(ErrorCode::NotFound, "no such agent"));
        }
        self.prune(&mut store);
        self.save(&store)
    }

    /// Одобрить именно ту версию запуска, которую видел пользователь.
    pub fn approve(&self, plugin: &str, id: &str, fp: &str) -> Result<()> {
        let current = self.get(plugin, id)?.fingerprint;
        if current.as_deref() != Some(fp) {
            return Err(AgentError::new(
                ErrorCode::NotApproved,
                "the agent changed since it was shown",
            ));
        }
        let mut store = self.store.lock().unwrap();
        store.approved.insert(fp.to_string());
        self.save(&store)
    }

    /// Одобрения, которым не соответствует ни одна запись (запись изменили или удалили), убрать.
    fn prune(&self, store: &mut Store) {
        let path_var = std::env::var("PATH").ok();
        let home = home();
        let live: BTreeSet<String> = store
            .plugins
            .values()
            .flatten()
            .filter_map(|r| {
                resolve(&r.command, path_var.as_deref(), home.as_deref())
                    .map(|p| fingerprint(&p, r))
            })
            .collect();
        store.approved.retain(|f| live.contains(f));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn record(command: &str) -> AgentRecord {
        AgentRecord {
            id: String::new(),
            name: "pi".into(),
            command: command.into(),
            args: vec!["/opt/pi-acp/dist/index.js".into()],
            env_file: "~/.config/agent/env".into(),
            source: None,
        }
    }

    #[test]
    fn records_need_approval_and_change_drops_it() {
        let dir = tempfile::tempdir().unwrap();
        let reg = Registry::load(dir.path().join("acp.json"));
        let made = reg.put("agents", record("/bin/sh")).unwrap();
        assert!(!made.record.id.is_empty());
        assert!(!made.approved);
        assert_eq!(made.program.as_deref(), Some("/bin/sh"));
        let fp = made.fingerprint.clone().unwrap();

        assert_eq!(
            reg.approve("agents", &made.record.id, "stale")
                .unwrap_err()
                .code,
            ErrorCode::NotApproved
        );
        reg.approve("agents", &made.record.id, &fp).unwrap();
        assert!(reg.get("agents", &made.record.id).unwrap().approved);

        // Название не входит в отпечаток, аргументы и файл окружения входят.
        let mut renamed = made.record.clone();
        renamed.name = "Pi".into();
        assert!(reg.put("agents", renamed.clone()).unwrap().approved);
        let mut changed = renamed;
        changed.env_file = "~/other.env".into();
        assert!(!reg.put("agents", changed).unwrap().approved);

        // Записи плагина видит только он; состояние переживает перезапуск, старое одобрение вычищено.
        assert!(reg.list("other").is_empty());
        let again = Registry::load(dir.path().join("acp.json"));
        assert_eq!(again.list("agents").len(), 1);
        assert!(again.store.lock().unwrap().approved.is_empty());
    }

    #[test]
    fn validation_and_missing_program() {
        let dir = tempfile::tempdir().unwrap();
        let reg = Registry::load(dir.path().join("acp.json"));
        let mut bad = record("node");
        bad.env_file = "relative.env".into();
        assert_eq!(reg.put("p", bad).unwrap_err().code, ErrorCode::Invalid);
        let mut bad = record("node");
        bad.name = "a\nb".into();
        assert_eq!(reg.put("p", bad).unwrap_err().code, ErrorCode::Invalid);
        let gone = reg.put("p", record("/no/such/program")).unwrap();
        assert_eq!(gone.program, None);
        assert_eq!(gone.fingerprint, None);
        assert_eq!(
            reg.remove("p", "nope").unwrap_err().code,
            ErrorCode::NotFound
        );
        reg.remove("p", &gone.record.id).unwrap();
        assert!(reg.list("p").is_empty());
    }

    #[test]
    fn program_lookup() {
        let dir = tempfile::tempdir().unwrap();
        let bin = dir.path().join(".local/bin");
        fs::create_dir_all(&bin).unwrap();
        let prog = bin.join("agent");
        fs::write(&prog, "#!/bin/sh\n").unwrap();
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&prog, fs::Permissions::from_mode(0o755)).unwrap();
        // Нет в PATH: запасной `~/.local/bin`.
        assert_eq!(
            resolve("agent", Some("/nonexistent"), Some(dir.path())),
            Some(prog.clone())
        );
        assert_eq!(
            resolve("~/.local/bin/agent", None, Some(dir.path())),
            Some(prog)
        );
        assert_eq!(resolve("relative/agent", None, Some(dir.path())), None);
        assert_eq!(resolve("", None, Some(dir.path())), None);
    }

    #[test]
    fn node_from_version_managers() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path();
        let put = |rel: &str| {
            let p = home.join(rel);
            fs::create_dir_all(p.parent().unwrap()).unwrap();
            fs::write(&p, "#!/bin/sh\n").unwrap();
            fs::set_permissions(&p, fs::Permissions::from_mode(0o755)).unwrap();
            p
        };
        // nvm: самая новая версия (числами, не строками), каталог без номера пропускается.
        put(".nvm/versions/node/v9.11.2/bin/node");
        let newest = put(".nvm/versions/node/v24.16.0/bin/node");
        put(".nvm/versions/node/v22.19.0/bin/node");
        put(".nvm/versions/node/system/bin/node");
        assert_eq!(
            resolve("node", Some("/nonexistent"), Some(home)),
            Some(newest)
        );
        // fnm и volta раньше nvm, `PATH` раньше всего.
        let fnm = put(".local/share/fnm/aliases/default/bin/node");
        assert_eq!(resolve("node", Some("/nonexistent"), Some(home)), Some(fnm));
        let volta = put(".volta/bin/node");
        assert_eq!(resolve("node", None, Some(home)), Some(volta));
        let in_path = put("path/node");
        let path = home.join("path").display().to_string();
        assert_eq!(resolve("node", Some(&path), Some(home)), Some(in_path));
    }
}
