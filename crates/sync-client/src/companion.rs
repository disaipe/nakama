//! Канал компаньона (`docs/plans/agent-companion.md`): служебная папка плагина в папке
//! состояния синхронизации, привязанная к шифрованному хранилищу. Через неё ПК и телефон
//! обмениваются небольшими файлами (снимки состояния, команды, итоги команд).
//!
//! Папку выбирает не пользователь, а ядро: `<папка sync>/companion/<плагин>`, привязка с
//! владельцем `companion:<плагин>`, поэтому команды `ctx.sync` плагина до неё не достают, а
//! плагин видит только свой канал. Хранилище только шифрованное (через канал приходят
//! команды, сервер не должен их ни читать, ни подкладывать), история версий выключена
//! (`historyDays = 0`). Удалённые на другом устройстве файлы удаляются сразу, не в корзину.
//!
//! Протокол 2 (`docs/plans/agent-host.md`): у каждого хоста своя папка `hosts/<id устройства>/`.
//! Хост синхронизирует только её: правило в скрытом файле `.nakamaignore` корня канала
//! (`/hosts/*` и `!/hosts/<свой id>/`) пишет ядро, а не плагин (скрытые файлы через API канала
//! не пишутся): при включении с `host: true` до первой синхронизации и при первой записи хоста
//! в свою папку (канал, включённый до протокола 2). Телефон правила не имеет и видит всё.

use std::fs;
use std::io;
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;

use sync_proto::api::UpdateVault;

use crate::fs::{SKIPPED_DIRS, write_atomic};
use crate::scan::IGNORE_FILE;
use crate::{BindRequest, BindTarget, Error, ErrorCode, Manager, Result, Status};

/// Владелец привязки канала: `companion:<плагин>`.
pub const OWNER_PREFIX: &str = "companion:";
/// Предел размера файла канала.
pub const MAX_FILE: usize = 4 * 1024 * 1024;
/// Папка хостов протокола 2: `hosts/<id устройства хоста>/`.
pub const HOSTS_DIR: &str = "hosts";
/// Пределы пути: длина целиком, длина части, глубина.
const MAX_PATH: usize = 512;
const MAX_SEGMENT: usize = 200;
const MAX_DEPTH: usize = 8;

/// Куда подключить канал: существующее хранилище (`vault`) или новое (`name`).
#[derive(Debug, Clone)]
pub struct Enable {
    pub account: String,
    pub vault: Option<String>,
    pub name: Option<String>,
    pub passphrase: String,
    /// Устройство: хост (протокол 2): синхронизировать только свою папку `hosts/<id>/`.
    pub host: bool,
}

/// Правило исключений хоста: чужие папки `hosts/*` не синхронизируются, своя да.
pub fn host_rules(device: &str) -> String {
    format!(
        "# nakama: хост канала синхронизирует только свою папку\n/{HOSTS_DIR}/*\n!/{HOSTS_DIR}/{device}/\n"
    )
}

/// Записать правило хоста в корень канала, если его там ещё нет; `true`: записано.
fn ensure_host_rules(root: &Path, device: &str) -> Result<bool> {
    if !valid_segment(device) {
        return Err(invalid(format!("недопустимый id устройства: {device}")));
    }
    let file = root.join(IGNORE_FILE);
    let text = host_rules(device);
    if fs::read(&file).is_ok_and(|old| old == text.as_bytes()) {
        return Ok(false);
    }
    write_atomic(&file, text.as_bytes()).map_err(|e| io_error(&file, e))?;
    Ok(true)
}

fn invalid(message: impl Into<String>) -> Error {
    Error::new(ErrorCode::Invalid, message)
}

fn io_error(path: &Path, e: io::Error) -> Error {
    let code = if e.kind() == io::ErrorKind::NotFound {
        ErrorCode::NotFound
    } else {
        ErrorCode::Io
    };
    Error::new(code, format!("{}: {e}", path.display()))
}

/// Часть пути канала: латиница, цифры, `._-@=+`, не с точки (скрытые файлы не
/// синхронизируются), не служебные каталоги, которые синхронизация пропускает.
fn valid_segment(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= MAX_SEGMENT
        && !s.starts_with('.')
        && !SKIPPED_DIRS.contains(&s)
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-@=+".contains(&b))
}

/// Плагин-владелец канала (id плагина).
pub fn valid_owner(owner: &str) -> bool {
    valid_segment(owner) && !owner.contains(['@', '=', '+'])
}

/// Относительный путь канала (`sessions/a/head.json`) → части; пустой путь: корень.
fn segments(path: &str, allow_root: bool) -> Result<Vec<&str>> {
    if path.is_empty() {
        return if allow_root {
            Ok(Vec::new())
        } else {
            Err(invalid("пустой путь"))
        };
    }
    let parts: Vec<&str> = path.split('/').collect();
    if path.len() > MAX_PATH || parts.len() > MAX_DEPTH || !parts.iter().all(|s| valid_segment(s)) {
        return Err(invalid(format!("недопустимый путь: {path}")));
    }
    Ok(parts)
}

fn join(root: &Path, parts: &[&str]) -> PathBuf {
    let mut p = root.to_path_buf();
    p.extend(parts);
    debug_assert!(p.components().all(|c| !matches!(c, Component::ParentDir)));
    p
}

/// Файлы под `dir` (рекурсивно), пути от корня канала, по алфавиту.
fn walk(root: &Path, dir: &Path, out: &mut Vec<String>) -> io::Result<()> {
    let entries = match fs::read_dir(dir) {
        Ok(e) => e,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(e),
    };
    for entry in entries {
        let entry = entry?;
        let name = entry.file_name();
        let Some(name) = name.to_str() else { continue };
        if !valid_segment(name) {
            continue;
        }
        let ty = entry.file_type()?;
        let path = entry.path();
        if ty.is_dir() {
            walk(root, &path, out)?;
        } else if ty.is_file()
            && let Ok(rel) = path.strip_prefix(root)
        {
            out.push(rel.to_string_lossy().replace('\\', "/"));
        }
    }
    Ok(())
}

impl Manager {
    fn companion_key(owner: &str) -> Result<String> {
        if valid_owner(owner) {
            Ok(format!("{OWNER_PREFIX}{owner}"))
        } else {
            Err(invalid(format!("недопустимый плагин: {owner}")))
        }
    }

    /// Папка канала плагина (может ещё не существовать).
    pub fn companion_root(&self, owner: &str) -> Result<PathBuf> {
        Self::companion_key(owner)?;
        Ok(self.dir.join("companion").join(owner))
    }

    fn companion_binding(&self, owner: &str) -> Result<Option<crate::store::Binding>> {
        let key = Self::companion_key(owner)?;
        Ok(self.store.bindings()?.into_iter().find(|b| b.plugin == key))
    }

    /// Папка подключённого канала; не подключён: `not_found`.
    fn companion_dir(&self, owner: &str) -> Result<(String, PathBuf)> {
        let b = self
            .companion_binding(owner)?
            .ok_or_else(|| Error::new(ErrorCode::NotFound, "связь с телефоном не включена"))?;
        Ok((b.id, PathBuf::from(b.root)))
    }

    /// id этого устройства на сервере подключения `account`.
    fn device_of(&self, account: &str) -> Result<String> {
        self.store
            .account(account)?
            .map(|a| a.device_id)
            .ok_or_else(|| Error::new(ErrorCode::NotFound, format!("нет подключения {account}")))
    }

    /// id этого устройства в подключении канала (у хоста: имя его папки `hosts/<id>/`).
    pub fn companion_device(&self, owner: &str) -> Result<String> {
        let b = self
            .companion_binding(owner)?
            .ok_or_else(|| Error::new(ErrorCode::NotFound, "связь с телефоном не включена"))?;
        self.device_of(&b.account)
    }

    /// Состояние канала; `None`: не подключён.
    pub fn companion_status(&self, owner: &str) -> Result<Option<Status>> {
        Ok(self.companion_binding(owner)?.map(|b| self.status_of(&b)))
    }

    /// Подключить канал к шифрованному хранилищу и выключить в нём историю версий.
    pub fn companion_enable(self: &Arc<Self>, owner: &str, req: Enable) -> Result<Status> {
        let key = Self::companion_key(owner)?;
        if self.companion_binding(owner)?.is_some() {
            return Err(invalid("связь с телефоном уже включена"));
        }
        if req.passphrase.is_empty() {
            return Err(invalid("нужен пароль шифрования"));
        }
        let target = match (req.vault, req.name) {
            (Some(id), _) => {
                let vault = self.client(&req.account)?.vault(&id)?;
                if vault.encryption.is_none() {
                    return Err(Error::new(
                        ErrorCode::Denied,
                        "хранилище без шифрования: для связи с телефоном нужно шифрованное",
                    ));
                }
                BindTarget::Existing(id)
            }
            (None, Some(name)) if !name.trim().is_empty() => BindTarget::New {
                name,
                encrypted: true,
            },
            _ => return Err(invalid("не выбрано хранилище")),
        };
        let root = self.companion_root(owner)?;
        // Прежние файлы (канал выключали) не должны уйти в другое хранилище.
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).map_err(|e| io_error(&root, e))?;
        // Хост: правило до первой синхронизации, иначе первый проход скачал бы чужие папки.
        if req.host {
            let device = self.device_of(&req.account)?;
            if let Err(e) = ensure_host_rules(&root, &device) {
                let _ = fs::remove_dir_all(&root);
                return Err(e);
            }
        }
        let canonical = root.canonicalize().map_err(|e| io_error(&root, e))?;
        let status = self.bind(BindRequest {
            plugin: key,
            root: canonical.display().to_string(),
            account: req.account,
            target,
            passphrase: Some(req.passphrase),
        });
        let status = match status {
            Ok(s) => s,
            Err(e) => {
                let _ = fs::remove_dir_all(&root);
                return Err(e);
            }
        };
        let patch = UpdateVault {
            name: None,
            max_file_size: None,
            history_days: Some(0),
        };
        if let Err(e) = self.update_vault(&status.binding, &patch) {
            log::warn!(
                "companion {owner}: история версий не выключена: {}",
                e.message
            );
        }
        Ok(status)
    }

    /// Отключить канал: привязка снимается, папка канала удаляется (хранилище на сервере остаётся).
    pub fn companion_disable(&self, owner: &str) -> Result<()> {
        let Some(b) = self.companion_binding(owner)? else {
            return Ok(());
        };
        self.unbind(&b.id)?;
        let root = PathBuf::from(&b.root);
        match fs::remove_dir_all(&root) {
            Err(e) if e.kind() != io::ErrorKind::NotFound => Err(io_error(&root, e)),
            _ => Ok(()),
        }
    }

    /// Содержимое файла канала; нет файла: `None`.
    pub fn companion_read(&self, owner: &str, path: &str) -> Result<Option<Vec<u8>>> {
        let (_, root) = self.companion_dir(owner)?;
        let file = join(&root, &segments(path, false)?);
        match fs::read(&file) {
            Ok(b) => Ok(Some(b)),
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(io_error(&file, e)),
        }
    }

    /// Записать файл канала (атомарно) и синхронизировать. Содержимое то же: ничего не
    /// пишется, ответ `false`.
    pub fn companion_write(&self, owner: &str, path: &str, bytes: &[u8]) -> Result<bool> {
        if bytes.len() > MAX_FILE {
            return Err(invalid(format!(
                "файл больше {} МБ: {path}",
                MAX_FILE / 1024 / 1024
            )));
        }
        let (binding, root) = self.companion_dir(owner)?;
        let parts = segments(path, false)?;
        // Запись в свою папку хоста: устройство стало хостом (канал включён до протокола 2),
        // дальше синхронизируется только его папка.
        if parts.len() > 2 && parts[0] == HOSTS_DIR && parts[1] == self.companion_device(owner)? {
            ensure_host_rules(&root, parts[1])?;
        }
        let file = join(&root, &parts);
        if fs::read(&file).is_ok_and(|old| old == bytes) {
            return Ok(false);
        }
        if let Some(dir) = file.parent() {
            fs::create_dir_all(dir).map_err(|e| io_error(dir, e))?;
        }
        write_atomic(&file, bytes).map_err(|e| io_error(&file, e))?;
        self.trigger(&binding);
        Ok(true)
    }

    /// Удалить файл канала (и опустевшие папки над ним) и синхронизировать. Файла нет: `false`.
    pub fn companion_remove(&self, owner: &str, path: &str) -> Result<bool> {
        let (binding, root) = self.companion_dir(owner)?;
        let file = join(&root, &segments(path, false)?);
        match fs::remove_file(&file) {
            Ok(()) => {}
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(false),
            Err(e) => return Err(io_error(&file, e)),
        }
        let mut dir = file.parent();
        while let Some(d) = dir.filter(|d| *d != root) {
            if fs::remove_dir(d).is_err() {
                break;
            }
            dir = d.parent();
        }
        self.trigger(&binding);
        Ok(true)
    }

    /// Файлы канала под `dir` (пустой: весь канал), пути от корня канала, по алфавиту.
    pub fn companion_list(&self, owner: &str, dir: &str) -> Result<Vec<String>> {
        let (_, root) = self.companion_dir(owner)?;
        let start = join(&root, &segments(dir, true)?);
        let mut out = Vec::new();
        walk(&root, &start, &mut out).map_err(|e| io_error(&start, e))?;
        out.sort();
        Ok(out)
    }

    /// Синхронизировать канал сейчас.
    pub fn companion_sync(&self, owner: &str) -> Result<()> {
        let (binding, _) = self.companion_dir(owner)?;
        self.trigger(&binding);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn paths_stay_inside_the_channel() {
        for ok in [
            "host.json",
            "sessions/acp-claude@abc/items-0001.json",
            "inbox/d1/c=1+2.json",
        ] {
            assert!(segments(ok, false).is_ok(), "{ok}");
        }
        for bad in [
            "",
            "../x",
            "a/../b",
            "/etc/passwd",
            "a//b",
            ".hidden",
            "a/.tmp",
            "node_modules/x",
            "a\\b",
            "пример.json",
            "a b",
            "a/b/c/d/e/f/g/h/i",
        ] {
            assert!(segments(bad, false).is_err(), "{bad:?}");
        }
        assert!(segments("", true).unwrap().is_empty());
        assert!(segments(&"a".repeat(MAX_SEGMENT + 1), false).is_err());
    }

    #[test]
    fn host_rules_keep_only_own_folder() {
        let d = tempfile::tempdir().unwrap();
        let root = d.path().canonicalize().unwrap();
        assert!(ensure_host_rules(&root, "aa11").unwrap());
        assert!(
            !ensure_host_rules(&root, "aa11").unwrap(),
            "то же правило не пишется"
        );
        assert!(ensure_host_rules(&root, "../x").is_err());
        let rules = crate::scan::Rules::load(&root);
        for ok in [
            "hosts/aa11/host.json",
            "hosts/aa11/sessions/a/head.json",
            "hosts/aa11/inbox/p1/c1.json",
            "host.json",
            "inbox/p1/c1.json",
        ] {
            assert!(rules.allows(ok, false), "{ok}");
        }
        for bad in [
            "hosts/bb22/host.json",
            "hosts/bb22/sessions/a/head.json",
            "hosts/aa111/host.json",
            IGNORE_FILE,
        ] {
            assert!(!rules.allows(bad, false), "{bad}");
        }
        assert!(rules.allows("hosts/aa11", true));
        assert!(!rules.allows("hosts/bb22", true));
    }

    #[test]
    fn owner_is_a_plugin_id() {
        assert!(valid_owner("agents"));
        assert!(valid_owner("markdown-library"));
        for bad in ["", "../x", "a/b", ".x", "a@b", "target"] {
            assert!(!valid_owner(bad), "{bad:?}");
        }
    }
}
