//! tmux для терминала: сеанс tmux переживает закрытие приложения, а при следующем
//! запуске вкладка подключается к нему снова.
//!
//! Свой сервер tmux на сокете `<app_data_dir>/tmux.sock` (`-S`) со своим конфигом
//! `tmux.conf` (там же): без статус-строки и префикса: tmux незаметен, клавиши
//! получает программа. Настройки пользователя (`~/.tmux.conf`) не участвуют, его
//! собственные сеансы tmux не видны и не трогаются.
//!
//! Имена сеансов: `<плагин>_<id>`: плагин видит и закрывает только свои.

use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

/// Конфиг своего сервера; пишется при каждом запуске, если отличается.
const CONF: &str = "\
# nakama: tmux для встроенного терминала (файл перезаписывает приложение).
set -g status off
set -g prefix None
set -g prefix2 None
set -g mouse on
set -g escape-time 0
set -g history-limit 50000
set -g default-shell /bin/sh
set -g default-terminal tmux-256color
set -as terminal-features ',xterm-256color:RGB:clipboard:title:extkeys'
set -g set-clipboard on
set -g set-titles on
# Заголовок вкладки: что задала программа, а пока это имя компьютера (по умолчанию), команда.
set -g set-titles-string '#{?#{||:#{==:#{pane_title},#{host}},#{==:#{pane_title},#{host_short}}},#{pane_current_command},#{pane_title}}'
set -g focus-events on
set -g aggressive-resize on
set -g exit-empty on
set -g detach-on-destroy on
";

/// Привязка по умолчанию у правой кнопки в панели (меню tmux), если tmux не ответил.
const FALLBACK_MENU: &str =
    "if-shell -F -t = \"#{mouse_any_flag}\" { select-pane -t = ; send-keys -M }";

/// Конфиг: общая часть и правая кнопка. В сеансе с `@nakama_app_menu` меню рисует приложение
/// (клик получает только программа, которая сама ждёт мышь), иначе привязка tmux как была.
fn conf(default_menu: &str) -> String {
    format!(
        "{CONF}bind-key -T root MouseDown3Pane if-shell -F \"#{{@nakama_app_menu}}\" \
         {{ if-shell -F -t = \"#{{mouse_any_flag}}\" {{ select-pane -t = ; send-keys -M }} }} {{ {default_menu} }}\n"
    )
}

/// Привязка правой кнопки в tmux по умолчанию (своя у каждой версии): из чистого сервера.
fn default_menu() -> Option<String> {
    // Свой сокет на каждый вызов: два одновременных опроса не должны делить сервер.
    static PROBE: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
    let n = PROBE.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let socket = format!("nakama-probe-{}-{n}", std::process::id());
    // Сервер без сеансов завершается сам сразу после команды (exit-empty).
    let out = Command::new("tmux")
        .args(["-f", "/dev/null", "-L", &socket, "start-server", ";"])
        .args(["list-keys", "-T", "root"])
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .ok()?;
    let text = String::from_utf8_lossy(&out.stdout);
    // `bind-key -T root MouseDown3Pane <команда>` (не `M-MouseDown3Pane`).
    let line = text
        .lines()
        .find(|l| l.split_whitespace().nth(3) == Some("MouseDown3Pane"))?;
    let at = line.find(" MouseDown3Pane ")? + " MouseDown3Pane ".len();
    let rest = line[at..].trim();
    (!rest.is_empty()).then(|| rest.to_string())
}

/// Наименьшая версия: `terminal-features` и `new-session -e`.
const MIN_VERSION: (u32, u32) = (3, 2);

#[derive(Debug, Clone)]
pub struct Tmux {
    socket: PathBuf,
    conf: PathBuf,
}

/// Сеанс tmux на своём сервере.
#[derive(Debug, Clone, serde::Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TmuxSession {
    pub name: String,
    /// Подключённых клиентов (вкладок или чужих терминалов).
    pub attached: u32,
    /// Время создания, секунды Unix.
    pub created: u64,
    /// Папка и программа активной панели.
    pub path: String,
    pub command: String,
    /// Имя, данное пользователем (`@nakama_title` сеанса).
    pub title: Option<String>,
}

/// Наибольшая длина имени сеанса, символов.
const TITLE_MAX: usize = 100;

/// Имя сеанса: без управляющих символов (в списке поля разделены табуляцией), не длиннее
/// [`TITLE_MAX`], без пробелов по краям.
pub fn clean_title(title: &str) -> String {
    let s: String = title
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect();
    s.trim()
        .chars()
        .take(TITLE_MAX)
        .collect::<String>()
        .trim_end()
        .to_string()
}

/// `tmux 3.7c` → (3, 7); `tmux next-3.4` → (3, 4).
fn parse_version(text: &str) -> Option<(u32, u32)> {
    let start = text.find(|c: char| c.is_ascii_digit())?;
    let mut parts = text[start..].split(|c: char| !c.is_ascii_digit());
    let major = parts.next()?.parse().ok()?;
    let minor = parts.next().and_then(|m| m.parse().ok()).unwrap_or(0);
    Some((major, minor))
}

/// Версия установленного tmux, если она подходит.
pub fn version() -> Option<String> {
    let out = Command::new("tmux")
        .arg("-V")
        .stdin(Stdio::null())
        .output()
        .ok()?;
    let text = String::from_utf8_lossy(&out.stdout).trim().to_string();
    let v = parse_version(&text)?;
    (out.status.success() && v >= MIN_VERSION)
        .then(|| text.strip_prefix("tmux ").unwrap_or(&text).to_string())
}

/// Имя сеанса плагина: только то, что мы сами создаём (`<плагин>_<буквы и цифры>`).
pub fn valid_name(plugin: &str, name: &str) -> bool {
    name.strip_prefix(plugin)
        .and_then(|rest| rest.strip_prefix('_'))
        .is_some_and(|id| {
            !id.is_empty() && id.len() <= 40 && id.bytes().all(|b| b.is_ascii_alphanumeric())
        })
}

impl Tmux {
    pub fn new(dir: &Path) -> Self {
        Self {
            socket: dir.join("tmux.sock"),
            conf: dir.join("tmux.conf"),
        }
    }

    fn base(&self) -> Vec<String> {
        vec![
            "tmux".into(),
            "-S".into(),
            self.socket.display().to_string(),
            "-f".into(),
            self.conf.display().to_string(),
        ]
    }

    fn run(&self, args: &[&str]) -> Option<String> {
        let mut argv = self.base();
        argv.extend(args.iter().map(|a| a.to_string()));
        let out = Command::new(&argv[0])
            .args(&argv[1..])
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .output()
            .ok()?;
        out.status
            .success()
            .then(|| String::from_utf8_lossy(&out.stdout).into_owned())
    }

    /// Записать конфиг; сервер уже работает, перечитать его.
    pub fn prepare(&self) -> std::io::Result<()> {
        let menu = default_menu().unwrap_or_else(|| {
            log::warn!("tmux: default right-click binding not found");
            FALLBACK_MENU.to_string()
        });
        let text = conf(&menu);
        if std::fs::read_to_string(&self.conf).ok().as_deref() != Some(text.as_str()) {
            crate::files::write_atomic(&self.conf, text.as_bytes())
                .map_err(|e| std::io::Error::other(e.to_string()))?;
            let conf = self.conf.display().to_string();
            let _ = self.run(&["source-file", &conf]);
        }
        Ok(())
    }

    /// Сеансы плагина на своём сервере (сервера нет: пусто).
    pub fn list(&self, plugin: &str) -> Vec<TmuxSession> {
        let format = "#{session_name}\t#{session_attached}\t#{session_created}\t#{pane_current_path}\t#{pane_current_command}\t#{@nakama_title}";
        let Some(text) = self.run(&["list-sessions", "-F", format]) else {
            return Vec::new();
        };
        let mut list: Vec<TmuxSession> = text
            .lines()
            .filter_map(|line| {
                // Имя последним и целиком: в нём может оказаться что угодно, кроме табуляции.
                let mut f = line.splitn(6, '\t');
                let name = f.next()?.to_string();
                Some(TmuxSession {
                    attached: f.next()?.parse().unwrap_or(0),
                    created: f.next()?.parse().unwrap_or(0),
                    path: f.next().unwrap_or_default().to_string(),
                    command: f.next().unwrap_or_default().to_string(),
                    title: f.next().map(clean_title).filter(|t| !t.is_empty()),
                    name,
                })
            })
            .filter(|s| valid_name(plugin, &s.name))
            .collect();
        list.sort_by_key(|s| s.created);
        list
    }

    pub fn exists(&self, plugin: &str, name: &str) -> bool {
        valid_name(plugin, name) && self.list(plugin).iter().any(|s| s.name == name)
    }

    /// Правый клик в сеансе: меню приложения (`true`) или привязка tmux.
    pub fn set_app_menu(&self, name: &str, on: bool) -> bool {
        // Цель: панель; `=имя:` это точное имя сеанса, его текущее окно.
        let target = format!("={name}:");
        self.run(&[
            "set-option",
            "-t",
            &target,
            "@nakama_app_menu",
            if on { "1" } else { "0" },
        ])
        .is_some()
    }

    /// Процесс панели каждого сеанса (корень для `activity.rs`); сервера нет, пусто.
    pub fn pane_pids(&self) -> HashMap<String, u32> {
        if !self.socket.exists() {
            return HashMap::new();
        }
        let Some(text) = self.run(&["list-panes", "-a", "-F", "#{session_name}\t#{pane_pid}"])
        else {
            return HashMap::new();
        };
        let mut out = HashMap::new();
        for line in text.lines() {
            if let Some((name, pid)) = line.split_once('\t')
                && let Ok(pid) = pid.trim().parse()
            {
                out.entry(name.to_string()).or_insert(pid);
            }
        }
        out
    }

    /// Имя сеанса от пользователя; пустое: снять.
    pub fn set_title(&self, name: &str, title: &str) -> bool {
        // `=имя:`: точное имя сеанса (`=имя` без `:` set-option понимает как окно).
        let target = format!("={name}:");
        let title = clean_title(title);
        if title.is_empty() {
            return self
                .run(&["set-option", "-u", "-t", &target, "@nakama_title"])
                .is_some();
        }
        // `--`: имя, начинающееся с `-`, это значение, а не флаг.
        self.run(&["set-option", "-t", &target, "--", "@nakama_title", &title])
            .is_some()
    }

    /// Программа активной панели включила мышь (mc, htop, vim с `mouse=a`).
    pub fn mouse_captured(&self, name: &str) -> bool {
        // Цель: панель; `=имя:` это точное имя сеанса, его текущее окно.
        let target = format!("={name}:");
        self.run(&["display-message", "-p", "-t", &target, "#{mouse_any_flag}"])
            .is_some_and(|out| out.trim() == "1")
    }

    /// Завершить сеанс (его процессам SIGHUP).
    pub fn kill(&self, name: &str) -> bool {
        self.run(&["kill-session", "-t", &format!("={name}")])
            .is_some()
    }

    /// argv клиента, который создаёт сеанс `name` с программой `argv` и подключается к нему.
    pub fn new_session(
        &self,
        name: &str,
        cwd: &Path,
        cols: u16,
        rows: u16,
        env: &BTreeMap<String, String>,
        argv: &[String],
    ) -> Vec<String> {
        let mut out = self.base();
        out.extend([
            "new-session".into(),
            "-s".into(),
            name.into(),
            "-c".into(),
            cwd.display().to_string(),
            "-x".into(),
            cols.to_string(),
            "-y".into(),
            rows.to_string(),
            "-e".into(),
            "COLORTERM=truecolor".into(),
            "-e".into(),
            "TERM_PROGRAM=nakama".into(),
        ]);
        // Команда несколькими аргументами: tmux запускает её сам, без оболочки (одну
        // строку он отдал бы `sh -c`, а bash без интерактивности стирает, например, PS1).
        // Окружение профиля через `env`: так аргументов всегда больше одного.
        // `SHELL` тоже через `env`: tmux ставит в него свой `default-shell` (/bin/sh) поверх
        // `-e`, и `:sh` в vim, подоболочка mc и т. п. открыли бы sh. Профиль может его заменить.
        out.push("--".into());
        out.push("env".into());
        out.push(format!("SHELL={}", crate::terminal::login_shell()));
        out.extend(env.iter().map(|(k, v)| format!("{k}={v}")));
        out.extend(argv.iter().cloned());
        out
    }

    /// argv клиента, который подключается к существующему сеансу.
    pub fn attach(&self, name: &str) -> Vec<String> {
        let mut out = self.base();
        out.extend(["attach-session".into(), "-t".into(), format!("={name}")]);
        out
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    #[test]
    fn versions() {
        assert_eq!(parse_version("tmux 3.7c"), Some((3, 7)));
        assert_eq!(parse_version("tmux next-3.4"), Some((3, 4)));
        assert_eq!(parse_version("tmux 2.9a"), Some((2, 9)));
        assert_eq!(parse_version("tmux master"), None);
        assert!((3, 7) >= MIN_VERSION && (2, 9) < MIN_VERSION);
    }

    #[test]
    fn right_click_binding() {
        let text = conf("display-menu -T x");
        let last = text.lines().last().unwrap();
        assert!(
            last.starts_with("bind-key -T root MouseDown3Pane if-shell -F \"#{@nakama_app_menu}\"")
        );
        assert!(last.ends_with("{ display-menu -T x }"), "{last}");
        if version().is_some() {
            let menu = default_menu().expect("default binding");
            assert!(menu.contains("display-menu"), "{menu}");
        }
    }

    #[test]
    fn titles() {
        assert_eq!(clean_title("  a\tb\nc  "), "a b c");
        assert_eq!(clean_title(&"я".repeat(150)).chars().count(), TITLE_MAX);
        assert_eq!(clean_title(" \t "), "");
    }

    #[test]
    fn session_title_roundtrip() {
        if version().is_none() {
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        let t = Tmux::new(dir.path());
        t.prepare().unwrap();
        t.run(&["new-session", "-d", "-s", "terminal_x", "sleep", "30"])
            .expect("new-session");
        assert_eq!(t.list("terminal")[0].title, None);
        assert!(t.set_title("terminal_x", "-n сборка\t#{host} $HOME"));
        // Форматы и переменные не раскрываются, табуляция становится пробелом, `-n` не флаг.
        assert_eq!(
            t.list("terminal")[0].title.as_deref(),
            Some("-n сборка #{host} $HOME")
        );
        assert!(t.set_title("terminal_x", "  "));
        assert_eq!(t.list("terminal")[0].title, None);
        t.kill("terminal_x");
        let _ = t.run(&["kill-server"]);
    }

    #[test]
    fn names() {
        assert!(valid_name("terminal", "terminal_s1a2b"));
        assert!(!valid_name("terminal", "other_s1"));
        assert!(!valid_name("terminal", "terminal_"));
        assert!(!valid_name("terminal", "terminal_a;b"));
        assert!(!valid_name("terminal", "terminal-x_s1"));
        assert!(!valid_name("term", "terminal_s1"));
    }

    #[test]
    fn new_session_quotes_program() {
        let t = Tmux::new(Path::new("/d"));
        let argv = t.new_session(
            "terminal_x",
            Path::new("/home/u"),
            80,
            24,
            &BTreeMap::from([("A".into(), "1 2".into())]),
            &["/bin/my sh".into(), "-c".into(), "echo 'hi'".into()],
        );
        assert_eq!(
            &argv[..5],
            ["tmux", "-S", "/d/tmux.sock", "-f", "/d/tmux.conf"]
        );
        let tail = &argv[argv.iter().position(|a| a == "--").unwrap()..];
        let shell = format!("SHELL={}", crate::terminal::login_shell());
        assert_eq!(
            tail,
            [
                "--",
                "env",
                &shell,
                "A=1 2",
                "/bin/my sh",
                "-c",
                "echo 'hi'"
            ]
        );
    }

    #[test]
    fn new_session_keeps_user_shell() {
        if version().is_none() {
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        let t = Tmux::new(dir.path());
        t.prepare().unwrap();
        let out = dir.path().join("shell.txt");
        let script = format!("printf %s \"$SHELL\" > '{}'", out.display());
        let mut argv = t.new_session(
            "terminal_sh",
            dir.path(),
            80,
            24,
            &BTreeMap::new(),
            &["/bin/sh".into(), "-c".into(), script],
        );
        // Клиент без терминала: сеанс создаётся отсоединённым.
        let at = argv.iter().position(|a| a == "new-session").unwrap();
        argv.insert(at + 1, "-d".into());
        let ok = Command::new(&argv[0]).args(&argv[1..]).status().unwrap();
        assert!(ok.success());
        let mut got = String::new();
        for _ in 0..50 {
            got = std::fs::read_to_string(&out).unwrap_or_default();
            if !got.is_empty() {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(100));
        }
        let _ = t.run(&["kill-server"]);
        assert_eq!(got, crate::terminal::login_shell());
    }
}
