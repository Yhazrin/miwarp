<script lang="ts">
  import { onMount } from "svelte";
  import { dbgWarn } from "$lib/utils/debug";
  import "highlight.js/styles/github-dark.min.css";
  import { getExtension } from "$lib/utils/preview-ext";
  import { perfMark } from "$lib/utils/perf";

  let {
    content = "",
    filePath = "",
    class: className = "",
  }: {
    content?: string;
    filePath?: string;
    class?: string;
  } = $props();

  /** Map file extension → hljs language name. Undefined for unmapped extensions
   *  (caller falls back to `highlightAuto` which scans the content). */
  function langForPath(p: string): string | undefined {
    const ext = getExtension(p);
    const map: Record<string, string> = {
      ts: "typescript",
      tsx: "typescript",
      mts: "typescript",
      cts: "typescript",
      js: "javascript",
      jsx: "javascript",
      mjs: "javascript",
      cjs: "javascript",
      py: "python",
      rs: "rust",
      go: "go",
      java: "java",
      c: "cpp",
      cpp: "cpp",
      cc: "cpp",
      cxx: "cpp",
      h: "cpp",
      hpp: "cpp",
      json: "json",
      jsonc: "json",
      yaml: "yaml",
      yml: "yaml",
      sql: "sql",
      sh: "bash",
      bash: "bash",
      zsh: "bash",
      md: "markdown",
      markdown: "markdown",
      html: "xml",
      htm: "xml",
      xml: "xml",
      svg: "xml",
      css: "css",
      diff: "diff",
    };
    return map[ext];
  }

  // Plain text paints immediately. Loading the grammar registry must not
  // delay an empty explorer, a file switch, or the first readable frame.
  let highlighter = $state.raw<typeof import("$lib/utils/hljs-init").hljs>();
  onMount(() => {
    void import("$lib/utils/hljs-init")
      .then(({ hljs }) => (highlighter = hljs))
      .catch((error) => dbgWarn("preview", "highlighter unavailable", error));
  });

  let highlighted = $derived.by(() => {
    const hljs = highlighter;
    if (!content || !hljs) return null;
    const lang = langForPath(filePath);
    // Never run every grammar on a large log or generated file.
    if (!lang && content.length > 32 * 1024) return null;
    return perfMark(
      "hljs-highlight",
      () => {
        try {
          return lang && hljs.getLanguage(lang)
            ? hljs.highlight(content, { language: lang }).value
            : hljs.highlightAuto(content).value;
        } catch {
          return null;
        }
      },
      { chars: content.length, lang: lang ?? "auto" },
    );
  });
</script>

<pre
  class="hljs h-full overflow-auto m-0 p-3 text-xs font-mono leading-relaxed whitespace-pre {className}"><code
    >{#if highlighted === null}{content}{:else}{@html highlighted}{/if}</code
  ></pre>

<style>
  /* Light mode override for highlight.js (github-dark is imported globally) */
  :global(.light .hljs) {
    color: #24292e;
    background: transparent;
  }
  :global(.light .hljs-comment),
  :global(.light .hljs-quote) {
    color: #6a737d;
    font-style: italic;
  }
  :global(.light .hljs-keyword),
  :global(.light .hljs-selector-tag) {
    color: #d73a49;
  }
  :global(.light .hljs-string),
  :global(.light .hljs-attr) {
    color: #032f62;
  }
  :global(.light .hljs-number),
  :global(.light .hljs-literal) {
    color: #005cc5;
  }
  :global(.light .hljs-built_in),
  :global(.light .hljs-type) {
    color: #6f42c1;
  }
  :global(.light .hljs-function .hljs-title),
  :global(.light .hljs-title.function_) {
    color: #6f42c1;
  }
  :global(.light .hljs-variable),
  :global(.light .hljs-params) {
    color: #e36209;
  }
  :global(.light .hljs-meta) {
    color: #005cc5;
  }
  :global(.light .hljs-symbol) {
    color: #005cc5;
  }
  :global(.light .hljs-addition) {
    color: #22863a;
    background-color: #f0fff4;
  }
  :global(.light .hljs-deletion) {
    color: #b31d28;
    background-color: #ffeef0;
  }
</style>
