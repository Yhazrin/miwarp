use crate::agent::adapter::{self, AdapterSettings};
use crate::models::AgentRuntimeKind;

/// Build the command + args for a given agent (pipe-exec mode, not stream session)
pub fn build_agent_command(
    agent: &str,
    prompt: &str,
    settings: &AdapterSettings,
    print: bool,
    conversation_id: Option<&str>,
) -> Result<(String, Vec<String>), String> {
    build_pipe_command(agent, prompt, settings, print, conversation_id, &[])
}

pub fn build_pipe_command(
    agent: &str,
    prompt: &str,
    settings: &AdapterSettings,
    print: bool,
    conversation_id: Option<&str>,
    images: &[&str],
) -> Result<(String, Vec<String>), String> {
    log::debug!(
        "[spawn] build_agent_command: agent={}, print={}, model={:?}, perm={:?}, allowed={}, disallowed={}",
        agent, print, settings.model, settings.permission_mode, settings.allowed_tools.len(), settings.disallowed_tools.len()
    );
    match agent {
        "claude" => {
            let mut args: Vec<String> = vec![];
            if print {
                args.push("--print".to_string());
            }

            args.extend(adapter::build_settings_args(settings, print));

            if !prompt.is_empty() {
                args.push(prompt.to_string());
            }
            Ok(("claude".to_string(), args))
        }
        "mimo" | "mimocode" => {
            let mut args: Vec<String> = vec![
                "run".to_string(),
                "--format".to_string(),
                "json".to_string(),
            ];

            if let Some(ref m) = settings.model {
                if !m.is_empty() {
                    args.push("--model".into());
                    args.push(m.clone());
                }
            }

            if let Some(ref perm) = settings.permission_mode {
                match perm.as_str() {
                    "bypassPermissions" | "auto" => {
                        args.push("--dangerously-skip-permissions".into());
                    }
                    _ => {}
                }
            }

            if !prompt.is_empty() {
                args.push(prompt.to_string());
            }

            let binary =
                crate::agent::runtime::RuntimeConfig::resolve_binary(&AgentRuntimeKind::MiMoCode);
            Ok((binary, args))
        }
        "codex" => {
            let resume =
                conversation_id.filter(|id| !id.is_empty() && !settings.no_session_persistence);
            let mut args = vec!["exec".to_string()];
            if resume.is_some() {
                args.push("resume".into());
            }
            args.extend(["--json".into(), "--skip-git-repo-check".into()]);
            if settings.no_session_persistence {
                args.push("--ephemeral".into());
            }
            if let Some(model) = settings.model.as_ref().filter(|m| !m.is_empty()) {
                args.extend(["--model".into(), model.clone()]);
            }
            if let Some(effort) = settings.effort.as_ref().filter(|v| !v.is_empty()) {
                args.extend([
                    "-c".into(),
                    format!("model_reasoning_effort={}", serde_json::json!(effort)),
                ]);
            }
            for path in images {
                args.extend(["--image".into(), (*path).to_owned()]);
            }
            // End option parsing before user-controlled text or thread names.
            args.push("--".into());
            if let Some(id) = resume {
                args.push(id.to_owned());
            }
            args.push(prompt.to_owned());
            Ok(("codex".into(), args))
        }
        "opencode" => {
            let mut args: Vec<String> = vec![
                "run".to_string(),
                "--format".to_string(),
                "json".to_string(),
            ];
            if let Some(ref m) = settings.model {
                if !m.is_empty() {
                    args.push("--model".to_string());
                    args.push(m.clone());
                }
            }
            if matches!(
                settings.permission_mode.as_deref(),
                Some("bypassPermissions" | "auto")
            ) {
                args.push("--dangerously-skip-permissions".to_string());
            }
            if let Some(session_id) = conversation_id.filter(|id| !id.is_empty()) {
                args.push("--session".to_string());
                args.push(session_id.to_string());
            }
            if !prompt.is_empty() {
                args.push(prompt.to_string());
            }
            Ok(("opencode".to_string(), args))
        }
        _ => Err(format!(
            "Unsupported agent: {}. Supported: claude, mimo, codex, opencode, cursor",
            agent
        )),
    }
}

/// Build CLI args for a session-mode spawn (stream-json or similar).
/// Used by session_actor and spawn_cli_process.
pub fn build_session_args(
    runtime_kind: &AgentRuntimeKind,
    settings: &AdapterSettings,
    session_id: Option<&str>,
    is_new: bool,
) -> Result<Vec<String>, String> {
    match runtime_kind {
        AgentRuntimeKind::ClaudeCode => {
            let mut args: Vec<String> = vec![
                "--output-format".into(),
                "stream-json".into(),
                "--input-format".into(),
                "stream-json".into(),
                "--verbose".into(),
                "--permission-prompt-tool".into(),
                "stdio".into(),
            ];

            if !is_new {
                if let Some(sid) = session_id {
                    args.push("--resume".into());
                    args.push(sid.into());
                }
            }

            args.extend(adapter::build_settings_args(settings, false));
            if settings.include_partial_messages {
                args.push("--include-partial-messages".into());
            }

            Ok(args)
        }
        AgentRuntimeKind::MiMoCode => {
            let mut args: Vec<String> = vec!["run".into(), "--format".into(), "json".into()];

            if !is_new {
                if let Some(sid) = session_id {
                    args.push("--session".into());
                    args.push(sid.into());
                }
            }

            if let Some(ref m) = settings.model {
                if !m.is_empty() {
                    args.push("--model".into());
                    args.push(m.clone());
                }
            }

            if let Some(ref perm) = settings.permission_mode {
                match perm.as_str() {
                    "bypassPermissions" | "auto" => {
                        args.push("--dangerously-skip-permissions".into());
                    }
                    _ => {}
                }
            }

            Ok(args)
        }
        AgentRuntimeKind::Codex | AgentRuntimeKind::OpenCode => Err(format!(
            "{} does not support session_actor mode",
            runtime_kind
        )),
        AgentRuntimeKind::Cursor => Ok(
            crate::agent::control_plane::adapters::cursor::build_cursor_session_args(
                settings,
                if is_new { None } else { session_id },
            ),
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn codex_resume_uses_explicit_thread_and_per_invocation_options() {
        let mut settings = AdapterSettings {
            model: Some("model-x".into()),
            effort: Some("high".into()),
            ..Default::default()
        };
        let (_, args) = build_pipe_command(
            "codex",
            "--help",
            &settings,
            true,
            Some("thread-1"),
            &["a b.png", "2.jpg"],
        )
        .unwrap();
        assert_eq!(
            args,
            [
                "exec",
                "resume",
                "--json",
                "--skip-git-repo-check",
                "--model",
                "model-x",
                "-c",
                r#"model_reasoning_effort="high""#,
                "--image",
                "a b.png",
                "--image",
                "2.jpg",
                "--",
                "thread-1",
                "--help"
            ]
        );
        settings.no_session_persistence = true;
        let (_, args) =
            build_agent_command("codex", "new", &settings, true, Some("thread-1")).unwrap();
        assert!(args.iter().any(|s| s == "--ephemeral"));
        assert!(!args
            .iter()
            .any(|s| matches!(s.as_str(), "resume" | "thread-1")));
    }

    #[test]
    fn opencode_new_turn_builds_json_command() {
        let settings = AdapterSettings {
            model: Some("anthropic/claude-sonnet-4".to_string()),
            permission_mode: Some("auto".to_string()),
            ..Default::default()
        };

        let (command, args) =
            build_agent_command("opencode", "hello", &settings, true, None).unwrap();

        assert_eq!(command, "opencode");
        assert_eq!(
            args,
            vec![
                "run",
                "--format",
                "json",
                "--model",
                "anthropic/claude-sonnet-4",
                "--dangerously-skip-permissions",
                "hello",
            ]
        );
    }

    #[test]
    fn opencode_resume_uses_persisted_session() {
        let settings = AdapterSettings::default();
        let (_, args) =
            build_agent_command("opencode", "continue", &settings, true, Some("ses_123")).unwrap();

        assert_eq!(
            args,
            vec![
                "run",
                "--format",
                "json",
                "--session",
                "ses_123",
                "continue"
            ]
        );
    }

    #[test]
    fn opencode_is_rejected_from_session_actor_path() {
        let error = build_session_args(
            &AgentRuntimeKind::OpenCode,
            &AdapterSettings::default(),
            None,
            true,
        )
        .unwrap_err();
        assert!(error.contains("does not support session_actor"));
    }
}
