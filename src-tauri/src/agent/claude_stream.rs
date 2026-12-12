//! Claude CLI utility functions.
//!
//! Process spawning and event streaming are handled by `session_actor.rs`.
//! This module provides shared utilities: binary resolution, PATH augmentation,
//! and one-shot fork execution.

use crate::agent::adapter;
use crate::models::RemoteHost;
use crate::process_ext::HideConsole;
use serde_json::Value;
use std::path::PathBuf;
use tokio::process::Command;
use tokio::time::Duration;

/// Resolve an nvm alias recursively (e.g., default → lts/jod → 22).
/// Returns the terminal version string (e.g., "22", "v22.22.0") or None.
/// Handles chains like: default → lts/jod → 22, or default → node (unresolvable → None).
#[cfg(not(windows))]
fn resolve_nvm_alias(home: &std::path::Path, alias_name: &str, max_depth: u8) -> Option<String> {
    if max_depth == 0 {
        return None;
    }
    let alias_path = home.join(".nvm").join("alias").join(alias_name);
    let content = std::fs::read_to_string(&alias_path).ok()?;
    let content = content.trim().to_string();
    if content.is_empty() {
        return None;
    }
    // If it looks like a version number (starts with digit or 'v'), return it
    let first = content.chars().next()?;
    if first.is_ascii_digit() || first == 'v' {
        return Some(content);
    }
    // Otherwise it's another alias name (e.g., "lts/jod"), resolve recursively
    resolve_nvm_alias(home, &content, max_depth - 1)
}

/// Collect extra directories to prepend to PATH (platform-specific).
/// Returns empty dirs when home is unavailable to avoid relative-path mis-hits.
fn extra_path_dirs() -> Vec<PathBuf> {
    let home = match crate::storage::home_dir() {
        Some(h) if !h.is_empty() => PathBuf::from(h),
        _ => {
            log::debug!("[claude_stream] home_dir unavailable, skipping home-based PATH dirs");
            #[cfg(not(windows))]
            return vec![
                PathBuf::from("/opt/homebrew/bin"),
                PathBuf::from("/usr/local/bin"),
            ];
            #[cfg(windows)]
            return {
                let mut dirs = Vec::new();
                if let Ok(d) = std::env::var("APPDATA") {
                    if !d.is_empty() {
                        dirs.push(PathBuf::from(&d).join("npm"));
                    }
                }
                if let Ok(d) = std::env::var("LOCALAPPDATA") {
                    if !d.is_empty() {
                        dirs.push(PathBuf::from(&d).join("npm"));
                    }
                }
                dirs
            };
        }
    };

    #[cfg(windows)]
    {
        let mut dirs = Vec::new();
        if let Ok(d) = std::env::var("APPDATA") {
            if !d.is_empty() {
                dirs.push(PathBuf::from(&d).join("npm"));
            }
        }
        if let Ok(d) = std::env::var("LOCALAPPDATA") {
            if !d.is_empty() {
                dirs.push(PathBuf::from(&d).join("npm"));
            }
        }
        dirs.extend([
            // Custom npm prefixes (`npm config set prefix …`) commonly land here.
            home.join("npm-global"),
            home.join(".npm-global"),
            home.join(".npm-global").join("bin"),
            home.join(".claude").join("bin"),
            home.join(".local").join("bin"),
            home.join(".cargo").join("bin"),
            home.join(".nvm").join("current").join("bin"),
            home.join(".volta").join("bin"),
            home.join(".fnm").join("current").join("bin"),
        ]);
        dirs
    }
    #[cfg(not(windows))]
    {
        let nvm_dir = home.join(".nvm").join("versions").join("node");

        let mut dirs = vec![
            home.join(".claude").join("bin"),
            home.join(".local").join("bin"),
            home.join(".cargo").join("bin"),
        ];

        // nvm: prefer the default alias, then fall back to highest version
        let mut nvm_resolved = false;
        if let Some(ver) = resolve_nvm_alias(&home, "default", 5) {
            log::debug!("[path] nvm alias 'default' resolved to: {ver}");
            if let Ok(entries) = std::fs::read_dir(&nvm_dir) {
                for entry in entries.flatten() {
                    let name = entry.file_name().to_string_lossy().to_string();
                    if name
                        .trim_start_matches('v')
                        .starts_with(ver.trim_start_matches('v'))
                    {
                        let bin = entry.path().join("bin");
                        if bin.exists() {
                            log::debug!("[path] nvm: using alias-resolved path: {}", bin.display());
                            dirs.push(bin);
                            nvm_resolved = true;
                            break;
                        }
                    }
                }
            }
        } else {
            log::debug!("[path] nvm alias 'default' could not be resolved");
        }
        if !nvm_resolved {
            if let Ok(entries) = std::fs::read_dir(&nvm_dir) {
                let mut version_dirs: Vec<_> = entries
                    .flatten()
                    .filter(|e| e.path().join("bin").exists())
                    .collect();
                version_dirs.sort_by_key(|b| std::cmp::Reverse(b.file_name()));
                if let Some(entry) = version_dirs.first() {
                    dirs.push(entry.path().join("bin"));
                }
            }
        }

        dirs.extend([
            home.join(".bun").join("bin"),
            home.join(".volta").join("bin"),
            home.join(".fnm").join("current").join("bin"),
            home.join(".local").join("share").join("mise").join("shims"),
            home.join(".asdf").join("shims"),
            // Linuxbrew paths (user-local and system-wide)
            home.join(".linuxbrew").join("bin"),
            PathBuf::from("/home/linuxbrew/.linuxbrew/bin"),
            PathBuf::from("/opt/homebrew/bin"),
            PathBuf::from("/usr/local/bin"),
        ]);

        // Codex.app bundled CLI (macOS). The bundled codex binary is shipped
        // inside the Codex.app bundle; the exact location has varied across
        // versions, so include both parent directories as fallbacks so the
        // binary inside either layout is discoverable via which_binary().
        #[cfg(target_os = "macos")]
        {
            dirs.extend([
                PathBuf::from("/Applications/Codex.app/Contents/MacOS"),
                PathBuf::from("/Applications/Codex.app/Contents/Resources/bin"),
            ]);
        }

        dirs
    }
}

/// Cached augmented PATH — computed once on first call, reused for all
/// subsequent spawns. The extra directories and process PATH don't change
/// during the app's lifetime.
static AUGMENTED_PATH_CACHE: std::sync::OnceLock<String> = std::sync::OnceLock::new();

/// Build a PATH that includes common binary locations (cross-platform).
pub fn augmented_path() -> String {
    AUGMENTED_PATH_CACHE
        .get_or_init(|| {
            let extra = extra_path_dirs();
            let current_path = std::env::var("PATH").unwrap_or_default();
            let existing: Vec<PathBuf> = std::env::split_paths(&current_path).collect();

            #[cfg(windows)]
            let eq = |a: &PathBuf, b: &PathBuf| {
                a.to_string_lossy()
                    .eq_ignore_ascii_case(&b.to_string_lossy())
            };
            #[cfg(not(windows))]
            let eq = |a: &PathBuf, b: &PathBuf| a == b;

            let mut parts: Vec<PathBuf> = Vec::new();
            for dir in extra {
                if dir.is_dir()
                    && !parts.iter().any(|p| eq(p, &dir))
                    && !existing.iter().any(|e| eq(e, &dir))
                {
                    parts.push(dir);
                }
            }
            parts.extend(existing);

            std::env::join_paths(&parts)
                .map(|p| p.to_string_lossy().into_owned())
                .unwrap_or(current_path)
        })
        .clone()
}

/// Cross-platform binary lookup.
/// - Windows: uses `where` command.
/// - Unix: pure Rust PATH traversal (avoids dependency on `which` binary,
///   which is not pre-installed on all Linux distros).
pub fn which_binary(name: &str) -> Option<String> {
    let result = which_binary_inner(name);
    match &result {
        Some(path) => log::debug!("[path] which_binary({name}) → {path}"),
        None => log::warn!("[path] which_binary({name}) → not found"),
    }
    result
}

fn which_binary_inner(name: &str) -> Option<String> {
    #[cfg(windows)]
    {
        // Pure Rust PATH traversal — avoids spawning `where.exe` (50-200ms on Windows).
        // Prefer .cmd/.exe/.bat over bare name (bare name may be a Unix shell script → error 193).
        let path_str = augmented_path();
        log::debug!("[path] searching PATH for '{name}': {path_str}");
        let path_os = std::ffi::OsString::from(&path_str);
        // Prefer .exe over .cmd — .cmd files spawned via CREATE_NO_WINDOW fail with
        // "batch file arguments are invalid" when any argv contains a newline.
        let extensions = [".exe", ".cmd", ".bat"];
        let mut fallback: Option<String> = None;
        for dir in std::env::split_paths(&path_os) {
            // Try with each preferred extension first
            for ext in &extensions {
                let candidate = dir.join(format!("{}{}", name, ext));
                if candidate.is_file() {
                    let raw = candidate.to_string_lossy().into_owned();
                    return Some(unwrap_windows_cli_shim(&raw));
                }
            }
            // Bare name as fallback
            let candidate = dir.join(name);
            if candidate.is_file() && fallback.is_none() {
                fallback = Some(candidate.to_string_lossy().into_owned());
            }
        }
        fallback.map(|p| unwrap_windows_cli_shim(&p))
    }
    #[cfg(not(windows))]
    {
        use std::os::unix::fs::PermissionsExt;
        let path_str = augmented_path();
        log::debug!("[path] searching PATH for '{name}': {path_str}");
        let path_os = std::ffi::OsString::from(&path_str);
        for dir in std::env::split_paths(&path_os) {
            let candidate = dir.join(name);
            if candidate.is_file() {
                if let Ok(meta) = std::fs::metadata(&candidate) {
                    if meta.permissions().mode() & 0o111 != 0 {
                        return Some(candidate.to_string_lossy().into_owned());
                    }
                }
            }
        }
        None
    }
}

/// One-shot fork: spawns `claude --resume <sid> --fork-session -p "(fork checkpoint)"
/// --output-format json --max-turns 1`, waits for completion, parses result JSON,
/// returns new session_id.
/// Avoids stream-json hang bug (CLI #1920).
#[allow(clippy::too_many_arguments)]
pub async fn fork_oneshot(
    source_session_id: &str,
    cwd: &str,
    settings: &adapter::AdapterSettings,
    remote_host: Option<&RemoteHost>,
    api_key: Option<&str>,
    auth_token: Option<&str>,
    base_url: Option<&str>,
    models: Option<&[String]>,
    extra_env: Option<&std::collections::HashMap<String, String>>,
) -> Result<String, String> {
    let claude_bin = resolve_claude_path();
    log::debug!(
        "[fork_oneshot] source_sid={}, cwd={}, binary={}, remote={:?}",
        source_session_id,
        cwd,
        claude_bin,
        remote_host.map(|r| &r.name)
    );

    // Build CLI args (shared between local and remote)
    let flag_args = adapter::build_settings_args(settings, false);
    let mut claude_args: Vec<String> = vec![
        "--resume".into(),
        source_session_id.into(),
        "--fork-session".into(),
        "-p".into(),
        "(fork checkpoint)".into(),
        "--output-format".into(),
        "json".into(),
        "--max-turns".into(),
        "1".into(),
    ];
    claude_args.extend(flag_args.iter().cloned());

    let mut cmd = if let Some(remote) = remote_host {
        // SSH branch: wrap claude command in ssh
        let remote_cmd = super::ssh::build_remote_claude_command(
            remote,
            cwd,
            &claude_args,
            api_key,
            auth_token,
            base_url,
            models,
            extra_env,
        );
        let mut ssh_cmd = super::ssh::build_ssh_command(remote, &remote_cmd);
        ssh_cmd
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .hide_console()
            .kill_on_drop(true);
        log::debug!(
            "[fork_oneshot] spawning remote fork process via SSH, flags={:?}",
            flag_args
        );
        ssh_cmd
    } else {
        // Local branch: existing logic
        let mut local_cmd = Command::new(&claude_bin);
        for arg in &claude_args {
            local_cmd.arg(arg);
        }
        let path_env = augmented_path();
        local_cmd
            .current_dir(cwd)
            .env("PATH", &path_env)
            .env_remove("CLAUDECODE")
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped());
        // Inject auth environment variables (mutually exclusive — remove the other to
        // prevent inherited shell env vars from interfering).
        // Use env_remove (not empty string) — CLI may treat empty as "set but invalid".
        if let Some(key) = api_key {
            local_cmd.env("ANTHROPIC_API_KEY", key);
            local_cmd.env_remove("ANTHROPIC_AUTH_TOKEN");
        }
        if let Some(token) = auth_token {
            local_cmd.env("ANTHROPIC_AUTH_TOKEN", token);
            local_cmd.env_remove("ANTHROPIC_API_KEY");
        }
        if let Some(url) = base_url {
            local_cmd.env("ANTHROPIC_BASE_URL", url);
        }
        // Inject model tier env vars for third-party platforms
        if let Some(m) = models {
            for (k, v) in crate::commands::session::resolve_model_tiers(m) {
                local_cmd.env(k, v);
            }
        }
        // Inject extra env vars for third-party platforms
        if let Some(extra) = extra_env {
            for (k, v) in extra {
                local_cmd.env(k, v);
            }
        }
        log::debug!(
            "[fork_oneshot] spawning local fork process, flags={:?}",
            flag_args
        );
        local_cmd
    };

    cmd.hide_console().kill_on_drop(true);
    let output = tokio::time::timeout(Duration::from_secs(60), cmd.output())
        .await
        .map_err(|_| "fork_oneshot timed out after 60s".to_string())?
        .map_err(|e| format!("fork_oneshot spawn failed: {}", e))?;

    let stdout_str = String::from_utf8_lossy(&output.stdout);
    let stderr_str = String::from_utf8_lossy(&output.stderr);

    log::debug!(
        "[fork_oneshot] exit={:?}, stdout_len={}, stderr_len={}",
        output.status.code(),
        stdout_str.len(),
        stderr_str.len(),
    );
    if !stderr_str.is_empty() {
        log::trace!(
            "[fork_oneshot] stderr: {}",
            &stderr_str[..stderr_str.len().min(500)]
        );
    }

    if !output.status.success() {
        return Err(format!(
            "fork_oneshot failed (exit {:?}): {}",
            output.status.code(),
            stderr_str.chars().take(500).collect::<String>(),
        ));
    }

    // Parse JSON result — extract session_id.
    let parsed: Value = serde_json::from_str(stdout_str.trim()).map_err(|e| {
        format!(
            "fork_oneshot: failed to parse JSON: {} (stdout: {})",
            e,
            &stdout_str[..stdout_str.len().min(300)]
        )
    })?;

    let result_obj = if let Some(arr) = parsed.as_array() {
        log::debug!(
            "[fork_oneshot] response is JSON array with {} elements",
            arr.len()
        );
        arr.iter()
            .rev()
            .find(|el| {
                el.get("type").and_then(|v| v.as_str()) == Some("result")
                    || el.get("session_id").is_some()
            })
            .cloned()
            .unwrap_or(Value::Null)
    } else {
        parsed
    };

    if result_obj
        .get("is_error")
        .and_then(|v| v.as_bool())
        .unwrap_or(false)
    {
        let err_msg = result_obj
            .get("result")
            .and_then(|v| v.as_str())
            .unwrap_or("unknown error");
        return Err(format!("fork_oneshot: CLI error: {}", err_msg));
    }

    let new_session_id = result_obj
        .get("session_id")
        .and_then(|v| v.as_str())
        .ok_or_else(|| {
            format!(
                "fork_oneshot: no session_id in response: {}",
                &stdout_str[..stdout_str.len().min(300)]
            )
        })?
        .to_string();

    log::debug!("[fork_oneshot] success: new_session_id={}", new_session_id);
    Ok(new_session_id)
}

/// Shared cache for the resolved claude binary path.
static CLAUDE_PATH_CACHE: std::sync::Mutex<Option<String>> = std::sync::Mutex::new(None);

/// If `path` is a Windows `.cmd`/`.bat` shim that forwards to a real `.exe`,
/// return that `.exe`. Otherwise return `path` unchanged.
///
/// Why: spawning `.cmd` with `CREATE_NO_WINDOW` fails with
/// `batch file arguments are invalid` whenever **any** argv contains a newline
/// (`\n` / `\r` / `\r\n`). Claude CLI regularly receives newlines via
/// `--system-prompt`, `--append-system-prompt`, and `--agents`. Preferring
/// `.exe` over `.cmd` in the same directory is not enough — npm global shims
/// live next to `claude.cmd` while the real binary is under
/// `node_modules/@anthropic-ai/claude-code/bin/claude.exe`.
pub(crate) fn unwrap_windows_cli_shim(path: &str) -> String {
    #[cfg(not(windows))]
    {
        path.to_string()
    }
    #[cfg(windows)]
    {
        unwrap_windows_cli_shim_inner(path)
    }
}

/// Parse a single npm-style batch line for `"%dp0%\…\foo.exe"`.
/// Pure string logic — unit-tested on all platforms.
#[cfg_attr(not(windows), allow(dead_code))]
fn dp0_exe_from_batch_line(line: &str, dp0: &std::path::Path) -> Option<PathBuf> {
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return None;
    }
    let lower = trimmed.to_ascii_lowercase();
    // Skip batch directives; only the launch line embeds the target exe.
    if lower.starts_with('@')
        || lower.starts_with(':')
        || lower.starts_with("set ")
        || lower.starts_with("setlocal")
        || lower.starts_with("endlocal")
        || lower.starts_with("goto ")
        || lower.starts_with("call ")
        || lower.starts_with("exit")
        || lower.starts_with("if ")
        || lower.starts_with("rem ")
    {
        return None;
    }
    let dp0_idx = lower.find("%dp0%")?;
    let after = &trimmed[dp0_idx + "%dp0%".len()..];
    let after = after.trim_start_matches(['\\', '/', '"']);
    let after_lower = after.to_ascii_lowercase();
    let exe_rel_end = after_lower.find(".exe").map(|i| i + 4)?;
    let rel = after[..exe_rel_end].trim_matches(|c| c == '"' || c == '\'');
    if rel.is_empty() {
        return None;
    }
    // Batch paths use both separators, regardless of the host reading the shim.
    let mut exe = dp0.to_path_buf();
    exe.extend(rel.split(['\\', '/']));
    Some(exe)
}

/// Known Claude Code npm layout relative to the shim directory.
#[cfg_attr(not(windows), allow(dead_code))]
fn known_claude_exe_beside_shim(shim_dir: &std::path::Path) -> PathBuf {
    shim_dir
        .join("node_modules")
        .join("@anthropic-ai")
        .join("claude-code")
        .join("bin")
        .join("claude.exe")
}

#[cfg(windows)]
fn unwrap_windows_cli_shim_inner(path: &str) -> String {
    let p = PathBuf::from(path);
    let is_batch = p
        .extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| e.eq_ignore_ascii_case("cmd") || e.eq_ignore_ascii_case("bat"));
    if !is_batch {
        return path.to_string();
    }
    let Some(dir) = p.parent() else {
        return path.to_string();
    };

    let known = known_claude_exe_beside_shim(dir);
    if known.is_file() {
        let unwrapped = known.to_string_lossy().into_owned();
        log::info!(
            "[claude_stream] unwrapped batch shim {} → {}",
            path,
            unwrapped
        );
        return unwrapped;
    }

    if let Ok(content) = std::fs::read_to_string(&p) {
        for line in content.lines() {
            if let Some(exe) = dp0_exe_from_batch_line(line, dir) {
                if exe.is_file() {
                    let unwrapped = exe.to_string_lossy().into_owned();
                    log::info!(
                        "[claude_stream] unwrapped batch shim {} → {} (parsed)",
                        path,
                        unwrapped
                    );
                    return unwrapped;
                }
            }
        }
    }

    log::warn!(
        "[claude_stream] batch shim {} could not be unwrapped to .exe; \
         spawn may fail when args contain newlines",
        path
    );
    path.to_string()
}

/// Resolve the full path to the claude binary.
/// Cached after first resolution. Use `invalidate_claude_path_cache()` to clear
/// (e.g. after installing the CLI) so the next call re-scans.
pub(crate) fn resolve_claude_path() -> String {
    let mut cached = CLAUDE_PATH_CACHE.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(ref path) = *cached {
        return path.clone();
    }
    let home = crate::storage::home_dir()
        .filter(|h| !h.is_empty())
        .map(PathBuf::from);

    #[cfg(windows)]
    let candidates = {
        let mut bases = Vec::new();
        if let Ok(d) = std::env::var("APPDATA") {
            if !d.is_empty() {
                bases.push(PathBuf::from(&d).join("npm"));
            }
        }
        if let Ok(d) = std::env::var("LOCALAPPDATA") {
            if !d.is_empty() {
                bases.push(PathBuf::from(&d).join("npm"));
            }
        }
        if let Some(ref h) = home {
            // Custom npm prefix (e.g. %USERPROFILE%\npm-global)
            bases.push(h.join("npm-global"));
            bases.push(h.join(".npm-global"));
            bases.push(h.join(".npm-global").join("bin"));
            bases.push(h.join(".claude").join("bin"));
            bases.push(h.join(".local").join("bin"));
            // Nested real binary (skip the .cmd shim entirely when present)
            bases.push(
                h.join("npm-global")
                    .join("node_modules")
                    .join("@anthropic-ai")
                    .join("claude-code")
                    .join("bin"),
            );
        }
        if let Ok(d) = std::env::var("APPDATA") {
            if !d.is_empty() {
                bases.push(
                    PathBuf::from(&d)
                        .join("npm")
                        .join("node_modules")
                        .join("@anthropic-ai")
                        .join("claude-code")
                        .join("bin"),
                );
            }
        }
        // Prefer .exe over .cmd — see unwrap_windows_cli_shim docs.
        let names = ["claude.exe", "claude.cmd", "claude.bat", "claude"];
        let mut cands = Vec::new();
        for base in &bases {
            if base.as_os_str().is_empty() {
                continue;
            }
            for name in &names {
                cands.push(base.join(name));
            }
        }
        cands
    };
    #[cfg(not(windows))]
    let candidates = {
        let mut cands = Vec::new();
        if let Some(ref h) = home {
            cands.push(h.join(".claude").join("bin").join("claude"));
            cands.push(h.join(".local").join("bin").join("claude"));
        }
        cands.push(PathBuf::from("/usr/local/bin/claude"));
        cands
    };

    for c in &candidates {
        if c.exists() {
            let path_str = unwrap_windows_cli_shim(&c.to_string_lossy());
            log::debug!(
                "[claude_stream] resolved claude binary (cached): {}",
                path_str
            );
            *cached = Some(path_str.clone());
            return path_str;
        }
    }
    log::debug!(
        "[claude_stream] claude binary not found in candidates, falling back to PATH lookup"
    );
    // Use which_binary to search augmented PATH for absolute path
    // (which_binary already unwraps Windows .cmd shims).
    let fallback = which_binary("claude").unwrap_or_else(|| "claude".to_string());
    *cached = Some(fallback.clone());
    fallback
}

/// Clear the cached claude binary path so the next `resolve_claude_path()` re-scans.
pub fn invalidate_claude_path_cache() {
    *CLAUDE_PATH_CACHE.lock().unwrap_or_else(|e| e.into_inner()) = None;
    log::debug!("[claude_stream] claude path cache invalidated");
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;

    #[test]
    fn dp0_exe_parses_npm_claude_shim_line() {
        let line = r#""%dp0%\node_modules\@anthropic-ai\claude-code\bin\claude.exe"   %*"#;
        let dp0 = Path::new(r"C:\Users\test\npm-global");
        let exe = dp0_exe_from_batch_line(line, dp0).expect("parse");
        assert_eq!(
            exe,
            dp0.join("node_modules")
                .join("@anthropic-ai")
                .join("claude-code")
                .join("bin")
                .join("claude.exe")
        );
    }

    #[test]
    fn dp0_exe_ignores_batch_directives() {
        let dp0 = Path::new(r"C:\shim");
        assert!(dp0_exe_from_batch_line("@ECHO off", dp0).is_none());
        assert!(dp0_exe_from_batch_line("SETLOCAL", dp0).is_none());
        assert!(dp0_exe_from_batch_line("CALL :find_dp0", dp0).is_none());
    }

    #[test]
    fn dp0_exe_handles_forward_slashes() {
        let line = r#""%dp0%/node_modules/@anthropic-ai/claude-code/bin/claude.exe" %*"#;
        let dp0 = Path::new("/tmp/npm-global");
        let exe = dp0_exe_from_batch_line(line, dp0).expect("parse");
        assert!(exe.ends_with("claude.exe"));
    }

    #[test]
    fn known_claude_exe_path_layout() {
        let dir = Path::new(r"C:\Users\test\npm-global");
        assert_eq!(
            known_claude_exe_beside_shim(dir),
            dir.join("node_modules")
                .join("@anthropic-ai")
                .join("claude-code")
                .join("bin")
                .join("claude.exe")
        );
    }

    #[test]
    fn unwrap_non_batch_is_identity() {
        let p = "/usr/local/bin/claude";
        assert_eq!(unwrap_windows_cli_shim(p), p);
    }
}
