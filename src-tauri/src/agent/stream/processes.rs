//! A pipe turn owns its child and readers. Other commands can cancel, never
//! remove or wait on another turn's child, even during a rapid stop/restart.
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use tokio::sync::watch;

pub type ProcessMap = Arc<Mutex<HashMap<String, watch::Sender<bool>>>>;

pub fn new_process_map() -> ProcessMap {
    ProcessMap::default()
}

pub(crate) struct PipeTurn {
    map: ProcessMap,
    run_id: String,
    cancel: watch::Receiver<bool>,
}

impl PipeTurn {
    pub(crate) fn reserve(map: &ProcessMap, run_id: &str) -> Result<Self, String> {
        let (tx, cancel) = watch::channel(false);
        let mut slots = map.lock().unwrap();
        if slots.contains_key(run_id) {
            return Err(format!("Pipe turn already active for run {run_id}"));
        }
        slots.insert(run_id.into(), tx);
        Ok(Self {
            map: map.clone(),
            run_id: run_id.into(),
            cancel,
        })
    }

    pub(super) async fn cancelled(&mut self) {
        let _ = self.cancel.wait_for(|stopped| *stopped).await;
    }
}

impl Drop for PipeTurn {
    fn drop(&mut self) {
        self.map.lock().unwrap().remove(&self.run_id);
    }
}

pub async fn stop_process(map: &ProcessMap, run_id: &str) -> bool {
    let Some(tx) = map.lock().unwrap().get(run_id).cloned() else {
        return false;
    };
    let _ = tx.send(true);
    // A new turn must not start until the old readers and terminal writes finish.
    tx.closed().await;
    true
}

pub(crate) async fn stop_all(map: &ProcessMap) {
    let turns: Vec<_> = map.lock().unwrap().values().cloned().collect();
    for turn in &turns {
        let _ = turn.send(true);
    }
    for turn in turns {
        turn.closed().await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn cancellation_drains_only_the_reserved_turn() {
        let map = new_process_map();
        let mut old = PipeTurn::reserve(&map, "a").unwrap();
        let other = PipeTurn::reserve(&map, "b").unwrap();
        assert!(PipeTurn::reserve(&map, "a").is_err());
        let finishing = tokio::spawn(async move { old.cancelled().await });
        assert!(stop_process(&map, "a").await);
        finishing.await.unwrap();
        let _new = PipeTurn::reserve(&map, "a").unwrap();
        assert!(!*other.cancel.borrow());
    }
}
