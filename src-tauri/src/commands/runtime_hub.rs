use crate::agent::control_plane::config_transaction::{
    ConfigTransactionPreview, ConfigTransactionResult,
};
use crate::agent::control_plane::{
    ConfigWatchEvent, RuntimeControlPlane, RuntimeControlPlaneList, RuntimeHubDiagnoseResponse,
    RuntimeHubHealthResponse,
};
use serde::Serialize;
use serde_json::Value;
use std::sync::Arc;
use tauri::{AppHandle, Emitter, State};

#[derive(Clone)]
pub struct RuntimeControlPlaneState(pub Arc<RuntimeControlPlane>);

impl Default for RuntimeControlPlaneState {
    fn default() -> Self {
        Self(Arc::new(RuntimeControlPlane::new()))
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeConfigWatchPayload {
    pub event: ConfigWatchEvent,
}

async fn on_worker<T: Send + 'static>(
    state: &RuntimeControlPlaneState,
    op: impl FnOnce(&RuntimeControlPlane) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    let plane = state.0.clone();
    tokio::task::spawn_blocking(move || op(&plane))
        .await
        .map_err(|e| format!("runtime task failed: {e}"))?
}

#[tauri::command]
pub async fn runtime_hub_list(
    state: State<'_, RuntimeControlPlaneState>,
    force: Option<bool>,
) -> Result<RuntimeControlPlaneList, String> {
    on_worker(&state, move |plane| Ok(plane.list(force.unwrap_or(false)))).await
}

#[tauri::command]
pub async fn runtime_hub_health(
    state: State<'_, RuntimeControlPlaneState>,
    runtime_id: String,
    force: Option<bool>,
) -> Result<RuntimeHubHealthResponse, String> {
    on_worker(&state, move |plane| {
        plane.health(&runtime_id, force.unwrap_or(false))
    })
    .await
}

#[tauri::command]
pub async fn runtime_hub_diagnose(
    state: State<'_, RuntimeControlPlaneState>,
    runtime_id: String,
) -> Result<RuntimeHubDiagnoseResponse, String> {
    on_worker(&state, move |plane| plane.diagnose(&runtime_id)).await
}

#[tauri::command]
pub async fn runtime_hub_set_default(
    state: State<'_, RuntimeControlPlaneState>,
    runtime_id: String,
) -> Result<String, String> {
    on_worker(&state, move |plane| plane.set_default(&runtime_id)).await
}

#[tauri::command]
pub async fn runtime_hub_preview_config(
    state: State<'_, RuntimeControlPlaneState>,
    runtime_id: String,
    patch: Value,
) -> Result<ConfigTransactionPreview, String> {
    on_worker(&state, move |plane| {
        plane.preview_config(&runtime_id, patch)
    })
    .await
}

#[tauri::command]
pub async fn runtime_hub_apply_config(
    state: State<'_, RuntimeControlPlaneState>,
    runtime_id: String,
    patch: Value,
) -> Result<ConfigTransactionResult, String> {
    on_worker(&state, move |plane| plane.apply_config(&runtime_id, patch)).await
}

#[tauri::command]
pub fn runtime_hub_start_config_watch(
    app: AppHandle,
    state: State<'_, RuntimeControlPlaneState>,
    runtime_id: String,
) -> Result<u64, String> {
    let app_handle = app.clone();
    let runtime_id_for_cb = runtime_id.clone();
    state.0.watch_config(
        &runtime_id,
        Arc::new(move |event| {
            let payload = RuntimeConfigWatchPayload { event };
            let _ = app_handle.emit("runtime-config-changed", payload);
            let _ = runtime_id_for_cb;
        }),
    )
}

#[tauri::command]
pub fn runtime_hub_stop_config_watch(
    state: State<'_, RuntimeControlPlaneState>,
    runtime_id: String,
) -> Result<bool, String> {
    Ok(state.0.unwatch_config(&runtime_id))
}
