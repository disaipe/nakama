//! База сервера (SQLite): устройства, приглашения, хранилища, журнал изменений.
//!
//! Журнал: таблица `changes` со сквозным `seq`; `entries` указывает на текущую
//! версию каждой записи. Конфликтные и прежние версии остаются в `changes`
//! до очистки по сроку истории хранилища.

use std::path::Path;
use std::sync::{Mutex, MutexGuard};

use rusqlite::{Connection, OptionalExtension, Row, params};
use sync_proto::api::{
    ChangeInput, ChangesPage, CommitResult, Device, Encryption, Entry, ErrorCode, HistoryEntry,
    UpdateVault, Vault, VaultSettings,
};
use sync_proto::{crypto, is_content_hash, path};

pub type Result<T> = rusqlite::Result<T>;

const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS devices (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    created INTEGER NOT NULL,
    last_seen INTEGER,
    revoked INTEGER
);
CREATE TABLE IF NOT EXISTS invites (
    code_hash TEXT PRIMARY KEY,
    created_by TEXT,
    created INTEGER NOT NULL,
    expires INTEGER NOT NULL,
    used INTEGER
);
CREATE TABLE IF NOT EXISTS vaults (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    encryption TEXT,
    max_file_size INTEGER NOT NULL,
    history_days INTEGER NOT NULL,
    created INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS blobs (
    vault TEXT NOT NULL REFERENCES vaults(id) ON DELETE CASCADE,
    hash TEXT NOT NULL,
    size INTEGER NOT NULL,
    created INTEGER NOT NULL,
    PRIMARY KEY (vault, hash)
);
CREATE TABLE IF NOT EXISTS changes (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    vault TEXT NOT NULL REFERENCES vaults(id) ON DELETE CASCADE,
    key TEXT NOT NULL,
    base INTEGER,
    blob TEXT,
    size INTEGER NOT NULL,
    mtime INTEGER NOT NULL,
    meta TEXT,
    device TEXT NOT NULL,
    time INTEGER NOT NULL,
    conflict INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS changes_key ON changes(vault, key, seq);
CREATE INDEX IF NOT EXISTS changes_blob ON changes(vault, blob);
CREATE TABLE IF NOT EXISTS entries (
    vault TEXT NOT NULL REFERENCES vaults(id) ON DELETE CASCADE,
    key TEXT NOT NULL,
    head INTEGER NOT NULL,
    PRIMARY KEY (vault, key)
);
CREATE INDEX IF NOT EXISTS entries_head ON entries(vault, head);
CREATE TABLE IF NOT EXISTS admin (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    password_hash TEXT NOT NULL,
    created INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS admin_sessions (
    token_hash TEXT PRIMARY KEY,
    created INTEGER NOT NULL,
    expires INTEGER NOT NULL
);
";

/// Предел страницы `changes`.
pub const MAX_PAGE: u32 = 1000;
/// Сколько версий записи отдаёт история.
const HISTORY_LIMIT: u32 = 500;
/// Содержимое без ссылок удаляется не сразу: его могли загрузить перед `commit`.
const ORPHAN_GRACE_MS: i64 = 60 * 60 * 1000;
const DAY_MS: i64 = 24 * 60 * 60 * 1000;

pub struct Db(Mutex<Connection>);

/// Хранилище на странице управления.
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultStats {
    pub id: String,
    pub name: String,
    pub encrypted: bool,
    pub created: i64,
    /// Файлов сейчас (без удалённых).
    pub files: u64,
    /// Их размер (у шифрованных размер шифротекста).
    pub size: u64,
    /// Занято на диске сервера вместе с историей.
    pub stored: u64,
    /// Записей в журнале (версий вместе с удалениями).
    pub versions: u64,
    pub last_change: Option<i64>,
    pub history_days: u32,
}

/// Устройство по токену.
pub struct Authed {
    pub id: String,
    pub last_seen: Option<i64>,
}

impl Db {
    pub fn open(file: &Path) -> Result<Self> {
        let conn = Connection::open(file)?;
        Self::init(conn)
    }

    #[cfg(test)]
    pub fn memory() -> Result<Self> {
        Self::init(Connection::open_in_memory()?)
    }

    fn init(conn: Connection) -> Result<Self> {
        conn.busy_timeout(std::time::Duration::from_secs(5))?;
        conn.pragma_update(None, "journal_mode", "WAL")?;
        conn.pragma_update(None, "synchronous", "NORMAL")?;
        conn.pragma_update(None, "foreign_keys", "ON")?;
        conn.execute_batch(SCHEMA)?;
        Ok(Self(Mutex::new(conn)))
    }

    fn conn(&self) -> MutexGuard<'_, Connection> {
        // Паника внутри запроса не портит SQLite: продолжаем с тем же соединением.
        self.0.lock().unwrap_or_else(|e| e.into_inner())
    }

    // ---- Устройства ----

    pub fn device_by_token(&self, token_hash: &str) -> Result<Option<Authed>> {
        self.conn()
            .query_row(
                "SELECT id, last_seen FROM devices WHERE token_hash = ? AND revoked IS NULL",
                [token_hash],
                |r| {
                    Ok(Authed {
                        id: r.get(0)?,
                        last_seen: r.get(1)?,
                    })
                },
            )
            .optional()
    }

    pub fn touch_device(&self, id: &str, now: i64) -> Result<()> {
        self.conn().execute(
            "UPDATE devices SET last_seen = ? WHERE id = ?",
            params![now, id],
        )?;
        Ok(())
    }

    pub fn list_devices(&self, current: Option<&str>) -> Result<Vec<Device>> {
        let conn = self.conn();
        let mut st = conn.prepare(
            "SELECT id, name, created, last_seen FROM devices WHERE revoked IS NULL ORDER BY created",
        )?;
        st.query_map([], |r| {
            let id: String = r.get(0)?;
            Ok(Device {
                current: current == Some(id.as_str()),
                id,
                name: r.get(1)?,
                created: r.get(2)?,
                last_seen: r.get(3)?,
            })
        })?
        .collect()
    }

    /// Отозвать устройство: его токен больше не принимается.
    pub fn revoke_device(&self, id: &str, now: i64) -> Result<bool> {
        let n = self.conn().execute(
            "UPDATE devices SET revoked = ? WHERE id = ? AND revoked IS NULL",
            params![now, id],
        )?;
        Ok(n > 0)
    }

    /// Переименовать устройство; `false`: нет такого (или отозвано).
    pub fn rename_device(&self, id: &str, name: &str) -> Result<bool> {
        let n = self.conn().execute(
            "UPDATE devices SET name = ? WHERE id = ? AND revoked IS NULL",
            params![name, id],
        )?;
        Ok(n > 0)
    }

    // ---- Администратор (страница управления) ----

    /// Хэш пароля администратора (PHC-строка Argon2id); `None`: пароль ещё не задан.
    pub fn admin_password(&self) -> Result<Option<String>> {
        self.conn()
            .query_row("SELECT password_hash FROM admin WHERE id = 1", [], |r| {
                r.get(0)
            })
            .optional()
    }

    /// Задать пароль, только если его ещё нет: из двух одновременных попыток побеждает одна.
    pub fn set_admin_password_once(&self, hash: &str, now: i64) -> Result<bool> {
        let n = self.conn().execute(
            "INSERT OR IGNORE INTO admin (id, password_hash, created) VALUES (1, ?, ?)",
            params![hash, now],
        )?;
        Ok(n > 0)
    }

    /// Сбросить пароль и все сессии: страница снова предложит задать пароль.
    pub fn reset_admin(&self) -> Result<bool> {
        let conn = self.conn();
        conn.execute("DELETE FROM admin_sessions", [])?;
        Ok(conn.execute("DELETE FROM admin", [])? > 0)
    }

    pub fn create_admin_session(&self, token_hash: &str, now: i64, expires: i64) -> Result<()> {
        let conn = self.conn();
        conn.execute("DELETE FROM admin_sessions WHERE expires < ?", [now])?;
        conn.execute(
            "INSERT INTO admin_sessions (token_hash, created, expires) VALUES (?, ?, ?)",
            params![token_hash, now, expires],
        )?;
        Ok(())
    }

    pub fn admin_session_valid(&self, token_hash: &str, now: i64) -> Result<bool> {
        self.conn()
            .query_row(
                "SELECT 1 FROM admin_sessions WHERE token_hash = ? AND expires >= ?",
                params![token_hash, now],
                |_| Ok(()),
            )
            .optional()
            .map(|r| r.is_some())
    }

    pub fn delete_admin_session(&self, token_hash: &str) -> Result<()> {
        self.conn().execute(
            "DELETE FROM admin_sessions WHERE token_hash = ?",
            [token_hash],
        )?;
        Ok(())
    }

    /// Сводка хранилищ для страницы управления: без путей и содержимого.
    pub fn vault_stats(&self) -> Result<Vec<VaultStats>> {
        let conn = self.conn();
        let mut st = conn.prepare(
            "SELECT v.id, v.name, v.encryption IS NOT NULL, v.created,
                (SELECT COUNT(*) FROM entries e JOIN changes c ON c.seq = e.head
                  WHERE e.vault = v.id AND c.blob IS NOT NULL),
                (SELECT COALESCE(SUM(c.size), 0) FROM entries e JOIN changes c ON c.seq = e.head
                  WHERE e.vault = v.id AND c.blob IS NOT NULL),
                (SELECT COALESCE(SUM(b.size), 0) FROM blobs b WHERE b.vault = v.id),
                (SELECT COUNT(*) FROM changes c WHERE c.vault = v.id),
                (SELECT MAX(c.time) FROM changes c WHERE c.vault = v.id),
                v.history_days
             FROM vaults v ORDER BY v.created",
        )?;
        st.query_map([], |r| {
            Ok(VaultStats {
                id: r.get(0)?,
                name: r.get(1)?,
                encrypted: r.get(2)?,
                created: r.get(3)?,
                files: r.get::<_, i64>(4)? as u64,
                size: r.get::<_, i64>(5)? as u64,
                stored: r.get::<_, i64>(6)? as u64,
                versions: r.get::<_, i64>(7)? as u64,
                last_change: r.get(8)?,
                history_days: r.get(9)?,
            })
        })?
        .collect()
    }

    // ---- Приглашения ----

    pub fn create_invite(
        &self,
        code_hash: &str,
        created_by: Option<&str>,
        now: i64,
        expires: i64,
    ) -> Result<()> {
        let conn = self.conn();
        conn.execute("DELETE FROM invites WHERE expires < ?", [now])?;
        conn.execute(
            "INSERT INTO invites (code_hash, created_by, created, expires) VALUES (?, ?, ?, ?)",
            params![code_hash, created_by, now, expires],
        )?;
        Ok(())
    }

    /// Погасить приглашение и создать устройство; `false`: кода нет, истёк или уже использован.
    pub fn redeem_invite(
        &self,
        code_hash: &str,
        device_id: &str,
        name: &str,
        token_hash: &str,
        now: i64,
    ) -> Result<bool> {
        let mut conn = self.conn();
        let tx = conn.transaction()?;
        let n = tx.execute(
            "UPDATE invites SET used = ? WHERE code_hash = ? AND used IS NULL AND expires >= ?",
            params![now, code_hash, now],
        )?;
        if n == 0 {
            return Ok(false);
        }
        tx.execute(
            "INSERT INTO devices (id, name, token_hash, created) VALUES (?, ?, ?, ?)",
            params![device_id, name, token_hash, now],
        )?;
        tx.commit()?;
        Ok(true)
    }

    // ---- Хранилища ----

    pub fn create_vault(
        &self,
        id: &str,
        name: &str,
        encryption: Option<&Encryption>,
        settings: VaultSettings,
        now: i64,
    ) -> Result<Vault> {
        let enc = encryption.map(|e| serde_json::to_string(e).expect("Encryption сериализуется"));
        self.conn().execute(
            "INSERT INTO vaults (id, name, encryption, max_file_size, history_days, created)
             VALUES (?, ?, ?, ?, ?, ?)",
            params![
                id,
                name,
                enc,
                settings.max_file_size as i64,
                settings.history_days,
                now
            ],
        )?;
        Ok(Vault {
            id: id.into(),
            name: name.into(),
            encryption: encryption.cloned(),
            settings,
            created: now,
            head: 0,
        })
    }

    pub fn list_vaults(&self) -> Result<Vec<Vault>> {
        let conn = self.conn();
        let mut st = conn.prepare(&format!("{VAULT_SELECT} ORDER BY v.created"))?;
        st.query_map([], vault_row)?.collect()
    }

    pub fn vault(&self, id: &str) -> Result<Option<Vault>> {
        self.conn()
            .query_row(&format!("{VAULT_SELECT} WHERE v.id = ?"), [id], vault_row)
            .optional()
    }

    pub fn update_vault(&self, id: &str, patch: &UpdateVault) -> Result<Option<Vault>> {
        {
            let conn = self.conn();
            if let Some(name) = &patch.name {
                conn.execute("UPDATE vaults SET name = ? WHERE id = ?", params![name, id])?;
            }
            if let Some(size) = patch.max_file_size {
                conn.execute(
                    "UPDATE vaults SET max_file_size = ? WHERE id = ?",
                    params![size as i64, id],
                )?;
            }
            if let Some(days) = patch.history_days {
                conn.execute(
                    "UPDATE vaults SET history_days = ? WHERE id = ?",
                    params![days, id],
                )?;
            }
        }
        self.vault(id)
    }

    pub fn delete_vault(&self, id: &str) -> Result<bool> {
        Ok(self
            .conn()
            .execute("DELETE FROM vaults WHERE id = ?", [id])?
            > 0)
    }

    // ---- Содержимое ----

    pub fn blob_size(&self, vault: &str, hash: &str) -> Result<Option<u64>> {
        self.conn()
            .query_row(
                "SELECT size FROM blobs WHERE vault = ? AND hash = ?",
                [vault, hash],
                |r| r.get::<_, i64>(0),
            )
            .optional()
            .map(|s| s.map(|s| s as u64))
    }

    pub fn insert_blob(&self, vault: &str, hash: &str, size: u64, now: i64) -> Result<()> {
        self.conn().execute(
            "INSERT OR IGNORE INTO blobs (vault, hash, size, created) VALUES (?, ?, ?, ?)",
            params![vault, hash, size as i64, now],
        )?;
        Ok(())
    }

    // ---- Изменения ----

    /// Записать пакет изменений. Возвращает итоги по порядку и последний `seq`
    /// хранилища, если что-то записано (для уведомления).
    pub fn commit(
        &self,
        vault: &Vault,
        device: &str,
        changes: &[ChangeInput],
        now: i64,
    ) -> Result<(Vec<CommitResult>, Option<u64>)> {
        let mut conn = self.conn();
        let tx = conn.transaction()?;
        let mut results = Vec::with_capacity(changes.len());
        let mut last = None;
        for change in changes {
            let result = commit_one(&tx, vault, device, change, now)?;
            if let CommitResult::Applied { seq } | CommitResult::Conflict { seq, .. } = &result
                && *seq > 0
            {
                last = Some(last.map_or(*seq, |l: u64| l.max(*seq)));
            }
            results.push(result);
        }
        tx.commit()?;
        Ok((results, last))
    }

    pub fn changes(&self, vault: &str, since: u64, limit: u32) -> Result<ChangesPage> {
        let limit = limit.clamp(1, MAX_PAGE);
        let conn = self.conn();
        let mut st = conn.prepare(&format!(
            "{ENTRY_SELECT} FROM entries e JOIN changes c ON c.seq = e.head
             WHERE e.vault = ? AND e.head > ? ORDER BY e.head LIMIT ?"
        ))?;
        let mut entries: Vec<Entry> = st
            .query_map(params![vault, since as i64, limit + 1], entry_row)?
            .collect::<Result<_>>()?;
        let more = entries.len() > limit as usize;
        entries.truncate(limit as usize);
        let next = entries.last().map_or(since, |e| e.seq);
        Ok(ChangesPage {
            entries,
            next,
            more,
        })
    }

    pub fn history(&self, vault: &str, key: &str) -> Result<Vec<HistoryEntry>> {
        let conn = self.conn();
        let head: Option<i64> = conn
            .query_row(
                "SELECT head FROM entries WHERE vault = ? AND key = ?",
                [vault, key],
                |r| r.get(0),
            )
            .optional()?;
        let mut st = conn.prepare(&format!(
            "{ENTRY_SELECT}, c.base, c.conflict FROM changes c
             WHERE c.vault = ? AND c.key = ? ORDER BY c.seq DESC LIMIT ?"
        ))?;
        st.query_map(params![vault, key, HISTORY_LIMIT], |r| {
            let entry = entry_row(r)?;
            Ok(HistoryEntry {
                head: head == Some(entry.seq as i64),
                base: r.get::<_, Option<i64>>(8)?.map(|b| b as u64),
                conflict: r.get(9)?,
                entry,
            })
        })?
        .collect()
    }

    /// Удалить версии старше срока истории и содержимое без ссылок.
    /// Возвращает удалённое содержимое `(хранилище, хеш)`: его файлы удаляет вызывающий.
    pub fn gc(&self, now: i64) -> Result<Vec<(String, String)>> {
        let mut conn = self.conn();
        let tx = conn.transaction()?;
        let vaults: Vec<(String, i64)> = {
            let mut st = tx.prepare("SELECT id, history_days FROM vaults")?;
            st.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?
                .collect::<Result<_>>()?
        };
        for (vault, days) in &vaults {
            tx.execute(
                "DELETE FROM changes WHERE vault = ?1 AND time <= ?2
                 AND seq NOT IN (SELECT head FROM entries WHERE vault = ?1)",
                params![vault, now - days * DAY_MS],
            )?;
        }
        let orphans: Vec<(String, String)> = {
            let mut st = tx.prepare(
                "SELECT b.vault, b.hash FROM blobs b WHERE b.created <= ?
                 AND NOT EXISTS (SELECT 1 FROM changes c WHERE c.vault = b.vault AND c.blob = b.hash)",
            )?;
            st.query_map([now - ORPHAN_GRACE_MS], |r| Ok((r.get(0)?, r.get(1)?)))?
                .collect::<Result<_>>()?
        };
        for (vault, hash) in &orphans {
            tx.execute(
                "DELETE FROM blobs WHERE vault = ? AND hash = ?",
                [vault, hash],
            )?;
        }
        tx.commit()?;
        Ok(orphans)
    }
}

const VAULT_SELECT: &str = "SELECT v.id, v.name, v.encryption, v.max_file_size, v.history_days,
    v.created, (SELECT COALESCE(MAX(head), 0) FROM entries e WHERE e.vault = v.id) FROM vaults v";

fn vault_row(r: &Row) -> Result<Vault> {
    let enc: Option<String> = r.get(2)?;
    Ok(Vault {
        id: r.get(0)?,
        name: r.get(1)?,
        encryption: enc.and_then(|e| serde_json::from_str(&e).ok()),
        settings: VaultSettings {
            max_file_size: r.get::<_, i64>(3)? as u64,
            history_days: r.get(4)?,
        },
        created: r.get(5)?,
        head: r.get::<_, i64>(6)? as u64,
    })
}

const ENTRY_SELECT: &str = "SELECT c.key, c.seq, c.blob, c.size, c.mtime, c.meta, c.device, c.time";

fn entry_row(r: &Row) -> Result<Entry> {
    Ok(Entry {
        key: r.get(0)?,
        seq: r.get::<_, i64>(1)? as u64,
        blob: r.get(2)?,
        size: r.get::<_, i64>(3)? as u64,
        mtime: r.get(4)?,
        meta: r.get(5)?,
        device: r.get(6)?,
        time: r.get(7)?,
    })
}

fn rejected(code: ErrorCode, message: impl Into<String>) -> CommitResult {
    CommitResult::Rejected {
        code,
        message: message.into(),
    }
}

/// Предел размера содержимого на сервере: для зашифрованных с накладными расходами.
pub fn blob_limit(vault: &Vault) -> u64 {
    let overhead = if vault.encryption.is_some() {
        crypto::OVERHEAD
    } else {
        0
    };
    vault.settings.max_file_size.saturating_add(overhead)
}

fn commit_one(
    tx: &rusqlite::Transaction,
    vault: &Vault,
    device: &str,
    change: &ChangeInput,
    now: i64,
) -> Result<CommitResult> {
    // Ключ записи: путь (без шифрования) или HMAC пути.
    if vault.encryption.is_some() {
        if !is_content_hash(&change.key) {
            return Ok(rejected(ErrorCode::Invalid, "ключ записи: не HMAC пути"));
        }
        if change.meta.is_none() {
            return Ok(rejected(ErrorCode::Invalid, "нет метаданных записи"));
        }
    } else {
        if let Err(e) = path::validate(&change.key) {
            return Ok(rejected(ErrorCode::Invalid, e.to_string()));
        }
        if path::is_hidden(&change.key) {
            return Ok(rejected(
                ErrorCode::Invalid,
                "скрытые файлы не синхронизируются",
            ));
        }
        if change.meta.is_some() {
            return Ok(rejected(
                ErrorCode::Invalid,
                "метаданные есть только у шифрованных",
            ));
        }
    }

    let size = match &change.blob {
        None => 0,
        Some(blob) => {
            if !is_content_hash(blob) {
                return Ok(rejected(ErrorCode::Invalid, "неверный хеш содержимого"));
            }
            let size: Option<i64> = tx
                .query_row(
                    "SELECT size FROM blobs WHERE vault = ? AND hash = ?",
                    [&vault.id, blob],
                    |r| r.get(0),
                )
                .optional()?;
            match size {
                None => {
                    return Ok(rejected(
                        ErrorCode::MissingBlob,
                        "содержимого нет на сервере",
                    ));
                }
                Some(s) if s as u64 > blob_limit(vault) => {
                    return Ok(rejected(ErrorCode::TooLarge, "больше предела хранилища"));
                }
                Some(s) => s as u64,
            }
        }
    };

    let head: Option<Entry> = tx
        .query_row(
            &format!(
                "{ENTRY_SELECT} FROM entries e JOIN changes c ON c.seq = e.head
                 WHERE e.vault = ? AND e.key = ?"
            ),
            [&vault.id, &change.key],
            entry_row,
        )
        .optional()?;

    // То же содержимое (или повторное удаление): уже так, не конфликт.
    match &head {
        Some(h) if h.blob == change.blob => return Ok(CommitResult::Applied { seq: h.seq }),
        None if change.blob.is_none() => return Ok(CommitResult::Applied { seq: 0 }),
        _ => {}
    }

    let fits = match &head {
        None => true,
        Some(h) => change.base == Some(h.seq) || (h.blob.is_none() && change.base.is_none()),
    };

    tx.execute(
        "INSERT INTO changes (vault, key, base, blob, size, mtime, meta, device, time, conflict)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        params![
            vault.id,
            change.key,
            change.base.map(|b| b as i64),
            change.blob,
            size as i64,
            change.mtime,
            change.meta,
            device,
            now,
            !fits
        ],
    )?;
    let seq = tx.last_insert_rowid() as u64;
    if !fits {
        let head = head.expect("конфликт возможен только при текущей версии");
        return Ok(CommitResult::Conflict { seq, head });
    }
    tx.execute(
        "INSERT INTO entries (vault, key, head) VALUES (?, ?, ?)
         ON CONFLICT (vault, key) DO UPDATE SET head = excluded.head",
        params![vault.id, change.key, seq as i64],
    )?;
    Ok(CommitResult::Applied { seq })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn setup() -> (Db, Vault) {
        let db = Db::memory().unwrap();
        let v = db
            .create_vault("v1", "Заметки", None, VaultSettings::default(), 0)
            .unwrap();
        (db, v)
    }

    fn put(key: &str, base: Option<u64>, blob: Option<&str>) -> ChangeInput {
        ChangeInput {
            key: key.into(),
            base,
            blob: blob.map(Into::into),
            mtime: 1,
            meta: None,
        }
    }

    fn h(c: char) -> String {
        c.to_string().repeat(64)
    }

    #[test]
    fn commit_conflict_and_changes() {
        let (db, v) = setup();
        for c in ['a', 'b', 'c'] {
            db.insert_blob("v1", &h(c), 3, 0).unwrap();
        }
        let (r, last) = db
            .commit(&v, "d1", &[put("x.md", None, Some(&h('a')))], 10)
            .unwrap();
        assert_eq!(r, vec![CommitResult::Applied { seq: 1 }]);
        assert_eq!(last, Some(1));

        // Правка поверх текущей версии.
        let (r, _) = db
            .commit(&v, "d1", &[put("x.md", Some(1), Some(&h('b')))], 11)
            .unwrap();
        assert_eq!(r, vec![CommitResult::Applied { seq: 2 }]);

        // Второе устройство правило поверх устаревшей версии: конфликт.
        let (r, last) = db
            .commit(&v, "d2", &[put("x.md", Some(1), Some(&h('c')))], 12)
            .unwrap();
        let CommitResult::Conflict { seq, head } = &r[0] else {
            panic!("{r:?}")
        };
        assert_eq!(
            (*seq, head.seq, head.blob.as_deref()),
            (3, 2, Some(h('b').as_str()))
        );
        assert_eq!(last, Some(3));

        // То же содержимое: не конфликт, даже со старым base.
        let (r, last) = db
            .commit(&v, "d2", &[put("x.md", Some(1), Some(&h('b')))], 13)
            .unwrap();
        assert_eq!((r, last), (vec![CommitResult::Applied { seq: 2 }], Some(2)));

        let page = db.changes("v1", 0, 10).unwrap();
        assert_eq!(page.entries.len(), 1);
        assert_eq!((page.entries[0].seq, page.next, page.more), (2, 2, false));
        assert!(db.changes("v1", 2, 10).unwrap().entries.is_empty());

        let hist = db.history("v1", "x.md").unwrap();
        let flags: Vec<_> = hist
            .iter()
            .map(|e| (e.entry.seq, e.head, e.conflict))
            .collect();
        assert_eq!(
            flags,
            vec![(3, false, true), (2, true, false), (1, false, false)]
        );
        assert_eq!(db.vault("v1").unwrap().unwrap().head, 2);
    }

    #[test]
    fn delete_and_recreate() {
        let (db, v) = setup();
        db.insert_blob("v1", &h('a'), 1, 0).unwrap();
        db.commit(&v, "d", &[put("x.md", None, Some(&h('a')))], 1)
            .unwrap();
        let (r, _) = db
            .commit(&v, "d", &[put("x.md", Some(1), None)], 2)
            .unwrap();
        assert_eq!(r, vec![CommitResult::Applied { seq: 2 }]);
        let page = db.changes("v1", 0, 10).unwrap();
        assert_eq!(page.entries[0].blob, None);
        // Повторное удаление и удаление несуществующего проходят без новых версий.
        let (r, _) = db
            .commit(&v, "d", &[put("x.md", Some(1), None)], 3)
            .unwrap();
        assert_eq!(r, vec![CommitResult::Applied { seq: 2 }]);
        let (r, last) = db.commit(&v, "d", &[put("y.md", None, None)], 3).unwrap();
        assert_eq!((r, last), (vec![CommitResult::Applied { seq: 0 }], None));
        // Создать заново после удаления (устройство удаления не видело).
        let (r, _) = db
            .commit(&v, "d2", &[put("x.md", None, Some(&h('a')))], 4)
            .unwrap();
        assert_eq!(r, vec![CommitResult::Applied { seq: 3 }]);
    }

    #[test]
    fn rejects_bad_changes() {
        let (db, v) = setup();
        let (r, last) = db
            .commit(
                &v,
                "d",
                &[
                    put("../x", None, None),
                    put(".git/config", None, None),
                    put("x.md", None, Some(&h('f'))),
                    put("x.md", None, Some("zz")),
                ],
                1,
            )
            .unwrap();
        let codes: Vec<_> = r
            .iter()
            .map(|r| match r {
                CommitResult::Rejected { code, .. } => *code,
                other => panic!("{other:?}"),
            })
            .collect();
        assert_eq!(
            codes,
            vec![
                ErrorCode::Invalid,
                ErrorCode::Invalid,
                ErrorCode::MissingBlob,
                ErrorCode::Invalid
            ]
        );
        assert_eq!(last, None);
    }

    #[test]
    fn too_large_after_limit_lowered() {
        let (db, v) = setup();
        db.insert_blob("v1", &h('a'), 500, 0).unwrap();
        let v = db
            .update_vault(
                &v.id,
                &UpdateVault {
                    max_file_size: Some(100),
                    ..Default::default()
                },
            )
            .unwrap()
            .unwrap();
        let (r, _) = db
            .commit(&v, "d", &[put("x.md", None, Some(&h('a')))], 1)
            .unwrap();
        assert!(matches!(
            r[0],
            CommitResult::Rejected {
                code: ErrorCode::TooLarge,
                ..
            }
        ));
    }

    #[test]
    fn pages() {
        let (db, v) = setup();
        db.insert_blob("v1", &h('a'), 1, 0).unwrap();
        let changes: Vec<_> = (0..5)
            .map(|i| put(&format!("{i}.md"), None, Some(&h('a'))))
            .collect();
        db.commit(&v, "d", &changes, 1).unwrap();
        let p1 = db.changes("v1", 0, 2).unwrap();
        assert_eq!((p1.entries.len(), p1.next, p1.more), (2, 2, true));
        let p2 = db.changes("v1", p1.next, 2).unwrap();
        let p3 = db.changes("v1", p2.next, 2).unwrap();
        assert_eq!((p3.entries.len(), p3.next, p3.more), (1, 5, false));
    }

    #[test]
    fn gc_keeps_heads_and_recent_history() {
        let (db, v) = setup();
        for c in ['a', 'b', 'c'] {
            db.insert_blob("v1", &h(c), 1, 0).unwrap();
        }
        db.commit(&v, "d", &[put("x.md", None, Some(&h('a')))], 0)
            .unwrap();
        db.commit(&v, "d", &[put("x.md", Some(1), Some(&h('b')))], 10 * DAY_MS)
            .unwrap();
        // 'c' загружено, но ни в одной версии, удалится после ORPHAN_GRACE_MS.

        // Через 20 дней после первой версии (срок 30): всё на месте, кроме 'c'.
        let removed = db.gc(20 * DAY_MS).unwrap();
        assert_eq!(removed, vec![("v1".into(), h('c'))]);
        assert_eq!(db.history("v1", "x.md").unwrap().len(), 2);

        // Через 31 день старая версия и её содержимое уходят, текущая остаётся.
        let removed = db.gc(31 * DAY_MS).unwrap();
        assert_eq!(removed, vec![("v1".into(), h('a'))]);
        assert_eq!(db.history("v1", "x.md").unwrap().len(), 1);
        assert_eq!(db.blob_size("v1", &h('b')).unwrap(), Some(1));

        // history_days = 0: только текущие версии.
        db.update_vault(
            "v1",
            &UpdateVault {
                history_days: Some(0),
                ..Default::default()
            },
        )
        .unwrap();
        db.insert_blob("v1", &h('a'), 1, 40 * DAY_MS).unwrap();
        db.commit(&v, "d", &[put("x.md", Some(2), Some(&h('a')))], 40 * DAY_MS)
            .unwrap();
        db.gc(40 * DAY_MS).unwrap();
        assert_eq!(db.history("v1", "x.md").unwrap().len(), 1);
    }

    #[test]
    fn invites_are_single_use() {
        let db = Db::memory().unwrap();
        db.create_invite("c", None, 0, 100).unwrap();
        assert!(db.redeem_invite("c", "d1", "ПК", "t1", 50).unwrap());
        assert!(!db.redeem_invite("c", "d2", "ПК", "t2", 50).unwrap());
        db.create_invite("e", None, 0, 100).unwrap();
        assert!(!db.redeem_invite("e", "d3", "ПК", "t3", 101).unwrap());
        assert_eq!(db.device_by_token("t1").unwrap().unwrap().id, "d1");
        assert!(db.revoke_device("d1", 60).unwrap());
        assert!(db.device_by_token("t1").unwrap().is_none());
        assert!(db.list_devices(None).unwrap().is_empty());
    }
}
