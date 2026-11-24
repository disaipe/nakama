//! Пути файлов внутри корня библиотеки в том виде, в каком они идут по сети.
//!
//! Путь — относительный, части разделены `/`, без пустых частей, `.` и `..`,
//! без `\` и NUL. Проверяют обе стороны: сервер — для хранилищ без шифрования
//! (путь — ключ записи), клиент — перед записью пришедшего файла на диск.

use std::fmt;

/// Предел длины пути в байтах (как у большинства файловых систем — 4096).
pub const MAX_PATH_LEN: usize = 4096;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PathError {
    Empty,
    TooLong,
    Absolute,
    BadPart,
    BadChar,
}

impl fmt::Display for PathError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            PathError::Empty => "пустой путь",
            PathError::TooLong => "слишком длинный путь",
            PathError::Absolute => "путь должен быть относительным",
            PathError::BadPart => "пустая часть пути, «.» или «..»",
            PathError::BadChar => "недопустимый символ в пути",
        })
    }
}

impl std::error::Error for PathError {}

/// Проверка пути файла для синхронизации.
pub fn validate(path: &str) -> Result<(), PathError> {
    if path.is_empty() {
        return Err(PathError::Empty);
    }
    if path.len() > MAX_PATH_LEN {
        return Err(PathError::TooLong);
    }
    if path.starts_with('/') {
        return Err(PathError::Absolute);
    }
    if path.contains(['\\', '\0']) {
        return Err(PathError::BadChar);
    }
    if path
        .split('/')
        .any(|p| p.is_empty() || p == "." || p == "..")
    {
        return Err(PathError::BadPart);
    }
    Ok(())
}

/// Скрытый путь — любая часть начинается с точки. Такие файлы не синхронизируются
/// (так же их не показывает дерево `files.rs`).
pub fn is_hidden(path: &str) -> bool {
    path.split('/').any(|p| p.starts_with('.'))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_relative_paths() {
        for p in ["a.md", "Папка/Заметка.md", "a/b/c d.png", "a..b/c"] {
            assert_eq!(validate(p), Ok(()), "{p}");
        }
    }

    #[test]
    fn rejects_bad_paths() {
        assert_eq!(validate(""), Err(PathError::Empty));
        assert_eq!(validate("/etc/passwd"), Err(PathError::Absolute));
        assert_eq!(validate("a\\b"), Err(PathError::BadChar));
        assert_eq!(validate("a\0b"), Err(PathError::BadChar));
        for p in ["a//b", "a/", "./a", "a/../b", ".."] {
            assert_eq!(validate(p), Err(PathError::BadPart), "{p}");
        }
        assert_eq!(
            validate(&"a".repeat(MAX_PATH_LEN + 1)),
            Err(PathError::TooLong)
        );
    }

    #[test]
    fn hidden_paths() {
        assert!(is_hidden(".git/config"));
        assert!(is_hidden("a/.obsidian/x"));
        assert!(is_hidden(".nakamaignore"));
        assert!(!is_hidden("a/b.md"));
        assert!(!is_hidden("a..b/c"));
    }
}
