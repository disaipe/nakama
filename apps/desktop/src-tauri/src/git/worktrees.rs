//! Worktree: создать (для ветки, новой ветки, удалённой ветки или коммита), удалить,
//! заблокировать и разблокировать, перенести, убрать записи отсутствующих.
//!
//! Куда класть новый каталог, плагин не решает сам: каталог — это имя в «базе», а база —
//! либо каталог по умолчанию рядом с репозиторием (`<родитель>/<репозиторий>.worktrees`),
//! либо выбранный пользователем в системном диалоге (`git_pick_worktree_base`).

use std::path::{Component, Path, PathBuf};

use serde::Deserialize;
use tauri::{AppHandle, Manager};
use tauri_plugin_dialog::DialogExt;

use super::{
    ErrorCode, GitError, GitState, Result, blocking, canonical, check_name, check_oid, run,
    sync_watches, worktrees,
};

/// Каталог по умолчанию для worktree репозитория `main`: `<родитель>/<имя>.worktrees`.
pub(super) fn default_base(main: &Path) -> Result<PathBuf> {
    let (Some(parent), Some(name)) = (main.parent(), main.file_name()) else {
        return Err(GitError::new(
            ErrorCode::Invalid,
            format!("no parent directory: {}", main.display()),
        ));
    };
    let mut dir = name.to_os_string();
    dir.push(".worktrees");
    Ok(parent.join(dir))
}

/// Имя каталога worktree: одна составляющая пути, без `..`, разделителей и NUL.
fn check_dir_name(name: &str) -> Result<()> {
    let invalid = || GitError::new(ErrorCode::Invalid, format!("invalid folder name: {name:?}"));
    if name.is_empty()
        || name.len() > 255
        || name.trim() != name
        || name.contains(['/', '\\', '\0'])
    {
        return Err(invalid());
    }
    let mut parts = Path::new(name).components();
    match (parts.next(), parts.next()) {
        (Some(Component::Normal(_)), None) => Ok(()),
        _ => Err(invalid()),
    }
}

#[derive(Deserialize, Debug, Default, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Location {
    /// База: каталог, выбранный в `git_pick_worktree_base`; нет — каталог по умолчанию.
    base: Option<String>,
    /// Имя каталога в базе.
    name: String,
}

/// Полный путь нового каталога; база — по умолчанию или выбранная пользователем.
pub(super) fn target(main: &Path, picked: &[PathBuf], loc: &Location) -> Result<PathBuf> {
    check_dir_name(&loc.name)?;
    let base = match &loc.base {
        None => default_base(main)?,
        Some(base) => {
            let real = canonical(Path::new(base))?;
            let default = default_base(main)?;
            if real != default && !picked.contains(&real) {
                return Err(GitError::new(
                    ErrorCode::Denied,
                    format!("folder was not picked by the user: {base}"),
                ));
            }
            real
        }
    };
    Ok(base.join(&loc.name))
}

#[derive(Deserialize, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct AddWorktree {
    location: Location,
    /// Существующая локальная ветка.
    branch: Option<String>,
    /// Новая ветка: от `from` или от удалённой ветки `remote` (тогда она её отслеживает).
    new_branch: Option<String>,
    /// Коммит: с `new_branch` — начало новой ветки, без — detached HEAD.
    from: Option<String>,
    /// Удалённая ветка `origin/x`.
    remote: Option<String>,
}

fn ref_exists(path: &Path, full: &str) -> bool {
    run(path, &["rev-parse", "--verify", "--quiet", full]).is_ok()
}

fn require_ref(path: &Path, full: &str) -> Result<()> {
    if ref_exists(path, full) {
        Ok(())
    } else {
        Err(GitError::new(
            ErrorCode::Invalid,
            format!("no such ref: {full}"),
        ))
    }
}

/// argv для `git worktree add`; опции — до `--`, путь и ревизия — после.
pub(super) fn add_args(repo: &Path, dir: &Path, o: &AddWorktree) -> Result<Vec<String>> {
    let mut args: Vec<String> = vec!["worktree".into(), "add".into(), "--quiet".into()];
    let rev = match (&o.branch, &o.new_branch, &o.from, &o.remote) {
        (Some(branch), None, None, None) => {
            check_name(branch)?;
            require_ref(repo, &format!("refs/heads/{branch}"))?;
            // Короткое имя: полное (`refs/heads/x`) git понял бы как коммит и сделал бы detached HEAD.
            branch.clone()
        }
        (None, Some(new), Some(from), None) => {
            super::branches::check_branch_name(repo, new)?;
            check_oid(from)?;
            args.extend(["--no-track".into(), "-b".into(), new.clone()]);
            from.clone()
        }
        (None, Some(new), None, Some(remote)) => {
            super::branches::check_branch_name(repo, new)?;
            check_name(remote)?;
            require_ref(repo, &format!("refs/remotes/{remote}"))?;
            args.extend(["--track".into(), "-b".into(), new.clone()]);
            format!("refs/remotes/{remote}")
        }
        (None, None, Some(from), None) => {
            check_oid(from)?;
            args.push("--detach".into());
            from.clone()
        }
        _ => {
            return Err(GitError::new(
                ErrorCode::Invalid,
                "worktree add: branch | newBranch + (from | remote) | from",
            ));
        }
    };
    if let Some(new) = &o.new_branch
        && ref_exists(repo, &format!("refs/heads/{new}"))
    {
        return Err(GitError::new(
            ErrorCode::Exists,
            format!("a branch named '{new}' already exists"),
        ));
    }
    args.push("--".into());
    args.push(dir.display().to_string());
    args.push(rev);
    Ok(args)
}

fn exec(repo: &Path, args: &[String]) -> Result<()> {
    let argv: Vec<&str> = args.iter().map(String::as_str).collect();
    run(repo, &argv)?;
    Ok(())
}

pub(super) fn add(repo: &Path, picked: &[PathBuf], o: &AddWorktree) -> Result<String> {
    let dir = target(repo, picked, &o.location)?;
    exec(repo, &add_args(repo, &dir, o)?)?;
    Ok(canonical(&dir)?.display().to_string())
}

/// Связанный worktree репозитория `repo` (основной менять так нельзя).
fn linked(repo: &Path, path: &Path) -> Result<PathBuf> {
    let real = canonical(path)?;
    let list = worktrees(repo)?;
    match list.iter().position(|w| w.path == real) {
        Some(0) => Err(GitError::new(
            ErrorCode::Invalid,
            "the main working tree cannot be removed or moved",
        )),
        Some(_) => Ok(real),
        None => Err(GitError::new(
            ErrorCode::Invalid,
            format!("not a worktree of this repository: {}", path.display()),
        )),
    }
}

/// Удалить worktree (каталог и запись). Изменения — `dirty`, пока не `force`;
/// заблокированный — `locked` (сначала разблокировать).
pub(super) fn remove(repo: &Path, path: &Path, force: bool) -> Result<()> {
    let wt = linked(repo, path)?;
    let mut args: Vec<String> = vec!["worktree".into(), "remove".into()];
    if force {
        args.push("--force".into());
    }
    args.extend(["--".into(), wt.display().to_string()]);
    exec(repo, &args)
}

pub(super) fn lock(repo: &Path, path: &Path, reason: Option<&str>) -> Result<()> {
    let wt = linked(repo, path)?;
    let mut args: Vec<String> = vec!["worktree".into(), "lock".into()];
    if let Some(reason) = reason.map(str::trim).filter(|r| !r.is_empty()) {
        if reason.contains('\0') || reason.len() > 1000 {
            return Err(GitError::new(ErrorCode::Invalid, "invalid lock reason"));
        }
        args.extend(["--reason".into(), reason.to_string()]);
    }
    args.extend(["--".into(), wt.display().to_string()]);
    exec(repo, &args)
}

pub(super) fn unlock(repo: &Path, path: &Path) -> Result<()> {
    let wt = linked(repo, path)?;
    exec(
        repo,
        &[
            "worktree".into(),
            "unlock".into(),
            "--".into(),
            wt.display().to_string(),
        ],
    )
}

/// Перенести (или переименовать) каталог worktree; возвращает новый путь.
pub(super) fn move_to(
    repo: &Path,
    picked: &[PathBuf],
    path: &Path,
    loc: &Location,
) -> Result<String> {
    let wt = linked(repo, path)?;
    // Переименовать на месте можно и вне выбранных баз: каталог уже там.
    let mut allowed = picked.to_vec();
    allowed.extend(wt.parent().map(Path::to_path_buf));
    let dir = target(repo, &allowed, loc)?;
    if let Some(parent) = dir.parent() {
        // `worktree move` промежуточные каталоги не создаёт (в отличие от `add`).
        std::fs::create_dir_all(parent)
            .map_err(|e| GitError::new(ErrorCode::Io, format!("{}: {e}", parent.display())))?;
    }
    exec(
        repo,
        &[
            "worktree".into(),
            "move".into(),
            "--".into(),
            wt.display().to_string(),
            dir.display().to_string(),
        ],
    )?;
    Ok(canonical(&dir)?.display().to_string())
}

/// Убрать записи worktree, каталогов которых больше нет.
pub(super) fn prune(repo: &Path) -> Result<()> {
    exec(repo, &["worktree".into(), "prune".into()])
}

// ---------- команды ----------

/// Основной рабочий каталог репозитория, которому принадлежит `path`, и выбранные базы.
fn scope(app: &AppHandle, plugin: &str, path: &str) -> Result<(PathBuf, Vec<PathBuf>)> {
    let state = app.state::<GitState>();
    let repo = state.authorize(plugin, path)?;
    let picked = state.picked_bases.lock().unwrap().clone();
    Ok((repo, picked))
}

/// Каталог по умолчанию для новых worktree репозитория (может ещё не существовать).
#[tauri::command]
pub async fn git_worktree_base(app: AppHandle, plugin: String, repo: String) -> Result<String> {
    blocking(move || {
        let (main, _) = scope(&app, &plugin, &repo)?;
        Ok(default_base(&main)?.display().to_string())
    })
    .await
}

/// Системный диалог выбора каталога для новых worktree. `None` — диалог закрыт.
#[tauri::command]
pub async fn git_pick_worktree_base(
    app: AppHandle,
    plugin: String,
    repo: String,
    title: Option<String>,
) -> Result<Option<String>> {
    let (main, _) = scope(&app, &plugin, &repo)?;
    let mut dialog = app.dialog().file();
    if let Some(title) = title {
        dialog = dialog.set_title(title);
    }
    if let Some(parent) = main.parent() {
        dialog = dialog.set_directory(parent);
    }
    let Some(picked) = dialog.blocking_pick_folder() else {
        return Ok(None);
    };
    let picked = picked
        .into_path()
        .map_err(|e| GitError::new(ErrorCode::Io, format!("picked folder: {e}")))?;
    let real = canonical(&picked)?;
    let state = app.state::<GitState>();
    let mut bases = state.picked_bases.lock().unwrap();
    if !bases.contains(&real) {
        bases.push(real.clone());
    }
    Ok(Some(real.display().to_string()))
}

#[tauri::command]
pub async fn git_worktree_add(
    app: AppHandle,
    plugin: String,
    repo: String,
    options: AddWorktree,
) -> Result<String> {
    blocking(move || {
        let (main, picked) = scope(&app, &plugin, &repo)?;
        let path = add(&main, &picked, &options)?;
        sync_watches(&app);
        Ok(path)
    })
    .await
}

#[tauri::command]
pub async fn git_worktree_remove(
    app: AppHandle,
    plugin: String,
    path: String,
    force: bool,
) -> Result<()> {
    blocking(move || {
        let (main, _) = scope(&app, &plugin, &path)?;
        remove(&main, Path::new(&path), force)?;
        sync_watches(&app);
        Ok(())
    })
    .await
}

#[tauri::command]
pub async fn git_worktree_lock(
    app: AppHandle,
    plugin: String,
    path: String,
    reason: Option<String>,
) -> Result<()> {
    blocking(move || {
        let (main, _) = scope(&app, &plugin, &path)?;
        lock(&main, Path::new(&path), reason.as_deref())
    })
    .await
}

#[tauri::command]
pub async fn git_worktree_unlock(app: AppHandle, plugin: String, path: String) -> Result<()> {
    blocking(move || {
        let (main, _) = scope(&app, &plugin, &path)?;
        unlock(&main, Path::new(&path))
    })
    .await
}

#[tauri::command]
pub async fn git_worktree_move(
    app: AppHandle,
    plugin: String,
    path: String,
    location: Location,
) -> Result<String> {
    blocking(move || {
        let (main, picked) = scope(&app, &plugin, &path)?;
        let new = move_to(&main, &picked, Path::new(&path), &location)?;
        sync_watches(&app);
        Ok(new)
    })
    .await
}

#[tauri::command]
pub async fn git_worktree_prune(app: AppHandle, plugin: String, repo: String) -> Result<()> {
    blocking(move || {
        let (main, _) = scope(&app, &plugin, &repo)?;
        prune(&main)?;
        sync_watches(&app);
        Ok(())
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::super::tests::{git, repo_with_commit, tmp};
    use super::*;
    use std::fs;

    fn setup() -> (tempfile::TempDir, PathBuf) {
        let (d, root) = tmp();
        let dir = root.join("proj");
        fs::create_dir(&dir).unwrap();
        repo_with_commit(&dir);
        git(&dir, &["config", "user.name", "Test"]);
        git(&dir, &["config", "user.email", "test@example.com"]);
        (d, dir.canonicalize().unwrap())
    }

    fn loc(name: &str) -> Location {
        Location {
            base: None,
            name: name.into(),
        }
    }

    #[test]
    fn target_dir_rules() {
        let (_d, dir) = setup();
        let base = default_base(&dir).unwrap();
        assert_eq!(base, dir.parent().unwrap().join("proj.worktrees"));
        assert_eq!(
            target(&dir, &[], &loc("feature")).unwrap(),
            base.join("feature")
        );
        for bad in ["", "..", ".", "a/b", "../x", " x", "a\0b", "/abs"] {
            assert!(target(&dir, &[], &loc(bad)).is_err(), "{bad:?}");
        }
        // Чужая база — только выбранная пользователем.
        let other = dir.parent().unwrap().to_path_buf();
        let foreign = Location {
            base: Some(other.display().to_string()),
            name: "x".into(),
        };
        assert_eq!(
            target(&dir, &[], &foreign).unwrap_err().code,
            ErrorCode::Denied
        );
        assert_eq!(
            target(&dir, std::slice::from_ref(&other), &foreign).unwrap(),
            other.join("x")
        );
    }

    #[test]
    fn add_modes_and_errors() {
        let (_d, dir) = setup();
        let head = git(&dir, &["rev-parse", "HEAD"]);
        git(&dir, &["branch", "topic"]);
        let add_with = |o: AddWorktree| add(&dir, &[], &o);
        // Существующая ветка.
        let p = add_with(AddWorktree {
            location: loc("topic"),
            branch: Some("topic".into()),
            ..Default::default()
        })
        .unwrap();
        assert!(p.ends_with("proj.worktrees/topic"), "{p}");
        assert_eq!(git(Path::new(&p), &["branch", "--show-current"]), "topic");
        // Ветка уже выбрана в другом каталоге.
        let e = add_with(AddWorktree {
            location: loc("again"),
            branch: Some("main".into()),
            ..Default::default()
        })
        .unwrap_err();
        assert_eq!(e.code, ErrorCode::CheckedOut, "{}", e.stderr);
        // Новая ветка от коммита; имя занято — exists, каталог занят — exists.
        let p = add_with(AddWorktree {
            location: loc("new"),
            new_branch: Some("feature/new".into()),
            from: Some(head.clone()),
            ..Default::default()
        })
        .unwrap();
        assert_eq!(
            git(Path::new(&p), &["branch", "--show-current"]),
            "feature/new"
        );
        let e = add_with(AddWorktree {
            location: loc("other"),
            new_branch: Some("feature/new".into()),
            from: Some(head.clone()),
            ..Default::default()
        })
        .unwrap_err();
        assert_eq!(e.code, ErrorCode::Exists);
        let e = add_with(AddWorktree {
            location: loc("new"),
            from: Some(head.clone()),
            ..Default::default()
        })
        .unwrap_err();
        assert_eq!(e.code, ErrorCode::Exists, "{}", e.stderr);
        // Detached.
        let p = add_with(AddWorktree {
            location: loc("detached"),
            from: Some(head.clone()),
            ..Default::default()
        })
        .unwrap();
        assert_eq!(git(Path::new(&p), &["branch", "--show-current"]), "");
        // Удалённая ветка → новая ветка, которая её отслеживает.
        git(&dir, &["remote", "add", "origin", "/nonexistent.git"]);
        git(&dir, &["update-ref", "refs/remotes/origin/remote-x", &head]);
        let p = add_with(AddWorktree {
            location: loc("remote-x"),
            new_branch: Some("remote-x".into()),
            remote: Some("origin/remote-x".into()),
            ..Default::default()
        })
        .unwrap();
        assert_eq!(
            git(Path::new(&p), &["rev-parse", "--abbrev-ref", "@{upstream}"]),
            "origin/remote-x"
        );
        // Неверные сочетания и опции вместо имён.
        for o in [
            AddWorktree {
                location: loc("x"),
                ..Default::default()
            },
            AddWorktree {
                location: loc("x"),
                branch: Some("--force".into()),
                ..Default::default()
            },
            AddWorktree {
                location: loc("x"),
                new_branch: Some("-f".into()),
                from: Some(head.clone()),
                ..Default::default()
            },
            AddWorktree {
                location: loc("x"),
                branch: Some("topic".into()),
                from: Some(head.clone()),
                ..Default::default()
            },
        ] {
            assert!(add_with(o).is_err());
        }
    }

    #[test]
    fn remove_lock_move_prune() {
        let (_d, dir) = setup();
        let head = git(&dir, &["rev-parse", "HEAD"]);
        let add_detached = |name: &str| {
            add(
                &dir,
                &[],
                &AddWorktree {
                    location: loc(name),
                    from: Some(head.clone()),
                    ..Default::default()
                },
            )
            .unwrap()
        };
        let a = PathBuf::from(add_detached("a"));
        // Основной не удалить и не перенести.
        assert_eq!(
            remove(&dir, &dir, true).unwrap_err().code,
            ErrorCode::Invalid
        );
        // Изменения — dirty, с force — удаляется.
        fs::write(a.join("new.txt"), "x").unwrap();
        assert_eq!(remove(&dir, &a, false).unwrap_err().code, ErrorCode::Dirty);
        // Заблокирован — locked (и для удаления, и для переноса).
        lock(&dir, &a, Some("usb disk")).unwrap();
        let list = super::super::list_worktrees(&dir).unwrap();
        assert_eq!(list[1].locked.as_deref(), Some("usb disk"));
        assert_eq!(remove(&dir, &a, true).unwrap_err().code, ErrorCode::Locked);
        assert_eq!(
            move_to(&dir, &[], &a, &loc("b")).unwrap_err().code,
            ErrorCode::Locked
        );
        unlock(&dir, &a).unwrap();
        // Перенос в другую базу, выбранную пользователем.
        let elsewhere = dir.parent().unwrap().join("elsewhere");
        fs::create_dir(&elsewhere).unwrap();
        let elsewhere = elsewhere.canonicalize().unwrap();
        let moved = move_to(
            &dir,
            std::slice::from_ref(&elsewhere),
            &a,
            &Location {
                base: Some(elsewhere.display().to_string()),
                name: "b".into(),
            },
        )
        .unwrap();
        assert_eq!(PathBuf::from(&moved), elsewhere.join("b"));
        assert!(!a.exists());
        // Переименование на месте — без выбора базы.
        let renamed = move_to(
            &dir,
            &[],
            Path::new(&moved),
            &Location {
                base: Some(elsewhere.display().to_string()),
                name: "c2".into(),
            },
        )
        .unwrap();
        assert_eq!(PathBuf::from(&renamed), elsewhere.join("c2"));
        let moved = renamed;
        remove(&dir, Path::new(&moved), true).unwrap();
        assert!(!Path::new(&moved).exists());
        // Каталог удалён вручную — запись убирает prune.
        let c = PathBuf::from(add_detached("c"));
        fs::remove_dir_all(&c).unwrap();
        assert_eq!(super::super::list_worktrees(&dir).unwrap().len(), 2);
        prune(&dir).unwrap();
        assert_eq!(super::super::list_worktrees(&dir).unwrap().len(), 1);
    }
}
