import * as api from "$lib/api";
import { dbg, dbgWarn } from "$lib/utils/debug";
import { PLATFORM_PRESETS, findCredential } from "$lib/utils/platform-presets";
import type { UserSettings, AuthOverview } from "$lib/types";
import type { SessionStore } from "$lib/stores/session-store.svelte";

export interface PlatformHandlerContext {
  store: SessionStore;
  getSettings: () => UserSettings | null;
  getCurrentEffort: () => string;
  setCurrentEffort: (v: string) => void;
  setLastKnownGoodModel: (v: string) => void;
  setAuthOverview: (v: AuthOverview | null) => void;
  setLocalProxyStatuses: (v: Record<string, { running: boolean; needsAuth: boolean }>) => void;
  getCliCurrentModel: () => string | undefined;
}

export function createPlatformHandlers(ctx: PlatformHandlerContext) {
  const {
    store,
    getSettings,
    getCurrentEffort,
    setCurrentEffort,
    setLastKnownGoodModel,
    setAuthOverview,
    setLocalProxyStatuses,
    getCliCurrentModel,
  } = ctx;

  // Concurrency guards — prevent interleaved async calls from rapid user clicks
  let _modelChangeInFlight = false;
  let _effortChangeInFlight = false;

  async function saveAgentSelection(model: string, effort?: string): Promise<void> {
    const agent = store.agent;
    const runId = store.run?.id;
    try {
      await api.updateAgentSettings(agent, { model, effort });
      if (store.agent !== agent || store.run?.id !== runId) return;
      store.model = model;
      if (runId && store.run && store.run.model !== model) {
        await api.updateRunModel(runId, model);
        if (store.run?.id === runId) store.run = { ...store.run, model };
      }
    } catch (error) {
      if (store.agent === agent && store.run?.id === runId) store.error = String(error);
    }
  }

  async function handleModelChange(newModel: string): Promise<void> {
    if (_modelChangeInFlight) return;
    _modelChangeInFlight = true;
    try {
      dbg("chat", "model change", { from: store.model, to: newModel });
      if (store.agent !== "claude") {
        if (!_effortChangeInFlight && newModel !== store.model)
          await saveAgentSelection(newModel, store.agent === "codex" ? "" : undefined);
        return;
      }
      const runId = store.run?.id;
      const stillCurrent = () => store.agent === "claude" && store.run?.id === runId;
      const prev = store.model;
      store.model = newModel;

      const isThirdParty = store.platformId && store.platformId !== "anthropic";

      try {
        if (store.sessionAlive && store.run) {
          const sent = await store.sendSilentCommand(`/model ${newModel}`);
          if (sent) dbg("chat", "model hot-switched via /model command");
        }

        if (runId) {
          api.updateRunModel(runId, newModel).catch((e) => {
            dbgWarn("chat", "failed to persist run model", e);
          });
        }

        if (!isThirdParty) {
          if (stillCurrent()) setLastKnownGoodModel(newModel);
          try {
            await api.updateUserSettings({ default_model: newModel });
          } catch (e) {
            dbgWarn("chat", "failed to persist model change", e);
          }
        }
      } catch (e) {
        if (stillCurrent()) store.model = prev;
        dbgWarn("chat", "model hot update failed, rolled back", e);
      }
    } finally {
      _modelChangeInFlight = false;
    }
  }

  async function handleEffortChange(newEffort: string): Promise<void> {
    if (_effortChangeInFlight) return;
    _effortChangeInFlight = true;
    try {
      dbg("chat", "effort change", { from: getCurrentEffort(), to: newEffort });
      if (store.agent !== "claude") {
        if (!_modelChangeInFlight) await saveAgentSelection(store.model, newEffort);
        return;
      }
      const prev = getCurrentEffort();
      setCurrentEffort(newEffort);

      try {
        if (newEffort && store.sessionAlive && store.run) {
          const sent = await store.sendSilentCommand(`/effort ${newEffort}`);
          if (sent) dbg("chat", "effort hot-switched via /effort command");
        }

        await api.updateCliConfig({ effortLevel: newEffort || null });
      } catch (e) {
        setCurrentEffort(prev);
        dbgWarn("chat", "effort hot update failed, rolled back", e);
      }
    } finally {
      _effortChangeInFlight = false;
    }
  }

  async function handleAuthModeChange(mode: string): Promise<void> {
    dbg("chat", "auth mode change", { from: store.authMode, to: mode });
    store.authMode = mode;
    try {
      await api.updateUserSettings({ auth_mode: mode } as Partial<UserSettings>);
      setAuthOverview(await api.getAuthOverview());
    } catch (e) {
      dbgWarn("chat", "failed to persist auth mode change", e);
    }
  }

  async function checkAllLocalProxies(): Promise<void> {
    const settings = getSettings();
    const localPresets = PLATFORM_PRESETS.filter((p) => p.category === "local");
    const results = await Promise.allSettled(
      localPresets.map((p) => {
        const cred = findCredential(settings?.platform_credentials ?? [], p.id);
        const url = cred?.base_url || p.base_url;
        return api.detectLocalProxy(p.id, url);
      }),
    );
    const statuses: Record<string, { running: boolean; needsAuth: boolean }> = {};
    results.forEach((r, i) => {
      if (r.status === "fulfilled") {
        statuses[localPresets[i].id] = { running: r.value.running, needsAuth: r.value.needsAuth };
      } else {
        statuses[localPresets[i].id] = { running: false, needsAuth: false };
      }
    });
    setLocalProxyStatuses(statuses);
    dbg("chat", "checkAllLocalProxies", statuses);

    if (
      store.agent === "claude" &&
      !store.run &&
      !store.isLoading &&
      (!store.platformId || store.platformId === "anthropic") &&
      statuses.ccswitch?.running &&
      settings?.auth_mode === "cli" &&
      (!settings.active_platform_id || settings.active_platform_id === "anthropic")
    ) {
      dbg("chat", "CC Switch running — syncing platform to ccswitch");
      void handlePlatformChange("ccswitch");
    }
  }

  async function handlePlatformChange(platformId: string): Promise<void> {
    if (store.agent !== "claude") return;
    dbg("chat", "platform change", { from: store.platformId, to: platformId });
    store.platformId = platformId;

    const settings = getSettings();
    const cred = findCredential(settings?.platform_credentials ?? [], platformId);
    const preset = PLATFORM_PRESETS.find((p) => p.id === platformId);
    const models = cred?.models?.length ? cred.models : preset?.models;
    if (models?.length) {
      const defaultModel = models[0];
      dbg("chat", "auto-switch model for platform", { platformId, model: defaultModel });
      store.model = defaultModel;
    } else if (platformId === "anthropic") {
      const cliModel = getCliCurrentModel();
      store.model = cliModel || "";
      dbg("chat", "restore model on switch to anthropic", { cliModel, using: store.model });
    } else {
      store.model = "";
    }

    const persistUpdate: Partial<UserSettings> = { active_platform_id: platformId };
    if (platformId === "anthropic") {
      const validated = getCliCurrentModel();
      if (validated) persistUpdate.default_model = validated;
    }
    try {
      await api.updateUserSettings(persistUpdate);
    } catch (e) {
      dbgWarn("chat", "failed to persist platform change", e);
    }
    checkAllLocalProxies();
  }

  return {
    handleModelChange,
    handleEffortChange,
    handleAuthModeChange,
    checkAllLocalProxies,
    handlePlatformChange,
  };
}
