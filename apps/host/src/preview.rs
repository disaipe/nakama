//! Уменьшенные копии картинок ленты для телефона (docs/plans/agent-host.md, «Картинки»).
//! В окне их делает canvas (`plugins/agents/src/companion-media.ts`), в Node canvas нет:
//! логика хоста зовёт метод моста `media_preview`, копию делает этот модуль.
//!
//! Вход: PNG, JPEG, GIF (первый кадр), WebP. Выход: длинная сторона до `PREVIEW_EDGE`
//! (как в `companion-model.ts`); непрозрачная картинка: JPEG, с прозрачностью: WebP без
//! потерь (кодировщик крейта `image` умеет только его), а если он вышел больше
//! `WEBP_LIMIT`: JPEG на белом, как запасной путь canvas.

use std::io::Cursor;

use base64::Engine as _;
use image::codecs::jpeg::JpegEncoder;
use image::codecs::webp::WebPEncoder;
use image::imageops::FilterType;
use image::{DynamicImage, ImageReader, Limits, RgbImage};
use serde::Serialize;

/// Длинная сторона копии (`PREVIEW_EDGE` в `packages/agent-chat/src/companion-model.ts`).
pub const PREVIEW_EDGE: u32 = 1280;
/// Качество JPEG (canvas окна: 0,85 у JPEG, 0,82 у WebP).
const JPEG_QUALITY: u8 = 82;
/// WebP без потерь больше этого: JPEG на белом (файл канала до 4 МБ, копия должна быть лёгкой).
const WEBP_LIMIT: usize = 1_500_000;
/// Пределы декодера: картинка-«бомба» не съест память хоста.
const MAX_SIDE: u32 = 20_000;
const MAX_ALLOC: u64 = 512 * 1024 * 1024;

#[derive(Debug, Serialize, PartialEq)]
pub struct Preview {
    pub mime: &'static str,
    /// Байты копии в base64.
    pub data: String,
    pub width: u32,
    pub height: u32,
    /// Размер оригинала.
    pub ow: u32,
    pub oh: u32,
}

/// Размер копии: длинная сторона не больше `edge`, пропорции сохраняются, не меньше 1.
pub fn fit(w: u32, h: u32, edge: u32) -> (u32, u32) {
    let long = w.max(h).max(1);
    if long <= edge {
        return (w.max(1), h.max(1));
    }
    let k = f64::from(edge) / f64::from(long);
    let scale = |v: u32| ((f64::from(v) * k).round() as u32).max(1);
    (scale(w), scale(h))
}

fn decode(bytes: &[u8]) -> Result<DynamicImage, String> {
    let mut reader = ImageReader::new(Cursor::new(bytes))
        .with_guessed_format()
        .map_err(|e| e.to_string())?;
    if reader.format().is_none() {
        return Err("unsupported image format".into());
    }
    let mut limits = Limits::default();
    limits.max_image_width = Some(MAX_SIDE);
    limits.max_image_height = Some(MAX_SIDE);
    limits.max_alloc = Some(MAX_ALLOC);
    reader.limits(limits);
    reader.decode().map_err(|e| e.to_string())
}

/// Есть ли непрозрачные не все пиксели.
fn translucent(img: &DynamicImage) -> bool {
    img.color().has_alpha() && img.to_rgba8().pixels().any(|p| p.0[3] < 255)
}

/// Картинка на белом фоне (для JPEG).
fn on_white(img: &DynamicImage) -> RgbImage {
    let rgba = img.to_rgba8();
    let mut out = RgbImage::new(rgba.width(), rgba.height());
    for (dst, src) in out.pixels_mut().zip(rgba.pixels()) {
        let a = u32::from(src.0[3]);
        for c in 0..3 {
            dst.0[c] = ((u32::from(src.0[c]) * a + 255 * (255 - a) + 127) / 255) as u8;
        }
    }
    out
}

fn jpeg(img: &DynamicImage) -> Result<Vec<u8>, String> {
    let rgb = on_white(img);
    let mut out = Vec::new();
    JpegEncoder::new_with_quality(&mut out, JPEG_QUALITY)
        .encode_image(&rgb)
        .map_err(|e| e.to_string())?;
    Ok(out)
}

fn webp(img: &DynamicImage) -> Result<Vec<u8>, String> {
    let rgba = img.to_rgba8();
    let mut out = Vec::new();
    WebPEncoder::new_lossless(&mut out)
        .encode(
            rgba.as_raw(),
            rgba.width(),
            rgba.height(),
            image::ExtendedColorType::Rgba8,
        )
        .map_err(|e| e.to_string())?;
    Ok(out)
}

/// Уменьшенная копия картинки `bytes` (длинная сторона до `edge`).
pub fn preview(bytes: &[u8], edge: u32) -> Result<Preview, String> {
    let img = decode(bytes)?;
    let (ow, oh) = (img.width(), img.height());
    let (width, height) = fit(ow, oh, edge);
    let small = if (width, height) == (ow, oh) {
        img
    } else {
        img.resize_exact(width, height, FilterType::Triangle)
    };
    let (mime, data) = if translucent(&small) {
        match webp(&small)? {
            data if data.len() <= WEBP_LIMIT => ("image/webp", data),
            _ => ("image/jpeg", jpeg(&small)?),
        }
    } else {
        ("image/jpeg", jpeg(&small)?)
    };
    Ok(Preview {
        mime,
        data: base64::engine::general_purpose::STANDARD.encode(data),
        width,
        height,
        ow,
        oh,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::{ImageFormat, Rgba, RgbaImage};

    fn encode(img: &RgbaImage, format: ImageFormat) -> Vec<u8> {
        let mut out = Cursor::new(Vec::new());
        match format {
            ImageFormat::Jpeg => DynamicImage::ImageRgba8(img.clone())
                .to_rgb8()
                .write_to(&mut out, format)
                .unwrap(),
            _ => img.write_to(&mut out, format).unwrap(),
        }
        out.into_inner()
    }

    fn back(p: &Preview) -> DynamicImage {
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(&p.data)
            .unwrap();
        image::load_from_memory(&bytes).unwrap()
    }

    fn opaque(w: u32, h: u32) -> RgbaImage {
        RgbaImage::from_fn(w, h, |x, y| {
            Rgba([(x % 256) as u8, (y % 256) as u8, 90, 255])
        })
    }

    #[test]
    fn fit_keeps_aspect_and_small_images() {
        assert_eq!(fit(2000, 1000, 1280), (1280, 640));
        assert_eq!(fit(1000, 3000, 1280), (427, 1280));
        assert_eq!(fit(800, 600, 1280), (800, 600));
        assert_eq!(fit(10_000, 1, 1280), (1280, 1));
    }

    #[test]
    fn opaque_png_becomes_small_jpeg() {
        let p = preview(&encode(&opaque(2000, 1000), ImageFormat::Png), PREVIEW_EDGE).unwrap();
        assert_eq!(
            (p.mime, p.width, p.height, p.ow, p.oh),
            ("image/jpeg", 1280, 640, 2000, 1000)
        );
        let img = back(&p);
        assert_eq!((img.width(), img.height()), (1280, 640));
    }

    #[test]
    fn colors_survive_resize_and_jpeg() {
        // Полосы как у картинки e2e: красный по ширине, зелёный по высоте, синий 128.
        let img = RgbaImage::from_fn(2000, 1000, |x, y| {
            Rgba([(x * 255 / 2000) as u8, (y * 255 / 1000) as u8, 128, 255])
        });
        let p = preview(&encode(&img, ImageFormat::Png), PREVIEW_EDGE).unwrap();
        let rgb = back(&p).to_rgb8();
        let near = |got: [u8; 3], want: [u8; 3]| {
            got.iter()
                .zip(want)
                .all(|(g, w)| (i32::from(*g) - i32::from(w)).abs() <= 12)
        };
        for (x, y) in [(10, 10), (640, 320), (1270, 630)] {
            let want = [(x * 255 / 1280) as u8, (y * 255 / 640) as u8, 128];
            let got = rgb.get_pixel(x, y).0;
            assert!(near(got, want), "({x}, {y}): {got:?} вместо {want:?}");
        }
    }

    #[test]
    fn every_input_codec_decodes() {
        let src = opaque(300, 200);
        for format in [
            ImageFormat::Png,
            ImageFormat::Jpeg,
            ImageFormat::Gif,
            ImageFormat::WebP,
        ] {
            let p = preview(&encode(&src, format), PREVIEW_EDGE)
                .unwrap_or_else(|e| panic!("{format:?}: {e}"));
            assert_eq!(
                (p.width, p.height, p.ow, p.oh),
                (300, 200, 300, 200),
                "{format:?}"
            );
        }
    }

    #[test]
    fn transparency_keeps_alpha_in_webp() {
        let img = RgbaImage::from_fn(1600, 400, |x, _| {
            Rgba([200, 10, 10, if x < 800 { 0 } else { 255 }])
        });
        let p = preview(&encode(&img, ImageFormat::Png), PREVIEW_EDGE).unwrap();
        assert_eq!((p.mime, p.width, p.height), ("image/webp", 1280, 320));
        let rgba = back(&p).to_rgba8();
        assert_eq!(rgba.get_pixel(10, 10).0[3], 0);
        assert_eq!(rgba.get_pixel(1270, 10).0[3], 255);
    }

    #[test]
    fn jpeg_fallback_flattens_on_white() {
        let img = DynamicImage::ImageRgba8(RgbaImage::from_pixel(4, 4, Rgba([0, 0, 0, 0])));
        let rgb = on_white(&img);
        assert_eq!(rgb.get_pixel(0, 0).0, [255, 255, 255]);
        let bytes = jpeg(&img).unwrap();
        assert_eq!(&bytes[..2], &[0xFF, 0xD8]);
    }

    #[test]
    fn garbage_is_an_error() {
        assert!(preview(b"not an image", PREVIEW_EDGE).is_err());
        assert!(preview(&[], PREVIEW_EDGE).is_err());
    }
}
