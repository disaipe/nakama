//! Алгоритм синхронизации одного корня с хранилищем сервера.
//!
//! Для каждого файла сравниваются три состояния: файл на диске, текущая версия
//! сервера и база (`files` в `store.rs` — что было после последней синхронизации).
//!
//! - Получение (`pull`): версии сервера после курсора. Файл на диске не менялся
//!   с базы — принимаем версию сервера (запись атомарная, удаление — в корзину).
//!   Менялся и отличается от версии сервера — **конфликт**: файл на диске не
//!   трогаем, версия сервера ложится в служебную папку, решает пользователь.
//! - Отправка (`push`): файлы, отличающиеся от базы, уходят «поверх версии базы».
//!   Сервер ответил конфликтом — так же, как выше.
//! - Правка сильнее удаления: удалили на одном устройстве, правили на другом —
//!   файл остаётся с правкой, без конфликта.
//! - Переименование: удаление + создание с тем же содержимым приходят в одной
//!   странице — файл переименовывается на диске, а не скачивается заново.
//!
//! Записывая или удаляя файл, движок сверяет время и размер с тем, что видел при
//! решении: пользователь успел изменить файл — действие пропускается до следующего
//! прохода, правка пользователя не теряется.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fmt;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::time::{Duration, UNIX_EPOCH};

use serde::Serialize;
use sync_proto::api::{ChangeInput, CommitResult, Entry, ErrorCode, HistoryEntry};
use sync_proto::content_hash;
use sync_proto::crypto::{self, CryptoError, Meta, VaultKey};

use super::client::{Client, ClientError};
use super::scan::{self, Rules, Stat};
use super::store::{Binding, Conflict, FileRow, Store};

const PAGE: u32 = 500;
const BATCH: usize = 200;
/// Проходов «получить → отправить» за одну синхронизацию (повтор — после ответа
/// сервера, что база устарела из-за удаления).
const ROUNDS: usize = 3;
/// Защита от отключённого диска или подменённой папки: столько синхронизированных
/// файлов пропало разом, а на диске пусто — не удалять ничего на сервере.
const MASS_DELETE_GUARD: usize = 20;

#[derive(Debug)]
pub enum SyncError {
    Client(ClientError),
    Store(rusqlite::Error),
    Io(io::Error),
    Crypto(CryptoError),
    /// Состояние, при котором синхронизация опасна (папка пропала, шифрование не то).
    Refused(String),
}

impl fmt::Display for SyncError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            SyncError::Client(e) => e.fmt(f),
            SyncError::Store(e) => write!(f, "состояние синхронизации: {e}"),
            SyncError::Io(e) => e.fmt(f),
            SyncError::Crypto(e) => e.fmt(f),
            SyncError::Refused(m) => f.write_str(m),
        }
    }
}

impl From<ClientError> for SyncError {
    fn from(e: ClientError) -> Self {
        SyncError::Client(e)
    }
}

impl From<rusqlite::Error> for SyncError {
    fn from(e: rusqlite::Error) -> Self {
        SyncError::Store(e)
    }
}

impl From<io::Error> for SyncError {
    fn from(e: io::Error) -> Self {
        SyncError::Io(e)
    }
}

impl From<CryptoError> for SyncError {
    fn from(e: CryptoError) -> Self {
        SyncError::Crypto(e)
    }
}

pub type Result<T> = std::result::Result<T, SyncError>;

/// Файл, который не синхронизируется.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase", tag = "reason")]
pub enum Skipped {
    /// Больше предела хранилища.
    TooLarge { path: String, size: u64, limit: u64 },
    /// Не удалось синхронизировать (ошибка файла или отказ сервера).
    Failed { path: String, message: String },
}

/// Итог прохода синхронизации.
#[derive(Debug, Clone, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Report {
    pub downloaded: usize,
    pub uploaded: usize,
    pub deleted_local: usize,
    pub deleted_remote: usize,
    pub renamed: usize,
    /// Новые конфликты за проход.
    pub conflicts: usize,
    pub skipped: Vec<Skipped>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Choice {
    /// Оставить файл на диске (в том числе слитый вручную) и записать его поверх версии сервера.
    Local,
    /// Принять версию сервера.
    Remote,
}

/// Функция удаления файла: в приложении — системная корзина.
pub type Remover = dyn Fn(&Path) -> io::Result<()> + Send + Sync;

pub struct Engine<'a> {
    pub binding: &'a Binding,
    /// Канонический путь корня.
    pub root: &'a Path,
    pub store: &'a Store,
    pub client: &'a Client,
    pub key: Option<&'a VaultKey>,
    /// Версии сервера при конфликте: `<sync>/conflicts/<binding>/`.
    pub conflicts_dir: &'a Path,
    pub remove: &'a Remover,
}

/// Файл на диске: хеш и время/размер, по которым он посчитан.
struct Disk {
    hash: String,
    stat: Stat,
    bytes: Option<Vec<u8>>,
}

/// Версия сервера с расшифрованным путём.
struct Remote {
    path: String,
    entry: Entry,
}

struct Put {
    path: String,
    stat: Stat,
    hash: String,
    blob: String,
    base: Option<u64>,
}

enum Pending {
    Put(Put),
    Delete(FileRow),
}

fn ms(ns: i64) -> i64 {
    ns / 1_000_000
}

impl Engine<'_> {
    fn id(&self) -> &str {
        &self.binding.id
    }

    fn vault(&self) -> &str {
        &self.binding.vault
    }

    fn full(&self, rel: &str) -> PathBuf {
        self.root.join(rel)
    }

    /// Ключ записи на сервере для пути.
    fn key_of(&self, path: &str) -> String {
        match self.key {
            Some(k) => k.entry_key(path),
            None => path.to_string(),
        }
    }

    fn meta_of(&self, path: &str, blob: Option<&str>) -> Option<String> {
        self.key.map(|k| {
            k.seal_meta(&Meta {
                path: path.to_string(),
                blob: blob.map(Into::into),
            })
        })
    }

    fn blob_limit(&self, limit: u64) -> u64 {
        if self.key.is_some() {
            limit.saturating_add(crypto::OVERHEAD)
        } else {
            limit
        }
    }

    /// Синхронизировать: получить и отправить изменения.
    pub fn sync(&self) -> Result<Report> {
        if !self.root.is_dir() {
            return Err(SyncError::Refused(format!(
                "папка недоступна: {}",
                self.root.display()
            )));
        }
        let vault = self.client.vault(self.vault())?;
        if vault.encryption.is_some() != self.key.is_some() {
            return Err(SyncError::Refused(
                "шифрование хранилища на сервере не совпадает с подключением".into(),
            ));
        }
        let limit = vault.settings.max_file_size;
        let rules = Rules::load(self.root);
        let mut report = Report::default();
        for _ in 0..ROUNDS {
            self.pull(&rules, limit, &mut report)?;
            if !self.push(&rules, limit, &mut report)? {
                break;
            }
        }
        Ok(report)
    }

    // ---- Диск ----

    /// Хеш файла на диске; по базе, если время и размер не менялись.
    fn disk(&self, path: &str, row: Option<&FileRow>) -> io::Result<Option<Disk>> {
        let full = self.full(path);
        let Some(stat) = scan::stat(&full)? else {
            return Ok(None);
        };
        if let Some(r) = row
            && let Some(hash) = &r.hash
            && r.mtime == stat.mtime
            && r.size == stat.size
        {
            return Ok(Some(Disk {
                hash: hash.clone(),
                stat,
                bytes: None,
            }));
        }
        let bytes = match fs::read(&full) {
            Ok(b) => b,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(e),
        };
        Ok(Some(Disk {
            hash: content_hash(&bytes),
            stat,
            bytes: Some(bytes),
        }))
    }

    /// Папка для файла внутри корня (без выхода по символическим ссылкам).
    fn ensure_parent(&self, full: &Path) -> io::Result<()> {
        let parent = full.parent().ok_or_else(|| io::Error::other("нет папки"))?;
        fs::create_dir_all(parent)?;
        if !parent.canonicalize()?.starts_with(self.root) {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                format!("путь выходит за пределы папки: {}", full.display()),
            ));
        }
        Ok(())
    }

    /// Записать файл, если на диске всё ещё `expect` (`None` — файла нет).
    /// `Ok(None)` — файл успели изменить, запись пропущена.
    fn write_local(
        &self,
        path: &str,
        bytes: &[u8],
        expect: Option<Stat>,
        mtime_ms: i64,
    ) -> io::Result<Option<Stat>> {
        let full = self.full(path);
        self.ensure_parent(&full)?;
        if scan::stat(&full)? != expect {
            return Ok(None);
        }
        crate::files::write_atomic(&full, bytes).map_err(|e| io::Error::other(e.to_string()))?;
        if mtime_ms > 0 {
            let time = UNIX_EPOCH + Duration::from_millis(mtime_ms as u64);
            // Время файла — как на устройстве, где его изменили; не вышло — не беда.
            if let Ok(f) = fs::File::options().write(true).open(&full) {
                let _ = f.set_modified(time);
            }
        }
        scan::stat(&full)
    }

    /// Удалить файл, если он всё ещё `expect`; пустые папки над ним — тоже.
    fn remove_local(&self, path: &str, expect: Stat) -> io::Result<bool> {
        let full = self.full(path);
        if scan::stat(&full)? != Some(expect) {
            return Ok(false);
        }
        (self.remove)(&full)?;
        self.prune_dirs(&full);
        Ok(true)
    }

    fn prune_dirs(&self, full: &Path) {
        let mut dir = full.parent();
        while let Some(d) = dir {
            if d == self.root || !d.starts_with(self.root) || fs::remove_dir(d).is_err() {
                break;
            }
            dir = d.parent();
        }
    }

    fn conflict_file(&self, path: &str) -> PathBuf {
        self.conflicts_dir.join(content_hash(path.as_bytes()))
    }

    fn save_conflict(&self, remote: &Remote, bytes: &[u8]) -> Result<()> {
        fs::create_dir_all(self.conflicts_dir)?;
        crate::files::write_atomic(&self.conflict_file(&remote.path), bytes)
            .map_err(|e| io::Error::other(e.to_string()))?;
        let e = &remote.entry;
        self.store.put_conflict(
            self.id(),
            &Conflict {
                path: remote.path.clone(),
                seq: e.seq,
                blob: e.blob.clone().unwrap_or_default(),
                hash: content_hash(bytes),
                device: e.device.clone(),
                time: e.time,
            },
        )?;
        Ok(())
    }

    fn drop_conflict(&self, path: &str) -> Result<()> {
        self.store.remove_conflict(self.id(), path)?;
        let _ = fs::remove_file(self.conflict_file(path));
        Ok(())
    }

    // ---- Сервер ----

    fn decode(&self, entry: Entry) -> Option<Remote> {
        let path = match self.key {
            None => entry.key.clone(),
            Some(k) => {
                let meta = entry.meta.as_deref()?;
                match k.open_meta(&entry.key, entry.blob.as_deref(), meta) {
                    Ok(m) => m.path,
                    Err(e) => {
                        log::warn!("sync: версия {} не расшифровалась: {e}", entry.seq);
                        return None;
                    }
                }
            }
        };
        if let Err(e) = sync_proto::path::validate(&path) {
            log::warn!("sync: путь с сервера отклонён ({e}): {path:?}");
            return None;
        }
        Some(Remote { path, entry })
    }

    /// Содержимое версии сервера (расшифрованное).
    fn fetch(&self, entry: &Entry, limit: u64) -> Result<Vec<u8>> {
        let blob = entry
            .blob
            .as_deref()
            .ok_or_else(|| SyncError::Refused("у удаления нет содержимого".into()))?;
        let bytes = self
            .client
            .get_blob(self.vault(), blob, self.blob_limit(limit))?;
        Ok(match self.key {
            Some(k) => k.open_content(&bytes)?,
            None => bytes,
        })
    }

    fn tombstone(&self, path: &str, seq: u64) -> Result<()> {
        self.store.put_file(
            self.id(),
            &FileRow {
                path: path.into(),
                seq,
                blob: None,
                hash: None,
                mtime: 0,
                size: 0,
            },
        )?;
        Ok(())
    }

    fn record(&self, path: &str, entry: &Entry, hash: &str, stat: Stat) -> Result<()> {
        self.store.put_file(
            self.id(),
            &FileRow {
                path: path.into(),
                seq: entry.seq,
                blob: entry.blob.clone(),
                hash: Some(hash.into()),
                mtime: stat.mtime,
                size: stat.size,
            },
        )?;
        Ok(())
    }

    // ---- Получение ----

    fn pull(&self, rules: &Rules, limit: u64, report: &mut Report) -> Result<()> {
        let mut cursor = self
            .store
            .binding(self.id())?
            .map_or(self.binding.cursor, |b| b.cursor);
        loop {
            let page = self.client.changes(self.vault(), cursor, PAGE)?;
            let remotes: Vec<Remote> = page
                .entries
                .into_iter()
                .filter_map(|e| self.decode(e))
                .filter(|r| rules.allows(&r.path, false))
                .collect();
            let done = self.renames(&remotes, report)?;
            for r in remotes.iter().filter(|r| !done.contains(&r.entry.seq)) {
                match self.apply(r, limit, report) {
                    Ok(()) => {}
                    // Ошибка одного файла (диск, расшифровка) не останавливает остальные.
                    Err(SyncError::Io(e)) => report.skipped.push(Skipped::Failed {
                        path: r.path.clone(),
                        message: e.to_string(),
                    }),
                    Err(SyncError::Crypto(e)) => report.skipped.push(Skipped::Failed {
                        path: r.path.clone(),
                        message: e.to_string(),
                    }),
                    Err(e) => return Err(e),
                }
            }
            cursor = page.next;
            self.store.set_cursor(self.id(), cursor)?;
            if !page.more {
                return Ok(());
            }
        }
    }

    /// Пары «удаление A + создание B с тем же содержимым» в странице — переименование
    /// на диске. Возвращает `seq` обработанных версий.
    fn renames(&self, remotes: &[Remote], report: &mut Report) -> Result<HashSet<u64>> {
        let mut gone: HashMap<String, Vec<(&Remote, FileRow, Stat)>> = HashMap::new();
        for r in remotes.iter().filter(|r| r.entry.blob.is_none()) {
            let Some(row) = self.store.file(self.id(), &r.path)? else {
                continue;
            };
            let (Some(blob), Some(_)) = (&row.blob, &row.hash) else {
                continue;
            };
            if row.seq == r.entry.seq || self.store.conflict(self.id(), &r.path)?.is_some() {
                continue;
            }
            // Только файл, не менявшийся с базы (сверяем время и размер).
            if let Some(stat) = scan::stat(&self.full(&r.path))?
                && stat.mtime == row.mtime
                && stat.size == row.size
            {
                gone.entry(blob.clone()).or_default().push((r, row, stat));
            }
        }
        let mut done = HashSet::new();
        if gone.is_empty() {
            return Ok(done);
        }
        for r in remotes {
            let Some(blob) = &r.entry.blob else { continue };
            let Some(list) = gone.get_mut(blob) else {
                continue;
            };
            let target = self.full(&r.path);
            let free = scan::stat(&target)?.is_none()
                && self
                    .store
                    .file(self.id(), &r.path)?
                    .is_none_or(|f| f.hash.is_none())
                && self.store.conflict(self.id(), &r.path)?.is_none();
            if !free {
                continue;
            }
            let Some((from, row, stat)) = list.pop() else {
                continue;
            };
            let source = self.full(&from.path);
            if scan::stat(&source)? != Some(stat) {
                continue;
            }
            self.ensure_parent(&target)?;
            fs::rename(&source, &target)?;
            self.prune_dirs(&source);
            let new_stat = scan::stat(&target)?.unwrap_or(stat);
            let hash = row.hash.clone().unwrap_or_default();
            self.record(&r.path, &r.entry, &hash, new_stat)?;
            self.tombstone(&from.path, from.entry.seq)?;
            done.insert(r.entry.seq);
            done.insert(from.entry.seq);
            report.renamed += 1;
        }
        Ok(done)
    }

    fn apply(&self, r: &Remote, limit: u64, report: &mut Report) -> Result<()> {
        let path = &r.path;
        let e = &r.entry;
        let row = self.store.file(self.id(), path)?;
        if row.as_ref().is_some_and(|x| x.seq == e.seq) {
            return Ok(());
        }
        if e.size > self.blob_limit(limit) {
            report.skipped.push(Skipped::TooLarge {
                path: path.clone(),
                size: e.size,
                limit,
            });
            return Ok(());
        }

        // Конфликт ещё не решён: держим в нём свежую версию сервера.
        if let Some(c) = self.store.conflict(self.id(), path)? {
            if e.blob.is_none() {
                // На сервере удалили, а здесь правка — правка остаётся.
                self.drop_conflict(path)?;
                return self.tombstone(path, e.seq);
            }
            if c.seq != e.seq {
                let bytes = self.fetch(e, limit)?;
                self.save_conflict(r, &bytes)?;
            }
            return Ok(());
        }

        let disk = self.disk(path, row.as_ref())?;
        let base = row.as_ref().and_then(|x| x.hash.as_ref());
        let unchanged = disk.as_ref().map(|d| &d.hash) == base;

        let Some(_) = &e.blob else {
            // Удаление на сервере.
            if unchanged && let Some(d) = disk {
                if !self.remove_local(path, d.stat)? {
                    return Ok(());
                }
                report.deleted_local += 1;
            }
            // Правили здесь — файл остаётся и уйдёт на сервер поверх надгробия.
            return self.tombstone(path, e.seq);
        };

        let bytes = self.fetch(e, limit)?;
        let hash = content_hash(&bytes);
        match disk {
            // Нового файла здесь нет или его удалили здесь (правка сильнее удаления).
            None => {
                if let Some(stat) = self.write_local(path, &bytes, None, e.mtime)? {
                    self.record(path, e, &hash, stat)?;
                    report.downloaded += 1;
                }
            }
            Some(d) if d.hash == hash => self.record(path, e, &hash, d.stat)?,
            Some(d) if unchanged => {
                if let Some(stat) = self.write_local(path, &bytes, Some(d.stat), e.mtime)? {
                    self.record(path, e, &hash, stat)?;
                    report.downloaded += 1;
                }
            }
            Some(d) => {
                self.save_conflict(r, &bytes)?;
                report.conflicts += 1;
                // Правка этого устройства — на сервер конфликтной версией (в историю):
                // она сохранится, даже если с этим диском что-то случится.
                if let Some(local) = &d.bytes
                    && let Err(e) = self.store_conflict_copy(path, &d, local, row.as_ref())
                {
                    log::warn!("sync: конфликтная версия {path} не отправлена: {e}");
                }
            }
        }
        Ok(())
    }

    fn store_conflict_copy(
        &self,
        path: &str,
        disk: &Disk,
        bytes: &[u8],
        row: Option<&FileRow>,
    ) -> Result<()> {
        let rows = self.store.files(self.id())?;
        let known = rows
            .iter()
            .filter_map(|r| Some((r.hash.clone()?, r.blob.clone()?)))
            .collect();
        let blob = self.upload(bytes, &disk.hash, &known)?;
        self.client.commit(
            self.vault(),
            vec![ChangeInput {
                key: self.key_of(path),
                base: row.map(|r| r.seq),
                blob: Some(blob.clone()),
                mtime: ms(disk.stat.mtime),
                meta: self.meta_of(path, Some(&blob)),
            }],
        )?;
        Ok(())
    }

    // ---- Отправка ----

    /// Конфликты, которые решились сами: файл стал как версия сервера или его удалили.
    fn settle_conflicts(&self, limit: u64) -> Result<HashSet<String>> {
        let mut open = HashSet::new();
        for c in self.store.conflicts(self.id())? {
            let row = self.store.file(self.id(), &c.path)?;
            match self.disk(&c.path, row.as_ref())? {
                Some(d) if d.hash == c.hash => {
                    self.settle(&c, d.stat)?;
                }
                None => {
                    // Удалили файл с конфликтом — правка сервера сильнее удаления.
                    let bytes = match fs::read(self.conflict_file(&c.path)) {
                        Ok(b) => b,
                        Err(_) => self.fetch(&conflict_entry(&c), limit)?,
                    };
                    if let Some(stat) = self.write_local(&c.path, &bytes, None, 0)? {
                        self.settle(&c, stat)?;
                    } else {
                        open.insert(c.path);
                    }
                }
                Some(_) => {
                    open.insert(c.path);
                }
            }
        }
        Ok(open)
    }

    fn settle(&self, c: &Conflict, stat: Stat) -> Result<()> {
        self.store.put_file(
            self.id(),
            &FileRow {
                path: c.path.clone(),
                seq: c.seq,
                blob: Some(c.blob.clone()),
                hash: Some(c.hash.clone()),
                mtime: stat.mtime,
                size: stat.size,
            },
        )?;
        self.drop_conflict(&c.path)
    }

    /// Отправить изменения; `true` — нужен ещё проход (база устарела).
    fn push(&self, rules: &Rules, limit: u64, report: &mut Report) -> Result<bool> {
        let open = self.settle_conflicts(limit)?;
        let files = scan::scan(self.root, rules)?;
        let rows: BTreeMap<String, FileRow> = self
            .store
            .files(self.id())?
            .into_iter()
            .map(|r| (r.path.clone(), r))
            .collect();

        // Пропавшие с диска файлы (не исключённые правилами, а именно удалённые).
        let deletes: Vec<FileRow> = rows
            .values()
            .filter(|r| r.hash.is_some() && !files.contains_key(&r.path) && !open.contains(&r.path))
            .filter(|r| !self.full(&r.path).exists())
            .cloned()
            .collect();
        if files.is_empty() && deletes.len() >= MASS_DELETE_GUARD {
            return Err(SyncError::Refused(format!(
                "папка пуста, а синхронизировано {} файлов — удаление на сервере остановлено",
                deletes.len()
            )));
        }

        // Содержимое, которое уже есть на сервере (шифрованные: тот же открытый хеш).
        let mut known: HashMap<String, String> = rows
            .values()
            .filter_map(|r| Some((r.hash.clone()?, r.blob.clone()?)))
            .collect();

        let mut pending = Vec::new();
        for (path, stat) in &files {
            if open.contains(path) {
                continue;
            }
            let row = rows.get(path);
            if let Some(r) = row
                && r.hash.is_some()
                && r.mtime == stat.mtime
                && r.size == stat.size
            {
                continue;
            }
            if stat.size > limit {
                report.skipped.push(Skipped::TooLarge {
                    path: path.clone(),
                    size: stat.size,
                    limit,
                });
                continue;
            }
            let Some(disk) = self.disk(path, None)? else {
                continue;
            };
            if let Some(r) = row
                && r.hash.as_deref() == Some(disk.hash.as_str())
            {
                // Тронули, но не изменили (время файла другое) — запомнить новое время.
                self.store.put_file(
                    self.id(),
                    &FileRow {
                        mtime: disk.stat.mtime,
                        size: disk.stat.size,
                        ..r.clone()
                    },
                )?;
                continue;
            }
            let bytes = disk.bytes.unwrap_or_default();
            let blob = match self.upload(&bytes, &disk.hash, &known) {
                Ok(b) => b,
                Err(SyncError::Client(ClientError::Server {
                    code: ErrorCode::TooLarge,
                    ..
                })) => {
                    report.skipped.push(Skipped::TooLarge {
                        path: path.clone(),
                        size: stat.size,
                        limit,
                    });
                    continue;
                }
                Err(e) => return Err(e),
            };
            known.insert(disk.hash.clone(), blob.clone());
            pending.push(Pending::Put(Put {
                path: path.clone(),
                stat: disk.stat,
                hash: disk.hash,
                blob,
                base: row.map(|r| r.seq),
            }));
        }
        // Удаления — первыми: переименование придёт на другие устройства парой
        // «удаление, создание» в одной странице.
        let mut all: Vec<Pending> = deletes.into_iter().map(Pending::Delete).collect();
        all.extend(pending);

        let mut again = false;
        for batch in all.chunks(BATCH) {
            let changes = batch
                .iter()
                .map(|p| match p {
                    Pending::Put(p) => ChangeInput {
                        key: self.key_of(&p.path),
                        base: p.base,
                        blob: Some(p.blob.clone()),
                        mtime: ms(p.stat.mtime),
                        meta: self.meta_of(&p.path, Some(&p.blob)),
                    },
                    Pending::Delete(r) => ChangeInput {
                        key: self.key_of(&r.path),
                        base: Some(r.seq),
                        blob: None,
                        mtime: 0,
                        meta: self.meta_of(&r.path, None),
                    },
                })
                .collect();
            let results = self.client.commit(self.vault(), changes)?;
            for (p, result) in batch.iter().zip(results) {
                again |= self.committed(p, result, limit, report)?;
            }
        }
        Ok(again)
    }

    fn upload(&self, bytes: &[u8], hash: &str, known: &HashMap<String, String>) -> Result<String> {
        match self.key {
            None => {
                if !self.client.has_blob(self.vault(), hash)? {
                    self.client.put_blob(self.vault(), hash, bytes.to_vec())?;
                }
                Ok(hash.to_string())
            }
            Some(k) => {
                if let Some(blob) = known.get(hash)
                    && self.client.has_blob(self.vault(), blob)?
                {
                    return Ok(blob.clone());
                }
                let sealed = k.seal_content(bytes);
                let blob = content_hash(&sealed);
                self.client.put_blob(self.vault(), &blob, sealed)?;
                Ok(blob)
            }
        }
    }

    /// Ответ сервера на одно изменение; `true` — нужен ещё проход.
    fn committed(
        &self,
        p: &Pending,
        result: CommitResult,
        limit: u64,
        report: &mut Report,
    ) -> Result<bool> {
        let path = match p {
            Pending::Put(p) => &p.path,
            Pending::Delete(r) => &r.path,
        };
        match result {
            CommitResult::Applied { seq } => match p {
                Pending::Put(p) => {
                    self.store.put_file(
                        self.id(),
                        &FileRow {
                            path: p.path.clone(),
                            seq,
                            blob: Some(p.blob.clone()),
                            hash: Some(p.hash.clone()),
                            mtime: p.stat.mtime,
                            size: p.stat.size,
                        },
                    )?;
                    report.uploaded += 1;
                }
                Pending::Delete(r) => {
                    if seq == 0 {
                        self.store.remove_file(self.id(), &r.path)?;
                    } else {
                        self.tombstone(&r.path, seq)?;
                    }
                    report.deleted_remote += 1;
                }
            },
            CommitResult::Conflict { head, .. } => {
                let remote = Remote {
                    path: path.clone(),
                    entry: head,
                };
                if remote.entry.blob.is_none() {
                    // На сервере удалено позже нашей базы: правка сильнее — повторить поверх надгробия.
                    self.tombstone(path, remote.entry.seq)?;
                    return Ok(matches!(p, Pending::Put(_)));
                }
                let bytes = self.fetch(&remote.entry, limit)?;
                let hash = content_hash(&bytes);
                match p {
                    Pending::Put(put) if put.hash == hash => {
                        self.record(path, &remote.entry, &hash, put.stat)?;
                    }
                    Pending::Put(_) => {
                        self.save_conflict(&remote, &bytes)?;
                        report.conflicts += 1;
                    }
                    // Удалили здесь, а там правили — вернуть файл с правкой.
                    Pending::Delete(_) => {
                        if let Some(stat) =
                            self.write_local(path, &bytes, None, remote.entry.mtime)?
                        {
                            self.record(path, &remote.entry, &hash, stat)?;
                            report.downloaded += 1;
                        }
                    }
                }
            }
            CommitResult::Rejected { code, message } => {
                report.skipped.push(match (code, p) {
                    (ErrorCode::TooLarge, Pending::Put(put)) => Skipped::TooLarge {
                        path: path.clone(),
                        size: put.stat.size,
                        limit,
                    },
                    _ => Skipped::Failed {
                        path: path.clone(),
                        message,
                    },
                });
            }
        }
        Ok(false)
    }

    // ---- Конфликты, история ----

    /// Содержимое версии сервера в конфликте.
    pub fn conflict_content(&self, path: &str) -> Result<Vec<u8>> {
        self.store
            .conflict(self.id(), path)?
            .ok_or_else(|| SyncError::Refused(format!("конфликта нет: {path}")))?;
        Ok(fs::read(self.conflict_file(path))?)
    }

    /// Решить конфликт. `Local` — файл на диске (в том числе слитый) уйдёт поверх
    /// версии сервера при следующей синхронизации; `Remote` — версия сервера на диск.
    pub fn resolve(&self, path: &str, choice: Choice) -> Result<()> {
        let c = self
            .store
            .conflict(self.id(), path)?
            .ok_or_else(|| SyncError::Refused(format!("конфликта нет: {path}")))?;
        match choice {
            Choice::Local => {
                // База = версия сервера; время 0 — хеш файла посчитается заново.
                self.store.put_file(
                    self.id(),
                    &FileRow {
                        path: c.path.clone(),
                        seq: c.seq,
                        blob: Some(c.blob.clone()),
                        hash: Some(c.hash.clone()),
                        mtime: 0,
                        size: 0,
                    },
                )?;
                self.drop_conflict(path)
            }
            Choice::Remote => {
                let bytes = fs::read(self.conflict_file(path))?;
                let current = scan::stat(&self.full(path))?;
                let stat = self
                    .write_local(path, &bytes, current, 0)?
                    .ok_or_else(|| SyncError::Refused("файл изменился, повторите".into()))?;
                self.settle(&c, stat)
            }
        }
    }

    /// Версии файла на сервере, новые сверху.
    pub fn history(&self, path: &str) -> Result<Vec<HistoryEntry>> {
        let key = self.key_of(path);
        let list = self.client.history(self.vault(), &key)?;
        Ok(list
            .into_iter()
            .filter(|h| match self.key {
                // Проверить, что версия действительно от этого файла.
                Some(k) => h
                    .entry
                    .meta
                    .as_deref()
                    .is_some_and(|m| k.open_meta(&key, h.entry.blob.as_deref(), m).is_ok()),
                None => true,
            })
            .collect())
    }

    /// Содержимое версии из истории (`blob` — из `history`).
    pub fn version_content(&self, blob: &str, limit: u64) -> Result<Vec<u8>> {
        let bytes = self
            .client
            .get_blob(self.vault(), blob, self.blob_limit(limit))?;
        Ok(match self.key {
            Some(k) => k.open_content(&bytes)?,
            None => bytes,
        })
    }
}

/// Версия сервера из записи конфликта (если её файл потерялся — скачать заново).
fn conflict_entry(c: &Conflict) -> Entry {
    Entry {
        key: String::new(),
        seq: c.seq,
        blob: Some(c.blob.clone()),
        size: 0,
        mtime: 0,
        meta: None,
        device: c.device.clone(),
        time: c.time,
    }
}
