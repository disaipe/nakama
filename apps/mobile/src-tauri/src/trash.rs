//! Корзина приложения: у Android нет общей корзины. Удалённое пользователем и
//! удалённое синхронизацией с других устройств переносится в
//! `<папка данных>/trash/<время>-<n>/<имя>` и хранится `KEEP`, потом стирается.

use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

/// Сколько хранить удалённое.
pub const KEEP: Duration = Duration::from_secs(30 * 24 * 60 * 60);

pub struct Trash {
    dir: PathBuf,
    /// Номер в имени: два удаления в одну миллисекунду не столкнутся.
    seq: AtomicU64,
}

impl Trash {
    pub fn new(dir: PathBuf) -> Self {
        Self {
            dir,
            seq: AtomicU64::new(0),
        }
    }

    /// Перенести файл или папку в корзину (та же файловая система: `rename`).
    pub fn put(&self, path: &Path) -> io::Result<()> {
        let name = path
            .file_name()
            .ok_or_else(|| io::Error::other(format!("{}: no file name", path.display())))?;
        let ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |d| d.as_millis());
        let n = self.seq.fetch_add(1, Ordering::Relaxed);
        let slot = self.dir.join(format!("{ms}-{n}"));
        fs::create_dir_all(&slot)?;
        fs::rename(path, slot.join(name))
            .inspect_err(|_| {
                let _ = fs::remove_dir(&slot);
            })
            .map_err(|e| io::Error::new(e.kind(), format!("{}: {e}", path.display())))
    }

    /// Стереть то, что лежит дольше `keep` (по времени в имени папки).
    pub fn purge(&self, keep: Duration) {
        let Ok(list) = fs::read_dir(&self.dir) else {
            return;
        };
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |d| d.as_millis());
        for entry in list.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            let Some(ms) = name.split('-').next().and_then(|s| s.parse::<u128>().ok()) else {
                continue;
            };
            if now.saturating_sub(ms) > keep.as_millis()
                && let Err(e) = fs::remove_dir_all(entry.path())
            {
                log::warn!("trash purge {name}: {e}");
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn put_moves_files_and_folders_and_keeps_same_names_apart() {
        let d = tempfile::tempdir().unwrap();
        let lib = d.path().join("library");
        fs::create_dir_all(lib.join("dir")).unwrap();
        fs::write(lib.join("a.md"), "1").unwrap();
        fs::write(lib.join("dir/b.md"), "2").unwrap();
        let t = Trash::new(d.path().join("trash"));
        t.put(&lib.join("a.md")).unwrap();
        fs::write(lib.join("a.md"), "again").unwrap();
        t.put(&lib.join("a.md")).unwrap();
        t.put(&lib.join("dir")).unwrap();
        assert_eq!(fs::read_dir(&lib).unwrap().count(), 0);
        let mut found: Vec<String> = fs::read_dir(d.path().join("trash"))
            .unwrap()
            .flatten()
            .flat_map(|slot| fs::read_dir(slot.path()).unwrap().flatten())
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        found.sort();
        assert_eq!(found, ["a.md", "a.md", "dir"]);
        assert!(t.put(&lib.join("missing.md")).is_err());
    }

    #[test]
    fn purge_removes_only_old_slots() {
        let d = tempfile::tempdir().unwrap();
        let t = Trash::new(d.path().to_path_buf());
        fs::create_dir_all(d.path().join("1000-0")).unwrap();
        fs::create_dir_all(d.path().join("not-a-slot")).unwrap();
        fs::write(d.path().join("x.md"), "").unwrap();
        t.put(&d.path().join("x.md")).unwrap();
        t.purge(KEEP);
        let mut left: Vec<String> = fs::read_dir(d.path())
            .unwrap()
            .flatten()
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        left.sort();
        assert_eq!(left.len(), 2, "{left:?}");
        assert!(left.contains(&"not-a-slot".to_string()));
        assert!(!left.contains(&"1000-0".to_string()));
    }
}
