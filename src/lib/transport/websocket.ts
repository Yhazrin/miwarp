/** JSON-RPC facade. WsConnection owns socket lifetime; the registries
 * below survive reconnects only where required by the wire protocol. */
import { WsConnection } from "./ws-connection";
import { dbg, dbgWarn } from "$lib/utils/debug";
import { getInvokeTimeoutMs, type Transport } from "./contract";
import {
  ConnectionState,
  DisposedError,
  NotConnectedError,
  type ConnectionStateListener,
  type ConnectionStateValue,
} from "./connection-state";
import { RequestRegistry, type RpcError } from "./request-registry";
import { RunSubscriptions } from "./run-subscriptions";
import { ChunkAssembler } from "./chunk-assembler";
import { systemTimers, type TimerApi } from "./timer-api";

export interface WsTransportOptions {
  /** Custom WebSocket factory for testing */
  wsFactory?: (url: string) => WebSocket;
  /** Custom timer functions for testing */
  timers?: TimerApi;
}

export class WsTransport implements Transport {
  private readonly connection: WsConnection;
  private readonly requests: RequestRegistry;
  private readonly subscriptions = new RunSubscriptions();
  private readonly chunks: ChunkAssembler;
  private listeners = new Map<string, Set<(payload: unknown) => void>>();

  constructor(options: WsTransportOptions = {}) {
    const timers = options.timers ?? systemTimers;
    this.requests = new RequestRegistry(timers);
    this.chunks = new ChunkAssembler({ timers });
    this.chunks.onComplete = (assembled) => this.routeMessage(assembled);
    this.connection = new WsConnection(options.wsFactory ?? ((url) => new WebSocket(url)), timers, {
      opened: () => this.resubscribeAll(),
      message: (raw) => this.handleRawMessage(raw),
      disconnected: (error, generation) => {
        this.requests.rejectAll(error, generation);
        this.chunks.clear();
      },
    });
  }

  /** Backward-compatible property for existing diagnostics/tests. */
  get connectionState(): ConnectionStateValue {
    return this.connection.machine.state;
  }

  getConnectionState(): ConnectionStateValue {
    return this.connection.machine.state;
  }

  onConnectionStateChange(listener: ConnectionStateListener): () => void {
    return this.connection.machine.subscribe(listener);
  }

  // ---------------------------------------------------------------------------
  // Run subscriptions (delegate to RunSubscriptions)
  // ---------------------------------------------------------------------------

  private resubscribeAll(): void {
    const runs = this.subscriptions.getAll();
    if (runs.length === 0) return;
    dbg("transport", "ws.resubscribeAll", { count: runs.length });
    for (const { runId, lastSeq } of runs) {
      this.connection.send({
        id: this.requests.allocateId(),
        method: "_subscribe",
        params: { run_id: runId, last_seq: lastSeq },
      });
    }
  }

  subscribeRun(runId: string, lastSeq = 0, ownerId?: string): void {
    const result = this.subscriptions.subscribe(runId, lastSeq, ownerId);
    dbg("transport", "ws.subscribeRun", { runId, ownerId, ...result });
    if (result.shouldSendSubscribe && this.connection.open) {
      this.connection.send({
        id: this.requests.allocateId(),
        method: "_subscribe",
        params: { run_id: runId, last_seq: result.lastSeq },
      });
    }
  }

  unsubscribeRun(runId: string, ownerId?: string): void {
    const wasLast = this.subscriptions.unsubscribe(runId, ownerId);
    if (!wasLast) return;
    dbg("transport", "ws.unsubscribeRun", { runId });
    if (this.connection.open) {
      this.connection.send({
        id: this.requests.allocateId(),
        method: "_unsubscribe",
        params: { run_id: runId },
      });
    }
  }

  // ---------------------------------------------------------------------------
  // Message routing
  // ---------------------------------------------------------------------------

  private handleRawMessage(raw: string): void {
    // Try chunk assembly first
    try {
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(raw);
      } catch {
        dbgWarn("transport", "ws.invalidJson", { raw: raw.slice(0, 200) });
        return;
      }
      if (this.chunks.handleMessage(msg)) return;
      this.routeParsedMessage(msg);
    } catch (e) {
      // Never let a parse/handler error kill the connection
      dbgWarn("transport", "ws.handleMessageError", { error: e });
    }
  }

  private routeMessage(raw: string): void {
    try {
      const msg = JSON.parse(raw);
      this.routeParsedMessage(msg);
    } catch (e) {
      dbgWarn("transport", "ws.routeMessageError", { error: e });
    }
  }

  private routeParsedMessage(msg: Record<string, unknown>): void {
    // Response to a pending request
    if (typeof msg.id === "string") {
      if (msg.error) {
        const rpcError: RpcError =
          typeof msg.error === "object" && msg.error !== null
            ? {
                message: String((msg.error as Record<string, unknown>).message ?? msg.error),
                code: (msg.error as Record<string, unknown>).code as number | undefined,
                data: (msg.error as Record<string, unknown>).data,
              }
            : { message: String(msg.error) };
        this.requests.rejectWithError(msg.id, rpcError);
      } else {
        this.requests.resolve(msg.id, msg.result);
      }
      return;
    }

    // Server push event
    if (typeof msg.event === "string") {
      this.handlePushEvent(msg);
    }
  }

  private handlePushEvent(msg: Record<string, unknown>): void {
    const event = msg.event as string;
    const payload = msg.payload;
    const seq = typeof msg.seq === "number" ? msg.seq : undefined;
    const runId = typeof msg.run_id === "string" ? (msg.run_id as string) : undefined;

    // Handle _full_reload
    if (event === "_full_reload") {
      const reloadRunId = typeof msg.run_id === "string" ? msg.run_id : undefined;
      if (reloadRunId) {
        dbgWarn("transport", "ws._full_reload", { reloadRunId });
        this.subscriptions.resetSeq(reloadRunId);
        const handlers = this.listeners.get("_full_reload");
        if (handlers) {
          for (const handler of handlers) handler({ run_id: reloadRunId });
        }
      }
      return;
    }

    // Track sequence checkpoint
    if (seq !== undefined && runId) {
      this.subscriptions.updateSeq(runId, seq);
    }

    // Inject _seq into bus-event payloads
    if (event === "bus-event" && seq !== undefined && payload && typeof payload === "object") {
      (payload as Record<string, unknown>)._seq = seq;
    }

    const handlers = this.listeners.get(event);
    if (handlers) {
      for (const handler of handlers) {
        try {
          handler(payload);
        } catch (e) {
          dbgWarn("transport", "ws.handlerError", { event, error: e });
        }
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Transport interface
  // ---------------------------------------------------------------------------

  async invoke<T>(
    cmd: string,
    args?: Record<string, unknown>,
    options?: { timeoutMs?: number },
  ): Promise<T> {
    await this.connection.connect();

    if (this.connection.machine.state !== ConnectionState.Open) {
      throw new NotConnectedError();
    }

    const id = this.requests.allocateId();
    const generation = this.connection.machine.generation;
    const timeoutMs = options?.timeoutMs ?? getInvokeTimeoutMs(cmd);
    const effectiveTimeout = timeoutMs > 0 ? timeoutMs : 5 * 60 * 1000;

    dbg("transport", "ws.invoke", { cmd, id, timeoutMs: effectiveTimeout, generation });

    const { promise } = this.requests.register<T>(id, generation, effectiveTimeout);

    try {
      this.connection.send({ id, method: cmd, params: args ?? {} });
    } catch (error) {
      this.requests.reject(id, error instanceof Error ? error : new Error(String(error)));
    }

    return promise;
  }

  async listen<T>(event: string, handler: (payload: T) => void): Promise<() => void> {
    if (this.connectionState === ConnectionState.Disposed) throw new DisposedError();
    dbg("transport", "ws.listen", { event });

    let handlers = this.listeners.get(event);
    if (!handlers) {
      handlers = new Set();
      this.listeners.set(event, handlers);
    }

    const typedHandler = handler as (payload: unknown) => void;
    handlers.add(typedHandler);

    this.connection.connect().catch((e) => {
      dbgWarn("transport", "ws.listen.connectFailed", { event, error: e });
    });

    return () => {
      const h = this.listeners.get(event);
      if (h) {
        h.delete(typedHandler);
        if (h.size === 0) this.listeners.delete(event);
      }
    };
  }

  isDesktop(): boolean {
    return false;
  }

  fileAssetUrl(path: string): string {
    // Browser / web fallback — no Tauri runtime so the asset protocol is
    // unavailable. The web server is expected to expose the same files
    // under `/_asset/<path>` (mounted by the same dev server that serves
    // the SPA). The caller may still choose to fetch + object-URL.
    return `/_asset/${path.replace(/^\/+/, "")}`;
  }

  // ---------------------------------------------------------------------------
  // Desktop-only API surface (browser stub).
  //
  // Web mode has no Tauri runtime and no native plugins. The contract requires
  // these methods so callers can reach them through `getTransport()` without
  // branching on adapter type — they just gate calls with `isDesktop()`.
  // `shellOpen` keeps a graceful browser fallback; the rest throw because
  // there's no sensible web equivalent.
  // ---------------------------------------------------------------------------

  async getAppVersion(): Promise<string> {
    return "";
  }

  async getCurrentWindow(): Promise<never> {
    throw new Error("getCurrentWindow: desktop-only API not available in browser mode");
  }

  async getCurrentWebviewWindow(): Promise<never> {
    throw new Error("getCurrentWebviewWindow: desktop-only API not available in browser mode");
  }

  async loadWebviewModule(): Promise<never> {
    throw new Error("loadWebviewModule: desktop-only API not available in browser mode");
  }

  async loadDpiModule(): Promise<never> {
    throw new Error("loadDpiModule: desktop-only API not available in browser mode");
  }

  async openDialog(_options?: Record<string, unknown>): Promise<never> {
    throw new Error("openDialog: desktop-only API not available in browser mode");
  }

  async saveDialog(_options?: Record<string, unknown>): Promise<never> {
    throw new Error("saveDialog: desktop-only API not available in browser mode");
  }

  async shellOpen(path: string): Promise<void> {
    // Best-effort browser fallback so callers like ElicitationDialog can
    // treat `shellOpen` as the universal "open URL" path.
    if (typeof window !== "undefined" && typeof window.open === "function") {
      window.open(path, "_blank", "noopener,noreferrer");
    }
  }

  // ---------------------------------------------------------------------------
  // Disposal
  // ---------------------------------------------------------------------------

  dispose(): void {
    this.connection.dispose();
    this.subscriptions.dispose();
    this.chunks.dispose();
    this.listeners.clear();
  }
}
