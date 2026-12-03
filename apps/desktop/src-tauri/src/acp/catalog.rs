//! Установка агентов из своего каталога (решение 12 плана `docs/plans/agent-chat.md`).
//!
//! Источник: встроенный список `SOURCES`, у каждого агента: репозиторий GitHub, релизы которого
//! собирает наш workflow (для pi: форк `disaipe/pi-acp`, `nakama/README.md` в нём). В релизе
//! `pi-acp.json` (версия, коммиты, архив, `sha256`, точка входа, нужный Node) и архив `.tar.gz`.
//! Последний релиз читается не чаще раза в `CHECK_EVERY` (или по кнопке) и кэшируется в
//! `<app_data>/agents/catalog.json`; без сети: последний известный.
//!
//! Установка: архив скачивает ядро, сверяет размер и `sha256` до распаковки, распаковывает
//! (только файлы и папки, без ссылок и выхода за папку) рядом и меняет папку агента
//! `<app_data>/agents/<id>/` целиком; хранится только текущая версия. Запуск: найденный `node`
//! и точка входа из архива; запись реестра с `source` одобряется вместе с диалогом установки.

use std::collections::BTreeMap;
use std::fs;
use std::io::Read;
use std::path::{Component, Path, PathBuf};
use std::process::Command;
use std::sync::Mutex;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::registry::{home, resolve};
use super::{AgentError, ErrorCode, Result};
use crate::files::write_atomic;

/// Агент каталога.
pub struct Source {
    pub id: &'static str,
    pub name: &'static str,
    pub description: &'static str,
    /// `owner/repo` на GitHub: релизы с описанием версии и архивом.
    pub repository: &'static str,
    /// Описание версии в релизе.
    pub manifest: &'static str,
    /// Программы, которые нужны агенту и ставятся отдельно (pi для pi-acp).
    pub requires: &'static [&'static str],
}

pub const SOURCES: &[Source] = &[Source {
    id: "pi",
    name: "pi",
    description: "pi coding agent through the ACP adapter pi-acp (nakama build)",
    repository: "disaipe/pi-acp",
    manifest: "pi-acp.json",
    requires: &["pi"],
}];

/// Обновления проверяются не чаще (кнопка «Проверить обновления»: сразу).
pub const CHECK_EVERY: Duration = Duration::from_secs(6 * 3600);
const MAX_MANIFEST: u64 = 64 << 10;
const MAX_API: u64 = 1 << 20;
const MAX_ARCHIVE: u64 = 64 << 20;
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
    pub size: u64,
    pub sha256: String,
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
    pub repository: String,
    pub latest: Option<Release>,
    /// Когда релизы проверены последний раз (мс от эпохи).
    pub checked_at: Option<u64>,
    /// Последняя проверка не удалась (показан последний известный релиз).
    pub error: Option<String>,
    pub installed: Option<Installed>,
    /// Папка агента и программа запуска (`node`).
    pub dir: String,
    pub program: Option<String>,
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

/// Скачивание по адресу (в тестах подменяется): тело ответа не больше `max` байт.
pub type Fetch = Box<dyn Fn(&str, u64) -> Result<Vec<u8>> + Send + Sync>;
/// Версия программы (`node --version`), подменяется в тестах.
pub type VersionOf = Box<dyn Fn(&Path) -> Option<String> + Send + Sync>;
/// Поиск программы по имени (`PATH`, затем `~/.local/bin`), подменяется в тестах.
pub type Find = Box<dyn Fn(&str) -> Option<PathBuf> + Send + Sync>;

pub struct Catalog {
    dir: PathBuf,
    cache: Mutex<Cache>,
    fetch: Fetch,
    version_of: VersionOf,
    find: Find,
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
pub fn http_fetch(url: &str, max: u64) -> Result<Vec<u8>> {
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
    let mut body = Vec::new();
    resp.take(max + 1)
        .read_to_end(&mut body)
        .map_err(|e| io(format!("{url}: {e}")))?;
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
        entry: entry.to_string(),
        node: str_field(manifest, "node").map(str::to_string),
        tested_with: str_field(manifest, "testedWithPi").map(str::to_string),
        upstream_commit: manifest
            .pointer("/upstream/commit")
            .and_then(Value::as_str)
            .map(str::to_string),
    })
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
        let name = path.to_string_lossy().trim_end_matches('/').to_string();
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

    /// Последний релиз источника из GitHub.
    fn fetch_release(&self, src: &Source) -> Result<Release> {
        let api = format!(
            "https://api.github.com/repos/{}/releases/latest",
            src.repository
        );
        let release: Value = serde_json::from_slice(&(self.fetch)(&api, MAX_API)?).map_err(io)?;
        let manifest_url = release
            .get("assets")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .find(|a| str_field(a, "name") == Some(src.manifest))
            .and_then(|a| str_field(a, "browser_download_url"))
            .ok_or_else(|| invalid(format!("the release has no {}", src.manifest)))?
            .to_string();
        let manifest: Value =
            serde_json::from_slice(&(self.fetch)(&manifest_url, MAX_MANIFEST)?).map_err(io)?;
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

    /// Нужные программы: `node` (с версией из релиза) и `requires` источника.
    fn requirements(
        &self,
        src: &Source,
        node_need: Option<&str>,
    ) -> (Option<PathBuf>, Vec<Requirement>) {
        let node = (self.find)("node");
        let version = node.as_deref().and_then(|p| (self.version_of)(p));
        let mut out = vec![Requirement {
            name: "node".into(),
            found: node.as_ref().map(|p| p.display().to_string()),
            ok: version
                .as_deref()
                .is_some_and(|v| version_fits(v, node_need)),
            version,
            need: node_need.map(str::to_string),
        }];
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
                Entry {
                    id: src.id.into(),
                    name: src.name.into(),
                    description: src.description.into(),
                    repository: src.repository.into(),
                    checked_at: cache.checked_at.get(src.id).copied(),
                    error: cache.errors.get(src.id).cloned(),
                    dir: self.agent_dir(src.id).display().to_string(),
                    program: node.map(|p| p.display().to_string()),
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
    /// заменяется. Возвращает программу (`node`) и путь точки входа.
    pub fn install(&self, id: &str, tag: &str) -> Result<(PathBuf, PathBuf)> {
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
        let node = node.ok_or_else(|| AgentError::new(ErrorCode::NotFound, "node is missing"))?;
        if release.size > MAX_ARCHIVE {
            return Err(invalid("the archive is too large"));
        }
        let bytes = (self.fetch)(&release.archive_url, MAX_ARCHIVE)?;
        if bytes.len() as u64 != release.size {
            return Err(invalid(format!(
                "archive size {} instead of {}",
                bytes.len(),
                release.size
            )));
        }
        let sum = sync_proto::content_hash(&bytes);
        if sum != release.sha256 {
            return Err(invalid(format!(
                "archive sha256 {sum} instead of {}",
                release.sha256
            )));
        }
        fs::create_dir_all(&self.dir).map_err(io)?;
        let target = self.agent_dir(id);
        let fresh = self.dir.join(format!("{id}.new"));
        let old = self.dir.join(format!("{id}.old"));
        let _ = fs::remove_dir_all(&fresh);
        let _ = fs::remove_dir_all(&old);
        fs::create_dir_all(&fresh).map_err(io)?;
        let done = (|| {
            unpack(&bytes, &fresh)?;
            if !fresh.join(&release.entry).is_file() {
                return Err(invalid(format!("archive has no {}", release.entry)));
            }
            let meta = Installed {
                tag: release.tag.clone(),
                version: release.version.clone(),
                sha256: release.sha256.clone(),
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
        Ok((node, target.join(&release.entry)))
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
