/**
 * Session state machine phases.
 * Replaces the 3-boolean combo: running x sending x sessionStarted.
 */
export type SessionPhase =
  | "empty" // No run loaded
  | "loading" // Loading run data
  | "ready" // Run loaded, waiting for user input
  | "spawning" // Process being created
  | "running" // Agent processing a turn
  | "idle" // Turn complete, waiting for next message
  | "completed" // Session ended normally
  | "failed" // Session ended with error
  | "stopped" // User stopped session
  | "cached" // Loaded from IDB snapshot; CLI not yet spawned (lazy resume)
  | "stale_cached" // Snapshot hit but seq may be behind; background catchup pending
  | "syncing"; // Background getBusEvents(lastSeq) in progress

export interface UsageState {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  cost: number;
  modelUsage?: Record<string, import("$lib/types").ModelUsageEntry>;
  contextWindowUsedPercentage?: number;
  contextWindowRemainingPercentage?: number;
  durationApiMs?: number;
}

/** Per-turn token usage snapshot (appended on each usage_update event). */
export interface TurnUsage {
  /** Matches ToolActivity's turnIndex (number of user_messages seen before this usage_update). */
  turnIndex: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  cost: number;
  durationApiMs?: number;
  /** Wall-clock duration for this turn (from result event's duration_ms). */
  durationMs?: number;
}

export const ACTIVE_PHASES: readonly string[] = ["spawning", "running"];
export const TERMINAL_PHASES: readonly string[] = [
  "completed",
  "failed",
  "stopped",
  "error",
  "cached",
  "stale_cached",
];

/** Run statuses that are still actively executing and should block sidebar delete. */
export const DELETE_BLOCKED_RUN_STATUSES: readonly string[] = ["pending", "running"];

/** Whether a run can be deleted from the sidebar right now. */
export function canDeleteRun(status: string): boolean {
  return !DELETE_BLOCKED_RUN_STATUSES.includes(status);
}
export const SESSION_ALIVE_PHASES: readonly string[] = [
  "spawning",
  "running",
  "idle",
  "cached",
  "stale_cached",
  "syncing",
];

/**
 * Valid phase transitions. Used by assertTransition() in dev mode
 * to catch illegal state changes early.
 *
 * Key = source phase, Value = set of allowed target phases.
 * Any transition not listed here will trigger a console.warn in dev.
 */
const VALID_TRANSITIONS: Record<SessionPhase, Set<SessionPhase>> = {
  empty: new Set(["loading", "ready", "spawning"]),
  loading: new Set([
    "ready",
    "running",
    "completed",
    "failed",
    "stopped",
    "empty",
    "cached",
    "stale_cached",
    "idle",
  ]),
  ready: new Set([
    "spawning",
    "running",
    "empty",
    "loading",
    "idle",
    // loadRun may briefly land on ready before an idle snapshot promotes to cached
    "cached",
    "stale_cached",
  ]),
  spawning: new Set(["running", "failed", "stopped", "idle", "empty", "loading"]),
  running: new Set(["idle", "completed", "failed", "stopped", "empty", "loading"]),
  idle: new Set(["running", "spawning", "completed", "failed", "stopped", "empty", "loading"]),
  completed: new Set([
    "empty",
    "loading",
    "spawning",
    "running",
    "ready",
    "cached",
    "stale_cached",
  ]),
  failed: new Set(["empty", "loading", "spawning", "ready", "running", "cached", "stale_cached"]),
  // Allow running/idle after stopped when a replacement actor resumes the same run
  // (old actor teardown may emit stopped just before spawning on the wire).
  stopped: new Set([
    "empty",
    "loading",
    "spawning",
    "ready",
    "running",
    "idle",
    "cached",
    "stale_cached",
  ]),
  cached: new Set([
    "empty",
    "loading",
    "ready",
    "spawning",
    "running",
    "idle",
    "syncing",
    "stale_cached",
  ]),
  stale_cached: new Set([
    "empty",
    "loading",
    "ready",
    "spawning",
    "running",
    "idle",
    "syncing",
    "cached",
  ]),
  syncing: new Set([
    "idle",
    "running",
    "completed",
    "failed",
    "cached",
    "stale_cached",
    "empty",
    "loading",
  ]),
};

/**
 * Dev-mode guard: warns on invalid phase transitions.
 * No-op in production. Silent on identity transitions (from === to).
 */
export function assertTransition(from: SessionPhase, to: SessionPhase): void {
  if (from === to) return;
  const allowed = VALID_TRANSITIONS[from];
  if (!allowed || !allowed.has(to)) {
    console.warn(`[ocv:phase] invalid transition: ${from} → ${to}`, new Error().stack);
  }
}

/**
 * Returns true when the transition from `from` to `to` is allowed by the
 * phase state machine. Used by TransportController.setPhase to block
 * invalid transitions in production (assertTransition only warns).
 */
export function isTransitionValid(from: SessionPhase, to: SessionPhase): boolean {
  if (from === to) return true;
  const allowed = VALID_TRANSITIONS[from];
  return !!allowed && allowed.has(to);
}

/** Returns a warning string if the run's error matches context-full patterns, or null if safe to resume. */
export function getResumeWarning(
  run: { error_message?: string; result_subtype?: string } | null,
): string | null {
  if (!run) return null;

  const classified = classifyError(run.result_subtype, run.error_message);

  switch (classified.category) {
    case "context_limit":
      return "This session's context may be too large to resume. Consider using Fork instead, which starts a fresh context.";
    case "budget_limit":
      return "This session hit the budget limit. Resuming will continue spending. Consider adjusting max_budget_usd in settings.";
    case "tool_issue":
      // Special case: structured output retries
      if (run.result_subtype?.toLowerCase() === "error_max_structured_output_retries") {
        return "This session failed due to structured output validation retries. The JSON schema may need adjustment.";
      }
      return null;
    default:
      return null;
  }
}

// ── Error classification ──

export type ErrorCategory =
  | "context_limit"
  | "budget_limit"
  | "auth_issue"
  | "server_issue"
  | "session_timeout"
  | "tool_issue"
  | "unknown";

export interface ClassifiedError {
  category: ErrorCategory;
  canRetry: boolean;
  /** Fork is recommended at classification level; UI should also guard on session_id existence. */
  canFork: boolean;
  /** Settings route to link, or empty string. */
  settingsLink: string;
}

/**
 * Classify an error by result_subtype prefix and/or error message text.
 * Uses prefix matching so future CLI subtypes are auto-bucketed.
 */
export function classifyError(subtype?: string, errorMsg?: string): ClassifiedError {
  const s = (subtype ?? "").toLowerCase();

  // Category 1: context / turn limits
  if (s.startsWith("error_input_too_long") || s.startsWith("error_max_turns")) {
    return { category: "context_limit", canRetry: false, canFork: true, settingsLink: "" };
  }

  // Category 2: budget limits
  if (s.startsWith("error_max_budget")) {
    return { category: "budget_limit", canRetry: false, canFork: false, settingsLink: "/settings" };
  }

  // Category 3: auth issues
  if (s.startsWith("error_api_key") || s.startsWith("error_auth")) {
    return { category: "auth_issue", canRetry: false, canFork: false, settingsLink: "/settings" };
  }

  // Category 4: server / transient issues
  if (
    s.startsWith("error_rate_limit") ||
    s.startsWith("error_overloaded") ||
    s.startsWith("error_model") ||
    s.startsWith("error_timeout") ||
    s.startsWith("error_network")
  ) {
    return { category: "server_issue", canRetry: true, canFork: false, settingsLink: "" };
  }

  // Category 5: tool / permission issues
  if (
    s.startsWith("error_permission") ||
    s.startsWith("error_tool") ||
    s.startsWith("error_structured_output")
  ) {
    return { category: "tool_issue", canRetry: false, canFork: false, settingsLink: "" };
  }

  // Subtype is an error_* but doesn't match known categories — unknown
  if (s.startsWith("error_")) {
    return { category: "unknown", canRetry: true, canFork: false, settingsLink: "" };
  }

  // No subtype or non-error subtype: try text matching on errorMsg
  const msg = (errorMsg ?? "").toLowerCase();

  if (
    /input is too long|prompt is too long|too many tokens|context window|max_tokens|token limit/i.test(
      msg,
    )
  ) {
    return { category: "context_limit", canRetry: false, canFork: true, settingsLink: "" };
  }
  if (/budget|max_budget/i.test(msg)) {
    return { category: "budget_limit", canRetry: false, canFork: false, settingsLink: "/settings" };
  }
  if (/api.?key|auth|401|403/i.test(msg)) {
    return { category: "auth_issue", canRetry: false, canFork: false, settingsLink: "/settings" };
  }
  if (/session timeout|hard timeout|process killed/i.test(msg)) {
    return { category: "session_timeout", canRetry: true, canFork: false, settingsLink: "" };
  }
  if (/rate.?limit|overloaded|timeout|network|connection|60s/i.test(msg)) {
    return { category: "server_issue", canRetry: true, canFork: false, settingsLink: "" };
  }

  return { category: "unknown", canRetry: true, canFork: false, settingsLink: "" };
}

/** Whether a finished run can be resumed/continued/forked. */
/** Structural prerequisites for resume (conversation identity + execution path + phase). */
export function canResumeStructurally(
  run: {
    session_id?: string;
    status?: string;
    execution_path?: string;
    conversation_ref?: { kind: string; id: string };
  } | null,
  phase: string,
): boolean {
  const hasRef = run?.conversation_ref != null || !!run?.session_id;
  if (!hasRef) return false;
  // Resume UI currently only implemented for session_actor
  const path = run?.execution_path ?? (run?.session_id ? "session_actor" : null);
  if (path !== "session_actor") return false;
  if (ACTIVE_PHASES.includes(phase)) return false;
  return TERMINAL_PHASES.includes(phase);
}

/**
 * Whether a run can be resumed RIGHT NOW (structural + current settings).
 * Use in contexts that have access to current agent settings (chat page, layout).
 */
export function canResumeNow(
  run: Parameters<typeof canResumeStructurally>[0],
  phase: string,
  currentNoSessionPersistence: boolean,
): boolean {
  if (currentNoSessionPersistence) return false;
  return canResumeStructurally(run, phase);
}

/** @deprecated Use canResumeStructurally or canResumeNow. Alias kept for backward compat. */
export const canResumeRun = canResumeStructurally;
