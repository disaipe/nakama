//! Вложения в сообщения Hermes: только файлы, которые выбрал пользователь.
//!
//! Плагин просит диалог ядра (`hermes_pick_files`); выбранные пути ядро запоминает для этого
//! плагина. В `file.attach` путь передаётся gateway как есть (он копирует файл в рабочую папку
//! сессии), но только выбранный. Картинку gateway принимает байтами (`image.attach_bytes`):
//! её с выбранного пути читает ядро, плагин присылает `path` вместо байтов. Байты от плагина
//! (вставка из буфера обмена) проходят без проверки пути — это не чтение диска.
//!
//! У удалённого подключения путь этого компьютера gateway не увидит: файл для `file.attach`
//! ядро читает само и отправляет `data_url` + `name` (gateway кладёт его в рабочую папку сессии).

use std::collections::BTreeSet;
use std::fs;
use std::path::Path;

use base64::Engine;
use serde_json::{Map, Value};

use super::{ErrorCode, HermesError, Result};

/// Наибольшая картинка: у gateway 25 МБ, в кадре base64 выходит на треть больше.
pub const IMAGE_MAX_BYTES: u64 = 20 * 1024 * 1024;

/// Наибольший файл для удалённого подключения (байтами в кадре).
pub const FILE_MAX_BYTES: u64 = 20 * 1024 * 1024;

/// Параметры запроса с вложением: путь проверен, картинка (и у удалённого подключения — файл)
/// прочитана. Другие методы — как есть.
pub fn resolve(
    method: &str,
    params: Value,
    picked: &BTreeSet<String>,
    remote: bool,
) -> Result<Value> {
    if method != "image.attach_bytes" && method != "file.attach" {
        return Ok(params);
    }
    let Value::Object(mut map) = params else {
        return Ok(params);
    };
    let Some(path) = map.get("path").and_then(Value::as_str).map(String::from) else {
        return Ok(Value::Object(map));
    };
    if !picked.contains(&path) {
        return Err(HermesError::new(
            ErrorCode::Denied,
            "attach only files picked by the user",
        ));
    }
    if method == "image.attach_bytes" {
        read_image(&mut map, &path)?;
    } else if remote {
        read_file(&mut map, &path)?;
    }
    Ok(Value::Object(map))
}

/// Файл с этого компьютера для удалённого gateway: `data_url` + `name` вместо `path`.
fn read_file(map: &mut Map<String, Value>, path: &str) -> Result<()> {
    let io = |e: std::io::Error| HermesError::new(ErrorCode::Io, format!("{path}: {e}"));
    let meta = fs::metadata(path).map_err(io)?;
    if !meta.is_file() {
        return Err(HermesError::new(ErrorCode::Invalid, "not a file"));
    }
    if meta.len() > FILE_MAX_BYTES {
        return Err(HermesError::new(
            ErrorCode::Invalid,
            format!("file is larger than {} MB", FILE_MAX_BYTES / 1024 / 1024),
        ));
    }
    let bytes = fs::read(path).map_err(io)?;
    let name = Path::new(path)
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    map.remove("path");
    map.insert(
        "data_url".into(),
        Value::String(format!(
            "data:application/octet-stream;base64,{}",
            base64::engine::general_purpose::STANDARD.encode(bytes)
        )),
    );
    map.entry("name").or_insert(Value::String(name));
    Ok(())
}

fn read_image(map: &mut Map<String, Value>, path: &str) -> Result<()> {
    let io = |e: std::io::Error| HermesError::new(ErrorCode::Io, format!("{path}: {e}"));
    let meta = fs::metadata(path).map_err(io)?;
    if !meta.is_file() {
        return Err(HermesError::new(ErrorCode::Invalid, "not a file"));
    }
    if meta.len() > IMAGE_MAX_BYTES {
        return Err(HermesError::new(
            ErrorCode::Invalid,
            format!("image is larger than {} MB", IMAGE_MAX_BYTES / 1024 / 1024),
        ));
    }
    let bytes = fs::read(path).map_err(io)?;
    let name = Path::new(path)
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    map.remove("path");
    map.insert(
        "content_base64".into(),
        Value::String(base64::engine::general_purpose::STANDARD.encode(bytes)),
    );
    map.entry("filename").or_insert(Value::String(name));
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn only_picked_paths_are_attached_and_images_are_read_by_the_core() {
        let dir = tempfile::tempdir().unwrap();
        let img = dir.path().join("shot.png");
        fs::write(&img, b"\x89PNG\r\n\x1a\nxx").unwrap();
        let img = img.display().to_string();
        let mut picked = BTreeSet::new();

        let e = resolve(
            "image.attach_bytes",
            json!({"session_id": "s", "path": img}),
            &picked,
            false,
        )
        .unwrap_err();
        assert_eq!(e.code, ErrorCode::Denied);
        let e = resolve(
            "file.attach",
            json!({"session_id": "s", "path": "/etc/passwd"}),
            &picked,
            false,
        )
        .unwrap_err();
        assert_eq!(e.code, ErrorCode::Denied);

        picked.insert(img.clone());
        let p = resolve(
            "image.attach_bytes",
            json!({"session_id": "s", "path": img}),
            &picked,
            false,
        )
        .unwrap();
        assert!(p.get("path").is_none());
        assert_eq!(p["filename"], "shot.png");
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(p["content_base64"].as_str().unwrap())
            .unwrap();
        assert_eq!(bytes, b"\x89PNG\r\n\x1a\nxx");

        let p = resolve(
            "file.attach",
            json!({"session_id": "s", "path": img}),
            &picked,
            false,
        )
        .unwrap();
        assert_eq!(p["path"], img);

        // Удалённое подключение: файл уходит байтами, путь этого компьютера — нет.
        let p = resolve(
            "file.attach",
            json!({"session_id": "s", "path": img}),
            &picked,
            true,
        )
        .unwrap();
        assert!(p.get("path").is_none());
        assert_eq!(p["name"], "shot.png");
        let url = p["data_url"].as_str().unwrap();
        let b64 = url
            .strip_prefix("data:application/octet-stream;base64,")
            .unwrap();
        assert_eq!(
            base64::engine::general_purpose::STANDARD
                .decode(b64)
                .unwrap(),
            b"\x89PNG\r\n\x1a\nxx"
        );
        assert_eq!(
            resolve(
                "file.attach",
                json!({"session_id": "s", "path": "/etc/passwd"}),
                &picked,
                true
            )
            .unwrap_err()
            .code,
            ErrorCode::Denied
        );

        // Байты из буфера обмена и прочие методы — без проверки.
        let pasted = json!({"session_id": "s", "content_base64": "AAA"});
        assert_eq!(
            resolve("image.attach_bytes", pasted.clone(), &picked, false).unwrap(),
            pasted
        );
        let other = json!({"path": "/x"});
        assert_eq!(
            resolve("session.list", other.clone(), &picked, false).unwrap(),
            other
        );
    }
}
