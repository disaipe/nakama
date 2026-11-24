//! Правка файлов рабочего каталога из просмотра изменений: прочитать файл с версией,
//! взять его версию из индекса или HEAD (для сравнения), записать обратно.
//!
//! Только внутри рабочего каталога, который пользователь добавил (или его worktree):
//! путь — из обычных компонентов, после разрешения symlink остаётся внутри каталога,
//! в `.git` не заходит. Запись — атомарная и только поверх существующего файла;
//! с `expected_version` — только если файл с тех пор не меняли.

use std::fs;
use std::path::{Component, Path, PathBuf};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};

use super::{
    ErrorCode, GitError, GitState, READ_TIMEOUT, Result, blocking, ensure_git, run_accepting,
};
use crate::files::{file_version, write_atomic};

/// Больше — не редактируем: такой файл не правят в просмотре изменений.
const MAX_EDIT_BYTES: u64 = 8 << 20;

#[derive(Serialize, Debug)]
pub struct EditText {
    content: String,
    version: String,
}

#[derive(Serialize, Debug)]
pub struct EditWritten {
    version: String,
}

#[derive(Deserialize, Debug, Clone, Copy, PartialEq)]
#[serde(rename_all = "snake_case")]
pub enum BaseRev {
    /// Индекс (подготовленная версия, stage 0).
    Index,
    /// Последний коммит.
    Head,
}

/// Файл `rel` внутри рабочего каталога `tree` (каталог и файл существуют).
fn resolve(tree: &Path, rel: &str) -> Result<PathBuf> {
    let invalid = |why: &str| GitError::new(ErrorCode::Invalid, format!("{why}: {rel:?}"));
    let rel_path = Path::new(rel);
    let normal = !rel.is_empty()
        && !rel.contains('\0')
        && rel_path
            .components()
            .all(|c| matches!(c, Component::Normal(_)));
    if !normal {
        return Err(invalid("not a path inside the working tree"));
    }
    if rel_path
        .components()
        .next()
        .is_some_and(|c| c.as_os_str() == ".git")
    {
        return Err(invalid("path inside .git"));
    }
    let root = tree
        .canonicalize()
        .map_err(|e| GitError::new(ErrorCode::Io, format!("{}: {e}", tree.display())))?;
    let full = root.join(rel_path);
    let real = full.canonicalize().map_err(|e| not_found_or_io(&full, e))?;
    if !real.starts_with(&root) || real.starts_with(root.join(".git")) {
        return Err(invalid("path leaves the working tree"));
    }
    if !real.is_file() {
        return Err(invalid("not a file"));
    }
    Ok(real)
}

fn not_found_or_io(path: &Path, e: std::io::Error) -> GitError {
    let code = if e.kind() == std::io::ErrorKind::NotFound {
        ErrorCode::NotFound
    } else {
        ErrorCode::Io
    };
    GitError::new(code, format!("{}: {e}", path.display()))
}

/// Текст для редактора: не больше предела, UTF-8 без нулевых байтов.
fn text_of(bytes: Vec<u8>, what: &str) -> Result<String> {
    if bytes.len() as u64 > MAX_EDIT_BYTES {
        return Err(GitError::new(
            ErrorCode::TooLarge,
            format!("{what}: {} bytes", bytes.len()),
        ));
    }
    if bytes.contains(&0) {
        return Err(GitError::new(ErrorCode::Binary, format!("{what}: binary")));
    }
    String::from_utf8(bytes)
        .map_err(|_| GitError::new(ErrorCode::Binary, format!("{what}: not UTF-8 text")))
}

fn version(file: &Path) -> Result<String> {
    file_version(file).map_err(|e| not_found_or_io(file, e))
}

pub(crate) fn read_file(tree: &Path, rel: &str) -> Result<EditText> {
    let file = resolve(tree, rel)?;
    let len = fs::metadata(&file)
        .map_err(|e| not_found_or_io(&file, e))?
        .len();
    if len > MAX_EDIT_BYTES {
        return Err(GitError::new(
            ErrorCode::TooLarge,
            format!("{rel}: {len} bytes"),
        ));
    }
    let version = version(&file)?;
    let bytes = fs::read(&file).map_err(|e| not_found_or_io(&file, e))?;
    Ok(EditText {
        content: text_of(bytes, rel)?,
        version,
    })
}

/// Версия файла в индексе или HEAD — в виде рабочего каталога (фильтры `.gitattributes`,
/// `core.autocrlf`), чтобы сравнение с файлом на диске не показывало лишних изменений.
/// Файла там нет — `None`.
pub(crate) fn base_text(tree: &Path, rel: &str, from: BaseRev) -> Result<Option<String>> {
    // Тот же разбор пути, но файла на диске может и не быть (удалён).
    let rel_path = Path::new(rel);
    if rel.is_empty()
        || rel.contains('\0')
        || !rel_path
            .components()
            .all(|c| matches!(c, Component::Normal(_)))
    {
        return Err(GitError::new(
            ErrorCode::Invalid,
            format!("not a path inside the working tree: {rel:?}"),
        ));
    }
    ensure_git()?;
    let spec = match from {
        BaseRev::Index => format!(":0:{rel}"),
        BaseRev::Head => format!("HEAD:{rel}"),
    };
    // Есть ли такой объект: нет HEAD или файла нет в индексе — код 128 и пустой вывод.
    let kind = run_accepting(
        Some(tree),
        &["cat-file", "-t", "--end-of-options", &spec],
        READ_TIMEOUT,
        &[0, 128],
    )?;
    if String::from_utf8_lossy(&kind).trim() != "blob" {
        return Ok(None);
    }
    let out = run_accepting(
        Some(tree),
        &["cat-file", "--filters", "--end-of-options", &spec],
        READ_TIMEOUT,
        &[0],
    )?;
    text_of(out, rel).map(Some)
}

pub(crate) fn write_file(
    tree: &Path,
    rel: &str,
    content: &str,
    expected: Option<&str>,
) -> Result<EditWritten> {
    let file = resolve(tree, rel)?;
    if content.len() as u64 > MAX_EDIT_BYTES {
        return Err(GitError::new(
            ErrorCode::TooLarge,
            format!("{rel}: {} bytes", content.len()),
        ));
    }
    if let Some(expected) = expected
        && version(&file)? != expected
    {
        return Err(GitError::new(
            ErrorCode::Changed,
            format!("{rel} changed on disk"),
        ));
    }
    write_atomic(&file, content.as_bytes())
        .map_err(|e| GitError::new(ErrorCode::Io, format!("{rel}: {e:?}")))?;
    Ok(EditWritten {
        version: version(&file)?,
    })
}

/// Текст файла рабочего каталога и его версия (для записи с проверкой).
#[tauri::command]
pub async fn git_read_file(
    app: AppHandle,
    plugin: String,
    path: String,
    file: String,
) -> Result<EditText> {
    blocking(move || {
        app.state::<GitState>().authorize(&plugin, &path)?;
        read_file(Path::new(&path), &file)
    })
    .await
}

/// Версия файла в индексе или HEAD (`None` — там его нет).
#[tauri::command]
pub async fn git_base_text(
    app: AppHandle,
    plugin: String,
    path: String,
    file: String,
    from: BaseRev,
) -> Result<Option<String>> {
    blocking(move || {
        app.state::<GitState>().authorize(&plugin, &path)?;
        base_text(Path::new(&path), &file, from)
    })
    .await
}

/// Перезаписать файл рабочего каталога; с `expected_version` — только если он не менялся.
#[tauri::command]
pub async fn git_write_file(
    app: AppHandle,
    plugin: String,
    path: String,
    file: String,
    content: String,
    expected_version: Option<String>,
) -> Result<EditWritten> {
    blocking(move || {
        app.state::<GitState>().authorize(&plugin, &path)?;
        write_file(
            Path::new(&path),
            &file,
            &content,
            expected_version.as_deref(),
        )
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::super::tests::{git, repo_with_commit, tmp};
    use super::*;

    #[test]
    fn read_write_with_version_check() {
        let (_d, dir) = tmp();
        repo_with_commit(&dir);
        let first = read_file(&dir, "a.txt").unwrap();
        assert_eq!(first.content, "one\n");
        let written = write_file(&dir, "a.txt", "two\r\n", Some(&first.version)).unwrap();
        assert_eq!(fs::read_to_string(dir.join("a.txt")).unwrap(), "two\r\n");
        // Старая версия — файл с тех пор записан: отказ, содержимое не тронуто.
        let err = write_file(&dir, "a.txt", "three\n", Some(&first.version)).unwrap_err();
        assert_eq!(err.code, ErrorCode::Changed);
        assert_eq!(fs::read_to_string(dir.join("a.txt")).unwrap(), "two\r\n");
        write_file(&dir, "a.txt", "three\n", Some(&written.version)).unwrap();
        assert_eq!(fs::read_to_string(dir.join("a.txt")).unwrap(), "three\n");
    }

    #[test]
    fn paths_stay_inside_the_working_tree() {
        let (_d, dir) = tmp();
        repo_with_commit(&dir);
        let (_o, outside) = tmp();
        fs::write(outside.join("secret.txt"), "x\n").unwrap();
        std::os::unix::fs::symlink(outside.join("secret.txt"), dir.join("link.txt")).unwrap();
        for bad in [
            "../x",
            "/etc/passwd",
            ".git/config",
            "",
            "a/../a.txt",
            "link.txt",
        ] {
            let err = read_file(&dir, bad).unwrap_err();
            assert_eq!(err.code, ErrorCode::Invalid, "{bad}");
            assert!(write_file(&dir, bad, "x", None).is_err(), "{bad}");
        }
        assert_eq!(
            fs::read_to_string(outside.join("secret.txt")).unwrap(),
            "x\n"
        );
        // Нового файла запись не создаёт.
        assert_eq!(
            write_file(&dir, "new.txt", "x", None).unwrap_err().code,
            ErrorCode::NotFound
        );
        assert!(!dir.join("new.txt").exists());
    }

    #[test]
    fn binary_and_large_files_are_refused() {
        let (_d, dir) = tmp();
        repo_with_commit(&dir);
        fs::write(dir.join("b.bin"), b"a\0b").unwrap();
        assert_eq!(
            read_file(&dir, "b.bin").unwrap_err().code,
            ErrorCode::Binary
        );
        fs::write(
            dir.join("big.txt"),
            vec![b'x'; (MAX_EDIT_BYTES + 1) as usize],
        )
        .unwrap();
        assert_eq!(
            read_file(&dir, "big.txt").unwrap_err().code,
            ErrorCode::TooLarge
        );
    }

    #[test]
    fn base_text_from_index_and_head_in_working_tree_form() {
        let (_d, dir) = tmp();
        repo_with_commit(&dir);
        fs::write(dir.join("a.txt"), "staged\n").unwrap();
        git(&dir, &["add", "a.txt"]);
        fs::write(dir.join("a.txt"), "worktree\n").unwrap();
        assert_eq!(
            base_text(&dir, "a.txt", BaseRev::Index).unwrap().as_deref(),
            Some("staged\n")
        );
        assert_eq!(
            base_text(&dir, "a.txt", BaseRev::Head).unwrap().as_deref(),
            Some("one\n")
        );
        // Нового файла нет ни в индексе, ни в HEAD.
        fs::write(dir.join("new.txt"), "n\n").unwrap();
        assert_eq!(base_text(&dir, "new.txt", BaseRev::Index).unwrap(), None);
        assert_eq!(base_text(&dir, "new.txt", BaseRev::Head).unwrap(), None);
        // core.autocrlf: в объекте LF, в рабочем каталоге CRLF — отдаём как в рабочем каталоге.
        git(&dir, &["config", "core.autocrlf", "true"]);
        fs::write(dir.join("c.txt"), "x\r\ny\r\n").unwrap();
        git(&dir, &["add", "c.txt"]);
        assert_eq!(
            base_text(&dir, "c.txt", BaseRev::Index).unwrap().as_deref(),
            Some("x\r\ny\r\n")
        );
        // Репозиторий без коммитов: HEAD нет — не ошибка.
        let (_e, empty) = tmp();
        git(&empty, &["init", "-q"]);
        fs::write(empty.join("f.txt"), "f\n").unwrap();
        assert_eq!(base_text(&empty, "f.txt", BaseRev::Head).unwrap(), None);
    }
}
