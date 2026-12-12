use crate::models::{now_iso, BusEvent, RunEvent, RunEventType};
use std::collections::HashMap;
use std::fs::OpenOptions;
use std::io::Write;
use std::sync::{Arc, Mutex};

use super::core::{events_path, is_durable_event, recover_cursor, sync_events_dir, RunWriter};

#[derive(serde::Serialize)]
struct Envelope<'a> {
    _bus: bool,
    seq: u64,
    ts: &'a str,
    event: &'a BusEvent,
}

impl RunWriter {
    fn append(
        &mut self,
        record: &impl serde::Serialize,
        durable: bool,
        run_id: &str,
    ) -> Result<(), String> {
        // Write a whole row in one append. Readers see live, non-durable
        // tokens as well; only durability boundaries pay the cost of fsync.
        let mut line = serde_json::to_vec(record).map_err(|e| format!("serialize: {e}"))?;
        line.push(b'\n');
        self.file
            .write_all(&line)
            .map_err(|e| format!("write events.jsonl: {e}"))?;
        self.next_seq += 1;
        if durable {
            self.sync(run_id)?;
        }
        Ok(())
    }

    fn sync(&self, run_id: &str) -> Result<(), String> {
        self.file
            .sync_data()
            .map_err(|e| format!("sync_data events.jsonl: {e}"))?;
        sync_events_dir(&super::super::run_dir(run_id))
    }
}

pub struct EventWriter {
    inner: Mutex<HashMap<String, Arc<Mutex<RunWriter>>>>,
}

impl Default for EventWriter {
    fn default() -> Self {
        Self::new()
    }
}

impl EventWriter {
    pub fn new() -> Self {
        Self {
            inner: Mutex::new(HashMap::new()),
        }
    }

    /// Get or create the per-run writer shared by the CLI and event bus.
    /// Returns Err when the events file cannot be opened (invalid run_id path,
    /// permission, etc.) — never panics; callers must surface the error.
    fn get_or_create_run(&self, run_id: &str) -> Result<Arc<Mutex<RunWriter>>, String> {
        let mut map = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(existing) = map.get(run_id) {
            return Ok(existing.clone());
        }
        if map.len() >= 50 {
            map.retain(|_, v| Arc::strong_count(v) > 1);
        }
        let dir = super::super::run_dir(run_id);
        super::super::ensure_dir(&dir)
            .map_err(|e| format!("failed to open events.jsonl for run_id={run_id}: {e}"))?;
        let mut file = OpenOptions::new()
            .create(true)
            .read(true)
            .append(true)
            .open(events_path(run_id))
            .map_err(|e| format!("failed to open events.jsonl for run_id={run_id}: {e}"))?;
        let (next_seq, needs_separator) =
            recover_cursor(&mut file).map_err(|e| format!("read last events.jsonl record: {e}"))?;
        if needs_separator {
            file.write_all(b"\n")
                .map_err(|e| format!("terminate last record: {e}"))?;
        }
        let writer = Arc::new(Mutex::new(RunWriter { next_seq, file }));
        map.insert(run_id.to_string(), writer.clone());
        Ok(writer)
    }

    pub fn append_event(
        &self,
        run_id: &str,
        event_type: RunEventType,
        payload: serde_json::Value,
    ) -> Result<(), String> {
        let handle = self.get_or_create_run(run_id)?;
        let mut run = handle.lock().unwrap_or_else(|e| e.into_inner());
        let durable = matches!(event_type, RunEventType::User);
        let event = RunEvent {
            id: uuid::Uuid::new_v4().to_string()[..12].to_string(),
            task_id: run_id.to_owned(),
            seq: run.next_seq,
            event_type,
            payload,
            timestamp: now_iso(),
        };
        run.append(&event, durable, run_id)
    }

    fn write_inner(
        &self,
        run_id: &str,
        event: &BusEvent,
        ts: &str,
        durable: bool,
    ) -> Result<u64, String> {
        let handle = self.get_or_create_run(run_id)?;
        let mut run = handle.lock().unwrap_or_else(|e| e.into_inner());
        let seq = run.next_seq;
        run.append(
            &Envelope {
                _bus: true,
                seq,
                ts,
                event,
            },
            durable,
            run_id,
        )?;
        Ok(seq)
    }

    /// Atomically assign seq + write to events.jsonl (both under the same per-run lock).
    /// Returns `Err` if any step fails (dir creation, serialization, file I/O).
    pub fn write_bus_event(&self, run_id: &str, event: &BusEvent) -> Result<(), String> {
        log::trace!("[storage/events] write_bus_event: run_id={}", run_id);
        let durable = is_durable_event(event);
        let ts = now_iso();
        self.write_inner(run_id, event, &ts, durable).map(|_| ())
    }

    /// Like `write_bus_event` but uses a caller-supplied timestamp and returns the assigned seq.
    pub fn write_bus_event_with_ts(
        &self,
        run_id: &str,
        event: &BusEvent,
        ts: &str,
    ) -> Result<u64, String> {
        log::trace!(
            "[storage/events] write_bus_event_with_ts: run_id={}, ts={}",
            run_id,
            ts
        );
        let durable = is_durable_event(event);
        self.write_inner(run_id, event, ts, durable)
    }

    /// Force-flush all buffered data for a specific run to disk (fsync + dir-sync).
    /// Called on session end / run teardown to ensure no data stays in userspace buffers.
    pub fn flush_run(&self, run_id: &str) -> Result<(), String> {
        let run_arc = {
            let map = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            map.get(run_id).cloned()
        };
        if let Some(run_arc) = run_arc {
            let run = run_arc.lock().unwrap_or_else(|e| e.into_inner());
            run.sync(run_id)?;
        }
        Ok(())
    }
}
