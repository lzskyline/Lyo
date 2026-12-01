use specta::{specta, Type};
use std::sync::Arc;
use tauri_specta::{CollectedCommands, Commands};

#[derive(Debug, Clone, serde::Serialize, Type)]
pub struct HealthResponse {
    pub ok: bool,
}

#[specta]
fn health_ping() -> HealthResponse {
    HealthResponse { ok: true }
}

#[tauri::command(rename = "health_ping")]
fn health_ping_command() -> HealthResponse {
    health_ping()
}

pub fn typed_commands() -> Commands<tauri::Wry> {
    Commands(
        Arc::new(tauri::generate_handler![health_ping_command]),
        Arc::new(|types| CollectedCommands {
            functions: specta::function::collect_functions![health_ping](types),
            accessor_names: std::collections::BTreeMap::new(),
        }),
    )
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri_specta::Builder::<tauri::Wry>::new().commands(typed_commands());
    let result = tauri::Builder::default()
        .invoke_handler(builder.invoke_handler())
        .run(tauri::generate_context!());
    if let Err(error) = result {
        eprintln!("{error}");
    }
}
