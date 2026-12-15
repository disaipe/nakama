//! Сокет службы `<папка данных>/host.sock` (права 0600, папка 0700): командная строка при
//! работающей службе шлёт ей операцию (строка JSON `{op, …}`) и получает ответ
//! (`{ok}` / `{err}`). Так служба остаётся единственным писателем настроек, реестра агентов
//! и базы синхронизации: правки командной строки и логики не затирают друг друга.
//! Замок `host.lock` (flock) не даёт запустить две службы и открыть ядро мимо работающей.

use std::fs::File;
use std::io::{BufRead, BufReader, Write};
use std::os::unix::fs::PermissionsExt as _;
use std::os::unix::io::AsRawFd as _;
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use serde_json::{Value, json};

use crate::core::Core;
use crate::ops;

pub fn path(data: &Path) -> PathBuf {
    data.join("host.sock")
}

/// Взять замок папки данных; `None`: его держит другой процесс (служба).
pub fn lock(data: &Path) -> Result<Option<File>, String> {
    let file = File::options()
        .create(true)
        .truncate(false)
        .write(true)
        .open(data.join("host.lock"))
        .map_err(|e| format!("host.lock: {e}"))?;
    // SAFETY: дескриптор открытого файла.
    let rc = unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) };
    Ok((rc == 0).then_some(file))
}

/// Слушатель сокета; файл сокета удаляется вместе с ним.
pub struct Listener {
    path: PathBuf,
}

impl Drop for Listener {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.path);
    }
}

/// Начать принимать операции (замок уже взят: старый файл сокета ничей).
pub fn serve(core: Arc<Core>) -> Result<Listener, String> {
    let p = path(&core.data);
    let _ = std::fs::remove_file(&p);
    let listener = UnixListener::bind(&p).map_err(|e| format!("{}: {e}", p.display()))?;
    std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o600))
        .map_err(|e| format!("{}: {e}", p.display()))?;
    std::thread::Builder::new()
        .name("socket".into())
        .spawn(move || {
            for stream in listener.incoming() {
                let Ok(stream) = stream else { continue };
                let core = core.clone();
                let _ = std::thread::Builder::new()
                    .name("socket-op".into())
                    .spawn(move || handle(&core, stream));
            }
        })
        .map_err(|e| e.to_string())?;
    Ok(Listener { path: p })
}

fn handle(core: &Core, stream: UnixStream) {
    let mut line = String::new();
    let mut reader = BufReader::new(&stream);
    if reader.read_line(&mut line).is_err() {
        return;
    }
    let reply = match serde_json::from_str::<Value>(&line) {
        Ok(req) => match ops::op(core, &req) {
            Ok(v) => json!({ "ok": v }),
            Err(e) => json!({ "err": e }),
        },
        Err(e) => json!({ "err": format!("запрос: {e}") }),
    };
    let mut w = &stream;
    let _ = writeln!(w, "{reply}");
}

/// Операция через сокет работающей службы; `None`: службы нет (сокет не отвечает).
pub fn request(data: &Path, req: &Value) -> Option<Result<Value, String>> {
    let stream = UnixStream::connect(path(data)).ok()?;
    // Долгие операции (установка агента, сеть) ждут до 10 минут.
    let _ = stream.set_read_timeout(Some(Duration::from_secs(600)));
    let mut w = &stream;
    if writeln!(w, "{req}").is_err() {
        return Some(Err("сокет службы: запись не удалась".into()));
    }
    let mut line = String::new();
    if BufReader::new(&stream).read_line(&mut line).is_err() || line.is_empty() {
        return Some(Err("служба не ответила".into()));
    }
    Some(match serde_json::from_str::<Value>(&line) {
        Ok(v) => match v.get("err") {
            Some(e) => Err(e
                .as_str()
                .map(str::to_string)
                .unwrap_or_else(|| e.to_string())),
            None => Ok(v.get("ok").cloned().unwrap_or(Value::Null)),
        },
        Err(e) => Err(format!("ответ службы: {e}")),
    })
}
