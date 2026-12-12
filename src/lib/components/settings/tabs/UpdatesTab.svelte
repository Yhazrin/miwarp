<script lang="ts">
  import { t } from "$lib/i18n/index.svelte";
  import { appUpdateCoordinator } from "$lib/stores/app-update-coordinator.svelte";
  import CliUpdatesPanel from "$lib/components/settings/CliUpdatesPanel.svelte";
  import type { UserSettings } from "$lib/types";

  let {
    settings = null,
    onSaveGeneralPatch = async () => {},
  }: {
    settings?: UserSettings | null;
    onSaveGeneralPatch?: (patch: Partial<UserSettings>) => Promise<void>;
  } = $props();

  const autoCheckEnabled = $derived(settings?.app_auto_update_check_enabled ?? true);

  const phaseLabel = $derived.by(() => {
    const phase = appUpdateCoordinator.phase;
    switch (phase) {
      case "checking":
        return t("appUpdate_checking");
      case "downloading":
        return t("appUpdate_downloading", {
          percent: String(appUpdateCoordinator.state.progress ?? 0),
        });
      case "installing":
        return t("appUpdate_installing");
      default:
        return "";
    }
  });

  const actionLabel = $derived.by(() => {
    const offer = appUpdateCoordinator.state.offer;
    if (!offer) return "";
    return offer.kind === "in_app" ? t("appUpdate_install") : t("appUpdate_download");
  });

  async function handleAutoCheckChange(enabled: boolean) {
    appUpdateCoordinator.setAutoCheckEnabled(enabled);
    await onSaveGeneralPatch({ app_auto_update_check_enabled: enabled });
  }
</script>

<div class="space-y-6">
  <!-- MiWarp App Update -->
  <section>
    <h3 class="mb-3 text-sm font-medium text-foreground">{t("updateCenter_appSection")}</h3>

    <div class="rounded-lg border border-border/50 bg-muted/30 px-4 py-3 space-y-3">
      {#if appUpdateCoordinator.phase === "idle"}
        <div class="flex items-center justify-between">
          <span class="text-sm text-muted-foreground">{t("updateCenter_appIdle")}</span>
          <button
            type="button"
            class="rounded-md border border-border px-3 py-1 text-xs font-medium text-foreground transition-colors hover:bg-muted disabled:cursor-not-allowed disabled:opacity-60"
            onclick={() => appUpdateCoordinator.checkForUpdate()}
            disabled={appUpdateCoordinator.isBusy}
          >
            {t("updateCenter_checkForUpdates")}
          </button>
        </div>
      {:else if appUpdateCoordinator.phase === "checking"}
        <div class="flex items-center gap-3">
          <div
            class="h-4 w-4 animate-spin rounded-full border-2 border-primary border-t-transparent"
          ></div>
          <span class="text-sm text-muted-foreground">{t("appUpdate_checking")}</span>
        </div>
      {:else if appUpdateCoordinator.phase === "available" && appUpdateCoordinator.state.offer}
        <div class="space-y-3">
          <div class="flex items-center justify-between">
            <span class="text-sm font-medium text-foreground">
              {t("appUpdate_available", { version: appUpdateCoordinator.state.offer.version })}
            </span>
          </div>
          {#if appUpdateCoordinator.state.offer.kind === "in_app" && appUpdateCoordinator.state.offer.notes}
            <div
              class="text-xs text-muted-foreground leading-relaxed whitespace-pre-wrap max-h-40 overflow-y-auto"
            >
              {appUpdateCoordinator.state.offer.notes}
            </div>
          {/if}
          <div class="flex items-center gap-2">
            <button
              type="button"
              class="rounded-md bg-primary px-3 py-1 text-xs font-medium text-primary-foreground transition-colors hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-60"
              onclick={() => appUpdateCoordinator.installUpdate()}
              disabled={appUpdateCoordinator.isBusy}
            >
              {actionLabel}
            </button>
            <button
              type="button"
              class="rounded-md px-3 py-1 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:opacity-40"
              onclick={() => appUpdateCoordinator.snooze()}
              disabled={appUpdateCoordinator.isBusy}
            >
              {t("updateCenter_snooze")}
            </button>
            <button
              type="button"
              class="rounded-md px-3 py-1 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:opacity-40"
              onclick={() => appUpdateCoordinator.dismiss()}
              disabled={appUpdateCoordinator.isBusy}
            >
              {t("appUpdate_dismiss")}
            </button>
          </div>
        </div>
      {:else if appUpdateCoordinator.phase === "downloading" || appUpdateCoordinator.phase === "installing"}
        <div class="space-y-3">
          <div class="flex items-center gap-3">
            <div
              class="h-4 w-4 animate-spin rounded-full border-2 border-primary border-t-transparent"
            ></div>
            <span class="text-sm text-muted-foreground">{phaseLabel}</span>
          </div>
          {#if appUpdateCoordinator.state.progress != null}
            <div class="h-1.5 w-full overflow-hidden rounded-full bg-muted">
              <div
                class="h-full rounded-full bg-primary transition-all duration-300"
                style="width: {appUpdateCoordinator.state.progress}%"
              ></div>
            </div>
          {/if}
        </div>
      {:else if appUpdateCoordinator.phase === "ready_to_restart"}
        <div class="space-y-3">
          <span class="text-sm text-emerald-600 dark:text-emerald-400"
            >{t("updateCenter_restartReady")}</span
          >
          <button
            type="button"
            class="rounded-md bg-primary px-3 py-1 text-xs font-medium text-primary-foreground transition-colors hover:bg-primary/90"
            onclick={() => appUpdateCoordinator.restartApplication()}
          >
            {t("updateCenter_restartNow")}
          </button>
        </div>
      {:else if appUpdateCoordinator.phase === "up_to_date"}
        <div class="flex items-center gap-2">
          <span class="text-sm text-muted-foreground">
            {t("appUpdate_upToDate", {
              version: appUpdateCoordinator.state.upToDateVersion || "-",
            })}
          </span>
        </div>
      {:else if appUpdateCoordinator.phase === "failed"}
        <div class="space-y-2">
          <span class="text-sm text-red-600 dark:text-red-400">{t("appUpdate_checkFailed")}</span>
          {#if appUpdateCoordinator.state.error}
            <p class="text-xs text-red-500/80">{appUpdateCoordinator.state.error}</p>
          {/if}
          <button
            type="button"
            class="rounded-md border border-border px-3 py-1 text-xs font-medium text-foreground transition-colors hover:bg-muted"
            onclick={() => appUpdateCoordinator.retry()}
          >
            {t("updateCenter_retry")}
          </button>
        </div>
      {/if}

      <!-- Auto-check preference -->
      <div class="flex items-center justify-between border-t border-border/30 pt-3">
        <span class="text-sm text-foreground">{t("updateCenter_autoCheck")}</span>
        <input
          type="checkbox"
          checked={autoCheckEnabled}
          onchange={(e) => handleAutoCheckChange((e.target as HTMLInputElement).checked)}
          class="h-4 w-4 rounded border-border text-primary focus:ring-primary"
        />
      </div>
    </div>
  </section>

  <CliUpdatesPanel />
</div>
