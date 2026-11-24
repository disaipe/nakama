//! Удалённые репозитории: список (адрес без секретов), добавить, переименовать,
//! сменить адрес, удалить.
//!
//! Пароли и токены в адресах `https://user:pass@host` наружу не отдаются: плагин видит
//! `https://***@host` и флаг `secret`. Транспорты, запускающие команды (`ext::`, `fd::`),
//! не принимаются.

use std::path::Path;

use serde::Serialize;
use tauri::{AppHandle, Manager};

use super::{ErrorCode, GitError, GitState, Result, blocking, check_name, run};

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Remote {
    name: String,
    /// Адрес (fetch) без пароля и токена.
    url: String,
    /// Отдельный адрес для push, если задан.
    push_url: Option<String>,
    /// В адресе были учётные данные — они скрыты.
    secret: bool,
}

/// `https://user:token@host/x` → (`https://***@host/x`, true). У ssh имя пользователя — не секрет.
pub(super) fn mask_url(url: &str) -> (String, bool) {
    let Some((scheme, rest)) = url.split_once("://") else {
        return (url.to_string(), false);
    };
    let http = scheme.eq_ignore_ascii_case("http") || scheme.eq_ignore_ascii_case("https");
    let host_end = rest.find('/').unwrap_or(rest.len());
    let Some(at) = rest[..host_end].rfind('@') else {
        return (url.to_string(), false);
    };
    let user = &rest[..at];
    let after = &rest[at + 1..];
    if http {
        (format!("{scheme}://***@{after}"), true)
    } else if let Some((name, _)) = user.split_once(':') {
        (format!("{scheme}://{name}:***@{after}"), true)
    } else {
        (url.to_string(), false)
    }
}

/// Имя удалённого: правила git для `refs/remotes/<имя>`.
fn check_remote_name(path: &Path, name: &str) -> Result<()> {
    check_name(name)?;
    run(path, &["check-ref-format", &format!("refs/remotes/{name}")])
        .map_err(|_| GitError::new(ErrorCode::Invalid, format!("invalid remote name: {name:?}")))?;
    Ok(())
}

/// Адрес: не опция, без управляющих символов, без транспортов, запускающих команды.
fn check_url(url: &str) -> Result<()> {
    let lower = url.to_ascii_lowercase();
    let bad = url.trim().is_empty()
        || url.len() > 4096
        || url.starts_with('-')
        || url.chars().any(char::is_control)
        || lower.starts_with("ext::")
        || lower.starts_with("fd::");
    if bad {
        Err(GitError::new(
            ErrorCode::Invalid,
            "invalid remote url".to_string(),
        ))
    } else {
        Ok(())
    }
}

fn get_url(path: &Path, name: &str, push: bool) -> Result<String> {
    let mut args = vec!["remote", "get-url"];
    if push {
        args.push("--push");
    }
    args.extend(["--", name]);
    Ok(String::from_utf8_lossy(&run(path, &args)?)
        .trim()
        .to_string())
}

pub(super) fn list(path: &Path) -> Result<Vec<Remote>> {
    let names = super::remote_names(path)?;
    names
        .into_iter()
        .map(|name| {
            let fetch = get_url(path, &name, false)?;
            let push = get_url(path, &name, true)?;
            let (url, s1) = mask_url(&fetch);
            let (push_masked, s2) = mask_url(&push);
            Ok(Remote {
                push_url: (push != fetch).then_some(push_masked),
                url,
                secret: s1 || s2,
                name,
            })
        })
        .collect()
}

pub(super) fn add(path: &Path, name: &str, url: &str) -> Result<()> {
    check_remote_name(path, name)?;
    check_url(url)?;
    run(path, &["remote", "add", "--", name, url])?;
    Ok(())
}

pub(super) fn rename(path: &Path, from: &str, to: &str) -> Result<()> {
    check_name(from)?;
    check_remote_name(path, to)?;
    run(path, &["remote", "rename", "--", from, to])?;
    Ok(())
}

pub(super) fn set_url(path: &Path, name: &str, url: &str) -> Result<()> {
    check_name(name)?;
    check_url(url)?;
    run(path, &["remote", "set-url", "--", name, url])?;
    Ok(())
}

pub(super) fn remove(path: &Path, name: &str) -> Result<()> {
    check_name(name)?;
    run(path, &["remote", "remove", "--", name])?;
    Ok(())
}

// ---------- команды ----------

macro_rules! local {
    ($app:ident, $plugin:ident, $path:ident, $body:expr) => {
        blocking(move || {
            $app.state::<GitState>().authorize(&$plugin, &$path)?;
            $body(Path::new(&$path))
        })
        .await
    };
}

#[tauri::command]
pub async fn git_remote_list(app: AppHandle, plugin: String, path: String) -> Result<Vec<Remote>> {
    local!(app, plugin, path, list)
}

#[tauri::command]
pub async fn git_remote_add(
    app: AppHandle,
    plugin: String,
    path: String,
    name: String,
    url: String,
) -> Result<()> {
    local!(app, plugin, path, |p| add(p, &name, &url))
}

#[tauri::command]
pub async fn git_remote_rename(
    app: AppHandle,
    plugin: String,
    path: String,
    from: String,
    to: String,
) -> Result<()> {
    local!(app, plugin, path, |p| rename(p, &from, &to))
}

#[tauri::command]
pub async fn git_remote_set_url(
    app: AppHandle,
    plugin: String,
    path: String,
    name: String,
    url: String,
) -> Result<()> {
    local!(app, plugin, path, |p| set_url(p, &name, &url))
}

#[tauri::command]
pub async fn git_remote_remove(
    app: AppHandle,
    plugin: String,
    path: String,
    name: String,
) -> Result<()> {
    local!(app, plugin, path, |p| remove(p, &name))
}

#[cfg(test)]
mod tests {
    use super::super::tests::{git, repo_with_commit, tmp};
    use super::*;

    #[test]
    fn masks_credentials() {
        assert_eq!(
            mask_url("https://user:tok@github.com/a/b.git"),
            ("https://***@github.com/a/b.git".into(), true)
        );
        assert_eq!(
            mask_url("https://ghp_token@github.com/a"),
            ("https://***@github.com/a".into(), true)
        );
        assert_eq!(
            mask_url("https://github.com/a@b"),
            ("https://github.com/a@b".into(), false)
        );
        assert_eq!(
            mask_url("ssh://git@host:22/x"),
            ("ssh://git@host:22/x".into(), false)
        );
        assert_eq!(
            mask_url("ssh://me:pw@host/x"),
            ("ssh://me:***@host/x".into(), true)
        );
        assert_eq!(
            mask_url("git@github.com:a/b.git"),
            ("git@github.com:a/b.git".into(), false)
        );
        assert_eq!(mask_url("/srv/repo.git"), ("/srv/repo.git".into(), false));
    }

    #[test]
    fn add_rename_set_url_remove() {
        let (_d, dir) = tmp();
        repo_with_commit(&dir);
        add(&dir, "origin", "https://u:secret@example.com/r.git").unwrap();
        add(&dir, "fork", "git@example.com:me/r.git").unwrap();
        let l = list(&dir).unwrap();
        assert_eq!(l[0].name, "fork");
        assert_eq!(
            l[1],
            Remote {
                name: "origin".into(),
                url: "https://***@example.com/r.git".into(),
                push_url: None,
                secret: true
            }
        );
        assert_eq!(
            add(&dir, "origin", "x").unwrap_err().code,
            ErrorCode::Exists
        );
        for (name, url) in [
            ("-x", "u"),
            ("a b", "u"),
            ("ok", "ext::sh -c id"),
            ("ok", "--upload-pack=x"),
            ("ok", "a\nb"),
            ("ok", " "),
        ] {
            assert_eq!(
                add(&dir, name, url).unwrap_err().code,
                ErrorCode::Invalid,
                "{name} {url}"
            );
        }
        rename(&dir, "fork", "mine").unwrap();
        set_url(&dir, "mine", "/srv/other.git").unwrap();
        assert_eq!(git(&dir, &["remote", "get-url", "mine"]), "/srv/other.git");
        git(
            &dir,
            &["remote", "set-url", "--push", "mine", "/srv/push.git"],
        );
        let mine = list(&dir)
            .unwrap()
            .into_iter()
            .find(|r| r.name == "mine")
            .unwrap();
        assert_eq!(mine.push_url.as_deref(), Some("/srv/push.git"));
        remove(&dir, "mine").unwrap();
        assert_eq!(git(&dir, &["remote"]), "origin");
        assert!(remove(&dir, "nope").is_err());
    }
}
