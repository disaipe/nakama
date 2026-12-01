//! Файлы, перетащенные в окно из файлового менеджера.
//!
//! `dragDropEnabled: false` (в `tauri.conf.json`) оставляет перетаскивание WebKitGTK; на нём
//! держится HTML5 drag-and-drop внутри окна. Но файл снаружи WebKit странице не отдаёт: ни путей
//! (`text/uri-list` пустой, `Files` нет), ни броска (`effectAllowed = "none"`), а не принятый
//! страницей бросок открывает файл вместо приложения. Поэтому перетаскивание файлов снаружи
//! (адреса `file://` пришли в `drag-data-received`) ядро ведёт само на сигналах GTK окна:
//! движение: «копировать», бросок: событие `file-drop://drop` странице. Остальное у WebKit.

use std::path::{Path, PathBuf};

use serde::Serialize;

/// Событие страницы: файлы брошены в точку окна (`x`, `y`: пиксели CSS от угла страницы).
pub const DROP_EVENT: &str = "file-drop://drop";
/// Событие страницы: что-то ведут над окном (`true`) или увели, не бросив (`false`).
pub const ACTIVE_EVENT: &str = "file-drop://active";

#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct Dropped {
    /// Обычные файлы: абсолютные пути.
    pub files: Vec<String>,
    /// Брошенное, что не файл (папки и прочее).
    pub other: usize,
    pub x: i32,
    pub y: i32,
}

/// Подключиться к перетаскиванию главного окна.
pub fn start(app: &tauri::App) {
    use tauri::Manager;
    let Some(window) = app.get_webview_window("main") else {
        log::warn!("file drop: no main window");
        return;
    };
    #[cfg(target_os = "linux")]
    {
        let handle = app.handle().clone();
        if let Err(e) = window.with_webview(move |wv| linux::connect(&wv.inner(), handle)) {
            log::warn!("file drop disabled: {e}");
        }
    }
    #[cfg(not(target_os = "linux"))]
    let _ = window;
}

#[cfg(target_os = "linux")]
mod linux {
    use std::cell::RefCell;
    use std::rc::Rc;

    use gtk::gdk;
    use gtk::glib::translate::ToGlibPtr;
    use gtk::prelude::*;
    use tauri::Emitter;

    use super::{ACTIVE_EVENT, DROP_EVENT, take};

    /// Адреса перетаскивания снаружи окна, для его `GdkDragContext`.
    #[derive(Default)]
    struct Current {
        ctx: usize,
        uris: Vec<String>,
    }

    /// Перетаскивание над окном (любое): страница на это время отключает мышь у `iframe`,
    /// иначе брошенная на просмотр HTML ссылка уходит во фрейм и WebKit открывает её вместо
    /// приложения. GTK шлёт `drag-leave` и перед броском: «увели» только если броска не было.
    #[derive(Default)]
    struct Hover {
        ctx: usize,
        leaving: bool,
    }

    fn key(ctx: &gdk::DragContext) -> usize {
        let ptr: *mut gdk::ffi::GdkDragContext = ctx.to_glib_none().0;
        ptr as usize
    }

    /// Файлы снаружи берёт ядро: странице WebKit даёт `effectAllowed = "none"`, бросок до неё не
    /// дошёл бы. Своё перетаскивание окна и всё без файлов как раньше, у WebKit.
    pub(super) fn connect(view: &webkit2gtk::WebView, app: tauri::AppHandle) {
        let cur = Rc::new(RefCell::new(Current::default()));
        let files_of = {
            let cur = cur.clone();
            move |ctx: &gdk::DragContext| {
                let c = cur.borrow();
                (c.ctx == key(ctx) && c.uris.iter().any(|u| u.starts_with("file://")))
                    .then(|| c.uris.clone())
            }
        };
        let files_of = Rc::new(files_of);
        let hover = Rc::new(RefCell::new(Hover::default()));
        {
            let cur = cur.clone();
            // WebKit сам запрашивает данные на первом движении над окном; сигнал не останавливаем.
            view.connect_drag_data_received(move |_, ctx, _, _, data, _, _| {
                if ctx.drag_get_source_widget().is_some() {
                    return;
                }
                let uris = data.uris();
                if !uris.is_empty() {
                    *cur.borrow_mut() = Current {
                        ctx: key(ctx),
                        uris: uris.iter().map(|u| u.to_string()).collect(),
                    };
                }
            });
        }
        {
            let files_of = files_of.clone();
            let hover = hover.clone();
            let app = app.clone();
            view.connect_drag_motion(move |_, ctx, _, _, time| {
                {
                    let mut h = hover.borrow_mut();
                    h.leaving = false;
                    if h.ctx != key(ctx) {
                        h.ctx = key(ctx);
                        let _ = app.emit(ACTIVE_EVENT, true);
                    }
                }
                if files_of(ctx).is_none() {
                    return false;
                }
                ctx.drag_status(gdk::DragAction::COPY, time);
                true
            });
        }
        {
            let hover = hover.clone();
            let cur = cur.clone();
            let app = app.clone();
            view.connect_drag_leave(move |_, _, _| {
                hover.borrow_mut().leaving = true;
                let hover = hover.clone();
                let cur = cur.clone();
                let app = app.clone();
                gtk::glib::idle_add_local_once(move || {
                    let mut h = hover.borrow_mut();
                    if h.leaving {
                        *h = Hover::default();
                        // Адрес контекста могут занять снова: старые адреса не должны к нему прилипнуть.
                        *cur.borrow_mut() = Current::default();
                        let _ = app.emit(ACTIVE_EVENT, false);
                    }
                });
            });
        }
        view.connect_drag_drop(move |_, ctx, x, y, time| {
            // Бросок: «увели» не слать, страница снимет отметку сама, после броска.
            *hover.borrow_mut() = Hover::default();
            let Some(uris) = files_of(ctx) else {
                return false;
            };
            *cur.borrow_mut() = Current::default();
            ctx.drop_finish(true, time);
            let dropped = take(&uris, |p| p.is_file(), x, y);
            if let Err(e) = app.emit(DROP_EVENT, dropped) {
                log::warn!("file drop: {e}");
            }
            true
        });
    }
}

fn take(uris: &[String], is_file: impl Fn(&Path) -> bool, x: i32, y: i32) -> Dropped {
    let (files, other): (Vec<PathBuf>, Vec<PathBuf>) = uris
        .iter()
        .filter_map(|u| path_from_uri(u))
        .partition(|p| is_file(p));
    Dropped {
        files: files
            .into_iter()
            .map(|p| p.to_string_lossy().into_owned())
            .collect(),
        other: other.len(),
        x,
        y,
    }
}

/// `file:///a/b%20c` (или `file://localhost/…`) → `/a/b c`; другие адреса: `None`.
fn path_from_uri(uri: &str) -> Option<PathBuf> {
    let rest = uri.trim().strip_prefix("file://")?;
    let rest = rest.strip_prefix("localhost").unwrap_or(rest);
    if !rest.starts_with('/') {
        return None;
    }
    let bytes = rest.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let hex = std::str::from_utf8(&bytes[i + 1..i + 3]).ok();
            if let Some(b) = hex.and_then(|h| u8::from_str_radix(h, 16).ok()) {
                out.push(b);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    #[cfg(unix)]
    {
        use std::os::unix::ffi::OsStringExt;
        Some(PathBuf::from(std::ffi::OsString::from_vec(out)))
    }
    #[cfg(not(unix))]
    Some(PathBuf::from(String::from_utf8_lossy(&out).into_owned()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn uri_to_path() {
        assert_eq!(
            path_from_uri("file:///tmp/a%20b.md"),
            Some(PathBuf::from("/tmp/a b.md"))
        );
        assert_eq!(
            path_from_uri("file://localhost/home/%D0%A4%D0%B0%D0%B9%D0%BB.txt"),
            Some(PathBuf::from("/home/Файл.txt"))
        );
        assert_eq!(
            path_from_uri("file:///a/100%"),
            Some(PathBuf::from("/a/100%"))
        );
        assert_eq!(path_from_uri("https://example.com/a.png"), None);
        assert_eq!(path_from_uri("file://host/a"), None);
    }

    #[test]
    fn take_splits_files() {
        let uris = vec![
            "file:///d/a.md".to_string(),
            "file:///d/sub".to_string(),
            "https://example.com/x.png".to_string(),
        ];
        let is_file = |p: &Path| p.extension().is_some();
        assert_eq!(
            take(&uris, is_file, 3, 4),
            Dropped {
                files: vec!["/d/a.md".into()],
                other: 1,
                x: 3,
                y: 4
            }
        );
        assert_eq!(
            take(&[], is_file, 0, 0),
            Dropped {
                files: vec![],
                other: 0,
                x: 0,
                y: 0
            }
        );
    }
}
