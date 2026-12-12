use crate::models::{BusEvent, RunEvent};
use std::fs;
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom};

/// Event types the frontend reducer actually handles during replay.
/// "raw" events (CLI stream data) are 90%+ of the file but the frontend drops them,
/// so filtering here avoids serializing megabytes of unused data across IPC.
pub const REPLAY_TYPES: &[&str] = &[
    "session_init",
    "message_delta",
    "thinking_delta",
    "tool_input_delta",
    "message_complete",
    "user_message",
    "tool_start",
    "tool_end",
    "run_state",
    "usage_update",
    "permission_denied",
    "permission_prompt",
    "compact_boundary",
    "system_status",
    "auth_status",
    "hook_started",
    "hook_response",
    "control_cancelled",
    "task_notification",
    "tool_progress",
    "tool_use_summary",
    "command_output",
    "files_persisted",
    "hook_progress",
    "hook_callback",
    "elicitation_prompt",
    "rate_limit_event",
];

/// Check if a BusEvent's serde tag is in REPLAY_TYPES.
pub fn is_replayable(event: &BusEvent) -> bool {
    let Ok(v) = serde_json::to_value(event) else {
        return false;
    };
    let Some(tag) = v.get("type").and_then(|t| t.as_str()) else {
        return false;
    };
    REPLAY_TYPES.contains(&tag)
}

pub fn events_path(run_id: &str) -> std::path::PathBuf {
    super::super::run_dir(run_id).join("events.jsonl")
}

/// Read the smallest suffix containing a complete numbered record. A single
/// command output can exceed 4 KiB; the first line of a suffix may start in
/// the middle of a UTF-8 scalar. Never treat that fragment as a new log.
pub(super) fn recover_cursor(file: &mut fs::File) -> std::io::Result<(u64, bool)> {
    #[derive(serde::Deserialize)]
    struct Cursor {
        seq: u64,
    }

    let len = file.metadata()?.len();
    if len == 0 {
        return Ok((1, false));
    }
    let mut width = 4096u64.min(len);
    let mut tail = Vec::new();
    loop {
        let start = len - width;
        file.seek(SeekFrom::Start(start))?;
        tail.resize(width as usize, 0);
        file.read_exact(&mut tail)?;
        let needs_separator = tail.last() != Some(&b'\n');
        let rows = tail.split(|&b| b == b'\n').skip(usize::from(start > 0));
        let max = rows
            .filter_map(|row| serde_json::from_slice::<Cursor>(row).ok())
            .map(|cursor| cursor.seq)
            .max();
        if let Some(seq) = max {
            let next = seq
                .checked_add(1)
                .ok_or_else(|| std::io::Error::other("event sequence exhausted"))?;
            return Ok((next, needs_separator));
        }
        if start == 0 {
            return Ok((1, needs_separator));
        }
        width = (width * 2).min(len);
    }
}

pub fn list_events(run_id: &str, since_seq: u64) -> Vec<RunEvent> {
    let Ok(file) = fs::File::open(events_path(run_id)) else {
        return vec![];
    };
    BufReader::with_capacity(64 * 1024, file)
        .split(b'\n')
        .map_while(Result::ok)
        .filter_map(|row| serde_json::from_slice::<RunEvent>(&row).ok())
        .filter(|event| event.seq > since_seq)
        .collect()
}

// ── Bus event persistence ──

/// `fsync` the parent directory so the appended entry survives power loss
/// even when events.jsonl was just created. Mirrors `sync_directory` in
/// `storage/durable_io.rs` but kept inline so this module has no cross-file
/// dependency on a private helper.
pub(super) fn sync_events_dir(path: &std::path::Path) -> Result<(), String> {
    #[cfg(unix)]
    {
        std::fs::File::open(path)
            .and_then(|dir| dir.sync_all())
            .map_err(|e| format!("sync directory {}: {}", path.display(), e))?;
    }
    #[cfg(not(unix))]
    {
        let _ = path;
    }
    Ok(())
}

/// Returns `true` for events that must survive a crash — terminal state,
/// permission gates, and user messages. These get an immediate fsync;
/// other writes are immediately visible and synced by the next durable event.
pub fn is_durable_event(event: &BusEvent) -> bool {
    matches!(
        event,
        BusEvent::RunState { .. }
            | BusEvent::PermissionPrompt { .. }
            | BusEvent::PermissionDenied { .. }
            | BusEvent::ElicitationPrompt { .. }
            | BusEvent::HookCallback { .. }
            | BusEvent::UserMessage { .. }
    )
}

/// Per-run writer state: a single cursor for both pipe and bus records.
/// Held under a single Mutex per run_id so seq allocation and file write
/// are atomic without re-opening the file on every event.
pub(super) struct RunWriter {
    pub(super) next_seq: u64,
    pub(super) file: fs::File,
}
