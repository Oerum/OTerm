mod dictation;
mod docker;
mod fs;
mod git;
mod launch;
mod lm;
mod process;
mod process_manager;
mod settings;
mod ssh_client;
mod ssh_credentials;
mod ssh_sftp;
mod ssh_terminal;
mod terminal;
mod terminal_mcp;

mod platform;

use dictation::commands::{
    dictation_cancel_recording, dictation_download_model, dictation_get_status,
    dictation_start_recording, dictation_stop_and_transcribe,
};
use dictation::DictationManager;
use docker::commands::{
    docker_container_action, docker_container_logs, docker_prune_unused, docker_remove_image,
    docker_remove_network, docker_remove_volume, docker_summary,
};
use fs::commands::{
    fs_create_dir, fs_import_env_file, fs_list_directory, fs_open_in_antigravity,
    fs_open_in_cursor, fs_open_in_file_explorer, fs_open_in_intellij, fs_open_in_rider,
    fs_open_in_visual_studio, fs_open_in_vscode, fs_open_in_zed, fs_read_file, fs_remove_path,
    fs_save_gemini_clipboard_image_rgba, fs_search_files, fs_show_shell_context_menu,
    fs_tools_directory_hints, fs_user_home, fs_write_file, fs_write_temp_attachment,
    fs_write_temp_attachment_rgba, fs_write_temp_clipboard_paste,
    fs_write_temp_clipboard_paste_rgba, FsSearchState,
};
use git::commands::{
    git_ai_preflight, git_capture_terminal_output, git_checkout_branch, git_checkout_detached,
    git_cherry_pick, git_commit, git_commit_details, git_commit_graph, git_compare_commits,
    git_create_branch, git_create_tag, git_create_worktree, git_delete_branch, git_fetch,
    git_file_diff, git_get_merge_conflicts, git_get_rebase_todo, git_get_sync_state,
    git_incoming_outgoing, git_list_branch_refs, git_list_branches, git_list_tag_refs,
    git_list_worktrees, git_log, git_merge_branch, git_parse_conflict_markers, git_pull, git_push,
    git_push_tag, git_read_working_file, git_rebase_action_cmd, git_remote_browser_url,
    git_remove_worktree, git_reset_commit, git_resolve_conflict, git_revert_commit,
    git_revert_hunk, git_revert_tracked_paths, git_revert_untracked_paths, git_set_rebase_todo,
    git_source_control_status, git_squash_commits, git_stage_hunk, git_stage_paths,
    git_staged_diff, git_stash_apply_cmd, git_stash_drop_cmd, git_stash_list_cmd,
    git_stash_pop_cmd, git_stash_save_cmd, git_status, git_sync, git_unstage_hunk,
    git_unstage_paths, git_update_gui_state, git_write_working_file, github_user_profile,
    issue_create_branch, issue_list, issue_view, pr_checkout, pr_checks, pr_comment, pr_commits,
    pr_create, pr_detect_provider, pr_diff, pr_files, pr_list, pr_merge, pr_view,
};
use launch::{launch_initial_cwd, LaunchState};
use lm::commands::{
    lm_chat_completion, lm_detect_github_copilot_token, lm_list_models, lm_test_connection,
};
use process_manager::commands::{process_manager_kill, process_manager_list};
use settings::commands::{
    settings_dir_path, settings_get, settings_get_all, settings_import, settings_set,
};
use ssh_credentials::commands::{
    ssh_cred_delete, ssh_cred_get, ssh_cred_identity_passphrase_key, ssh_cred_password_key,
    ssh_cred_set,
};
use ssh_sftp::commands::{
    ssh_sftp_connect, ssh_sftp_create_dir, ssh_sftp_disconnect, ssh_sftp_download,
    ssh_sftp_list_dir, ssh_sftp_remove_path, ssh_sftp_upload,
};
use ssh_sftp::session::SftpManager;
use ssh_terminal::commands::{
    ssh_terminal_attach_output, ssh_terminal_kill, ssh_terminal_kill_all, ssh_terminal_resize,
    ssh_terminal_spawn, ssh_terminal_write,
};
use ssh_terminal::SshTerminalManager;
use terminal::commands::{
    terminal_attach_output, terminal_default_shell_id, terminal_kill, terminal_kill_all,
    terminal_list_shells, terminal_query_active_agent, terminal_resize, terminal_spawn,
    terminal_write,
};
use terminal::manager::PtyManager;
use terminal_mcp::{
    terminal_mcp_codex_launch, terminal_mcp_epoch, terminal_mcp_helper_path,
    terminal_mcp_invalidate, terminal_mcp_reply, terminal_mcp_set_allow_control,
    terminal_mcp_set_enabled, terminal_mcp_spawn, TerminalMcp,
};

use std::sync::Arc;
use tauri::{Manager, RunEvent};

#[tauri::command]
fn send_desktop_notification(
    app: tauri::AppHandle,
    title: String,
    body: String,
) -> Result<(), String> {
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let icon = platform::icon::resolve_notification_icon(&exe);

    #[cfg(windows)]
    {
        let app_id = app.config().identifier.clone();
        match platform::windows::toast::send(&app_id, &title, &body, &icon) {
            Ok(()) => Ok(()),
            Err(error) if platform::windows::toast::should_fallback(&error) => {
                platform::desktop::send(&app, &title, &body, &icon)
            }
            Err(error) => Err(error),
        }
    }
    #[cfg(not(windows))]
    {
        platform::desktop::send(&app, &title, &body, &icon)
    }
}

#[cfg(debug_assertions)]
fn prevent_default() -> tauri::plugin::TauriPlugin<tauri::Wry> {
    tauri_plugin_prevent_default::debug()
}

#[cfg(not(debug_assertions))]
fn prevent_default() -> tauri::plugin::TauriPlugin<tauri::Wry> {
    use tauri_plugin_prevent_default::{Flags, KeyboardShortcut, ModifierKey};

    tauri_plugin_prevent_default::Builder::new()
        .with_flags(Flags::CONTEXT_MENU | Flags::DEV_TOOLS)
        .shortcut(KeyboardShortcut::with_modifiers(
            "D",
            &[ModifierKey::CtrlKey],
        ))
        .build()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let launch_state = LaunchState::from_args();
    tauri::Builder::default()
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .plugin(prevent_default())
        .manage(launch_state)
        .manage(PtyManager::new())
        .manage(TerminalMcp::default())
        .manage(SftpManager::new())
        .manage(SshTerminalManager::new())
        .manage(Arc::new(FsSearchState::new()))
        .manage(Arc::new(DictationManager::new()))
        .setup(|app| {
            #[cfg(windows)]
            {
                let config = app.config();
                let exe = std::env::current_exe().map_err(|e| e.to_string())?;
                let assets = platform::icon::prepare_notification_assets(&exe)
                    .map_err(|e| format!("notification icon cache failed: {e}"))?;
                let display_name = config
                    .product_name
                    .clone()
                    .unwrap_or_else(|| "OTerm".to_string());
                if let Err(error) =
                    platform::windows::toast::init(&platform::windows::toast::ToastIdentity {
                        app_id: config.identifier.clone(),
                        display_name,
                        assets,
                        exe_path: exe,
                    })
                {
                    eprintln!("oterm: toast branding init failed: {error}");
                }
            }
            let _ = app.state::<TerminalMcp>().start(app.handle().clone());
            tauri::async_runtime::spawn_blocking(|| {
                if let Err(error) =
                    fs::cleanup_old_composer_attachments(fs::COMPOSER_ATTACHMENTS_MAX_AGE_DAYS)
                {
                    eprintln!("oterm: temp image cleanup failed: {error}");
                }
            });
            Ok(())
        })
        .on_page_load(|webview, payload| {
            if webview.label() == "main"
                && payload.event() == tauri::webview::PageLoadEvent::Started
            {
                webview.state::<TerminalMcp>().reset();
            }
        })
        .invoke_handler(tauri::generate_handler![
            send_desktop_notification,
            launch_initial_cwd,
            terminal_list_shells,
            terminal_default_shell_id,
            terminal_spawn,
            terminal_write,
            terminal_resize,
            terminal_kill,
            terminal_kill_all,
            terminal_attach_output,
            terminal_query_active_agent,
            terminal_mcp_codex_launch,
            terminal_mcp_epoch,
            terminal_mcp_helper_path,
            terminal_mcp_invalidate,
            terminal_mcp_reply,
            terminal_mcp_set_allow_control,
            terminal_mcp_set_enabled,
            terminal_mcp_spawn,
            fs_list_directory,
            fs_user_home,
            fs_read_file,
            fs_write_file,
            fs_create_dir,
            fs_remove_path,
            fs_tools_directory_hints,
            fs_open_in_visual_studio,
            fs_open_in_rider,
            fs_import_env_file,
            fs_open_in_vscode,
            fs_open_in_cursor,
            fs_open_in_intellij,
            fs_open_in_zed,
            fs_open_in_antigravity,
            fs_open_in_file_explorer,
            fs_search_files,
            fs_show_shell_context_menu,
            fs_write_temp_attachment,
            fs_write_temp_attachment_rgba,
            fs_write_temp_clipboard_paste,
            fs_write_temp_clipboard_paste_rgba,
            fs_save_gemini_clipboard_image_rgba,
            git_status,
            git_source_control_status,
            git_stage_paths,
            git_unstage_paths,
            git_revert_tracked_paths,
            git_revert_untracked_paths,
            git_revert_hunk,
            git_stage_hunk,
            git_unstage_hunk,
            git_commit,
            git_push,
            git_fetch,
            git_pull,
            git_sync,
            git_list_branches,
            git_list_worktrees,
            git_checkout_branch,
            git_log,
            git_file_diff,
            git_staged_diff,
            git_read_working_file,
            lm_list_models,
            lm_test_connection,
            lm_detect_github_copilot_token,
            lm_chat_completion,
            git_write_working_file,
            pr_detect_provider,
            github_user_profile,
            pr_list,
            pr_create,
            pr_checkout,
            pr_view,
            pr_commits,
            pr_checks,
            pr_files,
            pr_diff,
            pr_comment,
            pr_merge,
            issue_list,
            issue_view,
            issue_create_branch,
            git_remote_browser_url,
            git_list_branch_refs,
            git_commit_graph,
            git_commit_details,
            git_compare_commits,
            git_incoming_outgoing,
            git_checkout_detached,
            git_create_branch,
            git_delete_branch,
            git_remove_worktree,
            git_create_worktree,
            git_merge_branch,
            git_create_tag,
            git_list_tag_refs,
            git_push_tag,
            git_revert_commit,
            git_reset_commit,
            git_cherry_pick,
            git_squash_commits,
            git_get_rebase_todo,
            git_set_rebase_todo,
            git_rebase_action_cmd,
            git_parse_conflict_markers,
            git_get_merge_conflicts,
            git_resolve_conflict,
            git_stash_list_cmd,
            git_stash_save_cmd,
            git_stash_apply_cmd,
            git_stash_pop_cmd,
            git_stash_drop_cmd,
            git_ai_preflight,
            git_capture_terminal_output,
            git_update_gui_state,
            git_get_sync_state,
            docker_summary,
            docker_container_action,
            docker_remove_image,
            docker_remove_volume,
            docker_remove_network,
            docker_prune_unused,
            docker_container_logs,
            ssh_sftp_connect,
            ssh_sftp_disconnect,
            ssh_sftp_list_dir,
            ssh_sftp_create_dir,
            ssh_sftp_remove_path,
            ssh_sftp_download,
            ssh_sftp_upload,
            ssh_terminal_spawn,
            ssh_terminal_attach_output,
            ssh_terminal_write,
            ssh_terminal_resize,
            ssh_terminal_kill,
            ssh_terminal_kill_all,
            ssh_cred_set,
            ssh_cred_get,
            ssh_cred_delete,
            ssh_cred_password_key,
            ssh_cred_identity_passphrase_key,
            settings_get,
            settings_set,
            settings_get_all,
            settings_import,
            settings_dir_path,
            dictation_get_status,
            dictation_download_model,
            dictation_start_recording,
            dictation_cancel_recording,
            dictation_stop_and_transcribe,
            process_manager_list,
            process_manager_kill,
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app_handle, event| {
            if let RunEvent::Exit = event {
                if let Some(mcp) = app_handle.try_state::<TerminalMcp>() {
                    mcp.stop();
                }
                if let Some(pty) = app_handle.try_state::<PtyManager>() {
                    pty.kill_all();
                }
                tauri::async_runtime::block_on(async {
                    if let Some(ssh) = app_handle.try_state::<SshTerminalManager>() {
                        ssh.kill_all().await;
                    }
                });
            }
        });
}
