use super::cli_check::DetectCliToolResult;
use crate::agent::claude_stream::which_binary;
use crate::agent::control_plane::adapter::probe_output;
use std::path::Path;
use std::time::Duration;

pub(super) fn install_method(resolved: &str) -> &'static str {
    let path = resolved.replace('\\', "/");
    if path.contains("/Caskroom/") {
        "brew_cask"
    } else if path.contains("/node_modules/") {
        "npm"
    } else if path.contains("/.local/share/claude/versions/") || path.contains("/.mimocode/bin/") {
        "native"
    } else {
        "unknown"
    }
}

pub(super) fn cask_name(path: &str) -> Option<&str> {
    let (_, rest) = path.split_once("/Caskroom/")?;
    let name = rest.split('/').next()?;
    match name {
        "claude-code" | "claude-code@latest" | "codex" | "cc-switch" => Some(name),
        _ => None,
    }
}

pub(super) async fn detect_local_tool(id: &str) -> Result<DetectCliToolResult, String> {
    if id == "ccswitch" || id == "cc-switch" {
        let info = tokio::task::spawn_blocking(crate::agent::cli_update::detect_ccswitch)
            .await
            .map_err(|e| e.to_string())?;
        return Ok(DetectCliToolResult {
            tool_id: id.into(),
            found: info.found,
            version: info.version,
            install_method: info.method.as_str().into(),
            install_path: info.install_path,
            latest_version: None,
            check_error: None,
        });
    }
    let binary = match id {
        "claude-code" | "claude" => "claude",
        "codex" => "codex",
        "mimo" | "mimocode" => "mimo",
        _ => return Err(format!("Unknown CLI tool: {id}")),
    };
    let path = tokio::task::spawn_blocking(move || {
        which_binary(binary).or_else(|| {
            if binary != "mimo" {
                return None;
            }
            which_binary("mimocode").or_else(|| {
                let path = crate::agent::runtime::resolve_mimo_binary();
                Path::new(&path).is_file().then_some(path)
            })
        })
    })
    .await
    .map_err(|e| e.to_string())?;
    let mut info = DetectCliToolResult {
        tool_id: id.into(),
        found: path.is_some(),
        version: None,
        install_method: "unknown".into(),
        install_path: path.clone(),
        latest_version: None,
        check_error: None,
    };
    if let Some(path) = path {
        let resolved = std::fs::canonicalize(&path).unwrap_or_else(|_| path.clone().into());
        info.install_method = install_method(&resolved.to_string_lossy()).into();
        match probe_output(&path, &["--version"], 10_000).await {
            Ok(output) if output.status.success() => {
                let raw = String::from_utf8_lossy(&output.stdout).trim().to_string();
                if !raw.is_empty() {
                    info.version = Some(raw);
                }
            }
            Ok(output) => {
                info.check_error = Some(String::from_utf8_lossy(&output.stderr).trim().to_string())
            }
            Err(error) => info.check_error = Some(error),
        }
    }
    Ok(info)
}

pub(super) async fn latest_version(id: &str, info: &DetectCliToolResult) -> Result<String, String> {
    if id == "ccswitch" || id == "cc-switch" {
        return crate::agent::cli_update::get_github_latest_release("farion1231", "cc-switch")
            .await
            .map(|release| release.tag_name);
    }
    let package = match id {
        "claude-code" | "claude" => "@anthropic-ai/claude-code",
        "codex" => "@openai/codex",
        "mimo" | "mimocode" => "@mimo-ai/cli",
        _ => return Err(format!("Unknown CLI tool: {id}")),
    };
    let mut tag = "latest";
    let config = crate::storage::cli_config::load_cli_config();
    if id == "claude-code"
        && info.install_method == "native"
        && config.get("autoUpdatesChannel").and_then(|v| v.as_str()) == Some("stable")
    {
        tag = "stable";
    }
    let mut url = format!("https://registry.npmjs.org/{package}/{tag}");
    let field = "version";
    if info.install_method == "brew_cask" {
        let resolved = info
            .install_path
            .as_ref()
            .and_then(|path| std::fs::canonicalize(path).ok());
        if let Some(path) = resolved {
            if let Some(cask) = cask_name(&path.to_string_lossy()) {
                url = format!("https://formulae.brew.sh/api/cask/{cask}.json");
            }
        }
    }
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(12))
        .user_agent("miwarp-cli-update")
        .build()
        .map_err(|e| e.to_string())?;
    let data: serde_json::Value = client
        .get(url)
        .send()
        .await
        .map_err(|e| e.to_string())?
        .error_for_status()
        .map_err(|e| e.to_string())?
        .json()
        .await
        .map_err(|e| e.to_string())?;
    data.get(field)
        .and_then(|v| v.as_str())
        .filter(|v| !v.is_empty())
        .map(String::from)
        .ok_or_else(|| "Release response did not contain a version".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn identifies_the_resolved_installation_not_the_launcher() {
        assert_eq!(
            install_method("/opt/homebrew/Caskroom/codex/1.2.3/codex"),
            "brew_cask"
        );
        assert_eq!(
            install_method(
                "/Users/a/.nvm/versions/node/v22/lib/node_modules/@openai/codex/bin/codex.js"
            ),
            "npm"
        );
        assert_eq!(
            install_method("/Users/a/.local/share/claude/versions/2.1.0"),
            "native"
        );
        assert_eq!(install_method("/Users/a/.mimocode/bin/mimo"), "native");
        assert_eq!(install_method("/usr/local/bin/custom-wrapper"), "unknown");
        assert_eq!(
            cask_name("/opt/homebrew/Caskroom/claude-code@latest/2.1.0/claude"),
            Some("claude-code@latest")
        );
        assert_eq!(cask_name("/opt/homebrew/Caskroom/arbitrary/1/bin"), None);
    }
}
