//! Файлы корня, которые синхронизируются: всё, что показывает дерево `files.rs`
//! (без скрытых, без символических ссылок, без `node_modules`/`target`), кроме
//! попавшего под правила `.nakamaignore` в корне (синтаксис gitignore).

use std::collections::BTreeMap;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use ignore::gitignore::{Gitignore, GitignoreBuilder};

use crate::files::SKIPPED_DIRS;

/// Файл правил исключений в корне (сам он скрытый и не синхронизируется).
pub const IGNORE_FILE: &str = ".nakamaignore";

/// Больше файлов в корне не синхронизируем (как предел дерева `files.rs`).
const MAX_FILES: usize = 50_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Stat {
    /// Время изменения, нс Unix.
    pub mtime: i64,
    pub size: u64,
}

pub fn stat(path: &Path) -> io::Result<Option<Stat>> {
    match fs::symlink_metadata(path) {
        Ok(m) if m.is_file() => Ok(Some(Stat {
            mtime: m
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map_or(0, |d| d.as_nanos() as i64),
            size: m.len(),
        })),
        Ok(_) => Ok(None),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e),
    }
}

/// Правила исключений корня.
pub struct Rules {
    root: PathBuf,
    ignore: Gitignore,
}

impl Rules {
    pub fn load(root: &Path) -> Self {
        let mut b = GitignoreBuilder::new(root);
        let file = root.join(IGNORE_FILE);
        if file.is_file()
            && let Some(e) = b.add(&file)
        {
            log::warn!("{}: {e}", file.display());
        }
        let ignore = b.build().unwrap_or_else(|e| {
            log::warn!("{}: {e}", file.display());
            Gitignore::empty()
        });
        Self {
            root: root.to_path_buf(),
            ignore,
        }
    }

    /// Путь (относительный, `/`) синхронизируется: не скрыт, не пропускаемая папка, не исключён.
    pub fn allows(&self, rel: &str, is_dir: bool) -> bool {
        if sync_proto::path::is_hidden(rel) {
            return false;
        }
        let mut parts = rel.split('/').peekable();
        while let Some(p) = parts.next() {
            let dir = parts.peek().is_some() || is_dir;
            if dir && SKIPPED_DIRS.contains(&p) {
                return false;
            }
        }
        !self
            .ignore
            .matched_path_or_any_parents(self.root.join(rel), is_dir)
            .is_ignore()
    }
}

/// Все синхронизируемые файлы корня: путь → время и размер.
pub fn scan(root: &Path, rules: &Rules) -> io::Result<BTreeMap<String, Stat>> {
    let mut out = BTreeMap::new();
    walk(root, "", rules, &mut out)?;
    Ok(out)
}

fn walk(dir: &Path, rel: &str, rules: &Rules, out: &mut BTreeMap<String, Stat>) -> io::Result<()> {
    let entries = match fs::read_dir(dir) {
        Ok(e) => e,
        // Папку удалили во время обхода.
        Err(e) if e.kind() == io::ErrorKind::NotFound && !rel.is_empty() => return Ok(()),
        Err(e) => return Err(e),
    };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        let path = if rel.is_empty() {
            name.clone()
        } else {
            format!("{rel}/{name}")
        };
        // file_type не следует по ссылкам: symlink-и пропускаем.
        let Ok(ft) = entry.file_type() else { continue };
        if ft.is_dir() {
            if rules.allows(&path, true) {
                walk(&entry.path(), &path, rules, out)?;
            }
        } else if ft.is_file() && rules.allows(&path, false) {
            if sync_proto::path::validate(&path).is_err() {
                continue;
            }
            if let Some(s) = stat(&entry.path())? {
                out.insert(path, s);
                if out.len() > MAX_FILES {
                    return Err(io::Error::other(format!(
                        "больше {MAX_FILES} файлов — это не похоже на библиотеку документов"
                    )));
                }
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scans_like_tree_with_ignore_rules() {
        let d = tempfile::tempdir().unwrap();
        let root = d.path().canonicalize().unwrap();
        for f in [
            "a.md",
            "Папка/b.md",
            "Папка/img.png",
            ".git/config",
            "x/.obsidian/w.json",
            "node_modules/p/i.js",
            "drafts/c.md",
            "secret.env",
            "keep/target.md",
        ] {
            let p = root.join(f);
            fs::create_dir_all(p.parent().unwrap()).unwrap();
            fs::write(&p, "x").unwrap();
        }
        std::os::unix::fs::symlink(root.join("a.md"), root.join("link.md")).unwrap();
        fs::write(root.join(IGNORE_FILE), "drafts/\n*.env\n").unwrap();

        let rules = Rules::load(&root);
        let files: Vec<_> = scan(&root, &rules).unwrap().into_keys().collect();
        assert_eq!(
            files,
            vec!["a.md", "keep/target.md", "Папка/b.md", "Папка/img.png"]
        );
        assert!(!rules.allows("drafts/c.md", false));
        assert!(!rules.allows("target/x", false));
        assert!(
            rules.allows("target", false),
            "файл с таким именем — не папка"
        );
    }
}
