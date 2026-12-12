/**
 * Bus event dispatch functions extracted from SessionStore.
 *
 * Contains applyEvent, _createReduceCtx, _commitReduceCtx,
 * applyEventBatch, applyEventBatchAsync, buildSnapshotFromEvents.
 *
 * @module bus-event-dispatch
 */
import type { BusEvent, HookEvent, TimelineEntry, RunStatus, TaskRun } from "$lib/types";
import { dbg } from "$lib/utils/debug";
import { yieldToMain } from "$lib/utils/yield";
import { type SessionPhase, type UsageState, type TurnUsage } from "../types";
import type { ReduceCtx } from "../reducers/types";
import { beginHistorySoundMute, endHistorySoundMute } from "$lib/services/sound-feedback-service";
import { finalizeSnapshotCtxTools, finalizeTimelineForDeadSession } from "./snapshot-manager";
import { runReduce, type ReduceStore } from "./event-handlers";

// ── Store interface ──

export interface BusEventDispatchAPI {
  // Fields
  run: TaskRun | null;
  timeline: TimelineEntry[];
  tools: HookEvent[];
  streamingText: string;
  thinkingText: string;
  model: string;
  usage: UsageState;
  turnUsages: TurnUsage[];
  phase: SessionPhase;
  error: string;
  ralphLoop: {
    active: boolean;
    prompt?: string;
    iteration: number;
    maxIterations?: number;
    completionPromise?: string | null;
    startedAt?: string;
    reason: string | null;
  } | null;
  _seenMessageIds: Set<string>;
  _seenToolIds: Set<string>;
  _lastProcessedSeq: number;
  _lastReduceEventType: string;
  _toolTlIndex: Map<string, number>;
  _toolHeIndex: Map<string, number>;
  _needsIdleHealthCheck: boolean;

  // Getters
  readonly useStreamSession: boolean;

  // Methods
  _setPhase(to: SessionPhase): void;
  _clearSpawnTimeout(): void;
  _clearResponseTimeout(): void;
  _runIdleHealthCheckIfNeeded(): void;
}

/** Legacy desktop events have no cursor; only numbered events can be duplicates. */
function sequence(event: BusEvent): number {
  return (event as BusEvent & { _seq?: number })._seq ?? 0;
}

function shouldReduce(event: BusEvent, cursor: number): boolean {
  if (event.type === "attention_changed" || event.type === "runtime_health_changed") return false;
  const seq = sequence(event);
  return seq <= 0 || seq > cursor;
}

export function applyEventImpl(store: BusEventDispatchAPI, ev: BusEvent): void {
  if (!store.run || !("run_id" in ev) || ev.run_id !== store.run.id) return;
  const previous = store._lastProcessedSeq;
  if (!shouldReduce(ev, previous)) return;
  store._lastReduceEventType = ev.type;
  // Idle snapshotting reads the cursor from inside the reducer.
  store._lastProcessedSeq = Math.max(previous, sequence(ev));
  try {
    runReduce(ev, null, store as unknown as ReduceStore, false);
  } catch (error) {
    store._lastProcessedSeq = previous;
    throw error;
  }
  store._runIdleHealthCheckIfNeeded();
}

// ── _createReduceCtx ──

export function createReduceCtxImpl(store: BusEventDispatchAPI): ReduceCtx {
  const batchTlIndex = new Map<string, number>();
  for (let i = 0; i < store.timeline.length; i++) {
    const e = store.timeline[i];
    if (e.kind === "tool" && !batchTlIndex.has(e.id)) batchTlIndex.set(e.id, i);
  }
  const batchHeIndex = new Map<string, number>();
  for (let i = 0; i < store.tools.length; i++) {
    const tid = (store.tools[i] as Record<string, unknown>).tool_use_id as string | undefined;
    if (tid && !batchHeIndex.has(tid)) batchHeIndex.set(tid, i);
  }
  return {
    tl: [...store.timeline],
    he: [...store.tools],
    streamText: store.streamingText,
    thinkingText: store.thinkingText,
    model: store.model,
    phase: store.phase,
    usage: { ...store.usage },
    error: store.error,
    seenMessageIds: new Set(store._seenMessageIds),
    seenToolIds: new Set(store._seenToolIds),
    runStatus: null,
    sessionId: null,
    isStream: store.useStreamSession,
    turnUsages: [...store.turnUsages],
    toolTlIndex: batchTlIndex,
    toolHeIndex: batchHeIndex,
  };
}

// ── _commitReduceCtx ──

export function commitReduceCtxImpl(
  store: BusEventDispatchAPI,
  ctx: ReduceCtx,
  replayOnly: boolean,
): void {
  // If the session ended, resolve any leftover incomplete tools
  const runStatus = ctx.runStatus ?? store.run?.status;
  const sessionDead =
    runStatus === "stopped" || runStatus === "completed" || runStatus === "failed";
  if (sessionDead) {
    const finalized = finalizeTimelineForDeadSession(ctx.tl);
    if (finalized) ctx.tl = finalized;
  }

  store.timeline = ctx.tl;
  store.tools = ctx.he;
  store.streamingText = ctx.streamText;
  store.thinkingText = ctx.thinkingText;
  store.model = ctx.model;
  store.usage = ctx.usage;
  store.turnUsages = ctx.turnUsages;
  store._seenMessageIds = ctx.seenMessageIds;
  store._seenToolIds = ctx.seenToolIds;
  store._toolTlIndex = ctx.toolTlIndex;
  store._toolHeIndex = ctx.toolHeIndex;
  // Always clear timeouts on batch commit — even replayOnly batches can carry
  // terminal run_state events that should cancel pending spawn/response timers.
  store._clearSpawnTimeout();
  store._clearResponseTimeout();
  if (!replayOnly) {
    store._setPhase(ctx.phase);
    store.error = ctx.error;
    if ((ctx.runStatus || ctx.sessionId) && store.run) {
      const updates: Partial<TaskRun> = {};
      if (ctx.runStatus) updates.status = ctx.runStatus as RunStatus;
      if (ctx.sessionId) {
        dbg("store", "batch: updating session_id", {
          old: store.run.session_id,
          new: ctx.sessionId,
        });
        updates.session_id = ctx.sessionId;
      }
      store.run = { ...store.run, ...updates };
    }
  }

  if (store.ralphLoop?.active && replayOnly) {
    store.ralphLoop = { ...store.ralphLoop, active: false, reason: "interrupted" };
    dbg("store", "ralph loop marked interrupted after replay");
  }
}

/** Sync frames, yielded history and inactive panes share the same cursor rule. */
function reduceRange(
  store: BusEventDispatchAPI,
  events: BusEvent[],
  ctx: ReduceCtx | null,
  replayOnly: boolean,
  cursor: number,
  start = 0,
  end = events.length,
): number {
  for (let i = start; i < end; i++) {
    const ev = events[i];
    if (!shouldReduce(ev, cursor)) continue;
    store._lastReduceEventType = ev.type;
    runReduce(ev, ctx, store as unknown as ReduceStore, replayOnly);
    cursor = Math.max(cursor, sequence(ev));
  }
  return cursor;
}

function isTopLevelDelta(event: BusEvent): boolean {
  return (
    (event.type === "message_delta" || event.type === "thinking_delta") && !event.parent_tool_use_id
  );
}

export function applyEventBatchImpl(
  store: BusEventDispatchAPI,
  events: BusEvent[],
  opts?: { replayOnly?: boolean },
): number {
  const start = performance.now();
  const replayOnly = opts?.replayOnly ?? false;
  const cursor = store._lastProcessedSeq;
  if (!events.some((ev) => shouldReduce(ev, cursor))) return 0;
  // Token-only frames never update history, indexes or usage. Keep their
  // identities stable so Svelte does not invalidate the whole timeline.
  const streamOnly = !replayOnly && events.every(isTopLevelDelta);
  const ctx = streamOnly ? null : createReduceCtxImpl(store);
  const next = reduceRange(store, events, ctx, replayOnly, cursor);
  if (ctx) commitReduceCtxImpl(store, ctx, replayOnly);
  else store._clearSpawnTimeout();
  store._lastProcessedSeq = next;
  store._runIdleHealthCheckIfNeeded();
  return performance.now() - start;
}

export async function applyEventBatchAsyncImpl(
  store: BusEventDispatchAPI,
  events: BusEvent[],
  opts: { replayOnly?: boolean; isStale?: () => boolean } = {},
): Promise<number | null> {
  if (opts.isStale?.()) return null;
  beginHistorySoundMute();
  try {
    const start = performance.now();
    const replayOnly = opts.replayOnly ?? false;
    const ctx = createReduceCtxImpl(store);
    let cursor = store._lastProcessedSeq;
    const chunk = 200;
    for (let i = 0; i < events.length; i += chunk) {
      if (opts.isStale?.()) return null;
      const end = Math.min(i + chunk, events.length);
      cursor = reduceRange(store, events, ctx, replayOnly, cursor, i, end);
      if (events.length > 500 && end < events.length) await yieldToMain();
    }
    if (opts.isStale?.()) return null;
    commitReduceCtxImpl(store, ctx, replayOnly);
    store._lastProcessedSeq = cursor;
    // Health checks are live-only; a historic idle must not finalize the
    // next message on the first live frame following replay.
    store._needsIdleHealthCheck = false;
    return performance.now() - start;
  } finally {
    endHistorySoundMute();
  }
}

/** The caller supplies a fresh, unconnected store, never the foreground store. */
export function buildSnapshotFromEventsImpl(
  projection: BusEventDispatchAPI,
  run: TaskRun,
  events: BusEvent[],
): { timeline: TimelineEntry[]; tools: HookEvent[]; turnUsages: TurnUsage[] } {
  projection.run = run;
  const ctx = createReduceCtxImpl(projection);
  ctx.isStream = run.execution_path === "session_actor";
  ctx.model = run.model ?? "";
  ctx.phase = "idle";
  const ownEvents = events.filter((ev) => !("run_id" in ev) || !ev.run_id || ev.run_id === run.id);
  reduceRange(projection, ownEvents, ctx, true, 0);
  finalizeSnapshotCtxTools(ctx, run.status);
  return { timeline: ctx.tl, tools: ctx.he, turnUsages: ctx.turnUsages };
}
