use crate::agent::cli_update::CliInstallMethod;
use crate::models::UpdateCliResult;
use crate::process_ext::HideConsole;

/// Updates the installation actually selected by PATH; never creates a parallel
/// npm copy when a native or Homebrew upgrade fails.
#[tauri::command]
pub async fn update_claude_cli() -> Result<UpdateCliResult, String> {
    update_managed_cli("claude-code", "@anthropic-ai/claude-code").await
}

#[tauri::command]
pub async fn update_codex_cli() -> Result<UpdateCliResult, String> {
    update_managed_cli("codex", "@openai/codex").await
}

#[tauri::command]
pub async fn update_mimo_cli() -> Result<UpdateCliResult, String> {
    update_managed_cli("mimo", "@mimo-ai/cli").await
}

async fn update_managed_cli(id: &str, package: &str) -> Result<UpdateCliResult, String> {
    let info = super::cli_inventory::detect_local_tool(id).await?;
    if !info.found || info.install_method == "npm" {
        return run_npm_global_install(package, info.install_path.as_deref()).await;
    }
    let path = info.install_path.as_deref().ok_or("Missing CLI path")?;
    match info.install_method.as_str() {
        "native" => {
            let args: &[&str] = if id == "claude-code" { &["update"] } else { &["upgrade", "--method", "curl"] };
            execute_update(path, args).await
        }
        "brew_cask" => {
            #[cfg(target_os = "macos")]
            {
                let resolved = std::fs::canonicalize(path).map_err(|e| e.to_string())?;
                let resolved = resolved.to_string_lossy();
                let cask = super::cli_inventory::cask_name(&resolved).ok_or("Unrecognized Homebrew cask")?;
                run_cask_upgrade(cask, id).await
            }
            #[cfg(not(target_os = "macos"))]
            { Err("Homebrew cask updates require macOS".into()) }
        }
        _ => Err(format!("Cannot identify the installer for {path}. Use this tool's installation documentation to update it.")),
    }
}

async fn execute_update(program: &str, args: &[&str]) -> Result<UpdateCliResult, String> {
    let mut command = tokio::process::Command::new(program);
    command
        .args(args)
        .env("PATH", crate::agent::claude_stream::augmented_path())
        .stdin(std::process::Stdio::null())
        .hide_console()
        .kill_on_drop(true);
    let output = tokio::time::timeout(std::time::Duration::from_secs(300), command.output())
        .await
        .map_err(|_| {
            "CLI update timed out after 5 minutes; check the installed version before retrying"
                .to_string()
        })?
        .map_err(|e| format!("Failed to start {program}: {e}"))?;
    Ok(UpdateCliResult {
        success: output.status.success(),
        stdout: String::from_utf8_lossy(&output.stdout).into(),
        stderr: String::from_utf8_lossy(&output.stderr).into(),
    })
}

/// One-click update for CC-Switch. Multi-source dispatch:
/// 1. Detect current install method via `cli_update::detect_ccswitch()`.
/// 2. If installed via Homebrew Cask (macOS): `brew upgrade --cask cc-switch`.
/// 3. Otherwise: fetch the latest GitHub release, pick the platform-matching
///    asset, download it, and install via the appropriate channel
///    (DMG hdiutil on macOS, `.deb` dpkg on Debian, AppImage on portable
///    Linux, MSI on Windows).
/// 4. If the tool isn't installed at all, the same GitHub release flow
///    performs the first-time install — the user gets a true one-click
///    experience regardless of the channel.
#[tauri::command]
pub async fn update_ccswitch() -> Result<UpdateCliResult, String> {
    use crate::agent::cli_update::{
        detect_ccswitch, get_github_latest_release, install_from_release, pick_release_asset,
        CliInstallMethod,
    };

    let info = tokio::task::spawn_blocking(detect_ccswitch)
        .await
        .map_err(|e| e.to_string())?;
    log::info!(
        "[diagnostics] update_ccswitch: detected found={} method={:?} version={:?} path={:?}",
        info.found,
        info.method,
        info.version,
        info.install_path
    );

    // (1) Brew-installed copy has its own fast path.
    if info.found && info.method == CliInstallMethod::BrewCask {
        #[cfg(target_os = "macos")]
        {
            return run_cask_upgrade("cc-switch", "cc-switch").await;
        }
        #[cfg(not(target_os = "macos"))]
        {
            return Err(
                "Brew Cask install detected but we're not on macOS — please use the GitHub release"
                    .to_string(),
            );
        }
    }

    // (2) GitHub release auto-install covers DMG, .deb, AppImage, MSI, and
    //     first-time installs.
    let release = get_github_latest_release("farion1231", "cc-switch")
        .await
        .map_err(|e| {
            format!(
                "Failed to fetch CC-Switch release info from GitHub: {} \
                 (you can update manually at https://github.com/farion1231/cc-switch/releases/latest)",
                e
            )
        })?;
    let asset = pick_release_asset(&release).ok_or_else(|| {
        format!(
            "No CC-Switch release asset matches this platform ({}-{}). \
             Download manually at https://github.com/farion1231/cc-switch/releases/tag/{}",
            std::env::consts::OS,
            std::env::consts::ARCH,
            release.tag_name
        )
    })?;

    // (3) Pick the install method. If we already detected one (Dmg on macOS,
    //     Deb on Debian, etc.), honor it; otherwise fall back to the asset
    //     filename extension so first-time installs work without detection.
    let method = if info.found {
        info.method
    } else {
        install_method_for_asset(&asset.name)
    };

    let install_path = install_from_release(asset, method, "CC-Switch")
        .await
        .map_err(|e| {
            format!(
                "CC-Switch download succeeded but install failed: {}. \
                 You can install manually from {}",
                e, asset.browser_download_url
            )
        })?;

    Ok(UpdateCliResult {
        success: true,
        stdout: format!(
            "Installed CC-Switch {} to {}",
            release.tag_name, install_path
        ),
        stderr: String::new(),
    })
}

/// Choose an install method for a freshly downloaded release asset. Used
/// when `detect_ccswitch` reports `found = false` (first-time install).
/// Matches on the asset filename extension — DMG / .deb / .AppImage / .msi.
fn install_method_for_asset(asset_name: &str) -> CliInstallMethod {
    let lower = asset_name.to_lowercase();
    if lower.ends_with(".dmg") {
        CliInstallMethod::Dmg
    } else if lower.ends_with(".deb") {
        CliInstallMethod::Deb
    } else if lower.ends_with(".rpm") {
        CliInstallMethod::Rpm
    } else if lower.ends_with(".appimage") {
        CliInstallMethod::AppImage
    } else if lower.ends_with(".msi") {
        CliInstallMethod::Msi
    } else {
        CliInstallMethod::Unknown
    }
}

/// Unified dispatcher: route by tool_id so the UI only needs one command.
/// Mirrors the per-tool commands above for callers that prefer a single entry point.
#[tauri::command]
pub async fn run_cli_update(tool_id: String) -> Result<UpdateCliResult, String> {
    static UPDATE_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _guard = UPDATE_LOCK
        .try_lock()
        .map_err(|_| "Another CLI update is already running".to_string())?;
    match tool_id.as_str() {
        "claude-code" | "claude" => update_claude_cli().await,
        "codex" => update_codex_cli().await,
        "mimo" | "mimocode" => update_mimo_cli().await,
        "ccswitch" | "cc-switch" => update_ccswitch().await,
        other => Err(format!(
            "Unknown tool_id '{}'; expected one of: claude-code, codex, mimo, ccswitch",
            other
        )),
    }
}

/// Shared npm-install helper used by the per-tool update commands above.
/// Locates `npm` cross-platform (preferring `.cmd`/`.exe` on Windows to avoid
/// error 193 from bare `npm`), runs `npm install -g <pkg>`, and returns the
/// captured output. On a non-zero exit, surfaces stderr in the error message.
async fn run_npm_global_install(
    pkg: &str,
    installed_path: Option<&str>,
) -> Result<UpdateCliResult, String> {
    let npm_name = if cfg!(windows) { "npm.cmd" } else { "npm" };
    let sibling = installed_path
        .and_then(|path| std::path::Path::new(path).parent())
        .map(|dir| dir.join(npm_name))
        .filter(|path| path.is_file());
    let npm = sibling
        .map(|path| path.to_string_lossy().into_owned())
        .or_else(|| crate::agent::claude_stream::which_binary(npm_name))
        .ok_or("npm is not installed. Install Node.js or use the tool's official installer.")?;
    execute_update(&npm, &["install", "-g", pkg]).await
}

/// Upgrade a detected Homebrew cask without changing installation channels.
#[cfg(target_os = "macos")]
async fn run_cask_upgrade(cask: &str, _log_label: &str) -> Result<UpdateCliResult, String> {
    let brew = crate::agent::claude_stream::which_binary("brew").ok_or("Homebrew was not found")?;
    execute_update(&brew, &["upgrade", "--cask", cask]).await
}
