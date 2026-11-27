//! Что показать в чате, но лежит на диске: картинки вложений и HTML-превью агента.
//!
//! Плагин файлов не читает — просит ядро, и только узкий набор:
//! - **картинка** (`png`, `jpg`, `gif`, `webp`, до 20 МБ) — внутри папки Hermes (`$HERMES_HOME`
//!   и `~/.hermes`: туда gateway кладёт вложения всех клиентов) или выбранная пользователем
//!   для вложения (`attach.rs`); ответ — `data:`-адрес;
//! - **HTML-превью** (`::preview{file="…"}` в ответе агента; `.html`/`.htm`, до 5 МБ) — по
//!   любому абсолютному пути: агент пишет его куда угодно, а HTML-страница сама по себе не
//!   секрет; ответ — текст. Окно показывает его в песочнице (`iframe sandbox`).
//!
//! Путь проверяется после разрешения ссылок (`canonicalize`): ссылка из папки Hermes наружу
//! не откроет чужой файл.

use std::collections::BTreeSet;
use std::fs;
use std::path::{Path, PathBuf};

use base64::Engine;

use super::attach::IMAGE_MAX_BYTES;
use super::{ErrorCode, HermesError, Result};

/// Наибольшее HTML-превью.
pub const HTML_MAX_BYTES: u64 = 5 * 1024 * 1024;

/// Папки, где лежат вложения Hermes: `$HERMES_HOME` и `~/.hermes` (профили — внутри).
pub fn hermes_roots() -> Vec<PathBuf> {
    let mut roots = Vec::new();
    if let Some(h) = std::env::var_os("HERMES_HOME").map(PathBuf::from)
        && h.is_absolute()
    {
        roots.push(h);
    }
    if let Some(home) = std::env::var_os("HOME").map(PathBuf::from)
        && home.is_absolute()
    {
        roots.push(home.join(".hermes"));
    }
    roots
}

fn image_mime(path: &Path) -> Option<&'static str> {
    let ext = path.extension()?.to_str()?.to_ascii_lowercase();
    Some(match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        _ => return None,
    })
}

fn is_html(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| e.eq_ignore_ascii_case("html") || e.eq_ignore_ascii_case("htm"))
}

/// MIME картинки по расширению пути (на хосте удалённого подключения — по настоящему пути).
pub fn image_mime_of(path: &str) -> Option<&'static str> {
    image_mime(Path::new(path))
}

/// Имя картинки (по расширению) — для пути на хосте удалённого подключения.
pub fn image_name(path: &str) -> bool {
    image_mime(Path::new(path)).is_some()
}

/// Имя HTML-файла — для пути на хосте удалённого подключения.
pub fn html_name(path: &str) -> bool {
    is_html(Path::new(path))
}

fn io(path: &str) -> impl Fn(std::io::Error) -> HermesError + '_ {
    move |e| {
        let code = if e.kind() == std::io::ErrorKind::NotFound {
            ErrorCode::NotFound
        } else {
            ErrorCode::Io
        };
        HermesError::new(code, format!("{path}: {e}"))
    }
}

/// Обычный файл не больше `max`: настоящий путь (ссылки разрешены).
fn regular(path: &str, max: u64) -> Result<PathBuf> {
    if !Path::new(path).is_absolute() {
        return Err(HermesError::new(
            ErrorCode::Invalid,
            "path must be absolute",
        ));
    }
    let real = fs::canonicalize(path).map_err(io(path))?;
    let meta = fs::metadata(&real).map_err(io(path))?;
    if !meta.is_file() {
        return Err(HermesError::new(ErrorCode::Invalid, "not a file"));
    }
    if meta.len() > max {
        return Err(HermesError::new(
            ErrorCode::Invalid,
            format!("file is larger than {} MB", max / 1024 / 1024),
        ));
    }
    Ok(real)
}

/// Картинка вложения как `data:`-адрес.
pub fn read_image(path: &str, roots: &[PathBuf], picked: &BTreeSet<String>) -> Result<String> {
    let Some(mime) = image_mime(Path::new(path)) else {
        return Err(HermesError::new(ErrorCode::Denied, "not an image"));
    };
    let real = regular(path, IMAGE_MAX_BYTES)?;
    // Расширение настоящего файла тоже картинка: ссылка `x.png` → `.env` не пройдёт.
    if image_mime(&real).is_none() {
        return Err(HermesError::new(ErrorCode::Denied, "not an image"));
    }
    let inside = roots
        .iter()
        .filter_map(|r| fs::canonicalize(r).ok())
        .any(|r| real.starts_with(r));
    if !inside && !picked.contains(path) {
        return Err(HermesError::new(
            ErrorCode::Denied,
            "only images from the Hermes folder or picked by the user",
        ));
    }
    let bytes = fs::read(&real).map_err(io(path))?;
    Ok(format!(
        "data:{mime};base64,{}",
        base64::engine::general_purpose::STANDARD.encode(bytes)
    ))
}

/// Папка для файлового менеджера (папка проекта Hermes): существующий каталог по абсолютному
/// пути, после разрешения ссылок. Файл не открывается — «программа по умолчанию» запустила бы его.
pub fn folder_to_open(path: &str) -> Result<PathBuf> {
    if !Path::new(path).is_absolute() {
        return Err(HermesError::new(
            ErrorCode::Invalid,
            "path must be absolute",
        ));
    }
    let real = fs::canonicalize(path).map_err(io(path))?;
    if !real.is_dir() {
        return Err(HermesError::new(ErrorCode::Denied, "not a folder"));
    }
    Ok(real)
}

/// Файл агента (`MEDIA:`) для программы по умолчанию: существующий обычный файл по абсолютному
/// пути, после разрешения ссылок. Исполняемые файлы и ярлыки (`files::launchable`) — `denied`:
/// «открыть» их значило бы запустить.
pub fn file_to_open(path: &str) -> Result<PathBuf> {
    if !Path::new(path).is_absolute() {
        return Err(HermesError::new(
            ErrorCode::Invalid,
            "path must be absolute",
        ));
    }
    let real = fs::canonicalize(path).map_err(io(path))?;
    if crate::files::launchable(&real).map_err(io(path))? {
        return Err(HermesError::new(
            ErrorCode::Denied,
            "not an openable document",
        ));
    }
    Ok(real)
}

/// HTML-превью агента как текст.
pub fn read_html(path: &str) -> Result<String> {
    if !is_html(Path::new(path)) {
        return Err(HermesError::new(ErrorCode::Denied, "not an HTML file"));
    }
    let real = regular(path, HTML_MAX_BYTES)?;
    if !is_html(&real) {
        return Err(HermesError::new(ErrorCode::Denied, "not an HTML file"));
    }
    let bytes = fs::read(&real).map_err(io(path))?;
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    const PNG: &[u8] = b"\x89PNG\r\n\x1a\nxx";

    #[test]
    fn images_only_from_hermes_folder_or_picked() {
        let hermes = tempfile::tempdir().unwrap();
        let other = tempfile::tempdir().unwrap();
        let roots = vec![hermes.path().to_path_buf()];
        let inside = hermes.path().join("cache/images/shot.png");
        fs::create_dir_all(inside.parent().unwrap()).unwrap();
        fs::write(&inside, PNG).unwrap();
        let outside = other.path().join("photo.PNG");
        fs::write(&outside, PNG).unwrap();
        let inside = inside.display().to_string();
        let outside = outside.display().to_string();
        let mut picked = BTreeSet::new();

        let url = read_image(&inside, &roots, &picked).unwrap();
        assert_eq!(url, "data:image/png;base64,iVBORw0KGgp4eA==");

        let e = read_image(&outside, &roots, &picked).unwrap_err();
        assert_eq!(e.code, ErrorCode::Denied);
        picked.insert(outside.clone());
        assert!(read_image(&outside, &roots, &picked).is_ok());

        // Не картинка, нет файла, относительный путь.
        let secret = hermes.path().join(".env");
        fs::write(&secret, "KEY=1").unwrap();
        let e = read_image(&secret.display().to_string(), &roots, &picked).unwrap_err();
        assert_eq!(e.code, ErrorCode::Denied);
        let missing = hermes.path().join("none.png").display().to_string();
        assert_eq!(
            read_image(&missing, &roots, &picked).unwrap_err().code,
            ErrorCode::NotFound
        );
        assert_eq!(
            read_image("x.png", &roots, &picked).unwrap_err().code,
            ErrorCode::Invalid
        );
    }

    #[test]
    fn links_do_not_lead_out_of_the_rules() {
        let hermes = tempfile::tempdir().unwrap();
        let other = tempfile::tempdir().unwrap();
        let roots = vec![hermes.path().to_path_buf()];
        let picked = BTreeSet::new();
        // Ссылка-картинка на файл вне папки Hermes.
        let outside = other.path().join("photo.png");
        fs::write(&outside, PNG).unwrap();
        let link = hermes.path().join("link.png");
        std::os::unix::fs::symlink(&outside, &link).unwrap();
        let e = read_image(&link.display().to_string(), &roots, &picked).unwrap_err();
        assert_eq!(e.code, ErrorCode::Denied);
        // Ссылка `.png` на секрет внутри папки Hermes.
        let secret = hermes.path().join(".env");
        fs::write(&secret, "KEY=1").unwrap();
        let link = hermes.path().join("env.png");
        std::os::unix::fs::symlink(&secret, &link).unwrap();
        let e = read_image(&link.display().to_string(), &roots, &picked).unwrap_err();
        assert_eq!(e.code, ErrorCode::Denied);
        // Ссылка `.html` на не-HTML.
        let link = other.path().join("page.html");
        std::os::unix::fs::symlink(&secret, &link).unwrap();
        let e = read_html(&link.display().to_string()).unwrap_err();
        assert_eq!(e.code, ErrorCode::Denied);
    }

    #[test]
    fn only_documents_open_as_files() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let doc = dir.path().join("report.md");
        fs::write(&doc, "# x").unwrap();
        let tool = dir.path().join("tool");
        fs::write(&tool, "x").unwrap();
        fs::set_permissions(&tool, fs::Permissions::from_mode(0o755)).unwrap();
        let script = dir.path().join("run.sh");
        fs::write(&script, "#!/bin/sh").unwrap();
        let link = dir.path().join("doc-link.txt");
        std::os::unix::fs::symlink(&script, &link).unwrap();
        let s = |p: &Path| p.display().to_string();
        assert_eq!(
            file_to_open(&s(&doc)).unwrap(),
            fs::canonicalize(&doc).unwrap()
        );
        for bad in [&tool, &script, &link, &dir.path().to_path_buf()] {
            assert_eq!(
                file_to_open(&s(bad)).unwrap_err().code,
                ErrorCode::Denied,
                "{bad:?}"
            );
        }
        assert_eq!(
            file_to_open("relative.md").unwrap_err().code,
            ErrorCode::Invalid
        );
        let gone = s(&dir.path().join("gone.md"));
        assert_eq!(file_to_open(&gone).unwrap_err().code, ErrorCode::NotFound);
    }

    #[test]
    fn only_existing_folders_open() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("run.sh");
        fs::write(&file, "#!/bin/sh").unwrap();
        let link = dir.path().join("link");
        std::os::unix::fs::symlink(&file, &link).unwrap();
        assert_eq!(
            folder_to_open(&dir.path().display().to_string()).unwrap(),
            fs::canonicalize(dir.path()).unwrap()
        );
        assert_eq!(
            folder_to_open(&file.display().to_string())
                .unwrap_err()
                .code,
            ErrorCode::Denied
        );
        assert_eq!(
            folder_to_open(&link.display().to_string())
                .unwrap_err()
                .code,
            ErrorCode::Denied
        );
        assert_eq!(
            folder_to_open("relative/dir").unwrap_err().code,
            ErrorCode::Invalid
        );
        let gone = dir.path().join("gone").display().to_string();
        assert_eq!(folder_to_open(&gone).unwrap_err().code, ErrorCode::NotFound);
    }

    #[test]
    fn html_previews_by_extension_and_size() {
        let dir = tempfile::tempdir().unwrap();
        let page = dir.path().join("widget.HTML");
        fs::write(&page, "<p>привет</p>").unwrap();
        assert_eq!(
            read_html(&page.display().to_string()).unwrap(),
            "<p>привет</p>"
        );

        let text = dir.path().join("notes.txt");
        fs::write(&text, "x").unwrap();
        assert_eq!(
            read_html(&text.display().to_string()).unwrap_err().code,
            ErrorCode::Denied
        );

        let big = dir.path().join("big.html");
        fs::File::create(&big)
            .unwrap()
            .set_len(HTML_MAX_BYTES + 1)
            .unwrap();
        assert_eq!(
            read_html(&big.display().to_string()).unwrap_err().code,
            ErrorCode::Invalid
        );

        let folder = dir.path().join("dir.html");
        fs::create_dir(&folder).unwrap();
        assert_eq!(
            read_html(&folder.display().to_string()).unwrap_err().code,
            ErrorCode::Invalid
        );
    }
}
