use crate::models::{now_iso, RunMeta, RunStatus, TaskRun};
use once_cell::sync::Lazy;
use std::collections::HashMap;
use std::fs;
use std::sync::{Arc, Mutex};

// ── Per-run mutex for serializing read-modify-write on meta.json ──

static META_LOCKS: Lazy<Mutex<HashMap<String, Arc<Mutex<()>>>>> =
    Lazy::new(|| Mutex::new(HashMap::new()));

fn meta_lock(id: &str) -> Arc<Mutex<()>> {
    let mut map = META_LOCKS.lock().unwrap_or_else(|e| e.into_inner());
    // GC: remove entries where strong_count == 1 (only the map holds a ref).
    map.retain(|_, v| Arc::strong_count(v) > 1);
    map.entry(id.to_string())
        .or_insert_with(|| Arc::new(Mutex::new(())))
        .clone()
}

/// Execute a read-modify-write on RunMeta under a per-run lock.
/// Covers active-session hot paths that can race (rename, status, sync).
pub fn with_meta<F>(id: &str, f: F) -> Result<(), String>
where
    F: FnOnce(&mut RunMeta) -> Result<(), String>,
{
    let lock = meta_lock(id);
    let _guard = lock.lock().map_err(|e| format!("meta lock: {e}"))?;
    let mut meta = get_run(id).ok_or_else(|| format!("Run {} not found", id))?;
    f(&mut meta)?;
    save_meta(&meta)
}

#[allow(clippy::too_many_arguments)]
pub fn create_run(
    id: &str,
    prompt: &str,
    cwd: &str,
    agent: &str,
    status: RunStatus,
    model: Option<String>,
    parent_run_id: Option<String>,
    remote_host_name: Option<String>,
    remote_cwd: Option<String>,
    remote_host_snapshot: Option<crate::models::RemoteHost>,
    platform_id: Option<String>,
) -> Result<RunMeta, String> {
    log::debug!(
        "[storage/runs] create_run: id={}, agent={}, model={:?}, parent={:?}, remote={:?}, platform={:?}, prompt_len={}",
        id,
        agent,
        model,
        parent_run_id,
        remote_host_name,
        platform_id,
        prompt.len()
    );
    let dir = super::run_dir(id);
    super::ensure_dir(&dir).map_err(|e| e.to_string())?;

    let settings = super::settings::get_user_settings();

    // Use explicit platform_id if provided, otherwise fall back to global active
    let resolved_pid = platform_id.or_else(|| settings.active_platform_id.clone());

    // Resolve base_url: credential → known provider defaults → global
    let resolved_base_url = resolved_pid
        .as_ref()
        .and_then(|pid| {
            // Try credential's base_url first
            settings
                .platform_credentials
                .iter()
                .find(|c| c.platform_id == *pid)
                .and_then(|c| c.base_url.clone())
                .filter(|s| !s.is_empty())
                // Fallback to known provider defaults (for keyless platforms without credential)
                .or_else(|| super::settings::get_provider_info(pid).and_then(|i| i.base_url))
        })
        .or_else(|| settings.anthropic_base_url.clone());

    // Snapshot no_session_persistence from agent settings at creation time
    let agent_settings = super::settings::get_agent_settings(agent);
    let no_session_persistence = agent_settings.no_session_persistence.unwrap_or(false);

    let meta = RunMeta {
        id: id.to_string(),
        prompt: prompt.to_string(),
        cwd: cwd.to_string(),
        agent: agent.to_string(),
        auth_mode: settings.auth_mode,
        status,
        started_at: now_iso(),
        ended_at: None,
        exit_code: None,
        error_message: None,
        session_id: None,
        result_subtype: None,
        model,
        parent_run_id,
        name: None,
        remote_host_name,
        remote_cwd,
        remote_host_snapshot,
        platform_id: resolved_pid,
        platform_base_url: resolved_base_url,
        source: None,
        cli_import_watermark: None,
        cli_session_path: None,
        cli_usage_incomplete: None,
        folder_id: None,
        deleted_at: None,
        archived_at: None,
        creation_mode: None,   // Caller sets after create_run
        worktree_path: None,   // Caller sets after create_run
        worktree_branch: None, // Caller sets after create_run
        parent_cwd: None,      // Caller sets after create_run
        no_session_persistence,
        execution_path: None, // Caller sets after create_run
        codex_usage: None,
        conversation_ref: None, // Written by runtime events (session_init / thread.started)
        run_surface: None,
        // P2-16: filled by `apply_project_desk_context` in commands/session.rs
        // once the system prompt has been materialized. None for chat-surface
        // runs and for runs created before this field landed.
        project_desk_context: None,
        scheduled_task_id: None,
        scheduled_task_run_id: None,
        runtime_kind: Some(crate::models::AgentRuntimeKind::from_agent(agent)),
        protocol_kind: None, // Resolved via runtime_kind default
    };

    save_meta(&meta)?;
    Ok(meta)
}

pub fn save_meta(meta: &RunMeta) -> Result<(), String> {
    let dir = super::run_dir(&meta.id);
    super::ensure_dir(&dir).map_err(|e| e.to_string())?;
    let path = dir.join("meta.json");
    let tmp = dir.join(format!(
        "meta.json.{}.{}.tmp",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos()
    ));
    let json = serde_json::to_string_pretty(meta).map_err(|e| e.to_string())?;
    fs::write(&tmp, &json).map_err(|e| format!("write tmp: {e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600));
    }
    for attempt in 0..3u8 {
        match fs::rename(&tmp, &path) {
            Ok(()) => {
                super::run_index::invalidate_cache();
                return Ok(());
            }
            Err(e) if e.kind() == std::io::ErrorKind::PermissionDenied && attempt < 2 => {
                log::debug!(
                    "[storage/runs] save_meta rename PermissionDenied, retry {}",
                    attempt + 1
                );
                std::thread::sleep(std::time::Duration::from_millis(50));
            }
            Err(e) => {
                let _ = fs::remove_file(&tmp);
                return Err(format!("rename: {e}"));
            }
        }
    }
    // All retries exhausted (should not reach here, but clean up just in case)
    let _ = fs::remove_file(&tmp);
    Err("rename: PermissionDenied after 3 retries".to_string())
}

/// Read meta.json without deleted_at filtering (internal use).
fn get_run_raw(id: &str) -> Option<RunMeta> {
    let path = super::run_dir(id).join("meta.json");
    if !path.exists() {
        return None;
    }
    let content = fs::read_to_string(&path).ok()?;
    serde_json::from_str(&content).ok()
}

pub fn get_run(id: &str) -> Option<RunMeta> {
    let meta = get_run_raw(id)?;
    if meta.deleted_at.is_some() {
        log::debug!("[storage/runs] get_run: id={} is soft-deleted", id);
        return None;
    }
    Some(meta)
}

pub fn update_session_id(id: &str, session_id: &str) -> Result<(), String> {
    if session_id.is_empty() {
        log::debug!("[storage/runs] update_session_id: empty session_id, skipping");
        return Ok(());
    }
    with_meta(id, |meta| {
        if meta.session_id.as_deref() == Some(session_id) {
            log::debug!("[storage/runs] update_session_id: unchanged, skipping");
            return Ok(());
        }
        log::debug!(
            "[storage/runs] update_session_id: id={}, old={:?}, new={}",
            id,
            meta.session_id,
            session_id
        );
        meta.session_id = Some(session_id.to_string());
        Ok(())
    })
}

pub fn rename_run(id: &str, name: &str) -> Result<(), String> {
    log::debug!("[storage/runs] rename_run: id={}, name={}", id, name);
    with_meta(id, |meta| {
        meta.name = if name.is_empty() {
            None
        } else {
            Some(name.to_string())
        };
        Ok(())
    })
}

pub fn update_run_model(id: &str, model: &str) -> Result<(), String> {
    log::debug!(
        "[storage/runs] update_run_model: id={}, model={}",
        id,
        model
    );
    with_meta(id, |meta| {
        meta.model = Some(model.to_string());
        Ok(())
    })
}

pub fn update_status(
    id: &str,
    status: RunStatus,
    exit_code: Option<i32>,
    error_message: Option<String>,
) -> Result<(), String> {
    log::debug!(
        "[storage/runs] update_status: id={}, status={:?}, exit_code={:?}",
        id,
        status,
        exit_code
    );
    with_meta(id, |meta| {
        meta.status = status.clone();
        let is_terminal = matches!(
            status,
            RunStatus::Completed | RunStatus::Failed | RunStatus::Stopped
        );
        if is_terminal {
            meta.ended_at = Some(now_iso());
        } else {
            meta.ended_at = None;
        }
        meta.exit_code = exit_code;
        meta.error_message = error_message;
        Ok(())
    })
}

/// Persist only error_message and result_subtype without changing status or ended_at.
/// Used in the event loop when a `result` error arrives — the process may still be running,
/// so we only save the error info. EOF cleanup later sets the terminal status.
pub fn persist_result_error(
    id: &str,
    error_message: Option<String>,
    result_subtype: Option<String>,
) -> Result<(), String> {
    log::debug!(
        "[storage/runs] persist_result_error: id={}, error={:?}, subtype={:?}",
        id,
        error_message,
        result_subtype
    );
    with_meta(id, |meta| {
        meta.error_message = error_message;
        meta.result_subtype = result_subtype;
        Ok(())
    })
}

pub fn list_runs() -> Vec<TaskRun> {
    let runs_dir = super::runs_dir();
    if !runs_dir.exists() {
        return vec![];
    }

    let mut runs: Vec<TaskRun> = vec![];
    if let Ok(entries) = fs::read_dir(&runs_dir) {
        for entry in entries.flatten() {
            if !entry.path().is_dir() {
                continue;
            }
            let meta_path = entry.path().join("meta.json");
            if !meta_path.exists() {
                continue;
            }
            if let Ok(content) = fs::read_to_string(&meta_path) {
                if let Ok(meta) = serde_json::from_str::<RunMeta>(&content) {
                    if meta.deleted_at.is_some() {
                        continue;
                    }
                    // Compute summary from events
                    let events_path = entry.path().join("events.jsonl");
                    let (last_activity, msg_count, last_preview) = summarize_events(&events_path);

                    // Skip runs with no events that aren't active (running/pending/idle)
                    if msg_count == 0
                        && !matches!(
                            meta.status,
                            RunStatus::Running | RunStatus::Pending | RunStatus::Idle
                        )
                    {
                        // Still include if recent (within last hour)
                        if let Ok(started) = chrono::DateTime::parse_from_rfc3339(&meta.started_at)
                        {
                            let age = chrono::Utc::now().signed_duration_since(started);
                            if age.num_hours() > 1 {
                                continue;
                            }
                        }
                    }

                    runs.push(meta.to_task_run(last_activity, Some(msg_count), last_preview));
                }
            }
        }
    }

    runs.sort_by(|a, b| b.started_at.cmp(&a.started_at));
    runs
}

/// Lightweight run list — only reads `meta.json` per run, skips the
/// `events.jsonl` summary scan. Use this for pickers (forward-to-session,
/// link-to-run dialogs) that don't need `message_count` or
/// `last_message_preview`. With hundreds of runs this is ~50x faster than
/// `list_runs()` because the events summary was O(events.jsonl size) per run.
pub fn list_runs_lite() -> Vec<TaskRun> {
    let runs_dir = super::runs_dir();
    if !runs_dir.exists() {
        return vec![];
    }

    let mut runs: Vec<TaskRun> = vec![];
    if let Ok(entries) = fs::read_dir(&runs_dir) {
        for entry in entries.flatten() {
            if !entry.path().is_dir() {
                continue;
            }
            let meta_path = entry.path().join("meta.json");
            if !meta_path.exists() {
                continue;
            }
            if let Ok(content) = fs::read_to_string(&meta_path) {
                if let Ok(meta) = serde_json::from_str::<RunMeta>(&content) {
                    if meta.deleted_at.is_some() {
                        continue;
                    }
                    // No summarize_events call — last_activity/preview/msg_count
                    // remain None / None / None. The picker doesn't need them.
                    runs.push(meta.to_task_run(None, None::<u32>, None));
                }
            }
        }
    }

    runs.sort_by(|a, b| b.started_at.cmp(&a.started_at));
    runs
}

/// Incremental list: only returns runs whose `meta.json` was modified after `since`.
/// Includes soft-deleted runs so the frontend can remove them from its local cache.
/// Falls back to full `list_runs()` if `since` cannot be parsed.
pub fn list_runs_since(since: &str) -> Vec<TaskRun> {
    let since_dt = match chrono::DateTime::parse_from_rfc3339(since) {
        Ok(dt) => dt.with_timezone(&chrono::Utc),
        Err(_) => return list_runs(),
    };

    let runs_dir = super::runs_dir();
    if !runs_dir.exists() {
        return vec![];
    }

    let mut runs: Vec<TaskRun> = vec![];
    if let Ok(entries) = fs::read_dir(&runs_dir) {
        for entry in entries.flatten() {
            if !entry.path().is_dir() {
                continue;
            }
            let meta_path = entry.path().join("meta.json");
            if !meta_path.exists() {
                continue;
            }

            // Check mtime — skip runs unchanged since the last sync
            if let Ok(meta_mtime) = meta_path.metadata().and_then(|m| m.modified()) {
                if chrono::DateTime::<chrono::Utc>::from(meta_mtime) < since_dt {
                    continue;
                }
            }

            if let Ok(content) = fs::read_to_string(&meta_path) {
                if let Ok(meta) = serde_json::from_str::<RunMeta>(&content) {
                    // Tombstones need only the id and deleted_at, never a log scan.
                    if meta.deleted_at.is_some() {
                        runs.push(meta.to_task_run(None, None, None));
                        continue;
                    }
                    let events_path = entry.path().join("events.jsonl");
                    let (last_activity, msg_count, last_preview) = summarize_events(&events_path);
                    runs.push(meta.to_task_run(last_activity, Some(msg_count), last_preview));
                }
            }
        }
    }

    runs.sort_by(|a, b| b.started_at.cmp(&a.started_at));
    runs
}

fn summarize_events(events_path: &std::path::Path) -> (Option<String>, u32, Option<String>) {
    use std::io::{BufRead, BufReader};
    let Ok(file) = fs::File::open(events_path) else {
        return (None, 0, None);
    };
    // Keep only the latest row and latest message, even when a turn ends
    // with many system/usage rows. Reuse the input buffer across tokens.
    let mut reader = BufReader::with_capacity(64 * 1024, file);
    let mut buf = Vec::new();
    let mut last = String::new();
    let mut message = String::new();
    let mut count = 0;
    loop {
        buf.clear();
        if !matches!(reader.read_until(b'\n', &mut buf), Ok(n) if n > 0) {
            break;
        }
        let Ok(line) = std::str::from_utf8(&buf) else {
            continue;
        };
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        last.clear();
        last.push_str(line);
        if !line.contains("\"on_bus\":true")
            && (line.contains("\"user_message\"")
                || line.contains("\"message_complete\"")
                || line.contains("\"type\":\"user\"")
                || line.contains("\"type\":\"assistant\""))
        {
            count += 1;
            message.clear();
            message.push_str(line);
        }
    }
    let timestamp = serde_json::from_str::<serde_json::Value>(&last)
        .ok()
        .and_then(|row| {
            row.get("ts")
                .or_else(|| row.get("timestamp"))?
                .as_str()
                .map(str::to_owned)
        });
    let preview = serde_json::from_str::<serde_json::Value>(&message)
        .ok()
        .and_then(|row| {
            row.get("event")
                .or_else(|| row.get("payload"))?
                .get("text")?
                .as_str()
                .map(truncate_preview)
        });
    (timestamp, count, preview)
}

fn truncate_preview(text: &str) -> String {
    match text.char_indices().nth(100) {
        Some((end, _)) => format!("{}...", &text[..end]),
        None => text.to_owned(),
    }
}

/// Return all run metadata (for stats aggregation)
pub fn list_all_run_metas() -> Vec<RunMeta> {
    let runs_dir = super::runs_dir();
    if !runs_dir.exists() {
        return vec![];
    }
    let mut metas = vec![];
    if let Ok(entries) = fs::read_dir(&runs_dir) {
        for entry in entries.flatten() {
            let meta_path = entry.path().join("meta.json");
            if !meta_path.exists() {
                continue;
            }
            if let Ok(content) = fs::read_to_string(&meta_path) {
                if let Ok(meta) = serde_json::from_str::<RunMeta>(&content) {
                    if meta.deleted_at.is_some() {
                        continue;
                    }
                    metas.push(meta);
                }
            }
        }
    }
    metas
}

/// Reconcile any "running" runs that survived a crash,
/// and migrate old runs missing auth_mode.
pub fn reconcile_orphaned_runs() {
    let runs_dir = super::runs_dir();
    if !runs_dir.exists() {
        return;
    }
    if let Ok(entries) = fs::read_dir(&runs_dir) {
        for entry in entries.flatten() {
            let meta_path = entry.path().join("meta.json");
            if !meta_path.exists() {
                continue;
            }
            if let Ok(content) = fs::read_to_string(&meta_path) {
                if let Ok(mut meta) = serde_json::from_str::<RunMeta>(&content) {
                    let mut dirty = false;

                    if matches!(meta.status, RunStatus::Running | RunStatus::Idle) {
                        meta.status = RunStatus::Stopped;
                        meta.ended_at = Some(now_iso());
                        meta.error_message = Some("Recovered after app restart".to_string());
                        dirty = true;
                    }

                    // Pending = start_run created meta but start_session never completed.
                    // On restart these are orphans — mark Failed so they don't linger in nav.
                    if meta.status == RunStatus::Pending {
                        meta.status = RunStatus::Failed;
                        meta.ended_at = Some(now_iso());
                        meta.error_message = Some("Session never started".to_string());
                        dirty = true;
                        log::debug!(
                            "[storage/runs] reconcile: pending orphan {} -> failed",
                            meta.id
                        );
                    }

                    if dirty {
                        let _ = save_meta(&meta);
                    }
                }
            }
        }
    }
}

/// Mark a single run as archived (sets `archived_at = now`). Idempotent: re-archive
/// of an already-archived run is a no-op. Returns Ok(false) when the run is
/// already archived (caller can skip the writeback cost); Ok(true) when newly
/// archived. Errors propagate normally.
pub fn mark_archived(id: &str) -> Result<bool, String> {
    let raw = get_run_raw(id).ok_or_else(|| format!("Run {} not found", id))?;
    if raw.archived_at.is_some() || raw.deleted_at.is_some() {
        // Don't archive runs that are already archived or already soft-deleted.
        return Ok(false);
    }
    let now = now_iso();
    with_meta(id, |meta| {
        if meta.deleted_at.is_some() {
            return Ok(());
        }
        meta.archived_at = Some(now.clone());
        Ok(())
    })?;
    Ok(true)
}

/// Soft-delete runs by ID list. Pre-checks all IDs, then writes deleted_at.
/// Best-effort rollback on failure.
pub fn soft_delete_runs(ids: &[String]) -> Result<u32, String> {
    // Deduplicate
    let unique_ids: Vec<&String> = {
        let mut seen = std::collections::HashSet::new();
        ids.iter().filter(|id| seen.insert(id.as_str())).collect()
    };

    // Phase 1: pre-check — read all metas, reject if any not found or still active
    let mut metas: Vec<RunMeta> = Vec::with_capacity(unique_ids.len());
    for id in &unique_ids {
        let meta = get_run_raw(id).ok_or_else(|| format!("Run {} not found", id))?;
        if meta.deleted_at.is_some() {
            continue; // already deleted, skip
        }
        if matches!(
            meta.status,
            RunStatus::Running | RunStatus::Pending | RunStatus::Idle
        ) {
            return Err(format!("Cannot delete: run {} is still active", id));
        }
        metas.push(meta);
    }

    // Phase 2: write deleted_at; rollback on failure
    let now = now_iso();
    let originals: Vec<RunMeta> = metas.clone();
    let mut count = 0u32;
    for meta in &mut metas {
        meta.deleted_at = Some(now.clone());
        if let Err(e) = save_meta(meta) {
            // best-effort rollback
            for orig in &originals[..=count as usize] {
                let _ = save_meta(orig);
            }
            return Err(format!(
                "Failed to delete run {}: {}. Rollback attempted.",
                meta.id, e
            ));
        }
        count += 1;
    }

    log::debug!("[storage/runs] soft_delete_runs: deleted {} runs", count);
    Ok(count)
}

/// Permanently delete runs by removing all data files from disk.
/// Pre-checks all IDs, rejects active runs. Removes meta.json, events.jsonl,
/// and any other files in the run directory, then removes the directory itself.
pub fn hard_delete_runs(ids: &[String]) -> Result<u32, String> {
    let unique_ids: Vec<&String> = {
        let mut seen = std::collections::HashSet::new();
        ids.iter().filter(|id| seen.insert(id.as_str())).collect()
    };

    // Phase 1: pre-check — all must exist, none active
    let mut metas: Vec<RunMeta> = Vec::with_capacity(unique_ids.len());
    for id in &unique_ids {
        let meta = get_run_raw(id).ok_or_else(|| format!("Run {} not found", id))?;
        if matches!(
            meta.status,
            RunStatus::Running | RunStatus::Pending | RunStatus::Idle
        ) {
            return Err(format!(
                "Cannot permanently delete: run {} is still active",
                id
            ));
        }
        metas.push(meta);
    }

    // Phase 2: remove directories
    let mut count = 0u32;
    for meta in &metas {
        let dir = super::run_dir(&meta.id);
        fs::remove_dir_all(&dir)
            .map_err(|error| format!("Failed to delete run {}: {error}", meta.id))?;
        super::run_index::invalidate_cache();
        count += 1;
    }

    log::debug!(
        "[storage/runs] hard_delete_runs: permanently deleted {} runs",
        count
    );
    Ok(count)
}

/// Move a run to a folder (or remove from folder if folder_id is None).
pub fn update_run_folder(id: &str, folder_id: Option<String>) -> Result<(), String> {
    log::debug!(
        "[storage/runs] update_run_folder: id={}, folder_id={:?}",
        id,
        folder_id
    );
    with_meta(id, |meta| {
        meta.folder_id = folder_id;
        Ok(())
    })
}

/// Batch move runs to a folder (or remove from folder if folder_id is None).
pub fn batch_update_run_folder(ids: &[String], folder_id: Option<String>) -> Result<u32, String> {
    let mut count = 0u32;
    for id in ids {
        update_run_folder(id, folder_id.clone())?;
        count += 1;
    }
    log::debug!(
        "[storage/runs] batch_update_run_folder: moved {} runs to folder {:?}",
        count,
        folder_id
    );
    Ok(count)
}
