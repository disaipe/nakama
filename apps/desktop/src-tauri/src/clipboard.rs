//! Системный буфер обмена для вставки в плагинах. WebKitGTK не отдаёт странице ни список
//! скопированных файлов (адреса `file://` прячет), ни картинку (у события `paste` нет ни
//! `files`, ни типа `image/*`), поэтому их читает ядро — только в ответ на вставку.

use std::path::PathBuf;

/// Самая большая картинка из буфера (байты PNG): больше — не вставляем.
pub const MAX_IMAGE_BYTES: usize = 64 * 1024 * 1024;

/// Файлы, скопированные в файловом менеджере; нет их (текст, картинка) — пустой список.
pub fn file_list() -> Vec<PathBuf> {
    match arboard::Clipboard::new().and_then(|mut c| c.get().file_list()) {
        Ok(list) => list,
        Err(e) => {
            log::debug!("clipboard has no files: {e}");
            Vec::new()
        }
    }
}

/// Картинка из буфера (снимок экрана, «Копировать изображение») в PNG; нет её — `None`.
pub fn image_png() -> Option<Vec<u8>> {
    // Для e2e: `NAKAMA_E2E_CLIPBOARD_IMAGE=<файл.png>` — картинка «из буфера» без системного
    // буфера пользователя.
    if let Some(path) = std::env::var_os("NAKAMA_E2E_CLIPBOARD_IMAGE") {
        return std::fs::read(path).ok();
    }
    let image = match arboard::Clipboard::new().and_then(|mut c| c.get_image()) {
        Ok(image) => image,
        Err(e) => {
            log::debug!("clipboard has no image: {e}");
            return None;
        }
    };
    match encode_png(image.width as u32, image.height as u32, &image.bytes) {
        Ok(png) if png.len() <= MAX_IMAGE_BYTES => Some(png),
        Ok(png) => {
            log::warn!("clipboard image is too large: {} bytes", png.len());
            None
        }
        Err(e) => {
            log::warn!("clipboard image: {e}");
            None
        }
    }
}

/// RGBA (8 бит на канал) → PNG.
fn encode_png(width: u32, height: u32, rgba: &[u8]) -> Result<Vec<u8>, png::EncodingError> {
    let mut out = Vec::new();
    let mut encoder = png::Encoder::new(&mut out, width, height);
    encoder.set_color(png::ColorType::Rgba);
    encoder.set_depth(png::BitDepth::Eight);
    encoder.set_compression(png::Compression::Fast);
    encoder.write_header()?.write_image_data(rgba)?;
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encodes_rgba_as_png() {
        // 2×1: красный и полупрозрачный синий.
        let png = encode_png(2, 1, &[255, 0, 0, 255, 0, 0, 255, 128]).unwrap();
        assert_eq!(&png[..8], b"\x89PNG\r\n\x1a\n");
        let decoder = png::Decoder::new(std::io::Cursor::new(png));
        let mut reader = decoder.read_info().unwrap();
        let mut buf = vec![0; reader.output_buffer_size().unwrap()];
        let info = reader.next_frame(&mut buf).unwrap();
        assert_eq!((info.width, info.height), (2, 1));
        assert_eq!(&buf[..8], &[255, 0, 0, 255, 0, 0, 255, 128]);
    }

    #[test]
    fn wrong_size_is_an_error() {
        assert!(encode_png(2, 2, &[0; 4]).is_err());
    }
}
