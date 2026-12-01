// Events to the UI and modal prompts answered by the UI.

use crate::AppState;
use serde_json::{json, Map, Value};
use tauri::{AppHandle, Emitter};
use tokio::sync::oneshot;

pub fn emit(app: &AppHandle, event: &str, payload: Value) {
    let _ = app.emit(event, payload);
}

// Ask the user something through a modal in the UI. Resolves to the field values, or None (cancel).
pub async fn prompt(app: &AppHandle, state: &AppState, spec: Value) -> Option<Map<String, Value>> {
    let id = crate::store::new_id();
    let (tx, rx) = oneshot::channel();
    state.prompts.lock().unwrap().insert(id.clone(), tx);
    emit(app, "ui:prompt", json!([id, spec]));
    match rx.await {
        Ok(Value::Object(m)) => Some(m),
        _ => None,
    }
}

pub fn reply(state: &AppState, id: &str, result: Value) {
    if let Some(tx) = state.prompts.lock().unwrap().remove(id) {
        let _ = tx.send(result);
    }
}

pub fn cancel_all(state: &AppState) {
    for (_, tx) in state.prompts.lock().unwrap().drain() {
        let _ = tx.send(Value::Null);
    }
}
