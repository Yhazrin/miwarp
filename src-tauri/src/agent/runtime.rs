//! Runtime abstraction layer for agent backends.
//!
//! Provides `RuntimeConfig` — a unified configuration for spawning any agent
//! runtime (ClaudeCode, MiMoCode, Codex). The actual process spawning and
//! protocol parsing remain in their respective modules; this layer only
//! centralizes the "what to spawn" decision.

use crate::models::{AgentRuntimeKind, RuntimeProtocolKind};
use std::path::PathBuf;

/// Resolved configuration for spawning an agent runtime.
/// Built from RunMeta + settings; consumed by spawn functions.
#[derive(Debug, Clone)]
pub struct RuntimeConfig {
    /// Which agent runtime to use.
    pub kind: AgentRuntimeKind,
    /// Communication protocol.
    pub protocol: RuntimeProtocolKind,
    /// Binary path (resolved from settings or auto-detected).
    pub binary: String,
    /// Working directory.
    pub cwd: PathBuf,
    /// CLI arguments (excluding the binary itself).
    pub args: Vec<String>,
    /// Extra environment variables to inject.
    pub env: std::collections::HashMap<String, String>,
}

impl RuntimeConfig {
    /// Build a RuntimeConfig for ClaudeCode.
    pub fn claude_code(
        cwd: PathBuf,
        args: Vec<String>,
        env: std::collections::HashMap<String, String>,
    ) -> Self {
        Self {
            kind: AgentRuntimeKind::ClaudeCode,
            protocol: RuntimeProtocolKind::StreamJson,
            binary: "claude".to_string(),
            cwd,
            args,
            env,
        }
    }

    /// Build a RuntimeConfig for MiMoCode.
    pub fn mimo_code(
        cwd: PathBuf,
        binary: String,
        args: Vec<String>,
        env: std::collections::HashMap<String, String>,
    ) -> Self {
        Self {
            kind: AgentRuntimeKind::MiMoCode,
            protocol: RuntimeProtocolKind::StreamJson,
            binary,
            cwd,
            args,
            env,
        }
    }

    /// Build a RuntimeConfig for Codex.
    pub fn codex(
        cwd: PathBuf,
        args: Vec<String>,
        env: std::collections::HashMap<String, String>,
    ) -> Self {
        Self {
            kind: AgentRuntimeKind::Codex,
            protocol: RuntimeProtocolKind::Pipe,
            binary: "codex".to_string(),
            cwd,
            args,
            env,
        }
    }

    /// Build a RuntimeConfig for OpenCode's single-turn NDJSON execution path.
    pub fn open_code(
        cwd: PathBuf,
        args: Vec<String>,
        env: std::collections::HashMap<String, String>,
    ) -> Self {
        Self {
            kind: AgentRuntimeKind::OpenCode,
            protocol: RuntimeProtocolKind::StreamJson,
            binary: "opencode".to_string(),
            cwd,
            args,
            env,
        }
    }

    /// Resolve the binary path for a given runtime kind.
    pub fn resolve_binary(kind: &AgentRuntimeKind) -> String {
        match kind {
            AgentRuntimeKind::ClaudeCode => "claude".to_string(),
            AgentRuntimeKind::MiMoCode => resolve_mimo_binary(),
            AgentRuntimeKind::Codex => "codex".to_string(),
            AgentRuntimeKind::OpenCode => "opencode".to_string(),
            AgentRuntimeKind::Cursor => {
                crate::agent::control_plane::adapters::cursor::resolve_cursor_agent_binary()
                    .unwrap_or_else(|| "agent".to_string())
            }
        }
    }

    /// Resolve binary with optional custom path override.
    pub fn resolve_binary_with_override(
        kind: &AgentRuntimeKind,
        custom_path: Option<&str>,
    ) -> String {
        if let Some(path) = custom_path {
            if !path.is_empty() {
                return path.to_string();
            }
        }
        Self::resolve_binary(kind)
    }
}

/// Detect the mimo binary path.
/// Checks common locations in order:
/// 1. `mimo` on PATH
/// 2. `~/.mimocode/bin/mimo`
/// 3. `/opt/homebrew/bin/mimo`
pub fn resolve_mimo_binary() -> String {
    if let Some(path) = crate::agent::claude_stream::which_binary("mimo") {
        return path;
    }

    if let Ok(home) = std::env::var("HOME") {
        let mimo_path = PathBuf::from(home).join(".mimocode/bin/mimo");
        if mimo_path.exists() {
            return mimo_path.to_string_lossy().to_string();
        }
    }

    // Check /opt/homebrew/bin/mimo (macOS ARM)
    let brew_path = PathBuf::from("/opt/homebrew/bin/mimo");
    if brew_path.exists() {
        return brew_path.to_string_lossy().to_string();
    }

    // Fallback: assume it's on PATH
    "mimo".to_string()
}

/// Detect mimo version by running `mimo --version`.
pub fn detect_mimo_version(binary: &str) -> Option<String> {
    use crate::agent::control_plane::adapter::{parse_version_line, run_probe};
    run_probe(binary, &["--version"], 10_000)
        .ok()
        .and_then(|raw| parse_version_line(&raw))
}

/// Check if mimo is available on this system.
pub fn is_mimo_available() -> bool {
    detect_mimo_version(&resolve_mimo_binary()).is_some()
}
