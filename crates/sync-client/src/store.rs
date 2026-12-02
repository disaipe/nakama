//! Локальное состояние синхронизации (SQLite, `<папка данных>/sync/sync.db`).
//!
//! - `accounts`: подключения к серверам (токен устройства в хранилище секретов);
//! - `bindings`: корень плагина ↔ хранилище на сервере, курсор `changes`;
//! - `files`: база каждого файла: версия сервера, хеш содержимого и время/размер
//!   на диске на момент последней синхронизации («последняя синхронизация» в
//!   сравнении «локально / сервер / база»);
//! - `conflicts`: нерешённые конфликты: версия сервера, содержимое которой лежит
//!   в служебной папке `sync/conflicts/`, а не рядом с файлом.

use std::path::Path;
use std::sync::{Mutex, MutexGuard};

use rusqlite::{Connection, OptionalExtension, Row, params};
use serde::Serialize;

pub type Result<T> = rusqlite::Result<T>;

const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS accounts (
    id TEXT PRIMARY KEY,
    url TEXT NOT NULL,
    device_id TEXT NOT NULL,
    device_name TEXT NOT NULL,
    created INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS bindings (
    id TEXT PRIMARY KEY,
    account TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    plugin TEXT NOT NULL,
    root TEXT NOT NULL,
    vault TEXT NOT NULL,
    vault_name TEXT NOT NULL,
    encrypted INTEGER NOT NULL,
    cursor INTEGER NOT NULL DEFAULT 0,
    paused INTEGER NOT NULL DEFAULT 0,
    last_sync INTEGER,
    UNIQUE (plugin, root)
);
CREATE TABLE IF NOT EXISTS files (
    binding TEXT NOT NULL REFERENCES bindings(id) ON DELETE CASCADE,
    path TEXT NOT NULL,
    seq INTEGER NOT NULL,
    blob TEXT,
    hash TEXT,
    mtime INTEGER NOT NULL,
    size INTEGER NOT NULL,
    PRIMARY KEY (binding, path)
);
CREATE TABLE IF NOT EXISTS conflicts (
    binding TEXT NOT NULL REFERENCES bindings(id) ON DELETE CASCADE,
    path TEXT NOT NULL,
    seq INTEGER NOT NULL,
    blob TEXT NOT NULL,
    hash TEXT NOT NULL,
    device TEXT NOT NULL,
    time INTEGER NOT NULL,
    PRIMARY KEY (binding, path)
);
";

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Account {
    pub id: String,
    pub url: String,
    pub device_id: String,
    pub device_name: String,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Binding {
    pub id: String,
    pub account: String,
    pub plugin: String,
    pub root: String,
    pub vault: String,
    pub vault_name: String,
    pub encrypted: bool,
    pub cursor: u64,
    pub paused: bool,
    pub last_sync: Option<i64>,
}

/// База файла: что было на диске и на сервере после последней синхронизации.
#[derive(Debug, Clone, PartialEq)]
pub struct FileRow {
    pub path: String,
    /// Версия сервера, поверх которой правится файл.
    pub seq: u64,
    /// Содержимое этой версии на сервере; `None`: надгробие.
    pub blob: Option<String>,
    /// SHA-256 содержимого файла (открытого); `None`: файла нет.
    pub hash: Option<String>,
    /// Время изменения на диске (нс) и размер, чтобы не считать хеш заново.
    pub mtime: i64,
    pub size: u64,
}

/// Нерешённый конфликт: версия сервера, отличная от правки на диске.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Conflict {
    pub path: String,
    pub seq: u64,
    pub blob: String,
    /// SHA-256 содержимого версии сервера.
    pub hash: String,
    /// Устройство, записавшее версию сервера, и время записи.
    pub device: String,
    pub time: i64,
}

pub struct Store(Mutex<Connection>);

impl Store {
    pub fn open(file: &Path) -> Result<Self> {
        Self::init(Connection::open(file)?)
    }

    #[cfg(test)]
    pub fn memory() -> Result<Self> {
        Self::init(Connection::open_in_memory()?)
    }

    fn init(conn: Connection) -> Result<Self> {
        conn.busy_timeout(std::time::Duration::from_secs(5))?;
        conn.pragma_update(None, "journal_mode", "WAL")?;
        conn.pragma_update(None, "foreign_keys", "ON")?;
        conn.execute_batch(SCHEMA)?;
        Ok(Self(Mutex::new(conn)))
    }

    fn conn(&self) -> MutexGuard<'_, Connection> {
        self.0.lock().unwrap_or_else(|e| e.into_inner())
    }

    // ---- Подключения ----

    pub fn add_account(&self, a: &Account, now: i64) -> Result<()> {
        self.conn().execute(
            "INSERT INTO accounts (id, url, device_id, device_name, created) VALUES (?, ?, ?, ?, ?)",
            params![a.id, a.url, a.device_id, a.device_name, now],
        )?;
        Ok(())
    }

    pub fn accounts(&self) -> Result<Vec<Account>> {
        let conn = self.conn();
        let mut st =
            conn.prepare("SELECT id, url, device_id, device_name FROM accounts ORDER BY created")?;
        st.query_map([], account_row)?.collect()
    }

    pub fn account(&self, id: &str) -> Result<Option<Account>> {
        self.conn()
            .query_row(
                "SELECT id, url, device_id, device_name FROM accounts WHERE id = ?",
                [id],
                account_row,
            )
            .optional()
    }

    pub fn remove_account(&self, id: &str) -> Result<()> {
        self.conn()
            .execute("DELETE FROM accounts WHERE id = ?", [id])?;
        Ok(())
    }

    /// Имя этого устройства в подключении (после переименования на сервере).
    pub fn set_device_name(&self, id: &str, name: &str) -> Result<()> {
        self.conn().execute(
            "UPDATE accounts SET device_name = ? WHERE id = ?",
            params![name, id],
        )?;
        Ok(())
    }

    // ---- Привязки ----

    pub fn add_binding(&self, b: &Binding) -> Result<()> {
        self.conn().execute(
            "INSERT INTO bindings (id, account, plugin, root, vault, vault_name, encrypted)
             VALUES (?, ?, ?, ?, ?, ?, ?)",
            params![
                b.id,
                b.account,
                b.plugin,
                b.root,
                b.vault,
                b.vault_name,
                b.encrypted
            ],
        )?;
        Ok(())
    }

    pub fn bindings(&self) -> Result<Vec<Binding>> {
        let conn = self.conn();
        let mut st = conn.prepare(&format!("{BINDING_SELECT} ORDER BY root"))?;
        st.query_map([], binding_row)?.collect()
    }

    pub fn binding(&self, id: &str) -> Result<Option<Binding>> {
        self.conn()
            .query_row(&format!("{BINDING_SELECT} WHERE id = ?"), [id], binding_row)
            .optional()
    }

    pub fn binding_of(&self, plugin: &str, root: &str) -> Result<Option<Binding>> {
        self.conn()
            .query_row(
                &format!("{BINDING_SELECT} WHERE plugin = ? AND root = ?"),
                [plugin, root],
                binding_row,
            )
            .optional()
    }

    pub fn remove_binding(&self, id: &str) -> Result<()> {
        self.conn()
            .execute("DELETE FROM bindings WHERE id = ?", [id])?;
        Ok(())
    }

    pub fn set_cursor(&self, binding: &str, cursor: u64) -> Result<()> {
        self.conn().execute(
            "UPDATE bindings SET cursor = ? WHERE id = ?",
            params![cursor as i64, binding],
        )?;
        Ok(())
    }

    pub fn set_paused(&self, binding: &str, paused: bool) -> Result<()> {
        self.conn().execute(
            "UPDATE bindings SET paused = ? WHERE id = ?",
            params![paused, binding],
        )?;
        Ok(())
    }

    pub fn set_last_sync(&self, binding: &str, time: i64) -> Result<()> {
        self.conn().execute(
            "UPDATE bindings SET last_sync = ? WHERE id = ?",
            params![time, binding],
        )?;
        Ok(())
    }

    // ---- Файлы ----

    pub fn file(&self, binding: &str, path: &str) -> Result<Option<FileRow>> {
        self.conn()
            .query_row(
                &format!("{FILE_SELECT} WHERE binding = ? AND path = ?"),
                [binding, path],
                file_row,
            )
            .optional()
    }

    pub fn files(&self, binding: &str) -> Result<Vec<FileRow>> {
        let conn = self.conn();
        let mut st = conn.prepare(&format!("{FILE_SELECT} WHERE binding = ? ORDER BY path"))?;
        st.query_map([binding], file_row)?.collect()
    }

    pub fn put_file(&self, binding: &str, f: &FileRow) -> Result<()> {
        self.conn().execute(
            "INSERT INTO files (binding, path, seq, blob, hash, mtime, size) VALUES (?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT (binding, path) DO UPDATE SET seq = excluded.seq, blob = excluded.blob,
               hash = excluded.hash, mtime = excluded.mtime, size = excluded.size",
            params![
                binding,
                f.path,
                f.seq as i64,
                f.blob,
                f.hash,
                f.mtime,
                f.size as i64
            ],
        )?;
        Ok(())
    }

    pub fn remove_file(&self, binding: &str, path: &str) -> Result<()> {
        self.conn().execute(
            "DELETE FROM files WHERE binding = ? AND path = ?",
            [binding, path],
        )?;
        Ok(())
    }

    // ---- Конфликты ----

    pub fn conflicts(&self, binding: &str) -> Result<Vec<Conflict>> {
        let conn = self.conn();
        let mut st = conn.prepare(&format!(
            "{CONFLICT_SELECT} WHERE binding = ? ORDER BY path"
        ))?;
        st.query_map([binding], conflict_row)?.collect()
    }

    pub fn conflict(&self, binding: &str, path: &str) -> Result<Option<Conflict>> {
        self.conn()
            .query_row(
                &format!("{CONFLICT_SELECT} WHERE binding = ? AND path = ?"),
                [binding, path],
                conflict_row,
            )
            .optional()
    }

    pub fn put_conflict(&self, binding: &str, c: &Conflict) -> Result<()> {
        self.conn().execute(
            "INSERT INTO conflicts (binding, path, seq, blob, hash, device, time) VALUES (?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT (binding, path) DO UPDATE SET seq = excluded.seq, blob = excluded.blob,
               hash = excluded.hash, device = excluded.device, time = excluded.time",
            params![binding, c.path, c.seq as i64, c.blob, c.hash, c.device, c.time],
        )?;
        Ok(())
    }

    pub fn remove_conflict(&self, binding: &str, path: &str) -> Result<()> {
        self.conn().execute(
            "DELETE FROM conflicts WHERE binding = ? AND path = ?",
            [binding, path],
        )?;
        Ok(())
    }
}

fn account_row(r: &Row) -> Result<Account> {
    Ok(Account {
        id: r.get(0)?,
        url: r.get(1)?,
        device_id: r.get(2)?,
        device_name: r.get(3)?,
    })
}

const BINDING_SELECT: &str = "SELECT id, account, plugin, root, vault, vault_name, encrypted,
    cursor, paused, last_sync FROM bindings";

fn binding_row(r: &Row) -> Result<Binding> {
    Ok(Binding {
        id: r.get(0)?,
        account: r.get(1)?,
        plugin: r.get(2)?,
        root: r.get(3)?,
        vault: r.get(4)?,
        vault_name: r.get(5)?,
        encrypted: r.get(6)?,
        cursor: r.get::<_, i64>(7)? as u64,
        paused: r.get(8)?,
        last_sync: r.get(9)?,
    })
}

const FILE_SELECT: &str = "SELECT path, seq, blob, hash, mtime, size FROM files";

fn file_row(r: &Row) -> Result<FileRow> {
    Ok(FileRow {
        path: r.get(0)?,
        seq: r.get::<_, i64>(1)? as u64,
        blob: r.get(2)?,
        hash: r.get(3)?,
        mtime: r.get(4)?,
        size: r.get::<_, i64>(5)? as u64,
    })
}

const CONFLICT_SELECT: &str = "SELECT path, seq, blob, hash, device, time FROM conflicts";

fn conflict_row(r: &Row) -> Result<Conflict> {
    Ok(Conflict {
        path: r.get(0)?,
        seq: r.get::<_, i64>(1)? as u64,
        blob: r.get(2)?,
        hash: r.get(3)?,
        device: r.get(4)?,
        time: r.get(5)?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rows_round_trip_and_cascade() {
        let s = Store::memory().unwrap();
        let a = Account {
            id: "a".into(),
            url: "https://x".into(),
            device_id: "d".into(),
            device_name: "ПК".into(),
        };
        s.add_account(&a, 0).unwrap();
        let b = Binding {
            id: "b".into(),
            account: "a".into(),
            plugin: "markdown-library".into(),
            root: "/n".into(),
            vault: "v".into(),
            vault_name: "Заметки".into(),
            encrypted: false,
            cursor: 0,
            paused: false,
            last_sync: None,
        };
        s.add_binding(&b).unwrap();
        s.set_cursor("b", 7).unwrap();
        assert_eq!(
            s.binding_of("markdown-library", "/n")
                .unwrap()
                .unwrap()
                .cursor,
            7
        );

        let f = FileRow {
            path: "a.md".into(),
            seq: 1,
            blob: Some("x".into()),
            hash: Some("x".into()),
            mtime: 5,
            size: 3,
        };
        s.put_file("b", &f).unwrap();
        s.put_file(
            "b",
            &FileRow {
                seq: 2,
                ..f.clone()
            },
        )
        .unwrap();
        assert_eq!(s.file("b", "a.md").unwrap().unwrap().seq, 2);
        s.put_conflict(
            "b",
            &Conflict {
                path: "a.md".into(),
                seq: 3,
                blob: "y".into(),
                hash: "y".into(),
                device: "d2".into(),
                time: 1,
            },
        )
        .unwrap();
        assert_eq!(s.conflicts("b").unwrap().len(), 1);

        // Удаление подключения убирает его привязки, файлы и конфликты.
        s.remove_account("a").unwrap();
        assert!(s.bindings().unwrap().is_empty());
        assert!(s.files("b").unwrap().is_empty());
        assert!(s.conflicts("b").unwrap().is_empty());
    }
}
