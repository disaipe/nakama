//! Ветки и теги: создать, переключить, переименовать, удалить, отслеживать upstream;
//! теги — создать (лёгкий или с сообщением), удалить, отправить, удалить на сервере.
//!
//! Имена проверяет сам git (`check-ref-format`), и они идут после `--` или в составе
//! `refs/...`, поэтому не могут стать опцией.

use std::path::Path;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};

use super::{
    ErrorCode, Exec, GitError, GitState, NetResult, Result, blocking, check_name, check_oid,
    check_remote, ensure_git, exec, network, run,
};

/// Имя новой ветки — для других модулей (worktree).
pub(super) fn check_branch_name(path: &Path, name: &str) -> Result<()> {
    check_branch(path, name)
}

/// Имя новой ветки: правила git для `refs/heads/<имя>` (без подстановок `--branch`: `@` → HEAD).
fn check_branch(path: &Path, name: &str) -> Result<()> {
    check_name(name)?;
    let invalid = || GitError::new(ErrorCode::Invalid, format!("invalid branch name: {name:?}"));
    // `HEAD` и `@` git как ветки допускает, но в ревизиях они значат текущий коммит.
    if name == "HEAD" || name == "@" {
        return Err(invalid());
    }
    run(path, &["check-ref-format", &format!("refs/heads/{name}")]).map_err(|_| invalid())?;
    Ok(())
}

fn check_tag(path: &Path, name: &str) -> Result<()> {
    check_name(name)?;
    run(path, &["check-ref-format", &format!("refs/tags/{name}")])
        .map_err(|_| GitError::new(ErrorCode::Invalid, format!("invalid tag name: {name:?}")))?;
    Ok(())
}

/// Ссылка существует (`refs/heads/x`, `refs/remotes/origin/x`, `refs/tags/x`).
fn ref_exists(path: &Path, full: &str) -> bool {
    run(path, &["rev-parse", "--verify", "--quiet", full]).is_ok()
}

fn existing(path: &Path, full: &str) -> Result<()> {
    if ref_exists(path, full) {
        Ok(())
    } else {
        Err(GitError::new(
            ErrorCode::Invalid,
            format!("no such ref: {full}"),
        ))
    }
}

// ---------- ветки ----------

#[derive(Deserialize, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct CreateBranch {
    name: String,
    /// Коммит, от которого создать; по умолчанию — HEAD.
    from: Option<String>,
    /// Сразу переключиться на новую ветку.
    #[serde(default)]
    switch: bool,
}

pub(super) fn create_branch(path: &Path, o: &CreateBranch) -> Result<()> {
    check_branch(path, &o.name)?;
    if let Some(from) = &o.from {
        check_oid(from)?;
    }
    let from = o.from.as_deref().unwrap_or("HEAD");
    if o.switch {
        run(path, &["switch", "--no-track", "-c", &o.name, from])?;
    } else {
        run(path, &["branch", "--no-track", "--", &o.name, from])?;
    }
    Ok(())
}

#[derive(Deserialize, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct SwitchOptions {
    /// Локальная ветка.
    branch: Option<String>,
    /// Удалённая ветка (`origin/feature`): создаётся локальная `feature`, отслеживающая её.
    remote: Option<String>,
    /// Коммит без ветки (detached HEAD).
    detach: Option<String>,
    /// Изменения, мешающие переключению, — сначала в stash.
    #[serde(default)]
    stash: bool,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct SwitchResult {
    /// Изменения спрятаны в stash.
    stashed: bool,
}

pub(super) fn switch(path: &Path, o: &SwitchOptions) -> Result<SwitchResult> {
    let args: Vec<String> = match (&o.branch, &o.remote, &o.detach) {
        (Some(branch), None, None) => {
            check_name(branch)?;
            existing(path, &format!("refs/heads/{branch}"))?;
            vec!["switch".into(), "--no-guess".into(), branch.clone()]
        }
        (None, Some(remote), None) => {
            check_name(remote)?;
            existing(path, &format!("refs/remotes/{remote}"))?;
            vec!["switch".into(), "--track".into(), remote.clone()]
        }
        (None, None, Some(oid)) => {
            check_oid(oid)?;
            vec!["switch".into(), "--detach".into(), oid.clone()]
        }
        _ => {
            return Err(GitError::new(
                ErrorCode::Invalid,
                "switch: exactly one of branch, remote, detach",
            ));
        }
    };
    let mut stashed = false;
    if o.stash {
        let target = o
            .branch
            .as_deref()
            .or(o.remote.as_deref())
            .or(o.detach.as_deref())
            .unwrap_or("");
        let message = format!("nakama: before switching to {target}");
        let before = run(path, &["stash", "list"])?.len();
        // Без GIT_LITERAL_PATHSPECS: с ней новые файлы попали бы в stash, но остались на диске.
        super::run_stash(
            path,
            &[
                "stash",
                "push",
                "--include-untracked",
                "--message",
                &message,
            ],
        )?;
        stashed = run(path, &["stash", "list"])?.len() != before;
    }
    let argv: Vec<&str> = args.iter().map(String::as_str).collect();
    run(path, &argv)?;
    Ok(SwitchResult { stashed })
}

pub(super) fn rename_branch(path: &Path, from: &str, to: &str) -> Result<()> {
    check_name(from)?;
    existing(path, &format!("refs/heads/{from}"))?;
    check_branch(path, to)?;
    run(path, &["branch", "--move", "--", from, to])?;
    Ok(())
}

/// Удалить локальную ветку; не слитая — `not_merged`, пока не `force`.
pub(super) fn delete_branch(path: &Path, name: &str, force: bool) -> Result<()> {
    check_name(name)?;
    existing(path, &format!("refs/heads/{name}"))?;
    let flag = if force { "-D" } else { "-d" };
    run(path, &["branch", flag, "--", name])?;
    Ok(())
}

/// Отслеживать удалённую ветку (`origin/x`) или перестать (`None`).
pub(super) fn set_upstream(path: &Path, branch: &str, upstream: Option<&str>) -> Result<()> {
    check_name(branch)?;
    existing(path, &format!("refs/heads/{branch}"))?;
    match upstream {
        Some(up) => {
            check_name(up)?;
            existing(path, &format!("refs/remotes/{up}"))?;
            run(
                path,
                &["branch", &format!("--set-upstream-to={up}"), "--", branch],
            )?;
        }
        None => {
            run(path, &["branch", "--unset-upstream", "--", branch])?;
        }
    }
    Ok(())
}

// ---------- теги ----------

#[derive(Deserialize, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct CreateTag {
    name: String,
    oid: String,
    /// Есть — аннотированный тег с этим сообщением.
    message: Option<String>,
}

pub(super) fn create_tag(path: &Path, o: &CreateTag) -> Result<()> {
    check_tag(path, &o.name)?;
    check_oid(&o.oid)?;
    let rev = format!("{}^{{commit}}", o.oid);
    match o.message.as_deref().filter(|m| !m.trim().is_empty()) {
        Some(message) => {
            ensure_git()?;
            exec(
                Some(path),
                &[
                    "tag",
                    "--annotate",
                    "--file=-",
                    "--cleanup=strip",
                    "--",
                    &o.name,
                    &rev,
                ],
                Exec {
                    input: Some(message.as_bytes()),
                    ..Exec::default()
                },
            )?;
        }
        None => {
            run(path, &["tag", "--", &o.name, &rev])?;
        }
    }
    Ok(())
}

pub(super) fn delete_tag(path: &Path, name: &str) -> Result<()> {
    check_name(name)?;
    existing(path, &format!("refs/tags/{name}"))?;
    run(path, &["tag", "--delete", "--", name])?;
    Ok(())
}

// ---------- сеть ----------

#[derive(Deserialize, Debug, Clone, Copy, PartialEq)]
#[serde(rename_all = "snake_case")]
pub enum RemoteRefKind {
    Branch,
    Tag,
}

pub(super) fn delete_remote_args(
    path: &Path,
    remote: &str,
    kind: RemoteRefKind,
    name: &str,
) -> Result<Vec<String>> {
    check_remote(path, remote)?;
    check_name(name)?;
    let full = match kind {
        RemoteRefKind::Branch => format!("refs/heads/{name}"),
        RemoteRefKind::Tag => format!("refs/tags/{name}"),
    };
    Ok(vec![
        "push".into(),
        "--progress".into(),
        remote.into(),
        "--delete".into(),
        full,
    ])
}

/// Отправить один тег или (`None`) все теги.
pub(super) fn push_tags_args(path: &Path, remote: &str, tag: Option<&str>) -> Result<Vec<String>> {
    check_remote(path, remote)?;
    let mut args: Vec<String> = vec!["push".into(), "--progress".into(), remote.into()];
    match tag {
        Some(tag) => {
            check_name(tag)?;
            existing(path, &format!("refs/tags/{tag}"))?;
            args.push(format!("refs/tags/{tag}:refs/tags/{tag}"));
        }
        None => args.push("--tags".into()),
    }
    Ok(args)
}

// ---------- команды ----------

macro_rules! local {
    ($app:ident, $plugin:ident, $path:ident, $body:expr) => {
        blocking(move || {
            $app.state::<GitState>().authorize(&$plugin, &$path)?;
            let p = Path::new(&$path);
            $body(p)
        })
        .await
    };
}

#[tauri::command]
pub async fn git_create_branch(
    app: AppHandle,
    plugin: String,
    path: String,
    options: CreateBranch,
) -> Result<()> {
    local!(app, plugin, path, |p| create_branch(p, &options))
}

#[tauri::command]
pub async fn git_switch(
    app: AppHandle,
    plugin: String,
    path: String,
    options: SwitchOptions,
) -> Result<SwitchResult> {
    local!(app, plugin, path, |p| switch(p, &options))
}

#[tauri::command]
pub async fn git_rename_branch(
    app: AppHandle,
    plugin: String,
    path: String,
    from: String,
    to: String,
) -> Result<()> {
    local!(app, plugin, path, |p| rename_branch(p, &from, &to))
}

#[tauri::command]
pub async fn git_delete_branch(
    app: AppHandle,
    plugin: String,
    path: String,
    name: String,
    force: bool,
) -> Result<()> {
    local!(app, plugin, path, |p| delete_branch(p, &name, force))
}

#[tauri::command]
pub async fn git_set_upstream(
    app: AppHandle,
    plugin: String,
    path: String,
    branch: String,
    upstream: Option<String>,
) -> Result<()> {
    local!(app, plugin, path, |p| set_upstream(
        p,
        &branch,
        upstream.as_deref()
    ))
}

#[tauri::command]
pub async fn git_create_tag(
    app: AppHandle,
    plugin: String,
    path: String,
    options: CreateTag,
) -> Result<()> {
    local!(app, plugin, path, |p| create_tag(p, &options))
}

#[tauri::command]
pub async fn git_delete_tag(
    app: AppHandle,
    plugin: String,
    path: String,
    name: String,
) -> Result<()> {
    local!(app, plugin, path, |p| delete_tag(p, &name))
}

#[tauri::command]
pub async fn git_delete_remote_ref(
    app: AppHandle,
    plugin: String,
    path: String,
    op: String,
    remote: String,
    kind: RemoteRefKind,
    name: String,
) -> Result<NetResult> {
    blocking(move || {
        let repo = app.state::<GitState>().authorize(&plugin, &path)?;
        let p = Path::new(&path);
        let args = delete_remote_args(p, &remote, kind, &name)?;
        network(&app, &plugin, &op, p, repo, args)
    })
    .await
}

#[tauri::command]
pub async fn git_push_tags(
    app: AppHandle,
    plugin: String,
    path: String,
    op: String,
    remote: String,
    tag: Option<String>,
) -> Result<NetResult> {
    blocking(move || {
        let repo = app.state::<GitState>().authorize(&plugin, &path)?;
        let p = Path::new(&path);
        let args = push_tags_args(p, &remote, tag.as_deref())?;
        network(&app, &plugin, &op, p, repo, args)
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::super::tests::{git, repo_with_commit, tmp};
    use super::*;
    use std::fs;

    fn setup() -> (tempfile::TempDir, std::path::PathBuf) {
        let (d, dir) = tmp();
        repo_with_commit(&dir);
        git(&dir, &["config", "user.name", "Test"]);
        git(&dir, &["config", "user.email", "test@example.com"]);
        (d, dir)
    }

    #[test]
    fn branches_create_switch_rename_delete() {
        let (_d, dir) = setup();
        let first = git(&dir, &["rev-parse", "HEAD"]);
        create_branch(
            &dir,
            &CreateBranch {
                name: "feature/x".into(),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(git(&dir, &["branch", "--show-current"]), "main");
        // Неверные имена: опция, пробел, правила git.
        for bad in ["-f", "a b", "x..y", "@", "end.", "HEAD"] {
            assert!(
                create_branch(
                    &dir,
                    &CreateBranch {
                        name: bad.into(),
                        ..Default::default()
                    }
                )
                .is_err(),
                "{bad}"
            );
        }
        let e = create_branch(
            &dir,
            &CreateBranch {
                name: "main".into(),
                ..Default::default()
            },
        )
        .unwrap_err();
        assert_eq!(e.code, ErrorCode::Exists, "{}", e.stderr);

        switch(
            &dir,
            &SwitchOptions {
                branch: Some("feature/x".into()),
                ..Default::default()
            },
        )
        .unwrap();
        fs::write(dir.join("f.txt"), "f\n").unwrap();
        git(&dir, &["add", "f.txt"]);
        git(&dir, &["commit", "-q", "-m", "feature"]);
        rename_branch(&dir, "feature/x", "feature/y").unwrap();
        assert_eq!(git(&dir, &["branch", "--show-current"]), "feature/y");
        switch(
            &dir,
            &SwitchOptions {
                branch: Some("main".into()),
                ..Default::default()
            },
        )
        .unwrap();
        // Не слита в main — `not_merged`, принудительно — удаляется.
        let e = delete_branch(&dir, "feature/y", false).unwrap_err();
        assert_eq!(e.code, ErrorCode::NotMerged, "{}", e.stderr);
        delete_branch(&dir, "feature/y", true).unwrap();
        assert!(!ref_exists(&dir, "refs/heads/feature/y"));

        // От коммита и с переключением; detached HEAD.
        create_branch(
            &dir,
            &CreateBranch {
                name: "from-first".into(),
                from: Some(first.clone()),
                switch: true,
            },
        )
        .unwrap();
        assert_eq!(git(&dir, &["branch", "--show-current"]), "from-first");
        switch(
            &dir,
            &SwitchOptions {
                detach: Some(first),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(git(&dir, &["branch", "--show-current"]), "");
        assert!(switch(&dir, &SwitchOptions::default()).is_err());
        assert!(
            switch(
                &dir,
                &SwitchOptions {
                    branch: Some("nope".into()),
                    ..Default::default()
                }
            )
            .is_err()
        );
    }

    #[test]
    fn switch_with_changes_dirty_then_stash() {
        let (_d, dir) = setup();
        git(&dir, &["switch", "-q", "-c", "other"]);
        fs::write(dir.join("a.txt"), "other\n").unwrap();
        git(&dir, &["commit", "-q", "-am", "other"]);
        git(&dir, &["switch", "-q", "main"]);
        fs::write(dir.join("a.txt"), "local edit\n").unwrap();
        fs::write(dir.join("untracked.txt"), "new\n").unwrap();
        let e = switch(
            &dir,
            &SwitchOptions {
                branch: Some("other".into()),
                ..Default::default()
            },
        )
        .unwrap_err();
        assert_eq!(e.code, ErrorCode::Dirty, "{}", e.stderr);
        let r = switch(
            &dir,
            &SwitchOptions {
                branch: Some("other".into()),
                stash: true,
                ..Default::default()
            },
        )
        .unwrap();
        assert!(r.stashed);
        assert_eq!(git(&dir, &["branch", "--show-current"]), "other");
        assert!(git(&dir, &["stash", "list"]).contains("nakama: before switching to other"));
        // Новый файл ушёл в stash, а не остался на диске (ловушка GIT_LITERAL_PATHSPECS).
        assert!(!dir.join("untracked.txt").exists());
        // Нечего прятать — stashed = false.
        let r = switch(
            &dir,
            &SwitchOptions {
                branch: Some("main".into()),
                stash: true,
                ..Default::default()
            },
        )
        .unwrap();
        assert!(!r.stashed);
    }

    #[test]
    fn tags_and_upstream_with_remote() {
        let (_d, dir) = setup();
        let head = git(&dir, &["rev-parse", "HEAD"]);
        create_tag(
            &dir,
            &CreateTag {
                name: "v1".into(),
                oid: head.clone(),
                message: None,
            },
        )
        .unwrap();
        create_tag(
            &dir,
            &CreateTag {
                name: "v2".into(),
                oid: head.clone(),
                message: Some("Релиз\n\n--force".into()),
            },
        )
        .unwrap();
        assert_eq!(git(&dir, &["cat-file", "-t", "v1"]), "commit");
        assert_eq!(git(&dir, &["cat-file", "-t", "v2"]), "tag");
        assert_eq!(
            git(&dir, &["tag", "-l", "--format=%(contents)", "v2"]),
            "Релиз\n\n--force"
        );
        assert!(
            create_tag(
                &dir,
                &CreateTag {
                    name: "-x".into(),
                    oid: head.clone(),
                    message: None
                }
            )
            .is_err()
        );
        assert!(
            create_tag(
                &dir,
                &CreateTag {
                    name: "v3".into(),
                    oid: "--all".into(),
                    message: None
                }
            )
            .is_err()
        );
        delete_tag(&dir, "v1").unwrap();
        assert!(!ref_exists(&dir, "refs/tags/v1"));

        // Сервер: push тегов, upstream, удаление на сервере.
        let (_s, srv) = tmp();
        let server = srv.join("server.git");
        git(&dir, &["init", "-q", "--bare", server.to_str().unwrap()]);
        git(&dir, &["remote", "add", "origin", server.to_str().unwrap()]);
        let push = |args: Vec<String>| {
            let argv: Vec<&str> = args.iter().map(String::as_str).collect();
            run(&dir, &argv)
        };
        push(push_tags_args(&dir, "origin", Some("v2")).unwrap()).unwrap();
        assert!(git(&server, &["tag"]).contains("v2"));
        git(&dir, &["push", "-q", "origin", "main"]);
        git(&dir, &["fetch", "-q", "origin"]);
        set_upstream(&dir, "main", Some("origin/main")).unwrap();
        assert_eq!(
            git(&dir, &["rev-parse", "--abbrev-ref", "main@{upstream}"]),
            "origin/main"
        );
        set_upstream(&dir, "main", None).unwrap();
        assert!(set_upstream(&dir, "main", Some("origin/nope")).is_err());
        push(delete_remote_args(&dir, "origin", RemoteRefKind::Tag, "v2").unwrap()).unwrap();
        assert!(!git(&server, &["tag"]).contains("v2"));
        git(&dir, &["push", "-q", "origin", "main:gone"]);
        push(delete_remote_args(&dir, "origin", RemoteRefKind::Branch, "gone").unwrap()).unwrap();
        assert!(!git(&server, &["branch"]).contains("gone"));
        // Удалённая ветка → локальная, отслеживающая её.
        git(&dir, &["push", "-q", "origin", "main:topic"]);
        git(&dir, &["fetch", "-q", "origin"]);
        switch(
            &dir,
            &SwitchOptions {
                remote: Some("origin/topic".into()),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(
            git(&dir, &["rev-parse", "--abbrev-ref", "topic@{upstream}"]),
            "origin/topic"
        );
    }
}
