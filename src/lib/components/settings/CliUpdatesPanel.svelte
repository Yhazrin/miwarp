<script lang="ts">
  import { onMount } from "svelte";
  import { t } from "$lib/i18n/index.svelte";
  import {
    cliUpdateRegistry as registry,
    type CliToolEntry,
  } from "$lib/stores/cli-update-registry.svelte";
  import { openExternalUpdateUrl } from "$lib/utils/app-updater";
  import { showToast } from "$lib/stores/toast-store.svelte";
  import Icon from "$lib/components/Icon.svelte";

  let logs = $state<Record<string, string>>({});
  onMount(() => {
    registry.loadCache();
    const check = () => {
      if (document.visibilityState === "visible") void registry.checkAll(true);
    };
    check();
    window.addEventListener("focus", check);
    document.addEventListener("visibilitychange", check);
    const timer = setInterval(check, 15 * 60_000);
    return () => {
      clearInterval(timer);
      window.removeEventListener("focus", check);
      document.removeEventListener("visibilitychange", check);
    };
  });

  function status(tool: CliToolEntry): string {
    switch (tool.status) {
      case "checking":
        return t("appUpdate_checking");
      case "installing":
        return t("updateCenter_installing");
      case "not_installed":
        return t("updateCenter_notInstalled");
      case "up_to_date":
        return t("updateCenter_statusUpToDate");
      case "update_available":
        return t("updateCenter_statusUpdateAvailable");
      case "installed":
        return t("updateCenter_statusInstalled");
      case "install_failed":
        return t("updateCenter_installFailed");
      case "error":
        return t("updateCenter_statusError");
      default:
        return t("updateCenter_statusUnknown");
    }
  }

  function channel(tool: CliToolEntry): string {
    if (tool.found === undefined) return t("updateCenter_statusUnknown");
    if (tool.installMethod === "native") return t("updateCenter_strategyNative");
    if (tool.installMethod === "npm") return "npm";
    if (tool.installMethod === "brew_cask") return "Homebrew";
    if (tool.id === "ccswitch" && tool.found) return t("updateCenter_channelRelease");
    if (tool.found) return t("updateCenter_channelUnknown");
    return tool.id === "ccswitch" ? t("updateCenter_channelRelease") : "npm";
  }

  async function update(tool: CliToolEntry) {
    logs[tool.id] = "";
    try {
      const result = await registry.installOrUpdate(tool.id);
      logs[tool.id] = [result.stdout, result.stderr].filter(Boolean).join("\n");
      showToast(
        t(result.success ? "updateCenter_installDone" : "updateCenter_installFailed"),
        result.success ? "success" : "error",
      );
    } catch (error) {
      logs[tool.id] = String(error);
      showToast(t("updateCenter_installFailed"), "error");
    }
  }
</script>

<section class="space-y-3">
  <div class="flex flex-wrap items-center justify-between gap-3">
    <h3 class="text-sm font-medium text-foreground">{t("updateCenter_cliSection")}</h3>
    <button
      type="button"
      class="inline-flex items-center gap-1.5 rounded-md border border-border px-3 py-1.5 text-xs hover:bg-muted disabled:opacity-50"
      onclick={() => registry.checkAll()}
      disabled={registry.isChecking || registry.isInstalling}
    >
      <Icon
        name="refresh-cw"
        size="xs"
        class={registry.isChecking ? "animate-spin motion-reduce:animate-none" : ""}
      />
      {registry.isChecking ? t("appUpdate_checking") : t("updateCenter_checkAll")}
    </button>
  </div>
  <p class="text-xs leading-relaxed text-muted-foreground">{t("updateCenter_cliAutoHint")}</p>
  {#each registry.entries as tool (tool.id)}
    <article
      class="min-w-0 rounded-xl border border-border/60 bg-muted/10 p-4 space-y-3"
      aria-busy={tool.status === "checking" || tool.status === "installing"}
    >
      <div class="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h4 class="text-sm font-medium">{tool.name}</h4>
          <p class="mt-1 text-xs text-muted-foreground">{channel(tool)}</p>
        </div>
        <span
          class="text-xs {tool.status === 'update_available'
            ? 'text-amber-600 dark:text-amber-400'
            : tool.status === 'up_to_date'
              ? 'text-emerald-600 dark:text-emerald-400'
              : 'text-muted-foreground'}"
          role="status">{status(tool)}</span
        >
      </div>
      <dl class="grid grid-cols-2 gap-3 text-xs">
        <div>
          <dt class="text-muted-foreground">{t("updateCenter_installedVersion")}</dt>
          <dd class="mt-1 font-mono">
            {tool.installedVersion ??
              (tool.found === false
                ? t("updateCenter_notInstalled")
                : t("updateCenter_versionUnavailable"))}
          </dd>
        </div>
        <div>
          <dt class="text-muted-foreground">{t("updateCenter_latestVersion")}</dt>
          <dd class="mt-1 font-mono">
            {tool.latestVersion ?? t("updateCenter_versionUnavailable")}
          </dd>
        </div>
      </dl>
      {#if tool.installPath}<p
          class="break-all font-mono text-[11px] text-muted-foreground"
          title={t("updateCenter_cliPath")}
        >
          {tool.installPath}
        </p>{/if}
      {#if tool.error}<p class="break-words text-xs text-destructive" role="alert">
          {tool.error}
        </p>{/if}
      <div class="flex flex-wrap items-center gap-2">
        {#if registry.canAutoUpdate(tool.id)}
          <button
            type="button"
            class="rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
            onclick={() => update(tool)}
            disabled={registry.isInstalling ||
              tool.status === "checking" ||
              tool.status === "unknown" ||
              tool.status === "up_to_date" ||
              tool.status === "error"}
          >
            {tool.status === "installing"
              ? t("updateCenter_installing")
              : tool.status === "up_to_date"
                ? t("updateCenter_actionUpToDate")
                : tool.found === false
                  ? t("updateCenter_actionInstall")
                  : t("updateCenter_updateNow")}
          </button>
        {/if}
        <button
          type="button"
          class="rounded-md border border-border px-3 py-1.5 text-xs hover:bg-muted disabled:opacity-50"
          onclick={() => registry.checkTool(tool.id)}
          disabled={registry.isInstalling || tool.status === "checking"}
          >{t("updateCenter_check")}</button
        >
        <button
          type="button"
          class="px-2 py-1.5 text-xs text-muted-foreground hover:text-foreground"
          onclick={() => openExternalUpdateUrl(tool.docsUrl)}>{t("updateCenter_viewDocs")}</button
        >
      </div>
      {#if logs[tool.id]}<details class="text-xs">
          <summary class="cursor-pointer text-muted-foreground">{t("updateCenter_cliLogs")}</summary
          >
          <pre
            class="mt-2 max-h-48 overflow-auto whitespace-pre-wrap break-all rounded-lg bg-muted p-3">{logs[
              tool.id
            ]}</pre>
        </details>{/if}
    </article>
  {/each}
</section>
