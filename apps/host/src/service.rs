//! Служба `nakama-host run`: ядро с фоновой синхронизацией, сокет для командной строки,
//! процесс Node с логикой плагина agents (перезапуск с паузой, если он упал) и выход по
//! SIGTERM/SIGINT: логика получает `shutdown`, агенты завершаются, как при закрытии окна.

use std::io::{BufRead, BufReader};
use std::os::unix::process::CommandExt as _;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use serde_json::{Value, json};

use crate::bridge;
use crate::core::Core;
use crate::socket;

/// Бандл логики (apps/host/js), вшит при сборке (`build.rs`).
pub const BUNDLE: &str = include_str!(concat!(env!("OUT_DIR"), "/host.mjs"));
/// Наименьшая версия Node.
pub const NODE_MAJOR: u32 = 20;
/// Сколько ждать выхода логики после `shutdown`.
const SHUTDOWN_WAIT: Duration = Duration::from_secs(5);
/// Пауза перед перезапуском упавшего Node: от 1 с вдвое до минуты; проработал минуту: снова 1 с.
const RESTART_MIN: Duration = Duration::from_secs(1);
const RESTART_MAX: Duration = Duration::from_secs(60);

static STOP: AtomicBool = AtomicBool::new(false);

extern "C" fn on_signal(_: libc::c_int) {
    STOP.store(true, Ordering::SeqCst);
}

fn stopping() -> bool {
    STOP.load(Ordering::SeqCst)
}

/// Программа Node: `--node`, `NAKAMA_HOST_NODE` или `node` из `PATH`.
pub fn node_program(flag: Option<&str>) -> String {
    flag.map(str::to_string)
        .or_else(|| {
            std::env::var("NAKAMA_HOST_NODE")
                .ok()
                .filter(|v| !v.is_empty())
        })
        .unwrap_or_else(|| "node".into())
}

/// Версия Node (`v22.12.0` → 22); нет программы или старая: понятная ошибка.
pub fn check_node(program: &str) -> Result<String, String> {
    let out = Command::new(program)
        .arg("--version")
        .stdin(Stdio::null())
        .output()
        .map_err(|e| {
            format!(
                "не найден Node.js ({program}: {e}). Нужен Node {NODE_MAJOR} или новее: \
                 пакет nodejs (Debian 13: apt install nodejs) или --node <путь>"
            )
        })?;
    let text = String::from_utf8_lossy(&out.stdout).trim().to_string();
    let major = text
        .trim_start_matches('v')
        .split('.')
        .next()
        .and_then(|m| m.parse::<u32>().ok())
        .ok_or_else(|| format!("{program} --version: непонятный ответ «{text}»"))?;
    if major < NODE_MAJOR {
        return Err(format!(
            "Node {text} слишком старый: нужен {NODE_MAJOR} или новее ({program})"
        ));
    }
    Ok(text)
}

/// Записать бандл в папку данных (только если изменился).
fn write_bundle(data: &Path) -> Result<PathBuf, String> {
    let path = data.join("host.mjs");
    if std::fs::read_to_string(&path).ok().as_deref() != Some(BUNDLE) {
        sync_client::fs::write_atomic(&path, BUNDLE.as_bytes()).map_err(|e| e.to_string())?;
    }
    Ok(path)
}

fn spawn_node(core: &Arc<Core>, program: &str, bundle: &Path) -> Result<Child, String> {
    let mut cmd = Command::new(program);
    cmd.arg(bundle)
        .envs([("NAKAMA_HOST_DATA", &core.data)])
        .current_dir(&core.data)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    // SAFETY: в дочернем процессе до exec только async-signal-safe `prctl`. Node запускается из
    // главного потока (живёт до выхода хоста): сигнал придёт, только если хост умрёт.
    unsafe {
        cmd.pre_exec(|| {
            libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGTERM);
            Ok(())
        });
    }
    let mut child = cmd.spawn().map_err(|e| format!("{program}: {e}"))?;
    let stdin = child.stdin.take().ok_or("node: нет stdin")?;
    let stdout = child.stdout.take().ok_or("node: нет stdout")?;
    let stderr = child.stderr.take().ok_or("node: нет stderr")?;
    let generation = core.js.attach(stdin);
    let reader = core.clone();
    std::thread::Builder::new()
        .name("node-out".into())
        .spawn(move || read_calls(reader, generation, stdout))
        .map_err(|e| e.to_string())?;
    std::thread::Builder::new()
        .name("node-err".into())
        .spawn(move || {
            for line in BufReader::new(stderr).lines() {
                match line {
                    Ok(l) if !l.trim().is_empty() => log::info!(target: "node", "{l}"),
                    Ok(_) => {}
                    Err(_) => break,
                }
            }
        })
        .map_err(|e| e.to_string())?;
    Ok(child)
}

/// Вызовы логики: строка `{id, cmd, args}`, ответ в отдельном потоке (вызовы бывают долгими:
/// ход агента, сеть).
fn read_calls(core: Arc<Core>, generation: u64, stdout: impl std::io::Read) {
    for line in BufReader::new(stdout).lines() {
        let Ok(line) = line else { break };
        let Ok(msg) = serde_json::from_str::<Value>(&line) else {
            if !line.trim().is_empty() {
                log::info!(target: "node", "{line}");
            }
            continue;
        };
        let id = msg.get("id").cloned();
        let cmd = msg.get("cmd").and_then(Value::as_str).map(str::to_string);
        let (Some(id), Some(cmd)) = (id, cmd) else {
            continue;
        };
        let args = msg.get("args").cloned().unwrap_or(Value::Null);
        let core = core.clone();
        let _ = std::thread::Builder::new()
            .name(format!("call-{cmd}"))
            .spawn(move || {
                let reply = match bridge::call(&core, generation, &cmd, &args) {
                    Ok(v) => json!({ "id": id, "ok": v }),
                    Err(e) => json!({ "id": id, "err": e }),
                };
                core.js.send_to(Some(generation), &reply);
            });
    }
}

/// Записать отложенные настройки.
fn flush_due(core: &Core) {
    for doc in [&core.settings, &core.state] {
        if let Err(e) = doc.write_due(false) {
            log::warn!("settings: {e}");
        }
    }
}

/// Подождать выхода Node: `true`, если вышел.
fn wait_exit(child: &mut Child, limit: Duration) -> bool {
    let until = Instant::now() + limit;
    while Instant::now() < until {
        if let Ok(Some(_)) = child.try_wait() {
            return true;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    false
}

/// Один запуск Node до его выхода или остановки службы; `Some`: Node вышел сам.
fn supervise(core: &Arc<Core>, mut child: Child) -> Option<std::process::ExitStatus> {
    let code = loop {
        if stopping() {
            core.js.event("shutdown", Value::Null);
            if !wait_exit(&mut child, SHUTDOWN_WAIT) {
                log::warn!("node: не вышел за {} с, завершаю", SHUTDOWN_WAIT.as_secs());
                let _ = child.kill();
            }
            let _ = child.wait();
            break None;
        }
        match child.try_wait() {
            Ok(Some(status)) => break Some(status),
            Ok(None) => {}
            Err(e) => {
                log::warn!("node: {e}");
                let _ = child.kill();
                break child.wait().ok();
            }
        }
        flush_due(core);
        std::thread::sleep(Duration::from_millis(100));
    };
    core.js.detach();
    core.live.lock().unwrap_or_else(|e| e.into_inner()).clear();
    code
}

pub fn run(data: &Path, node: Option<&str>) -> Result<(), String> {
    // SAFETY: обработчик только ставит флаг.
    unsafe {
        let handler = on_signal as *const () as libc::sighandler_t;
        libc::signal(libc::SIGTERM, handler);
        libc::signal(libc::SIGINT, handler);
    }
    let program = node_program(node);
    let version = check_node(&program)?;
    crate::core::ensure_private_dir(data)?;
    let _lock = socket::lock(data)?.ok_or("служба уже запущена с этой папкой данных")?;
    let core = Core::open(data, true)?;
    let bundle = write_bundle(data)?;
    let listener = socket::serve(core.clone())?;
    log::info!(
        "nakama-host {}: папка {}, Node {version}, хост «{}»",
        env!("CARGO_PKG_VERSION"),
        data.display(),
        core.host_name()
    );
    let mut pause = RESTART_MIN;
    while !stopping() {
        let started = Instant::now();
        match spawn_node(&core, &program, &bundle) {
            Ok(child) => {
                if let Some(status) = supervise(&core, child) {
                    log::warn!(
                        "node завершился ({status}), перезапуск через {} с",
                        pause.as_secs()
                    );
                }
            }
            Err(e) => log::error!("node: {e}; повтор через {} с", pause.as_secs()),
        }
        if stopping() {
            break;
        }
        if started.elapsed() > RESTART_MAX {
            pause = RESTART_MIN;
        }
        let until = Instant::now() + pause;
        while Instant::now() < until && !stopping() {
            std::thread::sleep(Duration::from_millis(100));
        }
        pause = (pause * 2).min(RESTART_MAX);
    }
    log::info!("остановка: агенты завершаются");
    drop(listener);
    core.shutdown();
    // Агенты получили SIGTERM; через 2 с упрямым придёт SIGKILL (поток крейта): дождаться его.
    std::thread::sleep(Duration::from_millis(2200));
    log::info!("остановлено");
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Мост целиком: настоящий процесс Node вызывает методы ядра строками stdio и получает
    /// ответы, ошибки и события; копия картинки делается ядром.
    #[test]
    fn node_calls_core_over_stdio() {
        if check_node("node").is_err() {
            eprintln!("нет Node 20+: проверка моста пропущена");
            return;
        }
        let tmp = tempfile::tempdir().unwrap();
        let core = Core::open(&tmp.path().join("data"), false).unwrap();
        let mut png = std::io::Cursor::new(Vec::new());
        image::RgbaImage::from_pixel(3000, 1500, image::Rgba([10, 200, 30, 255]))
            .write_to(&mut png, image::ImageFormat::Png)
            .unwrap();
        let script = tmp.path().join("probe.mjs");
        let out = tmp.path().join("out.json");
        std::fs::write(
            &script,
            format!(
                r#"import {{ createInterface }} from "node:readline"
import {{ writeFileSync }} from "node:fs"
const pending = new Map(); const events = []; let seq = 0
const call = (cmd, args = {{}}) => new Promise((resolve) => {{ const id = ++seq; pending.set(id, resolve); process.stdout.write(JSON.stringify({{ id, cmd, args }}) + "\n") }})
createInterface({{ input: process.stdin }}).on("line", (line) => {{
  const m = JSON.parse(line)
  if (typeof m.id === "number") {{ pending.get(m.id)(m); pending.delete(m.id) }} else events.push(m)
}})
const r = {{}}
r.set = await call("settings_set", {{ key: "phone.allProjects", value: true }})
r.load = await call("settings_load", {{ doc: "settings" }})
r.unknown = await call("no_such_method")
r.enable = await call("companion_enable", {{ args: {{}} }})
r.status = await call("companion_status")
r.agents = await call("agents_list")
r.preview = await call("media_preview", {{ data: "{data}", mime: "image/png" }})
r.preview.ok.data = r.preview.ok.data.length
process.stderr.write("probe done\n")
await new Promise((res) => setTimeout(res, 300))
r.events = events
writeFileSync({out:?}, JSON.stringify(r))
process.exit(0)
"#,
                data = base64::Engine::encode(
                    &base64::engine::general_purpose::STANDARD,
                    png.get_ref()
                ),
                out = out.display().to_string(),
            ),
        )
        .unwrap();
        let child = spawn_node(&core, "node", &script).unwrap();
        // Событие ядра во время работы логики.
        std::thread::sleep(Duration::from_millis(100));
        core.js.event("phone", Value::Null);
        let status = supervise(&core, child).expect("node вышел сам");
        assert!(status.success());
        let r: Value = serde_json::from_slice(&std::fs::read(&out).unwrap()).unwrap();
        assert_eq!(r["set"]["ok"], Value::Null);
        assert_eq!(r["load"]["ok"]["phone.allProjects"], true);
        assert_eq!(r["unknown"]["err"]["code"], "invalid");
        assert_eq!(r["enable"]["err"]["code"], "denied");
        assert_eq!(r["status"]["ok"], Value::Null);
        assert_eq!(r["agents"]["ok"], json!([]));
        let p = &r["preview"]["ok"];
        assert_eq!(
            (
                p["mime"].clone(),
                p["width"].clone(),
                p["height"].clone(),
                p["ow"].clone()
            ),
            (json!("image/jpeg"), json!(1280), json!(640), json!(3000))
        );
        assert!(p["data"].as_u64().unwrap() > 100);
        assert!(
            r["events"]
                .as_array()
                .unwrap()
                .iter()
                .any(|e| e["ev"] == "phone")
        );
        // После выхода Node ядру писать некуда.
        assert!(!core.js.event("phone", Value::Null));
    }
}
