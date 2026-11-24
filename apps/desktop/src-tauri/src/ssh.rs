//! SSH для терминала: хосты из `~/.ssh/config` (быстрое подключение) и свои хосты,
//! сохранённые в приложении.
//!
//! Конфиг только читается — ради списка и подписей (HostName, User, Port). Подключение —
//! обычный `ssh <alias>`: ключи, ProxyJump, agent и остальное `ssh` берёт из конфига сам.
//! Шаблоны (`Host *`, `?`, `!`) в список не попадают.
//!
//! Группы: хосты файла из `Include` — группа с именем файла (`config.d/work.conf` → `work`);
//! внутри любого файла явный заголовок-рамка начинает свою группу:
//!
//! ```text
//! ###########
//! #   Дом   #
//! ###########
//! ```
//!
//! (строка из одних `#`, название, снова строка из одних `#`). Хосты основного `config`
//! до первой рамки — без группы. Другой комментарий прямо над `Host` — описание хоста.
//!
//! argv собирает Rust, от плагина приходит только alias или id своего хоста; alias должен
//! быть в конфиге, имя хоста и пользователь не начинаются с `-` (иначе `ssh` принял бы их
//! за ключ), `--` отделяет адрес от ключей.

use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

/// Больше вложенных `Include` не читаем: это явно цикл.
const MAX_DEPTH: usize = 8;

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfigHost {
    pub alias: String,
    pub host_name: Option<String>,
    pub user: Option<String>,
    pub port: Option<String>,
    pub proxy_jump: Option<String>,
    /// Раздел (заголовок-комментарий) или `null`.
    pub group: Option<String>,
    /// Комментарий прямо над `Host`.
    pub comment: Option<String>,
}

/// Свой хост, сохранённый в приложении.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedHost {
    #[serde(default)]
    pub id: String,
    pub name: String,
    pub host: String,
    #[serde(default)]
    pub user: String,
    #[serde(default)]
    pub port: Option<u16>,
    #[serde(default)]
    pub group: String,
    /// Ключ (`-i`, только он: `IdentitiesOnly`). Выбирается в системном диалоге.
    #[serde(default)]
    pub identity_file: Option<String>,
}

fn valid_word(s: &str) -> bool {
    !s.is_empty()
        && !s.starts_with('-')
        && s.len() <= 255
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-:@[]%".contains(&b))
}

impl SavedHost {
    pub fn validate(&self) -> Result<(), &'static str> {
        let name = self.name.trim();
        if name.is_empty() || name.chars().count() > 100 {
            return Err("name: 1–100 characters");
        }
        if !valid_word(&self.host) || self.host.contains('@') {
            return Err("invalid host");
        }
        if !self.user.is_empty() && (!valid_word(&self.user) || self.user.contains(['@', ':'])) {
            return Err("invalid user");
        }
        if self.port == Some(0) {
            return Err("invalid port");
        }
        if self.group.chars().count() > 100 || self.group.contains(['\n', '\0']) {
            return Err("invalid group");
        }
        Ok(())
    }

    /// argv подключения; `config` — другой конфиг ssh (e2e), иначе — настройки пользователя.
    pub fn argv(&self, config: Option<&SshConfig>) -> Vec<String> {
        let mut argv = vec!["ssh".to_string()];
        if let Some(c) = config.filter(|c| c.custom) {
            argv.extend(["-F".into(), c.path.display().to_string()]);
        }
        if let Some(key) = self.identity_file.as_deref().filter(|k| !k.is_empty()) {
            argv.extend([
                "-i".into(),
                key.to_string(),
                "-o".into(),
                "IdentitiesOnly=yes".into(),
            ]);
        }
        if let Some(port) = self.port {
            argv.extend(["-p".into(), port.to_string()]);
        }
        if !self.user.is_empty() {
            argv.extend(["-l".into(), self.user.clone()]);
        }
        argv.extend(["--".into(), self.host.clone()]);
        argv
    }
}

/// Где конфиг: как у самого `ssh` — `~/.ssh/config` домашнего каталога из базы
/// пользователей (не `$HOME`). `NAKAMA_SSH_CONFIG` — другой файл (e2e): тогда и `ssh`
/// получает его через `-F`, чтобы список и подключение не разошлись.
#[derive(Debug, Clone)]
pub struct SshConfig {
    pub path: PathBuf,
    pub home: PathBuf,
    custom: bool,
}

impl SshConfig {
    pub fn locate() -> Option<Self> {
        let home = passwd_home().or_else(|| std::env::var_os("HOME").map(PathBuf::from))?;
        if let Some(path) = std::env::var_os("NAKAMA_SSH_CONFIG").filter(|p| !p.is_empty()) {
            return Some(Self {
                path: PathBuf::from(path),
                home,
                custom: true,
            });
        }
        Some(Self {
            path: home.join(".ssh/config"),
            home,
            custom: false,
        })
    }

    pub fn hosts(&self) -> Vec<ConfigHost> {
        let ssh_dir = self.home.join(".ssh");
        let mut parser = Parser {
            ssh_dir: &ssh_dir,
            home: &self.home,
            hosts: Vec::new(),
        };
        parser.file(&self.path, 0);
        parser.hosts
    }

    /// argv подключения к хосту из конфига.
    pub fn argv(&self, alias: &str) -> Vec<String> {
        let mut argv = vec!["ssh".to_string()];
        if self.custom {
            argv.extend(["-F".into(), self.path.display().to_string()]);
        }
        argv.extend(["--".into(), alias.into()]);
        argv
    }
}

/// Домашний каталог из базы пользователей (так его находит `ssh`).
fn passwd_home() -> Option<PathBuf> {
    use std::ffi::CStr;
    use std::os::unix::ffi::OsStrExt;
    let mut buf = vec![0u8; 16 * 1024];
    let mut pwd: libc::passwd = unsafe { std::mem::zeroed() };
    let mut out: *mut libc::passwd = std::ptr::null_mut();
    // SAFETY: буфер и структура живут до конца функции; результат читается, только если out не null.
    let rc = unsafe {
        libc::getpwuid_r(
            libc::getuid(),
            &mut pwd,
            buf.as_mut_ptr().cast(),
            buf.len(),
            &mut out,
        )
    };
    if rc != 0 || out.is_null() || pwd.pw_dir.is_null() {
        return None;
    }
    // SAFETY: pw_dir указывает внутрь buf и завершается нулём.
    let dir = unsafe { CStr::from_ptr(pwd.pw_dir) };
    Some(PathBuf::from(std::ffi::OsStr::from_bytes(dir.to_bytes())))
}

/// Ключевое слово и значение строки конфига (`Key value`, `Key=value`, значение в кавычках).
fn split_line(line: &str) -> Option<(String, String)> {
    let line = line.trim();
    let end = line.find(|c: char| c.is_whitespace() || c == '=')?;
    let key = line[..end].to_ascii_lowercase();
    let rest = line[end..].trim_start();
    let rest = rest.strip_prefix('=').unwrap_or(rest).trim();
    Some((key, rest.to_string()))
}

/// Значения через пробел; кавычки "…" держат пробелы внутри.
fn words(value: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut quoted = false;
    let mut has = false;
    for c in value.chars() {
        match c {
            '"' => {
                quoted = !quoted;
                has = true;
            }
            c if c.is_whitespace() && !quoted => {
                if has {
                    out.push(std::mem::take(&mut cur));
                }
                has = false;
            }
            c => {
                cur.push(c);
                has = true;
            }
        }
    }
    if has {
        out.push(cur);
    }
    out
}

/// Текст блока комментариев: первая строка с буквами, без `#` по краям.
fn heading(lines: &[String]) -> Option<String> {
    lines
        .iter()
        .map(|l| l.trim().trim_matches('#').trim().to_string())
        .find(|l| l.chars().any(char::is_alphanumeric))
}

/// Строка из одних `#` (не короче трёх).
fn rule(line: &str) -> bool {
    let l = line.trim();
    l.len() >= 3 && l.bytes().all(|b| b == b'#')
}

/// Заголовок-рамка: строка из `#`, название, строка из `#` — название.
fn banner(lines: &[String]) -> Option<String> {
    let first = lines.iter().position(|l| rule(l))?;
    let last = lines.iter().rposition(|l| rule(l))?;
    if last <= first + 1 {
        return None;
    }
    heading(&lines[first + 1..last])
}

/// Файлы `Include`: путь относительно `~/.ssh`, `~`, `*` и `?` в последней части.
fn include_paths(pattern: &str, ssh_dir: &Path, home: &Path) -> Vec<PathBuf> {
    let path = if let Some(rest) = pattern.strip_prefix("~/") {
        home.join(rest)
    } else if Path::new(pattern).is_absolute() {
        PathBuf::from(pattern)
    } else {
        ssh_dir.join(pattern)
    };
    let name = path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    if !name.contains(['*', '?']) {
        return vec![path];
    }
    let Some(dir) = path.parent() else {
        return Vec::new();
    };
    let mut found: Vec<PathBuf> = fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .map(|e| e.path())
        .filter(|p| {
            p.file_name()
                .is_some_and(|n| glob_match(&name, &n.to_string_lossy()))
        })
        .collect();
    found.sort();
    found
}

fn glob_match(pattern: &str, text: &str) -> bool {
    fn go(p: &[char], t: &[char]) -> bool {
        match p.first() {
            None => t.is_empty(),
            Some('*') => (0..=t.len()).any(|i| go(&p[1..], &t[i..])),
            Some('?') => !t.is_empty() && go(&p[1..], &t[1..]),
            Some(c) => t.first() == Some(c) && go(&p[1..], &t[1..]),
        }
    }
    let p: Vec<char> = pattern.chars().collect();
    let t: Vec<char> = text.chars().collect();
    go(&p, &t)
}

struct Parser<'a> {
    ssh_dir: &'a Path,
    home: &'a Path,
    hosts: Vec<ConfigHost>,
}

impl Parser<'_> {
    fn file(&mut self, path: &Path, depth: usize) {
        let Ok(text) = fs::read_to_string(path) else {
            return;
        };
        // Включённый файл — своя группа по имени файла; основной — без группы.
        let mut group: Option<String> = (depth > 0)
            .then(|| path.file_stem().map(|s| s.to_string_lossy().into_owned()))
            .flatten();
        let mut comments: Vec<String> = Vec::new();
        // Хосты текущего блока `Host` (несколько alias — общие значения).
        let mut current: Vec<usize> = Vec::new();
        for raw in text.lines() {
            let line = raw.trim();
            if line.is_empty() {
                if let Some(h) = banner(&comments) {
                    group = Some(h);
                }
                comments.clear();
                continue;
            }
            if line.starts_with('#') {
                // Закомментированные параметры внутри блока (`  #HostName …`) — не заголовок.
                if !raw.starts_with([' ', '\t']) {
                    comments.push(line.to_string());
                }
                continue;
            }
            let Some((key, value)) = split_line(line) else {
                continue;
            };
            match key.as_str() {
                "host" => {
                    // Рамка прямо над `Host` — тоже заголовок группы, иначе — описание хоста.
                    let comment = match banner(&comments) {
                        Some(h) => {
                            group = Some(h);
                            None
                        }
                        None => heading(&comments),
                    };
                    comments.clear();
                    current.clear();
                    for alias in words(&value) {
                        if alias.contains(['*', '?', '!']) || alias.starts_with('-') {
                            continue;
                        }
                        if self.hosts.iter().any(|h| h.alias == alias) {
                            continue;
                        }
                        current.push(self.hosts.len());
                        self.hosts.push(ConfigHost {
                            alias,
                            host_name: None,
                            user: None,
                            port: None,
                            proxy_jump: None,
                            group: group.clone(),
                            comment: comment.clone(),
                        });
                    }
                }
                "match" => current.clear(),
                "include" => {
                    if depth < MAX_DEPTH {
                        for pattern in words(&value) {
                            for p in include_paths(&pattern, self.ssh_dir, self.home) {
                                self.file(&p, depth + 1);
                            }
                        }
                    }
                }
                _ => {
                    let value = words(&value).join(" ");
                    for &i in &current {
                        let h = &mut self.hosts[i];
                        // Как у ssh: первое значение побеждает.
                        let slot = match key.as_str() {
                            "hostname" => &mut h.host_name,
                            "user" => &mut h.user,
                            "port" => &mut h.port,
                            "proxyjump" => &mut h.proxy_jump,
                            _ => continue,
                        };
                        if slot.is_none() {
                            *slot = Some(value.clone());
                        }
                    }
                }
            }
        }
    }
}

/// Хосты из `<home>/.ssh/config` (нет файла — пусто).
#[cfg(test)]
fn config_hosts(home: &Path) -> Vec<ConfigHost> {
    SshConfig {
        path: home.join(".ssh/config"),
        home: home.to_path_buf(),
        custom: false,
    }
    .hosts()
}

#[cfg(test)]
mod tests {
    use super::*;

    const CONFIG: &str = "\
Host *
  ServerAliveInterval 30

###########################
#                         #
#     СЕРВЕРЫ             #
#                         #
###########################

Host srv-main
  User admin
  HostName 10.0.0.1

Host srv-admin srv-admin2
  User=root
  Port 2222
  #HostName 10.0.0.9
  HostName 10.0.0.2
  HostName 10.0.0.3

# Прочее — без рамки, не группа

# ноутбук
Host laptop
  HostName \"my host\"
  ProxyJump srv-main

Match host foo
  User ignored

Host -evil ?x !neg ok-after-match
  Include extra/*.conf

#####
# Дом
#####
Host home-pc
";

    fn setup() -> tempfile::TempDir {
        let home = tempfile::tempdir().unwrap();
        let ssh = home.path().join(".ssh");
        fs::create_dir_all(ssh.join("extra")).unwrap();
        fs::write(ssh.join("config"), CONFIG).unwrap();
        fs::write(ssh.join("extra/a.conf"), "Host inc-a\n  User u\n").unwrap();
        fs::write(ssh.join("extra/b.txt"), "Host inc-skip\n").unwrap();
        // Цикл Include не зависает.
        fs::write(
            ssh.join("extra/loop.conf"),
            "Include extra/*.conf\nHost inc-loop\n",
        )
        .unwrap();
        home
    }

    #[test]
    fn parses_hosts_groups_and_includes() {
        let home = setup();
        let hosts = config_hosts(home.path());
        let names: Vec<&str> = hosts.iter().map(|h| h.alias.as_str()).collect();
        assert_eq!(
            names,
            [
                "srv-main",
                "srv-admin",
                "srv-admin2",
                "laptop",
                "ok-after-match",
                "inc-a",
                "inc-loop",
                "home-pc"
            ]
        );
        let bank = &hosts[0];
        assert_eq!(bank.group.as_deref(), Some("СЕРВЕРЫ"));
        assert_eq!(bank.user.as_deref(), Some("admin"));
        let admin2 = &hosts[2];
        assert_eq!(admin2.user.as_deref(), Some("root"));
        assert_eq!(admin2.port.as_deref(), Some("2222"));
        // Закомментированное не считается, первое значение побеждает.
        assert_eq!(admin2.host_name.as_deref(), Some("10.0.0.2"));
        let laptop = &hosts[3];
        assert_eq!(laptop.group.as_deref(), Some("СЕРВЕРЫ"));
        assert_eq!(laptop.comment.as_deref(), Some("ноутбук"));
        assert_eq!(laptop.host_name.as_deref(), Some("my host"));
        assert_eq!(laptop.proxy_jump.as_deref(), Some("srv-main"));
        // После Match значения не относятся к прежнему хосту.
        assert_eq!(laptop.user, None);
        // Включённый файл — группа по имени; рамка прямо над Host — группа.
        assert_eq!(hosts[5].group.as_deref(), Some("a"));
        assert_eq!(hosts[6].group.as_deref(), Some("loop"));
        assert_eq!(hosts[7].group.as_deref(), Some("Дом"));
        assert_eq!(hosts[7].comment, None);
    }

    #[test]
    fn banner_rules() {
        let b = |s: &[&str]| banner(&s.iter().map(|x| x.to_string()).collect::<Vec<_>>());
        assert_eq!(b(&["####", "# A #", "####"]).as_deref(), Some("A"));
        assert_eq!(
            b(&["###", "#", "#  Узлы  #", "#", "###"]).as_deref(),
            Some("Узлы")
        );
        assert_eq!(b(&["# A"]), None);
        assert_eq!(b(&["####", "####"]), None);
        assert_eq!(b(&["#HostName 1.2.3.4"]), None);
    }

    #[test]
    fn no_config_no_hosts() {
        let home = tempfile::tempdir().unwrap();
        assert!(config_hosts(home.path()).is_empty());
    }

    #[test]
    fn saved_host_argv_and_validation() {
        let mut h = SavedHost {
            id: String::new(),
            name: "Box".into(),
            host: "example.org".into(),
            user: "me".into(),
            port: Some(2200),
            group: String::new(),
            identity_file: None,
        };
        assert!(h.validate().is_ok());
        assert_eq!(
            h.argv(None),
            ["ssh", "-p", "2200", "-l", "me", "--", "example.org"]
        );
        h.host = "-oProxyCommand=x".into();
        assert!(h.validate().is_err());
        h.host = "a b".into();
        assert!(h.validate().is_err());
        h.host = "u@h".into();
        assert!(h.validate().is_err());
        h.host = "[::1]".into();
        h.user = "-l".into();
        assert!(h.validate().is_err());
        h.user = String::new();
        h.port = None;
        assert!(h.validate().is_ok());
        assert_eq!(h.argv(None), ["ssh", "--", "[::1]"]);
        h.identity_file = Some("/k/id".into());
        assert_eq!(
            h.argv(None),
            [
                "ssh",
                "-i",
                "/k/id",
                "-o",
                "IdentitiesOnly=yes",
                "--",
                "[::1]"
            ]
        );
        let cfg = |custom| SshConfig {
            path: "/c/config".into(),
            home: "/h".into(),
            custom,
        };
        assert_eq!(cfg(false).argv("srv-main"), ["ssh", "--", "srv-main"]);
        assert_eq!(
            cfg(true).argv("srv-main"),
            ["ssh", "-F", "/c/config", "--", "srv-main"]
        );
        assert!(passwd_home().is_some_and(|h| h.is_absolute()));
    }

    #[test]
    fn real_ssh_accepts_double_dash() {
        // `ssh -G -- alias` разбирает адрес после `--` (проверка на установленном ssh).
        let Ok(out) = std::process::Command::new("ssh")
            .args(["-F", "/dev/null", "-G", "--", "nakama-test-host"])
            .output()
        else {
            return;
        };
        let text = String::from_utf8_lossy(&out.stdout);
        assert!(text.contains("hostname nakama-test-host"), "{text}");
    }
}
