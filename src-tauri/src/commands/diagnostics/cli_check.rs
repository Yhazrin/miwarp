use crate::agent::control_plane::adapter::{parse_version_line, probe_output};
use crate::models::{CliCheckResult, LocalProxyStatus};

async fn probe_version(agent: String, binary: String) -> Result<CliCheckResult, String> {
    let path =
        tokio::task::spawn_blocking(move || crate::agent::claude_stream::which_binary(&binary))
            .await
            .map_err(|error| error.to_string())?;
    let version = match path.as_deref() {
        Some(found) => probe_output(found, &["--version"], 10_000)
            .await
            .ok()
            .filter(|out| out.status.success())
            .and_then(|out| parse_version_line(&String::from_utf8_lossy(&out.stdout))),
        None => None,
    };
    Ok(CliCheckResult {
        agent,
        found: path.is_some(),
        path,
        version,
    })
}

#[tauri::command]
pub async fn check_agent_cli(agent: String) -> Result<CliCheckResult, String> {
    let binary = match agent.as_str() {
        "claude" => "claude",
        "codex" => "codex",
        "mimo" | "mimocode" => "mimo",
        "opencode" => "opencode",
        "cursor" => "agent",
        _ => return Err(format!("Unknown agent: {}", agent)),
    };

    probe_version(agent, binary.into()).await
}

/// Multi-source detection for known CLI tools. Unlike `check_cli_binary`
/// (which only probes `which <name>`), this dispatches to a per-tool
/// detector that knows about the tool's install channels — Spotlight for
/// macOS apps, `dpkg -l` for Linux packages, etc. — so we don't miss
/// DMG-installed tools like CC-Switch that aren't on `PATH`.
///
/// Currently only CC-Switch has a dedicated detector; other tools fall
/// through to the generic PATH probe.
#[tauri::command]
pub async fn detect_cli_tool(tool_id: String) -> Result<DetectCliToolResult, String> {
    let mut info = super::cli_inventory::detect_local_tool(&tool_id).await?;
    match super::cli_inventory::latest_version(&tool_id, &info).await {
        Ok(version) => info.latest_version = Some(version),
        Err(error) => info.check_error = Some(error),
    }
    Ok(info)
}

/// Tool-agnostic install descriptor returned by `detect_cli_tool`. Mirrors
/// `cli_update::InstallInfo` but with snake_case fields the frontend can
/// consume directly.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct DetectCliToolResult {
    pub tool_id: String,
    pub found: bool,
    pub version: Option<String>,
    pub install_method: String,
    pub install_path: Option<String>,
    pub latest_version: Option<String>,
    pub check_error: Option<String>,
}

/// Probe an arbitrary CLI binary by name. Unlike `check_agent_cli`, this is
/// not tied to the MiWarp "agent" abstraction (e.g. `claude`/`codex`) — it's a
/// generic `which <name>` + `<name> --version` probe used by the CLI update
/// registry for tools like `CC-Switch` that aren't session agents.
///
/// Prefer `detect_cli_tool` for known tool IDs — it knows about non-PATH
/// install channels.
#[tauri::command]
pub async fn check_cli_binary(name: String) -> Result<CliCheckResult, String> {
    probe_version(name.clone(), name).await
}

// ── Local proxy detection ──

pub(super) async fn detect_proxy_inner(proxy_id: &str, base_url: &str) -> LocalProxyStatus {
    log::debug!(
        "[diagnostics] detect_local_proxy: proxy_id={}, base_url={}",
        proxy_id,
        base_url
    );
    let client = match reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(2))
        .no_proxy() // Local services must be reached directly, never via system proxy
        .build()
    {
        Ok(c) => c,
        Err(e) => {
            log::debug!(
                "[diagnostics] detect_local_proxy: client build failed: {}",
                e
            );
            return LocalProxyStatus {
                proxy_id: proxy_id.to_string(),
                running: false,
                needs_auth: false,
                base_url: base_url.to_string(),
                error: Some(format!("HTTP client build failed: {}", e)),
            };
        }
    };
    let url = format!("{}/v1/models", base_url.trim_end_matches('/'));
    match client.get(&url).send().await {
        Ok(resp) => {
            let status = resp.status().as_u16();
            // Any HTTP response = service is running (connection succeeded).
            // 401/403 = running but needs auth. All others = running normally.
            let needs_auth = status == 401 || status == 403;
            log::debug!(
                "[diagnostics] detect_local_proxy result: proxy_id={}, running=true, status={}, needs_auth={}",
                proxy_id,
                status,
                needs_auth
            );
            LocalProxyStatus {
                proxy_id: proxy_id.to_string(),
                running: true,
                needs_auth,
                base_url: base_url.to_string(),
                error: None,
            }
        }
        Err(e) => {
            log::debug!(
                "[diagnostics] detect_local_proxy result: proxy_id={}, running=false, err={}",
                proxy_id,
                e
            );
            LocalProxyStatus {
                proxy_id: proxy_id.to_string(),
                running: false,
                needs_auth: false,
                base_url: base_url.to_string(),
                error: Some(e.to_string()),
            }
        }
    }
}
