import { dbgWarn } from "$lib/utils/debug";
import {
  AuthFailureError,
  ConnectionClosedError,
  ConnectionFailedError,
  ConnectionState,
  ConnectionStateMachine,
  ConnectionTimeoutError,
  DisposedError,
  NotConnectedError,
} from "./connection-state";
import type { TimerApi } from "./timer-api";

const CONNECT_TIMEOUT_MS = 10_000;
const RECONNECT_BASE_MS = 1_000;
const RECONNECT_MAX_MS = 30_000;

interface ConnectionHooks {
  opened(): void;
  message(data: string): void;
  disconnected(error: Error, generation: number): void;
}

function handshake() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((ok, fail) => {
    resolve = ok;
    reject = fail;
  });
  return { promise, resolve, reject };
}

/** A handshake, its timeout and the following backoff have one owner.
 * RPC correlation and run subscriptions are deliberately socket-independent. */
export class WsConnection {
  readonly machine = new ConnectionStateMachine();
  private socket: WebSocket | null = null;
  private pending: ReturnType<typeof handshake> | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private backoff = RECONNECT_BASE_MS;

  constructor(
    private readonly factory: (url: string) => WebSocket,
    private readonly timers: TimerApi,
    private readonly hooks: ConnectionHooks,
  ) {}

  get open(): boolean {
    return this.socket?.readyState === WebSocket.OPEN;
  }

  connect(): Promise<void> {
    if (this.pending) return this.pending.promise;
    switch (this.machine.state) {
      case ConnectionState.Disposed:
        return Promise.reject(new DisposedError());
      case ConnectionState.AuthFailed:
        return Promise.reject(new AuthFailureError(4401, "auth failed"));
      case ConnectionState.Open:
        return this.open ? Promise.resolve() : Promise.reject(new NotConnectedError());
    }
    this.cancelTimer();
    const attempt = handshake();
    this.pending = attempt;
    this.machine.transition(ConnectionState.Connecting);
    // A state listener can synchronously dispose the transport.
    if (this.pending !== attempt) return attempt.promise;
    let socket: WebSocket;
    try {
      const { protocol, host } = window.location;
      socket = this.factory((protocol === "https:" ? "wss://" : "ws://") + host + "/ws");
    } catch (cause) {
      this.disconnect(new ConnectionFailedError("Failed to create WebSocket", { cause }));
      return attempt.promise;
    }
    this.socket = socket;

    socket.onopen = () => {
      if (this.pending !== attempt) return;
      this.cancelTimer();
      this.backoff = RECONNECT_BASE_MS;
      try {
        this.hooks.opened();
      } catch (cause) {
        this.disconnect(new ConnectionFailedError("Resubscription failed", { cause }));
        return;
      }
      this.pending = null;
      this.machine.transition(ConnectionState.Open);
      attempt.resolve();
    };
    socket.onmessage = (ev) => {
      if (this.socket === socket) this.hooks.message(ev.data);
    };
    socket.onerror = () => {
      if (this.socket === socket)
        this.disconnect(new ConnectionFailedError("WebSocket connection error"));
    };
    socket.onclose = ({ code, reason }) => {
      if (this.socket !== socket) return;
      this.disconnect(
        code === 4401
          ? new AuthFailureError(code, reason)
          : new ConnectionClosedError(code, reason),
      );
    };
    this.timer = this.timers.setTimeout(() => {
      if (this.pending === attempt) this.disconnect(new ConnectionTimeoutError(CONNECT_TIMEOUT_MS));
    }, CONNECT_TIMEOUT_MS);
    return attempt.promise;
  }

  send(message: Record<string, unknown>): void {
    if (!this.socket || !this.open) throw new NotConnectedError();
    this.socket.send(JSON.stringify(message));
  }

  dispose(): void {
    if (this.machine.state !== ConnectionState.Disposed) this.disconnect(new DisposedError());
  }

  private disconnect(error: Error): void {
    this.cancelTimer();
    const socket = this.socket;
    this.socket = null;
    if (socket) {
      socket.onopen = socket.onclose = socket.onmessage = socket.onerror = null;
      socket.close();
    }
    this.pending?.reject(error);
    this.pending = null;
    const generation = this.machine.generation;
    this.hooks.disconnected(error, generation);
    if (error instanceof DisposedError) {
      this.machine.transition(ConnectionState.Disposed);
      return;
    }
    if (error instanceof AuthFailureError) {
      this.machine.transition(ConnectionState.AuthFailed);
      if (this.machine.state === ConnectionState.AuthFailed) {
        this.timer = this.timers.setTimeout(() => {
          window.location.href = "/login";
        }, 0);
      }
      return;
    }
    this.machine.transition(ConnectionState.Closed);
    if (!this.machine.canReconnect) return;
    this.machine.transition(ConnectionState.Reconnecting);
    if (this.machine.state !== ConnectionState.Reconnecting) return;
    this.timer = this.timers.setTimeout(() => {
      if (
        this.machine.generation !== generation ||
        this.machine.state !== ConnectionState.Reconnecting
      )
        return;
      this.timer = null;
      this.backoff = Math.min(this.backoff * 2, RECONNECT_MAX_MS);
      void this.connect().catch((error) => dbgWarn("transport", "ws.reconnectFailed", { error }));
    }, this.backoff);
  }

  private cancelTimer(): void {
    if (this.timer !== null) this.timers.clearTimeout(this.timer);
    this.timer = null;
  }
}
