//! Установка агентов из своего каталога (решение 12 плана `docs/plans/agent-chat.md`).
//!
//! Источник: встроенный список `SOURCES`, у агента одно из трёх происхождений:
//! - `GitHub`: репозиторий, релизы которого собирает наш workflow (для pi: форк `disaipe/pi-acp`,
//!   `nakama/README.md` в нём). В релизе `pi-acp.json` (версия, коммиты, архив, `sha256`, точка
//!   входа, нужный Node) и архив `.tar.gz` одним файлом без зависимостей;
//! - `Npm`: пакет реестра npm (Claude Code: `@agentclientprotocol/claude-agent-acp`), последняя
//!   версия из `registry.npmjs.org/<пакет>/latest`: архив с `integrity` (`sha512`), `bin`, `engines`;
//! - `Binary`: готовая сборка из релизов GitHub самого агента (goose, VT Code): архив `.tar.gz`
//!   под архитектуру компьютера, `sha256` из поля `digest` ассета GitHub. Запуск: программа из
//!   архива со своими аргументами, без Node.
//!
//! Последний релиз читается не чаще раза в `CHECK_EVERY` (или по кнопке) и кэшируется в
//! `<app_data>/agents/catalog.json`; без сети: последний известный.
//!
//! Установка: архив скачивает ядро, сверяет `sha256` (или `sha512` npm) до распаковки,
//! распаковывает (только файлы и папки, без ссылок и выхода за папку) рядом; пакету npm затем
//! `npm install --omit=dev --ignore-scripts` в его папке (зависимости из реестра, npm сверяет их
//! суммы; скрипты установки не запускаются). Папка агента `<app_data>/agents/<id>/` меняется
//! целиком; хранится только текущая версия. Запуск: найденный `node` и точка входа (у `Binary`:
//! программа из папки агента); запись реестра с `source` одобряется вместе с диалогом установки.

use std::collections::BTreeMap;
use std::fs;
use std::io::Read;
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use base64::Engine as _;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha512};

use super::registry::{home, resolve};
use super::{AgentError, ErrorCode, Result};
use sync_client::fs::write_atomic;

/// Откуда берётся агент каталога.
pub enum Origin {
    /// Релизы GitHub: `repository` (`owner/repo`), описание версии `manifest` в релизе.
    GitHub {
        repository: &'static str,
        manifest: &'static str,
    },
    /// Пакет реестра npm (`@scope/name`).
    Npm { package: &'static str },
    /// Готовая сборка из релизов GitHub `repository`: ассет по шаблону `archive` (`{version}`:
    /// тег без `v`, `{arch}`: `x86_64` или `aarch64`), в нём программа `program`, запуск с `args`.
    Binary {
        repository: &'static str,
        archive: &'static str,
        program: &'static str,
        args: &'static [&'static str],
    },
}

/// Агент каталога.
pub struct Source {
    pub id: &'static str,
    pub name: &'static str,
    pub description: &'static str,
    pub origin: Origin,
    /// Программы, которые нужны агенту и ставятся отдельно (pi для pi-acp, npm для пакетов npm).
    pub requires: &'static [&'static str],
}

pub const SOURCES: &[Source] = &[
    Source {
        id: "pi",
        name: "pi",
        description: "pi coding agent through the ACP adapter pi-acp (nakama build)",
        origin: Origin::GitHub {
            repository: "disaipe/pi-acp",
            manifest: "pi-acp.json",
        },
        requires: &["pi"],
    },
    Source {
        id: "claude",
        name: "Claude Code",
        description: "Claude Code through the official ACP adapter claude-agent-acp",
        origin: Origin::Npm {
            package: "@agentclientprotocol/claude-agent-acp",
        },
        requires: &["npm"],
    },
    Source {
        id: "goose",
        name: "goose",
        description: "goose: open source agent in Rust with a built-in ACP server (goose-acp)",
        origin: Origin::Binary {
            repository: "aaif-goose/goose",
            archive: "goose-acp-{arch}-unknown-linux-gnu.tar.gz",
            program: "goose-acp",
            args: &["--with-builtin", "developer"],
        },
        requires: &[],
    },
    Source {
        id: "vtcode",
        name: "VT Code",
        description: "VT Code: coding agent in Rust with a built-in ACP server",
        origin: Origin::Binary {
            repository: "vinhnx/VTCode",
            archive: "vtcode-{version}-{arch}-unknown-linux-gnu.tar.gz",
            program: "vtcode",
            // ACP у VT Code выключен по умолчанию: включается параметром, без файла настроек.
            args: &["-c", "acp.enabled=true", "acp", "standard"],
        },
        requires: &[],
    },
];

impl Source {
    /// Подпись источника: `owner/repo` или имя пакета npm.
    pub fn repository(&self) -> &'static str {
        match self.origin {
            Origin::GitHub { repository, .. } | Origin::Binary { repository, .. } => repository,
            Origin::Npm { package } => package,
        }
    }

    /// Страница источника для пользователя.
    pub fn url(&self) -> String {
        match self.origin {
            Origin::GitHub { repository, .. } | Origin::Binary { repository, .. } => {
                format!("https://github.com/{repository}")
            }
            Origin::Npm { package } => format!("https://www.npmjs.com/package/{package}"),
        }
    }

    pub fn kind(&self) -> &'static str {
        match self.origin {
            Origin::GitHub { .. } | Origin::Binary { .. } => "github",
            Origin::Npm { .. } => "npm",
        }
    }

    /// Агент запускается своей программой (готовая сборка), а не через `node`.
    fn native(&self) -> bool {
        matches!(self.origin, Origin::Binary { .. })
    }

    /// Команда запуска установленного агента: программа и аргументы. `node`: найденный Node
    /// (для агентов на Node), `entry`: точка входа в папке агента.
    fn command(&self, node: Option<&Path>, entry: PathBuf) -> Option<(PathBuf, Vec<String>)> {
        match self.origin {
            Origin::Binary { args, .. } => {
                Some((entry, args.iter().map(|a| (*a).to_string()).collect()))
            }
            _ => Some((node?.to_path_buf(), vec![entry.display().to_string()])),
        }
    }
}

/// Обновления проверяются не чаще (кнопка «Проверить обновления»: сразу).
pub const CHECK_EVERY: Duration = Duration::from_secs(6 * 3600);
const MAX_MANIFEST: u64 = 64 << 10;
const MAX_API: u64 = 1 << 20;
const MAX_ARCHIVE: u64 = 64 << 20;
/// Установка зависимостей пакета npm дольше не ждётся.
const NPM_TIMEOUT: Duration = Duration::from_secs(15 * 60);
const NPM_REGISTRY: &str = "https://registry.npmjs.org/";
const HTTP_TIMEOUT: Duration = Duration::from_secs(60);

/// Последний релиз источника.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Release {
    pub tag: String,
    pub version: String,
    #[serde(default)]
    pub published_at: Option<String>,
    pub archive_name: String,
    pub archive_url: String,
    /// Размер архива; у пакета npm неизвестен заранее (0).
    pub size: u64,
    /// `sha256` архива GitHub; у пакета npm пусто (сумма в `integrity`).
    pub sha256: String,
    /// `integrity` пакета npm (`sha512-<base64>`).
    #[serde(default)]
    pub integrity: Option<String>,
    /// Точка входа внутри архива (`pi-acp/index.js`).
    pub entry: String,
    /// Требование к Node (`>=22.19.0`).
    #[serde(default)]
    pub node: Option<String>,
    #[serde(default)]
    pub tested_with: Option<String>,
    #[serde(default)]
    pub upstream_commit: Option<String>,
}

/// Установленная версия: `<agents>/<id>/installed.json`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Installed {
    pub tag: String,
    pub version: String,
    pub sha256: String,
    #[serde(default)]
    pub integrity: Option<String>,
    pub entry: String,
    pub installed_at: u64,
}

/// Нужная программа: найдена ли и подходит ли.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Requirement {
    pub name: String,
    pub found: Option<String>,
    pub version: Option<String>,
    /// Требование к версии (`>=22.19.0`).
    pub need: Option<String>,
    pub ok: bool,
}

/// Агент каталога для плагина.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    pub id: String,
    pub name: String,
    pub description: String,
    /// `owner/repo` на GitHub или имя пакета npm.
    pub repository: String,
    /// `github` или `npm`.
    pub kind: String,
    /// Страница источника.
    pub url: String,
    pub latest: Option<Release>,
    /// Когда релизы проверены последний раз (мс от эпохи).
    pub checked_at: Option<u64>,
    /// Последняя проверка не удалась (показан последний известный релиз).
    pub error: Option<String>,
    pub installed: Option<Installed>,
    /// Папка агента и программа запуска (`node`; у готовой сборки сама программа агента).
    pub dir: String,
    pub program: Option<String>,
    /// Команда запуска после установки (программа и аргументы); пусто, пока нет релиза или Node.
    pub run: Vec<String>,
    pub requirements: Vec<Requirement>,
    /// Все нужные программы есть.
    pub ready: bool,
    /// Есть версия новее установленной.
    pub update: bool,
    /// Запись реестра плагина, созданная установкой.
    pub agent_id: Option<String>,
}

#[derive(Default, Serialize, Deserialize)]
struct Cache {
    #[serde(default)]
    releases: BTreeMap<String, Release>,
    #[serde(default)]
    checked_at: BTreeMap<String, u64>,
    #[serde(default)]
    errors: BTreeMap<String, String>,
}

/// Скачивание по адресу (в тестах подменяется): тело ответа не больше `max` байт; третий
/// аргумент получает ход загрузки (скачано байт, размер из `Content-Length`).
pub type Fetch = Box<dyn Fn(&str, u64, &dyn Fn(u64, Option<u64>)) -> Result<Vec<u8>> + Send + Sync>;
/// Версия программы (`node --version`), подменяется в тестах.
pub type VersionOf = Box<dyn Fn(&Path) -> Option<String> + Send + Sync>;
/// Поиск программы по имени (`PATH`, затем `~/.local/bin`), подменяется в тестах.
pub type Find = Box<dyn Fn(&str) -> Option<PathBuf> + Send + Sync>;
/// Установка зависимостей пакета: (`npm`, `node`, папка пакета, ход: байт в папке пакета),
/// подменяется в тестах.
pub type NpmInstall = Box<dyn Fn(&Path, &Path, &Path, &dyn Fn(u64)) -> Result<()> + Send + Sync>;

/// Ход установки для плагина. `stage`: `download` (`done` из `total` байт архива), `verify`,
/// `unpack`, `deps` (зависимости npm: `done` байт в папке пакета, общего объёма npm не сообщает).
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Progress {
    pub stage: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub done: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub total: Option<u64>,
}

impl Progress {
    fn stage(stage: &'static str) -> Self {
        Self {
            stage,
            done: None,
            total: None,
        }
    }
}

/// Не чаще раза в 100 мс (кроме последнего события загрузки): канал в окно не засыпается.
const PROGRESS_EVERY: Duration = Duration::from_millis(100);

pub struct Catalog {
    dir: PathBuf,
    cache: Mutex<Cache>,
    fetch: Fetch,
    version_of: VersionOf,
    find: Find,
    pub(crate) npm_install: NpmInstall,
    /// Одна установка за раз.
    installing: Mutex<()>,
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as u64)
}

fn io(e: impl std::fmt::Display) -> AgentError {
    AgentError::new(ErrorCode::Io, e.to_string())
}

fn invalid(m: impl Into<String>) -> AgentError {
    AgentError::new(ErrorCode::Invalid, m)
}

pub fn source(id: &str) -> Result<&'static Source> {
    SOURCES.iter().find(|s| s.id == id).ok_or_else(|| {
        AgentError::new(ErrorCode::NotFound, format!("no agent {id} in the catalog"))
    })
}

/// HTTPS GET с ограничением размера (GitHub требует User-Agent).
pub fn http_fetch(url: &str, max: u64, on: &dyn Fn(u64, Option<u64>)) -> Result<Vec<u8>> {
    if !url.starts_with("https://") {
        return Err(invalid("only https downloads are allowed"));
    }
    let client = reqwest::blocking::Client::builder()
        .timeout(HTTP_TIMEOUT)
        .user_agent(concat!("nakama/", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(io)?;
    let resp = client
        .get(url)
        .header(
            "Accept",
            "application/vnd.github+json, application/octet-stream",
        )
        .send()
        .map_err(|e| io(format!("{url}: {e}")))?;
    if !resp.status().is_success() {
        return Err(io(format!("{url}: HTTP {}", resp.status())));
    }
    let total = resp.content_length();
    let mut body = Vec::new();
    let mut reader = resp.take(max + 1);
    let mut buf = vec![0u8; 64 << 10];
    loop {
        let n = reader
            .read(&mut buf)
            .map_err(|e| io(format!("{url}: {e}")))?;
        if n == 0 {
            break;
        }
        body.extend_from_slice(&buf[..n]);
        on(body.len() as u64, total);
    }
    if body.len() as u64 > max {
        return Err(io(format!("{url}: larger than {max} bytes")));
    }
    Ok(body)
}

/// `node --version` → `26.8.1`.
pub fn program_version(program: &Path) -> Option<String> {
    let out = Command::new(program).arg("--version").output().ok()?;
    let text = String::from_utf8_lossy(&out.stdout);
    let v = text.trim().trim_start_matches('v');
    (!v.is_empty() && out.status.success()).then(|| v.to_string())
}

fn str_field<'a>(v: &'a Value, key: &str) -> Option<&'a str> {
    v.get(key).and_then(Value::as_str)
}

/// Путь внутри архива: относительный, без `..` и пустых частей.
fn safe_relative(path: &str) -> bool {
    let p = Path::new(path);
    !path.is_empty() && p.components().all(|c| matches!(c, Component::Normal(_)))
}

/// Релиз GitHub (`releases/latest`) и его описание версии → `Release`.
pub fn parse_release(release: &Value, manifest: &Value) -> Result<Release> {
    let bad = |m: &str| invalid(format!("bad release: {m}"));
    let tag = str_field(release, "tag_name").ok_or_else(|| bad("no tag"))?;
    if str_field(manifest, "tag") != Some(tag) {
        return Err(bad("the manifest is for another tag"));
    }
    let archive = str_field(manifest, "archive").ok_or_else(|| bad("no archive"))?;
    let sha256 = str_field(manifest, "sha256").ok_or_else(|| bad("no sha256"))?;
    if sha256.len() != 64 || !sha256.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(bad("bad sha256"));
    }
    let entry = str_field(manifest, "entry").ok_or_else(|| bad("no entry"))?;
    if !safe_relative(entry) {
        return Err(bad("bad entry"));
    }
    let version = str_field(manifest, "version").ok_or_else(|| bad("no version"))?;
    let asset = release
        .get("assets")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .find(|a| str_field(a, "name") == Some(archive))
        .ok_or_else(|| bad("no archive asset"))?;
    let url = str_field(asset, "browser_download_url").ok_or_else(|| bad("no archive url"))?;
    let size = asset
        .get("size")
        .and_then(Value::as_u64)
        .ok_or_else(|| bad("no archive size"))?;
    Ok(Release {
        tag: tag.to_string(),
        version: version.to_string(),
        published_at: str_field(release, "published_at").map(str::to_string),
        archive_name: archive.to_string(),
        archive_url: url.to_string(),
        size,
        sha256: sha256.to_ascii_lowercase(),
        integrity: None,
        entry: entry.to_string(),
        node: str_field(manifest, "node").map(str::to_string),
        tested_with: str_field(manifest, "testedWithPi").map(str::to_string),
        upstream_commit: manifest
            .pointer("/upstream/commit")
            .and_then(Value::as_str)
            .map(str::to_string),
    })
}

/// Релиз GitHub с готовой сборкой (`releases/latest`) → `Release`: ассет по шаблону `archive`
/// для архитектуры `arch`, сумма из `digest` ассета (`sha256:<hex>`), без неё релиз не берётся.
pub fn parse_binary(release: &Value, archive: &str, program: &str, arch: &str) -> Result<Release> {
    let bad = |m: &str| invalid(format!("bad release: {m}"));
    let tag = str_field(release, "tag_name").ok_or_else(|| bad("no tag"))?;
    let version = tag.trim_start_matches('v');
    let name = archive
        .replace("{version}", version)
        .replace("{arch}", arch);
    if !safe_relative(program) {
        return Err(bad("bad program"));
    }
    let asset = release
        .get("assets")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .find(|a| str_field(a, "name") == Some(name.as_str()))
        .ok_or_else(|| bad(&format!("no {name}")))?;
    let url = str_field(asset, "browser_download_url").ok_or_else(|| bad("no archive url"))?;
    let size = asset
        .get("size")
        .and_then(Value::as_u64)
        .ok_or_else(|| bad("no archive size"))?;
    let sha256 = str_field(asset, "digest")
        .and_then(|d| d.strip_prefix("sha256:"))
        .filter(|s| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit()))
        .ok_or_else(|| bad("no sha256 digest of the archive"))?;
    Ok(Release {
        tag: tag.to_string(),
        version: version.to_string(),
        published_at: str_field(release, "published_at").map(str::to_string),
        archive_name: name.clone(),
        archive_url: url.to_string(),
        size,
        sha256: sha256.to_ascii_lowercase(),
        integrity: None,
        entry: program.to_string(),
        node: None,
        tested_with: None,
        upstream_commit: None,
    })
}

/// Последняя версия пакета npm (`<registry>/<пакет>/latest`) → `Release`. Точка входа: `bin`
/// пакета внутри архива (`package/…`), архив только из `registry.npmjs.org`.
pub fn parse_npm(meta: &Value) -> Result<Release> {
    let bad = |m: &str| invalid(format!("bad npm package: {m}"));
    let version = str_field(meta, "version").ok_or_else(|| bad("no version"))?;
    let tarball = meta
        .pointer("/dist/tarball")
        .and_then(Value::as_str)
        .ok_or_else(|| bad("no tarball"))?;
    if !tarball.starts_with(NPM_REGISTRY) || tarball.contains("/../") {
        return Err(bad("the tarball is not on registry.npmjs.org"));
    }
    let integrity = meta
        .pointer("/dist/integrity")
        .and_then(Value::as_str)
        .ok_or_else(|| bad("no integrity"))?;
    if sha512_of_integrity(integrity).is_none() {
        return Err(bad("integrity is not sha512"));
    }
    let bin = match meta.get("bin") {
        Some(Value::String(b)) => Some(b.as_str()),
        Some(Value::Object(m)) => m.values().find_map(Value::as_str),
        _ => None,
    }
    .ok_or_else(|| bad("no bin"))?;
    let entry = format!("package/{}", bin.trim_start_matches("./"));
    if !safe_relative(&entry) {
        return Err(bad("bad bin"));
    }
    Ok(Release {
        tag: version.to_string(),
        version: version.to_string(),
        published_at: None,
        archive_name: tarball
            .rsplit('/')
            .next()
            .unwrap_or("package.tgz")
            .to_string(),
        archive_url: tarball.to_string(),
        size: 0,
        sha256: String::new(),
        integrity: Some(integrity.to_string()),
        entry,
        node: meta
            .pointer("/engines/node")
            .and_then(Value::as_str)
            .map(str::to_string),
        tested_with: None,
        upstream_commit: None,
    })
}

/// `sha512-<base64>` → 64 байта суммы.
fn sha512_of_integrity(integrity: &str) -> Option<Vec<u8>> {
    let b64 = integrity.strip_prefix("sha512-")?;
    let bytes = base64::engine::general_purpose::STANDARD.decode(b64).ok()?;
    (bytes.len() == 64).then_some(bytes)
}

/// Архив сверяется с суммой релиза до распаковки: `integrity` npm или размер и `sha256`.
pub fn verify(release: &Release, bytes: &[u8]) -> Result<()> {
    if let Some(integrity) = &release.integrity {
        let want = sha512_of_integrity(integrity).ok_or_else(|| invalid("bad integrity"))?;
        if Sha512::digest(bytes).as_slice() != want.as_slice() {
            return Err(invalid(format!("archive sha512 differs from {integrity}")));
        }
        return Ok(());
    }
    if bytes.len() as u64 != release.size {
        return Err(invalid(format!(
            "archive size {} instead of {}",
            bytes.len(),
            release.size
        )));
    }
    let sum = sync_proto::content_hash(bytes);
    if sum != release.sha256 {
        return Err(invalid(format!(
            "archive sha256 {sum} instead of {}",
            release.sha256
        )));
    }
    Ok(())
}

/// `npm install --omit=dev --ignore-scripts` в папке пакета: зависимости из реестра (npm сверяет
/// их суммы), скрипты установки не запускаются; `node` первым в `PATH` (npm запускается им).
fn npm_install(npm: &Path, node: &Path, dir: &Path, on: &dyn Fn(u64)) -> Result<()> {
    let mut path = node
        .parent()
        .map(|d| d.as_os_str().to_owned())
        .unwrap_or_default();
    if let Some(old) = std::env::var_os("PATH") {
        path.push(":");
        path.push(old);
    }
    let mut child = Command::new(npm)
        .args([
            "install",
            "--omit=dev",
            "--ignore-scripts",
            "--no-audit",
            "--no-fund",
            "--no-package-lock",
            "--loglevel=error",
        ])
        .current_dir(dir)
        .env("PATH", path)
        .env("NO_UPDATE_NOTIFIER", "1")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| io(format!("npm: {e}")))?;
    let mut stderr = child.stderr.take();
    let reader = std::thread::spawn(move || {
        let mut text = String::new();
        if let Some(s) = stderr.as_mut() {
            let _ = s.read_to_string(&mut text);
        }
        text
    });
    let started = std::time::Instant::now();
    let mut ticks = 0u32;
    let status = loop {
        if let Some(status) = child.try_wait().map_err(io)? {
            break status;
        }
        // Раз в секунду объём папки пакета: npm не сообщает общий объём, а растущее число видно.
        if ticks.is_multiple_of(5) {
            on(dir_size(dir));
        }
        ticks += 1;
        if started.elapsed() > NPM_TIMEOUT {
            let _ = child.kill();
            let _ = child.wait();
            return Err(io("npm install did not finish in time"));
        }
        std::thread::sleep(Duration::from_millis(200));
    };
    let text = reader.join().unwrap_or_default();
    if !status.success() {
        let tail: String = text
            .chars()
            .rev()
            .take(1500)
            .collect::<Vec<_>>()
            .into_iter()
            .rev()
            .collect();
        return Err(io(format!(
            "npm install failed ({status}): {}",
            tail.trim()
        )));
    }
    Ok(())
}

/// Версия подходит под требование (`>=22.19.0`); непонятное требование не мешает.
pub fn version_fits(version: &str, need: Option<&str>) -> bool {
    let Some(need) = need else { return true };
    let Ok(req) = semver::VersionReq::parse(need) else {
        return true;
    };
    semver::Version::parse(version).is_ok_and(|v| req.matches(&v))
}

/// Распаковать `.tar.gz` в пустую папку `dest`: только файлы и папки внутри неё.
pub fn unpack(archive: &[u8], dest: &Path) -> Result<()> {
    let mut tar = tar::Archive::new(flate2::read::GzDecoder::new(archive));
    tar.set_preserve_permissions(false);
    tar.set_overwrite(false);
    for entry in tar.entries().map_err(io)? {
        let mut entry = entry.map_err(io)?;
        let kind = entry.header().entry_type();
        let path = entry.path().map_err(io)?.into_owned();
        // Архивы готовых сборок пишут пути с `./` (`./vtcode`), сама `./`: корень архива.
        let mut name = path.to_string_lossy().trim_end_matches('/').to_string();
        while let Some(rest) = name.strip_prefix("./") {
            name = rest.to_string();
        }
        if name.is_empty() || name == "." {
            continue;
        }
        if !safe_relative(&name) {
            return Err(invalid(format!("archive: bad path {}", path.display())));
        }
        if !(kind.is_file() || kind.is_dir()) {
            return Err(invalid(format!("archive: {name} is not a file or folder")));
        }
        if !entry.unpack_in(dest).map_err(io)? {
            return Err(invalid(format!("archive: {name} leaves the folder")));
        }
        // Исполняемость точки входа не нужна (запуск через node), но права читаемые.
        if kind.is_file() {
            use std::os::unix::fs::PermissionsExt;
            let mode = entry.header().mode().unwrap_or(0o644) & 0o755 | 0o644;
            let _ = fs::set_permissions(dest.join(&name), fs::Permissions::from_mode(mode));
        }
    }
    Ok(())
}

/// Объём файлов папки (ссылки не раскрываются).
fn dir_size(dir: &Path) -> u64 {
    let mut total = 0;
    let mut stack = vec![dir.to_path_buf()];
    while let Some(d) = stack.pop() {
        let Ok(entries) = fs::read_dir(&d) else {
            continue;
        };
        for e in entries.flatten() {
            let Ok(m) = e.metadata() else { continue };
            if m.is_dir() {
                stack.push(e.path());
            } else {
                total += m.len();
            }
        }
    }
    total
}

impl Catalog {
    pub fn new(dir: PathBuf, fetch: Fetch, version_of: VersionOf, find: Find) -> Self {
        let cache = fs::read_to_string(dir.join("catalog.json"))
            .ok()
            .and_then(|t| serde_json::from_str(&t).ok())
            .unwrap_or_default();
        Self {
            dir,
            cache: Mutex::new(cache),
            fetch,
            version_of,
            find,
            npm_install: Box::new(npm_install),
            installing: Mutex::new(()),
        }
    }

    pub fn real(dir: PathBuf) -> Self {
        Self::new(
            dir,
            Box::new(http_fetch),
            Box::new(program_version),
            Box::new(|name| {
                resolve(
                    name,
                    std::env::var("PATH").ok().as_deref(),
                    home().as_deref(),
                )
            }),
        )
    }

    pub fn agent_dir(&self, id: &str) -> PathBuf {
        self.dir.join(id)
    }

    fn save_cache(&self, cache: &Cache) {
        let text = serde_json::to_string_pretty(cache).expect("catalog serialize");
        if let Err(e) = fs::create_dir_all(&self.dir).map_err(io).and_then(|()| {
            write_atomic(&self.dir.join("catalog.json"), text.as_bytes()).map_err(io)
        }) {
            log::warn!("acp catalog: {e}");
        }
    }

    /// Последний релиз источника: GitHub или реестр npm.
    fn fetch_release(&self, src: &Source) -> Result<Release> {
        let (repository, manifest_name) = match src.origin {
            Origin::GitHub {
                repository,
                manifest,
            } => (repository, manifest),
            Origin::Npm { package } => {
                let url = format!("{NPM_REGISTRY}{package}/latest");
                let meta: Value = serde_json::from_slice(&(self.fetch)(&url, MAX_API, &|_, _| {})?)
                    .map_err(io)?;
                return parse_npm(&meta);
            }
            Origin::Binary {
                repository,
                archive,
                program,
                ..
            } => {
                if std::env::consts::OS != "linux" {
                    return Err(invalid("the agent has no build for this system"));
                }
                let api = format!("https://api.github.com/repos/{repository}/releases/latest");
                let release: Value =
                    serde_json::from_slice(&(self.fetch)(&api, MAX_API, &|_, _| {})?)
                        .map_err(io)?;
                return parse_binary(&release, archive, program, std::env::consts::ARCH);
            }
        };
        let api = format!("https://api.github.com/repos/{repository}/releases/latest");
        let release: Value =
            serde_json::from_slice(&(self.fetch)(&api, MAX_API, &|_, _| {})?).map_err(io)?;
        let manifest_url = release
            .get("assets")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .find(|a| str_field(a, "name") == Some(manifest_name))
            .and_then(|a| str_field(a, "browser_download_url"))
            .ok_or_else(|| invalid(format!("the release has no {manifest_name}")))?
            .to_string();
        let manifest: Value =
            serde_json::from_slice(&(self.fetch)(&manifest_url, MAX_MANIFEST, &|_, _| {})?)
                .map_err(io)?;
        parse_release(&release, &manifest)
    }

    /// Проверить релизы, если давно не проверяли (`force`: сразу).
    pub fn refresh(&self, force: bool) {
        for src in SOURCES {
            let due = {
                let cache = self.cache.lock().unwrap();
                force
                    || cache.checked_at.get(src.id).is_none_or(|t| {
                        now_ms().saturating_sub(*t) >= CHECK_EVERY.as_millis() as u64
                    })
            };
            if !due {
                continue;
            }
            let got = self.fetch_release(src);
            let mut cache = self.cache.lock().unwrap();
            cache.checked_at.insert(src.id.to_string(), now_ms());
            match got {
                Ok(release) => {
                    cache.releases.insert(src.id.to_string(), release);
                    cache.errors.remove(src.id);
                }
                Err(e) => {
                    log::warn!("acp catalog {}: {e}", src.id);
                    cache.errors.insert(src.id.to_string(), e.message);
                }
            }
            self.save_cache(&cache);
        }
    }

    pub fn installed(&self, id: &str) -> Option<Installed> {
        let text = fs::read_to_string(self.agent_dir(id).join("installed.json")).ok()?;
        serde_json::from_str(&text).ok()
    }

    /// Нужные программы: `node` (с версией из релиза; готовой сборке не нужен) и `requires`
    /// источника.
    fn requirements(
        &self,
        src: &Source,
        node_need: Option<&str>,
    ) -> (Option<PathBuf>, Vec<Requirement>) {
        let mut out = Vec::new();
        let mut node = None;
        if !src.native() {
            node = (self.find)("node");
            let version = node.as_deref().and_then(|p| (self.version_of)(p));
            out.push(Requirement {
                name: "node".into(),
                found: node.as_ref().map(|p| p.display().to_string()),
                ok: version
                    .as_deref()
                    .is_some_and(|v| version_fits(v, node_need)),
                version,
                need: node_need.map(str::to_string),
            });
        }
        for name in src.requires {
            let found = (self.find)(name);
            out.push(Requirement {
                name: (*name).to_string(),
                ok: found.is_some(),
                found: found.map(|p| p.display().to_string()),
                version: None,
                need: None,
            });
        }
        (node, out)
    }

    /// Агенты каталога (без сети: из кэша); `agent_id`: запись реестра по `source`.
    pub fn entries(&self, agent_id: impl Fn(&str) -> Option<String>) -> Vec<Entry> {
        let cache = self.cache.lock().unwrap();
        SOURCES
            .iter()
            .map(|src| {
                let latest = cache.releases.get(src.id).cloned();
                let installed = self.installed(src.id);
                let need = latest.as_ref().and_then(|r| r.node.clone());
                let (node, requirements) = self.requirements(src, need.as_deref());
                let update = match (&latest, &installed) {
                    (Some(l), Some(i)) => l.tag != i.tag,
                    _ => false,
                };
                let dir = self.agent_dir(src.id);
                let entry = latest
                    .as_ref()
                    .map(|r| r.entry.as_str())
                    .or(installed.as_ref().map(|i| i.entry.as_str()))
                    .map(|e| dir.join(e));
                let run = entry
                    .clone()
                    .and_then(|e| src.command(node.as_deref(), e))
                    .map(|(program, args)| {
                        std::iter::once(program.display().to_string())
                            .chain(args)
                            .collect()
                    })
                    .unwrap_or_default();
                let program = if src.native() { entry } else { node };
                Entry {
                    id: src.id.into(),
                    name: src.name.into(),
                    description: src.description.into(),
                    repository: src.repository().into(),
                    kind: src.kind().into(),
                    url: src.url(),
                    checked_at: cache.checked_at.get(src.id).copied(),
                    error: cache.errors.get(src.id).cloned(),
                    dir: dir.display().to_string(),
                    program: program.map(|p| p.display().to_string()),
                    run,
                    ready: requirements.iter().all(|r| r.ok),
                    requirements,
                    update,
                    agent_id: agent_id(src.id),
                    latest,
                    installed,
                }
            })
            .collect()
    }

    /// Скачать и поставить релиз `tag` (тот, что видел пользователь): папка агента целиком
    /// заменяется. Возвращает команду запуска (программа и аргументы); `progress` получает ход.
    pub fn install(
        &self,
        id: &str,
        tag: &str,
        progress: &dyn Fn(Progress),
    ) -> Result<(PathBuf, Vec<String>)> {
        let _one = self
            .installing
            .try_lock()
            .map_err(|_| invalid("another installation is in progress"))?;
        let src = source(id)?;
        let release = self
            .cache
            .lock()
            .unwrap()
            .releases
            .get(id)
            .cloned()
            .filter(|r| r.tag == tag)
            .ok_or_else(|| invalid(format!("release {tag} is no longer the latest")))?;
        let (node, requirements) = self.requirements(src, release.node.as_deref());
        if let Some(r) = requirements.iter().find(|r| !r.ok) {
            return Err(AgentError::new(
                ErrorCode::NotFound,
                format!("{} is missing or too old", r.name),
            ));
        }
        if !src.native() && node.is_none() {
            return Err(AgentError::new(ErrorCode::NotFound, "node is missing"));
        }
        if release.size > MAX_ARCHIVE {
            return Err(invalid("the archive is too large"));
        }
        let last = std::cell::Cell::new(None::<std::time::Instant>);
        let bytes = (self.fetch)(&release.archive_url, MAX_ARCHIVE, &|done, total| {
            let total = total.or(Some(release.size)).filter(|t| *t > 0);
            let end = total == Some(done);
            if end || last.get().is_none_or(|t| t.elapsed() >= PROGRESS_EVERY) {
                last.set(Some(std::time::Instant::now()));
                progress(Progress {
                    stage: "download",
                    done: Some(done),
                    total,
                });
            }
        })?;
        progress(Progress::stage("verify"));
        verify(&release, &bytes)?;
        let npm = match src.origin {
            Origin::Npm { .. } => Some(
                (self.find)("npm")
                    .ok_or_else(|| AgentError::new(ErrorCode::NotFound, "npm is missing"))?,
            ),
            Origin::GitHub { .. } | Origin::Binary { .. } => None,
        };
        fs::create_dir_all(&self.dir).map_err(io)?;
        let target = self.agent_dir(id);
        let fresh = self.dir.join(format!("{id}.new"));
        let old = self.dir.join(format!("{id}.old"));
        let _ = fs::remove_dir_all(&fresh);
        let _ = fs::remove_dir_all(&old);
        fs::create_dir_all(&fresh).map_err(io)?;
        let done = (|| {
            progress(Progress::stage("unpack"));
            unpack(&bytes, &fresh)?;
            if !fresh.join(&release.entry).is_file() {
                return Err(invalid(format!("archive has no {}", release.entry)));
            }
            if src.native() {
                use std::os::unix::fs::PermissionsExt;
                fs::set_permissions(
                    fresh.join(&release.entry),
                    fs::Permissions::from_mode(0o755),
                )
                .map_err(io)?;
            }
            if let (Some(npm), Some(node)) = (&npm, &node) {
                let pkg = fresh.join("package");
                (self.npm_install)(npm, node, &pkg, &|done| {
                    progress(Progress {
                        stage: "deps",
                        done: Some(done),
                        total: None,
                    })
                })?;
            }
            let meta = Installed {
                tag: release.tag.clone(),
                version: release.version.clone(),
                sha256: release.sha256.clone(),
                integrity: release.integrity.clone(),
                entry: release.entry.clone(),
                installed_at: now_ms(),
            };
            let text = serde_json::to_string_pretty(&meta).expect("installed serialize");
            write_atomic(&fresh.join("installed.json"), text.as_bytes()).map_err(io)
        })();
        if let Err(e) = done {
            let _ = fs::remove_dir_all(&fresh);
            return Err(e);
        }
        if target.exists() {
            fs::rename(&target, &old).map_err(io)?;
        }
        if let Err(e) = fs::rename(&fresh, &target) {
            // Вернуть прежнюю версию.
            let _ = fs::rename(&old, &target);
            return Err(io(e));
        }
        let _ = fs::remove_dir_all(&old);
        log::info!("acp catalog: installed {id} {}", release.tag);
        src.command(node.as_deref(), target.join(&release.entry))
            .ok_or_else(|| AgentError::new(ErrorCode::NotFound, "node is missing"))
    }

    /// Удалить папку агента.
    pub fn uninstall(&self, id: &str) -> Result<()> {
        source(id)?;
        let _one = self
            .installing
            .try_lock()
            .map_err(|_| invalid("an installation is in progress"))?;
        let dir = self.agent_dir(id);
        if dir.exists() {
            fs::remove_dir_all(&dir).map_err(io)?;
        }
        log::info!("acp catalog: removed {id}");
        Ok(())
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use serde_json::json;

    /// Архив `.tar.gz` из пар (путь, содержимое); `link`: символическая ссылка.
    pub fn targz(files: &[(&str, &str)], link: Option<(&str, &str)>) -> Vec<u8> {
        let mut b = tar::Builder::new(flate2::write::GzEncoder::new(
            Vec::new(),
            flate2::Compression::fast(),
        ));
        for (path, text) in files {
            let mut h = tar::Header::new_gnu();
            h.set_size(text.len() as u64);
            h.set_mode(0o755);
            h.set_entry_type(tar::EntryType::Regular);
            // Путь пишется как есть (в том числе `../`): проверка распаковки.
            h.as_gnu_mut().unwrap().name[..path.len()].copy_from_slice(path.as_bytes());
            h.set_cksum();
            b.append(&h, text.as_bytes()).unwrap();
        }
        if let Some((path, target)) = link {
            let mut h = tar::Header::new_gnu();
            h.set_entry_type(tar::EntryType::Symlink);
            h.set_size(0);
            b.append_link(&mut h, path, target).unwrap();
        }
        b.into_inner().unwrap().finish().unwrap()
    }

    pub fn release_json(tag: &str, archive: &[u8]) -> (Value, Value) {
        let name = format!("pi-acp-{tag}.tar.gz");
        let release = json!({
            "tag_name": tag,
            "published_at": "2026-12-03T11:46:12Z",
            "assets": [
                {"name": name, "size": archive.len(), "browser_download_url": format!("https://example.com/{name}")},
                {"name": "pi-acp.json", "size": 1, "browser_download_url": format!("https://example.com/{tag}/pi-acp.json")}
            ]
        });
        let manifest = json!({
            "name": "pi-acp", "version": "0.1.0", "tag": tag, "archive": name,
            "sha256": sync_proto::content_hash(archive), "entry": "pi-acp/index.js",
            "node": ">=22.19.0", "testedWithPi": "1.7.0", "upstream": {"commit": "48bd03f"}
        });
        (release, manifest)
    }

    #[test]
    fn release_is_checked() {
        let (release, manifest) = release_json("nakama-a-b", b"x");
        let r = parse_release(&release, &manifest).unwrap();
        assert_eq!(r.entry, "pi-acp/index.js");
        assert_eq!(r.size, 1);
        assert_eq!(r.upstream_commit.as_deref(), Some("48bd03f"));
        for (key, value) in [
            ("tag", json!("other")),
            ("sha256", json!("abc")),
            ("entry", json!("../index.js")),
            ("entry", json!("/abs/index.js")),
            ("archive", json!("missing.tar.gz")),
        ] {
            let mut m = manifest.clone();
            m[key] = value;
            assert!(parse_release(&release, &m).is_err(), "{key}");
        }
    }

    pub fn npm_meta(version: &str, archive: &[u8]) -> Value {
        let integrity = format!(
            "sha512-{}",
            base64::engine::general_purpose::STANDARD.encode(Sha512::digest(archive))
        );
        json!({
            "name": "@agentclientprotocol/claude-agent-acp", "version": version,
            "bin": {"claude-agent-acp": "dist/index.js"}, "engines": {"node": ">=22"},
            "dist": {"integrity": integrity, "tarball": format!("{NPM_REGISTRY}@agentclientprotocol/claude-agent-acp/-/claude-agent-acp-{version}.tgz")}
        })
    }

    #[test]
    fn npm_package_is_checked() {
        let meta = npm_meta("0.114.0", b"x");
        let r = parse_npm(&meta).unwrap();
        assert_eq!(r.tag, "0.114.0");
        assert_eq!(r.entry, "package/dist/index.js");
        assert_eq!(r.node.as_deref(), Some(">=22"));
        assert!(r.sha256.is_empty() && r.size == 0);
        verify(&r, b"x").unwrap();
        assert!(verify(&r, b"y").is_err(), "другая сумма");
        for (pointer, value) in [
            ("/dist/tarball", json!("https://example.com/a.tgz")),
            ("/dist/integrity", json!("sha1-abc")),
            ("/bin", json!("../evil.js")),
            ("/bin", json!(null)),
        ] {
            let mut m = meta.clone();
            *m.pointer_mut(pointer).unwrap() = value;
            assert!(parse_npm(&m).is_err(), "{pointer}");
        }
        let mut m = meta.clone();
        m["bin"] = json!("./cli.js");
        assert_eq!(parse_npm(&m).unwrap().entry, "package/cli.js");
    }

    /// Релиз готовой сборки как у GitHub: ассеты под две архитектуры с `digest`.
    pub fn binary_release_json(tag: &str, archive: &[u8]) -> Value {
        let version = tag.trim_start_matches('v');
        let asset = |arch: &str| {
            let name = format!("vtcode-{version}-{arch}-unknown-linux-gnu.tar.gz");
            json!({
                "name": name, "size": archive.len(),
                "digest": format!("sha256:{}", sync_proto::content_hash(archive)),
                "browser_download_url": format!("https://example.com/{tag}/{name}")
            })
        };
        json!({
            "tag_name": tag,
            "published_at": "2026-12-07T05:03:00Z",
            "assets": [asset("x86_64"), asset("aarch64"), {"name": "vtcode.sha256", "size": 1}]
        })
    }

    #[test]
    fn binary_release_is_checked() {
        let tpl = "vtcode-{version}-{arch}-unknown-linux-gnu.tar.gz";
        let release = binary_release_json("0.188.5", b"x");
        let r = parse_binary(&release, tpl, "vtcode", "aarch64").unwrap();
        assert_eq!(r.version, "0.188.5");
        assert_eq!(
            r.archive_name,
            "vtcode-0.188.5-aarch64-unknown-linux-gnu.tar.gz"
        );
        assert_eq!(r.entry, "vtcode");
        assert_eq!(r.sha256, sync_proto::content_hash(b"x"));
        assert!(r.node.is_none() && r.integrity.is_none());
        verify(&r, b"x").unwrap();
        assert!(verify(&r, b"y").is_err(), "другое содержимое");
        // Тег с `v`: в имени архива версия без него.
        let goose = json!({"tag_name": "v1.62.0", "assets": [
            {"name": "goose-acp-x86_64-unknown-linux-gnu.tar.gz", "size": 1,
             "digest": format!("sha256:{}", sync_proto::content_hash(b"x")),
             "browser_download_url": "https://example.com/g.tar.gz"}]});
        let g = parse_binary(
            &goose,
            "goose-acp-{arch}-unknown-linux-gnu.tar.gz",
            "goose-acp",
            "x86_64",
        )
        .unwrap();
        assert_eq!((g.tag.as_str(), g.version.as_str()), ("v1.62.0", "1.62.0"));
        // Нет сборки под архитектуру, нет суммы, плохая сумма, программа вне папки.
        assert!(parse_binary(&release, tpl, "vtcode", "riscv64").is_err());
        for digest in [json!(null), json!("sha1:abc"), json!("sha256:xyz")] {
            let mut r = release.clone();
            r["assets"][0]["digest"] = digest;
            assert!(parse_binary(&r, tpl, "vtcode", "x86_64").is_err());
        }
        assert!(parse_binary(&release, tpl, "../vtcode", "x86_64").is_err());
    }

    #[test]
    fn unpack_accepts_dot_slash_paths() {
        let tmp = tempfile::tempdir().unwrap();
        let mut b = tar::Builder::new(flate2::write::GzEncoder::new(
            Vec::new(),
            flate2::Compression::fast(),
        ));
        let mut dir = tar::Header::new_gnu();
        dir.set_entry_type(tar::EntryType::Directory);
        dir.set_size(0);
        dir.set_mode(0o755);
        b.append_data(&mut dir, "./", &[][..]).unwrap();
        let mut file = tar::Header::new_gnu();
        file.set_size(3);
        file.set_mode(0o755);
        b.append_data(&mut file, "./vtcode", &b"bin"[..]).unwrap();
        let archive = b.into_inner().unwrap().finish().unwrap();
        unpack(&archive, tmp.path()).unwrap();
        assert_eq!(fs::read(tmp.path().join("vtcode")).unwrap(), b"bin");
    }

    #[test]
    fn node_version_requirement() {
        assert!(version_fits("22.19.0", Some(">=22.19.0")));
        assert!(version_fits("26.8.1", Some(">=22.19.0")));
        assert!(!version_fits("20.11.0", Some(">=22.19.0")));
        assert!(!version_fits("garbage", Some(">=22.19.0")));
        assert!(version_fits("20.0.0", None));
    }

    #[test]
    fn unpack_refuses_escapes_and_links() {
        let tmp = tempfile::tempdir().unwrap();
        let ok = targz(&[("pi-acp/index.js", "js")], None);
        unpack(&ok, tmp.path()).unwrap();
        assert_eq!(
            fs::read_to_string(tmp.path().join("pi-acp/index.js")).unwrap(),
            "js"
        );

        let out = tempfile::tempdir().unwrap();
        let dest = out.path().join("d");
        fs::create_dir(&dest).unwrap();
        assert!(unpack(&targz(&[("../evil", "x")], None), &dest).is_err());
        assert!(!out.path().join("evil").exists());
        assert!(unpack(&targz(&[], Some(("link", "/etc/passwd"))), &dest).is_err());
        assert!(!dest.join("link").exists());
    }
}
