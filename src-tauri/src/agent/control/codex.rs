//! Query the installed CLI, not a hard-coded or third-party model catalog.
//! Only initialize and model/list are sent; no thread, turn or config write.
use super::{augmented_path, fallback_cli_info_for, PROCESS_TIMEOUT};
use crate::models::{AgentRuntimeKind, CliInfo, CliInfoError, CliModelInfo};
use crate::process_ext::HideConsole;
use serde_json::{json, Value};
use std::{collections::HashSet, process::Stdio};
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncWrite, AsyncWriteExt, BufReader, Lines};
use tokio::process::Command;

pub(super) async fn get_info() -> Result<CliInfo, CliInfoError> {
    tokio::time::timeout(PROCESS_TIMEOUT, probe())
        .await
        .map_err(|_| CliInfoError {
            code: "timeout".into(),
            message: "Codex model/list timed out".into(),
        })?
        .map_err(|e| CliInfoError {
            code: "codex_model_list".into(),
            message: e.to_string(),
        })
}

async fn probe() -> std::io::Result<CliInfo> {
    let mut child = Command::new("codex")
        .env("PATH", augmented_path())
        .args(["app-server", "--listen", "stdio://"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .hide_console()
        .kill_on_drop(true)
        .spawn()?;
    let mut stdin = child.stdin.take().expect("piped stdin");
    let mut lines = BufReader::new(child.stdout.take().expect("piped stdout")).lines();
    let result = catalog(&mut stdin, &mut lines).await;
    drop(stdin);
    let _ = child.kill().await;
    result
}

async fn request(
    stdin: &mut (impl AsyncWrite + Unpin),
    lines: &mut Lines<impl AsyncBufRead + Unpin>,
    id: u32,
    method: &str,
    params: Value,
) -> std::io::Result<Value> {
    let mut bytes = serde_json::to_vec(&json!({"id":id, "method":method, "params":params}))?;
    bytes.push(b'\n');
    stdin.write_all(&bytes).await?;
    stdin.flush().await?;
    while let Some(line) = lines.next_line().await? {
        let mut message: Value = serde_json::from_str(&line)?;
        if message["id"] != id || message.get("method").is_some() {
            continue; // unrelated notification or server request
        }
        if let Some(result) = message.get_mut("result") {
            return Ok(result.take());
        }
        return Err(std::io::Error::other(format!(
            "Codex rejected {method} ({})",
            message["error"]["code"]
        )));
    }
    Err(std::io::Error::other(format!(
        "Codex closed before {method}"
    )))
}

async fn catalog(
    stdin: &mut (impl AsyncWrite + Unpin),
    lines: &mut Lines<impl AsyncBufRead + Unpin>,
) -> std::io::Result<CliInfo> {
    request(
        stdin,
        lines,
        1,
        "initialize",
        json!({
            "clientInfo": {"name":"miwarp", "title":"MiWarp", "version":env!("CARGO_PKG_VERSION")}
        }),
    )
    .await?;
    stdin.write_all(b"{\"method\":\"initialized\"}\n").await?;

    let mut info = fallback_cli_info_for(&AgentRuntimeKind::Codex);
    let mut params = json!({"includeHidden":false, "limit":100});
    let mut cursors = HashSet::new();
    for id in 2.. {
        let result = request(stdin, lines, id, "model/list", params.clone()).await?;
        let entries = result["data"]
            .as_array()
            .ok_or_else(|| std::io::Error::other("Missing model/list data"))?;
        for entry in entries {
            let Some(model) = parse_model(entry) else {
                continue;
            };
            if entry["isDefault"] == true {
                info.current_model = Some(model.value.clone());
            }
            if !info.models.iter().any(|m| m.value == model.value) {
                info.models.push(model);
            }
        }
        let Some(next) = result["nextCursor"].as_str().filter(|s| !s.is_empty()) else {
            break;
        };
        if !cursors.insert(next.to_owned()) {
            return Err(std::io::Error::other("Repeated model/list cursor"));
        }
        params["cursor"] = next.into();
    }
    if info.models.is_empty() {
        return Err(std::io::Error::other("Codex returned no visible models"));
    }
    Ok(info)
}

fn parse_model(entry: &Value) -> Option<CliModelInfo> {
    if entry["hidden"] == true {
        return None;
    }
    let name = entry["model"].as_str().filter(|m| !m.is_empty())?;
    let levels: Vec<_> = entry["supportedReasoningEfforts"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|option| option["reasoningEffort"].as_str().map(str::to_owned))
        .collect();
    Some(CliModelInfo {
        value: name.into(),
        display_name: entry["displayName"].as_str().unwrap_or(name).into(),
        description: entry["description"].as_str().unwrap_or_default().into(),
        supports_effort: Some(!levels.is_empty()),
        supported_effort_levels: Some(levels),
        default_effort: entry["defaultReasoningEffort"].as_str().map(str::to_owned),
        supports_adaptive_thinking: None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn catalog_follows_cursors_and_preserves_runtime_efforts() {
        let response = concat!(
            "{\"id\":1,\"result\":{}}\n",
            "{\"method\":\"notification\"}\n",
            "{\"id\":2,\"result\":{\"data\":[{\"model\":\"hidden\",\"hidden\":true},{\"model\":\"first\"}],\"nextCursor\":\"p2\"}}\n",
            "{\"id\":3,\"result\":{\"data\":[{\"model\":\"first\"},{\"model\":\"next\",\"isDefault\":true,\"defaultReasoningEffort\":\"dynamic\",\"supportedReasoningEfforts\":[{\"reasoningEffort\":\"dynamic\"}]}]}}\n"
        );
        let mut writes = Vec::new();
        let info = catalog(&mut writes, &mut response.as_bytes().lines())
            .await
            .unwrap();
        assert_eq!(info.models.len(), 2);
        assert_eq!(info.current_model.as_deref(), Some("next"));
        assert_eq!(info.models[0].supports_effort, Some(false));
        assert_eq!(
            info.models[1].supported_effort_levels.as_ref().unwrap(),
            &["dynamic"]
        );
        assert_eq!(info.models[1].default_effort.as_deref(), Some("dynamic"));
        let calls: Vec<Value> = String::from_utf8(writes)
            .unwrap()
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect();
        assert_eq!(calls.len(), 4);
        assert_eq!(calls[3]["params"]["cursor"], "p2");
    }

    #[tokio::test]
    #[ignore = "requires an installed Codex CLI"]
    async fn installed_catalog() {
        let info = get_info().await.unwrap();
        println!(
            "Codex: {} visible models, {} with effort selection",
            info.models.len(),
            info.models
                .iter()
                .filter(|m| m.supports_effort == Some(true))
                .count()
        );
        assert!(!info.models.is_empty());
    }
}
