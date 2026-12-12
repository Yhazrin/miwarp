<script lang="ts">
  import { onMount } from "svelte";
  import { dbg } from "$lib/utils/debug";

  let {
    onResize,
    onReady,
    onData: onDataProp,
    class: className = "",
  }: {
    onResize?: (cols: number, rows: number) => void;
    onReady?: (cols: number, rows: number) => void;
    onData?: (data: string) => void;
    class?: string;
  } = $props();

  let containerEl: HTMLDivElement | undefined = $state();
  let terminal: import("@xterm/xterm").Terminal | undefined = $state();
  let fitAddon: import("@xterm/addon-fit").FitAddon | undefined = $state();

  const pending: Array<string | Uint8Array> = [];

  function write(data: string | Uint8Array) {
    if (terminal) terminal.write(data);
    else pending.push(data);
  }

  export function writeData(data: Uint8Array) {
    write(data);
  }

  export function writeText(text: string) {
    write(text);
  }

  export function clear() {
    pending.length = 0;
    terminal?.clear();
  }

  onMount(() => {
    let disposed = false;
    let resizeObserver: ResizeObserver | undefined;
    let resizeTimer: ReturnType<typeof setTimeout> | undefined;

    (async () => {
      const [{ Terminal }, { FitAddon }, { WebLinksAddon }] = await Promise.all([
        import("@xterm/xterm"),
        import("@xterm/addon-fit"),
        import("@xterm/addon-web-links"),
        import("@xterm/xterm/css/xterm.css"),
      ]);
      if (disposed || !containerEl) return;

      const hasInput = !!onDataProp;
      const term = new Terminal({
        disableStdin: !hasInput,
        cursorBlink: hasInput,
        fontSize: 13,
        fontFamily: "'SF Mono', 'Menlo', 'Consolas', monospace",
        theme: {
          background: "#0a0a0a",
          foreground: "#e5e5e5",
          cursor: "#e5e5e5",
          cursorAccent: "#0a0a0a",
          selectionBackground: "rgba(255,255,255,0.2)",
          black: "#0a0a0a",
          red: "#ef4444",
          green: "#22c55e",
          yellow: "#eab308",
          blue: "#3b82f6",
          magenta: "#a855f7",
          cyan: "#06b6d4",
          white: "#e5e5e5",
          brightBlack: "#737373",
          brightRed: "#f87171",
          brightGreen: "#4ade80",
          brightYellow: "#facc15",
          brightBlue: "#60a5fa",
          brightMagenta: "#c084fc",
          brightCyan: "#22d3ee",
          brightWhite: "#ffffff",
        },
        scrollback: 10000,
        convertEol: true,
        allowProposedApi: true,
      });

      const fit = new FitAddon();
      term.loadAddon(fit);
      term.loadAddon(new WebLinksAddon());

      term.open(containerEl);
      fit.fit();

      // Forward keystrokes to PTY when input is enabled
      if (typeof onDataProp === "function") {
        term.onData((data) => {
          onDataProp(data);
        });
      }

      terminal = term;
      for (const data of pending) term.write(data);
      pending.length = 0;
      fitAddon = fit;

      // Resize observer with debounce
      resizeObserver = new ResizeObserver(() => {
        clearTimeout(resizeTimer);
        resizeTimer = setTimeout(() => {
          if (fitAddon && terminal) {
            fitAddon.fit();
            dbg("xterm", "resize", { cols: terminal.cols, rows: terminal.rows });
            if (typeof onResize === "function") {
              onResize(terminal.cols, terminal.rows);
            }
          }
        }, 100);
      });
      resizeObserver.observe(containerEl);

      // Signal ready
      dbg("xterm", "ready", { cols: term.cols, rows: term.rows });
      if (typeof onReady === "function") {
        onReady(term.cols, term.rows);
      }
    })();

    return () => {
      disposed = true;
      pending.length = 0;
      clearTimeout(resizeTimer);
      resizeObserver?.disconnect();
      terminal?.dispose();
    };
  });
</script>

<div
  bind:this={containerEl}
  class="xterm-container {className}"
  style="width: 100%; height: 100%; background: hsl(var(--miwarp-bg-deepest, 220 18% 6%));"
></div>

<style>
  :global(.xterm-container .xterm) {
    height: 100%;
    padding: 4px 8px;
  }
  :global(.xterm-container .xterm-viewport) {
    overflow-y: auto;
  }
  :global(.xterm-container .xterm-viewport::-webkit-scrollbar) {
    width: 6px;
  }
  :global(.xterm-container .xterm-viewport::-webkit-scrollbar-thumb) {
    background: rgba(255, 255, 255, 0.15);
    border-radius: 3px;
  }
  :global(.xterm-container .xterm-viewport::-webkit-scrollbar-thumb:hover) {
    background: rgba(255, 255, 255, 0.3);
  }
</style>
