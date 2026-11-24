mod files;
mod git;
mod plugins;

use tauri::Manager;

/// Журнал: `<папка данных>/logs/nakama.log`, новый файл после 5 МБ, хранятся 5 последних.
/// Уровень — `info`; `NAKAMA_LOG=debug` (или `trace`, `warn`, `error`) меняет его.
fn log_plugin<R: tauri::Runtime>() -> tauri::plugin::TauriPlugin<R> {
    use tauri_plugin_log::{RotationStrategy, Target, TargetKind, TimezoneStrategy};
    let level = std::env::var("NAKAMA_LOG")
        .ok()
        .and_then(|v| v.parse::<log::LevelFilter>().ok())
        .unwrap_or(log::LevelFilter::Info);
    tauri_plugin_log::Builder::new()
        .clear_targets()
        .target(Target::new(TargetKind::LogDir {
            file_name: Some("nakama".into()),
        }))
        .target(Target::new(TargetKind::Stderr))
        .level(level)
        .max_file_size(5 * 1024 * 1024)
        .rotation_strategy(RotationStrategy::KeepSome(5))
        .timezone_strategy(TimezoneStrategy::UseLocal)
        .build()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        // Первым: остальное уже может писать в журнал.
        .plugin(log_plugin())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            // Без наблюдателя приложение работает, просто без автоперезагрузки плагинов.
            if let Err(e) = plugins::start_watcher(app.handle()) {
                log::warn!("plugins watcher disabled: {e}");
            }
            app.manage(files::FilesState::load(app.handle())?);
            // Без наблюдателя плагины не узнают о внешних изменениях файлов.
            if let Err(e) = files::start_watcher(app.handle()) {
                log::warn!("files watcher disabled: {e}");
            }
            app.manage(git::GitState::load(app.handle())?);
            app.manage(git::Ops::default());
            // Без наблюдателя плагины не узнают об изменениях в репозиториях.
            if let Err(e) = git::start_watcher(app.handle()) {
                log::warn!("git watcher disabled: {e}");
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            plugins::get_plugins_dir,
            plugins::list_plugins,
            plugins::read_plugin_file,
            plugins::read_plugin_readme,
            plugins::read_plugin_asset,
            files::files_roots,
            files::files_add_root,
            files::files_remove_root,
            files::files_tree,
            files::files_read_text,
            files::files_read_bytes,
            files::files_write_text,
            files::files_create_file,
            files::files_create_dir,
            files::files_rename,
            files::files_trash,
            files::files_reveal,
            git::git_version,
            git::git_repos,
            git::git_add_repo,
            git::git_remove_repo,
            git::git_info,
            git::git_status,
            git::git_worktrees,
            git::git_log,
            git::git_find_commit,
            git::git_refs,
            git::git_commit,
            git::git_diff,
            git::git_stage,
            git::git_unstage,
            git::git_discard,
            git::git_create_commit,
            git::git_remotes,
            git::git_fetch,
            git::git_pull,
            git::git_push,
            git::git_cancel,
            git::git_create_branch,
            git::git_switch,
            git::git_rename_branch,
            git::git_delete_branch,
            git::git_set_upstream,
            git::git_create_tag,
            git::git_delete_tag,
            git::git_delete_remote_ref,
            git::git_push_tags,
            git::git_remote_list,
            git::git_remote_add,
            git::git_remote_rename,
            git::git_remote_set_url,
            git::git_remote_remove,
            git::git_reveal,
            git::git_merge,
            git::git_rebase,
            git::git_cherry_pick,
            git::git_revert,
            git::git_reset,
            git::git_operation,
            git::git_resolve,
            git::git_stashes,
            git::git_stash_push,
            git::git_stash,
            git::git_apply_patch,
            git::git_worktree_base,
            git::git_pick_worktree_base,
            git::git_worktree_add,
            git::git_worktree_remove,
            git::git_worktree_lock,
            git::git_worktree_unlock,
            git::git_worktree_move,
            git::git_worktree_prune,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
