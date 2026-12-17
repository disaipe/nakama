//! Командная строка `nakama-host`: разбор аргументов, вопросы пользователю (подтверждение,
//! пароль без эха), вывод. Операции выполняет служба через сокет, а если её нет: ядро,
//! открытое здесь же (`exec`).

use std::io::{BufRead, Write};
use std::path::{Path, PathBuf};

use serde_json::{Value, json};

use crate::core::Core;
use crate::{ops, service, socket};

pub const HELP: &str = "\
nakama-host: хост агентов nakama без окна (сервер, Raspberry Pi). Связь с телефоном через
сервер синхронизации, агенты ACP и Hermes этого компьютера; логика сессий в Node.js 20+.

Использование: nakama-host [--data <папка>] [--json] <команда>

Служба:
  run [--node <программа>]        запустить службу (systemd --user, journald); Node берётся
                                  из --node, NAKAMA_HOST_NODE или PATH
  status                          подключение, связь с телефоном, агенты, проекты, Hermes

Подключение:
  connect <адрес> <код> [--name <имя>]
                                  подключиться к серверу синхронизации кодом приглашения
                                  (код: «Устройства» в nakama на ПК); имя: как хост виден
                                  на телефоне (по умолчанию имя компьютера)
  phone enable [--vault <имя> | --new <имя>] [--password-stdin]
                                  включить связь с телефоном: шифрованное хранилище по имени
                                  (то же, что у телефона) или новое; пароль спрашивается
                                  без эха или читается одной строкой из stdin
  phone disable                   выключить связь с телефоном

Агенты (что с телефона можно запускать):
  agents list                     агенты: одобрение, доступ с телефона
  agents add <имя> [--env <файл>] -- <программа> [аргументы...]
                                  своя команда агента ACP (как «Своя команда» в окне)
  agents approve <id> [--yes]     одобрить запуск (показывает, что именно запустится)
  agents remove <id>              удалить запись агента
  agents phone <id> on|off        доступ агента с телефона
  agents all on|off               «Все»: все одобренные агенты, в том числе будущие
  agents catalog [--refresh]      агенты каталога: версия, установлен ли, что нужно
  agents install <id> [--env <файл>] [--yes]
                                  поставить или обновить агента каталога

Проекты (папки новых задач с телефона):
  projects list
  projects add <папка> [--name <имя>]
  projects remove <папка>
  projects all on|off             «Все»: все проекты списка, в том числе будущие

Hermes этого компьютера:
  hermes [status]                 программа hermes и её одобрение
  hermes approve [--program <путь>] [--yes]
                                  одобрить подключение к Hermes (gateway attach); затем
                                  agents phone hermes-local on

Очередь задач:
  mcp-tasks --project <папка> --task <id> --attempt <N> --tools worker|planner
                                  MCP-сервер задачи (stdio); запускает агент, не человек

Общие флаги:
  --data <папка>                  папка данных (по умолчанию $XDG_DATA_HOME/nakama-host или
                                  ~/.local/share/nakama-host)
  --json                          ответ операции как JSON (для скриптов)
  -h, --help                      эта справка
  -V, --version                   версия

Пароль хранилища никогда не передаётся аргументом. При работающей службе команды выполняет
она (сокет в папке данных), иначе сама командная строка.
";

/// Разобранные аргументы: позиционные, флаги со значением, флаги-переключатели, хвост после `--`.
pub struct Args {
    pub pos: Vec<String>,
    values: Vec<(String, String)>,
    switches: Vec<String>,
    pub rest: Vec<String>,
}

/// Флаги со значением (остальные `--x` переключатели).
const VALUE_FLAGS: &[&str] = &[
    "--data",
    "--node",
    "--name",
    "--vault",
    "--new",
    "--env",
    "--program",
];

impl Args {
    pub fn parse(raw: impl IntoIterator<Item = String>) -> Result<Self, String> {
        let mut a = Args {
            pos: vec![],
            values: vec![],
            switches: vec![],
            rest: vec![],
        };
        let mut it = raw.into_iter();
        while let Some(x) = it.next() {
            if x == "--" {
                a.rest = it.collect();
                break;
            }
            if let Some((k, v)) = x.split_once('=').filter(|(k, _)| VALUE_FLAGS.contains(k)) {
                a.values.push((k.into(), v.into()));
            } else if VALUE_FLAGS.contains(&x.as_str()) {
                let v = it.next().ok_or_else(|| format!("{x}: нужно значение"))?;
                a.values.push((x, v));
            } else if x.starts_with('-') && x.len() > 1 {
                a.switches.push(x);
            } else {
                a.pos.push(x);
            }
        }
        Ok(a)
    }

    pub fn value(&self, k: &str) -> Option<&str> {
        self.values
            .iter()
            .rev()
            .find(|(n, _)| n == k)
            .map(|(_, v)| v.as_str())
    }

    pub fn has(&self, k: &str) -> bool {
        self.switches.iter().any(|s| s == k)
    }

    fn check_switches(&self, allowed: &[&str]) -> Result<(), String> {
        match self.switches.iter().find(|s| {
            !allowed.contains(&s.as_str())
                && !["--json", "-h", "--help", "-V", "--version"].contains(&s.as_str())
        }) {
            Some(s) => Err(format!("неизвестный флаг {s}; справка: nakama-host --help")),
            None => Ok(()),
        }
    }
}

/// Операция в службе (сокет) или здесь же, если службы нет.
pub fn exec(data: &Path, req: Value) -> Result<Value, String> {
    if let Some(r) = socket::request(data, &req) {
        return r;
    }
    crate::core::ensure_private_dir(data)?;
    let _lock =
        socket::lock(data)?.ok_or("служба запущена, но её сокет не отвечает; повторите позже")?;
    let core = Core::open(data, false)?;
    let r = ops::op(&core, &req);
    core.flush();
    r
}

/// Строка с терминала (`echo: false`: пароль).
fn tty_line(prompt: &str, echo: bool) -> Result<String, String> {
    let tty = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open("/dev/tty")
        .map_err(|_| {
            "нет терминала: используйте флаги (--yes, --vault, --password-stdin)".to_string()
        })?;
    let mut w = &tty;
    let _ = write!(w, "{prompt}");
    let _ = w.flush();
    use std::os::unix::io::AsRawFd as _;
    let fd = tty.as_raw_fd();
    // SAFETY: termios своего открытого терминала; прежние флаги возвращаются после чтения.
    let saved = unsafe {
        let mut t: libc::termios = std::mem::zeroed();
        if libc::tcgetattr(fd, &mut t) != 0 {
            None
        } else {
            let old = t;
            if !echo {
                t.c_lflag &= !libc::ECHO;
                libc::tcsetattr(fd, libc::TCSANOW, &t);
            }
            Some(old)
        }
    };
    let mut line = String::new();
    let r = std::io::BufReader::new(&tty).read_line(&mut line);
    if let Some(old) = saved {
        // SAFETY: возврат прежних флагов того же терминала.
        unsafe { libc::tcsetattr(fd, libc::TCSANOW, &old) };
    }
    if !echo {
        let _ = writeln!(w);
    }
    r.map_err(|e| e.to_string())?;
    Ok(line.trim_end_matches(['\n', '\r']).to_string())
}

fn confirm(args: &Args, question: &str) -> Result<(), String> {
    if args.has("--yes") {
        return Ok(());
    }
    let answer = tty_line(&format!("{question} [y/N] "), true)?;
    if matches!(
        answer.trim().to_lowercase().as_str(),
        "y" | "yes" | "д" | "да"
    ) {
        Ok(())
    } else {
        Err("отменено".into())
    }
}

fn on_off(v: Option<&String>) -> Result<bool, String> {
    match v.map(String::as_str) {
        Some("on") => Ok(true),
        Some("off") => Ok(false),
        _ => Err("нужно on или off".into()),
    }
}

fn need<'a>(args: &'a Args, i: usize, what: &str) -> Result<&'a str, String> {
    args.pos
        .get(i)
        .map(String::as_str)
        .ok_or_else(|| format!("не указано: {what}; справка: nakama-host --help"))
}

fn agent_line(a: &Value) -> String {
    let mut cmd = vec![a["command"].as_str().unwrap_or("").to_string()];
    if let Some(list) = a["args"].as_array() {
        cmd.extend(list.iter().filter_map(|x| x.as_str().map(str::to_string)));
    }
    let marks = [
        if a["approved"] == true {
            "одобрен"
        } else {
            "не одобрен"
        },
        if a["phone"] == true {
            "телефон: да"
        } else {
            "телефон: нет"
        },
        if a["program"].is_null() {
            "программа не найдена"
        } else {
            ""
        },
    ]
    .iter()
    .filter(|s| !s.is_empty())
    .copied()
    .collect::<Vec<_>>()
    .join(", ");
    format!(
        "  {}  {} ({marks})\n      {}",
        a["id"].as_str().unwrap_or(""),
        a["name"].as_str().unwrap_or(""),
        cmd.join(" ")
    )
}

fn print_status(st: &Value, service: bool) {
    println!("Папка данных: {}", st["data"].as_str().unwrap_or(""));
    println!("Хост: {}", st["name"].as_str().unwrap_or(""));
    println!(
        "Служба: {}",
        if service {
            "запущена"
        } else {
            "не запущена"
        }
    );
    match st["accounts"].as_array().and_then(|l| l.first()) {
        Some(a) => println!(
            "Сервер: {} (устройство {})",
            a["url"].as_str().unwrap_or(""),
            a["deviceId"].as_str().unwrap_or("")
        ),
        None => println!("Сервер: не подключён (nakama-host connect <адрес> <код>)"),
    }
    match st["phone"].as_object() {
        Some(p) => println!(
            "Связь с телефоном: хранилище «{}», {}{}",
            p.get("vaultName").and_then(Value::as_str).unwrap_or(""),
            p.get("state").and_then(Value::as_str).unwrap_or(""),
            p.get("error")
                .and_then(Value::as_str)
                .map(|e| format!(", ошибка: {e}"))
                .unwrap_or_default()
        ),
        None => println!("Связь с телефоном: выключена (nakama-host phone enable)"),
    }
    let all = st["allAgents"] == true;
    println!(
        "Агенты{}:",
        if all {
            " (телефону: все одобренные)"
        } else {
            ""
        }
    );
    match st["agents"].as_array() {
        Some(l) if !l.is_empty() => l.iter().for_each(|a| println!("{}", agent_line(a))),
        _ => println!("  нет (nakama-host agents add или agents install)"),
    }
    let all = st["allProjects"] == true;
    println!(
        "Проекты{}:",
        if all {
            " (телефону: все)"
        } else {
            ""
        }
    );
    match st["projects"].as_array() {
        Some(l) if !l.is_empty() => l.iter().for_each(|p| {
            println!(
                "  {}  {}",
                p["name"].as_str().unwrap_or(""),
                p["path"].as_str().unwrap_or("")
            )
        }),
        _ => println!("  нет (nakama-host projects add <папка>)"),
    }
    let h = &st["hermes"];
    match h["path"].as_str() {
        Some(p) => println!(
            "Hermes: {p}, {}",
            if h["approved"] == true {
                "одобрен"
            } else {
                "не одобрен (nakama-host hermes approve)"
            }
        ),
        None => println!("Hermes: программа hermes не найдена"),
    }
}

/// Пароль хранилища: строка stdin (`--password-stdin`) или терминал без эха (новое: дважды).
fn passphrase(args: &Args, new: bool) -> Result<String, String> {
    let pass = if args.has("--password-stdin") {
        let mut line = String::new();
        std::io::stdin()
            .lock()
            .read_line(&mut line)
            .map_err(|e| e.to_string())?;
        line.trim_end_matches(['\n', '\r']).to_string()
    } else {
        let first = tty_line("Пароль шифрования хранилища: ", false)?;
        if new && tty_line("Ещё раз: ", false)? != first {
            return Err("пароли не совпадают".into());
        }
        first
    };
    if pass.is_empty() {
        return Err("пустой пароль".into());
    }
    Ok(pass)
}

/// Выполнить команду; ответ для `--json` и текст для человека.
pub fn run(args: Args, data: PathBuf) -> Result<(), String> {
    let json_out = args.has("--json");
    let cmd = args.pos.first().map(String::as_str).unwrap_or("");
    let sub = args.pos.get(1).map(String::as_str).unwrap_or("");
    let show = |v: &Value, text: &dyn Fn(&Value)| {
        if json_out {
            println!("{}", serde_json::to_string_pretty(v).unwrap_or_default());
        } else {
            text(v);
        }
    };
    match (cmd, sub) {
        ("run", _) => {
            args.check_switches(&[])?;
            service::run(&data, args.value("--node"))
        }
        ("status", _) => {
            args.check_switches(&[])?;
            let running = socket::request(&data, &json!({"op": "status"}));
            let service = running.is_some();
            let st = match running {
                Some(r) => r?,
                None => exec(&data, json!({"op": "status"}))?,
            };
            let mut st = st;
            st["service"] = json!(service);
            show(&st, &|v| print_status(v, service));
            Ok(())
        }
        ("connect", _) => {
            args.check_switches(&[])?;
            let url = need(&args, 1, "адрес сервера")?;
            let code = need(&args, 2, "код приглашения")?;
            let mut req = json!({"op": "connect", "url": url, "code": code});
            if let Some(n) = args.value("--name") {
                req["name"] = json!(n);
            }
            let a = exec(&data, req)?;
            show(&a, &|a| {
                println!(
                    "Подключено: {} как «{}» (устройство {})",
                    a["url"].as_str().unwrap_or(""),
                    a["deviceName"].as_str().unwrap_or(""),
                    a["deviceId"].as_str().unwrap_or("")
                )
            });
            Ok(())
        }
        ("phone", "enable") => {
            args.check_switches(&["--password-stdin"])?;
            let mut vault = args.value("--vault").map(str::to_string);
            let new = args.value("--new").map(str::to_string);
            if vault.is_none() && new.is_none() {
                let list = exec(&data, json!({"op": "vaults"}))?;
                let names: Vec<String> = list
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter(|v| !v["encryption"].is_null())
                    .filter_map(|v| v["name"].as_str().map(str::to_string))
                    .collect();
                if names.is_empty() {
                    return Err(
                        "на сервере нет шифрованных хранилищ: --new <имя> создаст новое".into(),
                    );
                }
                eprintln!("Шифрованные хранилища на сервере:");
                for (i, n) in names.iter().enumerate() {
                    eprintln!("  {}. {n}", i + 1);
                }
                let pick = tty_line("Хранилище (номер или имя): ", true)?;
                let chosen = pick
                    .trim()
                    .parse::<usize>()
                    .ok()
                    .and_then(|i| names.get(i.wrapping_sub(1)).cloned())
                    .unwrap_or_else(|| pick.trim().to_string());
                vault = Some(chosen);
            }
            let pass = passphrase(&args, new.is_some())?;
            let mut req = json!({"op": "phone_enable", "passphrase": pass});
            if let Some(v) = vault {
                req["vault"] = json!(v);
            }
            if let Some(n) = new {
                req["new"] = json!(n);
            }
            let st = exec(&data, req)?;
            show(&st, &|s| {
                println!(
                    "Связь с телефоном включена: хранилище «{}»",
                    s["vaultName"].as_str().unwrap_or("")
                )
            });
            Ok(())
        }
        ("phone", "disable") => {
            args.check_switches(&[])?;
            let v = exec(&data, json!({"op": "phone_disable"}))?;
            show(&v, &|_| println!("Связь с телефоном выключена"));
            Ok(())
        }
        ("agents", "list") | ("agents", "") => {
            args.check_switches(&[])?;
            let v = exec(&data, json!({"op": "agents_list"}))?;
            show(&v, &|v| match v.as_array() {
                Some(l) if !l.is_empty() => l.iter().for_each(|a| println!("{}", agent_line(a))),
                _ => println!(
                    "Агентов нет: nakama-host agents add <имя> -- <программа> или agents install <id>"
                ),
            });
            Ok(())
        }
        ("agents", "add") => {
            args.check_switches(&[])?;
            let name = need(&args, 2, "имя агента")?;
            let (program, rest) = args
                .rest
                .split_first()
                .ok_or("после -- нужна программа агента")?;
            let mut req =
                json!({"op": "agents_add", "name": name, "command": program, "args": rest});
            if let Some(f) = args.value("--env") {
                req["envFile"] = json!(f);
            }
            let a = exec(&data, req)?;
            show(&a, &|a| {
                println!(
                    "Добавлен агент {}; одобрите запуск: nakama-host agents approve {}",
                    a["id"].as_str().unwrap_or(""),
                    a["id"].as_str().unwrap_or("")
                )
            });
            Ok(())
        }
        ("agents", "approve") => {
            args.check_switches(&["--yes"])?;
            let id = need(&args, 2, "id агента")?;
            let list = exec(&data, json!({"op": "agents_list"}))?;
            let a = list
                .as_array()
                .and_then(|l| l.iter().find(|a| a["id"] == id))
                .cloned()
                .ok_or_else(|| format!("нет агента {id}: nakama-host agents list"))?;
            let fp = a["fingerprint"].as_str().ok_or_else(|| {
                format!(
                    "программа агента {id} не найдена: {}",
                    a["command"].as_str().unwrap_or("")
                )
            })?;
            let mut run = vec![a["program"].as_str().unwrap_or("").to_string()];
            run.extend(
                a["args"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|x| x.as_str().map(str::to_string)),
            );
            eprintln!(
                "Агент {} ({id}) будет запускаться так:\n  {}",
                a["name"].as_str().unwrap_or(""),
                run.join(" ")
            );
            if let Some(f) = a["envFile"].as_str().filter(|f| !f.is_empty()) {
                eprintln!("  с переменными из файла {f}");
            }
            eprintln!("Агент работает от вашего имени: читает и меняет файлы, запускает команды.");
            confirm(&args, "Одобрить запуск?")?;
            let v = exec(
                &data,
                json!({"op": "agents_approve", "id": id, "fingerprint": fp}),
            )?;
            show(&v, &|_| {
                println!("Одобрено; доступ с телефона: nakama-host agents phone {id} on")
            });
            Ok(())
        }
        ("agents", "remove") => {
            args.check_switches(&[])?;
            let id = need(&args, 2, "id агента")?;
            let v = exec(&data, json!({"op": "agents_remove", "id": id}))?;
            show(&v, &|_| println!("Агент {id} удалён"));
            Ok(())
        }
        ("agents", "phone") => {
            args.check_switches(&[])?;
            let id = need(&args, 2, "id агента")?;
            let on = on_off(args.pos.get(3))?;
            let v = exec(&data, json!({"op": "agents_phone", "id": id, "on": on}))?;
            show(&v, &|_| {
                println!(
                    "Агент {id} с телефона: {}",
                    if on {
                        "доступен"
                    } else {
                        "недоступен"
                    }
                )
            });
            Ok(())
        }
        ("agents", "all") => {
            args.check_switches(&[])?;
            let on = on_off(args.pos.get(2))?;
            let v = exec(&data, json!({"op": "agents_all", "on": on}))?;
            show(&v, &|_| {
                println!(
                    "Все одобренные агенты с телефона: {}",
                    if on {
                        "да"
                    } else {
                        "нет, только выбранные"
                    }
                )
            });
            Ok(())
        }
        ("agents", "catalog") => {
            args.check_switches(&["--refresh"])?;
            let v = exec(
                &data,
                json!({"op": "catalog", "refresh": args.has("--refresh")}),
            )?;
            show(&v, &|v| {
                for e in v.as_array().into_iter().flatten() {
                    let latest = e["latest"]["version"].as_str().unwrap_or("нет релиза");
                    let installed = e["installed"]["version"]
                        .as_str()
                        .map(|x| format!(", установлен {x}"))
                        .unwrap_or_default();
                    let missing: Vec<&str> = e["requirements"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter(|r| r["ok"] != true)
                        .filter_map(|r| r["name"].as_str())
                        .collect();
                    let need = if missing.is_empty() {
                        String::new()
                    } else {
                        format!(", нужно: {}", missing.join(", "))
                    };
                    println!(
                        "  {}  {} ({latest}{installed}{need})",
                        e["id"].as_str().unwrap_or(""),
                        e["name"].as_str().unwrap_or("")
                    );
                }
            });
            Ok(())
        }
        ("agents", "install") => {
            args.check_switches(&["--yes"])?;
            let id = need(&args, 2, "id агента каталога")?;
            let list = exec(&data, json!({"op": "catalog", "refresh": false}))?;
            let e = list
                .as_array()
                .and_then(|l| l.iter().find(|e| e["id"] == id))
                .cloned()
                .ok_or_else(|| format!("нет агента {id} в каталоге: nakama-host agents catalog"))?;
            let tag = e["latest"]["tag"].as_str().ok_or_else(|| {
                format!("у {id} нет релиза: {}", e["error"].as_str().unwrap_or(""))
            })?;
            let missing: Vec<&str> = e["requirements"]
                .as_array()
                .into_iter()
                .flatten()
                .filter(|r| r["ok"] != true)
                .filter_map(|r| r["name"].as_str())
                .collect();
            if !missing.is_empty() {
                return Err(format!("для {id} не хватает: {}", missing.join(", ")));
            }
            eprintln!(
                "{} {} из {} в {}\n  запуск: {}",
                e["name"].as_str().unwrap_or(""),
                e["latest"]["version"].as_str().unwrap_or(""),
                e["url"].as_str().unwrap_or(""),
                e["dir"].as_str().unwrap_or(""),
                e["run"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(Value::as_str)
                    .collect::<Vec<_>>()
                    .join(" ")
            );
            confirm(&args, "Поставить?")?;
            let mut req = json!({"op": "install", "id": id, "tag": tag});
            if let Some(f) = args.value("--env") {
                req["envFile"] = json!(f);
            }
            let a = exec(&data, req)?;
            show(&a, &|a| {
                println!(
                    "Поставлен и одобрен агент {}",
                    a["id"].as_str().unwrap_or("")
                )
            });
            Ok(())
        }
        ("projects", "list") | ("projects", "") => {
            args.check_switches(&[])?;
            let v = exec(&data, json!({"op": "projects_list"}))?;
            show(&v, &|v| {
                if v["all"] == true {
                    println!("Телефону доступны все проекты списка");
                }
                match v["projects"].as_array() {
                    Some(l) if !l.is_empty() => l.iter().for_each(|p| {
                        println!(
                            "  {}  {}",
                            p["name"].as_str().unwrap_or(""),
                            p["path"].as_str().unwrap_or("")
                        )
                    }),
                    _ => println!("Проектов нет: nakama-host projects add <папка>"),
                }
            });
            Ok(())
        }
        ("projects", "add") => {
            args.check_switches(&[])?;
            let path = need(&args, 2, "папка проекта")?;
            let mut req = json!({"op": "projects_add", "path": path});
            if let Some(n) = args.value("--name") {
                req["name"] = json!(n);
            }
            let p = exec(&data, req)?;
            show(&p, &|p| {
                println!(
                    "Проект «{}»: {}",
                    p["name"].as_str().unwrap_or(""),
                    p["path"].as_str().unwrap_or("")
                )
            });
            Ok(())
        }
        ("projects", "remove") => {
            args.check_switches(&[])?;
            let path = need(&args, 2, "папка проекта")?;
            let v = exec(&data, json!({"op": "projects_remove", "path": path}))?;
            show(&v, &|_| println!("Проект {path} убран"));
            Ok(())
        }
        ("projects", "all") => {
            args.check_switches(&[])?;
            let on = on_off(args.pos.get(2))?;
            let v = exec(&data, json!({"op": "projects_all", "on": on}))?;
            show(&v, &|_| {
                println!(
                    "Все проекты с телефона: {}",
                    if on {
                        "да"
                    } else {
                        "нет, только выбранные"
                    }
                )
            });
            Ok(())
        }
        ("hermes", "status") | ("hermes", "") => {
            args.check_switches(&[])?;
            let h = exec(&data, json!({"op": "hermes_status"}))?;
            show(&h, &|h| match h["path"].as_str() {
                Some(p) => println!(
                    "Hermes: {p}, {}",
                    if h["approved"] == true {
                        "одобрен"
                    } else {
                        "не одобрен"
                    }
                ),
                None => println!("Программа hermes не найдена (PATH службы или --program)"),
            });
            Ok(())
        }
        ("hermes", "approve") => {
            args.check_switches(&["--yes"])?;
            let h = match args.value("--program") {
                Some(p) => exec(&data, json!({"op": "hermes_set_program", "program": p}))?,
                None => exec(&data, json!({"op": "hermes_status"}))?,
            };
            let path = h["path"]
                .as_str()
                .ok_or("программа hermes не найдена: --program <путь>")?;
            let fp = h["fingerprint"].as_str().ok_or("нет отпечатка программы")?;
            eprintln!("Подключение к Hermes этого компьютера: {path} gateway attach");
            eprintln!(
                "Hermes работает от вашего имени: его сессии видны с телефона, если вы разрешите (agents phone hermes-local on)."
            );
            confirm(&args, "Одобрить?")?;
            let v = exec(&data, json!({"op": "hermes_approve", "fingerprint": fp}))?;
            show(&v, &|_| {
                println!("Hermes одобрен; с телефона: nakama-host agents phone hermes-local on")
            });
            Ok(())
        }
        ("", _) => Err("не указана команда; справка: nakama-host --help".into()),
        _ => Err(format!(
            "неизвестная команда «{}»; справка: nakama-host --help",
            args.pos.join(" ")
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse(list: &[&str]) -> Args {
        Args::parse(list.iter().map(|s| s.to_string())).unwrap()
    }

    #[test]
    fn flags_values_and_tail() {
        let a = parse(&[
            "--data", "/d", "agents", "add", "Alpha", "--env=/e", "--", "node", "--x", "a.mjs",
        ]);
        assert_eq!(a.pos, ["agents", "add", "Alpha"]);
        assert_eq!(a.value("--data"), Some("/d"));
        assert_eq!(a.value("--env"), Some("/e"));
        assert_eq!(a.rest, ["node", "--x", "a.mjs"]);
        let a = parse(&["phone", "enable", "--vault", "Агенты", "--password-stdin"]);
        assert!(a.has("--password-stdin"));
        assert!(a.check_switches(&["--password-stdin"]).is_ok());
        assert!(a.check_switches(&[]).is_err());
        assert!(Args::parse(["--name".to_string()]).is_err());
    }
}
